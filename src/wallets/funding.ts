/**
 * Funding planner: keeps every hot wallet between a floor and a ceiling.
 *
 *   quote balance < floorUsd    -> top up from warm funding to targetUsd
 *   quote balance > ceilingUsd  -> sweep the excess above targetUsd back to warm
 *   gas balance   < gasFloor    -> top up native gas to gasTarget
 *
 * Planning is pure. Each intent carries the policy decision; the executor
 * submits 'auto' intents and queues 'cosign' intents as multisig proposals.
 */
import type { WalletRegistry } from './registry.js';
import { evaluateTransfer, type Decision, type FundingLimits, DEFAULT_FUNDING_LIMITS } from './policy.js';

export interface FundingTargets {
  floorUsd: number;
  targetUsd: number;
  ceilingUsd: number;
  gasFloorNative: number;
  gasTargetNative: number;
}

export const DEFAULT_FUNDING_TARGETS: FundingTargets = {
  floorUsd: 10_000,
  targetUsd: 20_000,
  ceilingUsd: 30_000,
  gasFloorNative: 0.5,
  gasTargetNative: 2,
};

export interface HotBalance {
  address: string;
  quoteAsset: string;
  quoteUsd: number;
  nativeAsset: string;
  native: number;
}

export interface TransferIntent {
  from: string;
  to: string;
  asset: string;
  amount: number;
  amountUsd: number;
  purpose: 'top_up' | 'sweep' | 'gas_top_up' | 'treasury' | 'reward_forward';
  decision: Decision;
}

export function planFunding(
  registry: WalletRegistry,
  balances: HotBalance[],
  nativeUsdPrice: number,
  autoSentTodayUsd: number,
  targets: FundingTargets = DEFAULT_FUNDING_TARGETS,
  limits: FundingLimits = DEFAULT_FUNDING_LIMITS,
): TransferIntent[] {
  if (!(targets.floorUsd < targets.targetUsd && targets.targetUsd < targets.ceilingUsd)) {
    throw new Error('funding targets must satisfy floor < target < ceiling');
  }
  const funding = registry.one('funding').address;
  const intents: TransferIntent[] = [];
  let sentToday = autoSentTodayUsd;

  const push = (intent: Omit<TransferIntent, 'decision'>) => {
    const decision = evaluateTransfer(registry, intent, sentToday, limits);
    if (decision.kind === 'auto' && intent.from === funding) sentToday += intent.amountUsd;
    intents.push({ ...intent, decision });
  };

  for (const b of balances) {
    const hot = registry.requireActive(b.address, { tier: 'hot', role: 'market_maker' }).address;
    if (b.quoteUsd < targets.floorUsd) {
      const amt = targets.targetUsd - b.quoteUsd;
      push({ from: funding, to: hot, asset: b.quoteAsset, amount: amt, amountUsd: amt, purpose: 'top_up' });
    } else if (b.quoteUsd > targets.ceilingUsd) {
      const amt = b.quoteUsd - targets.targetUsd;
      push({ from: hot, to: funding, asset: b.quoteAsset, amount: amt, amountUsd: amt, purpose: 'sweep' });
    }
    if (b.native < targets.gasFloorNative) {
      const amt = targets.gasTargetNative - b.native;
      push({ from: funding, to: hot, asset: b.nativeAsset, amount: amt, amountUsd: amt * nativeUsdPrice, purpose: 'gas_top_up' });
    }
  }
  return intents;
}
