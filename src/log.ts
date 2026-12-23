// Logging like the Python bot's: "time - name - LEVEL - message" to stderr, a rotating log file and a
// second "clean" file without MatrixRTC noise. Secrets are redacted.
import { appendFileSync, existsSync, mkdirSync, renameSync, rmSync, statSync } from "node:fs";
import { dirname } from "node:path";

const SECRET_RE = [
  /syt_[A-Za-z0-9_-]+/g,
  /(Bearer\s+)[A-Za-z0-9._~+/=-]+/gi,
  /(\b(?:access_token|password|new_password|api_key|store_key|shared_secret|master_sk|self_signing_sk|user_signing_sk)["']?\s*[:=]\s*["']?)[^"',\s}&]+/gi,
];

// Signed YouTube stream links: a kilobyte each, and the query holds the server's IP address.
const STREAM_URL_RE = /(https?:\/\/[^\s"?]*googlevideo\.com\/[^\s"?]*)\?[^\s"]*/g;

export function redact(s: string): string {
  let out = s.replace(STREAM_URL_RE, "$1?…");
  for (const re of SECRET_RE) out = out.replace(re, (_m, p1) => (typeof p1 === "string" ? `${p1}[redacted]` : "[redacted]"));
  return out;
}

/** Short printable form of anything that can be thrown. Never dumps request headers. */
export function errText(e: unknown): string {
  if (e instanceof Error) {
    const code = (e as { errcode?: string }).errcode;
    const status = (e as { statusCode?: number }).statusCode;
    const cause = e.cause instanceof Error ? ` (cause: ${e.cause.message})` : "";
    return redact(`${e.name}: ${e.message}${code ? ` [${code}]` : ""}${status ? ` [HTTP ${status}]` : ""}${cause}`);
  }
  if (typeof e === "object" && e !== null) {
    const o = e as { statusCode?: number; body?: unknown };
    if (typeof o.statusCode === "number") return redact(`HTTP ${o.statusCode} ${typeof o.body === "string" ? o.body.slice(0, 200) : ""}`.trim());
    try {
      return redact(JSON.stringify(e).slice(0, 300));
    } catch {
      return "[unprintable object]";
    }
  }
  return redact(String(e));
}

export type Level = "DEBUG" | "INFO" | "WARNING" | "ERROR";
const RANK: Record<Level, number> = { DEBUG: 10, INFO: 20, WARNING: 30, ERROR: 40 };

const NOISY = ["[MatrixRTCSession", "MembershipManager", "RestartDelayedEvent", "Date.now:", "Queue: ["];

interface Sink { path: string; filter: boolean }

let level: Level = "INFO";
let sinks: Sink[] = [];
let maxBytes = 0;
let backups = 0;

export interface LogOptions {
  level: Level;
  file?: string;
  cleanFile?: string;
  filterNoise?: boolean;
  maxBytes?: number;
  backups?: number;
}

export function setupLogging(o: LogOptions): void {
  level = o.level;
  maxBytes = o.maxBytes ?? 0;
  backups = o.backups ?? 0;
  sinks = [];
  if (o.file) sinks.push({ path: o.file, filter: false });
  if (o.cleanFile) sinks.push({ path: o.cleanFile, filter: o.filterNoise ?? true });
  for (const s of sinks) mkdirSync(dirname(s.path), { recursive: true });
}

function writeFile(path: string, line: string): void {
  try {
    let size = 0;
    try { size = statSync(path).size; } catch { /* not there yet */ }
    // like Python's RotatingFileHandler: no rotation when either limit is 0
    if (maxBytes > 0 && backups > 0 && size > 0 && size + Buffer.byteLength(line) + 1 >= maxBytes) {
      rmSync(`${path}.${backups}`, { force: true });
      for (let i = backups - 1; i >= 1; i--) if (existsSync(`${path}.${i}`)) renameSync(`${path}.${i}`, `${path}.${i + 1}`);
      renameSync(path, `${path}.1`);
    }
    appendFileSync(path, line + "\n");
  } catch {
    // a full disk must not take the bot down
  }
}

function timestamp(): string {
  const d = new Date();
  const p = (n: number, w = 2): string => String(n).padStart(w, "0");
  return `${d.getFullYear()}-${p(d.getMonth() + 1)}-${p(d.getDate())} ${p(d.getHours())}:${p(d.getMinutes())}:${p(d.getSeconds())},${p(d.getMilliseconds(), 3)}`;
}

export function logLine(lvl: Level, name: string, msg: string): void {
  if (RANK[lvl] < RANK[level]) return;
  const line = `${timestamp()} - ${name} - ${lvl} - ${redact(msg)}`;
  process.stderr.write(line + "\n");
  for (const s of sinks) if (!s.filter || !NOISY.some((n) => msg.includes(n))) writeFile(s.path, line);
}

export function makeLogger(name: string) {
  return {
    debug: (msg: string) => logLine("DEBUG", name, msg),
    info: (msg: string) => logLine("INFO", name, msg),
    warn: (msg: string) => logLine("WARNING", name, msg),
    error: (msg: string, e?: unknown) => logLine("ERROR", name, e === undefined ? msg : `${msg}: ${errText(e)}`),
    /** An error with its stack (Python's logger.exception). */
    exception: (msg: string, e: unknown) =>
      logLine("ERROR", name, `${msg}\n${e instanceof Error && e.stack ? redact(e.stack) : errText(e)}`),
  };
}
export type Logger = ReturnType<typeof makeLogger>;
