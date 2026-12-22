// The bot with the real CallWorkerHost driving a fake Node worker (fakeproj/), port of
// tests/test_worker_host.py. No LiveKit, no Matrix.
import assert from "node:assert/strict";
import { mkdirSync, rmSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { after, before, describe, it } from "node:test";
import { sleep } from "../src/aio.ts";
import { IntegratedBot } from "../src/bot.ts";
import { setupLogging } from "../src/log.ts";
import { FakeMatrix, testConfig, tmp } from "./helpers/fakes.ts";

setupLogging({ level: "ERROR" });
const dir = tmp("mr-host");
const audio = join(dir, "audio");
const parts = join(dir, "participants");
const ignoreStop = join(dir, "ignore-stop");
const A = "!a:x", B = "!b:x", C = "!c:x";
const FAKE_ENV = {
  FAKE_MARKER: join(dir, "crashed"), FAKE_FAIL_JOIN: C, FAKE_PARTICIPANTS_DIR: parts, FAKE_IGNORE_STOP_FILE: ignoreStop,
};

describe("call worker host", { timeout: 120_000 }, () => {
  const matrix = new FakeMatrix();
  let bot: IntegratedBot;
  let pid1: number | null = null;

  before(() => {
    Object.assign(process.env, FAKE_ENV);
    mkdirSync(audio, { recursive: true });
    mkdirSync(parts);
    const config = testConfig(dir, `[audio]\nauto_advance_buffer = 0.5\nstream_first_idle = false\n[worker]\ne2ee = "false"\nskip_cooldown_seconds = 0.0\nheartbeat_interval_seconds = 1.0\nmax_calls = 3\nleave_when_alone_seconds = 1\n`);
    bot = new IntegratedBot(config, matrix, { dataDir: join(dir, "data"), workerRoot: join(import.meta.dirname, "fakeproj") });
    bot.library.downloadAudio = async (query) => {
      const file = join(audio, `${query}.opus`);
      writeFileSync(file, "x");
      return [true, {
        file, title: query, duration: Number(query.split("_").at(-1)) / 10, source_url: `https://example.invalid/${query}`,
        non_cacheable: false, artist: "", track: "", album: "", channel: "",
      }];
    };
    bot.startLoops();
  });

  after(async () => {
    await bot.stop();
    for (const k of Object.keys(FAKE_ENV)) delete process.env[k];
    rmSync(dir, { recursive: true, force: true });
  });

  const flush = (): Promise<void> => (bot as unknown as { messages: { join(): Promise<void> } }).messages.join();
  const cmd = async (room: string, text: string, wait = 100): Promise<void> => {
    await bot.handleCommand(room, `!m ${text}`);
    await sleep(wait);
    await flush();
  };
  const msgs = (room: string): string[] => matrix.texts(room);
  const p = (room: string) => bot.players.get(room)!;
  const host = () => bot.workerHost;

  it("two calls, one worker process", async () => {
    await cmd(A, "play a1_30");
    pid1 = host().pid;
    await cmd(B, "play b1_30");
    assert.ok(p(A).inCall && p(B).inCall);
    assert.equal(host().pid, pid1);
    assert.equal(p(A).worker.state, "playing");
    assert.equal(p(B).worker.state, "playing");
  });

  it("per-room events: A advances on its own play_ended", async () => {
    await cmd(A, "play a2_30");
    await sleep(3300);
    assert.equal(p(A).tracks.current?.title, "a2_30");
    assert.ok([undefined, "b1_30"].includes(p(B).tracks.current?.title as string | undefined));
  });

  it("a failed join doesn't disturb the others", async () => {
    await cmd(C, "join", 500);
    assert.ok(msgs(C).some((t) => t.includes("nope")), msgs(C).join("|"));
    assert.ok(!bot.players.get(C)?.wantsCall);
    assert.ok(host().processRunning && p(A).inCall);
  });

  it("ignored stops: that room alone is recovered", async () => {
    await cmd(B, "play b3_80");
    await sleep(300);
    const aMessages = msgs(A).length;
    writeFileSync(ignoreStop, B);
    const t1 = await p(B).worker.stopPlayback(true, 500);
    const t2 = await p(B).worker.stopPlayback(true, 500);
    rmSync(ignoreStop);
    await sleep(300);
    await flush();
    assert.deepEqual([t1, t2], [false, false]);
    assert.ok(p(B).inCall && ["joined", "playing"].includes(p(B).worker.state), p(B).worker.state);
    assert.ok(msgs(B).some((t) => t.toLowerCase().includes("recover")));
    assert.ok(p(A).inCall);
    assert.ok(!msgs(A).slice(aMessages).some((t) => t.toLowerCase().includes("recover")), "A heard nothing of it");
    assert.equal(host().pid, pid1);
  });

  it("a crash during play: restart, both rooms rejoined and resynced", async () => {
    await cmd(B, "play b2_50");
    await cmd(A, "play a3_50");
    host().kill();
    for (let i = 0; i < 80; i++) {
      await sleep(100);
      if (p(A).inCall && p(B).inCall && host().pid !== null && host().pid !== pid1) break;
    }
    await sleep(500);
    await flush();
    assert.ok(host().pid !== null && host().pid !== pid1);
    assert.ok(p(A).inCall && p(B).inCall);
    for (const room of [A, B]) assert.ok(msgs(room).some((t) => t.toLowerCase().includes("reconnected")), msgs(room).join("|"));
    assert.equal(p(A).worker.state, "playing");
  });

  it("the process stops with the last call", async () => {
    await cmd(A, "stop");
    await cmd(A, "leave", 300);
    assert.ok(!p(A).wantsCall && p(B).inCall && host().processRunning);
    await cmd(B, "stop");
    await cmd(B, "leave", 500);
    assert.ok(!host().processRunning);
  });

  it("leave when alone: left after the timeout, queue kept; someone back in time: stays", async () => {
    await cmd(B, "join", 500);
    await cmd(B, "play b4_200", 500);
    await cmd(A, "join", 500);
    assert.ok(p(A).inCall && p(B).inCall);
    writeFileSync(join(parts, A), "0");
    await sleep(500);
    writeFileSync(join(parts, A), "2"); // someone came back before the timeout
    writeFileSync(join(parts, B), "0");
    await sleep(2000);
    await flush();
    assert.ok(p(A).inCall, "A stays");
    assert.ok(!p(B).wantsCall, "B left");
    assert.ok(msgs(B).some((t) => t.includes("nobody else")), msgs(B).join("|"));
    assert.equal(p(B).tracks.current?.title, "b4_200");
    assert.ok(host().processRunning);
    writeFileSync(join(parts, B), "1");
    await cmd(B, "join", 800);
    assert.ok(p(B).inCall);
    assert.equal(p(B).worker.state, "playing");
    await cmd(B, "stop");
    await cmd(B, "leave", 300);
    await cmd(A, "leave", 500);
    rmSync(join(parts, A));
    rmSync(join(parts, B));
  });

  it("join again starts a new process; shutdown stops it", async () => {
    await cmd(A, "join", 500);
    assert.ok(host().processRunning && p(A).inCall);
    await host().shutdown();
    assert.ok(!host().processRunning && !p(A).inCall);
  });
});
