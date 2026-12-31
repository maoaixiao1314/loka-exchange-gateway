// Extension point for risk monitoring, including model-based monitors.
//
// A monitor is: async (context) => { halt, reason, probabilityBps? }
// Only those three fields are read, so a monitor cannot influence prices or limits.
// An error, a timeout or an unreadable answer counts as a halt.

export const MONITOR_TIMEOUT_MS = 30_000;

export async function askMonitor(monitor, context, { timeoutMs = MONITOR_TIMEOUT_MS } = {}) {
  if (!monitor) return { halt: false, reason: '', probabilityBps: null };
  let timer;
  try {
    const answer = await Promise.race([
      Promise.resolve().then(() => monitor(structuredClone(context))),
      new Promise((_, reject) => {
        timer = setTimeout(() => reject(new Error('timeout')), timeoutMs);
      }),
    ]);
    if (typeof answer?.halt !== 'boolean') throw new Error('invalid answer');
    const p = answer.probabilityBps;
    return {
      halt: answer.halt,
      reason: String(answer.reason || (answer.halt ? 'halted by monitor' : '')).slice(0, 500),
      probabilityBps: Number.isInteger(p) && p >= 0 && p <= 10_000 ? p : null,
    };
  } catch (err) {
    return { halt: true, reason: `monitor unavailable: ${String(err?.message || err).slice(0, 200)}`, probabilityBps: null };
  } finally {
    clearTimeout(timer);
  }
}

/**
 * Baseline rule: halt when average daily revenue over 7 days is more than 20%
 * below the 30-day average. A smarter monitor should beat this before replacing it.
 */
export async function revenueDropMonitor({ dailyRevenue }) {
  const avg = (xs) => xs.reduce((a, b) => a + b, 0) / xs.length;
  const month = dailyRevenue.slice(-30).filter((x) => x != null);
  const week = dailyRevenue.slice(-7).filter((x) => x != null);
  if (!month.length || !week.length) return { halt: true, reason: 'no revenue readings' };
  const halt = avg(week) < 0.8 * avg(month);
  return { halt, reason: halt ? '7-day revenue is more than 20% below the 30-day average' : '' };
}
