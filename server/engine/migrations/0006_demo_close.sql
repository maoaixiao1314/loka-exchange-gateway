CREATE TABLE demo_closes (
  market_id text NOT NULL,
  day date NOT NULL,
  demo_close jsonb NOT NULL,
  PRIMARY KEY(market_id, day),
  FOREIGN KEY(market_id, day) REFERENCES pool_runs(market_id, day)
);
