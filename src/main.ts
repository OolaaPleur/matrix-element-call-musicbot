// matrix-element-call-musicbot: plays music into Element Call, controlled by chat commands.
import { IntegratedBot } from "./bot.ts";
import { ConfigError, DATA_DIR, ROOT, SDK_DIR, fromRoot, loadConfig, requireLogin } from "./config.ts";
import { ensureCrossSigning } from "./cross_signing.ts";
import { errText, makeLogger, setupLogging } from "./log.ts";
import { credentialsExist, credentialsPath, openSession, setupSdkLogging } from "./matrix.ts";

const log = makeLogger("main");

setupLogging({ level: "INFO" });
setupSdkLogging();

// 78 (EX_CONFIG): systemd must not restart-loop on something only the user can fix (RestartPreventExitStatus=78)
const EX_CONFIG = 78;
let bot: IntegratedBot | null = null;
let shuttingDown = false;

async function shutdown(code: number, reason: string): Promise<void> {
  if (shuttingDown) return;
  shuttingDown = true;
  log.info(`Shutting down... (${reason})`);
  setTimeout(() => process.exit(code || 1), 45_000).unref();
  try {
    await bot?.stop();
  } catch (e) {
    log.exception("error while stopping", e);
  }
  process.exit(code);
}

process.on("SIGTERM", () => void shutdown(0, "SIGTERM"));
process.on("SIGINT", () => void shutdown(0, "SIGINT"));
process.on("uncaughtException", (e) => {
  log.exception("uncaught exception", e);
  void shutdown(1, "uncaught exception");
});
process.on("unhandledRejection", (e) => log.error(`unhandled rejection: ${errText(e)}`));

async function main(): Promise<void> {
  let config;
  try {
    config = loadConfig();
    if (!credentialsExist(SDK_DIR)) {
      throw new ConfigError(`No login at ${credentialsPath(SDK_DIR)}. Run the setup first: ${process.env["BOT_IN_DOCKER"] ? "docker compose run --rm -it musicbot node src/setup.ts" : "node src/setup.ts"} (see "Upgrading from the Python version" in the README if you ran the Python bot before).`);
    }
    requireLogin(config);
  } catch (e) {
    log.error(e instanceof ConfigError ? e.message : `bad configuration: ${errText(e)}`);
    return void (await shutdown(EX_CONFIG, "configuration"));
  }
  setupLogging({
    level: config.LOG_LEVEL,
    file: fromRoot(config.LOG_FILE),
    ...(config.CLEAN_LOG_ENABLED ? { cleanFile: fromRoot(config.CLEAN_LOG_FILE) } : {}),
    filterNoise: config.CLEAN_LOG_FILTER_MATRIXRTC_NOISE,
    maxBytes: config.LOG_MAX_BYTES,
    backups: config.LOG_BACKUPS,
  });

  const matrix = openSession(SDK_DIR);
  matrix.onFatal = (reason) => void shutdown(EX_CONFIG, reason); // 401: restarting cannot help, log in again
  bot = new IntegratedBot(config, matrix, {
    dataDir: DATA_DIR,
    workerRoot: process.env["MUSICBOT_WORKER_ROOT"] || ROOT,
  });
  const { MATRIX_HOMESERVER: homeserver, MATRIX_USER_ID: userId, MATRIX_ACCESS_TOKEN: token } = config;
  await bot.start(() => ensureCrossSigning({ homeserver, token, userId, deviceId: matrix.deviceId, dataDir: DATA_DIR }));
}

main().catch((e) => {
  if (shuttingDown) return;
  log.exception("startup failed", e);
  void shutdown((e as { statusCode?: number }).statusCode === 401 ? EX_CONFIG : 1, "startup failed");
});
