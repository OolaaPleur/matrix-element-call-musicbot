// The TypeScript port answers like the Python bot it replaces: pure functions, and a whole session of chat
// commands run through both (fake call workers, downloads and searches).
import assert from "node:assert/strict";
import { spawnSync } from "node:child_process";
import { mkdirSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { join, parse } from "node:path";
import { after, before, describe, it } from "node:test";
import { sleep } from "../src/aio.ts";
import { AudioQueue } from "../src/audio_queue.ts";
import { IntegratedBot } from "../src/bot.ts";
import { defaultsText, ROOT } from "../src/config.ts";
import { Translations } from "../src/i18n.ts";
import { setupLogging } from "../src/log.ts";
import * as spotify from "../src/spotify.ts";
import { parseToml } from "../src/toml.ts";
import { detectSource, displayTitle, extractMetadata } from "../src/track_meta.ts";
import { FakeMatrix, FakeWorker, testConfig, tmp } from "./helpers/fakes.ts";
import { HAVE_PY, py, pythonCheckout } from "./helpers/py.ts";

setupLogging({ level: "ERROR" });
const HERE = import.meta.dirname;

const V = "dQw4w9WgXcQ";
const URLS = [
  `https://www.youtube.com/watch?v=${V}`, `youtube.com/watch?v=${V}&t=42s`, `https://youtu.be/${V}?si=abc_-`,
  `https://youtu.be/${V}/?list=PL1&index=3&feature=share`, `https://m.youtube.com/shorts/${V}`, `https://www.youtube.com/live/${V}?si=x`,
  `https://www.youtube.com/embed/${V}`, "https://www.youtube.com/embed/videoseries?list=PL9&si=1", "https://www.youtube.com/embed/videoseries",
  `https://music.youtube.com/watch?v=${V}&si=1&list=RDAMVM`, "https://music.youtube.com/playlist?list=OLAK5uy_x&si=2",
  "https://music.youtube.com/browse/abc#frag", "https://www.youtube.com/watch?v=a+b%20c&list=%D0%BF%D1%80", "https://www.youtube.com/watch?v=&t=1",
  "https://www.youtube.com/playlist?list=PL1", "https://www.youtube.com/@channel/videos", "HTTPS://YouTu.be/AbC", "https://user@www.youtube.com:443/watch?v=1",
  "https://soundcloud.com/a/b?in=c", "soundcloud.com/a/b", "example/path", "some song name", "AC/DC thunderstruck", "  spaced  ", "",
  "ytsearch1:foo/bar", "http://[::1]/x", "https://www.youtube.com/watch?v=x&v=y#t=1", "https://youtube.com/watch", "Привет/мир",
];
const TRACKS = [
  { title: "Artist - Song (Official Video)" }, { title: "Artist - Song [4K] (Lyrics)", album: " Al " }, { title: "x", artist: "A", track: "T", album: "B" },
  { title: "Name - Topic - Track", channel: "Name - Topic" }, { title: "Just a title (Remastered 2011)", uploader: "Up - Topic" },
  { title: "Just a title", channel: "" }, { title: "" }, { title: " - dashes - ", channel: "c" }, { title: "Группа - Песня (official music video)" },
  { title: "A - (Official Audio)", channel: "Ch" }, { title: "Song (feat. X) (Live at Y)", channel: "Z" }, { title: "- Song -", channel: "c" },
];
const SPOTIFY = [
  "spotify:track:4uLU6hMCjMI75M1A2tKUQC", "https://open.spotify.com/intl-de/track/4uLU6hMCjMI75M1A2tKUQC?si=1", "open.spotify.com/album/4uLU6hMCjMI75M1A2tKUQC",
  "https://open.spotify.com/embed/playlist/4uLU6hMCjMI75M1A2tKUQC", "https://spotify.link/abc", "https://open.spotify.com/track/short", "https://youtube.com/x", "spoti.fi/x", "hello",
];
const page = (entity: unknown): string =>
  `<html><script id="__NEXT_DATA__" type="application/json">${JSON.stringify({ props: { pageProps: { state: { data: { entity } } } } })}</script>`;
const PAGES: [string, string][] = [
  ["track", page({ name: "Dreams - 2004 Remaster", artists: [{ name: "Fleetwood Mac" }, { name: "B" }] })],
  ["album", page({ title: "Album", trackList: [{ title: "One", subtitle: "A,\u00a0B" }, { title: "", subtitle: "x" }, { entityType: "episode", title: "pod" }] })],
  ["artist", page({ name: "Who", trackList: [{ title: "My Generation", subtitle: "" }] })],
  ["playlist", page({ name: "Empty", trackList: [] })], ["track", page({ artists: [] })], ["album", "<html></html>"],
];
const VALUES = [
  {}, ...[0, 1, 2, 5, 11, 21, 22].map((count) => ({
    count, prefix: "!m", name: "n", title: "t", seconds: 0.25, state: "on", language: "l", available: "a", default: "en",
    exc: "e", target: "!t:x", rooms: "r", results: 5, minutes: 5, position: 1, eta: "1:00", index: 1, duration: "2:00",
    time: "t", total: "3:00", message: "m", code: "c", display: "d", args: "a", result: "r", playlist_name: "p", failures: 2,
    source_label: "s", collection_name: "c", limit: 50, command_name: "c", command: "play", room: "!r:x", volume: 100,
    volume_percent: 100, fade_in_ms: 120, new_name: "n2", old_name: "n1", attempt: 1, backoff: 2, normalize: "on",
    cache_mode: "size_lru", cache_max: "1.0 GB", delete_after: "off", delete_on_shutdown: "on", download_format: "opus",
    stream_first: "on", stream_prefetch: "on", loop_indicator: "",
  })),
];

// What 2.1 changed on purpose: the help lines for the new commands. Undone here, so everything else in
// those texts is still compared.
const NEW_HELP_LINES = / \((seek|sk|clear|cl|soundcloud|sc)\) | radio <|^\S+ (prev|jump|move|file|files|web) |^(Reactions under my messages|Реакции под моими)/;
// ... and the lines `config` and `defaults` got for the new settings.
const NEW_SETTING_LINES = /^(worker\.resume_when_back_minutes|Resume when someone is back|audio\.soundcloud_fallback|SoundCloud fallback|audio\.ytdlp_auto_update|yt-dlp auto-update|ui\.cover|ui\.reaction_buttons|library\.enabled|library\.music_dir|web\.[a-z_]+|Web player:|Music folder:|Cover:|Reaction buttons:)/;
const LOOP_HELP: [RegExp, string][] = [
  [/^(.*loop \(lp\)) \[queue\|off\] - repeat the track \(toggle\) or the whole queue$/m, "$1 - toggle loop mode"],
  [/^(.*loop \(lp\)) \[queue\|off\] — повтор трека \(вкл\/выкл\) или всей очереди$/m, "$1 — повтор текущего трека вкл/выкл"],
];
// ... and the progress line of `np`.
const PROGRESS_LINE = /^\d+(:\d\d)+ [▬🔘]+ \d+(:\d\d)+$/u;
function asPython(text: string): string {
  let out = text.split("\n").filter((line) => !NEW_HELP_LINES.test(line) && !NEW_SETTING_LINES.test(line)).join("\n");
  for (const [re, was] of LOOP_HELP) out = out.replace(re, was);
  return out;
}

// ... and the numbers `queue` gives the tracks not loaded yet (bullets in Python): they are those lines
// that have a number but no "(in ...)".
const NUMBERED_WAITING = /^\d+\. (?!.*\((in|через) [^)]*\)$)/;
const withoutProgress = (text: string): string => text.split("\n").filter((line) => !PROGRESS_LINE.test(line))
  .map((line) => (text.startsWith("🎵 Queue") || text.startsWith("🎵 Очередь") ? line.replace(NUMBERED_WAITING, "• ") : line)).join("\n");

describe("parity with the Python bot", { skip: HAVE_PY ? false : "no Python environment for the old bot" }, () => {
  let pyDir = "";
  const dirs: string[] = [];
  before(() => {
    pyDir = pythonCheckout();
    dirs.push(pyDir);
  });
  after(() => {
    for (const d of dirs) rmSync(d, { recursive: true, force: true });
  });

  it("URLs, cache keys, metadata, translations, TOML, Spotify pages and the defaults text", () => {
    const script = readFileSync(join(HERE, "py", "pure.py"), "utf8");
    const out = py(pyDir, `sys.argv=['x', ${JSON.stringify(pyDir)}]\n${script}`, { urls: URLS, tracks: TRACKS, values: VALUES, spotify: SPOTIFY, pages: PAGES }) as Record<string, any>;

    const cache = new AudioQueue(join(pyDir, "audio-ts"));
    URLS.forEach((u, i) => {
      const n = AudioQueue.normalizeMediaUrl(u);
      assert.deepEqual([n, AudioQueue.looksLikeUrl(n), AudioQueue.isSingleVideoUrl(n)], out.urls[i], `url ${u}`);
      assert.equal(parse(cache.cachePath(n)).name, out.cache[i], `cache file name ${u}`);
      assert.equal(detectSource(u), out.source[i], `source ${u}`);
    });
    TRACKS.forEach((t, i) => assert.deepEqual([extractMetadata(t), displayTitle(t)], out.meta[i], t.title));
    const tr = new Translations(join(ROOT, "locales"));
    assert.deepEqual(tr.languages, out.languages);
    for (const [lang, keys] of Object.entries(out.texts as Record<string, Record<string, string[]>>)) {
      for (const [key, texts] of Object.entries(keys)) {
        // str(None)/str(True) never occur: every placeholder gets a string or a number
        const mine = VALUES.map((v) => tr.text(lang, key, v));
        assert.deepEqual(key === "help" ? mine.map(asPython) : mine, texts, `${lang} ${key}`);
      }
    }
    for (const [name, data] of Object.entries(out.toml)) {
      const path = name === "config.example.toml" ? join(pyDir, "config", name) : join(pyDir, "locales", name);
      assert.deepEqual(JSON.parse(JSON.stringify(parseToml(readFileSync(path, "utf8")))), data, name);
    }
    SPOTIFY.forEach((u, i) => assert.deepEqual([spotify.isSpotifyLink(u), spotify.parseSpotifyLink(u)], out.spotify[i], u));
    PAGES.forEach(([kind, html], i) => {
      let mine: unknown;
      try {
        const item = spotify.parseEntity(kind, html);
        mine = [item.kind, item.name, item.tracks.map((t) => [t.query, t.display])];
      } catch (e) {
        mine = (e as Error).message;
      }
      assert.deepEqual(mine, out.entities[i], `page ${i}`);
    });
    assert.equal(asPython(defaultsText()), out.defaults);
  });

  it("a session of chat commands: same messages, same scrobbler events, same files", async () => {
    const A = "!a:x", B = "!b:x", C = "!c:x";
    const m = (room: string, text: string): string[] => [room, `!m ${text}`];
    const steps: unknown[] = [
      ["member", A, "_@alice:x_DEV_m.call", "@alice:x", true], ["member", A, "_@musicbot:example.invalid_D_m.call", "@musicbot:example.invalid", true],
      ...["help", "h", "defaults", "config", "nonsense", "", "queue", "nowplaying", "history", "skip", "pause", "loop", "stop", "leave", "queues",
        "save", "save x", "load", "load x", "deletequeue", "deletequeue x", "renamequeue a", "renamequeue a b", "play", "search", "search nothing",
        "volume", "volume x", "volume 201", "volume 40", "fadein", "fadein x", "fadein 6000", "fadein 100", "normalize", "normalize on",
        "audio", "status", "remove", "remove x", "remove 1", "shuffle", "lang", "lang xx", "lang ru", "status", "queue", "lang default", "lang",
      ].map((c) => m(A, c)),
      ...["play one_600", "play two_600", "playnext three_600", "play two_600", "queue", "np", "status", "history", "remove 9", "remove 1",
        "queue", "pause", "pause", "resume", "resume", "loop", "status", "loop", "save mix", "save mix", "save --force mix", "save другой",
        "queues", "renamequeue mix other", "renamequeue other другой", "renamequeue nope x", "queues", "skip", "queue", "search cats", "play 2",
        "p 7_600", "play fail_600", "play https://example.invalid/list", "queue", "diag", "playnext https://example.invalid/list", "stop", "queue",
        "load other", "queue", "history",
      ].map((c) => m(A, c)),
      m(B, "join"), m(B, `join ${A}`), m(B, "leave"), m(B, "leave"), m(C, `join ${A}`), m(C, "np"), m(C, "leave"),
      ["member", A, "_@alice:x_DEV_m.call", "@alice:x", false],
      m(A, "join"), m(A, "leave"), m(A, "queue"), m(A, "stop"), m(A, "deletequeue другой"), m(A, "queues"),
    ];
    const toml = `[audio]\nsoundcloud_fallback = false\nstream_first_idle = false\n[worker]\ne2ee = "false"\nskip_cooldown_seconds = 0.0\n[bot]\nscrobbler_events = true\nhistory_limit = 3\n[playlist]\nmax_tracks_per_request = 12\n[ui]\nquiet_mode = false\nshow_progress_messages = true\ncover = "none"\nreaction_buttons = false\n`;

    // Python
    const pyRun = tmp("par-py"), tsRun = tmp("par-ts");
    dirs.push(pyRun, tsRun);
    for (const d of [pyRun, tsRun]) mkdirSync(join(d, "audio"), { recursive: true });
    writeFileSync(join(pyRun, "config.toml"), toml);
    const script = readFileSync(join(HERE, "py", "scenario.py"), "utf8");
    const theirs = py(pyDir, `sys.argv=['x', ${JSON.stringify(pyDir)}]\n${script}`, {
      steps, audio: join(pyRun, "audio"), queues: join(pyRun, "queues.json"), languages: "{root}/data/room_languages.json",
    }, { CONFIG_FILE: join(pyRun, "config.toml"), AUDIO_DIR: join(pyRun, "audio"), SAVED_QUEUES_FILE: join(pyRun, "queues.json") }) as any;

    // TypeScript
    const config = testConfig(tsRun, toml, { SAVED_QUEUES_FILE: join(tsRun, "queues.json") });
    const matrix = new FakeMatrix();
    const bot = new IntegratedBot(config, matrix, { dataDir: join(tsRun, "data") });
    bot.newWorker = () => new FakeWorker();
    const emitted: unknown[] = [];
    bot.queueEmit = (room, type, content) => void emitted.push([room, type, content]);
    bot.library.downloadAudio = async (query) => {
      const name = query.slice(query.lastIndexOf("/") + 1);
      if (name.startsWith("fail")) return [false, "nope"];
      const file = join(tsRun, "audio", `${name}.opus`);
      writeFileSync(file, "x");
      return [true, {
        file, title: `Artist ${name} - Song ${name} (Official Video)`, duration: Number(name.split("_").at(-1)),
        source_url: `https://example.invalid/${name}`, non_cacheable: false, artist: "", track: "", album: "", channel: "Chan",
      }];
    };
    bot.library.resolvePlaylistEntries = async (url) => url.endsWith("/list")
      ? [true, {
        is_playlist: true, title: "My list",
        entries: [...Array.from({ length: 14 }, (_, i) => `https://example.invalid/l${i + 1}_300`), "https://example.invalid/l1_300"],
        info: new Map([["https://example.invalid/l3_300", { title: "Third - Song", duration: 300 }]]),
      }]
      : [true, { is_playlist: false, title: null, entries: [] }];
    bot.library.search = async (query) => [true, query === "nothing" ? [] : [1, 2, 3].map((i) => (
      { url: `https://example.invalid/s${i}_100`, title: `Result ${i}`, duration: 100 * i, channel: i % 2 ? "C" : "" }))];
    bot.startLoops();
    const messages = (bot as unknown as { messages: { join(): Promise<void> } }).messages;
    const sent: string[][] = [];
    let seen = 0;
    for (const step of steps as any[]) {
      if (step[0] === "member") {
        const [, room, stateKey, userId, active] = step;
        matrix.roomHandler(room, {
          type: "org.matrix.msc3401.call.member", event_id: "$m", sender: userId, state_key: stateKey,
          content: active ? { application: "m.call" } : {},
        }, { history: false });
        continue;
      }
      await bot.handleCommand(step[0], step[1]);
      for (let i = 0; i < 5; i++) await sleep(10);
      await messages.join();
      for (const s of matrix.sent.slice(seen)) sent.push([s.roomId, String(s.content["body"])]);
      seen = matrix.sent.length;
      sent.push([step[0], `--- ${step[1]}`]);
    }

    // clock times move with the run; paths, tool versions and ids are per run
    const scrub = (text: string, dir: string): string => text.replaceAll(dir, "<dir>")
      .replace(/\b\d{1,2}(:\d\d){1,2}\b/g, "<time>").replace(/^Tool versions: .*$/m, "Tool versions: <v>")
      .replace(/^Startup checks: .*$/m, "Startup checks: <c>");
    const mine = sent.map(([r, t]) => [r, scrub(t!.startsWith("🎵 ") || t!.startsWith("⚙️ ") ? withoutProgress(asPython(t!)) : withoutProgress(t!), tsRun)]);
    const py_ = (theirs.sent as string[][]).map(([r, t]) => [r, scrub(t!, pyRun)]);
    // Python sends the "searching"/"downloading" progress notes from tasks of their own, so their place
    // among the other replies of one command is not fixed there
    const grouped = (list: (string | undefined)[][]): unknown[] => {
      const out: unknown[] = [];
      let group: string[] = [];
      for (const [r, t] of list) {
        if (t!.startsWith("--- ")) {
          out.push([t, group.sort()]);
          group = [];
        } else group.push(`${r} ${t}`);
      }
      return out;
    };
    const a = grouped(mine), b = grouped(py_);
    for (let i = 0; i < Math.max(a.length, b.length); i++) assert.deepEqual(a[i], b[i], `reply ${i}`);

    const events = (list: any[]): string[] => {
      const ids = new Map<string, number>();
      return list.map(([room, type, c]) => {
        if (!ids.has(c.play_id)) ids.set(c.play_id, ids.size);
        const copy = { ...c, play_id: ids.get(c.play_id) };
        for (const k of ["started_at", "finished_at"]) if (k in copy) copy[k] = typeof copy[k] === "number" && Number.isInteger(copy[k]) ? "<int>" : copy[k];
        if ("played_s" in copy) copy.played_s = Number.isInteger(copy.played_s) ? Math.round(copy.played_s / 5) : copy.played_s;
        return JSON.stringify([room, type, copy]); // key order and types included
      });
    };
    assert.deepEqual(events(emitted as any[]), events(theirs.emitted));
    assert.deepEqual(JSON.parse(readFileSync(join(tsRun, "queues.json"), "utf8")), theirs.queues);
    assert.equal(readFileSync(join(tsRun, "data", "room_languages.json"), "utf8"), theirs.languages);
    await bot.stop();
  });
});
