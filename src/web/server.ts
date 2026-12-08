import { readdirSync, readFileSync } from "node:fs";
import { readdir, realpath, stat } from "node:fs/promises";
import { createServer, type IncomingMessage, type Server, type ServerResponse } from "node:http";
import { createServer as createHttpsServer } from "node:https";
import { extname, join, relative, sep } from "node:path";
import { z } from "zod";
import { inFolder, type Library, title } from "../core/library.ts";
import type { Log } from "../core/log.ts";
import { type Store, WEB_USER } from "../core/store.ts";
import type { Auth } from "./auth.ts";
import { readLogs, SERVICES } from "./logs.ts";
import { type HostPaths, resolveM3u, validPlaylistName, writeM3u } from "./m3u.ts";
import { type Client, clientOf, hostAllowed, NO_SECURITY, type Security } from "./security.ts";
import type { PlaylistSync } from "./sync.ts";

export interface WebDeps {
  store: Store;
  library: Library;
  auth: Auth;
  log: Log;
  /** null when no playlist folder is set up. */
  sync: PlaylistSync | null;
  /** Where the services write their logs. null = log history is off. */
  logDir: string | null;
  host: HostPaths;
  /** Rescans the media folder. */
  rescan: () => Promise<void>;
  scannedAt: () => number | null;
  publicDir?: string;
  /** HTTPS, proxies and host names. Default: none of them. */
  security?: Security;
  /** The certificate and key contents, when `security.tls` is set. */
  tls?: { cert: Buffer | string; key: Buffer | string };
}

const DAY_MS = 24 * 3600_000;
const MAX_BODY_BYTES = 4 * 1024 * 1024;
const SEARCH_LIMIT = 200;
const FOLDER_FILES_LIMIT = 2000;
/** Most videos one request may add to the queue or a playlist. */
const BULK_LIMIT = 50_000;
/** The streamer reports every 5 seconds, the bot every 30. */
const STREAMER_ONLINE_MS = 30_000;
const BOT_ONLINE_MS = 90_000;

/** Browsers that have seen the page over HTTPS refuse plain HTTP to it for a year. */
const HSTS = "max-age=31536000";
const SECURITY_HEADERS = {
  "Content-Security-Policy":
    "default-src 'self'; script-src 'self'; style-src 'self'; img-src 'self' data:; " +
    "connect-src 'self'; frame-ancestors 'none'; base-uri 'none'; form-action 'self'",
  "X-Frame-Options": "DENY",
  "X-Content-Type-Options": "nosniff",
  "Referrer-Policy": "no-referrer",
  "Cross-Origin-Opener-Policy": "same-origin",
};

const TYPES: Record<string, string> = {
  ".html": "text/html; charset=utf-8",
  ".js": "text/javascript; charset=utf-8",
  ".css": "text/css; charset=utf-8",
  ".svg": "image/svg+xml",
};

class HttpError extends Error {
  readonly status: number;
  constructor(status: number, message: string) {
    super(message);
    this.status = status;
  }
}

/** A response that is not JSON, or that sets headers. */
class Raw {
  readonly status: number;
  readonly headers: Record<string, string>;
  readonly body: string;
  constructor(status: number, headers: Record<string, string>, body: string) {
    this.status = status;
    this.headers = headers;
    this.body = body;
  }
}

interface Ctx {
  req: IncomingMessage;
  client: Client;
  url: URL;
  body: unknown;
}

type Handler = (ctx: Ctx) => unknown;

// ---- request bodies ----

const playlistName = z
  .string()
  .trim()
  .refine(validPlaylistName, "Use 1-100 characters, without / \\ : * ? \" < > | or a leading dot.");
const libraryPath = z.string().min(1).max(4096);
/**
 * A folder inside the media folder, as "TV/Show". Backslashes and outer slashes
 * are tidied. "." and ".." are refused, so it can't point outside.
 */
const folderPath = z
  .string()
  .max(4096)
  .transform((s) => s.trim().replaceAll("\\", "/").replace(/^\/+|\/+$/g, "").replace(/\/{2,}/g, "/"))
  .refine((s) => s.split("/").every((part) => part !== "." && part !== ".."), "That folder name isn't allowed.");
const nonEmptyFolder = folderPath.refine((s) => s !== "", "Choose a folder.");
const Bodies = {
  login: z.object({ password: z.string().max(1024) }),
  player: z.discriminatedUnion("action", [
    z.object({ action: z.enum(["pause", "resume", "skip"]) }),
    z.object({ action: z.literal("play"), path: libraryPath }),
  ]),
  add: z.union([
    z.object({ path: libraryPath }),
    z.object({ paths: z.array(libraryPath).min(1).max(BULK_LIMIT) }),
  ]),
  append: z.object({ name: z.string(), paths: z.array(libraryPath).min(1).max(BULK_LIMIT) }),
  follow: z.object({ name: z.string(), folder: nonEmptyFolder.nullable() }),
  roots: z.object({ roots: z.array(nonEmptyFolder).max(100) }),
  id: z.object({ id: z.int() }),
  move: z.object({ id: z.int(), index: z.int().min(0) }),
  create: z.object({
    name: playlistName,
    items: z.array(libraryPath).max(BULK_LIMIT).default([]),
    folder: nonEmptyFolder.optional(),
  }),
  items: z.object({ name: z.string(), items: z.array(libraryPath).max(BULK_LIMIT) }),
  name: z.object({ name: z.string() }),
  rename: z.object({ name: z.string(), to: playlistName }),
  load: z.object({ name: z.string().nullable() }),
  import: z.object({
    name: playlistName,
    text: z.string().max(MAX_BODY_BYTES),
    replace: z.boolean().default(false),
  }),
  flag: z.object({ path: z.string() }),
  clearFlags: z.object({ path: z.string().optional() }),
};

function parse<T extends z.ZodType>(schema: T, body: unknown): z.infer<T> {
  const result = schema.safeParse(body);
  if (!result.success) {
    throw new HttpError(400, result.error.issues.map((i) => i.message).join("; "));
  }
  return result.data;
}

/** The web server: a JSON API under /api, and the page's own files. */
export function createWebServer(deps: WebDeps): Server {
  const { store, library, auth, log } = deps;
  const security = deps.security ?? NO_SECURITY;
  if (security.tls && !deps.tls) throw new Error("security.tls is set, but no certificate was given");
  const files = loadPublicFiles(deps.publicDir ?? join(import.meta.dirname, "public"));

  // Media paths from the browser must be files the library scan found.
  let knownFor: string[] | undefined;
  let known = new Set<string>();
  const check = (path: string) => {
    if (knownFor !== library.files) {
      knownFor = library.files;
      known = new Set(knownFor);
    }
    if (!known.has(path)) throw new HttpError(400, "That video is not in the library.");
    return path;
  };
  const blockedSet = () => new Set(store.flags().filter((f) => f.blocked).map((f) => f.path));
  const video = (path: string, blocked: Set<string>) => ({
    path,
    title: title(path),
    blocked: blocked.has(path),
  });
  const playlistExists = (name: string) => {
    const p = store.playlistInfo().find((i) => i.name.toLowerCase() === name.toLowerCase());
    if (!p) throw new HttpError(404, "There is no playlist with that name.");
    return p;
  };
  const fixedList = (p: { folder: string | null }) => {
    if (p.folder !== null) {
      throw new HttpError(409, `This playlist follows the folder "${p.folder}". Stop following it to edit it by hand.`);
    }
  };
  const videosIn = (folder: string) => {
    const paths = inFolder(library.files, folder);
    if (paths.length === 0) throw new HttpError(400, "There are no videos in that folder.");
    return paths;
  };
  /** A real folder inside the media folder, not reached through a link that leads outside it. */
  const mediaFolder = async (folder: string) => {
    const root = await realpath(library.root);
    let real: string;
    try {
      real = await realpath(join(library.root, folder));
      if (!(await stat(real)).isDirectory()) throw new Error("not a folder");
    } catch {
      throw new HttpError(404, `There is no folder "${folder}" in the media folder.`);
    }
    if (real !== root && !real.startsWith(root + sep)) {
      throw new HttpError(400, "That folder is outside the media folder.");
    }
  };
  const changed = (action: string, data: object = {}) => {
    log.info({ source: "web", action, ...data }, `web: ${action}`);
  };
  const syncSoon = () => void deps.sync?.run();

  const routes: Record<string, Handler> = {
    "GET /api/session": ({ req }) => ({ authenticated: auth.check(req.headers.cookie) }),

    "POST /api/login": ({ client, body }) => {
      const { password } = parse(Bodies.login, body);
      const { address } = client;
      const result = auth.login(address, password, client.secure);
      if (result.ok) {
        log.info({ source: "web", address }, "web: logged in");
        return new Raw(200, { "Set-Cookie": result.cookie }, JSON.stringify({ ok: true }));
      }
      log.warn({ source: "web", address }, "web: wrong password");
      if (result.retryAfterS !== undefined) {
        throw new HttpError(429, `Too many attempts. Try again in ${result.retryAfterS} seconds.`);
      }
      throw new HttpError(401, "Wrong password.");
    },

    "POST /api/logout": ({ req, client }) =>
      new Raw(200, { "Set-Cookie": auth.logout(req.headers.cookie, client.secure) }, JSON.stringify({ ok: true })),

    "GET /api/status": () => {
      const now = Date.now();
      const player = store.player();
      const streamer = store.streamer();
      const bot = store.bot();
      return {
        now,
        player: { ...player, title: player.path === null ? null : title(player.path) },
        streamer: { ...streamer, online: now - streamer.seenAt < STREAMER_ONLINE_MS },
        bot: { ...bot, online: now - bot.seenAt < BOT_ONLINE_MS },
        queueLength: store.queue().length,
        blocked: blockedSet().size,
        library: { videos: library.files.length, scannedAt: deps.scannedAt() },
        sync: deps.sync?.status ?? null,
      };
    },

    "POST /api/player": ({ body }) => {
      const input = parse(Bodies.player, body);
      if (input.action === "play") {
        if (!store.playNow(check(input.path), WEB_USER)) {
          throw new HttpError(409, "That video is flagged as broken. Unblock it first.");
        }
        changed("play", { path: input.path });
        return { ok: true };
      }
      if (input.action === "skip") {
        const now = store.player();
        if (now.path === null) throw new HttpError(409, "Nothing is playing.");
        store.advance(now.playId, "skipped");
      } else {
        store.setPaused(input.action === "pause");
      }
      changed(input.action);
      return { ok: true };
    },

    "GET /api/queue": () => {
      const blocked = blockedSet();
      return store.queue().map((q) => ({
        id: q.id,
        ...video(q.path, blocked),
        addedBy: q.addedBy,
        auto: q.addedBy === null,
      }));
    },

    "POST /api/queue/add": ({ body }) => {
      const input = parse(Bodies.add, body);
      if ("path" in input) {
        if (!store.enqueue(check(input.path), WEB_USER)) {
          throw new HttpError(409, "That video is flagged as broken. Unblock it first.");
        }
        changed("queue add", { path: input.path });
        return { added: 1, skipped: 0 };
      }
      const paths = input.paths.map(check);
      const added = paths.filter((p) => store.enqueue(p, WEB_USER)).length;
      changed("queue add", { videos: added });
      return { added, skipped: paths.length - added };
    },

    "POST /api/queue/remove": ({ body }) => {
      const path = store.remove(parse(Bodies.id, body).id);
      if (path === undefined) throw new HttpError(404, "That item is no longer in the queue.");
      changed("queue remove", { path });
      return { ok: true };
    },

    "POST /api/queue/move": ({ body }) => {
      const { id, index } = parse(Bodies.move, body);
      if (!store.moveQueueItem(id, index)) {
        throw new HttpError(404, "That item is no longer in the queue.");
      }
      return { ok: true };
    },

    "POST /api/queue/shuffle": () => {
      const n = store.shuffle();
      changed("queue shuffle");
      return { shuffled: n };
    },

    "GET /api/library": ({ url }) => {
      const blocked = blockedSet();
      const q = url.searchParams.get("q")?.trim();
      if (q) {
        const found = library.search(q);
        return {
          total: found.length,
          files: found.slice(0, SEARCH_LIMIT).map((p) => video(p, blocked)),
        };
      }
      const dir = (url.searchParams.get("dir") ?? "").replace(/^\/+|\/+$/g, "");
      const prefix = dir === "" ? "" : `${dir}/`;
      const folders = new Map<string, number>();
      const inHere: string[] = [];
      for (const f of library.files) {
        if (!f.startsWith(prefix)) continue;
        const rest = f.slice(prefix.length);
        const slash = rest.indexOf("/");
        if (slash < 0) inHere.push(f);
        else folders.set(rest.slice(0, slash), (folders.get(rest.slice(0, slash)) ?? 0) + 1);
      }
      return {
        dir,
        folders: [...folders]
          .sort(([a], [b]) => a.localeCompare(b, "en", { numeric: true }))
          .map(([name, videos]) => ({ name, videos })),
        total: inHere.length,
        files: inHere.slice(0, FOLDER_FILES_LIMIT).map((p) => video(p, blocked)),
      };
    },

    "GET /api/library/paths": ({ url }) => {
      const dir = parse(folderPath, url.searchParams.get("dir") ?? "");
      const paths = dir === "" ? library.files : inFolder(library.files, dir);
      if (paths.length > BULK_LIMIT) {
        throw new HttpError(400, `That folder has more than ${BULK_LIMIT} videos. Choose a smaller one.`);
      }
      return { paths };
    },

    "GET /api/settings/library": () => {
      const roots = store.libraryRoots();
      return {
        mediaPath: deps.host.media ?? null,
        videos: library.files.length,
        roots: roots.map((path) => ({
          path,
          videos: inFolder(library.files, path).length,
          readable: !library.unreadable.includes(path),
        })),
      };
    },

    "POST /api/settings/library": async ({ body }) => {
      const roots = [...new Set(parse(Bodies.roots, body).roots)].sort();
      for (const r of roots) {
        const outer = roots.find((o) => o !== r && r.startsWith(`${o}/`));
        if (outer) throw new HttpError(400, `"${r}" is already inside "${outer}".`);
        await mediaFolder(r);
      }
      store.setLibraryRoots(roots);
      await deps.rescan();
      changed("library folders", { roots });
      return { videos: library.files.length };
    },

    "GET /api/media/folders": async ({ url }) => {
      const dir = parse(folderPath, url.searchParams.get("dir") ?? "");
      if (dir !== "") await mediaFolder(dir);
      const entries = await readdir(join(library.root, dir), { withFileTypes: true });
      return {
        dir,
        folders: entries
          .filter((e) => e.isDirectory() && !e.name.startsWith("."))
          .map((e) => e.name)
          .sort((a, b) => a.localeCompare(b, "en", { numeric: true }))
          .map((name) => {
            const path = dir === "" ? name : `${dir}/${name}`;
            return { name, path, videos: inFolder(library.files, path).length };
          }),
      };
    },

    "POST /api/library/rescan": async () => {
      await deps.rescan();
      changed("library rescan");
      return { videos: library.files.length };
    },

    "GET /api/playlists": () => ({
      active: store.player().playlist,
      folder: deps.sync !== null,
      playlists: store.playlistInfo().map((p) => ({
        name: p.name,
        size: p.size,
        missing: p.missing,
        file: p.fileName,
        folder: p.folder,
        validName: validPlaylistName(p.name),
      })),
    }),

    "GET /api/playlist": ({ url }) => {
      const p = playlistExists(url.searchParams.get("name") ?? "");
      const blocked = blockedSet();
      return {
        name: p.name,
        missing: p.missing,
        file: p.fileName,
        folder: p.folder,
        items: store.playlistItems(p.name).map((path) => video(path, blocked)),
      };
    },

    "POST /api/playlists/create": ({ body }) => {
      const { name, items, folder } = parse(Bodies.create, body);
      const paths = folder === undefined ? items.map(check) : videosIn(folder);
      if (!store.createPlaylist(name, paths, 0, folder ?? null)) {
        throw new HttpError(409, "That name is taken.");
      }
      changed("playlist create", { playlist: name, videos: paths.length, folder });
      syncSoon();
      return { ok: true };
    },

    "POST /api/playlists/items": ({ body }) => {
      const { name, items } = parse(Bodies.items, body);
      const p = playlistExists(name);
      fixedList(p);
      store.setPlaylistItems(p.name, items.map(check));
      changed("playlist edit", { playlist: p.name, videos: items.length });
      syncSoon();
      return { ok: true };
    },

    "POST /api/playlists/append": ({ body }) => {
      const { name, paths } = parse(Bodies.append, body);
      const p = playlistExists(name);
      fixedList(p);
      store.setPlaylistItems(p.name, [...store.playlistItems(p.name), ...paths.map(check)]);
      changed("playlist add", { playlist: p.name, videos: paths.length });
      syncSoon();
      return { added: paths.length };
    },

    "POST /api/playlists/folder": ({ body }) => {
      const { name, folder } = parse(Bodies.follow, body);
      const p = playlistExists(name);
      if (folder !== null) videosIn(folder);
      store.setPlaylistFolder(p.name, folder, library.files);
      changed(folder === null ? "playlist unfollow" : "playlist follow", { playlist: p.name, folder });
      syncSoon();
      return { videos: store.playlistItems(p.name).length };
    },

    "POST /api/playlists/rename": ({ body }) => {
      const { name, to } = parse(Bodies.rename, body);
      const p = playlistExists(name);
      if (!store.renamePlaylist(p.name, to)) throw new HttpError(409, "That name is taken.");
      changed("playlist rename", { playlist: p.name, to });
      syncSoon();
      return { ok: true };
    },

    "POST /api/playlists/delete": ({ body }) => {
      const p = playlistExists(parse(Bodies.name, body).name);
      store.deletePlaylist(p.name);
      changed("playlist delete", { playlist: p.name });
      syncSoon();
      return { ok: true };
    },

    "POST /api/playlists/load": ({ body }) => {
      const { name } = parse(Bodies.load, body);
      const queued = store.loadPlaylist(name === null ? null : playlistExists(name).name);
      changed("playlist load", { playlist: name });
      return { queued };
    },

    "POST /api/playlists/import": ({ body }) => {
      const { name, text, replace } = parse(Bodies.import, body);
      const { paths, missing, entries } = resolveM3u(text, library.files, deps.host);
      if (entries > 0 && paths.length === 0) {
        throw new HttpError(400, "None of the entries in that file are in the media library.");
      }
      const old = store.playlistInfo().find((p) => p.name.toLowerCase() === name.toLowerCase());
      const exists = old !== undefined;
      if (exists && !replace) throw new HttpError(409, "That name is taken.");
      if (old) fixedList(old);
      if (exists) store.setPlaylistItems(name, paths, missing);
      else store.createPlaylist(name, paths, missing);
      changed("playlist import", { playlist: name, videos: paths.length, missing });
      syncSoon();
      return { videos: paths.length, missing };
    },

    "GET /api/playlists/export": ({ url }) => {
      const p = playlistExists(url.searchParams.get("name") ?? "");
      // A download is used outside the playlist folder, so write absolute host paths.
      const text = writeM3u(store.playlistItems(p.name), { media: deps.host.media });
      return new Raw(
        200,
        {
          "Content-Type": "audio/x-mpegurl; charset=utf-8",
          "Content-Disposition": `attachment; filename*=UTF-8''${encodeURIComponent(`${p.name}.m3u8`)}`,
        },
        text,
      );
    },

    "GET /api/flags": () => store.flags().map((f) => ({ ...f, title: title(f.path) })),

    "POST /api/flags/unblock": ({ body }) => {
      const { path } = parse(Bodies.flag, body);
      store.unblock([path]);
      changed("flag unblock", { path });
      return { ok: true };
    },

    "POST /api/flags/clear": ({ body }) => {
      const { path } = parse(Bodies.clearFlags, body);
      const cleared = store.clearFlags(path);
      changed("flag clear", { path: path ?? "all" });
      return { cleared };
    },

    "GET /api/history": ({ url }) => {
      const before = Number(url.searchParams.get("before")) || undefined;
      const limit = Math.min(200, Number(url.searchParams.get("limit")) || 50);
      return store.history(limit, before).map((h) => ({ ...h, title: title(h.path) }));
    },

    "GET /api/stats": () => {
      const now = Date.now();
      const flags = store.flags();
      return {
        now,
        plays: store.playsSince(now - 14 * DAY_MS),
        top: store.topPlayed(now - 30 * DAY_MS, 10).map((t) => ({ ...t, title: title(t.path) })),
        starts: {
          day: store.streamerStartsSince(now - DAY_MS),
          week: store.streamerStartsSince(now - 7 * DAY_MS),
        },
        flags: { total: flags.length, blocked: flags.filter((f) => f.blocked).length },
        connectedAt: store.streamer().connectedAt,
        library: library.files.length,
        playlists: store.playlistInfo().length,
      };
    },

    "GET /api/logs": ({ url }) => {
      if (deps.logDir === null) return { enabled: false, entries: [], more: false };
      const services = url.searchParams.get("services")?.split(",") ?? [...SERVICES];
      return {
        enabled: true,
        ...readLogs(deps.logDir, {
          services,
          minLevel: Number(url.searchParams.get("level")) || 30,
          text: url.searchParams.get("q") ?? undefined,
          before: Number(url.searchParams.get("before")) || undefined,
          limit: Math.min(500, Number(url.searchParams.get("limit")) || 200),
        }),
      };
    },
  };

  const OPEN = new Set(["GET /api/session", "POST /api/login"]);

  async function handle(req: IncomingMessage, res: ServerResponse, client: Client): Promise<void> {
    if (!hostAllowed(req, security)) {
      return send(res, 421, { error: "This server doesn't answer to that host name. See WEB_ALLOWED_HOSTS." });
    }
    const url = new URL(req.url ?? "/", "http://localhost");
    const method = req.method ?? "GET";

    if (!url.pathname.startsWith("/api/")) {
      const file = files.get(url.pathname === "/" ? "/index.html" : url.pathname);
      if (method !== "GET" || !file) return send(res, 404, { error: "Not found." });
      res.writeHead(200, {
        ...SECURITY_HEADERS,
        "Content-Type": file.type,
        "Cache-Control": "no-cache",
      });
      res.end(file.body);
      return;
    }

    const key = `${method} ${url.pathname}`;
    const route = routes[key];
    if (!route) return send(res, 404, { error: "Not found." });
    if (method !== "GET") {
      // A plain form or link on another site can't set this header.
      if (req.headers["x-requested-with"] !== "fetch") {
        return send(res, 403, { error: "Missing X-Requested-With header." });
      }
    }
    if (!OPEN.has(key) && !auth.check(req.headers.cookie)) {
      return send(res, 401, { error: "Please log in." });
    }
    const body = method === "GET" ? undefined : await readJson(req);
    const result = await route({ req, client, url, body });
    if (result instanceof Raw) {
      res.writeHead(result.status, {
        ...SECURITY_HEADERS,
        "Content-Type": "application/json; charset=utf-8",
        "Cache-Control": "no-store",
        ...result.headers,
      });
      res.end(result.body);
    } else {
      send(res, 200, result);
    }
  }

  const listener = (req: IncomingMessage, res: ServerResponse) => {
    const client = clientOf(req, security);
    if (client.secure) res.setHeader("Strict-Transport-Security", HSTS);
    handle(req, res, client).catch((error: unknown) => {
      if (error instanceof HttpError) return send(res, error.status, { error: error.message });
      log.error({ err: error, url: req.url }, "web request failed");
      send(res, 500, { error: "Something went wrong. The error has been logged." });
    });
  };
  const server: Server = deps.tls
    ? createHttpsServer({ ...deps.tls, minVersion: "TLSv1.2" }, listener)
    : createServer(listener);
  // A slow or stalled client can't hold a connection open for long.
  server.headersTimeout = 20_000;
  server.requestTimeout = 60_000;
  return server;
}

function send(res: ServerResponse, status: number, body: unknown): void {
  if (res.headersSent) {
    res.end();
    return;
  }
  res.writeHead(status, {
    ...SECURITY_HEADERS,
    "Content-Type": "application/json; charset=utf-8",
    "Cache-Control": "no-store",
  });
  res.end(JSON.stringify(body));
}

async function readJson(req: IncomingMessage): Promise<unknown> {
  const chunks: Buffer[] = [];
  let size = 0;
  for await (const chunk of req) {
    size += (chunk as Buffer).length;
    if (size > MAX_BODY_BYTES) throw new HttpError(413, "Request too large.");
    chunks.push(chunk as Buffer);
  }
  const text = Buffer.concat(chunks).toString("utf8");
  if (text === "") return {};
  if (!req.headers["content-type"]?.startsWith("application/json")) {
    throw new HttpError(415, "Send JSON.");
  }
  try {
    return JSON.parse(text);
  } catch {
    throw new HttpError(400, "Invalid JSON.");
  }
}

/** Read once at startup. Only these files are ever served: URLs never reach the disk. */
function loadPublicFiles(dir: string): Map<string, { body: Buffer; type: string }> {
  const files = new Map<string, { body: Buffer; type: string }>();
  for (const e of readdirSync(dir, { recursive: true, withFileTypes: true })) {
    const type = TYPES[extname(e.name)];
    if (!e.isFile() || !type) continue;
    const path = join(e.parentPath, e.name);
    files.set(`/${relative(dir, path).split(sep).join("/")}`, { body: readFileSync(path), type });
  }
  return files;
}
