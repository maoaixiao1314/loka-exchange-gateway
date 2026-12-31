import { predict } from './risk-agent.mjs';

// Each case ends with either one missed payment or an observed healthy end.
// Only days with a known outcome inside the forecast window are scored.
export async function replay(cases) {
  const summaries = ['agent','baseline'].map(name => ({
    name, cases: 0, early10: 0, missed: 0, negative_days: 0, false_alert_days: 0, leads: [],
  }));
  let abstentions = 0;
  for (const { history, missedDay } of cases) {
    if (missedDay != null && (!Number.isInteger(missedDay) || missedDay < 30 || missedDay > history.length)) {
      throw new Error('Invalid simulated missed day');
    }
    const first = [null, null];
    const end = missedDay ?? history.length;
    for (let i=29; i<end; i++) {
      const { signals, selling, recentLate } = history[i];
      const prediction = await predict({ signals, selling, recentLate,
        dailyRevenue: history.slice(i-29,i+1).map(r => r.revenue) });
      const positive = missedDay != null && missedDay-i <= prediction.horizon_days;
      if (!positive && end-1-i < prediction.horizon_days) continue;
      const alerts = [prediction.recommendation === 'suggest_halt', prediction.baseline_halt];
      const abstain = prediction.recommendation === 'insufficient_data';
      if (abstain) abstentions++;
      summaries.forEach((s,j) => {
        if (j === 0 && abstain) return;
        if (positive) {
          if (alerts[j] && first[j] == null) first[j] = missedDay-i;
        } else {
          s.negative_days++;
          if (alerts[j]) s.false_alert_days++;
        }
      });
    }
    if (missedDay != null) summaries.forEach((s,j) => {
      s.cases++;
      if (first[j] == null) s.missed++;
      else s.leads.push(first[j]);
      if (first[j] >= 10) s.early10++;
    });
  }
  return { abstentions, summaries: summaries.map(s => ({ ...s,
    early10_rate: s.cases ? s.early10/s.cases : null,
    false_alert_rate: s.negative_days ? s.false_alert_days/s.negative_days : null,
  })) };
}
