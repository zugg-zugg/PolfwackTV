import { randomUUID } from "node:crypto";
import type { Log } from "../core/log.ts";
import { hashSeed, newClientSeed, newServerSeed } from "./fair.ts";
import { drop, MAX_ROWS, MIN_ROWS, payoutTable, RISKS, type Risk } from "./plinkko.ts";
import { type Bet, type CasinoStore, InsufficientFunds, type Player } from "./store.ts";

export const DEFAULT_HOUSE_EDGE_BP = 100; // 1 %
export const MAX_HOUSE_EDGE_BP = 1000;
const CLIENT_SEED_MAX = 64;
/** Per player, to stop scripts and double-clicks from flooding the books. */
const BETS_PER_SECOND = 10;
const DAY_MS = 24 * 3600_000;
/** Seen in the casino this recently = online. */
const ONLINE_MS = 5 * 60_000;
/** One visit per player per this long, so refreshing doesn't count. */
const VISIT_GAP_MS = 30 * 60_000;

/** Settings admins change in the Control Panel, with their defaults. */
export const CASINO_SETTINGS = {
  houseEdgeBp: { default: DEFAULT_HOUSE_EDGE_BP, min: 0, max: MAX_HOUSE_EDGE_BP },
  /** Largest payout one drop may pay. 0 = no limit (off). */
  maxPayout: { default: 0, min: 0, max: 1e12 },
  /** Seasons: credits each player starts the season with. */
  startingCredits: { default: 20_000, min: 0, max: 1e12 },
  /** Daily check-in: credits for everyone, extra for server boosters, and XP. */
  checkinBonus: { default: 1_000, min: 0, max: 1e9 },
  boosterBonus: { default: 1_000, min: 0, max: 1e9 },
  checkinXp: { default: 100, min: 0, max: 1e6 },
} as const;
export type CasinoSetting = keyof typeof CASINO_SETTINGS;

/** VIP levels by XP. XP comes from daily check-ins (boosters earn double). */
export const VIP_LEVELS = [
  { name: "Bronze", xp: 0 },
  { name: "Silver", xp: 1_000 },
  { name: "Gold", xp: 3_000 },
  { name: "Platinum", xp: 7_500 },
] as const;

export function vipLevel(xp: number) {
  let i = 0;
  while (i + 1 < VIP_LEVELS.length && xp >= VIP_LEVELS[i + 1]!.xp) i++;
  const next = VIP_LEVELS[i + 1];
  return { level: VIP_LEVELS[i]!.name, xp, next: next ? { name: next.name, xp: next.xp } : null };
}

/** The UTC day, as 2026-12-12: check-ins reset at midnight UTC. */
const utcDay = (t: number) => new Date(t).toISOString().slice(0, 10);

export interface CasinoPlayer {
  userId: string;
  name: string;
  avatar: string | null;
  nitro: boolean;
  booster: boolean;
}

/**
 * The casino's rules around the games: balances, seeds, limits, and a full
 * record of everything that happens. Every action writes an event to the
 * database (for monitoring tools to collect later, in order, by ID) and a
 * structured log line with the same fields.
 */
export class Casino {
  readonly #store: CasinoStore;
  readonly #log: Log;
  readonly #now: () => number;
  readonly #recent = new Map<string, number[]>();
  readonly #visits = new Map<string, number>();

  constructor(o: { store: CasinoStore; log: Log; now?: () => number }) {
    this.#store = o.store;
    this.#log = o.log.child({ component: "casino" });
    this.#now = o.now ?? Date.now;
  }

  setting(key: CasinoSetting): number {
    const v = this.#store.setting(key);
    return typeof v === "number" ? v : CASINO_SETTINGS[key].default;
  }

  settings(): Record<CasinoSetting, number> {
    return Object.fromEntries(Object.keys(CASINO_SETTINGS).map((k) => [k, this.setting(k as CasinoSetting)])) as Record<CasinoSetting, number>;
  }

  /** Changes a setting. `null` goes back to the default. */
  setSetting(adminId: string, key: CasinoSetting, value: number | null): void {
    const spec = CASINO_SETTINGS[key];
    if (!spec) throw new CasinoError(400, "Unknown setting.");
    const next = value ?? spec.default;
    if (!Number.isSafeInteger(next) || next < spec.min || next > spec.max) throw new CasinoError(400, `${key} must be a whole number from ${spec.min} to ${spec.max}.`);
    const before = this.setting(key);
    this.#store.setSetting(key, next);
    this.#event(`settings.${key}`, adminId, { key, before, after: next });
  }

  houseEdgeBp(): number {
    return this.setting("houseEdgeBp");
  }

  setHouseEdge(adminId: string, bp: number): void {
    if (!Number.isInteger(bp) || bp < 0 || bp > MAX_HOUSE_EDGE_BP) throw new CasinoError(400, `The house edge must be 0-${MAX_HOUSE_EDGE_BP / 100} %.`);
    this.setSetting(adminId, "houseEdgeBp", bp);
  }

  // ---- players ----

  /**
   * Someone opened the casino. New players get the season's starting credits.
   * Name, picture and perks are refreshed from Discord every time.
   */
  enter(p: CasinoPlayer, context: { ip?: string } = {}): void {
    const t = this.#now();
    const isNew = this.#store.tx(() => {
      const isNew = this.#store.upsertPlayer(p, t);
      const start = this.setting("startingCredits");
      if (isNew && start > 0) this.#store.move(p.userId, start, "grant", "season-start", t);
      return isNew;
    });
    if (isNew) this.#event("player.join", p.userId, { name: p.name, startingCredits: this.setting("startingCredits"), nitro: p.nitro, booster: p.booster, ip: context.ip });
    const last = this.#visits.get(p.userId) ?? -Infinity;
    if (t - last > VISIT_GAP_MS) {
      this.#visits.set(p.userId, t);
      const total = this.#store.bump("visits");
      this.#event("site.visit", p.userId, { total, ip: context.ip });
    }
  }

  /** What the lobby shows the player. */
  lobby(userId: string) {
    const t = this.#now();
    const p = this.#store.player(userId);
    const today = utcDay(t);
    const stats = this.#store.dayStats(userId, t - DAY_MS);
    const online = this.#store.online(t - ONLINE_MS);
    const top = this.#store.topWins(t - DAY_MS, 5);
    return {
      me: p && {
        name: p.name,
        avatar: p.avatar,
        nitro: p.nitro,
        booster: p.booster,
        balance: this.#store.balance(userId),
        vip: vipLevel(p.xp),
        streak: p.streak,
        checkedInToday: p.checkinDay === today,
        checkin: { bonus: this.setting("checkinBonus"), boosterBonus: this.setting("boosterBonus"), xp: this.setting("checkinXp") },
        dropsToday: stats.drops,
        bestTodayBp: stats.bestBp,
      },
      topWins: top,
      online: { count: online.length, names: online.slice(0, 5).map((o) => o.name) },
      visits: this.#store.counter("visits"),
    };
  }

  /** Once per UTC day: the bonus, plus the booster bonus for server boosters, and XP. */
  checkIn(userId: string): { bonus: number; xp: number; streak: number; balance: number } {
    const t = this.#now();
    const today = utcDay(t);
    const yesterday = utcDay(t - DAY_MS);
    const result = this.#store.tx(() => {
      const p = this.#store.player(userId);
      if (!p) throw new CasinoError(404, "Open the casino first.");
      if (p.checkinDay === today) throw new CasinoError(409, "You've already checked in today. Come back tomorrow!");
      const streak = p.checkinDay === yesterday ? p.streak + 1 : 1;
      const bonus = this.setting("checkinBonus") + (p.booster ? this.setting("boosterBonus") : 0);
      const xp = this.setting("checkinXp") * (p.booster ? 2 : 1);
      this.#store.checkIn(userId, today, streak, xp);
      const balance = bonus > 0 ? this.#store.move(userId, bonus, "grant", `checkin:${today}`, t) : this.#store.balance(userId);
      return { bonus, xp, streak, balance, booster: p.booster };
    });
    this.#event("player.checkin", userId, result);
    return result;
  }

  /** A player's bets, newest first, each with its seeds: the server seed only once it's revealed. */
  bets(userId: string, limit: number, before?: number) {
    const seeds = new Map<number, { serverHash: string; clientSeed: string; serverSeed: string | null }>();
    return this.#store.bets(userId, limit, before).map((b) => {
      let seed = seeds.get(b.seedId);
      if (!seed) {
        const s = this.#store.seed(b.seedId)!;
        seed = { serverHash: s.serverHash, clientSeed: s.clientSeed, serverSeed: s.revealedAt === null ? null : s.serverSeed };
        seeds.set(b.seedId, seed);
      }
      return { ...b, ...seed };
    });
  }

  /** Every player and balance, for the Control Panel. */
  players(): (Player & { balance: number; vip: string })[] {
    return this.#store.players().map((p) => ({ ...p, vip: vipLevel(p.xp).level }));
  }

  /** Wagered, paid and the real edge, for the Control Panel. */
  takings(sinceMs: number) {
    return this.#store.takings(this.#now() - sinceMs).map((r) => ({ ...r, edge: r.wagered ? 1 - r.paid / r.wagered : 0 }));
  }

  events(afterId: number, limit: number) {
    return this.#store.events(afterId, limit);
  }

  books() {
    return this.#store.books();
  }

  /** Test credits, from an admin, until the January cutover to the real economy. */
  grant(adminId: string, userId: string, amount: number, reason: string): number {
    if (!Number.isSafeInteger(amount) || amount === 0) throw new CasinoError(400, "Give a whole number of credits.");
    const t = this.#now();
    try {
      const balance = this.#store.tx(() => this.#store.move(userId, amount, amount > 0 ? "grant" : "adjust", `admin:${adminId}`, t));
      this.#event("wallet.grant", userId, { adminId, amount, reason, balance });
      return balance;
    } catch (error) {
      if (error instanceof InsufficientFunds) throw new CasinoError(409, "That would take them below zero.");
      throw error;
    }
  }

  balance(userId: string): number {
    return this.#store.balance(userId);
  }

  /** The player's current seeds. The server seed is shown only as its hash until rotated. */
  seeds(userId: string) {
    const s = this.#activeSeed(userId);
    return { serverHash: s.serverHash, clientSeed: s.clientSeed, nonce: s.nonce };
  }

  /** Reveals the old server seed, so its bets can be checked, and starts a new one. */
  rotateSeed(userId: string, clientSeed?: string) {
    const next = clientSeed?.trim() || newClientSeed();
    if (next.length > CLIENT_SEED_MAX || !/^[\x21-\x7e]+$/.test(next)) {
      throw new CasinoError(400, `Client seeds are 1-${CLIENT_SEED_MAX} letters, digits or symbols, without spaces.`);
    }
    const t = this.#now();
    const { old, fresh } = this.#store.tx(() => {
      const old = this.#store.activeSeed(userId);
      if (old) this.#store.revealSeed(old.id, t);
      const server = newServerSeed();
      return { old, fresh: this.#store.addSeed(userId, server, hashSeed(server), next, t) };
    });
    this.#event("seed.rotate", userId, {
      revealed: old ? { seedId: old.id, serverSeed: old.serverSeed, serverHash: old.serverHash, clientSeed: old.clientSeed, bets: old.nonce } : null,
      next: { seedId: fresh.id, serverHash: fresh.serverHash, clientSeed: fresh.clientSeed },
    });
    return {
      revealed: old ? { serverSeed: old.serverSeed, serverHash: old.serverHash, clientSeed: old.clientSeed, bets: old.nonce } : null,
      serverHash: fresh.serverHash,
      clientSeed: fresh.clientSeed,
      nonce: 0,
    };
  }

  /** One Plinkko drop. Takes the bet and pays out in one transaction. */
  playPlinkko(userId: string, input: { amount: number; rows: number; risk: Risk }, context: { requestId?: string; ip?: string } = {}): Bet & { path: number[]; slot: number } {
    const requestId = context.requestId ?? randomUUID();
    const t = this.#now();
    const reject = (status: number, message: string, reason: string): never => {
      this.#event("bet.rejected", userId, { game: "plinkko", requestId, reason, ...input, ip: context.ip });
      throw new CasinoError(status, message);
    };
    if (!Number.isSafeInteger(input.amount) || input.amount < 1) reject(400, "Bet a whole number of credits, 1 or more.", "amount");
    if (!Number.isInteger(input.rows) || input.rows < MIN_ROWS || input.rows > MAX_ROWS) reject(400, `Pick ${MIN_ROWS}-${MAX_ROWS} rows.`, "rows");
    if (!RISKS.includes(input.risk)) reject(400, "Pick low, medium or high risk.", "risk");
    if (this.#tooFast(userId, t)) reject(429, "Slow down: too many drops at once.", "rate");

    const edge = this.houseEdgeBp();
    this.#activeSeed(userId);
    try {
      const result = this.#store.tx(() => {
        const seed = this.#store.activeSeed(userId)!;
        const before = this.#store.balance(userId);
        this.#store.move(userId, -input.amount, "bet", `plinkko:${requestId}`, t);
        const nonce = this.#store.takeNonce(seed.id);
        const d = drop({ serverSeed: seed.serverSeed, clientSeed: seed.clientSeed, nonce }, input, edge);
        const cap = this.setting("maxPayout");
        const capped = cap > 0 && d.payout > cap;
        if (capped) d.payout = cap;
        const after = d.payout > 0 ? this.#store.move(userId, d.payout, "payout", `plinkko:${requestId}`, t) : before - input.amount;
        const bet = this.#store.addBet({
          userId,
          game: "plinkko",
          amount: input.amount,
          payout: d.payout,
          multiplierBp: d.multiplierBp,
          detail: { rows: input.rows, risk: input.risk, path: d.path, slot: d.slot, ...(capped ? { cappedAt: cap } : {}) },
          seedId: seed.id,
          nonce,
          houseEdgeBp: edge,
          balanceAfter: after,
          at: t,
        });
        return { bet, d, before, seed, capped };
      });
      this.#event("bet.settled", userId, {
        game: "plinkko",
        requestId,
        betId: result.bet.id,
        amount: input.amount,
        rows: input.rows,
        risk: input.risk,
        path: result.d.path.join(""),
        slot: result.d.slot,
        multiplierBp: result.d.multiplierBp,
        payout: result.d.payout,
        net: result.d.payout - input.amount,
        balanceBefore: result.before,
        balanceAfter: result.bet.balanceAfter,
        seedId: result.seed.id,
        serverHash: result.seed.serverHash,
        clientSeed: result.seed.clientSeed,
        nonce: result.bet.nonce,
        houseEdgeBp: edge,
        capped: result.capped,
        ip: context.ip,
      });
      return { ...result.bet, path: result.d.path, slot: result.d.slot };
    } catch (error) {
      if (error instanceof InsufficientFunds) return reject(409, "Not enough credits.", "funds");
      this.#event("bet.error", userId, { game: "plinkko", requestId, error: (error as Error).message, ...input });
      throw error;
    }
  }

  /** The tables players see, for the current house edge. */
  plinkkoTables() {
    const edge = this.houseEdgeBp();
    const tables: Record<string, Record<number, number[]>> = {};
    for (const risk of RISKS) {
      tables[risk] = {};
      for (let rows = MIN_ROWS; rows <= MAX_ROWS; rows++) tables[risk][rows] = payoutTable(rows, risk, edge);
    }
    return { houseEdgeBp: edge, tables };
  }

  #activeSeed(userId: string) {
    const s = this.#store.activeSeed(userId);
    if (s) return s;
    this.rotateSeed(userId);
    return this.#store.activeSeed(userId)!;
  }

  #tooFast(userId: string, t: number): boolean {
    const recent = (this.#recent.get(userId) ?? []).filter((at) => t - at < 1000);
    if (recent.length >= BETS_PER_SECOND) return true;
    recent.push(t);
    this.#recent.set(userId, recent);
    if (this.#recent.size > 10_000) this.#recent.clear();
    return false;
  }

  /** Every event goes to the database and to the log, with the same fields. */
  #event(type: string, userId: string | null, data: Record<string, unknown>): void {
    const at = this.#now();
    const id = this.#store.addEvent(at, type, userId, data);
    this.#log.info({ event: type, eventId: id, user: userId, ...data }, `casino: ${type}`);
  }
}

export class CasinoError extends Error {
  readonly status: number;
  constructor(status: number, message: string) {
    super(message);
    this.status = status;
  }
}
