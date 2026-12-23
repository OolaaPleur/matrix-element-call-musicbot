// What the commands do to a call's playback, without chat replies: the chat commands (and later the web page)
// call these and say the result their own way. Every action takes the call room, does its own locking,
// cooldown, generation checks (in RoomPlayer) and call limit, and returns data or a translation key.
// What belongs to a track ("now playing", "joined the call") is still said by its RoomPlayer.
import { basename } from "node:path";
import { AudioQueue, type Downloaded, type SearchResult } from "./audio_queue.ts";
import type { IntegratedBot, Priority } from "./bot.ts";
import { LOCAL, cleanText, folderLabel, isLocal, type Hit } from "./library.ts";
import { makeLogger } from "./log.ts";
import { isDict } from "./pycompat.ts";
import { now, waitingTrack, type RoomPlayer } from "./room_player.ts";
import type { SavedTrack } from "./saved_queues.ts";
import { SpotifyError, isSpotifyLink, resolveSpotify } from "./spotify.ts";
import { displayTitle, type Track } from "./track_meta.ts";

const log = makeLogger("actions");

export interface Failure {
  ok: false;
  key: string;
  values?: Record<string, unknown>;
  /** the room's player has already said this in the call room */
  said?: boolean;
}
export type ActionResult<T = null> = { ok: true; data: T } | Failure;

/** Something worth saying while an action is still busy ("loading playlist…"). */
export type Notice = (key: string, values?: Record<string, unknown>, priority?: Priority) => void;

export interface Queued {
  kind: "queued";
  track: Track;
  title: string;
  /** 1 = next */
  position: number;
  /** seconds until it starts, if every duration before it is known */
  eta: number | null;
  next: string | null;
  front: boolean;
}

export type Played =
  | { kind: "started" }
  | Queued
  | { kind: "folder"; name: string; count: number; skippedExisting: number; overLimit: number; limit: number; front: boolean }
  | { kind: "playlist"; name: string; count: number; skippedExisting: number; overLimit: number; limit: number; failures: number };

export interface SavedQueueInfo {
  name: string;
  tracks: SavedTrack[];
}

const ok = <T>(data: T): { ok: true; data: T } => ({ ok: true, data });
const done = ok(null);
const fail = (key: string, values: Record<string, unknown> = {}): Failure => ({ ok: false, key, values });

export function shuffle<T>(items: T[]): void {
  for (let i = items.length - 1; i > 0; i--) {
    const j = Math.floor(Math.random() * (i + 1));
    [items[i], items[j]] = [items[j] as T, items[i] as T];
  }
}

export class Actions {
  private readonly bot: IntegratedBot;

  constructor(bot: IntegratedBot) {
    this.bot = bot;
  }

  // ── the call ──────────────────────────────────────────────────────────────

  /** The player of this call, if the bot is in it; else the hint to join first. */
  private joined(callRoom: string, command: string): RoomPlayer | Failure {
    const player = this.bot.players.get(callRoom);
    if (player?.worker.running) return player;
    const prefix = this.bot.prefix;
    return fail("join_call_first_with", { prefix, command_name: `${prefix} ${command}` });
  }

  /** Join unless the call limit forbids it. */
  private async enter(player: RoomPlayer, o: { announceIfAlreadyJoined?: boolean } = {}): Promise<Failure | null> {
    let refusal: Record<string, unknown> | null = null;
    const joined = await this.bot.joinCall(player, { ...o, refused: (values) => { refusal = values; } });
    if (joined) return null;
    if (refusal) return fail("call_limit_reached", refusal);
    return { ...(player.joinError ?? fail("call_worker_missing")), said: true };
  }

  private async overLimit(player: RoomPlayer): Promise<Failure | null> {
    const values = await this.bot.callLimitRefusal(player);
    return values ? fail("call_limit_reached", values) : null;
  }

  async join(callRoom: string, o: { announceIfAlreadyJoined?: boolean } = {}): Promise<ActionResult> {
    const failure = await this.enter(this.bot.playerOf(callRoom), o);
    this.bot.stateChanged();
    return failure ?? done;
  }

  async leave(callRoom: string): Promise<ActionResult<{ returnCancelled: boolean }>> {
    const player = this.bot.players.get(callRoom);
    if (!player?.wantsCall) {
      // Left an empty call and would come back: a person's `leave` ends that.
      if (!player || !this.bot.awaiting(player)) return fail("not_currently_call");
      player.parked!.wait = false;
      this.bot.web.end(callRoom);
      this.bot.stateChanged();
      return ok({ returnCancelled: true });
    }
    await player.leave();
    this.bot.web.end(callRoom);
    this.bot.stateChanged();
    return ok({ returnCancelled: false });
  }

  // ── adding tracks ─────────────────────────────────────────────────────────

  async search(query: string, count: number): Promise<ActionResult<SearchResult[]>> {
    const [found, results] = await this.bot.library.search(query, count);
    if (!found) return fail("search_failed", { results });
    if (!results.length) return fail("no_results_found");
    return ok(results);
  }

  /** `input`: a link or words. `front`: play next instead of last. `single`: the URL of one track
   *  (no playlist check). */
  async play(callRoom: string, input: string, notice: Notice, o: { front?: boolean; single?: boolean } = {}): Promise<ActionResult<Played>> {
    const bot = this.bot, front = o.front ?? false;
    let args = input;
    const player = bot.playerOf(callRoom);
    // Before any download: it would be for nothing (joinCall checks again).
    const refused = await this.overLimit(player);
    if (refused) return refused;
    const result = await player.playRequestLock.run(async (): Promise<ActionResult<Played>> => {
      let playlist: { title: string | null; entries: string[]; info?: Map<string, Track> | undefined } | null = null;
      // What was typed as words may fall back to SoundCloud; a link is never replaced.
      const query = !o.single && !isSpotifyLink(args) && !AudioQueue.looksLikeUrl(AudioQueue.normalizeMediaUrl(args)) ? args : null;
      // Spotify audio is DRM-protected: read title/artists from Spotify,
      // then search YouTube like a plain text query.
      if (isSpotifyLink(args)) {
        let item;
        try {
          item = await resolveSpotify(args);
        } catch (e) {
          if (!(e instanceof SpotifyError)) throw e;
          return fail("spotify_error", { exc: e.message });
        }
        if (item.kind === "track") {
          const track = item.tracks[0]!;
          notice("spotify_searching_youtube", { display: track.display }, "noisy");
          args = track.query;
        } else {
          playlist = { title: item.name, entries: item.tracks.map((x) => x.query) };
        }
      } else if (!o.single && AudioQueue.looksLikeUrl(args) && !AudioQueue.isSingleVideoUrl(AudioQueue.normalizeMediaUrl(args))) {
        // A plain video link can't be a playlist: skip the yt-dlp probe.
        const [found, resolved] = await bot.library.resolvePlaylistEntries(args);
        if (found && resolved.is_playlist) playlist = resolved;
      }

      if (playlist && front) return fail("playnext_takes_single_track", { prefix: bot.prefix });
      if (!playlist) {
        const streamed = await player.tryStreamFirstIdlePlay(args);
        if (streamed === "duplicate") return fail("track_already_playing_queued", { prefix: bot.prefix });
        if (streamed) return ok({ kind: "started" });
      }
      const failure = await this.enter(player);
      if (failure) return failure;
      if (playlist) return this.playPlaylist(player, playlist, notice);

      if (bot.config.SHOW_PROGRESS_MESSAGES) {
        if (!AudioQueue.looksLikeUrl(args)) notice("searching", { args }, "noisy");
        notice("downloading", {}, "noisy");
      }
      let [found, download] = await bot.library.downloadAudio(args);
      // An error, not "no results": SoundCloud gets one try.
      if (!found && query !== null && bot.config.SOUNDCLOUD_FALLBACK && download !== "No results found") {
        const [there, track] = await bot.library.findSoundcloud(query);
        if (there) {
          const [again, fromSoundcloud] = await bot.library.downloadAudio(track.url);
          if (again) {
            log.warn(`YouTube failed for ${JSON.stringify(query)}, using SoundCloud: ${String(download).split("\n").at(-1)}`);
            notice("soundcloud_fallback", { title: track.title });
            [found, download] = [true, fromSoundcloud];
          }
        }
      }
      if (!found) return this.downloadFailed(download as string);
      return this.enqueue(player, download as Downloaded, front);
    });
    bot.stateChanged();
    return result;
  }

  /** The first SoundCloud hit for `query` that can be played in full. */
  async soundcloud(callRoom: string, query: string, notice: Notice): Promise<ActionResult<Played>> {
    const [found, hit] = await this.bot.library.findSoundcloud(query);
    if (!found) return hit === "No results found" ? fail("no_results_found") : fail("search_failed", { results: hit });
    return this.play(callRoom, hit.url, notice, { single: true });
  }

  /** A radio stream: queued like a track, never downloaded. */
  async radio(callRoom: string, url: string): Promise<ActionResult<Played>> {
    const player = this.bot.playerOf(callRoom);
    const refused = await this.overLimit(player);
    if (refused) return refused;
    const result = await player.playRequestLock.run(async (): Promise<ActionResult<Played>> => {
      const [found, source] = await this.bot.library.radioSource(url);
      if (!found) return this.downloadFailed(source);
      return (await this.enter(player)) ?? this.enqueue(player, source, false);
    });
    this.bot.stateChanged();
    return result;
  }

  /** A track or a folder of the music folder; `front`: play it next instead of last. */
  async addLocal(callRoom: string, hit: Hit, o: { front?: boolean; shuffle?: boolean } = {}): Promise<ActionResult<Played>> {
    const bot = this.bot, front = o.front ?? false;
    const player = bot.playerOf(callRoom);
    const refused = await this.overLimit(player);
    if (refused) return refused;
    const result = await player.playRequestLock.run(async (): Promise<ActionResult<Played>> => {
      // The top of the music folder has no name of its own.
      const shown = folderLabel(hit.path, bot.t(callRoom, "uploads_folder"));
      const name = cleanText(shown.slice(shown.lastIndexOf("/") + 1)) || basename(bot.config.MUSIC_DIR);
      const all = hit.kind === "folder" ? bot.music.folderTracks(hit.path).map((t) => t.path) : [hit.path];
      const fresh = all.filter((p) => !player.tracks.hasSource(LOCAL + p));
      if (hit.kind === "folder" && all.length && !fresh.length) return fail("all_tracks_from_are", { playlist_name: name });
      const max = bot.config.PLAYLIST_MAX_TRACKS_PER_REQUEST;
      const sources: Downloaded[] = [];
      // Shuffled before the limit: a big folder gives a different pick each time.
      if (o.shuffle) shuffle(fresh);
      for (const path of hit.kind === "folder" ? fresh.slice(0, max) : all) {
        const [there, source] = await bot.music.source(LOCAL + path);
        if (there) sources.push(source);
      }
      if (!sources.length) return fail("local_file_gone", { title: name });
      const failure = await this.enter(player);
      if (failure) return failure;
      if (hit.kind === "track") return this.enqueue(player, sources[0]!, front);

      let idle = false;
      await player.playbackLock.run(async () => {
        idle = player.tracks.current === null && player.worker.state !== "playing";
        const before = player.tracks.queue.length;
        for (const source of sources) player.addDownloaded(source);
        if (front) player.tracks.queue.unshift(...player.tracks.queue.splice(before));
        // The one whose turn it is may still be loading: then these wait behind it.
        idle = idle && !player.tracks.queue[0]!.unloaded;
        if (idle) await player.advanceQueue({ forceNext: true });
      });
      return ok({
        kind: "folder", name, count: sources.length, skippedExisting: all.length - fresh.length,
        overLimit: Math.max(0, fresh.length - max), limit: max, front: front && !idle,
      });
    });
    bot.stateChanged();
    return result;
  }

  private downloadFailed(result: string): Failure {
    const radio = /^radio:(\w+)$/.exec(result)?.[1];
    return radio ? fail(`radio_${radio}`) : fail("download_failed", { result });
  }

  /** Queue a track that is ready; idle: start it. */
  private async enqueue(player: RoomPlayer, result: Downloaded, front: boolean): Promise<ActionResult<Played>> {
    if (result.source_url && player.tracks.hasSource(result.source_url)) {
      return fail("track_already_playing_queued", { prefix: this.bot.prefix });
    }

    const queued = await player.playbackLock.run((): Queued | null => {
      const hadCurrent = player.tracks.current !== null || player.worker.state === "playing";
      player.addDownloaded(result);
      const queue = player.tracks.queue;
      if (front) queue.unshift(queue.pop() as Track);
      // Nothing plays: start, unless the one whose turn it is is still being loaded.
      if (!hadCurrent && !queue[0]!.unloaded) return null;
      const added = queue[front ? 0 : queue.length - 1] as Track;
      const position = front ? 1 : queue.length;

      const remaining = player.currentTrackRemainingSeconds();
      let known = remaining !== null, eta = remaining ?? 0;
      // Sum the durations of the tracks ahead of the newly queued one.
      for (const item of queue.slice(0, position - 1)) {
        if (known && item.duration !== null && item.duration !== undefined) eta += item.duration;
        else known = false;
      }
      return {
        kind: "queued", track: added, title: displayTitle(added) || result.title, position, eta: known ? eta : null,
        next: player.nextTrackTitle(), front,
      };
    });
    if (queued !== null) return ok(queued);
    await player.playbackLock.run(() => player.advanceQueue({ forceNext: true }));
    return ok({ kind: "started" });
  }

  private async playPlaylist(
    player: RoomPlayer, playlist: { title: string | null; entries: string[]; info?: Map<string, Track> | undefined }, notice: Notice,
  ): Promise<ActionResult<Played>> {
    if (!playlist.entries.length) return fail("could_not_find_playable");
    const name = playlist.title || "playlist";

    let unique = [...new Set(playlist.entries.filter((s) => typeof s === "string" && s))];
    const max = this.bot.config.PLAYLIST_MAX_TRACKS_PER_REQUEST;
    const overLimit = Math.max(0, unique.length - max);
    unique = unique.slice(0, max);

    const sources = unique.filter((s) => !player.tracks.hasSource(s));
    const skippedExisting = unique.length - sources.length;
    if (!sources.length) return fail("all_tracks_from_are", { playlist_name: name });

    notice("loading_playlist", { playlist_name: name });
    const [first, firstIndex, failures] = await player.downloadFirstAvailableSource(sources);
    if (!first) return fail("could_not_load_any", { name });

    // All of them at the end, in one go: what is added later comes after the whole playlist.
    const remaining = sources.filter((_s, i) => i !== firstIndex);
    await player.playbackLock.run(async () => {
      const hadCurrent = player.tracks.current !== null || player.worker.state === "playing";
      player.addDownloaded(first);
      const batch = { name, label: "playlist", dedupe: true };
      for (const source of remaining) player.tracks.queue.push(waitingTrack(source, playlist.info?.get(source), batch));
      if (!hadCurrent && !player.tracks.queue[0]!.unloaded) await player.advanceQueue({ forceNext: true });
    });
    player.ensureLoader();
    return ok({ kind: "playlist", name, count: 1 + remaining.length, skippedExisting, overLimit, limit: max, failures });
  }

  // ── the queue ─────────────────────────────────────────────────────────────

  /** Remove an upcoming track: by its number as `queue` shows it, or that very track. */
  async remove(callRoom: string, which: number | Track): Promise<ActionResult<Track>> {
    const player = this.bot.playerOf(callRoom);
    const removed = await player.playbackLock.run(() => {
      const index = typeof which === "number" ? which - 1 : player.tracks.queue.indexOf(which);
      if (!(index >= 0 && index < player.tracks.queue.length)) return null;
      const [track] = player.tracks.queue.splice(index, 1);
      this.bot.library.maybeDeleteTrackFile(track, "after_playback");
      return track as Track;
    });
    this.bot.stateChanged();
    return removed ? ok(removed) : fail("no_track_at_position", { position: typeof which === "number" ? which : 0 });
  }

  /** Move an upcoming track; numbers as `queue` shows them. */
  async move(callRoom: string, from: number, to: number): Promise<ActionResult<{ track: Track; position: number }>> {
    const player = this.bot.playerOf(callRoom);
    const moved = await player.playbackLock.run(() => {
      const queue = player.tracks.queue;
      if (![from, to].every((n) => n >= 1 && n <= queue.length)) return null;
      const [track] = queue.splice(from - 1, 1);
      queue.splice(to - 1, 0, track as Track);
      return track as Track;
    });
    this.bot.stateChanged();
    return moved ? ok({ track: moved, position: to }) : fail("usage_move", { prefix: this.bot.prefix });
  }

  /** Put an upcoming track before another one (null: at the end): those very tracks, wherever they are
   *  by now. */
  async moveBefore(callRoom: string, track: Track, before: Track | null): Promise<ActionResult> {
    const player = this.bot.playerOf(callRoom);
    const moved = await player.playbackLock.run(() => {
      const queue = player.tracks.queue;
      const from = queue.indexOf(track);
      if (from < 0 || (before && !queue.includes(before))) return false;
      if (before !== track) {
        queue.splice(from, 1);
        queue.splice(before ? queue.indexOf(before) : queue.length, 0, track);
      }
      return true;
    });
    player.ensureLoader();
    this.bot.stateChanged();
    return moved ? done : fail("no_track_at_position", { position: 0 });
  }

  /** Play an upcoming track (its number as `queue` shows it, or that very track) now; the others stay,
   *  in order. */
  async jump(callRoom: string, which: number | Track): Promise<ActionResult> {
    const player = this.joined(callRoom, "jump");
    if ("ok" in player) return player;
    const target = typeof which === "number" ? player.tracks.queue[which - 1] : which;
    const position = typeof which === "number" ? which : 0;
    if (!target) return fail("no_track_at_position", { position });
    // Not loaded yet: the current track plays on until it is, and stays if it can't be.
    if (target.unloaded) {
      const [loaded, why] = await player.loadNow(target);
      if (!loaded) return this.downloadFailed(why);
    }
    const found = await player.playbackLock.run(() => player.jump(player.tracks.queue.indexOf(target) + 1));
    this.bot.stateChanged();
    return found ? done : fail("no_track_at_position", { position });
  }

  /** Play the track that played before the current one. */
  async prev(callRoom: string): Promise<ActionResult> {
    const player = this.joined(callRoom, "prev");
    if ("ok" in player) return player;
    const found = await player.playbackLock.run(() => player.previous());
    this.bot.stateChanged();
    return found ? done : fail("nothing_before");
  }

  /** Returns how many tracks are upcoming. */
  async shuffle(callRoom: string): Promise<ActionResult<{ count: number }>> {
    const player = this.bot.playerOf(callRoom);
    const total = await player.playbackLock.run(() => {
      shuffle(player.tracks.queue);
      return player.tracks.queue.length;
    });
    player.ensureLoader();
    this.bot.stateChanged();
    return total < 2 ? fail("nothing_shuffle_fewer_than") : ok({ count: total });
  }

  async clear(callRoom: string): Promise<ActionResult<{ count: number }>> {
    const player = this.bot.playerOf(callRoom);
    // Empties the queue: one at a time with `play`.
    const count = await player.playRequestLock.run(() => player.playbackLock.run(() => player.clearUpcoming()));
    this.bot.stateChanged();
    return ok({ count });
  }

  // ── playback ──────────────────────────────────────────────────────────────

  /** `only`: skip if that track is still the current one (two people pressing at once skip one track). */
  async skip(callRoom: string, notice: Notice, only?: Track): Promise<ActionResult> {
    const player = this.joined(callRoom, "skip");
    if ("ok" in player) return player;
    const at = now();
    if (at - player.lastSkipAt < this.bot.config.SKIP_COOLDOWN_SECONDS) return fail("skip_already_progress");
    let empty = false, stillLoading = false, gone = false;
    await player.playbackLock.run(async () => {
      if (only && player.tracks.current !== only) {
        gone = true;
        return;
      }
      // Nothing plays and the next one is still loading: there is nothing to skip.
      if (!player.tracks.current && (!player.tracks.queue.length || player.tracks.queue[0]!.unloaded)) {
        empty = true;
        stillLoading = player.backgroundLoadAlive();
      } else {
        player.lastSkipAt = at;
        notice("skipping", {}, "noisy");
        await player.skip();
      }
    });
    this.bot.stateChanged();
    if (gone) return fail("no_track_at_position", { position: 0 });
    // Skipped again while the next playlist track is still loading.
    return empty ? fail(stillLoading ? "loading_next_track" : "queue_empty") : done;
  }

  /** `pause` toggles, `resume` only resumes. The answer is what happened. */
  async pauseResume(callRoom: string, command: "pause" | "resume"): Promise<ActionResult<{ key: string; values: Record<string, unknown> }>> {
    const player = this.joined(callRoom, command);
    if ("ok" in player) return player;
    const answer = (key: string, values: Record<string, unknown> = {}) => ok({ key, values });
    const result = await player.playbackLock.run(async (): Promise<ActionResult<{ key: string; values: Record<string, unknown> }>> => {
      // The paused track ended another way (leave, failed track): drop the stale pause
      if (player.pausedAt !== null && (!player.tracks.current || player.currentTrackStartedAt === null)) {
        player.pausedAt = null;
        player.pausedWall = null;
      }
      const paused = player.pausedAt !== null;
      if (command === "pause" && !paused) {
        if (!player.tracks.current || player.currentTrackStartedAt === null) return fail("nothing_playing");
        await player.pause();
        return answer("paused", { prefix: this.bot.prefix });
      }
      // `pause` toggles, but after an automatic pause it means "stay paused".
      if (command === "pause" && player.autoPaused) {
        player.autoPaused = false;
        return answer("paused", { prefix: this.bot.prefix });
      }
      if (!paused) return fail("not_paused");
      await player.resume();
      return answer("resumed");
    });
    this.bot.stateChanged();
    return result;
  }

  async seek(callRoom: string, target: { seconds: number; relative: boolean }): Promise<ActionResult<{ position: number }>> {
    const player = this.joined(callRoom, "seek");
    if ("ok" in player) return player;
    const result = await player.playbackLock.run(async (): Promise<ActionResult<{ position: number }>> => {
      const current = player.tracks.current;
      if (!current || player.currentTrackStartedAt === null) return fail("nothing_playing");
      if (current.radio) return fail("seek_radio");
      const to = Math.max(0, target.relative ? Math.round(player.position()) + target.seconds : target.seconds);
      if (current.duration !== null && current.duration !== undefined && to >= current.duration) {
        return { ok: false, key: "seek_past_end", values: { duration: current.duration } };
      }
      await player.seek(to);
      return ok({ position: to });
    });
    this.bot.stateChanged();
    return result;
  }

  /** `mode`: "queue", "off", anything else toggles the track loop. */
  async loop(callRoom: string, mode: string): Promise<ActionResult<{ key: "loop_on" | "loop_off" | "loop_queue_on" }>> {
    const player = this.joined(callRoom, "loop");
    if ("ok" in player) return player;
    const wasTrackLoop = player.tracks.loopMode;
    let key: "loop_on" | "loop_off" | "loop_queue_on" = "loop_off";
    if (mode === "queue") {
      player.tracks.loopMode = false;
      player.tracks.loopQueue = true;
      key = "loop_queue_on";
    } else if (mode === "off") {
      player.tracks.loopMode = false;
      player.tracks.loopQueue = false;
    } else if (player.tracks.toggleLoop()) {
      player.cancelAutoAdvance();
      key = "loop_on";
    }
    // The timer that track looping had switched off.
    if (key !== "loop_on" && wasTrackLoop) player.armRemaining();
    this.bot.stateChanged();
    return ok({ key });
  }

  async stop(callRoom: string): Promise<ActionResult> {
    const away = this.bot.players.get(callRoom);
    const player = away?.parked && !away.wantsCall ? away : this.joined(callRoom, "stop");
    if ("ok" in player) return player;
    await player.stop();
    // It was waiting outside: with nothing to come back for, that is being sent away.
    if (!player.wantsCall) this.bot.web.end(callRoom);
    this.bot.stateChanged();
    return done;
  }

  async volume(callRoom: string, percent: number): Promise<ActionResult<{ percent: number; live: boolean }>> {
    if (percent < 0 || percent > 200) return fail("volume_must_between");
    const player = this.bot.playerOf(callRoom);
    await player.setAudio({ volumePercent: percent });
    this.bot.stateChanged();
    return ok({ percent: player.volumePercent, live: player.worker.running });
  }

  // ── saved queues ──────────────────────────────────────────────────────────

  savedQueues(callRoom: string): ActionResult<SavedQueueInfo[]> {
    const store = this.bot.savedQueues;
    return ok(store.listNames(callRoom).map((name) => ({ name, tracks: store.loadQueue(callRoom, name) ?? [] })));
  }

  /** Saved under `room`: the room the command came from. */
  save(callRoom: string, room: string, name: string, force: boolean): ActionResult<{ count: number; skipped: number }> {
    const player = this.bot.playerOf(callRoom);
    if (this.bot.savedQueues.hasQueue(room, name) && !force) return fail("saved_queue_already_exists", { name, prefix: this.bot.prefix });
    const snapshot: SavedTrack[] = [];
    let skipped = 0;
    for (const item of player.tracks.tracks()) {
      if (item.source_url) {
        snapshot.push({
          source_url: item.source_url, title: item.title ?? null, duration: item.duration ?? null,
          ...(item.radio ? { radio: item.radio } : {}),
        });
      }
      else skipped++;
    }
    if (!snapshot.length) return fail("nothing_saveable_queue_right");
    this.bot.savedQueues.saveQueue(room, name, snapshot);
    return ok({ count: snapshot.length, skipped });
  }

  deleteQueue(room: string, name: string): ActionResult {
    return this.bot.savedQueues.deleteQueue(room, name) ? done : fail("saved_queue_not_found", { name });
  }

  /** Replace the call's queue with the one saved in `room` as `name`. */
  async load(callRoom: string, room: string, name: string, notice: Notice): Promise<ActionResult<{ remaining: number; failures: number }>> {
    const player = this.bot.playerOf(callRoom);
    // Replaces the queue: one at a time with `play`.
    const result = await player.playRequestLock.run(async (): Promise<ActionResult<{ remaining: number; failures: number }>> => {
      const tracks = this.bot.savedQueues.loadQueue(room, name);
      if (tracks === null) return fail("saved_queue_not_found", { name });
      if (!tracks.length) return fail("saved_queue_empty", { name });

      const failure = await this.enter(player);
      if (failure) return failure;
      player.cancelBackgroundLoad();
      notice("loading_saved_queue", { name });

      const sources: string[] = [];
      const radio = new Map<string, Track>();
      let failures = 0;
      for (const track of tracks) {
        const url = isDict(track) ? track.source_url : null;
        if (url) sources.push(url);
        else failures++;
        if (url && track.radio) radio.set(url, { title: track.title, source_url: url, radio: track.radio });
        // Files of the music folder: their titles for `queue` while they wait.
        else if (url && isLocal(url)) radio.set(url, { title: track.title, duration: track.duration ?? null, source_url: url });
      }
      const [first, firstIndex, downloadFailures] = await player.downloadFirstAvailableSource(sources, radio);
      failures += downloadFailures;
      if (!first) return fail("could_not_load_any", { name });
      const remaining = sources.filter((_s, i) => i !== firstIndex);

      await player.playbackLock.run(async () => {
        // The track being replaced was stopped, not played to the end.
        player.emitTrackFinished("stopped");
        const prior = player.tracks.tracks();
        if (player.tracks.current) this.bot.remember(player.roomId, player.tracks.current);
        player.cancelAutoAdvance();
        player.cancelPlaybackWait();
        await player.worker.stopPlayback(true);
        player.tracks.clearQueue();
        player.tracks.current = null;
        for (const track of prior) this.bot.library.maybeDeleteTrackFile(track, "after_playback");
        player.addDownloaded(first);
        const batch = { name, label: "saved queue", dedupe: false };
        const titles = new Map(tracks.filter(isDict).map((t) => [t.source_url, typeof t.title === "string" ? t.title : ""]));
        for (const source of remaining) {
          const title = titles.get(source);
          player.tracks.queue.push({ ...waitingTrack(source, radio.get(source), batch), ...(title ? { shown: title } : {}) });
        }
        await player.advanceQueue({ forceNext: true });
      });
      player.ensureLoader();
      return ok({ remaining: remaining.length, failures });
    });
    this.bot.stateChanged();
    return result;
  }
}
