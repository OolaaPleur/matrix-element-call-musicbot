// Artist/track metadata of a yt-dlp result, for chat messages and scrobbler events (port of track_meta.py).
import { urlparse } from "./pycompat.ts";

export interface Track {
  title?: string | null;
  artist?: string | null;
  track?: string | null;
  album?: string | null;
  channel?: string | null;
  uploader?: string | null;
  duration?: number | null;
  source_url?: string | null;
  file?: string | null;
  stream_url?: string | null;
  non_cacheable?: boolean;
  /** picture URL for the cover */
  thumbnail?: string;
  /** what the worker is playing for this track right now (file path or stream URL) */
  active_source?: string;
  stream_file_retry_done?: boolean;
  /** an endless stream: no duration, no file, no scrobbling. `stream` = a radio URL, `live` = a
   *  broadcast resolved by yt-dlp. */
  radio?: "stream" | "live";
  /** waits in the queue but is not loaded yet (a playlist, a saved queue): only source and what is known */
  unloaded?: true;
  /** its title as far as known, for the web page only (`queue` in the chat lists the source, as before) */
  shown?: string;
  /** what it came with: for the duplicate check once loaded, and to report failures */
  batch?: { name: string; label: string; dedupe: boolean };
}

export function detectSource(url: string): "youtube_music" | "youtube" | "other" {
  const host = urlparse(url).netloc.toLowerCase();
  if (host === "music.youtube.com") return "youtube_music";
  if (["youtube.com", "www.youtube.com", "youtu.be", "m.youtube.com"].includes(host)) return "youtube";
  return "other";
}

const NOISE_RE = /\s*[([][^)\]]*(?:official|video|audio|lyrics?|hd|4k|remaster(?:ed)?|live|music\s*video|mv|visualizer|explicit|clean|extended)[^)\]]*[)\]]\s*/gi;
const TOPIC_SUFFIX_RE = /\s*-\s*Topic\s*$/i;

function cleanTitle(title: string): string {
  let prev: string | null = null;
  let cur = title;
  while (prev !== cur) {
    prev = cur;
    cur = cur.replace(NOISE_RE, " ").trim();
  }
  cur = cur.replace(TOPIC_SUFFIX_RE, "").trim();
  return cur.replace(/^[ -]+|[ -]+$/g, "");
}

/** [artist, track, album, quality] where quality is "high" or "low". */
export function extractMetadata(info: Track): [string, string, string, "high" | "low"] {
  const ytArtist = (info.artist || "").trim();
  const ytTrack = (info.track || "").trim();
  const ytAlbum = (info.album || "").trim();
  if (ytArtist && ytTrack) return [ytArtist, ytTrack, ytAlbum, "high"];

  const title = (info.title || "").trim();
  const i = title.indexOf(" - ");
  if (i >= 0) {
    const artist = title.slice(0, i).replace(TOPIC_SUFFIX_RE, "").trim();
    const track = cleanTitle(title.slice(i + 3));
    if (artist && track) return [artist, track, ytAlbum, "low"];
  }

  const channel = (info.channel || info.uploader || "").trim();
  const cleaned = cleanTitle(title);
  if (channel && cleaned) return [channel.replace(TOPIC_SUFFIX_RE, "").trim(), cleaned, ytAlbum, "low"];

  return ["", "", "", "low"];
}

/** "Artist - Track" for chat messages (same metadata the scrobbler gets), else the raw title. */
export function displayTitle(track: Track | null | undefined): string {
  if (!track) return "";
  const [artist, name] = extractMetadata(track);
  if (artist && name) return `${artist} - ${name}`;
  return String(track.title || "");
}
