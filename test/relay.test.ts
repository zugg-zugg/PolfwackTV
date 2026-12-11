import assert from "node:assert/strict";
import { existsSync, readFileSync, statSync } from "node:fs";
import { join } from "node:path";
import { type TestContext, test } from "node:test";
import { fileURLToPath } from "node:url";
import { parseSettings } from "../src/core/config.ts";
import { ConnectionLost, MediaError } from "../src/streamer/failures.ts";
import { RelayOutput } from "../src/streamer/relay-output.ts";
import { log, tempDir } from "./helpers.ts";

// The real relay output and child processes; only the FFmpeg program is replaced.
const fake = fileURLToPath(new URL("fixtures/fake-ffmpeg.mjs", import.meta.url));
const settings = parseSettings("{}");

async function relay(t: TestContext, name = "stream.ts", stallMs = 30_000) {
  const destination = join(tempDir(t), name);
  const output = new RelayOutput(settings, log, {
    destination,
    secret: name.includes("refuse") ? "SECRET-TOKEN" : "",
    command: process.execPath,
    prefix: [fake],
    stallMs,
  });
  await output.start();
  t.after(() => output.stop());
  return { output, destination };
}

const file = (name: string, offset = 0) => ({ kind: "file" as const, file: `/media/${name}`, offset, audio: true });
const after = (ms: number) => AbortSignal.timeout(ms);

test("sources play one after another into a single connection, in whole packets", async (t) => {
  const { output, destination } = await relay(t);
  const positions: number[] = [];
  const first = await output.play(file("short.mkv", 100), after(5_000), (s) => positions.push(s));
  assert.ok(first !== undefined && first >= 100.2 && first < 101, `reached ${first}`);
  assert.ok(positions.length > 3 && positions.every((p, i) => i === 0 || p >= positions[i - 1]!));
  await output.play({ kind: "slate" }, after(300));
  await output.play(file("movie.mkv"), after(300));
  await output.stop();

  const sent = readFileSync(destination);
  assert.ok(sent.length > 188 * 20, `only ${sent.length} bytes`);
  assert.equal(sent.length % 188, 0, "a partial packet reached the relay");
  assert.equal(readFileSync(`${destination}.starts`, "utf8"), "start\n", "the connection was reopened");
});

test("stopping a source returns promptly with the position reached", async (t) => {
  const { output } = await relay(t);
  const stop = new AbortController();
  const started = Date.now();
  setTimeout(() => stop.abort(), 400);
  const reached = await output.play(file("movie.mkv", 50), stop.signal);
  assert.ok(Date.now() - started < 1_500, "took too long to stop");
  assert.ok(reached !== undefined && reached > 50 && reached < 51.5, `reached ${reached}`);
  // The next source still plays.
  assert.ok((await output.play(file("short.mkv"), after(5_000)))! > 0.2);
});

test("a failing encoder is the file's fault and its message is kept", async (t) => {
  const { output } = await relay(t);
  await assert.rejects(output.play(file("corrupt.mkv"), after(5_000)), (error: Error) => {
    assert.ok(error instanceof MediaError);
    assert.match(error.message, /Invalid data found/);
    return true;
  });
  assert.equal(await output.play(file("empty.mkv"), after(5_000)), undefined, "no picture means undefined");
});

test("an encoder that hangs without output is a media error, not a hang", { timeout: 15_000 }, async (t) => {
  const { output } = await relay(t, "stream.ts", 1_500);
  await assert.rejects(output.play(file("hang.mkv"), after(10_000)), { name: "MediaError", message: "stalled" });
});

test("losing the relay is the connection's fault, and the token stays out of the message", async (t) => {
  const { output } = await relay(t, "refuse-SECRET-TOKEN.ts");
  // The sender fails at once; give it a moment to be noticed.
  await new Promise((r) => setTimeout(r, 500));
  await assert.rejects(output.play(file("movie.mkv"), after(5_000)), (error: Error) => {
    assert.ok(error instanceof ConnectionLost, String(error));
    assert.match(error.message, /Connection refused/);
    assert.doesNotMatch(error.message, /SECRET-TOKEN/);
    return true;
  });
});

test("a missing FFmpeg program is not blamed on the file", async (t) => {
  const output = new RelayOutput(settings, log, {
    destination: join(tempDir(t), "x.ts"),
    command: "no-such-ffmpeg-program",
  });
  await assert.rejects(output.start(), { code: "ENOENT" });
});

test("stop ends the stream cleanly", async (t) => {
  const { output, destination } = await relay(t);
  await output.play(file("short.mkv"), after(5_000));
  const started = Date.now();
  await output.stop();
  assert.ok(Date.now() - started < 3_000);
  assert.ok(existsSync(destination) && statSync(destination).size > 0);
});
