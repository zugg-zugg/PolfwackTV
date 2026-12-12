import { type ChildProcess, spawn } from "node:child_process";
import { once } from "node:events";
import type { Readable, Writable } from "node:stream";
import type { Settings } from "../core/config.ts";
import type { Log } from "../core/log.ts";
import { ConnectionLost, MediaError } from "./failures.ts";
import { encoderArgs, lastLine, senderArgs } from "./ffmpeg.ts";
import type { Output, Source } from "./output.ts";
import { TS_PACKET, TsClock } from "./ts-clock.ts";

export interface RelayOptions {
  /** Where the sender sends the stream, e.g. an srt:// URL with the publish token. */
  destination: string;
  /** The sender's output format. Tests write a file instead of using SRT. */
  format?: string;
  /** Hidden from log lines and errors, because the destination holds a token. */
  secret?: string;
  command?: string;
  /** Put before FFmpeg's own arguments. Tests use it to run a stand-in script. */
  prefix?: string[];
  /** An encoder sending nothing for this long is stuck. */
  stallMs?: number;
  /** Receives each line the sender prints (errors only). Logged as warnings by default. */
  onSenderLine?: (line: string) => void;
  /** Receives a copy of everything sent. Tests use it to check the stream before the sender. */
  onSend?: (data: Buffer) => void;
}

/**
 * One stream to the relay for the life of the process, so viewers stay
 * connected from one video to the next.
 *
 * A sender FFmpeg holds the connection. Each source (a video, or the black
 * slate) gets its own encoder, whose MPEG-TS output is piped into the sender.
 *
 * There is no in-process reconnect on purpose: losing the sender throws
 * ConnectionLost, the process exits, and Docker starts a clean one that resumes
 * at the saved position after a growing delay.
 */
export class RelayOutput implements Output {
  readonly #settings: Settings;
  readonly #log: Log;
  readonly #o: Required<RelayOptions>;
  readonly #lost = new AbortController();
  /** One clock for the whole stream, so every source carries on from the last. */
  readonly #clock = new TsClock();
  #sender: ChildProcess | undefined;
  #senderIn: Writable | undefined;
  #senderClosed: Promise<unknown> = Promise.resolve();
  #stopping = false;

  constructor(settings: Settings, log: Log, options: RelayOptions) {
    this.#settings = settings;
    this.#log = log;
    this.#o = { format: "mpegts", secret: "", command: "ffmpeg", prefix: [], stallMs: 30_000, onSend: () => {}, onSenderLine: (line) => log.warn({ line }, "relay sender"), ...options };
  }

  /** Starts the sender. It connects once the first source starts. */
  async start(): Promise<void> {
    let stderr = "";
    const sender = spawn(this.#o.command, [...this.#o.prefix, ...senderArgs(this.#o.destination, this.#o.format)], {
      stdio: ["pipe", "ignore", "pipe"],
    });
    this.#sender = sender;
    this.#senderIn = sender.stdin!;
    // Writing after the sender has gone fails; the exit below reports why.
    sender.stdin!.on("error", () => {});
    let partial = "";
    sender.stderr!.setEncoding("utf8").on("data", (text: string) => {
      stderr = (stderr + text).slice(-2_000);
      const lines = (partial + text).split("\n");
      partial = lines.pop()!;
      for (const line of lines) if (line.trim()) this.#o.onSenderLine(this.#hide(line.trim()));
    });
    this.#senderClosed = once(sender, "close").then(
      ([code]) => {
        if (this.#stopping) return;
        const reason = this.#hide(lastLine(stderr)) || `sender exited with code ${code}`;
        this.#lose(`relay connection ended: ${reason}`);
      },
      () => {},
    );
    await once(sender, "spawn"); // throws if FFmpeg is missing
  }

  async play(source: Source, signal: AbortSignal, onPosition?: (seconds: number) => void) {
    const into = this.#senderIn;
    if (!into) throw new Error("start() first");
    if (this.#lost.signal.aborted) throw this.#lost.signal.reason;
    const offset = source.kind === "file" ? source.offset : 0;
    let position: number | undefined;
    let sentAny = false;
    let stderr = "";
    let lastOutput = Date.now();
    let blockedSince: number | undefined;
    let stalled = false;

    const encoder = spawn(this.#o.command, [...this.#o.prefix, ...encoderArgs(source, this.#settings)], {
      stdio: ["ignore", "pipe", "pipe", "pipe"],
    });
    const closed = once(encoder, "close") as Promise<[number | null, string | null]>;
    closed.catch(() => {}); // awaited below; this only stops an early "unhandled" report
    const kill = () => encoder.kill("SIGKILL");
    const stopNow = AbortSignal.any([signal, this.#lost.signal]);
    stopNow.addEventListener("abort", kill, { once: true });

    encoder.stderr!.setEncoding("utf8").on("data", (text: string) => {
      stderr = (stderr + text).slice(-2_000);
    });
    progress(encoder.stdio[3] as Readable, (seconds) => {
      if (!sentAny) return;
      position = offset + seconds;
      onPosition?.(position);
    });

    // Pass on whole packets only, on the stream's clock, pausing the encoder
    // while the sender catches up.
    const out = encoder.stdout!;
    this.#clock.begin();
    let rest: Buffer = Buffer.alloc(0);
    out.on("data", (chunk: Buffer) => {
      lastOutput = Date.now();
      const data = rest.length ? Buffer.concat([rest, chunk]) : chunk;
      const whole = data.length - (data.length % TS_PACKET);
      rest = data.subarray(whole);
      if (whole === 0 || stopNow.aborted) return;
      sentAny = true;
      const kept: Buffer[] = [];
      for (let at = 0; at < whole; at += TS_PACKET) {
        const packet = data.subarray(at, at + TS_PACKET);
        if (this.#clock.rewrite(packet)) kept.push(packet);
      }
      const send = kept.length * TS_PACKET === whole ? data.subarray(0, whole) : Buffer.concat(kept);
      if (send.length === 0) return;
      this.#o.onSend(send);
      if (!into.write(send)) {
        out.pause();
        blockedSince ??= Date.now();
        into.once("drain", () => {
          blockedSince = undefined;
          lastOutput = Date.now();
          out.resume();
        });
      }
    });

    const watchdog = setInterval(() => {
      // The sender not keeping up is the connection's fault, not the file's.
      if (blockedSince !== undefined) {
        if (Date.now() - blockedSince > this.#o.stallMs) this.#lose("the relay stopped accepting the stream");
        return;
      }
      if (Date.now() - lastOutput < this.#o.stallMs) return;
      stalled = true;
      kill();
    }, 1_000);

    try {
      await once(encoder, "spawn"); // throws ENOENT if FFmpeg is missing
      const [code] = await closed;
      // Checked first so a dropped connection is never blamed on the file.
      if (this.#lost.signal.aborted) throw this.#lost.signal.reason;
      if (signal.aborted) return position;
      if (stalled) throw new MediaError("stalled");
      if (code !== 0) throw new MediaError(lastLine(stderr) || `ffmpeg exited with ${code}`);
      return position;
    } finally {
      clearInterval(watchdog);
      stopNow.removeEventListener("abort", kill);
      kill();
    }
  }

  /** Ends the stream cleanly, so the relay sees the publisher leave at once. */
  async stop(): Promise<void> {
    this.#stopping = true;
    this.#senderIn?.end();
    const timer = setTimeout(() => this.#sender?.kill("SIGKILL"), 5_000);
    await this.#senderClosed;
    clearTimeout(timer);
  }

  #hide(text: string): string {
    return this.#o.secret ? text.replaceAll(this.#o.secret, "…") : text;
  }

  #lose(reason: string): void {
    if (this.#lost.signal.aborted) return;
    this.#log.error({ reason }, "relay connection lost");
    this.#lost.abort(new ConnectionLost(reason));
  }
}

/** Reads FFmpeg's -progress output and reports the time encoded so far, in seconds. */
function progress(input: Readable, report: (seconds: number) => void): void {
  let partial = "";
  input.setEncoding("utf8").on("data", (text: string) => {
    const lines = (partial + text).split("\n");
    partial = lines.pop()!;
    for (const line of lines) {
      const match = /^out_time_us=(\d+)/.exec(line);
      if (match) report(Number(match[1]) / 1e6);
    }
  });
  input.on("error", () => {});
}
