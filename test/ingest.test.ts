import { readFileSync } from 'node:fs';
import { describe, expect, it } from 'vitest';
import { PGlite } from '@electric-sql/pglite';
import { ingestTrades, type IngestedTrade } from '../src/ingest/trades.js';
import { PgDisclosureSink } from '../src/disclosure/pgSink.js';
import { registry, HOT1 } from './helpers.js';

const SCHEMA = readFileSync(new URL('../sql/disclosure_schema.sql', import.meta.url), 'utf8');
const trade = (id: string, maker: string): IngestedTrade => ({
  venue: 'dex', tradeId: id, market: 'TOKEN-USDC', ts: Date.UTC(2026, 11, 12, 12), price: 1, baseQty: 10, notionalUsd: 10,
  maker, taker: '0xAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAA', takerSide: 'buy',
});

describe('ingestTrades', () => {
  it('inserts, ignores duplicates, and normalises addresses so classification matches the registry', async () => {
    const db = new PGlite();
    await db.exec(SCHEMA);
    await new PgDisclosureSink(db).publishRegistry(registry());
    expect(await ingestTrades(db, [trade('a', HOT1.toUpperCase().replace('0X', '0x')), trade('b', HOT1)], 'chain_indexer')).toBe(2);
    expect(await ingestTrades(db, [trade('a', HOT1)], 'venue_api')).toBe(0);
    const { rows } = await db.query<{ volume_class: string }>(`SELECT volume_class FROM disclosure.v_trades_classified WHERE trade_id = 'a'`);
    expect(rows[0]!.volume_class).toBe('protocol');
  });

  it('rejects malformed trades', async () => {
    const db = new PGlite();
    await db.exec(SCHEMA);
    await expect(ingestTrades(db, [{ ...trade('x', HOT1), price: 0 }], 'venue_api')).rejects.toThrow(/invalid trade/);
  });
});
