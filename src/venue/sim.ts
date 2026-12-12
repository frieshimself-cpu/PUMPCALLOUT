/**
 * In-memory venue for tests and paper trading. Accepts or rejects orders,
 * keeps them resting, and produces fills on demand. No matching engine.
 */
import type { HotSigner } from '../wallets/keys.js';
import type { Fill, OrderRequest, PlaceResult, PlacedOrder, VenueAdapter } from './types.js';

type Resting = PlacedOrder & { wallet: string; remainingLots: number };

export class SimVenue implements VenueAdapter {
  readonly calls: { kind: 'place' | 'cancel' | 'cancelAll'; at: number; wallet: string; n: number }[] = [];
  readonly open = new Map<string, Resting>();
  rejectNext = 0;
  failNext = 0;
  private seq = 0;
  private trade = 0;

  constructor(readonly name: string, private readonly clock: { now(): number }, readonly lotSize = 1, readonly tickSize = 0.0001) {}

  private maybeFail(): void {
    if (this.failNext > 0) {
      this.failNext--;
      throw new Error('sim: venue error');
    }
  }

  async place(signer: HotSigner, orders: OrderRequest[]): Promise<PlaceResult> {
    const wallet = signer.entry.address;
    this.calls.push({ kind: 'place', at: this.clock.now(), wallet, n: orders.length });
    this.maybeFail();
    const res: PlaceResult = { accepted: [], rejected: [] };
    for (const o of orders) {
      if (this.rejectNext > 0) {
        this.rejectNext--;
        res.rejected.push({ clientId: o.clientId, reason: 'sim reject' });
        continue;
      }
      const placed: PlacedOrder = { ...o, venueId: `v${++this.seq}` };
      this.open.set(placed.venueId, { ...placed, wallet, remainingLots: o.sizeLots });
      res.accepted.push(placed);
    }
    return res;
  }

  async cancel(signer: HotSigner, _market: string, venueIds: string[]): Promise<void> {
    this.calls.push({ kind: 'cancel', at: this.clock.now(), wallet: signer.entry.address, n: venueIds.length });
    this.maybeFail();
    for (const id of venueIds) this.open.delete(id);
  }

  async cancelAll(signer: HotSigner, market: string): Promise<void> {
    const wallet = signer.entry.address;
    this.calls.push({ kind: 'cancelAll', at: this.clock.now(), wallet, n: 0 });
    this.maybeFail();
    for (const [id, o] of this.open) if (o.wallet === wallet && o.market === market) this.open.delete(id);
  }

  openFor(wallet: string, market: string): Resting[] {
    return [...this.open.values()].filter((o) => o.wallet === wallet && o.market === market);
  }

  /** Fill part or all of a resting order against `counterparty`. */
  fill(venueId: string, lots: number, counterparty: string, feeQuote = 0): Fill {
    const o = this.open.get(venueId);
    if (!o) throw new Error(`sim: no open order ${venueId}`);
    const take = Math.min(lots, o.remainingLots);
    o.remainingLots -= take;
    if (o.remainingLots === 0) this.open.delete(venueId);
    return {
      venue: this.name,
      tradeId: `t${++this.trade}`,
      market: o.market,
      orderId: venueId,
      wallet: o.wallet,
      side: o.side,
      sizeLots: take,
      price: o.priceTicks * this.tickSize,
      size: take * this.lotSize,
      counterparty,
      feeQuote,
      ts: this.clock.now(),
    };
  }
}
