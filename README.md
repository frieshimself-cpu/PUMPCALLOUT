# PUMPCALLOUT market maker

A two-sided market maker. It publishes its wallets with labels in a public registry and reports its volume split into protocol-generated and organic.

| # | Component | Code |
|---|-----------|------|
| 1 | Wallet architecture: registry, key storage, transfer routes, funding planner | `src/wallets/`, `config/registry.example.json` |
| 2 | Quoting engine: inventory bands, spread, size per level, self-trade prevention | `src/quoting/engine.ts` |
| 3 | Reward claim loop with timing rules | `src/rewards/claimLoop.ts` |
| 4 | Risk circuit breakers with explicit thresholds | `src/risk/breakers.ts` |
| 5 | Disclosure dashboard schema and writer | `sql/disclosure_schema.sql`, `src/disclosure/pgSink.ts` |

```bash
npm install
npm test        # includes the SQL schema, run against an in-process Postgres (PGlite)
npm run build
```

Chain and venue are not fixed yet. The KMS client (`KmsClient`), the reward source (`RewardSource`) and the trade ingester are interfaces to implement for whichever chain and venue you choose.
