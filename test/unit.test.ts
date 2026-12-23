// Small things the other tests don't pin down.
import assert from "node:assert/strict";
import { existsSync, readFileSync, rmSync, statSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { after, describe, it } from "node:test";
import { AsyncQueue, CancelledError, Mutex, Task, sleep } from "../src/aio.ts";
import { IntegratedBot, formatBytes } from "../src/bot.ts";
import { ConfigError, requireLogin } from "../src/config.ts";
import { logLine, redact, setupLogging } from "../src/log.ts";
import { withRetries } from "../src/matrix.ts";
import { jsonAscii, pyFixed, pyRound } from "../src/pycompat.ts";
import { SavedQueueStore } from "../src/saved_queues.ts";
import { FakeMatrix, FakeWorker, testConfig, tmp } from "./helpers/fakes.ts";

setupLogging({ level: "ERROR" });
const dirs: string[] = [];
const mk = (): string => { const d = tmp("mb-unit"); dirs.push(d); return d; };
after(() => { for (const d of dirs) rmSync(d, { recursive: true, force: true }); });

describe("asyncio stand-ins", () => {
  it("a cancelled lock waiter or queue getter takes nothing with it", async () => {
    const lock = new Mutex();
    const order: string[] = [];
    const a = new Task((s) => lock.run(async () => { await sleep(30); order.push("a"); }, s));
    const b = new Task((s) => lock.run(() => void order.push("b"), s));
    const c = new Task((s) => lock.run(() => void order.push("c"), s));
    b.cancel();
    await Promise.all([a.promise, b.promise, c.promise]);
    assert.deepEqual(order, ["a", "c"]);
    assert.ok(!lock.locked);

    const q = new AsyncQueue<number>();
    const abort = new AbortController();
    const first = q.get(abort.signal);
    abort.abort();
    await assert.rejects(first, CancelledError);
    q.put(1);
    assert.equal(await q.get(), 1);
  });
});

describe("Python formatting", () => {
  it("rounds halves to even", () => {
    assert.deepEqual([0.5, 1.5, 2.5, 59.5].map(pyRound), [0, 2, 2, 60]);
    assert.deepEqual([0.25, 0.35, 2.0, 0, 1.005].map((x) => pyFixed(x, 1)), ["0.2", "0.3", "2.0", "0.0", "1.0"]);
    assert.equal(formatBytes(1_073_741_824), "1.0 GB");
    assert.equal(jsonAscii({ a: "ü😀" }), '{\n  "a": "\\u00fc\\ud83d\\ude00"\n}');
  });
});

describe("files and configuration", () => {
  it("saved queues: hostile names are ordinary names, an unreadable file is never overwritten", () => {
    const file = join(mk(), "q.json");
    const store = new SavedQueueStore(file);
    for (const name of ["__proto__", "constructor", "x"]) store.saveQueue("!r:x", name, [{ source_url: "u" }]);
    assert.deepEqual(store.listNames("!r:x"), ["__proto__", "constructor", "x"]);
    assert.equal(store.loadQueue("!r:x", "toString"), null);
    assert.equal(statSync(file).mode & 0o777, 0o600);
    writeFileSync(file, "{ broken");
    assert.deepEqual(store.listNames("!r:x"), []);
    assert.throws(() => store.saveQueue("!r:x", "y", []), /unreadable/);
    assert.equal(readFileSync(file, "utf8"), "{ broken");
  });

  it("bad values are configuration errors, a missing login names the setup", () => {
    for (const toml of ["[audio]\nvolume_percent = 201", '[audio]\ncache_mode = "x"', '[worker]\ne2ee = "maybe"', "[playlist]\nmax_tracks_per_request = 0", '[audio]\nfade_in_ms = "a"']) {
      assert.throws(() => testConfig(mk(), toml), ConfigError, toml);
    }
    assert.throws(() => requireLogin(testConfig(mk(), "")), /node src\/setup\.ts/);
    const c = testConfig(mk(), "[audio]\ncache_max_bytes = 1", { COMMAND_PREFIX: "!x" });
    assert.equal(c.AUDIO_CACHE_MAX_BYTES, 200 * 1024 * 1024);
    assert.equal(c.COMMAND_PREFIX, "!x");
  });

  it("logs: rotation, the clean log without MatrixRTC noise, no secrets", () => {
    const d = mk();
    setupLogging({ level: "INFO", file: join(d, "a.log"), cleanFile: join(d, "c.log"), filterNoise: true, maxBytes: 300, backups: 2 });
    for (let i = 0; i < 10; i++) logLine("INFO", "t", `line ${i} ${"x".repeat(60)}`);
    logLine("INFO", "t", "[MatrixRTCSession] noise");
    logLine("INFO", "t", "Authorization: Bearer abc.def access_token=hunter2");
    setupLogging({ level: "ERROR" });
    assert.ok(existsSync(join(d, "a.log.1")) && existsSync(join(d, "a.log.2")) && !existsSync(join(d, "a.log.3")));
    assert.ok(readFileSync(join(d, "a.log"), "utf8").includes("MatrixRTCSession") || readFileSync(join(d, "a.log.1"), "utf8").includes("MatrixRTCSession"));
    assert.ok(!readFileSync(join(d, "c.log"), "utf8").includes("MatrixRTCSession"));
    assert.ok(!redact("access_token=hunter2 syt_abc_def").includes("hunter2"));
    assert.equal(
      redact(`{"url":"https://rr1---sn-x.googlevideo.com/videoplayback?ip=1.2.3.4&sig=abc","title":"T"}`),
      `{"url":"https://rr1---sn-x.googlevideo.com/videoplayback?…","title":"T"}`,
    );
    assert.ok(!readFileSync(join(d, "a.log"), "utf8").includes("hunter2"));
  });
});

describe("Matrix behaviour kept from matrix-nio", () => {
  it("waits out rate limits and retries; other errors are not retried", async () => {
    let calls = 0;
    const stop = new AbortController().signal;
    const out = await withRetries(async () => {
      if (++calls < 3) throw { statusCode: 429, retryAfterMs: 5 };
      return "ok";
    }, stop, "test");
    assert.deepEqual([out, calls], ["ok", 3]);
    await assert.rejects(withRetries(async () => { throw Object.assign(new Error("no"), { statusCode: 403 }); }, stop, "test"), /no/);
    const abort = new AbortController();
    const p = withRetries(async () => { throw { statusCode: 429, retryAfterMs: 60_000 }; }, abort.signal, "test");
    setTimeout(() => abort.abort(), 10);
    await assert.rejects(p, CancelledError);
  });

  it("call members (per device and legacy), and a message whose key arrives late", async () => {
    const d = mk();
    const matrix = new FakeMatrix();
    const bot = new IntegratedBot(testConfig(d, ""), matrix, { dataDir: join(d, "data"), decryptRetrySeconds: [0.02, 0.05] });
    bot.newWorker = () => new FakeWorker();
    bot.startLoops();
    const member = (stateKey: string, content: Record<string, unknown>): void =>
      matrix.roomHandler("!r:x", { type: "org.matrix.msc3401.call.member", event_id: "$m", sender: "@a:x", state_key: stateKey, content }, { history: false });
    member("_@alice:x_ONE_m.call", { application: "m.call" });
    member("_@alice:x_TWO_m.call", { application: "m.call" });
    member("@bob:x", { memberships: [{ application: "m.call" }] });
    member("_@alice:x_ONE_m.call", {});
    assert.deepEqual(bot.getCallParticipants("!r:x").sort(), ["@alice:x", "@bob:x"]);
    member("_@alice:x_TWO_m.call", {});
    member("@bob:x", { memberships: [] });
    assert.deepEqual(bot.getCallParticipants("!r:x"), []);

    const ts = Date.now() + 10;
    const enc = { type: "m.room.encrypted", event_id: "$e", sender: "@a:x", origin_server_ts: ts, content: { session_id: "s" } };
    matrix.roomHandler("!r:x", enc, { history: false });
    matrix.plain.set("$e", { type: "m.room.message", event_id: "$e", sender: "@a:x", origin_server_ts: ts, content: { msgtype: "m.text", body: "!m defaults" } });
    await sleep(150);
    assert.ok(matrix.texts("!r:x").some((t) => t.includes("Default config")));
    await bot.stop();
  });
});
