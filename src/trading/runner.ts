/**
 * Strategy runner for one market-maker wallet on one market.
 *
 * Every book update, fill, and heartbeat runs one synchronous cycle:
 *   accrue minute stats -> build risk snapshot -> breaker -> (cancel all | quote)
 * The heartbeat is what catches a dead feed: without it, no book update means
 * no cycle and the stale-data breaker would never fire.
 */
import type { RegistryEntry, WalletRegistry } from '../wallets/registry.js';
import type { HotSigner } from '../wallets/keys.js';
import { buildQuotes, removeSelfCrossing, type QuoteConfig } from '../quoting/engine.js';
import { CircuitBreaker, RISK_THRESHOLDS, type RiskMode, type RiskSnapshot, type Trip } from '../risk/breakers.js';
import type { Clock } from '../util/clock.js';
import { percentile, SlidingCounter, TimeSeries } from '../util/series.js';
import type { BookTop, Fill, VenueAdapter } from '../venue/types.js';
import { OrderManager, type OwnOrderBook } from './orderManager.js';
import { Position } from './position.js';

const MIN = 60_000;
const HOUR = 60 * MIN;

export interface RunnerSink {
  recordQuoteStats(minute: number, wallet: string, market: string, twoSidedSeconds: number, avgSpreadBps: number | null, avgDepthUsd: number | null): Promise<void>;
  recordLatency(minute: number, wallet: string, metric: 'book_to_send', n: number, p99Ms: number, maxMs: number): Promise<void>;
  recordCancelAll(ts: number, wallet: string, market: string, breaker: string, latencyMs: number): Promise<void>;
  recordInventory(ts: number, address: string, asset: string, qty: number, valueUsd: number): Promise<void>;
}

export interface RunnerOptions {
  registry: WalletRegistry;
  entry: RegistryEntry;
  market: string;
  baseAsset: string;
  quoteAsset: string;
  venue: VenueAdapter;
  signer: HotSigner;
  ownBook: OwnOrderBook;
  breaker: CircuitBreaker;
  quoteConfig: QuoteConfig;
  allocatedCapitalUsd: number;
  initial: { inventory: number; cash: number };
  referencePrice: () => number;
  gas: () => { native: number; floor: number };
  sink: RunnerSink;
  clock: Clock;
  onError?: (err: unknown) => void;
}

interface MinuteAcc {
  minute: number;
  observedMs: number;
  twoSidedMs: number;
  spreadMs: number;
  depthMs: number;
}

export class StrategyRunner {
  readonly om: OrderManager;
  readonly position: Position;
  private book: BookTop | undefined;
  private mids = new TimeSeries(6 * MIN);
  private pnls = new TimeSeries(25 * HOUR);
  private fills = { bid: new SlidingCounter(10_000), ask: new SlidingCounter(10_000) };
  private errors = new SlidingCounter(60_000);
  private selfTrades = 0;
  private unexpectedOutflows = 0;
  private _mode: RiskMode = 'normal';
  private acc: MinuteAcc | null = null;
  private accruedTo: number | null = null;
  private writes = new Set<Promise<unknown>>();

  constructor(private readonly o: RunnerOptions) {
    this.position = new Position(o.initial);
    this.om = new OrderManager(
      o.entry.address, o.market, o.venue, o.signer, o.ownBook, o.clock,
      o.quoteConfig.lotSize, o.quoteConfig.tickSize,
      (err) => {
        this.errors.add(o.clock.now());
        o.onError?.(err);
      },
    );
  }

  get wallet(): string {
    return this.o.entry.address;
  }

  get mode(): RiskMode {
    return this._mode;
  }

  onBook(book: BookTop): void {
    if (book.market !== this.o.market) throw new Error(`book for ${book.market} sent to runner for ${this.o.market}`);
    if (!(book.bestBid > 0 && book.bestAsk > book.bestBid)) {
      this.errors.add(this.o.clock.now());
      return;
    }
    this.book = book;
    this.mids.add(book.receivedAt, (book.bestBid + book.bestAsk) / 2);
    this.cycle(book.receivedAt);
  }

  onFill(f: Fill): void {
    if (f.wallet !== this.wallet) throw new Error('fill for another wallet');
    this.position.applyFill(f);
    this.om.onFill(f);
    this.fills[f.side].add(f.ts);
    if (this.o.registry.isProtocolAddress(f.counterparty)) this.selfTrades++;
    this.cycle(null);
  }

  /** A hot-wallet outflow the funding loop did not initiate. */
  noteUnexpectedOutflow(): void {
    this.unexpectedOutflows++;
    this.cycle(null);
  }

  /** Signed quote-asset capital flow (top-up +, sweep -). */
  applyCapitalFlow(amount: number): void {
    this.position.applyQuoteFlow(amount);
  }

  /**
   * Operator reset after a halt. Clears the breaker latch and the event counters
   * that caused it (self-trades, unexpected outflows), which would otherwise re-trip it.
   */
  resetBreaker(operator: string, reason: string): void {
    this.o.breaker.reset(operator, reason, this.o.clock.now());
    this.selfTrades = 0;
    this.unexpectedOutflows = 0;
    this.cycle(null);
  }

  heartbeat(): void {
    this.cycle(null);
  }

  /** Wait for all disclosure writes issued so far. */
  async flush(): Promise<void> {
    while (this.writes.size) await Promise.all([...this.writes]);
    await this.o.breaker.flush();
  }

  private track(p: Promise<unknown>): void {
    const q = p.catch((err) => this.o.onError?.(err)).finally(() => this.writes.delete(q));
    this.writes.add(q);
  }

  private sigmaBps(now: number): number {
    const xs = this.mids.since(now - MIN);
    let sumSq = 0;
    for (let i = 1; i < xs.length; i++) sumSq += Math.log(xs[i]!.v / xs[i - 1]!.v) ** 2;
    return Math.sqrt(sumSq) * 1e4;
  }

  snapshot(now: number, mid: number): RiskSnapshot {
    const cfg = this.o.quoteConfig;
    const pnlNow = this.position.pnl(mid);
    const gas = this.o.gas();
    return {
      now,
      wallet: this.wallet,
      inventoryRatio: (this.position.inventory - cfg.targetInventory) / cfg.maxInventory,
      pnl24hUsd: pnlNow - (this.pnls.at(now - 24 * HOUR) ?? pnlNow),
      allocatedCapitalUsd: this.o.allocatedCapitalUsd,
      mid,
      mid1mAgo: this.mids.at(now - MIN) ?? mid,
      mid5mAgo: this.mids.at(now - 5 * MIN) ?? mid,
      referencePrice: this.o.referencePrice(),
      lastBookUpdateAt: this.book?.receivedAt ?? now,
      fills10s: { bid: this.fills.bid.count(now), ask: this.fills.ask.count(now) },
      errors60s: this.errors.count(now),
      gasNative: gas.native,
      gasFloorNative: gas.floor,
      selfTradeFills: this.selfTrades,
      unexpectedOutflows: this.unexpectedOutflows,
    };
  }

  /** When the threshold was actually crossed. For a stale feed that is before we noticed. */
  private tripTime(trip: Trip | undefined, snap: RiskSnapshot): number {
    if (trip?.breaker === 'stale_data') {
      const limit = trip.mode === 'halted' ? RISK_THRESHOLDS.staleData.haltMs : RISK_THRESHOLDS.staleData.pauseMs;
      return Math.min(snap.now, snap.lastBookUpdateAt + limit);
    }
    return snap.now;
  }

  private cycle(t0: number | null): void {
    const now = this.o.clock.now();
    this.accrue(now);
    if (!this.book) return;
    const mid = (this.book.bestBid + this.book.bestAsk) / 2;
    this.position.initialize(mid);
    const last = this.pnls.last;
    if (!last || now - last.t >= MIN) this.pnls.add(now, this.position.pnl(mid));

    const snap = this.snapshot(now, mid);
    const { mode, trips } = this.o.breaker.update(snap);
    this._mode = mode;

    if (mode === 'paused' || mode === 'halted') {
      if (!this.om.frozen) {
        const cause = trips.find((t) => t.mode === mode) ?? trips[0];
        const { latencyMs, done } = this.om.cancelAll(this.tripTime(cause, snap));
        this.track(done);
        this.track(this.o.sink.recordCancelAll(now, this.wallet, this.o.market, cause?.breaker ?? 'cooldown', latencyMs));
      }
      return;
    }
    if (this.om.frozen) this.om.unfreeze();

    const res = buildQuotes(
      { mid, sigmaBps: this.sigmaBps(now), bestBid: this.book.bestBid, bestAsk: this.book.bestAsk, inventory: this.position.inventory },
      mode,
      this.o.quoteConfig,
    );
    const quotes = removeSelfCrossing(res.quotes, this.wallet, this.o.ownBook.others(this.o.market, this.wallet));
    this.track(this.om.update(quotes, t0));
  }

  /** Attribute the time since the last cycle to minute buckets, using the ladder state as it stood. */
  private accrue(now: number): void {
    if (this.accruedTo === null) {
      this.accruedTo = now;
      return;
    }
    const mid = this.book ? (this.book.bestBid + this.book.bestAsk) / 2 : 0;
    const s = mid > 0 ? this.om.summary(mid) : { twoSided: false, spreadBps: null, depthUsd: 0 };
    let t = this.accruedTo;
    while (t < now) {
      const minute = Math.floor(t / MIN) * MIN;
      const end = Math.min(now, minute + MIN);
      const dt = end - t;
      if (!this.acc || this.acc.minute !== minute) {
        this.flushMinute();
        this.acc = { minute, observedMs: 0, twoSidedMs: 0, spreadMs: 0, depthMs: 0 };
      }
      this.acc.observedMs += dt;
      this.acc.depthMs += s.depthUsd * dt;
      if (s.twoSided) {
        this.acc.twoSidedMs += dt;
        this.acc.spreadMs += (s.spreadBps ?? 0) * dt;
      }
      t = end;
    }
    this.accruedTo = now;
  }

  private flushMinute(): void {
    const a = this.acc;
    if (!a || a.observedMs === 0) return;
    const { sink } = this.o;
    const w = this.wallet;
    this.track(
      sink.recordQuoteStats(
        a.minute, w, this.o.market,
        Math.min(60, Math.round(a.twoSidedMs / 1000)),
        a.twoSidedMs > 0 ? a.spreadMs / a.twoSidedMs : null,
        a.depthMs / a.observedMs,
      ),
    );
    const lat = this.om.sendLatencies;
    this.om.sendLatencies = [];
    if (lat.length) this.track(sink.recordLatency(a.minute, w, 'book_to_send', lat.length, percentile(lat, 0.99), Math.max(...lat)));
    if (this.book) {
      const mid = (this.book.bestBid + this.book.bestAsk) / 2;
      const ts = a.minute + MIN;
      this.track(sink.recordInventory(ts, w, this.o.baseAsset, this.position.inventory, this.position.inventory * mid));
      this.track(sink.recordInventory(ts, w, this.o.quoteAsset, this.position.cash, this.position.cash));
    }
  }
}
