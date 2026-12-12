import { title } from "../core/library.ts";
import type { Report, Store } from "../core/store.ts";

/** Reports older than this when first seen are marked done without posting, so a backlog never floods the channel. */
export const STALE_REPORT_MS = 24 * 3600_000;
const BATCH = 10;

/** The message for one report. Plain text, so the bot only needs Send Messages. */
export function reportMessage(r: Report): string {
  const when = Math.floor(r.at / 1000);
  return [
    `🚩 **Report:** ${escape(title(r.path))}`,
    `**Reason:** ${escape(r.reason)}`,
    `**From:** ${escape(r.name)} (${r.userId}) on the watch portal, <t:${when}:f>`,
    r.skipped ? "**Skipped:** yes, and flagged as broken" : "**Skipped:** no, they reached their hourly limit",
    `**File:** \`${r.path.replaceAll("`", "'")}\``,
  ].join("\n");
}

/**
 * Posts reports not yet posted, oldest first. A report is marked posted only
 * after Discord accepts it, so a failure is retried next time. Returns how many
 * were posted.
 */
export async function postReports(store: Store, send: (text: string) => Promise<unknown>, now = Date.now()): Promise<number> {
  let posted = 0;
  for (const r of store.unpostedReports(BATCH)) {
    if (now - r.at > STALE_REPORT_MS) {
      store.markReportPosted(r.id, now);
      continue;
    }
    await send(reportMessage(r));
    store.markReportPosted(r.id, now);
    posted++;
  }
  return posted;
}

/** Stops names and file names from being read as Discord formatting. */
const escape = (text: string) => text.replace(/([\\*_~`|>#\[\]()-])/g, "\\$1").replace(/\n/g, " ");
