// The Matrix SDK stays easy to swap: only src/matrix.ts imports it, and everything else in src/ talks to
// Matrix through MatrixPort and matrix.ts's own types.
import assert from "node:assert/strict";
import { readFileSync, readdirSync } from "node:fs";
import { join } from "node:path";
import { describe, it } from "node:test";

const SRC = join(import.meta.dirname, "..", "src");
const files = readdirSync(SRC, { recursive: true, encoding: "utf8" }).filter((f) => /\.[cm]?[jt]s$/.test(f));
const read = (f: string): string => readFileSync(join(SRC, f), "utf8");
// static imports, re-exports, import() and require()
const specifiers = (code: string): string[] =>
  [...code.matchAll(/(?:\bfrom\s*|\bimport\s*\(?\s*|\brequire\s*\(\s*)["'`]([^"'`]+)["'`]/g)].map((m) => m[1] as string);
const isSdk = (name: string): boolean => /^(@vector-im\/matrix-bot-sdk|@matrix-org\/matrix-sdk-crypto|matrix-js-sdk|matrix-bot-sdk)/.test(name);
// exports of matrix.ts that carry SDK types; tests may use them, the bot may not
const SDK_TYPED = ["BotClient", "createClient", "ClientParts"];

describe("Matrix SDK boundary", () => {
  it("only src/matrix.ts imports the SDK or its crypto package", () => {
    assert.ok(files.includes("matrix.ts") && files.length > 5);
    assert.ok(specifiers(read("matrix.ts")).some(isSdk), "the check sees the import where there is one");
    assert.deepEqual(files.filter((f) => f !== "matrix.ts" && specifiers(read(f)).some(isSdk)), []);
  });

  it("no other file takes SDK-typed things out of matrix.ts", () => {
    const leaks: string[] = [];
    for (const f of files.filter((x) => x !== "matrix.ts")) {
      for (const m of read(f).matchAll(/(?:import|export)\s+(?:type\s+)?(\*(?:\s+as\s+\w+)?|\{[^}]*\})\s*from\s*["']\.\/matrix\.ts["']/g)) {
        const what = m[1] as string;
        if (what.startsWith("*") || SDK_TYPED.some((n) => new RegExp(`\\b${n}\\b`).test(what))) leaks.push(`${f}: ${what}`);
      }
    }
    assert.deepEqual(leaks, []);
  });
});
