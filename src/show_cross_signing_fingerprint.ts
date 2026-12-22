// Print the bot's cross-signing master key fingerprint, for manual verification in Element.
//
//   node src/show_cross_signing_fingerprint.ts [--check-server]
import { existsSync, readFileSync } from "node:fs";
import { join } from "node:path";
import { DATA_DIR, SDK_DIR } from "./config.ts";
import { KEYS_FILE, b64, publicFromSeed, queryServer, unb64 } from "./cross_signing.ts";
import { errText } from "./log.ts";
import { credentialsExist, loadCredentials } from "./matrix.ts";

async function main(): Promise<void> {
  const path = join(DATA_DIR, KEYS_FILE);
  if (!existsSync(path)) throw new Error(`${path} not found. Has cross-signing been bootstrapped?`);
  const keys = JSON.parse(readFileSync(path, "utf8")) as { master_sk: string; master_pub?: string };
  const raw = publicFromSeed(unb64(keys.master_sk));
  const pub = b64(raw);
  const creds = credentialsExist(SDK_DIR) ? loadCredentials(SDK_DIR) : null;
  console.log(`Bot user_id:              ${creds?.user_id ?? ""}`);
  console.log(`Master key (base64):      ${pub}`);
  console.log(`Master key (grouped):     ${pub.match(/.{1,4}/g)!.join(" ")}`);
  console.log(`Master key (hex):         ${[...raw].map((x) => x.toString(16).padStart(2, "0").toUpperCase()).join(":")}`);
  if (keys.master_pub && keys.master_pub !== pub) {
    console.log(`\nWARNING: stored master_pub field (${keys.master_pub}) differs from derived public key!\nKeys file may be corrupt.`);
  } else console.log("\n✓ Derived public key matches stored master_pub field");

  if (!process.argv.includes("--check-server")) return;
  if (!creds) return console.log("\nSkipping server check: not logged in");
  console.log("\nChecking server...");
  const server = await queryServer(creds.homeserver, creds.access_token, creds.user_id);
  const all = server["master_keys"] as Record<string, { keys?: Record<string, string> }> | undefined;
  const serverPub = Object.values(all?.[creds.user_id]?.keys ?? {})[0];
  if (!serverPub) console.log("  WARNING: no master key found on server for this user_id");
  else if (serverPub === pub) console.log("  ✓ Local key matches server");
  else console.log(`  WARNING: mismatch! Server has: ${serverPub}\n  This means the bot's local keys are stale. Re-run the setup.`);
}

main().then(() => process.exit(0), (e) => {
  console.error(errText(e));
  process.exit(1);
});
