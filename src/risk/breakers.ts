/**
 * Risk circuit breakers.
 *
 * Modes, in increasing severity:
 *   normal       quote as configured
 *   widen        half-spread x widenMult
 *   reduce_only  quote only the side that reduces inventory
 *   paused       cancel all quotes; auto-resumes after cooldown if clear
 *   halted       cancel all quotes; latched until an operator resets it
 *
 * Every trip is recorded (and published in disclosure.risk_events).
 */

export type RiskMode = 'normal' | 'widen' | 'reduce_only' | 'paused' | 'halted';
export const SEVERITY: Record<RiskMode, number> = { normal: 0, widen: 1, reduce_only: 2, paused: 3, halted: 4 };

export const RISK_THRESHOLDS = {
  /** |q| from the quoting engine. The engine's own 'stop' band also sits at 0.90; this is the backstop. */
  inventory: { reduceOnlyAt: 0.9, haltAt: 1.0 },
  /** Rolling 24h PnL as a fraction of capital allocated to the wallet. */
  drawdown: { reduceOnlyPct: 0.02, haltPct: 0.04 },
  /** Mid moves. */
  priceMove: { pause1mPct: 0.03, halt5mPct: 0.08 },
  /** Venue mid vs independent reference price (oracle / other venues), bps. */
  oracleDivergence: { widenBps: 75, pauseBps: 150 },
  /** Age of the last order book update, ms. */
  staleData: { pauseMs: 3_000, haltMs: 10_000 },
  /** Fills on one side in the last 10s: a burst means we are being picked off. */
  adverseFills: { widenAt: 10, pauseAt: 20 },
  /** Order rejects / venue errors in the last 60s. */
  errors: { pauseAt: 5, haltAt: 20 },
  /** Any fill where both maker and taker are registry wallets. Zero tolerance. */
  selfTrade: { haltAt: 1 },
  /** Any outbound transfer from a hot wallet that the funding planner did not create. Zero tolerance. */
  unexpectedOutflow: { haltAt: 1 },
  /** How long a 'paused' trip holds before re-evaluating. */
  pauseCooldownMs: 120_000,
} as const;

export type RiskThresholds = typeof RISK_THRESHOLDS;

export interface RiskSnapshot {
  now: number;
  wallet: string;
  inventoryRatio: number;
  pnl24hUsd: number;
  allocatedCapitalUsd: number;
  mid: number;
  mid1mAgo: number;
  mid5mAgo: number;
  referencePrice: number;
  lastBookUpdateAt: number;
  fills10s: { bid: number; ask: number };
  errors60s: number;
  gasNative: number;
  gasFloorNative: number;
  selfTradeFills: number;
  unexpectedOutflows: number;
}

export interface Trip {
  breaker: string;
  mode: Exclude<RiskMode, 'normal'>;
  value: number;
  threshold: number;
  message: string;
}

export function evaluate(s: RiskSnapshot, t: RiskThresholds = RISK_THRESHOLDS): Trip[] {
  const trips: Trip[] = [];
  const trip = (breaker: string, mode: Trip['mode'], value: number, threshold: number, message: string) =>
    trips.push({ breaker, mode, value, threshold, message });

  const absQ = Math.abs(s.inventoryRatio);
  if (absQ >= t.inventory.haltAt) trip('inventory', 'halted', absQ, t.inventory.haltAt, 'inventory at or beyond hard limit');
  else if (absQ >= t.inventory.reduceOnlyAt) trip('inventory', 'reduce_only', absQ, t.inventory.reduceOnlyAt, 'inventory near limit');

  if (s.allocatedCapitalUsd > 0) {
    const dd = -s.pnl24hUsd / s.allocatedCapitalUsd;
    if (dd >= t.drawdown.haltPct) trip('drawdown', 'halted', dd, t.drawdown.haltPct, '24h drawdown limit');
    else if (dd >= t.drawdown.reduceOnlyPct) trip('drawdown', 'reduce_only', dd, t.drawdown.reduceOnlyPct, '24h drawdown warning');
  }

  const move1m = Math.abs(s.mid / s.mid1mAgo - 1);
  const move5m = Math.abs(s.mid / s.mid5mAgo - 1);
  if (move5m >= t.priceMove.halt5mPct) trip('price_move_5m', 'halted', move5m, t.priceMove.halt5mPct, '5m price move');
  if (move1m >= t.priceMove.pause1mPct) trip('price_move_1m', 'paused', move1m, t.priceMove.pause1mPct, '1m price move');

  const divBps = Math.abs(s.mid / s.referencePrice - 1) * 1e4;
  if (divBps >= t.oracleDivergence.pauseBps) trip('oracle_divergence', 'paused', divBps, t.oracleDivergence.pauseBps, 'venue diverges from reference');
  else if (divBps >= t.oracleDivergence.widenBps) trip('oracle_divergence', 'widen', divBps, t.oracleDivergence.widenBps, 'venue diverging from reference');

  const age = s.now - s.lastBookUpdateAt;
  if (age >= t.staleData.haltMs) trip('stale_data', 'halted', age, t.staleData.haltMs, 'order book feed dead');
  else if (age >= t.staleData.pauseMs) trip('stale_data', 'paused', age, t.staleData.pauseMs, 'order book feed stale');

  const burst = Math.max(s.fills10s.bid, s.fills10s.ask);
  if (burst >= t.adverseFills.pauseAt) trip('adverse_fills', 'paused', burst, t.adverseFills.pauseAt, 'one-sided fill burst');
  else if (burst >= t.adverseFills.widenAt) trip('adverse_fills', 'widen', burst, t.adverseFills.widenAt, 'one-sided fills elevated');

  if (s.errors60s >= t.errors.haltAt) trip('errors', 'halted', s.errors60s, t.errors.haltAt, 'venue error storm');
  else if (s.errors60s >= t.errors.pauseAt) trip('errors', 'paused', s.errors60s, t.errors.pauseAt, 'venue errors elevated');

  if (s.gasNative < s.gasFloorNative) trip('gas', 'paused', s.gasNative, s.gasFloorNative, 'gas below floor; cannot cancel reliably');

  if (s.selfTradeFills >= t.selfTrade.haltAt) trip('self_trade', 'halted', s.selfTradeFills, t.selfTrade.haltAt, 'protocol wallet traded with protocol wallet');
  if (s.unexpectedOutflows >= t.unexpectedOutflow.haltAt) {
    trip('unexpected_outflow', 'halted', s.unexpectedOutflows, t.unexpectedOutflow.haltAt, 'unplanned outbound transfer: possible key compromise');
  }

  return trips;
}

export function worst(trips: Trip[]): RiskMode {
  return trips.reduce<RiskMode>((m, tr) => (SEVERITY[tr.mode] > SEVERITY[m] ? tr.mode : m), 'normal');
}

export interface RiskEventSink {
  recordRiskEvent(e: { ts: number; wallet: string; trip: Trip }): void | Promise<void>;
  recordRiskReset(e: { ts: number; wallet: string; operator: string; reason: string }): void | Promise<void>;
}

/** Stateful breaker for one wallet: holds pauses for the cooldown and latches halts. */
export class CircuitBreaker {
  private halted: Trip[] | null = null;
  private pausedUntil = 0;
  private active = new Set<string>();
  private writes = new Set<Promise<unknown>>();

  constructor(
    readonly wallet: string,
    private readonly sink: RiskEventSink,
    private readonly t: RiskThresholds = RISK_THRESHOLDS,
    private readonly onError: (err: unknown) => void = (err) => console.error('[breaker]', err),
  ) {}

  private write(p: void | Promise<void>): void {
    const q: Promise<unknown> = Promise.resolve(p)
      .catch((err) => this.onError(err))
      .finally(() => this.writes.delete(q));
    this.writes.add(q);
  }

  async flush(): Promise<void> {
    while (this.writes.size) await Promise.all([...this.writes]);
  }

  /** Re-latch a halt that was recorded and never reset, e.g. after a process restart. */
  restoreHalt(trips: Trip[]): void {
    if (trips.length) this.halted = trips;
  }

  update(s: RiskSnapshot): { mode: RiskMode; trips: Trip[] } {
    if (s.wallet !== this.wallet) throw new Error(`snapshot for ${s.wallet} sent to breaker for ${this.wallet}`);
    const trips = evaluate(s, this.t);

    // Record each breaker once when it trips, not on every tick while it stays tripped.
    const now = new Set(trips.map((tr) => `${tr.breaker}:${tr.mode}`));
    for (const tr of trips) if (!this.active.has(`${tr.breaker}:${tr.mode}`)) this.write(this.sink.recordRiskEvent({ ts: s.now, wallet: this.wallet, trip: tr }));
    this.active = now;

    let mode = worst(trips);
    if (mode === 'halted' && !this.halted) this.halted = trips.filter((tr) => tr.mode === 'halted');
    if (this.halted) return { mode: 'halted', trips: this.halted };

    if (mode === 'paused') this.pausedUntil = Math.max(this.pausedUntil, s.now + this.t.pauseCooldownMs);
    if (s.now < this.pausedUntil && SEVERITY[mode] < SEVERITY.paused) mode = 'paused';
    return { mode, trips };
  }

  get isHalted(): boolean {
    return this.halted !== null;
  }

  /** Halts only clear by an explicit, attributed operator action. */
  reset(operator: string, reason: string, now: number): void {
    if (!operator.trim() || !reason.trim()) throw new Error('reset requires operator and reason');
    this.halted = null;
    this.pausedUntil = 0;
    this.active.clear();
    this.write(this.sink.recordRiskReset({ ts: now, wallet: this.wallet, operator, reason }));
  }
}
