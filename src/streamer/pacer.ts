import { setTimeout as sleep } from "node:timers/promises";

/** If we fall this far behind, shift the schedule instead of sending a burst of late frames. */
const MAX_LATE_MS = 500;

/**
 * Decides when each frame is sent. Use one Pacer for a whole Go Live session:
 * its clock never goes backwards, even from one video to the next.
 */
export class Pacer {
  #lastDue = 0;
  #origin: number | undefined;

  /** Call before each video. */
  restart(): void {
    this.#origin = undefined;
  }

  /** Waits until a frame is due and returns that time, or undefined if aborted first. */
  async wait(ptsMs: number, signal: AbortSignal): Promise<number | undefined> {
    // Whole milliseconds keep RTP timestamps evenly spaced.
    this.#origin ??= Math.ceil(Math.max(performance.now(), this.#lastDue + 20) - ptsMs);
    const early = this.#origin + ptsMs - performance.now();
    if (early > 1) await sleep(early, undefined, { signal }).catch(() => {});
    if (signal.aborted) return undefined;
    const late = performance.now() - (this.#origin + ptsMs);
    if (late > MAX_LATE_MS) this.#origin += Math.ceil(late);
    const due = this.#origin + ptsMs;
    this.#lastDue = Math.max(this.#lastDue, due);
    return due;
  }
}
