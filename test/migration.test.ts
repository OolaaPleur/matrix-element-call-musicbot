// The upgrade from the Python version, on the throwaway Synapse: an "old install" is built with the Python bot
// (its own setup.py and its own run, in a copy of the code), then the TS setup migrates it, the TS bot runs on
// it, and the Python bot runs again (rollback). The call worker is the fake one in both.
import assert from "node:assert/strict";
import { createHash } from "node:crypto";
import { cpSync, existsSync, mkdirSync, readFileSync, readdirSync, rmSync, statSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { after, before, describe, it } from "node:test";
import { CONFIG, FAKEPROJ, ROOT, botEnv, jsonLines, makeAudio, startBot, stopProc, toolEnv } from "./helpers/bot.ts";
import { HAVE_PY, PY_BIN, pythonCheckout } from "./helpers/py.ts";
import {
  HS, TestUser, api, register, runProc, sleep, tmp, uniq, waitFor, type Account, type Proc,
} from "./helpers/synapse.ts";

const dirs: string[] = [];
const mk = (p: string): string => { const d = tmp(p); dirs.push(d); return d; };

let bot: Account, alice: Account;
let aliceU: TestUser;
let room: string, oldDir: string, run: string, audio: string;
let proc: Proc | null = null;

// every file below dir with its hash, to prove the Python files were not touched
function snapshot(dir: string, skip: string[] = []): Record<string, string> {
  const out: Record<string, string> = {};
  const walk = (d: string): void => {
    for (const f of readdirSync(d, { withFileTypes: true })) {
      const p = join(d, f.name);
      if (skip.includes(f.name)) continue;
      if (f.isDirectory()) walk(p);
      else out[p.slice(dir.length)] = createHash("sha256").update(readFileSync(p)).digest("hex");
    }
  };
  walk(dir);
  return out;
}

const replies = (): string[] => aliceU.messagesFrom(bot.userId, room).map((e) => String(e.content["body"]));
async function cmd(text: string, re: RegExp): Promise<string> {
  const n = replies().length;
  await aliceU.text(room, text);
  return waitFor(`reply ${re} to ${text}`, () => replies().slice(n).find((x) => re.test(x)), 40000)
    .catch((e) => { throw new Error(`${String(e)}\ngot: ${replies().slice(n).join(" | ")}\n${proc?.text().slice(-5000)}`); });
}

const devices = async (): Promise<string[]> => ((await api("GET", "/_matrix/client/v3/devices", bot.token)).devices as { device_id: string }[]).map((d) => d.device_id).sort();
async function signedDevices(): Promise<string[]> {
  const q = await api("POST", "/_matrix/client/v3/keys/query", bot.token, { device_keys: { [bot.userId]: [] } });
  const ss = Object.values(q.self_signing_keys[bot.userId].keys)[0] as string;
  return Object.entries(q.device_keys[bot.userId] as Record<string, { signatures?: Record<string, Record<string, string>> }>)
    .filter(([, d]) => d.signatures?.[bot.userId]?.[`ed25519:${ss}`]).map(([id]) => id).sort();
}

async function startPython(): Promise<Proc> {
  proc?.child.kill("SIGKILL");
  const p = runProc(PY_BIN, ["main.py"], { PYTHONDONTWRITEBYTECODE: "1", PYTHONPATH: "", PYTHONUNBUFFERED: "1", ...toolEnv(run, audio) }, oldDir);
  await waitFor("python bot ready", () => p.lines.some((l) => l.includes("Bot ready")) || p.code() !== undefined, 60000);
  assert.equal(p.code(), undefined, p.text());
  await sleep(2500);
  return p;
}

const downloads = (): number => jsonLines(join(run, "ytdlp.log")).filter((l) => l["download"]).length;
const dataDir = (): string => join(oldDir, "data");
const tsEnv = (extra: Record<string, string> = {}): Record<string, string> => ({
  ...botEnv(run, dataDir(), audio),
  // the old install's own files
  CONFIG_FILE: join(oldDir, "config", "config.toml"), AUDIO_DIR: join(oldDir, "cache", "audio"), ...extra,
});

describe("upgrade from the Python version", { skip: HAVE_PY ? false : "no Python environment for the old bot" }, () => {
  let pyDevice = "", workerDevice = "";
  let before2: Record<string, string> = {};
  const SKIP = ["logs", "cache", "bot-sdk", "call_worker.log"];

  before(async () => {
    bot = await register(uniq("musicbot"));
    alice = await register(uniq("alice"));
    aliceU = new TestUser(alice, mk("mig-alice"));
    await aliceU.start();
    run = mk("mig-run");
    audio = makeAudio(run);
    oldDir = pythonCheckout();
    dirs.push(oldDir);
    cpSync(join(FAKEPROJ, "call_worker", "src", "join_call.js"), join(oldDir, "call_worker", "src", "join_call.js"));
    mkdirSync(join(oldDir, "data"), { recursive: true });
    mkdirSync(join(oldDir, "config"), { recursive: true });
    writeFileSync(join(oldDir, "config", "config.toml"), CONFIG);
    // a test homeserver can't be found by well-known: give setup.py the address, as a finished install has it
    writeFileSync(join(oldDir, "data", "credentials.json"), JSON.stringify({ homeserver: HS, user_id: bot.userId }), { mode: 0o600 });
  });

  after(async () => {
    proc?.child.kill("SIGKILL");
    aliceU?.stop();
    await sleep(3500);
    for (const d of dirs) rmSync(d, { recursive: true, force: true });
  });

  it("build the old install: Python setup.py and bot; a song is played and saved, a language chosen", async () => {
    const setup = runProc("setsid", ["-w", PY_BIN, "scripts/setup.py"], { PYTHONDONTWRITEBYTECODE: "1", PYTHONPATH: "" }, oldDir,
      `${bot.password}\n${alice.userId}\n`);
    assert.equal(await setup.exited, 0, setup.text());
    workerDevice = JSON.parse(readFileSync(join(oldDir, "data", "worker_device.json"), "utf8")).device_id;
    proc = await startPython();
    pyDevice = readFileSync(join(oldDir, "data", "device_id"), "utf8").trim();
    room = await aliceU.createEncryptedRoom([bot.userId]);
    // (no welcome message to wait for: the Python bot tries to send it before nio has the joined room)
    await waitFor("python joined", () => proc!.lines.some((l) => l.includes("New joined room")), 30000);
    await sleep(3000);
    await cmd("!m play old song", /old-song/);
    await cmd("!m play another song", /another-song/);
    await cmd("!m save mix", /mix/);
    await cmd("!m lang ru", /./);
    await cmd("!m stop", /./);
    await stopProc(proc);
    proc = null;
    assert.ok((await signedDevices()).includes(pyDevice));
    assert.equal(downloads(), 2);
  });

  it("migration, interrupted right after the login: the next run finishes it with the same device", async () => {
    before2 = snapshot(oldDir, SKIP);
    const devsBefore = await devices();
    const setupEnv = (extra: Record<string, string> = {}): Record<string, string> => ({ MUSICBOT_DATA_DIR: dataDir(), CONFIG_FILE: join(oldDir, "config", "config.toml"), ...extra });
    const first = runProc("node", ["src/setup.ts"], setupEnv({ MUSICBOT_SETUP_TEST_ABORT: "after-login" }), ROOT, `${bot.password}\n`);
    assert.equal(await first.exited, 1, first.text());
    assert.match(first.text(), /Found a Python install's data/);
    assert.ok(existsSync(join(dataDir(), "bot-sdk", "credentials.json")), "the login was kept");
    const added = (await devices()).filter((d) => !devsBefore.includes(d));
    assert.equal(added.length, 1, "exactly one new device");

    const second = runProc("node", ["src/setup.ts"], setupEnv(), ROOT, "");
    assert.equal(await second.exited, 0, second.text());
    assert.match(second.text(), /Already done: .*device /);
    assert.match(second.text(), /Call worker device\n\s+✓ Already there/);
    assert.match(second.text(), new RegExp(`The Python version's device \\(${pyDevice}\\) is still logged in`));
    assert.deepEqual((await devices()).filter((d) => !devsBefore.includes(d)), added, "no second new device");
    assert.ok((await signedDevices()).includes(added[0]!), "the new device is signed");
    for (const p of [first, second]) assert.ok(!p.text().includes(bot.password));
    assert.equal(statSync(join(dataDir(), "bot-sdk", "credentials.json")).mode & 0o777, 0o600);

    const again = runProc("node", ["src/setup.ts"], setupEnv(), ROOT, "n\n");
    assert.equal(await again.exited, 0, again.text());
    assert.match(again.text(), /Everything is set up/);
  });

  it("the Python files are exactly as they were (login, crypto store, device id, keys, worker device, queues)", () => {
    assert.deepEqual(snapshot(oldDir, SKIP), before2);
  });

  it("the new bot runs on the old data: language and saved queue kept, cache reused, worker keeps its device", async () => {
    proc?.child.kill("SIGKILL");
    proc = await startBot(tsEnv());
    assert.ok(proc.lines.some((l) => l.includes("already validly signed")));
    assert.ok(proc.lines.some((l) => l.includes("worker device found")));
    await cmd("!m queues", /mix/);
    assert.match(replies().at(-1)!, /[а-я]/i, "the room's language is still Russian");
    await cmd("!m load mix", /old-song/);
    assert.equal(downloads(), 2, "both tracks come from the Python bot's cache");
    const worker = jsonLines(join(run, "worker-env.log")).at(-1)!;
    assert.equal(worker["e2ee"], "true");
    assert.notEqual(worker["device"], pyDevice, "the worker gets the new bot device for its token");
    assert.equal(JSON.parse(readFileSync(join(dataDir(), "worker_device.json"), "utf8")).device_id, workerDevice);
    await cmd("!m stop", /./);
    assert.equal(await stopProc(proc), 0);
    proc = null;
  });

  it("rollback: the Python bot starts again on the same data and answers", async () => {
    proc = await startPython();
    await cmd("!m queues", /mix/);
    await stopProc(proc);
    proc = null;
  });
});
