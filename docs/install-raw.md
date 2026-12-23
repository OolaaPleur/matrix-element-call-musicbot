# Running without Docker

[← README](../README.md)

Use this only if you want to run directly on the host. Linux only; on Windows use Docker Desktop.

Requires: Node.js 24 or newer (`node --version`), Bun (installs the call worker's dependencies), Python 3 (only for the call worker's patch), ffmpeg, yt-dlp. There is no build step: Node runs the TypeScript source directly.

```bash
git clone https://github.com/OolaaPleur/matrix-element-call-musicbot
cd matrix-element-call-musicbot

npm ci
# Some setups turn npm install scripts off (ignore-scripts=true). The crypto library needs its script
# to fetch the native library, so run it by hand then:
npm rebuild @matrix-org/matrix-sdk-crypto-nodejs --ignore-scripts=false
bun install --cwd call_worker --frozen-lockfile
python3 call_worker/patches/apply-pr768.py   # rtc-node fix for call audio E2EE, see docs/e2ee.md

cp config/config.example.toml config/config.toml
nano config/config.toml               # settings (optional, the defaults work)
                                      # e.g. [bot] scrobbler_events = true for the companion scrobbler
node src/setup.ts                     # login, cross-signing keys, call worker device

node src/main.ts
```

Exit code 78 means "not set up yet", "bad config" or "the access token was rejected": fix that or run `node src/setup.ts` again. To change setup's answers later, stop the bot and run `node src/setup.ts`: when everything is set up, it asks what to change.

Upgrading an install of the Python version: [Upgrading from the Python version](upgrading.md#upgrading-from-the-python-version).

## systemd user service

To keep it running, `~/.config/systemd/user/matrix-musicbot.service` (the name `rotate_access_token.ts --restart` restarts; adjust the paths to your clone and to where `node` is):

```ini
[Unit]
Description=Matrix Element Call musicbot
After=network-online.target
Wants=network-online.target

[Service]
WorkingDirectory=%h/matrix-element-call-musicbot
# yt-dlp is often in ~/.local/bin
Environment=PATH=%h/.local/bin:/usr/local/bin:/usr/bin
ExecStart=/usr/bin/node src/main.ts
Restart=on-failure
RestartSec=30
# 78: not set up, or the token was rejected; restarting cannot help
RestartPreventExitStatus=78

[Install]
WantedBy=default.target
```

```bash
systemctl --user enable --now matrix-musicbot
loginctl enable-linger "$USER"   # keep it running while you're logged out
```
