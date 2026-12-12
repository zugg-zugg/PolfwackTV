import assert from "node:assert/strict";
import { test } from "node:test";
import { postReports, reportMessage, STALE_REPORT_MS } from "../src/bot/reports.ts";
import { Store } from "../src/core/store.ts";

test("reports are posted once, oldest first, and retried after a failure", async () => {
  const store = new Store(":memory:");
  const now = Date.now();
  const add = (path: string, at: number) =>
    store.addReport({ path, reason: "Won't play", userId: "1", name: "Pol_*fwack*", at, skipped: true });
  add("Movies/Old.mkv", now - STALE_REPORT_MS - 1);
  add("Movies/A.mkv", now - 2);
  add("Movies/B.mkv", now - 1);

  let fail = true;
  const sent: string[] = [];
  const send = async (text: string) => {
    if (fail) throw new Error("down");
    sent.push(text);
  };
  await assert.rejects(postReports(store, send, now));
  assert.equal(store.unpostedReports(10).length, 2, "the stale one is dropped; the others wait");
  fail = false;
  assert.equal(await postReports(store, send, now), 2);
  assert.equal(await postReports(store, send, now), 0);
  assert.match(sent[0]!, /A/);
  assert.match(sent[1]!, /B/);
  assert.ok(sent[0]!.includes(String.raw`Pol\_\*fwack\*`), "names can't add formatting");
  store.close();
});

test("a report over the limit says it wasn't skipped", () => {
  const text = reportMessage({ id: 1, path: "a`b.mkv", reason: "x", userId: "1", name: "n", at: 0, skipped: false, postedAt: null });
  assert.match(text, /Skipped:\*\* no/);
  assert.match(text, /`a'b\.mkv`/);
});
