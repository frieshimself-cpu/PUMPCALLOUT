/**
 * Independent trade ingester. Runs as its own process with its own feed
 * (venue public trade API or a chain indexer) and writes every trade on the
 * markets we make, whoever the counterparties are. It does not read the bot's
 * fill log, so the bot cannot omit trades from the dashboard.
 */
import { normalizeAddress } from '../wallets/registry.js';
import type { Queryable } from '../disclosure/pgSink.js';

export interface IngestedTrade {
  venue: string;
  tradeId: string;
  market: string;
  ts: number;
  price: number;
  baseQty: number;
  notionalUsd: number;
  maker: string;
  taker: string;
  takerSide: 'buy' | 'sell';
}

export type TradeSource = 'venue_api' | 'chain_indexer';

/** Insert a batch; duplicates (same venue + trade id) are ignored. Returns rows inserted. */
export async function ingestTrades(db: Queryable, trades: IngestedTrade[], source: TradeSource): Promise<number> {
  let inserted = 0;
  for (const t of trades) {
    if (!(t.price > 0 && t.baseQty > 0 && t.notionalUsd >= 0)) throw new Error(`invalid trade ${t.venue}/${t.tradeId}`);
    const res = await db.query(
      `INSERT INTO disclosure.trades
         (venue, trade_id, market, ts, price, base_qty, notional_usd, maker_address, taker_address, taker_side, source)
       VALUES ($1,$2,$3,$4,$5,$6,$7,$8,$9,$10,$11)
       ON CONFLICT (venue, trade_id) DO NOTHING
       RETURNING 1`,
      [t.venue, t.tradeId, t.market, new Date(t.ts).toISOString(), t.price, t.baseQty, t.notionalUsd,
       normalizeAddress(t.maker), normalizeAddress(t.taker), t.takerSide, source],
    );
    inserted += res.rows.length;
  }
  return inserted;
}
