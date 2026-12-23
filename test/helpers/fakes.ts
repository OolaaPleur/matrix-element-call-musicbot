// Fakes for the offline tests: a Matrix port that records what is sent, a call worker, a config.
import { mkdirSync, mkdtempSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { AsyncQueue, Task, sleep } from "../../src/aio.ts";
import { loadConfig, type Config } from "../../src/config.ts";
import type { CallHandle, EventHandler, PlayOptions, WorkerEvent } from "../../src/call_worker.ts";
import type { MatrixPort, RawEvent, RoomEventMeta } from "../../src/matrix.ts";

export const BOT_ID = "@musicbot:example.invalid";

export const tmp = (prefix: string): string => mkdtempSync(join(tmpdir(), `${prefix}-`));

/** A config from TOML text, with its own data and audio folders under `dir`. */
export function testConfig(dir: string, toml: string, env: Record<string, string> = {}): Config {
  mkdirSync(join(dir, "data"), { recursive: true });
  const file = join(dir, "config.toml");
  writeFileSync(file, toml);
  return loadConfig({
    CONFIG_FILE: file, AUDIO_DIR: join(dir, "audio"), MUSIC_DIR: join(dir, "music"), SAVED_QUEUES_FILE: join(dir, "data", "saved_queues.json"), ...env,
  }, join(dir, "data"));
}

export class FakeMatrix implements MatrixPort {
  userId = BOT_ID;
  deviceId = "FAKEDEVICE";
  homeserver = "https://example.invalid";
  accessToken = "test-token";
  onFatal: (reason: string) => void = () => {};
  sent: { roomId: string; type: string; content: Record<string, unknown> }[] = [];
  roomHandler: (roomId: string, ev: RawEvent, meta: RoomEventMeta) => void = () => {};
  inviteHandler: (roomId: string, inviter: string) => void = () => {};
  joined: string[] = [];
  state = new Map<string, RawEvent[]>();
  /** decrypt() answers per event id; missing = no key yet */
  plain = new Map<string, RawEvent>();
  onRoomEvent(h: (roomId: string, ev: RawEvent, meta: RoomEventMeta) => void): void { this.roomHandler = h; }
  onInvite(h: (roomId: string, inviter: string) => void): void { this.inviteHandler = h; }
  leaveHandler: (roomId: string) => void = () => {};
  onLeave(h: (roomId: string) => void): void { this.leaveHandler = h; }
  async prepare(): Promise<void> {}
  async start(): Promise<void> {}
  async joinedRooms(): Promise<string[]> { return this.joined; }
  async join(roomId: string): Promise<string> { this.joined.push(roomId); return roomId; }
  async roomState(roomId: string): Promise<RawEvent[]> { return this.state.get(roomId) ?? []; }
  async roomName(roomId: string): Promise<string> { return roomId; }
  async send(roomId: string, type: string, content: Record<string, unknown>): Promise<string> {
    this.sent.push({ roomId, type, content });
    return `$${this.sent.length}`;
  }
  reactions: { roomId: string; eventId: string; emoji: string; id: string }[] = [];
  redacted: string[] = [];
  uploads: { roomId: string; data: Buffer; mimetype: string }[] = [];
  async react(roomId: string, eventId: string, emoji: string): Promise<string> {
    const id = `$r${this.reactions.length + 1}`;
    this.reactions.push({ roomId, eventId, emoji, id });
    return id;
  }
  async redact(_roomId: string, eventId: string): Promise<void> { this.redacted.push(eventId); }
  async uploadImage(roomId: string, data: Buffer, mimetype: string): Promise<{ url: string }> {
    this.uploads.push({ roomId, data, mimetype });
    return { url: `mxc://example.invalid/${this.uploads.length}` };
  }
  async setTyping(): Promise<void> {}
  async decrypt(_roomId: string, ev: RawEvent): Promise<RawEvent> {
    const p = this.plain.get(ev.event_id);
    if (!p) throw new Error("no key");
    return p;
  }
  async history(): Promise<{ events: RawEvent[]; undecryptable: number }> { return { events: [], undecryptable: 0 }; }
  stop(): void {}
  async idle(): Promise<void> {}
  texts(roomId: string): string[] {
    return this.sent.filter((s) => s.roomId === roomId && s.type === "m.room.message").map((s) => String(s.content["body"]));
  }
}

/** Plays "files" named <name>_<tenths of a second>.opus. */
export class FakeWorker implements CallHandle {
  static instances: FakeWorker[] = [];
  available = true;
  running = false;
  roomId: string | null = null;
  desiredRoomId: string | null = null;
  state = "idle";
  lastPongTs: number | null = null;
  restartAttempts = 0;
  maxRestartAttempts = 3;
  consecutiveStopTimeouts = 0;
  stopTimeoutRestartThreshold = 2;
  played: (string | null | undefined)[] = [];
  audio: [boolean, number, number] | null = null;
  handler: EventHandler = () => {};
  private readonly events = new AsyncQueue<WorkerEvent>();
  private playTask: Task | null = null;
  /** what each play was asked for */
  plays: { source: string; start: number; paused: boolean }[] = [];
  paused = false;
  private source = "";
  private leftMs = 0;
  private since = 0;

  constructor() {
    FakeWorker.instances.push(this);
  }

  setEventHandler(h: EventHandler): void { this.handler = h; }
  reserve(roomId: string): void { if (!this.running) this.desiredRoomId = roomId; }
  release(): void { if (!this.running) this.desiredRoomId = null; }
  beginShutdown(): void {}
  async start(roomId: string): Promise<void> {
    await sleep(10);
    this.desiredRoomId = this.roomId = roomId;
    this.running = true;
    this.state = "joined";
  }
  async stop(): Promise<void> {
    this.playTask?.cancel();
    this.running = false;
    this.roomId = this.desiredRoomId = null;
    this.state = "idle";
  }
  async play(file: string, title?: string | null, o: PlayOptions = {}): Promise<void> {
    if (!this.running) throw new Error("Call worker is not running");
    this.playTask?.cancel();
    this.played.push(title);
    this.plays.push({ source: file, start: o.start ?? 0, paused: Boolean(o.paused) });
    this.state = "playing";
    const length = Number(file.slice(file.lastIndexOf("_") + 1).split(".")[0]) * 100;
    this.source = file;
    // no length in the name (radio): plays until stopped
    this.leftMs = Number.isFinite(length) ? Math.max(0, length - (o.start ?? 0) * 1000) : 3_600_000;
    this.paused = Boolean(o.paused);
    if (!this.paused) this.run();
  }
  private run(): void {
    this.since = performance.now();
    const source = this.source;
    this.playTask = new Task(async (signal) => {
      await sleep(this.leftMs, signal);
      this.state = "joined";
      this.events.put({ event: "play_ended", source });
    });
  }
  playStream(url: string, title?: string | null, o?: PlayOptions): Promise<void> { return this.play(url, title, o); }
  async stopPlayback(): Promise<boolean> {
    if (this.state === "playing") {
      this.playTask?.cancel();
      this.state = "joined";
      this.events.put({ event: "play_stopped", source: null });
    }
    return true;
  }
  async pausePlayback(): Promise<void> {
    if (this.paused || this.state !== "playing") return;
    this.paused = true;
    this.leftMs = Math.max(0, this.leftMs - (performance.now() - this.since));
    this.playTask?.cancel();
  }
  async resumePlayback(): Promise<void> {
    if (!this.paused) return;
    this.paused = false;
    if (this.state === "playing") this.run();
  }
  async setAudioSettings(n: boolean, f: number, v: number): Promise<void> { this.audio = [n, f, v]; }
  async waitForPlaybackTerminal(expected?: string | null, signal?: AbortSignal): Promise<WorkerEvent> {
    for (;;) {
      const ev = await this.events.get(signal);
      if (expected && ev["source"] && ev["source"] !== expected) continue;
      return ev;
    }
  }
}
