// prev, jump, move and the position line of `np`.
import assert from "node:assert/strict";
import { readFileSync, rmSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { after, describe, it } from "node:test";
import { sleep } from "../src/aio.ts";
import { progressLine } from "../src/bot.ts";
import { setupLogging } from "../src/log.ts";
import { tmp } from "./helpers/fakes.ts";
import { rig, type Rig } from "./helpers/rig.ts";

setupLogging({ level: "ERROR" });
const dirs: string[] = [];
const rigs: Rig[] = [];
const make = (extra: Record<string, string> = {}, dir = tmp("mb-moves")): Rig => {
  if (!dirs.includes(dir)) dirs.push(dir);
  const r = rig(dir, extra);
  rigs.push(r);
  return r;
};
after(async () => {
  for (const r of rigs) await r.bot.stop();
  for (const d of dirs) rmSync(d, { recursive: true, force: true });
});
const A = "!a:x";
const finished = (r: Rig): unknown[] => r.emitted.filter((e) => e.kind === "track_finished").map((e) => e.content["reason"]);
const playAll = async (r: Rig, ...names: string[]): Promise<void> => {
  for (const n of names) await r.cmd(A, `play ${n}`);
};

describe("prev", () => {
  it("goes back step by step, skip returns forward, nothing is lost", async () => {
    const r = make();
    await r.cmd(A, "prev");
    assert.match(r.last(A), /Join call first/);
    await playAll(r, "a_6000", "b_6000", "c_6000", "d_6000");
    await r.cmd(A, "previous");
    assert.match(r.last(A), /Nothing was played before/);
    await r.cmd(A, "skip");
    await r.cmd(A, "skip");
    assert.deepEqual(r.titles(A), ["c_6000", "d_6000"]);
    await r.cmd(A, "prev");
    assert.deepEqual(r.titles(A), ["b_6000", "c_6000", "d_6000"]);
    await r.cmd(A, "back");
    assert.deepEqual(r.titles(A), ["a_6000", "b_6000", "c_6000", "d_6000"]);
    assert.equal(r.worker(A).state, "playing");
    await r.cmd(A, "prev");
    assert.match(r.last(A), /Nothing was played before/);
    await r.cmd(A, "skip");
    assert.deepEqual(r.titles(A), ["b_6000", "c_6000", "d_6000"]);
    await r.cmd(A, "prev");
    assert.deepEqual(r.titles(A), ["a_6000", "b_6000", "c_6000", "d_6000"]);
    assert.deepEqual(finished(r), ["skipped", "skipped", "skipped", "skipped", "skipped", "skipped"], "once each");
    assert.equal(r.emitted.filter((e) => e.kind === "track_started").length, 7);
    assert.ok(r.player(A).autoAdvanceActive());
  });

  it("works when nothing plays any more, also after stop", async () => {
    const r = make();
    await r.cmd(A, "play a_3");
    await sleep(700);
    assert.equal(r.player(A).tracks.current, null);
    await r.cmd(A, "prev");
    assert.deepEqual(r.titles(A), ["a_3"]);
    await r.cmd(A, "stop");
    await r.cmd(A, "prev");
    assert.deepEqual(r.titles(A), ["a_3"]);
  });

  it("with queue loop the replayed track is not there twice", async () => {
    const r = make();
    await playAll(r, "a_6000", "b_6000", "c_6000");
    await r.cmd(A, "loop queue");
    await r.cmd(A, "skip");
    assert.deepEqual(r.titles(A), ["b_6000", "c_6000", "a_6000"]);
    await r.cmd(A, "prev");
    assert.deepEqual(r.titles(A), ["a_6000", "b_6000", "c_6000"]);
  });

  it("a radio station counts as a track", async () => {
    const r = make();
    r.bot.library.radioSource = async (url) => [true, {
      file: "", title: "Station", duration: null, source_url: url, stream_url: "http://radio", radio: "stream",
      non_cacheable: true, artist: "", track: "", album: "", channel: "",
    }];
    await r.cmd(A, "radio http://example.invalid/r");
    await r.cmd(A, "play a_6000");
    await r.cmd(A, "skip");
    await r.cmd(A, "prev");
    assert.deepEqual(r.titles(A), ["Station", "a_6000"]);
    assert.equal(r.worker(A).plays.at(-1)!.source, "http://radio");
    await sleep(1100);
    await r.cmd(A, "np");
    assert.match(r.last(A), /\n0:01(\n|$)/);
    assert.ok(!r.last(A).includes("🔘"));
  });

  it("keeps 50, over a restart, also with nothing else to continue; reads a state without it", async () => {
    const dir = tmp("mb-moves");
    const r = make({}, dir);
    await r.cmd(A, "join");
    for (let i = 0; i < 55; i++) r.bot.remember(A, { title: `t${i}`, source_url: `u${i}`, stream_url: "gone" });
    assert.equal(r.bot.played.get(A)!.length, 50);
    await r.bot.stop();
    const file = join(dir, "data", "playback_state.json");
    const saved = JSON.parse(readFileSync(file, "utf8"));
    assert.deepEqual([saved.rooms, saved.played[A].length, saved.played[A].at(-1)], [{}, 50, { title: "t54", source_url: "u54" }]);

    const again = make({}, dir);
    again.bot.restoreState();
    assert.equal(again.bot.played.get(A)!.length, 50);
    assert.equal(again.bot.players.size, 0, "no call to go back to");

    const room = { current: { title: "old", source_url: "u" }, position: 0, queue: [], pending: null, loop: "off", pausedBy: null, at: Date.now(), wait: false, controlRooms: [] };
    writeFileSync(file, JSON.stringify({ version: 1, rooms: { [A]: room } }));
    const old = make({}, dir);
    old.bot.restoreState();
    assert.equal(old.bot.players.get(A)!.tracks.current!.title, "old");
    assert.equal(old.bot.played.size, 0);
  });
});

describe("jump", () => {
  it("plays that one now; the others stay in order", async () => {
    const r = make();
    await playAll(r, "a_6000", "b_6000", "c_6000", "d_6000");
    await r.cmd(A, "jump 2");
    assert.deepEqual(r.titles(A), ["c_6000", "b_6000", "d_6000"]);
    assert.deepEqual(finished(r), ["skipped"]);
    await r.cmd(A, "jump 3");
    assert.match(r.last(A), /No track at position 3/);
    await r.cmd(A, "jump x");
    assert.match(r.last(A), /Usage: !m jump/);
    await r.cmd(A, "prev");
    assert.deepEqual(r.titles(A), ["a_6000", "c_6000", "b_6000", "d_6000"]);
  });

  it("with queue loop the skipped one goes to the end; track loop repeats the new one", async () => {
    const r = make();
    await playAll(r, "a_6000", "b_6000", "c_6000");
    await r.cmd(A, "loop queue");
    await r.cmd(A, "jump 2");
    assert.deepEqual(r.titles(A), ["c_6000", "b_6000", "a_6000"]);
    await r.cmd(A, "loop");
    await r.cmd(A, "jump 1");
    assert.deepEqual(r.titles(A), ["b_6000", "a_6000"]);
    assert.ok(r.player(A).tracks.loopMode && !r.player(A).autoAdvanceActive());
  });
});

describe("move", () => {
  it("reorders the queue; bad arguments get the usage", async () => {
    const r = make();
    await playAll(r, "a_6000", "b_6000", "c_6000", "d_6000");
    await r.cmd(A, "move 3 1");
    assert.match(r.last(A), /position 1: Artist - d_6000/);
    assert.deepEqual(r.titles(A), ["a_6000", "d_6000", "b_6000", "c_6000"]);
    await r.cmd(A, "move 1 3");
    assert.deepEqual(r.titles(A), ["a_6000", "b_6000", "c_6000", "d_6000"]);
    for (const bad of ["move", "move 1", "move 1 2 3", "move a 1", "move 0 1", "move 1 4"]) {
      await r.cmd(A, bad);
      assert.match(r.last(A), /Usage: !m move/, bad);
    }
    assert.deepEqual(r.titles(A), ["a_6000", "b_6000", "c_6000", "d_6000"]);
    await r.cmd(A, "move 2 1");
    await r.cmd(A, "skip");
    assert.equal(r.player(A).tracks.current!.title, "c_6000");
  });
});

describe("np", () => {
  it("draws 12 cells", () => {
    assert.equal(progressLine(84, 194), "1:24 ▬▬▬▬▬🔘▬▬▬▬▬▬ 3:14");
    assert.equal(progressLine(0, 194), "0:00 🔘▬▬▬▬▬▬▬▬▬▬▬ 3:14");
    assert.equal(progressLine(500, 194), "3:14 ▬▬▬▬▬▬▬▬▬▬▬🔘 3:14");
    assert.equal(progressLine(65.9, null), "1:05");
  });

  it("shows where the track is, also paused; the automatic message doesn't", async () => {
    const r = make();
    await r.cmd(A, "play long_6000");
    assert.ok(!r.texts(A).join("\n").includes("🔘"));
    await r.cmd(A, "seek 5:00");
    await r.cmd(A, "pause");
    await r.cmd(A, "np");
    assert.ok(r.last(A).includes("\n5:00 ▬▬▬▬▬▬🔘▬▬▬▬▬ 10:00"), r.last(A));
  });
});
