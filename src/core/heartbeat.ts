import { renameSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";

export interface Heartbeat {
  pid: number;
  at: number;
  ok: boolean;
  detail: string;
}

/** Private to each container (a tmpfs in docker-compose.yml). Read by src/healthcheck.ts. */
export const heartbeatFile = () =>
  process.env.HEARTBEAT_FILE || join(tmpdir(), "heartbeat.json");

/** After this long without a heartbeat the health check kills the process. */
export const STALE_MS = 90_000;

let last: Heartbeat | undefined;

/**
 * Call only where real progress is being made, or from a deliberate wait. A
 * heartbeat on a free-running timer would hide a hung control loop.
 */
export function beat(ok = true, detail = "running"): void {
  const now = Date.now();
  if (last && last.ok === ok && last.detail === detail && now - last.at < 5_000) return;
  last = { pid: process.pid, at: now, ok, detail };
  const file = heartbeatFile();
  writeFileSync(`${file}.tmp`, JSON.stringify(last));
  renameSync(`${file}.tmp`, file); // atomic: the health check never sees half a file
}

/** Sleeps while still reporting that the process is alive. */
export async function waitBeating(ms: number, ok: boolean, detail: string): Promise<void> {
  const end = Date.now() + ms;
  while (Date.now() < end) {
    beat(ok, detail);
    await new Promise((r) => setTimeout(r, Math.min(5_000, Math.max(1, end - Date.now()))));
  }
}
