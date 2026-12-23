// Anyone in the room can send a URL and the bot sits in somebody's network: what it fetches for radio
// (and for covers) may only be on the public internet. Addresses are checked and then connected to
// directly, so a name can't resolve to something else in between; ffmpeg gets the same check through a
// local proxy, which covers its redirects and HLS segments too.
import { lookup } from "node:dns/promises";
import { request as httpRequest, type IncomingMessage } from "node:http";
import { request as httpsRequest } from "node:https";
import { BlockList, connect, createServer, isIP, type Server, type Socket } from "node:net";
import { errText, makeLogger } from "./log.ts";

const log = makeLogger("netguard");

const v4Private = new BlockList();
for (const [net, bits] of [
  ["0.0.0.0", 8], ["10.0.0.0", 8], ["100.64.0.0", 10], ["127.0.0.0", 8], ["169.254.0.0", 16], ["172.16.0.0", 12],
  ["192.0.0.0", 24], ["192.0.2.0", 24], ["192.88.99.0", 24], ["192.168.0.0", 16], ["198.18.0.0", 15],
  ["198.51.100.0", 24], ["203.0.113.0", 24], ["224.0.0.0", 4], ["240.0.0.0", 4],
] as const) v4Private.addSubnet(net, bits, "ipv4");
// IPv6: only global unicast, without the ranges inside it that lead elsewhere (Teredo, 6to4, documentation).
const v6Global = new BlockList();
v6Global.addSubnet("2000::", 3, "ipv6");
const v6Special = new BlockList();
for (const [net, bits] of [["2001::", 23], ["2001:db8::", 32], ["2002::", 16], ["3fff::", 20]] as const) v6Special.addSubnet(net, bits, "ipv6");

/** Tests serve from loopback: addresses listed here are let through. */
export const tunables = { allowed: new Set<string>() };

export function isPublicAddress(address: string): boolean {
  if (tunables.allowed.has(address)) return true;
  const family = isIP(address);
  if (family === 4) return !v4Private.check(address, "ipv4");
  if (family === 6) return v6Global.check(address, "ipv6") && !v6Special.check(address, "ipv6");
  return false;
}

export class BlockedAddress extends Error {
  constructor(host: string) {
    super(`${host} is not a public address`);
    this.name = "BlockedAddress";
  }
}

/** The address to connect to for `host`; every address the name has must be public. */
export async function publicAddress(host: string): Promise<string> {
  const name = host.replace(/^\[|\]$/g, "");
  if (isIP(name)) {
    if (!isPublicAddress(name)) throw new BlockedAddress(name);
    return name;
  }
  const found = await lookup(name, { all: true });
  if (!found.length || !found.every((a) => isPublicAddress(a.address))) throw new BlockedAddress(name);
  return found[0]!.address;
}

export interface GetOptions {
  headers?: Record<string, string>;
  timeoutMs?: number;
  maxRedirects?: number;
  signal?: AbortSignal;
  /** don't check the addresses (only to look at headers of what was fetched anyway) */
  unchecked?: boolean;
}

/** GET with every hop's address checked. The caller reads or destroys the response. */
export async function guardedGet(url: string, o: GetOptions = {}): Promise<{ res: IncomingMessage; url: string }> {
  let current = new URL(url);
  const signal = AbortSignal.any([AbortSignal.timeout(o.timeoutMs ?? 10_000), ...(o.signal ? [o.signal] : [])]);
  for (let hop = 0; ; hop++) {
    if (current.protocol !== "http:" && current.protocol !== "https:") throw new Error(`not an http(s) URL: ${current.protocol}`);
    const host = current.hostname.replace(/^\[|\]$/g, "");
    const address = o.unchecked ? (isIP(host) ? host : (await lookup(host)).address) : await publicAddress(host);
    const res = await new Promise<IncomingMessage>((resolve, reject) => {
      const request = current.protocol === "https:" ? httpsRequest : httpRequest;
      const req = request({
        host: address, port: current.port || undefined, path: current.pathname + current.search,
        headers: { "User-Agent": "matrix-element-call-musicbot", ...o.headers, Host: current.host },
        ...(isIP(host) ? {} : { servername: host }), agent: false, signal,
      }, resolve);
      req.on("error", reject);
      req.end();
    });
    const location = res.headers.location;
    if (res.statusCode && res.statusCode >= 300 && res.statusCode < 400 && location) {
      res.destroy();
      if (hop >= (o.maxRedirects ?? 5)) throw new Error("too many redirects");
      current = new URL(location, current);
      continue;
    }
    // Aborting after the headers must not become an unhandled error.
    res.on("error", () => {});
    return { res, url: current.href };
  }
}

/** The whole body, refusing more than `max` bytes. */
export async function readLimited(res: IncomingMessage, max: number): Promise<Buffer> {
  const chunks: Buffer[] = [];
  let size = 0;
  for await (const chunk of res) {
    size += (chunk as Buffer).length;
    if (size > max) {
      res.destroy();
      throw new Error(`more than ${max} bytes`);
    }
    chunks.push(chunk as Buffer);
  }
  if (!res.complete) throw new Error("the response was cut off");
  return Buffer.concat(chunks);
}

const HEADER_LIMIT = 16 * 1024;

/** An HTTP proxy on 127.0.0.1 that only reaches public addresses: ffmpeg's `http_proxy` for radio. */
export class GuardProxy {
  private server: Server | null = null;
  private starting: Promise<string> | null = null;
  private readonly sockets = new Set<Socket>();

  url(): Promise<string> {
    return (this.starting ??= new Promise((resolve, reject) => {
      const server = createServer((client) => this.serve(client));
      server.on("error", reject);
      server.listen(0, "127.0.0.1", () => {
        server.unref();
        this.server = server;
        resolve(`http://127.0.0.1:${(server.address() as { port: number }).port}`);
      });
    }));
  }

  private track(socket: Socket): void {
    this.sockets.add(socket);
    socket.on("close", () => this.sockets.delete(socket));
    socket.on("error", () => socket.destroy());
  }

  private serve(client: Socket): void {
    this.track(client);
    let head = Buffer.alloc(0);
    const onData = (chunk: Buffer): void => {
      head = Buffer.concat([head, chunk]);
      const end = head.indexOf("\r\n\r\n");
      if (end < 0) {
        if (head.length > HEADER_LIMIT) client.destroy();
        return;
      }
      client.off("data", onData);
      client.pause();
      client.setTimeout(0);
      void this.forward(client, head.subarray(0, end).toString("latin1"), head.subarray(end + 4)).catch((e) => {
        log.warn(`Refused a stream connection: ${errText(e)}`);
        client.end(`HTTP/1.1 ${e instanceof BlockedAddress ? "403 Forbidden" : "502 Bad Gateway"}\r\nConnection: close\r\nContent-Length: 0\r\n\r\n`);
      });
    };
    client.setTimeout(15_000, () => client.destroy());
    client.on("data", onData);
  }

  private async forward(client: Socket, head: string, rest: Buffer): Promise<void> {
    const [first, ...headers] = head.split("\r\n") as [string, ...string[]];
    const [method, target, version] = first.split(" ");
    if (!method || !target || !version) throw new Error("bad request");
    const tunnel = method === "CONNECT";
    const url = new URL(tunnel ? `http://${target}` : target);
    if (url.protocol !== "http:") throw new Error(`protocol ${url.protocol}`);
    const address = await publicAddress(url.hostname);
    if (client.destroyed) return;
    const upstream = connect({ host: address, port: Number(url.port || (tunnel ? 443 : 80)) });
    this.track(upstream);
    client.on("close", () => upstream.destroy());
    upstream.on("close", () => client.end());
    upstream.once("connect", () => {
      if (tunnel) client.write("HTTP/1.1 200 Connection established\r\n\r\n");
      else {
        const kept = headers.filter((h) => !/^proxy-/i.test(h));
        upstream.write(`${method} ${url.pathname}${url.search} ${version}\r\n${kept.join("\r\n")}\r\n\r\n`, "latin1");
      }
      if (rest.length) upstream.write(rest);
      // Whatever follows on this connection goes to the checked address too.
      client.pipe(upstream);
      upstream.pipe(client);
    });
  }

  close(): void {
    this.server?.close();
    for (const socket of this.sockets) socket.destroy();
    this.server = null;
    this.starting = null;
  }
}
