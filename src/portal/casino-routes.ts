import { z } from "zod";
import { Casino, CASINO_SETTINGS, type CasinoSetting, CasinoError, vipLevel, VIP_LEVELS } from "../casino/casino.ts";
import { RISKS } from "../casino/plinkko.ts";
import type { Store } from "../core/store.ts";
import { HttpError, type PortalHandler, parse, readJson } from "./server.ts";

const HISTORY_PAGE = 50;
const EVENTS_PAGE = 500;

const Bodies = {
  plinkko: z.object({ amount: z.int().min(1), rows: z.int(), risk: z.enum(RISKS), requestId: z.string().max(64).optional() }),
  seed: z.object({ clientSeed: z.string().max(200).optional() }),
  grant: z.object({ userId: z.string().regex(/^\d{5,25}$/), amount: z.int(), reason: z.string().trim().min(1).max(200) }),
  settings: z.record(z.string(), z.int().nullable()),
};

/** Turns the casino's refusals into HTTP errors. */
function wrap(fn: PortalHandler): PortalHandler {
  return async (ctx) => {
    try {
      return await fn(ctx);
    } catch (error) {
      if (error instanceof CasinoError) throw new HttpError(error.status, error.message);
      throw error;
    }
  };
}

/**
 * Polfwack Casino on the portal. Players are the portal's viewers, so their
 * Discord name and picture. The admin routes sit under /api/admin/, so only
 * the admin role reaches them, and each change also goes in the admin history.
 */
export function casinoRoutes(o: { casino: Casino; store: Store; now: () => number }): Record<string, PortalHandler> {
  const { casino } = o;
  const routes: Record<string, PortalHandler> = {
    "POST /api/casino/enter": ({ viewer, client }) => {
      casino.enter(
        { userId: viewer.userId, name: viewer.name, avatar: viewer.avatar, nitro: viewer.nitro, booster: viewer.booster },
        { ip: client.address },
      );
      return casino.lobby(viewer.userId);
    },

    "GET /api/casino/lobby": ({ viewer }) => casino.lobby(viewer.userId),

    "POST /api/casino/checkin": ({ viewer }) => casino.checkIn(viewer.userId),

    "GET /api/casino/plinkko": ({ viewer }) => ({
      ...casino.plinkkoTables(),
      balance: casino.balance(viewer.userId),
      maxPayout: casino.setting("maxPayout"),
      seeds: casino.seeds(viewer.userId),
    }),

    "POST /api/casino/plinkko/drop": async ({ req, viewer, client }) => {
      const { requestId, ...bet } = parse(Bodies.plinkko, await readJson(req));
      const b = casino.playPlinkko(viewer.userId, bet, { requestId, ip: client.address });
      return { id: b.id, path: b.path, slot: b.slot, multiplierBp: b.multiplierBp, payout: b.payout, balance: b.balanceAfter, nonce: b.nonce };
    },

    "GET /api/casino/seeds": ({ viewer }) => casino.seeds(viewer.userId),

    "POST /api/casino/seeds/rotate": async ({ req, viewer }) =>
      casino.rotateSeed(viewer.userId, parse(Bodies.seed, await readJson(req)).clientSeed),

    "GET /api/casino/bets": ({ viewer, url }) =>
      casino.bets(viewer.userId, HISTORY_PAGE, Number(url.searchParams.get("before")) || undefined),

    // ---- Control Panel ----

    "GET /api/admin/casino": () => ({
      settings: casino.settings(),
      defaults: Object.fromEntries(Object.entries(CASINO_SETTINGS).map(([k, v]) => [k, v.default])),
      vipLevels: VIP_LEVELS,
      takings: { day: casino.takings(24 * 3600_000), week: casino.takings(7 * 24 * 3600_000), all: casino.takings(o.now()) },
      books: casino.books(),
      players: casino.players().map((p) => ({ ...p, vip: vipLevel(p.xp).level })),
    }),

    "POST /api/admin/casino/settings": async ({ req, viewer }) => {
      const input = parse(Bodies.settings, await readJson(req));
      for (const [key, value] of Object.entries(input)) {
        if (!(key in CASINO_SETTINGS)) throw new HttpError(400, `Unknown setting: ${key}`);
        casino.setSetting(viewer.userId, key as CasinoSetting, value);
        o.store.logAdmin(viewer.userId, viewer.name, "casino setting", JSON.stringify({ key, value }), o.now());
      }
      return casino.settings();
    },

    "POST /api/admin/casino/grant": async ({ req, viewer }) => {
      const { userId, amount, reason } = parse(Bodies.grant, await readJson(req));
      const balance = casino.grant(viewer.userId, userId, amount, reason);
      o.store.logAdmin(viewer.userId, viewer.name, "casino grant", JSON.stringify({ userId, amount, reason }), o.now());
      return { balance };
    },

    /** For a monitoring collector: events after an ID, oldest first. Page with the last ID seen. */
    "GET /api/admin/casino/events": ({ url }) =>
      casino.events(Number(url.searchParams.get("after")) || 0, Math.min(EVENTS_PAGE, Number(url.searchParams.get("limit")) || EVENTS_PAGE)),
  };
  return Object.fromEntries(Object.entries(routes).map(([k, fn]) => [k, wrap(fn)]));
}
