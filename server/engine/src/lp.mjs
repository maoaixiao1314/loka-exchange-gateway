import { ApiError } from './errors.mjs';
import { DEFAULT_RULES, splitLoss } from './core.mjs';

const floor = (x, y, d) => Number(BigInt(x) * BigInt(y) / BigInt(d));
const invalid = () => { throw new ApiError(400, 'Invalid LP scenario.', 'INVALID_LP_SCENARIO'); };

// Single opening cohort. All values in cents. One share unit represents one
// original cent of capital. Preview only: no balances or requests are posted.
export function previewLp({ size, junior, nav, freeCash, raised, reconciled, halted, queue = [], openingSize = size }) {
  if (![size, junior, nav, freeCash, raised].every(v => Number.isSafeInteger(v) && v >= 0)
      || !size || junior > size || freeCash > nav || !Array.isArray(queue) || queue.length > 1000) invalid();
  const senior = size - junior;
  const losses = splitLoss(nav, size, junior);
  const profit = Math.max(0, nav - size);
  const loka = junior - losses.first_loss + floor(profit, junior, size);
  const anchor = nav - loka;
  const reserve = openingSize - floor(openingSize, 10000 - DEFAULT_RULES.cashFloorBps, 10000);
  const blocked = halted ? 'risk' : !reconciled ? 'awaiting_reconciliation' : null;
  let cash = blocked ? 0 : Math.max(0, freeCash - reserve);
  let remaining = senior;
  let redeemed = 0;
  let equity = anchor;
  const ids = new Set();
  const payments = queue.map(request => {
    const { id, units } = request ?? {};
    if (typeof id !== 'string' || !id.trim() || id.length > 128 || ids.has(id)
        || !Number.isSafeInteger(units) || units <= 0 || units > remaining) invalid();
    ids.add(id);
    remaining -= units;
    const available = senior - redeemed;
    const count = equity ? (cash >= equity ? units : Math.min(units, floor(cash, available, equity))) : 0;
    const payout = floor(count, equity, available);
    const filled = payout ? count : 0;
    redeemed += filled;
    equity -= payout;
    cash = filled < units ? 0 : cash - payout;
    return { id, paid_cents: payout, redeemed_units: filled, queued_units: units - filled };
  });
  return {
    preview_only: true, nav_cents: nav, loka_equity_cents: loka, anchor_equity_cents: anchor,
    proposed_fee_cents: floor(raised, 2, 100), reserve_cents: reserve,
    redemption_block: blocked, payments, anchor_remaining_cents: equity,
  };
}
