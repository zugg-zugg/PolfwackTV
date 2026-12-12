import assert from "node:assert/strict";
import { test } from "node:test";
import { Casino, CasinoError } from "../src/casino/casino.ts";
import { floats, hashSeed } from "../src/casino/fair.ts";
import { BP, drop, expectedReturn, MAX_ROWS, MIN_ROWS, payoutTable, RISKS, slotOdds } from "../src/casino/plinkko.ts";
import { CasinoStore } from "../src/casino/store.ts";
import { log } from "./helpers.ts";

const ADMIN = "admin";

function casino(now = { t: 1_000_000 }) {
  const store = new CasinoStore(":memory:");
  return { store, now, casino: new Casino({ store, log, now: () => now.t }) };
}

test("every table returns 1 - house edge (never more), and is symmetric with the edges paying most", () => {
  for (const edge of [0, 100, 250, 500]) {
    for (const risk of RISKS) {
      for (let rows = MIN_ROWS; rows <= MAX_ROWS; rows++) {
        const t = payoutTable(rows, risk, edge);
        assert.equal(t.length, rows + 1);
        const target = 1 - edge / BP;
        const rtp = expectedReturn(t);
        assert.ok(rtp <= target + 1e-12 && rtp > target - 5e-5, `${risk} ${rows} rows at ${edge} bp: ${rtp}`);
        assert.deepEqual(t, [...t].reverse(), "symmetric");
        assert.ok(t.every((m) => Number.isInteger(m) && m >= 0));
        assert.equal(Math.max(...t), t[0], "the edge pays most");
      }
    }
  }
});

test("higher risk means a bigger top prize", () => {
  for (let rows = MIN_ROWS; rows <= MAX_ROWS; rows++) {
    const [low, medium, high] = RISKS.map((r) => payoutTable(rows, r, 100)[0]!);
    assert.ok(low! < medium! && medium! < high!, `${rows} rows`);
  }
});

test("the randomness is fixed by the seeds, in range, and anyone can repeat it", () => {
  const a = floats("server", "client", 7, 40);
  assert.deepEqual(a, floats("server", "client", 7, 40));
  assert.notDeepEqual(a, floats("server", "client", 8, 40));
  assert.ok(a.every((f) => f >= 0 && f < 1));
  assert.equal(hashSeed("abc"), "ba7816bf8f01cfea414140de5dae2223b00361a396177a9cb410ff61f20015ad");
  const d = drop({ serverSeed: "server", clientSeed: "client", nonce: 7 }, { amount: 100, rows: 16, risk: "high" }, 100);
  assert.equal(d.path.length, 16);
  assert.equal(d.slot, d.path.filter((x) => x === 1).length);
});

test("a million simulated drops land where the odds say and return about 99 %", () => {
  const rows = 12;
  const n = 1_000_000;
  const counts = new Array(rows + 1).fill(0);
  let paid = 0;
  for (let nonce = 0; nonce < n; nonce++) {
    const d = drop({ serverSeed: "sim-seed", clientSeed: "sim", nonce }, { amount: 1000, rows, risk: "low" }, 100);
    counts[d.slot]++;
    paid += d.payout;
  }
  const odds = slotOdds(rows);
  // Chi-squared against the binomial; 12 degrees of freedom, 99.9 % critical value 32.9.
  const chi = counts.reduce((s, c, k) => s + (c - n * odds[k]!) ** 2 / (n * odds[k]!), 0);
  assert.ok(chi < 32.9, `chi-squared ${chi}`);
  const rtp = paid / (n * 1000);
  assert.ok(Math.abs(rtp - 0.99) < 0.005, `return ${rtp}`);
});

test("the books always balance: balance = grants - bets + payouts, and nothing goes below zero", () => {
  const { casino: c, store, now } = casino();
  const players = ["p1", "p2", "p3"];
  let settled = 0;
  for (const p of players) c.grant(ADMIN, p, 100_000, "test credits");
  let wagered = 0;
  let paid = 0;
  for (let i = 0; i < 3000; i++) {
    const p = players[i % 3]!;
    const amount = 1 + (i % 50);
    now.t += 50;
    try {
      const bet = c.playPlinkko(p, { amount, rows: MIN_ROWS + (i % 9), risk: RISKS[i % 3]! });
      wagered += bet.amount;
      paid += bet.payout;
      settled++;
    } catch (error) {
      assert.ok(error instanceof CasinoError);
    }
  }
  assert.ok(settled > 2900, `${settled} settled`);
  const books = store.books();
  assert.deepEqual(books.mismatched, []);
  assert.equal(books.balances, books.ledger);
  assert.equal(books.byKind.grant, 300_000);
  assert.equal(books.byKind.bet, -wagered);
  assert.equal(books.byKind.payout ?? 0, paid);
  assert.equal(books.balances, 300_000 - wagered + paid);
  const takings = store.takings(0)[0]!;
  assert.deepEqual([takings.wagered, takings.paid], [wagered, paid]);
});

test("a bet bigger than the balance is refused and changes nothing", () => {
  const { casino: c, store } = casino();
  c.grant(ADMIN, "p", 50, "test");
  const before = c.seeds("p").nonce;
  assert.throws(() => c.playPlinkko("p", { amount: 51, rows: 8, risk: "low" }), (e: CasinoError) => e.status === 409);
  assert.equal(c.balance("p"), 50);
  assert.equal(c.seeds("p").nonce, before, "the nonce isn't used up");
  assert.equal(store.events(0, 100).at(-1)!.type, "bet.rejected");
  for (const bad of [{ amount: 0, rows: 8 }, { amount: 1.5, rows: 8 }, { amount: 1, rows: 7 }, { amount: 1, rows: 17 }]) {
    assert.throws(() => c.playPlinkko("p", { ...bad, risk: "low" }), (e: CasinoError) => e.status === 400);
  }
  assert.throws(() => c.grant(ADMIN, "p", -51, "too much"), (e: CasinoError) => e.status === 409);
});

test("more than 10 drops a second are refused", () => {
  const { casino: c, now } = casino();
  c.grant(ADMIN, "p", 1000, "test");
  for (let i = 0; i < 10; i++) c.playPlinkko("p", { amount: 1, rows: 8, risk: "low" });
  assert.throws(() => c.playPlinkko("p", { amount: 1, rows: 8, risk: "low" }), (e: CasinoError) => e.status === 429);
  now.t += 1001;
  c.playPlinkko("p", { amount: 1, rows: 8, risk: "low" });
});

test("rotating the seed reveals it, and every bet made with it can be checked", () => {
  const { casino: c, store, now } = casino();
  c.grant(ADMIN, "p", 10_000, "test");
  const shown = c.seeds("p");
  c.rotateSeed("p", "my-lucky-seed");
  const mine = c.seeds("p");
  assert.equal(mine.clientSeed, "my-lucky-seed");
  for (let i = 0; i < 20; i++) {
    now.t += 200;
    c.playPlinkko("p", { amount: 10, rows: 16, risk: "medium" });
  }
  const { revealed } = c.rotateSeed("p");
  assert.notEqual(shown.serverHash, mine.serverHash);
  assert.equal(hashSeed(revealed!.serverSeed), mine.serverHash, "the revealed seed matches the hash shown before");
  for (const bet of store.bets("p", 100)) {
    const d = drop({ serverSeed: revealed!.serverSeed, clientSeed: revealed!.clientSeed, nonce: bet.nonce }, { amount: bet.amount, rows: 16, risk: "medium" }, bet.houseEdgeBp);
    assert.deepEqual([d.payout, d.multiplierBp, d.path], [bet.payout, bet.multiplierBp, (bet.detail as { path: number[] }).path]);
  }
  assert.throws(() => c.rotateSeed("p", "has spaces"), (e: CasinoError) => e.status === 400);
});

test("every action is recorded as an ordered event with the full detail", () => {
  const { casino: c, store } = casino();
  c.grant(ADMIN, "p", 1000, "welcome");
  c.setHouseEdge(ADMIN, 150);
  const bet = c.playPlinkko("p", { amount: 100, rows: 10, risk: "high" }, { requestId: "req-1", ip: "203.0.113.9" });
  const events = store.events(0, 100);
  assert.deepEqual(events.map((e) => e.type), ["wallet.grant", "settings.houseEdgeBp", "seed.rotate", "bet.settled"]);
  const settled = events.find((e) => e.type === "bet.settled")!;
  assert.equal(settled.data.requestId, "req-1");
  assert.equal(settled.data.betId, bet.id);
  assert.equal(settled.data.houseEdgeBp, 150);
  assert.equal(settled.data.balanceAfter, 1000 - 100 + bet.payout);
  assert.equal(settled.data.ip, "203.0.113.9");
  for (const key of ["path", "slot", "multiplierBp", "payout", "net", "balanceBefore", "serverHash", "clientSeed", "nonce", "seedId"]) {
    assert.ok(key in settled.data, key);
  }
  // A collector pages through by ID and never misses or repeats one.
  const firstTwo = store.events(0, 2);
  const rest = store.events(firstTwo.at(-1)!.id, 100);
  assert.deepEqual([...firstTwo, ...rest].map((e) => e.id), events.map((e) => e.id));
  assert.throws(() => c.setHouseEdge(ADMIN, 5000), (e: CasinoError) => e.status === 400);
});

const player = (id: string, extra: Partial<{ booster: boolean; nitro: boolean }> = {}) => ({
  userId: id, name: `Player ${id}`, avatar: null, nitro: false, booster: false, ...extra,
});

test("new players start the season with the starting credits, once", () => {
  const { casino: c, store } = casino();
  c.setSetting(ADMIN, "startingCredits", 5000);
  c.enter(player("p"));
  c.enter(player("p"));
  assert.equal(c.balance("p"), 5000);
  c.setSetting(ADMIN, "startingCredits", null);
  c.enter(player("q"));
  assert.equal(c.balance("q"), 20_000, "the default is 20,000");
  assert.deepEqual(store.books().mismatched, []);
  assert.throws(() => c.setSetting(ADMIN, "startingCredits", -1), (e: CasinoError) => e.status === 400);
});

test("the daily check-in pays once a day, boosters get the extra bonus and double XP, streaks count", () => {
  const day = 24 * 3600_000;
  const { casino: c, now } = casino({ t: Date.UTC(2026, 11, 12, 10) });
  c.setSetting(ADMIN, "startingCredits", 0);
  c.enter(player("p"));
  c.enter(player("b", { booster: true }));
  assert.deepEqual(c.checkIn("p"), { bonus: 1000, xp: 100, streak: 1, balance: 1000, booster: false });
  assert.throws(() => c.checkIn("p"), (e: CasinoError) => e.status === 409);
  assert.equal(c.checkIn("b").bonus, 2000);
  now.t += day;
  assert.equal(c.checkIn("p").streak, 2);
  now.t += 2 * day;
  assert.equal(c.checkIn("p").streak, 1, "a missed day restarts the streak");
  const me = c.lobby("b").me!;
  assert.equal(me.vip.xp, 200);
  assert.equal(me.vip.level, "Bronze");
  assert.equal(me.checkedInToday, false, "b last checked in three days ago");
  assert.equal(c.lobby("p").me!.checkedInToday, true);
});

test("the max payout caps a drop when set, and is off by default", () => {
  const { casino: c, store, now } = casino();
  c.grant(ADMIN, "p", 1_000_000, "test");
  c.setSetting(ADMIN, "maxPayout", 150);
  let capped = 0;
  for (let i = 0; i < 300; i++) {
    now.t += 200;
    const bet = c.playPlinkko("p", { amount: 100, rows: 8, risk: "high" });
    assert.ok(bet.payout <= 150);
    if ((bet.detail as { cappedAt?: number }).cappedAt) capped++;
  }
  assert.ok(capped > 0, "some drops hit the cap");
  assert.deepEqual(store.books().mismatched, []);
  assert.equal(c.settings().maxPayout, 150);
  c.setSetting(ADMIN, "maxPayout", null);
  assert.equal(c.settings().maxPayout, 0);
});

test("visits count once per player per half hour, and the lobby lists winners and who's online", () => {
  const { casino: c, now } = casino();
  c.enter(player("p"));
  c.enter(player("p"));
  c.enter(player("q"));
  assert.equal(c.lobby("p").visits, 2);
  now.t += 31 * 60_000;
  c.enter(player("p"));
  const l = c.lobby("p");
  assert.equal(l.visits, 3);
  assert.equal(l.online.count, 1, "q hasn't been seen for 31 minutes");
});
