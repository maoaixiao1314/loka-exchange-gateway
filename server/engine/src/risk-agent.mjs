import { createHash } from 'node:crypto';
import { revenueDropMonitor } from './risk.mjs';

export const version = 'synthetic-bernoulli-v1';
export const digest = text => createHash('sha256').update(text).digest('hex');
const names = ['revenue_drop','refund_spike','churn_spike','channel_changed',
  'founder_departure','sale_talks','concentrated_selling','recent_late_payment'];

// Simulated populations, NOT estimated from issuers. Frequencies are assumptions.
// A seeded sample makes training and the sealed result reproducible.
const populations = [
  [0.06,0.08,0.09,0.04,0.02,0.08,0.10,0.07],
  [0.55,0.53,0.55,0.25,0.19,0.15,0.44,0.42],
];
function train() {
  let seed = 12345;
  const random = () => ((seed = (Math.imul(seed,1664525) + 1013904223) >>> 0) / 4294967296);
  return populations.map((rates, outcome) => {
    const n = outcome ? 200 : 1800;
    const counts = rates.map(() => 0);
    for (let i=0; i<n; i++) rates.forEach((p,j) => { if (random() < p) counts[j]++; });
    return { prior: n / 2000, likelihood: counts.map(c => (c+1)/(n+2)) };
  });
}
const [normal, distress] = train();

export function validateSignals(data) {
  const numeric = ['refund_bps','usual_refund_bps','churn_bps','usual_churn_bps'];
  const flags = ['channel_changed','founder_departure','sale_talks'];
  if (!data || typeof data !== 'object' || Array.isArray(data) ||
      Object.keys(data).length !== numeric.length + flags.length ||
      !numeric.every(k => Number.isInteger(data[k]) && data[k]>=0 && data[k]<=10000) ||
      !flags.every(k => typeof data[k] === 'boolean')) return false;
  return true;
}

export function sellingStats(orders) {
  const sellers = new Map();
  let volume = 0, count = 0, largest = 0;
  for (const o of orders) {
    if (o.side !== 'sell') continue;
    count++;
    volume += o.face_cents;
    const amount = (sellers.get(o.account_id) ?? 0) + o.face_cents;
    sellers.set(o.account_id,amount);
    largest = Math.max(largest,amount);
  }
  return { count, sellers: sellers.size, volume, top_bps: volume ? Math.floor(10000*largest/volume) : 0 };
}

// Bayesian evidence is scored locally. Scores are rankings, not calibrated probabilities.
export async function predict(input) {
  const { dailyRevenue, signals: s, selling, recentLate } = input;
  const baseline = await revenueDropMonitor({ dailyRevenue });
  const base = { version, mode: 'shadow', horizon_days: 30, baseline_halt: baseline.halt, executed: false };
  const missing = [];
  if (!validateSignals(s)) missing.push('operating_signals');
  if (dailyRevenue.length < 30 || dailyRevenue.slice(-30).some(x => x == null)) missing.push('revenue_history');
  if (missing.length) return { ...base, recommendation: 'insufficient_data', missing, score: null, evidence: [] };
  const flags = [baseline.halt, s.refund_bps-s.usual_refund_bps >= 400,
    s.churn_bps-s.usual_churn_bps >= 500, s.channel_changed, s.founder_departure,
    s.sale_talks, selling.count >= 5 && selling.top_bps >= 7500, recentLate];
  const evidence = [];
  let odds = Math.log(distress.prior / normal.prior);
  for (const [i, active] of flags.entries()) {
    const p = distress.likelihood[i], q = normal.likelihood[i];
    odds += Math.log(active ? p/q : (1-p)/(1-q));
    if (active) evidence.push(names[i]);
  }
  const score = Math.round(10000/(1+Math.exp(-odds)));
  return { ...base, score, evidence,
    recommendation: score >= 6500 ? 'suggest_halt' : score >= 1500 ? 'review' : 'observe' };
}

export async function sealPrediction(client, { market, day, dailyRevenue, orders, cutoffAt }) {
  const { rows: [row] } = await client.query(
    `SELECT (SELECT signals FROM risk_observations WHERE market_id=$1 AND day=$2::date
       AND ($3::timestamptz IS NULL OR created_at <= $3)) AS signals,
       EXISTS (SELECT 1 FROM pool_reconciliations WHERE market_id=$1
         AND period BETWEEN to_char($2::date - interval '2 months','YYYY-MM') AND to_char($2::date,'YYYY-MM')
         AND status IN ('missed','paid_late')) AS late`, [market.id,day,cutoffAt]);
  const input = { dailyRevenue, signals: row.signals, selling: sellingStats(orders),
    recentLate: row.late, unpaid_cents: market.unpaid_cents, pool_cost_cents: market.pool_cost_cents };
  const prediction = await predict(input);
  const payload = JSON.stringify({ market_id: market.id, day, cutoffAt, input, prediction });
  await client.query('INSERT INTO risk_predictions(market_id,day,payload,digest) VALUES ($1,$2,$3,$4)',
    [market.id,day,payload,digest(payload)]);
  return prediction;
}
