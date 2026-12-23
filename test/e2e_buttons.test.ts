// Covers and reaction buttons against the throwaway Synapse, in an encrypted and a plain room: the real
// bot process (fake yt-dlp and call worker), a second client as the person pressing.
import assert from "node:assert/strict";
import { spawnSync } from "node:child_process";
import { mkdirSync, rmSync, writeFileSync } from "node:fs";
import { createServer, type Server } from "node:http";
import type { AddressInfo } from "node:net";
import { join } from "node:path";
import { after, before, describe, it } from "node:test";
import { jpegSize } from "../src/cover.ts";
import { saveCredentials, type RawEvent } from "../src/matrix.ts";
import { ROOT, botEnv, makeAudio, startBot, stopProc } from "./helpers/bot.ts";
import { HS, TestUser, api, register, sleep, storedEvents, tmp, uniq, waitFor, type Account, type Proc } from "./helpers/synapse.ts";

const dirs: string[] = [];
const mk = (p: string): string => { const d = tmp(p); dirs.push(d); return d; };
let bot: Account, alice: Account, aliceU: TestUser, server: Server, proc: Proc | null = null;

const from = (room: string, type: string): RawEvent[] => aliceU.events.filter((e) => e.sender === bot.userId && e.room_id === room && e.type === type);
const bodies = (room: string): string[] => from(room, "m.room.message").map((e) => String(e.content["body"]));
const relation = (e: RawEvent): { rel_type?: string; event_id?: string; key?: string } => (e.content["m.relates_to"] ?? {}) as never;
const reactionsOn = (room: string, id: string): RawEvent[] => from(room, "m.reaction").filter((e) => relation(e).event_id === id);
const redacted = (room: string, id: string): boolean =>
  from(room, "m.room.redaction").some((e) => (e["redacts"] ?? e.content["redacts"]) === id);

async function reply(room: string, after: number, re: RegExp): Promise<string> {
  return waitFor(`reply ${re}`, () => bodies(room).slice(after).find((x) => re.test(x)), 30000)
    .catch((e) => { throw new Error(`${String(e)}\ngot: ${bodies(room).slice(after).join(" | ")}\n${proc?.text().slice(-4000)}`); });
}

async function cmd(room: string, text: string, re: RegExp): Promise<string> {
  const n = bodies(room).length;
  await aliceU.text(room, text);
  return reply(room, n, re);
}

/** `play` and everything about its "now playing" picture message. */
async function playWithCover(room: string, song: string): Promise<{ message: RawEvent; buttons: RawEvent[] }> {
  await aliceU.text(room, `!m play ${song}`);
  const message = await waitFor("now playing with a cover",
    () => from(room, "m.room.message").find((e) => e.content["msgtype"] === "m.image" && String(e.content["body"]).includes(song.replace(" ", "-"))), 30000)
    .catch((e) => { throw new Error(`${String(e)}\ngot: ${JSON.stringify(from(room, "m.room.message").map((m) => [m.content["msgtype"], m.content["body"]]))}\n${proc?.text().slice(-3000)}`); });
  const buttons = await waitFor("three buttons", () => reactionsOn(room, message.event_id).length >= 3 && reactionsOn(room, message.event_id), 30000);
  return { message, buttons };
}

const press = (room: string, target: string, key: string, encrypted: boolean): Promise<string> => {
  const content = { "m.relates_to": { rel_type: "m.annotation", event_id: target, key } };
  return encrypted ? aliceU.client.sendEvent(room, "m.reaction", content) : aliceU.client.sendRawEvent(room, "m.reaction", content);
};

async function checkRoom(room: string, encrypted: boolean): Promise<void> {
  const { message, buttons } = await playWithCover(room, encrypted ? "secret song" : "plain song");
  const c = message.content as { filename: string; url?: string; file?: { url: string }; info: { w: number; h: number; size: number; mimetype: string } };
  assert.match(String(message.content["body"]), /Now playing: Test Artist - Song/);
  assert.equal(c.filename, "cover.jpg");
  let image: Buffer;
  if (encrypted) {
    assert.equal(c.url, undefined);
    image = await aliceU.client.crypto.decryptMedia(c.file as never);
  } else {
    assert.equal(c.file, undefined);
    image = (await aliceU.client.downloadContent(c.url!)).data;
  }
  assert.deepEqual(jpegSize(image), [640, 360]);
  assert.deepEqual(c.info, { w: 640, h: 360, size: image.length, mimetype: "image/jpeg" });
  assert.deepEqual(buttons.map((b) => relation(b).key), ["⏸️", "⏭️", "🔁"]);

  // ⏸ (encrypted or not), taken back to resume, then ⏭
  for (const sealed of encrypted ? [true, false] : [false]) {
    let n = bodies(room).length;
    const pause = await press(room, message.event_id, "⏸️", sealed);
    await reply(room, n, /Paused/);
    n = bodies(room).length;
    await aliceU.client.redactEvent(room, pause);
    await reply(room, n, /Resumed/);
  }
  await press(room, message.event_id, "⏭️", encrypted);
  const edit = await waitFor("the edit", () => from(room, "m.room.message").find((e) => relation(e).rel_type === "m.replace" && relation(e).event_id === message.event_id), 30000);
  assert.match(String((edit.content["m.new_content"] as { body: string }).body), /^Played: Test Artist - Song/);
  for (const b of buttons) await waitFor("button removed", () => redacted(room, b.event_id), 30000);
}

describe("covers and buttons end to end", () => {
  let dir: string, room: string;

  before(async () => {
    const png = spawnSync("ffmpeg", ["-hide_banner", "-loglevel", "error", "-f", "lavfi", "-i", "color=blue:s=1280x720", "-frames:v", "1", "-f", "image2pipe", "-c:v", "png", "pipe:1"]).stdout;
    server = createServer((_req, res) => res.end(png));
    await new Promise<void>((r) => server.listen(0, "127.0.0.1", r));
    bot = await register(uniq("musicbot"));
    alice = await register(uniq("alice"));
    aliceU = new TestUser(alice, mk("mb-alice"));
    await aliceU.start();
    dir = mk("mb-buttons");
    const dataDir = join(dir, "data");
    mkdirSync(dataDir, { recursive: true });
    saveCredentials(join(dataDir, "bot-sdk"), { user_id: bot.userId, device_id: bot.deviceId, access_token: bot.token, homeserver: HS });
    writeFileSync(join(dataDir, "credentials.json"), JSON.stringify({ homeserver: HS, user_id: bot.userId, owners: [alice.userId] }), { mode: 0o600 });
    proc = await startBot(botEnv(dir, dataDir, makeAudio(dir), {
      FAKE_THUMBNAIL: `http://127.0.0.1:${(server.address() as AddressInfo).port}/pic.png`,
      NODE_OPTIONS: `--import ${join(ROOT, "test", "helpers", "allow_loopback.mjs")}`,
    }));
    room = await aliceU.createEncryptedRoom([bot.userId]);
    await reply(room, 0, /./);
  });

  after(async () => {
    proc?.child.kill("SIGKILL");
    aliceU?.stop();
    server.closeAllConnections();
    server.close();
    await sleep(3500);
    for (const d of dirs) rmSync(d, { recursive: true, force: true });
  });

  it("encrypted room: encrypted picture, buttons, edit to `Played:`", async () => {
    await checkRoom(room, true);
    const stored = await storedEvents(alice.token, room);
    const types = new Set(stored.filter((e) => e.state_key === undefined).map((e) => e.type));
    // reactions (the emoji) and redactions are plain, as with Element; everything else is encrypted
    assert.deepEqual([...types].sort(), ["m.reaction", "m.room.encrypted", "m.room.redaction"]);
    assert.ok(!JSON.stringify(stored).includes("secret-song"));
    // Clients apply an edit only if the relation is readable outside the encrypted part.
    const outer = stored.filter((e) => e.type === "m.room.encrypted").map((e) => relation(e as unknown as RawEvent));
    assert.ok(outer.some((r) => r.rel_type === "m.replace" && r.event_id), "the edit has no m.relates_to in clear");
  });

  it("search results and `added to queue` take buttons too", async () => {
    await cmd(room, "!m play first", /Now playing/);
    await cmd(room, "!m play second", /Queued/);
    const queued = from(room, "m.room.message").findLast((e) => /Queued/.test(String(e.content["body"])))!;
    const remove = await waitFor("❌", () => reactionsOn(room, queued.event_id)[0], 30000);
    const n = bodies(room).length;
    await press(room, queued.event_id, "❌", false);
    await reply(room, n, /Removed from the queue: Test Artist - Song second/);
    await waitFor("❌ removed", () => redacted(room, remove.event_id), 30000);
    await cmd(room, "!m stop", /Stopped/);
    await cmd(room, "!m leave", /Left Element Call/);
  });

  it("plain room: plain picture and the same buttons", async () => {
    const plain = await aliceU.createPlainRoom([bot.userId]);
    await reply(plain, 0, /./);
    await cmd(plain, "!m join", /./);
    await checkRoom(plain, false);
    await cmd(plain, "!m leave", /Left Element Call/);
  });

  it("SIGTERM marks the playing message as played", async () => {
    const { message } = await playWithCover(room, "last song");
    assert.equal(await stopProc(proc!), 0, proc!.text().slice(-3000));
    proc = null;
    await waitFor("the edit", () => from(room, "m.room.message").find((e) => relation(e).rel_type === "m.replace" && relation(e).event_id === message.event_id), 30000);
    await api("POST", "/_matrix/client/v3/logout", bot.token, {});
  });
});
