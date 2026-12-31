import { runDay } from './service.mjs';
import { revenueDropMonitor } from './risk.mjs';

const operator = { role: 'operator', actorId: 'daily-scheduler' };

export function loadCutoff(env = process.env) {
  const value = env.POOL_ENGINE_CUTOFF_UTC;
  if (!value) return null;
  if (!/^([01]\d|2[0-3]):[0-5]\d$/.test(value)) {
    throw new Error('POOL_ENGINE_CUTOFF_UTC must be HH:MM in UTC.');
  }
  return value;
}

// Only today's auction may run. Never trade on historical prices after an outage.
export async function sweep(db, cutoff, { now = new Date(), monitor = revenueDropMonitor } = {}) {
  const day = now.toISOString().slice(0, 10);
  const cutoffAt = day + 'T' + cutoff + ':00Z';
  if (now < new Date(cutoffAt)) return [];
  const { rows } = await db.query(
    `SELECT id FROM pool_markets
      WHERE status IN ('open','late') AND (last_run_day IS NULL OR last_run_day < $1::date)
        AND EXISTS (SELECT 1 FROM engine_settings WHERE key='mode' AND value='simulated')
      ORDER BY id`, [day]);
  const events = [];
  for (const { id } of rows) {
    try {
      const { run, trades, idempotent } = await runDay(db, operator, id, { day, cutoffAt, monitor });
      events.push({ market: id, day, idempotent, trades: trades.length, reasons: run.reasons,
        bought: run.pool_bought_cents, sold: run.pool_sold_cents });
    } catch (error) {
      events.push({ market: id, day, error: error.code || 'BATCH_FAILED' });
    }
  }
  return events;
}

export function startScheduler(db, cutoff, { interval = 30000, log = console.log } = {}) {
  let stopped = false;
  let timer;
  async function tick() {
    try {
      for (const event of await sweep(db, cutoff)) log({ event: 'daily_batch', ...event });
    } catch (error) {
      log({ event: 'scheduler_error', error: error.code || 'SCAN_FAILED' });
    } finally {
      if (!stopped) timer = setTimeout(() => { pending = tick(); }, interval);
    }
  }
  let pending = tick();
  return async () => {
    stopped = true;
    clearTimeout(timer);
    await pending;
  };
}
