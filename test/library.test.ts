import assert from "node:assert/strict";
import { test } from "node:test";
import { parseSettings } from "../src/core/config.ts";
import { fileId, inFolder, Library } from "../src/core/library.ts";
import { mediaFolder, tempDir } from "./helpers.ts";

test("finds videos in subfolders, in natural order", async (t) => {
  const root = mediaFolder(t, "Show/E10.mkv", "Show/E2.MP4", "notes.txt", "Show/._E2.mp4");
  assert.deepEqual(await new Library(root).scan(), ["Show/E2.MP4", "Show/E10.mkv"]);
});

test("search matches every word; lookups only return scanned files", async (t) => {
  const lib = new Library(mediaFolder(t, "Show/Pilot.mkv", "Show/Finale.mkv", "Film.mkv"));
  await lib.scan();
  assert.deepEqual(lib.search("show FIN"), ["Show/Finale.mkv"]);
  assert.deepEqual(lib.resolve(fileId("Film.mkv")), ["Film.mkv"]);
  assert.equal(lib.resolve("show").length, 2);
  assert.deepEqual(lib.resolve("../../etc/passwd"), []);
});

test("an empty or missing folder counts as unavailable", async (t) => {
  const empty = tempDir(t);
  assert.equal(await new Library(empty).available(), false);
  assert.equal(await new Library(`${empty}/missing`).available(), false);
  assert.equal(await new Library(mediaFolder(t, "a.mkv")).available(), true);
});

test("config: defaults apply and mistakes are rejected", () => {
  assert.equal(parseSettings("{}").video.height, 720);
  assert.equal(parseSettings('{"video":{"fps":60}}').video.width, 1280);
  assert.throws(() => parseSettings('{"voteSkipRatio":5}'));
  assert.throws(() => parseSettings('{"voteSkipRation":0.5}'), "misspelled setting");
});

test("scans only the chosen folders, and skips one that can't be read", async (t) => {
  const root = mediaFolder(t, "Movies/Heat.mkv", "TV/Show/E1.mkv", "TV/Show/E2.mkv", "Other/x.mkv");
  let roots = ["TV", "Movies"];
  const lib = new Library(root, () => roots);
  assert.deepEqual(await lib.scan(), ["Movies/Heat.mkv", "TV/Show/E1.mkv", "TV/Show/E2.mkv"]);
  roots = ["TV/Show", "Gone"];
  assert.deepEqual(await lib.scan(), ["TV/Show/E1.mkv", "TV/Show/E2.mkv"]);
  assert.deepEqual(lib.unreadable, ["Gone"]);
  roots = ["Gone"];
  await assert.rejects(lib.scan(), /none of the library folders/);
  assert.equal(lib.files.length, 2, "a failed scan keeps the last good list");
  roots = [];
  assert.equal((await lib.scan()).length, 4, "no folders chosen: everything");
});

test("finds a folder's videos at any depth, and nothing from a folder with a similar name", () => {
  const files = ["TV/Show/E1.mkv", "TV/Show/S2/E1.mkv", "TV/Show 2/E1.mkv"];
  assert.deepEqual(inFolder(files, "TV/Show"), ["TV/Show/E1.mkv", "TV/Show/S2/E1.mkv"]);
  assert.deepEqual(inFolder(files, "TV/Show/"), ["TV/Show/E1.mkv", "TV/Show/S2/E1.mkv"]);
});
