// seek, clear, loop queue.
import assert from "node:assert/strict";
import { rmSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { after, describe, it } from "node:test";
import { sleep } from "../src/aio.ts";
import { parseSeek } from "../src/bot.ts";
import { setupLogging } from "../src/log.ts";
import { tmp } from "./helpers/fakes.ts";
import { rig, type Rig } from "./helpers/rig.ts";

setupLogging({ level: "ERROR" });
const dirs: string[] = [];
const rigs: Rig[] = [];
const make = (extra: Record<string, string> = {}): Rig => {
  const dir = tmp("mb-cmd");
  dirs.push(dir);
  const r = rig(dir, extra);
  rigs.push(r);
  return r;
};
after(async () => {
  for (const r of rigs) await r.bot.stop();
  for (const d of dirs) rmSync(d, { recursive: true, force: true });
});
const A = "!a:x";
const kinds = (r: Rig): string[] => r.emitted.map((e) => e.kind);
const near = (actual: number, expected: number, slack = 1): void => assert.ok(Math.abs(actual - expected) < slack, `${actual} !~ ${expected}`);

describe("seek", () => {
  it("parses times", () => {
    const p = (s: string): unknown => { const r = parseSeek(s); return r && [r.seconds, r.relative]; };
    assert.deepEqual(["90", "1:30", "1:02:03", "+30", "-30", "+1:00", "0"].map(p),
      [[90, false], [90, false], [3723, false], [30, true], [-30, true], [60, true], [0, false]]);
    for (const bad of ["", "x", "1:60", "1:2:3:4", "1.5", "+", "--3", "10s"]) assert.equal(parseSeek(bad), null, bad);
  });

  it("jumps, clamps, refuses past the end; no scrobbler events; ETA follows", async () => {
    const r = make();
    await r.cmd(A, "seek 10");
    assert.match(r.last(A), /Join call first/);
    await r.cmd(A, "play long_6000");
    const w = r.worker(A), p = r.player(A);
    const events = r.emitted.length;
    await r.cmd(A, "seek 2:00");
    assert.match(r.last(A), /Now at 2:00/);
    assert.deepEqual([w.plays.at(-1)!.start, w.plays.at(-1)!.paused], [120, false]);
    near(p.position(), 120);
    near(p.currentTrackRemainingSeconds()!, 480);
    await r.cmd(A, "sk +30");
    near(w.plays.at(-1)!.start, 150);
    await r.cmd(A, "seek -500");
    assert.equal(w.plays.at(-1)!.start, 0);
    const plays = w.plays.length;
    for (const to of ["600", "10:00", "+700"]) {
      await r.cmd(A, `seek ${to}`);
      assert.match(r.last(A), /only 10:00 long/);
    }
    assert.equal(w.plays.length, plays, "not restarted, not skipped");
    await r.cmd(A, "seek nonsense");
    assert.match(r.last(A), /Usage: !m seek/);
    assert.equal(r.emitted.length, events);
    assert.ok(p.autoAdvanceActive());
  });

  it("near the end the next track follows; a finished play counts only what was heard", async () => {
    const r = make();
    await r.cmd(A, "play one_6000");
    await r.cmd(A, "play two_6000");
    await r.cmd(A, "seek 9:59");
    await sleep(1500);
    assert.equal(r.player(A).tracks.current?.title, "two_6000");
    const finished = r.emitted.find((e) => e.kind === "track_finished")!;
    assert.ok(Number(finished.content["played_s"]) <= 2, JSON.stringify(finished.content));
    assert.equal(r.worker(A).plays.at(-1)!.start, 0);
  });

  it("while paused it stays paused; resume goes on from there", async () => {
    const r = make();
    await r.cmd(A, "play long_6000");
    const p = r.player(A), w = r.worker(A);
    await r.cmd(A, "pause");
    const pausedWall = p.pausedWall;
    await r.cmd(A, "seek 599");
    assert.ok(w.paused && w.plays.at(-1)!.paused);
    assert.equal(p.pausedWall, pausedWall);
    assert.ok(!p.autoAdvanceActive());
    await sleep(1300);
    near(p.position(), 599, 0.2);
    assert.equal(p.tracks.current?.title, "long_6000");
    await r.cmd(A, "resume");
    assert.ok(p.autoAdvanceActive() && !w.paused);
    await sleep(1300);
    assert.equal(p.tracks.current, null);
    assert.ok(Number(r.emitted.at(-1)!.content["played_s"]) <= 2);
  });

  it("works on a stream; the late stream prefetch still attaches the file", async () => {
    const r = make({ audio: "stream_first_idle = true" });
    let release!: () => void;
    const held = new Promise<void>((done) => { release = done; });
    r.bot.library.resolveStreamSource = async (q) => [true, {
      source_url: `https://example.invalid/${q}`, title: q, duration: 600, stream_url: `stream_6000`, artist: "A", track: "T", album: "", channel: "",
    }];
    r.bot.library.downloadAudio = async (q) => { await held; return r.download(q); };
    await r.cmd(A, "play s_6000");
    await r.cmd(A, "seek 100");
    assert.deepEqual([r.worker(A).plays.at(-1)!.source, r.worker(A).plays.at(-1)!.start], ["stream_6000", 100]);
    release();
    await sleep(100);
    assert.equal(r.player(A).tracks.current?.file, join(r.audio, "s_6000.opus"));
    // the watch of the new ffmpeg is alive: the track's end is still noticed
    await r.cmd(A, "seek 599");
    await sleep(1400);
    assert.equal(r.player(A).tracks.current, null);
  });
});

describe("clear", () => {
  it("drops everything upcoming including the rest of a playlist; the current track plays on", async () => {
    const r = make();
    await r.cmd(A, "clear");
    assert.match(r.last(A), /Nothing upcoming/);
    r.bot.library.resolvePlaylistEntries = async () => [true, { is_playlist: true, title: "L", entries: [1, 2, 3, 4].map((i) => `https://example.invalid/p${i}_6000`) }];
    await r.cmd(A, "play https://example.invalid/list");
    await sleep(800);
    const p = r.player(A);
    assert.ok(p.backgroundLoadAlive());
    await r.cmd(A, "cl");
    assert.match(r.last(A), /Removed 3 upcoming tracks/);
    await sleep(700);
    assert.deepEqual(r.titles(A), ["p1_6000"]);
    assert.ok(!p.backgroundLoadAlive() && p.pendingSources === null);
    assert.equal(r.worker(A).state, "playing");
  });
});

describe("loop queue", () => {
  it("finished and skipped tracks go to the end; track loop excludes it; off ends both", async () => {
    const r = make();
    await r.cmd(A, "play a_8");
    await r.cmd(A, "play b_6000");
    await r.cmd(A, "play c_6000");
    await r.cmd(A, "loop queue");
    assert.match(r.last(A), /Queue loop on/);
    await sleep(1300);
    assert.deepEqual(r.titles(A), ["b_6000", "c_6000", "a_8"]);
    await r.cmd(A, "skip");
    assert.deepEqual(r.titles(A), ["c_6000", "a_8", "b_6000"]);
    await r.cmd(A, "status");
    assert.match(r.last(A), /Loop: queue/);
    await r.cmd(A, "queue");
    assert.match(r.last(A), /looping the queue/);
    await r.cmd(A, "np");
    assert.match(r.last(A), /looping the queue/);
    await r.cmd(A, "loop");
    const tracks = r.player(A).tracks;
    assert.ok(tracks.loopMode && !tracks.loopQueue);
    await r.cmd(A, "np");
    assert.match(r.last(A), /🔁 \(looping\)/);
    await r.cmd(A, "loop queue");
    assert.ok(!tracks.loopMode && tracks.loopQueue && r.player(A).autoAdvanceActive());
    await r.cmd(A, "loop off");
    assert.ok(!tracks.loopMode && !tracks.loopQueue);
    await r.cmd(A, "loop off");
    assert.ok(!tracks.loopMode && !tracks.loopQueue, "off stays off");
  });

  it("a single track repeats; a failing one is dropped", async () => {
    const r = make();
    await r.cmd(A, "play solo_8");
    await r.cmd(A, "lp queue");
    await sleep(2000);
    assert.ok(r.worker(A).plays.length >= 2);
    assert.deepEqual(r.titles(A), ["solo_8"]);
    const p = r.player(A);
    await p.playbackLock.run(() => (p as unknown as { finishFailedPlayback(): Promise<void> }).finishFailedPlayback());
    assert.deepEqual(r.titles(A), []);
  });

  it("with a playlist still loading, a played track goes behind the not yet loaded ones", async () => {
    const r = make();
    r.bot.library.resolvePlaylistEntries = async () => [true, { is_playlist: true, title: "L", entries: [1, 2, 3, 4].map((i) => `https://example.invalid/q${i}_6000`) }];
    await r.cmd(A, "play https://example.invalid/list");
    await r.cmd(A, "loop queue");
    const seen: unknown[] = [];
    for (let i = 0; i < 5; i++) {
      await sleep(700);
      seen.push(r.player(A).tracks.current?.title);
      await r.cmd(A, "skip");
    }
    assert.deepEqual(seen, ["q1_6000", "q2_6000", "q3_6000", "q4_6000", "q1_6000"]);
  });
});
