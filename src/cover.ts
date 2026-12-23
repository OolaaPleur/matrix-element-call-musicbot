// The picture of a "now playing" message: the track's thumbnail, made into a small JPEG.
import { spawn } from "node:child_process";
import { guardedGet, publicAddress, readLimited } from "./netguard.ts";
import { download } from "./ytdlp.ts";

export type CoverSize = "large" | "small";

export interface Cover {
  data: Buffer;
  width: number;
  height: number;
}

const MAX_BYTES = 5 * 1024 * 1024;
const FILTERS: Record<CoverSize, string> = {
  large: "scale='min(640,iw)':-2",
  small: "scale=240:240:force_original_aspect_ratio=increase,crop=240:240",
};

/** Width and height from the JPEG's start-of-frame segment. */
export function jpegSize(data: Buffer): [number, number] {
  for (let i = 2; i + 9 < data.length && data[i] === 0xff; i += 2 + data.readUInt16BE(i + 2)) {
    const marker = data[i + 1]!;
    if (marker >= 0xc0 && marker <= 0xcf && ![0xc4, 0xc8, 0xcc].includes(marker)) return [data.readUInt16BE(i + 7), data.readUInt16BE(i + 5)];
  }
  throw new Error("not a JPEG");
}

async function fetchImage(url: string, proxy: string, signal: AbortSignal): Promise<Buffer> {
  // The thumbnail address comes from whatever site the link pointed to: public addresses only.
  if (proxy) {
    await publicAddress(new URL(url).hostname);
    return download(url, proxy, signal, MAX_BYTES);
  }
  const { res } = await guardedGet(url, { signal });
  if (res.statusCode !== 200) {
    res.destroy();
    throw new Error(`HTTP ${res.statusCode}`);
  }
  return readLimited(res, MAX_BYTES);
}

function toJpeg(image: Buffer, size: CoverSize, signal: AbortSignal): Promise<Buffer> {
  const child = spawn("ffmpeg", [
    "-hide_banner", "-loglevel", "error", "-protocol_whitelist", "pipe", "-i", "pipe:0",
    "-frames:v", "1", "-vf", FILTERS[size], "-pix_fmt", "yuvj420p", "-f", "mjpeg", "pipe:1",
  ], { stdio: ["pipe", "pipe", "ignore"], signal, killSignal: "SIGKILL" });
  const out: Buffer[] = [];
  child.stdout.on("data", (d: Buffer) => out.push(d));
  child.stdin.on("error", () => {}); // ffmpeg may stop reading after the first frame
  child.stdin.end(image);
  return new Promise((resolve, reject) => {
    child.on("error", reject);
    child.on("close", (code) => (code === 0 && out.length ? resolve(Buffer.concat(out)) : reject(new Error(`ffmpeg exit ${code}`))));
  });
}

export async function fetchCover(url: string, size: CoverSize, proxy: string, timeoutMs: number): Promise<Cover> {
  const signal = AbortSignal.timeout(timeoutMs);
  const data = await toJpeg(await fetchImage(url, proxy, signal), size, signal);
  const [width, height] = jpegSize(data);
  return { data, width, height };
}
