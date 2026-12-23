// Playback in one room's call: its queue, timers, call worker and scrobbler play (port of room_player.py).
//
// The bot keeps one RoomPlayer per call room; what all rooms share (Matrix client, downloads and audio
// cache, chat and scrobbler event queues, translations) stays on the bot and is reached through `this.bot`.
import { randomUUID } from "node:crypto";
import { existsSync, statSync } from "node:fs";
import { CancelledError, Mutex, Task, abortable, settledWithin, sleep, throwIfAborted } from "./aio.ts";
import { AudioQueue, TrackQueue, type Downloaded, type Result, type StreamSource } from "./audio_queue.ts";
import type { IntegratedBot } from "./bot.ts";
import type { CallHandle, PlayOptions, WorkerEvent } from "./call_worker.ts";
import type { Config } from "./config.ts";
import { isLocal } from "./library.ts";
import { errText, makeLogger } from "./log.ts";
import { savedTrack, type SavedRoom } from "./playback_state.ts";
import { detectSource, displayTitle, extractMetadata, type Track } from "./track_meta.ts";

const log = makeLogger("room_player");

export const EVT_TRACK_STARTED = "dev.elementcall.musicbot.track_started";
export const EVT_TRACK_FINISHED = "dev.elementcall.musicbot.track_finished";
export const BOT_KIND = "matrix-element-call-musicbot";
const LOADER_POLL_MS = 500; // how soon the playlist loader notices the queue ran dry
export const tunables = {
  idlePlayerSeconds: 60, // an unused player without call or queue is dropped after this
  autoPauseSeconds: 3, // nobody else in the call for this long: pause (a reconnect is shorter)
};

export const now = (): number => performance.now() / 1000;
const wall = (): number => Date.now() / 1000;

interface ActivePlay {
  playId: string;
  startedAt: number;
  startedParticipants: Set<string>;
  durationS: number;
  finished: boolean;
}

export interface AudioSettings {
  normalizeAudio?: boolean;
  fadeInMs?: number;
  volumePercent?: number;
}

/** The bot left this room's call (empty, or a restart) and keeps its place. */
export interface Parked {
  position: number;
  personPaused: boolean;
  /** may go back by itself when somebody joins, until `leftAt` + resume_when_back_minutes */
  wait: boolean;
  /** ms */
  leftAt: number;
}

type SayOptions = { priority?: "critical" | "normal" | "noisy" };

/** A queue entry for a source that is loaded later; `info`: what a playlist or saved queue knows of it. */
export function waitingTrack(source: string, info: Track | undefined, batch: NonNullable<Track["batch"]>): Track {
  return { ...info, title: info?.title || source, duration: info?.duration ?? null, source_url: source, unloaded: true, batch };
}

export class RoomPlayer {
  readonly bot: IntegratedBot;
  readonly roomId: string;
  readonly config: Config;
  readonly library: AudioQueue;
  readonly tracks = new TrackQueue();
  readonly worker: CallHandle;

  private autoAdvanceTask: Task | null = null;
  private playbackTask: Task | null = null;
  private backgroundTask: Task | null = null;
  private prefetchTask: Task | null = null;
  currentTrackStartedAt: number | null = null;
  // Pause state: monotonic time and wall time when paused (null = playing)
  pausedAt: number | null = null;
  pausedWall: number | null = null;
  playbackGeneration = 0;
  readonly playbackLock = new Mutex();
  // `play` and `load` change the queue in steps: one at a time per room.
  readonly playRequestLock = new Mutex();
  lastSkipAt = -Infinity;
  private restartFailedNotified = false;
  /** why the last `join` failed (already said in the call room) */
  joinError: { ok: false; key: string; values: Record<string, unknown> } | null = null;
  /** Offset in the track at which the current ffmpeg was started (seek, continue). */
  private startOffset = 0;
  activePlay: ActivePlay | null = null;
  /** time of the last command for this room (see `idle`). */
  lastUsed = now();
  /** Other users in the call as the worker last reported them (null = no report yet). */
  callOthers: number | null = null;
  private aloneTask: Task | null = null;
  private autoPauseTask: Task | null = null;
  /** paused because everyone left the call (not by a person) */
  autoPaused = false;
  parked: Parked | null = null;
  /** a join caused by somebody entering the call is running */
  returning = false;
  /** by batch: tracks that could not be loaded, said once the batch is through */
  private readonly loadFailures = new Map<string, number>();
  /** position when the worker was lost, for the replay on the new one */
  private interrupted: number | null = null;

  constructor(bot: IntegratedBot, roomId: string, worker: CallHandle) {
    this.bot = bot;
    this.roomId = roomId;
    this.config = bot.config;
    this.library = bot.library;
    this.worker = worker;
    this.worker.setEventHandler((e) => this.onWorkerEvent(e));
  }

  // ── helpers ───────────────────────────────────────────────────────────────

  private t(key: string, values: Record<string, unknown> = {}): string {
    return this.bot.t(this.roomId, key, values);
  }

  /** A translated chat message in this room. */
  say(key: string, values: Record<string, unknown> = {}, o: SayOptions = {}): void {
    this.bot.sendMessage(this.roomId, this.t(key, values), o.priority);
  }

  get inCall(): boolean {
    return this.worker.running && this.worker.roomId === this.roomId;
  }

  /** In the call, joining or reconnecting: counts towards the call limit. */
  get wantsCall(): boolean {
    return this.worker.running || this.worker.desiredRoomId !== null;
  }

  /** Nothing to keep and not used for a minute: the bot may drop it. The minute (and the locks) cover a
   *  command still working with this player, e.g. a `play` still downloading before it joins. */
  get idle(): boolean {
    return !this.wantsCall && !this.parked && this.tracks.current === null && !this.tracks.queue.length &&
      !this.backgroundLoadAlive() && !this.playRequestLock.locked && !this.playbackLock.locked &&
      now() - this.lastUsed > tunables.idlePlayerSeconds;
  }

  /** "Now playing": the message with the cover and buttons; `always` as in Panels.announce. */
  private announce(track: Track, key: string, values: Record<string, unknown>, always = false): void {
    this.bot.panels.announce(this.roomId, track, this.t(key, values), always);
  }

  private retireNowPlaying(): void {
    this.bot.panels.retireNowPlaying(this.roomId);
  }

  // ── audio settings ────────────────────────────────────────────────────────
  // Per room: normalize/fadein/volume change only this room's call. Kept on the bot, so they
  // outlive an idle player; the config gives the starting values. Not saved across restarts.

  get normalizeAudio(): boolean {
    return this.bot.roomAudio.get(this.roomId)?.normalizeAudio ?? this.config.NORMALIZE_AUDIO;
  }

  get fadeInMs(): number {
    return this.bot.roomAudio.get(this.roomId)?.fadeInMs ?? this.config.FADE_IN_MS;
  }

  get volumePercent(): number {
    return this.bot.roomAudio.get(this.roomId)?.volumePercent ?? this.config.VOLUME_PERCENT;
  }

  async setAudio(settings: AudioSettings): Promise<void> {
    this.bot.roomAudio.set(this.roomId, { ...this.bot.roomAudio.get(this.roomId), ...settings });
    await this.applyAudioSettings();
  }

  async applyAudioSettings(): Promise<void> {
    if (!this.worker.running) return;
    await this.worker.setAudioSettings(this.normalizeAudio, this.fadeInMs, this.volumePercent);
  }

  // ── call ──────────────────────────────────────────────────────────────────

  private joining: Promise<boolean> | null = null;

  /** Join the call and continue what was playing. One at a time: a `play` while the bot is coming back by
   *  itself waits for that join; a second one would start the song again from the beginning. */
  async join(announceIfAlreadyJoined = false): Promise<boolean> {
    if (this.joining) return this.joining;
    if (this.inCall) {
      if (announceIfAlreadyJoined) this.say("already_joined_room_call");
      return true;
    }
    this.joining = this.joinNow();
    try {
      return await this.joining;
    } finally {
      this.joining = null;
    }
  }

  private async joinNow(): Promise<boolean> {
    if (!this.worker.available) {
      this.worker.release();
      this.joinError = { ok: false, key: "call_worker_not_found", values: {} };
      this.say(this.joinError.key);
      return false;
    }
    try {
      await this.worker.start(this.roomId);
    } catch (e) {
      this.worker.release();
      this.joinError = { ok: false, key: "failed_join_element_call", values: { exc: e instanceof Error ? e.message : String(e) } };
      this.say(this.joinError.key, this.joinError.values);
      return false;
    }
    this.say("joined_element_call");
    this.bot.web.joined(this.roomId);
    await this.applyAudioSettings();
    await this.playbackLock.run(async () => {
      // Continue where the bot left off, if it kept the place.
      const parked = this.parked;
      this.parked = null;
      if (this.tracks.current) {
        await this.syncCurrentTrack(true, parked ? { start: parked.position, paused: parked.personPaused } : {});
      } else if (parked && this.tracks.queue.length) {
        await this.advanceQueue({ forceNext: true });
      }
      this.ensureLoader();
    });
    this.bot.stateChanged();
    return true;
  }

  /** `park`: keep the place (the track, position and the whole queue) for coming back. Without it what
   *  is not loaded yet is dropped. */
  async leave(o: { park?: boolean } = {}): Promise<void> {
    this.cancelAloneTimer();
    // The auto-advance timer would otherwise fire after the track's end,
    // pop the next track and post "not joined in this room call".
    this.cancelAutoAdvance();
    this.cancelPlaybackWait();
    this.cancelBackgroundLoad();
    this.cancelStreamPrefetch();
    // Under the lock: a track change in progress would otherwise start the
    // next track after we left (or in the new worker).
    await this.playbackLock.run(async () => {
      this.cancelAutoAdvance();
      this.cancelPlaybackWait();
      const position = this.position();
      const personPaused = this.pausedAt !== null && !this.autoPaused;
      this.emitTrackFinished("stopped");
      this.retireNowPlaying();
      this.currentTrackStartedAt = null;
      this.pausedAt = null;
      this.pausedWall = null;
      this.autoPaused = false;
      this.callOthers = null;
      this.parked = null;
      if (!o.park) this.tracks.queue = this.tracks.queue.filter((t) => !t.unloaded);
      if (o.park && (this.tracks.current || this.tracks.queue.length)) {
        this.parked = { position, personPaused, wait: true, leftAt: Date.now() };
        // Stream URLs expire: resolve the sources again when coming back.
        for (const track of this.tracks.tracks()) this.forgetStream(track);
      }
      await this.worker.stop();
    });
  }

  /** Stop playback and clear the queue; stays in the call. */
  async stop(): Promise<void> {
    this.cancelAutoAdvance();
    this.cancelPlaybackWait();
    this.cancelBackgroundLoad();
    this.cancelStreamPrefetch();
    // Under the lock: otherwise a track change in progress plays the next track after "Stopped".
    await this.playbackLock.run(async () => {
      this.cancelAutoAdvance();
      this.cancelPlaybackWait();
      this.emitTrackFinished("stopped");
      this.retireNowPlaying();
      const cleanup = this.tracks.tracks();
      if (this.tracks.current) this.bot.remember(this.roomId, this.tracks.current);
      this.tracks.clearQueue();
      this.tracks.current = null;
      this.currentTrackStartedAt = null;
      this.pausedAt = null;
      this.pausedWall = null;
      this.autoPaused = false;
      this.parked = null;
      for (const track of cleanup) this.library.maybeDeleteTrackFile(track, "after_playback");
      await this.worker.stopPlayback(true);
    });
  }

  /** Bot shutdown: cancel everything, close the play for the scrobbler, leave. */
  shutdown(): void {
    this.worker.beginShutdown();
    this.cancelAloneTimer();
    this.cancelAutoAdvance();
    this.cancelPlaybackWait();
    this.cancelBackgroundLoad();
    this.cancelStreamPrefetch();
    // The track playing now ends here: close it for the scrobbler.
    if (this.activePlay !== null) this.emitTrackFinished("stopped");
  }

  // ── scrobbler play tracking ───────────────────────────────────────────────

  /** Seconds the active play has been audible (a pause in progress doesn't count). */
  playedSeconds(): number {
    if (!this.activePlay) return 0;
    const end = this.pausedWall ?? wall();
    return Math.max(0, Math.trunc(end - this.activePlay.startedAt));
  }

  emitTrackFinished(reason: "finished" | "skipped" | "stopped" | "error", playedS?: number): void {
    const play = this.activePlay;
    if (play === null || play.finished) return;
    play.finished = true;
    const played = Math.trunc(playedS ?? this.playedSeconds());
    const current = new Set(this.bot.getCallParticipants(this.roomId));
    const eligible = [...play.startedParticipants].filter((u) => current.has(u));
    this.bot.queueEmit(this.roomId, EVT_TRACK_FINISHED, {
      play_id: play.playId,
      played_s: played,
      reason,
      finished_at: Math.trunc(wall()),
      eligible_participants: eligible,
    }, `reason=${reason} played_s=${played} eligible=${JSON.stringify(eligible)}`);
    this.activePlay = null;
  }

  /** New active play for the scrobbler; announces it if the metadata is usable. */
  startPlayTracking(track: Track): void {
    // Radio isn't a track somebody listened to: no scrobbler events.
    if (track.radio) {
      this.activePlay = null;
      return;
    }
    const [artist, trackName, album, quality] = extractMetadata(track);
    const playId = randomUUID();
    const participants = this.bot.getCallParticipants(this.roomId);
    const startedAt = Math.trunc(wall());
    const durationS = Math.trunc(Number(track.duration) || 0);
    this.activePlay = { playId, startedAt, startedParticipants: new Set(participants), durationS, finished: false };
    if (!(artist && trackName)) {
      log.info(`Skipping track_started emit: no artist/track metadata (play_id=${playId} title=${JSON.stringify(track.title)} ` +
        `channel=${JSON.stringify(track.channel)} uploader=${JSON.stringify(track.uploader)})`);
      return;
    }
    const sourceUrl = track.source_url ?? "";
    this.bot.queueEmit(this.roomId, EVT_TRACK_STARTED, {
      play_id: playId,
      source: detectSource(sourceUrl),
      source_url: sourceUrl,
      artist,
      track: trackName,
      album,
      duration_s: durationS,
      metadata_quality: quality,
      started_at: startedAt,
      call_participants: participants,
      emitter: { user_id: this.bot.userId, kind: BOT_KIND },
    }, `track=${artist} - ${trackName} quality=${quality} participants=${JSON.stringify(participants)}`);
  }

  // ── queue info ────────────────────────────────────────────────────────────

  nextTrackTitle(): string | null {
    const next = this.tracks.queue[0];
    return next && !next.unloaded ? displayTitle(next) : null;
  }

  currentTrackRemainingSeconds(): number | null {
    const duration = this.tracks.current?.duration;
    if (duration == null || this.currentTrackStartedAt === null) return null;
    const elapsed = Math.max(0, (this.pausedAt ?? now()) - this.currentTrackStartedAt);
    return Math.max(0, duration - elapsed);
  }

  autoAdvanceActive(): boolean {
    return this.autoAdvanceTask !== null && !this.autoAdvanceTask.done;
  }

  // ── playback ──────────────────────────────────────────────────────────────

  cancelAutoAdvance(): void {
    if (this.autoAdvanceTask && !this.autoAdvanceTask.done) {
      this.autoAdvanceTask.cancel();
      log.info(`Cancelled auto-advance timer (${this.roomId})`);
    }
    this.autoAdvanceTask = null;
  }

  static trackSourceRef(track: Track | null | undefined): string | null {
    return track?.active_source || track?.file || track?.stream_url || null;
  }

  /** Send `track` to the worker, `start` seconds in; sets the position (and pause) state.
   *  `paused` keeps a pause going (seek while paused): the scrobbler's pause start stays as it is. */
  private async playTrackInWorker(track: Track, preStop = true, o: PlayOptions = {}): Promise<[number, string | null]> {
    if (!o.paused) {
      this.pausedAt = null;
      this.pausedWall = null;
      this.autoPaused = false;
    }
    await this.ensureSource(track);
    if (preStop && this.worker.state === "playing") await this.worker.stopPlayback(true, 3000);
    // Radio has no position, and its ffmpeg gets the address check.
    if (track.radio) o = { paused: o.paused ?? false, guardProxy: await this.bot.guard.url() };
    let source: string;
    if (track.file) {
      source = track.file;
      await this.worker.play(source, track.title, o);
    } else if (track.stream_url) {
      source = track.stream_url;
      await this.worker.playStream(source, track.title, o);
    } else {
      throw new Error("Track has neither file nor stream source");
    }
    track.active_source = source;
    this.startOffset = o.start ?? 0;
    const at = now();
    this.currentTrackStartedAt = at - this.startOffset;
    if (o.paused) this.pausedAt = at;
    this.playbackGeneration++;
    return [this.playbackGeneration, RoomPlayer.trackSourceRef(track)];
  }

  private forgetStream(track: Track): void {
    if (!track.source_url) return;
    delete track.stream_url;
    delete track.active_source;
    delete track.stream_file_retry_done;
  }

  /** A track kept over a restart or an empty call may have neither file nor stream URL any more. */
  private async ensureSource(track: Track): Promise<void> {
    if (isLocal(track.source_url)) {
      if (!(await this.attachLocal(track))) throw new Error(this.t("local_file_gone", { title: displayTitle(track) }));
      return;
    }
    if (track.stream_url || (track.file && existsSync(track.file)) || !track.source_url) return;
    delete track.file;
    if (track.radio === "stream") {
      const [ok, result] = await this.library.radioSource(track.source_url);
      if (!ok) throw new Error(result === "radio:blocked" ? this.t("radio_blocked") : this.t("radio_unreachable"));
      track.stream_url = result.stream_url ?? null;
      return;
    }
    if (track.radio === "live" || this.config.STREAM_FIRST_IDLE) {
      const [ok, result] = await this.library.resolveStreamSource(track.source_url);
      if (ok) {
        track.stream_url = result.stream_url;
        track.non_cacheable = true;
        return;
      }
      log.warn(`Could not resolve the stream of ${track.title}: ${result}`);
      if (track.radio) throw new Error(result);
    }
    const [ok, result] = await this.library.downloadAudio(track.source_url);
    if (!ok) throw new Error(result);
    track.file = result.file;
    track.non_cacheable = result.non_cacheable;
  }

  /** A file of the music folder, looked up again in the index each time it is played. */
  private async attachLocal(track: Track): Promise<boolean> {
    const [ok, result] = await this.bot.music.source(track.source_url!);
    if (!ok) return false;
    track.file = result.file;
    if (result.thumbnail) track.thumbnail = result.thumbnail;
    return true;
  }

  private sayGone(gone: Track[]): void {
    if (gone.length === 1) this.say("local_file_gone", { title: displayTitle(gone[0]) });
    else if (gone.length) this.say("local_files_gone", { count: gone.length });
  }

  private watchPlayback(generation: number, sourceRef: string | null): void {
    this.playbackTask = new Task((signal) => this.waitForWorkerPlayback(generation, sourceRef, signal), "playback watcher");
  }

  cancelStreamPrefetch(): void {
    this.prefetchTask?.cancel();
    this.prefetchTask = null;
  }

  private async prefetchCurrentTrackFile(sourceUrl: string, signal: AbortSignal): Promise<void> {
    const [ok, result] = await this.library.downloadAudio(sourceUrl, signal);
    if (!ok) return;
    await this.playbackLock.run(async () => {
      // Not the generation: a seek restarts the same track.
      const current = this.tracks.current;
      if (!current || current.source_url !== sourceUrl) return;
      current.file = result.file;
      current.non_cacheable = result.non_cacheable;
      // Only if this track's playback really is over (its watcher is gone). The worker state alone
      // says "joined" for ~1 s after a stream play starts, and a cached file arrives faster than that.
      const watcher = this.playbackTask;
      if (this.tracks.loopMode && (watcher === null || watcher.done) && this.worker.state !== "playing") {
        try {
          await this.advanceQueue({ forceNext: false, preStop: false });
        } catch (e) {
          log.exception("Failed to resume loop playback after stream prefetch", e);
        }
      }
    }, signal);
  }

  private async retryStreamTrackAsFile(track: Track, signal?: AbortSignal, start = 0): Promise<boolean> {
    if (!track.source_url) return false;
    const [ok, result] = await this.library.downloadAudio(track.source_url, signal);
    throwIfAborted(signal);
    if (!ok) return false;
    track.file = result.file;
    track.non_cacheable = result.non_cacheable;
    let generation: number, sourceRef: string | null;
    try {
      [generation, sourceRef] = await this.playTrackInWorker(track, false, { start });
    } catch {
      return false;
    }
    this.watchPlayback(generation, sourceRef);
    this.armRemaining(generation, sourceRef);
    return true;
  }

  private shouldStreamFirstIdle(): boolean {
    return this.config.STREAM_FIRST_IDLE && !this.parked && this.tracks.current === null && !this.tracks.queue.length &&
      this.worker.state !== "playing";
  }

  /** "duplicate": it is playing or queued already (nothing was done). */
  async tryStreamFirstIdlePlay(args: string): Promise<boolean | "duplicate"> {
    if (!this.shouldStreamFirstIdle()) return false;

    let joinOk: boolean, resolved: Result<StreamSource>;
    try {
      const resolving = this.library.resolveStreamSource(args).then((r) => {
        // Joining takes longer: the cover gets ready meanwhile.
        if (r[0] && !r[1].live) this.bot.panels.prepareCover(this.roomId, r[1].thumbnail);
        return r;
      });
      [joinOk, resolved] = await Promise.all([this.bot.joinCall(this), resolving]);
    } catch (e) {
      log.warn(`Stream-first resolve failed, falling back to file download: ${errText(e)}`);
      return false;
    }
    const [success, result] = resolved;
    // A live broadcast goes the queue's way, which treats it as radio.
    if (!joinOk || !success || result.live) return false;

    const sourceUrl = result.source_url;
    if (this.tracks.hasSource(sourceUrl)) return "duplicate";
    const title = result.title || "track";
    const track: Track = {
      title,
      duration: result.duration,
      source_url: sourceUrl,
      stream_url: result.stream_url,
      non_cacheable: true,
      artist: result.artist,
      track: result.track,
      album: result.album,
      channel: result.channel,
      uploader: result.uploader,
      ...(result.thumbnail ? { thumbnail: result.thumbnail } : {}),
    };

    const previousCurrent = this.tracks.current;
    const previousStartedAt = this.currentTrackStartedAt;
    this.cancelStreamPrefetch();
    try {
      await this.playbackLock.run(async () => {
        this.tracks.current = track;
        let generation: number, sourceRef: string | null;
        [generation, sourceRef] = await this.playTrackInWorker(track, false);
        this.bot.pushPlayHistory(this.roomId, track);
        this.watchPlayback(generation, sourceRef);
        this.armAutoAdvance(track.duration, generation, sourceRef);
      });
    } catch (e) {
      log.warn(`Stream-first playback start failed, falling back to file download: ${errText(e)}`);
      await this.playbackLock.run(() => {
        if (this.tracks.current === track) {
          this.tracks.current = previousCurrent;
          this.currentTrackStartedAt = previousStartedAt;
        }
      });
      return false;
    }

    this.announce(track, "now_playing", { title: displayTitle(track) || title });
    this.startPlayTracking(track);

    if (this.config.STREAM_PREFETCH_CURRENT && sourceUrl) {
      this.prefetchTask = new Task((signal) => this.prefetchCurrentTrackFile(sourceUrl, signal), "stream prefetch");
    }
    return true;
  }

  armAutoAdvance(duration: number | null | undefined, expectedGeneration?: number, expectedSource: string | null = null): void {
    if (this.tracks.loopMode) {
      log.info("Loop mode enabled - auto-advance disabled");
      return;
    }
    // Radio plays until `skip` or `stop`.
    if (this.tracks.current?.radio) return;
    if (duration == null) {
      log.warn("No duration available - auto-advance disabled for this track");
      return;
    }
    this.cancelAutoAdvance();
    const generation = expectedGeneration ?? this.playbackGeneration;
    this.autoAdvanceTask = new Task((signal) => this.autoAdvanceTimer(duration, generation, expectedSource, signal), "auto-advance");
  }

  /** Replay the current track on a new worker process, under the playback lock. The restart/recovery
   *  event can arrive in the middle of a track change: replaying right away would start the track twice.
   *  If a track was started after the event, the new worker is already playing it. */
  private scheduleResync(): void {
    const generation = this.playbackGeneration;
    // With resume_when_back a crash continues like a restart does: same place, a pause stays.
    const where = this.config.RESUME_WHEN_BACK_MINUTES > 0 && this.interrupted !== null
      ? { start: this.interrupted, paused: this.pausedAt !== null } : {};
    this.interrupted = null;
    this.bot.trackTask(this.playbackLock.run(async () => {
      if (generation !== this.playbackGeneration) {
        log.info("Skipping resync: a track was started after the worker came back");
        return;
      }
      await this.syncCurrentTrack(false, where);
    }));
  }

  async syncCurrentTrack(announce = true, from: PlayOptions = {}): Promise<boolean> {
    if (!this.tracks.current || !this.inCall) return false;
    const playing = this.tracks.current;
    if (isLocal(playing.source_url) && !(await this.attachLocal(playing))) {
      // Deleted since: on to the next one.
      this.emitTrackFinished("stopped");
      this.retireNowPlaying();
      this.tracks.current = null;
      this.currentTrackStartedAt = null;
      this.pausedAt = null;
      this.pausedWall = null;
      this.sayGone([playing]);
      if (this.tracks.queue.length) await this.advanceQueue({ forceNext: true });
      else await this.worker.stopPlayback(false);
      this.bot.stateChanged();
      return false;
    }
    try {
      this.cancelPlaybackWait();
      // The track restarts from the beginning: close the interrupted play (it isn't a finished
      // listen) and start a new one. Before replaying, which clears the pause state.
      this.emitTrackFinished("stopped");
      await this.worker.stopPlayback(false);
      const current = this.tracks.current;
      const [generation, sourceRef] = await this.playTrackInWorker(current, false, from);
      this.startPlayTracking(current);
      // Paused from the start: nothing of it has been heard yet.
      if (from.paused) this.pausedWall = wall();
      this.watchPlayback(generation, sourceRef);
      this.armRemaining(generation, sourceRef);
      // Without a "now playing" message (after a restart or rejoin) this one is it.
      if (announce) this.announce(current, "synced_current_track_call", { title: current.title }, true);
      return true;
    } catch (e) {
      this.currentTrackStartedAt = null;
      this.retireNowPlaying();
      log.error(`Failed to sync current track after join/recovery: ${errText(e)}`);
      if (announce) this.say("joined_call_but_could", { exc: e instanceof Error ? e.message : String(e) });
      return false;
    }
  }

  cancelPlaybackWait(): void {
    // Also called from the watcher itself (play_ended -> advanceQueue): aborting it then
    // changes nothing, it has no cancellable await left.
    if (this.playbackTask && !this.playbackTask.done) this.playbackTask.cancel();
    this.playbackTask = null;
  }

  /** A playlist/saved queue is still being loaded: the queue isn't really empty. */
  backgroundLoadAlive(): boolean {
    return this.backgroundTask !== null && !this.backgroundTask.done;
  }

  /** The sources waiting to be loaded, in queue order. */
  get pendingSources(): string[] | null {
    const sources = this.tracks.queue.filter((t) => t.unloaded).map((t) => t.source_url!);
    return sources.length ? sources : null;
  }

  /** Stops the loading; what isn't loaded stays in the queue (`stop`, `load` and `leave` drop it). */
  cancelBackgroundLoad(): void {
    if (this.backgroundTask && !this.backgroundTask.done) {
      this.backgroundTask.cancel();
      log.info("Cancelled background queue loader");
    }
    this.backgroundTask = null;
    // The current track's file prefetch is left alone: play/load only add to the queue, and without
    // the file a loop replay or a failed stream would need a new download.
  }

  /** Load what waits unloaded, one ahead, as long as there is any. */
  ensureLoader(): void {
    // Waiting outside an empty call, nothing is loaded (and nothing may start to play).
    if (this.parked || this.backgroundLoadAlive() || !this.tracks.queue.some((t) => t.unloaded)) return;
    this.backgroundTask = new Task((signal) => this.loadWaiting(signal), "background loader");
  }

  /** True if `track` was playing from a stream URL and can still fall back to a file. */
  private isRetryableStreamFailure(track: Track | null): boolean {
    return Boolean(this.config.STREAM_RETRY_TO_FILE_ON_FAIL && track && !track.radio && track.stream_url &&
      track.active_source === track.stream_url && track.source_url && !track.stream_file_retry_done);
  }

  /** Drop the failed track and move on. Caller holds playbackLock. */
  private async finishFailedPlayback(): Promise<void> {
    this.currentTrackStartedAt = null;
    this.emitTrackFinished("error");
    this.retireNowPlaying();
    if (this.tracks.queue.length) {
      await this.advanceQueue({ forceNext: true, preStop: false, drop: true });
      return;
    }
    this.tracks.current = null;
    this.bot.stateChanged();
  }

  /** A stream URL failed after ffmpeg had started (e.g. YouTube 403): play the file instead. The stream-first
   *  path starts a background download of the same track, so wait for it first. Returns false if the track
   *  still could not be played. */
  private async recoverFailedStream(generation: number, track: Track, signal: AbortSignal): Promise<boolean> {
    log.warn(`Stream playback failed, retrying from file: ${track.title}`);
    this.say("stream_failed_retrying_from", {}, { priority: "critical" });

    const prefetch = this.prefetchTask;
    if (prefetch && !prefetch.done) {
      if (!(await abortable(settledWithin(prefetch.promise, 120_000), signal))) {
        log.warn("Stream prefetch still running after 120s, downloading again");
      }
    }

    let ok = false;
    const start = this.startOffset;
    const stale = await this.playbackLock.run(async () => {
      if (generation !== this.playbackGeneration || this.tracks.current !== track) {
        log.info("Ignoring stream fallback (track changed while waiting)");
        return true;
      }
      try {
        let isFile = false;
        try { isFile = Boolean(track.file) && statSync(track.file as string).isFile(); } catch { /* gone */ }
        if (isFile) {
          const [g, sourceRef] = await this.playTrackInWorker(track, false, { start });
          this.watchPlayback(g, sourceRef);
          this.armRemaining(g, sourceRef);
          ok = true;
        } else {
          ok = await this.retryStreamTrackAsFile(track, signal, start);
        }
      } catch (e) {
        if (e instanceof CancelledError) throw e;
        log.exception("Stream fallback to file failed", e);
        ok = false;
      }
      return false;
    }, signal);
    if (stale) return true;

    if (ok) this.announce(track, "now_playing", { title: displayTitle(track) });
    else {
      this.retireNowPlaying();
      this.say("stream_failed_file_fallback");
    }
    return ok;
  }

  private async waitForWorkerPlayback(generation: number, expectedSource: string | null, signal: AbortSignal): Promise<void> {
    let event: WorkerEvent;
    try {
      // play_stopped is the answer to our own stop, and after a seek the old one has the same source:
      // only an end or a failure finishes this watch.
      do {
        event = await this.worker.waitForPlaybackTerminal(expectedSource, signal);
      } while (event.event === "play_stopped");
    } catch (e) {
      if (e instanceof CancelledError) throw e;
      const message = e instanceof Error ? e.message : String(e);
      log.error(`Call worker playback error: ${message}`);
      // A failed stream that falls back to the file gets its own short message
      // (stream_failed_retrying_from); the raw ffmpeg error with the URL is only logged.
      if (!message.includes("InvalidState - failed to capture frame") && !this.isRetryableStreamFailure(this.tracks.current)) {
        this.say("playback_worker_error", { exc: message });
      }
      const retry = await this.playbackLock.run(async () => {
        if (generation !== this.playbackGeneration) {
          log.info("Ignoring playback recovery (generation changed)");
          return null;
        }
        const current = this.tracks.current;
        const source = RoomPlayer.trackSourceRef(current);
        if (expectedSource && source && source !== expectedSource) {
          log.info("Ignoring playback recovery (track changed)");
          return null;
        }
        this.cancelAutoAdvance();
        if (current && this.isRetryableStreamFailure(current)) {
          current.stream_file_retry_done = true;
          return current;
        }
        await this.finishFailedPlayback();
        return null;
      }, signal);
      if (!retry) return;
      // Outside the lock: the stream prefetch needs it to store the file.
      if (await this.recoverFailedStream(generation, retry, signal)) return;
      await this.playbackLock.run(async () => {
        if (generation === this.playbackGeneration && this.tracks.current === retry) await this.finishFailedPlayback();
      }, signal);
      return;
    }

    if (generation !== this.playbackGeneration) {
      log.info("Ignoring stale worker terminal event (generation changed)");
      return;
    }
    const eventSource = event["source"] || event["file"] || event["url"];
    const source = RoomPlayer.trackSourceRef(this.tracks.current);
    if (expectedSource && source && eventSource && eventSource !== expectedSource) {
      log.info("Ignoring stale worker terminal event (track changed)");
      return;
    }
    if (event.event !== "play_ended") return;

    this.emitTrackFinished("finished");
    await this.playbackLock.run(() => this.advanceQueue({ forceNext: !this.tracks.loopMode }), signal);
  }

  /** A source of a playlist or saved queue, ready to queue: downloaded, unless it is radio. */
  private loadSource(url: string, info: Track | undefined, signal?: AbortSignal): Promise<Result<Downloaded>> {
    if (isLocal(url)) return this.bot.music.source(url);
    return info?.radio === "stream" ? this.library.radioSource(url) : this.library.downloadAudio(url, signal);
  }

  async downloadFirstAvailableSource(sources: string[], info?: Map<string, Track>): Promise<[Downloaded | null, number, number]> {
    let failures = 0;
    for (const [index, url] of sources.entries()) {
      const [ok, result] = await this.loadSource(url, info?.get(url));
      if (ok) return [result, index, failures];
      failures++;
    }
    return [null, -1, failures];
  }

  addDownloaded(result: Downloaded): void {
    this.tracks.addToQueue(result);
  }

  private async loadWaiting(signal: AbortSignal): Promise<void> {
    while (this.tracks.queue.some((t) => t.unloaded)) {
      // Only the next one to play: a track loaded before that waits.
      const track = this.tracks.queue[0]!;
      if (!track.unloaded) {
        await sleep(LOADER_POLL_MS, signal);
        continue;
      }
      const batch = track.batch;
      const [ok, result] = await this.loadSource(track.source_url!, track, signal);
      await this.playbackLock.run(async () => {
        // Removed, or loaded by a `jump`, in the meantime.
        const index = this.tracks.queue.indexOf(track);
        if (index < 0 || !track.unloaded) {
          if (ok && !this.tracks.hasSource(result.source_url)) this.library.maybeDeleteTrackFile(TrackQueue.entry(result), "after_playback");
          return;
        }
        if (!ok) {
          this.tracks.queue.splice(index, 1);
          if (batch) this.loadFailures.set(`${batch.label}\n${batch.name}`, (this.loadFailures.get(`${batch.label}\n${batch.name}`) ?? 0) + 1);
        } else if (batch?.dedupe && this.tracks.tracks().some((t) => t !== track && t.source_url === result.source_url)) {
          this.tracks.queue.splice(index, 1);
        } else {
          TrackQueue.fill(track, result);
          if (this.tracks.current === null && index === 0) {
            log.info("Background loader: playback was idle, starting the newly loaded track");
            await this.advanceQueue({ forceNext: true });
          }
        }
        this.reportLoadFailures(batch);
        this.bot.stateChanged();
      }, signal);
    }
    // At once, not when the task settles: an `ensureLoader` right now must start a new one.
    this.backgroundTask = null;
  }

  private reportLoadFailures(batch: Track["batch"]): void {
    if (!batch || this.tracks.queue.some((t) => t.batch?.name === batch.name && t.batch.label === batch.label)) return;
    const key = `${batch.label}\n${batch.name}`;
    const failures = this.loadFailures.get(key);
    this.loadFailures.delete(key);
    if (failures) this.say("failed_load_from", { failures, source_label: batch.label, collection_name: batch.name });
  }

  /** Load one waiting track out of turn (`jump`). The loader's own result for it is then dropped. */
  async loadNow(track: Track): Promise<Result<null>> {
    const [ok, result] = await this.loadSource(track.source_url!, track);
    if (!ok) return [false, result];
    if (track.unloaded) TrackQueue.fill(track, result);
    return [true, null];
  }

  // ── leaving an empty call ─────────────────────────────────────────────────

  cancelAloneTimer(): void {
    this.autoPauseTask?.cancel();
    this.autoPauseTask = null;
    const task = this.aloneTask;
    this.aloneTask = null;
    task?.cancel();
  }

  /** The worker's count of other users in the call changed. */
  private onParticipants(count: number): void {
    const before = this.callOthers;
    this.callOthers = count;
    if (count > 0 || !this.config.LEAVE_WHEN_ALONE) {
      this.cancelAloneTimer();
      if (count > 0 && this.autoPaused) this.bot.trackTask(this.autoResume());
      return;
    }
    if (this.config.RESUME_WHEN_BACK_MINUTES > 0 && before !== null && before > 0) {
      this.autoPauseTask?.cancel();
      this.autoPauseTask = new Task((signal) => this.autoPause(signal), "auto pause");
    }
    if (this.aloneTask === null || this.aloneTask.done) {
      log.info(`Nobody else in the call in ${this.roomId}, leaving in ${Math.round(this.config.LEAVE_WHEN_ALONE_SECONDS)}s unless someone joins`);
      this.aloneTask = new Task((signal) => this.leaveWhenAlone(signal), "leave when alone");
    }
  }

  /** Everyone left: pause at once, silently, so nothing is missed by whoever comes back. */
  private async autoPause(signal: AbortSignal): Promise<void> {
    await sleep(Math.min(tunables.autoPauseSeconds, this.config.LEAVE_WHEN_ALONE_SECONDS) * 1000, signal);
    await this.playbackLock.run(async () => {
      if (this.callOthers !== 0 || !this.inCall || !this.tracks.current) return;
      if (this.currentTrackStartedAt === null || this.pausedAt !== null) return;
      log.info(`Nobody else in the call in ${this.roomId}, pausing`);
      await this.pause();
      this.autoPaused = true;
      this.bot.stateChanged();
    }, signal);
  }

  private async autoResume(): Promise<void> {
    await this.playbackLock.run(async () => {
      if (!this.callOthers || !this.autoPaused || this.pausedAt === null) return;
      if (!this.tracks.current || this.currentTrackStartedAt === null) return;
      log.info(`Somebody is back in the call in ${this.roomId}, resuming`);
      await this.resume();
      this.bot.stateChanged();
    });
  }

  private async leaveWhenAlone(signal: AbortSignal): Promise<void> {
    await sleep(this.config.LEAVE_WHEN_ALONE_SECONDS * 1000, signal);
    this.aloneTask = null;
    if (this.callOthers === 0 && this.inCall) await this.bot.leaveEmptyCall(this);
  }

  private onWorkerEvent(event: WorkerEvent): void {
    const name = event.event;
    switch (name) {
      case "participants": {
        const count = event["count"];
        log.info(`Call participants in ${this.roomId}: ${String(count)} ${JSON.stringify(event["users"])}`);
        if (typeof count === "number" && Number.isInteger(count)) this.onParticipants(count);
        return;
      }
      case "worker_exited":
        // The call is gone until the rejoin, which reports participants again.
        this.interrupted = this.position();
        this.cancelAloneTimer();
        this.callOthers = null;
        return;
      case "compatibility_notice": {
        const message = event["message"];
        if (typeof message === "string" && message) this.say("worker_notice", { message });
        return;
      }
      case "e2ee_unavailable":
        log.warn(`Call audio E2EE unavailable, playing unencrypted: ${String(event["reason"])}`);
        this.say("e2ee_unavailable");
        return;
      case "worker_restart_attempt":
        this.restartFailedNotified = false;
        this.say("call_worker_disconnected_reconnecting", { attempt: event["attempt"], backoff: event["backoff"] }, { priority: "critical" });
        return;
      case "worker_restarted":
        this.restartFailedNotified = false;
        this.say("call_worker_reconnected", {}, { priority: "critical" });
        this.scheduleResync();
        return;
      case "worker_restart_failed":
        this.retireNowPlaying();
        if (!this.restartFailedNotified) {
          this.restartFailedNotified = true;
          this.say("call_worker_could_not", { prefix: this.bot.prefix }, { priority: "critical" });
        }
        return;
      case "worker_heartbeat_timeout":
        log.warn(`Call worker heartbeat timeout detected (${this.roomId})`);
        return;
      case "worker_stop_timeout":
        log.warn(`Call worker stop timeout (${String(event["count"])}/${String(event["threshold"])})`);
        return;
      case "worker_recovering":
        this.interrupted = this.position();
        this.say("playback_backend_stalled_recovering", {}, { priority: "critical" });
        return;
      case "worker_recovered":
        this.say("call_worker_recovered", {}, { priority: "critical" });
        this.scheduleResync();
        return;
    }
  }

  private async autoAdvanceTimer(duration: number, generation: number, expectedSource: string | null, signal: AbortSignal): Promise<void> {
    const total = duration + this.library.autoAdvanceBuffer;
    log.info(`Auto-advance timer set for ${total.toFixed(2)}s (track: ${duration.toFixed(2)}s + buffer: ${this.library.autoAdvanceBuffer.toFixed(2)}s)`);
    await sleep(total * 1000, signal);
    // Under the lock, like every other track change: otherwise a skip running
    // at the same moment starts a track and this starts another on top of it.
    await this.playbackLock.run(async () => {
      if (generation !== this.playbackGeneration) {
        log.info("Skipping stale auto-advance timer (generation changed)");
        return;
      }
      const source = RoomPlayer.trackSourceRef(this.tracks.current);
      if (expectedSource && source && source !== expectedSource) {
        log.info("Skipping stale auto-advance timer (track changed)");
        return;
      }
      await this.advanceQueue({ fromTimer: true });
    }, signal);
  }

  /** Advance watchdog step: force the next track if the current one overran. */
  async checkOverrun(): Promise<void> {
    const hasNext = (): boolean => this.tracks.queue.length > 0 || this.tracks.loopQueue;
    if (this.tracks.loopMode || !this.tracks.current || !hasNext()) return;
    if (this.currentTrackStartedAt === null || this.pausedAt !== null) return;
    const duration = this.tracks.current.duration;
    if (duration == null) return;
    const elapsed = now() - this.currentTrackStartedAt;
    const threshold = duration + this.library.autoAdvanceBuffer + 6.0;
    if (elapsed < threshold || !this.inCall) return;
    const generation = this.playbackGeneration;
    await this.playbackLock.run(async () => {
      // A skip or the timer may have started another track while we waited for the lock.
      if (generation !== this.playbackGeneration) return;
      if (!(this.tracks.current && hasNext())) return;
      log.warn(`Advance watchdog forcing next track after ${elapsed.toFixed(2)}s (threshold ${threshold.toFixed(2)}s, ${this.roomId})`);
      await this.advanceQueue({ forceNext: true });
    });
  }

  /** Start the next track (or replay the current one in loop mode). Caller holds playbackLock. */
  async advanceQueue(o: { fromTimer?: boolean; forceNext?: boolean; preStop?: boolean; drop?: boolean } = {}): Promise<void> {
    try {
      await this.advance(o);
    } finally {
      this.bot.stateChanged();
    }
  }

  private async advance(o: { fromTimer?: boolean; forceNext?: boolean; preStop?: boolean; drop?: boolean }): Promise<void> {
    this.emitTrackFinished("finished");

    const previous = this.tracks.current;
    if (o.fromTimer) this.autoAdvanceTask = null;
    else this.cancelAutoAdvance();
    this.cancelPlaybackWait();

    // `loop queue`: a finished or skipped track goes to the end (a failed one is dropped).
    if (previous && this.tracks.loopQueue && !o.drop) this.requeue(previous);
    // The next one is still being loaded: nothing plays until the loader brings it.
    const waiting = (): boolean => Boolean(this.tracks.queue[0]?.unloaded) && (Boolean(o.forceNext) || !(this.tracks.loopMode && previous));
    let next: Track | null;
    if (waiting()) {
      next = this.tracks.current = null;
      this.ensureLoader();
    } else next = o.forceNext ? this.tracks.getNext() : this.tracks.getCurrentOrNext();
    // Files of the music folder that are gone are passed over, with one message.
    const gone: Track[] = [];
    while (next && isLocal(next.source_url) && !(await this.attachLocal(next))) {
      gone.push(next);
      if (waiting()) {
        next = this.tracks.current = null;
        this.ensureLoader();
      } else next = this.tracks.getNext();
    }
    this.sayGone(gone);
    if (previous && previous !== next) {
      this.library.maybeDeleteTrackFile(previous, "after_playback");
      // A failed track is nothing to go back to.
      if (!o.drop) this.bot.remember(this.roomId, previous);
    }

    if (!next) {
      this.retireNowPlaying();
      this.currentTrackStartedAt = null;
      // The background loader is still fetching the next track; it starts playback itself
      if (!gone.length) this.say(this.backgroundLoadAlive() ? "loading_next_track" : "queue_empty");
      return;
    }

    const loopIndicator = this.tracks.loopMode ? " 🔁" : "";

    if (!this.inCall) {
      log.info("Playback paused: not joined in room call");
      this.currentTrackStartedAt = null;
      this.retireNowPlaying();
      this.say("playback_paused_because_bot", { prefix: this.bot.prefix });
      return;
    }

    let generation: number, source: string | null;
    try {
      [generation, source] = await this.playTrackInWorker(next, o.preStop ?? true);
      this.bot.pushPlayHistory(this.roomId, next);
      // A loop round keeps its message.
      this.announce(next, "now_playing_loop", { title: displayTitle(next), loop_indicator: loopIndicator });
      this.startPlayTracking(next);
      this.watchPlayback(generation, source);
    } catch (e) {
      log.error(`Failed to send track to call worker: ${errText(e)}`);
      if (this.config.STREAM_RETRY_TO_FILE_ON_FAIL && !next.radio && !next.file && next.stream_url) {
        this.say("stream_failed_retrying_from", {}, { priority: "critical" });
        if (await this.retryStreamTrackAsFile(next)) {
          this.announce(next, "now_playing", { title: displayTitle(next) });
          return;
        }
      }
      this.currentTrackStartedAt = null;
      this.retireNowPlaying();
      this.say("failed_play_call", { exc: e instanceof Error ? e.message : String(e) });
      return;
    }
    this.armAutoAdvance(next.duration, generation, source);
  }

  /** Put a played track behind everything upcoming (queue loop). */
  private requeue(track: Track): void {
    delete track.stream_file_retry_done;
    delete track.active_source;
    this.tracks.queue.push(track);
  }

  // ── saved state ───────────────────────────────────────────────────────────

  /** What to keep in data/playback_state.json, or null if there is nothing to continue. */
  savedState(): Omit<SavedRoom, "controlRooms"> | null {
    const parked = this.parked;
    if (!this.tracks.current && !this.tracks.queue.length) return null;
    const personPaused = parked ? parked.personPaused : this.pausedAt !== null && !this.autoPaused;
    return {
      current: this.tracks.current ? savedTrack(this.tracks.current) : null,
      position: parked ? parked.position : this.position(),
      queue: this.tracks.queue.map(savedTrack),
      pending: null,
      loop: this.tracks.loopMode ? "track" : this.tracks.loopQueue ? "queue" : "off",
      pausedBy: personPaused ? "person" : this.autoPaused ? "auto" : null,
      at: parked ? parked.leftAt : Date.now(),
      wait: parked ? parked.wait : this.wantsCall,
    };
  }

  /** Take over what a previous run saved; `join` (by itself or a person's) continues it. */
  restore(saved: SavedRoom, fresh: boolean): void {
    this.tracks.current = saved.current;
    this.tracks.queue = [...saved.queue];
    // A state of a 2.1 development version kept what was still loading apart.
    if (saved.pending) {
      const info = new Map(saved.pending.info);
      const { name, label, dedupe } = saved.pending;
      for (const source of saved.pending.sources) this.tracks.queue.push(waitingTrack(source, info.get(source), { name, label, dedupe }));
    }
    this.tracks.loopMode = saved.loop === "track";
    this.tracks.loopQueue = saved.loop === "queue";
    this.parked = {
      position: saved.position, personPaused: saved.pausedBy === "person", wait: saved.wait && fresh, leftAt: saved.at,
    };
  }

  // ── position, pause, seek ─────────────────────────────────────────────────

  /** Seconds into the current track (pauses don't count). */
  position(): number {
    if (this.currentTrackStartedAt === null) return 0;
    return Math.max(0, (this.pausedAt ?? now()) - this.currentTrackStartedAt);
  }

  /** (Re)arm the auto-advance timer for what is left of the current track. */
  armRemaining(generation = this.playbackGeneration, sourceRef = RoomPlayer.trackSourceRef(this.tracks.current)): void {
    const duration = this.tracks.current?.duration;
    if (duration === null || duration === undefined || this.pausedAt !== null) return;
    this.armAutoAdvance(Math.max(0, duration - this.position()), generation, sourceRef);
  }

  /** Pause the current track. Caller holds playbackLock and checked that something is playing. */
  async pause(): Promise<void> {
    this.cancelAutoAdvance();
    this.pausedAt = now();
    this.pausedWall = wall();
    await this.worker.pausePlayback();
  }

  /** Continue a paused track. Caller holds playbackLock. */
  async resume(): Promise<void> {
    // Shift the start times by the pause length so ETA, auto-advance
    // and the scrobbler's played time ignore the pause
    this.currentTrackStartedAt = this.currentTrackStartedAt! + now() - this.pausedAt!;
    if (this.activePlay && this.pausedWall !== null) this.activePlay.startedAt += wall() - this.pausedWall;
    this.pausedAt = null;
    this.pausedWall = null;
    this.autoPaused = false;
    await this.worker.resumePlayback();
    this.armRemaining();
  }

  /** Continue the current track from `target` seconds, staying paused if it was. No scrobbler events:
   *  it is the same play. Caller holds playbackLock. */
  async seek(target: number): Promise<void> {
    const track = this.tracks.current!;
    const paused = this.pausedAt !== null;
    this.cancelAutoAdvance();
    this.cancelPlaybackWait();
    await this.worker.stopPlayback(true, 3000);
    const [generation, sourceRef] = await this.playTrackInWorker(track, false, { start: target, paused });
    this.watchPlayback(generation, sourceRef);
    this.armRemaining(generation, sourceRef);
  }

  /** Drop everything upcoming, also what isn't loaded yet; the current track plays on. Caller holds
   *  playbackLock. Returns how many tracks were dropped. */
  clearUpcoming(): number {
    const dropped = [...this.tracks.queue];
    this.cancelBackgroundLoad();
    this.loadFailures.clear();
    this.tracks.clearQueue();
    for (const track of dropped) this.library.maybeDeleteTrackFile(track, "after_playback");
    return dropped.length;
  }

  /** Stop the current track as a skip does, without starting anything. */
  private async interrupt(): Promise<void> {
    this.emitTrackFinished("skipped");
    this.cancelPlaybackWait();
    this.cancelAutoAdvance();
    await this.worker.stopPlayback(false);
  }

  /** Play upcoming track `position` (from 1) now. Caller holds playbackLock. False: no such track. */
  async jump(position: number): Promise<boolean> {
    const queue = this.tracks.queue;
    if (!(position >= 1 && position <= queue.length)) return false;
    await this.interrupt();
    queue.unshift(...queue.splice(position - 1, 1));
    await this.advanceQueue({ forceNext: true, preStop: false });
    return true;
  }

  /** Play the track that played last; the current one goes back to the front of the queue. Caller holds
   *  playbackLock. False: nothing played before. */
  async previous(): Promise<boolean> {
    const played = this.bot.played.get(this.roomId);
    let target = played?.pop();
    const gone: Track[] = [];
    // Before stopping anything: a file that is gone is no track to go back to.
    while (target && isLocal(target.source_url) && !(await this.attachLocal(target))) {
      gone.push(target);
      target = played!.pop();
    }
    this.sayGone(gone);
    if (!target) return gone.length > 0;
    await this.interrupt();
    // With queue loop it also waits at the end of the queue: it is taken back from there.
    if (this.tracks.loopQueue) this.unqueue(target.source_url);
    const current = this.tracks.current;
    if (current) {
      delete current.stream_file_retry_done;
      delete current.active_source;
      this.tracks.queue.unshift(current);
    }
    this.tracks.queue.unshift(target);
    // Not "current" any more: advancing must neither remember nor requeue it.
    this.tracks.current = null;
    this.retireNowPlaying();
    await this.advanceQueue({ forceNext: true, preStop: false });
    return true;
  }

  private unqueue(url: string | null | undefined): void {
    if (!url) return;
    const queued = this.tracks.queue.findIndex((t) => t.source_url === url);
    if (queued >= 0) this.tracks.queue.splice(queued, 1);
  }

  /** Skip the current track. Caller holds playbackLock. */
  async skip(): Promise<void> {
    this.emitTrackFinished("skipped");
    this.cancelPlaybackWait();
    await this.worker.stopPlayback(false);
    await this.advanceQueue({ forceNext: true, preStop: false });
  }
}

