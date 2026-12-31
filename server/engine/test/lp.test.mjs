import assert from 'node:assert/strict';
import test from 'node:test';
import { previewLp } from '../src/lp.mjs';

const base = { size: 6000000, junior: 1200000, raised: 20000000, reconciled: true };
test('recover senior then junior before allocating only surplus pro rata', () => {
  for (const [nav, junior, senior] of [[4500000,0,4500000],[5400000,600000,4800000],
    [6000000,1200000,4800000],[6600000,1320000,5280000]]) {
    const x = previewLp({ ...base, nav, freeCash: nav });
    assert.equal(x.loka_equity_cents, junior);
    assert.equal(x.anchor_equity_cents, senior);
    assert.equal(x.proposed_fee_cents, 400000);
  }
});

test('reserve, FIFO, floating value and halted redemption', () => {
  const input = { ...base, nav: 6600000, freeCash: 2250000,
    queue: ['a','b','c'].map(id => ({ id, units: 1000000 })) };
  const result = previewLp(input);
  assert.deepEqual(result.payments.map(r => r.paid_cents), [1100000,550000,0]);
  assert.deepEqual(result.payments.map(r => r.queued_units), [0,500000,1000000]);
  for (const gate of [{ halted: true }, { reconciled: false }]) {
    assert.equal(previewLp({ ...input, ...gate }).anchor_remaining_cents, 5280000);
  }
  assert.throws(() => previewLp({ ...input, queue: [{ id: 'x', units: 4800001 }] }));
  assert.throws(() => previewLp({ ...input, queue: [...input.queue, input.queue[0]] }));
});
