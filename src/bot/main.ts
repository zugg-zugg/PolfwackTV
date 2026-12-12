import { beat, waitBeating } from "../core/heartbeat.ts";
import { Client, DiscordjsError, DiscordjsErrorCodes, Events, GatewayIntentBits, Status } from "discord.js";
import { databaseFile, env, loadSettings, mediaDir, snowflake } from "../core/config.ts";
import { Library } from "../core/library.ts";
import { createLog } from "../core/log.ts";
import { Store } from "../core/store.ts";
import {
  type BotDeps,
  definitions,
  handleAutocomplete,
  handleCommand,
  listenerIds,
} from "./commands.ts";
import { postReports } from "./reports.ts";

const RESCAN_MS = 5 * 60_000;
const REPORTS_MS = 5_000;
const REPORT_WARN_MS = 10 * 60_000;
const MAX_OFFLINE_MS = 5 * 60_000;

const log = createLog("bot");
beat(true, "starting");

const die = (error: unknown) => {
  log.fatal({ err: error }, "bot stopping, Docker will restart it");
  process.exit(1);
};
process.on("uncaughtException", die);
process.on("unhandledRejection", die);

const token = env("BOT_TOKEN");
const guildId = snowflake("GUILD_ID");
const store = new Store(databaseFile());
const deps: BotDeps = {
  store,
  library: new Library(mediaDir(), () => store.libraryRoots()),
  settings: loadSettings(),
  log,
  voiceChannelId: snowflake("VOICE_CHANNEL_ID"),
  controlChannelId: process.env.CONTROL_CHANNEL_ID?.trim() ? snowflake("CONTROL_CHANNEL_ID") : "",
  djRoleId: process.env.DJ_ROLE_ID?.trim() ?? "",
};
// Optional: where reports from the watch portal are posted.
const reportChannelId = process.env.REPORT_CHANNEL_ID?.trim() ? snowflake("REPORT_CHANNEL_ID") : "";

const scan = () =>
  deps.library
    .scan()
    .then((files) => store.refreshFolderPlaylists(files))
    .catch((error) => log.error({ err: error }, "could not read the media folder"));
void scan().then(() => log.info({ videos: deps.library.files.length }, "library scanned"));
setInterval(scan, RESCAN_MS);

const client = new Client({
  intents: [GatewayIntentBits.Guilds, GatewayIntentBits.GuildVoiceStates],
  allowedMentions: { parse: [] }, // file names must never ping anyone
});

client.once(Events.ClientReady, async () => {
  const guild = await client.guilds.fetch(guildId);
  await guild.commands.set(definitions);
  log.info({ guild: guild.name }, "ready");
  reportViewers();
});

client.on(Events.InteractionCreate, async (i) => {
  try {
    if (!i.inCachedGuild() || i.guildId !== guildId) return;
    if (i.isAutocomplete()) await handleAutocomplete(i, deps);
    else if (i.isChatInputCommand()) await handleCommand(i, deps);
  } catch (error) {
    log.warn({ err: error }, "could not answer an interaction"); // usually expired
  }
});
client.on(Events.Error, (error) => log.error({ err: error }, "Discord client error"));

// For the web page: whether the bot is up, and how many people are watching.
const reportViewers = () => {
  const guild = client.guilds.cache.get(guildId);
  if (guild) deps.store.reportBot(listenerIds(guild, deps));
};
client.on(Events.VoiceStateUpdate, (before, after) => {
  if (before.channelId === deps.voiceChannelId || after.channelId === deps.voiceChannelId)
    reportViewers();
});
setInterval(() => {
  if (client.ws.status === Status.Ready) reportViewers();
}, 30_000);

// Reports made on the watch portal, posted to the report channel.
let reportWarnedAt = 0;
let posting = false;
if (reportChannelId) {
  setInterval(async () => {
    if (posting || client.ws.status !== Status.Ready) return;
    posting = true;
    try {
      const channel = await client.channels.fetch(reportChannelId);
      if (!channel?.isSendable()) throw new Error("the bot can't send messages in REPORT_CHANNEL_ID");
      await postReports(store, (text) => channel.send({ content: text, allowedMentions: { parse: [] } }));
    } catch (error) {
      // Kept for the next try. Warn now and then, not every few seconds.
      if (Date.now() - reportWarnedAt > REPORT_WARN_MS) {
        reportWarnedAt = Date.now();
        log.warn({ err: error }, "could not post reports to Discord: check REPORT_CHANNEL_ID and the bot's Send Messages permission there");
      }
    } finally {
      posting = false;
    }
  }, REPORTS_MS);
}

// discord.js reconnects by itself. Restart only if that has not worked for a while.
let onlineAt = Date.now();
setInterval(() => {
  const online = client.ws.status === Status.Ready;
  if (online) onlineAt = Date.now();
  else if (Date.now() - onlineAt > MAX_OFFLINE_MS) die(new Error("offline for 5 minutes"));
  beat(online, online ? "online" : "connecting to Discord");
}, 10_000);

for (const signal of ["SIGTERM", "SIGINT"] as const) {
  process.once(signal, async () => {
    log.info("stopping");
    await client.destroy();
    deps.store.close();
    process.exit(0);
  });
}

try {
  await client.login(token);
} catch (error) {
  if (!(error instanceof DiscordjsError) || error.code !== DiscordjsErrorCodes.TokenInvalid)
    throw error;
  log.fatal("Discord rejected BOT_TOKEN: update .env, then run docker compose up -d");
  for (;;) {
    onlineAt = Date.now();
    await waitBeating(60_000, false, "bot token rejected");
  }
}
