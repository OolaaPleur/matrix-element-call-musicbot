# Matrix Element Call MusicBot

Discord-style music bot for Matrix: chat commands (`!m play`, `!m queue`, `!m skip`, …) plus real playback in Element Call.

<p align="center">
  <img src="assets/play.gif" width="860"/>
</p>

Originally based on [SultanAlburaq/matrix-element-call-musicbot](https://github.com/SultanAlburaq/matrix-element-call-musicbot); this version adds room and call audio E2EE, cross-signing, search, translations, scrobbler events, an updated call worker and more.

Related projects:
- [matrix-element-call-scrobbler](https://github.com/OolaaPleur/matrix-element-call-scrobbler) — scrobbles what this bot plays to Last.fm for everyone in the call

> [!TIP]
> Issues and pull requests are welcome: bug reports, ideas, translations, fixes. [Open an issue](https://github.com/OolaaPleur/matrix-element-call-musicbot/issues) · [pull requests](https://github.com/OolaaPleur/matrix-element-call-musicbot/pulls)

## Contents

- [Features](#features)
- [Install](#install)
- [Your own music](#your-own-music)
- [Web player](#web-player)
- [Upgrading from the Python version](#upgrading-from-the-python-version) · [from 2.0](#upgrading-from-20)
- [Commands](#commands)
- [Configuration](#configuration)
- [Companion Scrobbler Bot](#companion-scrobbler-bot)
- [Cross-Signing](#cross-signing) · [Verifying the bot](#verifying-the-bot-recommended)
- [Troubleshooting](#troubleshooting)
- [Data and Backups](#data-and-backups)
- More in `docs/`: [encryption details](docs/e2ee.md) · [running without Docker](docs/install-raw.md) · [data and token rotation](docs/data.md)

## Features

- Chat commands in Matrix rooms, messages in English or Russian (per room) or your own translation
- Plays in Element Call: stereo, configurable Opus bitrate
- YouTube links, search, playlists and channels; Spotify links looked up on YouTube
- SoundCloud search (also the stand-in when YouTube fails) and internet radio
- [Your own music files](#your-own-music) from a folder
- Optional [web player](#web-player) for the call, a link away
- Queue with ETA, play-next, previous, jump, move, seek, shuffle, track or queue loop, history and saved queues
- Cover in the "now playing" message, and reactions under the bot's messages that work as buttons
- Pauses when everyone leaves the call and comes back when someone joins, also after a restart
- Keeps yt-dlp current by itself
- Logarithmic volume, fade-in, normalization
- Full Matrix E2EE with cross-signing; encrypted call audio, like Element Call's own
- Optional track events for the companion Last.fm scrobbler

Each room has its own queue, volume and history. The bot can be in several rooms' calls at once with `worker.max_calls`, encrypted call audio included.

## Install

You need a Matrix account for the bot, Git and Docker with Compose v2 (`docker compose version` must work; on Windows see [Prerequisites on Windows](#prerequisites-on-windows)). The bot runs from the prebuilt image `ghcr.io/oolaapleur/matrix-element-call-musicbot`; the clone only provides `docker-compose.yml` and the example config.

`src/setup.ts` asks for the bot's user ID and password and for your own user ID (the bot joins rooms you invite it to; Enter to skip). It logs the bot in (the login is kept in the data volume, the config holds no secrets), restores the cross-signing keys with the account's recovery key ([Cross-Signing](#cross-signing)) and creates the call worker's device for encrypted call audio. Run it again if a step failed: done steps are skipped.

### Linux

```bash
git clone https://github.com/OolaaPleur/matrix-element-call-musicbot
cd matrix-element-call-musicbot

cp config/config.example.toml config/config.toml
nano config/config.toml          # settings (optional, the defaults work)
                                 # e.g. [bot] scrobbler_events = true for the companion scrobbler

docker compose run --rm musicbot node src/setup.ts   # login, cross-signing keys, call worker device
docker compose up -d             # start the bot
docker compose logs -f           # watch it start (Ctrl+C to stop watching)
```

Podman works too: use `podman compose` instead of `docker compose` (it needs `podman-compose` or `docker-compose` installed).

Then invite the bot to a room and type `!m help`.

Update to the latest version:

```bash
git pull
docker compose pull
docker compose up -d
```

Coming from the Python version (v1, before the TypeScript rewrite)? Then it takes one more step: [Upgrading from the Python version](#upgrading-from-the-python-version).

If the bot still says it has no login (or that settings are missing) right after a successful setup (Fedora/RHEL with SELinux, when it was started before the setup), recreate its container: `docker compose up -d --force-recreate`.

To change setup's answers later (another bot account, who may invite it, the cross-signing keys, the call worker device), stop the bot and run setup again: when everything is set up, it asks what to change.

```bash
docker compose stop
docker compose run --rm musicbot node src/setup.ts
docker compose up -d
```

### Windows (PowerShell)

Linux is the recommended host for the bot (a server, VPS or home machine that runs 24/7); use Windows only if you have no Linux machine. Tested on Windows 11 Home with Docker Desktop (WSL 2) and Windows PowerShell 5.1.

Don't join the call from the same Windows PC the bot runs on: listening there can cause short audio stutters. Listen from another device.

#### Prerequisites on Windows

In a normal (not administrator) PowerShell; each installer asks for administrator rights itself:

```powershell
winget install --id Git.Git -e
wsl --install --no-distribution
winget install --id Docker.DockerDesktop -e
```

Then **reboot**. `--no-distribution` installs only the WSL 2 platform that Docker Desktop needs, no Linux distribution; you never have to open WSL yourself. If Docker Desktop says *Virtual Machine Platform is not enabled* right after the install, you skipped the reboot.

Start Docker Desktop and wait for **Engine running**, then open a **new** PowerShell window, so `git` and `docker` are found. Docker Desktop has to run whenever the bot runs: enable Settings → General → *Start Docker Desktop when you sign in to your computer*.

#### Install

```powershell
git clone https://github.com/OolaaPleur/matrix-element-call-musicbot
Set-Location .\matrix-element-call-musicbot

Copy-Item .\config\config.example.toml .\config\config.toml
notepad .\config\config.toml     # settings (optional, the defaults work)
                                 # e.g. [bot] scrobbler_events = true for the companion scrobbler

docker compose run --rm musicbot node src/setup.ts
docker compose up -d
docker compose logs -f
```

Updating and changing setup's answers work with the same commands as on Linux.

### Other ways

- **Build the image yourself** (e.g. with your own changes): uncomment `build: .` in `docker-compose.yml` and run `docker compose up -d --build`. The build downloads the npm packages, the native crypto library and yt-dlp.
- **Without Docker** (Linux): see [docs/install-raw.md](docs/install-raw.md), including a systemd unit.

## Your own music

The bot also plays files of its own: mp3, flac, ogg, opus, m4a, aac, wav, wma, aiff, alac and mka, in any number of folders (hidden files are ignored). It only reads them; they don't go into the download cache.

**With Docker** put them into the `music/` folder of your clone; `docker-compose.yml` mounts it read-only. To use a folder you already have, change the left side: `- /home/you/Music:/app/music:ro,z`. The bot runs as uid 10001, which must be able to read the files and enter the folders: `chmod -R a+rX music` does that. (`:z` relabels the folder on SELinux systems; don't point it at your whole home folder.)

**Without Docker** put them into `music/` in the bot's folder, or set `[library] music_dir` (or `MUSIC_DIR`) to another one. It must not overlap the bot's `data/` or audio cache.

Then in the room:

- `!m files` lists the folders and tracks (`!m files live 2`: the folder matching "live", page 2);
- `!m file blue monday` adds the track or folder that has all these words in its artist, title, album or path (case and accents don't matter). With several hits it lists up to 5: pick one with `!m file 2` or the buttons. `!m file next …` plays it next.

A folder adds all its tracks, subfolders included, in album order (disc, track number, file name), up to `playlist.max_tracks_per_request`. Covers come from the file, else from `cover`, `folder`, `front` or `album` (`.jpg`, `.png`, `.webp`) beside it. New and removed files are noticed without a restart.

## Web player

An optional page to control the music of a call from a browser, on a desktop or a phone: search and links, the queue with drag and drop, your own music, saved queues, history, cover, position and volume. The page plays no sound itself; the music stays in the call. It is **off by default**.

In `config/config.toml`:

```toml
[web]
enabled = true
public_url = "https://music.example.org"   # the address people will open
```

When the bot joins a call it posts one message with a link to that call's page. `!m web` shows the link again, `!m web new` replaces it. A link stops working after `link_hours` (24), when somebody sends the bot away (`leave`, also from the page), or when the bot left an empty call and nobody came back within `resume_when_back_minutes`. Each call room has its own link, which gives access to that room only.

> **Whoever has the link controls the music in that room until the link expires**: there are no accounts or passwords. Everybody in the room sees the message, and can pass it on. With `uploads = true` they can also put files on your machine (into the bot's `data/uploads/`, up to `upload_total_mb`). Use HTTPS, and give the link only to people you would let touch the music.

The bot speaks plain HTTP and listens on `127.0.0.1:8095` only. To reach it from elsewhere, put a web server with a certificate in front, or use Tailscale, or open it to your home network only; all three are below. `public_url` only tells the bot which address to write into the link, it doesn't open anything by itself.

**With Docker** set `listen = "0.0.0.0"` (inside the container) and uncomment the `ports` lines in `docker-compose.yml`, which publish it on the machine's own `127.0.0.1` only. **Without Docker** leave `listen` as it is.

### Your own domain

[Caddy](https://caddyserver.com) (gets the certificate by itself):

```
music.example.org {
    reverse_proxy 127.0.0.1:8095 {
        flush_interval -1
    }
}
```

nginx, inside the `server { listen 443 ssl; … }` block of your site:

```nginx
location / {
    proxy_pass http://127.0.0.1:8095;
    proxy_set_header X-Forwarded-For $proxy_add_x_forwarded_for;
    client_max_body_size 100m;        # as large as web.upload_max_mb
    proxy_request_buffering off;
}
location /api/events {
    proxy_pass http://127.0.0.1:8095;
    proxy_set_header X-Forwarded-For $proxy_add_x_forwarded_for;
    proxy_buffering off;              # the page's live updates
    proxy_read_timeout 1h;
}
```

The page also works under a path (`public_url = "https://example.org/music"`) if the web server strips it (Caddy `handle_path /music/*`, nginx `location /music/ { proxy_pass http://127.0.0.1:8095/; }`, and the same for `/music/api/events`). The token is in the part of the link after `#`, which browsers don't send, so it doesn't show up in the web server's logs.

### Tailscale

No domain, certificate or web server needed. On the machine the bot runs on:

```bash
tailscale serve --bg --https=10000 http://127.0.0.1:8095
```

```toml
public_url = "https://<machine>.<tailnet>.ts.net:10000"   # `tailscale serve status` shows it
```

Only devices in your tailnet can open the page then. For friends without Tailscale, `tailscale funnel --bg --https=10000 http://127.0.0.1:8095` opens the same address to the whole internet. Funnel works on ports 443, 8443 and 10000 only. `tailscale serve --https=10000 off` closes it again.

### Home network only

No HTTPS: the link, and with it the control of the music, can be read by others on that network. Don't forward this port to the internet.

```toml
listen = "0.0.0.0"
public_url = "http://192.168.1.50:8095"   # the address of the bot's machine
```

With Docker, publish the port as `"8095:8095"` instead of `"127.0.0.1:8095:8095"`. A firewall on the machine has to let port 8095 in.

### Uploads

Uploads (`uploads = true`) take the audio formats of [your own music](#your-own-music), are checked with ffprobe, never overwrite anything, and appear in the library as the folder "Uploads", in the chat too. The page can't delete them: remove files from `data/uploads/` yourself (with Docker: in the `musicbot_data` volume).

## Upgrading from 2.0

Update as usual; nothing has to be changed. These are new and **on by default** (each can be turned off in `config/config.toml`, see [Configuration](#configuration)):

- "now playing" carries the track's picture and turns into "Played: …" afterwards (`ui.cover = "none"`);
- the bot puts reactions under some of its messages as buttons (`ui.reaction_buttons = false`);
- an empty call pauses playback at once, and the bot comes back when someone joins within 30 minutes, also after a restart (`worker.resume_when_back_minutes = 0`);
- it asks GitHub once a day for a newer yt-dlp and downloads it into `data/yt-dlp/` (`audio.ytdlp_auto_update = false`);
- a text `play` that fails on YouTube tries SoundCloud (`audio.soundcloud_fallback = false`);
- files you put into the `music/` folder can be played by anybody in the room (`library.enabled = false`). With Docker, `git pull` brings the new `docker-compose.yml` that mounts this folder; if you keep your own compose file, add the `./music:/app/music:ro,z` line.

The [web player](#web-player) is new too, and off until you turn it on.

With all six turned off the bot behaves as in 2.0, apart from the new commands and `loop off`, which now always turns looping off.

## Upgrading from the Python version

Version 2 is a TypeScript rewrite (`@vector-im/matrix-bot-sdk` instead of `matrix-nio`; Node 24 runs the source directly, no build step). Same commands, same `config/config.toml`, same saved queues, room languages, audio cache and call worker device. The one thing that can't carry over is the bot's E2EE session: the Python version's keys (`data/crypto_store`) don't fit the new library, so the bot logs in as a **new device** of the same Matrix account.

What `src/setup.ts` does when it finds a Python install:

1. asks once for the bot's **password** (not stored; or pass it in `MUSICBOT_BOT_PASSWORD` or on standard input), logs in as a new device and keeps its login and keys in `data/bot-sdk/`;
2. signs the new device with the cross-signing keys in `data/cross_signing_keys.json`, so nobody has to verify the bot again (without that file it asks for the recovery key);
3. leaves the Python bot's login and crypto store as they are and does **not** log its device out, so going back works.

If it is interrupted after the login, run it again: it carries on with the same new device.

With Docker. The first command notes which image you run now, for going back; keep its output:

```bash
docker image inspect --format '{{index .RepoDigests 0}}' ghcr.io/oolaapleur/matrix-element-call-musicbot:latest
git pull
docker compose pull
docker compose down                                       # stop the old bot first
docker compose run --rm -it musicbot node src/setup.ts    # asks for the password
docker compose up -d
docker compose logs -f
```

Without Docker (Node.js 24 or newer; see [docs/install-raw.md](docs/install-raw.md)):

```bash
systemctl --user stop matrix-musicbot        # or however you run it
git pull
npm ci
npm rebuild @matrix-org/matrix-sdk-crypto-nodejs --ignore-scripts=false   # only if npm has ignore-scripts=true
bun install --cwd call_worker --frozen-lockfile
python3 call_worker/patches/apply-pr768.py
node src/setup.ts
```

Then change the unit's `ExecStart` to `node src/main.ts` (see [the unit](docs/install-raw.md#systemd-user-service)), `systemctl --user daemon-reload` and start it.

When the new version works, remove the old device: in Element, logged in as the bot, Settings → Sessions → the old `musicbot` session (the setup prints its ID) → Sign out.

### Going back to the Python version

Do this before you remove the old device, and never run both versions at once. The Python bot's login and crypto store are untouched, and both versions use the same saved queues, languages and cache.

- **Docker:** `docker compose down`, pin the old image in `docker-compose.yml`, then `docker compose up -d`. Use the digest you noted (`image: ghcr.io/oolaapleur/matrix-element-call-musicbot@sha256:…`). If you didn't note it: CI tags every image with its commit, so the last Python one is `image: ghcr.io/oolaapleur/matrix-element-call-musicbot:0b18e10b859d0288df40259aecd590270bf53028`.
- **Without Docker:** stop the bot, `git checkout 0b18e10` (the last Python commit, also tagged `v1.0.0`), set `ExecStart` back to `venv/bin/python main.py`, `systemctl --user daemon-reload`, start. The old `venv/` and the `matrix-element-call-common` clone next to the bot are still needed, so keep them until you're sure.

## Commands

All commands start with the prefix (`!m` by default); the short form is in brackets, e.g. `!m p` = `!m play`.

<p align="center">
  <img src="assets/commands.gif" width="860"/>
</p>

The ones you need most:

| Command | What it does |
|---|---|
| `!m play <url or search>` | Play a link (YouTube, YouTube Music, Spotify) or the first search result; joins the call |
| `!m search <query>` | List 5 results, then `!m play <n>` |
| `!m queue` | Show the queue with ETA |
| `!m radio <url>` · `!m sc <query>` | Internet radio; play from SoundCloud |
| `!m web` | The link to the [web player](#web-player) |
| `!m file <words>` · `!m files` | [Your own music](#your-own-music): add it, list it |
| `!m skip` · `!m pause` · `!m stop` | Skip, pause/resume, stop and clear the queue |
| `!m volume <0-200>` | Playback volume |
| `!m leave` | Leave the call |
| `!m help` | All commands |

<details>
<summary>All commands</summary>

#### Playback

- `!m help` (`h`) — show this help
- `!m join` (`j`) — join Element Call in this room
- `!m leave` (`lv`) — leave this room's Element Call
- `!m web` `[new]` — the link to the call's [web player](#web-player); `new` replaces it
- `!m play` (`p`) `<url-or-query>` — add track and auto-join call if needed
  - Spotify links (tracks, albums, playlists, artists; first 100 tracks, no podcasts) are looked up on YouTube by artist + title
- `!m playnext` (`pn`, `next`) `<url-or-query>` — add a single track to the front of the queue
  - Adding something while a playlist is still loading keeps the rest of it: a track goes after everything that waits, `playnext` right after the current one
- `!m soundcloud` (`sc`) `<query>` — play the first SoundCloud result that is available in full
- `!m file` `[next] <words>` — add a track or folder of [your own music](#your-own-music); `!m file <n>` picks from the list
- `!m files` `[folder words] [page]` — list the music folder
- `!m radio` `<url>` — play an internet radio stream (also `.pls` / `.m3u` / HLS) until `skip` or `stop`; queued like a track. Only public addresses are allowed
- `!m search` (`sr`, `find`) `<query>` — list the top 5 YouTube results; then `!m play <n>` or `!m playnext <n>` (for 5 minutes)
- `!m queue` (`q`) — show queue with ETA, and the playlist tracks not loaded yet
- `!m remove` (`rm`) `<n>` — remove track n from the queue
- `!m nowplaying` (`np`) — show current track and how far it is
- `!m skip` (`s`) — skip current track
- `!m prev` (`previous`, `back`) — play the track that played before; the current one goes back to the front of the queue. Again goes further back (the last 50 are kept, also over a restart)
- `!m jump` `<n>` — play track n of the queue now; the others stay in order
- `!m move` `<from> <to>` — move a track of the queue (numbers as `queue` shows them)
- `!m pause` (`ps`) — pause; run it again (or `!m resume`, `rs`) to continue from the same spot
- `!m stop` (`x`) — stop playback and clear queue
- `!m seek` (`sk`) `<time>` — jump to `1:30`, `90`, `1:02:03`, or by `+30` / `-30` seconds
- `!m clear` (`cl`) — drop everything upcoming; the current track plays on
- `!m loop` (`lp`) — toggle looping of the current track
- `!m loop queue` / `!m loop off` — repeat the whole queue / stop looping
- `!m shuffle` (`sh`, `random`) — shuffle the upcoming tracks (also the not-yet-downloaded rest of a playlist or saved queue)
- `!m history` (`hist`) — show recent playback history

#### Saved Queues

- `!m save` (`sv`) `<name> [--force]` — save current+upcoming queue
- `!m load` (`ld`) `<name>` — load a saved queue
- `!m queues` (`qs`) — list saved queues
- `!m deletequeue` (`dq`) `<name>` — delete a saved queue
- `!m renamequeue` (`rq`) `<old> <new>` — rename a saved queue

#### Audio & Info

- `!m audio` (`a`) — show current audio settings
- `!m normalize` (`norm`) `on|off` — toggle normalization
- `!m fadein` (`fi`) `<ms>` — set fade-in (0–5000)
- `!m volume` (`v`) `<0-200>` — set playback volume percent (logarithmic up to 100: 50% = −12 dB, about half as loud; linear above, 200% = +6 dB)
- `!m lang` `[code|default]` — show or set the language of the bot's messages in this room
- `!m status` (`st`) — show bot status
- `!m diag` (`d`) — show diagnostics
- `!m config` (`cfg`) — show active config
- `!m defaults` (`df`) — show default config values

</details>

#### Buttons

The bot reacts to some of its own messages; anybody in the room can click those reactions:

| Message | Buttons |
|---|---|
| Now playing | ⏸️ pause/resume · ⏭️ skip · 🔁 loop this track |
| Search results | 1️⃣–5️⃣ play that result (for 5 minutes) |
| Queue (more than 10 tracks) | ◀️ ▶️ turn the page |
| Added to the queue | ❌ remove that track |
| `!m file` hits | 1️⃣–5️⃣ add that one (for 5 minutes) |
| `!m files` (more than 10 entries) | ◀️ ▶️ turn the page |

Buttons under older messages stay visible but do nothing. In encrypted rooms the picture and the messages are encrypted; reactions (the emoji) are not, as with Element's own.

## Configuration

Every setting is listed with its default in [`config/config.example.toml`](config/config.example.toml) (`!m defaults` shows them too, `!m config` the active values). Restart the bot after a change. The ones you are most likely to touch (stereo, bitrate, proxy, search and streaming options are in the example config):

| Setting | Default | What it does |
|---|---|---|
| `bot.command_prefix` | `"!m"` | Command prefix, e.g. `"!music"` or `"!dj"` |
| `bot.auto_accept_invites_from` | the users from setup | Users whose room invites the bot accepts, e.g. `["@you:matrix.org", "@friend:matrix.org"]`; replaces the ones from setup (or change them by running setup again) |
| `bot.auto_accept_invites` | `false` | Accept invites from anyone (only when `auto_accept_invites_from` is empty) |
| `bot.language` | `"en"` | Language of the bot's messages; `!m lang` overrides it per room (see [Languages](#languages)) |
| `bot.scrobbler_events` | `false` | Track events for the [scrobbler bot](#companion-scrobbler-bot) |
| `audio.volume_percent` | `100` | Start volume, 0–200 (logarithmic up to 100) |
| `audio.ytdlp_auto_update` | `true` | Download newer yt-dlp releases into `data/yt-dlp/` (checked at start and daily, checksum verified) |
| `audio.soundcloud_fallback` | `true` | A text `play` that fails on YouTube tries SoundCloud once |
| `library.enabled` | `true` | [Your own music](#your-own-music) (env `LIBRARY_ENABLED`) |
| `library.music_dir` | `"music"` | The folder with it; relative to the bot's folder (env `MUSIC_DIR`) |
| `web.enabled` | `false` | The [web player](#web-player) (env `WEB_ENABLED`) |
| `web.listen` | `"127.0.0.1"` | Address it listens on (env `WEB_LISTEN`) |
| `web.port` | `8095` | Port (env `WEB_PORT`) |
| `web.public_url` | `""` | The address people open, put into the links; without it none are given out (env `WEB_PUBLIC_URL`) |
| `web.link_hours` | `24` | How long a link works at most (env `WEB_LINK_HOURS`) |
| `web.announce_link` | `true` | Post the link when the bot joins a call (env `WEB_ANNOUNCE_LINK`) |
| `web.uploads` | `false` | Let the page add files to the bot's library (env `WEB_UPLOADS`) |
| `web.upload_max_mb` | `100` | Largest upload (env `WEB_UPLOAD_MAX_MB`) |
| `web.upload_total_mb` | `2000` | All uploads together (env `WEB_UPLOAD_TOTAL_MB`) |
| `ui.cover` | `"large"` | Picture in "now playing": `large`, `small` or `none` |
| `ui.reaction_buttons` | `true` | [Buttons](#buttons) under the bot's messages |
| `audio.ytdlp_cookies_file` | unset | Cookies for yt-dlp when YouTube asks to sign in (see [Troubleshooting](#troubleshooting)) |
| `logging.level` | `"INFO"` | `DEBUG` for troubleshooting; the `LOG_LEVEL` environment variable overrides it |
| `worker.max_calls` | `1` | Calls the bot can be in at the same time, one per room |
| `worker.leave_when_alone` | `true` | Leave a call nobody else is in (also when nobody came after `join`); the queue is kept |
| `worker.leave_when_alone_seconds` | `60` | How long the call has to be empty first |
| `worker.resume_when_back_minutes` | `30` | Pause as soon as the call is empty; after leaving, come back and continue when someone joins within this time (also after a restart or crash). A pause made by a person stays. `0` = off. Joins made only with MatrixRTC sticky events (`matrix2`) aren't noticed: use `join` |
| `worker.e2ee` | `"auto"` | Call audio encryption: `auto` = on once the worker device exists, `true` = on and complain in the room if it can't be, `false` = off ([details](docs/e2ee.md#call-audio-e2ee)) |

### Languages

The bot's messages come from `locales/<code>.toml` (`en` is the complete reference, `ru` ships too). `bot.language` is the default; `!m lang <code>` sets the language of one room (`!m lang default` goes back to the config default).

To change some messages, edit `locales/custom/en.toml` or `locales/custom/ru.toml`: every message is listed there commented out; uncomment a line, change the text, restart. A new language goes into `locales/custom/<code>.toml` too: copy `locales/en.toml`, set `language_name`, translate. Missing keys fall back to English (with a warning in the log). Plural forms are tables keyed by `count`: `{ one = "…", other = "…" }`, Russian `{ one, few, many }`.

## Companion Scrobbler Bot

[matrix-element-call-scrobbler](https://github.com/OolaaPleur/matrix-element-call-scrobbler) scrobbles what this bot plays to Last.fm, for everyone in the call. Set `[bot] scrobbler_events = true` and put both bots in the same room. The bot then sends `dev.elementcall.musicbot.track_started` / `track_finished` room events; they are off by default because each track costs two extra sends against the homeserver's rate limit. The scrobbler uses `!fm`, so the prefixes don't collide.

## Cross-Signing

The bot signs its own device with the account's cross-signing keys, so its messages don't show "encrypted by a device not verified by its owner". `src/setup.ts` takes care of the keys:

- **The account was set up in Element** (the usual case: Element asked you to set up recovery when you created the account): setup asks for that **recovery key** to restore the keys.
- **A fresh account** with no keys yet: the bot creates them on first start.
- **Keys but no recovery key:** the bot can replace them, see [docs/e2ee.md](docs/e2ee.md#cross-signing-keys).

**After a reinstall** (or a lost `data/`), log the bot's old sessions out: in Element logged in as the bot, Settings → Sessions, sign out every session but the current ones (the bot's and the call worker's). Otherwise they can show as unverified sessions of the bot.

### Verifying the bot (recommended)

Verification adds the green shield: it confirms to you that this bot is really yours. It takes a minute, by comparing emoji:

1. Log in to Element as the bot in a separate browser or a private window (e.g. [app.element.io](https://app.element.io)); skip this if the bot's account is still logged in from when you created it. If Element asks to verify that session, use the recovery key; **never choose "Reset"**, that would replace the keys the bot uses.
2. In your own Element, open the bot's profile → **Verify**.
3. Accept the request in the bot's session and check that both sides show the same emoji.
4. Done. You can log the bot's Element session out afterwards; the bot itself is not affected.

## Troubleshooting

**`failed to connect to the docker API at npipe:////./pipe/docker_engine`** (Windows). Docker Desktop isn't running: start it and wait for *Engine running*.

**Short audio stutters when the bot runs on Windows.** If you listen to the call on the same PC the bot runs on, the audio can drop for a fraction of a second now and then. Listen from another device (phone, tablet, another PC).

**"Sign in to confirm you're not a bot" from YouTube.** YouTube wants a signed-in session from your server's IP. Export cookies of a YouTube session from your browser in Netscape format (e.g. with a "cookies.txt" extension), point `audio.ytdlp_cookies_file` at the file and restart. If yt-dlp later says the cookies are no longer valid, export them again (or comment the setting out).

**Replies take several seconds.** Usually the homeserver's rate limit (`429` in the log): every message and event the bot sends counts. Turn `bot.scrobbler_events` off if you don't run the scrobbler.

**"e2ee OFF, playing unencrypted".** The worker log says why; the fixes are in [docs/e2ee.md](docs/e2ee.md#e2ee-off-playing-unencrypted).

**`UnsupportedStickyEventsEndpointError` when joining a call.** The homeserver doesn't support MatrixRTC sticky events yet. The worker falls back to legacy mode by itself and says so in the room; in legacy mode normal rooms may need the bot at power level 50 (Moderator), video rooms work without it. To force legacy mode, set `[worker] membership_mode = "legacy"`; the long-term fix is a homeserver with sticky events (then `matrix2_auto`).

## Data and Backups

Everything the bot keeps lives in `data/` (the `musicbot_data` volume with Docker): its login, E2EE keys (`bot-sdk/`), cross-signing keys, saved queues, room languages and what each room is playing. Back it up while the bot is stopped; the crypto files can't be recreated without side effects. Downloaded tracks (`musicbot_cache`) can be left out. What each file is, and how to rotate the access token: [docs/data.md](docs/data.md).

## License

MIT — see [LICENSE](LICENSE). Based on [SultanAlburaq/matrix-element-call-musicbot](https://github.com/SultanAlburaq/matrix-element-call-musicbot) (MIT).
