// Reissue the bot's Matrix access token without creating a new device: logs in with the password and the
// SAME device ID, so the homeserver invalidates the old token while the device and its E2EE keys stay.
// Saves the new token in data/bot-sdk/credentials.json and never prints it. Restart the bot afterwards;
// with --restart it restarts the systemd user unit matrix-musicbot.
//
//   node src/rotate_access_token.ts [--restart]
//   docker compose run --rm -it musicbot node src/rotate_access_token.ts   # then: docker compose restart
import { execFileSync } from "node:child_process";
import { login, request } from "./account.ts";
import { SDK_DIR } from "./config.ts";
import { errText } from "./log.ts";
import { credentialsExist, loadCredentials, saveCredentials } from "./matrix.ts";
import { ask } from "./prompt.ts";

const SERVICE = "matrix-musicbot.service";

async function main(): Promise<void> {
  const args = process.argv.slice(2);
  if (args.some((a) => a !== "--restart")) throw new Error("usage: node src/rotate_access_token.ts [--restart]");
  if (!credentialsExist(SDK_DIR)) throw new Error("No login in data/bot-sdk/: run node src/setup.ts");
  const creds = loadCredentials(SDK_DIR);
  console.log(`${creds.user_id}, device ${creds.device_id}`);
  const password = process.env["MUSICBOT_BOT_PASSWORD"] || (await ask("Bot password: ", true));
  const reply = await login(creds.homeserver, creds.user_id, password, { deviceId: creds.device_id });
  if (reply.device_id !== creds.device_id) {
    throw new Error(`Server returned another device (${reply.device_id}); nothing changed. Log that device out in Element.`);
  }
  saveCredentials(SDK_DIR, { ...creds, access_token: reply.access_token });
  console.log("data/bot-sdk/credentials.json updated");
  const who = await request("GET", `${creds.homeserver}/_matrix/client/v3/account/whoami`, { token: reply.access_token });
  console.log(`whoami: ${String(who["user_id"])} device ${String(who["device_id"])}`);
  if (args.includes("--restart")) {
    execFileSync("systemctl", ["--user", "restart", SERVICE], { stdio: "inherit" });
    console.log(`${SERVICE} restarted`);
  } else console.log("Restart the bot to use the new token.");
}

main().then(() => process.exit(0), (e) => {
  console.error(errText(e));
  process.exit(1);
});
