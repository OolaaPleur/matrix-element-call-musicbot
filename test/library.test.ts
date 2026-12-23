// The music folder: index, search, `file` / `files`, playing, and that nothing of it is ever written or deleted.
import assert from "node:assert/strict";
import { spawnSync } from "node:child_process";
import {
  chmodSync, copyFileSync, existsSync, mkdirSync, readFileSync, readdirSync, renameSync, rmSync, statSync, symlinkSync, utimesSync, writeFileSync,
} from "node:fs";
import { dirname, extname, join, relative } from "node:path";
import { after, before, describe, it } from "node:test";
import { sleep } from "../src/aio.ts";
import { jpegSize } from "../src/cover.ts";
import { MusicLibrary, fold, titleFromName, tunables } from "../src/library.ts";
import { setupLogging } from "../src/log.ts";
import { DIGITS, NEXT } from "../src/panels.ts";
import { tmp } from "./helpers/fakes.ts";
import { rig, type Rig } from "./helpers/rig.ts";

setupLogging({ level: "ERROR" });
tunables.waitMs = 60_000;
const dirs: string[] = [];
const rigs: Rig[] = [];
const mk = (): string => { const d = tmp("mb-lib"); dirs.push(d); return d; };
const A = "!a:x", ME = "@alice:x";
let samples = "";

const ffmpeg = (...args: string[]): void => {
  const r = spawnSync("ffmpeg", ["-hide_banner", "-loglevel", "error", "-y", ...args], { encoding: "utf8" });
  assert.equal(r.status, 0, r.stderr);
};
/** A tiny audio file with tags; `seconds` long. */
function sound(path: string, tags: Record<string, string> = {}, seconds = 30, picture = false): void {
  mkdirSync(dirname(path), { recursive: true });
  ffmpeg("-f", "lavfi", "-i", "anullsrc=r=44100:cl=mono", "-t", String(seconds), ...Object.entries(tags).flatMap(([k, v]) => ["-metadata", `${k}=${v}`]), path);
  if (picture) {
    // added in a second step: one picture frame would end the output at once
    const dir = mk(), plain = join(dir, `plain${extname(path)}`), image = join(dir, "p.jpg");
    renameSync(path, plain);
    ffmpeg("-f", "lavfi", "-i", "color=red:s=300x300", "-frames:v", "1", image);
    ffmpeg("-i", plain, "-i", image, "-map", "0:a", "-map", "1:v", "-c", "copy", "-map_metadata", "0", "-disposition:v", "attached_pic", path);
  }
  old(path);
}
/** As if it had been there for a while: not "still being copied". */
const old = (path: string): void => utimesSync(path, new Date(1_700_000_000_000), new Date(1_700_000_000_000));

before(() => {
  samples = mk();
  const tags = (title: string, track: string, extra: Record<string, string> = {}): Record<string, string> =>
    ({ title, artist: "Björk Band", album: "First Light", track, ...extra });
  sound(join(samples, "First Light", "02 b.mp3"), tags("Second Song", "2/3"));
  sound(join(samples, "First Light", "01 a.mp3"), tags("Éclair", "1/3"), 30, true);
  sound(join(samples, "First Light", "03 c.flac"), tags("Third Song", "3"));
  ffmpeg("-f", "lavfi", "-i", "color=blue:s=800x800", "-frames:v", "1", join(samples, "First Light", "Cover.JPG"));
  sound(join(samples, "Other", "Deep", "10 - Zebra.ogg"), {});
  sound(join(samples, "Other", "Deep", "9 - Yak.opus"), {});
  sound(join(samples, "Lonely.wav"), {});
});
after(async () => {
  for (const r of rigs) await r.bot.stop();
  for (const d of dirs) rmSync(d, { recursive: true, force: true });
});

const tree = (dir: string): string[] => readdirSync(dir, { recursive: true, encoding: "utf8" }).sort()
  .map((f) => { const s = statSync(join(dir, f)); return s.isFile() ? `${f} ${s.size} ${s.mtimeMs}` : f; });

/** A rig whose music folder is a copy of the samples. */
function make(extra: Record<string, string> = {}, fill = true): Rig & { music: string } {
  const dir = mk();
  const music = join(dir, "music");
  if (fill) {
    for (const f of readdirSync(samples, { recursive: true, encoding: "utf8" })) {
      const from = join(samples, f), to = join(music, f);
      if (statSync(from).isDirectory()) mkdirSync(to, { recursive: true });
      else {
        mkdirSync(dirname(to), { recursive: true });
        copyFileSync(from, to);
        old(to);
      }
    }
  }
  const r = rig(dir, extra);
  rigs.push(r);
  return Object.assign(r, { music });
}
const titles = (r: Rig): unknown[] => r.titles(A);
const index = async (music: string, data = join(mk(), "library.json")): Promise<MusicLibrary> => {
  const library = new MusicLibrary(music, data);
  await library.refresh();
  return library;
};

describe("the index", () => {
  it("reads tags of every format, or the file name; album order; stays private", async () => {
    const data = join(mk(), "library.json");
    const lib = await index(samples, data);
    assert.equal(lib.size, 6);
    const one = lib.get("First Light/01 a.mp3")!;
    assert.deepEqual([one.title, one.artist, one.album, one.track, one.disc, one.cover], ["Éclair", "Björk Band", "First Light", 1, null, true]);
    assert.ok(Math.abs(one.duration! - 30) < 1);
    assert.deepEqual([lib.get("Other/Deep/10 - Zebra.ogg")!.title, lib.get("Other/Deep/10 - Zebra.ogg")!.artist], ["Zebra", ""]);
    assert.deepEqual(lib.folderTracks("First Light").map((t) => t.track), [1, 2, 3]);
    assert.deepEqual(lib.folderTracks("Other").map((t) => t.title), ["Yak", "Zebra"], "natural order: 9 before 10");
    assert.equal(statSync(data).mode & 0o777, 0o600);
    assert.equal(new MusicLibrary(samples, data).size, 6, "cached over a restart");
  });

  it("every format", async () => {
    const dir = mk();
    for (const ext of ["mp3", "flac", "ogg", "opus", "m4a", "aac", "wav", "wma", "aiff", "mka"]) sound(join(dir, `x-${ext}.${ext}`), {}, 1);
    ffmpeg("-f", "lavfi", "-i", "anullsrc", "-t", "1", "-c:a", "alac", "-f", "ipod", join(dir, "x.alac"));
    old(join(dir, "x.alac"));
    assert.equal((await index(dir)).size, 11);
  });

  it("names and tags", () => {
    assert.deepEqual(["01 Setback.mp3", "1. A.mp3", "03 - B.mp3", "1999.mp3", "7 Rings.mp3", "12.mp3"].map(titleFromName),
      ["Setback", "A", "B", "1999", "7 Rings", "12"]);
    assert.equal(fold("Éclair ЁЛКА"), "eclair елка");
  });

  it("hidden files, links out of the folder, broken and unfinished files", async () => {
    const dir = mk(), outside = mk();
    sound(join(outside, "secret.mp3"));
    sound(join(dir, "ok.mp3"));
    sound(join(dir, ".hidden.mp3"));
    sound(join(dir, ".dir", "in.mp3"));
    symlinkSync(join(outside, "secret.mp3"), join(dir, "link.mp3"));
    symlinkSync(outside, join(dir, "linked"));
    symlinkSync(join(dir, "ok.mp3"), join(dir, "inside.mp3"));
    symlinkSync(dir, join(dir, "loop"));
    writeFileSync(join(dir, "broken.mp3"), "not audio at all");
    // a playlist under an audio name must not make ffprobe open anything
    writeFileSync(join(dir, "list.m4a"), `#EXTM3U\n#EXTINF:10,\nfile://${join(outside, "secret.mp3")}\n`);
    writeFileSync(join(dir, "concat.mp3"), `ffconcat version 1.0\nfile '${join(outside, "secret.mp3")}'\n`);
    for (const f of ["broken.mp3", "list.m4a", "concat.mp3"]) old(join(dir, f));
    sound(join(dir, "copying.mp3"));
    utimesSync(join(dir, "copying.mp3"), new Date(), new Date());

    const rescan = tunables.rescanMs;
    tunables.rescanMs = 0;
    try {
      const lib = await index(dir);
      assert.deepEqual(lib.search("mp3", 20).map((h) => h.path).sort(), ["inside.mp3", "ok.mp3"]);
      old(join(dir, "copying.mp3"));
      sound(join(dir, "new.mp3"));
      rmSync(join(dir, "ok.mp3"));
      await lib.refresh();
      assert.deepEqual(lib.search("mp3", 20).map((h) => h.path).sort(), ["copying.mp3", "new.mp3"]);
      // swapped for a link out of the folder after indexing
      rmSync(join(dir, "new.mp3"));
      symlinkSync(join(outside, "secret.mp3"), join(dir, "new.mp3"));
      assert.equal((await lib.source("local:new.mp3"))[0], false);
      for (const bad of ["local:../x.mp3", `local:${join(outside, "secret.mp3")}`, "local:linked/secret.mp3"]) assert.equal((await lib.source(bad))[0], false, bad);
    } finally {
      tunables.rescanMs = rescan;
    }
  });

  it("an overlap with a folder the bot writes to is refused", async () => {
    const dir = mk();
    sound(join(dir, "cache", "a.mp3"));
    const lib = new MusicLibrary(dir, join(mk(), "i.json"), [join(dir, "cache")]);
    await lib.refresh();
    assert.equal(lib.size, 0);
  });
});

describe("file and files", () => {
  it("one hit is added at once; several are listed and picked; next goes to the front", async () => {
    const r = make();
    await r.cmd(A, "file eclair");
    assert.deepEqual(titles(r), ["Éclair"]);
    assert.equal(r.worker(A).plays.at(-1)!.source, join(r.music, "First Light", "01 a.mp3"));
    assert.ok(!r.texts(A).join("\n").includes("🔎"));
    await r.cmd(A, "file lonely");
    assert.match(r.last(A), /Queued: Lonely/);
    await r.cmd(A, "file song bjork");
    assert.match(r.last(A), /1\. 🎵 Björk Band - Second Song \[0:30\]\n2\. 🎵 Björk Band - Third Song/);
    await r.cmd(A, "file 2");
    assert.match(r.last(A), /Queued: Björk Band - Third Song/);
    await r.cmd(A, "file next zebra");
    assert.match(r.last(A), /Queued next: Zebra/);
    assert.deepEqual(titles(r), ["Éclair", "Zebra", "Lonely", "Third Song"]);
    await r.cmd(A, "file zebra");
    assert.match(r.last(A), /already playing or queued/);
    await r.cmd(A, "file nothing-like-this");
    assert.match(r.last(A), /No results/);
    for (const bad of ["file", "file next"]) {
      await r.cmd(A, bad);
      assert.match(r.last(A), /Usage: !m file/, bad);
    }
    await r.cmd(A, "queue");
    assert.match(r.last(A), /Total: 2:00/);
  });

  it("a folder: first in the hits, all its tracks in order, limited and saying so", async () => {
    const r = make({ playlist: "max_tracks_per_request = 2" });
    await r.cmd(A, "file first light");
    assert.match(r.last(A), /1\. 📁 First Light\n2\. 🎵/);
    await r.cmd(A, "file 1");
    assert.match(r.last(A), /Added 2 tracks from `First Light`\nSkipped over the limit of 2 per request: 1/);
    assert.deepEqual(titles(r), ["Éclair", "Second Song"]);
    await r.cmd(A, "file deep");
    await r.cmd(A, "file next 1");
    assert.match(r.last(A), /Plays next: 2 tracks from `Deep`/);
    assert.deepEqual(titles(r), ["Éclair", "Yak", "Zebra", "Second Song"]);
  });

  it("lists folders and tracks, 10 a page", async () => {
    const r = make();
    for (let i = 1; i <= 12; i++) {
      copyFileSync(join(r.music, "Lonely.wav"), join(r.music, `more ${i}.wav`));
      old(join(r.music, `more ${i}.wav`));
    }
    await r.cmd(A, "files");
    assert.match(r.last(A), /📂 .*music\n\n📁 First Light \(3\)\n📁 Other \(2\)\n🎵 Lonely/);
    assert.match(r.last(A), /Page 1 of 2/);
    await r.cmd(A, "files 2");
    assert.match(r.last(A), /Page 2 of 2/);
    await r.cmd(A, "files other");
    assert.match(r.last(A), /📂 Other\n\n📁 Deep \(2\)/);
    await r.cmd(A, "files nope");
    assert.match(r.last(A), /No such folder/);
    assert.ok(!r.bot.players.get(A)?.wantsCall);
    await r.cmd(A, "help");
    assert.match(r.last(A), /!m file \[next\] <words>[\s\S]*!m files/);
  });

  it("buttons pick and turn pages", async () => {
    const r = make({ ui: "reaction_buttons = true" });
    (r.bot as unknown as { firstSyncDone: boolean }).firstSyncDone = true;
    for (let i = 1; i <= 12; i++) {
      copyFileSync(join(r.music, "Lonely.wav"), join(r.music, `more ${i}.wav`));
      old(join(r.music, `more ${i}.wav`));
    }
    const settle = async (): Promise<void> => { await sleep(100); await r.flush(); await (r.bot.panels as unknown as { jobs: { join(): Promise<void> } }).jobs.join(); await sleep(100); await r.flush(); };
    const press = async (match: RegExp, emoji: string): Promise<void> => {
      const i = r.matrix.sent.findLastIndex((s) => match.test(String(s.content["body"])));
      r.matrix.roomHandler(A, {
        type: "m.reaction", event_id: `$p${Math.random()}`, sender: ME, origin_server_ts: Date.now(),
        content: { "m.relates_to": { rel_type: "m.annotation", event_id: `$${i + 1}`, key: emoji } },
      }, { history: false });
      await settle();
    };
    await r.cmd(A, "files");
    await settle();
    await press(/Page 1 of 2/, NEXT);
    assert.match(r.last(A), /\* 📂[\s\S]*Page 2 of 2/);
    await r.cmd(A, "file song bjork");
    await settle();
    await press(/🔎 song bjork/, DIGITS[1]!);
    assert.deepEqual(titles(r), ["Third Song"]);
  });

  it("missing, empty or switched off: it says how to add music", async () => {
    const r = make({}, false);
    await r.cmd(A, "files");
    assert.match(r.last(A), /No music yet/);
    await r.cmd(A, "file x");
    assert.match(r.last(A), /No music yet/);
    assert.ok(!existsSync(r.music), "not created");
    const off = make({ library: "enabled = false" });
    await off.cmd(A, "file lonely");
    assert.match(off.last(A), /switched off/);
  });
});

describe("playing files", () => {
  it("sends the tags to the scrobbler, loops, seeks, goes back, saves and loads", async () => {
    const r = make();
    await r.cmd(A, "file eclair");
    const started = r.emitted.find((e) => e.kind === "track_started")!.content;
    assert.deepEqual([started["artist"], started["track"], started["album"], started["source"], started["source_url"], started["metadata_quality"]],
      ["Björk Band", "Éclair", "First Light", "other", "local:First Light/01 a.mp3", "high"]);
    await r.cmd(A, "seek 10");
    assert.equal(r.worker(A).plays.at(-1)!.start, 10);
    await r.cmd(A, "file lonely");
    await r.cmd(A, "skip");
    await r.cmd(A, "prev");
    assert.deepEqual(titles(r), ["Éclair", "Lonely"]);
    await r.cmd(A, "save mine");
    await r.cmd(A, "stop");
    await r.cmd(A, "load mine");
    await sleep(100);
    assert.equal(r.player(A).tracks.current!.title, "Éclair");
    await r.cmd(A, "queue");
    assert.match(r.last(A), /1\. Lonely \[0:30\]/);
    await r.cmd(A, "shuffle");
    await r.cmd(A, "loop queue");
    await r.cmd(A, "skip");
    await sleep(700);
    await r.cmd(A, "skip");
    assert.equal(r.player(A).tracks.current!.title, "Éclair");
    assert.ok(!existsSync(join(r.dir, "ytdlp.log")));
  });

  it("a file gone before its turn is passed over with one message; also the current one after a restart", async () => {
    const r = make();
    await r.cmd(A, "file eclair");
    await r.cmd(A, "file second");
    await r.cmd(A, "file third");
    await r.cmd(A, "file lonely");
    renameSync(join(r.music, "First Light", "02 b.mp3"), join(r.dir, "b"));
    renameSync(join(r.music, "First Light", "03 c.flac"), join(r.dir, "c"));
    const before = r.texts(A).length;
    await r.cmd(A, "skip");
    await sleep(100);
    assert.equal(r.player(A).tracks.current!.title, "Lonely");
    assert.deepEqual(r.texts(A).slice(before).filter((t) => t.includes("gone")), ["⚠️ Skipped 2 tracks whose files are gone"]);

    await r.cmd(A, "file eclair");
    await r.bot.stop();
    rmSync(join(r.music, "Lonely.wav"));
    const again = rig(r.dir);
    rigs.push(again);
    again.bot.restoreState();
    await again.cmd(A, "join");
    await sleep(100);
    assert.equal(again.player(A).tracks.current!.title, "Éclair");
    assert.deepEqual(again.texts(A).filter((t) => t.includes("gone")), ["⚠️ Skipped, the file is gone: Lonely"]);
  });

  it("prev passes over a file that is gone without touching the current one", async () => {
    const r = make();
    await r.cmd(A, "file lonely");
    await r.cmd(A, "file eclair");
    await r.cmd(A, "skip");
    rmSync(join(r.music, "Lonely.wav"));
    const plays = r.worker(A).plays.length;
    await r.cmd(A, "prev");
    assert.match(r.last(A), /file is gone: Lonely/);
    assert.deepEqual([titles(r), r.worker(A).plays.length], [["Éclair"], plays]);
  });

  it("without ffprobe nothing is marked as broken", async () => {
    const dir = mk(), data = join(mk(), "i.json"), path = process.env["PATH"];
    sound(join(dir, "a.mp3"));
    process.env["PATH"] = mk();
    try {
      assert.equal((await index(dir, data)).size, 0);
    } finally {
      process.env["PATH"] = path;
    }
    assert.equal((await index(dir, data)).size, 1);
  });

  it("a saved queue with a gone file loads the rest", async () => {
    const r = make();
    await r.cmd(A, "file lonely");
    await r.cmd(A, "file eclair");
    await r.cmd(A, "save mine");
    await r.cmd(A, "stop");
    rmSync(join(r.music, "Lonely.wav"));
    await r.cmd(A, "load mine");
    assert.equal(r.player(A).tracks.current!.title, "Éclair");
  });

  it("the cover: the embedded picture, else the image beside it", async () => {
    const r = make();
    const lib = await index(r.music);
    const embedded = await lib.cover("local:First Light/01 a.mp3", "large", 5000);
    assert.deepEqual([embedded.width, embedded.height], [300, 300]);
    const beside = await lib.cover("local:First Light/02 b.mp3", "large", 5000);
    assert.deepEqual(jpegSize(beside.data), [640, 640]);
    await assert.rejects(lib.cover("local:Lonely.wav", "small", 5000), /no picture/);
    const [ok, source] = await lib.source("local:Lonely.wav");
    assert.ok(ok && !source.thumbnail);

    const shown = make({ ui: 'cover = "small"' });
    await shown.cmd(A, "file second");
    await sleep(1500);
    await shown.flush();
    assert.equal(shown.matrix.uploads.length, 1);
    assert.ok(shown.matrix.sent.some((s) => s.content["msgtype"] === "m.image"));
  });
});

describe("the music folder is only read", () => {
  for (const mode of ["size_lru", "never_delete", "always_delete"]) {
    it(`${mode}: nothing of it is cached, evicted or deleted, also on shutdown`, async () => {
      const r = make({ audio: `cache_mode = "${mode}"\ncache_delete_after_playback = true\ncache_delete_on_shutdown = true\ncache_max_bytes = 0` });
      const before = tree(r.music);
      const deleted: string[] = [];
      const cache = r.bot.library as unknown as { deleteFile(f: string): boolean };
      const real = cache.deleteFile.bind(r.bot.library);
      cache.deleteFile = (f) => (deleted.push(f), real(f));
      for (const dir of [r.music, join(r.music, "First Light")]) chmodSync(dir, 0o500);
      try {
        await r.cmd(A, "file first light");
        await r.cmd(A, "file 1");
        await r.cmd(A, "skip");
        await r.cmd(A, "remove 1");
        await r.cmd(A, "file lonely");
        await r.cmd(A, "stop");
        await r.cmd(A, "file eclair");
        await r.cmd(A, "file lonely");
        await r.cmd(A, "clear");
        r.bot.library.maybeDeleteTrackFile({ ...r.player(A).tracks.current!, non_cacheable: true }, "after_playback");
        r.bot.library.enforceSizeLimit();
        await r.bot.stop();
        assert.deepEqual(tree(r.music), before);
        assert.deepEqual(deleted.filter((f) => !relative(r.music, f).startsWith("..")), []);
        assert.deepEqual(readdirSync(r.audio), []);
      } finally {
        for (const dir of [r.music, join(r.music, "First Light")]) chmodSync(dir, 0o700);
      }
    });
  }
});

describe("a big folder", () => {
  it("5000 files don't hold up the event loop, and a command answers before all are read", async () => {
    const dir = mk(), index = join(mk(), "i.json");
    const names = Array.from({ length: 5000 }, (_, i) => `d${i % 50}/t${i}.mp3`);
    for (let i = 0; i < 50; i++) mkdirSync(join(dir, `d${i}`));
    for (const n of names) writeFileSync(join(dir, n), "x");
    const stats = new Map(names.map((n) => [n, statSync(join(dir, n))]));
    writeFileSync(index, JSON.stringify({ version: 1, dir, tracks: names.map((path) => ({
      path, title: path, artist: "a", album: "b", track: null, disc: null, duration: 1, cover: false, size: 1, mtime: stats.get(path)!.mtimeMs,
    })) }));
    let longest = 0, last = performance.now();
    const timer = setInterval(() => { longest = Math.max(longest, performance.now() - last); last = performance.now(); }, 5);
    const lib = new MusicLibrary(dir, index);
    await lib.refresh();
    lib.search("t4999", 5);
    lib.list("");
    clearInterval(timer);
    assert.equal(lib.size, 5000);
    assert.ok(longest < 500, `blocked for ${longest} ms`);
    assert.ok(readFileSync(index, "utf8").length > 0);
  });
});
