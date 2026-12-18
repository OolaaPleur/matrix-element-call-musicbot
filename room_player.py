"""Playback in one room's call: its queue, timers, call worker and scrobbler play.

The bot keeps one RoomPlayer per call room (`IntegratedBot._players`); what all
rooms share (Matrix client, downloads and audio cache, chat and scrobbler event
queues, translations) stays on the bot and is reached through `self.bot`.
"""

import asyncio
import logging
import time
import uuid
from collections import deque
from pathlib import Path
from typing import TYPE_CHECKING, Optional

from audio_queue import AudioQueue, TrackQueue
from call_worker_process import RoomCallHandle
from track_meta import detect_source, display_title, extract_metadata

if TYPE_CHECKING:
    from bot import IntegratedBot


logger = logging.getLogger(__name__)

EVT_TRACK_STARTED = "dev.elementcall.musicbot.track_started"
EVT_TRACK_FINISHED = "dev.elementcall.musicbot.track_finished"
BOT_KIND = "matrix-element-call-musicbot"
LOADER_POLL_SECONDS = 0.5  # how soon the playlist loader notices the queue ran dry
IDLE_PLAYER_SECONDS = 60  # an unused player without call or queue is dropped after this


class RoomPlayer:
    def __init__(self, bot: "IntegratedBot", room_id: str, worker: RoomCallHandle):
        self.bot = bot
        self.room_id = room_id
        self.config = bot.config
        self.library: AudioQueue = bot.library
        self.tracks = TrackQueue()
        self.worker = worker
        self.worker.set_event_handler(self._on_call_worker_event)

        self._auto_advance_task: Optional[asyncio.Task] = None
        self._worker_playback_task: Optional[asyncio.Task] = None
        self._background_load_task: Optional[asyncio.Task] = None
        # Sources the background loader hasn't downloaded yet (shared with `shuffle`)
        self.pending_sources: Optional[deque] = None
        # Title/duration of the not yet loaded playlist tracks, by source URL (for `queue`).
        self.pending_info: dict[str, dict] = {}
        self._stream_prefetch_task: Optional[asyncio.Task] = None
        self.current_track_started_at: Optional[float] = None
        # Pause state: loop time and wall time when paused (None = playing)
        self.paused_at: Optional[float] = None
        self.paused_wall: Optional[float] = None
        self.playback_generation = 0
        self.playback_lock = asyncio.Lock()
        # `play` and `load` change the queue in steps: one at a time per room.
        self.play_request_lock = asyncio.Lock()
        self.last_skip_at = 0.0
        self._restart_failed_notified = False
        self.active_play: dict | None = None
        # monotonic time of the last command for this room (see `idle`).
        self.last_used = time.monotonic()
        # Other users in the call as the worker last reported them (None = no report yet).
        self.call_others: Optional[int] = None
        self._alone_task: Optional[asyncio.Task] = None

    # -- helpers -------------------------------------------------------------

    def _t(self, key: str, /, **values) -> str:
        return self.bot._t(self.room_id, key, **values)

    async def say(self, key: str, /, *, priority: str = "normal", **values):
        """A translated chat message in this room."""
        await self.bot.send_message(self.room_id, self._t(key, **values), priority=priority)

    @property
    def in_call(self) -> bool:
        return self.worker.running and self.worker.room_id == self.room_id

    @property
    def wants_call(self) -> bool:
        """In the call, joining or reconnecting: counts towards the call limit."""
        return self.worker.running or self.worker.desired_room_id is not None

    @property
    def idle(self) -> bool:
        """Nothing to keep and not used for a minute: the bot may drop it.

        The minute (and the locks) cover a command still working with this player,
        e.g. a `play` still downloading before it joins: dropping the player under
        it would leave a second, unlisted one in the same call.
        """
        return (
            not self.wants_call
            and self.tracks.current is None
            and not self.tracks.queue
            and not self.background_load_alive()
            and not self.play_request_lock.locked()
            and not self.playback_lock.locked()
            and time.monotonic() - self.last_used > IDLE_PLAYER_SECONDS
        )

    def _spawn_tracked(self, coro):
        self.bot._track_task(asyncio.create_task(coro))

    # -- audio settings ---------------------------------------------------------
    # Per room: `normalize`/`fadein`/`volume` change only this room's call. Kept on
    # the bot (bot._room_audio), so they outlive an idle player; the config gives
    # the starting values. Not saved across restarts, like before.

    def _audio(self, key: str, default):
        return self.bot._room_audio.get(self.room_id, {}).get(key, default)

    @property
    def normalize_audio(self) -> bool:
        return bool(self._audio("normalize_audio", self.config.NORMALIZE_AUDIO))

    @property
    def fade_in_ms(self) -> int:
        return int(self._audio("fade_in_ms", self.config.FADE_IN_MS))

    @property
    def volume_percent(self) -> int:
        return int(self._audio("volume_percent", self.config.VOLUME_PERCENT))

    async def set_audio(self, **settings):
        """Change normalize_audio / fade_in_ms / volume_percent; applied at once if in the call."""
        self.bot._room_audio.setdefault(self.room_id, {}).update(settings)
        await self.apply_audio_settings()

    # -- call ----------------------------------------------------------------

    async def join(self, *, announce_if_already_joined: bool = False) -> bool:
        if self.in_call:
            if announce_if_already_joined:
                await self.say("already_joined_room_call")
            return True

        if not self.worker.available:
            self.worker.release()
            await self.say("call_worker_not_found")
            return False

        try:
            await self.worker.start(self.room_id)
        except Exception as exc:
            self.worker.release()
            await self.say("failed_join_element_call", exc=exc)
            return False

        await self.say("joined_element_call")
        await self.apply_audio_settings()

        async with self.playback_lock:
            if self.tracks.current:
                await self.sync_current_track_to_worker(announce=True)

        return True

    async def leave(self):
        self.cancel_alone_timer()
        # The auto-advance timer would otherwise fire after the track's end,
        # pop the next track and post "not joined in this room call".
        self.cancel_auto_advance()
        self.cancel_worker_playback_wait()
        self.cancel_background_load()
        self.cancel_stream_prefetch()
        # Under the lock: a track change in progress would otherwise start the
        # next track after we left (or in the new worker).
        async with self.playback_lock:
            self.cancel_auto_advance()
            self.cancel_worker_playback_wait()
            await self.emit_track_finished("stopped")
            self.current_track_started_at = None
            await self.worker.stop()

    async def stop(self):
        """Stop playback and clear the queue; stays in the call."""
        self.cancel_auto_advance()
        self.cancel_worker_playback_wait()
        self.cancel_background_load()
        self.cancel_stream_prefetch()
        # Under the lock: otherwise a track change in progress (pre-stop wait,
        # file fallback download) plays the next track after "Stopped".
        async with self.playback_lock:
            self.cancel_auto_advance()
            self.cancel_worker_playback_wait()
            await self.emit_track_finished("stopped")
            tracks_to_cleanup = self.tracks.tracks()
            self.tracks.clear_queue()
            self.tracks.current = None
            self.current_track_started_at = None
            self.paused_at = None
            self.paused_wall = None
            for track in tracks_to_cleanup:
                self.library.maybe_delete_track_file(track, trigger="after_playback")
            await self.worker.stop_playback(wait_for_terminal=True)

    async def shutdown(self):
        """Bot shutdown: cancel everything, close the play for the scrobbler, leave."""
        self.worker.begin_shutdown()
        self.cancel_alone_timer()
        self.cancel_auto_advance()
        self.cancel_worker_playback_wait()
        self.cancel_background_load()
        self.cancel_stream_prefetch()
        if self.active_play is not None:
            # The track playing now ends here: close it for the scrobbler.
            await self.emit_track_finished("stopped")

    async def apply_audio_settings(self):
        if not self.worker.running:
            return
        await self.worker.set_audio_settings(
            normalize_audio=self.normalize_audio,
            fade_in_ms=self.fade_in_ms,
            volume_percent=self.volume_percent,
        )

    # -- scrobbler play tracking --------------------------------------------

    def played_seconds(self) -> int:
        """Seconds the active play has been audible (a pause in progress doesn't count)."""
        if not self.active_play:
            return 0
        now = self.paused_wall if self.paused_wall is not None else time.time()
        return max(0, int(now - self.active_play["started_at"]))

    async def emit_track_finished(self, reason: str, played_s: Optional[int] = None):
        if self.active_play is None or self.active_play.get("finished"):
            return
        self.active_play["finished"] = True
        if played_s is None:
            played_s = self.played_seconds()

        current = set(self.bot.get_call_participants(self.room_id))
        eligible = list(self.active_play["started_participants"] & current)
        play_id = self.active_play["play_id"]
        self.bot._queue_emit(
            self.room_id,
            EVT_TRACK_FINISHED,
            {
                "play_id": play_id,
                "played_s": int(played_s),
                "reason": reason,
                "finished_at": int(time.time()),
                "eligible_participants": eligible,
            },
            f"reason={reason} played_s={int(played_s)} eligible={eligible}",
        )
        self.active_play = None

    def start_play_tracking(self, track: dict):
        """New active play for the scrobbler; announces it if the metadata is usable."""
        artist, track_name, album, quality = extract_metadata(track)
        play_id = str(uuid.uuid4())
        participants = self.bot.get_call_participants(self.room_id)
        started_at = int(time.time())
        duration_s = int(track.get("duration") or 0)
        self.active_play = {
            "play_id": play_id,
            "room_id": self.room_id,
            "started_at": started_at,
            "started_participants": set(participants),
            "duration_s": duration_s,
            "finished": False,
        }
        if not (artist and track_name):
            logger.info(
                "Skipping track_started emit: no artist/track metadata (play_id=%s title=%r channel=%r uploader=%r artist=%r track=%r)",
                play_id,
                track.get("title"), track.get("channel"), track.get("uploader"),
                track.get("artist"), track.get("track"),
            )
            return
        self.bot._queue_emit(
            self.room_id,
            EVT_TRACK_STARTED,
            {
                "play_id": play_id,
                "source": detect_source(track.get("source_url", "")),
                "source_url": track.get("source_url", ""),
                "artist": artist,
                "track": track_name,
                "album": album,
                "duration_s": duration_s,
                "metadata_quality": quality,
                "started_at": started_at,
                "call_participants": participants,
                "emitter": {"user_id": self.bot.client.user_id, "kind": BOT_KIND},
            },
            f"track={artist} - {track_name} quality={quality} participants={participants}",
        )

    # -- queue info ------------------------------------------------------------

    def next_track_title(self) -> Optional[str]:
        if not self.tracks.queue:
            return None
        return display_title(self.tracks.queue[0])

    def current_track_remaining_seconds(self) -> Optional[float]:
        if not self.tracks.current:
            return None
        duration = self.tracks.current.get("duration")
        if duration is None:
            return None
        if self.current_track_started_at is None:
            return None
        now = self.paused_at if self.paused_at is not None else asyncio.get_running_loop().time()
        elapsed = max(0.0, now - self.current_track_started_at)
        return max(0.0, float(duration) - elapsed)

    def auto_advance_active(self) -> bool:
        return bool(self._auto_advance_task and not self._auto_advance_task.done())

    # -- playback --------------------------------------------------------------

    def cancel_auto_advance(self):
        if self._auto_advance_task and not self._auto_advance_task.done():
            self._auto_advance_task.cancel()
            logger.info("Cancelled auto-advance timer (%s)", self.room_id)
        self._auto_advance_task = None

    @staticmethod
    def track_source_ref(track: Optional[dict]) -> Optional[str]:
        if not isinstance(track, dict):
            return None
        active_source = track.get("active_source")
        if isinstance(active_source, str) and active_source:
            return active_source
        file_path = track.get("file")
        if isinstance(file_path, str) and file_path:
            return file_path
        stream_url = track.get("stream_url")
        if isinstance(stream_url, str) and stream_url:
            return stream_url
        return None

    async def _play_track_in_worker(self, track: dict, *, pre_stop: bool = True) -> tuple[int, Optional[str]]:
        self.paused_at = None
        self.paused_wall = None
        should_wait_stop = pre_stop and self.worker.state == "playing"
        if should_wait_stop:
            await self.worker.stop_playback(wait_for_terminal=True, timeout=3.0)
        file_path = track.get("file")
        stream_url = track.get("stream_url")
        title = track.get("title")
        selected_source: Optional[str] = None
        if isinstance(file_path, str) and file_path:
            await self.worker.play(file_path, title)
            selected_source = file_path
        elif isinstance(stream_url, str) and stream_url:
            await self.worker.play_stream(stream_url, title)
            selected_source = stream_url
        else:
            raise RuntimeError("Track has neither file nor stream source")
        track["active_source"] = selected_source
        self.playback_generation += 1
        generation = self.playback_generation
        return generation, self.track_source_ref(track)

    def _watch_playback(self, generation: int, source_ref: Optional[str]):
        self._worker_playback_task = asyncio.create_task(
            self._wait_for_worker_playback(generation, source_ref)
        )

    def cancel_stream_prefetch(self):
        if self._stream_prefetch_task and not self._stream_prefetch_task.done():
            self._stream_prefetch_task.cancel()
        self._stream_prefetch_task = None

    async def _prefetch_current_track_file(self, source_url: str, expected_generation: int):
        try:
            success, result = await self.library.download_audio(source_url)
        except asyncio.CancelledError:
            return
        if not success or not isinstance(result, dict):
            return

        async with self.playback_lock:
            if expected_generation != self.playback_generation:
                return
            current = self.tracks.current
            if not isinstance(current, dict):
                return
            if current.get("source_url") != source_url:
                return
            current["file"] = result.get("file")
            current["non_cacheable"] = bool(result.get("non_cacheable"))
            # Only if this track's playback really is over (its watcher is gone). The
            # worker state alone says "joined" for ~1 s after a stream play starts,
            # and a cached file arrives faster than that: it would replay the track
            # with a bogus "finished" and a second play_id.
            watcher = self._worker_playback_task
            replay_needed = (
                self.tracks.loop_mode
                and (watcher is None or watcher.done())
                and self.worker.state != "playing"
            )
            if replay_needed:
                try:
                    await self.advance_queue(force_next=False, pre_stop=False)
                except Exception:
                    logger.exception("Failed to resume loop playback after stream prefetch")

    async def _retry_stream_track_as_file(self, track: dict) -> bool:
        source_url = track.get("source_url") if isinstance(track, dict) else None
        if not isinstance(source_url, str) or not source_url:
            return False
        success, result = await self.library.download_audio(source_url)
        if not success or not isinstance(result, dict):
            return False

        track["file"] = result.get("file")
        track["non_cacheable"] = bool(result.get("non_cacheable"))
        try:
            generation, source_ref = await self._play_track_in_worker(track, pre_stop=False)
        except Exception:
            return False

        self.current_track_started_at = asyncio.get_running_loop().time()
        self._watch_playback(generation, source_ref)
        self.arm_auto_advance(
            track.get("duration"),
            expected_generation=generation,
            expected_source=source_ref,
        )
        return True

    def _should_stream_first_idle(self) -> bool:
        if not self.config.STREAM_FIRST_IDLE:
            return False
        if self.tracks.current is not None:
            return False
        if self.tracks.queue:
            return False
        if self.worker.state == "playing":
            return False
        return True

    async def try_stream_first_idle_play(self, args: str) -> bool:
        if not self._should_stream_first_idle():
            return False

        join_task = asyncio.create_task(self.bot.join_call(self))
        resolve_task = asyncio.create_task(self.library.resolve_stream_source(args))
        try:
            join_ok, resolved = await asyncio.gather(join_task, resolve_task)
        except Exception as exc:
            logger.warning("Stream-first resolve failed, falling back to file download: %s", exc)
            return False

        if not join_ok:
            return False
        if not isinstance(resolved, tuple) or len(resolved) != 2:
            return False
        success, result = resolved
        if not success:
            return False
        if not isinstance(result, dict):
            return False

        source_url = result.get("source_url")
        if isinstance(source_url, str) and self.tracks.has_source(source_url):
            await self.say("track_already_playing_queued", prefix=self.bot._prefix)
            return True

        title = result.get("title") or "track"
        duration = result.get("duration")

        track = {
            "title": title,
            "duration": duration,
            "source_url": source_url,
            "stream_url": result.get("stream_url"),
            "non_cacheable": True,
            "artist":   result.get("artist",   ""),
            "track":    result.get("track",    ""),
            "album":    result.get("album",    ""),
            "channel":  result.get("channel",  ""),
            "uploader": result.get("uploader", ""),
        }

        previous_current = self.tracks.current
        previous_started_at = self.current_track_started_at
        self.cancel_stream_prefetch()
        generation = 0
        try:
            async with self.playback_lock:
                self.tracks.current = track
                generation, source_ref = await self._play_track_in_worker(track, pre_stop=False)
                self.current_track_started_at = asyncio.get_running_loop().time()
                self.bot._push_play_history(self.room_id, track)
                self._watch_playback(generation, source_ref)
                self.arm_auto_advance(
                    track.get("duration"),
                    expected_generation=generation,
                    expected_source=source_ref,
                )
        except Exception as exc:
            logger.warning("Stream-first playback start failed, falling back to file download: %s", exc)
            async with self.playback_lock:
                if self.tracks.current is track:
                    self.tracks.current = previous_current
                    self.current_track_started_at = previous_started_at
            return False

        await self.say("now_playing", title=display_title(track) or title)

        self.start_play_tracking(track)

        if self.config.STREAM_PREFETCH_CURRENT and isinstance(source_url, str) and source_url:
            self._stream_prefetch_task = asyncio.create_task(
                self._prefetch_current_track_file(source_url, generation)
            )
        return True

    def arm_auto_advance(
        self,
        duration: Optional[float],
        *,
        expected_generation: Optional[int] = None,
        expected_source: Optional[str] = None,
    ):
        if self.tracks.loop_mode:
            logger.info("Loop mode enabled - auto-advance disabled")
            return
        if duration is None:
            logger.warning("No duration available - auto-advance disabled for this track")
            return
        self.cancel_auto_advance()
        generation = self.playback_generation if expected_generation is None else expected_generation
        self._auto_advance_task = asyncio.create_task(
            self._auto_advance_timer(float(duration), generation, expected_source)
        )

    def _schedule_resync(self):
        """Replay the current track on a new worker process, under the playback lock.

        The restart/recovery event can arrive in the middle of a track change (a
        stop timeout inside advance_queue recovers the worker): replaying right
        away would start the track twice. If a track was started after the event,
        the new worker is already playing it.
        """
        generation = self.playback_generation

        async def resync():
            async with self.playback_lock:
                if generation != self.playback_generation:
                    logger.info("Skipping resync: a track was started after the worker came back")
                    return
                await self.sync_current_track_to_worker(announce=False)

        self._spawn_tracked(resync())

    async def sync_current_track_to_worker(self, announce: bool = True) -> bool:
        if not self.tracks.current:
            return False
        if not self.in_call:
            return False

        try:
            self.cancel_worker_playback_wait()
            # The track restarts from the beginning: close the interrupted play (it
            # isn't a finished listen) and start a new one for the scrobbler. Before
            # replaying, which clears the pause state the played time depends on.
            await self.emit_track_finished("stopped")
            await self.worker.stop_playback(wait_for_terminal=False)
            generation, source_ref = await self._play_track_in_worker(self.tracks.current, pre_stop=False)
            self.current_track_started_at = asyncio.get_running_loop().time()
            self.start_play_tracking(self.tracks.current)
            self._watch_playback(generation, source_ref)
            self.arm_auto_advance(
                self.tracks.current.get("duration"),
                expected_generation=generation,
                expected_source=source_ref,
            )
            if announce:
                await self.say("synced_current_track_call", title=self.tracks.current['title'])
            return True
        except Exception as exc:
            self.current_track_started_at = None
            logger.error("Failed to sync current track after join/recovery: %s", exc)
            if announce:
                await self.say("joined_call_but_could", exc=exc)
            return False

    def cancel_worker_playback_wait(self):
        if self._worker_playback_task is asyncio.current_task():
            # Called from the watcher itself (play_ended -> advance_queue): just forget it.
            self._worker_playback_task = None
            return
        if self._worker_playback_task and not self._worker_playback_task.done():
            self._worker_playback_task.cancel()
            logger.info("Cancelled worker playback watcher")
        self._worker_playback_task = None

    def background_load_alive(self) -> bool:
        """A playlist/saved queue is still being loaded: the queue isn't really empty."""
        return self._background_load_task is not None and not self._background_load_task.done()

    def cancel_background_load(self):
        if self._background_load_task and not self._background_load_task.done():
            self._background_load_task.cancel()
            logger.info("Cancelled background queue loader")
        self._background_load_task = None
        self.pending_sources = None
        self.pending_info = {}
        # The current track's file prefetch is left alone: play/load only add to
        # the queue, and without the file a loop replay or a failed stream would
        # need a new download. stop/leave/shutdown cancel it themselves.

    def start_background_load(self, collection_name: str, remaining_sources: list[str], **kwargs):
        self._background_load_task = asyncio.create_task(
            self._load_remaining_tracks(collection_name, remaining_sources, **kwargs)
        )

    def _is_retryable_stream_failure(self, track) -> bool:
        """True if `track` was playing from a stream URL and can still fall back to a file."""
        return (
            self.config.STREAM_RETRY_TO_FILE_ON_FAIL
            and isinstance(track, dict)
            and isinstance(track.get("stream_url"), str)
            and track.get("active_source") == track.get("stream_url")
            and isinstance(track.get("source_url"), str)
            and bool(track.get("source_url"))
            and not track.get("stream_file_retry_done")
        )

    async def _finish_failed_playback(self):
        """Drop the failed track and move on. Caller holds playback_lock."""
        self.current_track_started_at = None

        await self.emit_track_finished("error")

        if self.tracks.queue:
            await self.advance_queue(force_next=True, pre_stop=False)
            return

        if self.tracks.current is not None:
            self.tracks.current = None

    async def _recover_failed_stream(self, expected_generation: int, track: dict) -> bool:
        """A stream URL failed after ffmpeg had started (e.g. YouTube 403): play the file instead.

        The stream-first path starts a background download of the same track, so wait
        for it first; download here only if it isn't there. Returns False if the track
        still could not be played (the caller then drops it as before).
        """
        logger.warning("Stream playback failed, retrying from file: %s", track.get("title"))
        await self.say("stream_failed_retrying_from", priority="critical")

        prefetch = self._stream_prefetch_task
        if prefetch is not None and not prefetch.done():
            try:
                await asyncio.wait_for(asyncio.shield(prefetch), timeout=120)
            except asyncio.TimeoutError:
                logger.warning("Stream prefetch still running after 120s, downloading again")
            except Exception:
                logger.exception("Stream prefetch failed, downloading again")

        ok = False
        async with self.playback_lock:
            if expected_generation != self.playback_generation or self.tracks.current is not track:
                logger.info("Ignoring stream fallback (track changed while waiting)")
                return True
            try:
                file_path = track.get("file")
                if isinstance(file_path, str) and file_path and Path(file_path).is_file():
                    generation, source_ref = await self._play_track_in_worker(track, pre_stop=False)
                    self.current_track_started_at = asyncio.get_running_loop().time()
                    self._watch_playback(generation, source_ref)
                    self.arm_auto_advance(
                        track.get("duration"),
                        expected_generation=generation,
                        expected_source=source_ref,
                    )
                    ok = True
                else:
                    ok = await self._retry_stream_track_as_file(track)
            except Exception:
                logger.exception("Stream fallback to file failed")
                ok = False

        if ok:
            await self.say("now_playing", title=display_title(track))
        else:
            await self.say("stream_failed_file_fallback")
        return ok

    async def _wait_for_worker_playback(self, expected_generation: int, expected_source: Optional[str]):
        try:
            event = await self.worker.wait_for_playback_terminal(expected_source=expected_source)
        except asyncio.CancelledError:
            raise
        except Exception as exc:
            logger.error(f"Call worker playback error: {exc}")
            # A failed stream that falls back to the file gets its own short message
            # (stream_failed_retrying_from); the raw ffmpeg error with the URL is only logged.
            if (
                "InvalidState - failed to capture frame" not in str(exc)
                and not self._is_retryable_stream_failure(self.tracks.current)
            ):
                await self.say("playback_worker_error", exc=exc)
            stream_retry_track: Optional[dict] = None
            async with self.playback_lock:
                if expected_generation != self.playback_generation:
                    logger.info("Ignoring playback recovery (generation changed)")
                    return
                current = self.tracks.current
                current_source = self.track_source_ref(current)
                if expected_source and current_source and current_source != expected_source:
                    logger.info("Ignoring playback recovery (track changed)")
                    return

                self.cancel_auto_advance()
                if self._is_retryable_stream_failure(current):
                    current["stream_file_retry_done"] = True
                    stream_retry_track = current
                else:
                    await self._finish_failed_playback()
                    return

            # Outside the lock: the stream prefetch needs it to store the file.
            if await self._recover_failed_stream(expected_generation, stream_retry_track):
                return
            async with self.playback_lock:
                if (
                    expected_generation == self.playback_generation
                    and self.tracks.current is stream_retry_track
                ):
                    await self._finish_failed_playback()
            return

        if expected_generation != self.playback_generation:
            logger.info("Ignoring stale worker terminal event (generation changed)")
            return

        event_source = event.get("source") or event.get("file") or event.get("url")
        current_source = self.track_source_ref(self.tracks.current)
        if expected_source and current_source and event_source and event_source != expected_source:
            logger.info("Ignoring stale worker terminal event (track changed)")
            return

        if event.get("event") != "play_ended":
            return

        await self.emit_track_finished("finished")

        async with self.playback_lock:
            await self.advance_queue(force_next=not self.tracks.loop_mode)

    async def download_first_available_source(self, sources: list[str]) -> tuple[Optional[dict], int, int]:
        first_item: Optional[dict] = None
        first_index = -1
        failures = 0
        for index, source_url in enumerate(sources):
            success, result = await self.library.download_audio(source_url)
            if success and isinstance(result, dict):
                first_item = result
                first_index = index
                break
            failures += 1
        return first_item, first_index, failures

    def add_downloaded(self, result: dict):
        """Append a download_audio() result to the queue."""
        self.tracks.add_to_queue(
            result["file"],
            result.get("title"),
            result.get("duration"),
            source_url=result.get("source_url"),
            non_cacheable=bool(result.get("non_cacheable")),
            artist=result.get("artist", ""),
            track=result.get("track", ""),
            album=result.get("album", ""),
            channel=result.get("channel", ""),
            uploader=result.get("uploader", ""),
        )

    async def _load_remaining_tracks(
        self,
        collection_name: str,
        remaining_sources: list[str],
        *,
        dedupe_existing: bool,
        source_label: str,
        info: Optional[dict[str, dict]] = None,
    ):
        if not remaining_sources:
            return

        failures = 0
        pending = deque(remaining_sources)
        self.pending_sources = pending
        self.pending_info = dict(info or {})

        while pending:
            # Wait until the queue has no pre-downloaded tracks before fetching next.
            # The next source stays in `pending` meanwhile, so `queue` still lists it.
            while len(self.tracks.queue) >= 1:
                try:
                    await asyncio.sleep(LOADER_POLL_SECONDS)
                except asyncio.CancelledError:
                    return
            if not pending:
                break
            source_url = pending.popleft()

            if dedupe_existing and self.tracks.has_source(source_url):
                continue

            try:
                ok, result = await self.library.download_audio(source_url)
            except asyncio.CancelledError:
                return

            if not ok or not isinstance(result, dict):
                failures += 1
                continue

            async with self.playback_lock:
                src = result.get("source_url")
                if dedupe_existing and isinstance(src, str) and src and self.tracks.has_source(src):
                    continue
                self.add_downloaded(result)
                if self.tracks.current is None:
                    logger.info("Background loader: playback was idle, starting the newly loaded track")
                    await self.advance_queue(force_next=True)

        if self.pending_sources is pending:
            self.pending_sources = None
            self.pending_info = {}

        if failures:
            await self.say("failed_load_from", failures=failures, source_label=source_label, collection_name=collection_name)

    # -- leaving an empty call ---------------------------------------------------

    def cancel_alone_timer(self):
        task = self._alone_task
        self._alone_task = None
        if task and not task.done() and task is not asyncio.current_task():
            task.cancel()

    def _on_participants(self, count: int):
        """The worker's count of other users in the call changed."""
        self.call_others = count
        if count > 0 or not self.config.LEAVE_WHEN_ALONE:
            self.cancel_alone_timer()
            return
        if self._alone_task is None or self._alone_task.done():
            logger.info("Nobody else in the call in %s, leaving in %.0fs unless someone joins",
                        self.room_id, self.config.LEAVE_WHEN_ALONE_SECONDS)
            self._alone_task = asyncio.create_task(self._leave_when_alone())
            self.bot._track_task(self._alone_task)

    async def _leave_when_alone(self):
        try:
            await asyncio.sleep(self.config.LEAVE_WHEN_ALONE_SECONDS)
        except asyncio.CancelledError:
            return
        if self._alone_task is asyncio.current_task():
            self._alone_task = None
        if self.call_others == 0 and self.in_call:
            await self.bot.leave_empty_call(self)

    async def _on_call_worker_event(self, event: dict):
        event_name = event.get("event")

        if event_name == "participants":
            count = event.get("count")
            logger.info("Call participants in %s: %s %s", self.room_id, count, event.get("users"))
            if isinstance(count, int):
                self._on_participants(count)
            return

        if event_name == "worker_exited":
            # The call is gone until the rejoin, which reports participants again.
            self.cancel_alone_timer()
            self.call_others = None

        if event_name == "compatibility_notice":
            message = event.get("message")
            if isinstance(message, str) and message:
                await self.say("worker_notice", message=message)
            return

        if event_name == "e2ee_unavailable":
            logger.warning("Call audio E2EE unavailable, playing unencrypted: %s", event.get("reason"))
            await self.say("e2ee_unavailable")
            return

        if event_name == "worker_restart_attempt":
            self._restart_failed_notified = False
            await self.say(
                "call_worker_disconnected_reconnecting",
                attempt=event.get("attempt"), backoff=event.get("backoff"), priority="critical",
            )
            return

        if event_name == "worker_restarted":
            self._restart_failed_notified = False
            await self.say("call_worker_reconnected", priority="critical")
            self._schedule_resync()
            return

        if event_name == "worker_restart_failed":
            if not self._restart_failed_notified:
                self._restart_failed_notified = True
                await self.say("call_worker_could_not", prefix=self.bot._prefix, priority="critical")
            return

        if event_name == "worker_heartbeat_timeout":
            logger.warning("Call worker heartbeat timeout detected (%s)", self.room_id)
            return

        if event_name == "worker_stop_timeout":
            logger.warning("Call worker stop timeout (%s/%s)", event.get("count"), event.get("threshold"))
            return

        if event_name == "worker_recovering":
            await self.say("playback_backend_stalled_recovering", priority="critical")
            return

        if event_name == "worker_recovered":
            await self.say("call_worker_recovered", priority="critical")
            self._schedule_resync()
            return

    async def _auto_advance_timer(self, duration: float, expected_generation: int, expected_source: Optional[str]):
        try:
            total_wait = duration + self.library.auto_advance_buffer
            logger.info(
                f"Auto-advance timer set for {total_wait:.2f}s "
                f"(track: {duration:.2f}s + buffer: {self.library.auto_advance_buffer:.2f}s)"
            )
            await asyncio.sleep(total_wait)
            # Under the lock, like every other track change: otherwise a skip running
            # at the same moment starts a track and this starts another on top of it.
            async with self.playback_lock:
                if expected_generation != self.playback_generation:
                    logger.info("Skipping stale auto-advance timer (generation changed)")
                    return
                current_source = self.track_source_ref(self.tracks.current)
                if expected_source and current_source and current_source != expected_source:
                    logger.info("Skipping stale auto-advance timer (track changed)")
                    return
                await self.advance_queue(from_timer=True)
        except asyncio.CancelledError:
            logger.info("Auto-advance timer cancelled")
            raise
        except Exception as exc:
            logger.error(f"Error in auto-advance timer: {exc}")

    async def check_overrun(self):
        """Advance watchdog step: force the next track if the current one overran."""
        if self.tracks.loop_mode:
            return
        if not self.tracks.current or not self.tracks.queue:
            return
        if self.current_track_started_at is None or self.paused_at is not None:
            return
        duration = self.tracks.current.get("duration")
        if duration is None:
            return
        elapsed = asyncio.get_running_loop().time() - self.current_track_started_at
        threshold = float(duration) + float(self.library.auto_advance_buffer) + 6.0
        if elapsed < threshold:
            return
        if not self.in_call:
            return

        generation = self.playback_generation
        async with self.playback_lock:
            # A skip or the timer may have started another track while we
            # waited for the lock: that one hasn't overrun.
            if generation != self.playback_generation:
                return
            if not (self.tracks.current and self.tracks.queue):
                return
            logger.warning(
                "Advance watchdog forcing next track after %.2fs (threshold %.2fs, %s)",
                elapsed,
                threshold,
                self.room_id,
            )
            await self.advance_queue(force_next=True)

    async def advance_queue(self, from_timer: bool = False, force_next: bool = False, pre_stop: bool = True):
        """Start the next track (or replay the current one in loop mode). Caller holds playback_lock."""
        await self.emit_track_finished("finished")

        previous_current = self.tracks.current
        if from_timer:
            self._auto_advance_task = None
        else:
            self.cancel_auto_advance()
        self.cancel_worker_playback_wait()

        if force_next:
            next_track = self.tracks.get_next()
        else:
            next_track = self.tracks.get_current_or_next()

        if isinstance(previous_current, dict) and previous_current is not next_track:
            self.library.maybe_delete_track_file(previous_current, trigger="after_playback")

        if not next_track:
            self.current_track_started_at = None
            if self.background_load_alive():
                # The background loader is still fetching the next track; it starts playback itself
                await self.say("loading_next_track")
            else:
                await self.say("queue_empty")
            return

        loop_indicator = " 🔁" if self.tracks.loop_mode else ""

        if not self.in_call:
            logger.info("Playback paused: not joined in room call")
            self.current_track_started_at = None
            await self.say("playback_paused_because_bot", prefix=self.bot._prefix)
            return

        try:
            generation, current_source = await self._play_track_in_worker(next_track, pre_stop=pre_stop)
            self.current_track_started_at = asyncio.get_running_loop().time()
            self.bot._push_play_history(self.room_id, next_track)
            await self.say("now_playing_loop", title=display_title(next_track), loop_indicator=loop_indicator)

            self.start_play_tracking(next_track)

            self._watch_playback(generation, current_source)
        except Exception as exc:
            logger.error(f"Failed to send track to call worker: {exc}")
            can_retry_stream = (
                self.config.STREAM_RETRY_TO_FILE_ON_FAIL
                and isinstance(next_track, dict)
                and not next_track.get("file")
                and isinstance(next_track.get("stream_url"), str)
            )
            if can_retry_stream:
                await self.say("stream_failed_retrying_from", priority="critical")
                fallback_ok = await self._retry_stream_track_as_file(next_track)
                if fallback_ok:
                    await self.say("now_playing", title=display_title(next_track))
                    return
            self.current_track_started_at = None
            await self.say("failed_play_call", exc=exc)
            return

        self.arm_auto_advance(
            next_track.get("duration"),
            expected_generation=generation,
            expected_source=current_source,
        )

    async def skip(self):
        """Skip the current track. Caller holds playback_lock."""
        await self.emit_track_finished("skipped")
        self.cancel_worker_playback_wait()
        await self.worker.stop_playback(wait_for_terminal=False)
        await self.advance_queue(force_next=True, pre_stop=False)
