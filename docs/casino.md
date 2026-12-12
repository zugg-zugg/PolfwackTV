# Polfwack Casino: Plinkko (work in progress)

Not wired into the portal yet. This branch adds the game engine, the casino's
own ledger and its event log, with tests. The UI comes after the design is chosen
(see `docs/casino-previews/`).

## Pieces

- `src/casino/fair.ts`: provably fair randomness, HMAC-SHA256(serverSeed, `clientSeed:nonce:round`).
- `src/casino/plinkko.ts`: 8-16 rows, low/medium/high risk. Our own payout tables, scaled so the
  return is 1 - house edge (default 1 %), within 0.005 % and never above it.
- `src/casino/store.ts`: a separate SQLite database (not the streamer's, not the Discord economy).
  Every balance change is a ledger row, and `books()` checks they agree.
- `src/casino/casino.ts`: bets (taken and paid in one transaction), seeds, test-credit grants,
  the house edge setting, 10 drops per second per player.

## Logging for monitoring

Every action writes an append-only row to the `events` table and a pino JSON line with the same
fields (`event`, `eventId`, `user`, ...). Types so far: `bet.settled`, `bet.rejected`, `bet.error`,
`seed.rotate`, `wallet.grant`, `settings.house_edge`. A collector (Loki, Grafana, etc.) can read
the log lines, or page through `events(afterId)` without missing or repeating any.

## The economy until January

Balances here are test credits granted by admins. At the cutover, the wallet is swapped for the
real economy; the game and ledger don't change.
