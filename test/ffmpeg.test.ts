/**
 * Uses the real FFmpeg, so it is skipped where FFmpeg is not installed. Run it in the container:
 *   docker compose run --rm --no-deps streamer node --test "test/*.test.ts"
 */
import assert from "node:assert/strict";
import { execFileSync, spawnSync } from "node:child_process";
import { readFileSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { test } from "node:test";
import { parseSettings } from "../src/core/config.ts";
import { ffmpegArgs, playFfmpeg, probe } from "../src/streamer/ffmpeg.ts";
import type { Source } from "../src/streamer/output.ts";
import { Pacer } from "../src/streamer/pacer.ts";
import { tempDir } from "./helpers.ts";

const skip = spawnSync("ffmpeg", ["-version"]).error ? "FFmpeg is not installed" : false;
const settings = parseSettings('{"video":{"width":320,"height":180}}');

async function play(source: Source, signal = new AbortController().signal) {
  const frames = { video: 0, audio: 0 };
  const senders = { video: () => void frames.video++, audio: () => void frames.audio++ };
  const reached = await playFfmpeg(ffmpegArgs(source, settings), new Pacer(), senders, signal);
  return { ...frames, reached };
}

test("real FFmpeg: normal, seek, no sound, corrupt and slate", { skip }, async (t) => {
  const dir = tempDir(t);
  const make = (name: string, ...args: string[]) => {
    const file = join(dir, name);
    execFileSync("ffmpeg", ["-v", "error", ...args, file]);
    return file;
  };
  const picture = ["-f", "lavfi", "-i", "testsrc2=s=640x480:r=25:d=3,format=yuv420p"];
  const sound = ["-f", "lavfi", "-i", "sine=d=3"];

  const normal = make("it's [odd] 100%.mkv", ...picture, ...sound);
  assert.ok(Math.abs((await probe(normal))! - 3) < 0.2);
  const full = await play({ kind: "file", file: normal, offset: 0 });
  assert.ok(Math.abs(full.video - 90) <= 2 && full.audio > 140, JSON.stringify(full));
  const tail = await play({ kind: "file", file: normal, offset: 2 });
  assert.ok(Math.abs(tail.video - 30) <= 3, JSON.stringify(tail));

  const silent = await play({ kind: "file", file: make("silent.mp4", ...picture), offset: 0 });
  assert.ok(silent.video > 85 && silent.audio === 0);

  const corrupt = join(dir, "corrupt.mp4");
  writeFileSync(corrupt, readFileSync(normal).subarray(5_000, 9_000));
  await assert.rejects(probe(corrupt), { name: "MediaError" });
  await assert.rejects(play({ kind: "file", file: corrupt, offset: 0 }), { name: "MediaError" });
  await assert.rejects(probe(join(dir, "missing.mkv")), { name: "MediaError" });
  await assert.rejects(probe(make("sound.wav", ...sound)), { message: "no video track" });

  const stop = AbortSignal.timeout(1_000);
  const slate = await play({ kind: "slate" }, stop);
  assert.ok(slate.video > 5 && slate.audio > 5);
});
