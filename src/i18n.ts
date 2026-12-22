// Translations of the bot's chat messages (port of i18n.py). Every message has a key; its text per
// language lives in TOML files:
//
//     locales/<lang>.toml          shipped with the bot (en is complete)
//     locales/custom/<lang>.toml   your own: a new language, or overrides of some keys
//
// A text is a string with {named} placeholders ("{seconds:.1f}" works), or a table of plural forms
// chosen by the `count` placeholder. Anything missing or broken in a translation falls back to English
// with a warning in the log, so a custom file can never make the bot fail.
import { existsSync, readFileSync, readdirSync, statSync } from "node:fs";
import { join } from "node:path";
import { errText, makeLogger } from "./log.ts";
import { codePointCompare, isDict, pyFixed, setOwn } from "./pycompat.ts";
import { parseToml } from "./toml.ts";

const log = makeLogger("i18n");

const DEFAULT_LANGUAGE = "en";

export function pluralCategory(language: string, count: number): string {
  const n = Math.abs(Math.trunc(count));
  if (["ru", "uk", "be"].includes(language)) {
    if (n % 10 === 1 && n % 100 !== 11) return "one";
    if (n % 10 >= 2 && n % 10 <= 4 && !(n % 100 >= 12 && n % 100 <= 14)) return "few";
    return "many";
  }
  return n === 1 ? "one" : "other";
}

const FIELD_RE = /\{\{|\}\}|\{([^{}]*)\}|[{}]/g;

/** str.format() with named placeholders and ".Nf"; throws on anything it can't fill. */
export function formatText(text: string, values: Record<string, unknown>): string {
  return text.replace(FIELD_RE, (m, field: string | undefined) => {
    if (m === "{{") return "{";
    if (m === "}}") return "}";
    if (field === undefined) throw new Error("single brace in the text");
    const [, name, spec] = /^([^:]*)(?::(.*))?$/s.exec(field) as unknown as [string, string, string | undefined];
    if (!Object.hasOwn(values, name)) throw new Error(`unknown placeholder {${name}}`);
    const value = values[name];
    if (spec === undefined || spec === "") return String(value);
    const f = /^\.(\d+)f$/.exec(spec);
    if (!f || typeof value !== "number") throw new Error(`bad format {${field}}`);
    return pyFixed(value, Number(f[1]));
  });
}

function placeholders(text: string): Set<string> {
  const names = new Set<string>();
  for (const m of text.matchAll(FIELD_RE)) {
    const field = m[1];
    if (field) names.add((field.split(":")[0] as string).split(".")[0]!.split("[")[0] as string);
  }
  return names;
}

export class Translations {
  catalogs = new Map<string, Record<string, unknown>>();
  names = new Map<string, string>();
  private readonly builtinDir: string;
  private readonly customDir: string | null;

  constructor(builtinDir: string, customDir: string | null = null) {
    this.builtinDir = builtinDir;
    this.customDir = customDir;
    this.reload();
  }

  reload(): void {
    const catalogs = new Map<string, Record<string, unknown>>();
    for (const directory of [this.builtinDir, this.customDir]) {
      if (!directory || !existsSync(directory) || !statSync(directory).isDirectory()) continue;
      for (const file of readdirSync(directory).filter((f) => f.endsWith(".toml") && !f.startsWith(".")).sort(codePointCompare)) {
        const path = join(directory, file);
        let data: Record<string, unknown>;
        try {
          data = parseToml(readFileSync(path, "utf8"));
        } catch (e) {
          log.warn(`Locale ${path} skipped: ${errText(e)}`);
          continue;
        }
        // The file name is the language code (`lang` command, bot.language),
        // matched case-insensitively: pt-BR.toml is "pt-br".
        const code = file.slice(0, -".toml".length).toLowerCase();
        if (code === "default") {
          log.warn(`Locale ${path} skipped: "default" is reserved for \`lang default\``);
          continue;
        }
        const catalog = catalogs.get(code) ?? {};
        for (const [k, v] of Object.entries(data)) setOwn(catalog, k, v);
        catalogs.set(code, catalog);
      }
    }
    if (!catalogs.has(DEFAULT_LANGUAGE)) throw new Error(`${this.builtinDir}/${DEFAULT_LANGUAGE}.toml is missing`);
    this.catalogs = catalogs;
    this.names = new Map([...catalogs].map(([lang, cat]) => [lang, String(cat["language_name"] ?? lang)]));
    this.check();
  }

  /** Warn once at load about keys whose placeholders differ from English. */
  private check(): void {
    const base = this.catalogs.get(DEFAULT_LANGUAGE) as Record<string, unknown>;
    for (const [lang, catalog] of this.catalogs) {
      if (lang === DEFAULT_LANGUAGE) continue;
      for (const [key, value] of Object.entries(catalog)) {
        if (key === "language_name") continue;
        if (!Object.hasOwn(base, key)) {
          log.warn(`Locale ${lang}: unknown key '${key}' (ignored)`);
          continue;
        }
        const expected = new Set(["count"]);
        for (const form of forms(base[key])) for (const n of placeholders(String(form))) expected.add(n);
        for (const form of forms(value)) {
          const extra = [...placeholders(String(form))].filter((n) => !expected.has(n));
          if (extra.length) log.warn(`Locale ${lang}: '${key}' uses unknown placeholders ${extra.sort().join(", ")} (English is used)`);
        }
      }
    }
  }

  get languages(): string[] {
    return [...this.catalogs.keys()].sort(codePointCompare);
  }

  text(language: string, key: string, values: Record<string, unknown> = {}): string {
    for (const lang of [language, DEFAULT_LANGUAGE]) {
      const catalog = this.catalogs.get(lang);
      if (!catalog || !Object.hasOwn(catalog, key)) continue;
      let entry = catalog[key];
      try {
        if (isDict(entry)) {
          const category = pluralCategory(lang, Number(values["count"] ?? 0));
          entry = entry[category] || entry["other"] || entry["many"] || Object.values(entry)[0];
          if (entry === undefined) throw new Error("empty plural table");
        }
        return formatText(String(entry), values);
      } catch (e) {
        log.warn(`Locale ${lang}: '${key}' failed to format (${errText(e)}), using English`);
      }
    }
    log.warn(`Message key '${key}' has no English text`);
    return key;
  }
}

const forms = (v: unknown): unknown[] => (isDict(v) ? Object.values(v) : [v]);
