// A small TOML reader for config/config.toml (Python's tomllib is not available on Node).
// Supports what a bot config uses: [tables] and [dotted.tables], key = value with dotted keys,
// basic and literal strings (and their """ / ''' multi-line forms), integers (with _ and 0x/0o/0b),
// floats, booleans, arrays (multi-line, trailing comma, nested), inline tables, comments.
// Dates/times are read as strings. Anything else throws with the line number instead of guessing.
// test/toml.test.ts compares it with Python's tomllib on a corpus.

type Value = string | number | boolean | Value[] | { [k: string]: Value };
export type TomlTable = { [k: string]: Value };

class Parser {
  private i = 0;
  private readonly s: string;
  constructor(s: string) {
    this.s = s;
  }

  private line(): number {
    return this.s.slice(0, this.i).split("\n").length;
  }
  private fail(msg: string): never {
    throw new Error(`TOML error on line ${this.line()}: ${msg}`);
  }
  private eof(): boolean { return this.i >= this.s.length; }
  private peek(): string { return this.s[this.i] ?? ""; }

  private skipSpace(): void {
    while (this.peek() === " " || this.peek() === "\t") this.i++;
  }
  private skipComment(): void {
    if (this.peek() === "#") while (!this.eof() && this.peek() !== "\n") this.i++;
  }
  private skipWsAndNewlines(): void {
    for (;;) {
      const c = this.peek();
      if (c === " " || c === "\t" || c === "\n" || c === "\r") this.i++;
      else if (c === "#") this.skipComment();
      else return;
    }
  }
  private endOfLine(): void {
    this.skipSpace();
    this.skipComment();
    if (this.eof()) return;
    if (this.peek() === "\r") this.i++;
    if (this.peek() !== "\n") this.fail("expected end of line");
    this.i++;
  }

  parse(): TomlTable {
    const root: TomlTable = {};
    let current = root;
    const defined = new Set<string>();
    for (;;) {
      this.skipWsAndNewlines();
      if (this.eof()) return root;
      if (this.peek() === "[") {
        if (this.s[this.i + 1] === "[") this.fail("arrays of tables ([[x]]) are not supported");
        this.i++;
        this.skipSpace();
        const path = this.keyPath("]");
        if (this.peek() !== "]") this.fail("expected ]");
        this.i++;
        this.endOfLine();
        const id = path.join("\0");
        if (defined.has(id)) this.fail(`table [${path.join(".")}] defined twice`);
        defined.add(id);
        current = this.descend(root, path, true);
      } else {
        const path = this.keyPath("=");
        if (this.peek() !== "=") this.fail("expected =");
        this.i++;
        this.skipSpace();
        const value = this.value();
        this.endOfLine();
        const parent = this.descend(current, path.slice(0, -1), false);
        const key = path[path.length - 1] as string;
        if (key in parent) this.fail(`key ${key} defined twice`);
        parent[key] = value;
      }
    }
  }

  private descend(from: TomlTable, path: string[], create: boolean): TomlTable {
    let t = from;
    for (const k of path) {
      const next = t[k];
      if (next === undefined) {
        const fresh: TomlTable = {};
        t[k] = fresh;
        t = fresh;
      } else if (typeof next === "object" && !Array.isArray(next)) {
        t = next;
      } else {
        this.fail(`${k} is not a table`);
      }
    }
    void create;
    return t;
  }

  private keyPath(end: string): string[] {
    const parts: string[] = [];
    for (;;) {
      this.skipSpace();
      const c = this.peek();
      if (c === '"') parts.push(this.basicString());
      else if (c === "'") parts.push(this.literalString());
      else {
        const m = /^[A-Za-z0-9_-]+/.exec(this.s.slice(this.i, this.i + 200));
        if (!m) this.fail("bad key");
        parts.push(m[0]);
        this.i += m[0].length;
      }
      this.skipSpace();
      if (this.peek() === ".") { this.i++; continue; }
      void end;
      return parts;
    }
  }

  private basicString(): string {
    if (this.s.startsWith('"""', this.i)) return this.multiline('"""', true);
    this.i++;
    let out = "";
    for (;;) {
      if (this.eof() || this.peek() === "\n") this.fail("unterminated string");
      const c = this.s[this.i++] as string;
      if (c === '"') return out;
      if (c === "\\") out += this.escape();
      else out += c;
    }
  }

  private escape(): string {
    const c = this.s[this.i++];
    switch (c) {
      case "b": return "\b";
      case "t": return "\t";
      case "n": return "\n";
      case "f": return "\f";
      case "r": return "\r";
      case '"': return '"';
      case "\\": return "\\";
      case "u":
      case "U": {
        const n = c === "u" ? 4 : 8;
        const hex = this.s.slice(this.i, this.i + n);
        if (!/^[0-9a-fA-F]+$/.test(hex) || hex.length !== n) this.fail("bad unicode escape");
        this.i += n;
        return String.fromCodePoint(parseInt(hex, 16));
      }
      default: return this.fail(`bad escape \\${c ?? ""}`);
    }
  }

  private literalString(): string {
    if (this.s.startsWith("'''", this.i)) return this.multiline("'''", false);
    this.i++;
    const end = this.s.indexOf("'", this.i);
    const nl = this.s.indexOf("\n", this.i);
    if (end < 0 || (nl >= 0 && nl < end)) this.fail("unterminated string");
    const out = this.s.slice(this.i, end);
    this.i = end + 1;
    return out;
  }

  private multiline(delim: string, escapes: boolean): string {
    this.i += 3;
    if (this.s[this.i] === "\r" && this.s[this.i + 1] === "\n") this.i += 2;
    else if (this.s[this.i] === "\n") this.i++;
    let out = "";
    for (;;) {
      if (this.eof()) this.fail("unterminated multi-line string");
      if (this.s.startsWith(delim, this.i)) {
        // up to two extra quotes belong to the string
        let extra = 0;
        while (extra < 2 && this.s[this.i + 3 + extra] === delim[0]) extra++;
        out += delim[0]!.repeat(extra);
        this.i += 3 + extra;
        return out;
      }
      const c = this.s[this.i++] as string;
      if (escapes && c === "\\") {
        if (/[ \t\r\n]/.test(this.peek())) {
          while (/[ \t\r\n]/.test(this.peek())) this.i++; // line-ending backslash trims the whitespace
        } else out += this.escape();
      } else out += c;
    }
  }

  private value(): Value {
    const c = this.peek();
    if (c === '"') return this.basicString();
    if (c === "'") return this.literalString();
    if (c === "[") return this.array();
    if (c === "{") return this.inlineTable();
    const m = /^[^\s,\]}#]+/.exec(this.s.slice(this.i, this.i + 200));
    if (!m) this.fail("missing value");
    const tok = m[0];
    this.i += tok.length;
    if (tok === "true") return true;
    if (tok === "false") return false;
    if (/^[+-]?(inf|nan)$/.test(tok)) return tok.startsWith("-") ? -Infinity : tok.endsWith("nan") ? NaN : Infinity;
    if (/^[+-]?(0|[1-9](_?[0-9])*)$/.test(tok)) return Number(tok.replace(/_/g, ""));
    if (/^0x[0-9a-fA-F](_?[0-9a-fA-F])*$/.test(tok)) return parseInt(tok.slice(2).replace(/_/g, ""), 16);
    if (/^0o[0-7](_?[0-7])*$/.test(tok)) return parseInt(tok.slice(2).replace(/_/g, ""), 8);
    if (/^0b[01](_?[01])*$/.test(tok)) return parseInt(tok.slice(2).replace(/_/g, ""), 2);
    if (/^[+-]?(0|[1-9](_?[0-9])*)(\.[0-9](_?[0-9])*)?([eE][+-]?[0-9](_?[0-9])*)?$/.test(tok)) return Number(tok.replace(/_/g, ""));
    if (/^\d{4}-\d\d-\d\d([Tt ][\d:.]+([Zz]|[+-]\d\d:\d\d)?)?$/.test(tok) || /^\d\d:\d\d:\d\d(\.\d+)?$/.test(tok)) return tok;
    return this.fail(`bad value ${tok.slice(0, 20)}`);
  }

  private array(): Value[] {
    this.i++;
    const out: Value[] = [];
    for (;;) {
      this.skipWsAndNewlines();
      if (this.peek() === "]") { this.i++; return out; }
      out.push(this.value());
      this.skipWsAndNewlines();
      if (this.peek() === ",") { this.i++; continue; }
      if (this.peek() === "]") { this.i++; return out; }
      this.fail("expected , or ] in array");
    }
  }

  private inlineTable(): TomlTable {
    this.i++;
    const out: TomlTable = {};
    this.skipSpace();
    if (this.peek() === "}") { this.i++; return out; }
    for (;;) {
      this.skipSpace();
      const path = this.keyPath("=");
      if (this.peek() !== "=") this.fail("expected = in inline table");
      this.i++;
      this.skipSpace();
      const v = this.value();
      const parent = this.descend(out, path.slice(0, -1), false);
      const key = path[path.length - 1] as string;
      if (key in parent) this.fail(`key ${key} defined twice`);
      parent[key] = v;
      this.skipSpace();
      if (this.peek() === ",") { this.i++; continue; }
      if (this.peek() === "}") { this.i++; return out; }
      this.fail("expected , or } in inline table");
    }
  }
}

export function parseToml(text: string): TomlTable {
  return new Parser(text.replace(/^\uFEFF/, "")).parse();
}
