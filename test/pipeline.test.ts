import assert from "node:assert/strict";
import { test } from "node:test";
import { fileURLToPath } from "node:url";
import { MediaError } from "../src/streamer/failures.ts";
import { playFfmpeg } from "../src/streamer/ffmpeg.ts";
import { Pacer } from "../src/streamer/pacer.ts";

// Real H.264/Opus through the real demuxer; only the FFmpeg program is replaced.
const fake = fileURLToPath(new URL("fixtures/fake-ffmpeg.mjs", import.meta.url));

function recorder() {
  const video: number[] = [];
  const audio: number[] = [];
  return {
    video,
    audio,
    senders: {
      video: (_: Buffer, due: number) => void video.push(due),
      audio: (_: Buffer, due: number) => void audio.push(due),
    },
  };
}

const play = (
  args: string[],
  senders: ReturnType<typeof recorder>["senders"],
  { pacer = new Pacer(), signal = new AbortController().signal, stallMs = 30_000 } = {},
) => playFfmpeg([fake, ...args], pacer, senders, signal, { command: process.execPath, stallMs });

const increasing = (xs: number[]) => xs.every((x, i) => i === 0 || x > xs[i - 1]!);

test("sends a clip in real time with sound and picture aligned", async () => {
  const r = recorder();
  const started = performance.now();
  const reached = await play(["2"], r.senders);
  const took = performance.now() - started;
  assert.equal(r.video.length, 60);
  assert.ok(r.audio.length >= 99 && r.audio.length <= 103, `${r.audio.length} audio packets`);
  assert.ok(reached! > 1.9 && reached! < 2.1, `reached ${reached}`);
  assert.ok(took > 1_900 && took < 5_000, `took ${took}ms`);
  assert.ok(Math.abs(r.video[0]! - r.audio[0]!) < 50);
  assert.ok(increasing(r.video) && increasing(r.audio));
});

test("consecutive clips stay on one ever-increasing clock", async () => {
  const r = recorder();
  const pacer = new Pacer();
  await play(["1"], r.senders, { pacer });
  await play(["1"], r.senders, { pacer });
  assert.equal(r.video.length, 60);
  assert.ok(increasing(r.video) && increasing(r.audio));
});

test("plays files without sound", async () => {
  const r = recorder();
  await play(["1", "noaudio"], r.senders);
  assert.equal(r.video.length, 30);
  assert.equal(r.audio.length, 0);
});

test("aborting stops promptly and the next clip still plays", async () => {
  const r = recorder();
  const pacer = new Pacer();
  const stop = new AbortController();
  setTimeout(() => stop.abort(), 1_500);
  const started = performance.now();
  await play(["600"], r.senders, { pacer, signal: stop.signal });
  assert.ok(performance.now() - started < 4_000);
  const before = r.video.length;
  assert.ok(before > 0 && before < 60, `${before} frames`);
  await play(["1"], r.senders, { pacer });
  assert.equal(r.video.length, before + 30);
  assert.ok(increasing(r.video));
});

test("a failing FFmpeg is the file's fault and its message is kept", async () => {
  await assert.rejects(play(["1", "fail"], recorder().senders), (e: Error) => {
    assert.ok(e instanceof MediaError);
    assert.match(e.message, /simulated decode failure/);
    return true;
  });
});

test("FFmpeg producing nothing is a media error, not a hang", { timeout: 15_000 }, async () => {
  const { senders } = recorder();
  const run = playFfmpeg(
    ["-e", "console.error('moov atom not found'); process.exit(1)"],
    new Pacer(),
    senders,
    new AbortController().signal,
    { command: process.execPath },
  );
  await assert.rejects(run, { name: "MediaError", message: "moov atom not found" });
});

test("FFmpeg hanging without output is a media error", { timeout: 15_000 }, async () => {
  const run = playFfmpeg(
    ["-e", "setInterval(() => {}, 1000)"],
    new Pacer(),
    recorder().senders,
    new AbortController().signal,
    { command: process.execPath, stallMs: 1_000 },
  );
  await assert.rejects(run, { name: "MediaError", message: "stalled" });
});

test("a missing FFmpeg program is not blamed on the file", async () => {
  const run = playFfmpeg([], new Pacer(), recorder().senders, new AbortController().signal, {
    command: "no-such-program",
  });
  await assert.rejects(run, { code: "ENOENT" });
});
