// Covers and reaction buttons, with a fake Matrix.
import assert from "node:assert/strict";
import { spawnSync } from "node:child_process";
import { readFileSync, rmSync, writeFileSync } from "node:fs";
import { createServer, type Server } from "node:http";
import type { AddressInfo } from "node:net";
import { join } from "node:path";
import { after, before, describe, it } from "node:test";
import { sleep } from "../src/aio.ts";
import { fetchCover, jpegSize } from "../src/cover.ts";
import { setupLogging } from "../src/log.ts";
import { tunables as net } from "../src/netguard.ts";
import { DIGITS, LOOP, NEXT, PAUSE, PREVIOUS, REMOVE, SKIP, tunables } from "../src/panels.ts";
import { BOT_ID, FakeMatrix, tmp } from "./helpers/fakes.ts";
import { rig, type Rig } from "./helpers/rig.ts";

setupLogging({ level: "ERROR" });
const dirs: string[] = [];
const rigs: Rig[] = [];
let server: Server, base = "";
const A = "!a:x";
const ME = "@alice:x";

before(async () => {
  const image = spawnSync("ffmpeg", ["-hide_banner", "-loglevel", "error", "-f", "lavfi", "-i", "testsrc=s=1280x720", "-frames:v", "1", "-f", "image2pipe", "-c:v", "png", "pipe:1"]).stdout;
  // a test pattern of the given width on a brown 1280x720 ground
  const framed = (width: number, x: number): Buffer => spawnSync("ffmpeg", ["-hide_banner", "-loglevel", "error", "-f", "lavfi", "-i", "color=0x4b3d1b:s=1280x720",
    "-f", "lavfi", "-i", `testsrc=s=${width}x720`, "-filter_complex", `overlay=${x}:0`, "-frames:v", "1", "-f", "image2pipe", "-c:v", "png", "pipe:1"]).stdout;
  const pictures = new Map([["/art.png", framed(720, 280)], ["/old-video.png", framed(960, 160)], ["/one-bar.png", framed(1000, 280)]]);
  server = createServer((req, res) => {
    const picture = pictures.get(req.url ?? "");
    if (picture) return void res.end(picture);
    if (req.url === "/slow.png") return void setTimeout(() => res.end(image), 1000);
    if (req.url === "/big.png") return void res.end(Buffer.alloc(6 * 1024 * 1024));
    if (req.url === "/bad.png") return void res.end("not a picture");
    if (req.url === "/pic.png") return void res.end(image);
    res.writeHead(404);
    res.end();
  });
  await new Promise<void>((r) => server.listen(0, "127.0.0.1", r));
  base = `http://127.0.0.1:${(server.address() as AddressInfo).port}`;
  net.allowed.add("127.0.0.1");
});
after(async () => {
  for (const r of rigs) await r.bot.stop();
  server.closeAllConnections();
  server.close();
  net.allowed.clear();
  for (const d of dirs) rmSync(d, { recursive: true, force: true });
});

interface Panel extends Rig {
  /** messages (also edits) of a room */
  sent(room?: string): Record<string, unknown>[];
  /** event id of the latest message whose body matches */
  id(re: RegExp, room?: string): string;
  /** the buttons the bot has put under a message */
  buttons(eventId: string): string[];
  settle(): Promise<void>;
  press(eventId: string, emoji: string, o?: { room?: string; sender?: string; history?: boolean; ts?: number }): Promise<string>;
  unpress(reaction: string, sender?: string): Promise<void>;
  /** tracks get this thumbnail */
  thumbnail(path: string | null): void;
}

let events = 0;
function make(o: { cover?: string; buttons?: boolean; dir?: string; extra?: Record<string, string>; loops?: boolean } = {}): Panel {
  const dir = o.dir ?? tmp("mb-panels");
  dirs.push(dir);
  const r = rig(dir, { ui: `cover = "${o.cover ?? "none"}"\nreaction_buttons = ${o.buttons ?? true}`, ...o.extra }, o.loops ?? true) as Panel;
  rigs.push(r);
  let thumbnail: string | null = null;
  r.bot.library.downloadAudio = async (query) => {
    const [ok, result] = await r.download(query);
    if (ok && thumbnail) result.thumbnail = base + thumbnail;
    return ok ? [true, result] : [false, result];
  };
  const started = (r.bot as unknown as { firstSyncDone: boolean });
  started.firstSyncDone = true;
  const matrix: FakeMatrix = r.matrix;
  r.sent = (room = A) => matrix.sent.filter((s) => s.roomId === room && s.type === "m.room.message").map((s) => s.content);
  r.id = (re, room = A) => {
    const i = matrix.sent.findLastIndex((s) => s.roomId === room && re.test(String(s.content["body"])));
    assert.ok(i >= 0, `no message ${re}: ${r.texts(room).join(" | ")}`);
    return `$${i + 1}`;
  };
  r.buttons = (eventId) => matrix.reactions.filter((x) => x.eventId === eventId).map((x) => x.emoji);
  const jobs = (r.bot.panels as unknown as { jobs: { join(): Promise<void> } }).jobs;
  r.settle = async () => {
    await sleep(60);
    await r.flush();
    await jobs.join();
    await r.flush();
    await sleep(20); // the state file
  };
  r.press = async (eventId, emoji, p = {}) => {
    const id = `$press${++events}`;
    matrix.roomHandler(p.room ?? A, {
      type: "m.reaction", event_id: id, sender: p.sender ?? ME, origin_server_ts: p.ts ?? Date.now(),
      content: { "m.relates_to": { rel_type: "m.annotation", event_id: eventId, key: emoji } },
    }, { history: p.history ?? false });
    await r.settle();
    return id;
  };
  r.unpress = async (reaction, sender = ME) => {
    matrix.roomHandler(A, { type: "m.room.redaction", event_id: `$redaction${++events}`, sender, origin_server_ts: Date.now(), content: { redacts: reaction } }, { history: false });
    await r.settle();
  };
  r.thumbnail = (path) => { thumbnail = path; };
  const cmd = r.cmd;
  r.cmd = async (room, text) => {
    await cmd(room, text);
    await r.settle();
  };
  return r;
}

describe("the cover", () => {
  it("is made from the thumbnail: large keeps the aspect, small is a square crop", async () => {
    const large = await fetchCover(`${base}/pic.png`, "large", "", 5000);
    assert.deepEqual([large.width, large.height], [640, 360]);
    assert.deepEqual(jpegSize(large.data), [640, 360]);
    const small = await fetchCover(`${base}/pic.png`, "small", "", 5000);
    assert.deepEqual([small.width, small.height], [240, 240]);
    for (const path of ["/bad.png", "/big.png", "/missing.png"]) await assert.rejects(fetchCover(base + path, "large", "", 5000), path);
    await assert.rejects(fetchCover("http://192.168.1.1/x.png", "large", "", 5000), /not a public address/);
    await assert.rejects(fetchCover("file:///etc/passwd", "large", "", 5000), /not an http/);
  });

  it("loses the plain bars YouTube puts beside square art, and nothing else", async () => {
    const size = async (path: string, kind: "large" | "small" = "large"): Promise<number[]> => {
      const cover = await fetchCover(base + path, kind, "", 5000);
      return [cover.width, cover.height];
    };
    assert.deepEqual(await size("/art.png"), [480, 480]);
    assert.deepEqual(await size("/art.png", "small"), [240, 240]);
    assert.deepEqual(await size("/old-video.png"), [640, 360], "a 4:3 picture between black bars is wider than the square");
    assert.deepEqual(await size("/one-bar.png"), [640, 360]);
  });

  it("goes out as one m.image with the text as caption and becomes `Played:` when the track is over", async () => {
    const r = make({ cover: "large", buttons: false });
    r.thumbnail("/pic.png");
    await r.cmd(A, "join");
    await r.cmd(A, "play one_600");
    // The picture is fetched and scaled first; how long that takes depends on the machine.
    for (let i = 0; i < 100 && !r.sent().some((c) => c["msgtype"] === "m.image"); i++) {
      await sleep(100);
      await r.flush();
    }
    const image = r.sent().find((c) => c["msgtype"] === "m.image")!;
    assert.match(String(image["body"]), /Now playing: Artist - one_600/);
    assert.equal(image["filename"], "cover.jpg");
    assert.equal(image["url"], "mxc://example.invalid/1");
    assert.deepEqual(image["info"], { w: 640, h: 360, size: r.matrix.uploads[0]!.data.length, mimetype: "image/jpeg" });
    const id = r.id(/Now playing/);
    await r.cmd(A, "pause");
    assert.equal(r.sent().filter((c) => c["m.relates_to"]).length, 0, "pause keeps the cover");
    await r.cmd(A, "stop");
    const edit = r.sent().find((c) => c["m.relates_to"])!;
    assert.deepEqual(edit["m.relates_to"], { rel_type: "m.replace", event_id: id });
    assert.deepEqual(edit["m.new_content"], { msgtype: "m.text", body: "Played: Artist - one_600" });
    assert.equal(r.matrix.reactions.length, 0);
  });

  it("is marked as played when the track ends, is skipped or the bot leaves; one at a time", async () => {
    const r = make({ cover: "large", buttons: false });
    r.thumbnail("/pic.png");
    await r.cmd(A, "join");
    await r.cmd(A, "play one_9");
    await r.cmd(A, "play two_600");
    await r.cmd(A, "play three_600");
    await sleep(1500);
    await r.cmd(A, "skip");
    await sleep(800);
    await r.cmd(A, "leave");
    const played = r.sent().filter((c) => c["m.relates_to"]).map((c) => (c["m.new_content"] as { body: string }).body);
    assert.deepEqual(played, ["Played: Artist - one_9", "Played: Artist - two_600", "Played: Artist - three_600"]);
    assert.equal(r.sent().filter((c) => c["msgtype"] === "m.image").length, 3);
  });

  it("never holds up playback: no picture in time or none at all means a text message", async () => {
    const wait = tunables.coverWaitMs;
    tunables.coverWaitMs = 300;
    try {
      const r = make({ cover: "large", buttons: false });
      await r.cmd(A, "join");
      r.thumbnail("/slow.png");
      await r.cmd(A, "play one_600");
      assert.equal(r.worker(A).plays.length, 1, "already playing");
      await sleep(500);
      await r.flush();
      r.thumbnail("/bad.png");
      await r.cmd(A, "stop");
      await r.cmd(A, "play two_600");
      await sleep(300);
      await r.flush();
      r.thumbnail(null);
      await r.cmd(A, "stop");
      await r.cmd(A, "play three_600");
      const now = r.sent().filter((c) => /Now playing/.test(String(c["body"])));
      assert.deepEqual(now.map((c) => c["msgtype"]), ["m.text", "m.text", "m.text"]);
    } finally {
      tunables.coverWaitMs = wait;
    }
  });

  it("of the first song is made ready while the bot still joins, and uploaded once", async () => {
    const r = make({ cover: "large", extra: { audio: "stream_first_idle = true\nstream_prefetch_current = false" } });
    r.bot.library.resolveStreamSource = async () => [true, {
      title: "one", duration: 60, source_url: "https://example.invalid/one_600", stream_url: "https://example.invalid/s", artist: "Artist",
      track: "one", album: "", channel: "", thumbnail: `${base}/pic.png`,
    }];
    const join = r.bot.joinCall.bind(r.bot);
    let uploadedBeforeJoin = 0;
    r.bot.joinCall = async (...args) => {
      await sleep(700);
      uploadedBeforeJoin = r.matrix.uploads.length;
      return join(...args);
    };
    await r.cmd(A, "play one");
    await r.settle();
    assert.equal(uploadedBeforeJoin, 1);
    const image = r.sent().find((c) => c["msgtype"] === "m.image")!;
    assert.match(String(image["body"]), /Now playing: Artist - one/);
    assert.equal(image["url"], "mxc://example.invalid/1");
    assert.equal(r.matrix.uploads.length, 1);
  });

  it("skipped before the picture was ready: only says that it played", async () => {
    const r = make({ cover: "large" });
    r.thumbnail("/slow.png");
    await r.cmd(A, "join");
    await r.cmd(A, "play one_600");
    await r.cmd(A, "stop");
    await sleep(1400);
    await r.settle();
    assert.ok(r.texts(A).includes("Played: Artist - one_600"), r.texts(A).join("|"));
    assert.ok(!r.sent().some((c) => c["msgtype"] === "m.image"));
    assert.equal(r.matrix.reactions.length, 0);
  });
});

describe("buttons under `now playing`", () => {
  it("pause and resume (also by taking the reaction back), skip, loop; others' tracks and messages are ignored", async () => {
    const r = make();
    await r.cmd(A, "join");
    await r.cmd(A, "play one_600");
    await r.cmd(A, "play two_600");
    const first = r.id(/Now playing: Artist - one/);
    assert.deepEqual(r.buttons(first), [PAUSE, SKIP, LOOP]);
    const p = r.player(A);
    const reaction = await r.press(first, "⏸"); // without the variation selector
    assert.ok(p.pausedAt !== null);
    await r.unpress(reaction, "@mallory:x");
    assert.ok(p.pausedAt !== null, "someone else's redaction is no press");
    await r.unpress(reaction);
    assert.equal(p.pausedAt, null);
    await r.unpress(reaction);
    assert.equal(p.pausedAt, null);

    const loop = await r.press(first, LOOP);
    assert.ok(p.tracks.loopMode);
    await r.unpress(loop);
    assert.ok(!p.tracks.loopMode);

    // ignored: the bot's own, old history, from before the start, unknown emoji, another room, not the bot's message
    await r.press(first, PAUSE, { sender: BOT_ID });
    await r.press(first, PAUSE, { history: true });
    await r.press(first, PAUSE, { ts: Date.now() - 3600_000 });
    await r.press(first, "🎉");
    await r.press(first, PAUSE, { room: "!b:x" });
    await r.press("$nothing", PAUSE);
    assert.equal(p.pausedAt, null);

    const skip = await r.press(first, SKIP);
    assert.equal(p.tracks.current?.title, "two_600");
    assert.deepEqual(r.matrix.redacted, [], "buttons are never removed");
    assert.match(String((r.sent().find((c) => c["m.relates_to"])!["m.new_content"] as { body: string }).body), /^Played: Artist - one/);
    await r.unpress(skip);
    await r.press(first, PAUSE); // the track changed
    await r.press(first, SKIP);
    await r.press(first, LOOP);
    assert.equal(p.tracks.current?.title, "two_600");
    assert.equal(p.pausedAt, null);
    assert.ok(!p.tracks.loopMode);
    assert.deepEqual(r.buttons(r.id(/Now playing: Artist - two/)), [PAUSE, SKIP, LOOP]);
  });

  it("a looped track keeps its message", async () => {
    const r = make();
    await r.cmd(A, "join");
    await r.cmd(A, "play one_3");
    await r.cmd(A, "loop");
    await sleep(900);
    await r.settle();
    assert.ok(r.worker(A).plays.length > 1);
    assert.equal(r.texts(A).filter((t) => /Now playing/.test(t)).length, 1, r.texts(A).join("|"));
    assert.equal(r.sent().filter((c) => c["m.relates_to"]).length, 0);
    assert.deepEqual(r.buttons(r.id(/Now playing/)), [PAUSE, SKIP, LOOP]);
  });

  it("are off with reaction_buttons = false, and with both options off nothing is edited", async () => {
    const r = make({ buttons: false });
    await r.cmd(A, "join");
    await r.cmd(A, "play one_600");
    await r.cmd(A, "play two_600");
    r.bot.library.search = async () => [true, [{ title: "three", url: "https://example.invalid/three_600", duration: 60, channel: "" }]];
    await r.cmd(A, "search three");
    await r.cmd(A, "skip");
    await r.cmd(A, "stop");
    assert.equal(r.matrix.reactions.length, 0);
    assert.ok(!r.sent().some((c) => c["m.relates_to"]));
  });

  it("a rate limit holds up neither texts nor playback", async () => {
    const r = make();
    let refusals = 2;
    const react = r.matrix.react.bind(r.matrix);
    r.matrix.react = async (room, event, emoji) => {
      if (refusals-- > 0) throw Object.assign(new Error("limited"), { statusCode: 429, retryAfterMs: 400 });
      return react(room, event, emoji);
    };
    await r.bot.handleCommand(A, "!m join");
    await r.bot.handleCommand(A, "!m play one_600");
    await sleep(100);
    await r.bot.handleCommand(A, "!m pause");
    await sleep(50);
    await r.flush();
    assert.match(r.last(A), /Paused/);
    assert.equal(r.matrix.reactions.length, 0);
    await sleep(1000);
    await r.settle();
    assert.deepEqual(r.buttons(r.id(/Now playing/)), [PAUSE, SKIP, LOOP]);
  });
});

describe("search, queue and `added to queue`", () => {
  it("1️⃣…5️⃣ play the result of their own search", async () => {
    const r = make();
    await r.cmd(A, "join");
    const results = (name: string) => [1, 2, 3].map((i) => ({ title: `${name}${i}`, url: `https://example.invalid/${name}${i}_600`, duration: 60, channel: "" }));
    let name = "old";
    r.bot.library.search = async () => [true, results(name)];
    r.bot.library.resolvePlaylistEntries = async () => [false, "not a playlist"];
    await r.cmd(A, "search x");
    const old = r.id(/🔎/);
    name = "new";
    await r.cmd(A, "search y");
    assert.deepEqual(r.buttons(old), DIGITS.slice(0, 3));
    await r.press(old, "2️⃣");
    assert.equal(r.player(A).tracks.current?.title, "old2_600");
    await r.press(r.id(/🔎/), "1\u20e3");
    assert.deepEqual(r.titles(A), ["old2_600", "new1_600"]);
    await r.press(old, "5️⃣"); // no such result
    assert.equal(r.titles(A).length, 2);
  });

  it("the queue has pages of 10, turned in the same message from the current queue", async () => {
    const r = make();
    await r.cmd(A, "join");
    for (let i = 0; i <= 23; i++) await r.cmd(A, `play t${i}_600`);
    await r.cmd(A, "queue");
    const id = r.id(/Page 1 of 3/);
    assert.deepEqual(r.buttons(id), [PREVIOUS, NEXT]);
    const body = (): string => String((r.sent().filter((c) => c["m.relates_to"] && (c["m.relates_to"] as { event_id: string }).event_id === id).at(-1)!["m.new_content"] as { body: string }).body);
    const next = await r.press(id, "▶");
    assert.match(body(), /11\. Artist - t11_600[\s\S]*Page 2 of 3/);
    assert.ok(!/ 1\. /.test(body()));
    await r.unpress(next);
    assert.match(body(), /21\. Artist - t21_600[\s\S]*Page 3 of 3/);
    await r.press(id, NEXT, { sender: "@bob:x" });
    assert.match(body(), /Page 3 of 3/);
    await r.cmd(A, "clear");
    await r.press(id, PREVIOUS);
    assert.ok(!/Page/.test(body()) && /t0_600/.test(body()), body());
    // a newer queue message: the old one no longer turns
    for (let i = 30; i <= 45; i++) await r.cmd(A, `play t${i}_600`);
    await r.cmd(A, "queue");
    const newer = r.id(/Page 1 of 2/);
    const edits = (): number => r.sent().filter((c) => c["m.relates_to"]).length;
    const before = edits();
    await r.press(id, NEXT, { sender: "@carol:x" });
    assert.equal(edits(), before);
    await r.press(newer, NEXT);
    assert.equal(edits(), before + 1);
    await r.cmd(A, "clear");
    // one page: no buttons
    await r.cmd(A, "queue");
    assert.deepEqual(r.buttons(r.id(/t0_600/)).filter((e) => e === NEXT), []);
  });

  it("❌ stops working when its track starts, also if `loop queue` puts it back", async () => {
    const r = make();
    await r.cmd(A, "play one_600");
    await r.cmd(A, "play two_600");
    await r.cmd(A, "play three_600");
    await r.settle();
    const two = r.id(/Queued: Artist - two/), three = r.id(/Queued: Artist - three/);
    assert.deepEqual([r.buttons(two), r.buttons(three)], [[REMOVE], [REMOVE]]);
    await r.cmd(A, "loop queue");
    await r.cmd(A, "skip");
    await r.cmd(A, "skip");
    assert.deepEqual(r.titles(A), ["three_600", "one_600", "two_600"]);
    const before = r.sent().length;
    await r.press(two, REMOVE);
    await r.press(three, REMOVE);
    assert.deepEqual(r.titles(A), ["three_600", "one_600", "two_600"]);
    assert.equal(r.sent().length, before);
    assert.deepEqual(r.matrix.redacted, []);
  });

  it("❌ removes exactly that track; a track already playing keeps playing", async () => {
    const r = make();
    await r.cmd(A, "join");
    await r.cmd(A, "play one_600");
    await r.cmd(A, "play two_600");
    await r.cmd(A, "play three_600");
    const two = r.id(/Queued: Artist - two/), three = r.id(/Queued: Artist - three/);
    assert.deepEqual(r.buttons(two), [REMOVE]);
    await r.cmd(A, "playnext four_600"); // positions move
    await r.press(two, REMOVE);
    assert.deepEqual(r.titles(A), ["one_600", "four_600", "three_600"]);
    assert.equal((r.sent().at(-1)!["m.new_content"] as { body: string }).body, "🗑 Removed from the queue: Artist - two_600");
    await r.cmd(A, "skip");
    await r.cmd(A, "skip");
    const before = r.sent().length;
    await r.press(three, REMOVE);
    assert.deepEqual(r.titles(A), ["three_600"]);
    assert.equal(r.sent().length, before);
  });
});

describe("what a crash or shutdown leaves", () => {
  const stateFile = (r: Rig): string => join(r.dir, "data", "playback_state.json");

  it("is saved, and retired at the next start", async () => {
    const r = make({ extra: { worker: "resume_when_back_minutes = 0" } });
    await r.cmd(A, "join");
    await r.cmd(A, "play one_600");
    await sleep(50);
    const saved = JSON.parse(readFileSync(stateFile(r), "utf8")) as { nowPlaying: { eventId: string }[] };
    assert.equal(saved.nowPlaying[0]!.eventId, r.id(/Now playing/));

    // the next run finds the file as the crash left it
    const dir = tmp("mb-panels");
    const next = make({ dir, buttons: false, loops: false }); // `start` starts them
    writeFileSync(stateFile(next), JSON.stringify(saved));
    await next.bot.start();
    await next.settle();
    const edit = next.matrix.sent.find((s) => s.content["m.relates_to"])!;
    assert.deepEqual([edit.roomId, (edit.content["m.new_content"] as { body: string }).body], [A, "Played: Artist - one_600"]);
    assert.ok(!readFileSync(stateFile(next), "utf8").includes("nowPlaying"));
  });

  it("a shutdown marks the message as played; if that can't be sent it is kept for the next start", async () => {
    const r = make();
    await r.cmd(A, "join");
    await r.cmd(A, "play one_600");
    await r.bot.stop();
    assert.ok(r.texts(A).includes("* Played: Artist - one_600"));
    assert.ok(!readFileSync(stateFile(r), "utf8").includes("nowPlaying"));

    const down = make();
    await down.cmd(A, "join");
    await down.cmd(A, "play one_600");
    down.matrix.send = async () => { throw new Error("offline"); };
    await down.bot.stop();
    const kept = JSON.parse(readFileSync(stateFile(down), "utf8")) as { nowPlaying: unknown[]; rooms: Record<string, unknown> };
    assert.equal(kept.nowPlaying.length, 1);
    assert.ok(kept.rooms[A], "the queue is still there");
  });
});
