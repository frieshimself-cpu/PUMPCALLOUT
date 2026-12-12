import { describe, expect, it } from 'vitest';
import { FundingLoop, type ObservedTransfer, type TransferExecutor } from '../src/wallets/fundingLoop.js';
import type { TransferIntent } from '../src/wallets/funding.js';
import { ManualClock } from '../src/util/clock.js';
import { registry, FUNDING, HOT1, TREASURY, STRANGER } from './helpers.js';

const T = Date.UTC(2026, 11, 12, 12);
const bal = (quoteUsd: number) => [{ address: HOT1, quoteAsset: 'USDC', quoteUsd, nativeAsset: 'ETH', native: 1 }];

function setup(onSubmit?: (i: TransferIntent, txId: string) => Promise<void>) {
  const clock = new ManualClock(T);
  const recorded: { txId: string; t: TransferIntent }[] = [];
  const unexpected: string[] = [];
  const flows: [string, number][] = [];
  let n = 0;
  const executor: TransferExecutor = {
    submit: async (i) => {
      const txId = `0xtx${++n}`;
      await onSubmit?.(i, txId);
      return txId;
    },
    propose: async () => `prop${++n}`,
  };
  const loop = new FundingLoop(
    registry(), executor,
    { recordTransfer: async (txId, _ts, t) => void recorded.push({ txId, t }) },
    { onUnexpectedOutflow: (w) => void unexpected.push(w), onCapitalFlow: (w, _a, amt) => void flows.push([w, amt]) },
    clock, 'USDC',
  );
  return { clock, loop, recorded, unexpected, flows };
}
const obs = (p: Partial<ObservedTransfer>): ObservedTransfer => ({ txId: '0xobs', ts: T, from: FUNDING, to: HOT1, asset: 'USDC', amount: 1, amountUsd: 1, ...p });

describe('FundingLoop', () => {
  it('executes auto top-ups, records them, and counts them against the daily cap', async () => {
    const s = setup();
    const r = await s.loop.run(bal(4_000), 3_000);
    expect(r.executed).toHaveLength(1);
    expect(s.recorded[0]!.t).toMatchObject({ from: FUNDING, to: HOT1, amountUsd: 16_000, decision: { kind: 'auto' } });
    expect(s.loop.autoSentToday).toBe(16_000);
  });

  it('does not repeat a top-up while the previous one has not been seen landing', async () => {
    const s = setup();
    expect((await s.loop.run(bal(4_000), 3_000)).executed).toHaveLength(1);
    expect((await s.loop.run(bal(4_000), 3_000))).toMatchObject({ executed: [], skippedInflight: 1 });
    await s.loop.observeTransfer(obs({ txId: '0xtx1', amount: 16_000, amountUsd: 16_000 }));
    expect((await s.loop.run(bal(4_000), 3_000)).executed).toHaveLength(1);
    await s.clock.advance(31 * 60_000);
    expect((await s.loop.run(bal(4_000), 3_000)).executed).toHaveLength(1);
    expect(s.loop.autoSentToday).toBe(48_000);
  });

  it('raises one proposal per co-sign route until it executes, then records it', async () => {
    const s = setup();
    s.loop.seedSentToday(95_000);
    expect((await s.loop.run(bal(4_000), 3_000)).proposed).toHaveLength(1);
    expect((await s.loop.run(bal(4_000), 3_000)).proposed).toHaveLength(0);
    await s.loop.observeTransfer(obs({ txId: '0xcosigned', amount: 16_000, amountUsd: 16_000 }));
    expect(s.recorded.at(-1)).toMatchObject({ txId: '0xcosigned', t: { decision: { kind: 'cosign' }, purpose: 'top_up' } });
    expect(s.flows).toEqual([[HOT1, 16_000]]);
    expect((await s.loop.run(bal(4_000), 3_000)).proposed).toHaveLength(1);
  });

  it('flags hot-wallet outflows it did not initiate', async () => {
    const s = setup();
    await s.loop.observeTransfer(obs({ from: HOT1, to: STRANGER, amount: 5_000, amountUsd: 5_000 }));
    await s.loop.observeTransfer(obs({ from: HOT1, to: FUNDING, txId: '0xother', amount: 5_000, amountUsd: 5_000 }));
    expect(s.unexpected).toEqual([HOT1, HOT1]);
    expect(s.recorded).toHaveLength(0);
  });

  it('does not flag or double-record its own sweep seen on-chain before submit returns', async () => {
    let loopRef: FundingLoop | undefined;
    const s = setup(async (i, txId) => {
      await loopRef!.observeTransfer(obs({ txId, from: i.from, to: i.to, amount: i.amount, amountUsd: i.amountUsd }));
    });
    loopRef = s.loop;
    await s.loop.run(bal(45_000), 3_000);
    expect(s.unexpected).toEqual([]);
    expect(s.recorded).toHaveLength(1);
    expect(s.recorded[0]!.t.purpose).toBe('sweep');
    expect(s.flows).toEqual([[HOT1, -25_000]]);
  });

  it('resets the daily counter at the UTC day boundary', async () => {
    const s = setup();
    s.loop.seedSentToday(90_000);
    await s.clock.advance(13 * 3_600_000);
    expect(s.loop.autoSentToday).toBe(0);
  });

  it('records co-signed treasury movements with the treasury purpose', async () => {
    const s = setup();
    await s.loop.observeTransfer(obs({ txId: '0xtreas', from: TREASURY, to: FUNDING, amount: 1e6, amountUsd: 1e6 }));
    expect(s.recorded[0]!.t).toMatchObject({ purpose: 'treasury', decision: { kind: 'cosign' } });
  });
});
