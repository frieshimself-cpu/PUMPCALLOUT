-- Engineering target audit. One row per data-measurable target in TARGETS.md.
-- pass is NULL when there is no data to measure yet.
-- Thresholds are fixed here and must match TARGETS.md.

SET search_path = disclosure;

CREATE OR REPLACE VIEW v_target_audit AS
WITH
q1 AS (SELECT min(two_sided_uptime)::numeric AS v FROM v_daily_quote_uptime),
q2 AS (SELECT percentile_cont(0.5) WITHIN GROUP (ORDER BY avg_spread_bps)::numeric AS v
       FROM quote_stats WHERE avg_spread_bps IS NOT NULL),
r1 AS (SELECT count(*)::numeric AS v FROM v_disclosure_exceptions WHERE kind = 'self_trade'),
r2 AS (
  -- A minute bucket counts if it starts after a halt and no reset for that wallet happened in between.
  SELECT count(DISTINCT (q.wallet, q.market, q.minute))::numeric AS v
  FROM quote_stats q
  JOIN risk_events e ON e.wallet = q.wallet AND e.mode = 'halted' AND q.minute >= e.ts
  WHERE q.two_sided_seconds > 0
    AND NOT EXISTS (SELECT 1 FROM risk_resets r WHERE r.wallet = q.wallet AND r.ts > e.ts AND r.ts <= q.minute)
),
q4 AS (SELECT max(p99_ms)::numeric AS v FROM latency_stats WHERE metric = 'book_to_send'),
r3 AS (SELECT percentile_cont(0.99) WITHIN GROUP (ORDER BY latency_ms)::numeric AS v FROM cancel_all_events),
w2 AS (SELECT count(*)::numeric AS v FROM wallet_transfers
       WHERE approval = 'auto' AND purpose IN ('top_up', 'gas_top_up') AND amount_usd > 25000),
w3 AS (SELECT max(s)::numeric AS v FROM (
         SELECT sum(amount_usd) AS s FROM wallet_transfers
         WHERE approval = 'auto' AND purpose IN ('top_up', 'gas_top_up')
         GROUP BY date_trunc('day', ts AT TIME ZONE 'UTC')) d),
w5 AS (SELECT count(*)::numeric AS v FROM v_disclosure_exceptions WHERE kind = 'outside_registered_window'),
rw1 AS (SELECT count(*)::numeric AS v FROM reward_claims WHERE cost_usd >= value_usd),
rw2 AS (SELECT (sum(cost_usd) / nullif(sum(value_usd), 0))::numeric AS v FROM reward_claims),
d1 AS (SELECT percentile_cont(0.99) WITHIN GROUP (ORDER BY extract(epoch FROM ingested_at - ts))::numeric AS v
       FROM v_trades_classified WHERE volume_class <> 'organic'),
has AS (SELECT
  EXISTS (SELECT 1 FROM trades)           AS trades,
  EXISTS (SELECT 1 FROM quote_stats)      AS quotes,
  EXISTS (SELECT 1 FROM wallet_transfers) AS transfers,
  EXISTS (SELECT 1 FROM reward_claims)    AS claims)
SELECT id, target, measured, comparator, threshold,
       CASE WHEN measured IS NULL THEN NULL
            WHEN comparator = '>=' THEN measured >= threshold
            ELSE measured <= threshold END AS pass
FROM (
  SELECT 'Q1'  AS id, 'min daily two-sided uptime'            AS target, (SELECT v FROM q1)  AS measured, '>=' AS comparator, 0.95   AS threshold
  UNION ALL SELECT 'Q2',  'median top-of-book spread (bps)',  (SELECT v FROM q2),  '<=', 40
  UNION ALL SELECT 'Q4',  'worst per-minute p99 book->send (ms)', (SELECT v FROM q4), '<=', 100
  UNION ALL SELECT 'R1',  'self-trades',                      CASE WHEN (SELECT trades FROM has)    THEN (SELECT v FROM r1)  END, '<=', 0
  UNION ALL SELECT 'R2',  'minutes quoted while halted',      CASE WHEN (SELECT quotes FROM has)    THEN (SELECT v FROM r2)  END, '<=', 0
  UNION ALL SELECT 'R3',  'p99 trip->cancel-all dispatch (ms)', (SELECT v FROM r3), '<=', 250
  UNION ALL SELECT 'W2',  'auto top-ups above $25k',          CASE WHEN (SELECT transfers FROM has) THEN (SELECT v FROM w2)  END, '<=', 0
  UNION ALL SELECT 'W3',  'max auto top-ups per UTC day ($)', (SELECT v FROM w3),  '<=', 100000
  UNION ALL SELECT 'W5',  'trades outside registered window', CASE WHEN (SELECT trades FROM has)    THEN (SELECT v FROM w5)  END, '<=', 0
  UNION ALL SELECT 'RW1', 'claims at a loss',                 CASE WHEN (SELECT claims FROM has)    THEN (SELECT v FROM rw1) END, '<=', 0
  UNION ALL SELECT 'RW2', 'claim cost / value claimed',       (SELECT v FROM rw2), '<=', 0.10
  UNION ALL SELECT 'D1',  'p99 ingestion lag (s)',            (SELECT v FROM d1),  '<=', 300
) t;

GRANT SELECT ON v_target_audit TO disclosure_reader;
