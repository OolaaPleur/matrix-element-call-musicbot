// End to end against the throwaway Synapse (container navi-ts-synapse, 127.0.0.1:18008): a real bot process
// in encrypted rooms, with a fake yt-dlp and a fake call worker. No real homeserver, no LiveKit.
import assert from "node:assert/strict";
import { existsSync, mkdirSync, readFileSync, rmSync, statSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { after, before, describe, it } from "node:test";
import { saveCredentials, type RawEvent } from "../src/matrix.ts";
import { ROOT, botEnv, jsonLines, makeAudio, startBot, stopProc } from "./helpers/bot.ts";
import {
  HS, TestUser, api, joinRoom, register, runProc, sleep, storedEvents, tmp, uniq, waitFor, type Account, type Proc,
} from "./helpers/synapse.ts";

const STARTED = "dev.elementcall.musicbot.track_started";
const FINISHED = "dev.elementcall.musicbot.track_finished";
const dirs: string[] = [];
const mk = (p: string): string => { const d = tmp(p); dirs.push(d); return d; };

let bot: Account, alice: Account, stranger: Account;
let aliceU: TestUser, strangerU: TestUser;
let dir: string, dataDir: string, audio: string, room: string;
let proc: Proc | null = null;

const replies = (r: string = room): string[] => aliceU.messagesFrom(bot.userId, r).map((e) => String(e.content["body"]));
const events = (type: string): RawEvent[] => aliceU.events.filter((e) => e.sender === bot.userId && e.type === type);
const env = (): Record<string, string> => botEnv(dir, dataDir, audio);

/** Send a command and wait for a reply matching `re` that came after it. */
async function cmd(text: string, re: RegExp, r: string = room): Promise<string> {
  const n = replies(r).length;
  await aliceU.text(r, text);
  return waitFor(`reply ${re} to ${text}`, () => replies(r).slice(n).find((x) => re.test(x)), 30000)
    .catch((e) => { throw new Error(`${String(e)}\ngot: ${replies(r).slice(n).join(" | ")}\n${proc?.text().slice(-4000)}`); });
}

describe("musicbot end to end", () => {
  before(async () => {
    bot = await register(uniq("musicbot"));
    alice = await register(uniq("alice"));
    stranger = await register(uniq("stranger"));
    aliceU = new TestUser(alice, mk("mb-alice"));
    strangerU = new TestUser(stranger, mk("mb-stranger"));
    await Promise.all([aliceU.start(), strangerU.start()]);
    dir = mk("mb-bot");
    dataDir = join(dir, "data");
    audio = makeAudio(dir);
    mkdirSync(dataDir, { recursive: true });
  });

  after(async () => {
    proc?.child.kill("SIGKILL");
    for (const u of [aliceU, strangerU]) u?.stop();
    await sleep(3500);
    for (const d of dirs) rmSync(d, { recursive: true, force: true });
  });

  it("without a login: exit 78 and a hint to run the setup", async () => {
    const p = runProc("node", ["src/main.ts"], env(), ROOT);
    assert.equal(await p.exited, 78, p.text());
    assert.match(p.text(), /node src\/setup\.ts/);
    // with a Python bot's login next to it: an upgrade, and the message says so
    const old = mk("mb-old");
    writeFileSync(join(old, "credentials.json"), JSON.stringify({ access_token: "syt_old" }));
    const up = runProc("node", ["src/main.ts"], { ...env(), BOT_IN_DOCKER: "1", MUSICBOT_DATA_DIR: old }, ROOT);
    assert.equal(await up.exited, 78, up.text());
    assert.match(up.text(), /version 1 \(Python\)[\s\S]*docker compose run --rm -it musicbot node src\/setup\.ts/);
  });

  it("starts, creates the cross-signing keys of a fresh account and signs its device", async () => {
    // what the setup writes
    saveCredentials(join(dataDir, "bot-sdk"), { user_id: bot.userId, device_id: bot.deviceId, access_token: bot.token, homeserver: HS });
    writeFileSync(join(dataDir, "credentials.json"), JSON.stringify({ homeserver: HS, user_id: bot.userId, owners: [alice.userId] }), { mode: 0o600 });
    proc = await startBot(env());
    assert.ok(existsSync(join(dataDir, "cross_signing_keys.json")));
    assert.equal(statSync(join(dataDir, "cross_signing_keys.json")).mode & 0o777, 0o600);
    const q = await api("POST", "/_matrix/client/v3/keys/query", bot.token, { device_keys: { [bot.userId]: [] } });
    const ss = Object.values(q.self_signing_keys[bot.userId].keys)[0] as string;
    assert.ok(q.device_keys[bot.userId][bot.deviceId].signatures[bot.userId][`ed25519:${ss}`]);
  });

  it("joins a room the owner invites it to and says so; ignores a stranger's invite", async () => {
    const other = await strangerU.createEncryptedRoom([bot.userId]);
    room = await aliceU.createEncryptedRoom([bot.userId]);
    await waitFor("ready message", () => replies().length >= 1, 30000);
    assert.equal(replies().length, 1, "bot_ready once");
    const joined = await api("GET", "/_matrix/client/v3/joined_rooms", bot.token);
    assert.deepEqual(joined.joined_rooms, [room]);
    assert.ok(!joined.joined_rooms.includes(other));
  });

  it("answers commands, encrypted: nothing readable is stored by the server", async () => {
    await cmd("!m help", /!m play/);
    await cmd("!m nosuchthing", /!m help/);
    const types = new Set((await storedEvents(alice.token, room)).filter((e) => e.state_key === undefined).map((e) => e.type));
    assert.deepEqual([...types], ["m.room.encrypted"]);
  });

  it("plays in the call and sends the scrobbler's events, encrypted, with the current call members", async () => {
    await api("PUT", `/_matrix/client/v3/rooms/${encodeURIComponent(room)}/state/org.matrix.msc3401.call.member/${encodeURIComponent(`_${alice.userId}_DEV_m.call`)}`,
      alice.token, { application: "m.call" }).catch(async () => {
        // custom state needs power level 0 for this type: alice created the room, so this is not expected
        throw new Error("could not set the call membership");
      });
    await sleep(500);
    await cmd("!m play first song", /Test Artist - Song first-song/);
    const started = await waitFor("track_started", () => events(STARTED)[0], 30000);
    const c = started.content;
    // (megolm payloads are canonical JSON, keys sorted, as with matrix-nio)
    assert.deepEqual(Object.keys(c).sort(), ["album", "artist", "call_participants", "duration_s", "emitter", "metadata_quality", "play_id", "source", "source_url", "started_at", "track"]);
    assert.equal(c["artist"], "Test Artist");
    assert.equal(c["track"], "Song first-song");
    assert.equal(c["source"], "youtube");
    assert.equal(c["duration_s"], 30);
    assert.deepEqual(c["call_participants"], [alice.userId]);
    assert.deepEqual(c["emitter"], { user_id: bot.userId, kind: "matrix-element-call-musicbot" });
    const worker = jsonLines(join(dir, "worker-env.log")).at(-1)!;
    assert.deepEqual(worker, { device: bot.deviceId, user: bot.userId, homeserver: HS, token: true, e2ee: "false", deviceFile: join(dataDir, "worker_device.json") });

    await sleep(1500);
    await cmd("!m skip", /./);
    const finished = await waitFor("track_finished", () => events(FINISHED)[0], 30000);
    assert.deepEqual(Object.keys(finished.content).sort(), ["eligible_participants", "finished_at", "play_id", "played_s", "reason"]);
    assert.equal(finished.content["play_id"], c["play_id"]);
    assert.equal(finished.content["reason"], "skipped");
    assert.deepEqual(finished.content["eligible_participants"], [alice.userId]);
  });

  it("works in an unencrypted room, and a second room is refused while the call is busy", async () => {
    const plain = await aliceU.createPlainRoom([bot.userId]);
    await waitFor("ready message", () => replies(plain).length >= 1, 30000);
    await cmd("!m status", /./, plain);
    await cmd("!m join", /1 call/, plain);
  });

  it("a command whose key arrives late is still run", async () => {
    aliceU.holdKeys();
    await aliceU.client.crypto.prepare(); // (same session unless rotated below)
    const late = await aliceU.createEncryptedRoom([bot.userId], true);
    await sleep(2500);
    await aliceU.releaseKeys();
    await waitFor("ready message", () => replies(late).length >= 1, 30000);
    aliceU.holdKeys();
    const n = replies(late).length;
    await aliceU.text(late, "!m defaults");
    await sleep(1200);
    assert.ok(await aliceU.releaseKeys() > 0, "a key share was held back");
    await waitFor("late reply", () => replies(late).slice(n).find((x) => x.includes("Default config")), 30000);
  });

  it("SIGTERM: closes the open play for the scrobbler and exits 0", async () => {
    await cmd("!m play second song", /second-song/);
    await waitFor("track_started", () => events(STARTED).length >= 2, 30000);
    const n = events(FINISHED).length;
    const t0 = Date.now();
    assert.equal(await stopProc(proc!), 0, proc!.text().slice(-3000));
    assert.ok(Date.now() - t0 < 15000, "shutdown takes too long");
    proc = null;
    const finished = await waitFor("track_finished", () => events(FINISHED)[n], 20000);
    assert.equal(finished.content["reason"], "stopped");
  });

  it("restart: commands sent while it was down are not run, old ones not repeated; members are read from state", async () => {
    await aliceU.text(room, "!m defaults");
    const n = replies().length;
    proc = await startBot(env());
    await waitFor("seeded", () => proc!.lines.some((l) => l.includes("seed call_participants") && l.includes(alice.userId)), 10000);
    // 2.1: alice is still in the call, so the bot comes back to it and goes on; nothing else is said
    await waitFor("back in the call", () => replies().slice(n).some((x) => x.includes("Synced current track")), 20000);
    await sleep(3000);
    assert.deepEqual(replies().slice(n).filter((x) => !/Joined Element Call|Synced current track/.test(x)), [], replies().slice(n).join(" | "));
    await cmd("!m status", /./);
    assert.ok(!replies().slice(n).some((x) => x.includes("Default config")), "the command sent while down was not run");
  });

  it("the log files hold no token", async () => {
    const log = readFileSync(join(dir, "logs", "musicbot.log"), "utf8");
    assert.ok(log.includes("Bot ready"));
    assert.ok(!log.includes(bot.token) && !proc!.text().includes(bot.token));
  });

  it("a rejected access token: exit 78 (systemd doesn't restart)", async () => {
    await api("POST", "/_matrix/client/v3/logout", bot.token, {});
    const code = await Promise.race([proc!.exited, sleep(60000).then(() => "timeout" as const)]);
    assert.equal(code, 78, proc!.text().slice(-3000));
    proc = null;
    const again = runProc("node", ["src/main.ts"], env(), ROOT);
    assert.equal(await again.exited, 78, again.text().slice(-3000));
  });
});
