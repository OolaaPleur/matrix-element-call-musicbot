// The web player's server: who gets in, what the link's room can do, and what goes over the wire.
import assert from "node:assert/strict";
import { existsSync, mkdirSync, readFileSync, readdirSync, rmSync, statSync, utimesSync, writeFileSync } from "node:fs";
import { request } from "node:http";
import { createServer } from "node:net";
import { join } from "node:path";
import { after, describe, it } from "node:test";
import { sleep } from "../src/aio.ts";
import { setupLogging } from "../src/log.ts";
import { tunables, uploadName } from "../src/web.ts";
import { tmp } from "./helpers/fakes.ts";
import { rig, type Rig } from "./helpers/rig.ts";

setupLogging({ level: "CRITICAL" as "ERROR" });
tunables.tickMs = 100;
const dirs: string[] = [];
const rigs: Rig[] = [];
const A = "!a:x", B = "!b:x";
const PUBLIC = "https://music.example.org/player";

interface Options { web?: string; worker?: string; dir?: string }

async function make(o: Options = {}): Promise<Rig> {
  const dir = o.dir ?? tmp("mb-web");
  if (!dirs.includes(dir)) dirs.push(dir);
  const r = rig(dir, {
    web: o.web ?? `enabled = true\nport = 0\npublic_url = "${PUBLIC}/"`,
    ...(o.worker ? { worker: o.worker } : {}),
  });
  rigs.push(r);
  await r.bot.web.start();
  return r;
}

after(async () => {
  for (const r of rigs) await r.bot.stop();
  for (const d of dirs) rmSync(d, { recursive: true, force: true });
});

const linksIn = (r: Rig, room: string): string[] =>
  r.texts(room).flatMap((t) => [...t.matchAll(/https:\/\/music\.example\.org\/player\/#([A-Za-z0-9_-]+)/g)].map((m) => m[1]!));

/** Play something and get the token out of the chat. */
async function linked(r: Rig, room = A, what = "one_6000"): Promise<string> {
  await r.cmd(room, `play ${what}`);
  await sleep(100);
  await r.flush();
  return linksIn(r, room).at(-1)!;
}

const url = (r: Rig, path: string): string => `http://127.0.0.1:${r.bot.web.port}${path}`;
const auth = (token: string) => ({ Authorization: `Bearer ${token}` });
const get = (r: Rig, token: string, path = "/api/state", headers: Record<string, string> = {}): Promise<Response> =>
  fetch(url(r, path), { headers: { ...auth(token), ...headers } });
// eslint-disable-next-line @typescript-eslint/no-explicit-any
const state = async (r: Rig, token: string): Promise<any> => (await get(r, token)).json();
const post = async (r: Rig, token: string, body: unknown, path = "/api/action"): Promise<{ status: number; body: Record<string, any> }> => {
  const res = await fetch(url(r, path), { method: "POST", headers: auth(token), body: typeof body === "string" ? body : JSON.stringify(body) });
  return { status: res.status, body: await res.json() as Record<string, any> };
};
const act = async (r: Rig, token: string, body: Record<string, unknown>): Promise<Record<string, any>> => {
  const res = await post(r, token, body);
  assert.equal(res.status, 200, `${JSON.stringify(body)}: ${res.body["error"]}`);
  return res.body;
};
const names = (tracks: { title: string }[]): string[] => tracks.map((t) => t.title.split("_")[0]!.split(" ").at(-1)!);

/** Events of the state stream as they come. */
async function stream(r: Rig, token: string) {
  const res = await get(r, token, "/api/events");
  assert.equal(res.status, 200);
  const events: { event: string; data: any }[] = [];
  let closed = false;
  const done = (async () => {
    let text = "";
    try {
      for await (const chunk of res.body!) {
        text += Buffer.from(chunk).toString("utf8");
        for (let end = text.indexOf("\n\n"); end >= 0; end = text.indexOf("\n\n")) {
          const block = text.slice(0, end);
          text = text.slice(end + 2);
          const event = /^event: (.*)$/m.exec(block)?.[1];
          if (event) events.push({ event, data: JSON.parse(/^data: (.*)$/m.exec(block)![1]!) });
        }
      }
    } catch { /* cut off */ }
    closed = true;
  })();
  return { events, done, closed: () => closed };
}

describe("off", () => {
  it("nothing listens, nothing is posted or written, and `web` says what to set", async () => {
    const r = await make({ web: `public_url = "${PUBLIC}"` });
    await r.cmd(A, "play one_6000");
    assert.equal(r.bot.web.port, 0);
    assert.equal(linksIn(r, A).length, 0);
    assert.ok(!existsSync(join(r.dir, "data", "web_links.json")));
    await r.cmd(A, "web");
    assert.match(r.last(A), /web player is off.*enabled = true.*public_url/s);
  });

  it("without public_url no link is given out", async () => {
    const r = await make({ web: "enabled = true\nport = 0" });
    await r.cmd(A, "play one_6000");
    assert.ok(!r.texts(A).some((t) => t.includes("http")));
    await r.cmd(A, "web");
    assert.match(r.last(A), /web player is off/);
  });

  it("a taken port or a wrong value leaves the bot running without the page", async () => {
    const taken = createServer();
    await new Promise<void>((done) => taken.listen(0, "127.0.0.1", done));
    const port = (taken.address() as { port: number }).port;
    const r = await make({ web: `enabled = true\nport = ${port}\npublic_url = "${PUBLIC}"` });
    await r.cmd(A, "play one_6000");
    assert.equal(r.worker(A).state, "playing");
    assert.equal(linksIn(r, A).length, 0);
    taken.close();
    for (const wrong of ['port = "x"', 'public_url = "music.example.org"', "link_hours = 0"]) {
      const other = await make({ web: `enabled = true\n${wrong}` });
      assert.equal(other.bot.web.port, 0, wrong);
      await other.cmd(A, "play one_6000");
      assert.equal(other.worker(A).state, "playing");
    }
  });
});

describe("who gets in", () => {
  it("the link is posted once when the bot joins, after what plays; `web` repeats it, `web new` replaces it", async () => {
    const r = await make();
    const token = await linked(r);
    assert.match(token, /^[A-Za-z0-9_-]{43}$/);
    const texts = r.texts(A);
    assert.ok(texts.findIndex((t) => t.includes("Now playing")) < texts.findIndex((t) => t.includes(token)), texts.join("\n"));
    await r.cmd(A, "play two_6000");
    await r.cmd(A, "join");
    assert.equal(linksIn(r, A).length, 1);
    await r.cmd(A, "web");
    assert.deepEqual(linksIn(r, A), [token, token]);
    assert.equal((await get(r, token)).status, 200);

    const file = join(r.dir, "data", "web_links.json");
    assert.ok(!readFileSync(file, "utf8").includes(token));
    assert.equal(statSync(file).mode & 0o777, 0o600);

    await r.cmd(A, "web new");
    const next = linksIn(r, A).at(-1)!;
    assert.notEqual(next, token);
    assert.equal((await get(r, token)).status, 401);
    assert.equal((await get(r, next)).status, 200);
  });

  it("announce_link = false posts nothing; `web` gives a link in the call, and none outside", async () => {
    const r = await make({ web: `enabled = true\nport = 0\npublic_url = "${PUBLIC}"\nannounce_link = false` });
    await r.cmd(A, "web");
    assert.match(r.last(A), /link comes with the call/);
    await r.cmd(A, "play one_6000");
    assert.equal(linksIn(r, A).length, 0);
    await r.cmd(A, "web");
    assert.equal((await get(r, linksIn(r, A)[0]!)).status, 200);
  });

  it("wrong, malformed and missing tokens are refused, and after 20 wrong ones the address waits", async () => {
    const r = await make();
    const token = await linked(r);
    const res = await fetch(url(r, "/api/state"));
    assert.equal(res.status, 401);
    assert.match(((await res.json()) as { error: string }).error, /no longer works/);
    const forwarded = (who: string) => ({ "X-Forwarded-For": `203.0.113.9, ${who}` });
    for (let i = 0; i < 20; i++) assert.equal((await get(r, "x".repeat(43), "/api/state", forwarded("198.51.100.1"))).status, 401);
    assert.equal((await get(r, "x".repeat(43), "/api/state", forwarded("198.51.100.1"))).status, 429);
    // the right link still works from there: behind a proxy that hides addresses, everybody has the same one
    assert.equal((await get(r, token, "/api/state", forwarded("198.51.100.1"))).status, 200);
    // another visitor behind the same proxy, and the proxy itself, are not affected
    assert.equal((await get(r, token, "/api/state", forwarded("198.51.100.2"))).status, 200);
    assert.equal((await get(r, token)).status, 200);
  });

  it("a link expires after link_hours, and the next join posts a new one", async () => {
    const r = await make({ web: `enabled = true\nport = 0\npublic_url = "${PUBLIC}"\nlink_hours = 0.0002` });
    const token = await linked(r);
    const s = await stream(r, token);
    await sleep(900);
    assert.equal(s.events.at(-1)!.event, "gone");
    await s.done;
    assert.equal((await get(r, token)).status, 401);
    await r.cmd(A, "web");
    assert.notEqual(linksIn(r, A).at(-1), token);
  });

  it("sending the bot away ends it: leave, and stop while it waits outside", async () => {
    const r = await make();
    const token = await linked(r);
    await r.cmd(A, "leave");
    assert.equal((await get(r, token)).status, 401);
    const next = await linked(r);
    assert.notEqual(next, token);
    // stop in the call stays in it
    await r.cmd(A, "stop");
    assert.equal((await get(r, next)).status, 200);
    await r.cmd(A, "play one_6000");
    r.player(A).callOthers = 0;
    await r.bot.leaveEmptyCall(r.player(A));
    assert.equal((await get(r, next)).status, 200);
    await r.cmd(A, "stop");
    assert.equal((await get(r, next)).status, 401);
  });

  it("an empty call: the link lives while the bot may come back, and works for the page meanwhile", async () => {
    const r = await make({ worker: "resume_when_back_minutes = 0.02" }); // 1.2 s
    const token = await linked(r);
    r.player(A).callOthers = 0;
    await r.bot.leaveEmptyCall(r.player(A));
    assert.deepEqual([(await state(r, token)).away, (await state(r, token)).inCall], [true, false]);
    // `play` joins, and it is the same link without a second message
    await act(r, token, { action: "play", input: "two_6000" });
    await sleep(1500);
    assert.equal((await get(r, token)).status, 200);
    assert.equal(linksIn(r, A).length, 1);
    r.player(A).callOthers = 0;
    await r.bot.leaveEmptyCall(r.player(A));
    await sleep(1500);
    assert.equal((await get(r, token)).status, 401);

    const none = await make({ worker: "resume_when_back_minutes = 0" });
    const other = await linked(none);
    none.player(A).callOthers = 0;
    await none.bot.leaveEmptyCall(none.player(A));
    assert.equal((await get(none, other)).status, 401);
  });

  it("survives a restart without a new message; the bot removed from the room ends it", async () => {
    const r = await make();
    const token = await linked(r);
    await r.bot.stop();
    const again = await make({ dir: r.dir });
    assert.equal((await get(again, token)).status, 200);
    again.bot.restoreState();
    await again.cmd(A, "join");
    assert.equal(linksIn(again, A).length, 0);
    // the old token can't be shown again: a second link, and both work
    await again.cmd(A, "web");
    const second = linksIn(again, A)[0]!;
    assert.deepEqual([(await get(again, token)).status, (await get(again, second)).status], [200, 200]);
    again.matrix.leaveHandler(A);
    assert.deepEqual([(await get(again, token)).status, (await get(again, second)).status], [401, 401]);
  });
});

describe("a link is for one room", () => {
  it("can't see or change another", async () => {
    const r = await make({ worker: 'e2ee = "false"\nskip_cooldown_seconds = 0.0\nmax_calls = 2' });
    const a = await linked(r, A, "onlya_6000");
    const b = await linked(r, B, "onlyb_6000");
    assert.notEqual(a, b);
    await r.cmd(B, "play secondb_6000");
    await r.cmd(A, "save mine");
    const sa = await state(r, a), sb = await state(r, b);
    assert.ok(!JSON.stringify(sa).includes("onlyb"));
    const theirs = sb.queue[0].id;
    for (const body of [{ action: "remove", id: theirs }, { action: "jump", id: theirs }, { action: "move", id: theirs, before: null }, { action: "skip", id: sb.track.id }]) {
      assert.equal((await post(r, a, body)).status, 409, JSON.stringify(body));
    }
    await act(r, a, { action: "clear" });
    await act(r, a, { action: "stop" });
    assert.deepEqual(names((await state(r, b)).queue), ["secondb"]);
    assert.equal(r.worker(B).state, "playing");
    const queues = async (token: string) => ((await (await get(r, token, "/api/queues")).json()) as { queues: unknown[] }).queues.length;
    assert.deepEqual([await queues(a), await queues(b)], [1, 0]);
    assert.equal((await post(r, b, { action: "load", name: "mine" })).status, 409);
  });

  it("covers are asked for by an id that only that room's link can use", async () => {
    const r = await make({ worker: 'e2ee = "false"\nskip_cooldown_seconds = 0.0\nmax_calls = 2' });
    const download = r.bot.library.downloadAudio;
    r.bot.library.downloadAudio = async (q) => {
      const [ok, result] = await download(q);
      return ok ? [true, { ...result, thumbnail: "http://127.0.0.1:1/private.jpg" }] : [ok, result];
    };
    const a = await linked(r, A), b = await linked(r, B, "two_6000");
    const cover = (await state(r, a)).track.cover;
    assert.match(cover, /^[A-Za-z0-9_-]{32}$/);
    assert.equal((await get(r, b, `/cover/${cover}`)).status, 404);
    // a private address is not fetched
    assert.equal((await get(r, a, `/cover/${cover}`)).status, 404);
    assert.equal((await get(r, a, "/cover/http%3A%2F%2Fexample.org%2Fx.jpg")).status, 404);
    assert.equal((await fetch(url(r, `/cover/${cover}`))).status, 401);
  });
});

describe("the page's actions", () => {
  it("play now, next and last; jump, remove, move by id; skip, prev, seek, loop, volume, pause", async () => {
    const r = await make();
    const token = await linked(r);
    assert.match((await act(r, token, { action: "play", input: "two_6000" }))["message"], /^Queued: Artist - two_6000/);
    await act(r, token, { action: "play", input: "three_6000", when: "next" });
    assert.deepEqual(names((await state(r, token)).queue), ["three", "two"]);
    await act(r, token, { action: "play", input: "four_6000", when: "now" });
    let s = await state(r, token);
    assert.deepEqual([names([s.track]), names(s.queue)], [["four"], ["three", "two"]]);
    await act(r, token, { action: "move", id: s.queue[1].id, before: s.queue[0].id });
    assert.deepEqual(names((await state(r, token)).queue), ["two", "three"]);
    await act(r, token, { action: "jump", id: s.queue[0].id });
    s = await state(r, token);
    assert.deepEqual([names([s.track]), names(s.queue), names(s.history.slice(0, 1))], [["three"], ["two"], ["four"]]);
    await act(r, token, { action: "prev" });
    s = await state(r, token);
    assert.deepEqual([names([s.track]), names(s.queue)], [["four"], ["three", "two"]]);
    await act(r, token, { action: "remove", id: s.queue[0].id });
    assert.equal((await post(r, token, { action: "remove", id: s.queue[0].id })).status, 409);
    await act(r, token, { action: "skip", id: s.track.id });
    assert.equal((await post(r, token, { action: "skip", id: s.track.id })).status, 409);

    await act(r, token, { action: "seek", position: 90 });
    assert.ok(Math.abs((await state(r, token)).position - 90) < 2);
    assert.match((await post(r, token, { action: "seek", position: 9999 })).body["error"], /shorter/);
    for (const mode of ["track", "track", "queue", "off"]) {
      await act(r, token, { action: "loop", mode });
      assert.equal((await state(r, token)).loop, mode);
    }
    await act(r, token, { action: "volume", percent: 40 });
    assert.equal((await state(r, token)).volume, 40);
    for (const action of ["pause", "pause", "resume", "resume"]) {
      await act(r, token, { action });
      assert.equal((await state(r, token)).paused, action === "pause");
    }
    // chat error texts come without emoji and backticks, download errors without the log's details
    r.bot.library.downloadAudio = async () => [false, "ERROR: /home/x/secret"];
    const failed = await post(r, token, { action: "play", input: "zzz_1" });
    assert.equal(failed.status, 502);
    assert.ok(!failed.body["error"].includes("secret"));
  });

  it("two moves at once both happen, each on its own track", async () => {
    const r = await make();
    const token = await linked(r);
    for (const name of ["a_6000", "b_6000", "c_6000", "d_6000"]) await r.cmd(A, `play ${name}`);
    const ids = (await state(r, token)).queue.map((t: { id: string }) => t.id);
    await Promise.all([
      act(r, token, { action: "move", id: ids[3], before: ids[0] }),
      act(r, token, { action: "move", id: ids[0], before: null }),
    ]);
    assert.deepEqual(names((await state(r, token)).queue), ["d", "b", "c", "a"]);
  });

  it("saved queues: save, ask before replacing, list, load, delete", async () => {
    const r = await make();
    const token = await linked(r);
    await act(r, token, { action: "play", input: "two_6000" });
    await act(r, token, { action: "save", name: "evening  mix" });
    assert.equal((await post(r, token, { action: "save", name: "evening mix" })).status, 412);
    await act(r, token, { action: "save", name: "evening mix", force: true });
    await act(r, token, { action: "stop" });
    await act(r, token, { action: "load", name: "evening mix" });
    assert.deepEqual(names((await state(r, token)).queue), ["two"]);
    await act(r, token, { action: "delete", name: "evening mix" });
    assert.deepEqual(await (await get(r, token, "/api/queues")).json(), { queues: [] });
  });

  it("the music folder: folders, search, add a track or a folder; markup in names stays text", async () => {
    const dir = tmp("mb-web");
    const folder = join(dir, "music", "Band", "<script>alert(1)<", "script>");
    mkdirSync(folder, { recursive: true });
    for (const name of ["01 First.wav", "02 <img src=x onerror=alert(2)>.wav"]) wav(join(folder, name));
    const r = await make({ dir });
    await r.bot.music.refresh();
    const token = await linked(r);
    const top = await (await get(r, token, "/api/library")).json() as any;
    assert.deepEqual(top.folders.map((f: any) => [f.name, f.count]), [["Band", 2]]);
    const found = await (await get(r, token, "/api/library/search?q=img")).json() as any;
    assert.equal(found.tracks[0].title, "<img src=x onerror=alert(2)>");
    await act(r, token, { action: "local", kind: "folder", path: "Band", when: "now" });
    const s = await state(r, token);
    assert.equal(s.track.title, "First");
    assert.equal(s.queue[0].title, "<img src=x onerror=alert(2)>");
    const res = await get(r, token);
    assert.match(res.headers.get("content-type")!, /^application\/json/);
    assert.equal(res.headers.get("x-content-type-options"), "nosniff");
    for (const path of ["../../../etc/passwd", "/etc/passwd", "Band/../..", ""]) {
      assert.equal((await post(r, token, { action: "local", kind: "track", path })).status, 409, path);
    }
    assert.deepEqual(await (await get(r, token, "/api/library?folder=../..")).json(), { name: "", folders: [], tracks: [], scanning: false });
  });
});

describe("uploads", () => {
  const WITH = (extra = "") => `enabled = true\nport = 0\npublic_url = "${PUBLIC}"\nuploads = true\nupload_max_mb = 1\n${extra}`;
  const send = async (r: Rig, token: string, name: string, data: Buffer): Promise<{ status: number; body: any }> => {
    const res = await fetch(url(r, `/api/upload?name=${encodeURIComponent(name)}`), { method: "POST", headers: auth(token), body: new Uint8Array(data) });
    return { status: res.status, body: await res.json() };
  };
  const sound = (): Buffer => {
    const dir = tmp("mb-web");
    dirs.push(dir);
    wav(join(dir, "x.wav"));
    return readFileSync(join(dir, "x.wav"));
  };
  const stored = (r: Rig): string[] => (existsSync(join(r.dir, "data", "uploads")) ? readdirSync(join(r.dir, "data", "uploads")).sort() : []);

  it("off by default", async () => {
    const r = await make();
    const token = await linked(r);
    assert.equal((await send(r, token, "a.wav", sound())).status, 404);
    assert.equal((await state(r, token)).uploads, false);
  });

  it("names are cleaned, nothing is overwritten, and the file is in the library at once", async () => {
    assert.equal(uploadName("../../etc/x.mp3"), "x.mp3");
    assert.equal(uploadName("C:\\music\\..\\.hidden.mp3"), "hidden.mp3");
    assert.equal(uploadName("a\u0000b\n\u202ec.flac"), "a b c.flac");
    assert.equal(uploadName(`${"я".repeat(300)}.mp3`)!.length, 120);
    assert.ok(Buffer.byteLength(uploadName(`${"𝄞".repeat(200)}.mp3`)!) <= 240);
    for (const bad of ["", "..", ".mp3", "x.sh", "x.m3u", "dir/", "a.mp3/.."]) assert.equal(uploadName(bad), null, bad);

    const r = await make({ web: WITH() });
    const token = await linked(r);
    for (const name of ["../../01 My Song.wav", "01 My Song.wav"]) assert.equal((await send(r, token, name, sound())).status, 200);
    assert.deepEqual(stored(r), ["01 My Song (2).wav", "01 My Song.wav"]);
    assert.equal(statSync(join(r.dir, "data", "uploads", "01 My Song.wav")).mode & 0o777, 0o600);
    const top = await (await get(r, token, "/api/library")).json() as any;
    assert.deepEqual(top.folders.map((f: any) => [f.path, f.name, f.count]), [["@uploads", "Uploads", 2]]);
    const inside = await (await get(r, token, "/api/library?folder=%40uploads")).json() as any;
    assert.deepEqual([inside.name, inside.tracks.map((t: any) => t.title).sort()], ["Uploads", ["My Song", "My Song (2)"]]);
    await act(r, token, { action: "local", kind: "track", path: "@uploads/01 My Song.wav" });
    assert.equal((await state(r, token)).queue[0].title, "My Song");
    await r.cmd(A, "files");
    assert.match(r.last(A), /📁 Uploads \(2\)/);
    await r.cmd(A, "files uploads");
    assert.match(r.last(A), /📂 Uploads/);
    await r.cmd(A, "lang ru");
    await r.cmd(A, "files");
    assert.match(r.last(A), /📁 Загруженное \(2\)/);
  });

  it("what is refused leaves nothing behind: not audio, too large, over the total, cut off", async () => {
    const r = await make({ web: WITH("upload_total_mb = 1") });
    const token = await linked(r);
    assert.equal((await send(r, token, "notes.mp3", Buffer.from("#EXTM3U\nfile:///etc/passwd\n"))).status, 415);
    assert.equal((await send(r, token, "run.sh", sound())).status, 415);
    assert.equal((await send(r, token, "empty.wav", Buffer.alloc(0))).status, 400);
    assert.equal((await send(r, token, "big.wav", Buffer.alloc(1024 * 1024 + 1))).status, 413);
    assert.deepEqual(stored(r), []);
    // the total counts what is there already
    mkdirSync(join(r.dir, "data", "uploads"), { recursive: true });
    writeFileSync(join(r.dir, "data", "uploads", "old.wav"), Buffer.alloc(1024 * 1024 - 100));
    assert.equal((await send(r, token, "a.wav", sound())).status, 507);
    assert.deepEqual(stored(r), ["old.wav"]);
    rmSync(join(r.dir, "data", "uploads", "old.wav"));

    const half = request({ host: "127.0.0.1", port: r.bot.web.port, path: "/api/upload?name=half.wav", method: "POST", headers: { ...auth(token), "Content-Length": "5000" } });
    half.on("error", () => {});
    half.write(Buffer.alloc(1000));
    await sleep(200);
    assert.equal(stored(r).length, 1, "it is coming in");
    half.destroy();
    await sleep(200);
    assert.deepEqual(stored(r), []);
  });

  it("two at once per link", async () => {
    const r = await make({ web: WITH() });
    const token = await linked(r);
    const open = [1, 2].map(() => {
      const q = request({ host: "127.0.0.1", port: r.bot.web.port, path: "/api/upload?name=slow.wav", method: "POST", headers: { ...auth(token), "Content-Length": "5000" } });
      q.on("error", () => {});
      q.write(Buffer.alloc(10));
      return q;
    });
    await sleep(200);
    assert.equal((await send(r, token, "third.wav", sound())).status, 429);
    for (const q of open) q.destroy();
    await sleep(200);
    assert.equal((await send(r, token, "third.wav", sound())).status, 200);
    assert.deepEqual(stored(r), ["third.wav"]);
  });
});

describe("the wire", () => {
  it("strict headers, a fixed set of files, small bodies only", async () => {
    const r = await make();
    const token = await linked(r);
    for (const path of ["/strings.json", "/nothing", "/api/state"]) {
      const res = await fetch(url(r, path));
      assert.match(res.headers.get("content-security-policy")!, /default-src 'none'; script-src 'self'/);
      assert.deepEqual([res.headers.get("referrer-policy"), res.headers.get("x-robots-tag"), res.headers.get("x-content-type-options")],
        ["no-referrer", "noindex", "nosniff"]);
      assert.equal(res.headers.get("cache-control"), "no-store");
    }
    for (const path of ["/../config.toml", "/%2e%2e/config.toml", "/web/app.js", "/data/web_links.json"]) {
      assert.equal((await fetch(url(r, path))).status, 404, path);
    }
    assert.equal((await post(r, token, `{"action":"play","input":"${"x".repeat(70_000)}"}`)).status, 413);
    assert.equal((await post(r, token, "[1]")).status, 400);
    assert.equal((await post(r, token, { action: "format_disk" })).status, 400);
    assert.equal((await get(r, token, "/api/action")).status, 404);
  });

  it("serves the page, and has every text it uses in every language", async () => {
    const r = await make();
    const page: Record<string, string> = {};
    for (const [path, type] of [["/", "text/html"], ["/app.css", "text/css"], ["/app.js", "text/javascript"], ["/icon.svg", "image/svg+xml"]] as const) {
      const res = await fetch(url(r, path));
      assert.equal(res.status, 200);
      assert.ok(res.headers.get("content-type")!.startsWith(type));
      page[path] = await res.text();
    }
    // no inline script or style, which the policy would block; names go in as text only
    assert.ok(!/<script(?![^>]*src=)|<style| style=| on[a-z]+=/i.test(page["/"]!));
    assert.ok(!/innerHTML|outerHTML|insertAdjacentHTML|document\.write/.test(page["/app.js"]!));
    const used = [...page["/"]!.matchAll(/data-(?:text|label|placeholder)="([a-z_]+)"/g), ...page["/app.js"]!.matchAll(/\bt\("([a-z_]+)"[,)]/g)].map((m) => m[1]!);
    const strings = await (await fetch(url(r, "/strings.json"))).json() as Record<string, Record<string, unknown>>;
    for (const lang of ["en", "ru"]) {
      for (const key of [...used, "loop_off", "loop_queue", "loop_track", "short_now", "short_next", "short_end", "now", "next", "end"]) {
        assert.ok(strings[lang]![key], `${lang}: ${key}`);
      }
      assert.ok(String(strings[lang]!["expired_text"]).includes("!m web"));
    }
    const catalogs = r.bot.translations.catalogs;
    assert.deepEqual(Object.keys(catalogs.get("en")!).filter((k) => !(k in catalogs.get("ru")!)), []);
  });

  it("the stream sends changes and no more, has a limit, and closes when the bot stops", async () => {
    const r = await make();
    const token = await linked(r);
    const s = await stream(r, token);
    await sleep(500);
    assert.equal(s.events.length, 1, "a track that just plays is no news");
    assert.equal(s.events[0]!.data.playing, true);
    await r.cmd(A, "pause");
    await sleep(200);
    assert.equal(s.events.at(-1)!.data.paused, true);
    tunables.maxStreamsPerLink = 2;
    const second = await stream(r, token);
    assert.equal((await get(r, token, "/api/events")).status, 429);
    tunables.maxStreamsPerLink = 10;
    const started = Date.now();
    await r.bot.stop();
    await Promise.all([s.done, second.done]);
    assert.ok(Date.now() - started < 5000);
  });
});

/** 0.2 s of silence. */
function wav(path: string): void {
  const data = Buffer.alloc(3200);
  const head = Buffer.alloc(44);
  head.write("RIFF", 0);
  head.writeUInt32LE(36 + data.length, 4);
  head.write("WAVEfmt ", 8);
  head.writeUInt32LE(16, 16);
  head.writeUInt16LE(1, 20);
  head.writeUInt16LE(1, 22);
  head.writeUInt32LE(8000, 24);
  head.writeUInt32LE(16000, 28);
  head.writeUInt16LE(2, 32);
  head.writeUInt16LE(16, 34);
  head.write("data", 36);
  head.writeUInt32LE(data.length, 40);
  writeFileSync(path, Buffer.concat([head, data]));
  utimesSync(path, new Date(Date.now() - 60_000), new Date(Date.now() - 60_000)); // not "still being copied"
}
