import assert from "node:assert/strict";
import { test } from "node:test";
import { Collection } from "discord.js";
import { type BotDeps, definitions, handleAutocomplete, handleCommand } from "../src/bot/commands.ts";
import { parseSettings } from "../src/core/config.ts";
import { fileId, Library } from "../src/core/library.ts";
import { log, memoryStore, paths } from "./helpers.ts";

const VOICE = "voice";
const CONTROL = "control";

function setup(...queue: string[]) {
  const store = memoryStore(...queue);
  store.advance(store.player().playId);
  store.reportStreamer("playing", "streamer");
  const library = new Library("/media");
  library.files = ["Show/a.mkv", "Show/b.mkv", "film.mkv"];
  const settings = parseSettings("{}");
  const deps: BotDeps = {
    store,
    library,
    settings,
    log,
    voiceChannelId: VOICE,
    controlChannelId: CONTROL,
    djRoleId: "dj",
  };

  const inChannel = ["u1", "u2", "u3", "somebot"];
  const voiceStates = new Collection(
    inChannel.map((id) => [id, { id, channelId: VOICE, member: { user: { bot: id === "somebot" } } }]),
  );

  async function run(
    commandName: string,
    options: Record<string, string> = {},
    { user = "u1", dj = false, manager = false, sub = "", textChannel = "general" } = {},
  ) {
    let reply = "";
    const interaction = {
      commandName,
      user: { id: user },
      channelId: textChannel,
      member: { roles: { cache: new Set(dj ? ["dj"] : []) } },
      memberPermissions: { has: () => manager },
      guild: { voiceStates: { cache: voiceStates } },
      options: {
        getString: (name: string) => options[name] ?? null,
        getInteger: () => null,
        getSubcommand: () => sub,
      },
      replied: false,
      reply: async (r: string | { content: string }) => {
        reply = typeof r === "string" ? r : r.content;
      },
    };
    await handleCommand(interaction as never, deps);
    return reply;
  }
  return { store, deps, run };
}

test("every required command exists", () => {
  const names = definitions.map((d) => d.name);
  const required =
    "play pause resume skip vote-skip queue add remove playlist shuffle now-playing report-broken";
  for (const name of required.split(" ")) assert.ok(names.includes(name), name);
  const playlist = definitions.find((d) => d.name === "playlist")!;
  assert.deepEqual(playlist.options!.map((o) => o.name), ["create", "save", "load", "delete"]);
});

test("vote-skip needs half the people, not counting bots", async () => {
  const { store, run } = setup("a", "b");
  assert.match(await run("vote-skip", {}, { user: "u1" }), /1 of 2/);
  assert.match(await run("vote-skip", {}, { user: "u1" }), /1 of 2/);
  assert.match(await run("vote-skip", {}, { user: "u2" }), /Vote passed/);
  assert.equal(store.player().path, "b");
});

test("only DJs and managers can skip", async () => {
  const { store, run } = setup("a", "b", "c");
  assert.match(await run("skip"), /Only DJs/);
  assert.equal(store.player().path, "a");
  await run("skip", {}, { dj: true });
  assert.equal(store.player().path, "b");
  await run("skip", {}, { manager: true });
  assert.equal(store.player().path, "c");
});

test("report-broken flags the video and skips it, for listeners only", async () => {
  const { store, run } = setup("a", "b");
  assert.match(await run("report-broken", {}, { user: "outsider" }), /Watch on the portal, join <#voice> or use <#control> first/);
  assert.equal(store.player().path, "a");
  await run("report-broken", { reason: "no sound" });
  assert.equal(store.player().path, "b");
  const [flag] = store.flags();
  assert.deepEqual([flag!.path, flag!.reason, flag!.reportedBy], ["a", "no sound", "u1"]);

  assert.match(await run("flagged", {}, { sub: "list" }), /Manage Server/);
  assert.match(await run("flagged", {}, { sub: "list", manager: true }), /no sound/);
  await run("flagged", { file: fileId("a") }, { sub: "clear", manager: true });
  assert.equal(store.flags().length, 0);
});

test("add, play, remove, pause and resume", async () => {
  const { store, run } = setup("a");
  assert.match(await run("add", { file: "show" }), /2 videos match/);
  assert.match(await run("add", { file: "nothing like this" }), /No video matches/);
  await run("add", { file: fileId("film.mkv") });
  assert.deepEqual(paths(store), ["film.mkv"]);
  await run("remove", { item: String(store.queue()[0]!.id) }, { dj: true });
  assert.deepEqual(paths(store), []);
  await run("pause", {}, { dj: true });
  assert.equal(store.player().paused, true);
  await run("play", {}, { dj: true });
  assert.equal(store.player().paused, false);
  await run("play", { file: "film" }, { dj: true });
  assert.equal(store.player().path, "film.mkv");
  assert.match(await run("now-playing"), /film/);
});

test("playlists from slash commands", async () => {
  const { store, run } = setup("a");
  const dj = (sub: string) => ({ dj: true, sub });
  await run("playlist", { name: "Show", match: "show/" }, dj("create"));
  assert.deepEqual(store.playlistItems("Show"), ["Show/a.mkv", "Show/b.mkv"]);
  assert.match(await run("playlist", { name: "show", match: "film" }, dj("create")), /taken/);
  await run("playlist", { name: "Show" }, dj("load"));
  assert.deepEqual(paths(store), ["Show/a.mkv", "Show/b.mkv"]);
  await run("playlist", { name: "*" }, dj("load"));
  assert.equal(store.player().playlist, null);
  assert.match(await run("playlist", { name: "nope" }, dj("delete")), /no playlist/);
});

test("autocomplete stays within Discord's limits", async () => {
  const { deps } = setup("a");
  deps.library.files = Array.from({ length: 40 }, (_, n) => `${"long/".repeat(40)}${n}.mkv`);
  let choices: { name: string; value: string }[] = [];
  await handleAutocomplete(
    {
      commandName: "add",
      options: { getFocused: () => ({ name: "file", value: "long" }) },
      respond: async (c: typeof choices) => void (choices = c),
    } as never,
    deps,
  );
  assert.equal(choices.length, 25);
  assert.ok(choices.every((c) => c.name.length <= 100 && c.value.length <= 100));
  assert.equal(deps.library.resolve(choices[3]!.value)[0], deps.library.files[3]);
});

test("portal viewers and the control channel can vote", async () => {
  const { store, run } = setup("a", "b");
  const now = Date.now();
  for (const id of ["p1", "p2", "p3"]) {
    store.createPortalSession(id, { userId: id, name: id, avatar: null, refreshToken: "t", createdAt: now, checkedAt: now });
    store.watching(id, now);
  }
  // 3 in voice + 3 on the portal = 6 watching, so 3 votes are needed.
  assert.match(await run("vote-skip", {}, { user: "p1" }), /1 of 3/);
  assert.match(await run("vote-skip", {}, { user: "outsider" }), /Watch on the portal/);
  // From the control channel, an outsider counts and raises the bar to 4 of 7.
  assert.match(await run("vote-skip", {}, { user: "outsider", textChannel: CONTROL }), /2 of 4/);
  assert.match(await run("vote-skip", {}, { user: "u1" }), /3 of 4/);
  assert.match(await run("vote-skip", {}, { user: "p2" }), /Vote passed/);
  assert.equal(store.player().path, "b");
});
