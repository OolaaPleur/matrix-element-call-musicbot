// Helpers for the end-to-end tests against the throwaway Synapse (navi-ts-synapse).
import { spawn, type ChildProcess } from "node:child_process";
import { createHmac, randomBytes } from "node:crypto";
import { mkdtempSync, readFileSync } from "node:fs";
import net from "node:net";
import { homedir, tmpdir } from "node:os";
import { join } from "node:path";
import { BotClient, createClient, saveCredentials, setupSdkLogging, type RawEvent } from "../../src/matrix.ts";

export const HS = process.env["SYNAPSE_URL"] ?? "http://127.0.0.1:18008";
export const SERVER_NAME = "test.local";
const SYNAPSE_CONF = process.env["SYNAPSE_CONF"] ?? join(homedir(), "foss-prep", "navi-ts", "synapse", "homeserver.yaml");

export const sleep = (ms: number): Promise<void> => new Promise((r) => setTimeout(r, ms));

export async function waitFor<T>(what: string, fn: () => T | undefined | null | false, timeoutMs = 20000): Promise<T> {
  const end = Date.now() + timeoutMs;
  for (;;) {
    const v = fn();
    if (v) return v;
    if (Date.now() > end) throw new Error(`timed out waiting for: ${what}`);
    await sleep(100);
  }
}

export async function api(method: string, path: string, token: string | null, body?: unknown): Promise<any> {
  const res = await fetch(HS + path, {
    method,
    headers: { ...(token ? { Authorization: `Bearer ${token}` } : {}), "Content-Type": "application/json" },
    body: body === undefined ? undefined : JSON.stringify(body),
  });
  const text = await res.text();
  let json: any;
  try { json = JSON.parse(text); } catch { json = text; }
  if (!res.ok) throw Object.assign(new Error(`${method} ${path}: ${res.status} ${text}`), { status: res.status, json });
  return json;
}

export function uniq(prefix: string): string {
  return `${prefix}${randomBytes(4).toString("hex")}`;
}

export interface Account { localpart: string; userId: string; password: string; token: string; deviceId: string }

export async function register(localpart: string): Promise<Account> {
  const secret = /registration_shared_secret:\s*"([^"]+)"/.exec(readFileSync(SYNAPSE_CONF, "utf8"))?.[1];
  if (!secret) throw new Error(`no registration_shared_secret in ${SYNAPSE_CONF}`);
  const { nonce } = await api("GET", "/_synapse/admin/v1/register", null);
  const password = randomBytes(12).toString("hex");
  const mac = createHmac("sha1", secret).update(`${nonce}\0${localpart}\0${password}\0notadmin`).digest("hex");
  const r = await api("POST", "/_synapse/admin/v1/register", null, { nonce, username: localpart, password, admin: false, mac });
  return { localpart, userId: r.user_id, password, token: r.access_token, deviceId: r.device_id };
}

export async function freePort(): Promise<number> {
  return new Promise((resolve, reject) => {
    const s = net.createServer();
    s.listen(0, "127.0.0.1", () => {
      const port = (s.address() as net.AddressInfo).port;
      s.close(() => resolve(port));
    });
    s.on("error", reject);
  });
}

export function tmp(prefix: string): string {
  return mkdtempSync(join(tmpdir(), `${prefix}-`));
}

/** A second E2EE client acting as a human (or a stranger) in the rooms. */
export class TestUser {
  readonly client: BotClient;
  readonly userId: string;
  readonly events: RawEvent[] = [];
  readonly token: string;
  readonly deviceId: string;

  readonly account: Account;

  constructor(account: Account, dataDir: string) {
    this.account = account;
    setupSdkLogging();
    saveCredentials(dataDir, { user_id: account.userId, device_id: account.deviceId, access_token: account.token, homeserver: HS });
    this.client = createClient(dataDir, HS).client;
    this.client.syncingTimeout = 2000; // so stop() takes effect quickly
    this.userId = account.userId;
    this.token = account.token;
    this.deviceId = account.deviceId;
    this.client.on("room.event", (roomId: string, ev: RawEvent) => {
      if (this.client.replaying) return;
      this.events.push({ ...ev, room_id: roomId });
    });
  }

  async start(): Promise<void> {
    await this.client.crypto.prepare();
    await this.client.start(null);
    const end = Date.now() + 20000;
    while (!(await this.client.storageProvider.getSyncToken())) {
      if (Date.now() > end) throw new Error("test user: no first sync");
      await sleep(100);
    }
    await sleep(300);
  }

  stop(): void {
    this.client.stop();
  }

  // Megolm key shares (to-device) held back, to simulate a key that arrives after the message
  private held: unknown[] = [];
  private origToDevice: ((req: unknown) => Promise<void>) | null = null;

  holdKeys(): void {
    const eng = (this.client.crypto as unknown as { engine: { processToDeviceRequest(r: unknown): Promise<void> } }).engine;
    if (this.origToDevice) return;
    this.origToDevice = eng.processToDeviceRequest.bind(eng);
    eng.processToDeviceRequest = async (req: unknown) => { this.held.push(req); };
  }

  async releaseKeys(): Promise<number> {
    const eng = (this.client.crypto as unknown as { engine: { processToDeviceRequest(r: unknown): Promise<void> } }).engine;
    const orig = this.origToDevice;
    if (!orig) return 0;
    eng.processToDeviceRequest = orig;
    this.origToDevice = null;
    const n = this.held.length;
    for (const r of this.held.splice(0)) await orig(r);
    return n;
  }

  /** rotateEveryMessage: a new megolm session (and key share) per message, like a fresh Element session */
  async createEncryptedRoom(invite: string[], rotateEveryMessage = false): Promise<string> {
    const r = await api("POST", "/_matrix/client/v3/createRoom", this.token, {
      invite,
      preset: "private_chat",
      initial_state: [
        { type: "m.room.encryption", state_key: "", content: { algorithm: "m.megolm.v1.aes-sha2", ...(rotateEveryMessage ? { rotation_period_msgs: 1 } : {}) } },
        { type: "m.room.history_visibility", state_key: "", content: { history_visibility: "shared" } },
      ],
    });
    return r.room_id;
  }

  async createPlainRoom(invite: string[]): Promise<string> {
    return (await api("POST", "/_matrix/client/v3/createRoom", this.token, { invite, preset: "private_chat" })).room_id;
  }

  send(roomId: string, content: Record<string, unknown>, type = "m.room.message"): Promise<string> {
    return this.client.sendEvent(roomId, type, content);
  }

  text(roomId: string, body: string): Promise<string> {
    return this.send(roomId, { msgtype: "m.text", body });
  }

  /** Decrypted messages (not by this user) in a room, in arrival order. */
  messagesFrom(sender: string, roomId: string): RawEvent[] {
    return this.events.filter((e) => e.sender === sender && e.room_id === roomId && e.type === "m.room.message");
  }
}

export async function joinRoom(token: string, roomId: string): Promise<void> {
  await api("POST", `/_matrix/client/v3/join/${encodeURIComponent(roomId)}`, token, {});
}

/** All non-state events of a room as the SERVER stores them (to prove nothing readable is stored). */
export async function storedEvents(token: string, roomId: string): Promise<Array<{ type: string; content: Record<string, unknown>; state_key?: string; sender: string }>> {
  const r = await api("GET", `/_matrix/client/v3/rooms/${encodeURIComponent(roomId)}/messages?dir=b&limit=200`, token);
  return r.chunk;
}

export interface Proc {
  child: ChildProcess;
  lines: string[];
  exited: Promise<number | null>;
  code: () => number | null | undefined;
  text: () => string;
}

export function runProc(cmd: string, args: string[], env: Record<string, string>, cwd: string, stdin?: string): Proc {
  const child = spawn(cmd, args, { env: { ...process.env, ...env }, cwd, stdio: ["pipe", "pipe", "pipe"] });
  const lines: string[] = [];
  let exitCode: number | null | undefined;
  for (const stream of [child.stdout, child.stderr]) {
    let partial = "";
    stream.setEncoding("utf8");
    stream.on("data", (d: string) => {
      partial += d;
      let i;
      while ((i = partial.indexOf("\n")) >= 0) {
        lines.push(partial.slice(0, i));
        partial = partial.slice(i + 1);
      }
    });
  }
  if (stdin !== undefined) child.stdin.end(stdin);
  const exited = new Promise<number | null>((resolve) => child.on("exit", (c) => { exitCode = c; resolve(c); }));
  return { child, lines, exited, code: () => exitCode, text: () => lines.join("\n") };
}
