// The multi-room bot with fake call workers, downloads and Matrix sends (port of tests/test_multiroom.py).
import assert from "node:assert/strict";
import { mkdirSync, readdirSync, rmSync, writeFileSync } from "node:fs";
import { join, parse } from "node:path";
import { after, before, describe, it } from "node:test";
import { sleep } from "../src/aio.ts";
import { IntegratedBot } from "../src/bot.ts";
import type { Downloaded, Result } from "../src/audio_queue.ts";
import { setupLogging } from "../src/log.ts";
import { tunables } from "../src/room_player.ts";
import { FakeMatrix, FakeWorker, testConfig, tmp } from "./helpers/fakes.ts";

setupLogging({ level: "ERROR" });
const dir = tmp("mr-test");
const audio = join(dir, "audio");
const A = "!a:x", B = "!b:x", C = "!c:x", D = "!d:x";

describe("multi-room", () => {
  const config = testConfig(dir, `[audio]\nauto_advance_buffer = 0.1\nstream_first_idle = false\n[worker]\ne2ee = "false"\nskip_cooldown_seconds = 0.0\n[bot]\nscrobbler_events = true\n`);
  const matrix = new FakeMatrix();
  let bot: IntegratedBot;
  let emitted: { roomId: string; kind: string }[] = [];
  let fakeDownload: (q: string) => Promise<Result<Downloaded>>;
  const oldIdle = tunables.idlePlayerSeconds;

  before(() => {
    tunables.idlePlayerSeconds = 0; // the locks alone must protect a busy player
    mkdirSync(audio, { recursive: true });
    bot = new IntegratedBot(config, matrix, { dataDir: join(dir, "data") });
    bot.newWorker = () => new FakeWorker();
    bot.queueEmit = (roomId, type) => void emitted.push({ roomId, kind: type.slice(type.lastIndexOf(".") + 1) });
    fakeDownload = async (query) => {
      // "name_D": duration D/10 s; the file must exist for the cache logic.
      const file = join(audio, `${query}.opus`);
      writeFileSync(file, "x");
      return [true, {
        file, title: query, duration: Number(query.split("_").at(-1)) / 10, source_url: `https://example.invalid/${query}`,
        non_cacheable: false, artist: "Artist", track: query, album: "", channel: "",
      }];
    };
    bot.library.downloadAudio = fakeDownload;
    bot.startLoops();
  });

  after(async () => {
    tunables.idlePlayerSeconds = oldIdle;
    await bot.stop();
    rmSync(dir, { recursive: true, force: true });
  });

  const flush = (): Promise<void> => (bot as unknown as { messages: { join(): Promise<void> } }).messages.join();
  const cmd = async (room: string, text: string): Promise<void> => {
    await bot.handleCommand(room, `!m ${text}`);
    await sleep(50);
    await flush();
    bot.dropIdlePlayers();
  };
  const msgs = (room: string): string[] => matrix.texts(room);
  const titles = (room: string): unknown[] => bot.players.get(room)!.tracks.tracks().map((t) => t.title);
  const current = (room: string): unknown => bot.players.get(room)?.tracks.current?.title;
  const limitHits = (room: string, n: string): number => msgs(room).filter((t) => t.includes(n)).length;

  it("limit 1: a second room is refused, before any download", async () => {
    await cmd(A, "play a1_5");
    await cmd(A, "play a2_50");
    const pa = bot.players.get(A)!;
    assert.ok(pa.inCall);
    assert.equal(current(A), "a1_5");
    assert.deepEqual(pa.tracks.queue.map((t) => t.title), ["a2_50"]);
    await cmd(B, "play b1_3");
    assert.equal(limitHits(B, "1 call"), 1, msgs(B).join("|"));
    config.STREAM_FIRST_IDLE = true;
    const files = readdirSync(audio).length;
    await cmd(B, "play b9_3");
    config.STREAM_FIRST_IDLE = false;
    assert.equal(limitHits(B, "1 call"), 2);
    assert.equal(readdirSync(audio).length, files, "no download");
    assert.ok(!bot.players.has(B), "idle player dropped");
    assert.equal(current(A), "a1_5");
  });

  it("auto-advance, leave keeps the queue, another room can then join", async () => {
    await sleep(700);
    assert.equal(current(A), "a2_50");
    const pa = bot.players.get(A)!;
    await cmd(A, "leave");
    assert.ok(!pa.wantsCall);
    assert.ok(pa.tracks.current && bot.players.has(A));
    await cmd(A, "stop");
    assert.ok(msgs(A).at(-1)!.includes("join") && pa.tracks.current, msgs(A).at(-1));
    await cmd(A, "join");
    await cmd(A, "stop");
    await cmd(A, "leave");
    assert.ok(!bot.players.has(A), "dropped after stop + leave");
    await cmd(B, "play b1_3");
    assert.ok(bot.players.get(B)!.inCall);
    assert.equal(current(B), "b1_3");
    await cmd(B, "stop");
    await cmd(B, "leave");
  });

  it("limit 2: separate queues, volume and messages; cache protected for both", async () => {
    config.WORKER_MAX_CALLS = 2;
    matrix.sent = [];
    emitted = [];
    await cmd(A, "play x1_20");
    await cmd(A, "play x2_20");
    await cmd(B, "play y1_20");
    await cmd(B, "play y2_20");
    const pa = bot.players.get(A)!, pb = bot.players.get(B)!;
    assert.ok(pa.inCall && pb.inCall && pa.worker !== pb.worker);
    assert.deepEqual(titles(A), ["x1_20", "x2_20"]);
    assert.deepEqual(titles(B), ["y1_20", "y2_20"]);
    await cmd(A, "skip");
    assert.equal(current(A), "x2_20");
    assert.equal(current(B), "y1_20");
    await cmd(A, "volume 30");
    assert.deepEqual((pa.worker as FakeWorker).audio, [pa.normalizeAudio, pa.fadeInMs, 30]);
    assert.equal(pb.volumePercent, config.VOLUME_PERCENT);
    assert.equal((pb.worker as FakeWorker).audio![2], config.VOLUME_PERCENT);
    const inUse = new Set([...bot.library.inUseFiles()].map((p) => parse(p).name));
    for (const name of ["x2_20", "y1_20", "y2_20"]) assert.ok(inUse.has(name), name);
    assert.ok(msgs(A).some((t) => t.includes("x1_20")) && !msgs(B).some((t) => t.includes("x1_20")));
    assert.ok(msgs(B).some((t) => t.includes("y1_20")));
    assert.deepEqual(new Set(emitted.filter((e) => e.kind === "track_started").map((e) => e.roomId)), new Set([A, B]));
    await cmd(C, "join !d:x");
    assert.equal(limitHits(C, "2 calls"), 1, msgs(C).join("|"));
    await cmd(A, "queue");
    assert.ok(msgs(A).at(-1)!.includes("x2_20") && !msgs(A).at(-1)!.includes("y1_20"));
    await cmd(B, "stop");
    assert.ok(!pb.tracks.current && !pb.tracks.queue.length && pa.tracks.current);
  });

  it("remote join: a room starts and controls another room's call", async () => {
    await cmd(B, "leave");
    await cmd(C, "join !b:x");
    const pb = bot.players.get(B)!;
    assert.ok(pb.inCall);
    await cmd(C, "play z1_20");
    assert.equal(pb.tracks.current?.title, "z1_20");
    assert.ok(!bot.players.has(C));
    await cmd(C, "leave");
    assert.ok(!pb.wantsCall);
  });

  it("a player busy with a slow download survives the idle sweep", async () => {
    let started!: () => void;
    const began = new Promise<void>((r) => { started = r; });
    bot.library.downloadAudio = async (q) => {
      started();
      await sleep(300);
      return fakeDownload(q);
    };
    const task = bot.handleCommand(D, "!m play slow_20");
    await began;
    const pd = bot.players.get(D)!;
    for (let i = 0; i < 5; i++) {
      bot.dropIdlePlayers();
      await sleep(50);
    }
    await task;
    bot.library.downloadAudio = fakeDownload;
    assert.equal(bot.players.get(D), pd);
    assert.ok(pd.inCall);
    assert.equal(pd.tracks.current?.title, "slow_20");
    await cmd(D, "stop");
    await cmd(D, "leave");
    assert.ok(!bot.players.has(D));
  });

  it("shutdown closes the open play for the scrobbler and every worker can stop", async () => {
    emitted = [];
    const players = [...bot.players.values()];
    for (const p of players) p.shutdown();
    await Promise.all(players.map((p) => p.worker.stop()));
    assert.deepEqual(emitted.filter((e) => e.kind === "track_finished"), [{ roomId: A, kind: "track_finished" }]);
    assert.ok(FakeWorker.instances.every((w) => !w.running));
  });
});
