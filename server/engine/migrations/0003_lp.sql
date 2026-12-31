ALTER TABLE pool_ledger DROP CONSTRAINT pool_ledger_entry_type_check;
ALTER TABLE pool_ledger ADD CONSTRAINT pool_ledger_entry_type_check CHECK (entry_type IN (
  'issue','simulated_deposit','pool_funding','trade','holdback_release','repayment','lp_redemption'
));

-- One immutable opening subscription per holder. Units are derived from payments.
CREATE TABLE lp_contributions (
  market_id TEXT NOT NULL REFERENCES pool_markets(id),
  account_id TEXT NOT NULL,
  tranche TEXT NOT NULL CHECK (tranche IN ('junior','senior')),
  amount_cents BIGINT NOT NULL CHECK (amount_cents > 0),
  created_at TIMESTAMPTZ NOT NULL DEFAULT NOW(),
  PRIMARY KEY (market_id,account_id)
);
CREATE UNIQUE INDEX lp_one_junior ON lp_contributions(market_id) WHERE tranche='junior';

CREATE TABLE lp_requests (
  seq BIGSERIAL PRIMARY KEY,
  id TEXT NOT NULL UNIQUE,
  market_id TEXT NOT NULL,
  account_id TEXT NOT NULL,
  client_key TEXT NOT NULL,
  units BIGINT NOT NULL CHECK (units > 0),
  created_at TIMESTAMPTZ NOT NULL DEFAULT NOW(),
  UNIQUE (market_id,account_id,client_key),
  UNIQUE (market_id,id),
  FOREIGN KEY (market_id,account_id) REFERENCES lp_contributions(market_id,account_id)
);
CREATE TABLE lp_payments (
  id TEXT PRIMARY KEY,
  market_id TEXT NOT NULL,
  request_id TEXT NOT NULL,
  day DATE NOT NULL,
  units BIGINT NOT NULL CHECK (units > 0),
  amount_cents BIGINT NOT NULL CHECK (amount_cents > 0),
  created_at TIMESTAMPTZ NOT NULL DEFAULT NOW(),
  FOREIGN KEY (market_id,request_id) REFERENCES lp_requests(market_id,id)
);
CREATE INDEX lp_payment_request ON lp_payments(request_id);
CREATE TABLE lp_settlements (
  market_id TEXT NOT NULL REFERENCES pool_markets(id),
  client_key TEXT NOT NULL,
  result JSONB NOT NULL,
  created_at TIMESTAMPTZ NOT NULL DEFAULT NOW(),
  PRIMARY KEY (market_id,client_key)
);
DO $$
DECLARE t TEXT;
BEGIN
  FOREACH t IN ARRAY ARRAY['lp_contributions','lp_requests','lp_payments','lp_settlements'] LOOP
    EXECUTE format('CREATE TRIGGER immutable_%I BEFORE UPDATE OR DELETE ON %I FOR EACH ROW EXECUTE FUNCTION fn_forbid_append_only_mutation()', t, t);
  END LOOP;
END
$$;
