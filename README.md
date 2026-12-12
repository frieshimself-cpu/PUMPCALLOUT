# PUMPCALLOUT market maker

A two-sided market maker. It publishes its wallets with labels in a public registry and reports its volume split into protocol-generated and organic. Engineering targets are in [TARGETS.md](TARGETS.md) and audited by `disclosure.v_target_audit`.

## Components

| Area | Code |
|------|------|
| Wallet registry, key storage, transfer routes | `src/wallets/registry.ts`, `keys.ts`, `policy.ts`, `config/registry.example.json` |
| Funding planner and loop (top-ups, sweeps, unexpected-outflow detection) | `src/wallets/funding.ts`, `fundingLoop.ts` |
| Quoting engine (inventory bands, spread, size per level, self-trade prevention) | `src/quoting/engine.ts` |
| Order manager (minimal cancel/replace, cancel-all freeze) | `src/trading/orderManager.ts` |
| Strategy runner (per wallet: breaker → quotes, heartbeat, minute stats) | `src/trading/runner.ts`, `position.ts` |
| Risk circuit breakers | `src/risk/breakers.ts` |
| Reward claim loop | `src/rewards/claimLoop.ts` |
| Disclosure schema, writer, target audit | `sql/disclosure_schema.sql`, `sql/audit_targets.sql`, `src/disclosure/pgSink.ts` |
| Independent trade ingester | `src/ingest/trades.ts` |
| Process wiring | `src/app.ts` |
| Venue interface and simulator | `src/venue/types.ts`, `src/venue/sim.ts` |

```bash
npm install
npm test        # unit tests, schema tests on PGlite, and an end-to-end run of the app against the simulator
npm run build
```

## To connect before going live

These are interfaces with no production implementation yet, because the chain and venue are not chosen:

- `VenueAdapter`: order placement and cancellation, plus a book and fill feed into `app.onBook` / `app.onFill`.
- `KmsClient`: signing with non-exportable hot keys.
- `TransferExecutor`: automated transfers and multisig proposals.
- `RewardSource`: the incentive program's pending, cost and claim calls.
- A chain watcher feeding `app.observeTransfer` (plain transfers only).
- A trade feed for `ingestTrades`, run as a separate process.

## Risks

**Not yet proven against a real market**
1. Every target is verified only against the in-memory simulator. Nothing has run against a real venue, chain, KMS, multisig or reward program.
2. Q4 and R3 measure in-process time to dispatch. Network time and venue acknowledgement are excluded, and the simulator answers instantly, so the end-to-end latencies say nothing about production. Q4 also records only the latest book when updates are coalesced.
3. Quoting uptime and spread (Q1, Q2) are reported by the bot itself. Trades are ingested independently; quotes are not. An independent check would sample the venue's public book for our orders.

**Safety gaps**
4. Detecting stolen-key outflows depends on a chain watcher that reports plain transfers only. If it also reports trade settlements, every trade halts the wallet. If it misses transfers, a compromised key goes unnoticed.
5. Some state is still lost on restart:
   - in-flight top-up guards and expected-transfer fingerprints (fails safe: an in-flight sweep is flagged and halts the wallet)
   - open multisig proposals (the multisig side must de-duplicate)
   - the last claim time (fails safe: it waits for the economic threshold)

   Halts and the daily top-up total are restored.
6. Self-trade prevention covers wallets in this process only. The venue's own self-trade prevention flag is not wired, because the adapter interface doesn't expose it.
7. Stale-feed detection relies on a 100 ms heartbeat. Event-loop stalls delay it and are not measured.
8. Any single operator can clear a halt. Resets are logged with a name and reason, but there is no second-person approval.
9. PnL assumes the quote asset is a USD stablecoin and excludes gas. Starting balances come from config, not the chain.

**Measurement choices**
10. Q1 counts every minute since a wallet's `added_at`. Register a wallet when it goes live, or Q1 fails for the idle days.
11. Protocol volume includes any trade with a registry wallet on either side, so organic volume is understated.
12. Q2 is the median of per-minute time-weighted spreads, not a tick-level median.
13. D1 compares the ingester's database clock with trade timestamps, so clock skew affects it.

**Operational and other**
14. There is no migration tooling. The schema file is edited in place, which is fine before the first deployment and not after.
15. Every breaker, quoting and funding threshold is a default, not calibrated to the token's liquidity or volatility.
16. The repository is public. The registry is meant to be public, but the strategy parameters and thresholds are visible too.
17. Making markets in a token, and earning incentive rewards for it, can carry registration or disclosure obligations depending on jurisdiction. That hasn't been assessed.
