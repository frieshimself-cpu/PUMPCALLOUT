/**
 * Reward claim loop.
 *
 * For each registered market-maker wallet, decide on a schedule whether to
 * claim accrued rewards (maker rebates, liquidity incentives) into the
 * registered reward_receiver wallet. Claims are recorded for disclosure.
 *
 * Timing rules, evaluated in order:
 *   1. halted wallet                          -> wait
 *   2. rewards not yet claimable              -> wait until claimableAt + settle delay
 *   3. value <= claim cost                    -> wait (never claim at a loss)
 *   4. epoch ends within one poll interval    -> wait until epoch end + settle delay (batch the epoch)
 *   5. gas above ceiling and not overdue      -> wait
 *   6. value >= minValueUsd and >= cost * minCostMultiple -> claim
 *   7. overdue (>= maxIntervalMs since last claim)        -> claim
 *   8. otherwise                              -> wait one poll interval
 * After a failed claim, the next check backs off exponentially, capped.
 */
import type { WalletRegistry } from '../wallets/registry.js';
import type { RiskMode } from '../risk/breakers.js';

export interface PendingRewards {
  program: string;
  amount: number;
  valueUsd: number;
  epoch: number;
  epochEndsAt: number;
  claimableAt?: number;
}

export interface ClaimCost {
  costUsd: number;
  gasPrice: number;
}

export interface ClaimReceipt {
  txId: string;
  amount: number;
  valueUsd: number;
  costUsd: number;
}

export interface RewardSource {
  pending(wallet: string): Promise<PendingRewards>;
  estimateClaimCost(wallet: string): Promise<ClaimCost>;
  /** Must be idempotent on idempotencyKey. Must pay out to `receiver`. */
  claim(wallet: string, receiver: string, idempotencyKey: string): Promise<ClaimReceipt>;
}

export interface ClaimConfig {
  minValueUsd: number;
  minCostMultiple: number;
  maxIntervalMs: number;
  gasPriceCeiling: number;
  settleDelayMs: number;
  pollIntervalMs: number;
  maxBackoffMs: number;
}

const MIN = 60_000;
const HOUR = 60 * MIN;
export const DEFAULT_CLAIM_CONFIG: ClaimConfig = {
  minValueUsd: 50,
  minCostMultiple: 10,
  maxIntervalMs: 7 * 24 * HOUR,
  gasPriceCeiling: 50,
  settleDelayMs: 10 * MIN,
  pollIntervalMs: 15 * MIN,
  maxBackoffMs: 6 * HOUR,
};

export interface ClaimState {
  lastClaimAt: number | null;
  consecutiveFailures: number;
}

export type ClaimDecision = { action: 'claim' | 'wait'; reason: string; nextCheckAt: number };

export function decideClaim(
  p: PendingRewards,
  cost: ClaimCost,
  state: ClaimState,
  now: number,
  mode: RiskMode,
  cfg: ClaimConfig = DEFAULT_CLAIM_CONFIG,
): ClaimDecision {
  const poll = now + cfg.pollIntervalMs;
  const wait = (reason: string, at = poll): ClaimDecision => ({ action: 'wait', reason, nextCheckAt: at });

  if (mode === 'halted') return wait('wallet halted');
  if (p.claimableAt !== undefined && now < p.claimableAt) return wait('not yet claimable', p.claimableAt + cfg.settleDelayMs);
  if (p.valueUsd <= cost.costUsd) return wait(`value $${p.valueUsd.toFixed(2)} <= cost $${cost.costUsd.toFixed(2)}`);

  const overdue = state.lastClaimAt !== null && now - state.lastClaimAt >= cfg.maxIntervalMs;
  if (!overdue && now < p.epochEndsAt && p.epochEndsAt - now <= cfg.pollIntervalMs) {
    return wait(`epoch ${p.epoch} ends soon; batching`, p.epochEndsAt + cfg.settleDelayMs);
  }
  if (!overdue && cost.gasPrice > cfg.gasPriceCeiling) return wait(`gas ${cost.gasPrice} above ceiling ${cfg.gasPriceCeiling}`);

  if (p.valueUsd >= cfg.minValueUsd && p.valueUsd >= cost.costUsd * cfg.minCostMultiple) {
    return { action: 'claim', reason: 'economic threshold met', nextCheckAt: poll };
  }
  if (overdue) return { action: 'claim', reason: 'max interval reached', nextCheckAt: poll };
  return wait('below threshold');
}

export interface RewardClaimSink {
  recordRewardClaim(c: {
    ts: number;
    wallet: string;
    receiver: string;
    program: string;
    epoch: number;
    txId: string;
    amount: number;
    valueUsd: number;
    costUsd: number;
    reason: string;
  }): void | Promise<void>;
}

export interface Clock {
  now(): number;
  schedule(fn: () => void, delayMs: number): () => void;
}

export const systemClock: Clock = {
  now: () => Date.now(),
  schedule: (fn, ms) => {
    const t = setTimeout(fn, Math.max(0, ms));
    return () => clearTimeout(t);
  },
};

export class ClaimLoop {
  private readonly state = new Map<string, ClaimState>();
  private readonly cancels = new Map<string, () => void>();
  private running = false;

  constructor(
    private readonly registry: WalletRegistry,
    private readonly source: RewardSource,
    private readonly sink: RewardClaimSink,
    private readonly riskModeOf: (wallet: string) => RiskMode,
    private readonly cfg: ClaimConfig = DEFAULT_CLAIM_CONFIG,
    private readonly clock: Clock = systemClock,
  ) {}

  start(): void {
    if (this.running) return;
    this.running = true;
    const wallets = this.registry.active({ role: 'market_maker' });
    // Stagger first checks evenly across one poll interval so claims don't all land at once.
    wallets.forEach((w, i) => {
      this.state.set(w.address, { lastClaimAt: null, consecutiveFailures: 0 });
      this.scheduleAt(w.address, this.clock.now() + Math.floor((i * this.cfg.pollIntervalMs) / wallets.length));
    });
  }

  stop(): void {
    this.running = false;
    for (const cancel of this.cancels.values()) cancel();
    this.cancels.clear();
  }

  private scheduleAt(wallet: string, at: number): void {
    if (!this.running) return;
    this.cancels.get(wallet)?.();
    this.cancels.set(wallet, this.clock.schedule(() => void this.tick(wallet), at - this.clock.now()));
  }

  /** One evaluation for one wallet. Public so it can be driven directly in tests and ops tooling. */
  async tick(wallet: string): Promise<ClaimDecision> {
    const st = this.state.get(wallet) ?? { lastClaimAt: null, consecutiveFailures: 0 };
    this.state.set(wallet, st);
    const now = this.clock.now();
    let decision: ClaimDecision;
    try {
      // Re-resolve every tick: a wallet retired from the registry stops claiming.
      this.registry.requireActive(wallet, { tier: 'hot', role: 'market_maker' });
      const receiver = this.registry.one('reward_receiver').address;
      const [pending, cost] = await Promise.all([this.source.pending(wallet), this.source.estimateClaimCost(wallet)]);
      decision = decideClaim(pending, cost, st, now, this.riskModeOf(wallet), this.cfg);
      if (decision.action === 'claim') {
        const key = `claim:${wallet}:e${pending.epoch}:${Math.floor(now / this.cfg.pollIntervalMs)}`;
        const receipt = await this.source.claim(wallet, receiver, key);
        await this.sink.recordRewardClaim({
          ts: now,
          wallet,
          receiver,
          program: pending.program,
          epoch: pending.epoch,
          txId: receipt.txId,
          amount: receipt.amount,
          valueUsd: receipt.valueUsd,
          costUsd: receipt.costUsd,
          reason: decision.reason,
        });
        st.lastClaimAt = now;
      }
      st.consecutiveFailures = 0;
    } catch (err) {
      st.consecutiveFailures += 1;
      const backoff = Math.min(this.cfg.maxBackoffMs, this.cfg.pollIntervalMs * 2 ** st.consecutiveFailures);
      decision = { action: 'wait', reason: `error: ${(err as Error).message}`, nextCheckAt: now + backoff };
    }
    this.scheduleAt(wallet, decision.nextCheckAt);
    return decision;
  }
}
