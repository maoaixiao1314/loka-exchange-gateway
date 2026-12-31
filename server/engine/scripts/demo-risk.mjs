import { scenarios, stress } from './risk-fixtures.mjs';
import { replay } from '../src/risk-replay.mjs';
import { openLocalDb } from './local-db.mjs';
import * as engine from '../src/service.mjs';
import { revenueDropMonitor } from '../src/risk.mjs';

const op = { role: 'operator', actorId: 'demo' };
const db = await openLocalDb();
try {
  const day = '2026-12-10';
  const { market: { id } } = await engine.createMarket(db, op, {
    round_id: 'shadow', name: 'Synthetic issuer', share_bps: 1000, repayment_cap_cents: 24000000,
    matures_on: '2028-08-01', investments: [{ account_id: 'seller', paid_cents: 20000000 }],
  });
  for (const period of ['2026-08','2026-09','2026-10','2026-11']) {
    await engine.recordReconciliation(db, op, id, { period, paid: true, amount_cents: 1750000 });
  }
  await engine.openPool(db, op, id, { pool_size_cents: 6000000, first_loss_cents: 1200000 });
  for (let i=-29; i<=0; i++) await engine.recordRevenue(db,op,id,{
    day: engine.addDays(day,i), amount_cents: 566667, source: 'simulation',
  });
  await engine.recordRiskObservation(db, op, id, { day, signals: stress });
  await engine.placeOrder(db, { role:'trader', actorId:'seller' }, id,
    { side:'sell', face_cents:100000, limit_e4:7500, client_key:'demo' });
  const batch = await engine.runDay(db, op, id, { day, monitor: revenueDropMonitor });
  const { reports: [report] } = await engine.riskReports(db, op, id);
  if (!report) throw new Error('No shadow report available. Check POOL_ENGINE_RISK_AGENT.');
  console.log('Synthetic shadow prediction', report.prediction);
  console.log('Digest verified:', report.verified, 'Pool purchases (face cents):', batch.run.pool_bought_cents);
  console.log('Synthetic replay only. Not an estimate of real-world performance.');
  console.dir(await replay(scenarios()), { depth: 4 });
} finally {
  await db.end();
}
