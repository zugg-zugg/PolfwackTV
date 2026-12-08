import { once } from "node:events";
import { Streamer } from "@dank074/discord-video-stream";
import { Client } from "@lng2004/discord.js-selfbot-v13";
import type { Settings } from "../core/config.ts";
import type { Log } from "../core/log.ts";
import { ConnectionLost } from "./failures.ts";
import { ffmpegArgs, playFfmpeg } from "./ffmpeg.ts";
import type { Output, Source } from "./output.ts";
import { Pacer } from "./pacer.ts";

type Connection = Awaited<ReturnType<Streamer["createStream"]>>;

/**
 * One Go Live for the life of the process; every video is fed into it, so
 * viewers stay connected between videos.
 *
 * There is no in-process reconnect on purpose. The library's join calls can hang
 * forever and its sockets can reopen after being stopped. Losing the connection
 * throws ConnectionLost, the process exits, and Docker starts a clean one that
 * resumes at the saved position.
 */
export class DiscordOutput implements Output {
  readonly #client = honestClient();
  readonly #streamer = new Streamer(this.#client);
  readonly #pacer = new Pacer();
  readonly #lost = new AbortController();
  readonly #settings: Settings;
  readonly #log: Log;
  #conn: Connection | undefined;
  #sendErrors = 0;

  constructor(settings: Settings, log: Log) {
    this.#settings = settings;
    this.#log = log;
  }

  /** Returns the streaming account's user ID. */
  async connect(token: string, guildId: string, channelId: string): Promise<string> {
    this.#client.on("shardDisconnect", (e) => this.#lose(`gateway closed (${e.code})`));
    await within(60_000, "login", Promise.all([once(this.#client, "ready"), this.#client.login(token)]));
    const userId = this.#client.user!.id;

    const voice = await within(30_000, "joining voice", this.#streamer.joinVoice(guildId, channelId));
    const session = voice.mediaConnection.session_id;
    const conn = await within(30_000, "starting Go Live", this.#streamer.createStream());
    conn.setPacketizer("H264");
    conn.mediaConnection.setSpeaking(true);
    const { width, height, fps } = this.#settings.video;
    conn.mediaConnection.setVideoAttributes(true, { width, height, fps });
    await within(30_000, "media connection", until(() => conn.ready));
    this.#conn = conn;

    const streamKey = this.#streamer.voiceConnection?.streamConnection?.streamKey;
    this.#client.on("raw", ({ t, d }: { t: string; d: Record<string, unknown> }) => {
      if (t === "STREAM_DELETE" && d.stream_key === streamKey) this.#lose("Go Live was ended");
      if (
        t === "VOICE_STATE_UPDATE" &&
        d.user_id === userId &&
        d.session_id === session &&
        d.channel_id !== channelId
      )
        this.#lose("moved or removed from the voice channel");
    });

    // The library silently drops frames while disconnected, so watch for it.
    let readyAt = Date.now();
    setInterval(() => {
      if (conn.ready) readyAt = Date.now();
      else if (Date.now() - readyAt > 10_000) this.#lose("media connection down for 10s");
    }, 1_000).unref();
    return userId;
  }

  async play(source: Source, signal: AbortSignal, onPosition?: (seconds: number) => void) {
    const conn = this.#conn;
    if (!conn) throw new Error("connect() first");
    const offset = source.kind === "file" ? source.offset : 0;
    let reached: number | undefined;
    try {
      reached = await playFfmpeg(
        ffmpegArgs(source, this.#settings),
        this.#pacer,
        {
          video: (data, due, pts) => {
            this.#send(() => {
              setRtpTime(conn["_videoPacketizer"], due * 90);
              conn.sendVideoFrame(data, 0);
            });
            if (conn.ready) onPosition?.(offset + pts / 1000);
          },
          audio: (data, due) =>
            this.#send(() => {
              setRtpTime(conn["_audioPacketizer"], due * 48);
              conn.sendAudioFrame(data, 0);
            }),
        },
        AbortSignal.any([signal, this.#lost.signal]),
      );
    } finally {
      // Checked last so a dropped connection is never blamed on the file.
      if (this.#lost.signal.aborted) throw this.#lost.signal.reason;
    }
    return reached === undefined ? undefined : offset + reached;
  }

  /** Encryption can fail briefly as people join or leave, so drop a few frames before giving up. */
  #send(frame: () => void): void {
    try {
      frame();
      this.#sendErrors = 0;
    } catch (error) {
      if (this.#sendErrors++ === 0) this.#log.warn({ err: error }, "could not send a frame");
      if (this.#sendErrors > 200) this.#lose("frames keep failing to send");
    }
  }

  /** Leaves the channel at once, instead of lingering until Discord notices. */
  disconnect(): void {
    this.#streamer.stopStream();
    this.#streamer.leaveVoice();
    this.#client.destroy();
  }

  #lose(reason: string): void {
    if (this.#lost.signal.aborted) return;
    this.#log.error({ reason }, "Discord connection lost");
    this.#lost.abort(new ConnectionLost(reason));
  }
}

const CLIENT_NAME = "discord-media-streamer/1.0";

/**
 * By default the library poses as the official Windows client, down to imitating
 * Chrome's network fingerprint. This project does not disguise itself, so replace
 * all of that with its own name and Node's normal HTTP client.
 */
export function honestClient(): Client {
  const client = new Client();
  client.options.http!.headers = { "User-Agent": CLIENT_NAME };
  client.options.ws!.properties = { os: process.platform, browser: CLIENT_NAME, device: CLIENT_NAME };
  const { rest } = client as unknown as { rest: { fetch: typeof fetch } };
  rest.fetch = (url, init) => {
    const headers = new Headers({ "User-Agent": CLIENT_NAME });
    const original = new Headers(init?.headers);
    for (const name of ["authorization", "content-type"]) {
      const value = original.get(name);
      if (value) headers.set(name, value);
    }
    return fetch(url, { ...init, headers });
  };
  return client;
}

/**
 * The library advances RTP time only as frames are sent, so each gap between
 * videos would push sound and picture apart. We set it from one clock instead.
 * This uses private fields: recheck it when changing the library version.
 */
function setRtpTime(packetizer: Connection["_videoPacketizer"], ticks: number): void {
  if (!packetizer) throw new Error("streaming library changed: no packetizer");
  packetizer.rtpConfig.timestamp = Math.round(ticks) % 2 ** 32;
}

async function until(condition: () => boolean): Promise<void> {
  while (!condition()) await new Promise((r) => setTimeout(r, 100));
}

async function within<T>(ms: number, what: string, work: Promise<T>): Promise<T> {
  let timer: NodeJS.Timeout | undefined;
  const timeout = new Promise<never>((_, reject) => {
    timer = setTimeout(() => reject(new ConnectionLost(`${what} timed out`)), ms);
  });
  try {
    return await Promise.race([work, timeout]);
  } finally {
    clearTimeout(timer);
  }
}
