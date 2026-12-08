/**
 * Docker HEALTHCHECK. Docker does not restart unhealthy containers by itself,
 * so a hung process is killed here and the restart policy brings it back.
 * Needs `init: true`: without it the app is PID 1, which ignores this signal.
 */
import { readFileSync } from "node:fs";
import { type Heartbeat, heartbeatFile, STALE_MS } from "./core/heartbeat.ts";

let hb: Heartbeat;
try {
  hb = JSON.parse(readFileSync(heartbeatFile(), "utf8"));
} catch {
  console.log("no heartbeat yet");
  process.exit(1);
}

const age = Date.now() - hb.at;
if (age > STALE_MS) {
  console.log(`no heartbeat for ${Math.round(age / 1000)}s, killing process ${hb.pid}`);
  try {
    process.kill(hb.pid, "SIGKILL");
  } catch {
    // already gone
  }
  process.exit(1);
}
console.log(hb.detail);
process.exit(hb.ok ? 0 : 1);
