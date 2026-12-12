import Database from "better-sqlite3";

/**
 * Polfwack Casino's own database, kept apart from the streamer's and from the
 * Discord casino bot's economy until the January cutover. Balances are whole
 * credits. Every change to a balance is a ledger row, so the books can always
 * be checked: balance = sum of the user's ledger deltas.
 */

const MIGRATIONS = [
  `
CREATE TABLE wallets (user_id TEXT PRIMARY KEY, balance INTEGER NOT NULL CHECK (balance >= 0), updated_at INTEGER NOT NULL);
CREATE TABLE ledger (
  id INTEGER PRIMARY KEY,
  user_id TEXT NOT NULL,
  delta INTEGER NOT NULL,
  balance_after INTEGER NOT NULL,
  kind TEXT NOT NULL,
  ref TEXT,
  at INTEGER NOT NULL
);
CREATE INDEX ledger_user ON ledger (user_id, id);
CREATE TABLE seeds (
  id INTEGER PRIMARY KEY,
  user_id TEXT NOT NULL,
  server_seed TEXT NOT NULL,
  server_hash TEXT NOT NULL,
  client_seed TEXT NOT NULL,
  nonce INTEGER NOT NULL DEFAULT 0,
  created_at INTEGER NOT NULL,
  revealed_at INTEGER
);
CREATE UNIQUE INDEX seeds_active ON seeds (user_id) WHERE revealed_at IS NULL;
CREATE TABLE bets (
  id INTEGER PRIMARY KEY,
  user_id TEXT NOT NULL,
  game TEXT NOT NULL,
  amount INTEGER NOT NULL,
  payout INTEGER NOT NULL,
  multiplier_bp INTEGER NOT NULL,
  detail TEXT NOT NULL,
  seed_id INTEGER NOT NULL REFERENCES seeds (id),
  nonce INTEGER NOT NULL,
  house_edge_bp INTEGER NOT NULL,
  balance_after INTEGER NOT NULL,
  at INTEGER NOT NULL
);
CREATE INDEX bets_user ON bets (user_id, id);
CREATE TABLE events (
  id INTEGER PRIMARY KEY,
  at INTEGER NOT NULL,
  type TEXT NOT NULL,
  user_id TEXT,
  data TEXT NOT NULL
);
CREATE INDEX events_type ON events (type, id);
CREATE TABLE settings (key TEXT PRIMARY KEY, value TEXT NOT NULL);
`,
  // 2: players (their Discord name, picture and perks), daily check-ins, the visit counter
  `
CREATE TABLE players (
  user_id TEXT PRIMARY KEY,
  name TEXT NOT NULL,
  avatar TEXT,
  nitro INTEGER NOT NULL DEFAULT 0,
  booster INTEGER NOT NULL DEFAULT 0,
  xp INTEGER NOT NULL DEFAULT 0,
  streak INTEGER NOT NULL DEFAULT 0,
  checkin_day TEXT,
  joined_at INTEGER NOT NULL,
  seen_at INTEGER NOT NULL
);
CREATE INDEX players_seen ON players (seen_at);
CREATE INDEX bets_at ON bets (at);
CREATE TABLE counters (name TEXT PRIMARY KEY, value INTEGER NOT NULL);
`,
];

export interface Player {
  userId: string;
  name: string;
  avatar: string | null;
  nitro: boolean;
  booster: boolean;
  xp: number;
  streak: number;
  /** UTC day of the last check-in, as 2026-12-12. */
  checkinDay: string | null;
  joinedAt: number;
  seenAt: number;
}

export interface Seed {
  id: number;
  userId: string;
  serverSeed: string;
  serverHash: string;
  clientSeed: string;
  nonce: number;
  createdAt: number;
  revealedAt: number | null;
}

export interface Bet {
  id: number;
  userId: string;
  game: string;
  amount: number;
  payout: number;
  multiplierBp: number;
  detail: unknown;
  seedId: number;
  nonce: number;
  houseEdgeBp: number;
  balanceAfter: number;
  at: number;
}

export interface CasinoEvent {
  id: number;
  at: number;
  type: string;
  userId: string | null;
  data: Record<string, unknown>;
}

export type LedgerKind = "grant" | "bet" | "payout" | "adjust";

export class CasinoStore {
  readonly #db: Database.Database;

  constructor(file: string) {
    this.#db = new Database(file, { timeout: 10_000 });
    this.#db.pragma("journal_mode = WAL");
    this.#db.pragma("synchronous = FULL");
    this.#db.pragma("foreign_keys = ON");
    this.tx(() => {
      const version = this.#db.pragma("user_version", { simple: true }) as number;
      for (const [i, sql] of MIGRATIONS.entries()) {
        if (i < version) continue;
        this.#db.exec(sql);
        this.#db.pragma(`user_version = ${i + 1}`);
      }
    });
  }

  close(): void {
    this.#db.close();
  }

  /** Takes the write lock first, so two bets from one player can never interleave. */
  tx<T>(fn: () => T): T {
    return this.#db.transaction(fn).immediate();
  }

  #run(sql: string, ...args: unknown[]) {
    return this.#db.prepare(sql).run(...args);
  }

  #all<T>(sql: string, ...args: unknown[]): T[] {
    return this.#db.prepare(sql).all(...args) as T[];
  }

  // ---- balances ----

  balance(userId: string): number {
    return this.#all<{ balance: number }>("SELECT balance FROM wallets WHERE user_id = ?", userId)[0]?.balance ?? 0;
  }

  /** Changes a balance and records why. Throws if it would go below zero. Call inside tx(). */
  move(userId: string, delta: number, kind: LedgerKind, ref: string | null, now: number): number {
    if (!Number.isSafeInteger(delta)) throw new RangeError("delta must be a whole number of credits");
    const after = this.balance(userId) + delta;
    if (after < 0) throw new InsufficientFunds();
    this.#run(
      `INSERT INTO wallets VALUES (?, ?, ?) ON CONFLICT (user_id) DO UPDATE SET balance = excluded.balance, updated_at = excluded.updated_at`,
      userId,
      after,
      now,
    );
    this.#run("INSERT INTO ledger (user_id, delta, balance_after, kind, ref, at) VALUES (?, ?, ?, ?, ?, ?)", userId, delta, after, kind, ref, now);
    return after;
  }

  /** Totals for checking the books: every balance should equal the sum of its ledger. */
  books(): { balances: number; ledger: number; byKind: Record<string, number>; mismatched: string[] } {
    const balances = this.#all<{ s: number | null }>("SELECT sum(balance) AS s FROM wallets")[0]!.s ?? 0;
    const ledger = this.#all<{ s: number | null }>("SELECT sum(delta) AS s FROM ledger")[0]!.s ?? 0;
    const byKind = Object.fromEntries(
      this.#all<{ kind: string; s: number }>("SELECT kind, sum(delta) AS s FROM ledger GROUP BY kind").map((r) => [r.kind, r.s]),
    );
    const mismatched = this.#all<{ id: string }>(
      `SELECT w.user_id AS id FROM wallets w
       WHERE w.balance != (SELECT coalesce(sum(delta), 0) FROM ledger l WHERE l.user_id = w.user_id)`,
    ).map((r) => r.id);
    return { balances, ledger, byKind, mismatched };
  }

  // ---- provably fair seeds ----

  activeSeed(userId: string): Seed | undefined {
    return this.#seeds("WHERE user_id = ? AND revealed_at IS NULL", userId)[0];
  }

  seed(id: number): Seed | undefined {
    return this.#seeds("WHERE id = ?", id)[0];
  }

  addSeed(userId: string, serverSeed: string, serverHash: string, clientSeed: string, now: number): Seed {
    const id = Number(
      this.#run("INSERT INTO seeds (user_id, server_seed, server_hash, client_seed, created_at) VALUES (?, ?, ?, ?, ?)", userId, serverSeed, serverHash, clientSeed, now)
        .lastInsertRowid,
    );
    return this.seed(id)!;
  }

  revealSeed(id: number, now: number): void {
    this.#run("UPDATE seeds SET revealed_at = ? WHERE id = ? AND revealed_at IS NULL", now, id);
  }

  /** Returns the nonce to use, and moves the seed on to the next. */
  takeNonce(id: number): number {
    const nonce = this.seed(id)!.nonce;
    this.#run("UPDATE seeds SET nonce = nonce + 1 WHERE id = ?", id);
    return nonce;
  }

  #seeds(where: string, ...args: unknown[]): Seed[] {
    return this.#all<Seed>(
      `SELECT id, user_id AS userId, server_seed AS serverSeed, server_hash AS serverHash, client_seed AS clientSeed,
              nonce, created_at AS createdAt, revealed_at AS revealedAt FROM seeds ${where}`,
      ...args,
    );
  }

  // ---- bets ----

  addBet(b: Omit<Bet, "id">): Bet {
    const id = Number(
      this.#run(
        `INSERT INTO bets (user_id, game, amount, payout, multiplier_bp, detail, seed_id, nonce, house_edge_bp, balance_after, at)
         VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)`,
        b.userId, b.game, b.amount, b.payout, b.multiplierBp, JSON.stringify(b.detail), b.seedId, b.nonce, b.houseEdgeBp, b.balanceAfter, b.at,
      ).lastInsertRowid,
    );
    return { ...b, id };
  }

  bets(userId: string, limit: number, before = Number.MAX_SAFE_INTEGER): Bet[] {
    return this.#all<Omit<Bet, "detail"> & { detail: string }>(
      `SELECT id, user_id AS userId, game, amount, payout, multiplier_bp AS multiplierBp, detail, seed_id AS seedId, nonce,
              house_edge_bp AS houseEdgeBp, balance_after AS balanceAfter, at
       FROM bets WHERE user_id = ? AND id < ? ORDER BY id DESC LIMIT ?`,
      userId,
      before,
      limit,
    ).map((b) => ({ ...b, detail: JSON.parse(b.detail) }));
  }

  /** Wagered, paid and bet count, per game, since a time: the edge actually achieved. */
  takings(since: number): { game: string; bets: number; wagered: number; paid: number }[] {
    return this.#all(
      "SELECT game, count(*) AS bets, sum(amount) AS wagered, sum(payout) AS paid FROM bets WHERE at >= ? GROUP BY game",
      since,
    );
  }

  // ---- players ----

  player(userId: string): Player | undefined {
    return this.#players("WHERE user_id = ?", userId)[0];
  }

  /** Adds or refreshes a player. Returns true if they are new. */
  upsertPlayer(p: Pick<Player, "userId" | "name" | "avatar" | "nitro" | "booster">, now: number): boolean {
    const isNew = this.player(p.userId) === undefined;
    this.#run(
      `INSERT INTO players (user_id, name, avatar, nitro, booster, joined_at, seen_at) VALUES (?, ?, ?, ?, ?, ?, ?)
       ON CONFLICT (user_id) DO UPDATE SET name = excluded.name, avatar = excluded.avatar, nitro = excluded.nitro,
         booster = excluded.booster, seen_at = excluded.seen_at`,
      p.userId, p.name, p.avatar, p.nitro ? 1 : 0, p.booster ? 1 : 0, now, now,
    );
    return isNew;
  }

  checkIn(userId: string, day: string, streak: number, xp: number): void {
    this.#run("UPDATE players SET checkin_day = ?, streak = ?, xp = xp + ? WHERE user_id = ?", day, streak, xp, userId);
  }

  /** Players seen since a time, newest first. */
  online(since: number): Player[] {
    return this.#players("WHERE seen_at >= ? ORDER BY seen_at DESC", since);
  }

  /** Everyone, for the Control Panel. */
  players(): (Player & { balance: number })[] {
    return this.#players("ORDER BY name COLLATE NOCASE").map((p) => ({ ...p, balance: this.balance(p.userId) }));
  }

  #players(rest: string, ...args: unknown[]): Player[] {
    return this.#all<Omit<Player, "nitro" | "booster"> & { nitro: number; booster: number }>(
      `SELECT user_id AS userId, name, avatar, nitro, booster, xp, streak, checkin_day AS checkinDay, joined_at AS joinedAt,
              seen_at AS seenAt FROM players ${rest}`,
      ...args,
    ).map((p) => ({ ...p, nitro: p.nitro === 1, booster: p.booster === 1 }));
  }

  /** The biggest single wins since a time, one row per player, largest first. */
  topWins(since: number, limit: number): { userId: string; name: string; game: string; payout: number; multiplierBp: number }[] {
    return this.#all(
      `SELECT b.user_id AS userId, coalesce(p.name, b.user_id) AS name, b.game, max(b.payout) AS payout,
              b.multiplier_bp AS multiplierBp
       FROM bets b LEFT JOIN players p ON p.user_id = b.user_id
       WHERE b.at >= ? AND b.payout > b.amount GROUP BY b.user_id ORDER BY payout DESC LIMIT ?`,
      since,
      limit,
    );
  }

  /** Drops and best multiplier since a time, for one player. */
  dayStats(userId: string, since: number): { drops: number; bestBp: number | null } {
    return this.#all<{ drops: number; bestBp: number | null }>(
      "SELECT count(*) AS drops, max(multiplier_bp) AS bestBp FROM bets WHERE user_id = ? AND at >= ?",
      userId,
      since,
    )[0]!;
  }

  bump(counter: string): number {
    this.#run("INSERT INTO counters VALUES (?, 1) ON CONFLICT (name) DO UPDATE SET value = value + 1", counter);
    return this.counter(counter);
  }

  counter(name: string): number {
    return this.#all<{ value: number }>("SELECT value FROM counters WHERE name = ?", name)[0]?.value ?? 0;
  }

  // ---- the event log, for monitoring ----

  addEvent(at: number, type: string, userId: string | null, data: Record<string, unknown>): number {
    return Number(this.#run("INSERT INTO events (at, type, user_id, data) VALUES (?, ?, ?, ?)", at, type, userId, JSON.stringify(data)).lastInsertRowid);
  }

  /** Events after an ID, oldest first: a collector pages through with the last ID it saw. */
  events(afterId: number, limit: number): CasinoEvent[] {
    return this.#all<Omit<CasinoEvent, "data"> & { data: string }>(
      "SELECT id, at, type, user_id AS userId, data FROM events WHERE id > ? ORDER BY id LIMIT ?",
      afterId,
      limit,
    ).map((e) => ({ ...e, data: JSON.parse(e.data) }));
  }

  // ---- settings ----

  setting(key: string): unknown {
    const row = this.#all<{ value: string }>("SELECT value FROM settings WHERE key = ?", key)[0];
    return row === undefined ? undefined : JSON.parse(row.value);
  }

  setSetting(key: string, value: unknown): void {
    this.#run("INSERT INTO settings VALUES (?, ?) ON CONFLICT (key) DO UPDATE SET value = excluded.value", key, JSON.stringify(value));
  }
}

export class InsufficientFunds extends Error {
  constructor() {
    super("Not enough credits.");
  }
}
