// Radio, endless links, the address check for them, SoundCloud and the fallback to it.
import assert from "node:assert/strict";
import { spawn } from "node:child_process";
import { createServer, type IncomingMessage, type Server, type ServerResponse } from "node:http";
import { connect, createServer as createTcpServer, type AddressInfo } from "node:net";
import { readdirSync, rmSync } from "node:fs";
import { delimiter, join } from "node:path";
import { after, before, describe, it } from "node:test";
import { sleep } from "../src/aio.ts";
import { setupLogging } from "../src/log.ts";
import { GuardProxy, guardedGet, isPublicAddress, publicAddress, tunables } from "../src/netguard.ts";
import { firstEntry, isEndless, radioUrl, resolveRadio } from "../src/radio.ts";
import { makeAudio, FAKEBIN } from "./helpers/bot.ts";
import { tmp } from "./helpers/fakes.ts";
import { rig, type Rig } from "./helpers/rig.ts";

setupLogging({ level: "ERROR" });
const dirs: string[] = [];
const rigs: Rig[] = [];
const servers: Server[] = [];
const A = "!a:x";
const oldPath = process.env["PATH"];

/** Served on 127.0.0.1 (let through for the tests) or 127.0.0.2 (stays private). */
const hits: string[] = [];
let ok = "", hidden = "", mp3: Buffer;

function handle(where: string) {
  return (req: IncomingMessage, res: ServerResponse): void => {
    hits.push(`${where}${req.url}`);
    const send = (type: string, body: string): void => {
      res.writeHead(200, { "Content-Type": type, "Content-Length": Buffer.byteLength(body) });
      res.end(body);
    };
    switch (req.url) {
      case "/stream": res.writeHead(200, { "Content-Type": "audio/mpeg", "icy-name": Buffer.from("Радио Test").toString("latin1") }); res.end(mp3); return;
      case "/noname": res.writeHead(200, { "Content-Type": "audio/mpeg" }); res.end(mp3); return;
      case "/file.mp3": res.writeHead(200, { "Content-Type": "audio/mpeg", "Content-Length": mp3.length }); res.end(mp3); return;
      case "/list.pls": return send("audio/x-scpls", `[playlist]\nFile1=${ok}/stream\nTitle1=x\n`);
      case "/list.m3u": return send("audio/x-mpegurl", "#EXTM3U\n#EXTINF:-1,x\nstream\n");
      case "/private.pls": return send("audio/x-scpls", `[playlist]\nFile1=${hidden}/stream\n`);
      case "/nested.pls": return send("audio/x-scpls", `[playlist]\nFile1=${ok}/list.pls\n`);
      case "/huge.m3u": return send("audio/x-mpegurl", "#".repeat(70_000));
      case "/hls.m3u8": return send("application/vnd.apple.mpegurl", `#EXTM3U\n#EXT-X-TARGETDURATION:2\n#EXTINF:2,\n${hidden}/seg.mp3\n#EXT-X-ENDLIST\n`);
      case "/seg.mp3": res.writeHead(200, { "Content-Type": "audio/mpeg", "Content-Length": mp3.length }); res.end(mp3); return;
      case "/redirect": res.writeHead(302, { Location: `${hidden}/stream` }); res.end(); return;
      case "/redirect-ok": res.writeHead(302, { Location: "/stream" }); res.end(); return;
      case "/page": return send("text/html", "<html></html>");
      default: res.writeHead(404); res.end();
    }
  };
}

before(async () => {
  const dir = tmp("mb-radio-media");
  dirs.push(dir);
  const { spawnSync } = await import("node:child_process");
  mp3 = spawnSync("ffmpeg", ["-hide_banner", "-loglevel", "error", "-f", "lavfi", "-i", "sine", "-t", "1", "-f", "mp3", "pipe:1"]).stdout;
  assert.ok(mp3.length > 1000);
  for (const [host, set] of [["127.0.0.1", (u: string) => (ok = u)], ["127.0.0.2", (u: string) => (hidden = u)]] as const) {
    const s = createServer(handle(host));
    await new Promise<void>((r) => s.listen(0, host, r));
    servers.push(s);
    set(`http://${host}:${(s.address() as AddressInfo).port}`);
  }
  tunables.allowed.add("127.0.0.1");
  process.env["PATH"] = `${FAKEBIN}${delimiter}${oldPath}`;
  process.env["FAKE_AUDIO"] = makeAudio(dir);
});
after(async () => {
  for (const r of rigs) await r.bot.stop();
  for (const s of servers) s.close();
  for (const d of dirs) rmSync(d, { recursive: true, force: true });
  tunables.allowed.clear();
  process.env["PATH"] = oldPath;
});

/** A rig with the real AudioQueue on the fake yt-dlp. */
const make = (extra: Record<string, string> = {}): Rig => {
  const dir = tmp("mb-radio");
  dirs.push(dir);
  const r = rig(dir, extra);
  rigs.push(r);
  delete (r.bot.library as unknown as Record<string, unknown>)["downloadAudio"];
  return r;
};

describe("public addresses", () => {
  it("refuses loopback, private, link-local, CGNAT, ULA and the like", () => {
    for (const a of ["8.8.8.8", "93.184.216.34", "100.63.255.255", "100.128.0.1", "172.32.0.1", "2001:4860:4860::8888", "2a00:1450::1"]) {
      assert.ok(isPublicAddress(a), a);
    }
    for (const a of ["127.0.0.2", "0.0.0.0", "10.1.2.3", "100.64.0.1", "100.127.255.254", "169.254.169.254", "172.16.0.1", "172.31.255.255",
      "192.168.1.1", "198.18.0.1", "224.0.0.1", "255.255.255.255", "::1", "::", "fe80::1", "fc00::1", "fd7a:115c:a1e0::1", "::ffff:127.0.0.1",
      "::ffff:192.168.1.1", "64:ff9b::a00:1", "2002:c0a8:101::1", "2001::1", "2001:db8::1", "ff02::1", "not-an-address"]) {
      assert.ok(!isPublicAddress(a), a);
    }
  });

  it("checks names and every redirect", async () => {
    await assert.rejects(publicAddress("localhost"), /not a public address/);
    await assert.rejects(publicAddress("[::1]"), /not a public address/);
    // spellings Node normalizes to 127.0.0.2 and co.
    for (const url of ["http://0x7f000002/", "http://2130706434/", "http://127.2/", `${hidden}/stream`]) {
      await assert.rejects(guardedGet(url), /not a public address/, url);
    }
    hits.length = 0;
    await assert.rejects(guardedGet(`${ok}/redirect`), /not a public address/);
    assert.deepEqual(hits, ["127.0.0.1/redirect"]);
    await assert.rejects(guardedGet("file:///etc/passwd"), /not an http/);
  });
});

describe("resolving a radio URL", () => {
  it("takes the name from icy-name, else the host; follows .pls and .m3u once", async () => {
    assert.deepEqual(await resolveRadio(`${ok}/stream`), { streamUrl: `${ok}/stream`, title: "Радио Test" });
    assert.equal((await resolveRadio(`${ok}/noname`)).title, "127.0.0.1");
    assert.equal((await resolveRadio(`${ok}/list.pls`)).streamUrl, `${ok}/stream`);
    assert.equal((await resolveRadio(`${ok}/list.m3u`)).streamUrl, `${ok}/stream`);
    assert.equal((await resolveRadio(`${ok}/redirect-ok`)).streamUrl, `${ok}/redirect-ok`);
    assert.equal((await resolveRadio(`${ok}/hls.m3u8`)).streamUrl, `${ok}/hls.m3u8`);
    assert.equal(firstEntry("#EXTM3U\n\n", ok), null);
  });

  it("refuses private entries and redirects, pages, nested or oversized playlists and other protocols", async () => {
    const code = (url: string, expected: string): Promise<void> => assert.rejects(resolveRadio(url), (e: { code?: string }) => e.code === expected, url);
    await code(`${hidden}/stream`, "blocked");
    await code(`${ok}/private.pls`, "blocked");
    await code(`${ok}/redirect`, "blocked");
    await code("http://[::1]:8000/", "blocked");
    await code(`${ok}/page`, "not_stream");
    await code(`${ok}/nested.pls`, "not_stream");
    await code(`${ok}/huge.m3u`, "not_stream");
    await code(`${ok}/nothing`, "unreachable");
    for (const bad of ["ftp://example.com/x", "file:///etc/passwd", "lofi beats", "stream"]) assert.throws(() => radioUrl(bad), /bad_url/, bad);
  });

  it("tells an endless stream from a file", async () => {
    assert.ok(await isEndless(`${ok}/stream`));
    assert.ok(await isEndless(`${ok}/noname`), "no length");
    assert.ok(!(await isEndless(`${ok}/file.mp3`)));
    assert.ok(!(await isEndless(`${ok}/nothing`)));
  });
});

/** The ffmpeg run of the call worker for a radio stream. */
function play(url: string, proxy: string): Promise<{ code: number | null; bytes: number }> {
  const env: NodeJS.ProcessEnv = { ...process.env, http_proxy: proxy };
  delete env["no_proxy"];
  delete env["NO_PROXY"];
  const child = spawn("ffmpeg", ["-hide_banner", "-loglevel", "error", "-nostdin", "-protocol_whitelist", "http,https,tls,tcp,httpproxy,crypto",
    "-i", url, "-f", "s16le", "pipe:1"], { env, stdio: ["ignore", "pipe", "ignore"], timeout: 20_000 });
  let bytes = 0;
  child.stdout.on("data", (d: Buffer) => (bytes += d.length));
  return new Promise((r) => child.on("close", (code) => r({ code, bytes })));
}

describe("the proxy for ffmpeg", () => {
  const proxy = new GuardProxy();
  after(() => proxy.close());

  it("passes a public stream through, also over an allowed redirect", async () => {
    for (const path of ["/stream", "/redirect-ok"]) assert.ok((await play(ok + path, await proxy.url())).bytes > 10_000, path);
  });

  it("stops redirects, HLS segments and https connections to private addresses", async () => {
    let connections = 0;
    const tls = createTcpServer((socket) => { connections++; socket.destroy(); });
    await new Promise<void>((r) => tls.listen(0, "127.0.0.2", r));
    const urls = [`${ok}/redirect`, `${ok}/hls.m3u8`, `https://127.0.0.2:${(tls.address() as AddressInfo).port}/`];
    const run = async (): Promise<number[]> => {
      hits.length = 0;
      connections = 0;
      const bytes: number[] = [];
      for (const url of urls) bytes.push((await play(url, await proxy.url())).bytes);
      return bytes;
    };
    try {
      // control: with the address let through, ffmpeg does get there, all three ways
      tunables.allowed.add("127.0.0.2");
      const open = await run();
      assert.ok(open[0]! > 0 && open[1]! > 0 && connections === 1, `${open} ${connections}`);
      tunables.allowed.delete("127.0.0.2");
      assert.deepEqual(await run(), [0, 0, 0]);
      assert.equal(connections, 0);
      assert.ok(!hits.some((h) => h.startsWith("127.0.0.2")), hits.join());
    } finally {
      tunables.allowed.delete("127.0.0.2");
      tls.close();
    }
  });

  it("an HLS playlist can't name other protocols (tcp://, file://)", async () => {
    let connections = 0;
    const tcp = createTcpServer((socket) => { connections++; socket.destroy(); });
    await new Promise<void>((r) => tcp.listen(0, "127.0.0.2", r));
    const port = (tcp.address() as AddressInfo).port;
    try {
      for (const segment of [`tcp://127.0.0.2:${port}`, "file:///etc/hostname", `concat:http://127.0.0.2:${port}/`]) {
        const s = createServer((_req, res) => {
          res.writeHead(200, { "Content-Type": "application/vnd.apple.mpegurl" });
          res.end(`#EXTM3U\n#EXT-X-TARGETDURATION:2\n#EXTINF:2,\n${segment}\n#EXT-X-ENDLIST\n`);
        });
        servers.push(s);
        await new Promise<void>((r) => s.listen(0, "127.0.0.1", r));
        const r = await play(`http://127.0.0.1:${(s.address() as AddressInfo).port}/x.m3u8`, await proxy.url());
        assert.equal(r.bytes, 0, segment);
      }
      assert.equal(connections, 0);
    } finally {
      tcp.close();
    }
  });

  it("answers a tunnel to a private address with 403 (ffmpeg's way for https)", async () => {
    const { port } = new URL(await proxy.url());
    const answer = await new Promise<string>((resolve) => {
      const socket = connect(Number(port), "127.0.0.1", () => socket.write("CONNECT 192.168.1.1:443 HTTP/1.1\r\nHost: 192.168.1.1:443\r\n\r\n"));
      let data = "";
      socket.on("data", (d) => (data += d.toString()));
      socket.on("close", () => resolve(data));
    });
    assert.match(answer, /^HTTP\/1\.1 403/);
  });
});

describe("radio in the bot", () => {
  it("plays at once when idle, without download, scrobbling or auto-advance; skip ends it", async () => {
    const r = make();
    await r.cmd(A, `radio ${ok}/list.pls`);
    const p = r.player(A), w = r.worker(A);
    assert.match(r.last(A), /Now playing: Радио Test/);
    assert.equal(w.plays.at(-1)!.source, `${ok}/stream`);
    assert.deepEqual(r.emitted, []);
    assert.ok(!p.autoAdvanceActive());
    assert.deepEqual(readdirSync(r.audio), []);
    await r.cmd(A, "seek 10");
    assert.match(r.last(A), /Can't seek in a radio stream/);
    await r.cmd(A, "pause");
    await r.cmd(A, "resume");
    assert.ok(!p.autoAdvanceActive());
    await r.cmd(A, "skip");
    assert.equal(p.tracks.current, null);
    assert.deepEqual(r.emitted, []);
  });

  it("queues behind a track, can be saved and loaded again", async () => {
    const r = make();
    await r.cmd(A, "play first");
    await r.cmd(A, `radio ${ok}/noname`);
    assert.match(r.last(A), /Queued: 127\.0\.0\.1/);
    await r.cmd(A, "save mix");
    await r.cmd(A, "stop");
    await r.cmd(A, "load mix");
    await sleep(600);
    assert.deepEqual(r.titles(A).length, 2);
    await r.cmd(A, "skip");
    assert.equal(r.player(A).tracks.current?.radio, "stream");
    assert.ok(r.player(A).tracks.current?.stream_url);
    await r.cmd(A, "stop");
    r.bot.savedQueues.saveQueue(A, "only", [{ source_url: `${ok}/stream`, title: "R", radio: "stream" }]);
    await r.cmd(A, "load only");
    assert.equal(r.worker(A).plays.at(-1)!.source, `${ok}/stream`);
  });

  it("refuses private and non-http addresses without joining", async () => {
    const r = make();
    await r.cmd(A, `radio ${hidden}/stream`);
    assert.match(r.last(A), /private or local network/);
    await r.cmd(A, "radio ftp://example.com/a");
    assert.match(r.last(A), /http\(s\)/);
    await r.cmd(A, "radio");
    assert.match(r.last(A), /Usage: !m radio/);
    assert.ok(!r.player(A).wantsCall);
  });

  it("`play` of an endless link is treated as radio, idle or queued, with and without stream-first", async () => {
    for (const audio of ["stream_first_idle = false", "stream_first_idle = true"]) {
      const r = make({ audio });
      await r.cmd(A, `play ${ok}/stream`);
      assert.equal(r.player(A).tracks.current?.radio, "stream", r.last(A));
      assert.equal(r.player(A).tracks.current?.title, "Радио Test");
      await sleep(100);
      assert.deepEqual(readdirSync(r.audio), [], "nothing downloaded");
      assert.deepEqual(r.emitted, []);
      await r.cmd(A, "stop");
      await r.cmd(A, `play ${hidden}/stream`);
      assert.match(r.last(A), /private or local network/);
    }
  });

  it("a live broadcast isn't downloaded either", async () => {
    const r = make();
    for (const link of ["live1", "https://www.youtube.com/watch?v=live2"]) {
      await r.cmd(A, `play ${link}`);
      const current = r.player(A).tracks.tracks().at(-1)!;
      assert.equal(current.radio, "live", `${link}: ${r.last(A)}`);
    }
    assert.deepEqual(readdirSync(r.audio), []);
    assert.deepEqual(r.emitted, []);
  });
});

describe("the thumbnail", () => {
  it("comes with a downloaded and a cached track (for the cover)", async () => {
    process.env["FAKE_THUMBNAIL"] = "https://example.invalid/t.webp";
    try {
      const r = make();
      for (const attempt of ["downloaded", "cached"]) {
        await r.cmd(A, "play pictured");
        assert.equal(r.player(A).tracks.current?.thumbnail, "https://example.invalid/t.webp", attempt);
        await r.cmd(A, "stop");
      }
    } finally {
      delete process.env["FAKE_THUMBNAIL"];
    }
  });
});

describe("SoundCloud", () => {
  it("takes the first of the hits that plays in full", async () => {
    const r = make();
    await r.cmd(A, "sc drm preview short ok");
    assert.equal(r.player(A).tracks.current?.title, "SC ok", r.last(A));
    assert.equal(r.player(A).tracks.current?.source_url, "https://soundcloud.com/test/ok-3");
    await r.cmd(A, "soundcloud drm preview");
    assert.match(r.last(A), /No results/);
    await r.cmd(A, "sc nothing");
    assert.match(r.last(A), /No results/);
    await r.cmd(A, "sc");
    assert.match(r.last(A), /Usage: !m soundcloud/);
  });

  it("stands in when YouTube fails with an error, not for no results or links, and only if enabled", async () => {
    // "broken ok": the fake YouTube search fails, SoundCloud finds "broken" and "ok"
    const r = make({ audio: "soundcloud_fallback = true" });
    await r.cmd(A, "play broken ok");
    assert.ok(r.texts(A).some((t) => /using SoundCloud: SC broken/.test(t)), r.texts(A).join("|"));
    assert.equal(r.player(A).tracks.current?.source_url, "https://soundcloud.com/test/broken-0");
    await r.cmd(A, "play none");
    assert.match(r.last(A), /Download failed: No results found/);
    await r.cmd(A, "play https://www.youtube.com/watch?v=broken");
    assert.match(r.last(A), /Download failed: .*not a bot/);
    const off = make();
    await off.cmd(A, "play broken ok");
    assert.match(off.last(A), /Download failed: .*not a bot/);
  });
});
