import { describe, expect, it } from 'vitest';
import { CircuitBreaker, evaluate, worst, RISK_THRESHOLDS as T, type RiskSnapshot, type RiskEventSink } from '../src/risk/breakers.js';

const NOW = 1_000_000_000;
const ok: RiskSnapshot = {
  now: NOW,
  wallet: 'w1',
  inventoryRatio: 0.1,
  pnl24hUsd: 0,
  allocatedCapitalUsd: 100_000,
  mid: 1,
  mid1mAgo: 1,
  mid5mAgo: 1,
  referencePrice: 1,
  lastBookUpdateAt: NOW - 100,
  fills10s: { bid: 0, ask: 0 },
  errors60s: 0,
  gasNative: 1,
  gasFloorNative: 0.5,
  selfTradeFills: 0,
  unexpectedOutflows: 0,
};
const mode = (patch: Partial<RiskSnapshot>) => worst(evaluate({ ...ok, ...patch }));
/** Snapshot at a later time with a fresh book, so only the patched fields trip. */
const at = (t: number, patch: Partial<RiskSnapshot> = {}): RiskSnapshot => ({ ...ok, now: t, lastBookUpdateAt: t - 100, ...patch });

describe('evaluate: explicit thresholds', () => {
  it('normal when clear', () => expect(mode({})).toBe('normal'));
  it.each([
    ['inventory 0.89', { inventoryRatio: 0.89 }, 'normal'],
    ['inventory 0.90', { inventoryRatio: -0.9 }, 'reduce_only'],
    ['inventory 1.00', { inventoryRatio: 1 }, 'halted'],
    ['drawdown 2%', { pnl24hUsd: -2_000 }, 'reduce_only'],
    ['drawdown 4%', { pnl24hUsd: -4_000 }, 'halted'],
    ['1m move 3%', { mid1mAgo: 1 / 1.03 }, 'paused'],
    ['5m move 8%', { mid5mAgo: 1 / 1.08 }, 'halted'],
    ['oracle 75bps', { referencePrice: 1 / 1.0076 }, 'widen'],
    ['oracle 150bps', { referencePrice: 1 / 1.0151 }, 'paused'],
    ['book 3s old', { lastBookUpdateAt: NOW - 3_000 }, 'paused'],
    ['book 10s old', { lastBookUpdateAt: NOW - 10_000 }, 'halted'],
    ['10 same-side fills', { fills10s: { bid: 10, ask: 0 } }, 'widen'],
    ['20 same-side fills', { fills10s: { bid: 0, ask: 20 } }, 'paused'],
    ['5 errors', { errors60s: 5 }, 'paused'],
    ['20 errors', { errors60s: 20 }, 'halted'],
    ['gas below floor', { gasNative: 0.4 }, 'paused'],
    ['one self-trade', { selfTradeFills: 1 }, 'halted'],
    ['one unexpected outflow', { unexpectedOutflows: 1 }, 'halted'],
  ] as const)('%s -> %s', (_n, patch, expected) => expect(mode(patch)).toBe(expected));
});

describe('CircuitBreaker', () => {
  const sink = () => {
    const events: unknown[] = [];
    const resets: unknown[] = [];
    const s: RiskEventSink = { recordRiskEvent: (e) => void events.push(e), recordRiskReset: (e) => void resets.push(e) };
    return { s, events, resets };
  };

  it('holds a pause for the cooldown, then resumes', () => {
    const { s } = sink();
    const b = new CircuitBreaker('w1', s);
    expect(b.update({ ...ok, errors60s: 5 }).mode).toBe('paused');
    expect(b.update(at(NOW + 60_000)).mode).toBe('paused');
    expect(b.update(at(NOW + T.pauseCooldownMs)).mode).toBe('normal');
  });

  it('latches a halt until an attributed reset', () => {
    const { s, resets } = sink();
    const b = new CircuitBreaker('w1', s);
    expect(b.update({ ...ok, selfTradeFills: 1 }).mode).toBe('halted');
    expect(b.update(at(NOW + 3_600_000)).mode).toBe('halted');
    expect(() => b.reset('', 'x', NOW)).toThrow();
    b.reset('ops-oncall', 'root-caused STP gap on venue', NOW + 3_600_000);
    expect(resets).toHaveLength(1);
    expect(b.update(at(NOW + 3_600_001)).mode).toBe('normal');
  });

  it('records each trip once, not every tick', () => {
    const { s, events } = sink();
    const b = new CircuitBreaker('w1', s);
    for (let i = 0; i < 5; i++) b.update(at(NOW + i, { referencePrice: 1 / 1.008 }));
    expect(events).toHaveLength(1);
  });
});
