# Engineering targets

Fixed on 2026-12-12 for the rest of this build. They are audited at the end and not re-qualified in between.

How each target is checked:
- **audit**: a row in `disclosure.v_target_audit` (`sql/audit_targets.sql`), computed from disclosure data. `pass` is NULL when there is no data yet.
- **test**: enforced by the test suite.

## Quoting

| ID | Target | Check |
|----|--------|-------|
| Q1 | Two-sided quoting uptime ≥ 95% for every wallet, market and day, including time spent paused by breakers | audit |
| Q2 | Median top-of-book spread ≤ 40 bps | audit |
| Q3 | Quoting engine compute time p99 ≤ 1 ms per ladder | test |
| Q4 | Order book update → replacement orders sent, p99 ≤ 100 ms | audit (worst per-minute p99) |

## Risk

| ID | Target | Check |
|----|--------|-------|
| R1 | Zero self-trades (protocol wallet on both sides) | audit |
| R2 | Zero minutes of quoting after a halt that came before an operator reset | audit |
| R3 | Breaker trip → cancel-all sent, p99 ≤ 250 ms | audit (measured from the moment the threshold was crossed) |
| R4 | Every breaker threshold has a test at its boundary | test |

## Wallets and funding

| ID | Target | Check |
|----|--------|-------|
| W1 | Zero transfers to or from addresses outside the registry | test (policy) and enforced by schema foreign keys |
| W2 | Zero automated top-ups above $25,000 per transfer | audit |
| W3 | Automated top-ups ≤ $100,000 per UTC day | audit |
| W4 | Zero raw private keys in the environment or the repository | test, plus a startup check |
| W5 | Zero trades by a registry wallet outside its registered dates | audit |

## Rewards

| ID | Target | Check |
|----|--------|-------|
| RW1 | Zero claims where cost ≥ value | audit |
| RW2 | Total claim cost ≤ 10% of total value claimed | audit |

## Disclosure

| ID | Target | Check |
|----|--------|-------|
| D1 | Trades involving protocol wallets reach the dashboard within 300 s, p99 | audit |
| D2 | Each registry version's sha256 in the database matches the published file | at final audit: re-hash each published registry file and compare with `registry_versions.content_sha256` |

## Build

| ID | Target | Check |
|----|--------|-------|
| B1 | Typecheck clean and all tests passing on every pushed commit | test |

## Reported, not targeted

PnL, total volume, protocol volume, organic volume and protocol share of volume are reported on the dashboard and are not engineering targets. A target on protocol volume would reward the system for trading with itself, which R1 prohibits.
