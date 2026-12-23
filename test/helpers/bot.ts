// A real bot process for the end-to-end tests: fake yt-dlp on PATH, fake call worker, its own folders.
import assert from "node:assert/strict";
import { spawnSync } from "node:child_process";
import { existsSync, mkdirSync, readFileSync, writeFileSync } from "node:fs";
import { delimiter, join } from "node:path";
import { HS, runProc, sleep, waitFor, type Proc } from "./synapse.ts";

export const ROOT = join(import.meta.dirname, "..", "..");
export const FAKEPROJ = join(ROOT, "test", "fakeproj");
export const FAKEBIN = join(ROOT, "test", "fakebin");

export function makeAudio(dir: string): string {
  const file = join(dir, "silence.opus");
  const r = spawnSync("ffmpeg", ["-hide_banner", "-loglevel", "error", "-y", "-f", "lavfi", "-i", "anullsrc=r=48000:cl=mono", "-t", "30", "-c:a", "libopus", file]);
  assert.equal(r.status, 0, "ffmpeg");
  return file;
}

export function toolEnv(dir: string, audio: string): Record<string, string> {
  return {
    PATH: `${FAKEBIN}${delimiter}${process.env["PATH"]}`, FAKE_AUDIO: audio, FAKE_YTDLP_LOG: join(dir, "ytdlp.log"),
    FAKE_ENV_DUMP: join(dir, "worker-env.log"),
  };
}

export const jsonLines = (file: string): Record<string, unknown>[] =>
  existsSync(file) ? readFileSync(file, "utf8").split("\n").filter(Boolean).map((l) => JSON.parse(l) as Record<string, unknown>) : [];

export const CONFIG = `[bot]\nscrobbler_events = true\n[audio]\nstream_first_idle = false\n[worker]\nskip_cooldown_seconds = 0.0\nleave_when_alone = false\n`;

export function botEnv(dir: string, dataDir: string, audio: string, extra: Record<string, string> = {}): Record<string, string> {
  const config = join(dir, "config.toml");
  if (!existsSync(config)) writeFileSync(config, CONFIG);
  mkdirSync(join(dir, "audio"), { recursive: true });
  return {
    CONFIG_FILE: config, MUSICBOT_DATA_DIR: dataDir, AUDIO_DIR: join(dir, "audio"), SAVED_QUEUES_FILE: join(dataDir, "saved_queues.json"),
    LOG_FILE: join(dir, "logs", "musicbot.log"), CLEAN_LOG_FILE: join(dir, "logs", "musicbot.clean.log"),
    MUSICBOT_WORKER_ROOT: FAKEPROJ, MATRIX_HOMESERVER: HS, YTDLP_AUTO_UPDATE: "false", ...toolEnv(dir, audio), ...extra,
  };
}

export async function startBot(env: Record<string, string>): Promise<Proc> {
  const p = runProc("node", ["src/main.ts"], env, ROOT);
  await waitFor("bot ready", () => p.lines.some((l) => l.includes("Bot ready")) || p.code() !== undefined, 60000);
  assert.equal(p.code(), undefined, p.text());
  await sleep(500);
  return p;
}

export async function stopProc(p: Proc): Promise<number | null> {
  p.child.kill("SIGTERM");
  const code = await Promise.race([p.exited, sleep(25000).then(() => "timeout" as const)]);
  if (code === "timeout") {
    p.child.kill("SIGKILL");
    throw new Error(`did not exit within 25 s of SIGTERM:\n${p.text().slice(-4000)}`);
  }
  return code;
}
