// The bot's messages that change later or carry buttons (reactions the bot puts under its own message):
// "now playing" with its cover, search results, queue pages and "added to queue". What a button does is
// the bot's (`pressButton`); here is which message has which buttons, and how they come and go.
import { CancelledError, Task, WorkQueue, settledWithin, sleep } from "./aio.ts";
import type { IntegratedBot } from "./bot.ts";
import { fetchCover, type Cover } from "./cover.ts";
import { errText, makeLogger } from "./log.ts";
import type { NowPlaying } from "./playback_state.ts";
import { displayTitle, type Track } from "./track_meta.ts";

const log = makeLogger("panels");

export const tunables = {
  coverWaitMs: 5000, // no picture by then: the message goes as text
  drainMs: 3000, // at shutdown, for marking the messages as played
};

export const PAUSE = "⏸️", SKIP = "⏭️", LOOP = "🔁", PREVIOUS = "◀️", NEXT = "▶️", REMOVE = "❌";
export const DIGITS = ["1️⃣", "2️⃣", "3️⃣", "4️⃣", "5️⃣"];
/** Clients add or leave out the emoji variation selector. */
export const plainEmoji = (key: string): string => key.replaceAll("\ufe0f", "");
// A second click in Element takes the reaction back: for these that is a press too.
const TOGGLES = new Set([PAUSE, LOOP, PREVIOUS, NEXT].map(plainEmoji));

const MAX_POSTS = 200;
const MAX_PRESSES = 500;

export interface Post {
  kind: "now" | "search" | "queue" | "added";
  roomId: string;
  buttons: string[];
  eventId: string | null;
  /** plain emoji -> the bot's reaction event */
  reactions: Map<string, string>;
  retired: boolean;
  /** now, added */
  track?: Track;
  /** search */
  urls?: string[];
  /** queue: the page shown, from 0 */
  page?: number;
}

interface Retiring extends NowPlaying {
  edited: boolean;
}

interface Job {
  what: string;
  /** dropped if this message is retired before the job's turn */
  post?: Post;
  run: () => Promise<void>;
  done?: () => void;
}

export class Panels {
  private readonly bot: IntegratedBot;
  /** the "now playing" message of each call room */
  private readonly live = new Map<string, Post>();
  /** messages whose buttons work, by event id */
  private readonly posts = new Map<string, Post>();
  private readonly presses = new Map<string, { eventId: string; key: string; sender: string }>();
  /** old "now playing" messages until they are marked as played */
  private readonly retiring = new Set<Retiring>();
  private readonly jobs = new WorkQueue<Job>();
  private worker: Task | null = null;
  private closed = false;

  constructor(bot: IntegratedBot) {
    this.bot = bot;
  }

  private get buttonsOn(): boolean {
    return this.bot.config.REACTION_BUTTONS;
  }

  /** Both options off: messages are sent and left alone, as before. */
  private get managed(): boolean {
    return this.buttonsOn || this.bot.config.COVER !== "none";
  }

  start(): void {
    this.worker ??= new Task((signal) => this.run(signal), "buttons");
  }

  // ── now playing ───────────────────────────────────────────────────────────

  /** A track of this call room is playing. The same track again (loop round, sync) keeps its message;
   *  `always` then still says the text. */
  announce(roomId: string, track: Track, text: string, always = false): void {
    if (this.closed) return;
    if (!this.managed) return this.bot.sendMessage(roomId, text);
    if (this.live.get(roomId)?.track === track) {
      if (always) this.bot.sendMessage(roomId, text);
      return;
    }
    this.retireNowPlaying(roomId);
    const post: Post = {
      kind: "now", roomId, track, buttons: this.buttonsOn ? [PAUSE, SKIP, LOOP] : [],
      eventId: null, reactions: new Map(), retired: false,
    };
    this.live.set(roomId, post);
    const size = this.bot.config.COVER;
    if (size !== "none" && track.thumbnail) this.bot.trackTask(this.publishWithCover(post, text, track.thumbnail, size));
    else this.publish(post, { msgtype: "m.text", body: text });
  }

  private async publishWithCover(post: Post, text: string, url: string, size: "large" | "small"): Promise<void> {
    const prepare = async (): Promise<Record<string, unknown>> => {
      const cover: Cover = await fetchCover(url, size, this.bot.config.PROXY, tunables.coverWaitMs);
      const source = await this.bot.matrix.uploadImage(post.roomId, cover.data, "image/jpeg");
      return {
        msgtype: "m.image", body: text, filename: "cover.jpg", ...source,
        info: { w: cover.width, h: cover.height, size: cover.data.length, mimetype: "image/jpeg" },
      };
    };
    const waiting = new AbortController();
    let content: Record<string, unknown> = { msgtype: "m.text", body: text };
    try {
      content = await Promise.race([
        prepare(),
        sleep(tunables.coverWaitMs, waiting.signal).then(() => { throw new Error("not ready in time"); }),
      ]);
    } catch (e) {
      log.info(`No cover for ${post.track?.title}: ${errText(e)}`);
    } finally {
      waiting.abort();
    }
    // Over before the picture was there: only say that it played.
    if (post.retired) return this.bot.sendMessage(post.roomId, this.playedText(post.roomId, displayTitle(post.track!)));
    this.publish(post, content);
  }

  /** The track of this room's "now playing" message is over (ended, skipped, stopped, left, failed):
   *  the message becomes "Played: ..." and the bot's buttons go. Everything about that is here. */
  retireNowPlaying(roomId: string): void {
    const post = this.live.get(roomId);
    if (!post) return;
    this.live.delete(roomId);
    post.retired = true;
    if (!post.eventId) return; // not out yet: `published` comes back here
    this.posts.delete(post.eventId);
    this.markPlayed({
      roomId, eventId: post.eventId, title: displayTitle(post.track!), reactions: [...post.reactions.values()],
    });
  }

  private playedText(roomId: string, title: string): string {
    return this.bot.t(roomId, "now_played", { title });
  }

  private markPlayed(message: NowPlaying): void {
    const entry: Retiring = { ...message, reactions: [...message.reactions], edited: false };
    this.retiring.add(entry);
    const finished = (): void => {
      if (entry.edited && !entry.reactions.length && this.retiring.delete(entry)) this.bot.stateChanged();
    };
    this.edit(entry.roomId, entry.eventId, this.playedText(entry.roomId, entry.title), () => {
      entry.edited = true;
      finished();
    });
    for (const id of message.reactions) {
      this.redact(entry.roomId, id, () => {
        entry.reactions.splice(entry.reactions.indexOf(id), 1);
        finished();
      });
    }
    this.bot.stateChanged();
  }

  /** What has to survive a crash: messages still to be marked as played. */
  persisted(): NowPlaying[] {
    const live = [...this.live.values()].filter((p) => p.eventId).map((p) => ({
      roomId: p.roomId, eventId: p.eventId!, title: displayTitle(p.track!), reactions: [...p.reactions.values()],
    }));
    return [...live, ...[...this.retiring].map(({ edited: _edited, ...m }) => ({ ...m, reactions: [...m.reactions] }))];
  }

  /** Messages a previous run left behind. */
  retireLeftovers(messages: NowPlaying[]): void {
    for (const m of messages) this.markPlayed(m);
  }

  // ── messages with buttons ─────────────────────────────────────────────────

  /** A search result, queue page or "added to queue" message. */
  send(roomId: string, text: string, post: Pick<Post, "kind" | "buttons" | "track" | "urls" | "page">, ttlSeconds = 0): void {
    if (!this.buttonsOn || !post.buttons.length) return this.bot.sendMessage(roomId, text);
    const full: Post = { ...post, roomId, eventId: null, reactions: new Map(), retired: false };
    this.publish(full, { msgtype: "m.text", body: text });
    if (ttlSeconds) setTimeout(() => this.remove(full), ttlSeconds * 1000).unref();
  }

  /** Change the text of one of the bot's messages. */
  edit(roomId: string, eventId: string, text: string, sent?: () => void): void {
    this.bot.sendContent(roomId, {
      msgtype: "m.text", body: `* ${text}`,
      "m.new_content": { msgtype: "m.text", body: text },
      "m.relates_to": { rel_type: "m.replace", event_id: eventId },
    }, sent);
  }

  /** Take the buttons away. */
  remove(post: Post): void {
    post.retired = true;
    if (post.eventId) this.posts.delete(post.eventId);
    for (const id of post.reactions.values()) this.redact(post.roomId, id);
    post.reactions.clear();
  }

  /** ❌ goes once its track no longer waits (started, cleared): it could not do anything any more. */
  sweepAdded(): void {
    for (const post of [...this.posts.values()]) {
      if (post.kind === "added" && !this.bot.isQueued(post.track!)) this.remove(post);
    }
  }

  private publish(post: Post, content: Record<string, unknown>): void {
    this.bot.sendContent(post.roomId, content, (eventId) => this.published(post, eventId));
  }

  private published(post: Post, eventId: string): void {
    post.eventId = eventId;
    if (post.retired) {
      if (post.kind === "now") this.markPlayed({ roomId: post.roomId, eventId, title: displayTitle(post.track!), reactions: [] });
      return;
    }
    if (!post.buttons.length || (post.kind === "added" && !this.bot.isQueued(post.track!))) return this.bot.stateChanged();
    this.posts.set(eventId, post);
    for (const [id, old] of this.posts) {
      if (this.posts.size <= MAX_POSTS) break;
      if (old.kind !== "now") this.posts.delete(id);
    }
    for (const emoji of post.buttons) {
      this.jobs.put({
        what: `button ${emoji}`,
        post,
        run: async () => {
          const id = await this.bot.matrix.react(post.roomId, eventId, emoji);
          // Retired while it was on its way.
          if (post.retired) return this.redact(post.roomId, id);
          post.reactions.set(plainEmoji(emoji), id);
          if (post.kind === "now") this.bot.stateChanged();
        },
      });
    }
    this.bot.stateChanged();
  }

  private redact(roomId: string, eventId: string, done?: () => void): void {
    this.jobs.put({ what: "removing a button", run: () => this.bot.matrix.redact(roomId, eventId), ...(done ? { done } : {}) });
  }

  /** Buttons go out after all texts, one at a time; a rate limit only holds up buttons. */
  private async run(signal: AbortSignal): Promise<void> {
    for (;;) {
      const job = await this.jobs.get(signal);
      try {
        for (let attempt = 1; ; attempt++) {
          await settledWithin(this.bot.messagesSent(), 10_000);
          if (job.post?.retired) break;
          try {
            await job.run();
            break;
          } catch (e) {
            const err = e as { statusCode?: number; retryAfterMs?: number; body?: { retry_after_ms?: number } };
            if (err.statusCode !== 429 || attempt >= 5) throw e;
            const wait = err.retryAfterMs ?? err.body?.retry_after_ms ?? 5000;
            log.warn(`${job.what} delayed by the homeserver (HTTP 429), retrying in ${Math.round(wait)} ms`);
            await sleep(wait, signal);
          }
        }
      } catch (e) {
        if (e instanceof CancelledError) throw e;
        log.warn(`${job.what} failed: ${errText(e)}`);
      } finally {
        job.done?.();
        this.jobs.done();
      }
    }
  }

  // ── presses ───────────────────────────────────────────────────────────────

  /** A reaction of somebody else. */
  onReaction(roomId: string, eventId: string, sender: string, relation: Record<string, unknown>): void {
    if (!this.buttonsOn || relation["rel_type"] !== "m.annotation") return;
    const post = this.posts.get(String(relation["event_id"]));
    if (!post || post.retired || post.roomId !== roomId || this.presses.has(eventId)) return;
    const key = plainEmoji(String(relation["key"] ?? ""));
    if (!post.buttons.some((b) => plainEmoji(b) === key)) return;
    this.presses.set(eventId, { eventId: post.eventId!, key, sender });
    if (this.presses.size > MAX_PRESSES) this.presses.delete(this.presses.keys().next().value!);
    this.bot.trackTask(this.bot.pressButton(post, key));
  }

  /** Somebody took a reaction back. */
  onRedaction(roomId: string, sender: string, redacted: string): void {
    const press = this.presses.get(redacted);
    if (!press || press.sender !== sender || !TOGGLES.has(press.key)) return;
    // Kept, so that a reaction delivered again isn't a new press.
    this.presses.set(redacted, { ...press, key: "" });
    const post = this.posts.get(press.eventId);
    if (post && !post.retired && post.roomId === roomId) this.bot.trackTask(this.bot.pressButton(post, press.key));
  }

  // ── shutdown ──────────────────────────────────────────────────────────────

  /** Mark the "now playing" messages as played; what doesn't get out is done at the next start. */
  async shutdown(): Promise<void> {
    this.closed = true;
    for (const roomId of [...this.live.keys()]) this.retireNowPlaying(roomId);
    if (this.worker) {
      const drained = this.bot.messagesSent().then(() => this.jobs.join());
      if (!(await settledWithin(drained, tunables.drainMs))) log.warn("Shutdown: not all messages could be marked as played");
      this.worker.cancel();
    }
  }
}
