import assert from "node:assert/strict";
import { test } from "node:test";
import { audience, tally } from "../src/core/votes.ts";
import { memoryStore } from "./helpers.ts";

const v = (id: string, anywhere = false) => ({ id, anywhere });

test("the threshold is a share of the audience, rounded up", () => {
  assert.deepEqual(tally([v("a")], ["a", "b", "c"], 0.5), { votes: 1, needed: 2, passed: false });
  assert.equal(tally([v("a"), v("b")], ["a", "b", "c"], 0.5).passed, true);
  assert.equal(tally([v("a"), v("b")], ["a", "b", "c"], 1).passed, false);
  assert.equal(tally([v("a")], ["a"], 0.5).passed, true);
});

test("votes from people who stopped watching do not count", () => {
  assert.deepEqual(tally([v("gone"), v("a")], ["a", "b", "c", "d"], 0.5), {
    votes: 1,
    needed: 2,
    passed: false,
  });
  assert.equal(tally([v("gone")], [], 0.5).passed, false);
});

test("control-channel votes count, and add to the votes needed", () => {
  assert.deepEqual(tally([v("x", true)], ["a", "b", "c", "d", "e"], 0.5), {
    votes: 1,
    needed: 3,
    passed: false,
  });
  assert.equal(tally([v("x", true)], [], 0.5).passed, true, "nobody else is watching");
  assert.equal(tally([v("a", true)], ["a", "b"], 0.5).passed, true, "a viewer voting from the channel counts once");
});

test("the audience is voice plus portal viewers, each person once", () => {
  const s = memoryStore("a.mkv");
  const now = Date.now();
  s.reportBot(["alice", "bob"]);
  s.createPortalSession("h1", { userId: "bob", name: "Bob", avatar: null, refreshToken: "t", createdAt: now, checkedAt: now });
  s.createPortalSession("h2", { userId: "carol", name: "Carol", avatar: null, refreshToken: "t", createdAt: now, checkedAt: now });
  s.createPortalSession("h3", { userId: "dave", name: "Dave", avatar: null, refreshToken: "t", createdAt: now, checkedAt: now });
  s.watching("h1", now);
  s.watching("h2", now);
  assert.deepEqual(audience(s, now).sort(), ["alice", "bob", "carol"], "dave has the page open but isn't playing");
  assert.deepEqual(audience(s, now + 61_000).sort(), ["alice", "bob"], "portal viewers stopped reporting");
  assert.deepEqual(audience(s, now + 91_000), [], "the voice list is out of date too");
  assert.deepEqual(audience(s, now, ["zed"]).sort(), ["bob", "carol", "zed"], "the bot's live list wins");
});

test("one vote each, and a new video starts from zero", () => {
  const s = memoryStore("a", "b");
  s.advance(s.player().playId);
  const { playId } = s.player();
  s.vote(playId, "x");
  assert.deepEqual(s.vote(playId, "x"), [v("x")]);
  assert.deepEqual(s.vote(playId, "x", true), [v("x", true)], "voting again from the channel upgrades it");
  assert.deepEqual(s.vote(playId, "x"), [v("x", true)], "and never downgrades it");
  assert.deepEqual(s.vote(playId, "y")!.map((x) => x.id).sort(), ["x", "y"]);
  s.advance(playId);
  assert.equal(s.vote(playId, "z"), undefined, "vote for the previous video");
  assert.deepEqual(s.vote(s.player().playId, "z"), [v("z")]);
});
