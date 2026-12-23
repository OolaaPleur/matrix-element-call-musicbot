// Which yt-dlp runs, and keeping it current. YouTube changes often, so the newest stable release's
// platform-independent zipapp is fetched into data/yt-dlp/ and used while it is newer than the one on PATH.
//
// The file data/yt-dlp/yt-dlp is replaced atomically, but it is run through data/yt-dlp/versions/<v>/yt-dlp:
// Python reopens a running zipapp by its path, so a download in progress must keep its own file.
import { execFile, execFileSync } from "node:child_process";
import { createHash } from "node:crypto";
import { chmodSync, existsSync, linkSync, mkdirSync, readdirSync, renameSync, rmSync, statSync, writeFileSync } from "node:fs";
import { request, type IncomingMessage } from "node:http";
import { connect as netConnect, type Socket } from "node:net";
import { join } from "node:path";
import { connect as tlsConnect } from "node:tls";
import { promisify } from "node:util";
import { Task, sleep } from "./aio.ts";
import { which } from "./audio_queue.ts";
import { errText, makeLogger } from "./log.ts";
import { isDict } from "./pycompat.ts";

const log = makeLogger("ytdlp");

const LATEST_URL = "https://api.github.com/repos/yt-dlp/yt-dlp/releases/latest";
const DOWNLOAD_URL = "https://github.com/yt-dlp/yt-dlp/releases/download";
const CHECK_EVERY_MS = 24 * 3600_000;
const MAX_DOWNLOAD = 100 * 1024 * 1024;
const FETCH_TIMEOUT_MS = 120_000;
const VERSION_RE = /^\d{4}\.\d{1,2}\.\d{1,2}(\.\d+)*$/;

/** > 0 if a is newer than b. */
export function compareVersions(a: string, b: string): number {
  const x = a.split("."), y = b.split(".");
  for (let i = 0; i < Math.max(x.length, y.length); i++) {
    const d = (Number(x[i]) || 0) - (Number(y[i]) || 0);
    if (d) return d;
  }
  return 0;
}

export type Fetch = (url: string, signal: AbortSignal) => Promise<Buffer>;

export interface Copy {
  /** what to run */
  command: string;
  version: string;
  source: "data" | "PATH";
}

export class YtDlp {
  private readonly dir: string;
  private readonly file: string;
  private readonly autoUpdate: boolean;
  private readonly fetch: Fetch;
  // --version runs by path, for as long as the file there is the same
  private readonly versions = new Map<string, { stamp: string; version: string | null }>();
  private task: Task | null = null;

  constructor(dataDir: string, o: { autoUpdate: boolean; proxy?: string; fetch?: Fetch }) {
    this.dir = join(dataDir, "yt-dlp");
    this.file = join(this.dir, "yt-dlp");
    this.autoUpdate = o.autoUpdate;
    this.fetch = o.fetch ?? ((url, signal) => download(url, o.proxy ?? "", signal));
  }

  private version(path: string): string | null {
    let stamp: string;
    try {
      const s = statSync(path);
      stamp = `${s.mtimeMs}:${s.size}:${s.ino}`;
    } catch {
      return null;
    }
    const known = this.versions.get(path);
    if (known?.stamp === stamp) return known.version;
    let version: string | null = null;
    try {
      version = execFileSync(path, ["--version"], { encoding: "utf8", timeout: 30_000, stdio: ["ignore", "pipe", "pipe"] }).trim().split("\n")[0]!;
    } catch (e) {
      log.debug(`${path} --version: ${errText(e)}`);
    }
    this.versions.set(path, { stamp, version });
    return version;
  }

  private pathCopy(): { name: string; path: string } | null {
    for (const name of ["yt-dlp", "youtube-dlp"]) {
      const path = which(name);
      if (path) return { name, path };
    }
    return null;
  }

  /** The newer of the downloaded copy and the one on PATH (PATH if they are the same). */
  current(): Copy | null {
    const system = this.pathCopy();
    const systemVersion = system ? this.version(system.path) : null;
    const fromPath = system ? { command: system.name, version: systemVersion ?? "?", source: "PATH" as const } : null;
    const version = existsSync(this.file) ? this.version(this.file) : null;
    if (!version || (systemVersion && compareVersions(systemVersion, version) >= 0)) return fromPath;
    const run = join(this.dir, "versions", version, "yt-dlp");
    try {
      if (!existsSync(run)) {
        mkdirSync(join(this.dir, "versions", version), { recursive: true });
        linkSync(this.file, run);
      }
    } catch (e) {
      log.warn(`Could not link ${run}: ${errText(e)}`);
      return { command: this.file, version, source: "data" };
    }
    return { command: run, version, source: "data" };
  }

  /** What to run, or null if there is no yt-dlp. Without a downloaded copy nothing is run to find out. */
  command(): string | null {
    return existsSync(this.file) ? (this.current()?.command ?? null) : (this.pathCopy()?.name ?? null);
  }

  /** Check now and once a day, in the background. */
  start(): void {
    if (!this.autoUpdate) return;
    this.task ??= new Task(async (signal) => {
      for (;;) {
        await this.update(signal);
        await sleep(CHECK_EVERY_MS, signal);
      }
    }, "yt-dlp update");
  }

  stop(): void {
    this.task?.cancel();
    this.task = null;
  }

  /** Get the newest stable release if it is newer than what runs now. Failures keep the current one. */
  async update(signal: AbortSignal = new AbortController().signal): Promise<boolean> {
    if (!this.autoUpdate) return false;
    const tmp = join(this.dir, "download.tmp");
    let now: Copy | null = null;
    try {
      now = this.current();
      const release: unknown = JSON.parse((await this.fetch(LATEST_URL, signal)).toString("utf8"));
      const tag = isDict(release) ? String(release["tag_name"] ?? "") : "";
      if (!VERSION_RE.test(tag)) throw new Error(`unexpected release name '${tag.slice(0, 40)}'`);
      if (now && compareVersions(tag, now.version) <= 0) {
        log.info(`yt-dlp ${now.version} (${now.source}) is current`);
        return false;
      }
      const sums = (await this.fetch(`${DOWNLOAD_URL}/${tag}/SHA2-256SUMS`, signal)).toString("utf8");
      const expected = /^([0-9a-f]{64}) [ *]yt-dlp$/m.exec(sums)?.[1];
      if (!expected) throw new Error("SHA2-256SUMS has no line for yt-dlp");
      const zipapp = await this.fetch(`${DOWNLOAD_URL}/${tag}/yt-dlp`, signal);
      const actual = createHash("sha256").update(zipapp).digest("hex");
      if (actual !== expected) throw new Error("checksum mismatch");

      mkdirSync(this.dir, { recursive: true });
      writeFileSync(tmp, zipapp);
      chmodSync(tmp, 0o755);
      // Also fails without python3.
      const { stdout } = await promisify(execFile)(tmp, ["--version"], { timeout: 60_000, signal });
      const version = stdout.trim().split("\n")[0]!;
      if (!VERSION_RE.test(version)) throw new Error(`the new file reports version '${version.slice(0, 40)}'`);
      this.install(tmp, version, now);
      log.info(`yt-dlp updated to ${version}${now ? ` (was ${now.version}, ${now.source})` : ""}`);
      return true;
    } catch (e) {
      if (signal.aborted) return false;
      log.warn(`yt-dlp update check failed, keeping ${now ? `${now.version} (${now.source})` : "what there is"}: ${errText(e)}`);
      return false;
    } finally {
      rmSync(tmp, { force: true });
    }
  }

  private install(tmp: string, version: string, previous: Copy | null): void {
    const versions = join(this.dir, "versions");
    const run = join(versions, version, "yt-dlp");
    mkdirSync(join(versions, version), { recursive: true });
    renameSync(tmp, run);
    const link = `${this.file}.new`;
    rmSync(link, { force: true });
    linkSync(run, link);
    renameSync(link, this.file);
    // The one before may still be running a download; older ones can go.
    for (const old of readdirSync(versions)) {
      if (old !== version && old !== previous?.version) rmSync(join(versions, old), { recursive: true, force: true });
    }
  }
}

// ── fetching, through [audio] proxy if one is set ────────────────────────────

/** Bytes from the socket until `done` accepts them. */
function receive(socket: Socket, done: (data: Buffer) => number | null): Promise<void> {
  return new Promise((resolve, reject) => {
    let data = Buffer.alloc(0);
    const cleanup = (): void => { socket.off("data", onData); socket.off("error", fail); socket.off("close", closed); };
    const fail = (e: Error): void => { cleanup(); reject(e); };
    const closed = (): void => fail(new Error("the proxy closed the connection"));
    const onData = (chunk: Buffer): void => {
      data = Buffer.concat([data, chunk]);
      let used: number | null;
      try {
        used = done(data);
      } catch (e) {
        return fail(e as Error);
      }
      if (used === null) return;
      cleanup();
      socket.pause();
      if (data.length > used) socket.unshift(data.subarray(used));
      resolve();
    };
    socket.on("data", onData);
    socket.on("error", fail);
    socket.on("close", closed);
    socket.resume();
  });
}

/** A connection to host:port through an http(s) or SOCKS5 proxy. */
export async function tunnel(proxy: string, host: string, port: number, signal: AbortSignal): Promise<Socket> {
  const url = new URL(proxy.includes("://") ? proxy : `http://${proxy}`);
  const kind = url.protocol.slice(0, -1);
  if (!["http", "https", "socks5", "socks5h"].includes(kind)) throw new Error(`the yt-dlp update can't use a ${kind} proxy`);
  const to = { host: url.hostname.replace(/^\[|\]$/g, ""), port: Number(url.port || (kind === "https" ? 443 : kind === "http" ? 80 : 1080)) };
  const socket: Socket = kind === "https" ? tlsConnect({ ...to, servername: to.host }) : netConnect(to);
  const abort = (): void => void socket.destroy(new Error("timed out"));
  signal.addEventListener("abort", abort, { once: true });
  socket.on("error", () => {});
  const user = decodeURIComponent(url.username), password = decodeURIComponent(url.password);
  try {
    if (kind.startsWith("http")) {
      const auth = user ? `Proxy-Authorization: Basic ${Buffer.from(`${user}:${password}`).toString("base64")}\r\n` : "";
      socket.write(`CONNECT ${host}:${port} HTTP/1.1\r\nHost: ${host}:${port}\r\n${auth}\r\n`);
      await receive(socket, (d) => {
        const end = d.indexOf("\r\n\r\n");
        if (end < 0) return null;
        const status = d.subarray(0, d.indexOf("\r\n")).toString("latin1");
        if (!/^HTTP\/\S+ 200/.test(status)) throw new Error(`proxy: ${status}`);
        return end + 4;
      });
    } else {
      socket.write(Buffer.from(user ? [5, 1, 2] : [5, 1, 0]));
      await receive(socket, (d) => {
        if (d.length < 2) return null;
        if (d[1] !== (user ? 2 : 0)) throw new Error("proxy: SOCKS authentication refused");
        return 2;
      });
      if (user) {
        const u = Buffer.from(user), p = Buffer.from(password);
        socket.write(Buffer.concat([Buffer.from([1, u.length]), u, Buffer.from([p.length]), p]));
        await receive(socket, (d) => {
          if (d.length < 2) return null;
          if (d[1] !== 0) throw new Error("proxy: wrong SOCKS user or password");
          return 2;
        });
      }
      const name = Buffer.from(host);
      socket.write(Buffer.concat([Buffer.from([5, 1, 0, 3, name.length]), name, Buffer.from([port >> 8, port & 255])]));
      await receive(socket, (d) => {
        if (d.length < 5) return null;
        if (d[1] !== 0) throw new Error(`proxy: SOCKS error ${d[1]}`);
        const length = 4 + (d[3] === 1 ? 4 : d[3] === 4 ? 16 : 1 + d[4]!) + 2;
        return d.length < length ? null : length;
      });
    }
    return socket;
  } catch (e) {
    socket.destroy();
    throw e;
  } finally {
    signal.removeEventListener("abort", abort);
  }
}

async function readBody(body: AsyncIterable<Uint8Array>, max: number): Promise<Buffer> {
  const chunks: Uint8Array[] = [];
  let size = 0;
  for await (const chunk of body) {
    size += chunk.length;
    if (size > max) throw new Error("the download is too large");
    chunks.push(chunk);
  }
  return Buffer.concat(chunks);
}

/** GET through `proxy` ("" = directly), refusing more than `max` bytes. */
export async function download(url: string, proxy: string, signal: AbortSignal, max = MAX_DOWNLOAD): Promise<Buffer> {
  const limit = AbortSignal.any([signal, AbortSignal.timeout(FETCH_TIMEOUT_MS)]);
  const headers = { "User-Agent": "matrix-element-call-musicbot" };
  if (!proxy) {
    const res = await fetch(url, { headers, signal: limit });
    if (!res.ok || !res.body) throw new Error(`HTTP ${res.status} for ${url}`);
    return readBody(res.body, max);
  }
  let current = new URL(url);
  for (let hop = 0; hop < 6; hop++) {
    if (current.protocol !== "https:") throw new Error(`not an https URL: ${current.href}`);
    const socket = await tunnel(proxy, current.hostname, Number(current.port || 443), limit);
    const secure = tlsConnect({ socket, servername: current.hostname });
    try {
      const res = await new Promise<IncomingMessage>((resolve, reject) => {
        const req = request({
          createConnection: () => secure, path: current.pathname + current.search,
          headers: { ...headers, Host: current.host, Connection: "close" }, signal: limit,
        }, resolve);
        req.on("error", reject);
        secure.on("error", reject);
        req.end();
      });
      if (res.statusCode && res.statusCode >= 300 && res.statusCode < 400 && res.headers.location) {
        current = new URL(res.headers.location, current);
        continue;
      }
      if (res.statusCode !== 200) throw new Error(`HTTP ${res.statusCode} for ${current.href}`);
      const body = await readBody(res, max);
      if (!res.complete) throw new Error("the response was cut off");
      return body;
    } finally {
      secure.destroy();
    }
  }
  throw new Error("too many redirects");
}
