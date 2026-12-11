import { setTimeout as sleep } from "node:timers/promises";
import type { Library } from "../core/library.ts";
import type { Log } from "../core/log.ts";
import type { PlayerState, Store } from "../core/store.ts";
import { endedEarly, MediaError, SYSTEMIC_STREAK } from "./failures.ts";
import type { MediaInfo } from "./ffmpeg.ts";
import type { Output, Source } from "./output.ts";

const SAVE_EVERY_S = 5;
/** Playing this long proves the system works, so earlier failures were the files' fault. */
const HEALTHY_AFTER_S = 10;
const REFILL_SIZE = 50;

export interface PlayerDeps {
  store: Store;
  library: Library;
  output: Output;
  log: Log;
  /** Reads the length and tracks. Throws MediaError if unplayable. */
  probe: (file: string) => Promise<MediaInfo>;
  /** Called regularly while the loop is making progress. */
  onAlive: (status: string) => void;
  pollMs?: number;
  retryMs?: number;
}

/** Makes what viewers see match the player state in the store. */
export class Player {
  readonly #d: Required<PlayerDeps>;
  #failed: string[] = [];

  constructor(deps: PlayerDeps) {
    this.#d = { pollMs: 500, retryMs: 30_000, ...deps };
  }

  async run(stop: AbortSignal): Promise<void> {
    while (!stop.aborted) await this.#step(stop);
  }

  async #step(stop: AbortSignal): Promise<void> {
    const { store } = this.#d;
    const now = store.player();
    if (now.paused) {
      await this.#slate(stop, "paused", () => !store.player().paused);
    } else if (now.path !== null) {
      await this.#playFile(now, now.path, stop);
    } else {
      await this.#refill(now);
      store.advance(now.playId);
      if (store.player().path === null) {
        this.#d.log.warn("nothing to play: is the media folder mounted?");
        await this.#slate(stop, "waiting for media", () => store.queue().length > 0, true);
      }
    }
  }

  async #playFile(now: PlayerState, path: string, stop: AbortSignal): Promise<void> {
    const { store, library, log } = this.#d;
    const { playId } = now;
    let position = now.position;
    let saved = position;
    try {
      const file = library.absolute(path);
      const { duration, audio } = await this.#d.probe(file);
      store.saveProgress(playId, position, duration);
      log.info({ path, position }, "playing");
      if (store.queue().length === 0) await this.#refill(now);

      const changed = () => {
        const p = store.player();
        return p.playId !== playId || p.paused;
      };
      const start = position;
      const reached = await this.#show(
        { kind: "file", file, offset: start, audio },
        stop,
        "playing",
        changed,
        (seconds) => {
          position = seconds;
          if (seconds - start > HEALTHY_AFTER_S) this.#failed = [];
          if (Math.abs(seconds - saved) < SAVE_EVERY_S) return;
          saved = seconds;
          store.saveProgress(playId, seconds, duration);
        },
      );
      if (stop.aborted || changed()) {
        store.saveProgress(playId, position, duration);
        return;
      }
      // Nothing sent after resuming near the end just means it had finished.
      if (reached === undefined && start === 0) throw new MediaError("no video frames");
      if (endedEarly(position, duration)) {
        throw new MediaError(`stopped at ${Math.round(position)}s of ${Math.round(duration!)}s`);
      }
      this.#failed = [];
      store.saveProgress(playId, position, duration);
      store.advance(playId, "finished");
    } catch (error) {
      if (!(error instanceof MediaError)) throw error; // connection or program fault
      store.saveProgress(playId, position, null);
      await this.#mediaFailed(playId, path, error, stop);
    }
  }

  async #mediaFailed(playId: number, path: string, error: MediaError, stop: AbortSignal) {
    const { store, library, log } = this.#d;
    // FFmpeg quotes the full path. Drop it: people read this reason in Discord.
    const file = `file:${library.absolute(path)}`;
    const reason = error.message.replace(`${file}: `, "").replaceAll(file, "file");
    if (!(await library.available())) {
      log.error({ path, reason }, "media folder unavailable, will retry");
      await this.#slate(stop, "media folder unavailable", () => false, true);
      return;
    }
    log.error({ path, reason }, "playback failed: file flagged and skipped");
    store.flag(path, "playback", reason, null);
    store.advance(playId, "failed");

    this.#failed.push(path);
    if (this.#failed.length >= SYSTEMIC_STREAK) {
      log.error({ failures: this.#failed.length }, "many files failing in a row: not blocking them");
      store.unblock(this.#failed);
      const next = store.player().playId;
      await this.#slate(stop, "recovering", () => store.player().playId !== next, true);
    }
  }

  async #refill({ playlist }: PlayerState): Promise<void> {
    const { store, library, log } = this.#d;
    let scanned: string[];
    try {
      // A fresh scan lets playlists that follow a folder pick up new videos.
      scanned = await library.scan();
      store.refreshFolderPlaylists(scanned);
    } catch (error) {
      log.error({ err: error }, "could not read the media folder");
      // A playlist can still play from what it already holds.
      if (playlist !== null) store.refill(store.playlistItems(playlist), playlist);
      return;
    }
    if (playlist !== null && store.refill(store.playlistItems(playlist), playlist) > 0) return;
    const current = store.player().path;
    const files = scanned.filter((f) => !store.isBlocked(f));
    const others = files.filter((f) => f !== current);
    const pool = others.length > 0 ? others : files;
    for (let i = pool.length - 1; i > 0; i--) {
      const j = Math.floor(Math.random() * (i + 1));
      [pool[i], pool[j]] = [pool[j]!, pool[i]!];
    }
    store.refill(pool.slice(0, REFILL_SIZE), playlist);
  }

  /** Black, silent picture, so people who join now still see a live stream. */
  async #slate(stop: AbortSignal, status: string, until: () => boolean, timed = false) {
    const end = timed ? Date.now() + this.#d.retryMs : Number.POSITIVE_INFINITY;
    await this.#show({ kind: "slate" }, stop, status, () => until() || Date.now() >= end);
    // If the slate itself cannot play, do not spin.
    while (!stop.aborted && !until() && Date.now() < end) {
      this.#d.onAlive(status);
      await sleep(this.#d.pollMs);
    }
  }

  /** Plays a source until it ends or `done` says the store wants something else. */
  async #show(
    source: Source,
    stop: AbortSignal,
    status: string,
    done: () => boolean,
    onPosition?: (seconds: number) => void,
  ): Promise<number | undefined> {
    const change = new AbortController();
    this.#d.onAlive(status);
    const timer = setInterval(() => {
      if (change.signal.aborted) return; // no more heartbeats: a stuck shutdown must be noticed
      if (done()) change.abort();
      else this.#d.onAlive(status);
    }, this.#d.pollMs);
    try {
      return await this.#d.output.play(
        source,
        AbortSignal.any([stop, change.signal]),
        onPosition,
      );
    } finally {
      clearInterval(timer);
    }
  }
}
