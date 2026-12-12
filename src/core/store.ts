import Database from "better-sqlite3";
import { inFolder } from "./library.ts";

/**
 * The only link between the bot and the streamer. The bot records what should
 * be playing; the streamer reads that and makes it so. Either process can be
 * down without affecting the other.
 *
 * Every play of an item gets a new `playId`. Anything that acts on "the current
 * video" passes the playId it saw, so a late skip, vote or position update can
 * never hit the next video by accident.
 */

export interface PlayerState {
  playId: number;
  path: string | null;
  position: number;
  duration: number | null;
  paused: boolean;
  /** Playlist that refills the queue. null = the whole library, shuffled. */
  playlist: string | null;
}

export interface QueueItem {
  id: number;
  path: string;
  /** Discord user who asked for it. null = added automatically. */
  addedBy: string | null;
}

export interface Flag {
  path: string;
  source: "user" | "playback";
  reason: string;
  reportedBy: string | null;
  count: number;
  lastAt: number;
  /** Blocked files never play until the owner clears the flag. */
  blocked: boolean;
}

export interface StreamerStatus {
  seenAt: number;
  status: string;
  userId: string | null;
  /** When it last went live. */
  connectedAt: number | null;
}

/** How a play ended. */
export type EndReason = "finished" | "skipped" | "vote" | "reported" | "failed" | "replaced";

export interface HistoryEntry {
  id: number;
  path: string;
  startedAt: number;
  /** null while it is still the current video. */
  endedAt: number | null;
  /** Seconds reached. */
  position: number;
  duration: number | null;
  how: EndReason | null;
}

/** A playlist with what the M3U folder sync needs to know about it. */
export interface PlaylistInfo {
  name: string;
  size: number;
  /** Entries left out on import because they are not in the library. */
  missing: number;
  /** Changes on every edit. */
  updatedAt: number;
  /** `updatedAt` when it last matched its file. null = never synced. */
  syncedAt: number | null;
  fileName: string | null;
  fileMtime: number | null;
  /** Library folder whose videos this playlist always holds. null = a hand-made list. */
  folder: string | null;
}

export interface Tombstone {
  name: string;
  fileName: string | null;
  at: number;
  /** The file's time when it last matched the playlist. Unchanged since = safe to delete. */
  fileMtime: number | null;
}

/** Added to the queue from the web page rather than by a Discord user. */
export const WEB_USER = "web";

/** Each entry upgrades the database by one version (PRAGMA user_version). Append only. */
const MIGRATIONS = [
  `
CREATE TABLE IF NOT EXISTS queue (
  id INTEGER PRIMARY KEY AUTOINCREMENT,
  pos INTEGER NOT NULL,
  path TEXT NOT NULL,
  added_by TEXT,
  auto INTEGER NOT NULL
);
CREATE INDEX IF NOT EXISTS queue_order ON queue (auto, pos);
CREATE TABLE IF NOT EXISTS playlists (name TEXT PRIMARY KEY COLLATE NOCASE);
CREATE TABLE IF NOT EXISTS playlist_items (
  playlist TEXT NOT NULL COLLATE NOCASE REFERENCES playlists (name) ON DELETE CASCADE,
  pos INTEGER NOT NULL,
  path TEXT NOT NULL,
  PRIMARY KEY (playlist, pos)
);
CREATE TABLE IF NOT EXISTS flags (
  path TEXT PRIMARY KEY,
  source TEXT NOT NULL,
  reason TEXT NOT NULL,
  reported_by TEXT,
  count INTEGER NOT NULL,
  last_at INTEGER NOT NULL,
  blocked INTEGER NOT NULL
);
CREATE TABLE IF NOT EXISTS votes (user_id TEXT PRIMARY KEY);
CREATE TABLE IF NOT EXISTS player (
  id INTEGER PRIMARY KEY CHECK (id = 1),
  play_id INTEGER NOT NULL DEFAULT 0,
  path TEXT,
  position REAL NOT NULL DEFAULT 0,
  duration REAL,
  paused INTEGER NOT NULL DEFAULT 0,
  playlist TEXT COLLATE NOCASE
);
CREATE TABLE IF NOT EXISTS streamer (
  id INTEGER PRIMARY KEY CHECK (id = 1),
  seen_at INTEGER NOT NULL DEFAULT 0,
  status TEXT NOT NULL DEFAULT 'never started',
  user_id TEXT,
  crashes INTEGER NOT NULL DEFAULT 0
);
INSERT OR IGNORE INTO player (id) VALUES (1);
INSERT OR IGNORE INTO streamer (id) VALUES (1);
`,
  `
CREATE TABLE history (
  id INTEGER PRIMARY KEY AUTOINCREMENT,
  play_id INTEGER NOT NULL,
  path TEXT NOT NULL,
  started_at INTEGER NOT NULL,
  ended_at INTEGER,
  position REAL NOT NULL DEFAULT 0,
  duration REAL,
  how TEXT
);
CREATE INDEX history_started ON history (started_at);
CREATE INDEX history_play ON history (play_id);
CREATE TABLE streamer_starts (at INTEGER NOT NULL);
ALTER TABLE streamer ADD COLUMN connected_at INTEGER;
CREATE TABLE bot (
  id INTEGER PRIMARY KEY CHECK (id = 1),
  seen_at INTEGER NOT NULL DEFAULT 0,
  viewers INTEGER NOT NULL DEFAULT 0
);
INSERT INTO bot (id) VALUES (1);
ALTER TABLE playlists ADD COLUMN updated_at INTEGER NOT NULL DEFAULT 0;
ALTER TABLE playlists ADD COLUMN synced_at INTEGER;
ALTER TABLE playlists ADD COLUMN file_name TEXT;
ALTER TABLE playlists ADD COLUMN file_mtime REAL;
ALTER TABLE playlists ADD COLUMN missing INTEGER NOT NULL DEFAULT 0;
CREATE TABLE playlist_tombstones (
  name TEXT PRIMARY KEY COLLATE NOCASE,
  file_name TEXT,
  at INTEGER NOT NULL
);
CREATE TABLE sessions (
  id TEXT PRIMARY KEY,
  created_at INTEGER NOT NULL,
  seen_at INTEGER NOT NULL
);
`,
  // 3: library folders chosen on the web page, and playlists that follow a folder
  `
CREATE TABLE library_roots (path TEXT PRIMARY KEY);
ALTER TABLE playlists ADD COLUMN folder TEXT;
ALTER TABLE playlist_tombstones ADD COLUMN file_mtime REAL;
`,
  // 4: the watch portal: viewers' sessions, their watch time, and who is in voice
  `
CREATE TABLE portal_sessions (
  id TEXT PRIMARY KEY,
  user_id TEXT NOT NULL,
  name TEXT NOT NULL,
  avatar TEXT,
  refresh_token TEXT NOT NULL,
  created_at INTEGER NOT NULL,
  seen_at INTEGER NOT NULL,
  checked_at INTEGER NOT NULL,
  watching_at INTEGER
);
CREATE INDEX portal_sessions_watching ON portal_sessions (watching_at);
CREATE TABLE watch_time (
  user_id TEXT PRIMARY KEY,
  name TEXT NOT NULL,
  seconds INTEGER NOT NULL DEFAULT 0,
  updated_at INTEGER NOT NULL
);
ALTER TABLE bot ADD COLUMN listeners TEXT NOT NULL DEFAULT '[]';
ALTER TABLE votes ADD COLUMN anywhere INTEGER NOT NULL DEFAULT 0;
`,
  // 5: the portal's instant messenger
  `
CREATE TABLE im_messages (
  id INTEGER PRIMARY KEY,
  from_id TEXT NOT NULL,
  to_id TEXT NOT NULL,
  body TEXT NOT NULL,
  sent_at INTEGER NOT NULL,
  read_at INTEGER
);
CREATE INDEX im_messages_unread ON im_messages (to_id, read_at);
CREATE INDEX im_messages_pair ON im_messages (from_id, to_id, id);
CREATE INDEX im_messages_sent ON im_messages (sent_at);
CREATE TABLE im_away (user_id TEXT PRIMARY KEY, message TEXT NOT NULL);
`,
  // 6: invisible mode, the lobby chat room, reports, admins and their actions, live settings
  `
ALTER TABLE portal_sessions ADD COLUMN admin INTEGER NOT NULL DEFAULT 0;
CREATE TABLE im_invisible (user_id TEXT PRIMARY KEY);
CREATE TABLE lobby_messages (
  id INTEGER PRIMARY KEY,
  user_id TEXT,
  name TEXT NOT NULL,
  body TEXT NOT NULL,
  sent_at INTEGER NOT NULL
);
CREATE INDEX lobby_messages_sent ON lobby_messages (sent_at);
CREATE TABLE reports (
  id INTEGER PRIMARY KEY,
  path TEXT NOT NULL,
  reason TEXT NOT NULL,
  user_id TEXT NOT NULL,
  name TEXT NOT NULL,
  at INTEGER NOT NULL,
  skipped INTEGER NOT NULL,
  posted_at INTEGER
);
CREATE INDEX reports_user ON reports (user_id, at);
CREATE INDEX reports_unposted ON reports (posted_at);
CREATE TABLE admin_log (
  id INTEGER PRIMARY KEY,
  user_id TEXT NOT NULL,
  name TEXT NOT NULL,
  action TEXT NOT NULL,
  detail TEXT NOT NULL,
  at INTEGER NOT NULL
);
CREATE TABLE live_settings (key TEXT PRIMARY KEY, value TEXT NOT NULL);
`,
  // 7: Discord perks, for casino badges and bonuses
  `
ALTER TABLE portal_sessions ADD COLUMN nitro INTEGER NOT NULL DEFAULT 0;
ALTER TABLE portal_sessions ADD COLUMN booster INTEGER NOT NULL DEFAULT 0;
`,
];

export interface Vote {
  id: string;
  /** Cast from the control channel. */
  anywhere: boolean;
}

/** A watch portal session. `refreshToken` is encrypted by the portal before it gets here. */
export interface PortalSession {
  userId: string;
  name: string;
  avatar: string | null;
  refreshToken: string;
  createdAt: number;
  seenAt: number;
  checkedAt: number;
  watchingAt: number | null;
  /** Held the admin role at the last check. */
  admin: boolean;
  /** Had Nitro, and boosted the server, at the last check. */
  nitro: boolean;
  booster: boolean;
}

/** A buddy: someone with a portal session, so someone who has the watcher role. */
export interface Buddy {
  id: string;
  name: string;
  avatar: string | null;
  seenAt: number;
  watchingAt: number | null;
  away: string | null;
  invisible: boolean;
}

export interface LobbyMessage {
  id: number;
  /** Null for the room's own notices, such as what's playing. */
  userId: string | null;
  name: string;
  body: string;
  sentAt: number;
}

export interface Report {
  id: number;
  path: string;
  reason: string;
  userId: string;
  name: string;
  at: number;
  skipped: boolean;
  postedAt: number | null;
}

export interface AdminAction {
  id: number;
  userId: string;
  name: string;
  action: string;
  detail: string;
  at: number;
}

export interface InstantMessage {
  id: number;
  from: string;
  to: string;
  body: string;
  sentAt: number;
  read: boolean;
}

/** The longest gap between two "still watching" reports that still counts as watching. */
export const WATCH_GAP_MS = 60_000;

export class Store {
  readonly #db: Database.Database;

  constructor(file: string) {
    this.#db = new Database(file, { timeout: 10_000 });
    this.#db.pragma("journal_mode = WAL");
    this.#db.pragma("synchronous = FULL"); // survive power loss, not just a crash
    this.#db.pragma("foreign_keys = ON");
    this.#tx(() => {
      const version = this.#db.pragma("user_version", { simple: true }) as number;
      for (const [i, sql] of MIGRATIONS.entries()) {
        if (i < version) continue;
        this.#db.exec(sql);
        this.#db.pragma(`user_version = ${i + 1}`);
      }
    });
  }

  close(): void {
    this.#db.close();
  }

  /** Takes the write lock up front; a read-then-write transaction could otherwise fail as busy. */
  #tx<T>(fn: () => T): T {
    return this.#db.transaction(fn).immediate();
  }

  #run(sql: string, ...args: unknown[]): number {
    return this.#db.prepare(sql).run(...args).changes;
  }

  #all<T>(sql: string, ...args: unknown[]): T[] {
    return this.#db.prepare(sql).all(...args) as T[];
  }

  // ---- player ----

  player(): PlayerState {
    const [row] = this.#all<Omit<PlayerState, "paused"> & { paused: number }>(
      "SELECT play_id AS playId, path, position, duration, paused, playlist FROM player",
    );
    return { ...row!, paused: row!.paused === 1 };
  }

  /**
   * Moves on to the next queued item, if `playId` is still the current one.
   * Returns false if something else already moved on. `how` is recorded in the
   * history as the way the current video ended.
   */
  advance(playId: number, how: EndReason = "skipped"): boolean {
    return this.#tx(() => {
      const now = this.player();
      if (now.playId !== playId) return false;
      const at = Date.now();
      if (now.path !== null) {
        this.#run(
          `UPDATE history SET ended_at = ?, position = ?, duration = ?, how = ?
           WHERE play_id = ? AND ended_at IS NULL`,
          at,
          now.position,
          now.duration,
          how,
          playId,
        );
      }
      const [next] = this.#all<{ id: number; path: string }>(
        "SELECT id, path FROM queue ORDER BY auto, pos LIMIT 1",
      );
      if (next) this.#run("DELETE FROM queue WHERE id = ?", next.id);
      this.#run("DELETE FROM votes");
      this.#run(
        "UPDATE player SET play_id = play_id + 1, path = ?, position = 0, duration = NULL",
        next?.path ?? null,
      );
      if (next) {
        this.#run(
          "INSERT INTO history (play_id, path, started_at) VALUES (?, ?, ?)",
          playId + 1,
          next.path,
          at,
        );
      }
      return true;
    });
  }

  /** Plays a file immediately, replacing the current one. Returns false if it is blocked. */
  playNow(path: string, userId: string): boolean {
    return this.#tx(() => {
      if (this.isBlocked(path)) return false;
      this.#run(
        `INSERT INTO queue (pos, path, added_by, auto)
         VALUES ((SELECT coalesce(min(pos), 0) - 1 FROM queue WHERE auto = 0), ?, ?, 0)`,
        path,
        userId,
      );
      this.setPaused(false);
      return this.advance(this.player().playId, "replaced");
    });
  }

  setPaused(paused: boolean): void {
    this.#run("UPDATE player SET paused = ?", paused ? 1 : 0);
  }

  saveProgress(playId: number, position: number, duration: number | null): void {
    this.#run(
      "UPDATE player SET position = ?, duration = ? WHERE play_id = ?",
      position,
      duration,
      playId,
    );
  }

  // ---- queue: people's requests first, then automatically added items ----

  queue(): QueueItem[] {
    return this.#all("SELECT id, path, added_by AS addedBy FROM queue ORDER BY auto, pos");
  }

  /** Returns false if the file is blocked. */
  enqueue(path: string, userId: string): boolean {
    return this.#tx(() => {
      if (this.isBlocked(path)) return false;
      this.#append([path], userId, 0);
      return true;
    });
  }

  /** Tops up an empty queue. Does nothing if someone changed the queue or playlist meanwhile. */
  refill(paths: string[], playlist: string | null): number {
    return this.#tx(() => {
      if (this.player().playlist !== playlist || this.queue().length > 0) return 0;
      return this.#append(paths, null, 1);
    });
  }

  remove(id: number): string | undefined {
    return this.#all<{ path: string }>("DELETE FROM queue WHERE id = ? RETURNING path", id)[0]
      ?.path;
  }

  /**
   * Moves a queued item to a new place among the items of its own kind
   * (requests or automatic), so requests still come first. Returns false if it is gone.
   */
  moveQueueItem(id: number, index: number): boolean {
    return this.#tx(() => {
      const [item] = this.#all<{ auto: number }>("SELECT auto FROM queue WHERE id = ?", id);
      if (!item) return false;
      const ids = this.#all<{ id: number }>(
        "SELECT id FROM queue WHERE auto = ? ORDER BY pos",
        item.auto,
      ).map((r) => r.id);
      ids.splice(ids.indexOf(id), 1);
      ids.splice(Math.max(0, Math.min(index, ids.length)), 0, id);
      const update = this.#db.prepare("UPDATE queue SET pos = ? WHERE id = ?");
      ids.forEach((qid, pos) => update.run(pos + 1, qid));
      return true;
    });
  }

  /** Shuffles requests and automatic items separately, so requests still come first. */
  shuffle(): number {
    return this.#run("UPDATE queue SET pos = abs(random() % 1000000000)");
  }

  #append(paths: string[], userId: string | null, auto: 0 | 1): number {
    const start = this.#all<{ pos: number }>(
      "SELECT coalesce(max(pos), 0) + 1 AS pos FROM queue WHERE auto = ?",
      auto,
    )[0]!.pos;
    const allowed = paths.filter((p) => !this.isBlocked(p));
    const insert = this.#db.prepare(
      "INSERT INTO queue (pos, path, added_by, auto) VALUES (?, ?, ?, ?)",
    );
    allowed.forEach((path, i) => insert.run(start + i, path, userId, auto));
    return allowed.length;
  }

  // ---- playlists ----

  playlists(): { name: string; size: number }[] {
    return this.#all(
      `SELECT name, (SELECT count(*) FROM playlist_items WHERE playlist = name) AS size
       FROM playlists ORDER BY name`,
    );
  }

  playlistItems(name: string): string[] {
    return this.#all<{ path: string }>(
      "SELECT path FROM playlist_items WHERE playlist = ? ORDER BY pos",
      name,
    ).map((r) => r.path);
  }

  /** Everything about each playlist, for the web page and the M3U folder sync. */
  playlistInfo(): PlaylistInfo[] {
    return this.#all(
      `SELECT name, (SELECT count(*) FROM playlist_items WHERE playlist = name) AS size, missing,
         updated_at AS updatedAt, synced_at AS syncedAt, file_name AS fileName,
         file_mtime AS fileMtime, folder
       FROM playlists ORDER BY name`,
    );
  }

  /** Returns false if the name is taken. `folder`: the playlist follows that library folder. */
  createPlaylist(name: string, paths: string[], missing = 0, folder: string | null = null): boolean {
    return this.#tx(() => {
      if (!this.#run("INSERT OR IGNORE INTO playlists (name, folder) VALUES (?, ?)", name, folder)) {
        return false;
      }
      this.#fillPlaylist(name, paths, missing);
      return true;
    });
  }

  /** Saves the current video and queue under a name, replacing any playlist already there. */
  savePlaylist(name: string): number {
    return this.#tx(() => {
      const current = this.player().path;
      const paths = [...(current ? [current] : []), ...this.queue().map((q) => q.path)];
      if (paths.length === 0) return 0;
      this.#run("INSERT OR IGNORE INTO playlists (name) VALUES (?)", name);
      this.#run("UPDATE playlists SET folder = NULL WHERE name = ?", name); // now a fixed list
      this.#fillPlaylist(name, paths, 0);
      return paths.length;
    });
  }

  /**
   * Replaces a playlist's items. Returns its new `updatedAt`, or undefined if
   * there is no such playlist.
   */
  setPlaylistItems(name: string, paths: string[], missing = 0): number | undefined {
    return this.#tx(() => {
      if (!this.#hasPlaylist(name)) return undefined;
      return this.#fillPlaylist(name, paths, missing);
    });
  }

  /** Returns false if there is no such playlist or the new name is taken. */
  renamePlaylist(from: string, to: string): boolean {
    return this.#tx(() => {
      const [old] = this.#all<{ name: string; fileName: string | null; fileMtime: number | null; missing: number; folder: string | null }>(
        "SELECT name, file_name AS fileName, file_mtime AS fileMtime, missing, folder FROM playlists WHERE name = ?",
        from,
      );
      if (!old) return false;
      if (old.name.toLowerCase() !== to.toLowerCase() && this.#hasPlaylist(to)) return false;
      const items = this.playlistItems(from);
      const active = this.player().playlist?.toLowerCase() === old.name.toLowerCase();
      this.#run("DELETE FROM playlists WHERE name = ?", from);
      if (old.fileName !== null) this.#tombstone(old.name, old.fileName, old.fileMtime);
      this.#run("INSERT INTO playlists (name, folder) VALUES (?, ?)", to, old.folder);
      this.#fillPlaylist(to, items, old.missing);
      if (active) this.#run("UPDATE player SET playlist = ?", to);
      return true;
    });
  }

  /**
   * Makes a playlist follow a library folder, filling it from `files` now, or
   * (folder null) turns it back into a fixed list that keeps its videos.
   * Returns false if there is no such playlist.
   */
  setPlaylistFolder(name: string, folder: string | null, files: readonly string[]): boolean {
    return this.#tx(() => {
      if (!this.#run("UPDATE playlists SET folder = ? WHERE name = ?", folder, name)) return false;
      if (folder !== null) this.#fillPlaylist(name, inFolder(files, folder), 0);
      return true;
    });
  }

  /**
   * Brings playlists that follow a folder in line with a fresh library scan.
   * A folder with no videos is left alone: its drive is probably not mounted.
   * Returns the names of the playlists that changed.
   */
  refreshFolderPlaylists(files: readonly string[]): string[] {
    return this.#tx(() => {
      const changed: string[] = [];
      const linked = this.#all<{ name: string; folder: string }>(
        "SELECT name, folder FROM playlists WHERE folder IS NOT NULL",
      );
      for (const { name, folder } of linked) {
        const paths = inFolder(files, folder);
        if (paths.length === 0) continue;
        const old = this.playlistItems(name);
        if (old.length === paths.length && old.every((p, i) => p === paths[i])) continue;
        this.#fillPlaylist(name, paths, 0);
        changed.push(name);
      }
      return changed;
    });
  }

  #hasPlaylist(name: string): boolean {
    return this.#all("SELECT 1 FROM playlists WHERE name = ?", name).length > 0;
  }

  /** Writes the items and marks the playlist changed. Returns the new `updatedAt`. */
  #fillPlaylist(name: string, paths: string[], missing: number): number {
    this.#run("DELETE FROM playlist_items WHERE playlist = ?", name);
    const insert = this.#db.prepare("INSERT INTO playlist_items VALUES (?, ?, ?)");
    paths.forEach((path, i) => insert.run(name, i, path));
    this.#run("DELETE FROM playlist_tombstones WHERE name = ?", name);
    // Always moves forward, even for two edits in the same millisecond.
    return this.#all<{ at: number }>(
      `UPDATE playlists SET missing = ?, updated_at = max(?, updated_at + 1)
       WHERE name = ? RETURNING updated_at AS at`,
      missing,
      Date.now(),
      name,
    )[0]!.at;
  }

  /**
   * Makes a playlist (or, for null, the whole library) the background rotation.
   * Keeps the current video and people's requests. Returns undefined if there is
   * no such playlist, otherwise the number of items queued.
   */
  loadPlaylist(name: string | null): number | undefined {
    return this.#tx(() => {
      if (name !== null && !this.#hasPlaylist(name)) return undefined;
      this.#run("DELETE FROM queue WHERE auto = 1");
      this.#run("UPDATE player SET playlist = ?", name);
      return name === null ? 0 : this.#append(this.playlistItems(name), null, 1);
    });
  }

  deletePlaylist(name: string): boolean {
    return this.#tx(() => {
      const [old] = this.#all<{ name: string; fileName: string | null; fileMtime: number | null }>(
        "SELECT name, file_name AS fileName, file_mtime AS fileMtime FROM playlists WHERE name = ?",
        name,
      );
      if (!old) return false;
      this.#run("UPDATE player SET playlist = NULL WHERE playlist = ?", name);
      this.#run("DELETE FROM playlists WHERE name = ?", name);
      if (old.fileName !== null) this.#tombstone(old.name, old.fileName, old.fileMtime);
      return true;
    });
  }

  // ---- library folders ----

  /** Folders inside the media folder that make up the library. Empty = all of it. */
  libraryRoots(): string[] {
    return this.#all<{ path: string }>("SELECT path FROM library_roots ORDER BY path").map((r) => r.path);
  }

  setLibraryRoots(paths: readonly string[]): void {
    this.#tx(() => {
      this.#run("DELETE FROM library_roots");
      for (const p of paths) this.#run("INSERT OR IGNORE INTO library_roots (path) VALUES (?)", p);
    });
  }

  // ---- M3U folder sync ----

  /** Remembers a deleted playlist's file, so the sync deletes the file too. */
  #tombstone(name: string, fileName: string, fileMtime: number | null): void {
    this.#run(
      "INSERT OR REPLACE INTO playlist_tombstones (name, file_name, at, file_mtime) VALUES (?, ?, ?, ?)",
      name,
      fileName,
      Date.now(),
      fileMtime,
    );
  }

  tombstones(): Tombstone[] {
    return this.#all("SELECT name, file_name AS fileName, at, file_mtime AS fileMtime FROM playlist_tombstones");
  }

  clearTombstone(name: string): void {
    this.#run("DELETE FROM playlist_tombstones WHERE name = ?", name);
  }

  /**
   * Records that a playlist matches its file. Does nothing, and returns false, if
   * the playlist changed after `updatedAt`: the next sync picks that change up.
   */
  markSynced(name: string, updatedAt: number, fileName: string, fileMtime: number): boolean {
    return (
      this.#run(
        `UPDATE playlists SET synced_at = updated_at, file_name = ?, file_mtime = ?
         WHERE name = ? AND updated_at = ?`,
        fileName,
        fileMtime,
        name,
        updatedAt,
      ) > 0
    );
  }

  // ---- vote-skip ----

  /** Records a vote and returns everyone who has voted, or undefined if the video changed. */
  /**
   * Adds a vote to skip the current video, once per person, and returns all votes.
   * `anywhere`: cast from the control channel, so it counts even if the voter isn't watching.
   */
  vote(playId: number, userId: string, anywhere = false): Vote[] | undefined {
    return this.#tx(() => {
      if (this.player().playId !== playId) return undefined;
      this.#run(
        `INSERT INTO votes (user_id, anywhere) VALUES (?, ?)
         ON CONFLICT (user_id) DO UPDATE SET anywhere = max(anywhere, excluded.anywhere)`,
        userId,
        anywhere ? 1 : 0,
      );
      return this.votes();
    });
  }

  /** Votes to skip the current video. */
  votes(): Vote[] {
    return this.#all<{ id: string; anywhere: number }>("SELECT user_id AS id, anywhere FROM votes").map(
      (r) => ({ id: r.id, anywhere: r.anywhere === 1 }),
    );
  }

  // ---- broken files ----

  isBlocked(path: string): boolean {
    return this.#all("SELECT 1 FROM flags WHERE path = ? AND blocked = 1", path).length > 0;
  }

  flag(path: string, source: Flag["source"], reason: string, reportedBy: string | null): void {
    this.#tx(() => {
      this.#run(
        `INSERT INTO flags VALUES (?, ?, ?, ?, 1, ?, 1)
         ON CONFLICT (path) DO UPDATE SET source = excluded.source, reason = excluded.reason,
           reported_by = excluded.reported_by, count = count + 1,
           last_at = excluded.last_at, blocked = 1`,
        path,
        source,
        reason,
        reportedBy,
        Date.now(),
      );
      this.#run("DELETE FROM queue WHERE path = ?", path);
    });
  }

  /** Keeps the flags for review but lets the files play again. */
  unblock(paths: string[]): void {
    this.#tx(() => {
      for (const path of paths) this.#run("UPDATE flags SET blocked = 0 WHERE path = ?", path);
    });
  }

  flags(): Flag[] {
    return this.#all<Omit<Flag, "blocked"> & { blocked: number }>(
      `SELECT path, source, reason, reported_by AS reportedBy, count, last_at AS lastAt, blocked
       FROM flags ORDER BY last_at DESC`,
    ).map((f) => ({ ...f, blocked: f.blocked === 1 }));
  }

  /** Clears one flag, or all of them. */
  clearFlags(path?: string): number {
    return path === undefined
      ? this.#run("DELETE FROM flags")
      : this.#run("DELETE FROM flags WHERE path = ?", path);
  }

  // ---- streamer status ----

  reportStreamer(status: string, userId?: string): void {
    this.#run(
      "UPDATE streamer SET seen_at = ?, status = ?, user_id = coalesce(?, user_id)",
      Date.now(),
      status,
      userId ?? null,
    );
  }

  streamer(): StreamerStatus {
    return this.#all<StreamerStatus>(
      `SELECT seen_at AS seenAt, status, user_id AS userId, connected_at AS connectedAt
       FROM streamer`,
    )[0]!;
  }

  /** Called each time the streamer goes live. */
  streamerStarted(): void {
    this.#tx(() => {
      const at = Date.now();
      this.#run("UPDATE streamer SET connected_at = ?", at);
      this.#run("INSERT INTO streamer_starts (at) VALUES (?)", at);
    });
  }

  /** Starts in a row that did not end in a stable run or a clean stop. */
  crashes(): number {
    return this.#all<{ n: number }>("SELECT crashes AS n FROM streamer")[0]!.n;
  }

  setCrashes(n: number): void {
    this.#run("UPDATE streamer SET crashes = ?", n);
  }

  // ---- bot status ----

  /** `listeners`: Discord user IDs of the people in the voice channel. */
  reportBot(listeners: string[]): void {
    this.#run(
      "UPDATE bot SET seen_at = ?, viewers = ?, listeners = ?",
      Date.now(),
      listeners.length,
      JSON.stringify(listeners),
    );
  }

  bot(): { seenAt: number; viewers: number; listeners: string[] } {
    const row = this.#all<{ seenAt: number; viewers: number; listeners: string }>(
      "SELECT seen_at AS seenAt, viewers, listeners FROM bot",
    )[0]!;
    return { ...row, listeners: JSON.parse(row.listeners) as string[] };
  }

  // ---- history and metrics ----

  /** Newest first. `before` is a history id, for paging. */
  history(limit: number, before?: number): HistoryEntry[] {
    return this.#all(
      `SELECT id, path, started_at AS startedAt, ended_at AS endedAt, position, duration, how
       FROM history WHERE id < ? ORDER BY id DESC LIMIT ?`,
      before ?? Number.MAX_SAFE_INTEGER,
      limit,
    );
  }

  /** Plays since a time, oldest first, as [startedAt, seconds played, how]. */
  playsSince(since: number): [number, number, EndReason | null][] {
    const current = this.player();
    return this.#all<{ startedAt: number; position: number; how: EndReason | null; playId: number }>(
      `SELECT started_at AS startedAt, position, how, play_id AS playId
       FROM history WHERE started_at >= ? ORDER BY id`,
      since,
    ).map((r) => [
      r.startedAt,
      r.how === null && r.playId === current.playId ? current.position : r.position,
      r.how,
    ]);
  }

  /** Most played files since a time. Failed attempts don't count. */
  topPlayed(since: number, limit: number): { path: string; plays: number }[] {
    return this.#all(
      `SELECT path, count(*) AS plays FROM history
       WHERE started_at >= ? AND (how IS NULL OR how != 'failed')
       GROUP BY path ORDER BY plays DESC, path LIMIT ?`,
      since,
      limit,
    );
  }

  streamerStartsSince(since: number): number {
    return this.#all<{ n: number }>(
      "SELECT count(*) AS n FROM streamer_starts WHERE at >= ?",
      since,
    )[0]!.n;
  }

  /** Deletes history and other records older than a time. */
  prune(before: number): void {
    this.#tx(() => {
      this.#run("DELETE FROM history WHERE started_at < ? AND ended_at IS NOT NULL", before);
      this.#run("DELETE FROM streamer_starts WHERE at < ?", before);
      this.#run("DELETE FROM playlist_tombstones WHERE at < ?", before);
    });
  }

  // ---- web sessions: stored as hashes, never the session ID itself ----

  createSession(hash: string, now: number): void {
    this.#run("INSERT INTO sessions VALUES (?, ?, ?)", hash, now, now);
  }

  /** True if the session is valid, and marks it used. Deletes expired sessions. */
  useSession(hash: string, now: number, maxAgeMs: number, maxIdleMs: number): boolean {
    this.#run(
      "DELETE FROM sessions WHERE created_at < ? OR seen_at < ?",
      now - maxAgeMs,
      now - maxIdleMs,
    );
    return this.#run("UPDATE sessions SET seen_at = ? WHERE id = ?", now, hash) > 0;
  }

  deleteSession(hash: string): void {
    this.#run("DELETE FROM sessions WHERE id = ?", hash);
  }

  // ---- watch portal sessions, also stored as hashes ----

  createPortalSession(
    hash: string,
    s: Omit<PortalSession, "seenAt" | "watchingAt" | "admin" | "nitro" | "booster"> & { admin?: boolean; nitro?: boolean; booster?: boolean },
  ): void {
    this.#run(
      `INSERT INTO portal_sessions (id, user_id, name, avatar, refresh_token, created_at, seen_at, checked_at, admin, nitro, booster)
       VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)`,
      hash,
      s.userId,
      s.name,
      s.avatar,
      s.refreshToken,
      s.createdAt,
      s.createdAt,
      s.checkedAt,
      s.admin ? 1 : 0,
      s.nitro ? 1 : 0,
      s.booster ? 1 : 0,
    );
  }

  /** The session, marked used, or undefined. Deletes expired sessions first. */
  usePortalSession(hash: string, now: number, maxAgeMs: number, maxIdleMs: number): PortalSession | undefined {
    this.#run(
      "DELETE FROM portal_sessions WHERE created_at < ? OR seen_at < ?",
      now - maxAgeMs,
      now - maxIdleMs,
    );
    if (this.#run("UPDATE portal_sessions SET seen_at = ? WHERE id = ?", now, hash) === 0) return undefined;
    const s = this.#all<Omit<PortalSession, "admin" | "nitro" | "booster"> & { admin: number; nitro: number; booster: number }>(
      `SELECT user_id AS userId, name, avatar, refresh_token AS refreshToken, created_at AS createdAt,
              seen_at AS seenAt, checked_at AS checkedAt, watching_at AS watchingAt, admin, nitro, booster
       FROM portal_sessions WHERE id = ?`,
      hash,
    )[0];
    return s && { ...s, admin: s.admin === 1, nitro: s.nitro === 1, booster: s.booster === 1 };
  }

  /** After a successful role check: the new refresh token and the viewer's current name. */
  renewPortalSession(
    hash: string,
    s: Pick<PortalSession, "name" | "avatar" | "refreshToken" | "checkedAt" | "admin"> & { nitro?: boolean; booster?: boolean },
  ): void {
    this.#run(
      "UPDATE portal_sessions SET name = ?, avatar = ?, refresh_token = ?, checked_at = ?, admin = ?, nitro = ?, booster = ? WHERE id = ?",
      s.name,
      s.avatar,
      s.refreshToken,
      s.checkedAt,
      s.admin ? 1 : 0,
      s.nitro ? 1 : 0,
      s.booster ? 1 : 0,
      hash,
    );
  }

  deletePortalSession(hash: string): void {
    this.#run("DELETE FROM portal_sessions WHERE id = ?", hash);
  }

  /**
   * Records that the session's player is playing. The time since the last report
   * is added to the viewer's watch time, unless the gap means they had stopped.
   */
  watching(hash: string, now: number): void {
    this.#tx(() => {
      const s = this.#all<{ userId: string; name: string; watchingAt: number | null }>(
        "SELECT user_id AS userId, name, watching_at AS watchingAt FROM portal_sessions WHERE id = ?",
        hash,
      )[0];
      if (!s) return;
      const gap = s.watchingAt === null ? 0 : now - s.watchingAt;
      const seconds = gap > 0 && gap <= WATCH_GAP_MS ? Math.round(gap / 1000) : 0;
      this.#run("UPDATE portal_sessions SET watching_at = ? WHERE id = ?", now, hash);
      this.#run(
        `INSERT INTO watch_time (user_id, name, seconds, updated_at) VALUES (?, ?, ?, ?)
         ON CONFLICT (user_id) DO UPDATE SET name = excluded.name,
           seconds = seconds + excluded.seconds, updated_at = excluded.updated_at`,
        s.userId,
        s.name,
        seconds,
        now,
      );
    });
  }

  /** Discord user IDs of everyone watching on the portal since a time. */
  portalWatchers(since: number): string[] {
    return this.#all<{ id: string }>(
      "SELECT DISTINCT user_id AS id FROM portal_sessions WHERE watching_at >= ?",
      since,
    ).map((r) => r.id);
  }

  watchSeconds(userId: string): number {
    return (
      this.#all<{ seconds: number }>("SELECT seconds FROM watch_time WHERE user_id = ?", userId)[0]
        ?.seconds ?? 0
    );
  }

  // ---- instant messenger ----

  /** Everyone with a portal session, newest name and picture first. */
  buddies(): Buddy[] {
    return this.#all<Buddy>(
      `SELECT s.user_id AS id, s.name, s.avatar, max(s.seen_at) AS seenAt,
              (SELECT max(watching_at) FROM portal_sessions w WHERE w.user_id = s.user_id) AS watchingAt,
              a.message AS away, i.user_id IS NOT NULL AS invisible
       FROM portal_sessions s LEFT JOIN im_away a ON a.user_id = s.user_id
         LEFT JOIN im_invisible i ON i.user_id = s.user_id
       GROUP BY s.user_id ORDER BY s.name COLLATE NOCASE`,
    ).map((b) => ({ ...b, invisible: Boolean(b.invisible) }));
  }

  isBuddy(userId: string): boolean {
    return this.#all("SELECT 1 FROM portal_sessions WHERE user_id = ? LIMIT 1", userId).length > 0;
  }

  setAway(userId: string, message: string | null): void {
    if (message === null) this.#run("DELETE FROM im_away WHERE user_id = ?", userId);
    else {
      this.#run(
        "INSERT INTO im_away VALUES (?, ?) ON CONFLICT (user_id) DO UPDATE SET message = excluded.message",
        userId,
        message,
      );
    }
  }

  away(userId: string): string | null {
    return this.#all<{ message: string }>("SELECT message FROM im_away WHERE user_id = ?", userId)[0]?.message ?? null;
  }

  sendIm(from: string, to: string, body: string, now: number): InstantMessage {
    const id = Number(
      this.#db.prepare("INSERT INTO im_messages (from_id, to_id, body, sent_at) VALUES (?, ?, ?, ?)").run(from, to, body, now)
        .lastInsertRowid,
    );
    return { id, from, to, body, sentAt: now, read: false };
  }

  /** The latest messages between two people, oldest first. `before` pages back by message ID. */
  conversation(a: string, b: string, limit: number, before = Number.MAX_SAFE_INTEGER): InstantMessage[] {
    return this.#all<Omit<InstantMessage, "read"> & { read: number }>(
      `SELECT id, from_id AS "from", to_id AS "to", body, sent_at AS sentAt, read_at IS NOT NULL AS read
       FROM im_messages
       WHERE id < ? AND ((from_id = ? AND to_id = ?) OR (from_id = ? AND to_id = ?))
       ORDER BY id DESC LIMIT ?`,
      before,
      a,
      b,
      b,
      a,
      limit,
    )
      .map((m) => ({ ...m, read: m.read === 1 }))
      .reverse();
  }

  /** Unread messages per sender. */
  unread(userId: string): { from: string; count: number }[] {
    return this.#all(
      `SELECT from_id AS "from", count(*) AS count FROM im_messages
       WHERE to_id = ? AND read_at IS NULL GROUP BY from_id`,
      userId,
    );
  }

  markRead(userId: string, from: string, now: number): number {
    return this.#run(
      "UPDATE im_messages SET read_at = ? WHERE to_id = ? AND from_id = ? AND read_at IS NULL",
      now,
      userId,
      from,
    );
  }

  /** Deletes messages sent before a time. */
  pruneMessages(before: number): number {
    return this.#run("DELETE FROM im_messages WHERE sent_at < ?", before);
  }

  // ---- invisible mode ----

  setInvisible(userId: string, invisible: boolean): void {
    if (invisible) this.#run("INSERT OR IGNORE INTO im_invisible VALUES (?)", userId);
    else this.#run("DELETE FROM im_invisible WHERE user_id = ?", userId);
  }

  isInvisible(userId: string): boolean {
    return this.#all("SELECT 1 FROM im_invisible WHERE user_id = ?", userId).length > 0;
  }

  // ---- the lobby chat room ----

  /** A message from someone, or the room's own notice when `userId` is null. */
  lobbySay(userId: string | null, name: string, body: string, now: number): LobbyMessage {
    const id = Number(
      this.#db.prepare("INSERT INTO lobby_messages (user_id, name, body, sent_at) VALUES (?, ?, ?, ?)")
        .run(userId, name, body, now).lastInsertRowid,
    );
    return { id, userId, name, body, sentAt: now };
  }

  /** The latest messages, oldest first. `before` pages back by message ID. */
  lobby(limit: number, before = Number.MAX_SAFE_INTEGER): LobbyMessage[] {
    return this.#all<LobbyMessage>(
      `SELECT id, user_id AS userId, name, body, sent_at AS sentAt FROM lobby_messages
       WHERE id < ? ORDER BY id DESC LIMIT ?`,
      before,
      limit,
    ).reverse();
  }

  pruneLobby(before: number): number {
    return this.#run("DELETE FROM lobby_messages WHERE sent_at < ?", before);
  }

  // ---- reports from the portal ----

  addReport(r: Omit<Report, "id" | "postedAt">): Report {
    const id = Number(
      this.#db.prepare("INSERT INTO reports (path, reason, user_id, name, at, skipped) VALUES (?, ?, ?, ?, ?, ?)")
        .run(r.path, r.reason, r.userId, r.name, r.at, r.skipped ? 1 : 0).lastInsertRowid,
    );
    return { ...r, id, postedAt: null };
  }

  /** How many of someone's reports since a time skipped the video. */
  reportSkips(userId: string, since: number): number {
    return this.#all<{ n: number }>(
      "SELECT count(*) AS n FROM reports WHERE user_id = ? AND at >= ? AND skipped = 1",
      userId,
      since,
    )[0]!.n;
  }

  reports(limit: number): Report[] {
    return this.#reports("ORDER BY id DESC LIMIT ?", limit);
  }

  /** Reports not yet posted to Discord, oldest first. */
  unpostedReports(limit: number): Report[] {
    return this.#reports("WHERE posted_at IS NULL ORDER BY id LIMIT ?", limit);
  }

  markReportPosted(id: number, now: number): void {
    this.#run("UPDATE reports SET posted_at = ? WHERE id = ?", now, id);
  }

  #reports(rest: string, ...args: unknown[]): Report[] {
    return this.#all<Omit<Report, "skipped"> & { skipped: number }>(
      `SELECT id, path, reason, user_id AS userId, name, at, skipped, posted_at AS postedAt FROM reports ${rest}`,
      ...args,
    ).map((r) => ({ ...r, skipped: r.skipped === 1 }));
  }

  // ---- admins ----

  logAdmin(userId: string, name: string, action: string, detail: string, now: number): void {
    this.#run(
      "INSERT INTO admin_log (user_id, name, action, detail, at) VALUES (?, ?, ?, ?, ?)",
      userId,
      name,
      action,
      detail,
      now,
    );
  }

  adminLog(limit: number): AdminAction[] {
    return this.#all<AdminAction>(
      "SELECT id, user_id AS userId, name, action, detail, at FROM admin_log ORDER BY id DESC LIMIT ?",
      limit,
    );
  }

  // ---- settings changed live, over config.json ----

  liveSetting(key: string): unknown {
    const row = this.#all<{ value: string }>("SELECT value FROM live_settings WHERE key = ?", key)[0];
    return row === undefined ? undefined : JSON.parse(row.value);
  }

  setLiveSetting(key: string, value: unknown): void {
    if (value === undefined || value === null) this.#run("DELETE FROM live_settings WHERE key = ?", key);
    else {
      this.#run(
        "INSERT INTO live_settings VALUES (?, ?) ON CONFLICT (key) DO UPDATE SET value = excluded.value",
        key,
        JSON.stringify(value),
      );
    }
  }
}
