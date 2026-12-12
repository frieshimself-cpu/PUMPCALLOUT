-- Disclosure dashboard schema (PostgreSQL 14+).
--
-- Principles:
--   * Trades are ingested from the venue API / chain indexer, not from the
--     bot's own fill log, so the bot cannot leave trades out.
--   * Volume classification is derived at query time by joining against the
--     public registry. The bot never writes a "protocol" or "organic" flag.
--   * Protocol volume = any trade with a registry wallet on either side.
--     Organic volume = trades with no registry wallet on either side.
--   * The public role reads views only.

CREATE SCHEMA IF NOT EXISTS disclosure;
SET search_path = disclosure;

CREATE TYPE wallet_tier AS ENUM ('cold', 'warm', 'hot');
CREATE TYPE wallet_role AS ENUM ('treasury', 'funding', 'market_maker', 'reward_receiver');
CREATE TYPE risk_mode   AS ENUM ('widen', 'reduce_only', 'paused', 'halted');

-- Every published version of config/registry.json, with its hash, so anyone can
-- check the dashboard against the file they downloaded.
CREATE TABLE registry_versions (
  version        integer     PRIMARY KEY,
  published_at   timestamptz NOT NULL,
  content_sha256 char(64)    NOT NULL CHECK (content_sha256 ~ '^[0-9a-f]{64}$'),
  source_url     text
);

CREATE TABLE wallets (
  address          text        PRIMARY KEY,
  label            text        NOT NULL UNIQUE,
  tier             wallet_tier NOT NULL,
  role             wallet_role NOT NULL,
  custody          text        NOT NULL CHECK (custody IN ('multisig', 'hardware', 'kms')),
  signers          text        CHECK (signers ~ '^\d+-of-\d+$'),
  strategy         text,
  venue            text,
  added_at         timestamptz NOT NULL,
  retired_at       timestamptz,
  registry_version integer     NOT NULL REFERENCES registry_versions(version),
  CHECK (retired_at IS NULL OR retired_at > added_at),
  CHECK (role <> 'market_maker' OR (tier = 'hot' AND strategy IS NOT NULL AND venue IS NOT NULL)),
  CHECK (custody <> 'multisig' OR signers IS NOT NULL)
);

CREATE TABLE trades (
  venue          text           NOT NULL,
  trade_id       text           NOT NULL,
  market         text           NOT NULL,
  ts             timestamptz    NOT NULL,
  price          numeric(38,18) NOT NULL CHECK (price > 0),
  base_qty       numeric(38,18) NOT NULL CHECK (base_qty > 0),
  notional_usd   numeric(24,6)  NOT NULL CHECK (notional_usd >= 0),
  maker_address  text           NOT NULL,
  taker_address  text           NOT NULL,
  taker_side     text           NOT NULL CHECK (taker_side IN ('buy', 'sell')),
  source         text           NOT NULL CHECK (source IN ('venue_api', 'chain_indexer')),
  ingested_at    timestamptz    NOT NULL DEFAULT now(),
  PRIMARY KEY (venue, trade_id)
);
CREATE INDEX trades_market_ts ON trades (market, ts);
CREATE INDEX trades_maker     ON trades (maker_address, ts);
CREATE INDEX trades_taker     ON trades (taker_address, ts);

CREATE TABLE inventory_snapshots (
  ts         timestamptz    NOT NULL,
  address    text           NOT NULL REFERENCES wallets(address),
  asset      text           NOT NULL,
  qty        numeric(38,18) NOT NULL,
  value_usd  numeric(24,6)  NOT NULL,
  PRIMARY KEY (address, asset, ts)
);

CREATE TABLE wallet_transfers (
  tx_id         text           PRIMARY KEY,
  ts            timestamptz    NOT NULL,
  from_address  text           NOT NULL REFERENCES wallets(address),
  to_address    text           NOT NULL REFERENCES wallets(address),
  asset         text           NOT NULL,
  amount        numeric(38,18) NOT NULL CHECK (amount > 0),
  amount_usd    numeric(24,6)  NOT NULL CHECK (amount_usd >= 0),
  purpose       text           NOT NULL CHECK (purpose IN ('top_up', 'sweep', 'gas_top_up', 'treasury', 'reward_forward')),
  approval      text           NOT NULL CHECK (approval IN ('auto', 'cosign')),
  CHECK (from_address <> to_address)
);

CREATE TABLE reward_claims (
  tx_id            text           PRIMARY KEY,
  ts               timestamptz    NOT NULL,
  wallet           text           NOT NULL REFERENCES wallets(address),
  receiver         text           NOT NULL REFERENCES wallets(address),
  program          text           NOT NULL,
  epoch            integer        NOT NULL,
  amount           numeric(38,18) NOT NULL CHECK (amount >= 0),
  value_usd        numeric(24,6)  NOT NULL CHECK (value_usd >= 0),
  cost_usd         numeric(24,6)  NOT NULL CHECK (cost_usd >= 0),
  reason           text           NOT NULL
);
CREATE INDEX reward_claims_program_epoch ON reward_claims (program, epoch);

CREATE TABLE risk_events (
  id          bigint GENERATED ALWAYS AS IDENTITY PRIMARY KEY,
  ts          timestamptz NOT NULL,
  wallet      text        NOT NULL REFERENCES wallets(address),
  breaker     text        NOT NULL,
  mode        risk_mode   NOT NULL,
  value       double precision NOT NULL,
  threshold   double precision NOT NULL,
  message     text        NOT NULL
);
CREATE INDEX risk_events_wallet_ts ON risk_events (wallet, ts);

CREATE TABLE risk_resets (
  id        bigint GENERATED ALWAYS AS IDENTITY PRIMARY KEY,
  ts        timestamptz NOT NULL,
  wallet    text        NOT NULL REFERENCES wallets(address),
  operator  text        NOT NULL,
  reason    text        NOT NULL
);

-- One row per wallet per market per minute.
CREATE TABLE quote_stats (
  minute              timestamptz   NOT NULL,
  wallet              text          NOT NULL REFERENCES wallets(address),
  market              text          NOT NULL,
  two_sided_seconds   smallint      NOT NULL CHECK (two_sided_seconds BETWEEN 0 AND 60),
  avg_spread_bps      numeric(10,3),
  avg_depth_usd       numeric(24,6),
  PRIMARY KEY (wallet, market, minute)
);

CREATE TABLE latency_stats (
  minute   timestamptz   NOT NULL,
  wallet   text          NOT NULL REFERENCES wallets(address),
  metric   text          NOT NULL CHECK (metric IN ('book_to_send')),
  n        integer       NOT NULL CHECK (n > 0),
  p99_ms   numeric(12,3) NOT NULL CHECK (p99_ms >= 0),
  max_ms   numeric(12,3) NOT NULL CHECK (max_ms >= p99_ms),
  PRIMARY KEY (wallet, metric, minute)
);

CREATE TABLE cancel_all_events (
  id          bigint GENERATED ALWAYS AS IDENTITY PRIMARY KEY,
  ts          timestamptz   NOT NULL,
  wallet      text          NOT NULL REFERENCES wallets(address),
  market      text          NOT NULL,
  breaker     text          NOT NULL,
  latency_ms  numeric(12,3) NOT NULL CHECK (latency_ms >= 0)
);

-- ---------------------------------------------------------------- views

CREATE VIEW v_wallets AS
SELECT address, label, tier, role, custody, signers, strategy, venue, added_at, retired_at, registry_version
FROM wallets;

CREATE VIEW v_trades_classified AS
SELECT
  t.venue, t.trade_id, t.market, t.ts, t.price, t.base_qty, t.notional_usd,
  t.maker_address, t.taker_address, t.taker_side, t.source, t.ingested_at,
  mw.label AS maker_label,
  tw.label AS taker_label,
  (mw.address IS NOT NULL) AS maker_is_protocol,
  (tw.address IS NOT NULL) AS taker_is_protocol,
  CASE
    WHEN mw.address IS NOT NULL AND tw.address IS NOT NULL THEN 'protocol_self'
    WHEN mw.address IS NOT NULL OR  tw.address IS NOT NULL THEN 'protocol'
    ELSE 'organic'
  END AS volume_class
FROM trades t
LEFT JOIN wallets mw ON mw.address = t.maker_address
LEFT JOIN wallets tw ON tw.address = t.taker_address;

CREATE VIEW v_daily_volume_split AS
SELECT
  date_trunc('day', ts) AS day,
  venue,
  market,
  count(*)                                                                         AS trades,
  sum(notional_usd)                                                                AS total_usd,
  coalesce(sum(notional_usd) FILTER (WHERE volume_class <> 'organic'), 0)          AS protocol_usd,
  coalesce(sum(notional_usd) FILTER (WHERE volume_class = 'organic'), 0)           AS organic_usd,
  coalesce(sum(notional_usd) FILTER (WHERE volume_class = 'protocol_self'), 0)     AS self_trade_usd,
  round(coalesce(sum(notional_usd) FILTER (WHERE volume_class <> 'organic'), 0)
        / nullif(sum(notional_usd), 0), 4)                                         AS protocol_share
FROM v_trades_classified
GROUP BY 1, 2, 3;

-- Anything that contradicts the registry: protocol-on-both-sides fills, and
-- registry wallets trading outside their registered window.
CREATE VIEW v_disclosure_exceptions AS
SELECT 'self_trade' AS kind, c.venue, c.trade_id, c.ts, c.maker_address AS address, c.notional_usd
FROM v_trades_classified c
WHERE c.volume_class = 'protocol_self'
UNION ALL
SELECT 'outside_registered_window', t.venue, t.trade_id, t.ts, w.address, t.notional_usd
FROM trades t
JOIN wallets w ON w.address IN (t.maker_address, t.taker_address)
WHERE t.ts < w.added_at OR (w.retired_at IS NOT NULL AND t.ts > w.retired_at);

CREATE VIEW v_wallet_balances_latest AS
SELECT DISTINCT ON (s.address, s.asset)
  s.address, w.label, w.tier, w.role, s.asset, s.qty, s.value_usd, s.ts
FROM inventory_snapshots s
JOIN wallets w USING (address)
ORDER BY s.address, s.asset, s.ts DESC;

CREATE VIEW v_transfers AS
SELECT t.tx_id, t.ts, t.from_address, f.label AS from_label, t.to_address, d.label AS to_label,
       t.asset, t.amount, t.amount_usd, t.purpose, t.approval
FROM wallet_transfers t
JOIN wallets f ON f.address = t.from_address
JOIN wallets d ON d.address = t.to_address;

CREATE VIEW v_rewards_by_epoch AS
SELECT program, epoch, count(*) AS claims, sum(amount) AS amount, sum(value_usd) AS value_usd,
       sum(cost_usd) AS cost_usd, min(ts) AS first_claim, max(ts) AS last_claim
FROM reward_claims
GROUP BY program, epoch;

-- Operator identity is kept internal; the public sees that a reset happened and why.
CREATE VIEW v_risk_events AS
SELECT e.ts, e.wallet, w.label, e.breaker, e.mode::text AS mode, e.value, e.threshold, e.message
FROM risk_events e JOIN wallets w ON w.address = e.wallet
UNION ALL
SELECT r.ts, r.wallet, w.label, 'manual_reset', 'normal', NULL, NULL, r.reason
FROM risk_resets r JOIN wallets w ON w.address = r.wallet;

-- Uptime is measured against every minute a market-maker wallet was registered
-- (UTC days, up to now), so minutes with no quote_stats row count as zero.
CREATE VIEW v_daily_quote_uptime AS
WITH days AS (
  SELECT w.address AS wallet, w.label, d AS day,
         greatest(d, w.added_at) AS from_ts,
         least(d + interval '1 day', coalesce(w.retired_at, 'infinity'::timestamptz), now()) AS to_ts
  FROM wallets w
  CROSS JOIN LATERAL generate_series(
    date_trunc('day', w.added_at, 'UTC'),
    date_trunc('day', least(coalesce(w.retired_at, now()), now()), 'UTC'),
    interval '1 day') AS d
  WHERE w.role = 'market_maker'
)
SELECT d.day, d.wallet, d.label,
       round(extract(epoch FROM d.to_ts - d.from_ts)::numeric / 60, 1)            AS expected_minutes,
       coalesce(sum(q.two_sided_seconds), 0)                                       AS two_sided_seconds,
       round(least(1, coalesce(sum(q.two_sided_seconds), 0)
             / nullif(extract(epoch FROM d.to_ts - d.from_ts), 0))::numeric, 4)    AS two_sided_uptime,
       round(avg(q.avg_spread_bps), 3)                                             AS avg_spread_bps,
       round(avg(q.avg_depth_usd), 2)                                              AS avg_depth_usd
FROM days d
LEFT JOIN quote_stats q
  ON q.wallet = d.wallet AND q.minute >= date_trunc('minute', d.from_ts) AND q.minute < d.to_ts
WHERE d.to_ts > d.from_ts
GROUP BY d.day, d.wallet, d.label, d.from_ts, d.to_ts;

-- Per-minute latency from book receipt to replacement orders sent (target Q4).
CREATE VIEW v_latency AS
SELECT minute, wallet, metric, n, p99_ms, max_ms FROM latency_stats;

-- Every cancel-all with its dispatch latency from the moment the breaker threshold was crossed (target R3).
CREATE VIEW v_cancel_all_events AS
SELECT c.ts, c.wallet, w.label, c.market, c.breaker, c.latency_ms
FROM cancel_all_events c JOIN wallets w ON w.address = c.wallet;

-- ---------------------------------------------------------------- access

DO $$ BEGIN
  IF NOT EXISTS (SELECT 1 FROM pg_roles WHERE rolname = 'disclosure_reader') THEN
    CREATE ROLE disclosure_reader NOLOGIN;
  END IF;
END $$;

GRANT USAGE ON SCHEMA disclosure TO disclosure_reader;
GRANT SELECT ON
  registry_versions, v_wallets, v_trades_classified, v_daily_volume_split, v_disclosure_exceptions,
  v_wallet_balances_latest, v_transfers, v_rewards_by_epoch, v_risk_events, v_daily_quote_uptime,
  v_latency, v_cancel_all_events
TO disclosure_reader;
