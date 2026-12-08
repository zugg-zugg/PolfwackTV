import { readFileSync } from "node:fs";
import { z } from "zod";

/** Non-secret tunables, read from the mounted config.json. */
const Settings = z.strictObject({
  /** Share of people in the voice channel who must vote to skip (0.5 = half, rounded up). */
  voteSkipRatio: z.number().gt(0).max(1).default(0.5),
  video: z
    .strictObject({
      width: z.int().multipleOf(2).min(320).max(1920).default(1280),
      height: z.int().multipleOf(2).min(180).max(1080).default(720),
      fps: z.int().min(10).max(60).default(30),
      bitrateKbps: z.int().min(300).max(8000).default(2500),
      x264Preset: z
        .enum(["ultrafast", "superfast", "veryfast", "faster", "fast", "medium"])
        .default("veryfast"),
    })
    .prefault({}),
  audioBitrateKbps: z.int().min(32).max(320).default(128),
});

export type Settings = z.infer<typeof Settings>;

export function parseSettings(json: string): Settings {
  return Settings.parse(JSON.parse(json));
}

export function loadSettings(): Settings {
  return parseSettings(readFileSync(env("CONFIG_FILE", "/config/config.json"), "utf8"));
}

/** Reads a required environment variable. Compose passes unset ones through as empty strings. */
export function env(name: string, fallback?: string): string {
  const value = process.env[name]?.trim() || fallback;
  if (value === undefined) throw new Error(`Missing environment variable ${name}`);
  return value;
}

export function snowflake(name: string): string {
  const value = env(name);
  if (!/^\d{17,20}$/.test(value)) throw new Error(`${name} must be a Discord ID (17-20 digits)`);
  return value;
}

export const mediaDir = () => env("MEDIA_DIR", "/media");
export const databaseFile = () => env("DATABASE_FILE", "/data/streamer.db");
