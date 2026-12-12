/**
 * Funding loop: executes the funding planner's intents and watches hot-wallet
 * transfers for anything it did not initiate.
 *
 *   auto    -> executor.submit(): runs now, recorded for disclosure
 *   cosign  -> executor.propose(): a multisig proposal, raised once per route
 *              until it executes; recorded when the transfer is observed
 *   deny    -> never executed; counted
 *
 * observeTransfer() is fed by a chain watcher with plain transfers only (not
 * trade settlements). Any outflow from a hot wallet that does not match an
 * intent this loop submitted is reported as unexpected, which halts that
 * wallet via its circuit breaker.
 */
import type { WalletRegistry } from './registry.js';
import { normalizeAddress } from './registry.js';
import { planFunding, type FundingTargets, type HotBalance, type TransferIntent, DEFAULT_FUNDING_TARGETS } from './funding.js';
import { DEFAULT_FUNDING_LIMITS, type FundingLimits } from './policy.js';
import type { Clock } from '../util/clock.js';

export interface TransferExecutor {
  /** Execute an auto-approved transfer. Returns the transaction id. */
  submit(intent: TransferIntent): Promise<string>;
  /** Raise a multisig proposal for a co-sign transfer. Returns the proposal id. */
  propose(intent: TransferIntent): Promise<string>;
}

export interface TransferSink {
  recordTransfer(txId: string, ts: number, t: TransferIntent): Promise<void>;
}

export interface ObservedTransfer {
  txId: string;
  ts: number;
  from: string;
  to: string;
  asset: string;
  amount: number;
  amountUsd: number;
}

export interface FundingHooks {
  onUnexpectedOutflow(wallet: string, t: ObservedTransfer): void;
  /** Signed quote-asset flow for a hot wallet's PnL baseline: + in, - out. */
  onCapitalFlow(wallet: string, asset: string, signedAmount: number): void;
}

const EXPECT_TTL_MS = 30 * 60_000;
const DAY = 86_400_000;

const routeOf = (x: { from: string; to: string; asset: string }) => `${normalizeAddress(x.from)}>${normalizeAddress(x.to)}:${x.asset}`;

const fingerprint = (x: { from: string; to: string; asset: string; amount: number }) =>
  `${normalizeAddress(x.from)}>${normalizeAddress(x.to)}:${x.asset}:${x.amount.toFixed(8)}`;

export class FundingLoop {
  private day = -1;
  private sentToday = 0;
  private expectedTx = new Set<string>();
  private expectedFp = new Map<string, number[]>();
  private recorded = new Set<string>();
  private openProposals = new Map<string, TransferIntent & { proposalId: string; at: number }>();
  /** Auto transfers submitted but not yet observed landing, by route. Blocks repeats until seen or expired. */
  private inflight = new Map<string, number>();
  readonly denied: TransferIntent[] = [];

  constructor(
    private readonly registry: WalletRegistry,
    private readonly executor: TransferExecutor,
    private readonly sink: TransferSink,
    private readonly hooks: FundingHooks,
    private readonly clock: Clock,
    private readonly quoteAsset: string,
    private readonly targets: FundingTargets = DEFAULT_FUNDING_TARGETS,
    private readonly limits: FundingLimits = DEFAULT_FUNDING_LIMITS,
  ) {}

  /** Seed today's automated top-up total from the disclosure DB at startup, so a restart can't reset the daily cap. */
  seedSentToday(amountUsd: number): void {
    this.rollDay();
    this.sentToday = Math.max(this.sentToday, amountUsd);
  }

  get autoSentToday(): number {
    this.rollDay();
    return this.sentToday;
  }

  private rollDay(): void {
    const d = Math.floor(this.clock.now() / DAY);
    if (d !== this.day) {
      this.day = d;
      this.sentToday = 0;
    }
  }

  private expect(intent: TransferIntent): void {
    const fp = fingerprint(intent);
    const list = this.expectedFp.get(fp) ?? [];
    list.push(this.clock.now() + EXPECT_TTL_MS);
    this.expectedFp.set(fp, list);
  }

  private consumeExpected(t: ObservedTransfer): boolean {
    if (this.expectedTx.delete(t.txId)) return true;
    const fp = fingerprint(t);
    const now = this.clock.now();
    const list = (this.expectedFp.get(fp) ?? []).filter((exp) => exp > now);
    if (!list.length) {
      this.expectedFp.delete(fp);
      return false;
    }
    list.shift();
    if (list.length) this.expectedFp.set(fp, list);
    else this.expectedFp.delete(fp);
    return true;
  }

  async run(balances: HotBalance[], nativeUsdPrice: number): Promise<{ executed: string[]; proposed: string[]; denied: number; skippedInflight: number }> {
    this.rollDay();
    const now = this.clock.now();
    for (const [route, exp] of this.inflight) if (exp <= now) this.inflight.delete(route);
    let skippedInflight = 0;
    const intents = planFunding(this.registry, balances, nativeUsdPrice, this.sentToday, this.targets, this.limits);
    const executed: string[] = [];
    const proposed: string[] = [];
    let denied = 0;

    for (const intent of intents) {
      if (intent.decision.kind === 'deny') {
        denied++;
        this.denied.push(intent);
        continue;
      }
      if (intent.decision.kind === 'cosign') {
        const route = `${intent.from}>${intent.to}:${intent.asset}`;
        if (this.openProposals.has(route)) continue;
        const proposalId = await this.executor.propose(intent);
        this.openProposals.set(route, { ...intent, proposalId, at: this.clock.now() });
        proposed.push(proposalId);
        continue;
      }
      // A previous transfer on this route hasn't been seen landing yet; balances may simply be lagging.
      if (this.inflight.has(routeOf(intent))) {
        skippedInflight++;
        continue;
      }
      // auto: register the expectation before submitting, so a watcher that sees the tx first doesn't flag it.
      this.expect(intent);
      this.inflight.set(routeOf(intent), now + EXPECT_TTL_MS);
      const txId = await this.executor.submit(intent);
      this.expectedTx.add(txId);
      if (intent.from === this.registry.one('funding').address) this.sentToday += intent.amountUsd;
      await this.sink.recordTransfer(txId, this.clock.now(), intent);
      this.recorded.add(txId);
      executed.push(txId);
    }
    return { executed, proposed, denied, skippedInflight };
  }

  /** Feed from the chain watcher: plain transfers touching any registry wallet. */
  async observeTransfer(t: ObservedTransfer): Promise<void> {
    const from = this.registry.get(t.from);
    const to = this.registry.get(t.to);
    const hotOut = from?.tier === 'hot';
    const hotIn = to?.tier === 'hot';

    // Anything this loop submitted matches an expectation and was recorded by run().
    const ours = (hotOut || hotIn) && this.consumeExpected(t);
    if (ours) this.inflight.delete(routeOf(t));
    if (hotOut && !ours) {
      this.hooks.onUnexpectedOutflow(from.address, t);
      return;
    }

    if (t.asset === this.quoteAsset) {
      if (hotOut) this.hooks.onCapitalFlow(from.address, t.asset, -t.amount);
      if (hotIn) this.hooks.onCapitalFlow(to.address, t.asset, t.amount);
    }

    // Co-signed transfers execute outside this process; record them when they land.
    if (!ours && from && to && !this.recorded.has(t.txId)) {
      const route = `${from.address}>${to.address}:${t.asset}`;
      const proposal = this.openProposals.get(route);
      this.openProposals.delete(route);
      const purpose: TransferIntent['purpose'] =
        proposal?.purpose ??
        (from.role === 'reward_receiver' ? 'reward_forward' : from.role === 'treasury' || to.role === 'treasury' ? 'treasury' : 'top_up');
      await this.sink.recordTransfer(t.txId, t.ts, {
        from: from.address, to: to.address, asset: t.asset, amount: t.amount, amountUsd: t.amountUsd,
        purpose, decision: { kind: 'cosign', reason: proposal ? `proposal ${proposal.proposalId}` : 'observed co-signed transfer' },
      });
      this.recorded.add(t.txId);
    }
  }
}
