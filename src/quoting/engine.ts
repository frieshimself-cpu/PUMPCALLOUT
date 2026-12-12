/**
 * Quoting engine: pure function from (market state, inventory, risk mode) to a
 * ladder of post-only quotes on both sides.
 *
 * Inventory is normalised to q = (inventory - target) / maxInventory, clamped
 * to [-1, 1]. q > 0 means long, so the engine wants to sell.
 *
 *   band        |q|            adding side                    reducing side
 *   ----------  -------------  -----------------------------  -------------
 *   neutral     [0,    0.25)   full size                      full size
 *   skew        [0.25, 0.60)   size tapers linearly 1.0->0.25 size 1.0->1.5
 *   reduce      [0.60, 0.90)   one level, 0.25x, outermost    1.5x
 *   stop        [0.90, 1.00]   none                           1.5x
 *
 * Prices are centred on a reservation price skewed away from inventory:
 *   r = mid * (1 - q * maxSkewBps / 1e4)
 * Half-spread: max(minHalfSpreadBps, volSpreadMult * sigmaBps) + feeBps,
 * multiplied by widenMult when risk mode is 'widen'.
 * Level i sits at halfSpread + i * levelStepBps from r.
 */
import type { RiskMode } from '../risk/breakers.js';

export type Side = 'bid' | 'ask';
export type Band = 'neutral' | 'skew' | 'reduce' | 'stop';

export interface QuoteConfig {
  tickSize: number;
  lotSize: number;
  minNotional: number;
  levels: number;
  levelStepBps: number;
  minHalfSpreadBps: number;
  volSpreadMult: number;
  feeBps: number;
  widenMult: number;
  baseSize: number;
  sizeDecay: number;
  targetInventory: number;
  maxInventory: number;
  maxSkewBps: number;
  bands: { skew: number; reduce: number; stop: number };
}

export const DEFAULT_QUOTE_CONFIG: QuoteConfig = {
  tickSize: 0.0001,
  lotSize: 1,
  minNotional: 10,
  levels: 5,
  levelStepBps: 10,
  minHalfSpreadBps: 15,
  volSpreadMult: 0.5,
  feeBps: 2,
  widenMult: 2,
  baseSize: 1_000,
  sizeDecay: 0.8,
  targetInventory: 0,
  maxInventory: 50_000,
  maxSkewBps: 25,
  bands: { skew: 0.25, reduce: 0.6, stop: 0.9 },
};

export interface MarketState {
  mid: number;
  /** Short-horizon volatility in bps (e.g. 1-minute realised). */
  sigmaBps: number;
  bestBid?: number;
  bestAsk?: number;
  /** Base-asset inventory held by this wallet. */
  inventory: number;
}

export interface Quote {
  side: Side;
  level: number;
  priceTicks: number;
  sizeLots: number;
  price: number;
  size: number;
  postOnly: true;
}

export interface QuoteResult {
  band: Band;
  q: number;
  reservation: number;
  halfSpreadBps: number;
  quotes: Quote[];
}

export function bandFor(absQ: number, b: QuoteConfig['bands']): Band {
  if (absQ >= b.stop) return 'stop';
  if (absQ >= b.reduce) return 'reduce';
  if (absQ >= b.skew) return 'skew';
  return 'neutral';
}

/** Size multipliers for [addingSide, reducingSide]. Adding side levels limited to `addingLevels`. */
function sizeShape(band: Band, absQ: number, cfg: QuoteConfig): { adding: number; reducing: number; addingLevels: 'all' | 'outermost' | 'none' } {
  switch (band) {
    case 'neutral':
      return { adding: 1, reducing: 1, addingLevels: 'all' };
    case 'skew': {
      const t = (absQ - cfg.bands.skew) / (cfg.bands.reduce - cfg.bands.skew);
      return { adding: 1 - 0.75 * t, reducing: 1 + 0.5 * t, addingLevels: 'all' };
    }
    case 'reduce':
      return { adding: 0.25, reducing: 1.5, addingLevels: 'outermost' };
    case 'stop':
      return { adding: 0, reducing: 1.5, addingLevels: 'none' };
  }
}

export function buildQuotes(m: MarketState, mode: RiskMode, cfg: QuoteConfig = DEFAULT_QUOTE_CONFIG): QuoteResult {
  if (!(m.mid > 0) || !Number.isFinite(m.sigmaBps)) throw new Error('invalid market state');
  const rawQ = (m.inventory - cfg.targetInventory) / cfg.maxInventory;
  const q = Math.max(-1, Math.min(1, rawQ));
  let band = bandFor(Math.abs(q), cfg.bands);
  if (mode === 'reduce_only' && band !== 'stop') band = 'stop';

  const reservation = m.mid * (1 - (q * cfg.maxSkewBps) / 1e4);
  let halfSpreadBps = Math.max(cfg.minHalfSpreadBps, cfg.volSpreadMult * m.sigmaBps) + cfg.feeBps;
  if (mode === 'widen') halfSpreadBps *= cfg.widenMult;

  if (mode === 'paused' || mode === 'halted') return { band, q, reservation, halfSpreadBps, quotes: [] };

  const shape = sizeShape(band, Math.abs(q), cfg);
  // Long (q>0) -> bids add inventory. Short (q<0) -> asks add. Flat -> treat bids as adding (symmetric anyway).
  const addingSide: Side = q >= 0 ? 'bid' : 'ask';

  // Hard headroom: the adding side may never take |inventory - target| past maxInventory.
  const offset = m.inventory - cfg.targetInventory;
  const headroom: Record<Side, number> = {
    bid: Math.max(0, cfg.maxInventory - offset),
    ask: Math.max(0, cfg.maxInventory + offset),
  };

  const quotes: Quote[] = [];
  for (const side of ['bid', 'ask'] as const) {
    const adding = side === addingSide;
    const mult = adding ? shape.adding : shape.reducing;
    if (mult <= 0) continue;
    let remaining = headroom[side];
    for (let i = 0; i < cfg.levels; i++) {
      if (adding && shape.addingLevels === 'none') break;
      if (adding && shape.addingLevels === 'outermost' && i !== cfg.levels - 1) continue;

      const distBps = halfSpreadBps + i * cfg.levelStepBps;
      const rawPrice = side === 'bid' ? reservation * (1 - distBps / 1e4) : reservation * (1 + distBps / 1e4);
      let priceTicks = side === 'bid' ? Math.floor(rawPrice / cfg.tickSize + 1e-9) : Math.ceil(rawPrice / cfg.tickSize - 1e-9);
      // Post-only: never cross the opposite side of the book.
      if (side === 'bid' && m.bestAsk !== undefined) priceTicks = Math.min(priceTicks, Math.round(m.bestAsk / cfg.tickSize) - 1);
      if (side === 'ask' && m.bestBid !== undefined) priceTicks = Math.max(priceTicks, Math.round(m.bestBid / cfg.tickSize) + 1);
      if (priceTicks <= 0) continue;

      const wantSize = Math.min(cfg.baseSize * Math.pow(cfg.sizeDecay, i) * mult, remaining);
      const sizeLots = Math.floor(wantSize / cfg.lotSize + 1e-9);
      if (sizeLots <= 0) break;
      const price = priceTicks * cfg.tickSize;
      const size = sizeLots * cfg.lotSize;
      if (price * size < cfg.minNotional) continue;
      remaining -= size;
      quotes.push({ side, level: i, priceTicks, sizeLots, price, size, postOnly: true });
    }
  }

  // A skewed reservation can push a level onto the other side's price; drop any crossed pair.
  const bestBidTicks = Math.max(-Infinity, ...quotes.filter((x) => x.side === 'bid').map((x) => x.priceTicks));
  const bestAskTicks = Math.min(Infinity, ...quotes.filter((x) => x.side === 'ask').map((x) => x.priceTicks));
  if (bestBidTicks >= bestAskTicks) throw new Error(`internal: own quotes cross (${bestBidTicks} >= ${bestAskTicks})`);

  return { band, q, reservation, halfSpreadBps, quotes };
}

export interface RestingOrder {
  wallet: string;
  side: Side;
  priceTicks: number;
}

/**
 * Self-trade prevention across protocol wallets on the same market: drop any
 * new quote that would match a resting order from another registered wallet.
 * Run this in addition to the venue's own STP flag where one exists.
 */
export function removeSelfCrossing(quotes: Quote[], wallet: string, ownResting: RestingOrder[]): Quote[] {
  const others = ownResting.filter((o) => o.wallet !== wallet);
  const minOtherAsk = Math.min(Infinity, ...others.filter((o) => o.side === 'ask').map((o) => o.priceTicks));
  const maxOtherBid = Math.max(-Infinity, ...others.filter((o) => o.side === 'bid').map((o) => o.priceTicks));
  return quotes.filter((q) => (q.side === 'bid' ? q.priceTicks < minOtherAsk : q.priceTicks > maxOtherBid));
}
