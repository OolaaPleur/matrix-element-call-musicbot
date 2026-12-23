# Data, backups and the access token

[← README](../README.md)

Everything the bot keeps lives in `data/` (the `musicbot_data` volume with Docker). Back it up; the crypto files can't be recreated without side effects:

| File | What it is | If it's lost |
|---|---|---|
| `bot-sdk/` | The bot's login (`credentials.json`: access token, device) and its E2EE keys and sync position | Run `src/setup.ts` again: a new device, which can't read older messages |
| `credentials.json` | The bot's account (homeserver, user ID) and the users who may invite it | Run `src/setup.ts` again |
| `cross_signing_keys.json` | Private cross-signing keys | New devices stay unsigned until you restore the keys (recovery key) or replace them; see [e2ee.md](e2ee.md#cross-signing-keys) |
| `worker_device.json`, `worker_crypto_store.v8` | The call worker's device and its E2EE keys | No call audio E2EE until `create_worker_device.ts --replace` |
| `saved_queues.json`, `room_languages.json` | Saved queues, per-room languages | Gone, nothing else breaks |
| `playback_state.json` | Current track, position and queue per room, and "now playing" messages still to be marked as played | The bot forgets where it was |
| `yt-dlp/` | Newer yt-dlp releases the bot downloaded | Downloaded again |

`previous-account-<date>/` holds the old account's keys and devices after the setup switched the bot to another account, `previous-device-<date>/` the keys of a device that was logged out. Nothing reads them; delete them once the bot works.

After an [upgrade from the Python version](../README.md#upgrading-from-the-python-version), `crypto_store/`, `device_id` and the token in `credentials.json` are the Python bot's. The new version doesn't use them; they are there to go back, and can be deleted once you won't.

Downloaded tracks go to `cache/audio` (`paths.audio_dir`; the `musicbot_cache` volume with Docker). They are kept across restarts and re-downloadable, so leave them out of backups.

Back up while the bot is stopped: the crypto store in `bot-sdk/` is an SQLite database, a copy taken mid-write may not open. Restoring one device's crypto store into a second running copy of the bot breaks E2EE for both: never run two copies with the same access token.

## Rotating the access token

`src/rotate_access_token.ts` logs in with the password and the same device ID, so the old token stops working while the device and its keys stay. It saves the new token in `data/bot-sdk/credentials.json` (never prints it); restart the bot afterwards (`--restart` restarts the `matrix-musicbot` systemd user unit).

```bash
node src/rotate_access_token.ts --restart
```

With Docker:

```bash
docker compose run --rm -it musicbot node src/rotate_access_token.ts
docker compose restart
```
