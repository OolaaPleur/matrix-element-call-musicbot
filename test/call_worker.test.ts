// CallWorkerHost and RoomCallHandle against the fake Node worker (fakeproj/): the host's part of
// tests/test_worker_host.py, without the bot. No LiveKit, no Matrix.
import assert from "node:assert/strict";
import { rmSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { after, before, describe, it } from "node:test";
import { sleep } from "../src/aio.ts";
import { CallWorkerHost, type RoomCallHandle, type WorkerEvent } from "../src/call_worker.ts";
import { setupLogging } from "../src/log.ts";
import { tmp } from "./helpers/fakes.ts";

setupLogging({ level: "ERROR" });
const dir = tmp("mb-host");
const ignoreStop = join(dir, "ignore-stop");
const A = "!a:x", B = "!b:x", C = "!c:x";
const FAKE_ENV = { FAKE_FAIL_JOIN: C, FAKE_IGNORE_STOP_FILE: ignoreStop };

describe("call worker host and room handles", { timeout: 120_000 }, () => {
  const host = new CallWorkerHost(join(import.meta.dirname, "fakeproj"), { heartbeatInterval: 1, envOverrides: FAKE_ENV });
  const events = new Map<string, WorkerEvent[]>();
  const handle = (room: string): RoomCallHandle => {
    const h = host.handle(room);
    if (!events.has(room)) {
      events.set(room, []);
      h.setEventHandler((e) => events.get(room)!.push(e));
    }
    return h;
  };
  const names = (room: string): string[] => events.get(room)!.map((e) => e.event ?? "");
  let pid1: number | null = null;

  before(() => { handle(A); handle(B); handle(C); });
  after(async () => {
    await host.shutdown();
    rmSync(dir, { recursive: true, force: true });
  });

  it("two calls, one worker process", async () => {
    await handle(A).start(A);
    pid1 = host.pid;
    await handle(B).start(B);
    assert.equal(host.pid, pid1);
    assert.ok(handle(A).running && handle(B).running);
    await handle(A).play("a_30.opus", "a");
    await sleep(200);
    assert.equal(handle(A).state, "playing");
    assert.equal(handle(B).state, "joined");
  });

  it("terminal events go to their own room, another track's are skipped, control events are not eaten", async () => {
    const watcher = handle(A).waitForPlaybackTerminal("a2_10.opus");
    await handle(A).play("a2_10.opus"); // play_stopped of a_30 arrives first: skipped
    const end = await watcher;
    assert.deepEqual([end.event, end["source"]], ["play_ended", "a2_10.opus"]);
    assert.ok(!names(B).includes("play_ended"));
  });

  it("a failed join doesn't disturb the others", async () => {
    await assert.rejects(handle(C).start(C), /nope/);
    assert.equal(handle(C).desiredRoomId, null);
    assert.ok(host.processRunning && handle(A).running);
  });

  it("ignored stops: that room alone is recovered", async () => {
    await handle(B).play("b_80.opus");
    await sleep(300);
    writeFileSync(ignoreStop, B);
    const first = await handle(B).stopPlayback(true, 500);
    const second = await handle(B).stopPlayback(true, 500);
    rmSync(ignoreStop);
    assert.deepEqual([first, second], [false, false]);
    assert.ok(names(B).includes("worker_recovering") && names(B).includes("worker_recovered"), names(B).join());
    assert.ok(handle(B).running && !names(A).includes("worker_recovering"));
    assert.equal(host.pid, pid1);
  });

  it("a crash: respawned, every wanted room rejoined and told", async () => {
    host.kill();
    for (let i = 0; i < 80 && !(names(A).includes("worker_restarted") && names(B).includes("worker_restarted")); i++) await sleep(100);
    for (const room of [A, B]) {
      assert.ok(names(room).includes("worker_exited") && names(room).includes("worker_restarted"), names(room).join());
      assert.ok(handle(room).running);
    }
    assert.ok(!names(C).includes("worker_restarted"));
    assert.ok(host.pid !== null && host.pid !== pid1);
    assert.equal(host.restartAttempts, 0);
  });

  it("the process stops with the last call, starts again with the next, and shutdown stops it", async () => {
    await handle(A).stop();
    assert.ok(host.processRunning && handle(B).running);
    await handle(B).stop();
    assert.ok(!host.processRunning);
    await handle(A).start(A);
    assert.ok(host.processRunning && handle(A).running);
    await host.shutdown();
    assert.ok(!host.processRunning && !handle(A).running);
  });
});
