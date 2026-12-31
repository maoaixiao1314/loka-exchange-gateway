# Simulation runbook and integration contracts

## Docker Compose

Install Docker with Compose v2. From the repository root, choose one first start.

- `./deploy/start.sh --demo` enables simulation and creates a synthetic market. Use only with an empty, dedicated database.
- `./deploy/start.sh` migrates and starts without seeding. Fresh databases start disabled. Existing databases retain their mode. Use this command after changing settings.

The script generates a private .env.docker once. Preserve it alongside protected backups. Changing its database passwords alone will not rotate an initialized PostgreSQL volume. Do not commit it. The engine uses a separate database login. PostgreSQL has no published port.

Open http://127.0.0.1:8080/admin with Basic auth. Use admin and ADMIN_PASSWORD for operations or viewer and VIEWER_PASSWORD for inspection. Keep this local or behind authenticated TLS. Shared credentials only identify a role. Require individual operator identity before production.

```sh
docker compose --env-file .env.docker ps
curl -fsS http://127.0.0.1:8080/health
docker compose --env-file .env.docker logs --tail=100 engine
docker compose --env-file .env.docker down
```

The last command stops the stack and preserves pgdata. Back up before upgrades. To enable an empty simulation manually, run
`docker compose --env-file .env.docker exec -T engine node scripts/set-mode.mjs simulated`.
The default cutoff is 09:00 UTC. Set POOL_ENGINE_CUTOFF_UTC empty for manual runs. Seed data does not refresh on later days.

## Monitoring

Scrape GET /metrics with Authorization Bearer POOL_ENGINE_METRICS_KEY and X-Actor-Id set to monitoring. Configure an independent uptime check for /health to detect process or host failure. The service scans every minute, logs alerts and recoveries and optionally POSTs JSON to ALERT_WEBHOOK_URL (HTTPS, expect 2xx). A relay may be required for chat apps. Example payload:

```json
{"event":"engine_alert","at":"2026-12-10T09:06:00Z","counts":{"delayed":1}}
```

Counts include late markets, halts, halts over 24h, batches over five minutes late, missing revenue, loss stops, unreviewed halt suggestions, shadow errors and database failure. Changed counts notify on the next scan. Unchanged alerts repeat every 15 minutes. Delivery failures retry next scan. State is in memory. No external receiver or uptime service is provisioned.

For verification use npm ci and npm test, or set TEST_DATABASE_URL to a dedicated PostgreSQL test database with CREATE permission and run npm test. The harness creates random schemas and drops them on teardown.

## Product handoff

All market actions below use POST /v1/markets/:id/ followed by the named suffix, JSON bodies, Authorization: Bearer <service key> and X-Actor-Id derived on a trusted server. Never send role keys to browsers or models. Product owns identity, consent, market mapping and upstream data verification. Keep product integration for the final stage.

- **Twin**. Product's trader service creates a single-use twin-grants approval for a specific twin, side, face amount, price limit and expiry. The authenticated twin gateway uses POOL_ENGINE_TWIN_KEY for twin-grants/:grantId/execute. Product retrieves orders for the owner and supports revocation before use. Execution places an order for the daily batch. See [payloads](../README.md#ai-twin-integration-simulation-only).
- **Enterprise**. A trusted collector with POOL_ENGINE_FEED_KEY submits enterprise-day. See the [field checklist](data-sources.md). This credential spans markets. Use an internal gateway to enforce company mapping.
- **Model**. Only after data approval, set DEEPSEEK_API_KEY (optional DEEPSEEK_MODEL, default deepseek-flash), or OPENAI_API_KEY, OPENAI_MODEL and OPENAI_RISK_ENABLED=true. DeepSeek wins when both are set. Operator risk-explain accepts {"day":"2026-12-10"}. It sends aggregate signals and evidence to DeepSeek's [chat completions](https://api-docs.deepseek.com/api/create-chat-completion), or to OpenAI's [Responses API](https://developers.openai.com/api/reference/resources/responses/methods/create) with store=false. Commentary cannot change trading or risk controls. No automatic calls.
- **Wallet**. Product supplies the wallet transport. The outbound walletAdapter in src/integrations.mjs expects POST /v1/wallet/{freeze,release,settle,status}, with client_key, market_id, order_id, account_id, integer amount_cents (optional for status), currency USD and mode simulated. Replies echo client_key and status reserved, settled, released, pending or rejected. Agree on authentication, duplicate handling, reservation references, partial fills, counterparties, timeouts, retries and reconciliation before wiring. No transport is installed and matching only posts simulated ledger entries.
- **LP**. See [initial funding and redemption](../README.md#persistent-lp-accounts-and-simulated-settlement). Operator lp-subscribe accepts {"account_id":"Atlas","amount_cents":100000,"client_key":"sub-1"}. This is the combined contribution. An existing senior LP adds to its holding; a new account joins as a senior LP and is returned with "joined":true. The junior stays the opening one. Units are rounded down at NAV with one fifth rounded up for junior. Blocked during impairment, redemption restrictions or pending queues. Operator lp-liquidate accepts {"recovery_cents":0,"client_key":"close-1"} after closure or default with no holds or active halt. Enter only pool recovery, zero for normal closure. Terminal settlement supersedes the queue and includes junior. Reuse the same key and body on retries. These are simulation assumptions pending business approval.
