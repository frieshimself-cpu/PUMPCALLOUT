/**
 * Writes the system's own records (registry, transfers, claims, risk events,
 * inventory, quote stats) into the disclosure schema. Trades are NOT written
 * here: they come from an independent venue/chain ingester.
 */
import type { WalletRegistry } from '../wallets/registry.js';
import type { RewardClaimSink } from '../rewards/claimLoop.js';
import type { RiskEventSink, Trip } from '../risk/breakers.js';
import type { TransferIntent } from '../wallets/funding.js';
import type { TransferSink } from '../wallets/fundingLoop.js';
import type { RunnerSink } from '../trading/runner.js';

/** Anything with a pg-style query(text, params). Works with pg.Pool, pg.Client and PGlite. */
export interface Queryable {
  query(text: string, params?: unknown[]): Promise<{ rows: unknown[] }>;
}

const iso = (ms: number) => new Date(ms).toISOString();

export class PgDisclosureSink implements RewardClaimSink, RiskEventSink, RunnerSink, TransferSink {
  constructor(private readonly db: Queryable) {}

  /**
   * Publish a registry version and upsert its wallets. Wallets are never deleted, only retired.
   * Idempotent for the same content; refuses a different file under an already-published version number.
   */
  async publishRegistry(registry: WalletRegistry, sourceUrl?: string): Promise<void> {
    const { doc } = registry;
    const existing = (await this.db.query('SELECT content_sha256 FROM disclosure.registry_versions WHERE version = $1', [doc.version])).rows[0] as
      | { content_sha256: string }
      | undefined;
    if (existing && existing.content_sha256 !== registry.contentSha256) {
      throw new Error(`registry version ${doc.version} was already published with different content; bump the version`);
    }
    await this.db.query('BEGIN');
    try {
      if (!existing) {
        await this.db.query(
          `INSERT INTO disclosure.registry_versions (version, published_at, content_sha256, source_url)
           VALUES ($1, $2, $3, $4)`,
          [doc.version, doc.published_at, registry.contentSha256, sourceUrl ?? null],
        );
      }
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
       VALUES ($1,$2,$3,$4,$5,$6,$7,$8,$9) ON CONFLICT (tx_id) DO NOTHING`,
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

  async recordLatency(minute: number, wallet: string, metric: 'book_to_send', n: number, p99Ms: number, maxMs: number): Promise<void> {
    await this.db.query(
      `INSERT INTO disclosure.latency_stats (minute, wallet, metric, n, p99_ms, max_ms) VALUES ($1,$2,$3,$4,$5,$6)`,
      [iso(minute), wallet, metric, n, p99Ms, maxMs],
    );
  }

  async recordCancelAll(ts: number, wallet: string, market: string, breaker: string, latencyMs: number): Promise<void> {
    await this.db.query(
      `INSERT INTO disclosure.cancel_all_events (ts, wallet, market, breaker, latency_ms) VALUES ($1,$2,$3,$4,$5)`,
      [iso(ts), wallet, market, breaker, latencyMs],
    );
  }

  /** Halts recorded for a wallet with no later operator reset. */
  async unresolvedHalts(wallet: string): Promise<Trip[]> {
    const { rows } = await this.db.query(
      `SELECT e.breaker, e.value, e.threshold, e.message
       FROM disclosure.risk_events e
       WHERE e.wallet = $1 AND e.mode = 'halted'
         AND NOT EXISTS (SELECT 1 FROM disclosure.risk_resets r WHERE r.wallet = e.wallet AND r.ts > e.ts)
       ORDER BY e.ts`,
      [wallet],
    );
    return (rows as { breaker: string; value: number; threshold: number; message: string }[]).map((r) => ({
      breaker: r.breaker, mode: 'halted' as const, value: Number(r.value), threshold: Number(r.threshold), message: r.message,
    }));
  }

  /** Automated warm->hot top-ups (USD) already sent in the UTC day containing `now`. */
  async autoTopUpsSince(dayStartMs: number): Promise<number> {
    const { rows } = await this.db.query(
      `SELECT coalesce(sum(amount_usd), 0) AS s FROM disclosure.wallet_transfers
       WHERE approval = 'auto' AND purpose IN ('top_up', 'gas_top_up') AND ts >= $1`,
      [iso(dayStartMs)],
    );
    return Number((rows[0] as { s: string | number }).s);
  }
}
