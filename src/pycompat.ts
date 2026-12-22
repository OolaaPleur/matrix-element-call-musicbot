// Python behaviour the port has to reproduce exactly: URL handling (cache file names are a hash of the
// URL), rounding, float and JSON formatting.

export interface ParsedUrl {
  scheme: string;
  netloc: string;
  path: string;
  query: string;
  fragment: string;
}

/** urllib.parse.urlparse (path params stay part of the path, which unparses to the same). */
export function urlparse(url: string): ParsedUrl {
  let s = url.replace(/^[\u0000-\u0020]+/, "").replace(/[\t\r\n]/g, "");
  let scheme = "";
  const m = /^([A-Za-z][A-Za-z0-9+.-]*):/.exec(s);
  if (m) {
    scheme = (m[1] as string).toLowerCase();
    s = s.slice(m[0].length);
  }
  let netloc = "";
  if (s.startsWith("//")) {
    const rest = s.slice(2);
    const end = rest.search(/[/?#]/);
    netloc = end < 0 ? rest : rest.slice(0, end);
    s = end < 0 ? "" : rest.slice(end);
  }
  let fragment = "";
  const h = s.indexOf("#");
  if (h >= 0) {
    fragment = s.slice(h + 1);
    s = s.slice(0, h);
  }
  let query = "";
  const q = s.indexOf("?");
  if (q >= 0) {
    query = s.slice(q + 1);
    s = s.slice(0, q);
  }
  return { scheme, netloc, path: s, query, fragment };
}

export function urlunparse(p: ParsedUrl): string {
  let url = p.path;
  if (p.netloc || (["http", "https", ""].includes(p.scheme) && p.scheme !== "" && !url.startsWith("//"))) {
    if (url && !url.startsWith("/")) url = `/${url}`;
    url = `//${p.netloc}${url}`;
  }
  if (p.scheme) url = `${p.scheme}:${url}`;
  if (p.query) url += `?${p.query}`;
  if (p.fragment) url += `#${p.fragment}`;
  return url;
}

export function hostname(p: ParsedUrl): string {
  let host = p.netloc.slice(p.netloc.lastIndexOf("@") + 1);
  if (host.startsWith("[")) host = host.slice(1, host.indexOf("]"));
  else {
    const c = host.indexOf(":");
    if (c >= 0) host = host.slice(0, c);
  }
  return host.toLowerCase();
}

function unquotePlus(s: string): string {
  return s.replace(/\+/g, " ").replace(/(?:%[0-9A-Fa-f]{2})+/g, (run) =>
    new TextDecoder("utf-8").decode(Uint8Array.from(run.match(/[0-9A-Fa-f]{2}/g) as string[], (h) => parseInt(h, 16))));
}

export function parseQsl(query: string, keepBlank = false): [string, string][] {
  const out: [string, string][] = [];
  for (const part of query.split("&")) {
    if (!part) continue;
    const i = part.indexOf("=");
    if (i < 0 && !keepBlank) continue;
    const name = i < 0 ? part : part.slice(0, i);
    const value = i < 0 ? "" : part.slice(i + 1);
    if (!value && !keepBlank) continue;
    out.push([unquotePlus(name), unquotePlus(value)]);
  }
  return out;
}

function quotePlus(s: string): string {
  let out = "";
  for (const b of Buffer.from(s, "utf8")) {
    const c = String.fromCharCode(b);
    if (/[A-Za-z0-9_.~-]/.test(c)) out += c;
    else if (c === " ") out += "+";
    else out += `%${b.toString(16).toUpperCase().padStart(2, "0")}`;
  }
  return out;
}

export const urlencode = (pairs: [string, string][]): string => pairs.map(([k, v]) => `${quotePlus(k)}=${quotePlus(v)}`).join("&");

/** round(): halves go to the even number. */
export function pyRound(x: number): number {
  const f = Math.floor(x);
  const d = x - f;
  if (d > 0.5) return f + 1;
  if (d < 0.5) return f;
  return f % 2 === 0 ? f : f + 1;
}

/** str() of a Python float: 2 is "2.0". */
export const pyFloat = (x: number): string => (Number.isInteger(x) ? `${x}.0` : String(x));

/** json.dumps(obj, indent=2, ensure_ascii=True). */
export function jsonAscii(value: unknown): string {
  return JSON.stringify(value, null, 2).replace(/[\u007f-\uffff]/g, (c) => `\\u${c.charCodeAt(0).toString(16).padStart(4, "0")}`);
}

/** sorted() on strings: by code point. */
export function codePointCompare(a: string, b: string): number {
  const x = [...a], y = [...b];
  for (let i = 0; i < x.length && i < y.length; i++) {
    const d = (x[i] as string).codePointAt(0)! - (y[i] as string).codePointAt(0)!;
    if (d) return d;
  }
  return x.length - y.length;
}

/** `obj[key] = value` for keys from chat ("__proto__" must be an ordinary key). */
export function setOwn<T>(obj: Record<string, T>, key: string, value: T): void {
  Object.defineProperty(obj, key, { value, enumerable: true, writable: true, configurable: true });
}

export const getOwn = <T>(obj: Record<string, T>, key: string): T | undefined => (Object.hasOwn(obj, key) ? obj[key] : undefined);

export const isDict = (v: unknown): v is Record<string, unknown> => typeof v === "object" && v !== null && !Array.isArray(v);

/** format(x, ".Nf"): halves of the exact binary value go to the even digit (toFixed rounds them up). */
export function pyFixed(x: number, digits: number): string {
  if (!Number.isFinite(x) || Math.abs(x) >= 1e21) return x.toFixed(digits);
  const [int, frac = ""] = Math.abs(x).toFixed(60).split(".");
  const rest = frac.slice(digits);
  let n = BigInt(`${int}${frac.slice(0, digits)}`);
  if (rest[0]! > "5" || (rest[0] === "5" && (/[1-9]/.test(rest.slice(1)) || n % 2n === 1n))) n++;
  const s = String(n).padStart(digits + 1, "0");
  return `${x < 0 ? "-" : ""}${digits ? `${s.slice(0, -digits)}.${s.slice(-digits)}` : s}`;
}
