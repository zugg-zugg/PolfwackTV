import assert from "node:assert/strict";
import { readdirSync, statSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { test } from "node:test";
import { createLog, LOG_FILES_KEPT, logFile } from "../src/core/log.ts";
import { readLogs } from "../src/web/logs.ts";
import { tempDir } from "./helpers.ts";

test("log files rotate at their size limit and keep a fixed number", (t) => {
  const dir = tempDir(t);
  const before = process.env.LOG_LEVEL;
  process.env.LOG_LEVEL = "fatal"; // keep stdout quiet; the file still gets info
  t.after(() => (process.env.LOG_LEVEL = before));
  const log = createLog("bot", { dir, maxBytes: 1000 });
  for (let i = 0; i < 300; i++) log.info({ i }, "a line of about a hundred bytes");

  const files = readdirSync(dir).sort();
  assert.equal(files.length, LOG_FILES_KEPT + 1);
  for (const f of files) assert.ok(statSync(join(dir, f)).size <= 1000, f);
  const newest = readLogs(dir, { limit: 1 }).entries[0]!;
  assert.deepEqual([newest.service, newest.msg, newest.data.i], ["bot", "a line of about a hundred bytes", 299]);
});

test("reads newest first across services and rotated files, with filters and paging", (t) => {
  const dir = tempDir(t);
  const line = (s: number, level: number, msg: string, extra = {}) =>
    JSON.stringify({ level, time: new Date(s * 1000).toISOString(), pid: 1, hostname: "x", msg, ...extra });
  // Oldest lines are in the rotated file; each file is oldest-first, as written.
  writeFileSync(logFile(dir, "streamer", 1), `${line(1, 30, "live")}\n${line(3, 50, "playback failed", { path: "a.mkv" })}\n`);
  writeFileSync(logFile(dir, "streamer"), `${line(5, 30, "playing")}\n{"cut short`);
  writeFileSync(logFile(dir, "bot"), `${line(2, 30, "ready")}\n${line(4, 40, "could not answer")}\n`);

  const all = readLogs(dir);
  assert.deepEqual(all.entries.map((e) => e.msg), ["playing", "could not answer", "playback failed", "ready", "live"]);
  assert.equal(all.more, false);
  assert.deepEqual(all.entries[2]!.data, { path: "a.mkv" }, "hides time, level, pid and host");

  const msgs = (q: Parameters<typeof readLogs>[1]) => readLogs(dir, q).entries.map((e) => e.msg);
  assert.deepEqual(msgs({ minLevel: 40 }), ["could not answer", "playback failed"]);
  assert.deepEqual(msgs({ services: ["bot"] }), ["could not answer", "ready"]);
  assert.deepEqual(msgs({ text: "A.MKV" }), ["playback failed"]);
  assert.deepEqual(msgs({ services: ["../../etc"] }), [], "only known services");

  const first = readLogs(dir, { limit: 2 });
  assert.equal(first.more, true);
  assert.deepEqual(msgs({ limit: 2, before: first.entries.at(-1)!.time }), ["playback failed", "ready"]);
});

test("no log files yet is not an error", (t) => {
  assert.deepEqual(readLogs(tempDir(t)), { entries: [], more: false });
});
