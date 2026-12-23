// Which yt-dlp runs and how a new release is taken over. No network: the fetch is a stand-in.
import assert from "node:assert/strict";
import { createHash } from "node:crypto";
import { chmodSync, existsSync, mkdirSync, readFileSync, readdirSync, rmSync, writeFileSync } from "node:fs";
import { createServer, type AddressInfo, type Socket } from "node:net";
import { delimiter, join } from "node:path";
import { after, afterEach, describe, it } from "node:test";
import { logLine, setupLogging } from "../src/log.ts";
import { YtDlp, compareVersions, tunnel, type Fetch } from "../src/ytdlp.ts";
import { tmp } from "./helpers/fakes.ts";
import { rig } from "./helpers/rig.ts";

const dirs: string[] = [];
const logFile = join(tmp("mb-ytdlp-log"), "log");
setupLogging({ level: "WARNING", file: logFile });
const warnings = (): string[] => (existsSync(logFile) ? readFileSync(logFile, "utf8").split("\n").filter((l) => l.includes("WARNING")) : []);
const oldPath = process.env["PATH"];
afterEach(() => { process.env["PATH"] = oldPath; });
after(() => {
  logLine("INFO", "t", "done");
  setupLogging({ level: "ERROR" });
  for (const d of dirs) rmSync(d, { recursive: true, force: true });
});

const script = (version: string): Buffer => Buffer.from(`#!/usr/bin/env python3\nprint("${version}")\n`);

/** A data folder and a PATH with `system` as the installed yt-dlp version. */
function setup(system: string | null): string {
  const dir = tmp("mb-ytdlp");
  dirs.push(dir);
  mkdirSync(join(dir, "bin"));
  if (system) {
    writeFileSync(join(dir, "bin", "yt-dlp"), script(system));
    chmodSync(join(dir, "bin", "yt-dlp"), 0o755);
  }
  // python3 and env stay reachable, a real yt-dlp must not be
  const python = join(dir, "bin", "python3");
  const real = oldPath!.split(delimiter).map((d) => join(d, "python3")).find((p) => existsSync(p))!;
  writeFileSync(python, `#!/bin/sh\nexec ${real} "$@"\n`);
  chmodSync(python, 0o755);
  process.env["PATH"] = join(dir, "bin");
  return dir;
}

/** GitHub with `release` as the newest. */
function github(release: string, o: { sum?: string; body?: Buffer; fail?: boolean } = {}): { fetch: Fetch; asked: string[] } {
  const asked: string[] = [];
  const body = o.body ?? script(release);
  const fetch: Fetch = async (url) => {
    asked.push(url.split("/").at(-1)!);
    if (o.fail) throw new Error("getaddrinfo ENOTFOUND");
    if (url.endsWith("/latest")) return Buffer.from(JSON.stringify({ tag_name: release }));
    if (url.endsWith("SHA2-256SUMS")) {
      const sum = o.sum ?? createHash("sha256").update(body).digest("hex");
      return Buffer.from(`${"0".repeat(64)}  yt-dlp.exe\n${sum}  yt-dlp\n`);
    }
    assert.equal(url, `https://github.com/yt-dlp/yt-dlp/releases/download/${release}/yt-dlp`);
    return body;
  };
  return { fetch, asked };
}

describe("yt-dlp updates", () => {
  it("compares release numbers", () => {
    assert.ok(compareVersions("2026.12.01", "2026.9.30") > 0);
    assert.ok(compareVersions("2026.12.01.232000", "2026.12.01") > 0);
    assert.equal(compareVersions("2026.01.02", "2026.1.2"), 0);
  });

  it("downloads a newer release, verifies it and runs it; a newer PATH copy wins again", async () => {
    const dir = setup("2026.01.01");
    const data = join(dir, "data");
    const gh = github("2026.02.02");
    const dlp = new YtDlp(data, { autoUpdate: true, fetch: gh.fetch });
    assert.equal(dlp.command(), "yt-dlp");
    assert.ok(await dlp.update());
    const run = join(data, "yt-dlp", "versions", "2026.02.02", "yt-dlp");
    assert.deepEqual(dlp.current(), { command: run, version: "2026.02.02", source: "data" });
    assert.equal(dlp.command(), run);
    assert.deepEqual(readFileSync(join(data, "yt-dlp", "yt-dlp")), script("2026.02.02"));
    assert.deepEqual(gh.asked, ["latest", "SHA2-256SUMS", "yt-dlp"]);
    assert.ok(!(await dlp.update()), "already current");
    assert.equal(gh.asked.length, 4, "no second download");

    // the image was rebuilt with a newer one
    writeFileSync(join(dir, "bin", "yt-dlp"), script("2026.03.03.1"));
    assert.deepEqual(new YtDlp(data, { autoUpdate: true }).current(), { command: "yt-dlp", version: "2026.03.03.1", source: "PATH" });
  });

  it("keeps the file of the previous version for a download that is still running", async () => {
    const data = join(setup("2026.01.01"), "data");
    for (const release of ["2026.02.02", "2026.03.03", "2026.04.04"]) {
      assert.ok(await new YtDlp(data, { autoUpdate: true, fetch: github(release).fetch }).update());
    }
    assert.deepEqual(readdirSync(join(data, "yt-dlp", "versions")).sort(), ["2026.03.03", "2026.04.04"]);
    assert.deepEqual(readFileSync(join(data, "yt-dlp", "versions", "2026.03.03", "yt-dlp")), script("2026.03.03"));
  });

  it("keeps the current one after a bad checksum, a broken file or no network, with one warning each", async () => {
    const data = join(setup("2026.01.01"), "data");
    const bad = [
      github("2026.02.02", { sum: "f".repeat(64) }),
      github("2026.02.02", { body: Buffer.from("#!/usr/bin/env python3\nraise SystemExit(1)\n") }),
      github("2026.02.02", { body: Buffer.from("#!/usr/bin/env no-such-python\n") }),
      github("2026.02.02", { fail: true }),
      github("../../etc", {}),
    ];
    for (const gh of bad) {
      const before = warnings().length;
      const dlp = new YtDlp(data, { autoUpdate: true, fetch: gh.fetch });
      assert.ok(!(await dlp.update()));
      assert.equal(dlp.command(), "yt-dlp");
      assert.equal(warnings().length, before + 1, warnings().join("\n"));
      assert.ok(!existsSync(join(data, "yt-dlp", "yt-dlp")) && !existsSync(join(data, "yt-dlp", "download.tmp")));
    }
  });

  it("diag says which version runs and from where", async () => {
    const dir = setup("2026.01.01");
    const r = rig(dir);
    try {
      r.bot.runStartupChecks();
      await r.cmd("!a:x", "diag");
      assert.match(r.last("!a:x"), /yt-dlp=2026\.01\.01 \(PATH\)/);
      assert.ok(await new YtDlp((r.bot as unknown as { dataDir: string }).dataDir, { autoUpdate: true, fetch: github("2026.02.02").fetch }).update());
      await r.cmd("!a:x", "diag");
      assert.match(r.last("!a:x"), /yt-dlp=2026\.02\.02 \(data\)/);
    } finally {
      await r.bot.stop();
    }
  });

  it("off: nothing is requested", async () => {
    const data = join(setup("2026.01.01"), "data");
    const gh = github("2026.02.02");
    const dlp = new YtDlp(data, { autoUpdate: false, fetch: gh.fetch });
    dlp.start();
    assert.ok(!(await dlp.update()));
    dlp.stop();
    assert.deepEqual(gh.asked, []);
  });
});

describe("the update through [audio] proxy", () => {
  /** A proxy that records what it is asked for and answers with `replies`. */
  async function proxy(replies: Buffer[]): Promise<{ port: number; got: Buffer[]; close(): void }> {
    const got: Buffer[] = [];
    const sockets: Socket[] = [];
    const server = createServer((s) => {
      sockets.push(s);
      let i = 0;
      s.on("data", (d) => {
        got.push(d);
        const reply = replies[i++];
        if (reply) s.write(reply);
      });
      s.on("error", () => {});
    });
    await new Promise<void>((r) => server.listen(0, "127.0.0.1", r));
    return { port: (server.address() as AddressInfo).port, got, close: () => { sockets.forEach((s) => s.destroy()); server.close(); } };
  }
  const signal = (): AbortSignal => AbortSignal.timeout(5000);

  it("tunnels through an http proxy, with its password", async () => {
    const p = await proxy([Buffer.from("HTTP/1.1 200 Connection established\r\n\r\n")]);
    (await tunnel(`http://me:pw@127.0.0.1:${p.port}`, "github.com", 443, signal())).destroy();
    assert.match(p.got[0]!.toString(), /^CONNECT github\.com:443 HTTP\/1\.1\r\n[\s\S]*Proxy-Authorization: Basic bWU6cHc=/);
    p.close();
    const no = await proxy([Buffer.from("HTTP/1.1 407 No\r\n\r\n")]);
    await assert.rejects(tunnel(`127.0.0.1:${no.port}`, "github.com", 443, signal()), /407/);
    no.close();
  });

  it("tunnels through a SOCKS5 proxy", async () => {
    const p = await proxy([Buffer.from([5, 0]), Buffer.from([5, 0, 0, 1, 0, 0, 0, 0, 0, 0])]);
    (await tunnel(`socks5h://127.0.0.1:${p.port}`, "github.com", 443, signal())).destroy();
    assert.deepEqual(p.got[1], Buffer.concat([Buffer.from([5, 1, 0, 3, 10]), Buffer.from("github.com"), Buffer.from([1, 187])]));
    p.close();
    await assert.rejects(tunnel("socks4://127.0.0.1:1", "github.com", 443, signal()), /socks4 proxy/);
  });
});
