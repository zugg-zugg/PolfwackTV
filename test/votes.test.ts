import assert from "node:assert/strict";
import { test } from "node:test";
import { tally } from "../src/core/votes.ts";
import { memoryStore } from "./helpers.ts";

test("the threshold is a share of listeners, rounded up", () => {
  assert.deepEqual(tally(["a"], ["a", "b", "c"], 0.5), { votes: 1, needed: 2, passed: false });
  assert.equal(tally(["a", "b"], ["a", "b", "c"], 0.5).passed, true);
  assert.equal(tally(["a", "b"], ["a", "b", "c"], 1).passed, false);
  assert.equal(tally(["a"], ["a"], 0.5).passed, true);
});

test("votes from people who left do not count", () => {
  assert.deepEqual(tally(["gone", "a"], ["a", "b", "c", "d"], 0.5), {
    votes: 1,
    needed: 2,
    passed: false,
  });
  assert.equal(tally(["gone"], [], 0.5).passed, false);
});

test("one vote each, and a new video starts from zero", () => {
  const s = memoryStore("a", "b");
  s.advance(s.player().playId);
  const { playId } = s.player();
  s.vote(playId, "x");
  assert.deepEqual(s.vote(playId, "x"), ["x"]);
  assert.deepEqual(s.vote(playId, "y")!.sort(), ["x", "y"]);
  s.advance(playId);
  assert.equal(s.vote(playId, "z"), undefined, "vote for the previous video");
  assert.deepEqual(s.vote(s.player().playId, "z"), ["z"]);
});
