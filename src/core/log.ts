import {
  closeSync,
  existsSync,
  fstatSync,
  mkdirSync,
  openSync,
  renameSync,
  rmSync,
  writeSync,
} from "node:fs";
import { dirname, join } from "node:path";
import { pino } from "pino";

export type Log = pino.Logger;

/** Each log file is limited to this size, and this many older files are kept. */
export const LOG_FILE_BYTES = 5 * 1024 * 1024;
export const LOG_FILES_KEPT = 10;

/** `<dir>/<service>.log`, then `.log.1` (newer) to `.log.10` (oldest). */
export const logFile = (dir: string, service: string, n = 0) =>
  join(dir, n === 0 ? `${service}.log` : `${service}.log.${n}`);

/**
 * JSON lines on stdout, collected by Docker. When LOG_DIR is set, info and
 * above also go to a size-limited file there, which the web page reads.
 */
export function createLog(
  service: string,
  { dir = process.env.LOG_DIR, maxBytes = LOG_FILE_BYTES } = {},
): Log {
  const level = process.env.LOG_LEVEL || "info";
  const options = {
    base: { service },
    timestamp: pino.stdTimeFunctions.isoTime,
  };
  if (!dir || level === "silent") return pino({ ...options, level });

  let file: ReturnType<typeof rotatingFile>;
  try {
    file = rotatingFile(logFile(dir, service), maxBytes);
  } catch (error) {
    // Log history is a convenience: never let it stop the service.
    const log = pino({ ...options, level });
    log.error({ err: error, dir }, "can't write log files: log history is off");
    return log;
  }
  const stdoutLevel = level as pino.Level;
  return pino(
    { ...options, level: minLevel(stdoutLevel, "info") },
    pino.multistream([
      { level: stdoutLevel, stream: process.stdout },
      { level: "info", stream: file },
    ]),
  );
}

const minLevel = (a: pino.Level, b: pino.Level): pino.Level =>
  pino.levels.values[a]! <= pino.levels.values[b]! ? a : b;

/**
 * Appends to `path`, and when it reaches `maxBytes`, shifts it to `.1`, `.1` to `.2`
 * and so on, dropping the oldest. Writes are synchronous, so nothing is lost if
 * the process exits straight after logging.
 */
function rotatingFile(path: string, maxBytes: number) {
  mkdirSync(dirname(path), { recursive: true });
  let fd = openSync(path, "a");
  let size = fstatSync(fd).size;
  // The open file is renamed under its handle, and only swapped for a new one at
  // the end, so a failure part way leaves logging working.
  const rotate = () => {
    rmSync(`${path}.${LOG_FILES_KEPT}`, { force: true });
    for (let n = LOG_FILES_KEPT - 1; n >= 1; n--) {
      if (existsSync(`${path}.${n}`)) renameSync(`${path}.${n}`, `${path}.${n + 1}`);
    }
    renameSync(path, `${path}.1`);
    const old = fd;
    fd = openSync(path, "a");
    closeSync(old);
  };
  return {
    write(line: string) {
      if (size > 0 && size + Buffer.byteLength(line) > maxBytes) {
        try {
          rotate();
        } catch {
          // Keep writing to the current file, and don't retry on every line.
        }
        size = 0;
      }
      try {
        writeSync(fd, line);
      } catch {
        // A full disk must not take the service down; stdout still has the line.
      }
      size += Buffer.byteLength(line);
    },
  };
}
