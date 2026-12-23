// Everyone left: pause, leave, come back; and the same after a restart (data/playback_state.json).
import assert from "node:assert/strict";
import { existsSync, readFileSync, rmSync, statSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { after, describe, it } from "node:test";
import { sleep } from "../src/aio.ts";
import { liveMembership } from "../src/bot.ts";
import { setupLogging } from "../src/log.ts";
import { tunables } from "../src/room_player.ts";
import { BOT_ID, tmp } from "./helpers/fakes.ts";
import { rig, type Rig } from "./helpers/rig.ts";

setupLogging({ level: "ERROR" });
tunables.autoPauseSeconds = 0.05;
const dirs: string[] = [];
const rigs: Rig[] = [];
const WORKER = "leave_when_alone_seconds = 0.4";
const make = (extra: Record<string, string> = {}, dir = tmp("mb-back"), start = true): Rig => {
  if (!dirs.includes(dir)) dirs.push(dir);
  const r = rig(dir, { ...extra, worker: `${WORKER}\n${extra["worker"] ?? ""}` }, start);
  rigs.push(r);
  return r;
};
after(async () => {
  for (const r of rigs) await r.bot.stop();
  for (const d of dirs) rmSync(d, { recursive: true, force: true });
});
const A = "!a:x", B = "!b:x", ALICE = "@alice:x";
const near = (actual: number, expected: number, slack = 0.5): void => assert.ok(Math.abs(actual - expected) < slack, `${actual} !~ ${expected}`);

/** What the worker reports about the others in the call. */
const others = (r: Rig, count: number, room = A): void => r.worker(room).handler({ event: "participants", count, users: [] });

const membership = (user: string, content: Record<string, unknown> = { application: "m.call" }, ts = Date.now()): Record<string, unknown> & { type: string; event_id: string; sender: string; content: Record<string, unknown> } =>
  ({ type: "org.matrix.msc3401.call.member", event_id: `$${Math.random()}`, sender: user, state_key: `_${user}_DEV_m.call`, origin_server_ts: ts, content });
const joins = (r: Rig, user: string, room = A, content?: Record<string, unknown>, ts?: number): void =>
  r.matrix.roomHandler(room, membership(user, content, ts), { history: false });

/** Play `name` with somebody listening, then let everyone leave until the bot has left too. */
async function leftAlone(r: Rig, name = "long_6000"): Promise<void> {
  await r.cmd(A, `play ${name}`);
  others(r, 1);
  await r.cmd(A, "seek 100");
  others(r, 0);
  await sleep(700);
  assert.ok(!r.player(A).inCall, "left the empty call");
}

describe("everyone left", () => {
  it("pauses at once without a word, resumes when someone is back before the bot leaves", async () => {
    const r = make({ worker: "leave_when_alone_seconds = 30" });
    await r.cmd(A, "play long_6000");
    const p = r.player(A);
    others(r, 1);
    const sent = r.matrix.sent.length;
    others(r, 0);
    others(r, 1); // a reconnect: shorter than the debounce
    await sleep(150);
    assert.equal(p.pausedAt, null);
    others(r, 0);
    await sleep(150);
    assert.ok(p.pausedAt !== null && p.autoPaused && r.worker(A).paused);
    others(r, 2);
    await sleep(50);
    assert.ok(p.pausedAt === null && !p.autoPaused && !r.worker(A).paused);
    await r.flush();
    assert.equal(r.matrix.sent.length, sent, "silently");
  });

  it("never lifts a person's pause; `pause` after an automatic one keeps it paused", async () => {
    const r = make({ worker: "leave_when_alone_seconds = 30" });
    await r.cmd(A, "play long_6000");
    const p = r.player(A);
    others(r, 1);
    await r.cmd(A, "pause");
    others(r, 0);
    await sleep(150);
    others(r, 1);
    await sleep(50);
    assert.ok(p.pausedAt !== null);
    await r.cmd(A, "resume");
    others(r, 0);
    await sleep(150);
    await r.cmd(A, "pause");
    assert.match(r.last(A), /Paused/);
    others(r, 1);
    await sleep(50);
    assert.ok(p.pausedAt !== null);
  });

  it("a `play` while the bot is coming back neither joins again nor restarts the song", async () => {
    const r = make();
    await leftAlone(r);
    const plays = r.worker(A).plays.length;
    const sent = r.matrix.sent.length;
    joins(r, ALICE);
    await r.cmd(A, "play other_6000");
    await sleep(100);
    await r.flush();
    assert.equal(r.worker(A).plays.length, plays + 1);
    near(r.worker(A).plays.at(-1)!.start, 100.05);
    assert.deepEqual(r.titles(A), ["long_6000", "other_6000"]);
    assert.equal(r.matrix.sent.slice(sent).filter((s) => /Joined/.test(String(s.content["body"]))).length, 1);
  });

  it("leaves after the timeout and comes back by itself at the same place", async () => {
    const r = make();
    await leftAlone(r);
    const p = r.player(A);
    assert.match(r.last(A), /come back by myself if someone joins within 30 min, otherwise `!m join`/);
    assert.ok(p.parked?.wait);
    near(p.parked!.position, 100.05);
    const stopped = r.emitted.filter((e) => e.kind === "track_finished").at(-1)!;
    assert.equal(stopped.content["reason"], "stopped");
    assert.ok(Number(stopped.content["played_s"]) <= 2, "the seek is not played time");

    joins(r, BOT_ID);
    joins(r, ALICE, A, {});
    joins(r, ALICE, A, { application: "m.call", expires: 1000 }, Date.now() - 5000);
    r.matrix.roomHandler(A, membership(ALICE), { history: true });
    await sleep(100);
    assert.ok(!p.inCall, "own, empty, expired and history memberships don't count");

    const plays = r.worker(A).plays.length;
    joins(r, ALICE);
    joins(r, ALICE);
    await sleep(150);
    await r.flush();
    assert.ok(p.inCall);
    assert.equal(r.worker(A).plays.length, plays + 1, "joined once");
    near(r.worker(A).plays.at(-1)!.start, 100.05);
    assert.equal(p.parked, null);
    assert.equal(r.emitted.at(-1)!.kind, "track_started");
    assert.match(r.last(A), /Synced current track/);
  });

  it("pauses again if whoever brought it back is gone before the worker sees them", async () => {
    const r = make();
    await leftAlone(r);
    joins(r, ALICE);
    await sleep(100);
    others(r, 0);
    await sleep(150);
    assert.ok(r.player(A).autoPaused);
  });

  it("comes back paused if a person had paused", async () => {
    const r = make();
    await r.cmd(A, "play long_6000");
    others(r, 1);
    await r.cmd(A, "seek 50");
    await r.cmd(A, "pause");
    others(r, 0);
    await sleep(700);
    joins(r, ALICE);
    await sleep(150);
    const p = r.player(A);
    assert.ok(p.inCall && p.pausedAt !== null && r.worker(A).paused);
    near(r.worker(A).plays.at(-1)!.start, 50);
    others(r, 1);
    await sleep(50);
    assert.ok(p.pausedAt !== null, "not lifted by itself");
    assert.equal(p.playedSeconds(), 0);
    await r.cmd(A, "resume");
    near(p.position(), 50);
  });

  it("stays away after the window, but `join` still continues from there", async () => {
    const r = make({ worker: "resume_when_back_minutes = 0.01" }); // 0.6 s
    await leftAlone(r);
    await sleep(700);
    joins(r, ALICE);
    await sleep(100);
    const p = r.player(A);
    assert.ok(!p.inCall);
    await r.cmd(A, "leave");
    assert.match(r.last(A), /Not currently in a call/);
    await r.cmd(A, "join");
    near(r.worker(A).plays.at(-1)!.start, 100.05);
  });

  it("a person's leave or stop ends the wait", async () => {
    const r = make();
    await leftAlone(r);
    await r.cmd(A, "leave");
    assert.match(r.last(A), /won't come back/);
    joins(r, ALICE);
    await sleep(100);
    assert.ok(!r.player(A).inCall);
    await r.cmd(A, "join");
    near(r.worker(A).plays.at(-1)!.start, 100.05);

    const s = make();
    await leftAlone(s);
    await s.cmd(A, "stop");
    assert.match(s.last(A), /Stopped/);
    joins(s, ALICE);
    await sleep(100);
    assert.ok(!s.player(A).wantsCall && !s.player(A).parked && !s.player(A).tracks.current);
  });

  it("keeps the rest of a playlist for the return", async () => {
    const r = make();
    r.bot.library.resolvePlaylistEntries = async () => [true, { is_playlist: true, title: "L", entries: [1, 2, 3, 4].map((i) => `https://example.invalid/p${i}_6000`) }];
    await r.cmd(A, "play https://example.invalid/list");
    await sleep(700);
    others(r, 1);
    others(r, 0);
    await sleep(700);
    const p = r.player(A);
    assert.deepEqual(p.parked!.pending!.sources.map((s) => s.slice(-7)), ["p3_6000", "p4_6000"]);
    joins(r, ALICE);
    await sleep(800);
    for (const want of ["p2_6000", "p3_6000", "p4_6000"]) {
      await r.cmd(A, "skip");
      await sleep(700);
      assert.equal(p.tracks.current?.title, want);
    }
  });

  it("stays out silently when the bot is busy elsewhere (max_calls)", async () => {
    const r = make();
    await leftAlone(r);
    await r.cmd(B, "play other_6000");
    const sent = r.matrix.sent.length;
    joins(r, ALICE);
    await sleep(100);
    await r.flush();
    assert.ok(!r.player(A).wantsCall);
    assert.equal(r.matrix.sent.length, sent);
  });

  it("resume_when_back_minutes = 0: leaves as before, nothing saved, join starts the track again", async () => {
    const r = make({ worker: "resume_when_back_minutes = 0" });
    await leftAlone(r);
    assert.match(r.last(A), /The queue is kept/);
    assert.ok(!r.player(A).parked);
    joins(r, ALICE);
    await sleep(100);
    assert.ok(!r.player(A).inCall);
    await r.cmd(A, "join");
    assert.equal(r.worker(A).plays.at(-1)!.start, 0);
    await sleep(20);
    assert.ok(!existsSync(join(r.dir, "data", "playback_state.json")));
  });
});

describe("after a restart", () => {
  const stateFile = (dir: string): string => join(dir, "data", "playback_state.json");
  const read = (dir: string): Record<string, any> => JSON.parse(readFileSync(stateFile(dir), "utf8")).rooms;

  /** A bot playing `long` at 200 s with more queued, then shut down. */
  async function ran(extra: Record<string, string> = {}, during?: (r: Rig) => Promise<void>): Promise<string> {
    const r = make(extra);
    await r.cmd(A, "play long_6000");
    await r.cmd(A, "play next_6000");
    await r.cmd(A, "loop queue");
    await r.cmd(A, "seek 200");
    await during?.(r);
    await r.bot.stop();
    return r.dir;
  }
  async function restart(dir: string, members: string[] = []): Promise<Rig> {
    const r = make({}, dir, false);
    r.matrix.joined = [A];
    r.matrix.state.set(A, members.map((u) => membership(u)));
    await r.bot.start();
    await sleep(150);
    await r.flush();
    return r;
  }

  it("saves privately and atomically; goes back at once when somebody is in the call", async () => {
    const dir = await ran();
    assert.equal(statSync(stateFile(dir)).mode & 0o777, 0o600);
    assert.ok(!existsSync(`${stateFile(dir)}.tmp`));
    const s = read(dir)[A];
    near(s.position, 200);
    assert.deepEqual([s.current.title, s.queue.map((t: any) => t.title), s.loop, s.pausedBy, s.wait], ["long_6000", ["next_6000"], "queue", null, true]);
    assert.ok(!("stream_url" in s.current) && !("active_source" in s.current));
    const r = await restart(dir, [ALICE]);
    assert.ok(r.player(A).inCall);
    near(r.worker(A).plays.at(-1)!.start, 200);
    assert.deepEqual(r.titles(A), ["long_6000", "next_6000"]);
    assert.ok(r.player(A).tracks.loopQueue);
    await r.cmd(A, "stop");
    await sleep(20);
    assert.deepEqual(read(dir), {}, "stop removes the state");
  });

  it("with nobody there it waits for the rest of the window", async () => {
    const r = await restart(await ran(), [BOT_ID]);
    assert.ok(!r.player(A).wantsCall);
    joins(r, ALICE);
    await sleep(150);
    assert.ok(r.player(A).inCall);
    near(r.worker(A).plays.at(-1)!.start, 200);
  });

  it("a stale state isn't followed by itself; a person's pause and leave are respected", async () => {
    const dir = await ran();
    const data = JSON.parse(readFileSync(stateFile(dir), "utf8"));
    data.rooms[A].at = Date.now() - 31 * 60_000;
    writeFileSync(stateFile(dir), JSON.stringify(data));
    const r = await restart(dir, [ALICE]);
    assert.ok(!r.player(A).wantsCall);
    await r.cmd(A, "join");
    near(r.worker(A).plays.at(-1)!.start, 200);

    const paused = await restart(await ran({}, (x) => x.cmd(A, "pause")), [ALICE]);
    assert.ok(paused.player(A).inCall && paused.player(A).pausedAt !== null);

    const left = await restart(await ran({}, (x) => x.cmd(A, "leave")), [ALICE]);
    assert.ok(!left.player(A).wantsCall);
    assert.deepEqual(left.titles(A), ["long_6000", "next_6000"]);
  });

  it("a track without a file is resolved again", async () => {
    const dir = await ran();
    rmSync(join(dir, "audio", "long_6000.opus"));
    const r = make({ audio: "stream_first_idle = true" }, dir, false);
    let asked = "";
    r.bot.library.resolveStreamSource = async (q) => {
      asked = q;
      return [true, { source_url: q, title: "long_6000", duration: 600, stream_url: "fresh_6000", artist: "", track: "", album: "", channel: "" }];
    };
    r.matrix.joined = [A];
    r.matrix.state.set(A, [membership(ALICE)]);
    await r.bot.start();
    await sleep(150);
    assert.equal(asked, "https://example.invalid/long_6000");
    assert.equal(r.worker(A).plays.at(-1)!.source, "fresh_6000");
  });

  it("a finished queue leaves nothing behind; a corrupt file is moved aside", async () => {
    const r = make();
    await r.cmd(A, "play short_5");
    await sleep(100);
    assert.ok(A in read(r.dir));
    await sleep(900);
    assert.deepEqual(read(r.dir), {});
    await r.bot.stop();
    writeFileSync(stateFile(r.dir), '{"rooms": {"!a:x": {"current": 5}}}');
    const s = await restart(r.dir, [ALICE]);
    assert.ok(existsSync(`${stateFile(r.dir)}.corrupt`));
    await s.cmd(A, "status");
    assert.match(s.last(A), /Bot online/);
  });
});

describe("live memberships", () => {
  it("knows expiry in both formats", () => {
    const at = 1_000_000;
    assert.ok(liveMembership({ application: "m.call" }, at, at + 1000));
    assert.ok(!liveMembership({ application: "m.call", expires: 500 }, at, at + 1000));
    assert.ok(liveMembership({ application: "m.call", expires: 5000, created_ts: at }, 0, at + 1000));
    assert.ok(liveMembership({ memberships: [{ application: "m.call", expires_ts: at + 2000 }] }, at, at + 1000));
    assert.ok(!liveMembership({ memberships: [] }, at, at));
    assert.ok(!liveMembership({}, at, at));
  });
});
