// A bot with fake Matrix, call workers and downloads, for the feature tests.
import { mkdirSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { sleep } from "../../src/aio.ts";
import type { Downloaded, Result } from "../../src/audio_queue.ts";
import { IntegratedBot } from "../../src/bot.ts";
import type { RoomPlayer } from "../../src/room_player.ts";
import { FakeMatrix, FakeWorker, testConfig } from "./fakes.ts";

export const BASE_CONFIG: Record<string, string> = {
  audio: "auto_advance_buffer = 0.1\nstream_first_idle = false\nytdlp_auto_update = false\nsoundcloud_fallback = false",
  worker: 'e2ee = "false"\nskip_cooldown_seconds = 0.0',
  bot: "scrobbler_events = true",
  ui: 'cover = "none"\nreaction_buttons = false',
};

export interface Rig {
  dir: string;
  audio: string;
  matrix: FakeMatrix;
  bot: IntegratedBot;
  emitted: { roomId: string; kind: string; content: Record<string, unknown> }[];
  /** run a command and wait until its replies are out */
  cmd(room: string, text: string): Promise<void>;
  flush(): Promise<void>;
  texts(room: string): string[];
  last(room: string): string;
  player(room: string): RoomPlayer;
  worker(room: string): FakeWorker;
  titles(room: string): unknown[];
  download(query: string): Promise<Result<Downloaded>>;
}

/** `extra` adds lines to config sections; a key given there replaces the base one. */
export function rig(dir: string, extra: Record<string, string> = {}, start = true): Rig {
  const sections = new Set([...Object.keys(BASE_CONFIG), ...Object.keys(extra)]);
  const toml = [...sections].map((s) => {
    const keys = new Map<string, string>();
    for (const line of [...(BASE_CONFIG[s] ?? "").split("\n"), ...(extra[s] ?? "").split("\n")]) {
      if (line) keys.set(line.split("=")[0]!.trim(), line);
    }
    return `[${s}]\n${[...keys.values()].join("\n")}\n`;
  }).join("");
  const audio = join(dir, "audio");
  mkdirSync(audio, { recursive: true });
  const config = testConfig(dir, toml);
  const matrix = new FakeMatrix();
  const bot = new IntegratedBot(config, matrix, { dataDir: join(dir, "data") });
  bot.newWorker = () => new FakeWorker();
  const emitted: Rig["emitted"] = [];
  bot.queueEmit = (roomId, type, content) => void emitted.push({ roomId, kind: type.slice(type.lastIndexOf(".") + 1), content });
  // "name_D": D/10 seconds long (what the fake worker plays)
  const download = async (query: string): Promise<Result<Downloaded>> => {
    const name = query.slice(query.lastIndexOf("/") + 1);
    if (name.startsWith("fail")) return [false, "nope"];
    const file = join(audio, `${name}.opus`);
    writeFileSync(file, "x");
    return [true, {
      file, title: name, duration: Number(name.split("_").at(-1)) / 10, source_url: `https://example.invalid/${name}`,
      non_cacheable: false, artist: "Artist", track: name, album: "", channel: "",
    }];
  };
  bot.library.downloadAudio = download;
  if (start) bot.startLoops();
  const messages = (bot as unknown as { messages: { join(): Promise<void> } }).messages;
  const flush = (): Promise<void> => messages.join();
  const player = (room: string): RoomPlayer => bot.players.get(room)!;
  return {
    dir, audio, matrix, bot, emitted, flush, player, download,
    cmd: async (room, text) => {
      await bot.handleCommand(room, `!m ${text}`);
      await sleep(20);
      await flush();
    },
    texts: (room) => matrix.texts(room),
    last: (room) => matrix.texts(room).at(-1) ?? "",
    worker: (room) => player(room).worker as FakeWorker,
    titles: (room) => player(room).tracks.tracks().map((t) => t.title),
  };
}
