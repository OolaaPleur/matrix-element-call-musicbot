// Matrix cross-signing bootstrap (port of matrix_bot_common/cross_signing.py): the bot signs its own
// device with the account's self-signing key on every start, so users can trust it (green shield)
// without comparing emoji. Same data/cross_signing_keys.json format as the Python bot.
// ensureCrossSigning never throws: a failure is logged and the bot keeps running with the device unsigned.
import {
  createPrivateKey, createPublicKey, generateKeyPairSync, sign as edSign, verify as edVerify, type KeyObject,
} from "node:crypto";
import { chmodSync, closeSync, existsSync, fsyncSync, mkdirSync, openSync, readFileSync, renameSync, rmSync, statSync, writeSync } from "node:fs";
import { join } from "node:path";
import { errText, makeLogger } from "./log.ts";

const log = makeLogger("cross_signing");

const PENDING_FILE = "cross_signing_pending.json";
export const KEYS_FILE = "cross_signing_keys.json";
const UIA_TYPE = "org.matrix.cross_signing_reset";
const DEFAULT_APPROVAL_URL = "https://account.matrix.org/account/?action=org.matrix.cross_signing_reset";
// A UIA session doesn't live forever; an older pending file would only block the normal checks.
const PENDING_MAX_AGE_S = 24 * 3600;
// Replacing the account's cross-signing keys un-verifies the bot everywhere, so when the
// server already has keys the bot can't use, it only does that if explicitly allowed.
export const ALLOW_RESET_ENV = "CROSS_SIGNING_ALLOW_RESET";
const RESTORE_HINT =
  "If the account has a recovery key (set up in Element), restore the keys: run `node src/restore_keys.ts` " +
  "(Docker: `docker compose run --rm -it musicbot node src/restore_keys.ts`), then restart the bot. " +
  `Without a recovery key, set ${ALLOW_RESET_ENV}=1 to replace the account's keys.`;
const SK_FIELDS = ["master_sk", "self_signing_sk", "user_signing_sk"] as const;
const USER_AGENT = "matrix-element-call-musicbot";

// ---- encodings and Ed25519 on node:crypto

export const b64 = (b: Buffer): string => b.toString("base64").replace(/=+$/, "");
export const unb64 = (s: string): Buffer => Buffer.from(s.replace(/-/g, "+").replace(/_/g, "/"), "base64");

const PKCS8_PREFIX = Buffer.from("302e020100300506032b657004220420", "hex");
const SPKI_PREFIX = Buffer.from("302a300506032b6570032100", "hex");

const privateKey = (seed: Buffer): KeyObject => createPrivateKey({ key: Buffer.concat([PKCS8_PREFIX, seed]), format: "der", type: "pkcs8" });
const publicKey = (raw: Buffer): KeyObject => createPublicKey({ key: Buffer.concat([SPKI_PREFIX, raw]), format: "der", type: "spki" });

export function publicFromSeed(seed: Buffer): Buffer {
  return (createPublicKey(privateKey(seed)).export({ format: "der", type: "spki" }) as Buffer).subarray(-32);
}

// Canonical JSON (sorted keys, no whitespace), as the Matrix spec wants it signed
function canonical(v: unknown): string {
  if (Array.isArray(v)) return `[${v.map(canonical).join(",")}]`;
  if (typeof v === "object" && v !== null) {
    const o = v as Record<string, unknown>;
    return `{${Object.keys(o).sort().map((k) => `${JSON.stringify(k)}:${canonical(o[k])}`).join(",")}}`;
  }
  return JSON.stringify(v);
}

const signObj = (seed: Buffer, obj: unknown): string => b64(edSign(null, Buffer.from(canonical(obj), "utf8"), privateKey(seed)));

function writePrivate(path: string, data: unknown): void {
  const tmp = `${path}.tmp`;
  const fd = openSync(tmp, "w", 0o600);
  try {
    chmodSync(tmp, 0o600);
    writeSync(fd, JSON.stringify(data, null, 2));
    fsyncSync(fd); // a power cut right after the rename mustn't leave an empty keys file
  } finally {
    closeSync(fd);
  }
  renameSync(tmp, path);
}

// ---- keys

export interface CrossSigningKeys {
  master_sk: Buffer;
  self_signing_sk: Buffer;
  user_signing_sk: Buffer;
  master_pub: string;
  self_signing_pub: string;
  user_signing_pub: string;
}

const keysToDict = (k: CrossSigningKeys): Record<string, string> => ({
  master_sk: b64(k.master_sk), self_signing_sk: b64(k.self_signing_sk), user_signing_sk: b64(k.user_signing_sk),
  master_pub: k.master_pub, self_signing_pub: k.self_signing_pub, user_signing_pub: k.user_signing_pub,
});

function keysFromDict(d: Record<string, unknown>): CrossSigningKeys {
  const out: Record<string, unknown> = {};
  for (const f of ["master_sk", "self_signing_sk", "user_signing_sk", "master_pub", "self_signing_pub", "user_signing_pub"]) {
    const v = d[f];
    if (typeof v !== "string" || !v) throw new Error(`missing ${f}`);
    out[f] = (SK_FIELDS as readonly string[]).includes(f) ? unb64(v) : v;
  }
  return out as unknown as CrossSigningKeys;
}

export function generateKeys(userId: string): { keys: CrossSigningKeys; payload: Record<string, Record<string, unknown>> } {
  const seeds: Record<string, Buffer> = {};
  const pubs: Record<string, string> = {};
  for (const usage of ["master", "self_signing", "user_signing"]) {
    const { privateKey: pk } = generateKeyPairSync("ed25519");
    const seed = (pk.export({ format: "der", type: "pkcs8" }) as Buffer).subarray(-32);
    seeds[usage] = seed;
    pubs[usage] = b64(publicFromSeed(seed));
  }
  const payload: Record<string, Record<string, unknown>> = {};
  for (const usage of ["master", "self_signing", "user_signing"]) {
    const pub = pubs[usage] as string;
    const obj: Record<string, unknown> = { user_id: userId, usage: [usage], keys: { [`ed25519:${pub}`]: pub } };
    if (usage !== "master") obj["signatures"] = { [userId]: { [`ed25519:${pubs["master"]}`]: signObj(seeds["master"] as Buffer, obj) } };
    payload[`${usage}_key`] = obj;
  }
  const keys: CrossSigningKeys = {
    master_sk: seeds["master"] as Buffer, self_signing_sk: seeds["self_signing"] as Buffer, user_signing_sk: seeds["user_signing"] as Buffer,
    master_pub: pubs["master"] as string, self_signing_pub: pubs["self_signing"] as string, user_signing_pub: pubs["user_signing"] as string,
  };
  return { keys, payload };
}

export function loadLocalKeys(dataDir: string): CrossSigningKeys | null {
  const path = join(dataDir, KEYS_FILE);
  if (!existsSync(path)) return null;
  try {
    return keysFromDict(JSON.parse(readFileSync(path, "utf8")));
  } catch (e) {
    log.error(`Cross-signing: failed to load local keys: ${errText(e)}`);
    return null;
  }
}

export function saveLocalKeys(dataDir: string, keys: CrossSigningKeys): void {
  mkdirSync(dataDir, { recursive: true });
  const path = join(dataDir, KEYS_FILE);
  writePrivate(path, keysToDict(keys));
  log.info(`Cross-signing: private keys saved to ${path}`);
}

interface Pending { session_id: string; created_at?: number; payload: Record<string, unknown>; keys: CrossSigningKeys }

function loadPending(dataDir: string): Pending | null {
  const path = join(dataDir, PENDING_FILE);
  if (!existsSync(path)) return null;
  let problem: string | null = null;
  let p: (Record<string, unknown> & { keys?: never }) | null = null;
  try {
    p = JSON.parse(readFileSync(path, "utf8"));
    if (!p || typeof p["session_id"] !== "string" || typeof p["payload"] !== "object" || p["payload"] === null) throw new Error("missing session_id or payload");
    keysFromDict(p);
  } catch (e) {
    problem = `unreadable (${e instanceof Error ? e.message : String(e)})`;
  }
  if (!problem && p) {
    const created = typeof p["created_at"] === "number" ? (p["created_at"] as number) : statSync(path).mtimeMs / 1000;
    if (Date.now() / 1000 - created > PENDING_MAX_AGE_S) problem = "older than a day";
  }
  if (problem || !p) {
    renameSync(path, `${path}.expired`);
    log.warn(`Cross-signing: pending approval is ${problem}, moved to ${PENDING_FILE}.expired and ignored`);
    return null;
  }
  return { session_id: p["session_id"] as string, created_at: p["created_at"] as number, payload: p["payload"] as Record<string, unknown>, keys: keysFromDict(p) };
}

function savePending(dataDir: string, sessionId: string, payload: unknown, keys: CrossSigningKeys): void {
  writePrivate(join(dataDir, PENDING_FILE), { session_id: sessionId, created_at: Date.now() / 1000, payload, ...keysToDict(keys) });
}

// ---- server

type Json = Record<string, unknown>;

async function call(homeserver: string, token: string, method: string, path: string, body?: unknown): Promise<{ status: number; data: Json }> {
  const resp = await fetch(`${homeserver.replace(/\/+$/, "")}${path}`, {
    method,
    headers: { Authorization: `Bearer ${token}`, "Content-Type": "application/json", "User-Agent": USER_AGENT },
    body: body === undefined ? undefined : JSON.stringify(body),
    signal: AbortSignal.timeout(30_000),
  });
  const text = await resp.text();
  let data: unknown = null;
  try { data = JSON.parse(text); } catch { /* not JSON */ }
  return { status: resp.status, data: typeof data === "object" && data !== null && !Array.isArray(data) ? (data as Json) : { raw: text.slice(0, 200) } };
}

/** The keys/query response; throws on anything but HTTP 200 (an error response has no master_keys,
 *  which would read as "no keys on the server" and start a key reset). */
export async function queryServer(homeserver: string, token: string, userId: string): Promise<Json> {
  const { status, data } = await call(homeserver, token, "POST", "/_matrix/client/v3/keys/query", { device_keys: { [userId]: [] } });
  if (status !== 200) throw new Error(`keys/query returned HTTP ${status}: ${JSON.stringify(data)}`);
  return data;
}

async function uploadSigningKeys(homeserver: string, token: string, payload: unknown, auth?: unknown): Promise<[boolean, string | null, string | null]> {
  const body = { ...(payload as object), ...(auth ? { auth } : {}) };
  const { status, data } = await call(homeserver, token, "POST", "/_matrix/client/v3/keys/device_signing/upload", body);
  if (status === 200) return [true, null, null];
  if (status === 401 && data["session"]) {
    const params = (data["params"] ?? {}) as Record<string, { url?: string }>;
    const url = Object.values(params).find((v) => typeof v === "object" && v && "url" in v)?.url ?? null;
    return [false, String(data["session"]), url];
  }
  log.error(`Cross-signing upload unexpected response ${status}: ${JSON.stringify(data)}`);
  return [false, null, null];
}

const dev = (serverData: Json, userId: string, deviceId: string): Json | undefined =>
  ((serverData["device_keys"] as Json | undefined)?.[userId] as Json | undefined)?.[deviceId] as Json | undefined;

export function verifyDeviceSig(serverData: Json, userId: string, deviceId: string, ssPub: string): boolean {
  const device = dev(serverData, userId, deviceId);
  if (!device) return false;
  const sig = (((device["signatures"] as Json | undefined)?.[userId]) as Json | undefined)?.[`ed25519:${ssPub}`];
  if (typeof sig !== "string") return false;
  const { signatures: _s, unsigned: _u, ...toVerify } = device;
  try {
    return edVerify(null, Buffer.from(canonical(toVerify), "utf8"), publicKey(unb64(ssPub)), unb64(sig));
  } catch {
    return false;
  }
}

export async function signDevice(homeserver: string, token: string, userId: string, deviceId: string, ssSeed: Buffer, serverData: Json): Promise<boolean> {
  const ssPub = b64(publicFromSeed(ssSeed));
  const device = dev(serverData, userId, deviceId);
  if (!device) {
    log.error(`Cross-signing: device ${deviceId} not found in server keys query`);
    return false;
  }
  const { signatures: _s, unsigned: _u, ...toSign } = device;
  const existing = ((device["signatures"] as Json | undefined)?.[userId] ?? {}) as Json;
  const signed = { ...device, signatures: { [userId]: { ...existing, [`ed25519:${ssPub}`]: signObj(ssSeed, toSign) } } };
  const { status, data } = await call(homeserver, token, "POST", "/_matrix/client/v3/keys/signatures/upload", { [userId]: { [deviceId]: signed } });
  if (status === 200 && !(data["failures"] && Object.keys(data["failures"] as object).length)) return true;
  log.error(`Cross-signing: signature upload failed ${status}: ${JSON.stringify(data)}`);
  return false;
}

function logApprovalNeeded(userId: string, url: string | null): void {
  log.warn(
    "Cross-signing: the server needs the account owner to approve replacing the keys.\n" +
    `  -> Visit: ${url ?? DEFAULT_APPROVAL_URL}\n  Log in as the BOT account: ${userId}\n  Then restart the bot to complete setup.`,
  );
}

async function finish(homeserver: string, token: string, userId: string, deviceId: string, dataDir: string, keys: CrossSigningKeys): Promise<void> {
  saveLocalKeys(dataDir, keys);
  rmSync(join(dataDir, PENDING_FILE), { force: true });
  const serverData = await queryServer(homeserver, token, userId);
  if (await signDevice(homeserver, token, userId, deviceId, keys.self_signing_sk, serverData)) {
    log.info(`Cross-signing: fully set up, device ${deviceId} signed`);
  }
}

async function uploadNewKeys(homeserver: string, token: string, userId: string, deviceId: string, dataDir: string): Promise<void> {
  const { keys, payload } = generateKeys(userId);
  const [ok, sessionId, url] = await uploadSigningKeys(homeserver, token, payload);
  if (ok) await finish(homeserver, token, userId, deviceId, dataDir, keys);
  else if (sessionId) {
    savePending(dataDir, sessionId, payload, keys);
    logApprovalNeeded(userId, url);
  } else log.error("Cross-signing: key upload failed, skipping");
}

export interface CrossSigningArgs { homeserver: string; token: string; userId: string; deviceId: string; dataDir: string }

/** Ensures cross-signing keys exist and the current device is validly signed. Never throws. */
export async function ensureCrossSigning(a: CrossSigningArgs): Promise<void> {
  try {
    await ensure(a);
  } catch (e) {
    log.warn(`Cross-signing: skipped after an error: ${errText(e)}`);
  }
}

async function ensure({ homeserver, token, userId, deviceId, dataDir }: CrossSigningArgs): Promise<void> {
  mkdirSync(dataDir, { recursive: true });

  // --- A key replacement from a previous startup is waiting for approval ---
  const pending = loadPending(dataDir);
  if (pending) {
    log.info("Cross-signing: pending approval found — attempting UIA completion");
    const [ok, sessionId, url] = await uploadSigningKeys(homeserver, token, pending.payload, { type: UIA_TYPE, session: pending.session_id });
    if (ok) {
      log.info("Cross-signing: approval accepted, keys uploaded");
      await finish(homeserver, token, userId, deviceId, dataDir, pending.keys);
    } else if (sessionId) logApprovalNeeded(userId, url);
    else log.warn("Cross-signing: completing the pending approval failed (see above), will retry next start");
    return;
  }

  const serverData = await queryServer(homeserver, token, userId);
  const pub = (name: string): string | null => {
    const keys = (((serverData[`${name}_keys`] as Json | undefined)?.[userId] as Json | undefined)?.["keys"] ?? {}) as Record<string, string>;
    return Object.values(keys)[0] ?? null;
  };
  const serverPub = { master: pub("master"), self_signing: pub("self_signing"), user_signing: pub("user_signing") };

  // --- No keys on the server: a fresh account, set it up ---
  if (!serverPub.master && !serverPub.self_signing && !serverPub.user_signing) {
    log.info("Cross-signing: no keys on server, generating new keypairs and uploading");
    await uploadNewKeys(homeserver, token, userId, deviceId, dataDir);
    return;
  }

  const ssPub = serverPub.self_signing;
  const local = loadLocalKeys(dataDir);
  // The local file can be stale: the account's keys were reset later (e.g. from Element).
  let problem: string | null;
  if (!(serverPub.master && serverPub.self_signing && serverPub.user_signing)) problem = "the server has an incomplete cross-signing key set";
  else if (local === null) problem = `no ${KEYS_FILE}`;
  else if (local.self_signing_pub !== ssPub) problem = `${KEYS_FILE} is stale (self-signing key ${local.self_signing_pub.slice(0, 8)}… locally, ${(ssPub ?? "").slice(0, 8)}… on the server)`;
  else problem = null;

  if (ssPub && verifyDeviceSig(serverData, userId, deviceId, ssPub)) {
    log.info(`Cross-signing: device ${deviceId} already validly signed, nothing to do`);
    if (problem) (local === null ? log.info : log.warn)(`Cross-signing: ${problem}, so a new device couldn't be signed. ${RESTORE_HINT}`);
    return;
  }

  if (problem === null && local) {
    log.info(`Cross-signing: signing device ${deviceId}`);
    if (await signDevice(homeserver, token, userId, deviceId, local.self_signing_sk, serverData)) {
      log.info(`Cross-signing: device ${deviceId} signed and signature uploaded successfully`);
    } else log.error(`Cross-signing: failed to sign device ${deviceId}`);
    return;
  }

  // --- Device unsigned and no usable private keys ---
  if (process.env[ALLOW_RESET_ENV] === "1") {
    log.warn(`Cross-signing: device ${deviceId} NOT signed, ${problem}; ${ALLOW_RESET_ENV}=1, replacing the account's keys`);
    await uploadNewKeys(homeserver, token, userId, deviceId, dataDir);
    return;
  }
  log.warn(`Cross-signing: device ${deviceId} NOT signed, ${problem}. ${RESTORE_HINT}`);
}
