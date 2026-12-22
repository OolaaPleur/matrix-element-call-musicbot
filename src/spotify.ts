// Turn Spotify links into YouTube search queries (port of spotify.py).
//
// Spotify audio is DRM-protected and yt-dlp has no extractor for it, so the bot only reads the metadata
// (title + artists) and lets yt-dlp search YouTube. Metadata comes from the public embed page
// (open.spotify.com/embed/<kind>/<id>), which carries a __NEXT_DATA__ JSON blob and needs no API key.
// It lists up to the first 100 tracks of a playlist/album, or an artist's top tracks.
import { makeLogger } from "./log.ts";
import { hostname, isDict, urlparse } from "./pycompat.ts";

const log = makeLogger("spotify");

const SUPPORTED_KINDS = new Set(["track", "album", "playlist", "artist"]);
const UNSUPPORTED_KINDS = new Set(["episode", "show", "audiobook", "chapter"]);

const USER_AGENT = "Mozilla/5.0 (X11; Linux x86_64; rv:140.0) Gecko/20100101 Firefox/140.0";
const ID_RE = /^[A-Za-z0-9]{22}$/;
const URI_RE = /^spotify:([a-z]+):([A-Za-z0-9]{22})$/;
const OPEN_URL_IN_TEXT_RE = /https:\/\/open\.spotify\.com\/(?:intl-[a-zA-Z-]+\/)?([a-z]+)\/([A-Za-z0-9]{22})/;
const NEXT_DATA_RE = /<script id="__NEXT_DATA__" type="application\/json">(.*?)<\/script>/s;
// "Dreams - 2004 Remaster": Spotify-only suffixes that YouTube uploads usually lack.
const REMASTER_SUFFIX_RE = /\s+-\s+[^-]*\bremaster(?:ed)?\b[^-]*$/i;
const SHORT_HOSTS = new Set(["spotify.link", "spoti.fi", "spotify.app.link"]);
const TIMEOUT_MS = 15_000;

/** User-facing error while resolving a Spotify link. */
export class SpotifyError extends Error {}

export class SpotifyTrack {
  readonly title: string;
  readonly artists: string[];
  constructor(title: string, artists: string[]) {
    this.title = title;
    this.artists = artists;
  }
  /** The first artist + title matches the YouTube upload far more often than "A, B, C - Title". */
  get query(): string {
    const title = this.title.replace(REMASTER_SUFFIX_RE, "") || this.title;
    return this.artists.length ? `${this.artists[0]} - ${title}` : title;
  }
  get display(): string {
    return this.artists.length ? `${this.artists.join(", ")} — ${this.title}` : this.title;
  }
}

export interface SpotifyItem {
  kind: string;
  name: string;
  tracks: SpotifyTrack[];
}

export function isSpotifyLink(value: string): boolean {
  let raw = (value || "").trim();
  if (raw.startsWith("spotify:")) return true;
  if (!raw.startsWith("http://") && !raw.startsWith("https://")) raw = `https://${raw}`;
  const host = hostname(urlparse(raw));
  return host === "open.spotify.com" || SHORT_HOSTS.has(host);
}

export function parseSpotifyLink(value: string): [string, string] | null {
  let raw = (value || "").trim();
  const m = URI_RE.exec(raw);
  if (m) return [m[1] as string, m[2] as string];
  if (!raw.startsWith("http://") && !raw.startsWith("https://")) raw = `https://${raw}`;
  const parsed = urlparse(raw);
  if (hostname(parsed) !== "open.spotify.com") return null;
  let parts = parsed.path.split("/").filter(Boolean);
  if (parts[0]?.startsWith("intl-")) parts = parts.slice(1);
  if (parts[0] === "embed") parts = parts.slice(1);
  if (parts.length >= 2 && ID_RE.test(parts[1] as string)) return [parts[0] as string, parts[1] as string];
  return null;
}

export function parseEntity(kind: string, html: string): SpotifyItem {
  const m = NEXT_DATA_RE.exec(html);
  if (!m) throw new SpotifyError("Spotify page has no track data (page layout changed?)");
  let entity: unknown;
  try {
    entity = JSON.parse(m[1] as string)["props"]["pageProps"]["state"]["data"]["entity"];
  } catch {
    entity = undefined;
  }
  if (!isDict(entity)) throw new SpotifyError("nothing found at this link (wrong ID, or Spotify changed its page)");

  let name = String(entity["name"] || entity["title"] || "").trim();
  const list = (v: unknown): unknown[] => (Array.isArray(v) ? v : []);
  if (kind === "track") {
    const artists = list(entity["artists"]).filter(isDict).filter((a) => a["name"]).map((a) => String(a["name"]).trim());
    if (!name) throw new SpotifyError("Spotify track has no title");
    return { kind, name, tracks: [new SpotifyTrack(name, artists)] };
  }

  const tracks: SpotifyTrack[] = [];
  for (const item of list(entity["trackList"])) {
    if (!isDict(item)) continue;
    if ((item["entityType"] ?? "track") !== "track") continue; // podcast episodes inside playlists
    const title = String(item["title"] || "").trim();
    if (!title) continue;
    const artists = String(item["subtitle"] || "").replace(/\u00a0/g, " ").split(",").map((a) => a.trim()).filter(Boolean);
    tracks.push(new SpotifyTrack(title, artists));
  }
  if (!tracks.length) throw new SpotifyError(`no tracks found in this Spotify ${kind}`);
  if (kind === "artist") name = `${name || "artist"}: top tracks`;
  return { kind, name: name || kind, tracks };
}

type Fetch = typeof fetch;

/** Resolve a Spotify link to its title and track list. Throws SpotifyError. */
export async function resolveSpotify(value: string, fetchFn: Fetch = fetch): Promise<SpotifyItem> {
  const signal = AbortSignal.timeout(TIMEOUT_MS);
  const get = (url: string): Promise<Response> =>
    fetchFn(url, { headers: { "User-Agent": USER_AGENT, "Accept-Language": "en" }, redirect: "follow", signal });
  let kind: string, id: string, html: string;
  try {
    let parsed = parseSpotifyLink(value);
    if (!parsed) {
      let url = value.trim();
      if (!url.startsWith("http://") && !url.startsWith("https://")) url = `https://${url}`;
      const resp = await get(url);
      parsed = parseSpotifyLink(resp.url);
      if (!parsed) {
        // Some short links land on an HTML page that redirects via JS/meta.
        const m = OPEN_URL_IN_TEXT_RE.exec(await resp.text());
        if (!m) throw new SpotifyError("could not expand the Spotify short link");
        parsed = [m[1] as string, m[2] as string];
      }
    }
    [kind, id] = parsed;
    if (UNSUPPORTED_KINDS.has(kind)) throw new SpotifyError("podcasts and audiobooks are not supported");
    if (!SUPPORTED_KINDS.has(kind)) throw new SpotifyError(`unsupported Spotify link type: ${kind}`);

    const resp = await get(`https://open.spotify.com/embed/${kind}/${id}`);
    if (resp.status === 404) throw new SpotifyError(`Spotify ${kind} not found (private or deleted?)`);
    if (resp.status !== 200) throw new SpotifyError(`Spotify returned HTTP ${resp.status}`);
    html = await resp.text();
  } catch (e) {
    if (e instanceof SpotifyError) throw e;
    throw new SpotifyError(`could not reach Spotify (${e instanceof Error ? e.name : "error"})`);
  }

  const item = parseEntity(kind, html);
  log.info(`Spotify ${kind} ${id} resolved: ${JSON.stringify(item.name)}, ${item.tracks.length} track(s)`);
  return item;
}
