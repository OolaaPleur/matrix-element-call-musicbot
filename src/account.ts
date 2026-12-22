// Plain Matrix client-server calls of the setup scripts (port of scripts/_matrix.py), and the call
// worker's own device.
import { existsSync, readFileSync, readdirSync, readlinkSync, rmSync } from "node:fs";
import { randomBytes } from "node:crypto";
import { join, sep } from "node:path";
import { ROOT, readJsonDict, writePrivateJson } from "./config.ts";
import { errText } from "./log.ts";

// Cloudflare in front of some homeservers (matrix.org) rejects unknown clients.
const USER_AGENT = "matrix-element-call-musicbot";
export const WORKER_DEVICE_NAME = "musicbot call worker";

export class MatrixError extends Error {
  readonly status: number;
  readonly errcode: string;
  constructor(status: number, errcode: string, message: string) {
    super(`HTTP ${status} ${errcode} ${message}`.trim());
    this.status = status;
    this.errcode = errcode;
  }
}

export async function request(method: string, url: string, o: { body?: unknown; token?: string } = {}): Promise<Record<string, unknown>> {
  const resp = await fetch(url, {
    method, signal: AbortSignal.timeout(30_000), body: o.body === undefined ? undefined : JSON.stringify(o.body),
    headers: {
      "Content-Type": "application/json", Accept: "application/json", "User-Agent": USER_AGENT,
      ...(o.token ? { Authorization: `Bearer ${o.token}` } : {}),
    },
  });
  let data: unknown = {};
  try { data = await resp.json(); } catch { /* no body */ }
  const dict = (typeof data === "object" && data !== null ? data : {}) as Record<string, unknown>;
  if (!resp.ok) throw new MatrixError(resp.status, String(dict["errcode"] ?? ""), String(dict["error"] ?? ""));
  return dict;
}

/** Client API base URL for a server name via .well-known; falls back to https://<server name>. */
export async function discoverHomeserver(serverName: string): Promise<string> {
  try {
    const r = await request("GET", `https://${serverName}/.well-known/matrix/client`);
    const base = (r["m.homeserver"] as { base_url?: string } | undefined)?.base_url;
    if (base) return base.replace(/\/+$/, "");
  } catch { /* fall through */ }
  return `https://${serverName}`;
}

export async function passwordLoginAllowed(homeserver: string): Promise<boolean> {
  const flows = ((await request("GET", `${homeserver}/_matrix/client/v3/login`))["flows"] ?? []) as { type?: string }[];
  return flows.some((f) => f.type === "m.login.password");
}

export interface LoginReply { user_id: string; device_id: string; access_token: string }

export async function login(
  homeserver: string, userId: string, password: string, o: { deviceName?: string; deviceId?: string } = {},
): Promise<LoginReply> {
  return (await request("POST", `${homeserver}/_matrix/client/v3/login`, {
    body: {
      type: "m.login.password", identifier: { type: "m.id.user", user: userId }, password,
      ...(o.deviceName ? { initial_device_display_name: o.deviceName } : {}),
      ...(o.deviceId ? { device_id: o.deviceId } : {}),
    },
  })) as unknown as LoginReply;
}

export const logout = (homeserver: string, token: string): Promise<unknown> =>
  request("POST", `${homeserver}/_matrix/client/v3/logout`, { body: {}, token });

/** PIDs of this checkout's bot (main.ts, or the Python main.py) or call worker (join_call.js) on this
 *  machine; a bot in another container isn't visible. */
export function botProcesses(root: string = ROOT): number[] {
  const pids: number[] = [];
  let names: string[] = [];
  try { names = readdirSync("/proc").filter((n) => /^\d+$/.test(n)); } catch { return pids; }
  for (const name of names) {
    try {
      if (Number(name) === process.pid) continue;
      const cwd = readlinkSync(`/proc/${name}/cwd`);
      if (cwd !== root && !cwd.startsWith(root + sep)) continue;
      const args = readFileSync(`/proc/${name}/cmdline`, "utf8").split("\0");
      if (args.some((a) => /(^|\/)(main\.ts|main\.py|join_call\.js)$/.test(a))) pids.push(Number(name));
    } catch { /* gone or not ours */ }
  }
  return pids;
}

/**
 * Log the call worker's own device in and write data/worker_device.json; returns its device ID. Media
 * keys travel as Olm-encrypted to-device messages, so the call worker needs a device with its own Olm
 * identity. Never prints the token or the store key.
 */
export async function createWorkerDevice(
  dataDir: string, homeserver: string, userId: string, password: string, o: { replace?: boolean; say?: (s: string) => void } = {},
): Promise<string> {
  const say = o.say ?? console.log;
  const deviceFile = join(dataDir, "worker_device.json");
  const storeName = "worker_crypto_store.v8";
  let old: Record<string, unknown> | null = null;
  if (existsSync(deviceFile)) {
    old = readJsonDict(deviceFile);
    if (!o.replace) throw new Error(`${deviceFile} exists (device ${String(old["device_id"])}); use --replace for a new one`);
  }
  let reply: LoginReply;
  try {
    reply = await login(homeserver, userId, password, { deviceName: WORKER_DEVICE_NAME });
  } catch (e) {
    throw new Error(`Worker device login failed: ${errText(e)}`);
  }
  if (reply.user_id !== userId) throw new Error(`logged in as ${reply.user_id}, expected ${userId}`);
  writePrivateJson(deviceFile, {
    user_id: userId, device_id: reply.device_id, access_token: reply.access_token, store_key: randomBytes(32).toString("hex"),
  });
  // The old store holds the old device's Olm identity: useless for the new one.
  for (const f of readdirSync(dataDir)) if (f === storeName || f.startsWith(`${storeName}.`)) rmSync(join(dataDir, f), { force: true });
  if (old && typeof old["access_token"] === "string") {
    // Logging out deletes the old device (and its keys) on the server.
    try {
      await logout(homeserver, old["access_token"]);
      say(`Old worker device ${String(old["device_id"])} logged out`);
    } catch (e) {
      if (!(e instanceof MatrixError && e.status === 401)) say(`Couldn't log out the old worker device ${String(old["device_id"])}: ${errText(e)}`);
    }
  }
  return reply.device_id;
}
