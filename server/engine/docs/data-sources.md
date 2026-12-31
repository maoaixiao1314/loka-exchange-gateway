# Data access checklist

Start with a single company and de-identified fixtures. No paid external feed is required for simulation. Verify regional prices and licensing before procurement. The engine accepts pushed aggregates. Provider-specific collectors are pending.

| Priority | Provider and owner | Required access and cost |
|---|---|---|
| First | Exchange product team | Internal round, reconciliation, investment and incident records. No external subscription. |
| First | Company billing provider, e.g. [Stripe keys](https://docs.stripe.com/keys) | Company-authorized read-only payments, refunds, subscriptions and cancellation history or signed daily export. [Fees](https://stripe.com/pricing) depend on region and products. No standalone data purchase planned. |
| Optional | [DeepSeek API](https://api-docs.deepseek.com/) | API key for risk commentary. Billed by model and tokens. Receives aggregate indicators only. |
| Optional | [OpenAI API](https://developers.openai.com/api/docs/pricing) | Project API key and Responses-compatible model for commentary. Usage billed by model and tokens. Set spending alerts. |
| Later | [Plaid](https://plaid.com/pricing/) | Authorized bank transactions for settlement reconciliation. Limited US/Canada trial, confirm production pricing and geography. |
| Later | [NewsAPI](https://newsapi.org/pricing) | News leads only. Developer tier for development/testing, 100 requests/day with 24h delay. Business listed at USD 449/month. Check [terms](https://newsapi.org/terms) before use. |
| Hold | [TrustMRR](https://trustmrr.com/docs/api) | Optional revenue cross-check. Confirm pricing directly. Obtain prior written permission for AI use and end-user display under the [terms](https://trustmrr.com/terms) before procurement. |

## Ask product for one sample company

1. Map company, billing account, round_id and market_id. Provide name, revenue share in basis points, repayment cap in USD cents, maturity date, investor account IDs and paid cents. Use pseudonyms. Confirm funding and repayment cutoffs.
2. Supply at least 30 consecutive daily revenue totals and 37 days of source data for 7-day versus preceding 30-day signals. Agree on UTC boundaries, gross vs net, tax, refunds, disputes, FX and subscription churn denominators. Send actual zero only for confirmed zero revenue. Do not fill gaps with zero.
3. Provide monthly period, paid flag, payment amount, due and actual dates and prior late/default outcomes. Keep recovery amounts and dates for validation. Historical labels and evidence belong upstream until a dedicated import is agreed.
4. Record collection channel changes, founder departures and sale discussions with source, observation time and human confirmation. Do not turn missing information into a negative observation. Keep evidence links upstream. Do not transmit payment card details, names or credentials.
5. Engine derives inventory, sell pressure, seller concentration, LP NAV and ledger totals internally.

## Daily feed

Submit before cutoff using the [integration contract](integration.md). Agree on how a completed collection period maps to the batch day before connecting. One consolidated source per market/day. Example POST /v1/markets/:id/enterprise-day:

```json
{
  "day":"2026-12-10","source":"stripe","currency":"USD",
  "verified":true,"amount_cents":566667,
  "signals":{
    "refund_bps":900,"usual_refund_bps":100,
    "churn_bps":1250,"usual_churn_bps":200,
    "channel_changed":true,"founder_departure":true,"sale_talks":false
  }
}
```

100 bps = 1%. Omit the entire signals object when incomplete. The sender attests verification. The engine checks format and consistency only. Exact retries are safe. Conflicts and amendments to processed days require review. Monthly reconciliation is separate. Test missing days, late delivery, duplicate retries and conflicting corrections before enabling a collector.
