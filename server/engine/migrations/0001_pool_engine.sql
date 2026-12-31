-- Pool engine schema.
--
-- SIMULATED MONEY ONLY. Every balance is a simulated USD-cent figure and nothing
-- here connects to a payment provider. The engine starts 'disabled', and the
-- CHECKs below allow no live value.
--
-- Account and round ids belong to the exchange and are opaque strings here.

CREATE TABLE engine_settings (
  key TEXT PRIMARY KEY CHECK (key = 'mode'),
  value TEXT NOT NULL CHECK (value IN ('disabled', 'simulated')),
  updated_at TIMESTAMPTZ NOT NULL DEFAULT NOW()
);
INSERT INTO engine_settings (key, value) VALUES ('mode', 'disabled');

CREATE FUNCTION fn_forbid_append_only_mutation()
RETURNS TRIGGER LANGUAGE plpgsql AS $$
BEGIN
  RAISE EXCEPTION '% is append-only and cannot be modified or deleted', TG_TABLE_NAME;
END;
$$;

CREATE TABLE pool_markets (
  id TEXT PRIMARY KEY CHECK (length(trim(id)) BETWEEN 1 AND 128),
  round_id TEXT NOT NULL UNIQUE CHECK (length(trim(round_id)) BETWEEN 1 AND 128),
  name TEXT NOT NULL CHECK (length(trim(name)) BETWEEN 1 AND 200),
  money_mode TEXT NOT NULL DEFAULT 'simulated' CHECK (money_mode = 'simulated'),
  status TEXT NOT NULL DEFAULT 'pending' CHECK (status IN ('pending', 'open', 'late', 'defaulted', 'closed')),
  raised_cents BIGINT NOT NULL CHECK (raised_cents > 0),
  repayment_cap_cents BIGINT NOT NULL CHECK (repayment_cap_cents > 0),
  unpaid_cents BIGINT NOT NULL CHECK (unpaid_cents >= 0),
  share_bps INTEGER NOT NULL CHECK (share_bps BETWEEN 1 AND 10000),
  matures_on DATE NOT NULL,
  reconcile_day INTEGER NOT NULL DEFAULT 1 CHECK (reconcile_day BETWEEN 1 AND 28),
  reconciled_count INTEGER NOT NULL DEFAULT 0 CHECK (reconciled_count >= 0),
  trust_e4 INTEGER NOT NULL DEFAULT 9900 CHECK (trust_e4 BETWEEN 0 AND 10000),
  pool_size_cents BIGINT NOT NULL DEFAULT 0 CHECK (pool_size_cents >= 0),
  first_loss_cents BIGINT NOT NULL DEFAULT 0 CHECK (first_loss_cents >= 0),
  pool_held_cents BIGINT NOT NULL DEFAULT 0 CHECK (pool_held_cents >= 0),
  pool_cost_cents BIGINT NOT NULL DEFAULT 0 CHECK (pool_cost_cents >= 0),
  last_run_day DATE,
  created_by TEXT NOT NULL,
  created_at TIMESTAMPTZ NOT NULL DEFAULT NOW(),
  updated_at TIMESTAMPTZ NOT NULL DEFAULT NOW(),
  CHECK (unpaid_cents <= repayment_cap_cents),
  CHECK (repayment_cap_cents >= raised_cents),
  CHECK (first_loss_cents <= pool_size_cents)
);

-- Who holds how much. account_key is an exchange account id, or 'pool'. 100 face
-- cents = one unit = the right to receive USD 1 of the remaining repayment.
CREATE TABLE pool_accounts (
  market_id TEXT NOT NULL REFERENCES pool_markets(id) ON DELETE RESTRICT,
  account_key TEXT NOT NULL CHECK (length(trim(account_key)) BETWEEN 1 AND 128),
  cash_cents BIGINT NOT NULL DEFAULT 0 CHECK (cash_cents >= 0),
  face_cents BIGINT NOT NULL DEFAULT 0 CHECK (face_cents >= 0),
  updated_at TIMESTAMPTZ NOT NULL DEFAULT NOW(),
  PRIMARY KEY (market_id, account_key)
);

-- Append-only history of every balance change; pool_accounts must equal its sums.
CREATE TABLE pool_ledger (
  id BIGSERIAL PRIMARY KEY,
  market_id TEXT NOT NULL,
  account_key TEXT NOT NULL,
  entry_type TEXT NOT NULL CHECK (entry_type IN (
    'issue', 'simulated_deposit', 'pool_funding', 'trade', 'holdback_release', 'repayment'
  )),
  cash_delta BIGINT NOT NULL DEFAULT 0,
  face_delta BIGINT NOT NULL DEFAULT 0,
  ref TEXT NOT NULL CHECK (length(trim(ref)) BETWEEN 1 AND 200),
  created_at TIMESTAMPTZ NOT NULL DEFAULT NOW(),
  FOREIGN KEY (market_id, account_key) REFERENCES pool_accounts(market_id, account_key) ON DELETE RESTRICT,
  CHECK (cash_delta <> 0 OR face_delta <> 0)
);
CREATE INDEX idx_pool_ledger_account ON pool_ledger (market_id, account_key, id);

-- One verified revenue figure per company per day. A missing day has no row.
CREATE TABLE pool_revenue_readings (
  market_id TEXT NOT NULL REFERENCES pool_markets(id) ON DELETE RESTRICT,
  day DATE NOT NULL,
  amount_cents BIGINT NOT NULL CHECK (amount_cents >= 0 AND amount_cents <= 100000000000000),
  source TEXT NOT NULL CHECK (length(trim(source)) BETWEEN 1 AND 300),
  recorded_by TEXT NOT NULL,
  created_at TIMESTAMPTZ NOT NULL DEFAULT NOW(),
  PRIMARY KEY (market_id, day)
);

CREATE TABLE pool_reconciliations (
  market_id TEXT NOT NULL REFERENCES pool_markets(id) ON DELETE RESTRICT,
  period TEXT NOT NULL CHECK (period ~ '^\d{4}-(0[1-9]|1[0-2])$'),
  status TEXT NOT NULL CHECK (status IN ('paid', 'missed', 'paid_late')),
  amount_cents BIGINT NOT NULL DEFAULT 0 CHECK (amount_cents >= 0),
  recorded_by TEXT NOT NULL,
  created_at TIMESTAMPTZ NOT NULL DEFAULT NOW(),
  updated_at TIMESTAMPTZ NOT NULL DEFAULT NOW(),
  PRIMARY KEY (market_id, period),
  CHECK ((status = 'missed') = (amount_cents = 0))
);

-- Orders wait for the next daily batch; whatever is left afterwards expires.
CREATE TABLE pool_orders (
  seq BIGSERIAL UNIQUE,
  id TEXT PRIMARY KEY CHECK (length(trim(id)) BETWEEN 1 AND 128),
  market_id TEXT NOT NULL REFERENCES pool_markets(id) ON DELETE RESTRICT,
  account_id TEXT NOT NULL,
  client_key TEXT NOT NULL CHECK (length(trim(client_key)) BETWEEN 1 AND 128),
  side TEXT NOT NULL CHECK (side IN ('buy', 'sell')),
  face_cents BIGINT NOT NULL CHECK (face_cents > 0 AND face_cents <= 100000000000000),
  limit_e4 INTEGER NOT NULL CHECK (limit_e4 BETWEEN 1 AND 10000),
  filled_face_cents BIGINT NOT NULL DEFAULT 0 CHECK (filled_face_cents >= 0),
  status TEXT NOT NULL DEFAULT 'open' CHECK (status IN ('open', 'filled', 'partial', 'unfilled', 'cancelled')),
  run_day DATE,
  created_at TIMESTAMPTZ NOT NULL DEFAULT NOW(),
  updated_at TIMESTAMPTZ NOT NULL DEFAULT NOW(),
  UNIQUE (market_id, account_id, client_key),
  CHECK (filled_face_cents <= face_cents)
);
CREATE INDEX idx_pool_orders_open ON pool_orders (market_id, seq) WHERE status = 'open';
CREATE INDEX idx_pool_orders_account ON pool_orders (account_id, seq DESC);

CREATE TABLE pool_runs (
  market_id TEXT NOT NULL REFERENCES pool_markets(id) ON DELETE RESTRICT,
  day DATE NOT NULL,
  trust_e4 INTEGER NOT NULL,
  unpaid_cents BIGINT NOT NULL,
  month_revenue_cents BIGINT,
  months_to_repay NUMERIC(12, 4),
  sell_e4 INTEGER,
  buy_e4 INTEGER,
  match_e4 INTEGER,
  reasons JSONB NOT NULL DEFAULT '[]'::jsonb,
  offered_cents BIGINT NOT NULL,
  matched_cents BIGINT NOT NULL,
  pool_bought_cents BIGINT NOT NULL,
  pool_sold_cents BIGINT NOT NULL,
  pool_nav_cents BIGINT,
  rules_json JSONB NOT NULL,
  created_at TIMESTAMPTZ NOT NULL DEFAULT NOW(),
  PRIMARY KEY (market_id, day)
);

CREATE TABLE pool_trades (
  id TEXT PRIMARY KEY CHECK (length(trim(id)) BETWEEN 1 AND 128),
  market_id TEXT NOT NULL,
  day DATE NOT NULL,
  seller_key TEXT NOT NULL,
  buyer_key TEXT NOT NULL,
  sell_order_id TEXT REFERENCES pool_orders(id) ON DELETE RESTRICT,
  buy_order_id TEXT REFERENCES pool_orders(id) ON DELETE RESTRICT,
  face_cents BIGINT NOT NULL CHECK (face_cents > 0),
  price_e4 INTEGER NOT NULL CHECK (price_e4 BETWEEN 1 AND 10000),
  cash_cents BIGINT NOT NULL CHECK (cash_cents >= 0),
  holdback_cents BIGINT NOT NULL DEFAULT 0 CHECK (holdback_cents BETWEEN 0 AND cash_cents),
  created_at TIMESTAMPTZ NOT NULL DEFAULT NOW(),
  FOREIGN KEY (market_id, day) REFERENCES pool_runs(market_id, day) ON DELETE RESTRICT,
  CHECK (seller_key <> buyer_key),
  CHECK (holdback_cents = 0 OR buyer_key = 'pool')
);
CREATE INDEX idx_pool_trades_day ON pool_trades (market_id, day);

CREATE TABLE pool_holdbacks (
  trade_id TEXT PRIMARY KEY REFERENCES pool_trades(id) ON DELETE RESTRICT,
  market_id TEXT NOT NULL REFERENCES pool_markets(id) ON DELETE RESTRICT,
  account_key TEXT NOT NULL,
  amount_cents BIGINT NOT NULL CHECK (amount_cents > 0),
  release_on DATE NOT NULL,
  status TEXT NOT NULL DEFAULT 'held' CHECK (status IN ('held', 'released', 'forfeited')),
  updated_at TIMESTAMPTZ NOT NULL DEFAULT NOW()
);
CREATE INDEX idx_pool_holdbacks_due ON pool_holdbacks (market_id, release_on) WHERE status = 'held';

-- A halt stops the pool until an operator lifts it. A monitor can raise one, never lift
-- one, and no column here can carry a price.
CREATE TABLE pool_halts (
  id TEXT PRIMARY KEY CHECK (length(trim(id)) BETWEEN 1 AND 128),
  market_id TEXT NOT NULL REFERENCES pool_markets(id) ON DELETE RESTRICT,
  source TEXT NOT NULL CHECK (source IN ('monitor', 'operator')),
  reason TEXT NOT NULL CHECK (length(trim(reason)) BETWEEN 1 AND 500),
  probability_bps INTEGER CHECK (probability_bps IS NULL OR probability_bps BETWEEN 0 AND 10000),
  raised_by TEXT,
  raised_at TIMESTAMPTZ NOT NULL DEFAULT NOW(),
  lifted_by TEXT,
  lifted_at TIMESTAMPTZ,
  CHECK ((source = 'operator') = (raised_by IS NOT NULL)),
  CHECK ((lifted_by IS NULL) = (lifted_at IS NULL))
);
CREATE UNIQUE INDEX uq_pool_halts_active ON pool_halts (market_id) WHERE lifted_at IS NULL;

CREATE TABLE audit_events (
  id BIGSERIAL PRIMARY KEY,
  market_id TEXT NOT NULL REFERENCES pool_markets(id) ON DELETE RESTRICT,
  action TEXT NOT NULL,
  actor_role TEXT NOT NULL,
  actor_id TEXT,
  details JSONB NOT NULL DEFAULT '{}'::jsonb,
  created_at TIMESTAMPTZ NOT NULL DEFAULT NOW()
);
CREATE INDEX idx_audit_events_market ON audit_events (market_id, id);

DO $$
DECLARE
  t TEXT;
BEGIN
  FOREACH t IN ARRAY ARRAY['pool_ledger', 'pool_revenue_readings', 'pool_runs', 'pool_trades', 'audit_events'] LOOP
    EXECUTE format(
      'CREATE TRIGGER trg_%s_immutable BEFORE UPDATE OR DELETE ON %I
         FOR EACH ROW EXECUTE FUNCTION fn_forbid_append_only_mutation()', t, t);
  END LOOP;
END
$$;
