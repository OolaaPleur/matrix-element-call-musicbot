# Encryption details

[← README](../README.md)

## Room messages

Matrix room E2EE is fully supported: the bot (matrix-bot-sdk with the Rust crypto library) decrypts encrypted commands and encrypts its own messages. It signs its own device with the account's cross-signing keys (`data/cross_signing_keys.json`) on every start, so its messages don't show "encrypted by a device not verified by its owner".

The bot does not subscribe to other participants' tracks (`autoSubscribe: false`), so it never receives anyone's voice.

## Cross-signing keys

The bot signs its own device with the account's cross-signing keys, so its messages don't show "encrypted by a device not verified by its owner". `src/setup.ts` takes care of the keys:

- **The account was set up in Element** (the usual case: Element asked you to set up recovery when you created the account): setup asks for that **recovery key** to restore the keys.
- **A fresh account** with no keys yet: the bot creates them on first start.
- **Keys but no recovery key:** the bot can replace them, see below.

**After a reinstall** (or a lost `data/`), log the bot's old sessions out: in Element logged in as the bot, Settings → Sessions, sign out every session but the current ones (the bot's and the call worker's). Otherwise they can show as unverified sessions of the bot.

To restore the keys later (skipped in setup, lost `data/`), run this in the bot's directory and restart the bot:

```bash
node src/restore_keys.ts
docker compose run --rm -it musicbot node src/restore_keys.ts   # Docker
```

**No recovery key?** The bot can replace the account's keys, but only when asked to: start it once with `CROSS_SIGNING_ALLOW_RESET=1` (Docker: add it under `environment:` in `docker-compose.yml`, remove it afterwards). On homeservers with OAuth login (matrix.org) the log then shows a link: open it, log in as the bot, approve the reset, and restart the bot. Everyone who verified the bot has to verify it again.

### Verifying the bot (recommended)

Verification adds the green shield: it confirms to you that this bot is really yours. It takes a minute, by comparing emoji:

1. Log in to Element as the bot in a separate browser or a private window (e.g. [app.element.io](https://app.element.io)); skip this if the bot's account is still logged in from when you created it. If Element asks to verify that session, use the recovery key; **never choose "Reset"**, that would replace the keys the bot uses.
2. In your own Element, open the bot's profile → **Verify**.
3. Accept the request in the bot's session and check that both sides show the same emoji.
4. Done. You can log the bot's Element session out afterwards; the bot itself is not affected.

**Verifying without Element access to the bot's account:** `node src/show_cross_signing_fingerprint.ts` (Docker: `docker compose exec musicbot node src/show_cross_signing_fingerprint.ts`) prints the bot's master key to compare with the one Element shows (**Verify manually**, where your Element version offers it).

## Call audio E2EE

The call worker can encrypt the music like Element Call does (LiveKit SFrame, per-participant keys exchanged over Olm). `[worker] e2ee`:

- `"auto"` (default): on once the worker device exists, silently off before that;
- `true`: on, and says so in the room when it can't be;
- `false`: off.

It needs two things.

### 1. A device of its own

The keys travel as Olm-encrypted to-device messages, and the bot's own device belongs to the bot's Matrix library, so the worker logs in as a second device of the same account. `src/setup.ts` creates it (`data/worker_device.json`, mode 600). To create it later or replace it, stop the bot and run:

```bash
systemctl --user stop matrix-musicbot      # the script refuses while the bot runs
node src/create_worker_device.ts          # --replace for a new one
```

With Docker:

```bash
docker compose stop musicbot
docker compose run --rm -it musicbot node src/create_worker_device.ts
docker compose up -d
```

Its Olm identity is kept in `data/worker_crypto_store.v8` (matrix-js-sdk rust crypto on [fake-indexeddb](https://github.com/dumbmatter/fakeIndexedDB), snapshotted to disk; no native modules). The worker cross-signs it with `data/cross_signing_keys.json` on start.

### 2. A fix in `@livekit/rtc-node`

Released versions (1.2.x) can't take a key from the application ([livekit/node-sdks#768](https://github.com/livekit/node-sdks/pull/768)). The Docker image applies the fix at build time; on the host, apply it after every `bun install`:

```bash
python3 call_worker/patches/apply-pr768.py
```

The script patches the installed `dist/` files, is idempotent, and fails loudly on an rtc-node version it doesn't know. Drop it once a release contains #768.

The worker also moves its own frame cryptors to each new key index by hand (`FrameCryptor.setKeyIndex`), working around [livekit/rust-sdks#1676](https://github.com/livekit/rust-sdks/issues/1676) until a release ships [#1677](https://github.com/livekit/rust-sdks/pull/1677). `WORKER_E2EE_SET_KEY_INDEX=false` turns that off.

### "e2ee OFF, playing unencrypted"

If E2EE is on but can't work, the worker logs why, says so in the room (with `"auto"`, a missing worker device just means E2EE stays off, without a notice) and plays unencrypted:

| Reason | Fix |
|---|---|
| no `data/worker_device.json` | run `node src/create_worker_device.ts` |
| rtc-node not patched | `python3 call_worker/patches/apply-pr768.py` after `bun install` |
| device token rejected (401) or belongs to another device | `node src/create_worker_device.ts --replace` |
| crypto store unreadable (`worker_crypto_store.v8.unreadable` exists) | `node src/create_worker_device.ts --replace` |

A homeserver that is merely unreachable doesn't switch E2EE off: the worker start fails and is retried.
