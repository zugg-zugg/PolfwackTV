import { floats } from "./fair.ts";

/**
 * Plinkko: a ball falls through `rows` rows of pegs, going left or right at
 * each with even odds, and lands in one of rows + 1 slots. Each slot pays a
 * multiplier of the bet. The tables are our own: built from a curve per risk
 * level, then scaled so the expected return is exactly 1 - house edge.
 */

export const MIN_ROWS = 8;
export const MAX_ROWS = 16;
export const RISKS = ["low", "medium", "high"] as const;
export type Risk = (typeof RISKS)[number];

/** Multipliers are kept in basis points: 10_000 = 1x. Payouts are whole credits, rounded down. */
export const BP = 10_000;

/** Curve per risk: the edge slot is about `top(rows)` times the middle before scaling; `curve` bends it. */
const SHAPES: Record<Risk, { top: (rows: number) => number; curve: number }> = {
  low: { top: (n) => 4 + n * 0.75, curve: 2.2 },
  medium: { top: (n) => n * n * 0.6, curve: 1.8 },
  high: { top: (n) => n ** 3 * 0.35, curve: 1.4 },
};

/** P(slot k) for `rows` rows: binomial(rows, 1/2). */
export function slotOdds(rows: number): number[] {
  const odds: number[] = [];
  let c = 1;
  for (let k = 0; k <= rows; k++) {
    odds.push(c / 2 ** rows);
    c = (c * (rows - k)) / (k + 1);
  }
  return odds;
}

/** The expected return of a table, as a fraction of the bet. */
export function expectedReturn(table: readonly number[]): number {
  const odds = slotOdds(table.length - 1);
  return table.reduce((sum, bp, k) => sum + (odds[k]! * bp) / BP, 0);
}

const cache = new Map<string, number[]>();

/**
 * The table in basis points. Outer slots are rounded to tidy numbers; the
 * middle slot(s), which are hit most, absorb the rounding. The return is then
 * within 0.005 % of 1 - edge, and never above it.
 */
export function payoutTable(rows: number, risk: Risk, houseEdgeBp: number): number[] {
  checkRows(rows);
  const key = `${rows}:${risk}:${houseEdgeBp}`;
  const hit = cache.get(key);
  if (hit) return hit;

  const target = 1 - houseEdgeBp / BP;
  const odds = slotOdds(rows);
  const { top, curve } = SHAPES[risk];
  const half = rows / 2;
  const raw = odds.map((_, k) => Math.exp(Math.log(top(rows)) * (Math.abs(k - half) / half) ** curve));
  const scale = target / raw.reduce((s, r, k) => s + odds[k]! * r, 0);
  const table = raw.map((r) => tidy(r * scale * BP));

  // Put what rounding lost or gained back into the middle.
  const middle = rows % 2 === 0 ? [half] : [Math.floor(half), Math.ceil(half)];
  const pMiddle = middle.reduce((s, k) => s + odds[k]!, 0);
  const fix = Math.floor(((target - expectedReturn(table)) * BP) / pMiddle);
  for (const k of middle) table[k] = Math.max(0, table[k]! + fix);
  cache.set(key, table);
  return table;
}

/** 0.01x steps under 10x, 0.1x under 100x, whole x above. */
function tidy(bp: number): number {
  const step = bp < 10 * BP ? 100 : bp < 100 * BP ? 1000 : BP;
  return Math.round(bp / step) * step;
}

export interface Drop {
  /** 0 = left, 1 = right, one per row. */
  path: number[];
  slot: number;
  multiplierBp: number;
  payout: number;
}

/** The outcome of one bet, from the provably fair seeds. Pure: the verifier runs this too. */
export function drop(
  seeds: { serverSeed: string; clientSeed: string; nonce: number },
  bet: { amount: number; rows: number; risk: Risk },
  houseEdgeBp: number,
): Drop {
  const path = floats(seeds.serverSeed, seeds.clientSeed, seeds.nonce, bet.rows).map((f) => (f < 0.5 ? 0 : 1));
  const slot = path.reduce<number>((a, b) => a + b, 0);
  const multiplierBp = payoutTable(bet.rows, bet.risk, houseEdgeBp)[slot]!;
  return { path, slot, multiplierBp, payout: Math.floor((bet.amount * multiplierBp) / BP) };
}

function checkRows(rows: number): void {
  if (!Number.isInteger(rows) || rows < MIN_ROWS || rows > MAX_ROWS) {
    throw new RangeError(`rows must be ${MIN_ROWS}-${MAX_ROWS}`);
  }
}
