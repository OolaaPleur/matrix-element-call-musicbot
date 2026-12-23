// data/saved_queues.json (port of saved_queues.py), written byte for byte like the Python bot did.
import { closeSync, existsSync, fsyncSync, mkdirSync, openSync, readFileSync, renameSync, rmSync, writeSync } from "node:fs";
import { basename, dirname, join } from "node:path";
import { codePointCompare, getOwn, isDict, jsonAscii, setOwn } from "./pycompat.ts";

export interface SavedTrack {
  source_url: string;
  title?: string | null;
  duration?: number | null;
  /** an endless stream: resolved, never downloaded */
  radio?: "stream" | "live";
}

interface Data {
  rooms: Record<string, unknown>;
  [k: string]: unknown;
}

export class SavedQueueStore {
  private readonly file: string;

  constructor(file: string) {
    this.file = file;
    mkdirSync(dirname(file), { recursive: true });
  }

  private loadAll(forWrite = false): Data {
    if (!existsSync(this.file)) return { rooms: {} };
    let data: unknown = null;
    try {
      data = JSON.parse(readFileSync(this.file, "utf8"));
    } catch (e) {
      if (!(e instanceof SyntaxError)) throw e;
    }
    if (!isDict(data)) {
      // Reading: behave as empty. Writing: refuse, or the next save would
      // replace every saved queue with just the new one.
      if (forWrite) throw new Error(`saved queues file ${this.file} is unreadable; fix or move it first`);
      return { rooms: {} };
    }
    if (!isDict(data["rooms"])) data["rooms"] = {};
    return data as Data;
  }

  private saveAll(data: Data): void {
    mkdirSync(dirname(this.file), { recursive: true });
    const tmp = join(dirname(this.file), `.${basename(this.file)}.${process.pid}.tmp`);
    const fd = openSync(tmp, "w", 0o600);
    try {
      writeSync(fd, jsonAscii(data));
      fsyncSync(fd);
    } finally {
      closeSync(fd);
    }
    try {
      renameSync(tmp, this.file);
    } finally {
      rmSync(tmp, { force: true });
    }
  }

  private room(data: Data, roomId: string): Record<string, unknown> | null {
    const room = getOwn(data.rooms, roomId) ?? {};
    return isDict(room) ? room : null;
  }

  listNames(roomId: string): string[] {
    const room = this.room(this.loadAll(), roomId);
    return room ? Object.keys(room).sort(codePointCompare) : [];
  }

  saveQueue(roomId: string, name: string, tracks: SavedTrack[]): void {
    const data = this.loadAll(true);
    let room = getOwn(data.rooms, roomId) as Record<string, unknown> | undefined;
    if (room === undefined) {
      room = {};
      setOwn(data.rooms, roomId, room);
    }
    setOwn(room, name, { tracks });
    this.saveAll(data);
  }

  hasQueue(roomId: string, name: string): boolean {
    const room = this.room(this.loadAll(), roomId);
    return room !== null && Object.hasOwn(room, name);
  }

  loadQueue(roomId: string, name: string): SavedTrack[] | null {
    const room = this.room(this.loadAll(), roomId);
    const entry = room ? getOwn(room, name) : undefined;
    if (!isDict(entry) || !Array.isArray(entry["tracks"])) return null;
    return entry["tracks"] as SavedTrack[];
  }

  deleteQueue(roomId: string, name: string): boolean {
    const data = this.loadAll(true);
    const room = this.room(data, roomId);
    if (!room || !Object.hasOwn(room, name)) return false;
    delete room[name];
    this.saveAll(data);
    return true;
  }

  renameQueue(roomId: string, oldName: string, newName: string): [boolean, "missing_old" | "new_exists" | "ok"] {
    const data = this.loadAll(true);
    const room = this.room(data, roomId);
    if (!room || !Object.hasOwn(room, oldName)) return [false, "missing_old"];
    if (Object.hasOwn(room, newName)) return [false, "new_exists"];
    setOwn(room, newName, room[oldName]);
    delete room[oldName];
    this.saveAll(data);
    return [true, "ok"];
  }
}
