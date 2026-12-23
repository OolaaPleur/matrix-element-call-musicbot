// config/config.toml with env overrides (port of config.py); same keys, same defaults, same checks.
//
// The login comes from data/bot-sdk/credentials.json (src/setup.ts); data/credentials.json keeps the
// owners asked for by setup (and, for an upgraded install, the Python bot's own login, left untouched).
import { chmodSync, closeSync, existsSync, fsyncSync, mkdirSync, openSync, readFileSync, renameSync, statSync, writeSync } from "node:fs";
import { dirname, isAbsolute, join, normalize } from "node:path";
import { homedir } from "node:os";
import { isDict, pyFloat } from "./pycompat.ts";
import { parseToml } from "./toml.ts";

export const ROOT = dirname(import.meta.dirname);
export const DATA_DIR = process.env["MUSICBOT_DATA_DIR"] || join(ROOT, "data");
export const SDK_DIR = join(DATA_DIR, "bot-sdk");
export const CREDENTIALS_FILE = join(DATA_DIR, "credentials.json");

export const MIN_AUDIO_CACHE_MAX_BYTES = 200 * 1024 * 1024;
export const SUPPORTED_AUDIO_DOWNLOAD_FORMATS = ["m4a", "mp3", "ogg", "opus", "wav"];

/** Something only the user can fix: the process exits with 78 and systemd doesn't restart it. */
export class ConfigError extends Error {}

export function readJsonDict(path: string): Record<string, unknown> {
  try {
    const data: unknown = JSON.parse(readFileSync(path, "utf8"));
    return isDict(data) ? data : {};
  } catch {
    return {};
  }
}

/** Write JSON readable by the owner only; the file never exists with wider permissions. */
export function writePrivateJson(path: string, data: unknown): void {
  mkdirSync(dirname(path), { recursive: true });
  const tmp = `${path}.tmp`;
  const fd = openSync(tmp, "w", 0o600);
  try {
    chmodSync(tmp, 0o600);
    writeSync(fd, JSON.stringify(data, null, 2));
    fsyncSync(fd);
  } finally {
    closeSync(fd);
  }
  renameSync(tmp, path);
}

/** Default values; the floats are printed like Python printed them ("2.0"). */
export const DEFAULTS = {
  botName: "Music Bot", commandPrefix: "!m", language: "en", historyLimit: 10, autoAcceptInvites: false,
  scrobblerEvents: false, audioDir: "cache/audio", savedQueuesFile: "data/saved_queues.json",
  autoAdvanceBuffer: 2.0, prerollSilence: 0.0, normalizeAudio: false, fadeInMs: 120, volumePercent: 100,
  cacheMode: "size_lru", cacheMaxBytes: 1_073_741_824, cacheDeleteAfterPlayback: false, cacheDeleteOnShutdown: true,
  searchMode: "fast", searchTimeoutSeconds: 8.0, extractorRetries: 1, downloadFormat: "opus", audioQuality: "best",
  streamFirstIdle: true, streamPrefetchCurrent: true, streamRetryToFileOnFail: true, proxy: "",
  soundcloudFallback: true, ytdlpAutoUpdate: true, cover: "large", reactionButtons: true,
  maxRestartAttempts: 3, heartbeatInterval: 10.0, skipCooldown: 1.0, stopTimeoutRestartThreshold: 2,
  membershipMode: "legacy", stereo: true, audioBitrateKbps: 128, e2ee: "auto", maxCalls: 1, leaveWhenAlone: true,
  leaveWhenAloneSeconds: 60.0, resumeWhenBackMinutes: 30, workerLogMaxBytes: 2_000_000, workerLogBackups: 5, playlistMaxTracks: 50,
  playlistConcurrency: 4, logLevel: "INFO", logFile: "logs/musicbot.log", cleanEnabled: true,
  cleanFile: "logs/musicbot.clean.log", cleanFilterNoise: true, logMaxBytes: 2_000_000, logBackups: 5,
  showProgressMessages: false, richFormatting: false, quietMode: true, libraryEnabled: true, musicDir: "music",
  webEnabled: false, webListen: "127.0.0.1", webPort: 8095, webPublicUrl: "", webLinkHours: 24, webAnnounceLink: true,
  webUploads: false, webUploadMaxMb: 100, webUploadTotalMb: 2000,
};

export function defaultsText(): string {
  const d = DEFAULTS, f = pyFloat;
  return [
    "⚙️ Default config values",
    `bot.name = ${d.botName}`,
    `bot.command_prefix = ${d.commandPrefix}`,
    `bot.history_limit = ${d.historyLimit}`,
    `bot.auto_accept_invites = ${d.autoAcceptInvites}`,
    `bot.scrobbler_events = ${d.scrobblerEvents}`,
    "bot.auto_accept_invites_from = [] (accept all when auto_accept_invites is true)",
    `paths.audio_dir = ${d.audioDir}`,
    `paths.saved_queues_file = ${d.savedQueuesFile}`,
    `audio.auto_advance_buffer = ${f(d.autoAdvanceBuffer)}`,
    `audio.preroll_silence = ${f(d.prerollSilence)}`,
    `audio.normalize_audio = ${d.normalizeAudio}`,
    `audio.fade_in_ms = ${d.fadeInMs}`,
    `audio.volume_percent = ${d.volumePercent}`,
    "audio.cache_mode = size_lru | always_delete | never_delete",
    `audio.cache_max_bytes = ${d.cacheMaxBytes} (1GB)`,
    `audio.cache_delete_after_playback = ${d.cacheDeleteAfterPlayback}`,
    `audio.cache_delete_on_shutdown = ${d.cacheDeleteOnShutdown}`,
    "audio.search_mode = fast | accurate",
    `audio.search_timeout_seconds = ${f(d.searchTimeoutSeconds)}`,
    `audio.extractor_retries = ${d.extractorRetries}`,
    `audio.download_format = ${d.downloadFormat} | wav | mp3 | ogg | m4a`,
    "audio.audio_quality = best | medium | worst",
    `audio.stream_first_idle = ${d.streamFirstIdle}`,
    `audio.stream_prefetch_current = ${d.streamPrefetchCurrent}`,
    `audio.stream_retry_to_file_on_fail = ${d.streamRetryToFileOnFail}`,
    `audio.proxy = ""`,
    `audio.soundcloud_fallback = ${d.soundcloudFallback}`,
    `audio.ytdlp_auto_update = ${d.ytdlpAutoUpdate}`,
    `worker.max_restart_attempts = ${d.maxRestartAttempts}`,
    `worker.heartbeat_interval_seconds = ${f(d.heartbeatInterval)}`,
    `worker.skip_cooldown_seconds = ${f(d.skipCooldown)}`,
    `worker.stop_timeout_restart_threshold = ${d.stopTimeoutRestartThreshold}`,
    "worker.membership_mode = matrix2_auto | matrix2 | legacy",
    `worker.stereo = ${d.stereo} (false = mono)`,
    `worker.audio_bitrate_kbps = ${d.audioBitrateKbps} (0 = LiveKit default)`,
    `worker.e2ee = ${d.e2ee} | true | false`,
    `worker.max_calls = ${d.maxCalls} (calls at the same time, one per room)`,
    `worker.leave_when_alone = ${d.leaveWhenAlone}`,
    `worker.leave_when_alone_seconds = ${f(d.leaveWhenAloneSeconds)}`,
    `worker.resume_when_back_minutes = ${d.resumeWhenBackMinutes} (0 = off)`,
    `worker.log_max_bytes = ${d.workerLogMaxBytes}`,
    `worker.log_backups = ${d.workerLogBackups}`,
    `playlist.max_tracks_per_request = ${d.playlistMaxTracks}`,
    `playlist.background_load_concurrency = ${d.playlistConcurrency}`,
    `logging.level = ${d.logLevel} | DEBUG | WARNING | ERROR`,
    `logging.file = ${d.logFile}`,
    `logging.clean_enabled = ${d.cleanEnabled}`,
    `logging.clean_file = ${d.cleanFile}`,
    `logging.clean_filter_matrixrtc_noise = ${d.cleanFilterNoise}`,
    `logging.max_bytes = ${d.logMaxBytes}`,
    `logging.backups = ${d.logBackups}`,
    `ui.show_progress_messages = ${d.showProgressMessages}`,
    `ui.rich_formatting = ${d.richFormatting}`,
    `ui.quiet_mode = ${d.quietMode}`,
    `ui.cover = ${d.cover}`,
    `ui.reaction_buttons = ${d.reactionButtons}`,
    `library.enabled = ${d.libraryEnabled}`,
    `library.music_dir = ${d.musicDir}`,
    `web.enabled = ${d.webEnabled}`,
    `web.listen = ${d.webListen}`,
    `web.port = ${d.webPort}`,
    `web.public_url = ""`,
    `web.link_hours = ${d.webLinkHours}`,
    `web.announce_link = ${d.webAnnounceLink}`,
    `web.uploads = ${d.webUploads}`,
    `web.upload_max_mb = ${d.webUploadMaxMb}`,
    `web.upload_total_mb = ${d.webUploadTotalMb}`,
    `audio.cache_max_bytes minimum in size_lru mode = ${MIN_AUDIO_CACHE_MAX_BYTES} (200MB)`,
  ].join("\n");
}

const rooted = (p: string): string => (isAbsolute(p) ? p : join(ROOT, p));
const tidy = (p: string): string => normalize(p).replace(/(.)\/+$/, "$1");
const expandUser = (p: string): string => (p === "~" || p.startsWith("~/") ? homedir() + p.slice(1) : p);

/** CONFIG_FILE, else config.toml, else config/config.toml (relative paths against the bot directory). */
export function findConfigFile(env: NodeJS.ProcessEnv = process.env): string {
  if (env["CONFIG_FILE"]) return rooted(env["CONFIG_FILE"]);
  for (const p of [join(ROOT, "config.toml"), join(ROOT, "config", "config.toml")]) {
    try {
      if (statSync(p).isFile()) return p;
    } catch { /* next */ }
  }
  return join(ROOT, "config", "config.toml");
}

export function loadToml(path: string): Record<string, unknown> {
  if (!existsSync(path)) return {};
  return parseToml(readFileSync(path, "utf8"));
}

export interface Login {
  homeserver: string;
  userId: string;
  accessToken: string;
}

export interface WebSettings {
  enabled: boolean;
  /** why it can't be started */
  error: string;
  listen: string;
  port: number;
  /** what people open; no trailing slash */
  publicUrl: string;
  linkHours: number;
  announceLink: boolean;
  uploads: boolean;
  uploadMaxMb: number;
  uploadTotalMb: number;
}

export function loadConfig(env: NodeJS.ProcessEnv = process.env, dataDir: string = DATA_DIR) {
  const configFile = findConfigFile(env);
  let toml: Record<string, unknown>;
  try {
    toml = loadToml(configFile);
  } catch (e) {
    throw new ConfigError(`${configFile}: ${e instanceof Error ? e.message : String(e)}`);
  }
  const stored = readJsonDict(join(dataDir, "credentials.json"));
  const login = readJsonDict(join(dataDir, "bot-sdk", "credentials.json"));

  const get = (section: string, key: string): unknown => {
    const table = toml[section];
    return isDict(table) && Object.hasOwn(table, key) ? table[key] : undefined;
  };
  const raw = (name: string, section: string, key: string): string | undefined => {
    if (env[name] !== undefined) return env[name];
    const v = get(section, key);
    return v === undefined || v === null ? undefined : String(v);
  };
  const str = (name: string, section: string, key: string, def: string): string => raw(name, section, key) ?? def;
  const strOr = (name: string, section: string, key: string, def: string): string => str(name, section, key, def) || def;
  const num = (kind: "float" | "int", name: string, section: string, key: string, def: number): number => {
    const v = raw(name, section, key);
    if (v === undefined) return def;
    const t = v.trim().replace(/(\d)_(?=\d)/g, "$1");
    const ok = kind === "int" ? /^[+-]?\d+$/.test(t) : /^[+-]?(\d+(\.\d*)?|\.\d+)([eE][+-]?\d+)?$/.test(t);
    if (!ok) throw new ConfigError(`${name}/${section}.${key} must be ${kind === "int" ? "an integer" : "a float"}, got: '${v}'`);
    const value = Number(t);
    if (value < 0) throw new ConfigError(`${name}/${section}.${key} must be >= 0, got: ${value}`);
    return value;
  };
  const int = (name: string, section: string, key: string, def: number): number => num("int", name, section, key, def);
  const float = (name: string, section: string, key: string, def: number): number => num("float", name, section, key, def);
  const bool = (name: string, section: string, key: string, def: boolean): boolean => {
    const v = raw(name, section, key);
    if (v === undefined) return def;
    const n = v.trim().toLowerCase();
    if (["1", "true", "yes", "on"].includes(n)) return true;
    if (["0", "false", "no", "off"].includes(n)) return false;
    throw new ConfigError(`${name}/${section}.${key} must be a boolean-like value, got: '${v}'`);
  };
  const list = (name: string, section: string, key: string): string[] => {
    const split = (s: string): string[] => s.split(",").map((x) => x.trim()).filter(Boolean);
    if (env[name] !== undefined) return split(env[name]);
    const v = get(section, key);
    if (v === undefined) return [];
    return Array.isArray(v) ? v.map(String).filter((s) => s.trim()) : split(String(v));
  };
  const choice = <T extends string>(value: string, allowed: readonly T[], message: string): T => {
    const v = value.trim().toLowerCase();
    if (!(allowed as readonly string[]).includes(v)) throw new ConfigError(message);
    return v as T;
  };
  const d = DEFAULTS;

  let invitesFrom = list("AUTO_ACCEPT_INVITES_FROM", "bot", "auto_accept_invites_from");
  if (!invitesFrom.length && get("bot", "auto_accept_invites_from") === undefined && env["AUTO_ACCEPT_INVITES_FROM"] === undefined) {
    // Asked by setup; the config or env override it.
    invitesFrom = Array.isArray(stored["owners"]) ? stored["owners"].map(String) : [];
  }

  const volumePercent = int("VOLUME_PERCENT", "audio", "volume_percent", d.volumePercent);
  const cacheMode = choice(strOr("AUDIO_CACHE_MODE", "audio", "cache_mode", d.cacheMode), ["size_lru", "never_delete", "always_delete"],
    "AUDIO_CACHE_MODE/audio.cache_mode must be one of: size_lru, never_delete, always_delete");
  let cacheMaxBytes = int("AUDIO_CACHE_MAX_BYTES", "audio", "cache_max_bytes", d.cacheMaxBytes);
  const clamped = cacheMode === "size_lru" && cacheMaxBytes < MIN_AUDIO_CACHE_MAX_BYTES;
  if (clamped) cacheMaxBytes = MIN_AUDIO_CACHE_MAX_BYTES;

  const e2eeRaw = env["WORKER_E2EE"] ?? get("worker", "e2ee") ?? d.e2ee;
  const e2eeNorm = String(e2eeRaw).trim().toLowerCase();
  let e2eeMode: "auto" | "true" | "false";
  if (e2eeNorm === "auto") e2eeMode = "auto";
  else if (["1", "true", "yes", "on"].includes(e2eeNorm)) e2eeMode = "true";
  else if (["0", "false", "no", "off"].includes(e2eeNorm)) e2eeMode = "false";
  else throw new ConfigError(`WORKER_E2EE/worker.e2ee must be auto, true or false, got: '${String(e2eeRaw)}'`);

  const playlistMaxTracks = int("PLAYLIST_MAX_TRACKS_PER_REQUEST", "playlist", "max_tracks_per_request", d.playlistMaxTracks);
  const playlistConcurrency = int("PLAYLIST_BACKGROUND_LOAD_CONCURRENCY", "playlist", "background_load_concurrency", d.playlistConcurrency);

  // The web player is an extra: a wrong value switches it off with an error, the bot starts all the same.
  const web = (): WebSettings => {
    const off: WebSettings = {
      enabled: false, error: "", listen: d.webListen, port: d.webPort, publicUrl: d.webPublicUrl, linkHours: d.webLinkHours,
      announceLink: d.webAnnounceLink, uploads: d.webUploads, uploadMaxMb: d.webUploadMaxMb, uploadTotalMb: d.webUploadTotalMb,
    };
    let enabled = false;
    try {
      enabled = bool("WEB_ENABLED", "web", "enabled", d.webEnabled);
      const settings: WebSettings = {
        enabled, error: "",
        listen: strOr("WEB_LISTEN", "web", "listen", d.webListen).trim(),
        port: int("WEB_PORT", "web", "port", d.webPort),
        publicUrl: str("WEB_PUBLIC_URL", "web", "public_url", d.webPublicUrl).trim().replace(/\/+$/, ""),
        linkHours: float("WEB_LINK_HOURS", "web", "link_hours", d.webLinkHours),
        announceLink: bool("WEB_ANNOUNCE_LINK", "web", "announce_link", d.webAnnounceLink),
        uploads: bool("WEB_UPLOADS", "web", "uploads", d.webUploads),
        uploadMaxMb: int("WEB_UPLOAD_MAX_MB", "web", "upload_max_mb", d.webUploadMaxMb),
        uploadTotalMb: int("WEB_UPLOAD_TOTAL_MB", "web", "upload_total_mb", d.webUploadTotalMb),
      };
      if (settings.port > 65535) throw new ConfigError(`web.port must be at most 65535, got: ${settings.port}`);
      if (settings.linkHours <= 0 || settings.linkHours > 24 * 365) throw new ConfigError("web.link_hours must be between 0 and 8760");
      if (settings.publicUrl && !/^https?:\/\/[^\s#?]+$/i.test(settings.publicUrl)) {
        throw new ConfigError(`web.public_url must be an http(s) address without ? or #, got: '${settings.publicUrl}'`);
      }
      return settings;
    } catch (e) {
      if (!(e instanceof ConfigError)) throw e;
      return { ...off, enabled: enabled || raw("WEB_ENABLED", "web", "enabled") !== undefined, error: e.message };
    }
  };

  const config = {
    configFile,
    MATRIX_HOMESERVER: String(login["homeserver"] ?? "").replace(/\/+$/, ""),
    MATRIX_USER_ID: String(login["user_id"] ?? ""),
    MATRIX_ACCESS_TOKEN: String(login["access_token"] ?? ""),
    BOT_NAME: str("BOT_NAME", "bot", "name", d.botName),
    BOT_LANGUAGE: strOr("BOT_LANGUAGE", "bot", "language", d.language).trim().toLowerCase(),
    HISTORY_LIMIT: int("HISTORY_LIMIT", "bot", "history_limit", d.historyLimit),
    AUTO_ACCEPT_INVITES: bool("AUTO_ACCEPT_INVITES", "bot", "auto_accept_invites", d.autoAcceptInvites),
    AUTO_ACCEPT_INVITES_FROM: invitesFrom,
    COMMAND_PREFIX: strOr("COMMAND_PREFIX", "bot", "command_prefix", d.commandPrefix),
    // Absolute: the call worker (and its ffmpeg) runs in call_worker/.
    AUDIO_DIR: rooted(tidy(expandUser(strOr("AUDIO_DIR", "paths", "audio_dir", d.audioDir)))),
    SAVED_QUEUES_FILE: tidy(strOr("SAVED_QUEUES_FILE", "paths", "saved_queues_file", d.savedQueuesFile)),
    AUTO_ADVANCE_BUFFER: float("AUTO_ADVANCE_BUFFER", "audio", "auto_advance_buffer", d.autoAdvanceBuffer),
    PREROLL_SILENCE: float("PREROLL_SILENCE", "audio", "preroll_silence", d.prerollSilence),
    NORMALIZE_AUDIO: bool("NORMALIZE_AUDIO", "audio", "normalize_audio", d.normalizeAudio),
    FADE_IN_MS: int("FADE_IN_MS", "audio", "fade_in_ms", d.fadeInMs),
    VOLUME_PERCENT: volumePercent,
    AUDIO_CACHE_MODE: cacheMode,
    AUDIO_CACHE_MAX_BYTES: cacheMaxBytes,
    AUDIO_CACHE_MAX_BYTES_CLAMPED: clamped,
    AUDIO_CACHE_DELETE_AFTER_PLAYBACK: bool("AUDIO_CACHE_DELETE_AFTER_PLAYBACK", "audio", "cache_delete_after_playback", d.cacheDeleteAfterPlayback),
    AUDIO_CACHE_DELETE_ON_SHUTDOWN: bool("AUDIO_CACHE_DELETE_ON_SHUTDOWN", "audio", "cache_delete_on_shutdown", d.cacheDeleteOnShutdown),
    LOG_LEVEL: choice(strOr("LOG_LEVEL", "logging", "level", d.logLevel), ["debug", "info", "warning", "error"],
      "LOG_LEVEL/logging.level must be one of: DEBUG, INFO, WARNING, ERROR").toUpperCase() as "DEBUG" | "INFO" | "WARNING" | "ERROR",
    LOG_FILE: tidy(strOr("LOG_FILE", "logging", "file", d.logFile)),
    CLEAN_LOG_ENABLED: bool("CLEAN_LOG_ENABLED", "logging", "clean_enabled", d.cleanEnabled),
    CLEAN_LOG_FILE: tidy(strOr("CLEAN_LOG_FILE", "logging", "clean_file", d.cleanFile)),
    CLEAN_LOG_FILTER_MATRIXRTC_NOISE: bool("CLEAN_LOG_FILTER_MATRIXRTC_NOISE", "logging", "clean_filter_matrixrtc_noise", d.cleanFilterNoise),
    LOG_MAX_BYTES: int("LOG_MAX_BYTES", "logging", "max_bytes", d.logMaxBytes),
    LOG_BACKUPS: int("LOG_BACKUPS", "logging", "backups", d.logBackups),
    SHOW_PROGRESS_MESSAGES: bool("SHOW_PROGRESS_MESSAGES", "ui", "show_progress_messages", d.showProgressMessages),
    RICH_FORMATTING: bool("RICH_FORMATTING", "ui", "rich_formatting", d.richFormatting),
    QUIET_MODE: bool("QUIET_MODE", "ui", "quiet_mode", d.quietMode),
    SEARCH_MODE: choice(strOr("SEARCH_MODE", "audio", "search_mode", d.searchMode), ["fast", "accurate"],
      "SEARCH_MODE/audio.search_mode must be one of: fast, accurate"),
    SEARCH_TIMEOUT_SECONDS: float("SEARCH_TIMEOUT_SECONDS", "audio", "search_timeout_seconds", d.searchTimeoutSeconds),
    EXTRACTOR_RETRIES: int("EXTRACTOR_RETRIES", "audio", "extractor_retries", d.extractorRetries),
    AUDIO_DOWNLOAD_FORMAT: choice(strOr("AUDIO_DOWNLOAD_FORMAT", "audio", "download_format", d.downloadFormat), SUPPORTED_AUDIO_DOWNLOAD_FORMATS,
      `AUDIO_DOWNLOAD_FORMAT/audio.download_format must be one of: ${SUPPORTED_AUDIO_DOWNLOAD_FORMATS.join(", ")}`),
    AUDIO_QUALITY: choice(strOr("AUDIO_QUALITY", "audio", "audio_quality", d.audioQuality), ["best", "medium", "worst"],
      "AUDIO_QUALITY/audio.audio_quality must be one of: best, medium, worst"),
    YTDLP_COOKIES_FILE: str("YTDLP_COOKIES_FILE", "audio", "ytdlp_cookies_file", "").trim() || null,
    STREAM_FIRST_IDLE: bool("STREAM_FIRST_IDLE", "audio", "stream_first_idle", d.streamFirstIdle),
    STREAM_PREFETCH_CURRENT: bool("STREAM_PREFETCH_CURRENT", "audio", "stream_prefetch_current", d.streamPrefetchCurrent),
    STREAM_RETRY_TO_FILE_ON_FAIL: bool("STREAM_RETRY_TO_FILE_ON_FAIL", "audio", "stream_retry_to_file_on_fail", d.streamRetryToFileOnFail),
    WORKER_LOG_MAX_BYTES: int("WORKER_LOG_MAX_BYTES", "worker", "log_max_bytes", d.workerLogMaxBytes),
    WORKER_LOG_BACKUPS: int("WORKER_LOG_BACKUPS", "worker", "log_backups", d.workerLogBackups),
    WORKER_MAX_RESTART_ATTEMPTS: int("WORKER_MAX_RESTART_ATTEMPTS", "worker", "max_restart_attempts", d.maxRestartAttempts),
    WORKER_HEARTBEAT_INTERVAL: float("WORKER_HEARTBEAT_INTERVAL", "worker", "heartbeat_interval_seconds", d.heartbeatInterval),
    SKIP_COOLDOWN_SECONDS: float("SKIP_COOLDOWN_SECONDS", "worker", "skip_cooldown_seconds", d.skipCooldown),
    WORKER_STOP_TIMEOUT_RESTART_THRESHOLD: int("WORKER_STOP_TIMEOUT_RESTART_THRESHOLD", "worker", "stop_timeout_restart_threshold", d.stopTimeoutRestartThreshold),
    WORKER_MEMBERSHIP_MODE: choice(strOr("WORKER_MEMBERSHIP_MODE", "worker", "membership_mode", d.membershipMode), ["matrix2_auto", "matrix2", "legacy"],
      "WORKER_MEMBERSHIP_MODE/worker.membership_mode must be one of: matrix2_auto, matrix2, legacy"),
    WORKER_STEREO: bool("WORKER_STEREO", "worker", "stereo", d.stereo),
    WORKER_AUDIO_BITRATE_KBPS: int("WORKER_AUDIO_BITRATE_KBPS", "worker", "audio_bitrate_kbps", d.audioBitrateKbps),
    WORKER_E2EE_MODE: e2eeMode,
    WORKER_MAX_CALLS: Math.max(1, int("WORKER_MAX_CALLS", "worker", "max_calls", d.maxCalls)),
    LEAVE_WHEN_ALONE: bool("LEAVE_WHEN_ALONE", "worker", "leave_when_alone", d.leaveWhenAlone),
    LEAVE_WHEN_ALONE_SECONDS: float("LEAVE_WHEN_ALONE_SECONDS", "worker", "leave_when_alone_seconds", d.leaveWhenAloneSeconds),
    RESUME_WHEN_BACK_MINUTES: float("RESUME_WHEN_BACK_MINUTES", "worker", "resume_when_back_minutes", d.resumeWhenBackMinutes),
    SCROBBLER_EVENTS: bool("SCROBBLER_EVENTS", "bot", "scrobbler_events", d.scrobblerEvents),
    PLAYLIST_MAX_TRACKS_PER_REQUEST: playlistMaxTracks,
    PLAYLIST_BACKGROUND_LOAD_CONCURRENCY: playlistConcurrency,
    SOUNDCLOUD_FALLBACK: bool("SOUNDCLOUD_FALLBACK", "audio", "soundcloud_fallback", d.soundcloudFallback),
    YTDLP_AUTO_UPDATE: bool("YTDLP_AUTO_UPDATE", "audio", "ytdlp_auto_update", d.ytdlpAutoUpdate),
    COVER: choice(strOr("COVER", "ui", "cover", d.cover), ["large", "small", "none"], "COVER/ui.cover must be one of: large, small, none"),
    REACTION_BUTTONS: bool("REACTION_BUTTONS", "ui", "reaction_buttons", d.reactionButtons),
    PROXY: str("PROXY", "audio", "proxy", d.proxy),
    LIBRARY_ENABLED: bool("LIBRARY_ENABLED", "library", "enabled", d.libraryEnabled),
    MUSIC_DIR: rooted(tidy(expandUser(strOr("MUSIC_DIR", "library", "music_dir", d.musicDir)))),
    WEB: web(),
  };
  if (config.VOLUME_PERCENT > 200) throw new ConfigError("VOLUME_PERCENT/audio.volume_percent must be between 0 and 200");
  if (playlistMaxTracks < 1) throw new ConfigError("PLAYLIST_MAX_TRACKS_PER_REQUEST/playlist.max_tracks_per_request must be >= 1");
  if (playlistConcurrency < 1) throw new ConfigError("PLAYLIST_BACKGROUND_LOAD_CONCURRENCY/playlist.background_load_concurrency must be >= 1");
  return config;
}

export type Config = ReturnType<typeof loadConfig>;

/** A relative path of the config, against the bot directory. */
export const fromRoot = rooted;

export function requireLogin(config: Config): void {
  const missing = ([["homeserver", config.MATRIX_HOMESERVER], ["user_id", config.MATRIX_USER_ID], ["access_token", config.MATRIX_ACCESS_TOKEN]] as const)
    .filter(([, v]) => !v).map(([k]) => k);
  if (missing.length) {
    throw new ConfigError(`Missing in data/bot-sdk/credentials.json: ${missing.join(", ")}. Run the setup first: ${process.env["BOT_IN_DOCKER"] ? "docker compose run --rm -it musicbot node src/setup.ts" : "node src/setup.ts"} ` +
      `(see "Upgrading from the Python version" in the README if you ran the Python bot before).`);
  }
}
