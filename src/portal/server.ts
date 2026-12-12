import { randomBytes } from "node:crypto";
import { readdirSync, readFileSync } from "node:fs";
import { createServer, type IncomingMessage, type Server, type ServerResponse } from "node:http";
import { createServer as createHttpsServer } from "node:https";
import { extname, join, relative, sep } from "node:path";
import { z } from "zod";
import { ACCESS, definitions } from "../bot/commands.ts";
import type { Settings } from "../core/config.ts";
import { reportSkipsPerHour, voteRatio } from "../core/live-settings.ts";
import { relayToken, type SigningKey, STREAM_PATH } from "../core/jwt.ts";
import { type Library, title } from "../core/library.ts";
import type { Log } from "../core/log.ts";
import { type Store, WATCH_GAP_MS } from "../core/store.ts";
import { audience, tally } from "../core/votes.ts";
import { type Client, clientOf, hostAllowed, NO_SECURITY, type Security } from "../web/security.ts";
import type { Discord } from "./discord.ts";
import type { Casino } from "../casino/casino.ts";
import { adminRoutes } from "./admin.ts";
import { casinoRoutes } from "./casino-routes.ts";
import { AWAY_MAX, MESSAGE_MAX, Messenger, MessengerError } from "./messenger.ts";
import { LoginRefused, readCookie, SESSION_MAX_AGE_S, sessionCookie, type Viewer, type Viewers } from "./viewers.ts";

export interface PortalDeps {
  store: Store;
  viewers: Viewers;
  discord: Discord;
  key: SigningKey;
  settings: Settings;
  log: Log;
  /** The portal's own address, such as https://watch.polfwack.com. */
  publicUrl: string;
  /** The relay's HLS address, such as https://relay.polfwack.com:8443/live/index.m3u8. */
  streamUrl: string;
  security?: Security;
  tls?: { cert: Buffer | string; key: Buffer | string };
  publicDir?: string;
  /** hls.js, served to browsers from here rather than a CDN. */
  hlsJsFile?: string;
  /** Where the services write their log files, for the Control Panel. */
  logDir?: string;
  /** Polfwack Casino. Absent: the casino routes don't exist. */
  casino?: Casino;
  /** The media library, so admins can find videos to add. */
  library?: Library;
  now?: () => number;
}

/**
 * How long a relay token lasts. The relay ends the viewer's video session when it
 * expires, so the player fetches a new one and reconnects: a short pause, hourly.
 */
export const STREAM_TOKEN_TTL_S = 3600;
const STATE_COOKIE = "pwtv_state";
const STATE_MAX_AGE_S = 600;
const UP_NEXT = 5;
const STREAMER_ONLINE_MS = 30_000;
const LOGINS_PER_WINDOW = 30;
const LOGIN_WINDOW_MS = 10 * 60_000;
const MAX_BODY_BYTES = 16 * 1024;

const TYPES: Record<string, string> = {
  ".html": "text/html; charset=utf-8",
  ".js": "text/javascript; charset=utf-8",
  ".css": "text/css; charset=utf-8",
  ".svg": "image/svg+xml",
  ".png": "image/png",
  ".jpg": "image/jpeg",
  ".ico": "image/x-icon",
};

export type PortalHandler = (ctx: {
  req: IncomingMessage;
  res: ServerResponse;
  client: Client;
  url: URL;
  viewer: Viewer;
}) => unknown;

export class HttpError extends Error {
  readonly status: number;
  constructor(status: number, message: string) {
    super(message);
    this.status = status;
  }
}

const REPORT_DETAIL_MAX = 300;
export const REPORT_REASONS = ["Won't play", "Wrong video", "Audio out of sync", "Inappropriate", "Other"] as const;


const userId = z.string().regex(/^\d{5,20}$/, "Not a Discord user ID.");
const Bodies = {
  watching: z.object({ playing: z.boolean() }),
  send: z.object({ to: userId, body: z.string().max(MESSAGE_MAX * 2) }),
  read: z.object({ from: userId }),
  away: z.object({ message: z.string().max(AWAY_MAX * 2).nullable() }),
  invisible: z.object({ invisible: z.boolean() }),
  lobby: z.object({ body: z.string().max(MESSAGE_MAX * 2) }),
  report: z.object({
    reason: z.enum(REPORT_REASONS),
    detail: z.string().max(REPORT_DETAIL_MAX * 2).optional(),
  }),
};
const CONVERSATION_PAGE = 50;
const LOBBY_PAGE = 50;
const REPORT_WINDOW_MS = 3600_000;
/** Checks this often for a new video, to announce it in the lobby. */
const ANNOUNCE_MS = 2_000;
/** Returned by a handler that has taken over the response, such as an event stream. */
const STREAMING = Symbol("streaming");

/** The watch portal: Discord login, then the player page, and the Control Panel for admins. */
export function createPortalServer(deps: PortalDeps): Server {
  const { store, viewers, discord, key, log } = deps;
  const now = deps.now ?? Date.now;
  const security = deps.security ?? NO_SECURITY;
  const secureCookies = deps.publicUrl.startsWith("https:");
  const relayOrigin = new URL(deps.streamUrl).origin;
  const files = loadFiles(deps.publicDir ?? join(import.meta.dirname, "public"));
  const hlsJs = deps.hlsJsFile ?? join(import.meta.dirname, "../../node_modules/hls.js/dist/hls.min.js");
  files.set("/vendor/hls.min.js", { body: readFileSync(hlsJs), type: TYPES[".js"]! });

  const headers = {
    "Content-Security-Policy": [
      "default-src 'self'",
      "script-src 'self'",
      "style-src 'self'",
      "img-src 'self' data: https://cdn.discordapp.com",
      // hls.js plays through Media Source blobs, and may decode in a worker.
      "media-src 'self' blob:",
      "worker-src 'self' blob:",
      `connect-src 'self' ${relayOrigin}`,
      "frame-ancestors 'none'",
      "base-uri 'none'",
      "form-action 'self'",
    ].join("; "),
    "X-Frame-Options": "DENY",
    "X-Content-Type-Options": "nosniff",
    "Referrer-Policy": "no-referrer",
    "Cross-Origin-Opener-Policy": "same-origin",
    "Permissions-Policy": "camera=(), microphone=(), geolocation=()",
  };

  const loginAttempts = new Map<string, number[]>();
  const tooManyLogins = (address: string) => {
    const t = now();
    const recent = (loginAttempts.get(address) ?? []).filter((at) => t - at < LOGIN_WINDOW_MS);
    recent.push(t);
    loginAttempts.set(address, recent);
    if (loginAttempts.size > 10_000) loginAttempts.clear(); // only a throttle: forgetting is safe
    return recent.length > LOGINS_PER_WINDOW;
  };

  const help = helpText();
  const messenger = new Messenger({ store, viewers, log, now });

  function nowPlaying(viewer: Viewer) {
    const t = now();
    const p = store.player();
    const streamer = store.streamer();
    const watching = audience(store, t);
    const votes = store.votes();
    const count = tally(votes, watching, voteRatio(store, deps.settings));
    return {
      title: p.path === null ? null : title(p.path),
      position: p.position,
      duration: p.duration,
      paused: p.paused,
      playlist: p.playlist,
      upNext: store.queue().slice(0, UP_NEXT).map((q) => title(q.path)),
      online: t - streamer.seenAt < STREAMER_ONLINE_MS,
      viewers: watching.length,
      votes: { votes: count.votes, needed: count.needed, mine: votes.some((v) => v.id === viewer.userId) },
    };
  }

  type Handler = PortalHandler;

  /** All need a signed-in viewer. */
  const api: Record<string, Handler> = {
    "GET /api/me": ({ viewer }) => ({
      id: viewer.userId,
      name: viewer.name,
      avatar: viewer.avatar,
      watchedSeconds: store.watchSeconds(viewer.userId),
      admin: viewer.admin,
      invisible: store.isInvisible(viewer.userId),
    }),

    "GET /api/stream": ({ viewer }) => ({
      url: deps.streamUrl,
      token: relayToken(key, viewer.userId, [{ action: "read", path: STREAM_PATH }], STREAM_TOKEN_TTL_S, now()),
      expiresAt: now() + STREAM_TOKEN_TTL_S * 1000,
    }),

    "GET /api/now": ({ viewer }) => nowPlaying(viewer),

    "GET /api/help": () => help,

    "POST /api/watching": async ({ req, viewer }) => {
      const { playing } = parse(Bodies.watching, await readJson(req));
      if (playing) store.watching(viewer.session, now());
      return { ok: true };
    },

    "POST /api/vote-skip": ({ viewer }) => {
      const t = now();
      if (viewer.watchingAt === null || t - viewer.watchingAt > WATCH_GAP_MS) {
        throw new HttpError(409, "Start watching first, then vote.");
      }
      const p = store.player();
      if (p.path === null) throw new HttpError(409, "Nothing is playing.");
      const votes = store.vote(p.playId, viewer.userId);
      if (!votes) throw new HttpError(409, "That video just ended.");
      const result = tally(votes, audience(store, t), voteRatio(store, deps.settings));
      log.info({ source: "portal", user: viewer.userId, name: viewer.name, ...result }, "portal: vote to skip");
      if (result.passed && store.advance(p.playId, "vote")) {
        messenger.lobbyNotice(`Vote passed: skipped ${title(p.path)}.`);
      }
      return result;
    },

    "POST /api/report": async ({ req, viewer }) => {
      const { reason, detail } = parse(Bodies.report, await readJson(req));
      const note = detail?.trim().slice(0, REPORT_DETAIL_MAX) ?? "";
      if (reason === "Other" && note === "") throw new HttpError(400, "Say what's wrong.");
      const p = store.player();
      if (p.path === null) throw new HttpError(409, "Nothing is playing.");
      const t = now();
      const full = note ? `${reason}: ${note}` : reason;
      const limit = reportSkipsPerHour(store);
      const skips = store.reportSkips(viewer.userId, t - REPORT_WINDOW_MS) < limit;
      store.addReport({ path: p.path, reason: full, userId: viewer.userId, name: viewer.name, at: t, skipped: skips });
      log.info({ source: "portal", user: viewer.userId, name: viewer.name, path: p.path, reason: full, skipped: skips }, "portal: report");
      if (!skips) return { skipped: false, limit };
      store.flag(p.path, "user", full, viewer.userId);
      if (store.advance(p.playId, "reported")) messenger.lobbyNotice(`${viewer.name} reported ${title(p.path)} (${reason}), so it was skipped.`);
      return { skipped: true, limit };
    },

    // ---- the lobby chat room ----

    "GET /api/lobby": ({ url }) => store.lobby(LOBBY_PAGE, Number(url.searchParams.get("before")) || undefined),

    "POST /api/lobby/say": async ({ req, viewer }) => messenger.lobbySay(viewer, parse(Bodies.lobby, await readJson(req)).body),

    // ---- instant messenger ----

    "GET /api/im/buddies": ({ viewer }) => ({
      me: viewer.userId,
      buddies: messenger.buddies(WATCH_GAP_MS, viewer.userId),
      unread: store.unread(viewer.userId),
    }),

    "GET /api/im/events": ({ req, res, viewer }) => {
      if (!messenger.connect(viewer, req, res, headers)) throw new HttpError(429, "Too many windows open.");
      return STREAMING;
    },

    "GET /api/im/conversation": ({ url, viewer }) => {
      const other = parse(userId, url.searchParams.get("with"));
      const before = Number(url.searchParams.get("before")) || undefined;
      return store.conversation(viewer.userId, other, CONVERSATION_PAGE, before);
    },

    "POST /api/im/send": async ({ req, viewer }) => {
      const { to, body } = parse(Bodies.send, await readJson(req));
      return messenger.send(viewer, to, body);
    },

    "POST /api/im/read": async ({ req, viewer }) => {
      messenger.read(viewer, parse(Bodies.read, await readJson(req)).from);
      return { ok: true };
    },

    "POST /api/im/away": async ({ req, viewer }) => ({
      away: messenger.setAway(viewer, parse(Bodies.away, await readJson(req)).message),
    }),

    "POST /api/im/invisible": async ({ req, viewer }) => ({
      invisible: messenger.setInvisible(viewer, parse(Bodies.invisible, await readJson(req)).invisible),
    }),

    // ---- Control Panel: admins only, checked in handle() ----
    ...(deps.casino ? casinoRoutes({ casino: deps.casino, store, now }) : {}),
    ...adminRoutes({ store, settings: deps.settings, log, now, logDir: deps.logDir, messenger, library: deps.library }),

    "POST /api/logout": async ({ req, res, viewer }) => {
      await viewers.logout(req.headers.cookie);
      messenger.endSession(viewer.session);
      res.setHeader("Set-Cookie", sessionCookie("", 0, secureCookies));
      return { ok: true };
    },
  };

  async function handle(req: IncomingMessage, res: ServerResponse, client: Client): Promise<void> {
    if (!hostAllowed(req, security)) return send(res, 421, { error: "Unknown host name." });
    const url = new URL(req.url ?? "/", "http://localhost");
    const method = req.method ?? "GET";

    if (method === "GET" && url.pathname === "/.well-known/jwks.json") {
      res.writeHead(200, { "Content-Type": "application/json", "Cache-Control": "public, max-age=300" });
      res.end(JSON.stringify(key.jwks));
      return;
    }

    if (method === "GET" && url.pathname === "/auth/login") {
      if (tooManyLogins(client.address)) return redirect(res, "/?login=busy");
      const state = randomBytes(24).toString("base64url");
      const prompt = url.searchParams.get("prompt") === "none" ? "none" : "consent";
      res.setHeader("Set-Cookie", stateCookie(state, STATE_MAX_AGE_S));
      return redirect(res, discord.loginUrl(state, prompt));
    }

    if (method === "GET" && url.pathname === "/auth/callback") {
      const clear = stateCookie("", 0);
      const expected = readCookie(req.headers.cookie, STATE_COOKIE);
      const state = url.searchParams.get("state");
      const code = url.searchParams.get("code");
      if (url.searchParams.get("error")) {
        // Cancelled on Discord's page, or prompt=none needs the consent screen after all.
        res.setHeader("Set-Cookie", clear);
        return redirect(res, `/?login=${url.searchParams.get("error") === "consent_required" ? "consent" : "cancelled"}`);
      }
      if (!expected || state !== expected || !code) {
        res.setHeader("Set-Cookie", clear);
        return redirect(res, "/?login=expired");
      }
      if (tooManyLogins(client.address)) return redirect(res, "/?login=busy");
      try {
        const { id, member } = await viewers.login(code);
        log.info({ source: "portal", user: member.userId, name: member.name, address: client.address }, "portal: logged in");
        res.setHeader("Set-Cookie", [clear, sessionCookie(id, SESSION_MAX_AGE_S, secureCookies)]);
        return redirect(res, "/");
      } catch (error) {
        if (!(error instanceof LoginRefused)) throw error;
        log.info({ source: "portal", why: error.reason, address: client.address }, "portal: login refused");
        res.setHeader("Set-Cookie", clear);
        return redirect(res, `/?login=${error.reason}`);
      }
    }

    if (url.pathname.startsWith("/api/")) {
      const route = api[`${method} ${url.pathname}`];
      if (!route) return send(res, 404, { error: "Not found." });
      // A form or link on another site can't send this header.
      if (method !== "GET" && req.headers["x-requested-with"] !== "fetch") {
        return send(res, 403, { error: "Missing X-Requested-With header." });
      }
      const viewer = await viewers.check(req.headers.cookie);
      if (!viewer) {
        res.setHeader("Set-Cookie", sessionCookie("", 0, secureCookies));
        return send(res, 401, { error: "Please log in." });
      }
      if (url.pathname.startsWith("/api/admin/") && !viewer.admin) return send(res, 403, { error: "Admins only." });
      const result = await route({ req, res, client, url, viewer });
      if (result !== STREAMING) send(res, 200, result);
      return;
    }

    const file = method === "GET" ? files.get(url.pathname === "/" ? "/index.html" : url.pathname) : undefined;
    if (!file) return send(res, 404, { error: "Not found." });
    res.writeHead(200, { ...headers, "Content-Type": file.type, "Cache-Control": "no-cache" });
    res.end(file.body);
  }

  function send(res: ServerResponse, status: number, body: unknown): void {
    if (res.headersSent) return void res.end();
    res.writeHead(status, { ...headers, "Content-Type": "application/json; charset=utf-8", "Cache-Control": "no-store" });
    res.end(JSON.stringify(body));
  }

  function redirect(res: ServerResponse, location: string): void {
    res.writeHead(302, { ...headers, Location: location, "Cache-Control": "no-store" });
    res.end();
  }

  function stateCookie(value: string, maxAgeS: number): string {
    return `${STATE_COOKIE}=${value}; HttpOnly; SameSite=Lax; Path=/auth; Max-Age=${maxAgeS}${secureCookies ? "; Secure" : ""}`;
  }

  const listener = (req: IncomingMessage, res: ServerResponse) => {
    const client = clientOf(req, security);
    if (client.secure || secureCookies) res.setHeader("Strict-Transport-Security", "max-age=31536000");
    handle(req, res, client).catch((error: unknown) => {
      if (error instanceof HttpError || error instanceof MessengerError) return send(res, error.status, { error: error.message });
      log.error({ err: error, url: req.url }, "portal request failed");
      send(res, 500, { error: "Something went wrong. The error has been logged." });
    });
  };
  const server: Server = deps.tls
    ? createHttpsServer({ ...deps.tls, minVersion: "TLSv1.2" }, listener)
    : createServer(listener);
  server.headersTimeout = 20_000;
  server.requestTimeout = 60_000;
  // Announce each new video in the lobby.
  let announced = store.player().playId;
  const announcer = setInterval(() => {
    const p = store.player();
    if (p.playId === announced) return;
    announced = p.playId;
    if (p.path !== null) messenger.lobbyNotice(`Now playing: ${title(p.path)}`);
  }, ANNOUNCE_MS);
  announcer.unref();
  server.on("close", () => {
    clearInterval(announcer);
    messenger.close();
  });
  return server;
}

export function parse<T extends z.ZodType>(schema: T, body: unknown): z.infer<T> {
  const result = schema.safeParse(body);
  if (!result.success) throw new HttpError(400, result.error.issues.map((i) => i.message).join("; "));
  return result.data;
}

export async function readJson(req: IncomingMessage): Promise<unknown> {
  const chunks: Buffer[] = [];
  let size = 0;
  for await (const chunk of req) {
    size += (chunk as Buffer).length;
    if (size > MAX_BODY_BYTES) throw new HttpError(413, "Request too large.");
    chunks.push(chunk as Buffer);
  }
  const text = Buffer.concat(chunks).toString("utf8");
  if (text === "") return {};
  if (!req.headers["content-type"]?.startsWith("application/json")) throw new HttpError(415, "Send JSON.");
  try {
    return JSON.parse(text);
  } catch {
    throw new HttpError(400, "Invalid JSON.");
  }
}

/** Read once at startup. Only these files are ever served: URLs never reach the disk. */
function loadFiles(dir: string): Map<string, { body: Buffer; type: string }> {
  const files = new Map<string, { body: Buffer; type: string }>();
  for (const e of readdirSync(dir, { recursive: true, withFileTypes: true })) {
    const type = TYPES[extname(e.name).toLowerCase()];
    if (!e.isFile() || !type) continue;
    const path = join(e.parentPath, e.name);
    files.set(`/${relative(dir, path).split(sep).join("/")}`, { body: readFileSync(path), type });
  }
  return files;
}

export interface HelpCommand {
  name: string;
  description: string;
  options: { name: string; description: string; required: boolean }[];
  who: "everyone" | "dj" | "watchers" | "manage";
}

/** The Help window's list, made from the bot's own command definitions so it never goes out of date. */
export function helpText(): HelpCommand[] {
  const who = (name: string): HelpCommand["who"] =>
    ACCESS.manageServer.includes(name) ? "manage"
    : ACCESS.dj.includes(name) ? "dj"
    : ACCESS.watchersOnly.includes(name) ? "watchers"
    : "everyone";
  type Option = { type: number; name: string; description: string; required?: boolean; options?: Option[] };
  const out: HelpCommand[] = [];
  for (const d of definitions as { name: string; description: string; options?: Option[] }[]) {
    const subs = (d.options ?? []).filter((o) => o.type === 1);
    const list = subs.length > 0
      ? subs.map((s) => ({ name: `${d.name} ${s.name}`, description: s.description, options: s.options ?? [] }))
      : [{ name: d.name, description: d.description, options: d.options ?? [] }];
    for (const c of list) {
      out.push({
        name: `/${c.name}`,
        description: c.description,
        options: c.options.map((o) => ({ name: o.name, description: o.description, required: o.required === true })),
        who: who(d.name),
      });
    }
  }
  return out;
}
