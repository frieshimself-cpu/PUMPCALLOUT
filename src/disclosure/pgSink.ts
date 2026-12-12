/**
 * Writes the system's own records (registry, transfers, claims, risk events,
 * inventory, quote stats) into the disclosure schema. Trades are NOT written
 * here: they come from an independent venue/chain ingester.
 */
import type { WalletRegistry } from '../wallets/registry.js';
import type { RewardClaimSink } from '../rewards/claimLoop.js';
import type { RiskEventSink } from '../risk/breakers.js';
import type { TransferIntent } from '../wallets/funding.js';

/** Anything with a pg-style query(text, params). Works with pg.Pool, pg.Client and PGlite. */
export interface Queryable {
  query(text: string, params?: unknown[]): Promise<unknown>;
}

const iso = (ms: number) => new Date(ms).toISOString();

export class PgDisclosureSink implements RewardClaimSink, RiskEventSink {
  constructor(private readonly db: Queryable) {}

  /** Publish a registry version and upsert its wallets. Wallets are never deleted, only retired. */
  async publishRegistry(registry: WalletRegistry, sourceUrl?: string): Promise<void> {
    const { doc } = registry;
    await this.db.query('BEGIN');
    try {
      await this.db.query(
        `INSERT INTO disclosure.registry_versions (version, published_at, content_sha256, source_url)
         VALUES ($1, $2, $3, $4)`,
        [doc.version, doc.published_at, registry.contentSha256, sourceUrl ?? null],
      );
      for (const w of doc.wallets) {
        await this.db.query(
          `INSERT INTO disclosure.wallets
             (address, label, tier, role, custody, signers, strategy, venue, added_at, retired_at, registry_version)
           VALUES ($1,$2,$3,$4,$5,$6,$7,$8,$9,$10,$11)
           ON CONFLICT (address) DO UPDATE SET
             label = EXCLUDED.label, tier = EXCLUDED.tier, role = EXCLUDED.role, custody = EXCLUDED.custody,
             signers = EXCLUDED.signers, strategy = EXCLUDED.strategy, venue = EXCLUDED.venue,
             retired_at = EXCLUDED.retired_at, registry_version = EXCLUDED.registry_version`,
          [
            registry.get(w.address)!.address, w.label, w.tier, w.role, w.custody, w.signers ?? null,
            w.strategy ?? null, w.venue ?? null, w.added_at, w.retired_at, doc.version,
          ],
        );
      }
      await this.db.query('COMMIT');
    } catch (err) {
      await this.db.query('ROLLBACK');
      throw err;
    }
  }

  async recordTransfer(txId: string, ts: number, t: TransferIntent): Promise<void> {
    if (t.decision.kind === 'deny') throw new Error('denied transfers are never executed');
    await this.db.query(
      `INSERT INTO disclosure.wallet_transfers (tx_id, ts, from_address, to_address, asset, amount, amount_usd, purpose, approval)
       VALUES ($1,$2,$3,$4,$5,$6,$7,$8,$9)`,
      [txId, iso(ts), t.from, t.to, t.asset, t.amount, t.amountUsd, t.purpose, t.decision.kind],
    );
  }

  async recordRewardClaim(c: Parameters<RewardClaimSink['recordRewardClaim']>[0]): Promise<void> {
    await this.db.query(
      `INSERT INTO disclosure.reward_claims (tx_id, ts, wallet, receiver, program, epoch, amount, value_usd, cost_usd, reason)
       VALUES ($1,$2,$3,$4,$5,$6,$7,$8,$9,$10) ON CONFLICT (tx_id) DO NOTHING`,
      [c.txId, iso(c.ts), c.wallet, c.receiver, c.program, c.epoch, c.amount, c.valueUsd, c.costUsd, c.reason],
    );
  }

  async recordRiskEvent(e: Parameters<RiskEventSink['recordRiskEvent']>[0]): Promise<void> {
    await this.db.query(
      `INSERT INTO disclosure.risk_events (ts, wallet, breaker, mode, value, threshold, message)
       VALUES ($1,$2,$3,$4,$5,$6,$7)`,
      [iso(e.ts), e.wallet, e.trip.breaker, e.trip.mode, e.trip.value, e.trip.threshold, e.trip.message],
    );
  }

  async recordRiskReset(e: Parameters<RiskEventSink['recordRiskReset']>[0]): Promise<void> {
    await this.db.query(
      `INSERT INTO disclosure.risk_resets (ts, wallet, operator, reason) VALUES ($1,$2,$3,$4)`,
      [iso(e.ts), e.wallet, e.operator, e.reason],
    );
  }

  async recordInventory(ts: number, address: string, asset: string, qty: number, valueUsd: number): Promise<void> {
    await this.db.query(
      `INSERT INTO disclosure.inventory_snapshots (ts, address, asset, qty, value_usd) VALUES ($1,$2,$3,$4,$5)`,
      [iso(ts), address, asset, qty, valueUsd],
    );
  }

  async recordQuoteStats(minute: number, wallet: string, market: string, twoSidedSeconds: number, avgSpreadBps: number | null, avgDepthUsd: number | null): Promise<void> {
    await this.db.query(
      `INSERT INTO disclosure.quote_stats (minute, wallet, market, two_sided_seconds, avg_spread_bps, avg_depth_usd)
       VALUES ($1,$2,$3,$4,$5,$6)`,
      [iso(minute), wallet, market, twoSidedSeconds, avgSpreadBps, avgDepthUsd],
    );
  }
}
