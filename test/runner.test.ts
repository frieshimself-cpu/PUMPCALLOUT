import { describe, expect, it } from 'vitest';
import { StrategyRunner, type RunnerSink } from '../src/trading/runner.js';
import { OwnOrderBook } from '../src/trading/orderManager.js';
import { CircuitBreaker, type RiskEventSink } from '../src/risk/breakers.js';
import { DEFAULT_QUOTE_CONFIG as C } from '../src/quoting/engine.js';
import { SimVenue } from '../src/venue/sim.js';
import { ManualClock, every } from '../src/util/clock.js';
import { registry2, stubSigner, HOT1, HOT2 } from './helpers.js';

const T = Date.UTC(2026, 11, 12, 12);
const MARKET = 'TOKEN-USDC';

function memSink() {
  const rows = { quotes: [] as unknown[][], latency: [] as unknown[][], cancels: [] as unknown[][], inventory: [] as unknown[][], risk: [] as unknown[], resets: [] as unknown[] };
  const sink: RunnerSink & RiskEventSink = {
    recordQuoteStats: async (...a) => void rows.quotes.push(a),
    recordLatency: async (...a) => void rows.latency.push(a),
    recordCancelAll: async (...a) => void rows.cancels.push(a),
    recordInventory: async (...a) => void rows.inventory.push(a),
    recordRiskEvent: (e) => void rows.risk.push(e),
    recordRiskReset: (e) => void rows.resets.push(e),
  };
  return { sink, rows };
}

function setup(inventory = 0) {
  const reg = registry2();
  const clock = new ManualClock(T);
  const venue = new SimVenue('dex', clock, C.lotSize, C.tickSize);
  const { sink, rows } = memSink();
  const breaker = new CircuitBreaker(HOT1, sink);
  const runner = new StrategyRunner({
    registry: reg, entry: reg.requireActive(HOT1), market: MARKET, baseAsset: 'TOKEN', quoteAsset: 'USDC',
    venue, signer: stubSigner(reg, HOT1), ownBook: new OwnOrderBook(), breaker, quoteConfig: C,
    allocatedCapitalUsd: 100_000, initial: { inventory, cash: 50_000 },
    referencePrice: () => 1, gas: () => ({ native: 1, floor: 0.5 }), sink, clock,
  });
  const stopHb = every(clock, 100, () => runner.heartbeat());
  let mid = 1;
  const book = () => runner.onBook({ market: MARKET, bestBid: mid - 0.0005, bestAsk: mid + 0.0005, receivedAt: clock.now() });
  /** Feed a book every 100 ms for `ms`. */
  const feed = async (ms: number) => {
    for (let t = 0; t < ms; t += 100) {
      book();
      await clock.advance(100);
    }
  };
  return { reg, clock, venue, runner, breaker, rows, feed, setMid: (m: number) => (mid = m), stopHb };
}

describe('StrategyRunner', () => {
  it('quotes both sides on the first book and records per-minute stats', async () => {
    const s = setup();
    await s.feed(130_000);
    await s.runner.flush();
    const open = s.venue.openFor(HOT1, MARKET);
    expect(open.filter((o) => o.side === 'bid')).toHaveLength(C.levels);
    expect(open.filter((o) => o.side === 'ask')).toHaveLength(C.levels);
    const fullMinute = s.rows.quotes.find((r) => r[0] === T + 60_000)!;
    expect(fullMinute[3]).toBe(60);
    expect(fullMinute[4]).toBeGreaterThan(30);
    expect(s.rows.latency.length).toBeGreaterThan(0);
    expect(s.rows.inventory.length).toBeGreaterThan(0);
    s.stopHb();
  });

  it('cancels everything when the feed goes stale, within the R3 budget, and resumes after cooldown', async () => {
    const s = setup();
    await s.feed(1_000);
    await s.clock.advance(3_500);
    await s.runner.flush();
    expect(s.runner.mode).toBe('paused');
    expect(s.venue.openFor(HOT1, MARKET)).toHaveLength(0);
    expect(s.rows.cancels).toHaveLength(1);
    const [, , , breaker, latencyMs] = s.rows.cancels[0]!;
    expect(breaker).toBe('stale_data');
    expect(latencyMs).toBeLessThanOrEqual(100);
    await s.feed(125_000);
    expect(s.runner.mode).toBe('normal');
    expect(s.venue.openFor(HOT1, MARKET).length).toBeGreaterThan(0);
    s.stopHb();
  });

  it('halts on a fill against another protocol wallet and stays down until reset', async () => {
    const s = setup();
    await s.feed(1_000);
    const [ask] = s.venue.openFor(HOT1, MARKET).filter((o) => o.side === 'ask');
    s.runner.onFill(s.venue.fill(ask!.venueId, 10, HOT2));
    await s.runner.flush();
    expect(s.runner.mode).toBe('halted');
    expect(s.venue.openFor(HOT1, MARKET)).toHaveLength(0);
    await s.feed(10_000);
    expect(s.venue.openFor(HOT1, MARKET)).toHaveLength(0);
    s.runner.resetBreaker('ops', 'investigated');
    await s.feed(1_000);
    expect(s.venue.openFor(HOT1, MARKET).length).toBeGreaterThan(0);
    s.stopHb();
  });

  it('tracks inventory from fills and stops bidding when long past the stop band', async () => {
    const s = setup(0.95 * C.maxInventory);
    await s.feed(1_000);
    const open = s.venue.openFor(HOT1, MARKET);
    expect(open.filter((o) => o.side === 'bid')).toHaveLength(0);
    expect(open.filter((o) => o.side === 'ask').length).toBeGreaterThan(0);
    const [ask] = open.filter((o) => o.side === 'ask');
    s.runner.onFill(s.venue.fill(ask!.venueId, 500, '0xorganic00000000000000000000000000000000'));
    expect(s.runner.position.inventory).toBe(0.95 * C.maxInventory - 500);
    s.stopHb();
  });

  it('measures 24h drawdown net of capital flows', async () => {
    const s = setup();
    await s.feed(1_000);
    s.runner.applyCapitalFlow(20_000);
    expect(s.runner.position.pnl(1)).toBeCloseTo(0, 6);
    s.stopHb();
  });
});
