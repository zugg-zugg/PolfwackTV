import { readFileSync } from "node:fs";
import { LOG_FILES_KEPT, logFile } from "../core/log.ts";

export const SERVICES = ["bot", "streamer", "web", "portal"] as const;

export interface LogEntry {
  time: number;
  service: string;
  /** pino's numbers: 30 info, 40 warn, 50 error, 60 fatal. */
  level: number;
  msg: string;
  /** Everything else that was logged with the line. */
  data: Record<string, unknown>;
}

export interface LogQuery {
  services?: readonly string[];
  minLevel?: number;
  /** Text that must appear in the line, ignoring case. */
  text?: string;
  /** Only lines older than this time, for paging. */
  before?: number;
  limit?: number;
}

/** Stops a search for rare text from reading every file in full. */
const MAX_LINES_SCANNED = 300_000;
const HIDDEN = new Set(["time", "level", "msg", "service", "pid", "hostname"]);

/** Newest first, across all services. */
export function readLogs(dir: string, query: LogQuery = {}): { entries: LogEntry[]; more: boolean } {
  const { minLevel = 30, before = Number.POSITIVE_INFINITY, limit = 200 } = query;
  const text = query.text?.trim().toLowerCase() || undefined;
  const services = (query.services ?? SERVICES).filter((s) =>
    (SERVICES as readonly string[]).includes(s),
  );
  const budget = { lines: MAX_LINES_SCANNED };
  const sources = services.map((s) => newestFirst(dir, s, budget));
  const heads = sources.map((it) => next(it, minLevel, before, text));

  const entries: LogEntry[] = [];
  while (entries.length < limit) {
    let pick = -1;
    for (let i = 0; i < heads.length; i++) {
      const h = heads[i];
      if (h && (pick < 0 || h.time > heads[pick]!.time)) pick = i;
    }
    if (pick < 0) break;
    entries.push(heads[pick]!);
    heads[pick] = next(sources[pick]!, minLevel, before, text);
  }
  const more = heads.some(Boolean) || budget.lines <= 0;
  return { entries, more };
}

function next(
  lines: Iterator<[string, string]>,
  minLevel: number,
  before: number,
  text: string | undefined,
): LogEntry | undefined {
  for (let r = lines.next(); !r.done; r = lines.next()) {
    const [service, line] = r.value;
    if (text && !line.toLowerCase().includes(text)) continue;
    let parsed: Record<string, unknown>;
    try {
      parsed = JSON.parse(line);
    } catch {
      continue; // a line cut short by a crash
    }
    const time = Date.parse(String(parsed.time));
    const level = Number(parsed.level);
    if (!(time < before) || level < minLevel) continue;
    const data = Object.fromEntries(Object.entries(parsed).filter(([k]) => !HIDDEN.has(k)));
    return { time, service, level, msg: String(parsed.msg ?? ""), data };
  }
  return undefined;
}

/** Lines of one service's files, newest first. Each file is read only when reached. */
function* newestFirst(dir: string, service: string, budget: { lines: number }) {
  for (let n = 0; n <= LOG_FILES_KEPT; n++) {
    let content: string;
    try {
      content = readFileSync(logFile(dir, service, n), "utf8");
    } catch {
      continue; // not there yet, or rotated away while reading
    }
    const lines = content.split("\n");
    for (let i = lines.length - 1; i >= 0; i--) {
      if (lines[i] === "") continue;
      if (budget.lines-- <= 0) return;
      yield [service, lines[i]!] as [string, string];
    }
  }
}
