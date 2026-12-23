// Who may use the web page: a link per call room with a random token in it. Only its SHA-256 is stored
// (data/web_links.json); the token itself stays in memory, so that the same link can be shown again.
import { createHash, randomBytes, timingSafeEqual } from "node:crypto";
import { readFileSync } from "node:fs";
import type { IncomingMessage } from "node:http";
import { writePrivateJson } from "./config.ts";
import { errText, makeLogger } from "./log.ts";
import { isDict } from "./pycompat.ts";

const log = makeLogger("web");

/** After restarts several links of a room can be alive; more than this and the oldest goes. */
const LINKS_PER_ROOM = 5;

interface Link {
  room: string;
  hash: string;
  expires: number;
  /** the bot left the empty call: dead then, unless it is back before */
  away?: number;
}

export interface Who {
  roomId: string;
  /** which link, to close its streams when it dies */
  hash: string;
}

export const hashToken = (token: string): string => createHash("sha256").update(token).digest("hex");

export class WebLinks {
  private links: Link[] = [];
  private readonly tokens = new Map<string, { token: string; hash: string }>();
  private readonly file: string;
  private readonly hours: number;

  constructor(file: string, hours: number) {
    this.file = file;
    this.hours = hours;
  }

  load(): void {
    try {
      const data: unknown = JSON.parse(readFileSync(this.file, "utf8"));
      const list = isDict(data) && Array.isArray(data["links"]) ? data["links"] : [];
      this.links = list.filter((l): l is Link => isDict(l) && typeof l["room"] === "string" && typeof l["hash"] === "string" &&
        /^[0-9a-f]{64}$/.test(l["hash"]) && typeof l["expires"] === "number" && (l["away"] === undefined || typeof l["away"] === "number"));
    } catch (e) {
      if ((e as NodeJS.ErrnoException).code !== "ENOENT") log.warn(`Could not read ${this.file}: ${errText(e)}`);
    }
    this.sweep();
  }

  private save(): void {
    try {
      writePrivateJson(this.file, { version: 1, links: this.links });
    } catch (e) {
      log.warn(`Could not write ${this.file}: ${errText(e)}`);
    }
  }

  private dead(link: Link): boolean {
    return Date.now() >= Math.min(link.expires, link.away ?? Infinity);
  }

  /** A new link's token. */
  create(roomId: string): string {
    const token = randomBytes(32).toString("base64url");
    const hash = hashToken(token);
    const others = this.links.filter((l) => l.room === roomId);
    for (const old of others.slice(0, Math.max(0, others.length - LINKS_PER_ROOM + 1))) this.links.splice(this.links.indexOf(old), 1);
    this.links.push({ room: roomId, hash, expires: Date.now() + this.hours * 3600_000 });
    this.tokens.set(roomId, { token, hash });
    this.save();
    return token;
  }

  /** The token of the room's newest link, if it still works and this run made it. */
  current(roomId: string): string | null {
    const known = this.tokens.get(roomId);
    return known && this.valid(known.hash) ? known.token : null;
  }

  has(roomId: string): boolean {
    return this.links.some((l) => l.room === roomId && !this.dead(l));
  }

  rooms(): string[] {
    return [...new Set(this.links.map((l) => l.room))];
  }

  valid(hash: string): boolean {
    return this.links.some((l) => l.hash === hash && !this.dead(l));
  }

  revoke(roomId: string): void {
    this.tokens.delete(roomId);
    const before = this.links.length;
    this.links = this.links.filter((l) => l.room !== roomId);
    if (this.links.length !== before) this.save();
  }

  /** The room's links die at `deadline` unless `back` comes first. An earlier deadline stays. */
  away(roomId: string, deadline: number): void {
    let changed = false;
    for (const link of this.links) {
      if (link.room !== roomId || (link.away !== undefined && link.away <= deadline)) continue;
      link.away = deadline;
      changed = true;
    }
    if (changed) this.save();
  }

  /** The bot is in the call again. Links that had already died stay dead. */
  back(roomId: string): void {
    this.sweep();
    let changed = false;
    for (const link of this.links) {
      if (link.room !== roomId || link.away === undefined) continue;
      delete link.away;
      changed = true;
    }
    if (changed) this.save();
  }

  sweep(): void {
    const alive = this.links.filter((l) => !this.dead(l));
    if (alive.length === this.links.length) return;
    this.links = alive;
    this.save();
  }

  /** The one place that decides who gets in: `Authorization: Bearer <token>` of a living link. */
  authorize(request: IncomingMessage): Who | null {
    const given = /^Bearer ([A-Za-z0-9_-]{43})$/.exec(request.headers.authorization ?? "")?.[1];
    if (!given) return null;
    const hash = hashToken(given);
    const wanted = Buffer.from(hash, "hex");
    let found: Who | null = null;
    for (const link of this.links) {
      if (timingSafeEqual(wanted, Buffer.from(link.hash, "hex")) && !this.dead(link)) found = { roomId: link.room, hash };
    }
    return found;
  }
}
