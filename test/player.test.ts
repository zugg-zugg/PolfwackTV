import assert from "node:assert/strict";
import { rmSync } from "node:fs";
import { basename, join } from "node:path";
import { type TestContext, test } from "node:test";
import { Library } from "../src/core/library.ts";
import type { Store } from "../src/core/store.ts";
import { ConnectionLost, connectDelay, MediaError } from "../src/streamer/failures.ts";
import type { Output, Source } from "../src/streamer/output.ts";
import { Player } from "../src/streamer/player.ts";
import { log, mediaFolder, memoryStore, paths } from "./helpers.ts";

type Behaviour = "ends" | "hangs" | "media error" | "no frames" | "truncated" | "connection lost";

/** Runs the real control loop against a scripted output. */
function setup(t: TestContext, files: Record<string, Behaviour>, store = memoryStore()) {
  const root = mediaFolder(t, ...Object.keys(files));
  const shown: string[] = [];
  const offsets: number[] = [];
  const stop = new AbortController();
  t.after(() => stop.abort());

  const untilAborted = (signal: AbortSignal) =>
    new Promise<void>((r) => (signal.aborted ? r() : signal.addEventListener("abort", () => r())));

  const output: Output = {
    async play(source: Source, signal, onPosition) {
      if (source.kind === "slate") {
        shown.push("slate");
        await untilAborted(signal);
        return 0;
      }
      const name = basename(source.file);
      shown.push(name);
      offsets.push(source.offset);
      if (files[name] !== "media error") onPosition?.(source.offset + 20);
      switch (files[name]) {
        case "hangs":
          await untilAborted(signal);
          return source.offset + 20;
        case "media error":
          throw new MediaError(`file:${source.file}: corrupt`);
        case "no frames":
          return undefined;
        case "connection lost":
          throw new ConnectionLost("kicked");
        case "truncated":
          return source.offset + 20;
        default:
          onPosition?.(100);
          await new Promise((r) => setTimeout(r, 2));
          return 100;
      }
    },
  };
  const player = new Player({
    store,
    library: new Library(root),
    output,
    log,
    probe: async () => ({ duration: 100, audio: true }),
    onAlive: () => {},
    pollMs: 5,
    retryMs: 40,
  });
  const running = player.run(stop.signal);
  running.catch(() => {});
  return { store, root, shown, offsets, running, stop };
}

async function eventually(check: () => boolean, what: string): Promise<void> {
  const end = Date.now() + 3_000;
  while (!check()) {
    if (Date.now() > end) assert.fail(`timed out: ${what}`);
    await new Promise((r) => setTimeout(r, 5));
  }
}

const playing = (s: Store) => s.player().path;

test("never runs out: refills from the library when the queue is empty", async (t) => {
  const { shown } = setup(t, { "a.mkv": "ends", "b.mkv": "ends" });
  await eventually(() => shown.length > 8, "keeps playing");
  assert.ok(shown.includes("a.mkv") && shown.includes("b.mkv") && !shown.includes("slate"));
});

test("repeats the loaded playlist in order", async (t) => {
  const store = memoryStore();
  store.createPlaylist("p", ["a.mkv", "b.mkv"]);
  store.loadPlaylist("p");
  const { shown } = setup(t, { "a.mkv": "ends", "b.mkv": "ends", "c.mkv": "ends" }, store);
  await eventually(() => shown.length >= 6, "three rounds");
  assert.deepEqual(shown.slice(0, 4), ["a.mkv", "b.mkv", "a.mkv", "b.mkv"]);
});

test("pause shows the slate, and resume continues from the same place", async (t) => {
  const { store, shown, offsets } = setup(t, { "a.mkv": "hangs" }, memoryStore("a.mkv"));
  await eventually(() => shown.includes("a.mkv"), "starts");
  store.setPaused(true);
  await eventually(() => shown.at(-1) === "slate", "slate");
  store.setPaused(false);
  await eventually(() => shown.at(-1) === "a.mkv", "resumes");
  assert.deepEqual(offsets.slice(0, 2), [0, 20]);
});

test("a skip from the bot switches videos", async (t) => {
  const files = { "a.mkv": "hangs", "b.mkv": "hangs" } as const;
  const { store, shown } = setup(t, files, memoryStore("a.mkv", "b.mkv"));
  await eventually(() => shown.at(-1) === "a.mkv", "a");
  store.advance(store.player().playId);
  await eventually(() => shown.at(-1) === "b.mkv", "b");
  assert.equal(store.flags().length, 0);
});

for (const kind of ["media error", "truncated"] as const)
  test(`${kind}: flagged, skipped, and the next video plays`, async (t) => {
    const files = { "bad.mkv": kind, "ok.mkv": "hangs" } as const;
    const { store } = setup(t, files, memoryStore("bad.mkv", "ok.mkv"));
    await eventually(() => playing(store) === "ok.mkv", "moves on");
    assert.equal(store.flags()[0]!.path, "bad.mkv");
    assert.match(store.flags()[0]!.reason, /^(corrupt|stopped at 20s of 100s)$/, "no file path");
    assert.equal(store.isBlocked("bad.mkv"), true);
  });

test("a file that sends no picture is flagged", async (t) => {
  const files = { "bad.mkv": "no frames", "ok.mkv": "hangs" } as const;
  const { store } = setup(t, files, memoryStore("bad.mkv", "ok.mkv"));
  await eventually(() => playing(store) === "ok.mkv", "moves on");
  assert.equal(store.flags()[0]!.reason, "no video frames");
});

test("no picture after resuming near the end just means it finished", async (t) => {
  const store = memoryStore("a.mkv", "b.mkv");
  store.advance(store.player().playId);
  store.saveProgress(store.player().playId, 99, 100);
  setup(t, { "a.mkv": "no frames", "b.mkv": "hangs" }, store);
  await eventually(() => playing(store) === "b.mkv", "moves on");
  assert.equal(store.flags().length, 0);
});

test("losing Discord stops the process, keeps the position and flags nothing", async (t) => {
  const { store, running } = setup(t, { "a.mkv": "connection lost" }, memoryStore("a.mkv"));
  await assert.rejects(running, ConnectionLost);
  assert.equal(playing(store), "a.mkv");
  assert.equal(store.player().position, 20);
  assert.equal(store.flags().length, 0);
});

test("a vanished media folder is waited out, without flagging or skipping", async (t) => {
  const { store, root, shown } = setup(t, { "a.mkv": "media error" }, memoryStore("a.mkv"));
  rmSync(join(root, "a.mkv")); // before the control loop gets to it
  await eventually(() => shown.filter((s) => s === "a.mkv").length >= 2, "retries");
  assert.equal(playing(store), "a.mkv");
  assert.equal(store.flags().length, 0);
});

test("many failures in a row are recorded but do not block the files", async (t) => {
  const bad = ["1.mkv", "2.mkv", "3.mkv"];
  const files = Object.fromEntries(bad.map((f) => [f, "media error" as const]));
  const { store, shown } = setup(t, { ...files, "ok.mkv": "hangs" }, memoryStore(...bad, "ok.mkv"));
  await eventually(() => shown.at(-1) === "ok.mkv", "recovers");
  assert.equal(store.flags().length, 3);
  assert.ok(bad.every((f) => !store.isBlocked(f)));
  assert.ok(shown.includes("slate"), "waited before trying again");
});

test("an empty library waits, then plays a request", async (t) => {
  const { store, shown } = setup(t, {});
  await eventually(() => shown.includes("slate"), "waits");
  store.enqueue("a.mkv", "user");
  await eventually(() => shown.includes("a.mkv"), "plays");
  assert.ok(paths(store).length === 0);
});

test("the delay before reconnecting grows to a limit", () => {
  assert.deepEqual([0, 1, 2, 3, 50].map(connectDelay), [0, 5_000, 10_000, 20_000, 300_000]);
});

test("history records how each video ended, and how far it got", async (t) => {
  const store = memoryStore("ok.mkv", "bad.mkv", "long.mkv");
  setup(t, { "ok.mkv": "ends", "bad.mkv": "media error", "long.mkv": "hangs" }, store);
  await eventually(() => playing(store) === "long.mkv", "reaches the long video");
  const [long, bad, ok] = store.history(3);
  assert.deepEqual([ok!.path, ok!.how, ok!.position, ok!.duration], ["ok.mkv", "finished", 100, 100]);
  assert.deepEqual([bad!.path, bad!.how], ["bad.mkv", "failed"]);
  assert.deepEqual([long!.path, long!.how, long!.endedAt], ["long.mkv", null, null]);
});
