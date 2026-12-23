# CLAUDE.md

This file provides guidance to Claude Code (claude.ai/code) when working with code in this repository.

## What This Is

A Matrix music bot with Discord-style chat commands (`!m play`, `!m skip`, `!m queue`, etc.) that joins Element Call and streams audio directly into the call via LiveKit. Two processes, both Node: the bot (TypeScript, `src/`, `@vector-im/matrix-bot-sdk`) and the call worker subprocess (`call_worker/`, plain JavaScript, `matrix-js-sdk`). Version 2 is a port of the Python (matrix-nio) bot; the Python code is in git history up to 0b18e10.

**Command prefix**: default `!m`, configurable via `bot.command_prefix` in `config.toml`. Format is `<prefix> <command> [args]` (e.g. `!m play some song`). The prefix was made configurable so the scrobbler bot's `!fm` commands are ignored cleanly.

## Running

```bash
npm ci
npm rebuild @matrix-org/matrix-sdk-crypto-nodejs --ignore-scripts=false   # when npm has ignore-scripts=true
bun install --cwd call_worker --frozen-lockfile
python3 call_worker/patches/apply-pr768.py   # rtc-node fix for call audio E2EE, see below
cp config/config.example.toml config/config.toml   # optional; the bot reads CONFIG_FILE, else ./config.toml, else config/config.toml
node src/setup.ts   # bot login -> data/bot-sdk/, cross-signing keys, worker device
node src/main.ts
```

Docker: `docker compose run --rm -it musicbot node src/setup.ts`, then `docker compose up -d --build`. The image is `node:24-bookworm-slim` with ffmpeg, yt-dlp (pip venv), `npm ci`, the worker's `bun install` + patch; uid 10001, volumes `musicbot_data` / `musicbot_cache` / `musicbot_logs`.

Requirements: Node.js 24+, ffmpeg, yt-dlp. No build step: TypeScript is run directly (`erasableSyntaxOnly`: no enums or constructor parameter properties; imports end in `.ts`). `npm run typecheck`.

Exit codes: 0 clean stop; **78** = not set up / bad config / access token rejected (the unit has `RestartPreventExitStatus=78`); 1 = crash.

**yt-dlp JS runtime**: yt-dlp 2026.03+ requires a JavaScript runtime for YouTube format extraction. Node.js is already installed, so `~/.config/yt-dlp/config` contains `--js-runtimes node` to wire this up system-wide.

## Tests

`npm test` runs everything, one file at a time (`--test-concurrency=1`: the setup refuses to run while this checkout's bot runs). It needs:
- ffmpeg;
- the throwaway Synapse for `e2e` and `migration`: `podman start navi-ts-synapse` (127.0.0.1:18008, registration shared secret in `test/helpers/synapse.ts`), stop it afterwards;
- a Python environment with the old bot's dependencies for `parity` and `migration` (`PY_BIN`, default `../musicbot-pyvenv/bin/python`; the old code is taken from git, `PY_REF` = 0b18e10). Without it they skip.

`npm run test:unit` (what CI runs) needs none of these: unit, SDK boundary, call worker host, worker host with the bot, multi-room, commands, come-back, the worker's `play` (real `join_call.js` with stubbed LiveKit, real ffmpeg), radio, yt-dlp update, panels, waiting tracks, music folder, web player. `test/e2e_buttons.test.ts` (covers and buttons) needs the Synapse like `e2e`. Tests use a fake call worker (`test/fakeproj/`) and a fake yt-dlp (`test/fakebin/`): never a real homeserver, LiveKit, YouTube, SoundCloud, GitHub or Spotify. Loopback is let through the address check only by code (`netguard.tunables`; `test/helpers/allow_loopback.mjs` preloads it into a bot process).

## Architecture

### Bot (`src/bot.ts` — `IntegratedBot`; wiring and exit codes in `src/main.ts`)
- **Matrix only through `src/matrix.ts`** (`MatrixPort`, `RawEvent`): the single file that imports the SDK or its crypto package, so the SDK can be swapped; `test/boundary.test.ts` enforces it. It has its own sync loop (the stock one stores the sync token before processing and retries forever on 401), treats a fresh device's first sync as history, encrypts per room as needed, retries 429/502-504 (the SDK doesn't), and sends reactions unencrypted
- **asyncio → Node** (`src/aio.ts`): `Task` (AbortController; `cancel()`), `Mutex`, `AsyncQueue`, `sleep(ms, signal)`, `withTimeout`. Cancellation is cooperative: every wait that may be cancelled must take the signal; code between awaits can't be interrupted
- `src/pycompat.ts` keeps Python's behaviour where files or output depend on it (URL parsing and therefore cache file names, round-half-even, JSON escaping)
- Listens for messages starting with the configured prefix (`!m` by default) and dispatches to handlers in `command()`; command keys are bare words (`"play"`, `"skip"`, etc.) and aliases map short forms (`"p"` → `"play"`)
- What a command does to a call lives in `src/actions.ts` (`bot.actions`): each action takes the call room, does its locking, cooldown and call limit, sends no reply and returns data or a translation key + values; the `case` in `bot.command()` turns that into the chat message (the web page calls the same actions). What belongs to a track ("now playing", join messages) is still said by its `RoomPlayer`
- Each command runs in its own task (`runCommand`): a long `play` download doesn't hold up syncing (so `skip`/`stop` get through), and an exception replies "❌ Command failed". `play`, `load` and `clear` are serialized per room by `RoomPlayer.playRequestLock`; queue changes take its `playbackLock`
- Start-up order: `matrix.prepare()` (crypto, device keys), cross-signing, then the first sync (`bot.start(beforeSync)`)
- Volume is logarithmic since 2026-11-25 (`volumePercentToGain` in `join_call.js`: gain = (p/100)² up to 100%, linear above, 200% = +6 dB); live `volume_percent` raised 80 → 90 to sound the same.
- Call audio: `[worker] stereo` (2 channels, ffmpeg `-ac 2`) and `audio_bitrate_kbps` (Opus `maxBitrate` via `TrackPublishOptions({audioEncoding})`; 0 = LiveKit default); DTX is always off (it thins out quiet passages). Defaults since 2026-11-25: stereo, 128 kbps (were mono and LiveKit's default).
- Chat messages are translated (2026-11-25): `src/i18n.ts` + `locales/en.toml` (complete reference) / `locales/ru.toml`; custom or overriding files in `locales/custom/<code>.toml` (ships `en.toml`/`ru.toml` with every key commented out, for editing in place; regenerate them by commenting out `locales/*.toml` when keys are added). Not in `data/`: that would need a `.gitignore` exception next to secrets. Code calls `this.t(roomId, key, values)`; language = `data/room_languages.json` (set by `lang <code>|default`) or `[bot] language`. Plural tables `{one, few, many|other}` keyed by `count`; broken/missing translations fall back to English with a warning. `config`/`defaults`/`diag` stay English (technical). Durations are clock format (`3:05`). Keep the leading ❌/⚠️ in translations: `sendMessage` derives urgency from it.
- Commands added 2026-11-25: `search` (top 5, one flat yt-dlp run; `play <n>`/`playnext <n>` pick one for 5 min, per room), `playnext` (single track to the queue front), `remove <n>`.
- One `RoomPlayer` per call room (`src/room_player.ts`, since 2026-12-11, branch `multi-room`): its `TrackQueue` (current track + deque of upcoming tracks), timers, watcher, pause state, playback generation, scrobbler play (`activePlay`), audio settings and its `RoomCallHandle` (this room's call in the shared worker process). `IntegratedBot.player(roomId)` returns (creates) it; `players` maps call room → player. Shared on the bot: the Matrix client, `this.library` (`AudioQueue`: downloads, search, the one audio cache; `inUseTracks` = every room's queue, so no room's file is evicted), chat/scrobbler event queues, translations, call memberships
- Call limit `[worker] max_calls` (default 1): `joinCall()` checks it under `joinLock` and `RoomCallHandle.reserve()` counts the call before the worker is up; refusal = `call_limit_reached`. Applies with call audio E2EE too: all calls share one worker process, so one worker device and one crypto store. `join <room id>` from another room binds that room's commands to the target call (`controlRooms`). `normalize`/`fadein`/`volume` are per room (`roomAudio`, in memory). Empty calls: the worker reports `participants {count, users}` (other users from `session.memberships`, which drops expired ones; the bot's own account doesn't count) after join and on every change; with `[worker] leave_when_alone` (default true) `RoomPlayer` leaves after `leave_when_alone_seconds` (60) of 0 via `bot.leaveEmptyCall()` (under `joinLock`, like `leave`: see **Coming back** below), tells the call room and rooms bound to it (`left_call_alone`). The bot's own `callMemberships` isn't used for this: it only sees legacy state events and doesn't expire them. Idle players (no call, no queue, unused for 60 s, locks free) are dropped by the watchdog loop, not right after a command: a `play` still downloading must keep its player
- Drives the Node.js call worker via `CallWorkerHost` (one per bot, `this.workerHost`); `newWorker(roomId)` = `host.handle(roomId)`
- Outbound chat messages go through a priority `WorkQueue`: `critical=0`, `normal=1`, `noisy=2`
- `QUIET_MODE=true` (default) suppresses `noisy` messages; `critical` always sends
- Emits `dev.elementcall.musicbot.track_started` / `dev.elementcall.musicbot.track_finished` custom room events for the companion scrobbler bot when `bot.scrobbler_events` is on (default off; `queueEmit` drops them otherwise, and `emitLoop` lets queued chat replies go first since both share the send rate limit); `RoomPlayer.activePlay` tracks the in-flight play state (`startPlayTracking`); `emitTrackFinished` has a double-emit guard and computes played time without pauses (`playedSeconds`)
- Those events go through one queue and one `emitLoop` task (in order, 120 s timeout per send), never inline under a playback lock: a slow or rate-limited send must not stall playback. Their type and content are read by the scrobbler: keep them as they are

- `prev` / `jump` / `move` (`RoomPlayer.previous`/`jump`): `bot.played` is the per-room stack of tracks that stopped being current (max 50, kept on the bot so it outlives an idle player, saved as `played` beside the rooms in the state file; a failed track isn't pushed). `previous` sets `current` to null before advancing, so the replayed track isn't pushed or requeued; with queue loop it is taken out of the queue's end

- Tracks of a playlist or saved queue that aren't loaded yet are queue entries like any other (`unloaded`, in `TrackQueue.queue`), so `queue` numbers them and remove/move/jump/shuffle work on them. `RoomPlayer.ensureLoader` fills the head in place (one ahead). Adding a track, station, folder or playlist never drops any (in 2.0 `play`/`radio` cancelled the loader and lost them); only `load`, `clear`, `stop` and a `leave` that doesn't keep the place do. `advance` waits for the loader if the next one is unloaded; state files of 2.1 development versions (`pending`) are converted on restore

### Coming back, saved state (`[worker] resume_when_back_minutes`, `src/playback_state.ts`)
- Others in the call drop from >0 to 0: `RoomPlayer.autoPause` after ~3 s (`autoPaused`; only with `leave_when_alone`). A person's pause is never lifted by the bot
- `leave({park: true})` keeps `RoomPlayer.parked` (position, not-yet-loaded sources, deadline). `bot.onSomeoneInCall` / `rejoinSaved` go back quietly (`max_calls` full = stay out); `join` by a person continues from the position even after the window
- Only legacy call member state events are seen: sticky-only (`matrix2`) joins aren't noticed
- `data/playback_state.json` (0600, atomic): per room current, position, queue, pending, loop, who paused; written on changes and every 15 s in a call, stream URLs left out. Unreadable = moved to `.corrupt`. Also `nowPlaying` (messages not yet marked as played), kept even with resume off

### Messages with covers and buttons (`src/panels.ts`, `src/cover.ts`)
- `Panels.announce()` is the only way "now playing" is sent; `retireNowPlaying()` the only way it ends (edit to "Played: …"; the buttons stay visible but do nothing: removing them cost too much of the rate limit). The same `Track` object again (loop round, resync) keeps its message: call `retireNowPlaying` on every other way a track can end
- Button reactions go through their own queue after all texts; a 429 there waits without holding up anything. The registry (event id → message) is in memory and bounded; after a restart old buttons do nothing
- A press runs the same code as the typed command (`bot.pressButton`). For ⏸️ 🔁 ◀️ ▶️ a redaction of the reaction is a press too
- Cover: yt-dlp `thumbnail`, fetched through the address check (through `audio.proxy` if set), ffmpeg to JPEG; not ready in 5 s = text message. `MatrixPort.uploadImage` encrypts in encrypted rooms

### Radio, SoundCloud, address check (`src/radio.ts`, `src/netguard.ts`)
- A radio track (`Track.radio`: `stream` = resolved by `resolveRadio`, `live` = a yt-dlp live broadcast) is never downloaded, cached, prefetched, auto-advanced or scrobbled, and can't be seeked. `play` of an endless link becomes one
- Anyone can send a URL, so: http(s) only, public addresses only, checked for every redirect and playlist entry. ffmpeg gets `http_proxy` = `GuardProxy` (127.0.0.1) and a protocol whitelist, which covers its redirects and HLS segments. Radio ignores `audio.proxy`
- `soundcloud` / `soundcloud_fallback`: flat `scsearch5`, first hit that resolves without a preview format

### Music folder (`src/library.ts`, `[library]`)
- `bot.music` (not `bot.library`, which is the download cache): index of `music_dir` in `data/library.json` (path + size + mtime), ffprobe 2 at a time in the background, rescanned when a command asks and the last scan is older than 30 s. Read only. A file is addressed by its index entry, and `realpath` must stay inside the folder; the folder may not overlap `data/` or the audio cache (the uploads folder, inside `data/`, is a second root of its own). ffprobe/ffmpeg get `file:` and a demuxer whitelist
- Tracks have `source_url = local:<relative path>`; `isLocal` keeps them out of the cache (`maybeDeleteTrackFile`), of yt-dlp and of the shuffle pool. They are looked up again every time they are played; gone ones are passed over in `advance` / `syncCurrentTrack` with one message
- `thumbnail` of such a track is its `local:` URL: `Panels` asks `music.cover()` (embedded picture, else cover/folder/front/album image) instead of fetching

### Web player (`src/web.ts`, `src/web_auth.ts`, `web/`, `[web]`, off by default)
- `bot.web` (`WebPlayer`): `node:http` server with a fixed set of static files (read at start), `/strings.json` (the `web_ui_*` keys of every locale), a JSON API and `GET /api/events`, a stream the page reads with `fetch`. It acts through `bot.actions` only; queue and history items have ids (per process, per `Track` object), and actions name those, so that two people at once hit the right track (gone = 409). State is pushed when `stateChanged()` is called, and a 1 s tick catches the rest; a playing track's running position alone sends nothing
- `WebLinks.authorize(request)` is the one place that decides who gets in: a bearer token per call room, stored as SHA-256 in `data/web_links.json`, the plain one only in memory (posted on joining, repeated by `web`). A link dies after `link_hours`, on a person's `leave` (or `stop` while away), when the wait after leaving an empty call runs out, and when the bot leaves the room. Never log a token or a link
- Requests are a stranger's: errors are translated keys without log details or paths (`refusal()`), covers are asked for by an HMAC id per room (fetched through `cover.ts` and its address check), 64 KB bodies, strict CSP (so no inline script or style in `web/`), all names go into the page with `textContent`
- Uploads (`uploads = true`): one file per request into `data/uploads/`, written under a hidden name, checked with ffprobe, then hard-linked to its cleaned name (never overwrites). The library has that folder as a second root under the index prefix `@uploads`, shown translated (`uploads_folder`)
- The page: plain ES module, no build step, nothing from outside. Texts in `locales/*.toml`

### yt-dlp (`src/ytdlp.ts`)
- `YtDlp.command()` is the one resolver: the newer of the data copy and the one on PATH. Updates: latest GitHub release, `SHA2-256SUMS`, `--version`, then `data/yt-dlp/yt-dlp`; it runs from `data/yt-dlp/versions/<v>/` so a download in progress keeps its file

### Node.js call worker (`call_worker/src/join_call.js`)
- **One process for all calls** (since 2026-12-11, branch `multi-room`): one Matrix client, one crypto store, one `MatrixRTCSessionManager`; per room a `RoomCall` (session, `MediaKeyBridge`, `CallWorker` = LiveKit room + audio, its own listeners removed on leave, commands serialized by a promise chain). stdin/stdout carry newline-delimited JSON; every room command and event has `room_id`
- Protocol: on start emits `ready {device_id, e2ee}`; `join {room_id}` → `joined` | `join_failed {message}`; `leave` → `left`; `play` (`start` = offset in seconds, `paused`, `guard_proxy` for radio)/`stop`/`pause`/`resume`/`set_audio` per room; `ping` → `pong {rooms}` and `shutdown` (leaves every room, `shutdown_complete`) have no `room_id`. `--room` still auto-joins one room (manual runs)
- Per room: joins the Matrix room, the MatrixRTC session via `matrix-js-sdk`, connects to the LiveKit SFU
- E2EE key diagnostics (for the 2026-12-04 "no audio for one listener" case, `RTCEncryptionManager` matches keys by `memberId` and otherwise logs "No matching RTC membership… delaying key addition"): js-sdk `[EncryptionManager]`/`[ToDeviceKeyTransport]` and all warn/error lines go to the worker log as `sdk <level> …`; every sent `encryption_keys` to-device (room, index, member, recipients) and every received one (sender, device, member_id) is logged, and memberships (user, device, memberId) on each `MembershipsChanged"
- Pipes audio through `ffmpeg` (spawned as a child process) → `AudioFrame` → LiveKit `AudioSource`
- Supports `play` (file path or stream URL), `stop`, `set_audio`, `ping/pong`, `shutdown`
- Emits events: `joined`, `play_started`, `play_ended`, `play_stopped`, `play_failed` (ffmpeg/playback error of the current track), `pong`, `error` (anything else), `left`. Only `play_failed` makes the bot drop or retry the track
- Audio at 48 kHz mono PCM s16le; FRAME_MS=20ms; volume ramping per-sample to avoid clicks

### Bot↔worker bridge (`src/call_worker.ts` — `CallWorkerHost` + `RoomCallHandle`)
- `CallWorkerHost` owns the one Node process: starts it on the first join (waits for `ready`), stops it when no room wants a call (`stopIfUnused`), routes events by `room_id` to the room's `RoomCallHandle` (`e2ee_unavailable` goes to every room). `RoomCallHandle` keeps the old `CallWorkerProcess` interface for `RoomPlayer` (`start`/`stop`/`play`/`stopPlayback`/`waitForPlaybackTerminal`/`reserve`/…)
- Two event queues per room: `events` (play_ended/stopped/failed, read by the playback watcher) and `control` (joined/join_failed/left, read by join/leave). One shared queue let a running watcher swallow the `joined` a rejoin after a crash was waiting for (found in offline tests)
- Process crash: every wanted room gets `worker_exited`/`worker_restart_attempt`, the process is respawned, each room rejoins in parallel and is told `worker_restarted` (or `worker_restart_failed`) as soon as its own join is done. Stop timeouts in one room (`stop_timeout_restart_threshold`) recover only that room (`recover`: leave + join, `worker_recovering`/`worker_recovered`); the other calls keep playing
- Reads events from stdout, pumps stderr to the bot's log: only lines with error/fail/warn/timeout/… at WARNING, the rest (heartbeats, progress) at DEBUG — all of it is in `call_worker/call_worker.log` anyway
- Exposes `play()`, `playStream()`, `stopPlayback()`, `setAudioSettings()`, `stop()`
- Auto-restarts on unexpected crash (up to `max_restart_attempts`, exponential backoff); `join_timeout` 35 s, 120 s with call audio E2EE
- Heartbeat ping/pong every `heartbeat_interval` seconds; kills worker on timeout
- Failed startup (2026-11-14, after a matrix.org `livekit-jwt` 503): `start()` stops the spawned worker if `joined` never arrives, and `join_call.js`'s fatal handler leaves the MatrixRTC session and calls `process.exit(1)`. Before, `exitCode = 1` alone left the worker alive (the Matrix client keeps the event loop busy), in the call but without LiveKit; `running` stayed true, so every later `play` went to that dead worker and nothing played.

### Audio pipeline (`src/audio_queue.ts`: shared `AudioQueue` for downloads and cache, `TrackQueue` per room)
- Downloads audio via `yt-dlp` (supports URLs and search queries)
- Cache modes: `size_lru` (LRU eviction at `cache_max_bytes`, min 200 MB), `never_delete`, `always_delete`
- Stream-first idle: when queue is empty, resolves a stream URL and plays immediately without downloading. One `yt-dlp --dump-single-json -f bestaudio/best` gives both metadata and the stream URL (was two parallel yt-dlp runs); the metadata is kept in `infoCache` by source URL, so the background download doesn't extract again
- Cache dir: `paths.audio_dir`, default `cache/audio` (relative to the bot dir; Docker volume at `/app/cache`). Docker volumes have fixed names `musicbot_data` / `musicbot_cache` / `musicbot_logs` (`name:` in compose, since 2026-11-27); the image sets `BOT_IN_DOCKER=1` for the setup's "start the bot" hint
- Cache files are named `<md5(source_url)[:8]>.<format>`; after a restart an existing file is reused (`Using cached file from disk`) instead of downloaded again (only with `preroll_silence = 0`)
- yt-dlp runs per `downloadAudio()`: a URL never seen and not on disk = **one** run that downloads and prints the metadata (`--dump-json --no-simulate`, log "metadata in the same run"); a search query = metadata + download (the metadata says whether the file is cached); a URL on disk after a restart = metadata only. Playlists and saved queues load one track ahead, so this is one yt-dlp run per track as playback reaches it
- `normalizeMediaUrl()` gives one spelling per YouTube video (`youtu.be/…`, `/shorts|live|embed/ID`, `m.`/`music.` hosts → `https://www.youtube.com/watch?v=…`, only `v`/`list`/`index` kept, so share links with `?si=` hit the cache); other spellings are remembered as aliases in `infoCache`. The combined download+metadata yt-dlp run is used only for such plain video URLs (`isSingleVideoUrl`); other URLs get a metadata run first, since their cache file name isn't known upfront. Pre-roll is written to `<name>.preroll.<ext>` and `os.replace`d. Downloads are locked per query and, once resolved, per `source_url` (search query + its URL can't write the same temp file); a cancelled yt-dlp is killed (`communicate`) and `<hash>_temp.*` is always removed. `watch?v=X&list=…` queues the playlist from X; `embed/videoseries?list=` is a playlist; an empty search says "No results found"; a plain video URL skips the playlist probe. Every metadata and download run has `--playlist-items 1` (a channel/tab URL isn't reduced by `--no-playlist`: without it yt-dlp extracted every video of the tab, >100 s); a channel URL in `resolvePlaylistEntries` (flat entries are its tabs) queues the videos of its first tab
- Stream prefetch: after stream-first play, downloads the file in background for loop support
- Stream failure mid-playback (e.g. YouTube answers ffmpeg's request with 403 after the worker started; since 2026-11-15): `waitForWorkerPlayback` → `recoverFailedStream` waits for the prefetch, plays the file (or downloads it), once per track (`streamFileRetryDone`). Before, only a synchronous send failure fell back to a file; a 403 from the running ffmpeg just dropped the track and nothing played. `downloadAudio` is serialized per query/URL, because the prefetch and the fallback downloading the same track at once wrote the same `<hash>_temp.*` file and both failed. Tested by putting a fake `ffmpeg` that exits 8 on `googlevideo.com/videoplayback` URLs first in the unit's `PATH`.
- Result dicts include `artist`, `track`, `album`, `channel` from yt-dlp (empty string when absent); consumed by `extractMetadata()` (`src/track_meta.ts`) for scrobbler events
- **Spotify links** (`src/spotify.ts`): yt-dlp can't play Spotify (DRM), so `play` resolves the link first — reads the public embed page `open.spotify.com/embed/<kind>/<id>` (`__NEXT_DATA__` JSON, no API key) and turns each track into a YouTube search query `<first artist> - <title>` (Spotify-only `- … Remaster` suffixes dropped). Track → plain query (stream-first path as usual); album/playlist/artist (top 10) → fed into the existing playlist loader as query strings. Embed pages list at most 100 tracks. Podcasts/audiobooks are refused. If Spotify changes the embed page layout, resolving fails with "nothing found at this link".
- `normalizeMediaUrl()` prepends `https://` when the user omits the scheme (e.g. `youtube.com/watch?v=...` → `https://youtube.com/watch?v=...`), so bare-domain URLs are treated as URLs not search queries

### E2EE + Cross-signing
- Matrix room E2EE (chat messages, commands) is **fully supported** (matrix-bot-sdk with the Rust crypto library).
- Call audio E2EE: `[worker] e2ee = auto | true | false` (default `auto`, resolved once in `IntegratedBot`'s constructor into `this.workerE2ee`: auto = on iff `data/worker_device.json` exists; the worker only ever sees `WORKER_E2EE=true|false`; `config.WORKER_E2EE_MODE` holds the configured value). The worker runs as its own device (`data/worker_device.json`, made by `src/create_worker_device.ts`; the bot's device is the bot library's), with matrix-js-sdk rust crypto persisted by `call_worker/src/crypto-store.js` (fake-indexeddb snapshot in `data/worker_crypto_store.v8`). `call_worker/src/e2ee.js` feeds MatrixRTC `EncryptionKeyChanged` keys to the LiveKit key provider and re-points own frame cryptors with `setKeyIndex` on every own-key change (livekit/rust-sdks#1676; drop when a release has #1677). Needs `call_worker/patches/apply-pr768.py` after every `bun install` (livekit/node-sdks#768; drop when released). Anything missing → `e2ee_unavailable` event, room notice, unencrypted playback. Only a 401 or a device mismatch on the worker token counts as missing; other whoami errors are retried, then fail the worker start. The snapshot records its device_id: another device's snapshot is moved aside (`.device-<id>`), an unreadable one to `.unreadable`, which keeps E2EE off until `create_worker_device.ts --replace` (refuses while the bot runs unless `--force`). With E2EE off the worker joins with `manageMediaKeys: false`.
- The worker connects to LiveKit with `autoSubscribe: false` (since 2026-11-15; was `true`): it only publishes music and never receives other participants' tracks.
- The bot's crypto store, token and sync position are in `data/bot-sdk/`
- `src/cross_signing.ts` (`ensureCrossSigning`, at every start) signs the device with the keys in `data/cross_signing_keys.json` (0600), or creates them for an account that has none. An account set up in Element gets them from secret storage with the recovery key (`src/restore_keys.ts`, setup step 3); the bot never replaces existing keys unless `CROSS_SIGNING_ALLOW_RESET=1`
- `src/setup.ts`: password once, new device in `data/bot-sdk/`; `data/credentials.json` keeps homeserver, user ID and owners (default `auto_accept_invites_from`; the config's or `AUTO_ACCEPT_INVITES_FROM` wins). Idempotent; once everything is done it offers a change pass (other account, owners, keys, worker device). On a Python install it leaves `crypto_store/`, `device_id` and the old token alone (rollback). Plain HTTP helpers: `src/account.ts`
- Undecryptable events are retried at 3/8/20/60 s (the SDK can't request missing keys)
- Device verification: the bot signs its own devices; users verify the bot by comparing emoji with the bot's own Element session (docs/e2ee.md). `src/show_cross_signing_fingerprint.ts` prints the master key

### Configuration (`src/config.ts` — `loadConfig`)
- Reads from `config.toml` (or path from `CONFIG_FILE` env var) plus env variable overrides; the Matrix login comes from `data/bot-sdk/` only (no `[matrix]` in the config, no `MATRIX_*` env vars, removed 2026-11-27)
- Every config key has a matching env variable (e.g., `NORMALIZE_AUDIO`, `WORKER_MEMBERSHIP_MODE`)
- See `config/config.example.toml` for all options with comments

## Key Behavioral Details

**Playback generation counter** (`RoomPlayer.playbackGeneration`, per room): incremented each time a new track starts; used to discard stale auto-advance timers and worker terminal events from previous tracks. The worker watcher also passes `expectedSource`, so the old track's `play_stopped` after a skip doesn't end the new one (2026-11-25 logs: 68 such stale events per 107 tracks). The auto-advance timer and the prefetch loop-replay take `playbackLock`; `cancelWorkerPlaybackWait` never cancels the calling task. `stopPlayback` doesn't wait when nothing is playing (the worker sends no terminal event then). Only terminal events (`RoomCallHandle.events`) and joined/join_failed/left (`control`) are queued (pongs and errors aren't). A replay after rejoin/worker restart ends the old play as `stopped` and starts a new `play_id`. `src/main.ts` calls `bot.stop()` on SIGTERM/SIGINT, which cancels timers/watchers, closes each room's playing track as `stopped` (`RoomPlayer.shutdown()`) and waits up to 10 s for the scrobbler event queue to drain. `stop`/`leave`/the join-time resync run under `playbackLock`; worker restart/recovery replays the track via `scheduleResync` (a task under the lock, skipped if a track was started after the event: recovery can fire inside `advanceQueue`). The advance watchdog (one loop, `RoomPlayer.checkOverrun()` per room) re-checks the generation under the lock. The loop replay after a stream prefetch requires the watcher to be done. `cancelBackgroundLoad` no longer cancels the current track's file prefetch (only stop/leave/shutdown do). `RoomCallHandle` drains old events before every join/leave and when the process goes; an `error` event no longer sets state `error`.

**Auto-advance**: timer set to `duration + auto_advance_buffer` seconds. Also has a watchdog task that force-advances if the timer fires but the next track hasn't started within `duration + buffer + 6s`.

**Membership mode** (`worker.membership_mode`):
- `matrix2_auto` (default): tries MatrixRTC sticky events, falls back to legacy automatically
- `matrix2`: sticky events only, fails hard if unsupported
- `legacy`: always uses `/sfu/get` endpoint; required for some homeservers; may need PL50

**Saved queues** (`src/saved_queues.ts`): persisted to `data/saved_queues.json`; stored as `{room_id: {name: [{source_url, title, duration}]}}`. Only tracks with a `source_url` can be saved.

## Data Files (gitignored)
- `data/bot-sdk/` — the bot's login, crypto store, sync position
- `data/credentials.json` — account and owners
- `data/cross_signing_keys.json` — cross-signing private keys (0600)
- `data/worker_device.json`, `data/worker_crypto_store.v8` — the call worker's own device and its crypto store
- `data/saved_queues.json`, `data/room_languages.json`, `data/playback_state.json`, `data/library.json`, `data/web_links.json`, `data/uploads/`, `data/yt-dlp/`
- `data/crypto_store/`, `data/device_id` — left by the Python version, unused
- `logs/` — rotating log files; `musicbot.clean.log` filters MatrixRTC noise
- `call_worker/call_worker.log` — Node.js worker log
