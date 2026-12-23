// The real call worker's play/pause/seek logic (call_worker/src/join_call.js) with real ffmpeg; LiveKit and
// matrix-js-sdk are stubbed (they aren't needed to decide what ffmpeg reads and when frames go out).
import assert from "node:assert/strict";
import { spawnSync } from "node:child_process";
import { readFileSync, rmSync } from "node:fs";
import { createRequire } from "node:module";
import { join } from "node:path";
import { after, before, describe, it } from "node:test";
import { sleep } from "../src/aio.ts";
import { tmp } from "./helpers/fakes.ts";

const dir = tmp("mb-worker");
const audio = join(dir, "tone.wav");
const require = createRequire(import.meta.url);

interface Worker {
  audioSource: unknown;
  livekitRoom: unknown;
  enqueuePlay(source: string, title: string | null, type: string, options?: { start?: number; paused?: boolean }): Promise<void>;
  pausePlayback(): boolean;
  resumePlayback(): boolean;
  stopPlayback(): Promise<void>;
}

let CallWorker: new (o: Record<string, unknown>) => Worker;

before(() => {
  const r = spawnSync("ffmpeg", ["-hide_banner", "-loglevel", "error", "-y", "-f", "lavfi", "-i", "sine=frequency=440:sample_rate=48000", "-t", "3", audio]);
  assert.equal(r.status, 0, "ffmpeg");
  const src = join(import.meta.dirname, "..", "call_worker", "src", "join_call.js");
  const code = readFileSync(src, "utf8").replace(/^main\(\)\.catch/m, "module.exports = { CallWorker };\nif (false) main().catch");
  const stub = (name: string): unknown => {
    if (["path", "readline", "child_process", "fs"].includes(name)) return require(name);
    if (name === "matrix-js-sdk/lib/logger") return { logger: { setLevel: () => {} } };
    if (name === "@livekit/rtc-node") return { AudioFrame: class { constructor() {} }, dispose: () => {} };
    return {};
  };
  const module = { exports: {} as { CallWorker: typeof CallWorker } };
  // its log file goes into the current folder
  const proc = { env: {}, cwd: () => dir, stdout: { write: () => true }, on: () => {}, argv: [] };
  new Function("require", "module", "process", "__dirname", code)(stub, module, proc, join(src, ".."));
  CallWorker = module.exports.CallWorker;
});
after(() => rmSync(dir, { recursive: true, force: true }));

function make(): { worker: Worker; frames: () => number; events: string[] } {
  let frames = 0;
  const events: string[] = [];
  const worker = new CallWorker({
    audio: { normalizeAudio: false, fadeInMs: 120, volumePercent: 100 }, log: () => {},
    emit: (e: { event: string }) => void events.push(e.event),
  });
  worker.livekitRoom = {};
  worker.audioSource = { captureFrame: async () => void frames++, waitForPlayout: async () => {} };
  return { worker, frames: () => frames, events };
}

describe("call worker playback", () => {
  it("plays from a start offset", async () => {
    const whole = make(), rest = make();
    await whole.worker.enqueuePlay(audio, null, "file");
    await rest.worker.enqueuePlay(audio, null, "file", { start: 2 });
    assert.equal(whole.frames(), 150); // 3 s of 20 ms frames
    assert.equal(rest.frames(), 50);
    assert.deepEqual(rest.events, ["play_started", "play_ended"]);
  });

  it("starts paused when asked; resume lets it run", async () => {
    const t = make();
    const done = t.worker.enqueuePlay(audio, null, "file", { start: 2, paused: true });
    await sleep(500);
    assert.equal(t.frames(), 0);
    assert.ok(t.worker.resumePlayback());
    await done;
    assert.equal(t.frames(), 50);
  });

  it("pause and resume sent before ffmpeg is there apply to that play", async () => {
    const t = make();
    const done = t.worker.enqueuePlay(audio, null, "file");
    assert.ok(t.worker.pausePlayback());
    await sleep(500);
    assert.equal(t.frames(), 0);
    t.worker.resumePlayback();
    await done;
    assert.equal(t.frames(), 150);
    const u = make();
    const other = u.worker.enqueuePlay(audio, null, "file", { paused: true });
    u.worker.resumePlayback();
    await other;
    assert.equal(u.frames(), 150);
  });

  it("a stopped paused play ends as stopped", async () => {
    const t = make();
    const done = t.worker.enqueuePlay(audio, null, "file", { paused: true });
    await sleep(300);
    await t.worker.stopPlayback();
    await done;
    assert.deepEqual(t.events, ["play_started", "play_stopped"]);
  });
});
