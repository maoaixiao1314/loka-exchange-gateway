import test from 'node:test';
import assert from 'node:assert/strict';
import { predict } from '../src/risk-agent.mjs';
import { replay } from '../src/risk-replay.mjs';
import { scenarios, normal } from '../scripts/risk-fixtures.mjs';

test('shadow abstains on revenue gaps and distinguishes the stable case', async () => {
  const input = { dailyRevenue:Array(30).fill(100), signals:normal, selling:{ count:0 }, recentLate:false };
  assert.equal((await predict(input)).recommendation,'observe');
  input.dailyRevenue[2]=null;
  assert.equal((await predict(input)).recommendation,'insufficient_data');
});

test('replay includes misses, false alarms and no future observations', async () => {
  const sample = scenarios();
  const first = await replay(sample);
  const [model, baseline] = first.summaries;
  assert.deepEqual(model.leads,[15]);
  assert.equal(model.missed,2);
  assert.equal(model.false_alert_days,1);
  assert.deepEqual(baseline.leads,[5,5]);
  sample[0].history.fill(null,80);
  assert.deepEqual(await replay(sample),first);
});
