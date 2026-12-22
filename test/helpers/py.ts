// Runs snippets with the Python bot's modules (from a `git archive` of its last commit) to prove the
// TypeScript port gives the same answers. Tests skip without a Python environment for the old bot.
import { spawnSync } from "node:child_process";
import { existsSync, mkdtempSync } from "node:fs";
import { homedir, tmpdir } from "node:os";
import { join } from "node:path";

const ROOT = join(import.meta.dirname, "..", "..");
/** The last Python commit (the branch point of the port). */
export const PY_REF = process.env["MUSICBOT_PY_REF"] ?? "0b18e10";
export const PY_BIN = process.env["MUSICBOT_PY_BIN"] ?? join(homedir(), "foss-prep", "navi-ts", "musicbot-pyvenv", "bin", "python");
export const HAVE_PY = existsSync(PY_BIN) && spawnSync("git", ["-C", ROOT, "cat-file", "-e", `${PY_REF}:bot.py`]).status === 0;
export const PY_ENV = { ...process.env, PYTHONDONTWRITEBYTECODE: "1", PYTHONPATH: "" };

/** A fresh copy of the Python bot in a temporary folder. */
export function pythonCheckout(): string {
  const dir = mkdtempSync(join(tmpdir(), "musicbot-py-"));
  const tar = spawnSync("git", ["-C", ROOT, "archive", PY_REF], { maxBuffer: 64 * 1024 * 1024 });
  if (tar.status !== 0) throw new Error("git archive failed");
  if (spawnSync("tar", ["-x", "-C", dir], { input: tar.stdout }).status !== 0) throw new Error("tar failed");
  return dir;
}

/** Run `code` (with the Python bot on sys.path) and parse its stdout as JSON. */
export function py(dir: string, code: string, input: unknown = null, env: Record<string, string> = {}): unknown {
  const r = spawnSync(PY_BIN, ["-c", `import sys, json\nsys.path.insert(0, ${JSON.stringify(dir)})\n${code}`], {
    input: JSON.stringify(input), encoding: "utf8", env: { ...PY_ENV, ...env }, maxBuffer: 16 * 1024 * 1024,
  });
  if (r.status !== 0) throw new Error(`python failed: ${r.stderr}`);
  return JSON.parse(r.stdout);
}
