// Downloads and the audio cache shared by all rooms, and one room's TrackQueue (port of audio_queue.py).
// yt-dlp and ffmpeg run as subprocesses with the same arguments as before, and cache files have the
// same names (md5 of the source URL), so a Python install's cache is reused.
import { spawn } from "node:child_process";
import { createHash } from "node:crypto";
import { accessSync, constants, existsSync, mkdirSync, readdirSync, realpathSync, renameSync, rmSync, statSync, utimesSync } from "node:fs";
import { basename, delimiter, extname, join, resolve, sep } from "node:path";
import { CancelledError, Mutex, throwIfAborted } from "./aio.ts";
import { isLocal } from "./library.ts";
import { errText, makeLogger } from "./log.ts";
import { hostname, isDict, parseQsl, urlencode, urlparse, urlunparse } from "./pycompat.ts";
import { RadioError, isEndless, radioUrl, resolveRadio } from "./radio.ts";
import type { Track } from "./track_meta.ts";

const log = makeLogger("audio_queue");

const YTDLP_AUDIO_FORMAT_MAP: Record<string, string> = { wav: "wav", mp3: "mp3", ogg: "vorbis", m4a: "m4a", opus: "opus" };
const CACHE_SUFFIXES = new Set([".wav", ".mp3", ".ogg", ".m4a", ".opus"]);
const YTDLP_JS_RUNTIME = ["--js-runtimes", "node"];
// One extraction gives both the metadata and a direct stream URL; "/best": sites without an audio-only format.
const YTDLP_STREAM_FORMAT = "bestaudio/best";
const SOUNDCLOUD_FORMAT = "bestaudio[format_id!*=preview]/best[format_id!*=preview]";
const INFO_CACHE_MAX = 256;
// Query parameters of a YouTube watch URL that change what is played.
const YOUTUBE_KEPT_PARAMS = new Set(["v", "list", "index"]);
const YOUTUBE_HOSTS = new Set(["youtube.com", "www.youtube.com", "m.youtube.com", "music.youtube.com"]);

export function which(name: string): string | null {
  for (const dir of (process.env["PATH"] ?? "").split(delimiter)) {
    if (!dir) continue;
    const p = join(dir, name);
    try {
      accessSync(p, constants.X_OK);
      if (statSync(p).isFile()) return p;
    } catch { /* next */ }
  }
  return null;
}

export interface Resolved {
  source_url: string;
  title: string;
  duration: number | null;
  uploader?: string | null;
  stream_url?: string | null;
  artist: string;
  track: string;
  album: string;
  channel: string;
  thumbnail?: string;
  /** endless: `direct` = a media link that never ends, `extractor` = a live broadcast yt-dlp knows */
  live?: "direct" | "extractor" | null;
}

export interface Downloaded extends Resolved {
  /** "" for radio, which is never downloaded */
  file: string;
  non_cacheable: boolean;
  /** `stream` = resolved with resolveRadio, `live` = with yt-dlp */
  radio?: "stream" | "live";
}

export interface StreamSource extends Resolved {
  stream_url: string;
}

export interface SearchResult {
  url: string;
  title: string;
  duration: number | null;
  channel: string;
}

export interface Playlist {
  is_playlist: boolean;
  title: string | null;
  entries: string[];
  info?: Map<string, Track>;
}

export type Result<T> = [true, T] | [false, string];

export interface CommandResult {
  code: number;
  stdout: string;
  stderr: string;
}

/** Run a program; a cancelled caller kills it (an orphaned yt-dlp would keep writing a temp file
 *  that the next download of the same track also writes). */
export function runCommand(cmd: string[], signal?: AbortSignal, timeoutMs?: number): Promise<CommandResult> {
  return new Promise((done, reject) => {
    if (signal?.aborted) return reject(new CancelledError());
    const child = spawn(cmd[0] as string, cmd.slice(1), { stdio: ["ignore", "pipe", "pipe"] });
    const out: Buffer[] = [], err: Buffer[] = [];
    let aborted = false, timedOut = false;
    const onAbort = (): void => { aborted = true; child.kill("SIGKILL"); };
    signal?.addEventListener("abort", onAbort, { once: true });
    const timer = timeoutMs ? setTimeout(() => { timedOut = true; child.kill("SIGKILL"); }, timeoutMs) : undefined;
    child.stdout.on("data", (d: Buffer) => out.push(d));
    child.stderr.on("data", (d: Buffer) => err.push(d));
    const cleanup = (): void => {
      clearTimeout(timer);
      signal?.removeEventListener("abort", onAbort);
    };
    child.on("error", (e) => { cleanup(); reject(e); });
    child.on("close", (code) => {
      cleanup();
      if (aborted) return reject(new CancelledError());
      if (timedOut) return reject(new Error(`${basename(cmd[0] as string)} timed out`));
      done({ code: code ?? -1, stdout: Buffer.concat(out).toString("utf8"), stderr: Buffer.concat(err).toString("utf8") });
    });
  });
}

const md5 = (s: string): string => createHash("md5").update(s, "utf8").digest("hex").slice(0, 8);
const isFile = (p: string): boolean => {
  try { return statSync(p).isFile(); } catch { return false; }
};
const basenameOf = (s: string): string => s.slice(s.lastIndexOf("/") + 1);

export interface AudioQueueOptions {
  autoAdvanceBuffer?: number;
  prerollSilence?: number;
  cacheMode?: string;
  cacheMaxBytes?: number;
  cacheDeleteAfterPlayback?: boolean;
  cacheDeleteOnShutdown?: boolean;
  searchMode?: string;
  searchTimeoutSeconds?: number;
  extractorRetries?: number;
  downloadFormat?: string;
  audioQuality?: string;
  cookiesFile?: string | null;
  proxy?: string;
  /** which yt-dlp to run (ytdlp.ts); default: the one on PATH */
  ytdlpCommand?: () => string | null;
}

/** Downloads with caching and pre-roll silence. */
export class AudioQueue {
  readonly audioDir: string;
  readonly autoAdvanceBuffer: number;
  readonly prerollSilence: number;
  readonly cacheMode: string;
  readonly cacheMaxBytes: number;
  readonly cacheDeleteAfterPlayback: boolean;
  readonly cacheDeleteOnShutdown: boolean;
  readonly searchMode: string;
  readonly searchTimeoutSeconds: number;
  readonly extractorRetries: number;
  readonly downloadFormat: string;
  readonly audioQuality: string;
  readonly cookiesFile: string | null;
  readonly proxy: string;
  private readonly ytdlpCommand: (() => string | null) | undefined;
  /** Tracks of every room's queue (current + upcoming): their files are never evicted or deleted. */
  inUseTracks: () => Iterable<Track> = () => [];

  private readonly downloadCache = new Map<string, { file: string; musicDuration: number | null }>();
  private readonly downloadLocks = new Map<string, Mutex>();
  private readonly searchCache = new Map<string, Resolved>();
  // source_url -> resolved metadata (without the expiring stream URL), so the
  // download after a stream start doesn't run yt-dlp's extraction again.
  private readonly infoCache = new Map<string, Resolved>();
  /** Aborted on shutdown: no yt-dlp may stay behind. */
  private readonly closing = new AbortController();

  constructor(audioDir: string, o: AudioQueueOptions = {}) {
    this.audioDir = audioDir;
    mkdirSync(audioDir, { recursive: true });
    this.autoAdvanceBuffer = o.autoAdvanceBuffer ?? 2.0;
    this.prerollSilence = o.prerollSilence ?? 0.0;
    const pick = (v: string | undefined, allowed: string[], def: string): string => {
      const x = String(v || def).trim().toLowerCase();
      return allowed.includes(x) ? x : def;
    };
    this.cacheMode = pick(o.cacheMode, ["size_lru", "never_delete", "always_delete"], "size_lru");
    this.cacheMaxBytes = Math.max(0, Math.trunc(o.cacheMaxBytes ?? 1_073_741_824));
    this.cacheDeleteAfterPlayback = o.cacheDeleteAfterPlayback ?? true;
    this.cacheDeleteOnShutdown = o.cacheDeleteOnShutdown ?? true;
    this.searchMode = pick(o.searchMode, ["fast", "accurate"], "fast");
    this.searchTimeoutSeconds = Math.max(0, o.searchTimeoutSeconds ?? 8.0);
    this.extractorRetries = Math.max(0, Math.trunc(o.extractorRetries ?? 1));
    this.downloadFormat = pick(o.downloadFormat, ["wav", "mp3", "ogg", "m4a", "opus"], "opus");
    this.audioQuality = pick(o.audioQuality, ["best", "medium", "worst"], "best");
    this.cookiesFile = o.cookiesFile || null;
    this.proxy = o.proxy ?? "";
    this.ytdlpCommand = o.ytdlpCommand;
    this.enforceSizeLimit();
  }

  close(): void {
    this.closing.abort();
  }

  private signalFor(signal?: AbortSignal): AbortSignal {
    return signal ? AbortSignal.any([signal, this.closing.signal]) : this.closing.signal;
  }

  private cookiesArgs(): string[] {
    return this.cookiesFile ? ["--cookies", this.cookiesFile] : [];
  }

  private proxyArgs(): string[] {
    return this.proxy ? ["--proxy", this.proxy] : [];
  }

  private socketTimeout(): string {
    const t = Math.max(3.0, this.searchTimeoutSeconds);
    return Number.isInteger(t) ? `${t}.0` : String(t);
  }

  private ytdlp(): string | null {
    if (this.ytdlpCommand) return this.ytdlpCommand();
    const name = which("yt-dlp") ? "yt-dlp" : "youtube-dlp";
    return which(name) ? name : null;
  }

  // ── the cache ─────────────────────────────────────────────────────────────

  cacheFiles(): string[] {
    const files: string[] = [];
    for (const name of readdirSync(this.audioDir)) {
      const path = join(this.audioDir, name);
      const ext = extname(name);
      if (!isFile(path) || name.endsWith(".part") || name.slice(0, name.length - ext.length).includes("_temp")) continue;
      if (CACHE_SUFFIXES.has(ext.toLowerCase())) files.push(path);
    }
    return files;
  }

  inUseFiles(): Set<string> {
    const inUse = new Set<string>();
    for (const t of this.inUseTracks()) if (t.file) inUse.add(t.file);
    return inUse;
  }

  private isWithinAudioDir(file: string): boolean {
    const real = (p: string): string => {
      try { return realpathSync(p); } catch { return resolve(p); }
    };
    const f = real(file), d = real(this.audioDir);
    return f === d || f.startsWith(d + sep);
  }

  private deleteFile(file: string): boolean {
    if (!file || !this.isWithinAudioDir(file)) return false;
    try {
      if (existsSync(file)) {
        rmSync(file);
        log.info(`Deleted cached audio file: ${file}`);
      }
      for (const [url, info] of this.downloadCache) if (info.file === file) this.downloadCache.delete(url);
      return true;
    } catch (e) {
      log.warn(`Failed deleting cached audio file ${file}: ${errText(e)}`);
      return false;
    }
  }

  private touchFile(file: string): void {
    try {
      const now = new Date();
      utimesSync(file, now, now);
    } catch { /* gone */ }
  }

  enforceSizeLimit(): void {
    if (this.cacheMode !== "size_lru" || this.cacheMaxBytes <= 0) return;
    const files: { path: string; size: number; mtime: number }[] = [];
    let total = 0;
    for (const path of this.cacheFiles()) {
      try {
        const s = statSync(path);
        files.push({ path, size: s.size, mtime: s.mtimeMs });
        total += s.size;
      } catch { /* gone */ }
    }
    if (total <= this.cacheMaxBytes) return;
    const inUse = this.inUseFiles();
    for (const f of files.sort((a, b) => a.mtime - b.mtime)) {
      if (total <= this.cacheMaxBytes) break;
      if (inUse.has(f.path)) continue;
      if (this.deleteFile(f.path)) total -= f.size;
    }
  }

  maybeDeleteTrackFile(track: Track | null | undefined, trigger: "after_playback" | "shutdown"): void {
    // A file of the music folder is never the cache's to delete.
    if (!track || isLocal(track.source_url)) return;
    if (!track.non_cacheable) {
      if (this.cacheMode !== "always_delete") return;
      if (trigger === "after_playback" && !this.cacheDeleteAfterPlayback) return;
      if (trigger === "shutdown" && !this.cacheDeleteOnShutdown) return;
    }
    const file = track.file;
    if (!file || this.inUseFiles().has(file)) return;
    this.deleteFile(file);
  }

  cleanupOnShutdown(): void {
    if (this.cacheMode !== "always_delete" || !this.cacheDeleteOnShutdown) return;
    for (const path of this.cacheFiles()) this.deleteFile(path);
  }

  cachePath(sourceUrl: string): string {
    return join(this.audioDir, `${md5(sourceUrl)}.${this.downloadFormat}`);
  }

  // ── URLs ──────────────────────────────────────────────────────────────────

  static normalizeTitle(title: string): string {
    return title.split(/\s+/).filter(Boolean).join(" ");
  }

  static normalizeMediaUrl(value: string): string {
    let raw = (value || "").trim();
    if (!raw) return raw;

    // Prepend https:// when the user omits the scheme (e.g. "youtube.com/watch?v=...")
    if (!raw.startsWith("http://") && !raw.startsWith("https://") && raw.includes("/") && !raw.startsWith("ytsearch")) {
      const candidate = `https://${raw}`;
      const p = urlparse(candidate);
      if (p.netloc && p.netloc.includes(".")) raw = candidate;
    }

    const parsed = urlparse(raw);
    const host = hostname(parsed);
    const parts = parsed.path.split("/").filter(Boolean);
    const stripped = parsed.path.replace(/^\/+|\/+$/g, "");
    let pairs: [string, string][];
    // One spelling per video, as yt-dlp's webpage_url has it: the cache is keyed
    // by it. Share links carry ?si=/&t=/&feature=, which would miss the cache.
    if (host === "youtu.be" && stripped) {
      pairs = [["v", stripped.split("/")[0] as string], ...parseQsl(parsed.query, true)];
    } else if (YOUTUBE_HOSTS.has(host) && parts[0] === "embed" && parts[1] === "videoseries") {
      // An embedded playlist, not a video called "videoseries".
      const playlist = new Map(parseQsl(parsed.query)).get("list");
      if (!playlist) return raw;
      return urlunparse({ scheme: "https", netloc: "www.youtube.com", path: "/playlist", query: urlencode([["list", playlist]]), fragment: "" });
    } else if (YOUTUBE_HOSTS.has(host) && parts.length === 2 && ["shorts", "live", "embed"].includes(parts[0] as string)) {
      pairs = [["v", parts[1] as string], ...parseQsl(parsed.query, true)];
    } else if (YOUTUBE_HOSTS.has(host) && parsed.path === "/watch") {
      pairs = parseQsl(parsed.query, true);
    } else if (host === "music.youtube.com") {
      return urlunparse({ ...parsed, netloc: "www.youtube.com" });
    } else {
      return raw;
    }
    const kept = pairs.filter(([k]) => YOUTUBE_KEPT_PARAMS.has(k));
    return urlunparse({ scheme: "https", netloc: "www.youtube.com", path: "/watch", query: urlencode(kept), fragment: "" });
  }

  /** A canonical YouTube video URL: yt-dlp's webpage_url is the same string, so the cache name is known upfront. */
  static isSingleVideoUrl(url: string): boolean {
    const p = urlparse(url);
    if (p.netloc !== "www.youtube.com" || p.path !== "/watch") return false;
    const keys = new Set(parseQsl(p.query).map(([k]) => k));
    return keys.size === 1 && keys.has("v");
  }

  static looksLikeUrl(value: string): boolean {
    const p = urlparse(value);
    return (p.scheme === "http" || p.scheme === "https") && p.netloc !== "";
  }

  // ── metadata ──────────────────────────────────────────────────────────────

  private async resolveMediaInfo(
    dlp: string, queryOrUrl: string, signal: AbortSignal, format: string = YTDLP_STREAM_FORMAT,
  ): Promise<Result<Resolved>> {
    const target = AudioQueue.looksLikeUrl(queryOrUrl) ? queryOrUrl : `ytsearch1:${queryOrUrl}`;
    const cmd = [
      dlp, "--no-playlist",
      // A channel or tab URL is a playlist that --no-playlist doesn't reduce: without -I 1
      // yt-dlp extracts every video in it only for the first one to be used.
      "--playlist-items", "1", "--dump-single-json", "-f", format,
      "--extractor-retries", String(this.extractorRetries), ...YTDLP_JS_RUNTIME, ...this.cookiesArgs(),
    ];
    if (this.searchMode === "fast") cmd.push("--no-warnings", "--socket-timeout", this.socketTimeout());
    cmd.push(...this.proxyArgs(), target);

    const r = await runCommand(cmd, signal);
    if (r.code !== 0) return [false, r.stderr.trim() || "Failed to resolve media info"];
    let data: unknown;
    try {
      data = JSON.parse(r.stdout);
    } catch {
      return [false, "Could not parse media metadata"];
    }
    const result = this.infoFromJson(data, queryOrUrl);
    if (result[0] && result[1].live === "direct" && !(await isEndless(result[1].stream_url ?? result[1].source_url))) result[1].live = null;
    if (result[0] && !result[1].live && AudioQueue.looksLikeUrl(queryOrUrl)) this.rememberInfo(result[1], queryOrUrl);
    return result;
  }

  private infoFromJson(data: unknown, queryOrUrl: string): Result<Resolved> {
    const isUrl = AudioQueue.looksLikeUrl(queryOrUrl);
    if (!isDict(data)) return [false, "Could not parse media metadata"];
    let entry = data;
    const entries = data["entries"];
    // A search with no hits (or an empty playlist): its own webpage_url is the search
    // page, which would end in "File not found after download".
    if (Array.isArray(entries) && !entries.length) return [false, "No results found"];
    if (Array.isArray(entries)) {
      const hit = entries.find((i) => isDict(i) && i["webpage_url"]) ?? entries[0];
      if (isDict(hit)) entry = hit;
    }

    let sourceUrl = entry["webpage_url"] || entry["original_url"] || (isUrl ? queryOrUrl : null);
    if (!sourceUrl) return [false, "No playable result found"];
    sourceUrl = AudioQueue.normalizeMediaUrl(String(sourceUrl));
    const url = sourceUrl as string;

    const title = AudioQueue.normalizeTitle(String(entry["title"] || basenameOf(url)));
    const duration = entry["duration"];
    const str = (v: unknown): string => (typeof v === "string" ? v : "");
    const out: Resolved = {
      source_url: url,
      title,
      duration: typeof duration === "number" ? duration : null,
      uploader: str(entry["uploader"] || entry["channel"]) || null,
      stream_url: str(entry["url"]).trim() ? str(entry["url"]) : null,
      artist: str(entry["artist"]),
      track: str(entry["track"]),
      album: str(entry["album"]),
      channel: str(entry["channel"] || entry["uploader"]),
      ...(str(entry["thumbnail"]) ? { thumbnail: str(entry["thumbnail"]) } : {}),
    };
    if (entry["is_live"] === true) out.live = "extractor";
    // Without a duration a direct link may be a file or a stream: resolveMediaInfo looks.
    else if (entry["direct"] === true && typeof duration !== "number") out.live = "direct";
    // A live answer is not kept: it has to be resolved again each time.
    else this.rememberInfo(out);
    return [true, out];
  }

  private rememberInfo(info: Resolved, alias?: string): void {
    const { stream_url: _stream, ...cached } = info;
    for (const key of new Set([info.source_url, alias || info.source_url])) {
      this.infoCache.delete(key);
      this.infoCache.set(key, cached);
    }
    while (this.infoCache.size > INFO_CACHE_MAX) this.infoCache.delete(this.infoCache.keys().next().value as string);
  }

  async resolveStreamSource(query: string): Promise<Result<StreamSource>> {
    let q = query.trim();
    if (!q) return [false, "Empty query"];
    q = AudioQueue.normalizeMediaUrl(q);
    const dlp = this.ytdlp();
    if (!dlp) return [false, "yt-dlp (or youtube-dlp) is not installed"];

    const [ok, r] = await this.resolveMediaInfo(dlp, q, this.signalFor());
    if (!ok) return [false, r];
    if (!r.stream_url) return [false, "No stream source available"];
    return [true, {
      ...r,
      stream_url: r.stream_url,
      source_url: r.source_url || q,
      title: r.title || basenameOf(q) || "track",
    }];
  }

  async resolvePlaylistEntries(url: string): Promise<Result<Playlist>> {
    const candidate = AudioQueue.normalizeMediaUrl((url || "").trim());
    const none: Playlist = { is_playlist: false, title: null, entries: [] };
    if (!AudioQueue.looksLikeUrl(candidate)) return [true, none];
    const dlp = this.ytdlp();
    if (!dlp) return [false, "yt-dlp (or youtube-dlp) is not installed"];

    const cmd = [
      dlp, "--flat-playlist", "--dump-single-json", "--extractor-retries", String(this.extractorRetries),
      ...YTDLP_JS_RUNTIME, ...this.cookiesArgs(),
    ];
    if (this.searchMode === "fast") cmd.push("--no-warnings", "--lazy-playlist", "--socket-timeout", this.socketTimeout());
    cmd.push(...this.proxyArgs(), candidate);

    const r = await runCommand(cmd, this.signalFor());
    if (r.code !== 0) return [false, r.stderr.trim() || "Failed to resolve playlist metadata"];
    let data: unknown;
    try {
      data = JSON.parse(r.stdout);
    } catch {
      return [false, "Could not parse playlist metadata"];
    }
    if (!isDict(data)) return [true, none];
    let entries = data["entries"];
    if (!Array.isArray(entries) || !entries.length) return [true, none];
    // A channel URL lists its tabs (/videos, /streams, /shorts), each a nested
    // playlist: queue the videos of the first tab, not the tabs themselves.
    const tabs = entries.filter((e) => isDict(e) && e["_type"] === "playlist") as Record<string, unknown>[];
    if (tabs.length) {
      const tab = tabs.find((t) => Array.isArray(t["entries"]) && (t["entries"] as unknown[]).length);
      if (!tab) return [true, none];
      entries = tab["entries"] as unknown[];
    }

    let urls: string[] = [];
    const seen = new Set<string>();
    // Flat entries carry title/duration: lets the queue show tracks not loaded yet.
    const info = new Map<string, Track>();
    for (const item of entries as unknown[]) {
      if (!isDict(item)) continue;
      const webpage = item["webpage_url"];
      const rawUrl = typeof webpage === "string" && webpage ? webpage : item["url"];
      if (typeof rawUrl !== "string" || !rawUrl.trim()) continue;
      let normalized = AudioQueue.normalizeMediaUrl(rawUrl.trim());
      if (!AudioQueue.looksLikeUrl(normalized)) {
        const id = item["id"];
        if (typeof id !== "string" || !id) continue;
        normalized = `https://www.youtube.com/watch?v=${id}`;
      }
      if (seen.has(normalized)) continue;
      seen.add(normalized);
      urls.push(normalized);
      const meta: Record<string, unknown> = {};
      for (const key of ["title", "duration", "channel", "uploader"]) if (item[key]) meta[key] = item[key];
      if (typeof meta["title"] === "string") meta["title"] = AudioQueue.normalizeTitle(meta["title"]);
      if (meta["title"]) info.set(normalized, meta as Track);
    }

    // A link to a video inside a playlist (watch?v=X&list=…) starts at X, as on
    // YouTube; the tracks before it are not queued.
    const videoId = new Map(parseQsl(urlparse(candidate).query)).get("v");
    if (videoId) {
      const start = `https://www.youtube.com/watch?v=${videoId}`;
      const i = urls.indexOf(start);
      if (i >= 0) urls = urls.slice(i);
      else urls.unshift(start);
    }

    const title = typeof data["title"] === "string" ? AudioQueue.normalizeTitle(data["title"]) : null;
    return [true, { is_playlist: true, title, entries: urls, info }];
  }

  /** Top YouTube results for a query (one flat yt-dlp run, nothing resolved). */
  async search(query: string, count: number): Promise<Result<SearchResult[]>> {
    const dlp = this.ytdlp();
    if (!dlp) return [false, "yt-dlp (or youtube-dlp) is not installed"];
    const cmd = [
      dlp, "--flat-playlist", "--dump-single-json", "--extractor-retries", String(this.extractorRetries),
      ...YTDLP_JS_RUNTIME, ...this.cookiesArgs(), ...this.proxyArgs(), `ytsearch${count}:${query.trim()}`,
    ];
    const r = await runCommand(cmd, this.signalFor());
    if (r.code !== 0) return [false, r.stderr.trim() || "Search failed"];
    let data: unknown;
    try {
      data = JSON.parse(r.stdout);
    } catch {
      return [false, "Could not parse search results"];
    }
    const results: SearchResult[] = [];
    for (const item of isDict(data) && Array.isArray(data["entries"]) ? data["entries"] : []) {
      if (!isDict(item) || !item["id"]) continue;
      results.push({
        url: `https://www.youtube.com/watch?v=${String(item["id"])}`,
        title: AudioQueue.normalizeTitle(String(item["title"] || item["id"])),
        duration: typeof item["duration"] === "number" ? item["duration"] : null,
        channel: String(item["channel"] || item["uploader"] || ""),
      });
    }
    return [true, results];
  }

  // ── radio and SoundCloud ──────────────────────────────────────────────────

  /** A radio stream as a track: nothing is downloaded. Errors are `radio:<code>`. */
  async radioSource(url: string): Promise<Result<Downloaded>> {
    try {
      const radio = await resolveRadio(url);
      const source = radioUrl(url);
      return [true, {
        file: "", title: radio.title, duration: null, source_url: source, stream_url: radio.streamUrl, radio: "stream",
        non_cacheable: true, artist: "", track: "", album: "", channel: "",
      }];
    } catch (e) {
      if (!(e instanceof RadioError)) throw e;
      log.warn(`Radio ${url}: ${e.code} (${e.message})`);
      return [false, `radio:${e.code}`];
    }
  }

  private async liveResult(info: Resolved): Promise<Result<Downloaded>> {
    if (info.live === "direct") return this.radioSource(info.source_url);
    if (!info.stream_url) return [false, "No stream source available"];
    return [true, { ...info, file: "", duration: null, radio: "live", non_cacheable: true }];
  }

  /** The first of SoundCloud's top 5 for `query` that can be played in full: its URL and title. */
  async findSoundcloud(query: string, signal?: AbortSignal): Promise<Result<{ url: string; title: string }>> {
    const dlp = this.ytdlp();
    if (!dlp) return [false, "yt-dlp (or youtube-dlp) is not installed"];
    const s = this.signalFor(signal);
    const cmd = [
      dlp, "--flat-playlist", "--dump-single-json", "--extractor-retries", String(this.extractorRetries),
      ...YTDLP_JS_RUNTIME, ...this.cookiesArgs(), ...this.proxyArgs(), `scsearch5:${query.trim()}`,
    ];
    const r = await runCommand(cmd, s);
    if (r.code !== 0) return [false, r.stderr.trim() || "Search failed"];
    let data: unknown;
    try {
      data = JSON.parse(r.stdout);
    } catch {
      return [false, "Could not parse search results"];
    }
    for (const item of isDict(data) && Array.isArray(data["entries"]) ? data["entries"] : []) {
      const url = isDict(item) ? String(item["webpage_url"] || item["url"] || "") : "";
      if (!AudioQueue.looksLikeUrl(url)) continue;
      // Fails for DRM and blocked tracks, and where there is only a preview.
      const [ok, info] = await this.resolveMediaInfo(dlp, url, s, SOUNDCLOUD_FORMAT);
      if (!ok) {
        log.info(`SoundCloud: skipping ${url}: ${info.split("\n").at(-1)}`);
        continue;
      }
      const preview = info.stream_url?.includes("/preview/") || (info.duration !== null && Math.abs(info.duration - 30) <= 0.5);
      if (preview) {
        log.info(`SoundCloud: skipping a 30-second preview: ${url}`);
        continue;
      }
      return [true, { url: info.source_url, title: info.title }];
    }
    return [false, "No results found"];
  }

  // ── downloads ─────────────────────────────────────────────────────────────

  private lockKey(queryOrUrl: string): string {
    const normalized = AudioQueue.normalizeMediaUrl(queryOrUrl.trim());
    // URLs as they are (YouTube ids are case-sensitive), queries case-insensitive.
    return AudioQueue.looksLikeUrl(normalized) ? normalized : normalized.toLowerCase();
  }

  private lock(key: string): Mutex {
    // Locks are never removed (a few bytes per distinct query).
    let m = this.downloadLocks.get(key);
    if (!m) this.downloadLocks.set(key, (m = new Mutex()));
    return m;
  }

  /** Download audio, serialized per query/URL (a second caller gets the cached file). */
  downloadAudio(queryOrUrl: string, signal?: AbortSignal): Promise<Result<Downloaded>> {
    const key = this.lockKey(queryOrUrl);
    const s = this.signalFor(signal);
    return this.lock(key).run(() => this.downloadUnlocked(queryOrUrl, key, s), s);
  }

  private hasLocalCopy(sourceUrl: string): boolean {
    const cached = this.downloadCache.get(sourceUrl);
    if (cached && existsSync(cached.file)) return true;
    // Files from before a restart are reused only without pre-roll (see cachedResult).
    return this.prerollSilence <= 0 && isFile(this.cachePath(sourceUrl));
  }

  private result(file: string, duration: number | null, r: Resolved, nonCacheable: boolean): Downloaded {
    return {
      file, duration, title: r.title, source_url: r.source_url, uploader: r.uploader ?? null,
      non_cacheable: nonCacheable, artist: r.artist, track: r.track, album: r.album, channel: r.channel,
      ...(r.thumbnail ? { thumbnail: r.thumbnail } : {}),
    };
  }

  private exceedsCache(file: string): boolean {
    if (this.cacheMode !== "size_lru" || this.cacheMaxBytes <= 0) return false;
    try {
      return statSync(file).size > this.cacheMaxBytes;
    } catch {
      return false;
    }
  }

  private async cachedResult(resolved: Resolved): Promise<Downloaded | null> {
    const url = resolved.source_url;
    const cached = this.downloadCache.get(url);
    if (cached) {
      if (existsSync(cached.file)) {
        this.touchFile(cached.file);
        log.info(`Using cached file: ${cached.file}`);
        return this.result(cached.file, cached.musicDuration, resolved, this.exceedsCache(cached.file));
      }
      this.downloadCache.delete(url);
    }
    // Downloaded before a restart: files are named after the URL, only the in-memory index was lost.
    const path = this.cachePath(url);
    if (isFile(path) && this.prerollSilence <= 0) {
      const duration = await this.audioDuration(path);
      if (duration !== null) {
        this.downloadCache.set(url, { file: path, musicDuration: duration });
        this.touchFile(path);
        log.info(`Using cached file from disk: ${path}`);
        return this.result(path, duration, resolved, false);
      }
    }
    return null;
  }

  private async downloadUnlocked(input: string, lockKey: string, signal: AbortSignal): Promise<Result<Downloaded>> {
    let q = input.trim();
    if (!q) return [false, "Empty query"];
    q = AudioQueue.normalizeMediaUrl(q);
    const dlp = this.ytdlp();
    if (!dlp) return [false, "yt-dlp (or youtube-dlp) is not installed"];

    const queryKey = q.toLowerCase();
    const isUrl = AudioQueue.looksLikeUrl(q);
    let resolved: Resolved | null = null;
    if (this.searchMode === "fast" && !isUrl && this.searchCache.has(queryKey)) {
      resolved = { ...(this.searchCache.get(queryKey) as Resolved) };
    } else if (isUrl && this.infoCache.has(q)) {
      resolved = { ...(this.infoCache.get(q) as Resolved) };
    } else if (!isUrl || this.hasLocalCopy(q) || !AudioQueue.isSingleVideoUrl(q)) {
      // Metadata first unless it's a plain video URL: for other URLs the cache name isn't
      // known until yt-dlp names the source.
      const [ok, info] = await this.resolveMediaInfo(dlp, q, signal);
      if (!ok) return [false, info];
      resolved = info;
    }
    if (resolved === null) return this.fetchAudio(dlp, q, null, signal);
    // Endless: never downloaded.
    if (resolved.live) return this.liveResult(resolved);

    if (this.searchMode === "fast" && !isUrl) this.searchCache.set(queryKey, { ...resolved });
    const r = resolved;
    const sourceKey = this.lockKey(r.source_url);
    if (sourceKey === lockKey) return this.fetchResolved(dlp, r, signal);
    // A search query (or another spelling) of a track someone may be downloading
    // by its URL right now: same file, same temp name.
    return this.lock(sourceKey).run(() => this.fetchResolved(dlp, r, signal), signal);
  }

  private async fetchResolved(dlp: string, resolved: Resolved, signal: AbortSignal): Promise<Result<Downloaded>> {
    const hit = await this.cachedResult(resolved);
    if (hit) return [true, hit];
    return this.fetchAudio(dlp, resolved.source_url, resolved, signal);
  }

  private tempFiles(prefix: string): string[] {
    return readdirSync(this.audioDir).filter((f) => f.startsWith(`${prefix}_temp.`)).map((f) => join(this.audioDir, f));
  }

  /** Run the yt-dlp download; with resolved=null it also prints the metadata (-j). */
  private async fetchAudio(dlp: string, url: string, resolved: Resolved | null, signal: AbortSignal): Promise<Result<Downloaded>> {
    const hash = md5(url);
    const cmd = [dlp];
    if (this.searchMode === "fast") cmd.push("--no-warnings", "--socket-timeout", this.socketTimeout());
    cmd.push(...this.cookiesArgs(), ...this.proxyArgs());
    // A live broadcast must not be downloaded: it never ends.
    if (resolved === null) cmd.push("--dump-json", "--no-simulate", "--match-filters", "!is_live");
    cmd.push(
      "--no-playlist", "--playlist-items", "1", // never more than one file, whatever the URL turns out to be
      "-x", "--audio-format", YTDLP_AUDIO_FORMAT_MAP[this.downloadFormat] as string,
      "--audio-quality", ({ best: "0", medium: "5", worst: "10" } as Record<string, string>)[this.audioQuality] ?? "0",
      "--extractor-retries", String(this.extractorRetries),
      "-o", join(this.audioDir, `${hash}_temp.%(ext)s`),
      ...YTDLP_JS_RUNTIME, url,
    );
    log.info(`Audio download selected: format=${this.downloadFormat} (yt-dlp=${YTDLP_AUDIO_FORMAT_MAP[this.downloadFormat]}), ` +
      `quality=${this.audioQuality}${resolved ? "" : ", metadata in the same run"}`);

    try {
      const run = await runCommand(cmd, signal);
      if (run.code !== 0) {
        const message = run.stderr.trim() || "Unknown error";
        log.error(`yt-dlp failed: ${message}`);
        return [false, message];
      }

      if (resolved === null) {
        const line = run.stdout.split(/\r?\n/).reverse().find((l) => l.startsWith("{"));
        if (!line) {
          // Filtered out as live?
          const [ok, info] = await this.resolveMediaInfo(dlp, url, signal);
          if (ok && info.live) return this.liveResult(info);
        }
        let data: unknown = null;
        try { data = line ? JSON.parse(line) : null; } catch { /* handled below */ }
        const [ok, info] = data ? this.infoFromJson(data, url) : [false, "Could not parse media metadata"] as Result<Resolved>;
        if (!ok) return [false, info];
        // A URL spelled differently from webpage_url: remember it too, or the next
        // request for it would download the file again.
        this.rememberInfo(info, url);
        resolved = info;
        if (info.source_url !== url) {
          // Turned out to be another spelling of a track we already have.
          const hit = await this.cachedResult(info);
          if (hit) return [true, hit];
        }
      }

      const candidates = this.tempFiles(hash).filter((p) => isFile(p) && !p.endsWith(".part"));
      const temp = candidates.find((p) => extname(p).toLowerCase() === `.${this.downloadFormat}`) ?? candidates[0];
      if (!temp || !existsSync(temp)) return [false, "File not found after download"];

      const final = this.cachePath(resolved.source_url);
      const duration = await this.audioDuration(temp);
      if (this.prerollSilence > 0) {
        // Into a temp name first: the final path may be playing right now, and a
        // half-written file must never look cached.
        const preroll = `${final.slice(0, -extname(final).length)}.preroll${extname(final)}`;
        if (await this.addSilence(temp, preroll, this.prerollSilence, signal)) {
          renameSync(preroll, final);
        } else {
          rmSync(preroll, { force: true });
          log.warn("Failed to add pre-roll silence, using original file");
          renameSync(temp, final);
        }
      } else {
        renameSync(temp, final);
      }

      const nonCacheable = this.exceedsCache(final);
      if (nonCacheable) log.info(`Downloaded file exceeds cache_max_bytes; will delete after playback: ${final}`);
      else this.downloadCache.set(resolved.source_url, { file: final, musicDuration: duration });

      this.touchFile(final);
      this.enforceSizeLimit();
      log.info(`Downloaded: ${final} (music: ${duration === null ? "duration unknown" : `${duration.toFixed(2)}s`} + pre-roll: ${this.prerollSilence.toFixed(2)}s)`);
      return [true, this.result(final, duration, resolved, nonCacheable)];
    } catch (e) {
      if (e instanceof CancelledError) throw e;
      log.error(`Download exception: ${errText(e)}`);
      return [false, e instanceof Error ? e.message : String(e)];
    } finally {
      // Failed, cancelled or done: nothing of this run's temp files is needed
      // (the cache LRU never looks at *_temp.* files, so they would stay forever).
      for (const leftover of this.tempFiles(hash)) rmSync(leftover, { force: true });
    }
  }

  async audioDuration(file: string): Promise<number | null> {
    try {
      const r = await runCommand(["ffprobe", "-v", "error", "-show_entries", "format=duration", "-of",
        "default=noprint_wrappers=1:nokey=1", file], undefined, 5000);
      if (r.code !== 0) throw new Error(r.stderr.trim() || `ffprobe exited ${r.code}`);
      const value = Number(r.stdout.trim());
      return r.stdout.trim() && value > 0 ? value : null;
    } catch (e) {
      log.error(`Error getting duration: ${errText(e)}`);
      return null;
    }
  }

  /** Prepend silence to an audio file. */
  async addSilence(input: string, output: string, seconds: number, signal?: AbortSignal): Promise<boolean> {
    const delay = Math.max(0, Math.round(seconds * 1000));
    try {
      const r = await runCommand(["ffmpeg", "-hide_banner", "-loglevel", "error", "-y", "-i", input, "-af",
        `adelay=${delay}:all=1`, output], signal, 30_000);
      throwIfAborted(signal);
      if (r.code !== 0) throw new Error(r.stderr.trim());
      log.info(`Added ${seconds.toFixed(1)}s pre-roll silence to ${output}`);
      return true;
    } catch (e) {
      if (e instanceof CancelledError) throw e;
      log.error(`Error adding silence: ${errText(e)}`);
      return false;
    }
  }
}

/** One room's queue: the current track, the upcoming ones and the loop flag. */
export class TrackQueue {
  queue: Track[] = [];
  current: Track | null = null;
  /** repeat the current track */
  loopMode = false;
  /** repeat the whole queue; excludes loopMode */
  loopQueue = false;

  /** Current track first, then the upcoming ones. */
  tracks(): Track[] {
    return [...(this.current ? [this.current] : []), ...this.queue];
  }

  static entry(t: Downloaded): Track {
    return {
      ...(t.thumbnail ? { thumbnail: t.thumbnail } : {}),
      ...(t.radio ? { radio: t.radio, stream_url: t.stream_url ?? null } : { file: t.file }),
      title: t.title || basename(t.file),
      duration: t.duration,
      source_url: t.source_url,
      non_cacheable: Boolean(t.non_cacheable),
      artist: t.artist,
      track: t.track,
      album: t.album,
      channel: t.channel,
      uploader: t.uploader,
    };
  }

  addToQueue(t: Downloaded): void {
    const entry = TrackQueue.entry(t);
    this.queue.push(entry);
    log.info(`Added to queue: ${entry.title}${entry.duration != null ? ` (duration: ${entry.duration.toFixed(2)}s)` : ""}`);
  }

  /** A track that waited unloaded has been loaded: the same object, so it keeps its place and identity. */
  static fill(track: Track, loaded: Downloaded): void {
    delete track.unloaded;
    delete track.batch;
    delete track.shown;
    Object.assign(track, TrackQueue.entry(loaded));
  }

  getNext(): Track | null {
    this.current = this.queue.shift() ?? null;
    return this.current;
  }

  getCurrentOrNext(): Track | null {
    if (this.loopMode && this.current) return this.current;
    return this.getNext();
  }

  clearQueue(): void {
    this.queue.length = 0;
    log.info("Queue cleared");
  }

  hasSource(url: string | null | undefined): boolean {
    if (!url) return false;
    return this.current?.source_url === url || this.queue.some((t) => t.source_url === url);
  }

  toggleLoop(): boolean {
    this.loopMode = !this.loopMode;
    if (this.loopMode) this.loopQueue = false;
    return this.loopMode;
  }
}
