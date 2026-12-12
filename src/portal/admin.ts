import { z } from "zod";
import type { Settings } from "../core/config.ts";
import { inFolder, type Library, title } from "../core/library.ts";
import { DEFAULT_REPORT_SKIPS, reportSkipsPerHour, voteRatio } from "../core/live-settings.ts";
import type { Log } from "../core/log.ts";
import type { Store } from "../core/store.ts";
import { audience } from "../core/votes.ts";
import { readLogs, SERVICES } from "../web/logs.ts";
import { validPlaylistName } from "../web/m3u.ts";
import type { Messenger } from "./messenger.ts";
import { HttpError, type PortalHandler, parse, readJson } from "./server.ts";
import type { Viewer } from "./viewers.ts";

const STREAMER_ONLINE_MS = 30_000;
const SEARCH_LIMIT = 200;
const BULK_LIMIT = 5_000;
/** The file list is read again when older than this. */
const RESCAN_MS = 5 * 60_000;

/** "TV/Show/" -> "TV/Show" */
const trimSlashes = (s: string) => s.trim().replaceAll("\\", "/").replace(/^\/+|\/+$/g, "");

const libraryPath = z.string().min(1).max(4096);
const playlistName = z
  .string()
  .trim()
  .refine(validPlaylistName, "Use 1-100 characters, without / \\ : * ? \" < > | or a leading dot.");
const Bodies = {
  player: z.object({ action: z.enum(["pause", "resume", "skip"]) }),
  id: z.object({ id: z.int() }),
  move: z.object({ id: z.int(), index: z.int().min(0) }),
  path: z.object({ path: libraryPath }),
  load: z.object({ name: z.string().nullable() }),
  name: z.object({ name: z.string() }),
  create: z.object({ name: playlistName, paths: z.array(libraryPath).max(BULK_LIMIT) }),
  append: z.object({ name: z.string(), paths: z.array(libraryPath).min(1).max(BULK_LIMIT) }),
  removeItem: z.object({ name: z.string(), index: z.int().min(0) }),
  rename: z.object({ name: z.string(), to: playlistName }),
  appendFolder: z.object({ name: z.string(), folder: z.string().min(1).max(4096) }),
  settings: z.object({
    voteSkipRatio: z.number().gt(0).max(1).nullable().optional(),
    reportSkipsPerHour: z.int().min(0).max(100).nullable().optional(),
  }),
};

export interface AdminDeps {
  store: Store;
  settings: Settings;
  log: Log;
  now: () => number;
  logDir?: string;
  messenger: Messenger;
  /** The media library, for finding videos to add. Absent if the portal can't see the media folder. */
  library?: Library;
}

/**
 * The Control Panel's routes, all under /api/admin/. The server lets only
 * viewers with the admin role reach them, and every change is recorded with
 * who made it, in the database and the log.
 */
export function adminRoutes(d: AdminDeps): Record<string, PortalHandler> {
  const { store, log } = d;

  const did = (viewer: Viewer, action: string, detail: Record<string, unknown> = {}) => {
    store.logAdmin(viewer.userId, viewer.name, action, JSON.stringify(detail), d.now());
    log.info({ source: "control-panel", user: viewer.userId, name: viewer.name, ...detail }, `control panel: ${action}`);
  };
  const body = async <T extends z.ZodType>(schema: T, req: Parameters<PortalHandler>[0]["req"]) =>
    parse(schema, await readJson(req));

  /** Only files the library scan found, so nothing typed can point elsewhere on the disk. */
  let known = new Set<string>();
  let scannedAt = -Infinity;
  const library = async (): Promise<Library> => {
    if (!d.library) throw new HttpError(503, "The portal can't see the media folder. See the README.");
    if (d.now() - scannedAt > RESCAN_MS) {
      try {
        known = new Set(await d.library.scan());
      } catch (error) {
        log.warn({ err: error }, "control panel: could not read the media folder");
        throw new HttpError(503, "Can't read the media folder right now.");
      }
      scannedAt = d.now();
    }
    return d.library;
  };
  const check = async (paths: string[]) => {
    await library();
    const missing = paths.find((p) => !known.has(p));
    if (missing !== undefined) throw new HttpError(400, `Not in the library: ${missing}`);
    return paths;
  };
  const playlist = (name: string) => {
    const p = store.playlistInfo().find((x) => x.name.toLowerCase() === name.trim().toLowerCase());
    if (!p) throw new HttpError(404, "No playlist by that name.");
    return p;
  };
  const fixed = (p: { folder: string | null }) => {
    if (p.folder !== null) throw new HttpError(409, "This playlist follows a folder, so its videos can't be edited here.");
  };
  const video = (path: string) => ({ path, title: title(path) });

  return {
    "GET /api/admin/overview": () => {
      const t = d.now();
      const p = store.player();
      const streamer = store.streamer();
      return {
        player: { ...p, title: p.path === null ? null : title(p.path) },
        streamer: { status: streamer.status, online: t - streamer.seenAt < STREAMER_ONLINE_MS },
        audience: audience(store, t).length,
        queue: store.queue().map((q) => ({ id: q.id, ...video(q.path), auto: q.addedBy === null })),
        settings: {
          voteSkipRatio: voteRatio(store, d.settings),
          voteSkipRatioDefault: d.settings.voteSkipRatio,
          reportSkipsPerHour: reportSkipsPerHour(store),
          reportSkipsPerHourDefault: DEFAULT_REPORT_SKIPS,
        },
        canSearch: d.library !== undefined,
      };
    },

    "POST /api/admin/player": async ({ req, viewer }) => {
      const { action } = await body(Bodies.player, req);
      if (action === "skip") {
        const p = store.player();
        if (p.path === null) throw new HttpError(409, "Nothing is playing.");
        if (store.advance(p.playId, "skipped")) d.messenger.lobbyNotice(`${viewer.name} skipped ${title(p.path)}.`);
      } else store.setPaused(action === "pause");
      did(viewer, action);
      return { ok: true };
    },

    "POST /api/admin/queue/add": async ({ req, viewer }) => {
      const [path] = await check([(await body(Bodies.path, req)).path]);
      if (!store.enqueue(path!, viewer.userId)) throw new HttpError(409, "That video is flagged as broken. Unblock it first.");
      did(viewer, "queue add", { path });
      return { ok: true };
    },

    "POST /api/admin/queue/remove": async ({ req, viewer }) => {
      const path = store.remove((await body(Bodies.id, req)).id);
      if (path === undefined) throw new HttpError(404, "That item is no longer in the queue.");
      did(viewer, "queue remove", { path });
      return { ok: true };
    },

    "POST /api/admin/queue/move": async ({ req, viewer }) => {
      const { id, index } = await body(Bodies.move, req);
      if (!store.moveQueueItem(id, index)) throw new HttpError(404, "That item is no longer in the queue.");
      did(viewer, "queue move", { id, index });
      return { ok: true };
    },

    "POST /api/admin/queue/shuffle": ({ viewer }) => {
      const shuffled = store.shuffle();
      did(viewer, "queue shuffle");
      return { shuffled };
    },

    "GET /api/admin/search": async ({ url }) => {
      const q = (url.searchParams.get("q") ?? "").trim();
      if (q.length < 2) return { results: [], total: 0 };
      const found = (await library()).search(q);
      return { results: found.slice(0, SEARCH_LIMIT).map(video), total: found.length };
    },

    /** The folders inside one folder of the library, worked out from the scanned files. */
    "GET /api/admin/folders": async ({ url }) => {
      const files = (await library()).files;
      const dir = trimSlashes(url.searchParams.get("dir") ?? "");
      const inside = dir === "" ? files : inFolder(files, dir);
      if (dir !== "" && inside.length === 0) throw new HttpError(404, "No videos in that folder.");
      const prefix = dir === "" ? "" : `${dir}/`;
      const counts = new Map<string, number>();
      let here = 0;
      for (const f of inside) {
        const rest = f.slice(prefix.length);
        const slash = rest.indexOf("/");
        if (slash < 0) here++;
        else counts.set(rest.slice(0, slash), (counts.get(rest.slice(0, slash)) ?? 0) + 1);
      }
      return {
        dir,
        videos: inside.length,
        here,
        folders: [...counts]
          .sort(([a], [b]) => a.localeCompare(b, "en", { numeric: true }))
          .map(([name, videos]) => ({ name, path: prefix + name, videos })),
      };
    },

    "POST /api/admin/playlists/append-folder": async ({ req, viewer }) => {
      const { name, folder } = await body(Bodies.appendFolder, req);
      const p = playlist(name);
      fixed(p);
      const paths = inFolder((await library()).files, trimSlashes(folder));
      if (paths.length === 0) throw new HttpError(400, "There are no videos in that folder.");
      if (paths.length > BULK_LIMIT) throw new HttpError(400, `That folder has more than ${BULK_LIMIT} videos. Choose a smaller one.`);
      store.setPlaylistItems(p.name, [...store.playlistItems(p.name), ...paths]);
      did(viewer, "playlist add folder", { playlist: p.name, folder, videos: paths.length });
      return { added: paths.length };
    },

    "GET /api/admin/playlists": () => ({
      active: store.player().playlist,
      playlists: store.playlistInfo().map((p) => ({ name: p.name, size: p.size, folder: p.folder })),
    }),

    "GET /api/admin/playlist": ({ url }) => {
      const p = playlist(url.searchParams.get("name") ?? "");
      return { name: p.name, folder: p.folder, items: store.playlistItems(p.name).map(video) };
    },

    "POST /api/admin/playlists/load": async ({ req, viewer }) => {
      const { name } = await body(Bodies.load, req);
      const queued = store.loadPlaylist(name === null ? null : playlist(name).name);
      did(viewer, "playlist load", { playlist: name });
      return { queued };
    },

    "POST /api/admin/playlists/create": async ({ req, viewer }) => {
      const { name, paths } = await body(Bodies.create, req);
      if (!store.createPlaylist(name, await check(paths))) throw new HttpError(409, "That name is taken.");
      did(viewer, "playlist create", { playlist: name, videos: paths.length });
      return { ok: true };
    },

    "POST /api/admin/playlists/append": async ({ req, viewer }) => {
      const { name, paths } = await body(Bodies.append, req);
      const p = playlist(name);
      fixed(p);
      store.setPlaylistItems(p.name, [...store.playlistItems(p.name), ...(await check(paths))]);
      did(viewer, "playlist add", { playlist: p.name, videos: paths.length });
      return { added: paths.length };
    },

    "POST /api/admin/playlists/remove-item": async ({ req, viewer }) => {
      const { name, index } = await body(Bodies.removeItem, req);
      const p = playlist(name);
      fixed(p);
      const items = store.playlistItems(p.name);
      const [removed] = items.splice(index, 1);
      if (removed === undefined) throw new HttpError(404, "That video is no longer in the playlist.");
      store.setPlaylistItems(p.name, items);
      did(viewer, "playlist remove", { playlist: p.name, path: removed });
      return { ok: true };
    },

    "POST /api/admin/playlists/rename": async ({ req, viewer }) => {
      const { name, to } = await body(Bodies.rename, req);
      const p = playlist(name);
      if (!store.renamePlaylist(p.name, to)) throw new HttpError(409, "That name is taken.");
      did(viewer, "playlist rename", { playlist: p.name, to });
      return { ok: true };
    },

    "POST /api/admin/playlists/delete": async ({ req, viewer }) => {
      const p = playlist((await body(Bodies.name, req)).name);
      store.deletePlaylist(p.name);
      did(viewer, "playlist delete", { playlist: p.name });
      return { ok: true };
    },

    "GET /api/admin/reports": () => store.reports(200).map((r) => ({ ...r, title: title(r.path) })),

    "GET /api/admin/flags": () => store.flags().map((f) => ({ ...f, title: title(f.path) })),

    "POST /api/admin/flags/unblock": async ({ req, viewer }) => {
      const { path } = await body(Bodies.path, req);
      store.unblock([path]);
      did(viewer, "flag unblock", { path });
      return { ok: true };
    },

    "POST /api/admin/flags/clear": async ({ req, viewer }) => {
      const { path } = await body(Bodies.path, req);
      const cleared = store.clearFlags(path);
      did(viewer, "flag clear", { path });
      return { cleared };
    },

    "GET /api/admin/logs": ({ url }) => {
      if (!d.logDir) return { enabled: false, entries: [], more: false };
      return {
        enabled: true,
        ...readLogs(d.logDir, {
          services: url.searchParams.get("services")?.split(",") ?? [...SERVICES],
          minLevel: Number(url.searchParams.get("level")) || 30,
          text: url.searchParams.get("q") ?? undefined,
          before: Number(url.searchParams.get("before")) || undefined,
          limit: Math.min(500, Number(url.searchParams.get("limit")) || 200),
        }),
      };
    },

    "GET /api/admin/audit": () => store.adminLog(200),

    "POST /api/admin/settings": async ({ req, viewer }) => {
      const input = await body(Bodies.settings, req);
      for (const [key, value] of Object.entries(input)) {
        if (value === undefined) continue;
        store.setLiveSetting(key, value); // null goes back to the default
        did(viewer, "setting", { key, value });
      }
      return { voteSkipRatio: voteRatio(store, d.settings), reportSkipsPerHour: reportSkipsPerHour(store) };
    },
  };
}
