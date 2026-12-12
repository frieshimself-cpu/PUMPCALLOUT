import type { Side } from '../quoting/engine.js';
import type { HotSigner } from '../wallets/keys.js';

export interface BookTop {
  market: string;
  bestBid: number;
  bestAsk: number;
  /** Local receive time, ms. Latency targets are measured from here. */
  receivedAt: number;
}

export interface OrderRequest {
  clientId: string;
  market: string;
  side: Side;
  /** Ladder level; our bookkeeping only, adapters ignore it. */
  level: number;
  priceTicks: number;
  sizeLots: number;
  postOnly: true;
}

export interface PlacedOrder extends OrderRequest {
  venueId: string;
}

export interface PlaceResult {
  accepted: PlacedOrder[];
  rejected: { clientId: string; reason: string }[];
}

export interface Fill {
  venue: string;
  tradeId: string;
  market: string;
  orderId: string;
  wallet: string;
  side: Side;
  sizeLots: number;
  price: number;
  size: number;
  counterparty: string;
  /** Fee in quote units; negative for a rebate. */
  feeQuote: number;
  ts: number;
}

/** Implement once per venue. All calls sign with the wallet's KMS-backed hot signer. */
export interface VenueAdapter {
  readonly name: string;
  place(signer: HotSigner, orders: OrderRequest[]): Promise<PlaceResult>;
  cancel(signer: HotSigner, market: string, venueIds: string[]): Promise<void>;
  cancelAll(signer: HotSigner, market: string): Promise<void>;
}
