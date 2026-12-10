import { type Store, type Vote, WATCH_GAP_MS } from "./store.ts";

/** The bot reports every 30 seconds. Older than this, its voice list is out of date. */
const BOT_FRESH_MS = 90_000;

/**
 * Everyone watching: people in the voice channel, plus people watching on the
 * portal. `voice` is the bot's live list; others read the list the bot last saved.
 */
export function audience(store: Store, now = Date.now(), voice?: string[]): string[] {
  const bot = store.bot();
  const inVoice = voice ?? (now - bot.seenAt < BOT_FRESH_MS ? bot.listeners : []);
  return [...new Set([...inVoice, ...store.portalWatchers(now - WATCH_GAP_MS)])];
}

/**
 * A vote counts if the voter is watching, or voted from the control channel.
 * Control-channel voters also count towards the votes needed, so one person there
 * can't outvote a room of viewers.
 */
export function tally(votes: Vote[], watching: string[], ratio: number) {
  const present = new Set(watching);
  const counted = votes.filter((v) => v.anywhere || present.has(v.id));
  for (const v of counted) present.add(v.id);
  const needed = Math.max(1, Math.ceil(present.size * ratio));
  return { votes: counted.length, needed, passed: counted.length >= needed };
}
