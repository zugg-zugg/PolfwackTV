import { beat, waitBeating } from "../core/heartbeat.ts";
import { databaseFile, env, loadSettings, mediaDir, snowflake } from "../core/config.ts";
import { Library } from "../core/library.ts";
import { createLog } from "../core/log.ts";
import { Store } from "../core/store.ts";
import { DiscordOutput } from "./discord-output.ts";
import { connectDelay } from "./failures.ts";
import { probe } from "./ffmpeg.ts";
import { Player } from "./player.ts";

/** Running this long counts as recovered. */
const STABLE_MS = 5 * 60_000;

const log = createLog("streamer");
beat(true, "starting");

// Any unexpected error: exit and let Docker start a clean process.
const die = (error: unknown) => {
  log.fatal({ err: error }, "streamer stopping, Docker will restart it");
  process.exit(1);
};
process.on("uncaughtException", die);
process.on("unhandledRejection", die);

const settings = loadSettings();
const token = env("STREAMER_USER_TOKEN");
const guildId = snowflake("GUILD_ID");
const channelId = snowflake("VOICE_CHANNEL_ID");
const store = new Store(databaseFile());
const output = new DiscordOutput(settings, log);

const stop = new AbortController();
for (const signal of ["SIGTERM", "SIGINT"] as const) {
  process.once(signal, () => {
    log.info("stopping");
    stop.abort();
    store.setCrashes(0); // a deliberate stop is not a crash
    setTimeout(() => process.exit(0), 5_000); // in case something hangs
  });
}

// Counted before connecting and cleared once stable, so even a native crash adds to the delay.
const crashes = store.crashes();
store.setCrashes(crashes + 1);
const delay = connectDelay(crashes);
if (delay > 0) {
  log.warn({ crashes, delayMs: delay }, "recent failures: waiting before connecting");
  store.reportStreamer("reconnecting");
  await Promise.race([
    waitBeating(delay, true, "waiting to reconnect"),
    new Promise((r) => stop.signal.addEventListener("abort", r)),
  ]);
  if (stop.signal.aborted) process.exit(0);
}

store.reportStreamer("connecting");
// connect() has its own time limits, which add up to more than the heartbeat allows.
const connecting = setInterval(() => beat(true, "connecting"), 5_000);
let userId: string;
try {
  userId = await output.connect(token, guildId, channelId);
} catch (error) {
  if ((error as { code?: string }).code === "TOKEN_INVALID") {
    // Retrying a rejected token can only make things worse. Wait for the owner.
    log.fatal("Discord rejected STREAMER_USER_TOKEN: update .env, then run docker compose up -d");
    store.reportStreamer("login rejected");
    store.setCrashes(0);
    while (!stop.signal.aborted) await waitBeating(60_000, false, "user token rejected");
    process.exit(0);
  }
  throw error;
} finally {
  clearInterval(connecting);
}
log.info({ userId }, "live");
store.streamerStarted();
setTimeout(() => store.setCrashes(0), STABLE_MS).unref();

let reported = 0;
let lastStatus = "";
const player = new Player({
  store,
  library: new Library(mediaDir(), () => store.libraryRoots()),
  output,
  log,
  probe,
  onAlive(status) {
    beat(true, status);
    if (status === lastStatus && Date.now() - reported < 5_000) return;
    lastStatus = status;
    reported = Date.now();
    store.reportStreamer(status, userId);
  },
});
await player.run(stop.signal);
store.reportStreamer("stopped");
output.disconnect();
store.close();
setTimeout(() => process.exit(0), 500); // let the leave message go out
