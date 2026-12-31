import assert from 'node:assert/strict';
import test from 'node:test';
import {
  applyTrades, clearAuction, decideDay, distribute, monthlyRevenue, nextTrust, POOL, quote, splitLoss,
} from '../src/core.mjs';
import { askMonitor, revenueDropMonitor } from '../src/risk.mjs';

const state = (over = {}) => ({
  unpaid: 17_000_000, shareBps: 1_000, trustE4: 9_900, poolSize: 6_000_000, held: 0, cost: 0,
  accounts: { [POOL]: { cash: 6_000_000, face: 0 }, a: { cash: 0, face: 10_000_000 }, b: { cash: 0, face: 7_000_000 }, c: { cash: 5_000_000, face: 0 } },
  ...over,
});
const input = (over = {}) => ({ monthRevenue: 17_000_000, daysToMaturity: 600, daysToReconcile: 20, haltPool: false, late: false, ...over });
const sell = (who, face, limit) => ({ id: `${who}-s`, who, side: 'sell', face, limit });
const buy = (who, face, limit) => ({ id: `${who}-b`, who, side: 'buy', face, limit });

test('pricing: P = q^t, buy = sell squared, capped at 0.90', () => {
  const p = quote({ unpaid: 17_000_000, monthRevenue: 17_000_000, shareBps: 1_000, trustE4: 9_900 });
  assert.equal(p.months, 10);
  assert.deepEqual([p.sell, p.buy], [9_044, 8_179]);
  const half = quote({ unpaid: 17_000_000, monthRevenue: 8_500_000, shareBps: 1_000, trustE4: 9_900 });
  assert.ok(half.sell < p.sell && half.buy < p.buy);
  assert.equal(quote({ unpaid: 1_700_000, monthRevenue: 17_000_000, shareBps: 1_000, trustE4: 9_900 }).buy, 9_000);
  assert.equal(quote({ unpaid: 24_000_000, monthRevenue: 1_000_000, shareBps: 1_000, trustE4: 9_300 }).buy, 0);
  for (const monthRevenue of [0, NaN]) assert.equal(quote({ unpaid: 1, monthRevenue, shareBps: 1_000, trustE4: 9_900 }), null);
});

test('trust rises slowly, falls faster and never exceeds 0.99', () => {
  assert.equal(nextTrust(9_900, false), 9_800);
  assert.equal(nextTrust(9_800, true), 9_820);
  assert.equal(nextTrust(9_890, true), 9_900);
});

test('revenue needs 27 of 30 days and always today', () => {
  const full = Array(30).fill(100);
  assert.equal(monthlyRevenue(full), 3_000);
  assert.equal(monthlyRevenue([null, null, null, ...full.slice(3)]), 3_000);
  assert.equal(monthlyRevenue([null, null, null, null, ...full.slice(4)]), null);
  assert.equal(monthlyRevenue([...full.slice(1), null]), null);
  assert.equal(monthlyRevenue(full.slice(1)), null);
});

test('people trade first, the pool only takes the rest', () => {
  const r = decideDay(state(), [sell('a', 300_000, 7_000), buy('c', 100_000, 9_000)], input());
  assert.equal(r.matched, 100_000);
  assert.equal(r.poolBought, 170_000); // 1% of unpaid
  assert.equal(r.matchPrice, Math.floor((r.buy + 9_000) / 2)); // both sides beat the pool's price
  const poolTrade = r.trades.find((t) => t.buyer === POOL);
  assert.equal(poolTrade.price, r.buy);
  assert.equal(poolTrade.holdback, Math.floor(poolTrade.cash * 0.15));
});

test('limits are respected, uncrossed orders do not trade', () => {
  assert.deepEqual(decideDay(state(), [sell('a', 100_000, 8_500)], input()).trades, []);
  assert.deepEqual(clearAuction([sell('a', 10, 9_000), buy('c', 10, 8_000)]), { price: null, fills: [] });
});

test('every stop keeps the pool from buying', () => {
  const orders = [sell('a', 9_000_000, 1)];
  const cases = {
    company_late: input({ late: true }),
    revenue_unavailable: input({ monthRevenue: null }),
    cannot_repay_before_maturity: input({ daysToMaturity: 200 }),
    risk_halt: input({ haltPool: true }),
    quiet_period: input({ daysToReconcile: 5 }),
  };
  for (const [reason, given] of Object.entries(cases)) {
    const r = decideDay(state(), orders, given);
    assert.deepEqual([r.reasons, r.trades], [[reason], []], reason);
  }
  const lost = state();
  lost.accounts[POOL].cash = 5_280_000; // exactly a 12% loss
  assert.deepEqual(decideDay(lost, orders, input()).reasons, ['loss_stop']);
});

test('a risk halt stops the pool but not trades between people', () => {
  const r = decideDay(state(), [sell('a', 200_000, 8_000), buy('c', 100_000, 8_500)], input({ haltPool: true }));
  assert.deepEqual([r.matched, r.poolBought], [100_000, 0]);
});

test('nobody can sell units or spend cash they do not have', () => {
  const s = state();
  s.accounts.a.face = 50_000;
  s.accounts.c.cash = 1_000;
  const r = decideDay(s, [sell('a', 40_000, 5_000), sell('a', 40_000, 5_000), buy('c', 90_000, 9_000), buy('c', 90_000, 9_000)], input());
  const after = applyTrades(s, r.trades);
  assert.equal(after.accounts.a.face, 0);
  assert.ok(after.accounts.c.cash >= 0);
});

test('losses hit first-loss capital, then the anchor buyer', () => {
  assert.deepEqual(splitLoss(5_000_000, 6_000_000, 1_200_000), { loss: 1_000_000, first_loss: 1_000_000, anchor: 0 });
  assert.deepEqual(splitLoss(4_500_000, 6_000_000, 1_200_000), { loss: 1_500_000, first_loss: 1_200_000, anchor: 300_000 });
  assert.equal(splitLoss(6_100_000, 6_000_000, 1_200_000).loss, 0);
});

test('random years conserve every cent and stay inside the limits', () => {
  let seed = 7;
  const rnd = (n) => { seed = (seed * 1_103_515_245 + 12_345) % 2_147_483_648; return Math.floor((seed / 2_147_483_648) * n); };
  let s = state();
  s.accounts.a.cash = 3_000_000;
  const sum = (k) => Object.values(s.accounts).reduce((n, a) => n + a[k], 0);
  let cash = sum('cash');
  let trades = 0;
  for (let day = 1; day <= 400 && s.unpaid > 0; day += 1) {
    const orders = Array.from({ length: rnd(6) }, () => (rnd(2) ? sell : buy)('abc'[rnd(3)], 1 + rnd(900_000), 5_000 + rnd(5_000)));
    const r = decideDay(s, orders, input({ daysToReconcile: 30 - (day % 30) }));
    s = applyTrades(s, r.trades);
    trades += r.trades.length;
    assert.ok(r.poolBought <= Math.floor(s.unpaid / 100));
    assert.ok(s.cost <= 1_500_000);
    if (day % 30 === 0) {
      const pay = Math.min(1_700_003, s.unpaid);
      s = distribute(s, pay).state;
      cash += pay;
    }
    assert.equal(sum('cash'), cash);
    assert.equal(sum('face'), s.unpaid);
    for (const a of Object.values(s.accounts)) assert.ok(a.cash >= 0 && a.face >= 0);
    assert.ok(s.accounts[POOL].cash >= s.held);
  }
  assert.equal(s.unpaid, 0);
  assert.ok(trades > 100);
});

test('a monitor can only halt; anything unclear counts as a halt', async () => {
  const ctx = { dailyRevenue: Array(30).fill(100) };
  assert.deepEqual(await askMonitor(async () => ({ halt: false, sell: 1, buy: 9_999 }), ctx), { halt: false, reason: '', probabilityBps: null });
  assert.equal((await askMonitor(async () => { throw new Error('model down'); }, ctx)).halt, true);
  assert.equal((await askMonitor(async () => ({ halt: 'no' }), ctx)).halt, true);
  assert.equal((await askMonitor(() => new Promise(() => {}), ctx, { timeoutMs: 20 })).halt, true);
  assert.equal((await askMonitor(revenueDropMonitor, ctx)).halt, false);
  assert.equal((await askMonitor(revenueDropMonitor, { dailyRevenue: [...Array(23).fill(100), ...Array(7).fill(50)] })).halt, true);
});
