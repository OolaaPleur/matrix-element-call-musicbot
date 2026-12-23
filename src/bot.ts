// The music bot: commands, the rooms' players, chat messages and scrobbler events (port of bot.py).
import { execFileSync } from "node:child_process";
import { mkdirSync, readFileSync, renameSync, existsSync, rmSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { CancelledError, Mutex, Task, settledWithin, sleep, withTimeout, WorkQueue } from "./aio.ts";
import { AudioQueue, which, type Downloaded } from "./audio_queue.ts";
import { CallWorkerHost, type CallHandle } from "./call_worker.ts";
import { DATA_DIR, ROOT, defaultsText, fromRoot, type Config } from "./config.ts";
import { Translations } from "./i18n.ts";
import { errText, makeLogger } from "./log.ts";
import { GuardProxy } from "./netguard.ts";
import type { MatrixPort, RawEvent, RoomEventMeta } from "./matrix.ts";
import { codePointCompare, isDict, jsonAscii, pyFixed, pyRound, setOwn } from "./pycompat.ts";
import { loadNowPlaying, loadState, saveState, type SavedRoom } from "./playback_state.ts";
import { RoomPlayer, now, type AudioSettings } from "./room_player.ts";
import { SavedQueueStore, type SavedTrack } from "./saved_queues.ts";
import { SpotifyError, isSpotifyLink, resolveSpotify } from "./spotify.ts";
import { displayTitle, type Track } from "./track_meta.ts";
import { YtDlp } from "./ytdlp.ts";
import { DIGITS, NEXT, PAUSE, PREVIOUS, Panels, REMOVE, SKIP, plainEmoji, type Post } from "./panels.ts";

const log = makeLogger("bot");

// Per-device call membership: _@localpart:server_deviceId_m.call
const PER_DEVICE_CALL_STATE_KEY_RE = /^_(@[^:]+:[^_]+)_/;
export const CALL_MEMBER_TYPE = "org.matrix.msc3401.call.member";
const SEARCH_RESULTS = 5;
const QUEUE_PAGE = 10;
const SEARCH_RESULTS_TTL = 300;
const EMIT_YIELD_MAX_MS = 15_000; // scrobbler events wait at most this long for chat replies
const EMIT_SEND_TIMEOUT_MS = 120_000;
const EMIT_DRAIN_MS = 10_000; // on shutdown
const QUEUE_PENDING_SHOWN = 10; // not yet loaded playlist tracks listed by `queue`
const DECRYPT_RETRY_SECONDS = [3, 8, 20, 60];
const WATCHDOG_MS = 4000;
const STATE_SAVE_MS = 15_000; // the position of what is playing, in data/playback_state.json
const DEFAULT_MEMBERSHIP_MS = 4 * 3600_000; // MatrixRTC's, when a membership names no expiry

export type Priority = "critical" | "normal" | "noisy";
const PRIORITY: Record<Priority, number> = { critical: 0, normal: 1, noisy: 2 };

const COMMANDS = new Set([
  "help", "config", "defaults", "join", "leave", "play", "playnext", "search", "remove", "lang", "queue", "nowplaying",
  "diag", "audio", "normalize", "fadein", "volume", "history", "save", "queues", "deletequeue", "renamequeue", "load",
  "skip", "loop", "shuffle", "pause", "resume", "stop", "status", "seek", "clear", "radio", "soundcloud",
]);

const ALIASES = new Map(Object.entries({
  h: "help", j: "join", lv: "leave", p: "play", pn: "playnext", next: "playnext", sr: "search", find: "search",
  rm: "remove", language: "lang", q: "queue", np: "nowplaying", d: "diag", a: "audio", norm: "normalize", fi: "fadein",
  v: "volume", hist: "history", s: "skip", lp: "loop", ps: "pause", unpause: "resume", rs: "resume", sh: "shuffle",
  random: "shuffle", rnd: "shuffle", x: "stop", st: "status", sv: "save", ld: "load", qs: "queues", dq: "deletequeue",
  rq: "renamequeue", cfg: "config", df: "defaults", sk: "seek", cl: "clear", sc: "soundcloud",
}));

interface OutboundMessage {
  /** instead of a text message with `text` */
  content?: Record<string, unknown>;
  sent?: ((eventId: string) => void) | undefined;
  roomId: string;
  text: string;
  htmlBody: string | null;
  rank: number;
}

interface Emit {
  roomId: string;
  type: string;
  content: Record<string, unknown>;
  details: string;
}

const formatDuration = (seconds: number | null | undefined): string => {
  // Clock format: the same in every language, nothing to translate.
  if (seconds === null || seconds === undefined) return "?";
  const total = pyRound(Math.max(0, seconds));
  const hours = Math.floor(total / 3600), minutes = Math.floor((total % 3600) / 60), secs = total % 60;
  const p = (n: number): string => String(n).padStart(2, "0");
  return hours > 0 ? `${hours}:${p(minutes)}:${p(secs)}` : `${minutes}:${p(secs)}`;
};

const formatTrackLine = (prefix: string, track: Track): string =>
  `${prefix}${displayTitle(track)}${track.duration !== null && track.duration !== undefined ? ` [${formatDuration(track.duration)}]` : ""}`;

export function formatBytes(bytes: number): string {
  let size = Math.max(0, Math.trunc(bytes));
  const units = ["B", "KB", "MB", "GB", "TB"];
  let i = 0;
  while (size >= 1024 && i < units.length - 1) {
    size /= 1024;
    i++;
  }
  return i === 0 ? `${Math.trunc(size)} B` : `${pyFixed(size, 1)} ${units[i]}`;
}

function sumKnownDurations(tracks: unknown[]): number | null {
  let total = 0;
  for (const t of tracks) {
    const d = isDict(t) ? t["duration"] : null;
    if (d === null || d === undefined) return null;
    total += Number(d);
  }
  return total;
}

const parseIntArg = (raw: string): number | null => (/^\s*[+-]?\d+(_\d+)*\s*$/.test(raw) ? Number(raw.trim().replaceAll("_", "")) : null);

/** `90`, `1:30`, `1:02:03` (absolute) or with a leading +/- (relative), in seconds. */
export function parseSeek(raw: string): { seconds: number; relative: boolean } | null {
  const m = /^([+-])?(\d{1,7})((?::[0-5]?\d){0,2})$/.exec(raw.trim());
  if (!m) return null;
  let seconds = Number(m[2]);
  for (const part of (m[3] as string).split(":").filter(Boolean)) seconds = seconds * 60 + Number(part);
  return { seconds: m[1] === "-" ? -seconds : seconds, relative: m[1] !== undefined };
}

/** Is this call membership content a join that hasn't expired? (`ts`: when its event was sent) */
export function liveMembership(content: unknown, ts: number | undefined, at = Date.now()): boolean {
  if (!isDict(content)) return false;
  const entries = Array.isArray(content["memberships"]) ? content["memberships"] : [content];
  return entries.some((m) => {
    if (!isDict(m) || m["application"] !== "m.call") return false;
    if (typeof m["expires_ts"] === "number") return m["expires_ts"] > at;
    const created = typeof m["created_ts"] === "number" ? m["created_ts"] : (ts ?? at);
    return created + (typeof m["expires"] === "number" ? m["expires"] : DEFAULT_MEMBERSHIP_MS) > at;
  });
}

/** str.split(maxsplit=1) */
function splitOnce(text: string): string[] {
  const m = /^\s*(\S+)(?:\s+([\s\S]*))?$/.exec(text);
  if (!m) return [];
  return m[2] ? [m[1] as string, m[2]] : [m[1] as string];
}

function shuffle<T>(items: T[]): void {
  for (let i = items.length - 1; i > 0; i--) {
    const j = Math.floor(Math.random() * (i + 1));
    [items[i], items[j]] = [items[j] as T, items[i] as T];
  }
}

export interface BotOptions {
  dataDir?: string;
  /** where call_worker/ is (tests use a fake one) */
  workerRoot?: string;
  decryptRetrySeconds?: number[];
}

export class IntegratedBot {
  readonly config: Config;
  readonly prefix: string;
  readonly matrix: MatrixPort;
  readonly library: AudioQueue;
  readonly ytdlp: YtDlp;
  readonly savedQueues: SavedQueueStore;
  readonly translations: Translations;
  readonly workerHost: CallWorkerHost;
  /** messages with covers and buttons */
  readonly panels: Panels;
  private savedRooms = new Map<string, SavedRoom>();
  /** ffmpeg's way out for radio: public addresses only */
  readonly guard = new GuardProxy();
  readonly workerE2ee: boolean;
  /** call room id -> normalize/fade-in/volume set by commands */
  readonly roomAudio = new Map<string, AudioSettings>();
  /** call room id -> its player (queue, timers, call worker). Created on the first command for that room,
   *  dropped again when idle. */
  readonly players = new Map<string, RoomPlayer>();
  /** command room -> call room, after `join <room id>` from another room */
  readonly controlRooms = new Map<string, string>();
  private readonly dataDir: string;
  private readonly workerEnv: Record<string, string>;
  private firstSyncDone = false;
  // Commands sent before this process started are not run (seen 2026-11-25: three old
  // `skip`s answered "join call first" right after a restart).
  private readonly startedAtMs = Date.now();
  private readonly joinLock = new Mutex(); // the call limit check together with the start of a call
  private watchdog: Task | null = null;
  private dispatcher: Task | null = null;
  private emitter: Task | null = null;
  private startupWarnings: string[] = [];
  private toolVersions: Record<string, string> = {};
  private checked = false;
  private readonly playHistory = new Map<string, { title: string; duration: number | null; at: number }[]>();
  private readonly messages = new WorkQueue<OutboundMessage>((m) => m.rank);
  private readonly emits = new WorkQueue<Emit>();
  private readonly noisyCooldownUntil = new Map<string, number>();
  private readonly pendingDecrypt = new Map<string, [string, RawEvent][]>();
  private readonly decryptRetrySeconds: number[];
  private readonly closing = new AbortController();
  private readonly invitesInFlight = new Set<string>();
  // room id -> {call.member state_key: user id} for active memberships. Keyed by state_key because one
  // user has one per-device entry per device; the user is in the call while any of them is active.
  private readonly callMemberships = new Map<string, Map<string, { userId: string; content: unknown; ts: number | undefined }>>();
  private readonly stateFile: string;
  private stateScheduled = false;
  private stateClosed = false;
  private stateKey = "";
  private stateWrittenAt = 0;
  // room id -> the last `search`'s result URLs, for `play <n>`
  private readonly searchResults = new Map<string, { at: number; urls: string[] }>();
  private readonly roomLanguages: Map<string, string>;
  private readonly roomLanguagesFile: string;

  constructor(config: Config, matrix: MatrixPort, o: BotOptions = {}) {
    this.config = config;
    this.matrix = matrix;
    this.prefix = config.COMMAND_PREFIX;
    this.dataDir = o.dataDir ?? DATA_DIR;
    this.decryptRetrySeconds = o.decryptRetrySeconds ?? DECRYPT_RETRY_SECONDS;
    this.panels = new Panels(this);
    this.ytdlp = new YtDlp(this.dataDir, { autoUpdate: config.YTDLP_AUTO_UPDATE, proxy: config.PROXY });
    this.library = new AudioQueue(config.AUDIO_DIR, {
      autoAdvanceBuffer: config.AUTO_ADVANCE_BUFFER,
      prerollSilence: config.PREROLL_SILENCE,
      cacheMode: config.AUDIO_CACHE_MODE,
      cacheMaxBytes: config.AUDIO_CACHE_MAX_BYTES,
      cacheDeleteAfterPlayback: config.AUDIO_CACHE_DELETE_AFTER_PLAYBACK,
      cacheDeleteOnShutdown: config.AUDIO_CACHE_DELETE_ON_SHUTDOWN,
      searchMode: config.SEARCH_MODE,
      searchTimeoutSeconds: config.SEARCH_TIMEOUT_SECONDS,
      extractorRetries: config.EXTRACTOR_RETRIES,
      downloadFormat: config.AUDIO_DOWNLOAD_FORMAT,
      audioQuality: config.AUDIO_QUALITY,
      cookiesFile: config.YTDLP_COOKIES_FILE,
      proxy: config.PROXY,
      ytdlpCommand: () => this.ytdlp.command(),
    });
    this.library.inUseTracks = () => [...this.players.values()].flatMap((p) => p.tracks.tracks());

    const data = (name: string): string => join(this.dataDir, name);
    this.workerE2ee = config.WORKER_E2EE_MODE === "true" ||
      (config.WORKER_E2EE_MODE === "auto" && existsSync(data("worker_device.json")));
    log.info(`Call audio E2EE: ${this.workerE2ee ? "on" : "off"} (worker.e2ee = ${config.WORKER_E2EE_MODE}` +
      `${config.WORKER_E2EE_MODE !== "auto" ? "" : this.workerE2ee ? ", worker device found" : ", no worker device"})`);
    log.info(`Calls at the same time: up to ${config.WORKER_MAX_CALLS}`);
    // One call worker process for all calls (call_worker.ts).
    this.workerEnv = {
      MATRIX_HOMESERVER: config.MATRIX_HOMESERVER,
      MATRIX_USER_ID: config.MATRIX_USER_ID,
      MATRIX_ACCESS_TOKEN: config.MATRIX_ACCESS_TOKEN,
      MATRIX_DEVICE_ID: matrix.deviceId,
      NORMALIZE_AUDIO: config.NORMALIZE_AUDIO ? "true" : "false",
      FADE_IN_MS: String(config.FADE_IN_MS),
      VOLUME_PERCENT: String(config.VOLUME_PERCENT),
      WORKER_LOG_MAX_BYTES: String(config.WORKER_LOG_MAX_BYTES),
      WORKER_LOG_BACKUPS: String(config.WORKER_LOG_BACKUPS),
      WORKER_MEMBERSHIP_MODE: config.WORKER_MEMBERSHIP_MODE,
      WORKER_AUDIO_CHANNELS: config.WORKER_STEREO ? "2" : "1",
      WORKER_AUDIO_BITRATE_KBPS: String(config.WORKER_AUDIO_BITRATE_KBPS),
      WORKER_E2EE: this.workerE2ee ? "true" : "false",
      WORKER_DEVICE_FILE: data("worker_device.json"),
      WORKER_CRYPTO_STORE_FILE: data("worker_crypto_store.v8"),
      WORKER_CROSS_SIGNING_KEYS_FILE: data("cross_signing_keys.json"),
    };
    this.workerHost = new CallWorkerHost(o.workerRoot ?? ROOT, {
      maxRestartAttempts: config.WORKER_MAX_RESTART_ATTEMPTS,
      heartbeatInterval: config.WORKER_HEARTBEAT_INTERVAL,
      stopTimeoutRestartThreshold: config.WORKER_STOP_TIMEOUT_RESTART_THRESHOLD,
      envOverrides: this.workerEnv,
    });
    if (this.workerE2ee) this.workerHost.joinTimeout = 120;
    this.savedQueues = new SavedQueueStore(fromRoot(config.SAVED_QUEUES_FILE));
    this.translations = new Translations(join(ROOT, "locales"), join(ROOT, "locales", "custom"));
    if (!this.translations.catalogs.has(config.BOT_LANGUAGE)) log.warn(`bot.language='${config.BOT_LANGUAGE}' has no locale file, using English`);
    this.roomLanguagesFile = data("room_languages.json");
    this.roomLanguages = this.loadRoomLanguages();
    this.stateFile = data("playback_state.json");

    matrix.onRoomEvent((roomId, ev, meta) => this.onRoomEvent(roomId, ev, meta));
    matrix.onInvite((roomId, inviter) => this.trackTask(this.onInvite(roomId, inviter)));
  }

  get userId(): string {
    return this.matrix.userId;
  }

  get maxCalls(): number {
    return this.config.WORKER_MAX_CALLS;
  }

  /** A task nobody waits for: a failure is logged, never fatal. */
  trackTask(p: Promise<unknown>): void {
    p.catch((e) => {
      if (!(e instanceof CancelledError)) log.error("background task failed", e);
    });
  }

  // ── events ────────────────────────────────────────────────────────────────

  private onRoomEvent(roomId: string, ev: RawEvent, meta: RoomEventMeta): void {
    if (ev.type === CALL_MEMBER_TYPE) {
      this.onCallMember(roomId, ev);
      if (!meta.history) this.onSomeoneInCall(roomId, ev);
    }
    else if (ev.type === "m.room.encrypted") {
      if (!meta.history) this.onUndecryptable(roomId, ev);
    } else if (ev.type === "m.room.message" && !meta.history) this.onMessage(roomId, ev);
    else if ((ev.type === "m.reaction" || ev.type === "m.room.redaction") && !meta.history) this.onButton(roomId, ev);
  }

  /** A reaction, or one taken back: perhaps a button press. */
  private onButton(roomId: string, ev: RawEvent): void {
    const sender = String(ev.sender ?? "");
    if (sender === this.userId || !this.firstSyncDone || (ev.origin_server_ts ?? 0) < this.startedAtMs) return;
    const content = isDict(ev.content) ? ev.content : {};
    if (ev.type === "m.reaction") {
      const relation = content["m.relates_to"];
      if (isDict(relation)) this.panels.onReaction(roomId, ev.event_id, sender, relation);
    } else {
      // room version 11 moved `redacts` into the content
      this.panels.onRedaction(roomId, sender, String(ev["redacts"] ?? content["redacts"] ?? ""));
    }
  }

  /** What a button under one of the bot's messages does; `key` without variation selector. */
  async pressButton(post: Post, key: string): Promise<void> {
    const is = (emoji: string): boolean => plainEmoji(emoji) === key;
    const run = (command: string): Promise<void> => this.runCommand(post.roomId, `${this.prefix} ${command}`);
    switch (post.kind) {
      case "now": {
        const player = this.players.get(post.roomId);
        // Only for the track the message is about, in its own call.
        if (!player || player.tracks.current !== post.track || this.callRoomFor(post.roomId) !== post.roomId) return;
        if (is(PAUSE)) return run(player.pausedAt !== null ? "resume" : "pause");
        return run(is(SKIP) ? "skip" : "loop");
      }
      case "search": {
        const url = post.urls?.[DIGITS.findIndex(is)];
        if (url) await run(`play ${url}`);
        return;
      }
      case "queue":
        return this.turnQueuePage(post, is(NEXT) ? 1 : -1);
      case "added":
        return this.removeAdded(post);
    }
  }

  private async turnQueuePage(post: Post, step: number): Promise<void> {
    const page = this.queueText(post.roomId, (post.page ?? 0) + step);
    post.page = page.page;
    this.panels.edit(post.roomId, post.eventId!, page.text);
  }

  /** Does this very track still wait in some room? */
  isQueued(track: Track): boolean {
    return [...this.players.values()].some((p) => p.tracks.queue.includes(track));
  }

  /** ❌ under "added to queue": exactly that track, if it still waits. */
  private async removeAdded(post: Post): Promise<void> {
    const player = this.player(post.roomId);
    const removed = await player.playbackLock.run(() => {
      const index = player.tracks.queue.indexOf(post.track!);
      if (index < 0) return false;
      player.tracks.queue.splice(index, 1);
      this.library.maybeDeleteTrackFile(post.track!, "after_playback");
      return true;
    });
    // Pressed twice at once: the second finds it retired.
    if (post.retired) return;
    this.panels.remove(post);
    if (removed) this.panels.edit(post.roomId, post.eventId!, this.t(post.roomId, "queue_removed", { title: displayTitle(post.track!) }));
    this.stateChanged();
  }

  private onCallMember(roomId: string, ev: RawEvent, seeding = false): void {
    const content = isDict(ev.content) ? ev.content : {};
    const stateKey = typeof ev["state_key"] === "string" ? (ev["state_key"] as string) : "";
    if (!stateKey) return;
    let userId: string, active: boolean;
    const perDevice = PER_DEVICE_CALL_STATE_KEY_RE.exec(stateKey);
    if (perDevice) {
      userId = perDevice[1] as string;
      active = content["application"] === "m.call";
    } else {
      // Legacy format: state_key = @user:server, content has a memberships list
      userId = stateKey;
      const list = Array.isArray(content["memberships"]) ? content["memberships"] : [];
      active = list.some((m) => isDict(m) && m["application"] === "m.call");
    }
    let room = this.callMemberships.get(roomId);
    if (!room) this.callMemberships.set(roomId, (room = new Map()));
    // Only this device's entry: an old empty entry of another device must not remove a user who is
    // still in the call (seen 2026-11-15).
    const changed = room.has(stateKey) !== active;
    if (active) room.set(stateKey, { userId, content, ts: ev.origin_server_ts });
    else room.delete(stateKey);
    // Room state repeats the ended calls of every device: only a real join or leave is news.
    if (!seeding) (changed ? log.info : log.debug)(`call_member state room=${roomId} user=${userId} active=${active}`);
    else if (active) log.info(`seed call_participants: room=${roomId} user=${userId} active=true`);
  }

  getCallParticipants(roomId: string): string[] {
    return [...new Set([...(this.callMemberships.get(roomId)?.values() ?? [])].map((m) => m.userId))].filter((u) => u !== this.userId);
  }

  /** A membership event of somebody else who is in the call now. */
  private onSomeoneInCall(roomId: string, ev: RawEvent): void {
    const player = this.players.get(roomId);
    if (!player?.parked?.wait) return;
    const entry = this.callMemberships.get(roomId)?.get(String(ev["state_key"] ?? ""));
    if (entry && entry.userId !== this.userId && liveMembership(entry.content, entry.ts)) this.comeBack(player);
  }

  /** May the bot still go back to this room's call by itself? */
  private awaiting(player: RoomPlayer): boolean {
    const parked = player.parked;
    return Boolean(parked?.wait && Date.now() <= parked.leftAt + this.config.RESUME_WHEN_BACK_MINUTES * 60_000);
  }

  /** Somebody joined the call the bot left because it was empty (or that it was in before a restart). */
  private comeBack(player: RoomPlayer): void {
    if (player.returning || player.wantsCall || !this.awaiting(player)) return;
    player.returning = true;
    log.info(`Somebody is in the call in ${player.roomId}: going back`);
    // We come for somebody: if the worker finds nobody there, that counts as everyone leaving.
    player.callOthers = 1;
    this.trackTask(this.joinCall(player, { quiet: true }).finally(() => { player.returning = false; }));
  }

  // ── saved playback state ──────────────────────────────────────────────────

  /** Something that is saved changed: write it soon (once for several changes). */
  stateChanged(): void {
    if (this.stateScheduled) return;
    this.stateScheduled = true;
    setImmediate(() => {
      this.stateScheduled = false;
      if (!this.stateClosed) this.panels.sweepAdded();
      this.writeState();
    });
  }

  /** Writes when something changed, and every 15 s while a call is on (the position). */
  writeState(): void {
    if (this.stateClosed) return;
    const rooms = new Map<string, SavedRoom>();
    let inCall = false;
    for (const [roomId, player] of this.config.RESUME_WHEN_BACK_MINUTES > 0 ? this.players : []) {
      const state = player.savedState();
      if (!state) continue;
      inCall ||= player.wantsCall;
      rooms.set(roomId, { ...state, controlRooms: [...this.controlRooms].filter(([, t]) => t === roomId).map(([r]) => r) });
    }
    // Position and time alone are no change (they move all the time).
    const messages = this.panels.persisted();
    const key = JSON.stringify([[...rooms].map(([id, s]) => [id, { ...s, position: 0, at: 0 }]), messages]);
    if (key === this.stateKey && !(inCall && now() - this.stateWrittenAt >= STATE_SAVE_MS / 1000)) return;
    if (!rooms.size && !messages.length && !this.stateKey) return; // nothing to save, nothing saved
    this.stateKey = key;
    this.stateWrittenAt = now();
    this.savedRooms = rooms;
    saveState(this.stateFile, rooms, messages);
  }

  /** At start: take over the saved rooms. `rejoinSaved` follows once the call members are known. */
  restoreState(): void {
    if (this.config.RESUME_WHEN_BACK_MINUTES <= 0) return;
    for (const [roomId, saved] of loadState(this.stateFile)) {
      const fresh = Date.now() - saved.at <= this.config.RESUME_WHEN_BACK_MINUTES * 60_000;
      const player = this.playerOf(roomId);
      player.restore(saved, fresh);
      for (const control of saved.controlRooms) this.controlRooms.set(control, roomId);
      log.info(`Restored the queue of ${roomId}${fresh && saved.wait ? "" : " (not rejoining by itself)"}`);
    }
    if (this.players.size) this.stateKey = "restored";
  }

  /** Go back to the restored calls somebody is in; the others are waited for. */
  rejoinSaved(): void {
    for (const player of this.players.values()) {
      const members = [...(this.callMemberships.get(player.roomId)?.values() ?? [])];
      if (members.some((m) => m.userId !== this.userId && liveMembership(m.content, m.ts))) this.comeBack(player);
    }
  }

  /** After a restart the current members aren't in any new timeline event: read them from room state. */
  private async seedCallParticipants(): Promise<void> {
    let rooms: string[];
    try {
      rooms = await this.matrix.joinedRooms();
    } catch (e) {
      log.warn(`seed call participants: ${errText(e)}`);
      return;
    }
    for (const roomId of rooms) {
      try {
        for (const ev of await this.matrix.roomState(roomId)) if (ev.type === CALL_MEMBER_TYPE) this.onCallMember(roomId, ev, true);
      } catch (e) {
        log.warn(`seed call participants: room state failed for ${roomId}: ${errText(e)}`);
      }
    }
  }

  private onUndecryptable(roomId: string, ev: RawEvent): void {
    if (ev.sender === this.userId || (ev.origin_server_ts ?? 0) < this.startedAtMs) return;
    const session = String(ev.content?.["session_id"] ?? "");
    let pending = this.pendingDecrypt.get(session);
    if (pending) {
      pending.push([roomId, ev]);
      return;
    }
    this.pendingDecrypt.set(session, (pending = [[roomId, ev]]));
    this.trackTask(this.retryDecrypt(session));
  }

  private async retryDecrypt(session: string): Promise<void> {
    for (const delay of this.decryptRetrySeconds) {
      await sleep(delay * 1000, this.closing.signal);
      const probe = this.pendingDecrypt.get(session)?.[0];
      if (!probe) return;
      try {
        await this.matrix.decrypt(probe[0], probe[1]);
      } catch {
        continue;
      }
      const pending = this.pendingDecrypt.get(session) ?? [];
      this.pendingDecrypt.delete(session);
      for (const [roomId, ev] of pending) {
        try {
          const plain = await this.matrix.decrypt(roomId, ev);
          if (plain.type === "m.room.message") this.onMessage(roomId, plain);
          else if (plain.type === "m.reaction") this.onButton(roomId, plain);
        } catch (e) {
          log.debug(`E2EE retry: failed to decrypt ${ev.event_id}: ${errText(e)}`);
        }
      }
      return;
    }
    this.pendingDecrypt.delete(session);
    log.debug(`E2EE: key for session ${session} never arrived, giving up`);
  }

  private onMessage(roomId: string, ev: RawEvent): void {
    const body = ev.content?.["body"];
    if (ev.content?.["msgtype"] !== "m.text" || typeof body !== "string") return;
    if (ev.sender === this.userId || !this.firstSyncDone) return;
    if ((ev.origin_server_ts ?? 0) < this.startedAtMs) {
      log.info(`Ignoring a message sent before startup (${ev.event_id})`);
      return;
    }
    // Own task: a `play` that downloads for a while must not hold up `skip`/`stop`.
    if (body.trim().startsWith(this.prefix)) this.trackTask(this.runCommand(roomId, body));
  }

  async runCommand(roomId: string, body: string): Promise<void> {
    try {
      await this.handleCommand(roomId, body);
    } catch (e) {
      if (e instanceof CancelledError) return;
      log.exception(`Command failed: ${JSON.stringify(body.slice(0, 200))}`, e);
      this.sendMessage(roomId, this.t(roomId, "command_failed", { exc: e instanceof Error ? e.message : String(e) }));
    }
  }

  private async onInvite(roomId: string, inviter: string): Promise<void> {
    const trusted = this.config.AUTO_ACCEPT_INVITES_FROM;
    if (trusted.length) {
      if (!trusted.includes(inviter)) {
        log.info(`Ignoring invite from ${inviter} to ${roomId} (not in auto_accept_invites_from)`);
        return;
      }
    } else if (!this.config.AUTO_ACCEPT_INVITES) {
      log.info(`Invite received for ${roomId} but auto-accept is disabled`);
      return;
    }
    if (this.invitesInFlight.has(roomId)) return;
    this.invitesInFlight.add(roomId);
    try {
      log.info(`Invited to ${roomId} by ${inviter}`);
      await this.matrix.join(roomId);
      this.sendMessage(roomId, this.t(roomId, "bot_ready", { prefix: this.prefix }));
    } finally {
      this.invitesInFlight.delete(roomId);
    }
  }

  // ── chat messages and scrobbler events ────────────────────────────────────

  sendMessage(roomId: string, text: string, priority: Priority = "normal", htmlBody: string | null = null): void {
    let resolved = priority;
    if (priority === "normal" && (text.startsWith("❌") || text.startsWith("⚠️"))) resolved = "critical";
    if (resolved === "noisy") {
      if (this.config.QUIET_MODE) return;
      const key = `${roomId}\n${text}`;
      const until = this.noisyCooldownUntil.get(key);
      if (until !== undefined && now() < until) return;
      this.noisyCooldownUntil.set(key, now() + 2.5);
    }
    this.messages.put({ roomId, text, htmlBody, rank: PRIORITY[resolved] });
  }

  /** A message with its own content; `sent` gets the event id once it is out. */
  sendContent(roomId: string, content: Record<string, unknown>, sent?: (eventId: string) => void): void {
    this.messages.put({ roomId, text: "", htmlBody: null, content, sent, rank: PRIORITY.normal });
  }

  /** Resolves when nothing waits to be sent. */
  messagesSent(): Promise<void> {
    return this.messages.join();
  }

  private async dispatchLoop(signal: AbortSignal): Promise<void> {
    for (;;) {
      const msg = await this.messages.get(signal);
      try {
        const content: Record<string, unknown> = msg.content ?? { msgtype: "m.text", body: msg.text };
        if (this.config.RICH_FORMATTING && msg.htmlBody) {
          content["format"] = "org.matrix.custom.html";
          content["formatted_body"] = msg.htmlBody;
        }
        const eventId = await this.matrix.send(msg.roomId, "m.room.message", content, signal);
        msg.sent?.(eventId);
      } catch (e) {
        log.error(`Error sending message: ${errText(e)}`);
      } finally {
        this.messages.done();
      }
    }
  }

  queueEmit(roomId: string, type: string, content: Record<string, unknown>, details: string): void {
    // Scrobbler events go out in order through one background task, so playback never waits on Matrix.
    if (this.config.SCROBBLER_EVENTS) this.emits.put({ roomId, type, content, details });
  }

  private async emitLoop(signal: AbortSignal): Promise<void> {
    for (;;) {
      const { roomId, type, content, details } = await this.emits.get(signal);
      const kind = type.slice(type.lastIndexOf(".") + 1);
      // Chat replies first: both share the account's send rate limit, and a
      // scrobbler event can wait a few seconds while a command's reply can't.
      await settledWithin(this.messages.join(), EMIT_YIELD_MAX_MS);
      try {
        await withTimeout(EMIT_SEND_TIMEOUT_MS, (s) => this.matrix.send(roomId, type, content, AbortSignal.any([s, signal])));
        log.info(`Emitted ${kind} play_id=${String(content["play_id"])} ${details}`);
      } catch (e) {
        log.warn(`Emit ${kind} play_id=${String(content["play_id"])} failed: ${errText(e)} (${details})`);
      } finally {
        this.emits.done();
      }
    }
  }

  private async watchdogLoop(signal: AbortSignal): Promise<void> {
    for (;;) {
      await sleep(WATCHDOG_MS, signal);
      this.dropIdlePlayers();
      this.writeState();
      for (const player of [...this.players.values()]) {
        try {
          await player.checkOverrun();
        } catch (e) {
          if (e instanceof CancelledError) throw e;
          log.error(`Advance watchdog error (${player.roomId}): ${errText(e)}`);
        }
      }
    }
  }

  /** The background tasks; `start` calls it, tests without a homeserver call it directly. */
  startLoops(): void {
    this.panels.start();
    this.firstSyncDone = true;
    this.dispatcher ??= new Task((s) => this.dispatchLoop(s), "message dispatcher");
    this.emitter ??= new Task((s) => this.emitLoop(s), "scrobbler events");
    this.watchdog ??= new Task((s) => this.watchdogLoop(s), "advance watchdog");
  }

  // ── languages and texts ───────────────────────────────────────────────────

  private loadRoomLanguages(): Map<string, string> {
    try {
      const data: unknown = JSON.parse(readFileSync(this.roomLanguagesFile, "utf8"));
      return new Map(isDict(data) ? Object.entries(data).map(([k, v]) => [k, String(v)]) : []);
    } catch (e) {
      if ((e as NodeJS.ErrnoException).code !== "ENOENT") log.warn(`Could not read ${this.roomLanguagesFile}: ${errText(e)}`);
      return new Map();
    }
  }

  private saveRoomLanguages(): void {
    const tmp = this.roomLanguagesFile.replace(/\.json$/, ".tmp");
    mkdirSync(this.dataDir, { recursive: true });
    const sorted: Record<string, string> = {};
    for (const k of [...this.roomLanguages.keys()].sort(codePointCompare)) setOwn(sorted, k, this.roomLanguages.get(k) as string);
    writeFileSync(tmp, jsonAscii(sorted));
    renameSync(tmp, this.roomLanguagesFile);
  }

  roomLanguage(roomId: string): string {
    const language = this.roomLanguages.get(roomId) || this.config.BOT_LANGUAGE;
    return this.translations.catalogs.has(language) ? language : "en";
  }

  /** A chat message in the room's language (see i18n.ts, locales/). */
  t(roomId: string, key: string, values: Record<string, unknown> = {}): string {
    return this.translations.text(this.roomLanguage(roomId), key, values);
  }

  private languageLabel(code: string): string {
    const name = this.translations.names.get(code) ?? code;
    return name !== code ? `${name} (${code})` : code;
  }

  private configText(): string {
    const c = this.config;
    const onoff = (v: boolean): string => (v ? "On" : "Off");
    const s = (v: number): string => `${pyFixed(v, 1)}s`;
    const lines = [
      "⚙️ Active config",
      `Config file: ${c.configFile}`,
      `Audio dir: ${c.AUDIO_DIR}`,
      `Saved queues: ${c.SAVED_QUEUES_FILE}`,
      `Pre-roll silence: ${s(c.PREROLL_SILENCE)}`,
      `Auto-advance buffer: ${s(c.AUTO_ADVANCE_BUFFER)}`,
      `Normalize audio: ${onoff(c.NORMALIZE_AUDIO)}`,
      `Fade-in: ${c.FADE_IN_MS}ms`,
      `Volume: ${c.VOLUME_PERCENT}%`,
      `Scrobbler events: ${onoff(c.SCROBBLER_EVENTS)}`,
      `Cache mode: ${c.AUDIO_CACHE_MODE}`,
      `Cache max size: ${formatBytes(c.AUDIO_CACHE_MAX_BYTES)}`,
      `Delete after playback: ${onoff(c.AUDIO_CACHE_DELETE_AFTER_PLAYBACK)}`,
      `Delete on shutdown: ${onoff(c.AUDIO_CACHE_DELETE_ON_SHUTDOWN)}`,
      `Search mode: ${c.SEARCH_MODE}`,
      `Search timeout: ${s(c.SEARCH_TIMEOUT_SECONDS)}`,
      `Extractor retries: ${c.EXTRACTOR_RETRIES}`,
      `Download format: ${c.AUDIO_DOWNLOAD_FORMAT}`,
      `Audio quality: ${c.AUDIO_QUALITY}`,
      `Stream first when idle: ${onoff(c.STREAM_FIRST_IDLE)}`,
      `Stream prefetch current: ${onoff(c.STREAM_PREFETCH_CURRENT)}`,
      `Stream retry to file on fail: ${onoff(c.STREAM_RETRY_TO_FILE_ON_FAIL)}`,
      `SoundCloud fallback: ${onoff(c.SOUNDCLOUD_FALLBACK)}`,
      `yt-dlp auto-update: ${onoff(c.YTDLP_AUTO_UPDATE)}`,
      `Cover: ${c.COVER}`,
      `Reaction buttons: ${onoff(c.REACTION_BUTTONS)}`,
      `Skip cooldown: ${s(c.SKIP_COOLDOWN_SECONDS)}`,
      `Worker restarts: ${c.WORKER_MAX_RESTART_ATTEMPTS}`,
      `Worker heartbeat: ${s(c.WORKER_HEARTBEAT_INTERVAL)}`,
      `Stop-timeout recovery: ${c.WORKER_STOP_TIMEOUT_RESTART_THRESHOLD}`,
      `Worker membership mode: ${c.WORKER_MEMBERSHIP_MODE}`,
      `Call audio: ${c.WORKER_STEREO ? "stereo" : "mono"}, ${c.WORKER_AUDIO_BITRATE_KBPS ? `${c.WORKER_AUDIO_BITRATE_KBPS} kbps` : "default bitrate"}`,
      `Call audio E2EE: ${onoff(this.workerE2ee)} (${c.WORKER_E2EE_MODE})`,
      `Calls at the same time: ${c.WORKER_MAX_CALLS}`,
      `Resume when someone is back: ${c.RESUME_WHEN_BACK_MINUTES ? `within ${c.RESUME_WHEN_BACK_MINUTES} min` : "Off"}`,
      `Playlist max tracks/request: ${c.PLAYLIST_MAX_TRACKS_PER_REQUEST}`,
      `Playlist background concurrency: ${c.PLAYLIST_BACKGROUND_LOAD_CONCURRENCY}`,
      `History limit: ${c.HISTORY_LIMIT}`,
      c.AUTO_ACCEPT_INVITES_FROM.length
        ? `Auto-accept invites: trusted: ${c.AUTO_ACCEPT_INVITES_FROM.join(", ")}`
        : `Auto-accept invites: ${onoff(c.AUTO_ACCEPT_INVITES)}`,
      `Progress messages: ${onoff(c.SHOW_PROGRESS_MESSAGES)}`,
      `Quiet mode: ${onoff(c.QUIET_MODE)}`,
      `Log level: ${c.LOG_LEVEL}`,
      `Log file: ${c.LOG_FILE}`,
      `Clean log: ${c.CLEAN_LOG_ENABLED ? c.CLEAN_LOG_FILE : "Off"}`,
    ];
    if (c.AUDIO_CACHE_MAX_BYTES_CLAMPED) lines.push("Cache max was below 200MB, clamped to minimum 200MB for size_lru stability");
    return lines.join("\n");
  }

  pushPlayHistory(roomId: string, track: Track): void {
    if (!roomId || typeof track.title !== "string" || !track.title) return;
    let h = this.playHistory.get(roomId);
    if (!h) this.playHistory.set(roomId, (h = []));
    h.unshift({ title: track.title, duration: track.duration ?? null, at: Math.trunc(Date.now() / 1000) });
    h.length = Math.min(h.length, Math.max(1, this.config.HISTORY_LIMIT));
  }

  // ── rooms and their players ───────────────────────────────────────────────

  /** Overridden by tests. */
  newWorker(roomId: string): CallHandle {
    return this.workerHost.handle(roomId);
  }

  /** The call a command from `roomId` controls: its own, or the one `join <room>` started. */
  private callRoomFor(roomId: string): string {
    const target = this.controlRooms.get(roomId);
    const bound = target ? this.players.get(target) : undefined;
    if (target && bound && (bound.wantsCall || this.awaiting(bound))) return target;
    if (target) this.controlRooms.delete(roomId);
    return roomId;
  }

  private playerOf(callRoom: string): RoomPlayer {
    let player = this.players.get(callRoom);
    if (!player) this.players.set(callRoom, (player = new RoomPlayer(this, callRoom, this.newWorker(callRoom))));
    player.lastUsed = now();
    return player;
  }

  /** The player of the call a command from `roomId` controls, created if needed. */
  player(roomId: string): RoomPlayer {
    return this.playerOf(this.callRoomFor(roomId));
  }

  /** [worker] leave_when_alone: nobody else was in the call for a while. */
  async leaveEmptyCall(player: RoomPlayer): Promise<void> {
    const minutes = this.config.RESUME_WHEN_BACK_MINUTES;
    const left = await this.joinLock.run(async () => {
      if (!player.inCall || player.callOthers !== 0) return false;
      log.info(`Leaving the call in ${player.roomId}: nobody else in it`);
      await player.leave({ park: minutes > 0 });
      return true;
    });
    if (!left) return;
    // Tell the call room and every room whose commands were bound to it.
    const rooms = [player.roomId, ...[...this.controlRooms].filter(([, t]) => t === player.roomId).map(([r]) => r)];
    const key = player.parked ? "left_call_alone_return" : "left_call_alone";
    for (const roomId of rooms) {
      if (!player.parked) this.controlRooms.delete(roomId);
      this.sendMessage(roomId, this.t(roomId, key, { prefix: this.prefix, minutes }));
    }
    this.stateChanged();
  }

  dropIdlePlayers(): void {
    for (const [roomId, player] of this.players) if (player.idle) this.players.delete(roomId);
  }

  activeCalls(): RoomPlayer[] {
    return [...this.players.values()].filter((p) => p.wantsCall);
  }

  /** Join `player`'s call unless the bot is already in `max_calls` other calls. The refusal goes to
   *  `replyRoom` (default: the player's room). */
  async joinCall(player: RoomPlayer, o: { announceIfAlreadyJoined?: boolean; replyRoom?: string; quiet?: boolean } = {}): Promise<boolean> {
    if (player.inCall) return player.join(o.announceIfAlreadyJoined);
    const refused = await this.joinLock.run(async () => {
      if (o.quiet ? this.atCallLimit(player) : await this.refuseAtCallLimit(player, o.replyRoom)) return true;
      // Counts towards the limit from here on, before the worker is up.
      player.worker.reserve(player.roomId);
      return false;
    });
    return refused ? false : player.join(o.announceIfAlreadyJoined);
  }

  private atCallLimit(player: RoomPlayer): boolean {
    return !player.wantsCall && this.activeCalls().filter((p) => p !== player).length >= this.maxCalls;
  }

  /** True (and a message) if `player` isn't in a call and the bot is in `max_calls` others. */
  private async refuseAtCallLimit(player: RoomPlayer, replyRoom?: string): Promise<boolean> {
    if (player.wantsCall) return false;
    const busy = this.activeCalls().filter((p) => p !== player);
    if (busy.length < this.maxCalls) return false;
    const to = replyRoom || player.roomId;
    const rooms: string[] = [];
    for (const p of busy) rooms.push(await this.roomLabel(p.roomId));
    this.sendMessage(to, this.t(to, "call_limit_reached", { count: this.maxCalls, rooms: rooms.join(", "), prefix: this.prefix }));
    return true;
  }

  private async roomLabel(roomId: string): Promise<string> {
    let name = "";
    try {
      name = await this.matrix.roomName(roomId);
    } catch (e) {
      log.debug(`room name of ${roomId}: ${errText(e)}`);
    }
    return name && name !== roomId ? `${name} (${roomId})` : roomId;
  }

  /** The player of this room's call, or null (and a hint) if the bot isn't in it. */
  private requireJoined(roomId: string, commandName: string): RoomPlayer | null {
    const player = this.players.get(this.callRoomFor(roomId));
    if (player?.worker.running) return player;
    this.sendMessage(roomId, this.t(roomId, "join_call_first_with", { prefix: this.prefix, command_name: commandName }));
    return null;
  }

  // ── commands ──────────────────────────────────────────────────────────────

  async handleCommand(roomId: string, message: string): Promise<void> {
    const parts = splitOnce(message.trim().slice(this.prefix.length).trim());
    if (!parts.length) return;
    let command = (parts[0] as string).toLowerCase();
    const args = parts[1] ?? "";
    command = ALIASES.get(command) ?? command;
    if (!COMMANDS.has(command)) {
      this.sendMessage(roomId, this.t(roomId, "unknown_command_help", { prefix: this.prefix }));
      return;
    }
    if (command === "load" || command === "clear") {
      // Replaces or empties the queue: one at a time with `play` (which takes this lock itself).
      await this.player(roomId).playRequestLock.run(() => this.command(roomId, command, args));
    } else {
      await this.command(roomId, command, args);
    }
    this.stateChanged();
  }

  private async command(room: string, command: string, args: string): Promise<void> {
    const t = (key: string, values: Record<string, unknown> = {}): string => this.t(room, key, values);
    const reply = (key: string, values: Record<string, unknown> = {}): void => this.sendMessage(room, t(key, values));
    const onoff = (v: boolean): string => t(v ? "on" : "off");
    const prefix = this.prefix;

    switch (command) {
      case "help":
        this.sendMessage(room, t("help", { prefix, results: SEARCH_RESULTS }));
        return;
      case "config":
        this.sendMessage(room, this.configText());
        return;
      case "defaults":
        this.sendMessage(room, defaultsText());
        return;
      case "join": {
        const target = args.trim().startsWith("!") && args.includes(":") ? args.trim() : null;
        if (target && target !== room) {
          // Join another room's call; this room's commands then control it.
          const player = this.playerOf(target);
          if (player.inCall) reply("already_joined_call", { target });
          else if (!player.worker.available) reply("call_worker_missing");
          else if (await this.joinCall(player, { replyRoom: room })) {
            this.controlRooms.set(room, target);
            reply("joined_call_in", { target });
          }
          // A failed join was reported already (call limit here, worker error there).
        } else {
          await this.joinCall(this.player(room), { announceIfAlreadyJoined: true });
        }
        return;
      }
      case "leave": {
        const player = this.players.get(this.callRoomFor(room));
        if (!player?.wantsCall) {
          // Left an empty call and would come back: a person's `leave` ends that.
          if (!player || !this.awaiting(player)) return reply("not_currently_call");
          player.parked!.wait = false;
          this.controlRooms.delete(room);
          return reply("return_cancelled", { prefix });
        }
        await player.leave();
        this.controlRooms.delete(room);
        reply("left_element_call");
        return;
      }
      case "lang": {
        const code = args.trim().toLowerCase();
        const available = this.translations.languages.map((c) => this.languageLabel(c)).join(", ");
        if (!code) {
          return reply("lang_current", {
            language: this.languageLabel(this.roomLanguage(room)), available, prefix, default: this.config.BOT_LANGUAGE,
          });
        }
        if (code === "default") {
          this.roomLanguages.delete(room);
          this.saveRoomLanguages();
          return reply("lang_reset", { language: this.languageLabel(this.roomLanguage(room)) });
        }
        if (!this.translations.catalogs.has(code)) return reply("lang_unknown", { code, available });
        this.roomLanguages.set(room, code);
        this.saveRoomLanguages();
        reply("lang_set", { language: this.languageLabel(code) });
        return;
      }
      case "search": {
        if (!args) return reply("usage_search_query", { prefix });
        const [ok, results] = await this.library.search(args, SEARCH_RESULTS);
        if (!ok) return reply("search_failed", { results });
        if (!results.length) return reply("no_results_found");
        this.searchResults.set(room, { at: now(), urls: results.map((r) => r.url) });
        const lines = [`🔎 ${args}`, ""];
        results.forEach((r, i) => {
          const duration = r.duration ? ` [${formatDuration(r.duration)}]` : "";
          const channel = r.channel ? ` · ${r.channel}` : "";
          lines.push(`${i + 1}. ${r.title}${duration}${channel}`);
        });
        lines.push("", t("search_pick_hint", { prefix, minutes: Math.floor(SEARCH_RESULTS_TTL / 60) }));
        this.panels.send(room, lines.join("\n"), {
          kind: "search", urls: results.map((r) => r.url), buttons: DIGITS.slice(0, results.length),
        }, SEARCH_RESULTS_TTL);
        return;
      }
      case "remove": {
        const position = parseIntArg(args);
        if (position === null) return reply("usage_remove_position_from", { prefix });
        const player = this.player(room);
        const removed = await player.playbackLock.run(() => {
          if (!(position >= 1 && position <= player.tracks.queue.length)) return null;
          const [track] = player.tracks.queue.splice(position - 1, 1);
          this.library.maybeDeleteTrackFile(track, "after_playback");
          return track as Track;
        });
        if (!removed) return reply("no_track_at_position", { position });
        reply("removed", { title: displayTitle(removed) || removed.title });
        return;
      }
      case "play":
      case "playnext":
        return this.play(room, command, args);
      case "radio":
        return this.playRadio(room, args);
      case "soundcloud": {
        if (!args) return reply("usage_soundcloud", { prefix });
        const [ok, found] = await this.library.findSoundcloud(args);
        if (!ok) return found === "No results found" ? reply("no_results_found") : reply("search_failed", { results: found });
        return this.play(room, "play", found.url, { single: true });
      }
      case "queue":
        return this.showQueue(room);
      case "nowplaying": {
        const player = this.player(room);
        if (!player.tracks.current) return reply("nothing_currently_playing");
        let line = formatTrackLine(`▶️ ${t("now_prefix")} `, player.tracks.current);
        if (player.tracks.loopMode) line += ` ${t("looping")}`;
        else if (player.tracks.loopQueue) line += ` ${t("looping_queue")}`;
        const next = player.nextTrackTitle();
        if (next) line += `\n${t("up_next", { title: next })}`;
        this.sendMessage(room, line);
        return;
      }
      case "diag": {
        const player = this.player(room);
        const w = player.worker;
        const pong = w.lastPongTs !== null ? `${pyFixed(now() - w.lastPongTs, 1)}s ago` : "never";
        const calls = this.activeCalls();
        let callLines = `Calls: ${calls.length}/${this.maxCalls}`;
        for (const p of calls) callLines += `\n- ${await this.roomLabel(p.roomId)}: ${p.worker.state}`;
        const lines = [
          "🛠️ Diagnostics",
          `Worker state: ${w.state}`,
          `Worker running: ${w.running ? "yes" : "no"}`,
          `Room joined: ${w.roomId || "none"}`,
          `Desired room: ${w.desiredRoomId || "none"}`,
          `Heartbeat pong: ${pong}`,
          `Restart attempts: ${w.restartAttempts}/${w.maxRestartAttempts}`,
          `Stop timeouts: ${w.consecutiveStopTimeouts}/${w.stopTimeoutRestartThreshold}`,
          `Queue size: ${player.tracks.queue.length}`,
          callLines,
          `Startup checks: ${this.startupWarnings.length ? `${this.startupWarnings.length} warning(s)` : "ok"}`,
        ];
        const tools = Object.keys(this.toolVersions).sort().map((k) => `${k}=${this.toolVersions[k]}`);
        // Asked each time: an update may have changed it since start-up.
        const dlp = this.checked ? this.ytdlp.current() : null;
        if (dlp) tools.push(`yt-dlp=${dlp.version} (${dlp.source})`);
        if (tools.length) lines.push(`Tool versions: ${tools.join(", ")}`);
        lines.push(...this.startupWarnings.slice(0, 3).map((x) => `- ${x}`));
        this.sendMessage(room, lines.join("\n"));
        return;
      }
      case "audio": {
        const player = this.player(room);
        const c = this.config;
        return reply("audio_settings", {
          normalize: onoff(player.normalizeAudio),
          fade_in_ms: player.fadeInMs,
          volume: player.volumePercent,
          cache_mode: c.AUDIO_CACHE_MODE,
          cache_max: formatBytes(c.AUDIO_CACHE_MAX_BYTES),
          delete_after: onoff(c.AUDIO_CACHE_DELETE_AFTER_PLAYBACK),
          delete_on_shutdown: onoff(c.AUDIO_CACHE_DELETE_ON_SHUTDOWN),
          download_format: c.AUDIO_DOWNLOAD_FORMAT,
          stream_first: onoff(c.STREAM_FIRST_IDLE),
          stream_prefetch: onoff(c.STREAM_PREFETCH_CURRENT),
        });
      }
      case "normalize": {
        const value = args.trim().toLowerCase();
        if (value !== "on" && value !== "off") return reply("usage_normalize_on_off", { prefix });
        const player = this.player(room);
        await player.setAudio({ normalizeAudio: value === "on" });
        return reply("normalize_set", { state: onoff(player.normalizeAudio) });
      }
      case "fadein": {
        if (!args.trim()) return reply("usage_fadein_milliseconds", { prefix });
        const ms = parseIntArg(args);
        if (ms === null) return reply("fade_must_integer_number");
        if (ms < 0 || ms > 5000) return reply("fade_must_between_ms");
        const player = this.player(room);
        await player.setAudio({ fadeInMs: ms });
        return reply("fade_set_ms", { fade_in_ms: player.fadeInMs });
      }
      case "volume": {
        if (!args.trim()) return reply("usage_volume", { prefix });
        const value = parseIntArg(args);
        if (value === null) return reply("volume_must_integer_between");
        if (value < 0 || value > 200) return reply("volume_must_between");
        const player = this.player(room);
        await player.setAudio({ volumePercent: value });
        return reply(player.worker.running ? "volume_set_applies_immediately" : "volume_set", { volume_percent: player.volumePercent });
      }
      case "history": {
        const history = this.playHistory.get(this.callRoomFor(room)) ?? [];
        if (!history.length) return reply("no_playback_history_yet");
        const lines = [t("history_header")];
        history.forEach((item, i) => {
          const d = new Date(item.at * 1000);
          const time = [d.getHours(), d.getMinutes(), d.getSeconds()].map((n) => String(n).padStart(2, "0")).join(":");
          lines.push(t("history_line", { index: i + 1, title: item.title, duration: formatDuration(item.duration), time }));
        });
        this.sendMessage(room, lines.join("\n"));
        return;
      }
      case "save": {
        const player = this.player(room);
        let tokens = args.split(/\s+/).filter(Boolean);
        const force = tokens.includes("--force");
        tokens = tokens.filter((x) => x !== "--force");
        const name = tokens.join(" ");
        if (!name) return reply("usage_save_name_force", { prefix });
        if (this.savedQueues.hasQueue(room, name) && !force) return reply("saved_queue_already_exists", { name, prefix });
        const snapshot: SavedTrack[] = [];
        let skipped = 0;
        for (const item of player.tracks.tracks()) {
          if (item.source_url) {
            snapshot.push({
              source_url: item.source_url, title: item.title ?? null, duration: item.duration ?? null,
              ...(item.radio ? { radio: item.radio } : {}),
            });
          }
          else skipped++;
        }
        if (!snapshot.length) return reply("nothing_saveable_queue_right");
        this.savedQueues.saveQueue(room, name, snapshot);
        let msg = t("queue_saved", { name, count: snapshot.length });
        if (skipped) msg += `\n${t("queue_saved_skipped", { count: skipped })}`;
        this.sendMessage(room, msg);
        return;
      }
      case "queues": {
        const names = this.savedQueues.listNames(room);
        if (!names.length) return reply("no_saved_queues_room");
        const entries = names.map((name) => {
          const tracks = this.savedQueues.loadQueue(room, name) ?? [];
          return t("saved_queue_line", { name, count: tracks.length, total: formatDuration(sumKnownDurations(tracks)) });
        });
        this.sendMessage(room, `${t("saved_queues_header")}\n${entries.join("\n")}`);
        return;
      }
      case "deletequeue": {
        const name = args.trim();
        if (!name) return reply("usage_deletequeue_name", { prefix });
        if (!this.savedQueues.deleteQueue(room, name)) return reply("saved_queue_not_found", { name });
        return reply("deleted_saved_queue", { name });
      }
      case "renamequeue": {
        const parts = splitOnce(args);
        if (parts.length !== 2) return reply("usage_renamequeue_old_new", { prefix });
        const oldName = (parts[0] as string).trim(), newName = (parts[1] as string).trim();
        if (!oldName || !newName) return reply("usage_renamequeue_old_new", { prefix });
        const [ok, why] = this.savedQueues.renameQueue(room, oldName, newName);
        if (!ok) {
          if (why === "missing_old") return reply("saved_queue_not_found", { name: oldName });
          if (why === "new_exists") return reply("saved_queue_named_already", { new_name: newName });
          return reply("failed_rename_saved_queue");
        }
        return reply("renamed", { old_name: oldName, new_name: newName });
      }
      case "load":
        return this.loadSaved(room, args);
      case "skip": {
        const player = this.requireJoined(room, `${prefix} skip`);
        if (!player) return;
        const at = now();
        if (at - player.lastSkipAt < this.config.SKIP_COOLDOWN_SECONDS) return reply("skip_already_progress");
        let empty = false, stillLoading = false;
        await player.playbackLock.run(async () => {
          if (!player.tracks.current && !player.tracks.queue.length) {
            empty = true;
            stillLoading = player.backgroundLoadAlive();
          } else {
            player.lastSkipAt = at;
            this.sendMessage(room, t("skipping"), "noisy");
            await player.skip();
          }
        });
        // Skipped again while the next playlist track is still loading.
        if (empty) reply(stillLoading ? "loading_next_track" : "queue_empty");
        return;
      }
      case "pause":
      case "resume":
        return this.pauseResume(room, command);
      case "shuffle": {
        const player = this.player(room);
        const total = await player.playbackLock.run(() => {
          const pending = player.pendingSources;
          const queue = player.tracks.queue;
          if (pending !== null && player.backgroundLoadAlive()) {
            const pool = [...pending];
            const keep: Track[] = [];
            for (const item of queue) {
              // Radio stays as it is: a source in the pool would be downloaded.
              if (item.source_url && !item.radio) pool.push(item.source_url);
              else keep.push(item);
            }
            shuffle(pool);
            queue.splice(0, queue.length, ...keep);
            pending.splice(0, pending.length, ...pool);
            return pool.length + keep.length;
          }
          shuffle(queue);
          return queue.length;
        });
        if (total < 2) return reply("nothing_shuffle_fewer_than");
        return reply("shuffled_upcoming_tracks", { count: total });
      }
      case "loop": {
        const player = this.requireJoined(room, `${prefix} loop`);
        if (!player) return;
        const mode = args.trim().toLowerCase();
        const wasTrackLoop = player.tracks.loopMode;
        if (mode === "queue") {
          player.tracks.loopMode = false;
          player.tracks.loopQueue = true;
          if (wasTrackLoop) player.armRemaining();
          return reply("loop_queue_on");
        }
        if (mode === "off") {
          player.tracks.loopMode = false;
          player.tracks.loopQueue = false;
        } else if (player.tracks.toggleLoop()) {
          player.cancelAutoAdvance();
          return reply("loop_on");
        }
        reply("loop_off");
        if (wasTrackLoop) player.armRemaining();
        return;
      }
      case "seek": {
        const target = parseSeek(args);
        if (!target) return reply("usage_seek", { prefix });
        const player = this.requireJoined(room, `${prefix} seek`);
        if (!player) return;
        const answer = await player.playbackLock.run(async () => {
          const current = player.tracks.current;
          if (!current || player.currentTrackStartedAt === null) return t("nothing_playing");
          if (current.radio) return t("seek_radio");
          const to = Math.max(0, target.relative ? Math.round(player.position()) + target.seconds : target.seconds);
          if (current.duration !== null && current.duration !== undefined && to >= current.duration) {
            return t("seek_past_end", { duration: formatDuration(current.duration) });
          }
          await player.seek(to);
          return t("seeked", { position: formatDuration(to) });
        });
        this.sendMessage(room, answer);
        return;
      }
      case "clear": {
        const player = this.player(room);
        const count = await player.playbackLock.run(() => player.clearUpcoming());
        return reply(count ? "queue_cleared" : "nothing_to_clear", { count });
      }
      case "stop": {
        const away = this.players.get(this.callRoomFor(room));
        const player = away?.parked && !away.wantsCall ? away : this.requireJoined(room, `${prefix} stop`);
        if (!player) return;
        await player.stop();
        return reply("stopped_cleared_queue");
      }
      case "status": {
        const player = this.player(room);
        const lines = [
          t("status_online"),
          t("status_worker", { state: player.worker.state }),
          t("status_queue", { count: player.tracks.queue.length }),
          t("status_loop", { state: player.tracks.loopQueue ? t("loop_state_queue") : onoff(player.tracks.loopMode) }),
          t("status_timer", { state: t(player.autoAdvanceActive() ? "active" : "inactive") }),
          t("status_preroll", { seconds: this.library.prerollSilence }),
          t("status_normalize", { state: onoff(player.normalizeAudio) }),
          t("status_fade_in", { fade_in_ms: player.fadeInMs }),
          t("status_volume", { volume: player.volumePercent }),
          t("status_language", { language: this.languageLabel(this.roomLanguage(room)) }),
        ];
        if (player.worker.running && player.worker.roomId) lines.splice(2, 0, t("status_room", { room: player.worker.roomId }));
        if (player.tracks.current) {
          lines.splice(2, 0, t("status_current", { title: player.tracks.current.title }));
          const next = player.nextTrackTitle();
          if (next) lines.splice(3, 0, t("up_next", { title: next }));
        }
        this.sendMessage(room, lines.join("\n"));
        return;
      }
    }
  }

  private showQueue(room: string): void {
    const { text, page, pages } = this.queueText(room, 0);
    this.panels.send(room, text, { kind: "queue", page, buttons: pages > 1 ? [PREVIOUS, NEXT] : [] });
  }

  /** The queue as it is now; with buttons on, `QUEUE_PAGE` tracks a page. */
  private queueText(room: string, wanted: number): { text: string; page: number; pages: number } {
    const t = (key: string, values: Record<string, unknown> = {}): string => this.t(room, key, values);
    const player = this.player(room);
    const { current, queue } = player.tracks;
    if (!queue.length && !current && !player.backgroundLoadAlive()) {
      return { text: t("queue_empty"), page: 0, pages: 1 };
    }
    const size = this.config.REACTION_BUTTONS ? QUEUE_PAGE : Math.max(1, queue.length);
    const pages = Math.max(1, Math.ceil(queue.length / size));
    const page = Math.min(Math.max(0, wanted), pages - 1);
    const lines = [t("queue_header"), ""];
    let known = true, eta = 0;
    if (current) {
      const loop = player.tracks.loopMode ? ` ${t("looping")}` : player.tracks.loopQueue ? ` ${t("looping_queue")}` : "";
      lines.push(formatTrackLine(`${t("now_prefix")} `, current) + loop, "");
      const remaining = player.currentTrackRemainingSeconds();
      if (remaining === null) known = false;
      else eta = remaining;
    }
    queue.forEach((item, i) => {
      const label = t("eta_in", { eta: formatDuration(known ? eta : null) });
      if (i >= page * size && i < (page + 1) * size) lines.push(`${formatTrackLine(`${i + 1}. `, item)} (${label})`);
      if (known && item.duration !== null && item.duration !== undefined) eta += item.duration;
      else known = false;
    });
    let total = sumKnownDurations(player.tracks.tracks());
    if (total !== null && current) {
      const remaining = player.currentTrackRemainingSeconds();
      if (current.duration === null || current.duration === undefined || remaining === null) total = null;
      else total = Math.max(0, total - current.duration + remaining);
    }
    lines.push("", t("queue_total", { total: formatDuration(total) }));
    if (pages > 1) lines.push(t("queue_page", { page: page + 1, pages }));

    // Also what waits for the bot to come back.
    const pending = player.parked?.pending?.sources ?? (player.backgroundLoadAlive() ? player.pendingSources : null);
    const info = player.parked?.pending ? new Map(player.parked.pending.info) : player.pendingInfo;
    if (pending?.length) {
      lines.push("", t("queue_pending_header", { count: pending.length }));
      for (const source of pending.slice(0, QUEUE_PENDING_SHOWN)) {
        lines.push(formatTrackLine("• ", info.get(source) ?? { title: source }));
      }
      if (pending.length > QUEUE_PENDING_SHOWN) lines.push(t("queue_pending_more", { count: pending.length - QUEUE_PENDING_SHOWN }));
    }
    return { text: lines.join("\n"), page, pages };
  }

  /** `single`: the URL of one track (no playlist check). */
  private async play(room: string, command: "play" | "playnext", rawArgs: string, o: { single?: boolean } = {}): Promise<void> {
    const t = (key: string, values: Record<string, unknown> = {}): string => this.t(room, key, values);
    const reply = (key: string, values: Record<string, unknown> = {}): void => this.sendMessage(room, t(key, values));
    // playnext: the track goes to the front of the queue instead of the end.
    const front = command === "playnext";
    let args = rawArgs;
    if (!args) return reply("usage_audio_url_query", { prefix: this.prefix, command });
    const search = this.searchResults.get(room);
    if (/^\d+$/.test(args.trim()) && search) {
      const index = Number(args.trim());
      if (now() - search.at <= SEARCH_RESULTS_TTL && index >= 1 && index <= search.urls.length) args = search.urls[index - 1] as string;
    }

    const player = this.player(room);
    // Before any download: it would be for nothing (joinCall checks again).
    if (await this.refuseAtCallLimit(player, room)) return;
    await player.playRequestLock.run(async () => {
      player.cancelBackgroundLoad();

      let playlist: { title: string | null; entries: string[]; info?: Map<string, Track> | undefined } | null = null;
      // What was typed as words may fall back to SoundCloud; a link is never replaced.
      const query = !o.single && !isSpotifyLink(args) && !AudioQueue.looksLikeUrl(AudioQueue.normalizeMediaUrl(args)) ? args : null;
      // Spotify audio is DRM-protected: read title/artists from Spotify,
      // then search YouTube like a plain text query.
      if (isSpotifyLink(args)) {
        let item;
        try {
          item = await resolveSpotify(args);
        } catch (e) {
          if (!(e instanceof SpotifyError)) throw e;
          return reply("spotify_error", { exc: e.message });
        }
        if (item.kind === "track") {
          const track = item.tracks[0]!;
          this.sendMessage(room, t("spotify_searching_youtube", { display: track.display }), "noisy");
          args = track.query;
        } else {
          playlist = { title: item.name, entries: item.tracks.map((x) => x.query) };
        }
      } else if (!o.single && AudioQueue.looksLikeUrl(args) && !AudioQueue.isSingleVideoUrl(AudioQueue.normalizeMediaUrl(args))) {
        // A plain video link can't be a playlist: skip the yt-dlp probe.
        const [ok, resolved] = await this.library.resolvePlaylistEntries(args);
        if (ok && resolved.is_playlist) playlist = resolved;
      }

      if (playlist && front) return reply("playnext_takes_single_track", { prefix: this.prefix });
      if (!playlist && (await player.tryStreamFirstIdlePlay(args))) return;
      if (!(await this.joinCall(player))) return;
      if (playlist) return this.playPlaylist(room, player, playlist);

      if (this.config.SHOW_PROGRESS_MESSAGES) {
        if (!AudioQueue.looksLikeUrl(args)) this.sendMessage(room, t("searching", { args }), "noisy");
        this.sendMessage(room, t("downloading"), "noisy");
      }
      let [ok, result] = await this.library.downloadAudio(args);
      // An error, not "no results": SoundCloud gets one try.
      if (!ok && query !== null && this.config.SOUNDCLOUD_FALLBACK && result !== "No results found") {
        const [found, track] = await this.library.findSoundcloud(query);
        if (found) {
          const [again, fromSoundcloud] = await this.library.downloadAudio(track.url);
          if (again) {
            log.warn(`YouTube failed for ${JSON.stringify(query)}, using SoundCloud: ${String(result).split("\n").at(-1)}`);
            reply("soundcloud_fallback", { title: track.title });
            [ok, result] = [true, fromSoundcloud];
          }
        }
      }
      if (!ok) return this.downloadFailed(room, result as string);
      await this.enqueue(room, player, result as Downloaded, front);
    });
  }

  private downloadFailed(room: string, result: string): void {
    const radio = /^radio:(\w+)$/.exec(result)?.[1];
    this.sendMessage(room, radio ? this.t(room, `radio_${radio}`) : this.t(room, "download_failed", { result }));
  }

  /** `radio <url>`: queued like a track, never downloaded. */
  private async playRadio(room: string, args: string): Promise<void> {
    if (!args) return this.sendMessage(room, this.t(room, "usage_radio", { prefix: this.prefix }));
    const player = this.player(room);
    if (await this.refuseAtCallLimit(player, room)) return;
    await player.playRequestLock.run(async () => {
      player.cancelBackgroundLoad();
      const [ok, result] = await this.library.radioSource(args);
      if (!ok) return this.downloadFailed(room, result);
      if (!(await this.joinCall(player))) return;
      await this.enqueue(room, player, result, false);
    });
  }

  /** Queue a track that is ready and say so; idle: start it. */
  private async enqueue(room: string, player: RoomPlayer, result: Downloaded, front: boolean): Promise<void> {
    const t = (key: string, values: Record<string, unknown> = {}): string => this.t(room, key, values);
    if (result.source_url && player.tracks.hasSource(result.source_url)) {
      return this.sendMessage(room, t("track_already_playing_queued", { prefix: this.prefix }));
    }

    const queued = await player.playbackLock.run(() => {
      const hadCurrent = player.tracks.current !== null || player.worker.state === "playing";
      player.addDownloaded(result);
      const queue = player.tracks.queue;
      if (front && hadCurrent) queue.unshift(queue.pop() as Track);
      if (!hadCurrent) return null;
      const added = queue[front ? 0 : queue.length - 1] as Track;
      const position = front ? 1 : queue.length;

      const remaining = player.currentTrackRemainingSeconds();
      let known = remaining !== null, eta = remaining ?? 0;
      // Sum the durations of the tracks ahead of the newly queued one.
      for (const item of queue.slice(0, position - 1)) {
        if (known && item.duration !== null && item.duration !== undefined) eta += item.duration;
        else known = false;
      }
      const lines = [
        t(front ? "queued_next" : "queued", { title: displayTitle(added) || result.title }),
        t("queued_position", { position }),
        t("starts_in", { eta: formatDuration(known ? eta : null) }),
      ];
      const next = player.nextTrackTitle();
      if (next) lines.push(t("up_next", { title: next }));
      return { text: lines.join("\n"), track: added };
    });
    if (queued !== null) this.panels.send(room, queued.text, { kind: "added", track: queued.track, buttons: [REMOVE] });
    else await player.playbackLock.run(() => player.advanceQueue({ forceNext: true }));
  }

  private async playPlaylist(
    room: string, player: RoomPlayer, playlist: { title: string | null; entries: string[]; info?: Map<string, Track> | undefined },
  ): Promise<void> {
    const t = (key: string, values: Record<string, unknown> = {}): string => this.t(room, key, values);
    const reply = (key: string, values: Record<string, unknown> = {}): void => this.sendMessage(room, t(key, values));
    if (!playlist.entries.length) return reply("could_not_find_playable");
    const name = playlist.title || "playlist";

    let unique = [...new Set(playlist.entries.filter((s) => typeof s === "string" && s))];
    const max = this.config.PLAYLIST_MAX_TRACKS_PER_REQUEST;
    const overLimit = Math.max(0, unique.length - max);
    unique = unique.slice(0, max);

    const sources = unique.filter((s) => !player.tracks.hasSource(s));
    const skippedExisting = unique.length - sources.length;
    if (!sources.length) return reply("all_tracks_from_are", { playlist_name: name });

    reply("loading_playlist", { playlist_name: name });
    const [first, firstIndex, failures] = await player.downloadFirstAvailableSource(sources);
    if (!first) return reply("could_not_load_any", { name });

    await player.playbackLock.run(async () => {
      const hadCurrent = player.tracks.current !== null || player.worker.state === "playing";
      player.addDownloaded(first);
      if (!hadCurrent) await player.advanceQueue({ forceNext: true });
    });

    const remaining = sources.filter((_s, i) => i !== firstIndex);
    if (remaining.length) {
      player.startBackgroundLoad(name, remaining, { dedupeExisting: true, sourceLabel: "playlist", info: playlist.info });
    }
    const summary = [t("playlist_loaded", { name, count: 1 + remaining.length })];
    if (skippedExisting) summary.push(t("playlist_skipped_queued", { count: skippedExisting }));
    if (overLimit) summary.push(t("playlist_skipped_limit", { limit: max, count: overLimit }));
    if (failures) summary.push(t("playlist_failed", { count: failures }));
    this.sendMessage(room, summary.join("\n"));
  }

  private async loadSaved(room: string, args: string): Promise<void> {
    const reply = (key: string, values: Record<string, unknown> = {}): void => this.sendMessage(room, this.t(room, key, values));
    const name = args.trim();
    if (!name) return reply("usage_load_name", { prefix: this.prefix });
    const tracks = this.savedQueues.loadQueue(room, name);
    if (tracks === null) return reply("saved_queue_not_found", { name });
    if (!tracks.length) return reply("saved_queue_empty", { name });

    const player = this.player(room);
    if (player.parked) player.parked.pending = null; // replaced by this queue
    if (!(await this.joinCall(player, { replyRoom: room }))) return;
    player.cancelBackgroundLoad();
    reply("loading_saved_queue", { name });

    const sources: string[] = [];
    const radio = new Map<string, Track>();
    let failures = 0;
    for (const track of tracks) {
      const url = isDict(track) ? track.source_url : null;
      if (url) sources.push(url);
      else failures++;
      if (url && track.radio) radio.set(url, { title: track.title, source_url: url, radio: track.radio });
    }
    const [first, firstIndex, downloadFailures] = await player.downloadFirstAvailableSource(sources, radio);
    failures += downloadFailures;
    if (!first) return reply("could_not_load_any", { name });

    await player.playbackLock.run(async () => {
      // The track being replaced was stopped, not played to the end.
      player.emitTrackFinished("stopped");
      const prior = player.tracks.tracks();
      player.cancelAutoAdvance();
      player.cancelPlaybackWait();
      await player.worker.stopPlayback(true);
      player.tracks.clearQueue();
      player.tracks.current = null;
      for (const track of prior) this.library.maybeDeleteTrackFile(track, "after_playback");
      player.addDownloaded(first);
      await player.advanceQueue({ forceNext: true });
    });

    const remaining = sources.filter((_s, i) => i !== firstIndex);
    if (remaining.length) {
      player.startBackgroundLoad(name, remaining, { dedupeExisting: false, sourceLabel: "saved queue", info: radio });
      reply("more_tracks_queued", { count: remaining.length });
    } else if (failures) {
      reply("failed_count", { failures });
    }
  }

  private async pauseResume(room: string, command: "pause" | "resume"): Promise<void> {
    const player = this.requireJoined(room, `${this.prefix} ${command}`);
    if (!player) return;
    const t = (key: string, values: Record<string, unknown> = {}): string => this.t(room, key, values);
    const answer = await player.playbackLock.run(async () => {
      // The paused track ended another way (leave, failed track): drop the stale pause
      if (player.pausedAt !== null && (!player.tracks.current || player.currentTrackStartedAt === null)) {
        player.pausedAt = null;
        player.pausedWall = null;
      }
      const paused = player.pausedAt !== null;
      if (command === "pause" && !paused) {
        if (!player.tracks.current || player.currentTrackStartedAt === null) return t("nothing_playing");
        await player.pause();
        return t("paused", { prefix: this.prefix });
      }
      // `pause` toggles, but after an automatic pause it means "stay paused".
      if (command === "pause" && player.autoPaused) {
        player.autoPaused = false;
        return t("paused", { prefix: this.prefix });
      }
      if (!paused) return t("not_paused");
      await player.resume();
      return t("resumed");
    });
    this.sendMessage(room, answer);
  }

  // ── start and stop ────────────────────────────────────────────────────────

  runStartupChecks(): void {
    const warnings: string[] = [];
    this.toolVersions = collectToolVersions();
    this.checked = true;
    if (!this.workerHost.available) warnings.push("Call worker script not found (call features disabled)");
    if (!which("ffmpeg")) warnings.push("ffmpeg not found in PATH");
    if (!this.ytdlp.command()) warnings.push("yt-dlp/youtube-dlp not found in PATH");
    try {
      mkdirSync(this.library.audioDir, { recursive: true });
      const probe = join(this.library.audioDir, ".write_test");
      writeFileSync(probe, "ok");
      rmSync(probe, { force: true });
    } catch (e) {
      warnings.push(`Audio directory is not writable (${this.library.audioDir}): ${errText(e)}`);
    }
    if (warnings.length) for (const w of warnings) log.warn(`Startup check: ${w}`);
    else log.info("Startup checks passed");
    this.startupWarnings = warnings;
  }

  /** `beforeSync` runs once the device is verified and its keys are uploaded (cross-signing). */
  async start(beforeSync: () => Promise<void> = async () => {}): Promise<void> {
    const c = this.config;
    log.info("=".repeat(60));
    log.info("Music Bot Core Starting");
    log.info(`Auto-advance buffer: ${c.AUTO_ADVANCE_BUFFER}s`);
    log.info(`Pre-roll silence: ${c.PREROLL_SILENCE}s`);
    log.info(`Normalize audio: ${c.NORMALIZE_AUDIO}`);
    log.info(`Fade-in: ${c.FADE_IN_MS}ms`);
    log.info(`Volume: ${c.VOLUME_PERCENT}%`);
    log.info("Voice backend: call worker enabled");
    this.runStartupChecks();
    log.info("=".repeat(60));

    // A homeserver that is restarting answers 5xx: wait a little before giving up.
    for (const delay of [2, 4, 8, 16, 0]) {
      try {
        await this.matrix.prepare();
        break;
      } catch (e) {
        if (!delay || (e as { statusCode?: number }).statusCode === 401) throw e;
        log.warn(`E2EE setup failed (${errText(e)}), retrying in ${delay}s`);
        await sleep(delay * 1000, this.closing.signal);
      }
    }
    await beforeSync();
    // "Now playing" messages a crash left behind: read before anything writes the state.
    const leftovers = loadNowPlaying(this.stateFile);
    // The file holds something: it has to be rewritten once they are dealt with.
    if (leftovers.length) this.stateKey = "restored";
    this.panels.retireLeftovers(leftovers);
    this.restoreState();
    await this.matrix.start();
    this.startLoops();
    await this.seedCallParticipants();
    this.rejoinSaved();
    this.ytdlp.start(); // in the background: start-up never waits for it
    log.info("Bot ready");
  }

  async stop(): Promise<void> {
    // Nothing may start a track (or a worker) while we shut down.
    this.workerHost.beginShutdown();
    // Where every call is now, for the next start; later changes are the shutdown's.
    this.stateKey = "stopping";
    this.writeState();
    this.stateClosed = true;
    this.closing.abort();
    this.ytdlp.stop();
    this.watchdog?.cancel();
    for (const player of this.players.values()) player.shutdown();
    await this.panels.shutdown();
    // What didn't get marked as played is done at the next start.
    if (this.stateKey) saveState(this.stateFile, this.savedRooms, this.panels.persisted());
    if (this.emitter) {
      // Send what's still queued (e.g. the track_finished just above).
      if (!(await settledWithin(this.emits.join(), EMIT_DRAIN_MS))) log.warn(`Shutdown: ${this.emits.size} scrobbler event(s) not sent`);
      this.emitter.cancel();
    }
    this.library.close();
    this.library.cleanupOnShutdown();
    this.guard.close();
    this.dispatcher?.cancel();
    await this.workerHost.shutdown();
    this.matrix.stop();
    await settledWithin(this.matrix.idle(), 5000);
  }
}

function collectToolVersions(): Record<string, string> {
  const out: Record<string, string> = {};
  const capture = (name: string, cmd: string, args: string[]): void => {
    try {
      const first = execFileSync(cmd, args, { encoding: "utf8", timeout: 3000, stdio: ["ignore", "pipe", "pipe"] }).trim().split(/\r?\n/)[0]?.trim();
      if (first) out[name] = first;
    } catch { /* not there */ }
  };
  capture("node", "node", ["--version"]);
  capture("ffmpeg", "ffmpeg", ["-version"]);
  return out;
}
