// Restore the account's cross-signing private keys from Matrix secret storage (4S), with the recovery key
// (port of matrix_bot_common/restore_keys.py). For an account whose keys were set up in Element ("Set up
// recovery") or by an earlier install whose data/cross_signing_keys.json is gone or stale: the bot can't
// sign its device without them. Prints only public key prefixes.
//
//   node src/restore_keys.ts          (Docker: docker compose run --rm -it musicbot node src/restore_keys.ts)
import {
  createDecipheriv, createHmac, hkdfSync, timingSafeEqual,
} from "node:crypto";
import { existsSync, renameSync, chmodSync } from "node:fs";
import { join } from "node:path";
import { ALLOW_RESET_ENV, KEYS_FILE, b64, publicFromSeed, saveLocalKeys, unb64 } from "./cross_signing.ts";
import { DATA_DIR, SDK_DIR } from "./config.ts";
import { credentialsExist, loadCredentials, setupSdkLogging } from "./matrix.ts";
import { ask } from "./prompt.ts";

const B58 = "123456789ABCDEFGHJKLMNPQRSTUVWXYZabcdefghijkmnopqrstuvwxyz";
const SECRETS: Record<string, string> = {
  master: "m.cross_signing.master", self_signing: "m.cross_signing.self_signing", user_signing: "m.cross_signing.user_signing",
};
const USER_AGENT = "matrix-element-call-musicbot restore_keys";

/** A problem to report to the user; nothing has been changed. */
export class Abort extends Error {}

export function decodeRecoveryKey(text: string): Buffer {
  const s = text.replace(/\s+/g, "");
  if (!s || [...s].some((ch) => !B58.includes(ch))) throw new Abort("That doesn't look like a recovery key (unexpected characters).");
  let n = 0n;
  for (const ch of s) n = n * 58n + BigInt(B58.indexOf(ch));
  let hex = n.toString(16);
  if (hex.length % 2) hex = `0${hex}`;
  const body = n === 0n ? Buffer.alloc(0) : Buffer.from(hex, "hex");
  const zeros = s.length - s.replace(/^1+/, "").length;
  const raw = Buffer.concat([Buffer.alloc(zeros), body]);
  if (raw.length !== 35 || raw[0] !== 0x8b || raw[1] !== 0x01) throw new Abort("That doesn't look like a recovery key (wrong length or prefix).");
  let parity = 0;
  for (const b of raw) parity ^= b;
  if (parity) throw new Abort("Recovery key parity check failed (typo?).");
  return raw.subarray(2, 34);
}

function derive(key: Buffer, name: string): { aes: Buffer; mac: Buffer } {
  const okm = Buffer.from(hkdfSync("sha256", key, Buffer.alloc(32), Buffer.from(name, "utf8"), 64));
  return { aes: okm.subarray(0, 32), mac: okm.subarray(32) };
}

const macEqual = (a: Buffer, b: Buffer): boolean => a.length === b.length && timingSafeEqual(a, b);

export interface Encrypted { iv: string; ciphertext: string; mac: string }

export function decryptSecret(key: Buffer, name: string, enc: Encrypted): Buffer {
  const { aes, mac } = derive(key, name);
  const ct = Buffer.from(enc.ciphertext, "base64");
  if (!macEqual(createHmac("sha256", mac).update(ct).digest(), unb64(enc.mac))) throw new Abort(`Secret ${name} doesn't decrypt with this key (bad MAC).`);
  const d = createDecipheriv("aes-256-ctr", aes, Buffer.from(enc.iv, "base64"));
  return Buffer.concat([d.update(ct), d.final()]);
}

/** The MAC of 32 zero bytes under the key, which secret storage's description carries to check a key. */
export function checkKey(key: Buffer, desc: { iv?: string; mac?: string }): boolean {
  if (!desc.iv || !desc.mac) return true;
  const { aes, mac } = derive(key, "");
  const d = createDecipheriv("aes-256-ctr", aes, Buffer.from(desc.iv, "base64")); // CTR: encrypt == decrypt
  const ct = Buffer.concat([d.update(Buffer.alloc(32)), d.final()]);
  return macEqual(createHmac("sha256", mac).update(ct).digest(), unb64(desc.mac));
}

export type RestoreResult = "restored" | "fresh" | "no_secret_storage" | "skipped";

/**
 * Write data/cross_signing_keys.json from secret storage. "fresh": the account has no cross-signing keys yet
 * (the bot creates them on first start); "no_secret_storage": it has keys but no secret storage, so only a reset
 * helps; "skipped": askKey returned an empty string. Throws Abort, with nothing changed, on any problem.
 */
export async function restore(
  homeserver: string, token: string, dataDir: string, askKey: () => Promise<string>, out: (s: string) => void = console.log,
): Promise<RestoreResult> {
  async function api(method: string, path: string, body?: unknown): Promise<Record<string, unknown> | null> {
    let resp: Response;
    try {
      resp = await fetch(homeserver.replace(/\/+$/, "") + path, {
        method, body: body === undefined ? undefined : JSON.stringify(body), signal: AbortSignal.timeout(30_000),
        headers: { Authorization: `Bearer ${token}`, "Content-Type": "application/json", "User-Agent": USER_AGENT },
      });
    } catch (e) {
      throw new Abort(`Can't reach ${homeserver}: ${e instanceof Error ? e.message : String(e)}`);
    }
    if (resp.status === 404) return null;
    if (resp.status === 401) throw new Abort("The homeserver rejected the bot's access token (logged out?).");
    if (!resp.ok) throw new Abort(`${method} ${path}: HTTP ${resp.status}`);
    return (await resp.json()) as Record<string, unknown>;
  }

  const userId = (await api("GET", "/_matrix/client/v3/account/whoami"))?.["user_id"] as string;
  const accountData = (kind: string): Promise<Record<string, unknown> | null> =>
    api("GET", `/_matrix/client/v3/user/${encodeURIComponent(userId)}/account_data/${encodeURIComponent(kind)}`);
  const queryKeys = async (): Promise<Record<string, unknown>> =>
    (await api("POST", "/_matrix/client/v3/keys/query", { device_keys: { [userId]: [] } })) ?? {};
  const serverKey = (q: Record<string, unknown>, name: string): string | null => {
    const keys = (((q[`${name}_keys`] as Record<string, { keys?: Record<string, string> }> | undefined)?.[userId])?.keys) ?? {};
    return Object.values(keys)[0] ?? null;
  };

  const def = await accountData("m.secret_storage.default_key");
  if (!def || !("key" in def)) {
    const q = await queryKeys();
    return Object.keys(SECRETS).some((n) => serverKey(q, n)) ? "no_secret_storage" : "fresh";
  }
  const keyId = def["key"] as string;
  const desc = ((await accountData(`m.secret_storage.key.${keyId}`)) ?? {}) as { iv?: string; mac?: string };
  out(`${userId}: secret storage key ${keyId}`);

  const text = await askKey();
  if (!text.trim()) return "skipped";
  const key = decodeRecoveryKey(text);
  if (!checkKey(key, desc)) throw new Abort("Wrong recovery key for this account's secret storage."); // before decrypting anything

  const q = await queryKeys();
  const serverPub: Record<string, string | null> = {};
  for (const n of Object.keys(SECRETS)) serverPub[n] = serverKey(q, n);
  if (!Object.values(serverPub).every(Boolean)) throw new Abort("The server has no complete cross-signing key set for this account.");

  const priv: Record<string, Buffer> = {};
  const pub: Record<string, string> = {};
  for (const [name, secret] of Object.entries(SECRETS)) {
    const stored = ((await accountData(secret))?.["encrypted"] as Record<string, Encrypted> | undefined)?.[keyId];
    if (!stored) throw new Abort(`Secret storage has no ${secret} for key ${keyId}.`);
    priv[name] = unb64(decryptSecret(key, secret, stored).toString("utf8"));
    pub[name] = b64(publicFromSeed(priv[name] as Buffer));
    const ok = pub[name] === serverPub[name];
    out(`  ${name}: ${(pub[name] as string).slice(0, 8)}… server ${(serverPub[name] as string).slice(0, 8)}… ${ok ? "OK" : "MISMATCH"}`);
    if (!ok) throw new Abort("Secret storage holds keys that don't match the server.");
  }

  const old = join(dataDir, KEYS_FILE);
  if (existsSync(old)) {
    const d = new Date();
    const stale = join(dataDir, `${KEYS_FILE}.stale-${d.getFullYear()}${String(d.getMonth() + 1).padStart(2, "0")}${String(d.getDate()).padStart(2, "0")}`);
    renameSync(old, stale);
    chmodSync(stale, 0o600);
    out(`Old file kept as ${stale.split("/").pop()}`);
  }
  saveLocalKeys(dataDir, {
    master_sk: priv["master"] as Buffer, self_signing_sk: priv["self_signing"] as Buffer, user_signing_sk: priv["user_signing"] as Buffer,
    master_pub: pub["master"] as string, self_signing_pub: pub["self_signing"] as string, user_signing_pub: pub["user_signing"] as string,
  });
  out(`Wrote ${old} (mode 600). The bot signs its device with it on start.`);
  return "restored";
}

async function main(): Promise<number> {
  setupSdkLogging();
  if (!credentialsExist(SDK_DIR)) {
    console.error(`No login in ${SDK_DIR}. Run the setup first (node src/setup.ts).`);
    return 1;
  }
  const creds = loadCredentials(SDK_DIR);
  try {
    const result = await restore(creds.homeserver, creds.access_token, DATA_DIR, () => ask("Recovery key (not shown): ", true));
    if (result === "fresh") throw new Abort("The account has no cross-signing keys yet: the bot creates them on first start.");
    if (result === "no_secret_storage") {
      throw new Abort("The account has cross-signing keys but no secret storage (no recovery set up), so they can't be restored. " +
        `Replace them: start the bot once with ${ALLOW_RESET_ENV}=1.`);
    }
    if (result === "skipped") throw new Abort("No recovery key given.");
    console.log("Restart the bot if it is running.");
    return 0;
  } catch (e) {
    console.error(`${e instanceof Abort ? e.message : String(e)}\nNothing changed.`);
    return 1;
  }
}

if (process.argv[1] && import.meta.filename === process.argv[1]) {
  main().then((c) => process.exit(c), (e) => { console.error(String(e)); process.exit(1); });
}
