import { describe, expect, it } from 'vitest';
import { buildQuotes, removeSelfCrossing, DEFAULT_QUOTE_CONFIG as C, type Quote } from '../src/quoting/engine.js';

const market = (inventory: number, extra = {}) => ({ mid: 1, sigmaBps: 10, inventory, ...extra });
const side = (qs: Quote[], s: 'bid' | 'ask') => qs.filter((q) => q.side === s);
const total = (qs: Quote[]) => qs.reduce((a, q) => a + q.size, 0);

describe('quoting engine', () => {
  it('quotes a symmetric ladder when flat', () => {
    const r = buildQuotes(market(0), 'normal');
    expect(r.band).toBe('neutral');
    expect(side(r.quotes, 'bid')).toHaveLength(C.levels);
    expect(side(r.quotes, 'ask')).toHaveLength(C.levels);
    expect(r.halfSpreadBps).toBe(C.minHalfSpreadBps + C.feeBps);
    const [b0] = side(r.quotes, 'bid');
    const [a0] = side(r.quotes, 'ask');
    expect(b0!.price).toBeLessThan(1);
    expect(a0!.price).toBeGreaterThan(1);
    expect(b0!.size).toBe(C.baseSize);
    expect(side(r.quotes, 'bid')[1]!.size).toBe(C.baseSize * C.sizeDecay);
  });

  it('widens with volatility', () => {
    expect(buildQuotes(market(0, { sigmaBps: 100 }), 'normal').halfSpreadBps).toBe(50 + C.feeBps);
  });

  it('skews reservation and sizes when long', () => {
    const r = buildQuotes(market(0.4 * C.maxInventory), 'normal');
    expect(r.band).toBe('skew');
    expect(r.reservation).toBeLessThan(1);
    expect(total(side(r.quotes, 'bid'))).toBeLessThan(total(side(r.quotes, 'ask')));
  });

  it('quotes only the outermost adding level in the reduce band', () => {
    const r = buildQuotes(market(-0.7 * C.maxInventory), 'normal');
    expect(r.band).toBe('reduce');
    const asks = side(r.quotes, 'ask');
    expect(asks).toHaveLength(1);
    expect(asks[0]!.level).toBe(C.levels - 1);
    expect(side(r.quotes, 'bid')).toHaveLength(C.levels);
  });

  it('stops the adding side at the stop band and in reduce_only mode', () => {
    expect(side(buildQuotes(market(0.95 * C.maxInventory), 'normal').quotes, 'bid')).toHaveLength(0);
    expect(side(buildQuotes(market(0.1 * C.maxInventory), 'reduce_only').quotes, 'bid')).toHaveLength(0);
    expect(side(buildQuotes(market(0.1 * C.maxInventory), 'reduce_only').quotes, 'ask').length).toBeGreaterThan(0);
  });

  it('caps adding size to inventory headroom', () => {
    const r = buildQuotes(market(0.2 * C.maxInventory), 'normal', { ...C, baseSize: 30_000, sizeDecay: 1 });
    expect(total(side(r.quotes, 'bid'))).toBeLessThanOrEqual(0.8 * C.maxInventory);
  });

  it('widens in widen mode and quotes nothing when paused or halted', () => {
    expect(buildQuotes(market(0), 'widen').halfSpreadBps).toBe((C.minHalfSpreadBps + C.feeBps) * C.widenMult);
    expect(buildQuotes(market(0), 'paused').quotes).toEqual([]);
    expect(buildQuotes(market(0), 'halted').quotes).toEqual([]);
  });

  it('never crosses the book (post-only)', () => {
    const r = buildQuotes(market(-C.maxInventory, { bestBid: 0.999, bestAsk: 1.0001 }), 'normal');
    for (const q of side(r.quotes, 'bid')) expect(q.price).toBeLessThan(1.0001);
  });

  it('rounds to tick and lot', () => {
    for (const q of buildQuotes(market(1234), 'normal').quotes) {
      expect(Number.isInteger(q.priceTicks)).toBe(true);
      expect(Number.isInteger(q.sizeLots)).toBe(true);
    }
  });

  it('removes quotes that would self-trade with another protocol wallet', () => {
    const { quotes } = buildQuotes(market(0), 'normal');
    const bestBid = Math.max(...side(quotes, 'bid').map((q) => q.priceTicks));
    const kept = removeSelfCrossing(quotes, 'me', [{ wallet: 'other', side: 'ask', priceTicks: bestBid }]);
    expect(side(kept, 'bid').every((q) => q.priceTicks < bestBid)).toBe(true);
    expect(removeSelfCrossing(quotes, 'me', [{ wallet: 'me', side: 'ask', priceTicks: bestBid }])).toHaveLength(quotes.length);
  });
});
