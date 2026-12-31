// Run with node scripts/demo-lp.mjs. Uses an isolated, disposable simulation.
import assert from 'node:assert/strict';
import { openLocalDb } from './local-db.mjs';
import * as engine from '../src/service.mjs';

const db = await openLocalDb();
const op = { role: 'operator', actorId: 'demo' };
const trader = actorId => ({ role: 'trader', actorId });
const day = new Date().toISOString().slice(0, 10);
const period = offset => new Date(Date.UTC(+day.slice(0,4), Number(day.slice(5,7))-1+offset, 1)).toISOString().slice(0,7);
try {
  const { market: { id } } = await engine.createMarket(db, op, {
    round_id: 'lp-demo', name: 'LP Demo', share_bps: 1000, repayment_cap_cents: 24000000,
    matures_on: engine.addDays(day, 730), investments: [{ account_id: 'investor', paid_cents: 20000000 }],
  });
  for (let i = -3; i <= 0; i++) {
    await engine.recordReconciliation(db, op, id, { period: period(i), paid: true, amount_cents: 1750000 });
  }
  await engine.openPool(db, op, id, { pool_size_cents: 6000000, first_loss_cents: 1200000 });
  await engine.lpRegister(db, op, id, { contributions: [
    { account_id: 'loka', tranche: 'junior', amount_cents: 1200000 },
    { account_id: 'anchor', tranche: 'senior', amount_cents: 4800000 },
  ] });
  for (let i = -29; i <= 0; i++) {
    await engine.recordRevenue(db, op, id, { day: engine.addDays(day, i), amount_cents: 566667, source: 'demo' });
  }
  await engine.runDay(db, op, id, { day });
  await engine.lpRedeem(db, trader('anchor'), id, { units: 1000000, client_key: 'exit' });
  const settle = () => engine.lpSettle(db, op, id, { client_key: 'settlement' });
  console.log('Simulated payout:', (await settle()).payments);
  assert.equal((await settle()).idempotent, true);
  const report = await engine.lpStatement(db, op, id);
  console.table(report.accounts);
  assert.equal(report.nav_cents, 5000000);
  assert.equal((await engine.verifyMarket(db, id)).ok, true);
  console.log('Balanced. Replaying settlement did not pay twice.');
} finally {
  await db.end();
}
