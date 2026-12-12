import { readFileSync } from 'node:fs';
import { beforeAll, describe, expect, it } from 'vitest';
import { PGlite } from '@electric-sql/pglite';
import { PgDisclosureSink } from '../src/disclosure/pgSink.js';
import { registry, FUNDING, HOT1, REWARDS, STRANGER } from './helpers.js';

const SCHEMA = readFileSync(new URL('../sql/disclosure_schema.sql', import.meta.url), 'utf8');
const ORGANIC_A = '0xaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaa';
const ORGANIC_B = '0xbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbb';
const T0 = Date.UTC(2026, 11, 12, 12);

describe('disclosure schema', () => {
  let db: PGlite;
  let sink: PgDisclosureSink;

  beforeAll(async () => {
    db = new PGlite();
    await db.exec(SCHEMA);
    sink = new PgDisclosureSink(db);
    await sink.publishRegistry(registry(), 'https://example.org/registry.json');

    const trade = (id: string, maker: string, taker: string, usd: number, ts = '2026-12-12T12:00:00Z') =>
      db.query(
        `INSERT INTO disclosure.trades (venue, trade_id, market, ts, price, base_qty, notional_usd, maker_address, taker_address, taker_side, source)
         VALUES ('dex', $1, 'TOKEN-USDC', $2, 1, $3, $3, $4, $5, 'buy', 'chain_indexer')`,
        [id, ts, usd, maker, taker],
      );
    await trade('t1', HOT1, ORGANIC_A, 1_000); // protocol maker, organic taker
    await trade('t2', ORGANIC_A, ORGANIC_B, 3_000); // organic
    await trade('t3', HOT1, FUNDING, 500); // protocol on both sides
    await trade('t4', HOT1, ORGANIC_B, 200, '2026-11-01T00:00:00Z'); // before HOT1 was registered
  });

  it('splits daily volume into protocol and organic from the registry', async () => {
    const { rows } = await db.query<{ total_usd: string; protocol_usd: string; organic_usd: string; self_trade_usd: string; protocol_share: string }>(
      `SELECT total_usd, protocol_usd, organic_usd, self_trade_usd, protocol_share
       FROM disclosure.v_daily_volume_split WHERE day = '2026-12-12'`,
    );
    expect(rows).toHaveLength(1);
    const r = rows[0]!;
    expect(Number(r.total_usd)).toBe(4_500);
    expect(Number(r.protocol_usd)).toBe(1_500);
    expect(Number(r.organic_usd)).toBe(3_000);
    expect(Number(r.self_trade_usd)).toBe(500);
    expect(Number(r.protocol_share)).toBeCloseTo(0.3333, 4);
  });

  it('labels protocol counterparties in the trade view', async () => {
    const { rows } = await db.query<{ maker_label: string; volume_class: string }>(
      `SELECT maker_label, volume_class FROM disclosure.v_trades_classified WHERE trade_id = 't1'`,
    );
    expect(rows[0]).toEqual({ maker_label: 'PUMPCALLOUT MM #1 (hot)', volume_class: 'protocol' });
  });

  it('surfaces self-trades and out-of-window activity as exceptions', async () => {
    const { rows } = await db.query<{ kind: string; trade_id: string }>(
      `SELECT kind, trade_id FROM disclosure.v_disclosure_exceptions ORDER BY trade_id`,
    );
    expect(rows).toEqual([
      { kind: 'self_trade', trade_id: 't3' },
      { kind: 'outside_registered_window', trade_id: 't4' },
    ]);
  });

  it('records claims, transfers, risk events and resets through the sink', async () => {
    await sink.recordRewardClaim({ ts: T0, wallet: HOT1, receiver: REWARDS, program: 'maker-rebate', epoch: 7, txId: '0xc1', amount: 500, valueUsd: 500, costUsd: 2, reason: 'economic threshold met' });
    await sink.recordRewardClaim({ ts: T0, wallet: HOT1, receiver: REWARDS, program: 'maker-rebate', epoch: 7, txId: '0xc1', amount: 500, valueUsd: 500, costUsd: 2, reason: 'retry' });
    await sink.recordTransfer('0xt1', T0, { from: FUNDING, to: HOT1, asset: 'USDC', amount: 10_000, amountUsd: 10_000, purpose: 'top_up', decision: { kind: 'auto', reason: 'ok' } });
    await sink.recordRiskEvent({ ts: T0, wallet: HOT1, trip: { breaker: 'self_trade', mode: 'halted', value: 1, threshold: 1, message: 'x' } });
    await sink.recordRiskReset({ ts: T0 + 1, wallet: HOT1, operator: 'ops-oncall', reason: 'fixed' });
    await sink.recordInventory(T0, HOT1, 'TOKEN', 1234.5, 1234.5);
    await sink.recordQuoteStats(T0, HOT1, 'TOKEN-USDC', 54, 17.2, 8_000);

    const epoch = await db.query<{ claims: number; value_usd: string }>(`SELECT claims, value_usd FROM disclosure.v_rewards_by_epoch`);
    expect(epoch.rows).toEqual([{ claims: 1, value_usd: '500.000000' }]);
    const transfers = await db.query<{ from_label: string; approval: string }>(`SELECT from_label, approval FROM disclosure.v_transfers`);
    expect(transfers.rows).toEqual([{ from_label: 'PUMPCALLOUT Funding (warm)', approval: 'auto' }]);
    const risk = await db.query<{ breaker: string }>(`SELECT breaker FROM disclosure.v_risk_events ORDER BY ts`);
    expect(risk.rows.map((r) => r.breaker)).toEqual(['self_trade', 'manual_reset']);
    // One quoted minute out of a full registered day: the denominator is every registered minute, not just rows present.
    const up = await db.query<{ two_sided_seconds: string; two_sided_uptime: string; expected_minutes: string }>(
      `SELECT two_sided_seconds, two_sided_uptime, expected_minutes FROM disclosure.v_daily_quote_uptime WHERE day = '2026-12-12'`,
    );
    expect(Number(up.rows[0]!.two_sided_seconds)).toBe(54);
    expect(Number(up.rows[0]!.expected_minutes)).toBeGreaterThan(60);
    expect(Number(up.rows[0]!.two_sided_uptime)).toBeLessThan(0.05);
  });

  it('rejects transfers and claims involving unregistered wallets', async () => {
    await expect(
      sink.recordTransfer('0xt2', T0, { from: HOT1, to: STRANGER, asset: 'USDC', amount: 1, amountUsd: 1, purpose: 'sweep', decision: { kind: 'auto', reason: '' } }),
    ).rejects.toThrow(/foreign key/);
  });

  it('exposes only views (and registry versions) to the public role', async () => {
    const { rows } = await db.query<{ table_name: string }>(
      `SELECT table_name FROM information_schema.role_table_grants
       WHERE grantee = 'disclosure_reader' ORDER BY table_name`,
    );
    const names = rows.map((r) => r.table_name);
    expect(names).toContain('v_daily_volume_split');
    expect(names).not.toContain('risk_resets');
    expect(names).not.toContain('trades');
    expect(names.filter((n) => !n.startsWith('v_'))).toEqual(['registry_versions']);
  });
});
