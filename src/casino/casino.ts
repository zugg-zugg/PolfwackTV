import { randomUUID } from "node:crypto";
import type { Log } from "../core/log.ts";
import { hashSeed, newClientSeed, newServerSeed } from "./fair.ts";
import { drop, MAX_ROWS, MIN_ROWS, payoutTable, RISKS, type Risk } from "./plinkko.ts";
import { type Bet, type CasinoStore, InsufficientFunds } from "./store.ts";

export const DEFAULT_HOUSE_EDGE_BP = 100; // 1 %
export const MAX_HOUSE_EDGE_BP = 1000;
const CLIENT_SEED_MAX = 64;
/** Per player, to stop scripts and double-clicks from flooding the books. */
const BETS_PER_SECOND = 10;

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

  constructor(o: { store: CasinoStore; log: Log; now?: () => number }) {
    this.#store = o.store;
    this.#log = o.log.child({ component: "casino" });
    this.#now = o.now ?? Date.now;
  }

  houseEdgeBp(): number {
    const v = this.#store.setting("houseEdgeBp");
    return typeof v === "number" ? v : DEFAULT_HOUSE_EDGE_BP;
  }

  setHouseEdge(adminId: string, bp: number): void {
    if (!Number.isInteger(bp) || bp < 0 || bp > MAX_HOUSE_EDGE_BP) throw new CasinoError(400, `The house edge must be 0-${MAX_HOUSE_EDGE_BP / 100} %.`);
    const before = this.houseEdgeBp();
    this.#store.setSetting("houseEdgeBp", bp);
    this.#event("settings.house_edge", adminId, { before, after: bp });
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
        const after = d.payout > 0 ? this.#store.move(userId, d.payout, "payout", `plinkko:${requestId}`, t) : before - input.amount;
        const bet = this.#store.addBet({
          userId,
          game: "plinkko",
          amount: input.amount,
          payout: d.payout,
          multiplierBp: d.multiplierBp,
          detail: { rows: input.rows, risk: input.risk, path: d.path, slot: d.slot },
          seedId: seed.id,
          nonce,
          houseEdgeBp: edge,
          balanceAfter: after,
          at: t,
        });
        return { bet, d, before, seed };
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
