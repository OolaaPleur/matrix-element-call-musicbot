# Upgrading

- [From 2.0](#upgrading-from-20)
- [From the Python version](#upgrading-from-the-python-version) (v1) · [going back](#going-back-to-the-python-version)

## Upgrading from 2.0

Update as usual; nothing has to be changed. These are new and **on by default** (each can be turned off in `config/config.toml`, see [Configuration](../README.md#configuration)):

- "now playing" carries the track's picture and turns into "Played: …" afterwards (`ui.cover = "none"`);
- the bot puts reactions under some of its messages as buttons (`ui.reaction_buttons = false`);
- an empty call pauses playback at once, and the bot comes back when someone joins within 30 minutes, also after a restart (`worker.resume_when_back_minutes = 0`);
- it asks GitHub once a day for a newer yt-dlp and downloads it into `data/yt-dlp/` (`audio.ytdlp_auto_update = false`);
- a text `play` that fails on YouTube tries SoundCloud (`audio.soundcloud_fallback = false`);
- files you put into the `music/` folder can be played by anybody in the room (`library.enabled = false`). With Docker, `git pull` brings the new `docker-compose.yml` that mounts this folder; if you keep your own compose file, add the `./music:/app/music:ro,z` line.

The [web player](../README.md#web-player) is new too, and off until you turn it on.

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

Without Docker (Node.js 24 or newer; see [docs/install-raw.md](install-raw.md)):

```bash
systemctl --user stop matrix-musicbot        # or however you run it
git pull
npm ci
npm rebuild @matrix-org/matrix-sdk-crypto-nodejs --ignore-scripts=false   # only if npm has ignore-scripts=true
bun install --cwd call_worker --frozen-lockfile
python3 call_worker/patches/apply-pr768.py
node src/setup.ts
```

Then change the unit's `ExecStart` to `node src/main.ts` (see [the unit](install-raw.md#systemd-user-service)), `systemctl --user daemon-reload` and start it.

When the new version works, remove the old device: in Element, logged in as the bot, Settings → Sessions → the old `musicbot` session (the setup prints its ID) → Sign out.

### Going back to the Python version

Do this before you remove the old device, and never run both versions at once. The Python bot's login and crypto store are untouched, and both versions use the same saved queues, languages and cache.

- **Docker:** `docker compose down`, pin the old image in `docker-compose.yml`, then `docker compose up -d`. Use the digest you noted (`image: ghcr.io/oolaapleur/matrix-element-call-musicbot@sha256:…`). If you didn't note it: CI tags every image with its commit, so the last Python one is `image: ghcr.io/oolaapleur/matrix-element-call-musicbot:0b18e10b859d0288df40259aecd590270bf53028`.
- **Without Docker:** stop the bot, `git checkout 0b18e10` (the last Python commit, also tagged `v1.0.0`), set `ExecStart` back to `venv/bin/python main.py`, `systemctl --user daemon-reload`, start. The old `venv/` and the `matrix-element-call-common` clone next to the bot are still needed, so keep them until you're sure.
