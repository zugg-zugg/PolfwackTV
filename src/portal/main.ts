import { existsSync, readFileSync } from "node:fs";
import { beat, waitBeating } from "../core/heartbeat.ts";
import { databaseFile, env, loadSettings, mediaDir, snowflake } from "../core/config.ts";
import { Library } from "../core/library.ts";
import { loadSigningKey } from "../core/jwt.ts";
import { createLog } from "../core/log.ts";
import { Store } from "../core/store.ts";
import { Casino } from "../casino/casino.ts";
import { CasinoStore } from "../casino/store.ts";
import { securityFromEnv } from "../web/security.ts";
import { Discord } from "./discord.ts";
import { createPortalServer } from "./server.ts";
import { Viewers } from "./viewers.ts";

const log = createLog("portal");
beat(true, "starting");

const die = (error: unknown) => {
  log.fatal({ err: error }, "portal stopping, Docker will restart it");
  process.exit(1);
};
process.on("uncaughtException", die);
process.on("unhandledRejection", die);

/** Wrong settings can't be fixed by restarting, so stay up and report them instead. */
async function settingsWrong(error: unknown): Promise<never> {
  log.fatal({ err: error }, "portal settings are wrong: fix them in .env, then run docker compose up -d");
  for (;;) await waitBeating(60_000, false, `settings: ${(error as Error).message}`);
}

let config;
try {
  const publicUrl = new URL(env("PORTAL_PUBLIC_URL")).origin;
  const streamUrl = new URL(env("STREAM_URL")).toString();
  if (!streamUrl.startsWith("https:")) throw new Error("STREAM_URL must start with https://");
  const security = securityFromEnv(process.env, "PORTAL");
  // Default: answer only to the public address's host name.
  if (security.allowedHosts.size === 0) {
    security.allowedHosts = new Set([new URL(publicUrl).hostname, "localhost"]);
  }
  config = {
    publicUrl,
    streamUrl,
    security,
    clientId: snowflake("DISCORD_CLIENT_ID"),
    clientSecret: env("DISCORD_CLIENT_SECRET"),
    guildId: snowflake("GUILD_ID"),
    roleId: snowflake("WATCHER_ROLE_ID"),
    // Optional: the role that gets the Control Panel. Its holders also need the watcher role.
    adminRoleId: env("ADMIN_DISCORD_ROLE", "") ? snowflake("ADMIN_DISCORD_ROLE") : null,
    logDir: env("LOG_DIR", ""),
    tls: security.tls
      ? { cert: readFileSync(security.tls.cert), key: readFileSync(security.tls.key) }
      : undefined,
  };
} catch (error) {
  await settingsWrong(error);
}
const c = config!;

const store = new Store(databaseFile());
const discord = new Discord({
  clientId: c.clientId,
  clientSecret: c.clientSecret,
  redirectUri: `${c.publicUrl}/auth/callback`,
  guildId: c.guildId,
});
const server = createPortalServer({
  store,
  discord,
  viewers: new Viewers({ store, discord, roleId: c.roleId, adminRoleId: c.adminRoleId, secret: c.clientSecret, log }),
  key: loadSigningKey(env("SIGNING_KEY_FILE", "/data/portal-signing-key.pem")),
  settings: loadSettings(),
  log,
  publicUrl: c.publicUrl,
  streamUrl: c.streamUrl,
  security: c.security,
  tls: c.tls,
  logDir: c.logDir || undefined,
  // Its own database: kept apart from the streamer's, and from the Discord economy until January.
  casino: new Casino({ store: new CasinoStore(env("CASINO_DATABASE_FILE", "/data/casino.db")), log }),
  // Read-only, and only listed: the Control Panel searches it to build playlists.
  library: existsSync(mediaDir()) ? new Library(mediaDir(), () => store.libraryRoots()) : undefined,
});

// The heartbeat proves the event loop and the database both still respond.
setInterval(() => {
  store.player();
  beat(true, "serving");
}, 10_000);

const port = Number(env("PORTAL_LISTEN_PORT", "8080"));
server.listen(port, () =>
  log.info(
    { port, publicUrl: c.publicUrl, streamUrl: c.streamUrl, allowedHosts: [...c.security.allowedHosts] },
    "portal ready",
  ),
);

for (const signal of ["SIGTERM", "SIGINT"] as const) {
  process.once(signal, () => {
    log.info("stopping");
    server.close();
    server.closeAllConnections();
    store.close();
    process.exit(0);
  });
}
