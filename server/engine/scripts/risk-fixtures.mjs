export const normal = {
  refund_bps: 100, usual_refund_bps: 100, churn_bps: 200, usual_churn_bps: 200,
  channel_changed: false, founder_departure: false, sale_talks: false,
};
export const stress = { ...normal, refund_bps: 900, churn_bps: 1250, channel_changed: true, founder_departure: true };

export function scenarios() {
  // Deliberately include a false alarm and a missed payment with no warning.
  return ['early','revenue_only','silent','healthy','false_alarm'].map(name => ({
    name, missedDay: ['healthy','false_alarm'].includes(name) ? null : 80,
    history: Array.from({ length: 120 }, (_, i) => ({
      revenue: ['early','revenue_only'].includes(name) && i >= 73 ? 100000 : 566667,
      signals: (name === 'early' && i >= 65) || (name === 'false_alarm' && i === 48) ? stress : normal,
      selling: { count: 2, top_bps: 5000 }, recentLate: false,
    })),
  }));
}
