import { mkdirSync, mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { dirname, join } from "node:path";
import type { TestContext } from "node:test";
import { createLog } from "../src/core/log.ts";
import { Store } from "../src/core/store.ts";

process.env.LOG_LEVEL = "silent";
export const log = createLog("test");

export function tempDir(t: TestContext): string {
  const dir = mkdtempSync(join(tmpdir(), "streamer-test-"));
  t.after(() => rmSync(dir, { recursive: true, force: true, maxRetries: 5 }));
  return dir;
}

export function memoryStore(...queue: string[]): Store {
  const store = new Store(":memory:");
  for (const path of queue) store.enqueue(path, "user");
  return store;
}

export function mediaFolder(t: TestContext, ...files: string[]): string {
  const dir = tempDir(t);
  for (const f of files) {
    mkdirSync(dirname(join(dir, f)), { recursive: true });
    writeFileSync(join(dir, f), "");
  }
  return dir;
}

export const paths = (store: Store) => store.queue().map((q) => q.path);
