// Internet radio: an endless http(s) stream for the call worker's ffmpeg. Looks at the URL before it is
// played: follows .pls/.m3u (one level), takes the station's name, refuses non-public addresses.
import type { IncomingMessage } from "node:http";
import { BlockedAddress, guardedGet, readLimited } from "./netguard.ts";

const PLAYLIST_LIMIT = 64 * 1024;
// The probe asks as ffmpeg (which plays the stream) does: some stations refuse unknown agents.
const HEADERS = { "Icy-MetaData": "1", "User-Agent": "Lavf/62.0.100" };

export type RadioErrorCode = "bad_url" | "blocked" | "unreachable" | "not_stream";

export class RadioError extends Error {
  readonly code: RadioErrorCode;
  constructor(code: RadioErrorCode, message: string = code) {
    super(message);
    this.code = code;
  }
}

export interface Radio {
  /** what ffmpeg opens */
  streamUrl: string;
  title: string;
}

/** The URL as typed (https:// added when the scheme is missing), or a RadioError. */
export function radioUrl(input: string): string {
  const raw = input.trim().replace(/^<|>$/g, "");
  let url: URL;
  try {
    url = new URL(raw.includes("://") ? raw : `https://${raw}`);
  } catch {
    throw new RadioError("bad_url");
  }
  if ((url.protocol !== "http:" && url.protocol !== "https:") || /\s/.test(raw) || !url.hostname.includes(".") && !url.hostname.startsWith("[")) {
    throw new RadioError("bad_url");
  }
  return url.href;
}

/** Old SHOUTcast servers answer "ICY 200 OK", which Node can't parse (ffmpeg can). */
const isIcyAnswer = (e: unknown): boolean => String((e as { code?: string }).code ?? "").startsWith("HPE_");

async function open(url: string): Promise<{ res: IncomingMessage; url: string } | null> {
  try {
    return await guardedGet(url, { headers: HEADERS });
  } catch (e) {
    if (e instanceof BlockedAddress) throw new RadioError("blocked", e.message);
    if (isIcyAnswer(e)) return null;
    throw new RadioError("unreachable", e instanceof Error ? e.message : String(e));
  }
}

function stationName(res: IncomingMessage | null, url: string): string {
  const header = String(res?.headers["icy-name"] ?? "");
  // Node reads header bytes as latin1; most stations send UTF-8.
  let name = Buffer.from(header, "latin1").toString("utf8");
  if (name.includes("\ufffd")) name = header;
  name = name.replace(/\p{Cc}/gu, " ").trim().slice(0, 200);
  return name || new URL(url).hostname;
}

/** The first stream a .pls or .m3u names. */
export function firstEntry(body: string, base: string): string | null {
  const pls = /^\s*\[playlist\]/i.test(body);
  for (const line of body.split(/\r?\n/)) {
    const text = line.trim();
    const value = pls ? /^File\d+\s*=\s*(.+)$/i.exec(text)?.[1] : text.startsWith("#") ? "" : text;
    if (!value) continue;
    try {
      return new URL(value.trim(), base).href;
    } catch {
      return null;
    }
  }
  return null;
}

export async function resolveRadio(input: string, followPlaylist = true): Promise<Radio> {
  const url = radioUrl(input);
  const found = await open(url);
  if (!found) return { streamUrl: url, title: stationName(null, url) };
  const { res } = found;
  try {
    const status = res.statusCode ?? 0;
    if (status >= 400) throw new RadioError("unreachable", `HTTP ${status}`);
    const type = String(res.headers["content-type"] ?? "").split(";")[0]!.trim().toLowerCase();
    if (type === "text/html") throw new RadioError("not_stream", "a web page, not a stream");
    const path = new URL(found.url).pathname.toLowerCase();
    const hls = path.endsWith(".m3u8") || type === "application/vnd.apple.mpegurl" || type === "application/x-mpegurl";
    const playlist = !hls && (/\.(pls|m3u)$/.test(path) || ["audio/x-scpls", "application/pls+xml", "audio/x-mpegurl", "audio/mpegurl"].includes(type));
    if (!playlist) return { streamUrl: url, title: stationName(res, url) };

    let body: string;
    try {
      body = (await readLimited(res, PLAYLIST_LIMIT)).toString("utf8");
    } catch (e) {
      throw new RadioError("not_stream", `playlist: ${e instanceof Error ? e.message : String(e)}`);
    }
    // An HLS playlist under another name goes to ffmpeg as it is.
    if (body.includes("#EXT-X-")) return { streamUrl: url, title: stationName(res, url) };
    const entry = followPlaylist ? firstEntry(body, found.url) : null;
    if (!entry) throw new RadioError("not_stream", "no stream in the playlist");
    return await resolveRadio(entry, false);
  } finally {
    res.destroy();
  }
}

/** Does a direct media link never end? (Radio servers send ICY headers or no length.) Only looks at the
 *  headers, of an address yt-dlp has already fetched: refusing comes with resolveRadio. */
export async function isEndless(url: string): Promise<boolean> {
  try {
    const { res } = await guardedGet(url, { headers: HEADERS, unchecked: true });
    res.destroy();
    if ((res.statusCode ?? 0) >= 400) return false;
    if (Object.keys(res.headers).some((h) => h.startsWith("icy-"))) return true;
    return res.headers["content-length"] === undefined && res.headers["content-range"] === undefined;
  } catch (e) {
    return isIcyAnswer(e);
  }
}
