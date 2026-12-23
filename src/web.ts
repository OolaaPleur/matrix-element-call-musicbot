// The web player: a small HTTP server with the page (web/), a JSON API and a stream of state changes.
// Off by default. A request acts on one call room only, the one its token was made for (web_auth.ts);
// what it does goes through actions.ts like the chat commands.
import { createHmac, randomBytes } from "node:crypto";
import { createWriteStream, readFileSync, readdirSync, rmSync } from "node:fs";
import { link, mkdir, readdir, rm, stat } from "node:fs/promises";
import { createServer, type IncomingMessage, type Server, type ServerResponse } from "node:http";
import { isIP } from "node:net";
import { extname, join } from "node:path";
import type { Failure, Played } from "./actions.ts";
import type { IntegratedBot } from "./bot.ts";
import { ROOT } from "./config.ts";
import { fetchCover, type CoverSize } from "./cover.ts";
import { LOCAL, cleanText, folderLabel, isAudioName, isLocal, titleFromName, type LibraryTrack } from "./library.ts";
import { errText, makeLogger } from "./log.ts";
import { isPublicAddress } from "./netguard.ts";
import { isDict } from "./pycompat.ts";
import type { RoomPlayer } from "./room_player.ts";
import { displayTitle, type Track } from "./track_meta.ts";
import { WebLinks, type Who } from "./web_auth.ts";

const log = makeLogger("web");

export const tunables = {
  /** how often open streams are checked for changes the bot didn't announce */
  tickMs: 1000,
  keepAliveMs: 20_000,
  maxStreams: 50,
  maxStreamsPerLink: 10,
  wrongTokens: 20,
  wrongTokenWindowMs: 10 * 60_000,
  bodyTimeoutMs: 10_000,
};

const MAX_BODY = 64 * 1024;
const MAX_ACTIONS_PER_LINK = 8;
const MAX_CONNECTIONS = 200;
const HISTORY_SHOWN = 20;
const SEARCH_RESULTS = 12;
const LIBRARY_HITS = 100;
const COVER_CACHE_BYTES = 32 * 1024 * 1024;
const COVER_SOURCES = 4000;
const COVER_FETCHES = 4;
const COVER_TIMEOUT_MS = 10_000;

const MB = 1024 * 1024;
const UPLOADS_PER_LINK = 2;
const NAME_CHARS = 120;
/** what the file systems take, with room for " (2)" */
const NAME_BYTES = 240;
const INCOMING = ".incoming-";

/** A file name from a visitor as a safe one: no path, no control characters, no leading dot; null if it
 *  is not the name of an audio file. */
export function uploadName(given: string): string | null {
  let name = cleanText(given.split(/[/\\]/).at(-1)!.normalize("NFC")).replace(/^[.\s]+/, "");
  const ext = extname(name);
  if (!isAudioName(name) || name.length <= ext.length) return null;
  const stem = [...name.slice(0, -ext.length)];
  while (stem.length && (stem.length + ext.length > NAME_CHARS || Buffer.byteLength(stem.join("") + ext) > NAME_BYTES)) stem.pop();
  name = stem.join("").trimEnd() + ext;
  return name.length > ext.length ? name : null;
}

const CSP = "default-src 'none'; script-src 'self'; style-src 'self'; img-src 'self' blob:; connect-src 'self'; " +
  "base-uri 'none'; form-action 'none'; frame-ancestors 'none'";

const STATIC: Record<string, [file: string, type: string]> = {
  "/": ["index.html", "text/html; charset=utf-8"],
  "/app.css": ["app.css", "text/css; charset=utf-8"],
  "/app.js": ["app.js", "text/javascript; charset=utf-8"],
  "/icon.svg": ["icon.svg", "image/svg+xml"],
};

/** An answer other than the usual one; `key`: what the page is told, translated. */
class Refused extends Error {
  readonly status: number;
  readonly key: string;
  readonly values: Record<string, unknown>;

  constructor(status: number, key: string, values: Record<string, unknown> = {}) {
    super(key);
    this.status = status;
    this.key = key;
    this.values = values;
  }
}

interface Stream {
  res: ServerResponse;
  who: Who;
  /** what was sent last: the state without the running position, and where that started */
  rest: string;
  anchor: number;
  pingedAt: number;
}

interface TrackView {
  id: string;
  title: string;
  artist: string;
  album: string;
  duration: number | null;
  cover: string | null;
  radio: boolean;
  local: boolean;
  /** waits to be loaded */
  unloaded: boolean;
}

type When = "now" | "next" | "end";

/** A picture for a `<img>` of something that is only a YouTube link so far. */
function youtubeThumbnail(url: string | null | undefined): string | undefined {
  const id = /^https:\/\/(?:(?:www|music|m)\.)?(?:youtube\.com\/watch\?(?:[^#]*&)?v=|youtu\.be\/)([A-Za-z0-9_-]{11})/.exec(url ?? "")?.[1];
  return id ? `https://i.ytimg.com/vi/${id}/mqdefault.jpg` : undefined;
}

/** Chat messages as the page shows them: no leading emoji, no backticks. */
const plain = (text: string): string => text.replace(/^[^\p{L}\p{N}`"«(]+/u, "").replaceAll("`", "");

export class WebPlayer {
  private readonly bot: IntegratedBot;
  readonly links: WebLinks;
  private server: Server | null = null;
  private readonly streams = new Set<Stream>();
  private readonly wrong = new Map<string, { count: number; since: number }>();
  private readonly busy = new Map<string, number>();
  private timer: NodeJS.Timeout | null = null;
  private pushScheduled = false;
  private readonly boot = randomBytes(4).toString("hex");
  private readonly ids = new WeakMap<Track, string>();
  private lastId = 0;
  private readonly roomNames = new Map<string, string>();
  private readonly secret = randomBytes(32);
  private readonly coverSources = new Map<string, { room: string; source: string }>();
  private readonly covers = new Map<string, Buffer | null>();
  private coverBytes = 0;
  private readonly coverJobs = new Map<string, Promise<Buffer | null>>();
  private coverRunning = 0;
  private readonly coverQueue: (() => void)[] = [];
  private readonly files = new Map<string, { data: Buffer; type: string }>();
  /** bytes of the uploads that are coming in, and how many per link */
  private incoming = 0;
  private readonly uploading = new Map<string, number>();

  constructor(bot: IntegratedBot) {
    this.bot = bot;
    this.links = new WebLinks(join(bot.dataDir, "web_links.json"), bot.config.WEB.linkHours);
  }

  private get config() {
    return this.bot.config.WEB;
  }

  /** The page is being served, and the bot knows the address to tell people. */
  get available(): boolean {
    return this.server !== null && this.config.publicUrl !== "";
  }

  /** The port actually listened on (for tests, which ask for a free one). */
  get port(): number {
    const address = this.server?.address();
    return address && typeof address === "object" ? address.port : 0;
  }

  // ── starting and stopping ─────────────────────────────────────────────────

  async start(): Promise<void> {
    const c = this.config;
    if (!c.enabled) return;
    if (c.error) {
      log.error(`Web player not started: ${c.error}`);
      return;
    }
    for (const [path, [file, type]] of Object.entries(STATIC)) {
      try {
        this.files.set(path, { data: readFileSync(join(ROOT, "web", file)), type });
      } catch (e) {
        log.error(`Web player: ${errText(e)}`);
      }
    }
    const server = createServer({ headersTimeout: 10_000, requestTimeout: 15 * 60_000, keepAliveTimeout: 5000 },
      (req, res) => void this.handle(req, res));
    server.maxConnections = MAX_CONNECTIONS;
    server.on("clientError", (_e, socket) => socket.destroy());
    const listening = await new Promise<boolean>((resolve) => {
      server.once("error", (e) => {
        log.error(`Web player not started, the bot runs without it: ${errText(e)}`);
        resolve(false);
      });
      server.listen(c.port, c.listen, () => resolve(true));
    });
    if (!listening) return;
    server.on("error", (e) => log.warn(`Web player: ${errText(e)}`));
    this.server = server;
    // Left by a run that ended in the middle of an upload.
    const uploads = this.bot.music.uploadsDir!;
    try {
      for (const name of readdirSync(uploads)) if (name.startsWith(INCOMING)) rmSync(join(uploads, name), { force: true });
    } catch { /* no uploads yet */ }
    this.links.load();
    this.takeOverLinks();
    this.timer = setInterval(() => this.tick(), tunables.tickMs);
    this.timer.unref();
    log.info(`Web player on ${c.listen}:${this.port}${c.publicUrl ? `, reached at ${c.publicUrl}` : " (web.public_url is empty: no links are given out)"}`);
  }

  /** Links of the last run: the bot may be out of those calls now. */
  private takeOverLinks(): void {
    const minutes = this.bot.config.RESUME_WHEN_BACK_MINUTES;
    for (const roomId of this.links.rooms()) {
      const player = this.bot.players.get(roomId);
      if (player?.wantsCall || minutes <= 0) continue;
      if (player?.parked && !this.bot.awaiting(player)) this.links.revoke(roomId);
      else this.links.away(roomId, (player?.parked?.leftAt ?? Date.now()) + minutes * 60_000);
    }
  }

  stop(): void {
    if (this.timer) clearInterval(this.timer);
    this.timer = null;
    for (const stream of this.streams) stream.res.end();
    this.streams.clear();
    this.server?.close();
    this.server?.closeAllConnections();
    this.server = null;
  }

  // ── what the bot tells us ─────────────────────────────────────────────────

  /** The bot is in the call of `roomId`: a room without a living link gets one, posted after whatever
   *  the joining was for has started. */
  joined(roomId: string): void {
    if (!this.available) return;
    this.links.back(roomId);
    if (!this.config.announceLink || this.links.has(roomId)) return;
    const token = this.links.create(roomId);
    this.bot.trackTask((async () => {
      const player = this.bot.playerOf(roomId);
      // The `play` that made the bot join holds these until its track is on.
      await player.playRequestLock.run(() => {});
      await player.playbackLock.run(() => {});
      await this.bot.panels.sent(roomId);
      // Gone again in the meantime, or replaced by `web new`.
      if (this.links.current(roomId) === token) this.post(roomId, roomId, token);
    })());
  }

  private post(to: string, roomId: string, token: string): void {
    this.bot.sendMessage(to, this.bot.t(roomId, "web_link", { url: `${this.config.publicUrl}/#${token}` }));
  }

  /** The bot left the empty call and waits until `deadline` (null: it doesn't come back). */
  leftEmpty(roomId: string, deadline: number | null): void {
    if (!this.server) return;
    if (deadline === null) this.end(roomId);
    else this.links.away(roomId, deadline);
  }

  /** A person sent the bot away, or the bot is no longer in the room: the links are over. */
  end(roomId: string): void {
    if (!this.server) return;
    this.links.revoke(roomId);
    this.closeDead();
  }

  /** `web` and `web new`, typed in `room` about the call of `roomId`. */
  command(room: string, roomId: string, args: string): void {
    const reply = (key: string): void => this.bot.sendMessage(room, this.bot.t(room, key, { prefix: this.bot.prefix }));
    if (!this.available) return reply("web_off");
    const fresh = args.trim().toLowerCase() === "new";
    if (args.trim() && !fresh) return reply("usage_web");
    const player = this.bot.players.get(roomId);
    const here = Boolean(player && (player.wantsCall || this.bot.awaiting(player)));
    if (fresh) {
      this.links.revoke(roomId);
      this.closeDead();
    }
    let token = this.links.current(roomId);
    if (!token) {
      if (!here) return reply(fresh ? "web_link_revoked" : "web_link_with_call");
      token = this.links.create(roomId);
      if (player && !player.wantsCall) this.links.away(roomId, player.parked!.leftAt + this.bot.config.RESUME_WHEN_BACK_MINUTES * 60_000);
    }
    this.post(room, roomId, token);
  }

  /** Something changed: tell the open pages soon (once for several changes). */
  changed(): void {
    if (this.pushScheduled || !this.streams.size) return;
    this.pushScheduled = true;
    setImmediate(() => {
      this.pushScheduled = false;
      this.push();
    });
  }

  // ── the stream ────────────────────────────────────────────────────────────

  private tick(): void {
    this.links.sweep();
    this.closeDead();
    this.push();
  }

  private closeDead(): void {
    for (const stream of this.streams) {
      if (this.links.valid(stream.who.hash)) continue;
      this.streams.delete(stream);
      stream.res.end("event: gone\ndata: {}\n\n");
    }
  }

  private push(): void {
    const states = new Map<string, ReturnType<WebPlayer["state"]>>();
    for (const stream of this.streams) {
      const roomId = stream.who.roomId;
      let state = states.get(roomId);
      if (!state) states.set(roomId, (state = this.state(roomId)));
      this.send(stream, state);
    }
  }

  private send(stream: Stream, state: ReturnType<WebPlayer["state"]>): void {
    const { position, at, ...others } = state;
    const rest = JSON.stringify(others);
    // Where the position counts from: stays put while a track just plays.
    const anchor = state.playing ? at / 1000 - position : position;
    if (rest !== stream.rest || Math.abs(anchor - stream.anchor) > 1.5) {
      stream.rest = rest;
      stream.anchor = anchor;
      stream.res.write(`event: state\ndata: ${JSON.stringify(state)}\n\n`);
    } else if (Date.now() - stream.pingedAt < tunables.keepAliveMs) return;
    else stream.res.write(": still here\n\n");
    stream.pingedAt = Date.now();
    // Nobody reads it.
    if (stream.res.writableLength > 1024 * 1024) {
      this.streams.delete(stream);
      stream.res.destroy();
    }
  }

  private openStream(res: ServerResponse, who: Who): void {
    const ofLink = [...this.streams].filter((s) => s.who.hash === who.hash).length;
    if (this.streams.size >= tunables.maxStreams || ofLink >= tunables.maxStreamsPerLink) throw new Refused(429, "web_err_busy");
    res.writeHead(200, { "Content-Type": "text/event-stream; charset=utf-8", "X-Accel-Buffering": "no" });
    const stream: Stream = { res, who, rest: "", anchor: 0, pingedAt: Date.now() };
    this.streams.add(stream);
    res.on("close", () => this.streams.delete(stream));
    this.send(stream, this.state(who.roomId));
  }

  // ── the state ─────────────────────────────────────────────────────────────

  private id(track: Track): string {
    let id = this.ids.get(track);
    if (!id) this.ids.set(track, (id = `${this.boot}-${++this.lastId}`));
    return id;
  }

  private coverId(roomId: string, source: string | undefined): string | null {
    if (!source) return null;
    const id = createHmac("sha256", this.secret).update(`${roomId}\n${source}`).digest("base64url").slice(0, 32);
    this.coverSources.delete(id);
    this.coverSources.set(id, { room: roomId, source });
    if (this.coverSources.size > COVER_SOURCES) this.coverSources.delete(this.coverSources.keys().next().value!);
    return id;
  }

  private view(roomId: string, track: Track): TrackView {
    const local = isLocal(track.source_url);
    // Tags when there are both; else the site's title and whoever uploaded it.
    const tagged = Boolean(track.artist && track.track);
    return {
      id: this.id(track),
      title: cleanText(String(track.shown || (tagged ? track.track : track.title) || displayTitle(track) || track.source_url || "")),
      artist: cleanText(String(track.artist || (track.title === track.source_url ? "" : track.channel || track.uploader) || "")),
      album: cleanText(String(track.album || "")),
      duration: track.duration ?? null,
      // A file that waits to be loaded is asked for its picture by its name already.
      cover: this.coverId(roomId, track.thumbnail ?? (local ? (track.unloaded ? track.source_url! : undefined) : youtubeThumbnail(track.source_url))),
      radio: Boolean(track.radio),
      local,
      unloaded: Boolean(track.unloaded),
    };
  }

  private label(roomId: string, path: string): string {
    return folderLabel(path, this.bot.t(roomId, "uploads_folder"));
  }

  private localView(roomId: string, t: LibraryTrack) {
    return {
      path: t.path, title: t.title, artist: t.artist, album: t.album, duration: t.duration,
      // The picture may be a file beside it: asked for, and 404 if there is none.
      cover: this.coverId(roomId, LOCAL + t.path),
    };
  }

  private state(roomId: string) {
    const bot = this.bot;
    const player: RoomPlayer | undefined = bot.players.get(roomId);
    const current = player?.tracks.current ?? null;
    const queue = player?.tracks.queue ?? [];
    const paused = Boolean(player && player.pausedAt !== null);
    const inCall = Boolean(player?.inCall);
    const playing = Boolean(current && inCall && !paused && player!.currentTrackStartedAt !== null);
    return {
      room: this.roomNames.get(roomId) ?? "",
      lang: bot.roomLanguage(roomId),
      inCall,
      /** waits outside the empty call */
      away: Boolean(player && !player.wantsCall && bot.awaiting(player)),
      listeners: bot.getCallParticipants(roomId).length,
      loading: Boolean(player && (player.playRequestLock.locked || (player.wantsCall && !inCall) || (!current && queue[0]?.unloaded))),
      track: current ? this.view(roomId, current) : null,
      position: current && player ? Math.round(player.position() * 10) / 10 : 0,
      at: Date.now(),
      playing,
      paused,
      volume: player?.volumePercent ?? bot.roomAudio.get(roomId)?.volumePercent ?? bot.config.VOLUME_PERCENT,
      loop: player?.tracks.loopQueue ? "queue" : player?.tracks.loopMode ? "track" : "off",
      queue: queue.map((t) => this.view(roomId, t)),
      history: (bot.played.get(roomId) ?? []).slice(-HISTORY_SHOWN).reverse().map((t) => this.view(roomId, t)),
      uploads: this.uploadsOn,
      uploadMaxMb: this.config.uploadMaxMb,
      library: bot.config.LIBRARY_ENABLED,
    };
  }

  private get uploadsOn(): boolean {
    return this.config.uploads && this.bot.config.LIBRARY_ENABLED;
  }

  private async refreshRoomName(roomId: string): Promise<void> {
    try {
      const name = await this.bot.matrix.roomName(roomId);
      this.roomNames.set(roomId, name === roomId ? "" : cleanText(name));
    } catch (e) {
      log.debug(`room name of ${roomId}: ${errText(e)}`);
    }
  }

  // ── requests ──────────────────────────────────────────────────────────────

  private address(req: IncomingMessage): string {
    const bare = (a: string): string => a.replace(/^::ffff:/i, "");
    const peer = bare(req.socket.remoteAddress ?? "");
    // Behind a proxy of ours; what a client put in front of the last entry is its own claim.
    if (!isPublicAddress(peer)) {
      const forwarded = bare(String(req.headers["x-forwarded-for"] ?? "").split(",").at(-1)!.trim());
      if (isIP(forwarded)) return forwarded;
    }
    return peer;
  }

  private who(req: IncomingMessage): Who {
    // A right token always gets in: behind a proxy everybody may have the same address.
    const who = this.links.authorize(req);
    if (who) return who;
    const address = this.address(req);
    const seen = this.wrong.get(address);
    if (seen && Date.now() - seen.since > tunables.wrongTokenWindowMs) this.wrong.delete(address);
    else if (seen && seen.count >= tunables.wrongTokens) throw new Refused(429, "web_err_busy");
    if (req.headers.authorization !== undefined) {
      const entry = this.wrong.get(address) ?? { count: 0, since: Date.now() };
      entry.count++;
      this.wrong.set(address, entry);
      if (this.wrong.size > 10_000) this.wrong.delete(this.wrong.keys().next().value!);
    }
    throw new Refused(401, "web_err_link");
  }

  private async handle(req: IncomingMessage, res: ServerResponse): Promise<void> {
    res.setHeader("Content-Security-Policy", CSP);
    res.setHeader("X-Content-Type-Options", "nosniff");
    res.setHeader("Referrer-Policy", "no-referrer");
    res.setHeader("X-Robots-Tag", "noindex");
    res.setHeader("Cache-Control", "no-store");
    res.on("error", () => {});
    let who: Who | null = null;
    try {
      const url = new URL(req.url ?? "/", "http://page.invalid");
      const path = url.pathname;
      const reading = req.method === "GET" || req.method === "HEAD";
      const file = this.files.get(path);
      if (file && reading) {
        res.setHeader("Cache-Control", "no-cache");
        res.writeHead(200, { "Content-Type": file.type, "Content-Length": file.data.length });
        res.end(file.data);
        return;
      }
      if (path === "/strings.json" && reading) return this.json(res, 200, this.strings());
      if (!path.startsWith("/api/") && !path.startsWith("/cover/")) throw new Refused(404, "web_err_unknown");
      who = this.who(req);
      if (reading && path.startsWith("/cover/")) return await this.serveCover(res, who, path.slice("/cover/".length), url.searchParams.has("large"));
      if (reading && path === "/api/state") {
        await this.refreshRoomName(who.roomId);
        return this.json(res, 200, this.state(who.roomId));
      }
      if (reading && path === "/api/events") {
        await this.refreshRoomName(who.roomId);
        return this.openStream(res, who);
      }
      if (reading && path === "/api/library") return await this.json(res, 200, await this.folder(who.roomId, url.searchParams.get("folder") ?? ""));
      if (reading && path === "/api/library/search") return await this.json(res, 200, await this.findLocal(who.roomId, url.searchParams.get("q") ?? ""));
      if (reading && path === "/api/queues") return this.json(res, 200, this.queues(who.roomId));
      if (req.method === "POST" && path === "/api/action") return this.json(res, 200, await this.limited(who, async () => this.action(who!.roomId, await this.body(req))));
      if (req.method === "POST" && path === "/api/upload" && this.uploadsOn) {
        return this.json(res, 200, await this.upload(req, who, url.searchParams.get("name") ?? ""));
      }
      if (req.method === "POST" && path === "/api/search") return this.json(res, 200, await this.limited(who, async () => this.search(who!.roomId, await this.body(req))));
      throw new Refused(404, "web_err_unknown");
    } catch (e) {
      const refused = e instanceof Refused ? e : new Refused(500, "web_err_failed");
      if (!(e instanceof Refused)) log.error("Web request failed", e);
      if (res.headersSent) {
        res.end();
        return;
      }
      // What is still coming in is not read.
      if (!req.complete) res.setHeader("Connection", "close");
      this.json(res, refused.status, { error: plain(this.bot.t(who?.roomId ?? "", refused.key, refused.values)) });
    }
  }

  private json(res: ServerResponse, status: number, data: unknown): void {
    const body = Buffer.from(JSON.stringify(data));
    res.writeHead(status, { "Content-Type": "application/json; charset=utf-8", "Content-Length": body.length });
    res.end(body);
  }

  private async limited<T>(who: Who, work: () => Promise<T>): Promise<T> {
    const running = this.busy.get(who.hash) ?? 0;
    if (running >= MAX_ACTIONS_PER_LINK) throw new Refused(429, "web_err_busy");
    this.busy.set(who.hash, running + 1);
    try {
      return await work();
    } finally {
      const left = this.busy.get(who.hash)! - 1;
      if (left) this.busy.set(who.hash, left);
      else this.busy.delete(who.hash);
    }
  }

  private body(req: IncomingMessage): Promise<Record<string, unknown>> {
    return new Promise((resolve, reject) => {
      const parts: Buffer[] = [];
      let size = 0;
      const timer = setTimeout(() => fail(408, "web_err_failed"), tunables.bodyTimeoutMs);
      const fail = (status: number, key: string): void => {
        clearTimeout(timer);
        req.removeAllListeners("data");
        req.pause();
        reject(new Refused(status, key));
      };
      if (Number(req.headers["content-length"] ?? 0) > MAX_BODY) return fail(413, "web_err_too_large");
      req.on("data", (d: Buffer) => {
        if ((size += d.length) > MAX_BODY) return fail(413, "web_err_too_large");
        parts.push(d);
      });
      req.on("error", () => fail(400, "web_err_failed"));
      req.on("end", () => {
        clearTimeout(timer);
        try {
          const data: unknown = JSON.parse(Buffer.concat(parts).toString("utf8"));
          if (!isDict(data)) throw new Error("not an object");
          resolve(data);
        } catch {
          reject(new Refused(400, "web_err_unknown"));
        }
      });
    });
  }

  // ── actions ───────────────────────────────────────────────────────────────

  /** A refusal of an action, in words fit for the page: no log lines, addresses or paths. */
  private refusal(failure: Failure): Refused {
    const values = failure.values ?? {};
    if (failure.key === "no_track_at_position") return new Refused(409, "web_err_gone");
    if (failure.key === "playnext_takes_single_track") return new Refused(400, "web_err_single_only");
    if (failure.key === "seek_past_end") return new Refused(409, "web_err_past_end");
    if (["result", "results", "exc"].some((name) => name in values)) {
      log.warn(`Web action failed (${failure.key}): ${String(values["result"] ?? values["results"] ?? values["exc"]).split("\n").at(-1)}`);
      return new Refused(502, "web_err_failed");
    }
    return new Refused(409, failure.key, values);
  }

  private check<T>(result: { ok: true; data: T } | Failure): T {
    if (!result.ok) throw this.refusal(result);
    return result.data;
  }

  /** What adding did, in the words of the chat. */
  private added(roomId: string, played: Played): string | null {
    const t = (key: string, values: Record<string, unknown>): string => plain(this.bot.t(roomId, key, values));
    if (played.kind === "queued") return t(played.front ? "queued_next" : "queued", { title: played.title });
    if (played.kind === "folder") return t(played.front ? "folder_queued_next" : "folder_queued", { name: played.name, count: played.count });
    if (played.kind === "playlist") return t("web_playlist_added", { name: played.name, count: played.count });
    return null;
  }

  /** "Now": added to the front, then jumped to (nothing to do if it started by itself). */
  private async place(roomId: string, when: When, add: (front: boolean) => ReturnType<IntegratedBot["actions"]["play"]>): Promise<string | null> {
    const played = this.check(await add(when !== "end"));
    if (when === "now" && played.kind !== "started" && played.kind !== "playlist") {
      // A folder went to the front as a block: its first track is the next one.
      const track = played.kind === "queued" ? played.track : played.front ? this.bot.playerOf(roomId).tracks.queue[0] : undefined;
      if (track) {
        this.check(await this.bot.actions.jump(roomId, track));
        return null;
      }
    }
    return this.added(roomId, played);
  }

  private queued(roomId: string, id: unknown): Track {
    const track = this.bot.players.get(roomId)?.tracks.queue.find((t) => this.id(t) === id);
    if (!track) throw new Refused(409, "web_err_gone");
    return track;
  }

  private async action(roomId: string, data: Record<string, unknown>): Promise<{ ok: true; message: string | null }> {
    const actions = this.bot.actions;
    const text = (name: string, max = 2000): string => {
      const v = data[name];
      if (typeof v !== "string" || !v.trim() || v.length > max) throw new Refused(400, "web_err_unknown");
      return v.trim();
    };
    const number = (name: string): number => {
      const v = data[name];
      if (typeof v !== "number" || !Number.isFinite(v)) throw new Refused(400, "web_err_unknown");
      return Math.round(v);
    };
    const when = (): When => (data["when"] === "now" || data["when"] === "next" ? data["when"] : "end");
    const notice = (): void => {};
    let message: string | null = null;
    switch (data["action"]) {
      case "play": {
        const input = text("input");
        message = await this.place(roomId, when(), (front) => actions.play(roomId, input, notice, { front, single: data["single"] === true }));
        break;
      }
      case "local": {
        const path = typeof data["path"] === "string" ? data["path"] : "";
        const kind = data["kind"] === "folder" ? "folder" : "track";
        if (!this.bot.config.LIBRARY_ENABLED) throw new Refused(409, "library_off");
        await this.bot.music.refresh();
        // Only what the index knows; a path is never looked up on the disk as it is.
        if (kind === "track" ? !this.bot.music.get(path) : !this.bot.music.folderTracks(path).length) throw new Refused(409, "web_err_gone");
        message = await this.place(roomId, when(), (front) => actions.addLocal(roomId, { kind, path }, { front, shuffle: data["shuffle"] === true }));
        break;
      }
      case "again": {
        const track = (this.bot.played.get(roomId) ?? []).find((t) => this.id(t) === data["id"]);
        const url = track?.source_url;
        if (!track || !url) throw new Refused(409, "web_err_gone");
        message = await this.place(roomId, when(), (front) => {
          if (isLocal(url)) return actions.addLocal(roomId, { kind: "track", path: url.slice(LOCAL.length) }, { front });
          if (track.radio) return actions.radio(roomId, url);
          return actions.play(roomId, url, notice, { front, single: true });
        });
        break;
      }
      case "jump":
        this.check(await actions.jump(roomId, this.queued(roomId, data["id"])));
        break;
      case "remove": {
        const result = await actions.remove(roomId, this.queued(roomId, data["id"]));
        this.check(result);
        break;
      }
      case "move": {
        const track = this.queued(roomId, data["id"]);
        this.check(await actions.moveBefore(roomId, track, data["before"] === null ? null : this.queued(roomId, data["before"])));
        break;
      }
      case "pause":
      case "resume": {
        const player = this.bot.players.get(roomId);
        // Pressed by two at once: it stays as asked, `pause` doesn't toggle back.
        if (data["action"] === "pause" && player && player.pausedAt !== null && !player.autoPaused) break;
        if (data["action"] === "resume" && player && player.pausedAt === null) break;
        this.check(await actions.pauseResume(roomId, data["action"]));
        break;
      }
      case "skip": {
        const current = this.bot.players.get(roomId)?.tracks.current;
        if (data["id"] !== undefined && (!current || this.id(current) !== data["id"])) throw new Refused(409, "web_err_gone");
        this.check(await actions.skip(roomId, notice, current ?? undefined));
        break;
      }
      case "prev":
        this.check(await actions.prev(roomId));
        break;
      case "seek":
        this.check(await actions.seek(roomId, { seconds: Math.max(0, number("position")), relative: false }));
        break;
      case "shuffle":
        this.check(await actions.shuffle(roomId));
        break;
      case "loop": {
        const mode = text("mode", 10);
        if (!["off", "track", "queue"].includes(mode)) throw new Refused(400, "web_err_unknown");
        const player = this.bot.players.get(roomId);
        // The chat command toggles the track loop: only when it isn't on already.
        if (mode !== "track") this.check(await actions.loop(roomId, mode));
        else if (!player?.tracks.loopMode) this.check(await actions.loop(roomId, ""));
        break;
      }
      case "clear":
        this.check(await actions.clear(roomId));
        break;
      case "volume":
        this.check(await actions.volume(roomId, number("percent")));
        break;
      case "leave":
        this.check(await actions.leave(roomId));
        break;
      case "stop":
        this.check(await actions.stop(roomId));
        break;
      case "save": {
        const name = text("name", 100).split(/\s+/).join(" ");
        const saved = actions.save(roomId, roomId, name, data["force"] === true);
        if (!saved.ok && saved.key === "saved_queue_already_exists") throw new Refused(412, "web_err_exists", { name });
        message = plain(this.bot.t(roomId, "queue_saved", { name, count: this.check(saved).count }));
        break;
      }
      case "load":
        this.check(await actions.load(roomId, roomId, text("name", 100), notice));
        break;
      case "delete":
        this.check(actions.deleteQueue(roomId, text("name", 100)));
        break;
      default:
        throw new Refused(400, "web_err_unknown");
    }
    this.bot.stateChanged();
    return { ok: true, message };
  }

  private async search(roomId: string, data: Record<string, unknown>) {
    const query = data["query"];
    if (typeof query !== "string" || !query.trim() || query.length > 500) throw new Refused(400, "web_err_unknown");
    const found = await this.bot.actions.search(query.trim(), SEARCH_RESULTS);
    if (!found.ok && found.key === "no_results_found") return { results: [] };
    return {
      results: this.check(found).map((r) => ({
        url: r.url, title: cleanText(r.title), channel: cleanText(r.channel), duration: r.duration,
        cover: this.coverId(roomId, youtubeThumbnail(r.url)),
      })),
    };
  }

  private async folder(roomId: string, folder: string) {
    if (!this.bot.config.LIBRARY_ENABLED) return { folders: [], tracks: [], scanning: false };
    const complete = await this.bot.music.refresh();
    const { folders, tracks } = this.bot.music.list(folder);
    return {
      name: folders.length || tracks.length ? cleanText(this.label(roomId, folder).split("/").at(-1)!) : "",
      folders: folders.map((f) => ({ path: f.path, name: cleanText(this.label(roomId, f.path).split("/").at(-1)!), count: f.count })),
      tracks: tracks.map((t) => this.localView(roomId, t)),
      scanning: !complete,
    };
  }

  private async findLocal(roomId: string, query: string) {
    if (!this.bot.config.LIBRARY_ENABLED) return { folders: [], tracks: [], scanning: false };
    const complete = await this.bot.music.refresh();
    const hits = this.bot.music.search(query.slice(0, 200), LIBRARY_HITS);
    return {
      folders: hits.filter((h) => h.kind === "folder")
        .map((h) => ({ path: h.path, name: cleanText(this.label(roomId, h.path)), count: this.bot.music.folderTracks(h.path).length })),
      tracks: hits.filter((h) => h.kind === "track").map((h) => this.localView(roomId, this.bot.music.get(h.path)!)),
      scanning: !complete,
    };
  }

  private queues(roomId: string) {
    const list = this.check(this.bot.actions.savedQueues(roomId));
    return {
      queues: list.map(({ name, tracks }) => ({
        name, count: tracks.length, duration: tracks.reduce((sum, t) => sum + (Number(t.duration) || 0), 0),
      })),
    };
  }

  /** The page's own texts (`web_ui_*`) in every language: not secret, and needed when a link is dead. */
  private strings(): Record<string, Record<string, unknown>> {
    const catalogs = this.bot.translations.catalogs;
    const english = catalogs.get("en")!;
    const keys = Object.keys(english).filter((k) => k.startsWith("web_ui_"));
    const fill = (v: unknown): unknown =>
      typeof v === "string" ? v.replaceAll("{prefix}", this.bot.prefix) :
      isDict(v) ? Object.fromEntries(Object.entries(v).map(([k, x]) => [k, fill(x)])) : v;
    return Object.fromEntries([...catalogs].map(([lang, catalog]) =>
      [lang, Object.fromEntries(keys.map((k) => [k.slice("web_ui_".length), fill(catalog[k] ?? english[k])]))]));
  }

  // ── uploads ───────────────────────────────────────────────────────────────

  private async uploadedBytes(dir: string): Promise<number> {
    let total = 0;
    for (const name of await readdir(dir)) {
      if (name.startsWith(INCOMING)) continue;
      const info = await stat(join(dir, name)).catch(() => null);
      if (info?.isFile()) total += info.size;
    }
    return total;
  }

  /** One file as the request's body. It is written under a hidden name, checked, and only then gets its
   *  own; whatever goes wrong, nothing stays. */
  private async upload(req: IncomingMessage, who: Who, given: string): Promise<{ ok: true; message: string }> {
    const name = uploadName(given);
    if (name === null) throw new Refused(415, "web_err_not_audio");
    const max = this.config.uploadMaxMb * MB, total = this.config.uploadTotalMb * MB;
    const announced = Number(req.headers["content-length"] ?? 0);
    if (announced > max) throw new Refused(413, "web_err_too_large");
    const running = this.uploading.get(who.hash) ?? 0;
    if (running >= UPLOADS_PER_LINK) throw new Refused(429, "web_err_busy");
    this.uploading.set(who.hash, running + 1);
    const dir = this.bot.music.uploadsDir!;
    const temp = join(dir, `${INCOMING}${randomBytes(12).toString("hex")}${extname(name)}`);
    let size = 0;
    try {
      await mkdir(dir, { recursive: true, mode: 0o700 });
      const stored = await this.uploadedBytes(dir);
      // Reads to the end also when it is too much, so that the answer arrives; nothing more is written.
      let full: Refused | null = null;
      const out = createWriteStream(temp, { flags: "wx", mode: 0o600 });
      try {
        for await (const chunk of req as AsyncIterable<Buffer>) {
          if (full) continue;
          size += chunk.length;
          this.incoming += chunk.length;
          if (size > max) full = new Refused(413, "web_err_too_large");
          else if (stored + this.incoming > total) full = new Refused(507, "web_err_upload_total");
          if (full) {
            // Much more to come than allowed at all: not worth reading.
            if (size > max) throw full;
          } else if (!out.write(chunk)) await new Promise<void>((drained, failed) => out.once("drain", drained).once("error", failed));
        }
      } finally {
        await new Promise<void>((closed) => out.end(() => closed()));
      }
      if (full) throw full;
      if (!size || !req.complete) throw new Refused(400, "web_err_failed");
      const info = await this.bot.music.inspect(temp);
      if (!info) throw new Refused(415, "web_err_not_audio");
      const final = await this.keep(temp, dir, name);
      // ffprobe saw the hidden name: a file without a title tag is called after its real one.
      const title = info.title.startsWith(INCOMING.slice(1)) || info.title === titleFromName(temp) ? titleFromName(final) : info.title;
      await this.bot.music.addUpload(final, { ...info, title });
      log.info(`Uploaded to ${join(dir, final)} (${size} bytes)`);
      return { ok: true, message: plain(this.bot.t(who.roomId, "web_uploaded", { name: final })) };
    } catch (e) {
      if (e instanceof Refused) throw e;
      log.warn(`Upload failed: ${errText(e)}`);
      throw new Refused(500, "web_err_failed");
    } finally {
      await rm(temp, { force: true });
      this.incoming -= size;
      const left = this.uploading.get(who.hash)! - 1;
      if (left) this.uploading.set(who.hash, left);
      else this.uploading.delete(who.hash);
    }
  }

  /** Give the checked file its name; an existing one is never overwritten. */
  private async keep(temp: string, dir: string, name: string): Promise<string> {
    const ext = extname(name), stem = name.slice(0, -ext.length);
    for (let n = 1; n < 1000; n++) {
      const final = n === 1 ? name : `${stem} (${n})${ext}`;
      try {
        await link(temp, join(dir, final));
        return final;
      } catch (e) {
        if ((e as NodeJS.ErrnoException).code !== "EEXIST") throw e;
      }
    }
    throw new Error(`too many files called ${name}`);
  }

  // ── covers ────────────────────────────────────────────────────────────────

  private async serveCover(res: ServerResponse, who: Who, id: string, large: boolean): Promise<void> {
    const entry = this.coverSources.get(id);
    if (!entry || entry.room !== who.roomId) throw new Refused(404, "web_err_unknown");
    const picture = await this.cover(entry.source, large ? "large" : "small");
    if (!picture) throw new Refused(404, "web_err_unknown");
    res.setHeader("Cache-Control", "private, max-age=3600");
    res.writeHead(200, { "Content-Type": "image/jpeg", "Content-Length": picture.length });
    res.end(picture);
  }

  private cover(source: string, size: CoverSize): Promise<Buffer | null> {
    const key = `${size} ${source}`;
    const known = this.covers.get(key);
    if (known !== undefined) {
      this.covers.delete(key);
      this.covers.set(key, known);
      return Promise.resolve(known);
    }
    let job = this.coverJobs.get(key);
    if (!job) {
      job = this.makeCover(source, size).then((picture) => {
        this.covers.set(key, picture);
        this.coverBytes += picture?.length ?? 0;
        for (const [old, data] of this.covers) {
          if (this.coverBytes <= COVER_CACHE_BYTES && this.covers.size <= COVER_SOURCES) break;
          this.covers.delete(old);
          this.coverBytes -= data?.length ?? 0;
        }
        return picture;
      }).finally(() => this.coverJobs.delete(key));
      this.coverJobs.set(key, job);
    }
    return job;
  }

  /** A few at a time: a long list asks for all its pictures at once. */
  private async makeCover(source: string, size: CoverSize): Promise<Buffer | null> {
    while (this.coverRunning >= COVER_FETCHES) await new Promise<void>((done) => this.coverQueue.push(done));
    this.coverRunning++;
    try {
      const cover = isLocal(source)
        ? await this.bot.music.cover(source, size, COVER_TIMEOUT_MS)
        : await fetchCover(source, size, this.bot.config.PROXY, COVER_TIMEOUT_MS);
      return cover.data;
    } catch (e) {
      log.debug(`No picture: ${errText(e)}`);
      return null;
    } finally {
      this.coverRunning--;
      this.coverQueue.shift()?.();
    }
  }
}
