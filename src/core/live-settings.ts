import type { Settings } from "./config.ts";
import type { Store } from "./store.ts";

/**
 * Settings admins can change from the Control Panel while everything runs.
 * Each falls back to config.json, or a built-in default, until changed.
 */

export function voteRatio(store: Store, settings: Settings): number {
  const live = store.liveSetting("voteSkipRatio");
  return typeof live === "number" ? live : settings.voteSkipRatio;
}

/** How many of one person's reports per hour may skip the video. Reports past that are still recorded. */
export const DEFAULT_REPORT_SKIPS = 3;

export function reportSkipsPerHour(store: Store): number {
  const live = store.liveSetting("reportSkipsPerHour");
  return typeof live === "number" ? live : DEFAULT_REPORT_SKIPS;
}
