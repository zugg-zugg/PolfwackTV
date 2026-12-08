import { execFile, spawn } from "node:child_process";
import { once } from "node:events";
import type { Readable } from "node:stream";
import { BitStreamFilterAPI, Demuxer, type Packet } from "node-av";
import type { Settings } from "../core/config.ts";
import { MediaError } from "./failures.ts";
import type { Source } from "./output.ts";
import type { Pacer } from "./pacer.ts";

/** Returns the length in seconds, or null if the file does not say. */
export function probe(file: string): Promise<number | null> {
  const args = ["-v", "error", "-of", "json"];
  args.push("-show_entries", "format=duration:stream=codec_type:stream_disposition=attached_pic");
  return new Promise((resolve, reject) => {
    execFile(
      "ffprobe",
      [...args, `file:${file}`],
      { timeout: 30_000, killSignal: "SIGKILL" },
      (error, stdout, stderr) => {
        if (error?.code === "ENOENT") return reject(error); // ffprobe itself is missing
        if (error) return reject(new MediaError(lastLine(stderr) || "could not read the file"));
        const info = JSON.parse(stdout) as {
          format?: { duration?: string };
          streams?: { codec_type: string; disposition?: { attached_pic: number } }[];
        };
        const hasVideo = info.streams?.some(
          (s) => s.codec_type === "video" && !s.disposition?.attached_pic,
        );
        if (!hasVideo) return reject(new MediaError("no video track"));
        resolve(Number(info.format?.duration) || null);
      },
    );
  });
}

/**
 * Every source is encoded to the same size, frame rate and codecs, because all
 * of them share one Go Live stream. No B-frames (WebRTC cannot reorder them)
 * and a keyframe every second, so people who join get a picture quickly.
 */
export function ffmpegArgs(source: Source, { video, audioBitrateKbps }: Settings): string[] {
  const { width: w, height: h, fps, bitrateKbps } = video;
  const input =
    source.kind === "slate"
      ? ["-f", "lavfi", "-i", `color=black:s=${w}x${h}:r=${fps}`]
          .concat(["-f", "lavfi", "-i", "anullsrc=r=48000:cl=stereo"])
          .concat(["-map", "0:v", "-map", "1:a"])
      : ["-ss", source.offset.toFixed(3), "-i", `file:${source.file}`]
          // Capital V skips embedded cover art. "?" allows files without sound.
          .concat(["-map", "0:V:0", "-map", "0:a:0?"]);
  const filter = [
    `scale=${w}:${h}:force_original_aspect_ratio=decrease:force_divisible_by=2`,
    `pad=${w}:${h}:(ow-iw)/2:(oh-ih)/2`,
    "setsar=1",
    `fps=${fps}`,
    "format=yuv420p",
  ].join(",");
  return [
    ["-hide_banner", "-nostdin", "-loglevel", "error"],
    input,
    ["-vf", filter, "-c:v", "libx264", "-preset", video.x264Preset, "-bf", "0"],
    ["-b:v", `${bitrateKbps}k`, "-maxrate", `${Math.round(bitrateKbps * 1.3)}k`],
    ["-bufsize", `${bitrateKbps}k`],
    ["-forced-idr", "1", "-force_key_frames", "expr:gte(t,n_forced*1)"],
    ["-c:a", "libopus", "-b:a", `${audioBitrateKbps}k`, "-ar", "48000", "-ac", "2"],
    ["-f", "nut", "pipe:1"],
  ].flat();
}

/** `dueMs` is when the frame is meant to be shown, on one clock for the whole session. */
type Send = (data: Buffer, dueMs: number, ptsMs: number) => void;

export interface Senders {
  video: Send;
  audio: Send;
}

/** Runs FFmpeg and sends its output in real time. Returns the last video time in seconds. */
export async function playFfmpeg(
  args: string[],
  pacer: Pacer,
  senders: Senders,
  signal: AbortSignal,
  { command = "ffmpeg", stallMs = 30_000 } = {},
): Promise<number | undefined> {
  if (signal.aborted) return undefined;
  let position: number | undefined;
  let lastSent = Date.now();
  let stderr = "";

  const child = spawn(command, args, { stdio: ["ignore", "pipe", "pipe"] });
  const closed = once(child, "close") as Promise<[number | null, string | null]>;
  closed.catch(() => {}); // awaited below; this only stops an early "unhandled" report
  child.stderr.setEncoding("utf8").on("data", (text: string) => {
    stderr = (stderr + text).slice(-2_000);
  });

  // Ending FFmpeg also ends a read that is waiting for its output.
  const kill = () => child.kill("SIGKILL");
  signal.addEventListener("abort", kill, { once: true });
  let stalled = false;
  const watchdog = setInterval(() => {
    if (Date.now() - lastSent < stallMs) return;
    stalled = true;
    kill();
  }, 1_000);

  try {
    await once(child, "spawn");
    pacer.restart();
    for await (const { kind, packet, ptsMs } of readPackets(child.stdout)) {
      const due = await pacer.wait(ptsMs, signal);
      if (due === undefined) break;
      lastSent = Date.now();
      if (kind === "video") position = ptsMs / 1000;
      senders[kind](Buffer.from(packet.data!), due, ptsMs); // copied: the packet is freed next
    }
  } catch (error) {
    // A missing program is not the file's fault. Anything else here means FFmpeg's
    // output could not be read, which FFmpeg's own message explains better.
    if ((error as NodeJS.ErrnoException).code === "ENOENT") throw error;
    kill();
    await closed;
    if (signal.aborted) return position;
    throw new MediaError(stalled ? "stalled" : lastLine(stderr) || (error as Error).message);
  } finally {
    clearInterval(watchdog);
    signal.removeEventListener("abort", kill);
  }

  const [code] = await closed;
  if (signal.aborted) return position;
  if (stalled) throw new MediaError("stalled");
  if (code !== 0) throw new MediaError(lastLine(stderr) || `ffmpeg exited with ${code}`);
  return position;
}

/**
 * Splits FFmpeg's output into packets, in time order.
 *
 * Not the streaming library's own demux(): its "nobuffer" option discards about
 * the first second of every video.
 */
async function* readPackets(input: Readable) {
  const demuxer = await Demuxer.open(input, { format: "nut" });
  const filters: BitStreamFilterAPI[] = [];
  try {
    const video = demuxer.video();
    const audio = demuxer.audio();
    if (!video) throw new Error("no video in FFmpeg output");
    // What Discord's viewers need: start codes, no delimiters, and the decoder
    // settings repeated at every keyframe for people who join midway.
    filters.push(BitStreamFilterAPI.create("h264_mp4toannexb", video));
    filters.push(BitStreamFilterAPI.create("h264_metadata", video, { options: { aud: "remove" } }));
    filters.push(BitStreamFilterAPI.create("dump_extra", video));

    for await (const source of demuxer.packets()) {
      if (!source) continue;
      const kind = source.streamIndex === video.index ? ("video" as const) : ("audio" as const);
      const { timeBase } = kind === "video" ? video : audio!;
      let packets: Packet[] = [source];
      if (kind === "video") {
        for (const filter of filters) {
          const filtered: Packet[] = [];
          for (const packet of packets) {
            filtered.push(...(await filter.filterAll(packet)));
            packet.free();
          }
          packets = filtered;
        }
      }
      for (const packet of packets) {
        try {
          if (!packet.data) continue;
          yield { kind, packet, ptsMs: (Number(packet.pts) * timeBase.num * 1000) / timeBase.den };
        } finally {
          packet.free();
        }
      }
    }
  } finally {
    for (const filter of filters) filter.close();
    await demuxer.close();
    input.destroy();
  }
}

const lastLine = (text: string) => text.trim().split(/\r?\n/).at(-1)?.trim() ?? "";
