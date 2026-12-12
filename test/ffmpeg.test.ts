/**
 * Uses the real FFmpeg, so it is skipped where FFmpeg is not installed. Run it in the container:
 *   docker compose run --rm --no-deps streamer node --test test/ffmpeg.test.ts
 */
import assert from "node:assert/strict";
import { execFileSync, spawnSync } from "node:child_process";
import { existsSync, readFileSync, statSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { test } from "node:test";
import { parseSettings } from "../src/core/config.ts";
import { probe } from "../src/streamer/ffmpeg.ts";
import { RelayOutput } from "../src/streamer/relay-output.ts";
import { log, tempDir } from "./helpers.ts";

const skip = spawnSync("ffmpeg", ["-version"]).error ? "FFmpeg is not installed" : false;
const settings = parseSettings('{"video":{"width":320,"height":180,"fps":30}}');

/** Each packet's time in one track of a recorded stream. */
function times(file: string, track: "v" | "a"): number[] {
  const args = ["-v", "error", "-select_streams", track, "-show_entries", "packet=dts_time", "-of", "compact"];
  const out = execFileSync("ffprobe", [...args, file]).toString();
  return [...out.matchAll(/dts_time=([\d.]+)/g)].map((m) => Number(m[1]));
}

/** What a recording holds, for failure messages. */
function describe(file: string): string {
  const size = existsSync(file) ? statSync(file).size : "missing";
  const entries = "stream=index,codec_type,codec_name:packet=stream_index,dts_time,pts_time";
  const r = spawnSync("ffprobe", ["-v", "warning", "-show_entries", entries, "-of", "compact", file]);
  const out = r.stdout.toString().trim().split("\n");
  const said = r.stderr.toString().trim().slice(-1500);
  return [`size: ${size} bytes, ${out.length} lines`, ...out.slice(0, 8), "...", ...out.slice(-4), `ffprobe said: ${said}`].join("\n");
}

test("real FFmpeg: videos, silence and the slate join into one unbroken stream", { skip, timeout: 120_000 }, async (t) => {
  const dir = tempDir(t);
  const make = (name: string, ...args: string[]) => {
    const file = join(dir, name);
    execFileSync("ffmpeg", ["-v", "error", ...args, file]);
    return file;
  };
  const picture = ["-f", "lavfi", "-i", "testsrc2=s=640x480:r=25:d=3,format=yuv420p"];
  const sound = ["-f", "lavfi", "-i", "sine=d=3"];

  const normal = make("it's [odd] 100%.mkv", ...picture, ...sound);
  const info = await probe(normal);
  assert.ok(Math.abs(info.duration! - 3) < 0.2 && info.audio, JSON.stringify(info));
  const silent = make("silent.mp4", ...picture);
  assert.equal((await probe(silent)).audio, false);

  const corrupt = join(dir, "corrupt.mp4");
  writeFileSync(corrupt, readFileSync(normal).subarray(5_000, 9_000));
  await assert.rejects(probe(corrupt), { name: "MediaError" });
  await assert.rejects(probe(join(dir, "missing.mkv")), { name: "MediaError" });
  await assert.rejects(probe(make("sound.wav", ...sound)), { message: "no video track" });

  // What the relay would receive, recorded to a file instead.
  const recorded = join(dir, "relay.ts");
  const senderSaid: string[] = [];
  const fedChunks: Buffer[] = [];
  const output = new RelayOutput(settings, log, {
    destination: recorded,
    onSenderLine: (l) => senderSaid.push(l),
    onSend: (data) => fedChunks.push(Buffer.from(data)),
  });
  await output.start();
  const forever = new AbortController().signal;
  const full = await output.play({ kind: "file", file: normal, offset: 0, audio: true }, forever);
  assert.ok(full !== undefined && Math.abs(full - 3) < 0.3, `full play reached ${full}`);
  await output.play({ kind: "slate" }, AbortSignal.timeout(1_500));
  const quiet = await output.play({ kind: "file", file: silent, offset: 0, audio: false }, forever);
  assert.ok(quiet !== undefined && quiet > 2.7, `silent play reached ${quiet}`);
  const tail = await output.play({ kind: "file", file: normal, offset: 2, audio: true }, forever);
  assert.ok(tail !== undefined && tail > 2.7 && tail < 3.3, `seek play reached ${tail}`);
  await assert.rejects(
    output.play({ kind: "file", file: corrupt, offset: 0, audio: true }, forever),
    { name: "MediaError" },
  );
  await output.stop();
  // What the streamer fed the sender, to tell the two apart if something is wrong.
  const fed = join(dir, "fed.ts");
  writeFileSync(fed, Buffer.concat(fedChunks));

  // 3 + 3 + 1 seconds of video plus some slate, on one clock that never goes back or jumps.
  for (const track of ["v", "a"] as const) {
    const ts = times(recorded, track);
    assert.ok(ts.length > 30, `${track}: only ${ts.length} packets recorded\n${describe(recorded)}\nsender said: ${senderSaid.slice(-10).join(" | ")}`);
    const span = ts.at(-1)! - ts[0]!;
    assert.ok(span > 6.5 && span < 10.5, `${track}: ${span.toFixed(2)}s recorded`);
    for (let i = 1; i < ts.length; i++) {
      const step = ts[i]! - ts[i - 1]!;
      const where = () => {
        const near = (list: number[], k: number) => list.slice(Math.max(0, k - 6), k + 4).map((x) => x.toFixed(4)).join(" ");
        const input = times(fed, track);
        const k = input.findIndex((x) => x >= ts[i - 1]! - 0.05);
        return `\nrecorded: ${near(ts, i)}\nfed in:   ${near(input, Math.max(k, 0))}\n` +
          `fed in went back: ${input.some((x, j) => j > 0 && x <= input[j - 1]!)}\nsender said: ${senderSaid.slice(-5).join(" | ")}`;
      };
      if (step <= 0) assert.fail(`${track}: time went back at ${ts[i]}${where()}`);
      if (step >= 1) assert.fail(`${track}: ${step.toFixed(2)}s gap at ${ts[i]}${where()}`);
    }
  }
});
