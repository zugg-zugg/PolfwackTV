import assert from "node:assert/strict";
import { test } from "node:test";
import { parseSettings } from "../src/core/config.ts";
import { fileId, Library } from "../src/core/library.ts";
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
