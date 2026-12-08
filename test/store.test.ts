import assert from "node:assert/strict";
import { join } from "node:path";
import { test } from "node:test";
import Database from "better-sqlite3";
import { Store } from "../src/core/store.ts";
import { memoryStore, paths, tempDir } from "./helpers.ts";

const play = (s: Store) => s.advance(s.player().playId);

test("plays the queue in order, then has nothing", () => {
  const s = memoryStore("a", "b");
  play(s);
  assert.equal(s.player().path, "a");
  play(s);
  assert.equal(s.player().path, "b");
  play(s);
  assert.equal(s.player().path, null);
});

test("a skip racing the natural end only moves on once", () => {
  const s = memoryStore("a", "b", "c");
  play(s);
  const { playId } = s.player();
  assert.equal(s.advance(playId), true);
  assert.equal(s.advance(playId), false);
  assert.equal(s.player().path, "b");
});

test("late progress for a finished video is ignored", () => {
  const s = memoryStore("a", "b");
  play(s);
  const { playId } = s.player();
  play(s);
  s.saveProgress(playId, 99, 100);
  assert.equal(s.player().position, 0);
});

test("requests play before automatic items, and shuffling keeps it that way", () => {
  const s = memoryStore();
  s.refill(["auto1", "auto2", "auto3"], null);
  s.enqueue("request1", "user");
  s.enqueue("request2", "user");
  assert.deepEqual(paths(s), ["request1", "request2", "auto1", "auto2", "auto3"]);
  for (let i = 0; i < 20; i++) {
    s.shuffle();
    assert.deepEqual(paths(s).slice(0, 2).sort(), ["request1", "request2"]);
  }
});

test("play now replaces the current video, jumps the queue and resumes", () => {
  const s = memoryStore("a", "b");
  play(s);
  s.setPaused(true);
  assert.equal(s.playNow("now", "user"), true);
  assert.equal(s.player().path, "now");
  assert.equal(s.player().paused, false);
  assert.deepEqual(paths(s), ["b"]);
});

test("removes by item, not position", () => {
  const s = memoryStore("a", "a", "b");
  const second = s.queue()[1]!;
  assert.equal(s.remove(second.id), "a");
  assert.equal(s.remove(second.id), undefined);
  assert.deepEqual(paths(s), ["a", "b"]);
});

test("playlists: create, save, load, delete", () => {
  const s = memoryStore("a", "b");
  play(s);
  assert.equal(s.createPlaylist("Mix", ["x", "y"]), true);
  assert.equal(s.createPlaylist("mix", ["z"]), false);
  assert.equal(s.savePlaylist("Night"), 2);
  assert.deepEqual(s.playlistItems("night"), ["a", "b"]);
  assert.equal(s.savePlaylist("NIGHT"), 2, "saving again replaces it");
  assert.deepEqual(s.playlists(), [
    { name: "Mix", size: 2 },
    { name: "Night", size: 2 },
  ]);

  assert.equal(s.loadPlaylist("MIX"), 2);
  assert.deepEqual(paths(s), ["b", "x", "y"], "keeps the request");
  assert.equal(s.player().path, "a", "keeps the current video");
  assert.equal(s.loadPlaylist("nope"), undefined);

  assert.equal(s.deletePlaylist("mix"), true);
  assert.equal(s.deletePlaylist("mix"), false);
  assert.equal(s.player().playlist, null, "goes back to the whole library");
  assert.deepEqual(s.playlistItems("Mix"), []);
});

test("a refill never overrides a change made meanwhile", () => {
  const s = memoryStore();
  s.createPlaylist("p", ["x"]);
  s.loadPlaylist("p");
  assert.equal(s.refill(["old"], null), 0);
  assert.deepEqual(paths(s), ["x"]);
});

test("flagged files leave the queue and cannot play until cleared", () => {
  const s = memoryStore("bad", "ok", "bad");
  s.flag("bad", "user", "no sound", "someone");
  assert.deepEqual(paths(s), ["ok"]);
  assert.equal(s.enqueue("bad", "user"), false);
  assert.equal(s.playNow("bad", "user"), false);
  s.createPlaylist("p", ["bad", "fine"]);
  assert.equal(s.loadPlaylist("p"), 1);

  s.flag("bad", "playback", "corrupt", null);
  const [flag] = s.flags();
  assert.deepEqual([flag!.count, flag!.reason, flag!.blocked], [2, "corrupt", true]);

  s.unblock(["bad"]);
  assert.equal(s.enqueue("bad", "user"), true);
  assert.equal(s.flags().length, 1, "still listed for review");
  assert.equal(s.clearFlags("bad"), 1);
  assert.equal(s.flags().length, 0);
});

test("everything survives a restart", (t) => {
  const file = join(tempDir(t), "test.db");
  const before = new Store(file);
  for (const p of ["a", "b", "c"]) before.enqueue(p, "user");
  play(before);
  before.saveProgress(before.player().playId, 61.5, 120);
  before.setPaused(true);
  before.createPlaylist("p", ["x", "y"]);
  before.flag("bad", "user", "broken", "user");
  const state = before.player();
  before.close();

  const after = new Store(file);
  assert.deepEqual(after.player(), state);
  assert.equal(after.player().position, 61.5);
  assert.deepEqual(paths(after), ["b", "c"]);
  assert.deepEqual(after.playlistItems("p"), ["x", "y"]);
  assert.equal(after.isBlocked("bad"), true);
  after.close();
});

test("the bot and streamer can use the database at the same time", (t) => {
  const file = join(tempDir(t), "test.db");
  const bot = new Store(file);
  const streamer = new Store(file);
  bot.enqueue("a", "user");
  play(streamer);
  assert.equal(bot.player().path, "a");
  bot.close();
  streamer.close();
});

test("history records every play and how it ended", () => {
  const s = memoryStore("a", "b", "c", "d");
  play(s);
  s.saveProgress(s.player().playId, 42, 100);
  s.advance(s.player().playId, "finished");
  s.advance(s.player().playId, "vote");
  s.playNow("x", "user");
  assert.deepEqual(
    s.history(10).map((h) => [h.path, h.how]),
    [["x", null], ["c", "replaced"], ["b", "vote"], ["a", "finished"]],
  );
  assert.equal(s.history(10).at(-1)!.position, 42);
  assert.deepEqual(s.history(2, s.history(10)[1]!.id).map((h) => h.path), ["b", "a"], "pages by id");
  assert.equal(s.topPlayed(0, 10).length, 4);
  assert.deepEqual(s.playsSince(0).map(([, , how]) => how), ["finished", "vote", "replaced", null]);

  s.prune(Date.now() + 1);
  assert.deepEqual(s.history(10).map((h) => h.path), ["x"], "keeps the current play");
});

test("moving a queue item keeps requests ahead of automatic items", () => {
  const s = memoryStore();
  s.refill(["a1", "a2"], null); // only fills an empty queue, so before the requests
  for (const r of ["r1", "r2", "r3"]) s.enqueue(r, "user");
  const [r1, , , , a2] = s.queue();
  assert.equal(s.moveQueueItem(r1!.id, 2), true);
  assert.deepEqual(paths(s), ["r2", "r3", "r1", "a1", "a2"]);
  s.moveQueueItem(a2!.id, 0);
  assert.deepEqual(paths(s), ["r2", "r3", "r1", "a2", "a1"]);
  s.moveQueueItem(r1!.id, 99);
  assert.deepEqual(paths(s).slice(0, 3), ["r2", "r3", "r1"], "clamped to its group");
  assert.equal(s.moveQueueItem(12345, 0), false);
});

test("renaming keeps the items, follows the stream, and remembers the old file", () => {
  const s = memoryStore();
  s.createPlaylist("Old", ["x", "y"]);
  s.loadPlaylist("Old");
  const { updatedAt } = s.playlistInfo()[0]!;
  assert.equal(s.markSynced("Old", updatedAt, "Old.m3u8", 1000), true);
  s.createPlaylist("Taken", []);
  assert.equal(s.renamePlaylist("old", "taken"), false);
  assert.equal(s.renamePlaylist("old", "New"), true);
  assert.deepEqual(s.playlistItems("New"), ["x", "y"]);
  assert.equal(s.player().playlist, "New");
  assert.deepEqual(s.tombstones().map((t) => [t.name, t.fileName]), [["Old", "Old.m3u8"]]);
  assert.equal(s.renamePlaylist("new", "NEW"), true, "changing only the case is allowed");
});

test("marking a playlist synced fails if it changed meanwhile", () => {
  const s = memoryStore();
  s.createPlaylist("p", ["x"]);
  const first = s.playlistInfo()[0]!.updatedAt;
  const second = s.setPlaylistItems("p", ["y"])!;
  assert.ok(second > first, "every edit moves updatedAt forward");
  assert.equal(s.markSynced("p", first, "p.m3u8", 1), false);
  assert.equal(s.markSynced("p", second, "p.m3u8", 1), true);
  assert.equal(s.setPlaylistItems("nope", []), undefined);
});

test("a database from the first version is upgraded in place", (t) => {
  const file = join(tempDir(t), "old.db");
  const old = new Database(file);
  old.exec(`
    CREATE TABLE queue (id INTEGER PRIMARY KEY AUTOINCREMENT, pos INTEGER NOT NULL,
      path TEXT NOT NULL, added_by TEXT, auto INTEGER NOT NULL);
    CREATE TABLE playlists (name TEXT PRIMARY KEY COLLATE NOCASE);
    CREATE TABLE playlist_items (playlist TEXT NOT NULL COLLATE NOCASE
      REFERENCES playlists (name) ON DELETE CASCADE, pos INTEGER NOT NULL, path TEXT NOT NULL,
      PRIMARY KEY (playlist, pos));
    CREATE TABLE player (id INTEGER PRIMARY KEY CHECK (id = 1), play_id INTEGER NOT NULL DEFAULT 0,
      path TEXT, position REAL NOT NULL DEFAULT 0, duration REAL, paused INTEGER NOT NULL DEFAULT 0,
      playlist TEXT COLLATE NOCASE);
    CREATE TABLE streamer (id INTEGER PRIMARY KEY CHECK (id = 1), seen_at INTEGER NOT NULL DEFAULT 0,
      status TEXT NOT NULL DEFAULT 'never started', user_id TEXT, crashes INTEGER NOT NULL DEFAULT 0);
    INSERT INTO player (id, play_id, path) VALUES (1, 7, 'now.mkv');
    INSERT INTO streamer (id) VALUES (1);
    INSERT INTO queue (pos, path, added_by, auto) VALUES (1, 'next.mkv', 'u', 0);
    INSERT INTO playlists VALUES ('Mix');
    INSERT INTO playlist_items VALUES ('Mix', 0, 'x.mkv');
  `);
  old.close();

  const s = new Store(file);
  assert.deepEqual([s.player().playId, s.player().path], [7, "now.mkv"]);
  assert.deepEqual(paths(s), ["next.mkv"]);
  assert.deepEqual(s.playlistItems("Mix"), ["x.mkv"]);
  assert.equal(s.playlistInfo()[0]!.syncedAt, null);
  s.advance(7, "finished");
  assert.deepEqual(s.history(5).map((h) => h.path), ["next.mkv"]);
  assert.equal(s.playlistInfo()[0]!.folder, null);
  assert.deepEqual(s.libraryRoots(), []);
  s.close();
  new Store(file).close(); // opening again runs no upgrade twice
});

test("remembers the library folders", () => {
  const s = memoryStore();
  s.setLibraryRoots(["TV", "Movies", "TV"]);
  assert.deepEqual(s.libraryRoots(), ["Movies", "TV"]);
  s.setLibraryRoots([]);
  assert.deepEqual(s.libraryRoots(), []);
});

test("a playlist that follows a folder keeps up with it", () => {
  const s = memoryStore();
  let files = ["TV/Show/E1.mkv", "TV/Show/E2.mkv", "Movies/Heat.mkv"];
  s.createPlaylist("Show", ["TV/Show/E1.mkv"], 0, "TV/Show");
  s.createPlaylist("Mine", ["Movies/Heat.mkv"]);
  assert.deepEqual(s.refreshFolderPlaylists(files), ["Show"]);
  assert.deepEqual(s.playlistItems("Show"), ["TV/Show/E1.mkv", "TV/Show/E2.mkv"]);
  const before = s.playlistInfo();
  assert.deepEqual(s.refreshFolderPlaylists(files), [], "no change, no new version");
  assert.deepEqual(s.playlistInfo(), before);

  files = ["Movies/Heat.mkv"];
  assert.deepEqual(s.refreshFolderPlaylists(files), [], "an empty folder is probably an unmounted drive");
  assert.equal(s.playlistItems("Show").length, 2);

  assert.equal(s.renamePlaylist("Show", "The show"), true);
  assert.equal(s.playlistInfo().find((p) => p.name === "The show")!.folder, "TV/Show");

  s.setPlaylistFolder("The show", null, files);
  assert.equal(s.playlistItems("The show").length, 2, "stopping keeps the videos");
  assert.deepEqual(s.refreshFolderPlaylists(["TV/Show/E3.mkv"]), []);

  assert.equal(s.setPlaylistFolder("Mine", "TV", ["TV/a.mkv", "TV/b/c.mkv", "X.mkv"]), true);
  assert.deepEqual(s.playlistItems("Mine"), ["TV/a.mkv", "TV/b/c.mkv"]);
  assert.equal(s.setPlaylistFolder("Nope", "TV", []), false);

  s.enqueue("X.mkv", "u");
  s.savePlaylist("Mine");
  assert.equal(s.playlistInfo().find((p) => p.name === "Mine")!.folder, null, "saving over it makes a fixed list");
});
