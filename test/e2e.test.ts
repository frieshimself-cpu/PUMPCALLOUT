import { readFileSync } from 'node:fs';
import { describe, expect, it } from 'vitest';
import { PGlite } from '@electric-sql/pglite';
import { startApp, type App, type AppDeps } from '../src/app.js';
import { SimVenue } from '../src/venue/sim.js';
import { ManualClock } from '../src/util/clock.js';
import { ingestTrades } from '../src/ingest/trades.js';
import type { RewardSource } from '../src/rewards/claimLoop.js';
import type { TransferExecutor } from '../src/wallets/fundingLoop.js';
import { DEFAULT_QUOTE_CONFIG as C } from '../src/quoting/engine.js';
import { registry2, HOT1, HOT2 } from './helpers.js';

const SCHEMA = readFileSync(new URL('../sql/disclosure_schema.sql', import.meta.url), 'utf8');
const AUDIT = readFileSync(new URL('../sql/audit_targets.sql', import.meta.url), 'utf8');
const MARKET = 'TOKEN-USDC';
const VENUE = 'example-dex';
const ORGANIC = '0xaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaa';

describe('end to end', () => {
  it('quotes, funds, claims, trips, survives a restart halted, and is audited from the dashboard', { timeout: 60_000 }, async () => {
    const db = new PGlite();
    await db.exec(SCHEMA);
    await db.exec(AUDIT);
    const reg = registry2();
    const clock = new ManualClock(Math.floor(Date.now() / 60_000) * 60_000);
    const venue = new SimVenue(VENUE, clock, C.lotSize, C.tickSize);
    const errors: string[] = [];

    const unclaimed = new Map([[HOT1, 500], [HOT2, 500]]);
    const rewards: RewardSource = {
      pending: async (w) => ({ program: 'maker-rebate', amount: unclaimed.get(w) ?? 0, valueUsd: unclaimed.get(w) ?? 0, epoch: 1, epochEndsAt: clock.now() + 86_400_000 }),
      estimateClaimCost: async () => ({ costUsd: 2, gasPrice: 10 }),
      claim: async (w) => {
        const v = unclaimed.get(w) ?? 0;
        unclaimed.set(w, 0);
        return { txId: `0xclaim-${w.slice(-4)}`, amount: v, valueUsd: v, costUsd: 2 };
      },
    };
    let tx = 0;
    const transfers: TransferExecutor = { submit: async () => `0xfund${++tx}`, propose: async () => `prop${++tx}` };
    const quoteBalance = new Map([[HOT1, 5_000], [HOT2, 20_000]]);

    const deps: AppDeps = {
      registry: reg,
      db,
      kms: { sign: async () => new Uint8Array(65), addressOf: async (k) => ({ k1: HOT1, k2: HOT2 })[k as 'k1' | 'k2'] },
      hotKeys: { [HOT1]: 'k1', [HOT2]: 'k2' },
      venues: { [VENUE]: venue },
      markets: [HOT1, HOT2].map((wallet) => ({
        wallet, baseAsset: 'TOKEN', quoteAsset: 'USDC', allocatedCapitalUsd: 100_000, initial: { inventory: 0, cash: 20_000 },
      })),
      referencePrice: () => 1,
      gasNative: () => 1,
      gasFloorNative: 0.5,
      rewards,
      transfers,
      balances: async () => [HOT1, HOT2].map((address) => ({ address, quoteAsset: 'USDC', quoteUsd: quoteBalance.get(address)!, nativeAsset: 'ETH', native: 1 })),
      nativeUsd: async () => 3_000,
      quoteAsset: 'USDC',
      clock,
      env: {},
      onError: (err, where) => void errors.push(`${where}: ${(err as Error).message}`),
    };

    let app: App = await startApp(deps);
    const feed = async (ms: number) => {
      for (let t = 0; t < ms; t += 100) {
        app.onBook(VENUE, { market: MARKET, bestBid: 0.9995, bestAsk: 1.0005, receivedAt: clock.now() });
        await clock.advance(100);
      }
    };
    const open = (w: string) => venue.openFor(w, MARKET);

    // 1. Both wallets quote two-sided, and never cross each other.
    await feed(70_000);
    for (const w of [HOT1, HOT2]) {
      expect(open(w).filter((o) => o.side === 'bid')).toHaveLength(C.levels);
      expect(open(w).filter((o) => o.side === 'ask')).toHaveLength(C.levels);
    }
    const all = [...venue.open.values()];
    expect(Math.max(...all.filter((o) => o.side === 'bid').map((o) => o.priceTicks))).toBeLessThan(
      Math.min(...all.filter((o) => o.side === 'ask').map((o) => o.priceTicks)),
    );

    // 2. An organic fill, seen independently by the ingester.
    const [bid] = open(HOT1).filter((o) => o.side === 'bid');
    const organic = venue.fill(bid!.venueId, 200, ORGANIC);
    app.onFill(organic);
    await ingestTrades(db, [{ venue: VENUE, tradeId: organic.tradeId, market: MARKET, ts: organic.ts, price: organic.price, baseQty: organic.size, notionalUsd: organic.price * organic.size, maker: HOT1, taker: ORGANIC, takerSide: 'sell' }], 'chain_indexer');
    expect(app.runners.get(HOT1)!.position.inventory).toBe(200);

    // 3. The funding loop ran at 60 s and topped HOT1 up from warm.
    await app.flush();
    expect(app.funding.autoSentToday).toBe(15_000);

    // 4. Feed goes stale: everything comes down; it comes back after the cooldown.
    await clock.advance(4_000);
    await app.flush();
    expect(open(HOT1)).toHaveLength(0);
    expect(open(HOT2)).toHaveLength(0);
    await feed(125_000);
    expect(open(HOT1).length).toBeGreaterThan(0);
    expect(open(HOT2).length).toBeGreaterThan(0);

    // 5. A fill against our own other wallet: HOT1 halts; HOT2 keeps quoting.
    const [ask] = open(HOT1).filter((o) => o.side === 'ask');
    const self = venue.fill(ask!.venueId, 50, HOT2);
    app.onFill(self);
    await ingestTrades(db, [{ venue: VENUE, tradeId: self.tradeId, market: MARKET, ts: self.ts, price: self.price, baseQty: self.size, notionalUsd: self.price * self.size, maker: HOT1, taker: HOT2, takerSide: 'buy' }], 'chain_indexer');
    await feed(70_000);
    expect(app.runners.get(HOT1)!.mode).toBe('halted');
    expect(open(HOT1)).toHaveLength(0);
    expect(open(HOT2).length).toBeGreaterThan(0);

    // 6. Restart: the halt and the day's top-up total come back from the database.
    app.stop();
    await app.flush();
    app = await startApp(deps);
    await feed(2_000);
    expect(app.runners.get(HOT1)!.mode).toBe('halted');
    expect(open(HOT1)).toHaveLength(0);
    expect(app.funding.autoSentToday).toBe(15_000);

    // 7. Operator reset brings HOT1 back.
    app.resetBreaker(HOT1, 'ops-oncall', 'self-trade investigated');
    await feed(2_000);
    expect(open(HOT1).length).toBeGreaterThan(0);
    app.stop();
    await app.flush();

    // 8. The dashboard shows what happened, and the audit view measures it.
    const audit = Object.fromEntries(
      (await db.query<{ id: string; measured: string | null; pass: boolean | null }>('SELECT id, measured, pass FROM disclosure.v_target_audit')).rows.map((r) => [r.id, r]),
    );
    expect(audit.R1).toMatchObject({ measured: '1', pass: false }); // the self-trade is exposed, not hidden
    expect(audit.R2!.pass).toBe(true); // no quoting while halted, including across the restart
    expect(audit.Q4!.pass).toBe(true);
    expect(audit.R3!.pass).toBe(true);
    expect(audit.W2!.pass).toBe(true);
    expect(audit.W3!.pass).toBe(true);
    expect(audit.RW1!.pass).toBe(true);
    expect(audit.RW2!.pass).toBe(true);

    const exceptions = await db.query<{ kind: string; trade_id: string }>('SELECT kind, trade_id FROM disclosure.v_disclosure_exceptions');
    expect(exceptions.rows).toEqual([{ kind: 'self_trade', trade_id: self.tradeId }]);
    const split = await db.query<{ protocol_usd: string; organic_usd: string }>('SELECT protocol_usd, organic_usd FROM disclosure.v_daily_volume_split');
    expect(split.rows.reduce((a, r) => a + Number(r.protocol_usd), 0)).toBeGreaterThan(0);
    const claims = await db.query<{ wallet: string }>('SELECT wallet FROM disclosure.reward_claims ORDER BY wallet');
    expect(claims.rows.map((r) => r.wallet)).toEqual([HOT1, HOT2]);
    const cancels = await db.query<{ breaker: string }>('SELECT DISTINCT breaker FROM disclosure.cancel_all_events ORDER BY breaker');
    expect(cancels.rows.map((r) => r.breaker)).toEqual(['self_trade', 'stale_data']);
    expect(errors).toEqual([]);
  });
});
