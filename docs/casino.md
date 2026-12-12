# Polfwack Casino

A desktop app on the watch portal (PolfOS): **Polfwack Casino** opens the lobby, and from there
**Plinkko**, the first game. Players are the portal's viewers, so the casino uses their Discord
name and picture. Screens: `docs/casino-screens/`. Design references: `docs/casino-previews/`.

## Pieces

| File | What it does |
|---|---|
| `src/casino/fair.ts` | Provably fair randomness: HMAC-SHA256(serverSeed, `clientSeed:nonce:round`). |
| `src/casino/plinkko.ts` | 8-16 rows, low/medium/high risk. Our own tables, scaled to return 1 - house edge, never more. |
| `src/casino/store.ts` | The casino's own SQLite file (`CASINO_DATABASE_FILE`, default `/data/casino.db`). Ledger, bets, seeds, players, events. |
| `src/casino/casino.ts` | The rules: bets in one transaction, seeds, check-ins, VIP, settings, the event log. |
| `src/portal/casino-routes.ts` | `/api/casino/*` for players, `/api/admin/casino/*` for the Control Panel (admin role only). |
| `src/portal/public/casino.js` | Lobby, Plinkko, Provably Fair, Bet History windows. `casino.css` holds the UI kit. |

## Rules admins can change (Control Panel)

- **Casino tab:** house edge (default 1 %), max payout per drop (default off), daily check-in bonus
  (1,000), extra bonus for Server Boosters (1,000), XP per check-in (100; boosters double), give or
  take chips, takings (wagered, paid, real edge), the books check, and every player.
- **Seasons tab:** starting chips for new players (default 20,000).

Every change is recorded in the admin history and the casino's event log.

**VIP:** XP comes only from daily check-ins. Bronze 0, Silver 1,000, Gold 3,000, Platinum 7,500 XP.
A gold star marks Discord Nitro members (`premium_type` from `/users/@me`); Server Boosters are read
from the member's `premium_since`. Both are checked at login and every 10 minutes, with the role.

## Logging for monitoring

Every action writes an append-only row to the `events` table and a pino JSON line with the same
fields, `component: "casino"`, `event`, `eventId`, `user`, ... Types: `player.join`, `site.visit`,
`player.checkin`, `bet.settled`, `bet.rejected`, `bet.error`, `seed.rotate`, `wallet.grant`,
`settings.<key>`. A `bet.settled` line has the request ID, IP, amount, rows, risk, path, slot,
multiplier, payout, net, balances before and after, seed hash, client seed, nonce, house edge and
whether the max payout capped it.

To feed Loki and Grafana later, either:

1. **Logs:** point Promtail (or Grafana Alloy) at the portal container's Docker logs, or at
   `/data/logs/portal.log`, and keep lines where `component = "casino"`. Label by `event`.
2. **Pull:** a collector calls `GET /api/admin/casino/events?after=<last id>` (admin session) and
   pages through; IDs never repeat or skip.

## The January season cutover (plan)

Until January the casino uses test chips in its own database, apart from the Discord casino's economy.

1. Announce the date. Before it, export `casino.db` for the record.
2. Test chips are **not** converted: they were free and grew with testing. Bets, seeds and events
   stay for audit.
3. Switch the wallet: the ledger's `move()` becomes calls to the real economy (same kinds: bet,
   payout, grant), behind the same transaction rules. The games, seeds and logs don't change.
4. Start the new season: set the Seasons tab's starting chips for the real economy (or 0 if
   balances come from it), and reset check-in streaks if wanted.
