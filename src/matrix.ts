// Matrix plumbing for the bot on @vector-im/matrix-bot-sdk: credentials, a client with a hardened
// sync loop, several rooms, invites, history, encrypted sending, logging.
//
// Derived from the scrobbler's src/matrix.ts (with room state, room names and rate-limit retries). This is the ONLY module that imports the SDK: everything else talks to
// the `MatrixPort` interface at the bottom, so the library can be swapped.
//
// Why a subclass: the stock MatrixClient sync loop (a) stores the sync token BEFORE it
// processes the batch, so one exception loses the rest of the batch, (b) retries a failing
// sync forever, even on 401, (c) would replay room history on a fresh device unannounced, and
// (d) nests a promise per sync (`return promiseWhile()` inside an async function). The loop below
// fixes those; everything else is the library's.
import { chmodSync, existsSync, mkdirSync, readFileSync, renameSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import {
  EncryptedRoomEvent, LogLevel, LogService, MatrixAuth, MatrixClient, RustSdkCryptoStorageProvider, SimpleFsStorageProvider,
} from "@vector-im/matrix-bot-sdk";
import type { ILogger, RustSdkCryptoStoreType } from "@vector-im/matrix-bot-sdk";
import { sleep } from "./aio.ts";
import { errText, logLine, makeLogger } from "./log.ts";

// ---------------------------------------------------------------- logging

export { errText };

function fmtArgs(args: unknown[]): string {
  return args.map((a) => (typeof a === "string" ? a : errText(a))).join(" ");
}

class SdkLogger implements ILogger {
  trace(): void {}
  debug(): void {}
  info(module: string, ...a: unknown[]): void { logLine("INFO", `sdk.${module}`, fmtArgs(a)); }
  warn(module: string, ...a: unknown[]): void { logLine("WARNING", `sdk.${module}`, fmtArgs(a)); }
  error(module: string, ...a: unknown[]): void {
    // the SDK reports every 404 it asks for on purpose (no encryption state in a plain room, no account data)
    const text = fmtArgs(a);
    logLine(text.includes("M_NOT_FOUND") ? "DEBUG" : "ERROR", `sdk.${module}`, text);
  }
}

export function setupSdkLogging(): void {
  LogService.setLogger(new SdkLogger());
  LogService.setLevel(LogLevel.INFO);
}

// ---------------------------------------------------------------- credentials / paths

export interface Credentials {
  user_id: string;
  device_id: string;
  access_token: string;
  homeserver: string;
}

export function credentialsPath(dataDir: string): string {
  return join(dataDir, "credentials.json");
}

export function loadCredentials(dataDir: string): Credentials {
  const p = credentialsPath(dataDir);
  const c = JSON.parse(readFileSync(p, "utf8")) as Partial<Credentials>;
  for (const k of ["user_id", "device_id", "access_token"] as const) {
    if (typeof c[k] !== "string" || !c[k]) throw new Error(`${p}: field ${k} missing`);
  }
  return { homeserver: "https://matrix.org", ...c } as Credentials;
}

// 0600 file in a 0700 directory, written through a temp file so a crash never leaves half a file
export function saveCredentials(dataDir: string, c: Credentials): void {
  mkdirSync(dataDir, { recursive: true, mode: 0o700 });
  chmodSync(dataDir, 0o700);
  const p = credentialsPath(dataDir);
  const tmp = `${p}.tmp`;
  writeFileSync(tmp, JSON.stringify(c, null, 2) + "\n", { mode: 0o600 });
  chmodSync(tmp, 0o600);
  renameSync(tmp, p);
}

export function credentialsExist(dataDir: string): boolean {
  return existsSync(credentialsPath(dataDir));
}

// ---------------------------------------------------------------- events

export interface RawEvent {
  type: string;
  event_id: string;
  sender: string;
  origin_server_ts?: number;
  content: Record<string, unknown>;
  [k: string]: unknown;
}

const SEND_ATTEMPTS_5XX = 4;
const RETRY_STATUS = new Set([502, 503, 504]);

/** nio waited out 429 and tried again for as long as it took; the bot-sdk doesn't retry at all. */
export async function withRetries<T>(fn: () => Promise<T>, stopped: AbortSignal, what: string): Promise<T> {
  let failures = 0;
  for (;;) {
    try {
      return await fn();
    } catch (e) {
      const err = e as { statusCode?: number; errcode?: string; retryAfterMs?: number; body?: { retry_after_ms?: number } };
      let wait: number;
      if (err?.statusCode === 429 || err?.errcode === "M_LIMIT_EXCEEDED") {
        wait = err.retryAfterMs ?? err.body?.retry_after_ms ?? 5000;
      } else if (RETRY_STATUS.has(err?.statusCode ?? 0) && ++failures < SEND_ATTEMPTS_5XX) {
        wait = 2000 * failures;
      } else {
        throw e;
      }
      if (stopped.aborted) throw e;
      makeLogger("matrix").warn(`${what} delayed by the homeserver (HTTP ${err.statusCode}), retrying in ${Math.round(wait)} ms`);
      await sleep(wait, stopped);
    }
  }
}

export function isAuthError(e: unknown): boolean {
  const s = (e as { statusCode?: unknown } | null)?.statusCode;
  return s === 401;
}

// Bounded set of event ids already acted upon (a retried batch must not run a command twice)
export class SeenSet {
  private readonly ids = new Set<string>();
  private readonly max: number;
  constructor(max = 2000) {
    this.max = max;
  }
  // true if the id is new (and now remembered)
  claim(id: string): boolean {
    if (this.ids.has(id)) return false;
    this.ids.add(id);
    if (this.ids.size > this.max) this.ids.delete(this.ids.values().next().value as string);
    return true;
  }
}

// ---------------------------------------------------------------- client

const SYNC_BACKOFF_MIN_MS = 5000;
const SYNC_BACKOFF_MAX_MS = 15000;
// A batch that keeps failing is retried this often, then dropped with an ERROR (never silently)
const MAX_BATCH_FAILURES = 5;
const SYNC_FILTER = { room: { timeline: { limit: 100 } }, presence: { types: [] } };

export class BotClient extends MatrixClient {
  /** True while the first batch of a fresh sync (no stored token) is processed: room history, not news. */
  replaying = false;
  /** Called on a fatal condition (401); the process should exit. */
  onFatal: (reason: string) => void = () => {};
  /** Resolves once the first sync batch has been processed (or the loop gave up). */
  readonly firstBatch: Promise<void>;
  private resolveFirst: () => void = () => {};
  private stopped = false;
  private wake: (() => void) | null = null;
  private busy: Promise<void> = Promise.resolve();
  private readonly log = makeLogger("sync");

  constructor(...args: ConstructorParameters<typeof MatrixClient>) {
    super(...args);
    this.firstBatch = new Promise<void>((r) => { this.resolveFirst = r; });
  }

  override stop(): void {
    this.stopped = true;
    this.wake?.();
    super.stop();
  }

  /** Resolves when no batch is being processed. */
  idle(): Promise<void> {
    return this.busy;
  }

  protected override startSyncInternal(): Promise<void> {
    void this.syncLoop().catch((e) => {
      // syncLoop catches everything itself; this is the last line of defence
      this.log.error("sync loop died", e);
      this.onFatal("sync loop died");
    });
    return Promise.resolve();
  }

  private sleep(ms: number): Promise<void> {
    return new Promise((resolve) => {
      const t = setTimeout(() => { this.wake = null; resolve(); }, ms);
      this.wake = () => { clearTimeout(t); this.wake = null; resolve(); };
    });
  }

  private async syncLoop(): Promise<void> {
    let token = (await this.storageProvider.getSyncToken()) as string | null;
    const failures = new Map<string, number>();
    while (!this.stopped) {
      let raw: { next_batch?: string; rooms?: { join?: Record<string, { timeline?: { limited?: boolean } }> } };
      try {
        raw = await this.doSync(token as string);
      } catch (e) {
        if (this.stopped) return;
        if (isAuthError(e)) {
          this.log.error("sync rejected with 401 (access token invalid or device removed)", e);
          this.resolveFirst();
          this.onFatal("access token rejected (401)");
          return;
        }
        this.log.error("sync failed, retrying", e);
        await this.sleep(SYNC_BACKOFF_MIN_MS + Math.random() * (SYNC_BACKOFF_MAX_MS - SYNC_BACKOFF_MIN_MS));
        continue;
      }
      const next = raw?.next_batch;
      if (typeof next !== "string") {
        this.log.error("sync response without next_batch, retrying");
        await this.sleep(SYNC_BACKOFF_MIN_MS);
        continue;
      }
      const initial = !token;
      let done: () => void = () => {};
      this.busy = new Promise<void>((r) => { done = r; });
      try {
        this.replaying = initial;
        if (initial) this.log.info("first sync of this device: events in it are room history, not news");
        for (const [roomId, room] of Object.entries(raw.rooms?.join ?? {})) {
          if (!initial && room.timeline?.limited) this.log.warn(`timeline of ${roomId} was limited: events may be missing`);
        }
        await this.processSync(raw);
        if (initial) this.log.info("first sync processed");
        failures.delete(next);
        token = next;
        await this.storageProvider.setSyncToken(token);
        this.resolveFirst();
      } catch (e) {
        const n = (failures.get(next) ?? 0) + 1;
        failures.set(next, n);
        if (n >= MAX_BATCH_FAILURES) {
          this.log.error(`batch ${next} failed ${n} times, DROPPING it (some events may be lost)`, e);
          failures.delete(next);
          token = next;
          await this.storageProvider.setSyncToken(token);
          this.resolveFirst();
        } else {
          this.log.error(`processing batch failed (attempt ${n}/${MAX_BATCH_FAILURES}), will retry`, e);
          await this.sleep(SYNC_BACKOFF_MIN_MS);
        }
      } finally {
        this.replaying = false;
        done();
      }
    }
  }
}

export interface ClientParts {
  client: BotClient;
  creds: Credentials;
}

export function createClient(dataDir: string, homeserverOverride?: string): ClientParts {
  const creds = loadCredentials(dataDir);
  const homeserver = homeserverOverride || creds.homeserver;
  mkdirSync(dataDir, { recursive: true, mode: 0o700 });
  const storage = new SimpleFsStorageProvider(join(dataDir, "sync-storage.json"));
  // 0 = StoreType.Sqlite (a const enum in the typings, not usable from stripped TS)
  const crypto = new RustSdkCryptoStorageProvider(join(dataDir, "crypto"), 0 as RustSdkCryptoStoreType);
  const client = new BotClient(homeserver, creds.access_token, storage, crypto);
  return { client, creds };
}

// ---------------------------------------------------------------- the port the bots use

export interface RoomEventMeta {
  /** The event came with the first sync of a fresh device: room history, not news. */
  history: boolean;
}

/**
 * Everything the bot logic needs from Matrix, for any number of rooms. This module is the only one
 * that imports the bot-sdk; the bots talk to this interface, so the library can be swapped.
 */
export interface MatrixPort {
  readonly userId: string;
  readonly deviceId: string;
  readonly homeserver: string;
  readonly accessToken: string;
  /**
   * Called for every event of every joined room (decrypted when the key was there; an
   * `m.room.encrypted` event means it could not be decrypted yet). Never throws into the library.
   */
  onRoomEvent(handler: (roomId: string, ev: RawEvent, meta: RoomEventMeta) => void): void;
  /** Called when the bot is invited to a room (`inviter` = sender of the invite). Never throws into the library. */
  onInvite(handler: (roomId: string, inviter: string) => void): void;
  /** Called when the bot is no longer in a room (left, kicked, banned). */
  onLeave(handler: (roomId: string) => void): void;
  /** Verify identity, prepare crypto, upload device keys (so the device can be cross-signed), without syncing yet. */
  prepare(): Promise<void>;
  /** Start syncing; resolves after the first batch (what happened while the bot was down) is processed. */
  start(): Promise<void>;
  joinedRooms(): Promise<string[]>;
  join(roomId: string): Promise<string>;
  /** The room's current state events. */
  roomState(roomId: string): Promise<RawEvent[]>;
  /** What a client would show as the room's name. */
  roomName(roomId: string): Promise<string>;
  /**
   * Send an event: encrypted in an encrypted room, plain in a plain one. Rejects instead of sending
   * in clear when the room's encryption state can't be established.
   */
  send(roomId: string, type: string, content: Record<string, unknown>, signal?: AbortSignal): Promise<string>;
  /**
   * React to an event. Sent as a plain m.reaction, like Element does: the emoji is readable by the server
   * either way, and Element shows a removed encrypted reaction as a stray "Message deleted" line.
   */
  react(roomId: string, eventId: string, emoji: string): Promise<string>;
  /**
   * Upload a picture for a message in this room, encrypted if the room is. Returns what goes into the
   * event's content: `url`, or `file` in an encrypted room.
   */
  uploadImage(roomId: string, data: Buffer, mimetype: string): Promise<{ url: string } | { file: Record<string, unknown> }>;
  redact(roomId: string, eventId: string): Promise<void>;
  setTyping(roomId: string, on: boolean, timeoutMs: number): Promise<void>;
  /** Decrypt an m.room.encrypted event of the room (rejects while the key is missing). */
  decrypt(roomId: string, ev: RawEvent): Promise<RawEvent>;
  /**
   * The latest `limit` events of the room, newest first, decrypted where the key is there
   * (`undecryptable` counts the others, which are left out).
   */
  history(roomId: string, limit: number): Promise<{ events: RawEvent[]; undecryptable: number }>;
  stop(): void;
  idle(): Promise<void>;
  /** Set by the bot; called on an unrecoverable condition (401). */
  onFatal: (reason: string) => void;
}

const enc = encodeURIComponent;

class SdkSession implements MatrixPort {
  readonly userId: string;
  readonly deviceId: string;
  readonly homeserver: string;
  readonly accessToken: string;
  private readonly client: BotClient;
  private readonly creds: Credentials;
  private readonly encrypted = new Set<string>(); // rooms known to be encrypted (it can't be switched off)
  private readonly stopped = new AbortController();

  constructor(dataDir: string, homeserver?: string) {
    const { client, creds } = createClient(dataDir, homeserver);
    this.client = client;
    this.creds = creds;
    this.userId = creds.user_id;
    this.deviceId = creds.device_id;
    this.homeserver = (homeserver || creds.homeserver).replace(/\/+$/, "");
    this.accessToken = creds.access_token;
  }

  get onFatal(): (reason: string) => void { return this.client.onFatal; }
  set onFatal(f: (reason: string) => void) { this.client.onFatal = f; }

  onRoomEvent(handler: (roomId: string, ev: RawEvent, meta: RoomEventMeta) => void): void {
    const log = makeLogger("events");
    this.client.on("room.event", (roomId: string, ev: RawEvent) => {
      try {
        handler(roomId, ev, { history: this.client.replaying });
      } catch (e) {
        log.error("event handler failed", e);
      }
    });
  }

  onInvite(handler: (roomId: string, inviter: string) => void): void {
    const log = makeLogger("events");
    this.client.on("room.invite", (roomId: string, ev: { sender?: string }) => {
      try {
        handler(roomId, String(ev?.sender ?? ""));
      } catch (e) {
        log.error("invite handler failed", e);
      }
    });
  }

  onLeave(handler: (roomId: string) => void): void {
    const log = makeLogger("events");
    this.client.on("room.leave", (roomId: string) => {
      try {
        handler(roomId);
      } catch (e) {
        log.error("leave handler failed", e);
      }
    });
  }

  async prepare(): Promise<void> {
    const who = await this.client.getWhoAmI();
    if (who.user_id !== this.creds.user_id || who.device_id !== this.creds.device_id) {
      throw new Error(`credentials say ${this.creds.user_id}/${this.creds.device_id}, server says ${who.user_id}/${who.device_id}`);
    }
    await this.client.crypto.prepare();
    if (!this.client.crypto.isReady) throw new Error("crypto is not ready");
  }

  async start(): Promise<void> {
    await this.prepare();
    await this.client.start(SYNC_FILTER);
    await this.client.firstBatch;
  }

  joinedRooms(): Promise<string[]> {
    return this.client.getJoinedRooms();
  }

  join(roomId: string): Promise<string> {
    return this.client.joinRoom(roomId);
  }

  async roomState(roomId: string): Promise<RawEvent[]> {
    return (await this.client.getRoomState(roomId)) as unknown as RawEvent[];
  }

  async roomName(roomId: string): Promise<string> {
    const state = await this.roomState(roomId);
    const text = (type: string, field: string): string => {
      const v = state.find((e) => e.type === type && e["state_key"] === "")?.content?.[field];
      return typeof v === "string" ? v : "";
    };
    const explicit = text("m.room.name", "name") || text("m.room.canonical_alias", "alias");
    if (explicit) return explicit;
    const others = state
      .filter((e) => e.type === "m.room.member" && e["state_key"] !== this.userId && ["join", "invite"].includes(String(e.content["membership"])))
      .map((e) => String(e.content["displayname"] || e["state_key"]))
      .sort();
    if (!others.length) return "Empty Room";
    if (others.length === 1) return others[0] as string;
    return others.length === 2 ? `${others[0]} and ${others[1]}` : `${others[0]} and ${others.length - 1} others`;
  }

  private async isEncrypted(roomId: string): Promise<boolean> {
    if (this.encrypted.has(roomId)) return true;
    try {
      await this.client.getRoomStateEventContent(roomId, "m.room.encryption", "");
    } catch (e) {
      if ((e as { errcode?: string })?.errcode === "M_NOT_FOUND") return false;
      throw new Error(`could not read the encryption state of ${roomId}: ${errText(e)}`);
    }
    this.encrypted.add(roomId);
    return true;
  }

  async send(roomId: string, type: string, content: Record<string, unknown>, signal?: AbortSignal): Promise<string> {
    const stop = signal ? AbortSignal.any([signal, this.stopped.signal]) : this.stopped.signal;
    if (await this.isEncrypted(roomId)) {
      const crypto = this.client.crypto;
      // The SDK would send in clear if its own view of the room said "not encrypted": check it agrees
      if (!crypto?.isReady || !(await crypto.isRoomEncrypted(roomId))) {
        throw new Error(`room ${roomId} is encrypted but the crypto layer disagrees, refusing to send`);
      }
      return withRetries(() => this.client.sendEvent(roomId, type, content), stop, `sending ${type}`);
    }
    return withRetries(() => this.client.sendRawEvent(roomId, type, content), stop, `sending ${type}`);
  }

  react(roomId: string, eventId: string, emoji: string): Promise<string> {
    return this.client.sendRawEvent(roomId, "m.reaction", { "m.relates_to": { rel_type: "m.annotation", event_id: eventId, key: emoji } });
  }

  async uploadImage(roomId: string, data: Buffer, mimetype: string): Promise<{ url: string } | { file: Record<string, unknown> }> {
    if (!(await this.isEncrypted(roomId))) return { url: await this.client.uploadContent(data, mimetype, "cover.jpg") };
    const encrypted = await this.client.crypto.encryptMedia(data);
    const url = await this.client.uploadContent(encrypted.buffer, "application/octet-stream");
    return { file: { ...encrypted.file, url } };
  }

  async redact(roomId: string, eventId: string): Promise<void> {
    await this.client.redactEvent(roomId, eventId);
  }

  async setTyping(roomId: string, on: boolean, timeoutMs: number): Promise<void> {
    await this.client.setTyping(roomId, on, timeoutMs);
  }

  async decrypt(roomId: string, ev: RawEvent): Promise<RawEvent> {
    const dec = await this.client.crypto.decryptRoomEvent(new EncryptedRoomEvent(ev as never), roomId);
    return dec.raw as unknown as RawEvent;
  }

  async history(roomId: string, limit: number): Promise<{ events: RawEvent[]; undecryptable: number }> {
    const r = (await this.client.doRequest("GET", `/_matrix/client/v3/rooms/${enc(roomId)}/messages`, { dir: "b", limit })) as { chunk?: RawEvent[] };
    const events: RawEvent[] = [];
    let undecryptable = 0;
    for (const ev of r.chunk ?? []) {
      if (ev.type !== "m.room.encrypted") {
        events.push(ev);
        continue;
      }
      try {
        events.push(await this.decrypt(roomId, ev));
      } catch {
        undecryptable++;
      }
    }
    return { events, undecryptable };
  }

  stop(): void {
    this.stopped.abort();
    this.client.stop();
  }
  idle(): Promise<void> { return this.client.idle(); }
}

export function openSession(dataDir: string, homeserver?: string): MatrixPort {
  return new SdkSession(dataDir, homeserver);
}

/** Password login for the setup script; returns what has to be stored. */
export async function passwordLogin(homeserver: string, userId: string, password: string, deviceName: string): Promise<Credentials> {
  const loggedIn = await new MatrixAuth(homeserver).passwordLogin(userId, password, deviceName);
  const who = await loggedIn.getWhoAmI();
  if (!who.device_id) throw new Error("server did not return a device id");
  return { user_id: who.user_id, device_id: who.device_id, access_token: loggedIn.accessToken, homeserver };
}

/** Create the Olm account and upload the device keys (so the device can be cross-signed right away). */
export async function uploadDeviceKeys(dataDir: string, homeserver: string): Promise<void> {
  const { client } = createClient(dataDir, homeserver);
  await client.crypto.prepare();
}

// ---------------------------------------------------------------- tasks / lifecycle

/** Runs jobs one after the other, in the order they were queued, each behind an error boundary. */
export class SerialQueue {
  private tail: Promise<void> = Promise.resolve();
  private pending = 0;
  private readonly log = makeLogger("queue");
  push(label: string, fn: () => Promise<void>): void {
    this.pending++;
    this.tail = this.tail.then(async () => {
      try {
        await fn();
      } catch (e) {
        this.log.error(`unhandled error in ${label}`, e);
      } finally {
        this.pending--;
      }
    });
  }
  get size(): number { return this.pending; }
  async drain(timeoutMs: number): Promise<boolean> {
    const timeout = new Promise<boolean>((r) => setTimeout(() => r(false), timeoutMs).unref());
    return Promise.race([this.tail.then(() => true), timeout]);
  }
}

/** Fire-and-forget with an error boundary; remembers running tasks so shutdown can wait for them. */
export class TaskRunner {
  private readonly running = new Set<Promise<void>>();
  private readonly log = makeLogger("task");
  run(label: string, fn: () => Promise<void>): void {
    const p: Promise<void> = (async () => {
      try {
        await fn();
      } catch (e) {
        this.log.error(`unhandled error in task ${label}`, e);
      }
    })().finally(() => this.running.delete(p));
    this.running.add(p);
  }
  async drain(timeoutMs: number): Promise<boolean> {
    const all = Promise.allSettled([...this.running]).then(() => true);
    const timeout = new Promise<boolean>((r) => setTimeout(() => r(false), timeoutMs).unref());
    return Promise.race([all, timeout]);
  }
}

export function installProcessGuards(onFatal: (reason: string) => void): void {
  const log = makeLogger("process");
  process.on("unhandledRejection", (reason) => {
    // Library code (e.g. crypto room tracking) can leave floating promises; do not crash on them
    log.error("unhandled promise rejection (continuing)", reason);
  });
  process.on("uncaughtException", (e) => {
    log.error("uncaught exception", e);
    onFatal("uncaught exception");
  });
}
