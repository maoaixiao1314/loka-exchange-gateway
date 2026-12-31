// Walks one company through funding, repayments and three trading days: npm run demo
import { revenueDropMonitor } from '../src/risk.mjs';
import * as engine from '../src/service.mjs';
import { openLocalDb } from './local-db.mjs';

const usd = (c) => '$' + (c / 100).toLocaleString('en-US', { minimumFractionDigits: 2, maximumFractionDigits: 2 });
const price = (p) => (p == null ? 'none' : (p / 10_000).toFixed(4));
const WHY = {
  company_late: 'a company payment was missed, all trading stopped',
  revenue_unavailable: "today's revenue was not available, so the pool quotes no price",
  cannot_repay_before_maturity: 'the company cannot repay before maturity, pool stopped',
  risk_halt: 'risk halt, pool stopped',
  quiet_period: 'reconciliation is near, the pool only sells',
  loss_stop: 'loss limit reached, the pool stopped buying',
  limit_reached: 'the pool has no room left today',
};

const db = await openLocalDb();
const operator = { role: 'operator', actorId: 'operator' };
const trader = (actorId) => ({ role: 'trader', actorId });

const { market: { id } } = await engine.createMarket(db, operator, {
  round_id: 'demo-round', name: 'Demo AI Co', share_bps: 1_000, repayment_cap_cents: 24_000_000, matures_on: '2028-08-01',
  investments: [{ account_id: 'alice', paid_cents: 20_000_000 }],
});
console.log('1. The company raises $200,000 and will repay $240,000. Alice funds it all and holds 240,000 units.');
for (const period of ['2026-08', '2026-09', '2026-10', '2026-11']) await engine.recordReconciliation(db, operator, id, { period, paid: true, amount_cents: 1_750_000 });
await engine.openPool(db, operator, id, { pool_size_cents: 6_000_000, first_loss_cents: 1_200_000 });
await engine.depositSimulatedCash(db, operator, id, { account_id: 'bob', amount_cents: 500_000 });
console.log('2. Four on-time payments leave $170,000 unpaid. The pool opens with $60,000, including $12,000 of first-loss capital.\n');

const reading = (day, amount) => engine.recordRevenue(db, operator, id, { day, amount_cents: amount, source: 'demo' });
for (let i = 29; i > 0; i -= 1) await reading(engine.addDays('2026-12-10', -i), 566_667);

async function tradingDay(day, title, revenue, orders) {
  console.log(`[${day}] ${title}`);
  if (revenue != null) await reading(day, revenue);
  for (const [who, side, units, limit] of orders) {
    await engine.placeOrder(db, trader(who), id, { side, face_cents: units * 100, limit_e4: limit, client_key: `${day}-${side}` });
    console.log(`  Order: ${who} ${side}s ${units} units, ${side === 'sell' ? 'min' : 'max'} ${price(limit)}`);
  }
  const { run, trades } = await engine.runDay(db, operator, id, { day, monitor: revenueDropMonitor });
  console.log(`  Pool:  ask ${price(run.sell_e4)}, bid ${price(run.buy_e4)}`);
  for (const t of trades) {
    const held = t.holdback_cents ? ` (${usd(t.cash_cents - t.holdback_cents)} now, ${usd(t.holdback_cents)} held back)` : '';
    console.log(`  Trade: ${t.seller_key} -> ${t.buyer_key}, ${t.face_cents / 100} units x ${price(t.price_e4)} = ${usd(t.cash_cents)}${held}`);
  }
  if (!trades.length) console.log('  Trade: none');
  for (const reason of run.reasons) console.log(`  Note:  ${WHY[reason]}`);
  console.log('');
}

await tradingDay('2026-12-10', 'A normal day', 566_667, [['alice', 'sell', 3_000, 7_500], ['bob', 'buy', 1_000, 9_000]]);
await tradingDay('2026-12-11', 'Revenue data is missing', null, [['alice', 'sell', 1_000, 7_500]]);
for (let i = 11; i <= 15; i += 1) await reading(`2026-12-${i}`, 200_000);
await tradingDay('2026-12-16', 'Revenue has dropped for several days', 200_000, [['alice', 'sell', 1_000, 5_000]]);

const { ok, problems } = await engine.verifyMarket(db, id);
console.log(ok ? 'Books balance: accounts match the ledger and units match the unpaid amount.' : `Books do not balance: ${problems.join('; ')}`);
await db.end();
process.exitCode = ok ? 0 : 1;
