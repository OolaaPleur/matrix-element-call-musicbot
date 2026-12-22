// First-time setup of the bot's Matrix account, in one run (port of scripts/setup.py), and the upgrade
// from the Python version.
//
// 1. Login: logs in once with the password (not stored) as a NEW device and keeps the session, device
//    keys and crypto store in data/bot-sdk/. Upgrading from the Python version (data/crypto_store, no
//    data/bot-sdk/) logs in the same account as another device, leaves the Python bot's files as they
//    are and signs the new device with the old cross-signing keys.
// 2. Your Matrix user ID: the bot accepts room invites from it (Enter to skip; more users go into
//    [bot] auto_accept_invites_from).
// 3. Cross-signing: signs the new device with the account's keys (data/cross_signing_keys.json; or asks
//    for the recovery key from Element and restores them).
// 4. The call worker's own device for encrypted call audio. An existing one is kept as it is.
//
// Safe to run again: done steps are skipped, an interrupted run carries on with the same device instead
// of creating another. When everything is done, it offers to change the answers. Stop the bot first.
//
//   docker compose run --rm -it musicbot node src/setup.ts
//   node src/setup.ts                       (without Docker)
//
// The password is asked on the terminal; for a script, give it in MUSICBOT_BOT_PASSWORD or on stdin.
import { existsSync, mkdirSync, readFileSync, readdirSync, renameSync } from "node:fs";
import { join } from "node:path";
import { botProcesses, createWorkerDevice, discoverHomeserver, logout, passwordLoginAllowed, request, MatrixError } from "./account.ts";
import { CREDENTIALS_FILE, DATA_DIR, SDK_DIR, findConfigFile, loadToml, readJsonDict, writePrivateJson } from "./config.ts";
import { ALLOW_RESET_ENV, KEYS_FILE, ensureCrossSigning, loadLocalKeys, queryServer, verifyDeviceSig } from "./cross_signing.ts";
import { errText } from "./log.ts";
import {
  credentialsExist, loadCredentials, passwordLogin, saveCredentials, setupSdkLogging, uploadDeviceKeys, type Credentials,
} from "./matrix.ts";
import { ask } from "./prompt.ts";
import { Abort, restore } from "./restore_keys.ts";
import { isDict } from "./pycompat.ts";

const DEVICE_NAME = "musicbot";
const INDENT = "   ";
const say = (t: string): void => console.log(INDENT + t);
let worked = false; // a step did something on this run
let keysSkipped = false; // the recovery key was skipped: setup isn't complete
const done = (t: string): void => { worked = true; console.log(`${INDENT}✓ ${t}`); };
const already = (t: string): void => console.log(`${INDENT}✓ ${t}`);
const fail = (t: string): never => { throw new Abort(t); };
const yes = async (prompt: string): Promise<boolean> => ["y", "yes"].includes((await ask(`${INDENT}${prompt} [y/N]: `)).trim().toLowerCase());

type Stored = Record<string, unknown>;
const loadStored = (): Stored => readJsonDict(CREDENTIALS_FILE);
const saveStored = (s: Stored): void => writePrivateJson(CREDENTIALS_FILE, s);

function checkUserId(v: string): string {
  if (!v.startsWith("@") || !v.includes(":") || /[ ,]/.test(v)) fail(`A full user ID is needed: @name:server (got ${JSON.stringify(v)})`);
  return v;
}
const userIds = (text: string): string[] => text.replace(/,/g, " ").split(/\s+/).filter(Boolean).map(checkUserId);

/** Asks for the bot's password once, only when a step needs it. */
let password: string | null = null;
async function botPassword(userId: string): Promise<string> {
  password ??= process.env["MUSICBOT_BOT_PASSWORD"] || (await ask(`${INDENT}Bot's password for ${userId} (not shown, not stored): `, true));
  if (!password) fail("Cancelled");
  return password as string;
}

function stamp(): string {
  const d = new Date();
  const p = (n: number): string => String(n).padStart(2, "0");
  return `${d.getFullYear()}${p(d.getMonth() + 1)}${p(d.getDate())}-${p(d.getHours())}${p(d.getMinutes())}${p(d.getSeconds())}`;
}

function moveAside(prefix: string, match: (name: string) => boolean): void {
  const names = existsSync(DATA_DIR) ? readdirSync(DATA_DIR).filter(match) : [];
  if (!names.length) return;
  const dir = `${prefix}-${stamp()}`;
  mkdirSync(join(DATA_DIR, dir), { recursive: true, mode: 0o700 });
  for (const f of names) renameSync(join(DATA_DIR, f), join(DATA_DIR, dir, f));
  say(`The old keys and device are in data/${dir}/`);
}

// What belongs to the bot's account, moved aside when it changes. Saved queues, languages and owners stay.
const isAccountFile = (f: string): boolean =>
  ["bot-sdk", "crypto_store", "device_id", "worker_device.json"].includes(f) || f === KEYS_FILE ||
  f.startsWith(`${KEYS_FILE}.stale-`) || f === "worker_crypto_store.v8" || f.startsWith("worker_crypto_store.v8.");

// ---- 1. login

async function newDevice(userId: string, homeserver: string): Promise<Credentials> {
  say(`Homeserver: ${homeserver}`);
  try {
    if (!(await passwordLoginAllowed(homeserver))) fail("This homeserver doesn't allow password login for bots (no m.login.password).");
    return await passwordLogin(homeserver, userId, await botPassword(userId), DEVICE_NAME);
  } catch (e) {
    if (e instanceof Abort) throw e;
    throw new Abort(`Login failed: ${errText(e)}`);
  }
}

async function saveLogin(stored: Stored, creds: Credentials): Promise<void> {
  saveCredentials(SDK_DIR, creds);
  // data/credentials.json gets the account's name if it has none; a Python install has it, and its
  // access_token and device_id stay as they are.
  if (!stored["homeserver"] || !stored["user_id"]) {
    stored["homeserver"] ||= creds.homeserver;
    stored["user_id"] ||= creds.user_id;
    saveStored(stored);
  }
  done(`Device ${creds.device_id}, saved in data/bot-sdk/`);
  if (process.env["MUSICBOT_SETUP_TEST_ABORT"] === "after-login") throw new Error("aborted after login (test)");
  await uploadDeviceKeys(SDK_DIR, creds.homeserver);
}

async function logOutOldDevices(creds: Credentials): Promise<void> {
  const tokens: [string, string][] = [["bot", creds.access_token]];
  const worker = readJsonDict(join(DATA_DIR, "worker_device.json"))["access_token"];
  if (typeof worker === "string") tokens.push(["call worker", worker]);
  for (const [name, token] of tokens) {
    try {
      await logout(creds.homeserver, token);
      say(`Old ${name} device logged out`);
    } catch (e) {
      say(`Couldn't log the old ${name} device out (${errText(e)}); sign it out in Element`);
    }
  }
}

async function switchAccount(stored: Stored, creds: Credentials): Promise<Credentials> {
  const newId = (await ask(`${INDENT}Enter to keep, or another account's user ID: `)).trim();
  if (!newId || newId === creds.user_id) return creds;
  checkUserId(newId);
  say("The bot's keys and devices belong to its account: the old ones are moved aside and logged");
  say("out, and the next steps set up the new account. Rooms, saved queues and languages stay.");
  if (!(await yes(`Switch the bot to ${newId}?`))) return creds;
  password = null;
  // Log in first, so a failed login changes nothing.
  const fresh = await newDevice(newId, await discoverHomeserver(newId.slice(newId.indexOf(":") + 1)));
  await logOutOldDevices(creds);
  moveAside("previous-account", isAccountFile);
  for (const k of ["access_token", "device_id", "user_id", "homeserver"]) delete stored[k];
  await saveLogin(stored, fresh);
  return fresh;
}

const hasPythonData = (stored: Stored): boolean => existsSync(join(DATA_DIR, "crypto_store")) || typeof stored["access_token"] === "string";

async function stepLogin(stored: Stored, change: boolean): Promise<Credentials> {
  console.log("1. Login");
  if (credentialsExist(SDK_DIR)) {
    const creds = loadCredentials(SDK_DIR);
    let status = 200;
    try {
      await request("GET", `${creds.homeserver}/_matrix/client/v3/account/whoami`, { token: creds.access_token });
    } catch (e) {
      if (!(e instanceof MatrixError)) fail(`Can't reach ${creds.homeserver}: ${errText(e)}`);
      status = (e as MatrixError).status;
    }
    if (status === 200) {
      already(`${change ? "Now" : "Already done"}: ${creds.user_id}, device ${creds.device_id}`);
      await uploadDeviceKeys(SDK_DIR, creds.homeserver); // a no-op, or finishes an interrupted run
      return change ? switchAccount(stored, creds) : creds;
    }
    if (status !== 401) fail(`Checking the saved login failed: HTTP ${status}`);
    say("The saved token no longer works (device logged out?), logging in again.");
    moveAside("previous-device", (f) => f === "bot-sdk"); // its crypto store belongs to the dead device
  } else if (hasPythonData(stored)) {
    say("Found a Python install's data (data/credentials.json, data/crypto_store...).");
    say("The bot will log in to the same account as a new device. The Python bot's login and crypto store");
    say("stay as they are, so you can go back to it; its device stays logged in until you remove it (see the end).");
  }
  const userId = (typeof stored["user_id"] === "string" && stored["user_id"]) ||
    checkUserId((await ask(`${INDENT}Bot's Matrix user ID (e.g. @musicbot:matrix.org): `)).trim() || fail("Cancelled"));
  const homeserver = (typeof stored["homeserver"] === "string" && stored["homeserver"]) || process.env["MATRIX_HOMESERVER"] ||
    (await discoverHomeserver(userId.slice(userId.indexOf(":") + 1)));
  const creds = await newDevice(userId, homeserver.replace(/\/+$/, ""));
  await saveLogin(stored, creds);
  return creds;
}

// ---- 2. room invites

/** Same rule as config.ts: any auto_accept_invites_from in the config or the environment replaces the owners. */
function ownersOverridden(): string | null {
  if (process.env["AUTO_ACCEPT_INVITES_FROM"] !== undefined) return "The AUTO_ACCEPT_INVITES_FROM environment variable";
  const bot = loadToml(findConfigFile())["bot"];
  return isDict(bot) && "auto_accept_invites_from" in bot ? "[bot] auto_accept_invites_from in the config" : null;
}

async function stepOwner(stored: Stored, change: boolean): Promise<void> {
  console.log("2. Room invites");
  if ("owners" in stored) {
    const owners = (Array.isArray(stored["owners"]) ? stored["owners"] : []).join(", ") || "nobody (skipped)";
    already(`${change ? "Now" : "Already done"}: accepted from ${owners}`);
    if (!change) return;
    const overridden = ownersOverridden();
    if (overridden) return say(`${overridden} replaces this; change it there.`);
    const answer = (await ask(`${INDENT}Enter to keep, - for nobody, or user IDs (space-separated): `)).trim();
    if (!answer) return;
    stored["owners"] = answer === "-" ? [] : userIds(answer);
    saveStored(stored);
    return done(`Accepted from ${(stored["owners"] as string[]).join(", ") || "nobody"}`);
  }
  const owner = (await ask(`${INDENT}Your Matrix user ID; the bot joins rooms you invite it to (Enter to skip; more users: [bot] auto_accept_invites_from in the config): `)).trim();
  if (owner) checkUserId(owner);
  stored["owners"] = owner ? [owner] : [];
  saveStored(stored);
  if (owner) done(`Accepted from ${owner}`);
  else done("Skipped: the bot joins no room by itself; set [bot] auto_accept_invites_from (or auto_accept_invites = true) in the config");
}

// ---- 3. cross-signing

async function stepCrossSigning(creds: Credentials, change: boolean): Promise<boolean> {
  console.log("3. Cross-signing");
  const hadKeys = existsSync(join(DATA_DIR, KEYS_FILE));
  if (hadKeys) {
    already("Keys found: data/cross_signing_keys.json");
    if (!change || !(await yes("Restore them again with the recovery key (e.g. after a reset in Element)?"))) {
      return signThisDevice(creds, true);
    }
  }
  let result;
  for (;;) {
    try {
      result = await restore(creds.homeserver, creds.access_token, DATA_DIR,
        () => ask(`${INDENT}Recovery key from Element (not shown; Enter to skip): `, true), () => {});
      break;
    } catch (e) {
      if (!(e instanceof Abort)) throw e;
      say(e.message);
      if (!e.message.toLowerCase().includes("recovery key")) return false;
    }
  }
  if (result === "restored") {
    say("master, self-signing, user-signing: match the server");
    done("Restored the cross-signing keys");
  } else if (result === "fresh") {
    done("The account has no keys yet: they are created now");
  } else if (result === "no_secret_storage") {
    already("The account has keys but no recovery set up, so they can't be restored. The bot runs with an unsigned device until you replace them (README, Cross-Signing)");
  } else if (hadKeys) {
    already("Skipped: the keys stay as they were");
  } else {
    keysSkipped = true;
    already("Skipped: the bot can't sign its device without the keys; restore or replace them later (README, Cross-Signing)");
  }
  return signThisDevice(creds, hadKeys || result === "restored" || result === "fresh");
}

/** Signs this device with the account's self-signing key right away, and checks the server agrees. */
async function signThisDevice(creds: Credentials, expect: boolean): Promise<boolean> {
  const isSigned = async (): Promise<boolean> => {
    const server = await queryServer(creds.homeserver, creds.access_token, creds.user_id);
    const all = server["self_signing_keys"] as Record<string, { keys?: Record<string, string> }> | undefined;
    const ss = Object.values(all?.[creds.user_id]?.keys ?? {})[0];
    return Boolean(ss && verifyDeviceSig(server, creds.user_id, creds.device_id, ss));
  };
  const wasSigned = await isSigned().catch(() => false);
  await ensureCrossSigning({ homeserver: creds.homeserver, token: creds.access_token, userId: creds.user_id, deviceId: creds.device_id, dataDir: DATA_DIR });
  if (await isSigned()) {
    (wasSigned ? already : done)(`Device ${creds.device_id} is signed with the account's self-signing key`);
    return true;
  }
  if (expect || loadLocalKeys(DATA_DIR)) say(`Device ${creds.device_id} is NOT signed. See the Cross-signing lines above for why.`);
  if (!existsSync(join(DATA_DIR, KEYS_FILE))) {
    say("Without data/cross_signing_keys.json the bot can't sign its device. Either:");
    say("  - run this setup again and give the account's recovery key (Element > Settings > Encryption), or");
    say(`  - start the bot once with ${ALLOW_RESET_ENV}=1 to make new keys (this un-verifies the bot for everyone), or`);
    say("  - verify the device by hand from an Element session of the bot account (README, Cross-Signing).");
  }
  return true; // the bot still runs, with an unsigned device
}

// ---- 4. call worker device

async function stepWorker(creds: Credentials, change: boolean): Promise<void> {
  console.log("4. Call worker device");
  let replace = false;
  if (existsSync(join(DATA_DIR, "worker_device.json"))) {
    already("Already there");
    if (!change || !(await yes("Replace it with a new device (logs the old one out)?"))) return;
    replace = true;
  }
  let deviceId: string;
  try {
    deviceId = await createWorkerDevice(DATA_DIR, creds.homeserver, creds.user_id, await botPassword(creds.user_id), { replace, say });
  } catch (e) {
    throw e instanceof Abort ? e : new Abort(errText(e));
  }
  done(`Device ${deviceId}`);
}

// ---- main

export async function main(): Promise<void> {
  setupSdkLogging();
  const running = botProcesses();
  if (running.length) fail(`The bot seems to be running (pid ${running.join(", ")}); stop it first.`);
  const stored = loadStored();
  const deviceIdFile = join(DATA_DIR, "device_id");
  const pythonDevice = existsSync(deviceIdFile) ? readFileSync(deviceIdFile, "utf8").trim() : "";
  const wasPython = !credentialsExist(SDK_DIR) && hasPythonData(stored);
  let change = false;
  for (;;) {
    const creds = await stepLogin(stored, change);
    await stepOwner(stored, change);
    const keysOk = await stepCrossSigning(creds, change);
    await stepWorker(creds, change);
    if (!keysOk) fail("Setup isn't complete: fix the problem above and run the setup again.");
    if (worked || change) break;
    console.log(keysSkipped ? "\nSet up, except the cross-signing keys (skipped)." : "\nEverything is set up.");
    if (!(await yes("Change something?"))) return;
    console.log();
    change = true;
  }
  const start = process.env["BOT_IN_DOCKER"]
    ? "docker compose up -d"
    : `node src/main.ts, or with the systemd unit: systemctl --user ${change ? "restart" : "enable --now"} matrix-musicbot`;
  console.log(change ? `\nDone. Start the bot again: ${start}` : `\nSetup done. Start the bot: ${start}`);
  if (wasPython || pythonDevice) { // (data/device_id is the Python bot's: also after an interrupted run)
    console.log(`\nThe Python version's device${pythonDevice ? ` (${pythonDevice})` : ""} is still logged in, and its login and crypto store are untouched.`);
    console.log("Once this version works, remove it: Element > Settings > Sessions > the old musicbot session > Sign out.");
    console.log("The call worker keeps its device. To go back to Python: see the README, Upgrading from the Python version.");
  }
}

if (process.argv[1] && import.meta.filename === process.argv[1]) {
  main().then(() => process.exit(0), (e) => {
    console.error(`\n${e instanceof Abort ? e.message : errText(e)}`);
    process.exit(1);
  });
}
