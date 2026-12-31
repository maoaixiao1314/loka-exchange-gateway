CREATE TABLE pool_twin_grants (
  id TEXT PRIMARY KEY,
  market_id TEXT NOT NULL REFERENCES pool_markets(id),
  account_id TEXT NOT NULL,
  twin_id TEXT NOT NULL,
  client_key TEXT NOT NULL,
  side TEXT NOT NULL CHECK (side IN ('buy','sell')),
  face_cents BIGINT NOT NULL CHECK (face_cents > 0),
  limit_e4 INTEGER NOT NULL CHECK (limit_e4 BETWEEN 1 AND 10000),
  ttl_seconds INTEGER NOT NULL CHECK (ttl_seconds BETWEEN 1 AND 86400),
  expires_at TIMESTAMPTZ NOT NULL,
  revoked BOOLEAN NOT NULL DEFAULT FALSE,
  order_id TEXT UNIQUE REFERENCES pool_orders(id),
  created_at TIMESTAMPTZ NOT NULL DEFAULT NOW(),
  UNIQUE (market_id, account_id, client_key)
);
CREATE INDEX pool_trades_sell_order ON pool_trades(sell_order_id);
CREATE INDEX pool_trades_buy_order ON pool_trades(buy_order_id);
