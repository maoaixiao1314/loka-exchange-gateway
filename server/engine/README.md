# Loka Pool Engine

**[中文技术说明 · 系统架构、Agent 权限、AMM 撮合、LP 结算与 30 天实测](docs/engine-zh.md)** · [逐日对账案例](docs/month-zh.md)

Daily pricing, matching and liquidity pool engine for the Loka Cash Flow Exchange.

Investors fund a company in return for a fixed total repayment, paid monthly from its revenue. This service lets them sell their remaining claim before the company has repaid. Once a day it computes a price from the company's revenue, matches buyers and sellers, and lets a liquidity pool take what is left, within limits.

> **Simulated funds only.** The engine is not connected to any bank, payment provider or blockchain, and it is disabled until someone enables simulation mode.

See the [deployment and integration guide](docs/integration.md) and [data checklist](docs/data-sources.md).

## Quick start

Requires Node.js 20.6 or later. By default the demo and tests use an in-memory database, so nothing else is needed.

```bash
npm install
npm run demo
npm run demo:lp
npm run demo:risk
npm run demo:month
npm test
```

To run the service, create a PostgreSQL database, copy `.env.example` to `.env` and fill it in. Then:

```bash
node --env-file=.env scripts/migrate.mjs
node --env-file=.env scripts/set-mode.mjs simulated
node --env-file=.env src/server.mjs
```

## How a day works

1. Ask the risk monitor whether to halt. An error or timeout counts as a halt.
2. Release holdbacks that are due.
3. Compute the price from the last 30 days of revenue.
4. Check stop conditions and limits.
5. Match participants at one uniform price, then let the pool take the remainder.
6. Record balances, units, trades and holdbacks in one transaction. Unfilled orders expire.

Running the same day again returns the first result.

### Pricing

```
t    = unpaid amount / (30-day revenue x revenue share)
ask  = q ^ t
bid  = min(ask ^ 2, 0.90)
```

`q` starts at 0.99. It rises slightly with each on-time payment, up to 0.99, and falls after a missed one. With $170,000 unpaid and $170,000 in monthly revenue at a 10% share, `t` is 10, the ask is 0.9044 and the bid is 0.8179.

### Default limits

| Rule | Default |
|---|---|
| Daily pool purchases | 1% of the unpaid amount |
| Pool inventory | 25% of the pool, and 25% of the unpaid amount |
| Minimum cash | 10% of the pool |
| Holdback on pool purchases | 15% for 45 days |
| Before a reconciliation date | sell only for 5 days |
| Loss stop | 12% |
| Before opening | 3 on-time reconciliations |

The pool also stops when today's revenue is missing, when the company cannot repay before maturity, or during a risk halt. A missed company payment stops all trading.

## API

Every /v1 request and GET /metrics needs `Authorization: Bearer <role key>` and `X-Actor-Id: <account or operator id>`. The exchange signs in its own users and must set `X-Actor-Id` itself, never from client input. Keep this service on a private network.

| Endpoint | Role |
|---|---|
| `GET /v1/markets`, `GET /v1/markets/:id` | trader, risk, operator |
| `POST /v1/markets/:id/orders`, `POST /v1/orders/:id/cancel` | trader |
| `POST /v1/markets/:id/halt` | risk, operator |
| `POST /v1/markets` | operator |
| `POST /v1/markets/:id/{open,simulated-cash,revenue,reconcile,run,lift-halt,default}` | operator |

Amounts are integer USD cents. `face_cents: 100` is one unit, and `limit_e4: 8000` is a price of 0.8000.

```json
{ "side": "sell", "face_cents": 300000, "limit_e4": 7500, "client_key": "order-123" }
```

## Code layout

| Path | Purpose |
|---|---|
| `src/core.mjs` | Pricing, matching and limits. Pure computation |
| `src/risk.mjs` | Risk monitor interface. A monitor can halt the pool but cannot change a price |
| `src/service.mjs` | Markets, orders, daily batch and reconciliation |
| `src/server.mjs`, `src/auth.mjs` | HTTP API and role keys |
| `migrations/` | Database schema |
| `scripts/` | Demo, migrations and mode switch |

## Not implemented yet

- Automatic revenue collection and daily scheduling
- A model-based risk monitor; the server uses a simple revenue-drop rule
- Pool liquidation and profit distribution
- Real payments

### AI Twin integration (simulation only)

Run the migrations before upgrading. Set a distinct POOL_ENGINE_TWIN_KEY (32+ characters)
to enable execution. Store keys only on trusted servers. The exchange verifies the
user's consent. The twin gateway authenticates the twin and sets X-Actor-Id from
its identity. Never let a model or browser choose identity headers or hold keys.

1. With the trader key and the user's X-Actor-Id, POST /v1/markets/:id/twin-grants
   with the exact approved instruction below. Persist the returned grant.id.
   Retry with the same client_key and identical parameters to recover the same grant.
   A new key authorizes another order. Grants do not reserve assets.

   ```json
   {"twin_id":"assistant","ttl_seconds":600,"side":"sell","face_cents":300000,"limit_e4":7500,"client_key":"approval-123"}
   ```

2. With the twin key and X-Actor-Id set to assistant, POST an empty object to
   /v1/markets/:id/twin-grants/:grantId/execute. This checks balances and places
   one ordinary batch order. Replays return the same order, even after cancellation.
   The submission window is 1 to 86400 seconds. Expiration does not cancel orders.
3. The trader can POST an empty object to /v1/markets/:id/twin-grants/:grantId/revoke
   before submission. After submission use POST /v1/orders/:orderId/cancel.
4. With the trader key and owner's identity, GET /v1/orders/:orderId for status,
   twin_id and fills including price, quantity, cash, holdback and pool participation.
   The twin key cannot read portfolios, place arbitrary orders or run batches.
   The prefix twin: is reserved for internal order keys.

### Daily automated market making

Set `POOL_ENGINE_CUTOFF_UTC=09:00` for a daily 17:00 Shanghai auction,
then start the migrated service in simulated mode with `node --env-file=.env src/server.mjs`.
Blank keeps manual mode. Configure all replicas identically and synchronize clocks.
Use the same cutoff throughout an order's lifetime. Changing the cutoff with
outstanding orders would change their eligibility.

- The server checks on startup and every 30 seconds after the previous scan.
  Open and late markets run even with no orders. Manual POST /run returns 409
  while scheduling is enabled. A committed run is never settled twice.
- A batch includes orders created from the previous cutoff (inclusive) to today's
  cutoff (exclusive). Cancellation closes at the cutoff. Later orders wait for
  tomorrow. On restart after cutoff the service runs today's outstanding batches.
  Missed historical days are not replayed. Stale orders close unfilled at the
  next batch. Delayed payouts are evaluated then under the usual risk rules.
- Supply daily revenue through the existing revenue endpoint before cutoff.
  The scheduler reads stored observations and does not fetch external data.
  Missing current revenue disables pool quotes. The built-in 7/30-day monitor
  can halt the pool. Peer matching remains subject to the existing trading rules.
  A successful no-quote batch is final for the day.
- Inspect daily_batch logs for market, UTC day, trade count, pool purchases and
  sales (face cents), reasons or error code. Failed markets retry on the next scan
  within the UTC day. Other markets continue independently.

### LP policy preview (operator only)

POST `/v1/markets/:id/lp-preview` with an optional hypothetical FIFO queue.
Example: `{"queue":[{"id":"request-1","units":100000}]}`. One unit is one
original cent of anchor capital. The queue is supplied in arrival order, never
stored or paid. No junior withdrawals or extra anchor purchases are modeled.

This single-cohort simulation values current inventory at the latest batch bid,
excludes seller holdbacks, restores anchor capital before Loka, then allocates
surplus by original contributions. Earnings stay in equity. A proposed 2% issuer
fee is shown separately, never charged or included in NAV. Reconcile the month
of the priced batch before previewing payouts. A changed unpaid balance requires
a new mark. Active halts block payouts. The preview keeps 10% of opening capital
in cash and reprices pending units on each calculation. This is a liquidity
estimate only, not a settlement instruction or a check of post-exit trading limits.

### Persistent LP accounts and simulated settlement

Apply migrations through 0006 before starting the server. Run
`node scripts/demo-lp.mjs` for an isolated $60,000 pool and $10,000 exit.
All routes below are relative to `/v1/markets/:id`. All amounts are USD cents.

1. After opening, the operator calls `POST /lp-register` once. This allocates
   the existing simulated pool funding, without creating another cash deposit.
   Supply exactly one junior and at least one senior. Their combined contributions
   and junior amount must match the opening ledger. Repeating the same allocation
   is safe. See the integration guide for subscriptions and final liquidation.

   ```json
   {"contributions":[{"account_id":"loka","tranche":"junior","amount_cents":1200000},{"account_id":"anchor","tranche":"senior","amount_cents":4800000}]}
   ```

2. `GET /lp` returns accounts, requests and payments. Traders see only their own
   rows. Operators see all holders. Equity is unavailable without a valid mark.
   Portfolio estimates round down to cents. The FIFO settlement allocates any
   remaining rounding cents to continuing holders.
3. A senior trader calls `POST /lp-redeem` with
   `{"units":1000000,"client_key":"exit-1"}`. This locks one million original
   cent units. Cash value floats until paid. The latest simulated trading month
   must be reconciled and priced after repayment. Active halts block new exits.
4. The next eligible daily batch settles FIFO. The operator may also call
   `POST /lp-settle` with `{"client_key":"settlement-1"}`. Use a fresh key for a
   new attempt to pay outstanding units and the original key to replay a receipt.
   The batch: prefix is reserved. At most 1,000 pending requests per market.
   While requests remain pending, new pool purchases stop. Inventory sales and
   company repayments can replenish cash. Outstanding requests keep their place.
5. Settlement debits the pool and credits the holder's simulated trading balance
   in the same transaction. It retires paid units and reduces pool_size_cents
   by their original capital, preserving the opening cash reserve. Profit weights
   follow remaining capital. GET /lp reports post-payment NAV. Daily run records
   retain their original valuation. After full company repayment, use /lp-settle
   to clear pending senior exits without the operating reserve. Defaulted pools
   require separate loss resolution. No real payments or issuer fees are made.

### Shadow risk agent (simulated observations only)

Apply migrations through 0006. Run `npm run demo:risk` for an isolated daily
batch, evidence verification and five synthetic replay scenarios. No API keys,
external requests or customer data are required. The default is shadow mode.
Set `POOL_ENGINE_RISK_AGENT=off` and restart to stop new predictions. There is
no enforcement mode. The 7/30-day rule and the operator halt interface remain
independent. A shadow failure rolls back to a savepoint and records an audit
event without vetoing trading.

**Operator input** — POST `/v1/markets/:id/risk-observations` once per business
date before the UTC cutoff. Supply a simulated snapshot of 7-day rates and
the preceding 30-day reference rates, in basis points (100 = 1%). Flags are
simulated confirmed events known on that date. Example for a manual replay:

```json
{
  "day": "2026-12-10",
  "signals": {
    "refund_bps": 900, "usual_refund_bps": 100,
    "churn_bps": 1250, "usual_churn_bps": 200,
    "channel_changed": true, "founder_departure": true, "sale_talks": false
  }
}
```

Exact retries are safe. Conflicting observations are rejected. Scheduled runs
ignore operating observations received after cutoff. Historical scenarios
should use the replay harness. Revenue and repayment inputs reflect records
available at batch time. Each open-market batch combines the snapshot with
30 daily revenue readings, recent late payments and aggregate eligible sell
orders. No seller identities are sealed. Missing operating data or a revenue
gap produces insufficient_data. The report records unpaid principal and pool
inventory cost as context, not predictors.

**Review** — risk and operator keys can GET `/v1/markets/:id/risk-reports`
(latest 90) and POST `/v1/markets/:id/risk-reviews` with
`{"day":"2026-12-10","finding":"investigate","note":"Check collection channel."}`.
Findings are confirm, dismiss or investigate. One append-only review per report.
None triggers an action. The internal SHA-256 digest covers the original JSON
payload, excluding the reviewer annotation. It detects payload drift but is
not independent proof of publication time.

**Interpretation** — a local Bernoulli naive Bayes model is fitted deterministically
on 2,000 synthetic examples with assumed feature frequencies. Scores 0–10000
rank simulated 30-day distress and are not real default probabilities. Thresholds
1500 and 6500 correspond to review and suggest_halt. The model is not an LLM.
The baseline is also an input feature. Its separate replay measures the rule
alone. The two outputs are not independent estimates.

Replay uses only the rolling history through the evaluated day. An alert counts
as early when first observed 10–30 days before a simulated miss. False alerts
count on observed negative days with a complete forward window. Abstentions
are reported separately. Unwarned events count as misses. These scripted cases
test behavior, not effectiveness. Production requires verified event timestamps,
historical holdout data, calibration, and a separate authorization decision.

### Local visual console

Run `npm ci` and `npm run dashboard`, then open http://127.0.0.1:4179.
Set DASHBOARD_PORT to change the local port. The console binds only to the
loopback interface. It creates a disposable PGlite database, applies migrations,
and runs 30 historical batches using the engine's service functions. No exchange
credentials or production database connection are used. All tabs share the
same simulation. Resetting or restarting discards all changes.

Choose a scenario and advance one simulated day at a time (up to 21 days).
Historical dates are read-only. The five-step replay explains a recorded batch
without placing new orders. Use the AMM view to halt or resume the pool, and the LP
view to queue a simulated Atlas withdrawal. The scenario selector affects the
next day only. Revenue shocks accumulate in the existing 7/30-day monitor.
The console does not start the production scheduler.
