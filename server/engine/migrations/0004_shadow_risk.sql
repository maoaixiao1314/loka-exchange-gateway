CREATE TABLE risk_observations (
  market_id TEXT NOT NULL REFERENCES pool_markets(id),
  day DATE NOT NULL,
  signals JSONB NOT NULL,
  recorded_by TEXT NOT NULL,
  created_at TIMESTAMPTZ NOT NULL DEFAULT clock_timestamp(),
  PRIMARY KEY (market_id,day)
);
CREATE TABLE risk_predictions (
  market_id TEXT NOT NULL REFERENCES pool_markets(id),
  day DATE NOT NULL,
  payload TEXT NOT NULL,
  digest TEXT NOT NULL CHECK (length(digest)=64),
  created_at TIMESTAMPTZ NOT NULL DEFAULT clock_timestamp(),
  PRIMARY KEY (market_id,day)
);
CREATE TABLE risk_reviews (
  market_id TEXT NOT NULL,
  day DATE NOT NULL,
  reviewer TEXT NOT NULL,
  finding TEXT NOT NULL CHECK (finding IN ('confirm','dismiss','investigate')),
  note TEXT NOT NULL,
  created_at TIMESTAMPTZ NOT NULL DEFAULT clock_timestamp(),
  PRIMARY KEY (market_id,day),
  FOREIGN KEY (market_id,day) REFERENCES risk_predictions(market_id,day)
);
DO $$
DECLARE t TEXT;
BEGIN
  FOREACH t IN ARRAY ARRAY['risk_observations','risk_predictions','risk_reviews'] LOOP
    EXECUTE format('CREATE TRIGGER immutable_%I BEFORE UPDATE OR DELETE ON %I FOR EACH ROW EXECUTE FUNCTION fn_forbid_append_only_mutation()', t,t);
  END LOOP;
END
$$;
