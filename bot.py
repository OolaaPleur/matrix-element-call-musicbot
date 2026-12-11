import asyncio
import json
import os
from collections import defaultdict, deque
from dataclasses import dataclass
import logging
from pathlib import Path
import random
import re
import shutil
import subprocess
import time
from typing import Awaitable, Callable, Optional

from nio import AsyncClient, AsyncClientConfig, InviteMemberEvent, MatrixRoom, MegolmEvent, RoomMessageText, UnknownEvent
from matrix_bot_common.cross_signing import ensure_cross_signing

from i18n import Translations
from config import Config
from audio_queue import AudioQueue
from call_worker_process import CallWorkerHost, RoomCallHandle
from room_player import RoomPlayer
from saved_queues import SavedQueueStore
from spotify import SpotifyError, is_spotify_link, resolve_spotify
from track_meta import display_title


logger = logging.getLogger(__name__)

# Per-device call membership: _@localpart:server_deviceId_m.call
_PER_DEVICE_CALL_STATE_KEY_RE = re.compile(r"^_(@[^:]+:[^_]+)_")
_DATA_DIR = Path(__file__).resolve().parent / "data"
SEARCH_RESULTS = 5
SEARCH_RESULTS_TTL = 300
EMIT_YIELD_MAX_SECONDS = 15  # scrobbler events wait at most this long for chat replies
QUEUE_PENDING_SHOWN = 10  # not yet loaded playlist tracks listed by `queue`


@dataclass(slots=True)
class OutboundMessage:
    room_id: str
    text: str
    html_body: Optional[str]
    priority: str


class IntegratedBot:
    """Matrix music bot core (commands, queue, call join, audio publish)."""

    def __init__(self, config: Config):
        self.config = config
        self._prefix = config.COMMAND_PREFIX
        _store_dir = Path(__file__).resolve().parent / "data" / "crypto_store"
        _store_dir.mkdir(parents=True, exist_ok=True)
        # Keep the sync position across restarts: without it every start is a
        # fresh initial sync, and a stale answer to that (its next_batch behind
        # the messages the previous process already handled) hands those
        # messages back as new on the next sync.
        self.client = AsyncClient(
            config.MATRIX_HOMESERVER,
            config.MATRIX_USER_ID,
            store_path=str(_store_dir) + "/",
            config=AsyncClientConfig(store_sync_tokens=True),
        )
        self.client.access_token = config.MATRIX_ACCESS_TOKEN
        self.first_sync_done = False
        # Commands sent before this process started are not run (second line of
        # defence next to the stored sync token; seen 2026-11-25: three old
        # `skip`s answered "join call first" right after a restart).
        self._started_at_ms = int(time.time() * 1000)

        # Downloads and the audio cache, shared by all rooms; each room's queue
        # lives in its RoomPlayer.
        self.library = AudioQueue(
            config.AUDIO_DIR,
            config.AUTO_ADVANCE_BUFFER,
            config.PREROLL_SILENCE,
            cache_mode=config.AUDIO_CACHE_MODE,
            cache_max_bytes=config.AUDIO_CACHE_MAX_BYTES,
            cache_delete_after_playback=config.AUDIO_CACHE_DELETE_AFTER_PLAYBACK,
            cache_delete_on_shutdown=config.AUDIO_CACHE_DELETE_ON_SHUTDOWN,
            search_mode=config.SEARCH_MODE,
            search_timeout_seconds=config.SEARCH_TIMEOUT_SECONDS,
            extractor_retries=config.EXTRACTOR_RETRIES,
            download_format=config.AUDIO_DOWNLOAD_FORMAT,
            audio_quality=config.AUDIO_QUALITY,
            cookies_file=config.YTDLP_COOKIES_FILE,
            proxy=config.PROXY,
        )
        self.library.in_use_tracks = self._all_queued_tracks

        # call room id -> its player (queue, timers, call worker). Created on the
        # first command for that room, dropped again when idle.
        self._players: dict[str, RoomPlayer] = {}
        # command room -> call room, after `join <room id>` from another room: the
        # commands of that room then control the other room's call.
        self._control_rooms: dict[str, str] = {}
        # Serializes the call limit check with the start of a call.
        self._join_lock = asyncio.Lock()
        self._shutting_down = False
        # call room id -> normalize_audio/fade_in_ms/volume_percent set by commands.
        self._room_audio: dict[str, dict] = {}
        self._advance_watchdog_task: Optional[asyncio.Task] = None
        self._skip_cooldown_seconds = config.SKIP_COOLDOWN_SECONDS
        self._startup_warnings: list[str] = []
        self._tool_versions: dict[str, str] = {}
        self._play_history_by_room: dict[str, deque[dict]] = defaultdict(
            lambda: deque(maxlen=max(1, self.config.HISTORY_LIMIT))
        )
        self._message_queue: asyncio.PriorityQueue[tuple[int, int, OutboundMessage]] = asyncio.PriorityQueue()
        self._message_dispatch_task: Optional[asyncio.Task] = None
        self._message_seq = 0
        self._noisy_cooldown_until: dict[tuple[str, str], float] = {}
        self._message_priority_map = {"critical": 0, "normal": 1, "noisy": 2}
        self._pending_megolm: dict[str, list[tuple[MatrixRoom, MegolmEvent]]] = defaultdict(list)
        # room_id -> {call.member state_key: user_id} for active memberships. Keyed by
        # state_key because one user has one per-device entry per device; the user
        # is in the call while any of them is active.
        self._call_memberships: dict[str, dict[str, str]] = {}
        # Scrobbler events go out in order through one background task, so playback
        # never waits on Matrix (nio retries 429s and timeouts indefinitely).
        self._emit_queue: asyncio.Queue[tuple[str, str, dict, str]] = asyncio.Queue()
        self._emit_task: Optional[asyncio.Task] = None
        self._command_tasks: set[asyncio.Task] = set()
        # room_id -> (monotonic time, result URLs) of the last `search`, for `play <n>`.
        self._search_results: dict[str, tuple[float, list[str]]] = {}
        worker_device_file = _DATA_DIR / "worker_device.json"
        self._worker_e2ee = config.WORKER_E2EE_MODE == "true" or (
            config.WORKER_E2EE_MODE == "auto" and worker_device_file.is_file()
        )
        logger.info(
            "Call audio E2EE: %s (worker.e2ee = %s%s)",
            "on" if self._worker_e2ee else "off",
            config.WORKER_E2EE_MODE,
            "" if config.WORKER_E2EE_MODE != "auto" else
            (", worker device found" if self._worker_e2ee else ", no worker device"),
        )
        logger.info("Calls at the same time: up to %d", config.WORKER_MAX_CALLS)
        # One call worker process for all calls (call_worker_process.py).
        self._worker_env = {
            "MATRIX_HOMESERVER": config.MATRIX_HOMESERVER or "",
            "MATRIX_USER_ID": config.MATRIX_USER_ID or "",
            "MATRIX_ACCESS_TOKEN": config.MATRIX_ACCESS_TOKEN or "",
            "NORMALIZE_AUDIO": "true" if config.NORMALIZE_AUDIO else "false",
            "FADE_IN_MS": str(config.FADE_IN_MS),
            "VOLUME_PERCENT": str(config.VOLUME_PERCENT),
            "WORKER_LOG_MAX_BYTES": str(config.WORKER_LOG_MAX_BYTES),
            "WORKER_LOG_BACKUPS": str(config.WORKER_LOG_BACKUPS),
            "WORKER_MEMBERSHIP_MODE": config.WORKER_MEMBERSHIP_MODE,
            "WORKER_AUDIO_CHANNELS": "2" if config.WORKER_STEREO else "1",
            "WORKER_AUDIO_BITRATE_KBPS": str(config.WORKER_AUDIO_BITRATE_KBPS),
            "WORKER_E2EE": "true" if self._worker_e2ee else "false",
            "WORKER_DEVICE_FILE": str(_DATA_DIR / "worker_device.json"),
            "WORKER_CRYPTO_STORE_FILE": str(_DATA_DIR / "worker_crypto_store.v8"),
            "WORKER_CROSS_SIGNING_KEYS_FILE": str(_DATA_DIR / "cross_signing_keys.json"),
        }
        self._worker_host = CallWorkerHost(
            Path(__file__).resolve().parent,
            max_restart_attempts=config.WORKER_MAX_RESTART_ATTEMPTS,
            heartbeat_interval=config.WORKER_HEARTBEAT_INTERVAL,
            stop_timeout_restart_threshold=config.WORKER_STOP_TIMEOUT_RESTART_THRESHOLD,
            env_overrides=self._worker_env,
        )
        if self._worker_e2ee:
            self._worker_host.join_timeout = 120.0
        self.saved_queues = SavedQueueStore(config.SAVED_QUEUES_FILE)
        self.translations = Translations(Path(__file__).resolve().parent / "locales", Path(__file__).resolve().parent / "locales" / "custom")
        if config.BOT_LANGUAGE not in self.translations.catalogs:
            logger.warning("bot.language=%r has no locale file, using English", config.BOT_LANGUAGE)
        self._room_languages_file = _DATA_DIR / "room_languages.json"
        self._room_languages = self._load_room_languages()

        self.client.add_event_callback(self.on_message, RoomMessageText)
        self.client.add_event_callback(self.on_invite, InviteMemberEvent)
        self.client.add_event_callback(self._on_megolm_event, MegolmEvent)
        self.client.add_event_callback(self._on_call_member_state, UnknownEvent)

        self._command_handlers: dict[str, Callable[[MatrixRoom, str], Awaitable[None]]] = {}
        self._register_command_handlers()

    async def _on_call_member_state(self, room: MatrixRoom, event):
        if event.source.get("type") != "org.matrix.msc3401.call.member":
            return
        content = event.source.get("content", {})
        state_key = event.source.get("state_key", "")
        if not state_key:
            return
        room_id = room.room_id

        per_device_match = _PER_DEVICE_CALL_STATE_KEY_RE.match(state_key)
        if per_device_match:
            # Per-device format: state_key = _@user:server_deviceId_m.call
            user_id = per_device_match.group(1)
            active = content.get("application") == "m.call" and bool(content)
        else:
            # Legacy format: state_key = @user:server, content has memberships list
            user_id = state_key
            memberships = content.get("memberships", [])
            active = any(m.get("application") == "m.call" for m in memberships)

        if not user_id:
            return
        logger.info("call_member state room=%s user=%s active=%s", room_id, user_id, active)
        self._set_call_membership(room_id, state_key, user_id, active)

    def _set_call_membership(self, room_id: str, state_key: str, user_id: str, active: bool):
        memberships = self._call_memberships.setdefault(room_id, {})
        if active:
            memberships[state_key] = user_id
        else:
            # Only this device's entry: an old empty entry of another device must not
            # remove a user who is still in the call (seen 2026-11-15).
            memberships.pop(state_key, None)

    @staticmethod
    def _log_emit(kind: str, resp, play_id: str, details: str):
        """One log line per scrobbler event sent, keyed by play_id like the scrobbler's own log."""
        if getattr(resp, "event_id", None):
            logger.info("Emitted %s play_id=%s %s", kind, play_id, details)
        else:
            logger.warning("Emit %s play_id=%s failed: %s (%s)", kind, play_id, resp, details)

    def get_call_participants(self, room_id: str) -> list[str]:
        participants = set(self._call_memberships.get(room_id, {}).values())
        return [u for u in participants if u != self.client.user_id]

    async def _seed_call_participants_from_state(self):
        """Populate _call_memberships from current room state after initial sync.

        matrix-nio only fires UnknownEvent callbacks for timeline events, not for
        the state snapshot delivered in the initial sync. This method queries the
        current state directly so a bot restart doesn't lose participant tracking.
        """
        for room_id in list(self.client.rooms):
            try:
                resp = await self.client.room_get_state(room_id)
            except Exception as exc:
                logger.warning("_seed_call_participants: room_get_state failed for %s: %s", room_id, exc)
                continue
            if not hasattr(resp, "events"):
                continue
            for evt in resp.events:
                if evt.get("type") != "org.matrix.msc3401.call.member":
                    continue
                content = evt.get("content", {})
                state_key = evt.get("state_key", "")
                if not state_key:
                    continue
                per_device_match = _PER_DEVICE_CALL_STATE_KEY_RE.match(state_key)
                if per_device_match:
                    user_id = per_device_match.group(1)
                    active = content.get("application") == "m.call" and bool(content)
                else:
                    user_id = state_key
                    memberships = content.get("memberships", [])
                    active = any(m.get("application") == "m.call" for m in memberships)
                if not user_id:
                    continue
                self._set_call_membership(room_id, state_key, user_id, active)
                if active:
                    logger.info("seed call_participants: room=%s user=%s active=True", room_id, user_id)

    def _queue_emit(self, room_id: str, event_type: str, content: dict, details: str):
        if not self.config.SCROBBLER_EVENTS:
            return
        self._emit_queue.put_nowait((room_id, event_type, content, details))

    async def _emit_loop(self):
        while True:
            room_id, event_type, content, details = await self._emit_queue.get()
            kind = event_type.rsplit(".", 1)[-1]
            # Chat replies first: both share the account's send rate limit, and a
            # scrobbler event can wait a few seconds while a command's reply can't.
            try:
                await asyncio.wait_for(self._message_queue.join(), timeout=EMIT_YIELD_MAX_SECONDS)
            except asyncio.TimeoutError:
                pass
            try:
                # Unverified devices: nio counts only devices verified in nio itself,
                # cross-signing doesn't count; refusing them would drop the event.
                resp = await asyncio.wait_for(
                    self.client.room_send(
                        room_id=room_id,
                        message_type=event_type,
                        content=content,
                        ignore_unverified_devices=True,
                    ),
                    timeout=120,
                )
                self._log_emit(kind, resp, content.get("play_id"), details)
            except asyncio.CancelledError:
                raise
            except Exception as exc:
                logger.warning("Emit %s play_id=%s failed: %r (%s)", kind, content.get("play_id"), exc, details)
            finally:
                self._emit_queue.task_done()

    def _start_message_dispatcher(self):
        if self._message_dispatch_task and not self._message_dispatch_task.done():
            return
        self._message_dispatch_task = asyncio.create_task(self._message_dispatch_loop())

    async def _stop_message_dispatcher(self):
        task = self._message_dispatch_task
        if not task:
            return
        task.cancel()
        try:
            await task
        except asyncio.CancelledError:
            pass
        self._message_dispatch_task = None

    def _should_emit_message(self, text: str, priority: str) -> bool:
        if priority == "critical":
            return True
        if not self.config.QUIET_MODE:
            return True
        if priority == "noisy":
            return False
        return True

    async def _queue_message(self, room_id: str, text: str, *, html_body: Optional[str], priority: str):
        if not self._should_emit_message(text, priority):
            return
        if priority == "noisy":
            key = (room_id, text)
            now = asyncio.get_running_loop().time()
            cool_until = self._noisy_cooldown_until.get(key)
            if cool_until is not None and now < cool_until:
                return
            self._noisy_cooldown_until[key] = now + 2.5
        self._message_seq += 1
        msg = OutboundMessage(room_id=room_id, text=text, html_body=html_body, priority=priority)
        await self._message_queue.put((self._message_priority_map[priority], self._message_seq, msg))

    async def _message_dispatch_loop(self):
        try:
            while True:
                _, _, msg = await self._message_queue.get()
                try:
                    await self._send_message_now(msg.room_id, msg.text, html_body=msg.html_body)
                except Exception as exc:
                    logger.error("Error sending message: %s", exc)
                finally:
                    self._message_queue.task_done()
        except asyncio.CancelledError:
            raise

    async def _send_message_now(self, room_id: str, text: str, *, html_body: Optional[str] = None):
        content = {"msgtype": "m.text", "body": text}
        if self.config.RICH_FORMATTING and html_body:
            content["format"] = "org.matrix.custom.html"
            content["formatted_body"] = html_body
        await self.client.room_send(room_id, message_type="m.room.message", content=content, ignore_unverified_devices=True)

    def _ensure_advance_watchdog(self):
        if self._advance_watchdog_task and not self._advance_watchdog_task.done():
            return
        self._advance_watchdog_task = asyncio.create_task(self._advance_watchdog_loop())

    def _cancel_advance_watchdog(self):
        if self._advance_watchdog_task and not self._advance_watchdog_task.done():
            self._advance_watchdog_task.cancel()
            logger.info("Cancelled advance watchdog")
        self._advance_watchdog_task = None

    async def _advance_watchdog_loop(self):
        while True:
            await asyncio.sleep(4.0)
            self._drop_idle_players()
            for player in list(self._players.values()):
                try:
                    await player.check_overrun()
                except asyncio.CancelledError:
                    raise
                except Exception as exc:
                    logger.error("Advance watchdog error (%s): %s", player.room_id, exc)

    @staticmethod
    def _format_duration(seconds: Optional[float]) -> str:
        # Clock format: the same in every language, nothing to translate.
        if seconds is None:
            return "?"
        total = int(round(max(0.0, seconds)))
        hours, rem = divmod(total, 3600)
        minutes, secs = divmod(rem, 60)
        if hours > 0:
            return f"{hours}:{minutes:02d}:{secs:02d}"
        return f"{minutes}:{secs:02d}"

    @classmethod
    def _format_track_line(cls, prefix: str, track: dict) -> str:
        duration = track.get("duration")
        duration_str = f" [{cls._format_duration(duration)}]" if duration is not None else ""
        return f"{prefix}{display_title(track)}{duration_str}"

    @staticmethod
    def _format_bytes(num_bytes: int) -> str:
        size = float(max(0, int(num_bytes)))
        units = ["B", "KB", "MB", "GB", "TB"]
        unit_index = 0
        while size >= 1024.0 and unit_index < len(units) - 1:
            size /= 1024.0
            unit_index += 1
        if unit_index == 0:
            return f"{int(size)} {units[unit_index]}"
        return f"{size:.1f} {units[unit_index]}"

    @staticmethod
    def _sum_known_durations(tracks: list[dict]) -> Optional[float]:
        total = 0.0
        for track in tracks:
            duration = track.get("duration") if isinstance(track, dict) else None
            if duration is None:
                return None
            total += float(duration)
        return total

    def _load_room_languages(self) -> dict[str, str]:
        try:
            data = json.loads(self._room_languages_file.read_text(encoding="utf-8"))
            return {str(k): str(v) for k, v in data.items()} if isinstance(data, dict) else {}
        except FileNotFoundError:
            return {}
        except (OSError, ValueError) as exc:
            logger.warning("Could not read %s: %s", self._room_languages_file, exc)
            return {}

    def _save_room_languages(self):
        tmp = self._room_languages_file.with_suffix(".tmp")
        tmp.parent.mkdir(parents=True, exist_ok=True)
        tmp.write_text(json.dumps(self._room_languages, indent=2, sort_keys=True), encoding="utf-8")
        os.replace(tmp, self._room_languages_file)

    def _room_language(self, room_id: Optional[str]) -> str:
        language = self._room_languages.get(room_id or "") or self.config.BOT_LANGUAGE
        return language if language in self.translations.catalogs else "en"

    def _t(self, room_id: Optional[str], key: str, /, **values) -> str:
        """A chat message in the room's language (see i18n.py, locales/)."""
        return self.translations.text(self._room_language(room_id), key, **values)

    def _language_label(self, code: str) -> str:
        name = self.translations.names.get(code, code)
        return f"{name} ({code})" if name != code else code

    def _help_text(self, room_id: str) -> str:
        return self._t(room_id, "help", prefix=self._prefix, results=SEARCH_RESULTS)

    def _safe_config_text(self) -> str:
        lines = [
            "⚙️ Active config",
            f"Config file: {self.config.config_file}",
            f"Audio dir: {self.config.AUDIO_DIR}",
            f"Saved queues: {self.config.SAVED_QUEUES_FILE}",
            f"Pre-roll silence: {self.config.PREROLL_SILENCE:.1f}s",
            f"Auto-advance buffer: {self.config.AUTO_ADVANCE_BUFFER:.1f}s",
            f"Normalize audio: {'On' if self.config.NORMALIZE_AUDIO else 'Off'}",
            f"Fade-in: {self.config.FADE_IN_MS}ms",
            f"Volume: {self.config.VOLUME_PERCENT}%",
            f"Scrobbler events: {'On' if self.config.SCROBBLER_EVENTS else 'Off'}",
            f"Cache mode: {self.config.AUDIO_CACHE_MODE}",
            f"Cache max size: {self._format_bytes(self.config.AUDIO_CACHE_MAX_BYTES)}",
            f"Delete after playback: {'On' if self.config.AUDIO_CACHE_DELETE_AFTER_PLAYBACK else 'Off'}",
            f"Delete on shutdown: {'On' if self.config.AUDIO_CACHE_DELETE_ON_SHUTDOWN else 'Off'}",
            f"Search mode: {self.config.SEARCH_MODE}",
            f"Search timeout: {self.config.SEARCH_TIMEOUT_SECONDS:.1f}s",
            f"Extractor retries: {self.config.EXTRACTOR_RETRIES}",
            f"Download format: {self.config.AUDIO_DOWNLOAD_FORMAT}",
            f"Audio quality: {self.config.AUDIO_QUALITY}",
            f"Stream first when idle: {'On' if self.config.STREAM_FIRST_IDLE else 'Off'}",
            f"Stream prefetch current: {'On' if self.config.STREAM_PREFETCH_CURRENT else 'Off'}",
            (
                "Stream retry to file on fail: "
                f"{'On' if self.config.STREAM_RETRY_TO_FILE_ON_FAIL else 'Off'}"
            ),
            f"Skip cooldown: {self.config.SKIP_COOLDOWN_SECONDS:.1f}s",
            f"Worker restarts: {self.config.WORKER_MAX_RESTART_ATTEMPTS}",
            f"Worker heartbeat: {self.config.WORKER_HEARTBEAT_INTERVAL:.1f}s",
            f"Stop-timeout recovery: {self.config.WORKER_STOP_TIMEOUT_RESTART_THRESHOLD}",
            f"Worker membership mode: {self.config.WORKER_MEMBERSHIP_MODE}",
            f"Call audio: {'stereo' if self.config.WORKER_STEREO else 'mono'}, "
            f"{f'{self.config.WORKER_AUDIO_BITRATE_KBPS} kbps' if self.config.WORKER_AUDIO_BITRATE_KBPS else 'default bitrate'}",
            f"Call audio E2EE: {'On' if self._worker_e2ee else 'Off'} ({self.config.WORKER_E2EE_MODE})",
            f"Calls at the same time: {self.config.WORKER_MAX_CALLS}",
            f"Playlist max tracks/request: {self.config.PLAYLIST_MAX_TRACKS_PER_REQUEST}",
            f"Playlist background concurrency: {self.config.PLAYLIST_BACKGROUND_LOAD_CONCURRENCY}",
            f"History limit: {self.config.HISTORY_LIMIT}",
            (
                f"Auto-accept invites: trusted: {', '.join(self.config.AUTO_ACCEPT_INVITES_FROM)}"
                if self.config.AUTO_ACCEPT_INVITES_FROM
                else f"Auto-accept invites: {'On' if self.config.AUTO_ACCEPT_INVITES else 'Off'}"
            ),
            f"Progress messages: {'On' if self.config.SHOW_PROGRESS_MESSAGES else 'Off'}",
            f"Quiet mode: {'On' if self.config.QUIET_MODE else 'Off'}",
            f"Log level: {self.config.LOG_LEVEL}",
            f"Log file: {self.config.LOG_FILE}",
            f"Clean log: {self.config.CLEAN_LOG_FILE if self.config.CLEAN_LOG_ENABLED else 'Off'}",
        ]
        if self.config.AUDIO_CACHE_MAX_BYTES_CLAMPED:
            lines.append(
                "Cache max was below 200MB, clamped to minimum 200MB for size_lru stability"
            )
        return "\n".join(lines)

    def _default_config_text(self) -> str:
        return Config.defaults_text()

    def _push_play_history(self, room_id: str, track: dict):
        if not room_id or not isinstance(track, dict):
            return
        title = track.get("title")
        if not isinstance(title, str) or not title:
            return
        self._play_history_by_room[room_id].appendleft(
            {
                "title": title,
                "duration": track.get("duration"),
                "at": int(time.time()),
            }
        )

    # -- rooms and their players ------------------------------------------------

    def _new_worker(self, room_id: str) -> RoomCallHandle:
        return self._worker_host.handle(room_id)

    def _all_queued_tracks(self) -> list[dict]:
        """Every room's current and upcoming tracks: their cache files stay."""
        tracks: list[dict] = []
        for player in self._players.values():
            tracks.extend(player.tracks.tracks())
        return tracks

    def _track_task(self, task: asyncio.Task):
        self._command_tasks.add(task)
        task.add_done_callback(self._command_tasks.discard)

    def _call_room_for(self, room_id: str) -> str:
        """The call a command from `room_id` controls: its own, or the one `join <room>` started."""
        target = self._control_rooms.get(room_id)
        if target and target in self._players and self._players[target].wants_call:
            return target
        if target:
            self._control_rooms.pop(room_id, None)
        return room_id

    def _player(self, room_id: str) -> RoomPlayer:
        """The player of the call a command from `room_id` controls, created if needed."""
        call_room = self._call_room_for(room_id)
        player = self._players.get(call_room)
        if player is None:
            player = RoomPlayer(self, call_room, self._new_worker(call_room))
            self._players[call_room] = player
        player.last_used = time.monotonic()
        return player

    async def leave_empty_call(self, player: RoomPlayer):
        """[worker] leave_when_alone: nobody else was in the call for a while."""
        async with self._join_lock:
            if not player.in_call or player.call_others != 0:
                return
            logger.info("Leaving the call in %s: nobody else in it", player.room_id)
            await player.leave()
        # Tell the call room and every room whose commands were bound to it.
        rooms = [player.room_id] + [r for r, target in self._control_rooms.items() if target == player.room_id]
        for room_id in rooms:
            self._control_rooms.pop(room_id, None)
            await self.send_message(room_id, self._t(
                room_id, "left_call_alone", prefix=self._prefix,
            ))

    def _drop_idle_players(self):
        for room_id, player in list(self._players.items()):
            if player.idle:
                del self._players[room_id]

    @property
    def max_calls(self) -> int:
        return self.config.WORKER_MAX_CALLS

    def _active_calls(self) -> list[RoomPlayer]:
        return [p for p in self._players.values() if p.wants_call]

    async def join_call(
        self, player: RoomPlayer, *, announce_if_already_joined: bool = False, reply_room: Optional[str] = None
    ) -> bool:
        """Join `player`'s call unless the bot is already in `max_calls` other calls.

        The refusal goes to `reply_room` (default: the player's room).
        """
        if player.in_call:
            return await player.join(announce_if_already_joined=announce_if_already_joined)
        async with self._join_lock:
            if await self._refuse_at_call_limit(player, reply_room):
                return False
            # Counts towards the limit from here on, before the worker is up.
            player.worker.reserve(player.room_id)
        return await player.join(announce_if_already_joined=announce_if_already_joined)

    async def _refuse_at_call_limit(self, player: RoomPlayer, reply_room: Optional[str] = None) -> bool:
        """True (and a message) if `player` isn't in a call and the bot is in `max_calls` others."""
        if player.wants_call:
            return False
        busy = [p for p in self._active_calls() if p is not player]
        if len(busy) < self.max_calls:
            return False
        to = reply_room or player.room_id
        await self.send_message(to, self._t(
            to,
            "call_limit_reached",
            count=self.max_calls,
            rooms=", ".join(self._room_label(p.room_id) for p in busy),
            prefix=self._prefix,
        ))
        return True

    def _room_label(self, room_id: str) -> str:
        room = self.client.rooms.get(room_id)
        name = room.display_name if room else ""
        return f"{name} ({room_id})" if name and name != room_id else room_id

    async def _require_joined_in_room_call(self, room_id: str, command_name: str) -> Optional[RoomPlayer]:
        """The player of this room's call, or None (and a hint) if the bot isn't in it."""
        player = self._players.get(self._call_room_for(room_id))
        if player is not None and player.worker.running:
            return player
        await self.send_message(
            room_id,
            self._t(room_id, "join_call_first_with", prefix=self._prefix, command_name=command_name),
        )
        return None

    @staticmethod
    def _parse_int_arg(raw: str) -> Optional[int]:
        try:
            return int(raw)
        except ValueError:
            return None

    async def _on_megolm_event(self, room: MatrixRoom, event: MegolmEvent):
        pending = self._pending_megolm[event.session_id]
        pending.append((room, event))
        try:
            await self.client.request_room_key(event)
        except Exception as exc:
            logger.debug("request_room_key failed for %s: %s", room.room_id, exc)
        if len(pending) == 1:
            asyncio.create_task(self._retry_megolm_decrypt(event.session_id))

    async def _retry_megolm_decrypt(self, session_id: str):
        for delay in (3, 8, 20, 60):
            await asyncio.sleep(delay)
            if session_id not in self._pending_megolm:
                return
            room, probe = self._pending_megolm[session_id][0]
            try:
                self.client.decrypt_event(probe)
            except Exception:
                continue
            pending = self._pending_megolm.pop(session_id)
            for r, ev in pending:
                try:
                    decrypted = self.client.decrypt_event(ev)
                    if isinstance(decrypted, RoomMessageText):
                        await self.on_message(r, decrypted)
                except Exception as exc:
                    logger.debug("E2EE retry: failed to decrypt %s: %s", ev.event_id, exc)
            return
        self._pending_megolm.pop(session_id, None)
        logger.debug("E2EE: key for session %s never arrived, giving up", session_id)

    async def _restore_e2ee_login(self) -> Optional[str]:
        """Load the crypto store before the first sync, so it can decrypt. Returns the device ID."""
        device_id_file = _DATA_DIR / "device_id"
        try:
            stored = device_id_file.read_text(encoding="utf-8").strip() if device_id_file.exists() else ""
        except OSError:
            stored = ""

        # A 5xx (homeserver restarting) comes back as an error response, not an
        # exception; without the crypto store the bot couldn't read encrypted rooms
        # until the next restart. Retry, then trust the stored device id.
        device_id = user_id = None
        for delay in (2, 4, 8, 16, 0):
            try:
                response = await self.client.whoami()
                device_id = getattr(response, "device_id", None)
                user_id = getattr(response, "user_id", None)
            except Exception as exc:
                response = exc
            if device_id and user_id:
                break
            logger.warning("E2EE setup: whoami failed (%s)%s", response, f", retrying in {delay}s" if delay else "")
            if delay:
                await asyncio.sleep(delay)
        if device_id and user_id:
            logger.info("E2EE: whoami ok user_id=%s device_id=%s", user_id, device_id)
        elif stored:
            device_id, user_id = stored, self.config.MATRIX_USER_ID
            logger.warning("E2EE: using the stored device_id %s", device_id)
        else:
            logger.warning("E2EE setup: no device_id, skipping E2EE")
            return None

        # data/device_id is read by scripts/rotate_access_token.py.
        try:
            if stored and stored != device_id:
                logger.warning("E2EE: device_id changed from %s to %s — crypto store may be stale", stored, device_id)
            if stored != device_id:
                device_id_file.write_text(device_id, encoding="utf-8")
        except OSError as exc:
            logger.warning("E2EE: could not persist device_id (%s), continuing", exc)

        try:
            self.client.restore_login(user_id, device_id, self.config.MATRIX_ACCESS_TOKEN)
        except Exception as exc:
            logger.warning("E2EE: restore_login failed (%s), skipping E2EE", exc)
            return None
        if self.client.should_upload_keys:
            try:
                upload = await self.client.keys_upload()
                logger.info("E2EE: keys_upload one_time_key_counts=%s", getattr(upload, "one_time_key_counts", upload))
            except Exception as exc:
                logger.warning("E2EE: keys_upload failed: %s", exc)
        # A worker process started from here on gets it (CallWorkerHost keeps this dict).
        self._worker_env["MATRIX_DEVICE_ID"] = device_id
        return device_id

    async def _finish_e2ee_setup(self, device_id: str):
        """After the first sync: device keys, cross-signing, room keys for joined rooms."""
        try:
            await self.client.keys_query()
        except Exception as exc:
            logger.debug("E2EE: keys_query skipped: %s", exc)

        try:
            await ensure_cross_signing(
                homeserver=self.config.MATRIX_HOMESERVER,
                token=self.config.MATRIX_ACCESS_TOKEN,
                user_id=self.client.user_id,
                device_id=device_id,
                data_dir=_DATA_DIR,
            )
        except Exception as exc:
            logger.warning("E2EE: cross-signing setup failed: %s", exc)

        for room_id, room_obj in self.client.rooms.items():
            if room_obj.encrypted:
                try:
                    await self.client.share_group_session(room_id, ignore_unverified_devices=True)
                    logger.info("E2EE: shared group session for room %s", room_id)
                except Exception as exc:
                    logger.warning("E2EE: share_group_session failed for %s: %s", room_id, exc)
        logger.info("E2EE setup complete device_id=%s", device_id)

    async def on_invite(self, room: MatrixRoom, event: InviteMemberEvent):
        trusted = self.config.AUTO_ACCEPT_INVITES_FROM
        if trusted:
            if event.sender not in trusted:
                logger.info(
                    "Ignoring invite from %s to %s (not in auto_accept_invites_from)",
                    event.sender, room.room_id,
                )
                return
        elif not self.config.AUTO_ACCEPT_INVITES:
            logger.info("Invite received for %s but auto-accept is disabled", room.room_id)
            return

        logger.info("Invited to %s by %s", room.display_name, event.sender)
        await self.client.join(room.room_id)
        joined_room = self.client.rooms.get(room.room_id)
        if joined_room and joined_room.encrypted:
            try:
                await self.client.share_group_session(room.room_id, ignore_unverified_devices=True)
                logger.info("E2EE: shared group session for newly joined room %s", room.room_id)
            except Exception as exc:
                logger.warning("E2EE: share_group_session on invite failed for %s: %s", room.room_id, exc)
        await self.send_message(
            room.room_id,
            self._t(room.room_id, "bot_ready", prefix=self._prefix),
        )

    def _register_command_handlers(self):
        commands = [
            "help",
            "config",
            "defaults",
            "join",
            "leave",
            "play",
            "playnext",
            "search",
            "remove",
            "lang",
            "queue",
            "nowplaying",
            "diag",
            "audio",
            "normalize",
            "fadein",
            "volume",
            "history",
            "save",
            "queues",
            "deletequeue",
            "renamequeue",
            "load",
            "skip",
            "loop",
            "shuffle",
            "pause",
            "resume",
            "stop",
            "status",
        ]
        for command_name in commands:
            self._command_handlers[command_name] = (
                lambda room, args, cmd=command_name: self._handle_command_internal(room, cmd, args)
            )

    async def handle_command(self, room: MatrixRoom, message: str):
        rest = message.strip()[len(self._prefix):].strip()
        parts = rest.split(maxsplit=1)
        if not parts:
            return
        command = parts[0].lower()
        args = parts[1] if len(parts) > 1 else ""

        aliases = {
            "h":    "help",
            "j":    "join",
            "lv":   "leave",
            "p":    "play",
            "pn":   "playnext",
            "next": "playnext",
            "sr":   "search",
            "find": "search",
            "rm":   "remove",
            "language": "lang",
            "q":    "queue",
            "np":   "nowplaying",
            "d":    "diag",
            "a":    "audio",
            "norm": "normalize",
            "fi":   "fadein",
            "v":    "volume",
            "hist": "history",
            "s":    "skip",
            "lp":   "loop",
            "ps":   "pause",
            "unpause": "resume",
            "rs":   "resume",
            "sh":   "shuffle",
            "random": "shuffle",
            "rnd":  "shuffle",
            "x":    "stop",
            "st":   "status",
            "sv":   "save",
            "ld":   "load",
            "qs":   "queues",
            "dq":   "deletequeue",
            "rq":   "renamequeue",
            "cfg":  "config",
            "df":   "defaults",
        }
        command = aliases.get(command, command)
        handler = self._command_handlers.get(command)
        if handler is None:
            await self.send_message(room.room_id, self._t(room.room_id, "unknown_command_help", prefix=self._prefix), priority="normal")
            return
        if command == "load":
            # Replaces the queue: one at a time with `play` (which takes this lock itself).
            async with self._player(room.room_id).play_request_lock:
                await handler(room, args)
            return
        await handler(room, args)

    async def _handle_command_internal(self, room: MatrixRoom, command: str, args: str):

        if command == "help":
            await self.send_message(room.room_id, self._help_text(room.room_id))
            return

        if command == "config":
            await self.send_message(room.room_id, self._safe_config_text())
            return

        if command == "defaults":
            await self.send_message(room.room_id, self._default_config_text())
            return

        if command == "join":
            target = args.strip() if args and args.strip().startswith("!") and ":" in args else None
            if target and target != room.room_id:
                # Join another room's call; this room's commands then control it.
                player = self._players.get(target)
                if player is None:
                    player = self._players[target] = RoomPlayer(self, target, self._new_worker(target))
                player.last_used = time.monotonic()
                if player.in_call:
                    await self.send_message(room.room_id, self._t(room.room_id, "already_joined_call", target=target))
                elif not player.worker.available:
                    await self.send_message(room.room_id, self._t(room.room_id, "call_worker_missing"))
                elif await self.join_call(player, reply_room=room.room_id):
                    self._control_rooms[room.room_id] = target
                    await self.send_message(room.room_id, self._t(room.room_id, "joined_call_in", target=target))
                # A failed join was reported already (call limit here, worker error there).
            else:
                await self.join_call(self._player(room.room_id), announce_if_already_joined=True)
            return

        if command == "leave":
            player = self._players.get(self._call_room_for(room.room_id))
            if player is None or not player.wants_call:
                await self.send_message(room.room_id, self._t(room.room_id, "not_currently_call"))
                return
            await player.leave()
            self._control_rooms.pop(room.room_id, None)
            await self.send_message(room.room_id, self._t(room.room_id, "left_element_call"))
            return

        if command == "lang":
            r = room.room_id
            code = args.strip().lower()
            available = ", ".join(self._language_label(c) for c in self.translations.languages)
            if not code:
                await self.send_message(r, self._t(
                    r, "lang_current", language=self._language_label(self._room_language(r)),
                    available=available, prefix=self._prefix, default=self.config.BOT_LANGUAGE,
                ))
                return
            if code == "default":
                self._room_languages.pop(r, None)
                self._save_room_languages()
                await self.send_message(r, self._t(r, "lang_reset", language=self._language_label(self._room_language(r))))
                return
            if code not in self.translations.catalogs:
                await self.send_message(r, self._t(r, "lang_unknown", code=code, available=available))
                return
            self._room_languages[r] = code
            self._save_room_languages()
            await self.send_message(r, self._t(r, "lang_set", language=self._language_label(code)))
            return

        if command == "search":
            if not args:
                await self.send_message(room.room_id, self._t(room.room_id, "usage_search_query", prefix=self._prefix))
                return
            ok, results = await self.library.search(args, SEARCH_RESULTS)
            if not ok:
                await self.send_message(room.room_id, self._t(room.room_id, "search_failed", results=results))
                return
            if not results:
                await self.send_message(room.room_id, self._t(room.room_id, "no_results_found"))
                return
            self._search_results[room.room_id] = (time.monotonic(), [r["url"] for r in results])
            lines = [f"🔎 {args}", ""]
            for idx, r in enumerate(results, 1):
                duration = f" [{self._format_duration(r['duration'])}]" if r.get("duration") else ""
                channel = f" · {r['channel']}" if r.get("channel") else ""
                lines.append(f"{idx}. {r['title']}{duration}{channel}")
            lines += ["", self._t(room.room_id, "search_pick_hint", prefix=self._prefix, minutes=SEARCH_RESULTS_TTL // 60)]
            await self.send_message(room.room_id, "\n".join(lines))
            return

        if command == "remove":
            try:
                position = int(args.strip())
            except ValueError:
                await self.send_message(room.room_id, self._t(room.room_id, "usage_remove_position_from", prefix=self._prefix))
                return
            player = self._player(room.room_id)
            async with player.playback_lock:
                if not 1 <= position <= len(player.tracks.queue):
                    await self.send_message(room.room_id, self._t(room.room_id, "no_track_at_position", position=position))
                    return
                removed = player.tracks.queue[position - 1]
                del player.tracks.queue[position - 1]
                self.library.maybe_delete_track_file(removed, trigger="after_playback")
            await self.send_message(room.room_id, self._t(room.room_id, "removed", title=display_title(removed) or removed.get('title')))
            return

        if command in ("play", "playnext"):
            # playnext: the track goes to the front of the queue instead of the end.
            front = command == "playnext"
            if not args:
                await self.send_message(room.room_id, self._t(room.room_id, "usage_audio_url_query", prefix=self._prefix, command=command))
                return
            if args.strip().isdigit() and room.room_id in self._search_results:
                searched_at, urls = self._search_results[room.room_id]
                index = int(args.strip())
                if time.monotonic() - searched_at <= SEARCH_RESULTS_TTL and 1 <= index <= len(urls):
                    args = urls[index - 1]

            player = self._player(room.room_id)
            # Before any download: it would be for nothing (join_call checks again).
            if await self._refuse_at_call_limit(player, room.room_id):
                return
            async with player.play_request_lock:
                player.cancel_background_load()

                playlist_ok = False
                playlist_info: dict | None = None

                # Spotify audio is DRM-protected: read title/artists from Spotify,
                # then search YouTube like a plain text query.
                if is_spotify_link(args):
                    try:
                        spotify_item = await resolve_spotify(args)
                    except SpotifyError as exc:
                        await self.send_message(room.room_id, self._t(room.room_id, "spotify_error", exc=exc))
                        return
                    if spotify_item.kind == "track":
                        spotify_track = spotify_item.tracks[0]
                        await self.send_message(
                            room.room_id,
                            self._t(room.room_id, "spotify_searching_youtube", display=spotify_track.display),
                            priority="noisy",
                        )
                        args = spotify_track.query
                    else:
                        playlist_ok = True
                        playlist_info = {
                            "is_playlist": True,
                            "title": spotify_item.name,
                            "entries": [t.query for t in spotify_item.tracks],
                        }
                elif self.library.looks_like_url(args) and not self.library.is_single_video_url(
                    self.library.normalize_media_url(args)
                ):
                    # A plain video link can't be a playlist: skip the yt-dlp probe.
                    resolved_ok, resolved = await self.library.resolve_playlist_entries(args)
                    if resolved_ok and isinstance(resolved, dict) and resolved.get("is_playlist"):
                        playlist_ok = True
                        playlist_info = resolved

                if playlist_ok and front:
                    await self.send_message(room.room_id, self._t(room.room_id, "playnext_takes_single_track", prefix=self._prefix))
                    return

                if not playlist_ok:
                    streamed = await player.try_stream_first_idle_play(args)
                    if streamed:
                        return

                if not await self.join_call(player):
                    return

                if playlist_ok and isinstance(playlist_info, dict):
                    entries = playlist_info.get("entries")
                    if not isinstance(entries, list) or not entries:
                        await self.send_message(room.room_id, self._t(room.room_id, "could_not_find_playable"))
                        return

                    playlist_name_raw = playlist_info.get("title")
                    playlist_name = playlist_name_raw if isinstance(playlist_name_raw, str) and playlist_name_raw else "playlist"

                    unique_sources: list[str] = []
                    seen_sources: set[str] = set()
                    for source in entries:
                        if not isinstance(source, str) or not source:
                            continue
                        if source in seen_sources:
                            continue
                        seen_sources.add(source)
                        unique_sources.append(source)

                    over_limit_skipped = 0
                    max_tracks = self.config.PLAYLIST_MAX_TRACKS_PER_REQUEST
                    if len(unique_sources) > max_tracks:
                        over_limit_skipped = len(unique_sources) - max_tracks
                        unique_sources = unique_sources[:max_tracks]

                    filtered_sources = [src for src in unique_sources if not player.tracks.has_source(src)]
                    skipped_existing = len(unique_sources) - len(filtered_sources)
                    if not filtered_sources:
                        await self.send_message(
                            room.room_id,
                            self._t(room.room_id, "all_tracks_from_are", playlist_name=playlist_name),
                        )
                        return

                    await self.send_message(room.room_id, self._t(room.room_id, "loading_playlist", playlist_name=playlist_name))

                    first_item, first_index, failures = await player.download_first_available_source(filtered_sources)

                    if first_item is None:
                        await self.send_message(room.room_id, self._t(room.room_id, "could_not_load_any", name=playlist_name))
                        return

                    async with player.playback_lock:
                        had_current = player.tracks.current is not None or player.worker.state == "playing"
                        player.add_downloaded(first_item)
                        if not had_current:
                            await player.advance_queue(force_next=True)

                    loaded_count = 1
                    remaining_sources = [src for idx, src in enumerate(filtered_sources) if idx != first_index]
                    if remaining_sources:
                        player.start_background_load(
                            playlist_name,
                            remaining_sources,
                            dedupe_existing=True,
                            source_label="playlist",
                            info=playlist_info.get("info"),
                        )

                    total_tracks = loaded_count + len(remaining_sources)
                    r = room.room_id
                    summary = [self._t(r, "playlist_loaded", name=playlist_name, count=total_tracks)]
                    if skipped_existing:
                        summary.append(self._t(r, "playlist_skipped_queued", count=skipped_existing))
                    if over_limit_skipped:
                        summary.append(self._t(
                            r, "playlist_skipped_limit",
                            limit=self.config.PLAYLIST_MAX_TRACKS_PER_REQUEST, count=over_limit_skipped,
                        ))
                    if failures:
                        summary.append(self._t(r, "playlist_failed", count=failures))
                    await self.send_message(room.room_id, "\n".join(summary))
                    return

                if self.config.SHOW_PROGRESS_MESSAGES:
                    if not self.library.looks_like_url(args):
                        asyncio.create_task(self.send_message(room.room_id, self._t(room.room_id, "searching", args=args), priority="noisy"))
                    asyncio.create_task(self.send_message(room.room_id, self._t(room.room_id, "downloading"), priority="noisy"))

                success, result = await self.library.download_audio(args)
                if not success:
                    await self.send_message(room.room_id, self._t(room.room_id, "download_failed", result=result))
                    return

                if not isinstance(result, dict):
                    await self.send_message(room.room_id, self._t(room.room_id, "download_failed_invalid_download"))
                    return

                title = result["title"]
                source_url = result.get("source_url")

                if isinstance(source_url, str) and player.tracks.has_source(source_url):
                    await self.send_message(
                        room.room_id,
                        self._t(room.room_id, "track_already_playing_queued", prefix=self._prefix),
                    )
                    return

                queued_message = None
                should_advance = False
                async with player.playback_lock:
                    had_current = player.tracks.current is not None or player.worker.state == "playing"
                    player.add_downloaded(result)
                    if front and had_current:
                        player.tracks.queue.appendleft(player.tracks.queue.pop())
                    added = player.tracks.queue[0] if front and had_current else player.tracks.queue[-1]
                    position = 1 if front else len(player.tracks.queue)

                    if had_current:
                        eta_known = True
                        eta_seconds = 0.0

                        current_remaining = player.current_track_remaining_seconds()
                        if current_remaining is None:
                            eta_known = False
                        else:
                            eta_seconds = current_remaining

                        # Sum durations of tracks ahead of the newly queued one.
                        for queued_item in list(player.tracks.queue)[: position - 1]:
                            item_duration = queued_item.get("duration") if isinstance(queued_item, dict) else None
                            if eta_known and item_duration is not None:
                                eta_seconds += float(item_duration)
                            else:
                                eta_known = False

                        r = room.room_id
                        lines = [
                            self._t(r, "queued_next" if front else "queued", title=display_title(added) or title),
                            self._t(r, "queued_position", position=position),
                            self._t(r, "starts_in", eta=self._format_duration(eta_seconds if eta_known else None)),
                        ]
                        next_title = player.next_track_title()
                        if next_title:
                            lines.append(self._t(r, "up_next", title=next_title))
                        queued_message = "\n".join(lines)
                    else:
                        should_advance = True
                if queued_message:
                    await self.send_message(room.room_id, queued_message)
                if should_advance:
                    async with player.playback_lock:
                        await player.advance_queue(force_next=True)
            return

        if command == "queue":
            player = self._player(room.room_id)
            if not player.tracks.queue and not player.tracks.current and not player.background_load_alive():
                await self.send_message(room.room_id, self._t(room.room_id, "queue_empty"))
                return

            lines = [self._t(room.room_id, "queue_header"), ""]
            eta_known = True
            eta_seconds = 0.0

            if player.tracks.current:
                loop_indicator = " " + self._t(room.room_id, "looping") if player.tracks.loop_mode else ""
                lines.append(self._format_track_line(self._t(room.room_id, "now_prefix") + " ", player.tracks.current) + loop_indicator)
                lines.append("")
                current_remaining = player.current_track_remaining_seconds()
                if current_remaining is None:
                    eta_known = False
                else:
                    eta_seconds = current_remaining

            for idx, item in enumerate(player.tracks.queue, 1):
                eta_label = self._t(room.room_id, "eta_in", eta=self._format_duration(eta_seconds if eta_known else None))
                lines.append(self._format_track_line(f"{idx}. ", item) + f" ({eta_label})")

                item_duration = item.get("duration")
                if eta_known and item_duration is not None:
                    eta_seconds += float(item_duration)
                else:
                    eta_known = False

            tracks_for_total = []
            if player.tracks.current:
                tracks_for_total.append(player.tracks.current)
            tracks_for_total.extend(list(player.tracks.queue))
            total_duration = self._sum_known_durations(tracks_for_total)
            if total_duration is not None and player.tracks.current:
                current_duration = player.tracks.current.get("duration")
                current_remaining = player.current_track_remaining_seconds()
                if current_duration is None or current_remaining is None:
                    total_duration = None
                else:
                    total_duration = max(0.0, total_duration - float(current_duration) + current_remaining)
            total_label = self._format_duration(total_duration)
            lines.append("")
            lines.append(self._t(room.room_id, "queue_total", total=total_label))

            pending = player.pending_sources
            if pending and player.background_load_alive():
                not_loaded = list(pending)
                lines.append("")
                lines.append(self._t(room.room_id, "queue_pending_header", count=len(not_loaded)))
                for source in not_loaded[:QUEUE_PENDING_SHOWN]:
                    meta = player.pending_info.get(source) or {"title": source}
                    lines.append(self._format_track_line("• ", meta))
                if len(not_loaded) > QUEUE_PENDING_SHOWN:
                    lines.append(self._t(room.room_id, "queue_pending_more", count=len(not_loaded) - QUEUE_PENDING_SHOWN))

            await self.send_message(room.room_id, "\n".join(lines))
            return

        if command == "nowplaying":
            player = self._player(room.room_id)
            if not player.tracks.current:
                await self.send_message(room.room_id, self._t(room.room_id, "nothing_currently_playing"))
                return

            line = self._format_track_line("▶️ " + self._t(room.room_id, "now_prefix") + " ", player.tracks.current)
            next_title = player.next_track_title()
            if next_title:
                line += "\n" + self._t(room.room_id, "up_next", title=next_title)
            await self.send_message(room.room_id, line)
            return

        if command == "diag":
            player = self._player(room.room_id)
            now = asyncio.get_running_loop().time()
            last_pong = player.worker.last_pong_ts
            pong_age = f"{(now - last_pong):.1f}s ago" if last_pong is not None else "never"
            lines = [
                "🛠️ Diagnostics",
                f"Worker state: {player.worker.state}",
                f"Worker running: {'yes' if player.worker.running else 'no'}",
                f"Room joined: {player.worker.room_id or 'none'}",
                f"Desired room: {player.worker.desired_room_id or 'none'}",
                f"Heartbeat pong: {pong_age}",
                f"Restart attempts: {player.worker.restart_attempts}/{player.worker.max_restart_attempts}",
                (
                    "Stop timeouts: "
                    f"{player.worker.consecutive_stop_timeouts}/{player.worker.stop_timeout_restart_threshold}"
                ),
                f"Queue size: {len(player.tracks.queue)}",
                f"Calls: {len(self._active_calls())}/{self.max_calls}"
                + "".join(f"\n- {self._room_label(p.room_id)}: {p.worker.state}" for p in self._active_calls()),
                "Startup checks: " + ("ok" if not self._startup_warnings else f"{len(self._startup_warnings)} warning(s)"),
            ]
            if self._tool_versions:
                tools = ", ".join(f"{k}={v}" for k, v in sorted(self._tool_versions.items()))
                lines.append(f"Tool versions: {tools}")
            if self._startup_warnings:
                lines.extend(f"- {w}" for w in self._startup_warnings[:3])
            await self.send_message(room.room_id, "\n".join(lines))
            return

        if command == "audio":
            r = room.room_id
            player = self._player(r)
            onoff = lambda value: self._t(r, "on" if value else "off")  # noqa: E731
            await self.send_message(r, self._t(
                r, "audio_settings",
                normalize=onoff(player.normalize_audio),
                fade_in_ms=player.fade_in_ms,
                volume=player.volume_percent,
                cache_mode=self.config.AUDIO_CACHE_MODE,
                cache_max=self._format_bytes(self.config.AUDIO_CACHE_MAX_BYTES),
                delete_after=onoff(self.config.AUDIO_CACHE_DELETE_AFTER_PLAYBACK),
                delete_on_shutdown=onoff(self.config.AUDIO_CACHE_DELETE_ON_SHUTDOWN),
                download_format=self.config.AUDIO_DOWNLOAD_FORMAT,
                stream_first=onoff(self.config.STREAM_FIRST_IDLE),
                stream_prefetch=onoff(self.config.STREAM_PREFETCH_CURRENT),
            ))
            return

        if command == "normalize":
            value = args.strip().lower()
            if value not in {"on", "off"}:
                await self.send_message(room.room_id, self._t(room.room_id, "usage_normalize_on_off", prefix=self._prefix))
                return
            player = self._player(room.room_id)
            await player.set_audio(normalize_audio=value == "on")
            await self.send_message(room.room_id, self._t(
                room.room_id, "normalize_set", state=self._t(room.room_id, "on" if player.normalize_audio else "off")
            ))
            return

        if command == "fadein":
            raw = args.strip()
            if not raw:
                await self.send_message(room.room_id, self._t(room.room_id, "usage_fadein_milliseconds", prefix=self._prefix))
                return
            ms = self._parse_int_arg(raw)
            if ms is None:
                await self.send_message(room.room_id, self._t(room.room_id, "fade_must_integer_number"))
                return
            if ms < 0 or ms > 5000:
                await self.send_message(room.room_id, self._t(room.room_id, "fade_must_between_ms"))
                return
            player = self._player(room.room_id)
            await player.set_audio(fade_in_ms=ms)
            await self.send_message(room.room_id, self._t(room.room_id, "fade_set_ms", fade_in_ms=player.fade_in_ms))
            return

        if command == "volume":
            raw = args.strip()
            if not raw:
                await self.send_message(room.room_id, self._t(room.room_id, "usage_volume", prefix=self._prefix))
                return
            value = self._parse_int_arg(raw)
            if value is None:
                await self.send_message(room.room_id, self._t(room.room_id, "volume_must_integer_between"))
                return
            if value < 0 or value > 200:
                await self.send_message(room.room_id, self._t(room.room_id, "volume_must_between"))
                return
            player = self._player(room.room_id)
            await player.set_audio(volume_percent=value)
            key = "volume_set_applies_immediately" if player.worker.running else "volume_set"
            await self.send_message(room.room_id, self._t(room.room_id, key, volume_percent=player.volume_percent))
            return

        if command == "history":
            history = list(self._play_history_by_room.get(self._call_room_for(room.room_id), []))
            if not history:
                await self.send_message(room.room_id, self._t(room.room_id, "no_playback_history_yet"))
                return

            lines = [self._t(room.room_id, "history_header")]
            for idx, item in enumerate(history, 1):
                title = item.get("title", "?")
                duration = self._format_duration(item.get("duration"))
                at_ts = item.get("at")
                at_label = time.strftime("%H:%M:%S", time.localtime(at_ts)) if isinstance(at_ts, int) else "?"
                lines.append(self._t(room.room_id, "history_line", index=idx, title=title, duration=duration, time=at_label))
            await self.send_message(room.room_id, "\n".join(lines))
            return

        if command == "save":
            player = self._player(room.room_id)
            tokens = args.strip().split()
            force = False
            if "--force" in tokens:
                force = True
                tokens = [t for t in tokens if t != "--force"]
            name = " ".join(tokens).strip()
            if not name:
                await self.send_message(room.room_id, self._t(room.room_id, "usage_save_name_force", prefix=self._prefix))
                return

            if self.saved_queues.has_queue(room.room_id, name) and not force:
                await self.send_message(
                    room.room_id,
                    self._t(room.room_id, "saved_queue_already_exists", name=name, prefix=self._prefix),
                )
                return

            snapshot = []
            skipped = 0

            if player.tracks.current:
                source_url = player.tracks.current.get("source_url")
                if source_url:
                    snapshot.append(
                        {
                            "source_url": source_url,
                            "title": player.tracks.current.get("title"),
                            "duration": player.tracks.current.get("duration"),
                        }
                    )
                else:
                    skipped += 1

            for item in player.tracks.queue:
                source_url = item.get("source_url")
                if source_url:
                    snapshot.append(
                        {
                            "source_url": source_url,
                            "title": item.get("title"),
                            "duration": item.get("duration"),
                        }
                    )
                else:
                    skipped += 1

            if not snapshot:
                await self.send_message(room.room_id, self._t(room.room_id, "nothing_saveable_queue_right"))
                return

            self.saved_queues.save_queue(room.room_id, name, snapshot)
            msg = self._t(room.room_id, "queue_saved", name=name, count=len(snapshot))
            if skipped:
                msg += "\n" + self._t(room.room_id, "queue_saved_skipped", count=skipped)
            await self.send_message(room.room_id, msg)
            return

        if command == "queues":
            names = self.saved_queues.list_names(room.room_id)
            if not names:
                await self.send_message(room.room_id, self._t(room.room_id, "no_saved_queues_room"))
                return

            entries = []
            for name in names:
                tracks = self.saved_queues.load_queue(room.room_id, name) or []
                total = self._sum_known_durations(tracks)
                entries.append(self._t(
                    room.room_id, "saved_queue_line", name=name, count=len(tracks), total=self._format_duration(total)
                ))

            await self.send_message(room.room_id, self._t(room.room_id, "saved_queues_header") + "\n" + "\n".join(entries))
            return

        if command == "deletequeue":
            name = args.strip()
            if not name:
                await self.send_message(room.room_id, self._t(room.room_id, "usage_deletequeue_name", prefix=self._prefix))
                return
            deleted = self.saved_queues.delete_queue(room.room_id, name)
            if not deleted:
                await self.send_message(room.room_id, self._t(room.room_id, "saved_queue_not_found", name=name))
                return
            await self.send_message(room.room_id, self._t(room.room_id, "deleted_saved_queue", name=name))
            return

        if command == "renamequeue":
            parts = args.strip().split(maxsplit=1)
            if len(parts) != 2:
                await self.send_message(room.room_id, self._t(room.room_id, "usage_renamequeue_old_new", prefix=self._prefix))
                return

            old_name, new_name = parts[0].strip(), parts[1].strip()
            if not old_name or not new_name:
                await self.send_message(room.room_id, self._t(room.room_id, "usage_renamequeue_old_new", prefix=self._prefix))
                return

            ok, reason = self.saved_queues.rename_queue(room.room_id, old_name, new_name)
            if not ok:
                if reason == "missing_old":
                    await self.send_message(room.room_id, self._t(room.room_id, "saved_queue_not_found", name=old_name))
                    return
                if reason == "new_exists":
                    await self.send_message(room.room_id, self._t(room.room_id, "saved_queue_named_already", new_name=new_name))
                    return
                await self.send_message(room.room_id, self._t(room.room_id, "failed_rename_saved_queue"))
                return

            await self.send_message(room.room_id, self._t(room.room_id, "renamed", old_name=old_name, new_name=new_name))
            return

        if command == "load":
            name = args.strip()
            if not name:
                await self.send_message(room.room_id, self._t(room.room_id, "usage_load_name", prefix=self._prefix))
                return

            tracks = self.saved_queues.load_queue(room.room_id, name)
            if tracks is None:
                await self.send_message(room.room_id, self._t(room.room_id, "saved_queue_not_found", name=name))
                return

            if not tracks:
                await self.send_message(room.room_id, self._t(room.room_id, "saved_queue_empty", name=name))
                return

            player = self._player(room.room_id)
            if not await self.join_call(player, reply_room=room.room_id):
                return

            player.cancel_background_load()
            await self.send_message(room.room_id, self._t(room.room_id, "loading_saved_queue", name=name))

            sources: list[str] = []
            failures = 0

            for track in tracks:
                source_url = track.get("source_url") if isinstance(track, dict) else None
                if not source_url:
                    failures += 1
                    continue
                sources.append(source_url)

            first_item, first_index, download_failures = await player.download_first_available_source(sources)
            failures += download_failures

            if first_item is None:
                await self.send_message(room.room_id, self._t(room.room_id, "could_not_load_any", name=name))
                return

            async with player.playback_lock:
                # The track being replaced was stopped, not played to the end.
                await player.emit_track_finished("stopped")
                prior_tracks = []
                if player.tracks.current:
                    prior_tracks.append(player.tracks.current)
                prior_tracks.extend(list(player.tracks.queue))
                player.cancel_auto_advance()
                player.cancel_worker_playback_wait()
                await player.worker.stop_playback(wait_for_terminal=True)
                player.tracks.clear_queue()
                player.tracks.current = None
                for track in prior_tracks:
                    self.library.maybe_delete_track_file(track, trigger="after_playback")

                player.add_downloaded(first_item)

                await player.advance_queue(force_next=True)

            remaining_sources = [src for idx, src in enumerate(sources) if idx != first_index]
            if remaining_sources:
                player.start_background_load(
                    name,
                    remaining_sources,
                    dedupe_existing=False,
                    source_label="saved queue",
                )
                await self.send_message(room.room_id, self._t(room.room_id, "more_tracks_queued", count=len(remaining_sources)))
            elif failures:
                await self.send_message(room.room_id, self._t(room.room_id, "failed_count", failures=failures))
            return

        if command == "skip":
            player = await self._require_joined_in_room_call(room.room_id, f"{self._prefix} skip")
            if player is None:
                return

            now = time.monotonic()
            if now - player.last_skip_at < self._skip_cooldown_seconds:
                await self.send_message(room.room_id, self._t(room.room_id, "skip_already_progress"))
                return

            queue_empty = False
            async with player.playback_lock:
                if not player.tracks.current and not player.tracks.queue:
                    queue_empty = True
                    still_loading = player.background_load_alive()
                else:
                    player.last_skip_at = now
                    asyncio.create_task(self.send_message(room.room_id, self._t(room.room_id, "skipping"), priority="noisy"))
                    await player.skip()
            if queue_empty:
                # Skipped again while the next playlist track is still loading.
                key = "loading_next_track" if still_loading else "queue_empty"
                await self.send_message(room.room_id, self._t(room.room_id, key))
            return

        if command in ("pause", "resume"):
            player = await self._require_joined_in_room_call(room.room_id, f"{self._prefix} {command}")
            if player is None:
                return
            loop = asyncio.get_running_loop()
            async with player.playback_lock:
                if player.paused_at is not None and (
                    not player.tracks.current or player.current_track_started_at is None
                ):
                    # The paused track ended another way (leave, failed track): drop the stale pause
                    player.paused_at = None
                    player.paused_wall = None
                paused = player.paused_at is not None
                if command == "pause" and not paused:
                    if not player.tracks.current or player.current_track_started_at is None:
                        reply = self._t(room.room_id, "nothing_playing")
                    else:
                        player.cancel_auto_advance()
                        player.paused_at = loop.time()
                        player.paused_wall = time.time()
                        await player.worker.pause_playback()
                        reply = self._t(room.room_id, "paused", prefix=self._prefix)
                elif not paused:
                    reply = self._t(room.room_id, "not_paused")
                else:
                    # Shift the start times by the pause length so ETA, auto-advance
                    # and the scrobbler's played time ignore the pause
                    player.current_track_started_at += loop.time() - player.paused_at
                    if player.active_play and player.paused_wall is not None:
                        player.active_play["started_at"] += time.time() - player.paused_wall
                    player.paused_at = None
                    player.paused_wall = None
                    await player.worker.resume_playback()
                    current = player.tracks.current
                    duration = current.get("duration") if current else None
                    if duration is not None:
                        elapsed = loop.time() - player.current_track_started_at
                        player.arm_auto_advance(
                            max(0.0, float(duration) - elapsed),
                            expected_source=player.track_source_ref(current),
                        )
                    reply = self._t(room.room_id, "resumed")
            await self.send_message(room.room_id, reply)
            return

        if command == "shuffle":
            player = self._player(room.room_id)
            async with player.playback_lock:
                pending = player.pending_sources
                loader_alive = player.background_load_alive()
                if pending is not None and loader_alive:
                    pool = list(pending)
                    keep = []
                    for item in player.tracks.queue:
                        src = item.get("source_url")
                        if src:
                            pool.append(src)
                        else:
                            keep.append(item)
                    random.shuffle(pool)
                    player.tracks.queue.clear()
                    player.tracks.queue.extend(keep)
                    pending.clear()
                    pending.extend(pool)
                    total = len(pool) + len(keep)
                else:
                    queued = list(player.tracks.queue)
                    random.shuffle(queued)
                    player.tracks.queue.clear()
                    player.tracks.queue.extend(queued)
                    total = len(queued)
            if total < 2:
                await self.send_message(room.room_id, self._t(room.room_id, "nothing_shuffle_fewer_than"))
            else:
                await self.send_message(room.room_id, self._t(room.room_id, "shuffled_upcoming_tracks", count=total))
            return

        if command == "loop":
            player = await self._require_joined_in_room_call(room.room_id, f"{self._prefix} loop")
            if player is None:
                return

            loop_status = player.tracks.toggle_loop()
            if loop_status:
                player.cancel_auto_advance()
                await self.send_message(
                    room.room_id,
                    self._t(room.room_id, "loop_on"),
                )
            else:
                await self.send_message(room.room_id, self._t(room.room_id, "loop_off"))
                current = player.tracks.current
                if current and current.get("duration") is not None:
                    player.arm_auto_advance(
                        current["duration"],
                        expected_generation=player.playback_generation,
                        expected_source=player.track_source_ref(current),
                    )
            return

        if command == "stop":
            player = await self._require_joined_in_room_call(room.room_id, f"{self._prefix} stop")
            if player is None:
                return

            await player.stop()
            await self.send_message(room.room_id, self._t(room.room_id, "stopped_cleared_queue"))
            return

        if command == "status":
            player = self._player(room.room_id)
            r = room.room_id
            onoff = lambda value: self._t(r, "on" if value else "off")  # noqa: E731
            timer_active = player.auto_advance_active()
            lines = [
                self._t(r, "status_online"),
                self._t(r, "status_worker", state=player.worker.state),
                self._t(r, "status_queue", count=len(player.tracks.queue)),
                self._t(r, "status_loop", state=onoff(player.tracks.loop_mode)),
                self._t(r, "status_timer", state=self._t(r, "active" if timer_active else "inactive")),
                self._t(r, "status_preroll", seconds=self.library.preroll_silence),
                self._t(r, "status_normalize", state=onoff(player.normalize_audio)),
                self._t(r, "status_fade_in", fade_in_ms=player.fade_in_ms),
                self._t(r, "status_volume", volume=player.volume_percent),
                self._t(r, "status_language", language=self._language_label(self._room_language(r))),
            ]
            if player.worker.running and player.worker.room_id:
                lines.insert(2, self._t(r, "status_room", room=player.worker.room_id))
            if player.tracks.current:
                lines.insert(2, self._t(r, "status_current", title=player.tracks.current['title']))
                next_title = player.next_track_title()
                if next_title:
                    lines.insert(3, self._t(r, "up_next", title=next_title))
            await self.send_message(room.room_id, "\n".join(lines))
            return

        return

    async def send_message(
        self,
        room_id: str,
        text: str,
        *,
        html_body: Optional[str] = None,
        priority: str = "normal",
    ):
        try:
            resolved_priority = priority if priority in self._message_priority_map else "normal"
            if priority == "normal":
                if text.startswith("❌") or text.startswith("⚠️"):
                    resolved_priority = "critical"
            await self._queue_message(room_id, text, html_body=html_body, priority=resolved_priority)
        except Exception as exc:
            logger.error(f"Error sending message: {exc}")

    async def on_message(self, room: MatrixRoom, event: RoomMessageText):
        if event.sender == self.config.MATRIX_USER_ID or not self.first_sync_done:
            return
        if event.server_timestamp < self._started_at_ms:
            logger.info("Ignoring a message sent before startup (%s)", event.event_id)
            return

        if event.body.strip().startswith(self._prefix):
            # Own task: a `play` that downloads for a while must not hold up the sync
            # loop (and with it `skip`/`stop`), and an exception must not end it.
            task = asyncio.create_task(self._run_command(room, event.body))
            self._command_tasks.add(task)
            task.add_done_callback(self._command_tasks.discard)

    async def _run_command(self, room: MatrixRoom, body: str):
        try:
            await self.handle_command(room, body)
        except asyncio.CancelledError:
            raise
        except Exception as exc:
            logger.exception("Command failed: %r", body[:200])
            await self.send_message(room.room_id, self._t(room.room_id, "command_failed", exc=exc))

    async def start(self):
        logger.info("=" * 60)
        logger.info("Music Bot Core Starting")
        logger.info(f"Auto-advance buffer: {self.config.AUTO_ADVANCE_BUFFER}s")
        logger.info(f"Pre-roll silence: {self.config.PREROLL_SILENCE}s")
        logger.info(f"Normalize audio: {self.config.NORMALIZE_AUDIO}")
        logger.info(f"Fade-in: {self.config.FADE_IN_MS}ms")
        logger.info(f"Volume: {self.config.VOLUME_PERCENT}%")
        logger.info("Voice backend: call worker enabled")
        self._run_startup_checks()
        logger.info("=" * 60)

        device_id = await self._restore_e2ee_login()
        await self.client.sync(timeout=30000, full_state=True)
        self.first_sync_done = True
        await self._seed_call_participants_from_state()
        if device_id:
            await self._finish_e2ee_setup(device_id)
        self._start_message_dispatcher()
        self._emit_task = asyncio.create_task(self._emit_loop())
        self._ensure_advance_watchdog()
        logger.info("Bot ready")

        try:
            backoff = 5
            while True:
                started = time.monotonic()
                try:
                    # No sleep between syncs: the long poll (timeout) already waits for
                    # events. A 5 s loop_sleep_time used to delay every command by up to 5 s.
                    await self.client.sync_forever(timeout=30000, full_state=False)
                except asyncio.CancelledError:
                    raise
                except Exception as exc:
                    # sync_forever never returns normally: reset the backoff after a
                    # healthy stretch, or occasional crashes add up to 5-minute gaps.
                    if time.monotonic() - started > 300:
                        backoff = 5
                    logger.warning("sync_forever crashed (%s), retrying in %ds", exc, backoff)
                    await asyncio.sleep(backoff)
                    backoff = min(backoff * 2, 300)
        finally:
            # Nothing may start a track (or a worker) while we shut down.
            self._shutting_down = True
            self._worker_host.begin_shutdown()
            self._cancel_advance_watchdog()
            players = list(self._players.values())
            for player in players:
                await player.shutdown()
            if self._emit_task:
                # Send what's still queued (e.g. the track_finished just above).
                try:
                    await asyncio.wait_for(self._emit_queue.join(), timeout=10)
                except (asyncio.TimeoutError, asyncio.CancelledError):
                    logger.warning("Shutdown: %d scrobbler event(s) not sent", self._emit_queue.qsize())
                self._emit_task.cancel()
            self.library.cleanup_on_shutdown()
            await self._stop_message_dispatcher()
            await self._worker_host.shutdown()
            await self.client.close()

    def _run_startup_checks(self):
        warnings: list[str] = []
        self._tool_versions = self._collect_tool_versions()

        if not self._worker_host.available:
            warnings.append("Call worker script not found (call features disabled)")

        if not shutil.which("ffmpeg"):
            warnings.append("ffmpeg not found in PATH")

        if not shutil.which("yt-dlp") and not shutil.which("youtube-dlp"):
            warnings.append("yt-dlp/youtube-dlp not found in PATH")

        try:
            self.library.audio_dir.mkdir(parents=True, exist_ok=True)
            probe = self.library.audio_dir / ".write_test"
            probe.write_text("ok", encoding="utf-8")
            probe.unlink(missing_ok=True)
        except Exception as exc:
            warnings.append(f"Audio directory is not writable ({self.library.audio_dir}): {exc}")

        if warnings:
            for warning in warnings:
                logger.warning("Startup check: %s", warning)
        else:
            logger.info("Startup checks passed")
        self._startup_warnings = warnings

    def _collect_tool_versions(self) -> dict[str, str]:
        result: dict[str, str] = {}

        def capture(name: str, cmd: list[str]):
            try:
                output = subprocess.check_output(cmd, stderr=subprocess.STDOUT, text=True, timeout=3).strip()
            except Exception:
                return
            if not output:
                return
            first = output.splitlines()[0].strip()
            if first:
                result[name] = first

        capture("python", ["python", "--version"])
        capture("node", ["node", "--version"])
        capture("ffmpeg", ["ffmpeg", "-version"])
        if shutil.which("yt-dlp"):
            capture("yt-dlp", ["yt-dlp", "--version"])
        elif shutil.which("youtube-dlp"):
            capture("youtube-dlp", ["youtube-dlp", "--version"])

        return result
