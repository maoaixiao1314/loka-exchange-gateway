ALTER TABLE pool_ledger DROP CONSTRAINT pool_ledger_entry_type_check;
ALTER TABLE pool_ledger ADD CONSTRAINT pool_ledger_entry_type_check CHECK (entry_type IN (
 'issue','simulated_deposit','pool_funding','trade','holdback_release','repayment','lp_redemption',
 'lp_subscription','lp_recovery','lp_final'
));
CREATE TABLE lp_capital_events (
 market_id TEXT NOT NULL REFERENCES pool_markets(id),
 client_key TEXT NOT NULL,
 kind TEXT NOT NULL CHECK (kind IN ('subscribe','liquidate')),
 details JSONB NOT NULL,
 created_at TIMESTAMPTZ NOT NULL DEFAULT clock_timestamp(),
 PRIMARY KEY(market_id,client_key)
);
CREATE UNIQUE INDEX lp_final_once ON lp_capital_events(market_id) WHERE kind='liquidate';
CREATE TRIGGER lp_capital_immutable BEFORE UPDATE OR DELETE ON lp_capital_events
 FOR EACH ROW EXECUTE FUNCTION fn_forbid_append_only_mutation();
