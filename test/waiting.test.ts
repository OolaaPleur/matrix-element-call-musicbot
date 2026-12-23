// Tracks of a playlist that are not loaded yet: they stay when something is added, and can be moved,
// removed and jumped to like the others.
import assert from "node:assert/strict";
import { rmSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { after, describe, it } from "node:test";
import { sleep } from "../src/aio.ts";
import { setupLogging } from "../src/log.ts";
import { tmp } from "./helpers/fakes.ts";
import { rig, type Rig } from "./helpers/rig.ts";

setupLogging({ level: "ERROR" });
const dirs: string[] = [];
const rigs: Rig[] = [];
const A = "!a:x";
function make(dir = tmp("mb-wait"), extra: Record<string, string> = {}): Rig {
  if (!dirs.includes(dir)) dirs.push(dir);
  const r = rig(dir, extra);
  rigs.push(r);
  r.bot.library.resolvePlaylistEntries = async (url) => {
    const name = url.slice(url.lastIndexOf("/") + 1);
    return [true, { is_playlist: true, title: name, entries: [1, 2, 3, 4].map((i) => `https://example.invalid/${name}${i}_6000`) }];
  };
  return r;
}
after(async () => {
  for (const r of rigs) await r.bot.stop();
  for (const d of dirs) rmSync(d, { recursive: true, force: true });
});

const sources = (r: Rig): string[] => r.player(A).tracks.tracks().map((t) => t.source_url!.split("/").at(-1)!.replace("_6000", ""));
const loaded = (r: Rig): number => r.player(A).tracks.queue.filter((t) => !t.unloaded).length;
const list = async (r: Rig, name: string): Promise<void> => {
  await r.cmd(A, `play https://example.invalid/${name}`);
  await sleep(100);
};

describe("adding while a playlist loads", () => {
  it("keeps the rest: at the end after everything, next right after the current one", async () => {
    const r = make();
    await list(r, "p");
    assert.deepEqual([sources(r), loaded(r)], [["p1", "p2", "p3", "p4"], 1]);
    await r.cmd(A, "play one_6000");
    assert.match(r.last(A), /Position: 4/);
    await r.cmd(A, "playnext first_6000");
    await list(r, "q");
    assert.deepEqual(sources(r), ["p1", "first", "p2", "p3", "p4", "one", "q1", "q2", "q3", "q4"]);
    await r.cmd(A, "queue");
    assert.match(r.last(A), /1\. Artist - first_6000 \[10:00\] \(in /);
    assert.match(r.last(A), /9\. https:\/\/example\.invalid\/q4_6000$/m);
    // plays through in that order, loading one ahead
    for (const want of ["first", "p2", "p3", "p4", "one", "q1", "q2"]) {
      await r.cmd(A, "skip");
      await sleep(700);
      assert.equal(sources(r)[0], want);
    }
  });

  it("a radio station in between, and a download that fails, drop nothing", async () => {
    const r = make();
    r.bot.library.radioSource = async (url) => [true, {
      file: "", title: "Station", duration: null, source_url: url, stream_url: "http://radio", radio: "stream",
      non_cacheable: true, artist: "", track: "", album: "", channel: "",
    }];
    await list(r, "p");
    await r.cmd(A, "radio http://example.invalid/r");
    await r.cmd(A, "play fail_1");
    assert.match(r.last(A), /Download failed/);
    assert.deepEqual(sources(r), ["p1", "p2", "p3", "p4", "r"]);
    assert.ok(r.player(A).backgroundLoadAlive());
  });

  it("remove, move and jump work on tracks that aren't loaded", async () => {
    const r = make();
    await list(r, "p");
    await r.cmd(A, "remove 2");
    assert.match(r.last(A), /Removed: .*p3_6000/);
    await r.cmd(A, "move 2 1");
    assert.deepEqual(sources(r), ["p1", "p4", "p2"]);
    await sleep(700);
    assert.equal(loaded(r), 2, "the new next one is loaded");
    await list(r, "q");
    await r.cmd(A, "jump 5");
    assert.equal(sources(r)[0], "q3");
    assert.equal(r.worker(A).state, "playing");
    assert.deepEqual(sources(r), ["q3", "p4", "p2", "q1", "q2", "q4"]);
    await r.cmd(A, "prev");
    assert.deepEqual(sources(r).slice(0, 2), ["p1", "q3"]);
  });

  it("jump to one that can't be loaded leaves the current track playing", async () => {
    const r = make();
    await list(r, "p");
    const download = r.bot.library.downloadAudio;
    r.bot.library.downloadAudio = async (q) => (q.includes("p4") ? [false, "gone"] : download(q));
    const plays = r.worker(A).plays.length;
    await r.cmd(A, "jump 3");
    assert.match(r.last(A), /Download failed: gone/);
    assert.deepEqual([sources(r)[0], r.worker(A).plays.length], ["p1", plays]);
    // its turn comes: it is dropped and said once
    for (let i = 0; i < 3; i++) {
      await r.cmd(A, "skip");
      await sleep(700);
    }
    assert.equal(r.player(A).tracks.current, null);
    assert.deepEqual(r.texts(A).filter((t) => t.includes("Failed to load")), ["⚠️ Failed to load 1 from playlist `p`"]);
  });

  it("shuffle covers them, queue loop puts a played one behind them, clear drops them", async () => {
    const r = make();
    await list(r, "p");
    await r.cmd(A, "play one_6000");
    await r.cmd(A, "shuffle");
    assert.match(r.last(A), /Shuffled 4 upcoming/);
    assert.deepEqual(sources(r).slice(1).sort(), ["one", "p2", "p3", "p4"]);
    await r.cmd(A, "loop queue");
    await r.cmd(A, "skip");
    assert.equal(sources(r).at(-1), "p1");
    await sleep(700);
    await r.cmd(A, "clear");
    await sleep(700);
    assert.equal(sources(r).length, 1);
    assert.ok(!r.player(A).backgroundLoadAlive());
  });

  it("skip while the next one is still loading says so and loses nothing", async () => {
    const r = make();
    const download = r.bot.library.downloadAudio;
    let release!: () => void;
    const held = new Promise<void>((done) => { release = done; });
    r.bot.library.downloadAudio = async (q) => {
      if (q.includes("p2")) await held;
      return download(q);
    };
    await list(r, "p");
    await r.cmd(A, "skip");
    assert.match(r.last(A), /Loading the next track/);
    await r.cmd(A, "skip");
    assert.match(r.last(A), /Loading the next track/);
    release();
    await sleep(700);
    assert.deepEqual(sources(r), ["p2", "p3", "p4"]);
    assert.equal(r.worker(A).state, "playing");
  });

  it("adding while nothing plays and the next one still loads: it waits its turn, playnext starts", async () => {
    const r = make();
    const download = r.bot.library.downloadAudio;
    let release!: () => void;
    const held = new Promise<void>((done) => { release = done; });
    r.bot.library.downloadAudio = async (q) => {
      if (q.includes("p2")) await held;
      return download(q);
    };
    await list(r, "p");
    await r.cmd(A, "skip");
    await r.cmd(A, "play one_6000");
    assert.match(r.last(A), /Position: 4/);
    await r.cmd(A, "playnext now_6000");
    assert.equal(sources(r)[0], "now");
    release();
    await sleep(700);
    assert.deepEqual(sources(r), ["now", "p2", "p3", "p4", "one"]);
  });

  it("a restart in the middle keeps order; a state of 2.1 is read too", async () => {
    const dir = tmp("mb-wait");
    const r = make(dir);
    await list(r, "p");
    await r.cmd(A, "play one_6000");
    await r.bot.stop();
    const again = make(dir);
    again.bot.restoreState();
    assert.deepEqual(sources(again), ["p1", "p2", "p3", "p4", "one"]);
    await again.cmd(A, "join");
    await sleep(100);
    for (const want of ["p2", "p3", "p4", "one"]) {
      await again.cmd(A, "skip");
      await sleep(700);
      assert.equal(sources(again)[0], want);
    }
    await again.bot.stop();

    const old = { title: "cur", source_url: "https://example.invalid/cur_6000" };
    writeFileSync(join(dir, "data", "playback_state.json"), JSON.stringify({ version: 1, rooms: { [A]: {
      current: old, position: 0, queue: [], loop: "off", pausedBy: null, at: Date.now(), wait: true, controlRooms: [],
      pending: { name: "L", sources: ["https://example.invalid/x_6000"], info: [], dedupe: true, label: "playlist" },
    } } }));
    const upgraded = make(dir);
    upgraded.bot.restoreState();
    assert.deepEqual(sources(upgraded), ["cur", "x"]);
  });

  it("a person's leave drops what isn't loaded, as before", async () => {
    const r = make();
    await list(r, "p");
    await r.cmd(A, "leave");
    assert.deepEqual(sources(r), ["p1", "p2"].slice(0, sources(r).length));
    assert.ok(!r.player(A).pendingSources);
  });
});
