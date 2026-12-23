// data/playback_state.json: what each room was playing, so it can go on after the bot left an empty call,
// restarted or crashed. Written atomically, readable by the owner only.
import { readFileSync, renameSync } from "node:fs";
import { writePrivateJson } from "./config.ts";
import { errText, makeLogger } from "./log.ts";
import { isDict } from "./pycompat.ts";
import type { Track } from "./track_meta.ts";

const log = makeLogger("playback_state");

/** A playlist or saved queue that was still loading, as a 2.1 development version saved it. Now such tracks wait in the queue
 *  itself (`unloaded`), and this is only read. */
export interface PendingLoad {
  name: string;
  sources: string[];
  info: [string, Track][];
  dedupe: boolean;
  label: string;
}

export interface SavedRoom {
  current: Track | null;
  /** seconds into the current track */
  position: number;
  queue: Track[];
  pending: PendingLoad | null;
  loop: "off" | "track" | "queue";
  /** who paused; only a person's pause outlives the call */
  pausedBy: "person" | "auto" | null;
  /** ms: last seen in the call, or when the bot left it empty */
  at: number;
  /** may the bot go back by itself (false after a person's `leave`) */
  wait: boolean;
  /** rooms whose commands control this call (`join <room>`) */
  controlRooms: string[];
}

/** A "now playing" message still to be marked as played. */
export interface NowPlaying {
  roomId: string;
  eventId: string;
  title: string;
}

const isMessage = (v: unknown): v is NowPlaying =>
  isDict(v) && typeof v["roomId"] === "string" && typeof v["eventId"] === "string" && typeof v["title"] === "string";

/** The messages of the saved state; an unreadable file is `loadState`'s business. */
export function loadNowPlaying(path: string): NowPlaying[] {
  try {
    const data: unknown = JSON.parse(readFileSync(path, "utf8"));
    const list = isDict(data) ? data["nowPlaying"] : null;
    return Array.isArray(list) ? list.filter(isMessage) : [];
  } catch {
    return [];
  }
}

const isTrack = (v: unknown): v is Track => isDict(v) && typeof v["title"] === "string";

function isRoom(v: unknown): v is SavedRoom {
  if (!isDict(v)) return false;
  const p = v["pending"];
  return (v["current"] === null || isTrack(v["current"])) && Array.isArray(v["queue"]) && v["queue"].every(isTrack) &&
    typeof v["position"] === "number" && typeof v["at"] === "number" && Array.isArray(v["controlRooms"]) &&
    (p === null || (isDict(p) && Array.isArray(p["sources"]) && Array.isArray(p["info"])));
}

/** What has played in each room, newest last (for `prev`). Beside the rooms, as a room with nothing to
 *  continue has no entry there; files of older versions don't have it. */
export function loadPlayed(path: string): Map<string, Track[]> {
  try {
    const data: unknown = JSON.parse(readFileSync(path, "utf8"));
    const played = isDict(data) ? data["played"] : null;
    if (!isDict(played)) return new Map();
    return new Map(Object.entries(played).map(([room, list]) => [room, Array.isArray(list) ? list.filter(isTrack) : []]));
  } catch {
    return new Map();
  }
}

/** A copy without what is only valid for this process (stream URLs expire). */
export function savedTrack(track: Track): Track {
  const { stream_url: _url, active_source: _active, stream_file_retry_done: _retry, ...rest } = track;
  return rest;
}

/** The saved rooms. A file that can't be understood is moved aside, never a reason not to start. */
export function loadState(path: string): Map<string, SavedRoom> {
  let data: unknown;
  try {
    data = JSON.parse(readFileSync(path, "utf8"));
    const rooms = isDict(data) ? data["rooms"] : null;
    if (!isDict(rooms) || !Object.values(rooms).every(isRoom)) throw new Error("unexpected content");
    return new Map(Object.entries(rooms) as [string, SavedRoom][]);
  } catch (e) {
    if ((e as NodeJS.ErrnoException).code === "ENOENT") return new Map();
    const aside = `${path}.corrupt`;
    log.warn(`Could not read ${path} (${errText(e)}), moving it to ${aside}`);
    try {
      renameSync(path, aside);
    } catch (renameError) {
      log.warn(`Could not move it: ${errText(renameError)}`);
    }
    return new Map();
  }
}

export function saveState(
  path: string, rooms: Map<string, SavedRoom>, nowPlaying: NowPlaying[] = [], played: Map<string, Track[]> = new Map(),
): void {
  try {
    writePrivateJson(path, {
      version: 1, rooms: Object.fromEntries(rooms), ...(nowPlaying.length ? { nowPlaying } : {}),
      ...(played.size ? { played: Object.fromEntries(played) } : {}),
    });
  } catch (e) {
    log.warn(`Could not write ${path}: ${errText(e)}`);
  }
}
