import { describe, expect, it } from 'vitest';
import { OrderManager, OwnOrderBook } from '../src/trading/orderManager.js';
import { buildQuotes, DEFAULT_QUOTE_CONFIG as C } from '../src/quoting/engine.js';
import { SimVenue } from '../src/venue/sim.js';
import { ManualClock } from '../src/util/clock.js';
import { registry2, stubSigner, HOT1, HOT2 } from './helpers.js';

const T = Date.UTC(2026, 11, 12, 12);

function setup() {
  const reg = registry2();
  const clock = new ManualClock(T);
  const venue = new SimVenue('dex', clock, C.lotSize, C.tickSize);
  const book = new OwnOrderBook();
  const errors: unknown[] = [];
  const om = new OrderManager(HOT1, 'TOKEN-USDC', venue, stubSigner(reg, HOT1), book, clock, C.lotSize, C.tickSize, (e) => errors.push(e));
  return { reg, clock, venue, book, om, errors };
}
const ladder = (mid = 1, inventory = 0) => buildQuotes({ mid, sigmaBps: 10, inventory }, 'normal').quotes;

describe('OrderManager', () => {
  it('places the full ladder, then sends nothing when it is unchanged', async () => {
    const { venue, om } = setup();
    await om.update(ladder(), null);
    expect(venue.openFor(HOT1, 'TOKEN-USDC')).toHaveLength(2 * C.levels);
    const calls = venue.calls.length;
    await om.update(ladder(), null);
    expect(venue.calls.length).toBe(calls);
  });

  it('replaces only levels whose price or size changed', async () => {
    const { venue, om } = setup();
    await om.update(ladder(1), null);
    venue.calls.length = 0;
    await om.update(ladder(1.001), null);
    const cancel = venue.calls.find((c) => c.kind === 'cancel');
    const place = venue.calls.find((c) => c.kind === 'place');
    expect(venue.calls.map((c) => c.kind)).toEqual(['cancel', 'place']);
    expect(cancel!.n).toBe(place!.n);
    expect(venue.openFor(HOT1, 'TOKEN-USDC')).toHaveLength(2 * C.levels);
  });

  it('records send latency from the triggering book', async () => {
    const { clock, om } = setup();
    await om.update(ladder(), clock.now() - 7);
    expect(om.sendLatencies).toEqual([7]);
  });

  it('coalesces updates that arrive while one is in flight', async () => {
    const { venue, om } = setup();
    const a = om.update(ladder(1), null);
    void om.update(ladder(1.01), null);
    void om.update(ladder(1.02), null);
    await a;
    const placed = venue.openFor(HOT1, 'TOKEN-USDC');
    const mids = buildQuotes({ mid: 1.02, sigmaBps: 10, inventory: 0 }, 'normal').quotes.map((q) => q.priceTicks).sort();
    expect(placed.map((o) => o.priceTicks).sort()).toEqual(mids);
    expect(venue.calls.filter((c) => c.kind === 'place')).toHaveLength(2);
  });

  it('cancelAll freezes, and takes down a placement that was in flight', async () => {
    const { venue, om, clock } = setup();
    const inflight = om.update(ladder(), null);
    const { latencyMs, done } = om.cancelAll(clock.now() - 3);
    expect(latencyMs).toBe(3);
    await inflight;
    expect(await done).toBe(true);
    expect(venue.openFor(HOT1, 'TOKEN-USDC')).toHaveLength(0);
    await om.update(ladder(), null);
    expect(venue.openFor(HOT1, 'TOKEN-USDC')).toHaveLength(0);
    om.unfreeze();
    await om.update(ladder(), null);
    expect(venue.openFor(HOT1, 'TOKEN-USDC')).toHaveLength(2 * C.levels);
  });

  it('retries cancelAll and reports failures', async () => {
    const { venue, om, errors, clock } = setup();
    await om.update(ladder(), null);
    venue.failNext = 2;
    expect(await om.cancelAll(clock.now()).done).toBe(true);
    expect(errors).toHaveLength(2);
    venue.failNext = 3;
    expect(await om.cancelAll(clock.now()).done).toBe(false);
  });

  it('re-checks self-trade prevention against other wallets right before placing', async () => {
    const { book, venue, om } = setup();
    const q = ladder();
    const bestBid = Math.max(...q.filter((x) => x.side === 'bid').map((x) => x.priceTicks));
    book.set('TOKEN-USDC', HOT2, [{ wallet: HOT2, side: 'ask', priceTicks: bestBid }]);
    await om.update(q, null);
    const bids = venue.openFor(HOT1, 'TOKEN-USDC').filter((o) => o.side === 'bid');
    expect(bids.every((o) => o.priceTicks < bestBid)).toBe(true);
    expect(bids).toHaveLength(C.levels - 1);
  });

  it('reports rejects as errors and tracks partial fills', async () => {
    const { venue, om, errors } = setup();
    venue.rejectNext = 1;
    await om.update(ladder(), null);
    expect(errors).toHaveLength(1);
    const [o] = venue.openFor(HOT1, 'TOKEN-USDC');
    const f = venue.fill(o!.venueId, 100, '0xabc');
    om.onFill(f);
    const venueDepth = venue.openFor(HOT1, 'TOKEN-USDC').reduce((a, x) => a + x.priceTicks * C.tickSize * x.remainingLots * C.lotSize, 0);
    expect(f.sizeLots).toBe(100);
    expect(om.summary(1).depthUsd).toBeCloseTo(venueDepth, 6);
  });
});
