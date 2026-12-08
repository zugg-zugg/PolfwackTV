import assert from "node:assert/strict";
import { spawn, spawnSync } from "node:child_process";
import { once } from "node:events";
import { writeFileSync } from "node:fs";
import { join } from "node:path";
import { test } from "node:test";
import { fileURLToPath } from "node:url";
import { tempDir } from "./helpers.ts";

const script = fileURLToPath(new URL("../src/healthcheck.ts", import.meta.url));

test("healthy, unhealthy, missing, and hung", async (t) => {
  const file = join(tempDir(t), "heartbeat.json");
  const check = () =>
    spawnSync(process.execPath, [script], { env: { ...process.env, HEARTBEAT_FILE: file } }).status;
  const app = spawn(process.execPath, ["-e", "setInterval(() => {}, 1000)"]);
  t.after(() => app.kill("SIGKILL"));
  await once(app, "spawn");
  const write = (at: number, ok: boolean) =>
    writeFileSync(file, JSON.stringify({ pid: app.pid, at, ok, detail: "test" }));

  assert.equal(check(), 1, "no heartbeat yet");
  write(Date.now(), true);
  assert.equal(check(), 0);
  write(Date.now(), false);
  assert.equal(check(), 1, "reports unhealthy");
  assert.equal(app.exitCode ?? app.signalCode, null, "but leaves the process alone");
  write(Date.now() - 10 * 60_000, true);
  const exited = once(app, "exit");
  assert.equal(check(), 1);
  await exited; // hung process was killed
});
