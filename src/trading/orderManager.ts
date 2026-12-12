/**
 * Order manager for one wallet on one market.
 *
 * update(quotes, t0) turns the desired ladder into the smallest set of
 * cancels and placements: a resting order is kept only if its level's price
 * and remaining size are unchanged. Cancels go out before placements.
 * Updates that arrive while one is in flight are coalesced to the latest.
 *
 * cancelAll() freezes the manager and dispatches immediately, without waiting
 * for any in-flight update. An in-flight placement that lands after the freeze
 * is cancelled as soon as it is acknowledged.
 */
import type { Quote, RestingOrder, Side } from '../quoting/engine.js';
import { removeSelfCrossing } from '../quoting/engine.js';
import type { HotSigner } from '../wallets/keys.js';
import type { Clock } from '../util/clock.js';
import type { Fill, OrderRequest, VenueAdapter } from '../venue/types.js';

/** Resting orders of every protocol wallet, per market, for cross-wallet self-trade prevention. */
export class OwnOrderBook {
  private book = new Map<string, Map<string, RestingOrder[]>>();

  set(market: string, wallet: string, orders: RestingOrder[]): void {
    if (!this.book.has(market)) this.book.set(market, new Map());
    this.book.get(market)!.set(wallet, orders);
  }

  others(market: string, wallet: string): RestingOrder[] {
    const m = this.book.get(market);
    if (!m) return [];
    return [...m.entries()].filter(([w]) => w !== wallet).flatMap(([, o]) => o);
  }
}

interface Managed {
  venueId: string;
  side: Side;
  level: number;
  priceTicks: number;
  remainingLots: number;
  price: number;
  size: number;
}

const CANCEL_ALL_ATTEMPTS = 3;

export class OrderManager {
  private resting = new Map<string, Managed>();
  private busy = false;
  private pending: { quotes: Quote[]; t0: number | null } | null = null;
  private _frozen = false;
  private seq = 0;
  /** Book receive → placement dispatch, ms. Drained once a minute by the runner. */
  sendLatencies: number[] = [];

  constructor(
    readonly wallet: string,
    readonly market: string,
    private readonly venue: VenueAdapter,
    private readonly signer: HotSigner,
    private readonly ownBook: OwnOrderBook,
    private readonly clock: Clock,
    private readonly lotSize: number,
    private readonly tickSize: number,
    private readonly onError: (err: unknown) => void,
  ) {
    if (signer.entry.address !== wallet) throw new Error('signer does not match wallet');
  }

  get frozen(): boolean {
    return this._frozen;
  }

  unfreeze(): void {
    this._frozen = false;
  }

  /** Apply a desired ladder. t0 is the book receive time that triggered it, or null for non-book triggers. */
  async update(quotes: Quote[], t0: number | null): Promise<void> {
    if (this._frozen) return;
    if (this.busy) {
      this.pending = { quotes, t0 };
      return;
    }
    this.busy = true;
    try {
      let next: { quotes: Quote[]; t0: number | null } | null = { quotes, t0 };
      while (next && !this._frozen) {
        await this.reconcile(next.quotes, next.t0);
        next = this.pending;
        this.pending = null;
      }
    } finally {
      this.busy = false;
    }
  }

  private async reconcile(quotes: Quote[], t0: number | null): Promise<void> {
    const want = new Map(quotes.map((q) => [`${q.side}:${q.level}`, q]));
    const keep = new Set<string>();
    const cancels: string[] = [];
    for (const o of this.resting.values()) {
      const k = `${o.side}:${o.level}`;
      const q = want.get(k);
      if (q && !keep.has(k) && q.priceTicks === o.priceTicks && o.remainingLots === q.sizeLots) keep.add(k);
      else cancels.push(o.venueId);
    }
    let places = quotes.filter((q) => !keep.has(`${q.side}:${q.level}`));
    if (!cancels.length && !places.length) return;

    try {
      if (cancels.length) {
        await this.venue.cancel(this.signer, this.market, cancels);
        for (const id of cancels) this.resting.delete(id);
        this.publish();
      }
      if (this._frozen) return;
      // Re-check against other wallets' orders as they are now, not as they were when quotes were built.
      places = removeSelfCrossing(places, this.wallet, this.ownBook.others(this.market, this.wallet));
      if (!places.length) return;

      const reqs: OrderRequest[] = places.map((q) => ({
        clientId: `${this.wallet.slice(-6)}-${++this.seq}`,
        market: this.market,
        side: q.side,
        level: q.level,
        priceTicks: q.priceTicks,
        sizeLots: q.sizeLots,
        postOnly: true,
      }));
      if (t0 !== null) this.sendLatencies.push(this.clock.now() - t0);
      const res = await this.venue.place(this.signer, reqs);
      for (const r of res.rejected) this.onError(new Error(`rejected ${r.clientId}: ${r.reason}`));

      if (this._frozen) {
        // cancelAll ran while this placement was in flight: take these down too.
        if (res.accepted.length) await this.venue.cancel(this.signer, this.market, res.accepted.map((a) => a.venueId));
        return;
      }
      for (const a of res.accepted) {
        this.resting.set(a.venueId, {
          venueId: a.venueId,
          side: a.side,
          level: a.level,
          priceTicks: a.priceTicks,
          remainingLots: a.sizeLots,
          price: a.priceTicks * this.tickSize,
          size: a.sizeLots * this.lotSize,
        });
      }
      this.publish();
    } catch (err) {
      this.onError(err);
    }
  }

  /**
   * Freeze and cancel everything. Returns dispatch latency from tripAt, in ms.
   * The venue call retries up to 3 times; the manager stays frozen either way.
   */
  cancelAll(tripAt: number): { latencyMs: number; done: Promise<boolean> } {
    this._frozen = true;
    this.pending = null;
    const latencyMs = this.clock.now() - tripAt;
    const done = (async () => {
      for (let attempt = 1; attempt <= CANCEL_ALL_ATTEMPTS; attempt++) {
        try {
          await this.venue.cancelAll(this.signer, this.market);
          this.resting.clear();
          this.publish();
          return true;
        } catch (err) {
          this.onError(err);
        }
      }
      return false;
    })();
    return { latencyMs, done };
  }

  onFill(f: Fill): void {
    const o = this.resting.get(f.orderId);
    if (!o) return;
    o.remainingLots -= f.sizeLots;
    if (o.remainingLots <= 0) this.resting.delete(f.orderId);
    this.publish();
  }

  private publish(): void {
    this.ownBook.set(
      this.market,
      this.wallet,
      [...this.resting.values()].map((o) => ({ wallet: this.wallet, side: o.side, priceTicks: o.priceTicks })),
    );
  }

  /** Current resting ladder summary. */
  summary(mid: number): { twoSided: boolean; spreadBps: number | null; depthUsd: number } {
    let bestBid = -Infinity;
    let bestAsk = Infinity;
    let depthUsd = 0;
    for (const o of this.resting.values()) {
      if (o.side === 'bid') bestBid = Math.max(bestBid, o.price);
      else bestAsk = Math.min(bestAsk, o.price);
      depthUsd += o.price * o.remainingLots * this.lotSize;
    }
    const twoSided = Number.isFinite(bestBid) && Number.isFinite(bestAsk);
    return { twoSided, spreadBps: twoSided ? ((bestAsk - bestBid) / mid) * 1e4 : null, depthUsd };
  }
}
