// Create the call worker's own Matrix device (needed for call audio E2EE). src/setup.ts does this as part
// of the first setup; run this to create the device later or replace it. Stop the bot first: a running
// worker would write the old device's crypto store back after it was removed.
//
//   node src/create_worker_device.ts            # once
//   node src/create_worker_device.ts --replace  # new device; logs the old one out
//
// Docker: docker compose stop musicbot && docker compose run --rm -it musicbot node src/create_worker_device.ts
import { botProcesses, createWorkerDevice, WORKER_DEVICE_NAME } from "./account.ts";
import { DATA_DIR, SDK_DIR } from "./config.ts";
import { errText } from "./log.ts";
import { credentialsExist, loadCredentials } from "./matrix.ts";
import { ask } from "./prompt.ts";

async function main(): Promise<void> {
  const args = process.argv.slice(2);
  const unknown = args.filter((a) => a !== "--replace" && a !== "--force");
  if (unknown.length) throw new Error(`usage: node src/create_worker_device.ts [--replace] [--force]`);
  const running = botProcesses();
  if (running.length && !args.includes("--force")) throw new Error(`the bot seems to be running (pid ${running.join(", ")}); stop it first or pass --force`);
  if (!credentialsExist(SDK_DIR)) throw new Error("The bot isn't set up yet: run node src/setup.ts");
  const creds = loadCredentials(SDK_DIR);
  console.log(`${creds.user_id}: creating a new device '${WORKER_DEVICE_NAME}'`);
  const password = process.env["MUSICBOT_BOT_PASSWORD"] || (await ask("Bot password: ", true));
  const id = await createWorkerDevice(DATA_DIR, creds.homeserver, creds.user_id, password, { replace: args.includes("--replace") });
  console.log(`Worker device ${id} written to data/worker_device.json. Restart the bot.`);
}

main().then(() => process.exit(0), (e) => {
  console.error(errText(e));
  process.exit(1);
});
