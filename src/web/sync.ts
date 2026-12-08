import { readdir, readFile, rename, rm, stat, writeFile } from "node:fs/promises";
import { extname, join } from "node:path";
import type { Library } from "../core/library.ts";
import type { Log } from "../core/log.ts";
import type { PlaylistInfo, Store } from "../core/store.ts";
import { type HostPaths, resolveM3u, validPlaylistName, writeM3u } from "./m3u.ts";

export interface SyncDeps {
  store: Store;
  library: Library;
  log: Log;
  /** The playlist folder inside the container. */
  dir: string;
  host: HostPaths;
}

export interface SyncStatus {
  dir: string;
  lastRun: number | null;
  /** Why the last run failed, or null. */
  error: string | null;
}

interface PlaylistFile {
  fileName: string;
  mtime: number;
}

const EXTENSIONS = new Set([".m3u", ".m3u8"]);
const key = (name: string) => name.toLowerCase();

/**
 * Keeps the playlists in the database and the M3U files in a folder the same,
 * both ways. Whichever side changed since the last sync wins; if both did, the
 * newer one wins.
 */
export class PlaylistSync {
  readonly #d: SyncDeps;
  #running: Promise<void> | undefined;
  #again = false;
  /** Names already warned about, so the log is not repeated every run. */
  readonly #warned = new Set<string>();
  status: SyncStatus;

  constructor(deps: SyncDeps) {
    this.#d = deps;
    this.status = { dir: deps.dir, lastRun: null, error: null };
  }

  /** Runs a sync, or one more after the current one if it is already running. */
  run(): Promise<void> {
    if (this.#running) {
      this.#again = true;
      return this.#running;
    }
    this.#running = (async () => {
      try {
        do {
          this.#again = false;
          await this.#sync();
        } while (this.#again);
      } finally {
        this.#running = undefined;
      }
    })();
    return this.#running;
  }

  async #sync(): Promise<void> {
    const { store, library, log } = this.#d;
    // An empty library usually means the media folder is not mounted. Importing
    // now would empty every playlist, so wait.
    if (library.files.length === 0) {
      this.status = { ...this.status, error: "waiting for the media library" };
      return;
    }
    try {
      const files = await this.#listFiles();
      const playlists = new Map(store.playlistInfo().map((p) => [key(p.name), p]));
      const tombstones = new Map(store.tombstones().map((t) => [key(t.name), t]));

      for (const [k, file] of files) {
        try {
          const p = playlists.get(k);
          const tombstone = tombstones.get(k);
          // Delete the file if nobody touched it since it last matched the playlist.
          // Comparing clocks alone isn't enough: a file's time can be a little ahead.
          const untouched = file.mtime === tombstone?.fileMtime || Math.floor(file.mtime) <= (tombstone?.at ?? -1);
          if (!p && tombstone && untouched) {
            await rm(join(this.#d.dir, file.fileName), { force: true });
            store.clearTombstone(tombstone.name);
            log.info({ file: file.fileName }, "playlist deleted, removed its file");
          } else if (!p) {
            await this.#import(file, undefined);
          } else {
            await this.#reconcile(p, file);
          }
        } catch (error) {
          log.warn({ err: error, file: file.fileName }, "could not sync playlist file");
        }
      }

      for (const [k, p] of playlists) {
        if (files.has(k)) continue;
        try {
          const unchanged = p.syncedAt === p.updatedAt;
          if (p.fileMtime !== null && unchanged) {
            store.deletePlaylist(p.name);
            store.clearTombstone(p.name); // the file is already gone
            log.info({ playlist: p.name }, "playlist file deleted, removed the playlist");
          } else {
            await this.#export(p, p.fileName);
          }
        } catch (error) {
          log.warn({ err: error, playlist: p.name }, "could not write playlist file");
        }
      }

      for (const [k, t] of tombstones) if (!files.has(k)) store.clearTombstone(t.name);
      this.status = { ...this.status, lastRun: Date.now(), error: null };
    } catch (error) {
      const message = (error as Error).message;
      if (this.status.error !== message) {
        log.error({ err: error, dir: this.#d.dir }, "could not sync the playlist folder");
      }
      this.status = { ...this.status, error: message };
    }
  }

  async #listFiles(): Promise<Map<string, PlaylistFile>> {
    const files = new Map<string, PlaylistFile>();
    const entries = (await readdir(this.#d.dir, { withFileTypes: true }))
      .filter((e) => e.isFile() && !e.name.startsWith("."))
      .filter((e) => EXTENSIONS.has(extname(e.name).toLowerCase()))
      .sort((a, b) => a.name.localeCompare(b.name));
    for (const e of entries) {
      const name = e.name.slice(0, -extname(e.name).length);
      if (!validPlaylistName(name)) continue;
      const k = key(name);
      if (files.has(k)) {
        this.#warnOnce(`dup:${k}`, { file: e.name }, "two playlist files have the same name");
        continue;
      }
      const { mtimeMs } = await stat(join(this.#d.dir, e.name));
      files.set(k, { fileName: e.name, mtime: mtimeMs });
    }
    return files;
  }

  async #reconcile(p: PlaylistInfo, file: PlaylistFile): Promise<void> {
    const fileChanged =
      p.fileMtime === null || p.fileName !== file.fileName || file.mtime !== p.fileMtime;
    const dbChanged = p.syncedAt !== p.updatedAt;
    if (p.folder !== null) {
      // The folder decides what this playlist holds, so the file only mirrors it.
      if (fileChanged && !dbChanged) {
        this.#warnOnce(`folder:${p.name}:${file.mtime}`, { playlist: p.name },
          "this playlist follows a folder: its file was rewritten, not imported");
      }
      if (fileChanged || dbChanged) await this.#export(p, file.fileName);
      return;
    }
    if (fileChanged && (!dbChanged || file.mtime > p.updatedAt)) {
      if (dbChanged) {
        this.#d.log.warn({ playlist: p.name }, "playlist changed in both places: the file was newer");
      }
      await this.#import(file, p);
    } else if (dbChanged) {
      if (fileChanged) {
        this.#d.log.warn({ playlist: p.name }, "playlist changed in both places: kept this one");
      }
      await this.#export(p, file.fileName);
    } else if (p.missing > 0) {
      // Entries may have been missing only because the library had not been
      // rescanned yet. Try again, without touching the file.
      await this.#import(file, p, true);
    }
  }

  async #import(file: PlaylistFile, p: PlaylistInfo | undefined, onlyIfBetter = false) {
    const { store, library, log } = this.#d;
    const text = await readFile(join(this.#d.dir, file.fileName), "utf8");
    const { paths, entries, missing } = resolveM3u(text, library.files, this.#d.host);
    if (onlyIfBetter && (missing >= p!.missing || p!.syncedAt !== p!.updatedAt)) return;
    if (entries > 0 && paths.length === 0) {
      this.#warnOnce(`none:${file.fileName}:${file.mtime}`, { file: file.fileName },
        "no entries in this playlist file are in the media library: not imported");
      return;
    }
    const name = p?.name ?? file.fileName.slice(0, -extname(file.fileName).length);
    let updatedAt: number | undefined;
    if (p) updatedAt = store.setPlaylistItems(name, paths, missing);
    else if (store.createPlaylist(name, paths, missing)) {
      updatedAt = store.playlistInfo().find((i) => key(i.name) === key(name))?.updatedAt;
    }
    if (updatedAt === undefined) return; // changed meanwhile; the next run sorts it out
    store.markSynced(name, updatedAt, file.fileName, file.mtime);
    log.info({ playlist: name, videos: paths.length, missing }, "imported playlist file");
  }

  async #export(p: PlaylistInfo, existing: string | null): Promise<void> {
    const { store, log, dir, host } = this.#d;
    if (!validPlaylistName(p.name)) {
      this.#warnOnce(`name:${p.name}`, { playlist: p.name },
        "playlist name can't be a file name: not written to the folder");
      return;
    }
    const fileName = existing ?? `${p.name}.m3u8`;
    const tmp = join(dir, `.${fileName}.tmp`);
    await writeFile(tmp, writeM3u(store.playlistItems(p.name), host));
    await rename(tmp, join(dir, fileName));
    const { mtimeMs } = await stat(join(dir, fileName));
    store.markSynced(p.name, p.updatedAt, fileName, mtimeMs);
    log.info({ playlist: p.name, file: fileName }, "wrote playlist file");
  }

  #warnOnce(id: string, data: object, message: string): void {
    if (this.#warned.has(id)) return;
    this.#warned.add(id);
    this.#d.log.warn(data, message);
  }
}
