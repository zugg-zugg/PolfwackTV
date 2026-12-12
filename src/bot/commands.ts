import {
  type AutocompleteInteraction,
  type ChatInputCommandInteraction,
  escapeMarkdown,
  type Guild,
  MessageFlags,
  PermissionFlagsBits,
  SlashCommandBuilder,
  type SlashCommandStringOption,
} from "discord.js";
import type { Settings } from "../core/config.ts";
import { fileId, type Library, title } from "../core/library.ts";
import type { Log } from "../core/log.ts";
import { type EndReason, type PlayerState, type Store, WEB_USER } from "../core/store.ts";
import { voteRatio } from "../core/live-settings.ts";
import { audience, tally } from "../core/votes.ts";

export interface BotDeps {
  store: Store;
  library: Library;
  settings: Settings;
  log: Log;
  voiceChannelId: string;
  /** Commands that need someone watching also work here, for people who aren't. Empty = none. */
  controlChannelId: string;
  /** Members with this role get the DJ commands. Empty = only people with Manage Server. */
  djRoleId: string;
}

type Command = ChatInputCommandInteraction<"cached">;

/** Shown only to the person who ran the command. */
class UserError extends Error {}

const PAGE = 10;
const WHOLE_LIBRARY = "*";

const file = (o: SlashCommandStringOption) =>
  o.setName("file").setDescription("Start typing to search").setAutocomplete(true);
const playlistName = (o: SlashCommandStringOption) =>
  o.setName("name").setDescription("Playlist name").setMaxLength(50).setRequired(true);
const command = (name: string, description: string) =>
  new SlashCommandBuilder().setName(name).setDescription(description);

/** For the portal's Help window: who can use what. */
export const ACCESS = {
  dj: ["play", "pause", "resume", "skip", "remove", "shuffle", "playlist"],
  watchersOnly: ["vote-skip", "report-broken"],
  manageServer: ["flagged"],
};

export const definitions = [
  command("play", "Play a video now, or resume if no file is given").addStringOption(file),
  command("pause", "Pause the stream"),
  command("resume", "Resume the stream"),
  command("skip", "Skip the current video"),
  command("vote-skip", "Vote to skip the current video"),
  command("queue", "Show what is coming up").addIntegerOption((o) =>
    o.setName("page").setDescription("Page number").setMinValue(1),
  ),
  command("add", "Add a video to the queue").addStringOption((o) => file(o).setRequired(true)),
  command("remove", "Remove a video from the queue").addStringOption((o) =>
    o.setName("item").setDescription("Queued video").setRequired(true).setAutocomplete(true),
  ),
  command("shuffle", "Shuffle the queue"),
  command("now-playing", "Show the current video"),
  command("report-broken", "Report the current video as broken and skip it").addStringOption((o) =>
    o.setName("reason").setDescription("What is wrong with it").setMaxLength(200),
  ),
  command("playlist", "Manage playlists")
    .addSubcommand((s) =>
      s
        .setName("create")
        .setDescription("Create a playlist from all videos matching some text")
        .addStringOption(playlistName)
        .addStringOption((o) =>
          o.setName("match").setDescription("Text in the folder or file name").setRequired(true),
        ),
    )
    .addSubcommand((s) =>
      s
        .setName("save")
        .setDescription("Save the current video and queue as a playlist")
        .addStringOption(playlistName),
    )
    .addSubcommand((s) =>
      s
        .setName("load")
        .setDescription("Play a playlist on repeat")
        .addStringOption((o) => playlistName(o).setAutocomplete(true)),
    )
    .addSubcommand((s) =>
      s
        .setName("delete")
        .setDescription("Delete a playlist")
        .addStringOption((o) => playlistName(o).setAutocomplete(true)),
    ),
  command("flagged", "Review broken videos")
    .setDefaultMemberPermissions(PermissionFlagsBits.ManageGuild)
    .addSubcommand((s) => s.setName("list").setDescription("List broken videos"))
    .addSubcommand((s) =>
      s
        .setName("clear")
        .setDescription("Let a fixed video play again")
        .addStringOption((o) => file(o).setRequired(true)),
    ),
].map((c) => c.toJSON());

/** Commands not listed here are open to everyone. */
const DJ = new Set(ACCESS.dj);
const WATCHERS_ONLY = new Set(ACCESS.watchersOnly);

export async function handleCommand(i: Command, deps: BotDeps): Promise<void> {
  try {
    checkAccess(i, deps);
    await i.reply(run(i, deps).slice(0, 2000)); // Discord's limit
  } catch (error) {
    const expected = error instanceof UserError;
    if (!expected) deps.log.error({ err: error, command: i.commandName }, "command failed");
    const content = expected ? error.message : "Something went wrong. The error has been logged.";
    if (!i.replied) await i.reply({ content, flags: MessageFlags.Ephemeral });
  }
}

function checkAccess(i: Command, deps: BotDeps): void {
  const { djRoleId, voiceChannelId } = deps;
  const manager = i.memberPermissions.has(PermissionFlagsBits.ManageGuild);
  if (i.commandName === "flagged" && !manager) throw new UserError("You need Manage Server.");
  if (DJ.has(i.commandName) && !manager && !(djRoleId && i.member.roles.cache.has(djRoleId)))
    throw new UserError("Only DJs can do that. You can use /vote-skip and /add.");
  if (WATCHERS_ONLY.has(i.commandName) && !fromControlChannel(i, deps) && !watching(i, deps)) {
    const where = deps.controlChannelId ? ` or use <#${deps.controlChannelId}>` : "";
    throw new UserError(`Watch on the portal, join <#${voiceChannelId}>${where} first.`);
  }
}

function run(i: Command, deps: BotDeps): string {
  const { store, library, log } = deps;
  const user = i.user.id;
  const text = (name: string) => i.options.getString(name, true).trim();

  switch (i.commandName) {
    case "play": {
      const input = i.options.getString("file");
      if (input === null) {
        store.setPaused(false);
        return "Resumed.";
      }
      const path = pick(library, input);
      if (!store.playNow(path, user)) throw blocked(path);
      return `Playing ${show(path)}`;
    }
    case "pause":
      store.setPaused(true);
      return "Paused.";
    case "resume":
      store.setPaused(false);
      return "Resumed.";
    case "skip":
      return skip(store, current(store));
    case "vote-skip": {
      const now = current(store);
      const voters = store.vote(now.playId, user, fromControlChannel(i, deps));
      if (!voters) throw new UserError("That video just ended.");
      const watchers = audience(store, Date.now(), listenerIds(i.guild, deps));
      const { votes, needed, passed } = tally(voters, watchers, voteRatio(store, deps.settings));
      return passed
        ? `Vote passed. ${skip(store, now, "vote")}`
        : `${votes} of ${needed} votes to skip.`;
    }
    case "queue": {
      const items = store.queue();
      if (items.length === 0) return "The queue is empty. It refills automatically.";
      const pages = Math.ceil(items.length / PAGE);
      const page = Math.min(i.options.getInteger("page") ?? 1, pages);
      const start = (page - 1) * PAGE;
      const lines = items
        .slice(start, start + PAGE)
        .map((q, n) => `${start + n + 1}. ${show(q.path)}${addedBy(q.addedBy)}`);
      return `${lines.join("\n")}\nPage ${page} of ${pages}, ${items.length} videos`;
    }
    case "add": {
      const path = pick(library, text("file"));
      if (!store.enqueue(path, user)) throw blocked(path);
      return `Added ${show(path)}`;
    }
    case "remove": {
      const path = store.remove(Number(text("item")));
      if (path === undefined) throw new UserError("Pick a video from the list. It may have played.");
      return `Removed ${show(path)}`;
    }
    case "shuffle":
      return `Shuffled ${store.shuffle()} videos.`;
    case "now-playing":
      return nowPlaying(store);
    case "report-broken": {
      const now = current(store);
      const reason = i.options.getString("reason") ?? "reported as broken";
      store.flag(now.path, "user", reason, user);
      log.warn({ path: now.path, reason, user }, "video reported as broken");
      return `Reported ${show(now.path)}. ${skip(store, now, "reported")}`;
    }
    case "playlist":
      return playlist(i.options.getSubcommand(), text("name"), i, deps);
    case "flagged": {
      if (i.options.getSubcommand() === "clear") {
        const input = text("file");
        const flag = store.flags().find((f) => fileId(f.path) === input || f.path === input);
        if (!flag) throw new UserError("Pick a video from the list.");
        store.clearFlags(flag.path);
        return `${show(flag.path)} can play again.`;
      }
      const flags = store.flags();
      if (flags.length === 0) return "No broken videos.";
      const lines = flags
        .slice(0, 10)
        .map((f) => `${show(f.path)}: ${escapeMarkdown(f.reason.slice(0, 60))} (${f.count}x)`);
      return `${flags.length} broken videos, newest first:\n${lines.join("\n")}`;
    }
    default:
      throw new UserError("Unknown command.");
  }
}

function playlist(action: string, name: string, i: Command, { store, library }: BotDeps): string {
  const label = `**${escapeMarkdown(name)}**`;
  const missing = new UserError("There is no playlist with that name.");
  if (action === "load") {
    if (name === WHOLE_LIBRARY) {
      store.loadPlaylist(null);
      return "Now playing the whole library, shuffled.";
    }
    const count = store.loadPlaylist(name);
    if (count === undefined) throw missing;
    return `Loaded ${label}: ${count} videos, on repeat after the current one.`;
  }
  if (action === "delete") {
    if (!store.deletePlaylist(name)) throw missing;
    return `Deleted ${label}.`;
  }
  if (!name || name === WHOLE_LIBRARY) throw new UserError("Choose another name.");
  if (action === "save") {
    const count = store.savePlaylist(name);
    if (count === 0) throw new UserError("There is nothing to save.");
    return `Saved ${count} videos as ${label}.`;
  }
  const files = library.search(i.options.getString("match", true));
  if (files.length === 0) throw new UserError("No videos match that text.");
  if (!store.createPlaylist(name, files)) throw new UserError("That name is taken.");
  return `Created ${label} with ${files.length} videos.`;
}

export async function handleAutocomplete(i: AutocompleteInteraction, deps: BotDeps): Promise<void> {
  const { store, library } = deps;
  const { name, value } = i.options.getFocused(true);
  const has = (text: string) => text.toLowerCase().includes(value.toLowerCase());
  const files = (paths: string[]) =>
    paths.slice(0, 25).map((p) => ({ name: short(p), value: fileId(p) }));

  let choices: { name: string; value: string }[] = [];
  if (i.commandName === "remove") {
    choices = store
      .queue()
      .filter((q) => has(q.path))
      .map((q) => ({ name: short(title(q.path)), value: String(q.id) }));
  } else if (i.commandName === "playlist" && name === "name") {
    choices = store
      .playlists()
      .filter((p) => has(p.name))
      .map((p) => ({ name: `${p.name} (${p.size})`, value: p.name }));
    if (i.options.getSubcommand() === "load")
      choices.unshift({ name: "Whole library, shuffled", value: WHOLE_LIBRARY });
  } else if (i.commandName === "flagged") {
    choices = files(store.flags().map((f) => f.path).filter(has));
  } else {
    choices = files(library.search(value));
  }
  await i.respond(choices.slice(0, 25));
}

/** People in the voice channel, leaving out bots. */
export function listenerIds(guild: Guild, { voiceChannelId }: Pick<BotDeps, "voiceChannelId">): string[] {
  return guild.voiceStates.cache
    .filter((v) => v.channelId === voiceChannelId && !v.member?.user.bot)
    .map((v) => v.id);
}

const fromControlChannel = (i: Command, { controlChannelId }: BotDeps) =>
  controlChannelId !== "" && i.channelId === controlChannelId;

/** In the voice channel, or watching on the portal. */
const watching = (i: Command, deps: BotDeps) =>
  audience(deps.store, Date.now(), listenerIds(i.guild, deps)).includes(i.user.id);

function current(store: Store): PlayerState & { path: string } {
  const now = store.player();
  if (now.path === null) throw new UserError("Nothing is playing.");
  return { ...now, path: now.path };
}

function skip(store: Store, { playId }: PlayerState, how: EndReason = "skipped"): string {
  store.advance(playId, how);
  const next = store.player().path;
  return next ? `Next: ${show(next)}` : "Skipped.";
}

function pick(library: Library, input: string): string {
  const found = library.resolve(input);
  if (found.length === 1) return found[0]!;
  throw new UserError(
    found.length === 0
      ? "No video matches that."
      : `${found.length} videos match that. Pick one from the list as you type.`,
  );
}

const addedBy = (user: string | null) =>
  user === null ? "" : user === WEB_USER ? " (web)" : ` (<@${user}>)`;

const blocked = (path: string) =>
  new UserError(`${show(path)} is flagged as broken. The owner can clear it with /flagged clear.`);

function nowPlaying(store: Store): string {
  const { path, position, duration, paused } = store.player();
  const { seenAt, status } = store.streamer();
  const lines = [path ? show(path) : "Nothing is playing."];
  if (path) lines.push(clock(position) + (duration ? ` of ${clock(duration)}` : ""));
  if (paused) lines.push("Paused");
  if (Date.now() - seenAt > 30_000) lines.push("The streamer is offline and will resume from here.");
  else if (status !== "playing" && status !== "paused") lines.push(`Streamer: ${status}`);
  return lines.join("\n");
}

function clock(seconds: number): string {
  const s = Math.floor(seconds);
  const two = (n: number) => String(n).padStart(2, "0");
  return `${Math.floor(s / 3600)}:${two(Math.floor(s / 60) % 60)}:${two(s % 60)}`;
}

/** Keeps the end, where file names differ. Discord allows 100 characters. */
const short = (text: string) => (text.length <= 100 ? text : `...${text.slice(-97)}`);
const show = (path: string) => `**${escapeMarkdown(title(path).slice(0, 80))}**`;
