// The Node call worker: one process for all calls, one handle per room (port of call_worker_process.py).
//
// `CallWorkerHost` runs call_worker/src/join_call.js (spawned with the first call, stopped after the last
// one), pings it, and restarts it if it dies: every call that was wanted is joined again and each room is
// told (`worker_restarted`), so its player replays the current track. `RoomCallHandle` is one room's view
// of it, with the interface RoomPlayer uses.
//
// Protocol (newline-delimited JSON): commands carry `room_id` (join, leave, play, stop, set_audio, pause,
// resume) except `ping` and `shutdown`; the worker answers `ready` once at start, then room events with
// `room_id` (joined, join_failed, left, play_started, play_ended, play_stopped, play_failed, error, ...)
// and process events without it (pong, e2ee_unavailable, error).
import { spawn, type ChildProcessWithoutNullStreams } from "node:child_process";
import { existsSync } from "node:fs";
import { join } from "node:path";
import { createInterface } from "node:readline";
import { AsyncQueue, CancelledError, Mutex, Task, TimeoutError, settledWithin, sleep, withTimeout } from "./aio.ts";
import { errText, makeLogger } from "./log.ts";
import { isDict } from "./pycompat.ts";

const log = makeLogger("call_worker_process");

const WORKER_PROBLEM_WORDS = ["error", "fatal", "fail", "warn", "timeout", "exception"];
// Printed at every start of the worker, nothing to act on.
const WORKER_HARMLESS_RE = /default global (?:override|underride) push rule|LiveKit is best-tested on Node/;
const TERMINAL_EVENTS = new Set(["play_ended", "play_stopped", "play_failed"]);
// Join/leave answers go to their own queue: a playback watcher reading the
// terminal events must not swallow the "joined" a rejoin is waiting for.
const CONTROL_EVENTS = new Set(["joined", "join_failed", "left"]);
// Process events every room's player hears about.
const BROADCAST_EVENTS = new Set(["e2ee_unavailable"]);
const LEAVE_TIMEOUT_MS = 15_000;

export type WorkerEvent = Record<string, unknown> & { event?: string };
export type EventHandler = (event: WorkerEvent) => void;

/** What the player and the bot use of a room's call. */
export interface CallHandle {
  readonly available: boolean;
  readonly running: boolean;
  readonly roomId: string | null;
  readonly desiredRoomId: string | null;
  readonly state: string;
  readonly lastPongTs: number | null;
  readonly restartAttempts: number;
  readonly maxRestartAttempts: number;
  readonly consecutiveStopTimeouts: number;
  readonly stopTimeoutRestartThreshold: number;
  setEventHandler(handler: EventHandler): void;
  beginShutdown(): void;
  reserve(roomId: string): void;
  release(): void;
  start(roomId: string): Promise<void>;
  stop(): Promise<void>;
  play(file: string, title?: string | null, options?: PlayOptions): Promise<void>;
  playStream(url: string, title?: string | null, options?: PlayOptions): Promise<void>;
  pausePlayback(): Promise<void>;
  resumePlayback(): Promise<void>;
  setAudioSettings(normalizeAudio: boolean, fadeInMs: number, volumePercent: number): Promise<void>;
  stopPlayback(waitForTerminal?: boolean, timeoutMs?: number): Promise<boolean>;
  waitForPlaybackTerminal(expectedSource?: string | null, signal?: AbortSignal): Promise<WorkerEvent>;
}

export interface PlayOptions {
  /** seconds into the track to start at */
  start?: number;
  /** start paused (seek while paused) */
  paused?: boolean;
  /** radio: ffmpeg reaches the network only through this proxy */
  guardProxy?: string;
}

const playFields = (o: PlayOptions = {}): Record<string, unknown> => ({
  ...(o.start && o.start > 0 ? { start: o.start } : {}), ...(o.paused ? { paused: true } : {}),
  ...(o.guardProxy ? { guard_proxy: o.guardProxy } : {}),
});

export interface HostOptions {
  maxRestartAttempts?: number;
  /** seconds */
  heartbeatInterval?: number;
  stopTimeoutRestartThreshold?: number;
  /** Kept by reference: the bot adds MATRIX_DEVICE_ID after it knows its device. */
  envOverrides?: Record<string, string>;
}

/** Error text for a room message. */
const reason = (e: unknown): string => (e instanceof Error ? e.message || e.name : String(e));

const alive = (p: ChildProcessWithoutNullStreams): boolean => p.exitCode === null && p.signalCode === null;

export class CallWorkerHost {
  readonly scriptPath: string;
  private readonly workerDir: string;
  private process: ChildProcessWithoutNullStreams | null = null;
  private exited: Promise<number> = Promise.resolve(0);
  private ready = false;
  private onReady: (() => void) | null = null;
  private heartbeat: Task | null = null;
  // Spawning, stopping and restarting the process.
  private readonly lifecycle = new Mutex();
  private onPong: (() => void) | null = null;
  private readonly rooms = new Map<string, RoomCallHandle>();
  private intentionalStop = false;
  // Set when the bot shuts down: systemd sends SIGTERM to the worker as well,
  // and its exit must not be "recovered" by spawning a new one.
  private shuttingDown = false;
  restartAttempts = 0;
  readonly maxRestartAttempts: number;
  private readonly heartbeatMs: number;
  readonly stopTimeoutRestartThreshold: number;
  private readonly envOverrides: Record<string, string>;
  /** Seconds for a join, including the process start (with E2EE: device check, rust crypto, cross-signing). */
  joinTimeout = 35.0;
  lastPongTs: number | null = null;

  constructor(projectRoot: string, o: HostOptions = {}) {
    this.workerDir = join(projectRoot, "call_worker");
    this.scriptPath = join(this.workerDir, "src", "join_call.js");
    this.maxRestartAttempts = Math.max(0, Math.trunc(o.maxRestartAttempts ?? 3));
    this.heartbeatMs = Math.max(1.0, o.heartbeatInterval ?? 10.0) * 1000;
    this.stopTimeoutRestartThreshold = Math.max(1, Math.trunc(o.stopTimeoutRestartThreshold ?? 2));
    this.envOverrides = o.envOverrides ?? {};
  }

  get available(): boolean {
    return existsSync(this.scriptPath);
  }

  get processRunning(): boolean {
    return this.process !== null && alive(this.process);
  }

  get pid(): number | null {
    return this.process?.pid ?? null;
  }

  /** Test hook: kill the worker as a crash would. */
  kill(): void {
    this.process?.kill("SIGKILL");
  }

  /** The handle of `roomId`'s call (one per room, kept). */
  handle(roomId: string): RoomCallHandle {
    let h = this.rooms.get(roomId);
    if (!h) this.rooms.set(roomId, (h = new RoomCallHandle(this, roomId)));
    return h;
  }

  private wanted(): RoomCallHandle[] {
    return [...this.rooms.values()].filter((h) => h.desiredRoomId);
  }

  beginShutdown(): void {
    this.shuttingDown = true;
  }

  // ── process ───────────────────────────────────────────────────────────────

  ensureProcess(timeoutSeconds: number): Promise<void> {
    return this.lifecycle.run(async () => {
      if (this.processRunning && this.ready) return;
      if (this.shuttingDown) throw new Error("Bot is shutting down");
      if (!this.processRunning) await this.spawnLocked();
      await this.waitReady(timeoutSeconds);
    });
  }

  private async waitReady(timeoutSeconds: number): Promise<void> {
    if (this.ready) return;
    let exitedFirst = false;
    const got = new Promise<void>((r) => { this.onReady = r; });
    const gone = this.exited.then(() => { exitedFirst = true; });
    await settledWithin(Promise.race([got, gone]), timeoutSeconds * 1000);
    this.onReady = null;
    if (this.ready) return;
    // Don't keep a half-started worker.
    const failed = exitedFirst;
    await this.stopLocked();
    if (failed) throw new Error("Call worker exited during start-up (see call_worker/call_worker.log)");
    throw new TimeoutError(`Call worker not ready after ${Math.round(timeoutSeconds)}s`);
  }

  private async spawnLocked(): Promise<void> {
    const env: NodeJS.ProcessEnv = { ...process.env };
    delete env["MATRIX_ROOM_ID"];
    Object.assign(env, this.envOverrides);
    this.ready = false;
    this.intentionalStop = false;
    const child = spawn("node", [this.scriptPath], { cwd: this.workerDir, env, stdio: ["pipe", "pipe", "pipe"] });
    await new Promise<void>((resolve, reject) => {
      child.once("spawn", resolve);
      child.once("error", reject);
    });
    child.on("error", (e) => log.warn(`Call worker process: ${errText(e)}`));
    child.stdin.on("error", (e) => log.debug(`Call worker stdin: ${errText(e)}`));
    this.process = child;
    this.exited = new Promise<number>((r) => child.once("exit", (code, sig) => r(code ?? (sig ? -1 : 0))));
    log.info(`Call worker process started (pid ${child.pid})`);
    createInterface({ input: child.stdout, crlfDelay: Infinity }).on("line", (line) => this.onStdout(child, line));
    createInterface({ input: child.stderr, crlfDelay: Infinity }).on("line", (line) => this.onStderr(line));
    void this.exited.then((code) => this.monitor(child, code)).catch((e) => log.exception("Call worker monitor failed", e));
    this.heartbeat = new Task((signal) => this.heartbeatLoop(child, signal), "heartbeat");
  }

  private async stopLocked(): Promise<void> {
    this.intentionalStop = true;
    this.cancelHeartbeat();
    const proc = this.process;
    if (proc && alive(proc)) {
      let exited = false;
      try {
        await this.send({ type: "shutdown" });
        exited = await settledWithin(this.exited, 12_000);
      } catch { /* terminate below */ }
      if (!exited) {
        log.warn("Call worker did not exit gracefully, terminating");
        proc.kill("SIGTERM");
        if (!(await settledWithin(this.exited, 4_000))) {
          proc.kill("SIGKILL");
          await this.exited;
        }
      }
    }
    this.process = null;
    this.ready = false;
    for (const h of this.rooms.values()) h.processGone();
  }

  /** Bot shutdown: leave every call and stop the process. */
  async shutdown(): Promise<void> {
    this.shuttingDown = true;
    await this.lifecycle.run(async () => {
      for (const h of this.rooms.values()) h.desiredRoomId = null;
      await this.stopLocked();
    });
  }

  stopIfUnused(): Promise<void> {
    return this.lifecycle.run(async () => {
      if (this.wanted().length || !this.processRunning) return;
      log.info("No calls left, stopping the call worker process");
      await this.stopLocked();
    });
  }

  private async monitor(proc: ChildProcessWithoutNullStreams, code: number): Promise<void> {
    const restart = await this.lifecycle.run(async () => {
      if (this.process !== proc || this.intentionalStop || this.shuttingDown) return false;
      log.error(`Call worker exited unexpectedly with code ${code}`);
      this.cancelHeartbeat();
      this.process = null;
      this.ready = false;
      const wanted = this.wanted();
      for (const h of this.rooms.values()) h.processGone(true);
      this.broadcast({ event: "worker_exited", code }, wanted);
      if (!wanted.length) return false;
      if (this.restartAttempts >= this.maxRestartAttempts) {
        this.broadcast({ event: "worker_restart_failed", reason: "max_restarts" }, wanted);
        for (const h of wanted) h.desiredRoomId = null;
        return false;
      }
      this.restartAttempts++;
      const backoff = Math.min(8, 2 ** this.restartAttempts);
      this.broadcast({ event: "worker_restart_attempt", attempt: this.restartAttempts, backoff }, wanted);
      await sleep(backoff * 1000);
      try {
        await this.spawnLocked();
        await this.waitReady(this.joinTimeout);
      } catch (e) {
        const still = this.wanted();
        this.broadcast({ event: "worker_restart_failed", reason: reason(e) }, still);
        for (const h of still) h.desiredRoomId = null;
        return false;
      }
      return true;
    });
    if (!restart) return;
    // Outside the lifecycle lock: each join checks the process under it.
    // Each room is told as soon as its own call is back, not after the slowest one.
    const attempt = this.restartAttempts;
    const results = await Promise.all(this.wanted().map(async (h) => {
      try {
        if (!(await h.rejoin())) return false;
      } catch (e) {
        h.desiredRoomId = null;
        h.dispatch({ event: "worker_restart_failed", reason: reason(e) });
        return false;
      }
      h.dispatch({ event: "worker_restarted", attempt });
      return true;
    }));
    if (results.some(Boolean)) this.restartAttempts = 0;
  }

  private broadcast(event: WorkerEvent, handles: RoomCallHandle[]): void {
    for (const h of handles) h.dispatch({ ...event });
  }

  private async heartbeatLoop(proc: ChildProcessWithoutNullStreams, signal: AbortSignal): Promise<void> {
    while (this.process === proc && alive(proc)) {
      await sleep(this.heartbeatMs, signal);
      if (!this.ready) continue;
      const pong = new Promise<void>((r) => { this.onPong = r; });
      try {
        await this.send({ type: "ping" });
      } catch (e) {
        log.error(`Heartbeat loop error: ${errText(e)}`);
        return;
      }
      if (await settledWithin(pong, 6_000)) continue;
      if (signal.aborted) return;
      log.warn("Call worker heartbeat timeout");
      for (const h of this.wanted()) h.dispatch({ event: "worker_heartbeat_timeout" });
      if (alive(proc)) proc.kill("SIGTERM");
      return;
    }
  }

  private cancelHeartbeat(): void {
    this.heartbeat?.cancel();
    this.heartbeat = null;
  }

  send(payload: Record<string, unknown>): Promise<void> {
    const proc = this.process;
    if (!proc || !alive(proc)) return Promise.reject(new Error("Call worker is not running"));
    // ensure_ascii, like before
    const message = JSON.stringify(payload).replace(/[\u007f-\uffff]/g, (c) => `\\u${c.charCodeAt(0).toString(16).padStart(4, "0")}`) + "\n";
    return new Promise((resolve, reject) => proc.stdin.write(message, (e) => (e ? reject(e) : resolve())));
  }

  // ── output ────────────────────────────────────────────────────────────────

  private onStdout(child: ChildProcessWithoutNullStreams, line: string): void {
    const text = line.trimEnd();
    if (!text) return;
    let event: unknown;
    try {
      event = JSON.parse(text);
    } catch {
      log.debug(`[call-worker] ${text}`); // matrix-js-sdk's own progress lines
      return;
    }
    // a line of a process that was replaced meanwhile says nothing about the new one
    if (isDict(event) && (this.process === child || this.process === null)) this.route(event as WorkerEvent);
  }

  private onStderr(line: string): void {
    const text = line.trimEnd();
    if (!text) return;
    // The worker logs everything to call_worker/call_worker.log too; keep only
    // problems at WARNING here, not heartbeats and progress lines.
    const lowered = text.toLowerCase();
    if (WORKER_PROBLEM_WORDS.some((w) => lowered.includes(w)) && !WORKER_HARMLESS_RE.test(text)) log.warn(`[call-worker:stderr] ${text}`);
    else log.debug(`[call-worker:stderr] ${text}`);
  }

  private route(event: WorkerEvent): void {
    const name = event.event ?? "";
    const roomId = event["room_id"];
    if (name === "pong") {
      this.lastPongTs = performance.now() / 1000;
      this.onPong?.();
      return;
    }
    if (name === "ready") {
      log.info(`Call worker ready (device ${String(event["device_id"])}, e2ee ${String(event["e2ee"])})`);
      this.ready = true;
      this.onReady?.();
      return;
    }
    if (typeof roomId === "string" && roomId) {
      const h = this.rooms.get(roomId);
      if (h) h.dispatch(event);
      else log.info(`[call-worker-event] for unknown room ${roomId}: ${JSON.stringify(event)}`);
      return;
    }
    if (BROADCAST_EVENTS.has(name)) this.broadcast(event, this.wanted());
    if (name !== "shutdown_complete") log.info(`[call-worker-event] ${JSON.stringify(event)}`);
  }
}

/** One room's call in the shared worker process. */
export class RoomCallHandle implements CallHandle {
  private readonly host: CallWorkerHost;
  private readonly callRoom: string;
  desiredRoomId: string | null = null;
  private joined = false;
  state = "idle";
  private readonly events = new AsyncQueue<WorkerEvent>(); // playback terminal events
  private readonly control = new AsyncQueue<WorkerEvent>(); // joined / join_failed / left
  private eventHandler: EventHandler | null = null;
  // Join/leave of this room, one at a time.
  private readonly lock = new Mutex();
  consecutiveStopTimeouts = 0;

  constructor(host: CallWorkerHost, roomId: string) {
    this.host = host;
    this.callRoom = roomId;
  }

  get available(): boolean { return this.host.available; }
  get running(): boolean { return this.joined && this.host.processRunning; }
  get roomId(): string | null { return this.running ? this.callRoom : null; }
  get lastPongTs(): number | null { return this.host.lastPongTs; }
  get restartAttempts(): number { return this.host.restartAttempts; }
  get maxRestartAttempts(): number { return this.host.maxRestartAttempts; }
  get stopTimeoutRestartThreshold(): number { return this.host.stopTimeoutRestartThreshold; }

  setEventHandler(handler: EventHandler): void {
    this.eventHandler = handler;
  }

  beginShutdown(): void {
    this.host.beginShutdown();
  }

  /** Mark the call as wanted before start(), so it counts towards the bot's call limit. */
  reserve(roomId: string): void {
    if (!this.running) this.desiredRoomId = roomId;
  }

  /** Undo reserve() when the call wasn't started after all. */
  release(): void {
    if (!this.running) this.desiredRoomId = null;
  }

  // ── join / leave ──────────────────────────────────────────────────────────

  async start(roomId: string): Promise<void> {
    if (roomId !== this.callRoom) throw new Error(`handle of ${this.callRoom} asked to join ${roomId}`);
    if (!this.available) throw new Error(`Call worker script not found: ${this.host.scriptPath}`);
    try {
      await this.lock.run(async () => {
        this.desiredRoomId = roomId;
        if (this.running) return;
        try {
          await this.joinLocked();
        } catch (e) {
          this.desiredRoomId = null;
          await this.leaveQuietly();
          throw e;
        }
      });
    } catch (e) {
      // The process may go if no other call needs it.
      await this.host.stopIfUnused();
      throw e;
    }
  }

  private async joinLocked(): Promise<void> {
    const timeout = this.host.joinTimeout;
    const deadline = performance.now() + timeout * 1000;
    const late = `No 'joined' from the call worker after ${Math.round(timeout)}s`;
    await this.host.ensureProcess(timeout);
    this.drainEvents();
    this.state = "joining";
    await this.host.send({ type: "join", room_id: this.callRoom });
    for (;;) {
      const remaining = deadline - performance.now();
      if (remaining <= 0) throw new TimeoutError(late);
      const event = await withTimeout(remaining, (s) => this.control.get(s), late);
      if (event.event === "joined") {
        this.joined = true;
        this.state = "joined";
        this.consecutiveStopTimeouts = 0;
        log.info(`Call worker joined room ${this.callRoom} (${String(event["mode"] ?? "unknown")})`);
        return;
      }
      if (event.event === "join_failed") {
        this.state = "idle";
        throw new Error(String(event["message"] || "join failed"));
      }
    }
  }

  /** Tell the worker to leave this room (after a failed or timed-out join); never throws. */
  private async leaveQuietly(): Promise<void> {
    this.joined = false;
    this.state = "idle";
    if (!this.host.processRunning) return;
    try {
      await this.host.send({ type: "leave", room_id: this.callRoom });
    } catch { /* gone */ }
  }

  async stop(): Promise<void> {
    await this.lock.run(async () => {
      this.desiredRoomId = null;
      await this.leaveLocked();
    });
    await this.host.stopIfUnused();
  }

  private async leaveLocked(): Promise<void> {
    const wasJoined = this.joined;
    this.state = "stopping";
    if (this.host.processRunning) {
      this.drainEvents();
      try {
        await this.host.send({ type: "leave", room_id: this.callRoom });
        if (wasJoined) {
          await withTimeout(LEAVE_TIMEOUT_MS, async (s) => {
            while ((await this.control.get(s)).event !== "left");
          });
        }
      } catch (e) {
        log.warn(`Leaving the call in ${this.callRoom}: ${errText(e)}`);
      }
    }
    this.joined = false;
    this.state = "idle";
    this.drainEvents();
  }

  /** After a worker restart: join this room's call again. */
  rejoin(): Promise<boolean> {
    return this.lock.run(async () => {
      if (!this.desiredRoomId) return false;
      await this.joinLocked();
      return true;
    });
  }

  /** This room's playback stalled: leave and join its call again (other rooms stay). */
  private async recover(why: string): Promise<void> {
    log.warn(`Recovering the call in ${this.callRoom} (reason=${why})`);
    this.dispatch({ event: "worker_recovering", reason: why });
    try {
      const again = await this.lock.run(async () => {
        if (!this.desiredRoomId) return false;
        await this.leaveLocked();
        await this.joinLocked();
        return true;
      });
      if (!again) return;
    } catch (e) {
      this.state = "error";
      this.dispatch({ event: "worker_restart_failed", reason: reason(e) });
      return;
    }
    this.dispatch({ event: "worker_recovered", reason: why });
  }

  processGone(error = false): void {
    this.joined = false;
    this.state = error && this.desiredRoomId ? "error" : "idle";
    this.drainEvents();
  }

  // ── playback ──────────────────────────────────────────────────────────────

  private sendRoom(payload: Record<string, unknown>): Promise<void> {
    if (!this.running) return Promise.reject(new Error("Call worker is not running"));
    return this.host.send({ ...payload, room_id: this.callRoom });
  }

  play(file: string, title?: string | null, options?: PlayOptions): Promise<void> {
    return this.sendRoom({ type: "play", file, ...(title ? { title } : {}), ...playFields(options) });
  }

  playStream(url: string, title?: string | null, options?: PlayOptions): Promise<void> {
    return this.sendRoom({ type: "play", url, ...(title ? { title } : {}), ...playFields(options) });
  }

  async pausePlayback(): Promise<void> {
    if (this.running) await this.sendRoom({ type: "pause" });
  }

  async resumePlayback(): Promise<void> {
    if (this.running) await this.sendRoom({ type: "resume" });
  }

  async setAudioSettings(normalizeAudio: boolean, fadeInMs: number, volumePercent: number): Promise<void> {
    if (!this.running) return;
    await this.sendRoom({
      type: "set_audio", normalize_audio: normalizeAudio,
      fade_in_ms: Math.max(0, Math.trunc(fadeInMs)), volume_percent: Math.max(0, Math.trunc(volumePercent)),
    });
  }

  async stopPlayback(waitForTerminal = false, timeoutMs = 8000): Promise<boolean> {
    if (!this.running) return true;
    // Nothing playing: the worker sends no terminal event, so waiting would
    // time out and count towards a recovery.
    const wasPlaying = this.state === "playing";
    await this.sendRoom({ type: "stop" });
    if (!waitForTerminal || !wasPlaying) return true;
    try {
      await withTimeout(timeoutMs, (s) => this.waitForPlaybackTerminal(null, s));
    } catch (e) {
      if (e instanceof CancelledError) throw e;
      if (!(e instanceof TimeoutError)) return true; // play_failed: playback ended all the same
      this.consecutiveStopTimeouts++;
      log.warn(`Timed out waiting for playback terminal event after stop in ${this.callRoom} ` +
        `(${this.consecutiveStopTimeouts}/${this.stopTimeoutRestartThreshold})`);
      this.dispatch({ event: "worker_stop_timeout", count: this.consecutiveStopTimeouts, threshold: this.stopTimeoutRestartThreshold });
      if (this.consecutiveStopTimeouts >= this.stopTimeoutRestartThreshold) {
        this.consecutiveStopTimeouts = 0;
        await this.recover("consecutive_stop_timeouts");
      }
      return false;
    }
    return true;
  }

  /** The next play_ended/play_stopped (returned) or play_failed (thrown). With expectedSource, events of
   *  another source are skipped: after a skip the old track's play_stopped arrives after the new watcher
   *  started. Only play_failed is a playback error; other worker errors don't fail the track. */
  async waitForPlaybackTerminal(expectedSource: string | null = null, signal?: AbortSignal): Promise<WorkerEvent> {
    for (;;) {
      const event = await this.events.get(signal);
      const name = event.event ?? "";
      if (!TERMINAL_EVENTS.has(name)) continue;
      const source = event["source"] || event["file"] || event["url"];
      if (expectedSource && source && source !== expectedSource) {
        log.info(`Skipping ${name} of another track`);
        continue;
      }
      if (name === "play_failed") throw new Error(String(event["message"] ?? "Playback failed"));
      return event;
    }
  }

  // ── events ────────────────────────────────────────────────────────────────

  private drainEvents(): void {
    this.events.clear();
    this.control.clear();
  }

  dispatch(event: WorkerEvent): void {
    const name = event.event ?? "";
    if (name === "joined") this.state = "joined";
    else if (name === "play_started") {
      this.state = "playing";
      this.consecutiveStopTimeouts = 0;
    } else if (TERMINAL_EVENTS.has(name)) {
      if (this.running) this.state = "joined";
      this.consecutiveStopTimeouts = 0;
    } else if (name === "left") {
      this.joined = false;
      this.state = "idle";
    }
    // "error" doesn't change the state: most are non-fatal (membership manager,
    // a bad command) and the call keeps playing.

    if (TERMINAL_EVENTS.has(name)) this.events.put(event);
    else if (CONTROL_EVENTS.has(name)) this.control.put(event);

    try {
      this.eventHandler?.(event);
    } catch (e) {
      log.exception("Worker event handler failed", e);
    }

    // stream URLs in play events are signed and long: the worker log has them anyway
    if (name !== "joined" && name !== "left") log.info(`[call-worker-event ${this.callRoom}] ${JSON.stringify(event)}`);
  }
}
