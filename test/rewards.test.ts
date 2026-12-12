import { describe, expect, it } from 'vitest';
import { ClaimLoop, decideClaim, DEFAULT_CLAIM_CONFIG as C, type Clock, type RewardSource } from '../src/rewards/claimLoop.js';
import { registry, HOT1, REWARDS } from './helpers.js';

const NOW = Date.UTC(2026, 11, 12, 12);
const DAY = 86_400_000;
const pending = (valueUsd: number, extra = {}) => ({ program: 'maker-rebate', amount: valueUsd, valueUsd, epoch: 7, epochEndsAt: NOW + DAY, ...extra });
const cost = (costUsd: number, gasPrice = 10) => ({ costUsd, gasPrice });
const fresh = { lastClaimAt: NOW - DAY, consecutiveFailures: 0 };

describe('decideClaim', () => {
  it('claims when value clears both the floor and the cost multiple', () => {
    expect(decideClaim(pending(100), cost(5), fresh, NOW, 'normal').action).toBe('claim');
  });
  it('waits below the cost multiple', () => {
    expect(decideClaim(pending(100), cost(20), fresh, NOW, 'normal')).toMatchObject({ action: 'wait', nextCheckAt: NOW + C.pollIntervalMs });
  });
  it('never claims at a loss, even when overdue', () => {
    expect(decideClaim(pending(5), cost(6), { ...fresh, lastClaimAt: NOW - 30 * DAY }, NOW, 'normal').action).toBe('wait');
  });
  it('claims small amounts once overdue', () => {
    expect(decideClaim(pending(10), cost(5), { ...fresh, lastClaimAt: NOW - 8 * DAY }, NOW, 'normal')).toMatchObject({ action: 'claim', reason: 'max interval reached' });
  });
  it('waits for epoch end plus settle delay when the epoch is about to close', () => {
    const d = decideClaim(pending(1000, { epochEndsAt: NOW + 5 * 60_000 }), cost(1), fresh, NOW, 'normal');
    expect(d).toMatchObject({ action: 'wait', nextCheckAt: NOW + 5 * 60_000 + C.settleDelayMs });
  });
  it('waits until claimable', () => {
    const d = decideClaim(pending(1000, { claimableAt: NOW + DAY }), cost(1), fresh, NOW, 'normal');
    expect(d.nextCheckAt).toBe(NOW + DAY + C.settleDelayMs);
  });
  it('waits out high gas unless overdue', () => {
    expect(decideClaim(pending(1000), cost(1, 200), fresh, NOW, 'normal').action).toBe('wait');
    expect(decideClaim(pending(1000), cost(1, 200), { ...fresh, lastClaimAt: NOW - 8 * DAY }, NOW, 'normal').action).toBe('claim');
  });
  it('does not claim from a halted wallet', () => {
    expect(decideClaim(pending(1000), cost(1), fresh, NOW, 'halted').action).toBe('wait');
  });
});

describe('ClaimLoop', () => {
  const manualClock = (): Clock & { t: number } => ({ t: NOW, now() { return this.t; }, schedule: () => () => {} });

  it('claims to the registered receiver, records it, and backs off on failure', async () => {
    const claims: unknown[] = [];
    let fail = false;
    const source: RewardSource = {
      pending: async () => pending(500),
      estimateClaimCost: async () => cost(2),
      claim: async (wallet, receiver, key) => {
        if (fail) throw new Error('rpc down');
        expect(receiver).toBe(REWARDS);
        expect(key).toMatch(new RegExp(`^claim:${HOT1}:e7:`));
        return { txId: '0xabc', amount: 500, valueUsd: 500, costUsd: 2 };
      },
    };
    const clock = manualClock();
    const loop = new ClaimLoop(registry(), source, { recordRewardClaim: (c) => void claims.push(c) }, () => 'normal', C, clock);

    expect((await loop.tick(HOT1)).action).toBe('claim');
    expect(claims).toEqual([expect.objectContaining({ wallet: HOT1, receiver: REWARDS, txId: '0xabc', epoch: 7 })]);

    fail = true;
    const d1 = await loop.tick(HOT1);
    const d2 = await loop.tick(HOT1);
    expect(d1.nextCheckAt - NOW).toBe(2 * C.pollIntervalMs);
    expect(d2.nextCheckAt - NOW).toBe(4 * C.pollIntervalMs);
  });

  it('stops claiming for a wallet that is not registered', async () => {
    const source: RewardSource = {
      pending: async () => pending(500),
      estimateClaimCost: async () => cost(2),
      claim: async () => { throw new Error('should not be called'); },
    };
    const loop = new ClaimLoop(registry(), source, { recordRewardClaim: () => {} }, () => 'normal', C, manualClock());
    const d = await loop.tick('0x9999999999999999999999999999999999999999');
    expect(d.reason).toMatch(/not in the public registry/);
  });
});
