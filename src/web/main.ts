import { existsSync, readFileSync, statSync } from "node:fs";
import type { Server as HttpsServer } from "node:https";
import { beat, waitBeating } from "../core/heartbeat.ts";
import { databaseFile, env, mediaDir } from "../core/config.ts";
import { Library } from "../core/library.ts";
import { createLog } from "../core/log.ts";
import { Store } from "../core/store.ts";
import { Auth, MIN_PASSWORD_LENGTH } from "./auth.ts";
import { securityFromEnv } from "./security.ts";
import { createWebServer } from "./server.ts";
import { PlaylistSync } from "./sync.ts";

const RESCAN_MS = 5 * 60_000;
const SYNC_MS = 15_000;
/** Certificates are renewed in place (Tailscale and Let's Encrypt both do), so look for new ones. */
const CERT_CHECK_MS = 3600_000;
const HISTORY_KEPT_MS = 180 * 24 * 3600_000;

const log = createLog("web");
beat(true, "starting");

const die = (error: unknown) => {
  log.fatal({ err: error }, "web stopping, Docker will restart it");
  process.exit(1);
};
process.on("uncaughtException", die);
process.on("unhandledRejection", die);

const store = new Store(databaseFile());
const password = process.env.WEB_PASSWORD ?? "";
if (password.length < MIN_PASSWORD_LENGTH) {
  // Restarting can't fix this, so stay up and report it instead of crash-looping.
  log.fatal(`WEB_PASSWORD must be at least ${MIN_PASSWORD_LENGTH} characters: set it in .env`);
  for (;;) await waitBeating(60_000, false, "WEB_PASSWORD too short");
}

// Wrong settings can't be fixed by restarting either.
let security: ReturnType<typeof securityFromEnv>;
let tls: { cert: Buffer; key: Buffer } | undefined;
const readTls = () =>
  security.tls ? { cert: readFileSync(security.tls.cert), key: readFileSync(security.tls.key) } : undefined;
try {
  security = securityFromEnv();
  tls = readTls();
} catch (error) {
  log.fatal({ err: error }, "web security settings are wrong: fix them in .env");
  for (;;) await waitBeating(60_000, false, `settings: ${(error as Error).message}`);
}

const library = new Library(mediaDir(), () => store.libraryRoots());
let scannedAt: number | null = null;
const rescan = async () => {
  try {
    const files = await library.scan();
    scannedAt = Date.now();
    const changed = store.refreshFolderPlaylists(files);
    if (changed.length > 0) {
      log.info({ playlists: changed }, "updated playlists that follow a folder");
      void sync?.run();
    }
  } catch (error) {
    log.error({ err: error }, "could not read the media folder");
  }
};

const host = {
  media: process.env.HOST_MEDIA_PATH?.trim() || undefined,
  playlists: process.env.HOST_PLAYLISTS_PATH?.trim() || undefined,
};
const playlistsDir = process.env.PLAYLISTS_DIR?.trim();
const sync =
  playlistsDir && existsSync(playlistsDir)
    ? new PlaylistSync({ store, library, log, dir: playlistsDir, host })
    : null;
if (playlistsDir && !sync) log.warn({ dir: playlistsDir }, "playlist folder not found: sync is off");

const server = createWebServer({
  store,
  library,
  auth: new Auth(store, password),
  log,
  sync,
  logDir: process.env.LOG_DIR?.trim() || null,
  host,
  rescan,
  scannedAt: () => scannedAt,
  security,
  tls,
});

if (security.tls) {
  const paths = security.tls;
  const stamp = () => `${statSync(paths.cert).mtimeMs}/${statSync(paths.key).mtimeMs}`;
  let loaded = stamp();
  setInterval(() => {
    try {
      if (stamp() === loaded) return;
      (server as HttpsServer).setSecureContext({ ...readTls()!, minVersion: "TLSv1.2" });
      loaded = stamp();
      log.info("loaded the renewed HTTPS certificate");
    } catch (error) {
      log.error({ err: error }, "could not load the renewed HTTPS certificate: still using the old one");
    }
  }, CERT_CHECK_MS);
}

await rescan();
log.info({ videos: library.files.length }, "library scanned");
setInterval(rescan, RESCAN_MS);

if (sync) {
  void sync.run();
  setInterval(() => void sync.run(), SYNC_MS);
}

const prune = () => store.prune(Date.now() - HISTORY_KEPT_MS);
prune();
setInterval(prune, 24 * 3600_000);

// The heartbeat proves the event loop and the database both still respond.
setInterval(() => {
  store.player();
  beat(true, "serving");
}, 10_000);

const port = Number(env("WEB_LISTEN_PORT", "8080"));
server.listen(port, () =>
  log.info(
    {
      port,
      https: security.tls !== null,
      trustedProxies: [...security.trustedProxies],
      allowedHosts: [...security.allowedHosts],
    },
    "web page ready",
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
