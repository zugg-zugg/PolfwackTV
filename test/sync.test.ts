import assert from "node:assert/strict";
import { existsSync, mkdirSync, readdirSync, readFileSync, rmSync, utimesSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { type TestContext, test } from "node:test";
import { Library } from "../src/core/library.ts";
import { Store } from "../src/core/store.ts";
import { PlaylistSync } from "../src/web/sync.ts";
import { log, mediaFolder, tempDir } from "./helpers.ts";

const HOST = { media: "/srv/media", playlists: "/srv/playlists" };

async function setup(t: TestContext) {
  const library = new Library(mediaFolder(t, "a.mkv", "b.mkv", "c.mkv"));
  await library.scan();
  const store = new Store(":memory:");
  const dir = tempDir(t);
  const sync = new PlaylistSync({ store, library, log, dir, host: HOST });
  const file = (name: string) => join(dir, name);
  /** Writes a playlist file and sets its modification time, `ageS` seconds from now. */
  const write = (name: string, entries: string[], ageS = 0) => {
    writeFileSync(file(name), `#EXTM3U\n${entries.map((e) => `../media/${e}`).join("\n")}\n`);
    const at = (Date.now() + ageS * 1000) / 1000;
    utimesSync(file(name), at, at);
  };
  return { library, store, dir, sync, file, write };
}

test("writes new playlists to the folder", async (t) => {
  const { store, sync, file } = await setup(t);
  store.createPlaylist("Mix", ["a.mkv", "b.mkv"]);
  await sync.run();
  assert.equal(
    readFileSync(file("Mix.m3u8"), "utf8"),
    "#EXTM3U\n#EXTINF:-1,a\n../media/a.mkv\n#EXTINF:-1,b\n../media/b.mkv\n",
  );
  assert.equal(sync.status.error, null);
  const [p] = store.playlistInfo();
  assert.equal(p!.syncedAt, p!.updatedAt);
});

test("imports new files, and a second run changes nothing", async (t) => {
  const { store, sync, dir, write } = await setup(t);
  write("Night.m3u", ["b.mkv", "c.mkv"]);
  await sync.run();
  assert.deepEqual(store.playlistItems("Night"), ["b.mkv", "c.mkv"]);
  const before = store.playlistInfo();
  await sync.run();
  assert.deepEqual(store.playlistInfo(), before);
  assert.deepEqual(readdirSync(dir), ["Night.m3u"], "keeps the file's own name and extension");
});

test("an edited file updates the playlist, and an edited playlist updates the file", async (t) => {
  const { store, sync, file, write } = await setup(t);
  write("Mix.m3u", ["a.mkv"], -60);
  await sync.run();

  write("Mix.m3u", ["c.mkv", "a.mkv"], -30);
  await sync.run();
  assert.deepEqual(store.playlistItems("Mix"), ["c.mkv", "a.mkv"]);

  store.setPlaylistItems("Mix", ["b.mkv"]);
  await sync.run();
  assert.match(readFileSync(file("Mix.m3u"), "utf8"), /\.\.\/media\/b\.mkv\n$/);
});

test("when both changed, the newer one wins", async (t) => {
  const { store, sync, file, write } = await setup(t);
  write("Mix.m3u8", ["a.mkv"], -60);
  await sync.run();

  store.setPlaylistItems("Mix", ["b.mkv"]);
  write("Mix.m3u8", ["c.mkv"], 60); // edited after the playlist
  await sync.run();
  assert.deepEqual(store.playlistItems("Mix"), ["c.mkv"]);

  write("Mix.m3u8", ["a.mkv"], -10); // edited before the playlist
  store.setPlaylistItems("Mix", ["b.mkv"]);
  await sync.run();
  assert.deepEqual(store.playlistItems("Mix"), ["b.mkv"]);
  assert.match(readFileSync(file("Mix.m3u8"), "utf8"), /b\.mkv/);
});

test("deleting either side deletes the other", async (t) => {
  const { store, sync, file, write } = await setup(t);
  write("Gone.m3u8", ["a.mkv"], -60);
  store.createPlaylist("Deleted", ["b.mkv"]);
  await sync.run();
  assert.equal(existsSync(file("Deleted.m3u8")), true);

  rmSync(file("Gone.m3u8"));
  store.deletePlaylist("Deleted"); // as /playlist delete in Discord would
  await sync.run();
  assert.deepEqual(store.playlists(), []);
  assert.equal(existsSync(file("Deleted.m3u8")), false);
  assert.deepEqual(store.tombstones(), []);
});

test("renaming moves the file", async (t) => {
  const { store, sync, dir } = await setup(t);
  store.createPlaylist("Old", ["a.mkv"]);
  await sync.run();
  store.renamePlaylist("Old", "New");
  await sync.run();
  assert.deepEqual(readdirSync(dir), ["New.m3u8"]);
  assert.deepEqual(store.playlistItems("New"), ["a.mkv"]);
});

test("does nothing while the library is empty, so an unmounted drive can't empty playlists", async (t) => {
  const { store, library, sync, write } = await setup(t);
  write("Mix.m3u8", ["a.mkv"], -60);
  await sync.run();
  library.files = [];
  write("Mix.m3u8", ["b.mkv"], -30);
  await sync.run();
  assert.deepEqual(store.playlistItems("Mix"), ["a.mkv"]);
  assert.equal(sync.status.error, "waiting for the media library");
});

test("a file with no known videos is not imported", async (t) => {
  const { store, sync, write } = await setup(t);
  write("Elsewhere.m3u8", ["not-here.mkv"]);
  await sync.run();
  assert.deepEqual(store.playlists(), []);
});

test("entries missing at first are picked up after a rescan, without rewriting the file", async (t) => {
  const { store, library, sync, file, write } = await setup(t);
  write("Mix.m3u8", ["a.mkv", "new.mkv"], -60);
  await sync.run();
  assert.deepEqual(store.playlistItems("Mix"), ["a.mkv"]);
  assert.equal(store.playlistInfo()[0]!.missing, 1);

  writeFileSync(join(library.root, "new.mkv"), "");
  await library.scan();
  const before = readFileSync(file("Mix.m3u8"), "utf8");
  await sync.run();
  assert.deepEqual(store.playlistItems("Mix"), ["a.mkv", "new.mkv"]);
  assert.equal(store.playlistInfo()[0]!.missing, 0);
  assert.equal(readFileSync(file("Mix.m3u8"), "utf8"), before);
});

test("playlist names that can't be file names stay out of the folder", async (t) => {
  const { store, sync, dir } = await setup(t);
  store.createPlaylist("AC/DC", ["a.mkv"]);
  await sync.run();
  assert.deepEqual(readdirSync(dir), []);
  assert.equal(sync.status.error, null);
});

test("a missing folder is reported, not thrown", async (t) => {
  const { store, sync, dir } = await setup(t);
  rmSync(dir, { recursive: true });
  store.createPlaylist("Mix", ["a.mkv"]);
  await sync.run();
  assert.match(sync.status.error ?? "", /ENOENT/);
  mkdirSync(dir);
  await sync.run();
  assert.equal(sync.status.error, null);
});

test("a playlist that follows a folder rewrites its file instead of importing edits", async (t) => {
  const { store, sync, file, write } = await setup(t);
  store.createPlaylist("All", ["a.mkv", "b.mkv"], 0, "Shows");
  await sync.run();
  write("All.m3u8", ["c.mkv"], 60);
  await sync.run();
  assert.deepEqual(store.playlistItems("All"), ["a.mkv", "b.mkv"]);
  assert.equal(
    readFileSync(file("All.m3u8"), "utf8"),
    "#EXTM3U\n#EXTINF:-1,a\n../media/a.mkv\n#EXTINF:-1,b\n../media/b.mkv\n",
  );
});

test("a deleted playlist's file is removed even if its time is ahead of the clock", async (t) => {
  const { store, sync, file, write } = await setup(t);
  write("Ahead.m3u8", ["a.mkv"], 60); // as a file server with a fast clock would stamp it
  await sync.run();
  store.deletePlaylist("Ahead");
  await sync.run();
  assert.equal(existsSync(file("Ahead.m3u8")), false);
  assert.deepEqual(store.playlists(), []);
});
