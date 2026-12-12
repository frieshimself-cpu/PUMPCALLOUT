/**
 * Inventory, cash and PnL for one hot wallet, in quote units (assumed USD-pegged).
 * PnL excludes capital flows: top-ups and sweeps move netDeposits with cash.
 */
import type { Side } from '../quoting/engine.js';

export class Position {
  inventory: number;
  cash: number;
  private netDeposits: number | null = null;

  constructor(init: { inventory: number; cash: number }) {
    this.inventory = init.inventory;
    this.cash = init.cash;
  }

  get initialized(): boolean {
    return this.netDeposits !== null;
  }

  /** Fix the PnL baseline at the first mark. */
  initialize(mid: number): void {
    if (this.netDeposits === null) this.netDeposits = this.equity(mid);
  }

  applyFill(f: { side: Side; price: number; size: number; feeQuote: number }): void {
    const notional = f.price * f.size;
    if (f.side === 'bid') {
      this.inventory += f.size;
      this.cash -= notional;
    } else {
      this.inventory -= f.size;
      this.cash += notional;
    }
    this.cash -= f.feeQuote;
  }

  /** Signed quote-asset transfer: + for top-up, - for sweep. */
  applyQuoteFlow(amount: number): void {
    this.cash += amount;
    if (this.netDeposits !== null) this.netDeposits += amount;
  }

  equity(mid: number): number {
    return this.cash + this.inventory * mid;
  }

  pnl(mid: number): number {
    return this.netDeposits === null ? 0 : this.equity(mid) - this.netDeposits;
  }
}
