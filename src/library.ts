// The music folder ([library] music_dir): an index of the audio files in it, search and folder listing,
// and their covers. The folder is only ever read. A file is addressed by its index entry only, never by a
// path somebody typed, and has to stay inside the folder after all symlinks are resolved. Tracks of it
// have `source_url` = `local:<relative path>`; they never touch the audio cache.
import { spawn } from "node:child_process";
import { constants, readFileSync, type Dirent } from "node:fs";
import { access, readFile, readdir, realpath, stat } from "node:fs/promises";
import { basename, dirname, extname, join, sep } from "node:path";
import { settledWithin } from "./aio.ts";
import { runCommand, type Downloaded, type Result } from "./audio_queue.ts";
import { writePrivateJson } from "./config.ts";
import { makeCover, type Cover, type CoverSize } from "./cover.ts";
import { errText, makeLogger } from "./log.ts";
import { isDict } from "./pycompat.ts";

const log = makeLogger("library");

export const tunables = {
  rescanMs: 30_000, // a command asks again after this long: the folder is read again
  settleMs: 5000, // changed this recently: probably still being copied
  waitMs: 5000, // how long a command waits for a scan before it answers with what is there
  probeTimeoutMs: 10_000,
};

const AUDIO_EXTENSIONS = new Set(["mp3", "flac", "ogg", "opus", "m4a", "aac", "wav", "wma", "aiff", "alac", "mka"].map((e) => `.${e}`));
// ffmpeg's demuxers for those: a file that is really a playlist of some kind can't make it open anything.
const DEMUXERS = "mp3,flac,ogg,mov,aac,wav,asf,aiff,matroska";
const PROBES = 2;
const MAX_IMAGE_BYTES = 20 * 1024 * 1024;
const COVER_NAMES = ["cover", "folder", "front", "album"];
const COVER_EXTENSIONS = [".jpg", ".jpeg", ".png", ".webp"];

/** Where files uploaded through the web page are in the index: a second folder beside the music folder. It
 *  is shown under a translated name. */
export const UPLOADS = "@uploads";
const UPLOADS_PATH = /^@uploads(?=\/|$)/;
export const folderLabel = (path: string, uploads: string): string => path.replace(UPLOADS_PATH, uploads);

export const isAudioName = (name: string): boolean => AUDIO_EXTENSIONS.has(extname(name).toLowerCase());

export const LOCAL = "local:";
export const isLocal = (url: string | null | undefined): boolean => Boolean(url?.startsWith(LOCAL));

export interface LibraryTrack {
  /** relative to the folder, with `/` */
  path: string;
  title: string;
  artist: string;
  album: string;
  track: number | null;
  disc: number | null;
  duration: number | null;
  /** has an embedded picture */
  cover: boolean;
  size: number;
  mtime: number;
}

export interface Hit {
  kind: "folder" | "track";
  /** relative path; "" = the folder itself */
  path: string;
}

/** Names and tags are somebody's text: no line breaks or direction overrides in messages. */
export const cleanText = (text: string): string => text.replace(/[\u0000-\u001f\u007f-\u009f\u2028-\u202e\u2066-\u2069]+/g, " ").trim();

/** For searching: no case, no accents. */
export const fold = (text: string): string => text.normalize("NFKD").replace(/\p{M}+/gu, "").toLowerCase();

const natural = new Intl.Collator("en", { numeric: true, sensitivity: "base" }).compare;
const parent = (path: string): string => (path.includes("/") ? path.slice(0, path.lastIndexOf("/")) : "");
const isInside = (path: string, root: string): boolean => path === root || path.startsWith(root.endsWith(sep) ? root : root + sep);

/** Album order: folder by folder, in each by disc, track number and file name. */
function albumOrder(a: LibraryTrack, b: LibraryTrack): number {
  return natural(parent(a.path), parent(b.path)) || (a.disc ?? 1) - (b.disc ?? 1) ||
    (a.track ?? Infinity) - (b.track ?? Infinity) || natural(a.path, b.path) || 0;
}

/** The file name without extension and leading track number. */
export function titleFromName(path: string): string {
  const name = basename(path, extname(path));
  return cleanText(name.replace(/^(?:\d{2,3}(?:\s*[-._)]\s*|\s+)|\d\s*[-._)]\s+)(?=.)/, "")) || cleanText(name);
}

/** What ffprobe says about a file; null if it has no audio. */
export function trackFromProbe(data: unknown, path: string): Omit<LibraryTrack, "size" | "mtime"> | null {
  if (!isDict(data)) return null;
  const streams = (Array.isArray(data["streams"]) ? data["streams"] : []).filter(isDict);
  const audio = streams.find((s) => s["codec_type"] === "audio");
  if (!audio) return null;
  const format = isDict(data["format"]) ? data["format"] : {};
  // Ogg keeps its tags on the stream, the others on the file; key case varies.
  const tags = new Map<string, string>();
  for (const source of [audio["tags"], format["tags"]]) {
    for (const [k, v] of Object.entries(isDict(source) ? source : {})) tags.set(k.toLowerCase(), cleanText(String(v)));
  }
  const tag = (...names: string[]): string => names.map((n) => tags.get(n) ?? "").find(Boolean) ?? "";
  const number = (value: string): number | null => (/^\d+/.test(value) ? Number.parseInt(value, 10) : null);
  const duration = Number(format["duration"]);
  return {
    path,
    title: tag("title") || titleFromName(path),
    artist: tag("artist"),
    album: tag("album"),
    track: number(tag("track", "tracknumber")),
    disc: number(tag("disc", "discnumber")),
    duration: duration > 0 ? duration : null,
    cover: streams.some((s) => isDict(s["disposition"]) && s["disposition"]["attached_pic"] === 1),
  };
}

/** ffprobe read the file and can't use it (not: ffprobe is missing, or took too long). */
class Unusable extends Error {}

const isTrackEntry = (v: unknown): v is LibraryTrack =>
  isDict(v) && ["path", "title", "artist", "album"].every((k) => typeof v[k] === "string") && typeof v["size"] === "number" &&
  typeof v["mtime"] === "number";

interface Found {
  path: string;
  file: string;
  size: number;
  mtime: number;
}

export class MusicLibrary {
  readonly dir: string;
  private readonly indexFile: string;
  private tracks = new Map<string, LibraryTrack>();
  /** files ffprobe can't read, by path: "size:mtime" (tried again once they change) */
  private broken = new Map<string, string>();
  private folded = new Map<LibraryTrack, string>();
  private sortedCache: LibraryTrack[] | null = null;
  private scanning: Promise<void> | null = null;
  private scannedAt = -Infinity;
  private saidEmpty = false;
  private readonly reported = new Set<string>();
  private readonly closing = new AbortController();

  /** `forbidden`: folders the bot writes to; the music folder may not overlap them. */
  private readonly forbidden: string[];

  private readonly enabled: boolean;

  /** the uploads folder; it lies in the bot's data, which the music folder may not */
  readonly uploadsDir: string | null;

  constructor(dir: string, indexFile: string, forbidden: string[] = [], enabled = true, uploadsDir: string | null = null) {
    this.uploadsDir = uploadsDir;
    this.enabled = enabled;
    this.dir = dir;
    this.indexFile = indexFile;
    this.forbidden = forbidden;
    this.load();
  }

  close(): void {
    this.closing.abort();
  }

  get size(): number {
    return this.tracks.size;
  }

  get(path: string): LibraryTrack | undefined {
    return this.tracks.get(path);
  }

  /** Read the folder again if the last time is long enough ago. Waits for it up to `waitMs`; false: it is
   *  still being read, the index has what is known so far. */
  async refresh(waitMs = tunables.waitMs): Promise<boolean> {
    if (!this.scanning && !this.closing.signal.aborted && performance.now() - this.scannedAt >= tunables.rescanMs) {
      this.scanning = this.scan()
        .catch((e) => { if (!this.closing.signal.aborted) log.warn(`Reading the music folder failed: ${errText(e)}`); })
        .finally(() => {
          this.scanning = null;
          this.scannedAt = performance.now();
        });
    }
    return this.scanning ? settledWithin(this.scanning, waitMs) : true;
  }

  private load(): void {
    try {
      const data: unknown = JSON.parse(readFileSync(this.indexFile, "utf8"));
      if (!isDict(data) || data["dir"] !== this.dir || !Array.isArray(data["tracks"])) return;
      for (const t of data["tracks"].filter(isTrackEntry)) this.tracks.set(t.path, t);
      if (isDict(data["broken"])) this.broken = new Map(Object.entries(data["broken"]).map(([k, v]) => [k, String(v)]));
    } catch { /* none yet, or unreadable: the next scan makes it again */ }
  }

  private save(): void {
    try {
      writePrivateJson(this.indexFile, { version: 1, dir: this.dir, tracks: [...this.tracks.values()], broken: Object.fromEntries(this.broken) });
    } catch (e) {
      log.warn(`Could not write ${this.indexFile}: ${errText(e)}`);
    }
  }

  private changed(): void {
    this.sortedCache = null;
  }

  private once(key: string, message: string): void {
    if (this.reported.has(key)) return;
    this.reported.add(key);
    log.warn(message);
  }

  /** The real folder, or null (missing, or overlapping one the bot writes to). */
  private async root(): Promise<string | null> {
    let root: string;
    try {
      root = await realpath(this.dir);
    } catch {
      return null;
    }
    for (const folder of this.forbidden) {
      const other = await realpath(folder).catch(() => folder);
      if (isInside(root, other) || isInside(other, root)) {
        this.once("overlap", `The music folder ${this.dir} overlaps ${folder}, which the bot writes to: not used`);
        return null;
      }
    }
    return root;
  }

  private async uploadsRoot(): Promise<string | null> {
    return this.uploadsDir === null ? null : realpath(this.uploadsDir).catch(() => null);
  }

  /** The folder an index path is in, and the path inside it. */
  private async locate(path: string): Promise<{ root: string; inside: string } | null> {
    const uploaded = UPLOADS_PATH.test(path);
    const root = await (uploaded ? this.uploadsRoot() : this.root());
    return root === null ? null : { root, inside: uploaded ? path.replace(/^@uploads\/?/, "") : path };
  }

  private async walk(root: string, prefix = ""): Promise<Found[]> {
    const found: Found[] = [];
    const seen = new Set<string>();
    // Linked folders after the real ones, so that a link doesn't take a folder's place.
    const folders: [string, string][] = [[prefix, root]];
    const links: [string, string][] = [];
    while (folders.length || links.length) {
      const [path, real] = (folders.pop() ?? links.shift())!;
      this.closing.signal.throwIfAborted();
      if (seen.has(real)) continue;
      seen.add(real);
      let entries: Dirent[];
      try {
        entries = await readdir(real, { withFileTypes: true });
      } catch (e) {
        this.once(`dir:${path}`, `Can't read ${join(this.dir, path)}: ${errText(e)}`);
        continue;
      }
      for (const entry of entries) {
        // (the name of the uploads folder is taken)
        if (entry.name.startsWith(".") || (!path && entry.name === UPLOADS)) continue;
        const name = path ? `${path}/${entry.name}` : entry.name;
        let file = join(real, entry.name);
        try {
          if (entry.isSymbolicLink()) {
            file = await realpath(file);
            if (!isInside(file, root)) continue;
          }
          const info = await stat(file);
          if (info.isDirectory()) (entry.isSymbolicLink() ? links : folders).push([name, file]);
          else if (info.isFile() && AUDIO_EXTENSIONS.has(extname(entry.name).toLowerCase())) {
            found.push({ path: name, file, size: info.size, mtime: info.mtimeMs });
          }
        } catch { /* gone, or a dangling link */ }
      }
    }
    return found;
  }

  private async probe(file: string): Promise<unknown> {
    const r = await runCommand([
      "ffprobe", "-v", "error", "-protocol_whitelist", "file", "-format_whitelist", DEMUXERS, "-print_format", "json",
      "-show_entries", "format=duration:format_tags:stream=codec_type:stream_tags:stream_disposition=attached_pic",
      "-i", `file:${file}`,
    ], this.closing.signal, tunables.probeTimeoutMs);
    if (r.code !== 0) throw new Unusable(r.stderr.trim() || `ffprobe exited ${r.code}`);
    return JSON.parse(r.stdout) as unknown;
  }

  private async scan(): Promise<void> {
    const root = await this.root();
    const found = root === null ? [] : await this.walk(root);
    const uploads = await this.uploadsRoot();
    if (uploads !== null) found.push(...await this.walk(uploads, UPLOADS));
    const known = new Map(this.tracks);
    const next = new Map<string, LibraryTrack>();
    const broken = new Map<string, string>();
    const todo: Found[] = [];
    for (const f of found) {
      const old = known.get(f.path);
      const state = `${f.size}:${f.mtime}`;
      if (old && old.size === f.size && old.mtime === f.mtime) next.set(f.path, old);
      else if (this.broken.get(f.path) === state) broken.set(f.path, state);
      else if (Math.abs(Date.now() - f.mtime) >= tunables.settleMs) todo.push(f);
    }
    let dirty = next.size !== this.tracks.size || broken.size !== this.broken.size;
    this.tracks = next;
    this.broken = broken;
    this.changed();

    let at = 0;
    const work = async (): Promise<void> => {
      while (at < todo.length) {
        const f = todo[at++]!;
        this.closing.signal.throwIfAborted();
        try {
          await access(f.file, constants.R_OK);
        } catch (e) {
          this.once(`read:${f.path}`, `Can't read ${join(this.dir, f.path)}: ${errText(e)}`);
          continue;
        }
        try {
          const track = trackFromProbe(await this.probe(f.file), f.path);
          if (!track) throw new Unusable("no audio in it");
          this.tracks.set(f.path, { ...track, size: f.size, mtime: f.mtime });
          this.changed();
          dirty = true;
        } catch (e) {
          this.closing.signal.throwIfAborted();
          // Anything else (a slow disk, no ffprobe) is tried again next time.
          if (e instanceof Unusable) {
            this.broken.set(f.path, `${f.size}:${f.mtime}`);
            dirty = true;
          }
          this.once(`probe:${f.path}`, `Left out of the music library: ${join(this.dir, f.path)}: ${errText(e).split("\n")[0]}`);
        }
      }
    };
    await Promise.all(Array.from({ length: PROBES }, work));
    if (dirty) this.save();
    if (!this.tracks.size && !todo.length) {
      if (!this.saidEmpty) log.info(`No music in ${this.dir}`);
      this.saidEmpty = true;
    } else this.saidEmpty = false;
  }

  // ── uploads ───────────────────────────────────────────────────────────────

  /** Is this file audio the bot can play? What ffprobe says about it, or null. */
  async inspect(file: string): Promise<Omit<LibraryTrack, "path" | "size" | "mtime"> | null> {
    try {
      const track = trackFromProbe(await this.probe(file), file);
      if (!track) return null;
      const { path: _path, ...rest } = track;
      return rest;
    } catch (e) {
      if (e instanceof Unusable) return null;
      throw e;
    }
  }

  /** A file just put into the uploads folder is there at once, without waiting for a scan. */
  async addUpload(name: string, info: Omit<LibraryTrack, "path" | "size" | "mtime">): Promise<string> {
    await this.scanning;
    const path = `${UPLOADS}/${name}`;
    const file = await this.file(path);
    if (!file) throw new Error("the uploaded file is gone");
    const { size, mtimeMs } = await stat(file);
    // Without tags the title is the file's name, not what it was called while it came in.
    this.tracks.set(path, { ...info, title: info.title, path, size, mtime: mtimeMs });
    this.changed();
    this.save();
    return path;
  }

  // ── looking things up ─────────────────────────────────────────────────────

  private sorted(): LibraryTrack[] {
    return (this.sortedCache ??= [...this.tracks.values()].sort(albumOrder));
  }

  private haystack(t: LibraryTrack): string {
    let text = this.folded.get(t);
    if (text === undefined) this.folded.set(t, (text = fold([t.artist, t.title, t.album, folderLabel(t.path, "uploads загруженное")].join("\n"))));
    return text;
  }

  private folderPaths(): string[] {
    const folders = new Set<string>();
    for (const t of this.tracks.keys()) {
      for (let f = parent(t); f && !folders.has(f); f = parent(f)) folders.add(f);
    }
    return [...folders].sort(natural);
  }

  /** Folders whose path has every word and whose own name has at least one. */
  findFolders(query: string): string[] {
    const words = fold(query).split(/\s+/).filter(Boolean);
    if (!words.length) return [];
    return this.folderPaths().filter((path) => {
      const shown = folderLabel(path, "uploads загруженное");
      const whole = fold(shown), name = fold(basename(shown));
      return words.every((w) => whole.includes(w)) && words.some((w) => name.includes(w));
    }).sort((a, b) => a.split("/").length - b.split("/").length || natural(a, b));
  }

  /** Folders first, then tracks (those with the words in the title before the others). */
  search(query: string, limit: number): Hit[] {
    const words = fold(query).split(/\s+/).filter(Boolean);
    if (!words.length) return [];
    const hits: Hit[] = this.findFolders(query).slice(0, limit).map((path) => ({ kind: "folder", path }));
    const byTitle: Hit[] = [], other: Hit[] = [];
    for (const t of this.sorted()) {
      const text = this.haystack(t);
      if (!words.every((w) => text.includes(w))) continue;
      const title = fold(t.title);
      (words.every((w) => title.includes(w)) ? byTitle : other).push({ kind: "track", path: t.path });
    }
    return [...hits, ...byTitle, ...other].slice(0, limit);
  }

  /** The folders and tracks directly in `folder` ("" = the top). */
  list(folder: string): { folders: { path: string; count: number }[]; tracks: LibraryTrack[] } {
    const counts = new Map<string, number>();
    const tracks: LibraryTrack[] = [];
    const prefix = folder ? `${folder}/` : "";
    for (const t of this.sorted()) {
      if (!t.path.startsWith(prefix)) continue;
      const rest = t.path.slice(prefix.length);
      const slash = rest.indexOf("/");
      if (slash < 0) tracks.push(t);
      else {
        const sub = prefix + rest.slice(0, slash);
        counts.set(sub, (counts.get(sub) ?? 0) + 1);
      }
    }
    return { folders: [...counts].map(([path, count]) => ({ path, count })).sort((a, b) => natural(a.path, b.path)), tracks };
  }

  /** Every track in `folder` and below, in album order. */
  folderTracks(folder: string): LibraryTrack[] {
    return this.sorted().filter((t) => !folder || t.path.startsWith(`${folder}/`));
  }

  // ── playing ───────────────────────────────────────────────────────────────

  /** The real file of an index entry, if it is still there and still inside the folder. */
  private async file(path: string): Promise<string | null> {
    const where = await this.locate(path);
    if (where === null) return null;
    const { root, inside } = where;
    try {
      const file = await realpath(join(root, inside));
      if (!isInside(file, root) || !(await stat(file)).isFile()) return null;
      await access(file, constants.R_OK);
      return file;
    } catch {
      return null;
    }
  }

  private async folderImage(path: string): Promise<string | null> {
    const where = await this.locate(path);
    if (where === null) return null;
    const { root } = where, folder = parent(where.inside);
    try {
      const names = await readdir(join(root, folder));
      for (const wanted of COVER_NAMES) {
        const name = names.find((n) => {
          const ext = extname(n).toLowerCase();
          return COVER_EXTENSIONS.includes(ext) && n.slice(0, -ext.length).toLowerCase() === wanted;
        });
        if (!name) continue;
        const file = await realpath(join(root, folder, name));
        if (isInside(file, root) && (await stat(file)).isFile()) return file;
      }
    } catch { /* none */ }
    return null;
  }

  /** A `local:` source as a track that can be queued, like a finished download. */
  async source(url: string): Promise<Result<Downloaded>> {
    const path = url.slice(LOCAL.length);
    if (!this.enabled) return [false, "The music folder is switched off"];
    // Not there yet right after a start: read the folder first.
    if (!this.tracks.has(path)) await this.refresh();
    const t = this.tracks.get(path);
    const file = t && (await this.file(path));
    if (!t || !file) return [false, "The file is gone"];
    const hasCover = t.cover || (await this.folderImage(path)) !== null;
    return [true, {
      file, title: t.title, duration: t.duration, source_url: url, non_cacheable: false,
      artist: t.artist, track: t.title, album: t.album, channel: "", ...(hasCover ? { thumbnail: url } : {}),
    }];
  }

  /** The embedded picture, else cover/folder/front/album.jpg… beside the file. */
  async cover(url: string, size: CoverSize, timeoutMs: number): Promise<Cover> {
    const signal = AbortSignal.timeout(timeoutMs);
    const path = url.slice(LOCAL.length);
    const t = this.tracks.get(path);
    const file = t && (await this.file(path));
    if (!t || !file) throw new Error("The file is gone");
    if (t.cover) {
      try {
        return await makeCover(await embeddedImage(file, signal), size, signal);
      } catch (e) {
        signal.throwIfAborted();
        log.debug(`Embedded picture of ${path}: ${errText(e)}`);
      }
    }
    const image = await this.folderImage(path);
    if (!image) throw new Error("no picture");
    if ((await stat(image)).size > MAX_IMAGE_BYTES) throw new Error(`${join(dirname(path), basename(image))} is too big`);
    return makeCover(await readFile(image, { signal }), size, signal);
  }
}

function embeddedImage(file: string, signal: AbortSignal): Promise<Buffer> {
  const child = spawn("ffmpeg", [
    "-hide_banner", "-loglevel", "error", "-protocol_whitelist", "file,pipe", "-format_whitelist", DEMUXERS, "-i", `file:${file}`,
    "-map", "0:v:0", "-frames:v", "1", "-c:v", "copy", "-f", "image2pipe", "pipe:1",
  ], { stdio: ["ignore", "pipe", "ignore"], signal, killSignal: "SIGKILL" });
  const out: Buffer[] = [];
  let size = 0;
  child.stdout.on("data", (d: Buffer) => {
    if ((size += d.length) > MAX_IMAGE_BYTES) child.kill("SIGKILL");
    else out.push(d);
  });
  return new Promise((resolve, reject) => {
    child.on("error", reject);
    child.on("close", (code) => (code === 0 && out.length ? resolve(Buffer.concat(out)) : reject(new Error(`ffmpeg exit ${code}`))));
  });
}
