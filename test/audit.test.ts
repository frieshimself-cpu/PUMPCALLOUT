import { readFileSync } from 'node:fs';
import { describe, expect, it } from 'vitest';
import { PGlite } from '@electric-sql/pglite';
import { PgDisclosureSink } from '../src/disclosure/pgSink.js';
import { buildQuotes } from '../src/quoting/engine.js';
import { registry, FUNDING, HOT1, REWARDS } from './helpers.js';

const SCHEMA = readFileSync(new URL('../sql/disclosure_schema.sql', import.meta.url), 'utf8');
const AUDIT = readFileSync(new URL('../sql/audit_targets.sql', import.meta.url), 'utf8');
const ORGANIC = '0xaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaa';
const T0 = Date.UTC(2026, 11, 12, 12);
const MIN = 60_000;

type Row = { id: string; measured: string | null; pass: boolean | null };

async function fresh() {
  const db = new PGlite();
  await db.exec(SCHEMA);
  await db.exec(AUDIT);
  const sink = new PgDisclosureSink(db);
  await sink.publishRegistry(registry());
  const audit = async () => Object.fromEntries((await db.query<Row>('SELECT id, measured, pass FROM disclosure.v_target_audit')).rows.map((r) => [r.id, r]));
  return { db, sink, audit };
}

describe('target audit view', () => {
  it('reports no-data targets as NULL and an idle registered wallet as 0% uptime', async () => {
    const { audit } = await fresh();
    const rows = await audit();
    expect(Object.keys(rows).sort()).toEqual(['D1', 'Q1', 'Q2', 'Q4', 'R1', 'R2', 'R3', 'RW1', 'RW2', 'W2', 'W3', 'W5']);
    // A registered market-maker wallet that never quoted is 0% uptime, not "no data".
    expect(rows.Q1).toMatchObject({ measured: '0.0000', pass: false });
    for (const [id, r] of Object.entries(rows)) if (id !== 'Q1') expect([id, r.pass]).toEqual([id, null]);
  });

  it('passes on clean data', async () => {
    const { db, sink, audit } = await fresh();
    // Fully two-sided every minute from registration until now.
    await db.query(
      `INSERT INTO disclosure.quote_stats (minute, wallet, market, two_sided_seconds, avg_spread_bps, avg_depth_usd)
       SELECT m, $1, 'TOKEN-USDC', 60, 34, 10000
       FROM generate_series('2026-12-01T00:00:00Z'::timestamptz, date_trunc('minute', now()), interval '1 minute') m`,
      [HOT1],
    );
    await sink.recordLatency(T0, HOT1, 'book_to_send', 100, 4, 9);
    await sink.recordCancelAll(T0, HOT1, 'TOKEN-USDC', 'stale_data', 101);
    await sink.recordTransfer('0xt1', T0, { from: FUNDING, to: HOT1, asset: 'USDC', amount: 20_000, amountUsd: 20_000, purpose: 'top_up', decision: { kind: 'auto', reason: '' } });
    await sink.recordRewardClaim({ ts: T0, wallet: HOT1, receiver: REWARDS, program: 'p', epoch: 1, txId: '0xc', amount: 100, valueUsd: 100, costUsd: 2, reason: '' });
    await db.query(
      `INSERT INTO disclosure.trades (venue, trade_id, market, ts, price, base_qty, notional_usd, maker_address, taker_address, taker_side, source, ingested_at)
       VALUES ('dex','t1','TOKEN-USDC','2026-12-12T12:00:00Z',1,10,10,$1,$2,'buy','chain_indexer','2026-12-12T12:00:30Z')`,
      [HOT1, ORGANIC],
    );
    const rows = await audit();
    for (const [id, r] of Object.entries(rows)) expect([id, r.pass]).toEqual([id, true]);
    expect(Number(rows.D1!.measured)).toBe(30);
  });

  it('fails the right targets on bad data', async () => {
    const { db, sink, audit } = await fresh();
    // Halted at 12:00:30, kept quoting at 12:01 and 12:02, reset at 12:02:30, quoted at 12:03 (allowed).
    await sink.recordRiskEvent({ ts: T0 + 30_000, wallet: HOT1, trip: { breaker: 'self_trade', mode: 'halted', value: 1, threshold: 1, message: '' } });
    for (let i = 0; i < 4; i++) await sink.recordQuoteStats(T0 + i * MIN, HOT1, 'TOKEN-USDC', 30, 80, 1_000);
    await sink.recordRiskReset({ ts: T0 + 2 * MIN + 30_000, wallet: HOT1, operator: 'ops', reason: 'fixed' });
    await sink.recordTransfer('0xt1', T0, { from: FUNDING, to: HOT1, asset: 'USDC', amount: 60_000, amountUsd: 60_000, purpose: 'top_up', decision: { kind: 'auto', reason: '' } });
    await sink.recordTransfer('0xt2', T0, { from: FUNDING, to: HOT1, asset: 'USDC', amount: 60_000, amountUsd: 60_000, purpose: 'top_up', decision: { kind: 'auto', reason: '' } });
    await sink.recordRewardClaim({ ts: T0, wallet: HOT1, receiver: REWARDS, program: 'p', epoch: 1, txId: '0xc', amount: 5, valueUsd: 5, costUsd: 6, reason: '' });
    await sink.recordLatency(T0, HOT1, 'book_to_send', 100, 150, 400);
    await sink.recordCancelAll(T0, HOT1, 'TOKEN-USDC', 'stale_data', 600);
    await db.query(
      `INSERT INTO disclosure.trades (venue, trade_id, market, ts, price, base_qty, notional_usd, maker_address, taker_address, taker_side, source, ingested_at)
       VALUES ('dex','t1','TOKEN-USDC','2026-12-12T12:00:00Z',1,10,10,$1,$2,'buy','chain_indexer','2026-12-12T12:10:00Z')`,
      [HOT1, FUNDING],
    );
    const rows = await audit();
    const failed = Object.entries(rows).filter(([, r]) => r.pass === false).map(([id]) => id).sort();
    expect(failed).toEqual(['D1', 'Q1', 'Q2', 'Q4', 'R1', 'R2', 'R3', 'RW1', 'RW2', 'W2', 'W3']);
    expect(Number(rows.R2!.measured)).toBe(2);
  });
});

describe('Q3: quoting engine compute p99 <= 1 ms', () => {
  it('meets the target', () => {
    const n = 5_000;
    const times: number[] = [];
    for (let i = 0; i < n; i++) {
      const inv = ((i % 200) - 100) * 500;
      const t = performance.now();
      buildQuotes({ mid: 1 + (i % 7) * 1e-4, sigmaBps: 5 + (i % 30), inventory: inv, bestBid: 0.998, bestAsk: 1.002 }, 'normal');
      times.push(performance.now() - t);
    }
    times.sort((a, b) => a - b);
    expect(times[Math.floor(n * 0.99)]!).toBeLessThanOrEqual(1);
  });
});

describe('W4: no raw keys committed', () => {
  it('finds no private-key-shaped strings in tracked source or config', async () => {
    const { execSync } = await import('node:child_process');
    const files = execSync('git ls-files src config sql', { encoding: 'utf8' }).split('\n').filter(Boolean);
    for (const f of files) {
      const text = readFileSync(f, 'utf8');
      expect(text, f).not.toMatch(/(^|[^0-9a-fA-Fx])(0x)?[0-9a-fA-F]{64}([^0-9a-fA-F]|$)/);
    }
  });
});
