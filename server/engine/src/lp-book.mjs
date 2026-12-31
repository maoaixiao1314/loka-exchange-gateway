import { isAccountId } from './auth.mjs';
import { ApiError, newId } from './errors.mjs';
import { previewLp } from './lp.mjs';
import { poolNav, POOL } from './core.mjs';

function check(ok, code, status = 409) {
  if (!ok) throw new ApiError(status, code.toLowerCase().replaceAll('_', ' '), code);
}

function keyOf(data) {
  const key = data.client_key;
  check(typeof key === 'string' && key.trim() && key.length <= 128, 'INVALID_CLIENT_KEY', 400);
  return key;
}

export async function readBook(client, market) {
  const { rows: holders } = await client.query(
    'SELECT account_id,tranche,amount_cents,created_at FROM lp_contributions WHERE market_id=$1 ORDER BY account_id', [market.id]);
  const { rows: requests } = await client.query(
    `SELECT r.id,r.account_id,r.client_key,r.units,r.created_at,
       (r.units - COALESCE(SUM(p.units),0))::bigint AS queued_units,
       COALESCE(SUM(p.amount_cents),0)::bigint AS paid_cents
     FROM lp_requests r LEFT JOIN lp_payments p ON p.request_id=r.id
     WHERE r.market_id=$1 GROUP BY r.seq ORDER BY r.seq`, [market.id]);
  const accounts = new Map(holders.map(h => [h.account_id, {
    ...h, units: h.amount_cents, locked_units: 0, paid_cents: 0,
  }]));
  const { rows: capital } = await client.query(
    'SELECT kind,details,created_at FROM lp_capital_events WHERE market_id=$1 ORDER BY created_at',[market.id]);
  const final = capital.find(c => c.kind === 'liquidate');
  for (const c of capital.filter(c => c.kind === 'subscribe')) {
    for (const a of c.details.allocations) {
      const h = accounts.get(a.account_id);
      h.units += a.units;
      h.additional_cents = (h.additional_cents || 0) + a.amount_cents;
    }
  }
  for (const r of requests) {
    const h = accounts.get(r.account_id);
    h.units -= r.units - r.queued_units;
    h.locked_units += r.queued_units;
    h.paid_cents += r.paid_cents;
    r.status = !r.queued_units ? 'paid' : r.paid_cents ? 'partial' : 'queued';
  }
  const queue = requests.filter(r => r.queued_units).map(r => ({ id: r.id, units: r.queued_units }));
  const openingSize = holders.reduce((sum,h)=>sum+h.amount_cents,0) +
    capital.reduce((sum,c)=>sum+(c.details.units || 0),0);
  if (holders.length) {
    check([...accounts.values()].every(h => h.units >= h.locked_units), 'LP_BALANCE_MISMATCH');
    check([...accounts.values()].reduce((sum, h) => sum + h.units, 0) === market.pool_size_cents, 'LP_SUPPLY_MISMATCH');
  }
  if (final) {
    for (const a of final.details.allocations) {
      const h=accounts.get(a.account_id);
      h.paid_cents+=a.amount_cents;
      h.units=h.locked_units=0;
    }
    for (const r of requests) if (r.queued_units) {
      r.status='resolved_at_close';
      r.queued_units=0;
    }
  }
  return { accounts, requests, queue, openingSize, capital, final };
}

export async function register(client, market, book, data) {
  const rows = data.contributions;
  check(Array.isArray(rows) && rows.length >= 2 && rows.length <= 1000, 'INVALID_CONTRIBUTIONS', 400);
  const ids = new Set();
  let total = 0;
  let junior = 0;
  for (const row of rows) {
    const { account_id: id, tranche, amount_cents: amount } = row ?? {};
    check(isAccountId(id) && !ids.has(id) && ['junior','senior'].includes(tranche)
      && Number.isSafeInteger(amount) && amount > 0, 'INVALID_CONTRIBUTION', 400);
    ids.add(id);
    if (tranche === 'junior') {
      check(!junior, 'MULTIPLE_JUNIORS', 400);
      junior = amount;
    }
    total += amount;
  }
  if (book.accounts.size) {
    const opening = [...book.accounts.values()].filter(h => h.amount_cents); // later joiners have none
    check(rows.length === opening.length && rows.every(r => {
      const h = book.accounts.get(r.account_id);
      return h?.tranche === r.tranche && h.amount_cents === r.amount_cents;
    }), 'LP_ALREADY_REGISTERED');
    return { idempotent: true };
  }
  check(market.status === 'open' && total === market.pool_size_cents &&
    junior === market.first_loss_cents && junior > 0, 'LP_FUNDING_MISMATCH');
  for (const row of rows) {
    await client.query('INSERT INTO lp_contributions(market_id,account_id,tranche,amount_cents) VALUES ($1,$2,$3,$4)',
      [market.id, row.account_id, row.tranche, row.amount_cents]);
  }
  return { idempotent: false };
}

// A repayment invalidates the previous inventory price until the next auction.
export function currentNav(m, state, mark) {
  if (m.status === 'closed') return state.accounts[POOL].cash - state.held;
  if (m.status !== 'open' || mark?.buy_e4 == null || mark.unpaid_cents !== m.unpaid_cents) return null;
  return poolNav(state, mark.buy_e4);
}

export async function valuation(client, m, state, book, queue = book.queue) {
  const { rows: [mark] } = await client.query(
    `SELECT r.buy_e4,r.unpaid_cents,r.day::text AS day,
       EXISTS (SELECT 1 FROM pool_halts WHERE market_id=$1 AND lifted_at IS NULL) AS halted,
       EXISTS (SELECT 1 FROM pool_reconciliations WHERE market_id=$1 AND status <> 'missed'
               AND period=to_char(r.day,'YYYY-MM')) AS reconciled
     FROM (SELECT $1::text AS market_id) x LEFT JOIN pool_runs r
       ON r.market_id=x.market_id AND r.day=$2::date`, [m.id, m.last_run_day]);
  const closed = m.status === 'closed';
  const nav = currentNav(m, state, mark);
  if (nav == null) return null;
  const cash = state.accounts[POOL].cash - state.held;
  return { as_of: closed ? null : mark.day, ...previewLp({
    size: state.poolSize, openingSize: closed ? 0 : book.openingSize || state.poolSize,
    junior: m.first_loss_cents, raised: m.raised_cents,
    nav, freeCash: cash,
    halted: mark.halted, reconciled: closed || mark.reconciled, queue,
  }) };
}

export async function requestExit(client, m, book, actor, data, quote) {
  const h = book.accounts.get(actor);
  check(h?.tranche === 'senior', 'LP_LOCKED', 403);
  const key = keyOf(data);
  const prior = book.requests.find(r => r.account_id === actor && r.client_key === key);
  if (prior) {
    check(prior.units === data.units, 'CLIENT_KEY_REUSED');
    return { request: prior, idempotent: true };
  }
  check(quote && !quote.redemption_block, 'LP_WINDOW_CLOSED');
  check(Number.isSafeInteger(data.units) && data.units > 0, 'INVALID_UNITS', 400);
  check(data.units <= h.units - h.locked_units, 'INSUFFICIENT_LP_UNITS');
  check(book.queue.length < 1000, 'LP_QUEUE_FULL');
  const { rows: [request] } = await client.query(
    `INSERT INTO lp_requests(id,market_id,account_id,client_key,units) VALUES ($1,$2,$3,$4,$5)
     RETURNING id,account_id,client_key,units,created_at`, [newId('lpr'), m.id, actor, key, data.units]);
  return { request: { ...request, queued_units: data.units, paid_cents: 0, status: 'queued' }, idempotent: false };
}

export async function settle(client, m, book, data, quote, transfer) {
  const key = keyOf(data);
  const previous = (await client.query('SELECT result FROM lp_settlements WHERE market_id=$1 AND client_key=$2',
    [m.id, key])).rows[0];
  if (previous) return { ...previous.result, idempotent: true };
  check(quote && !quote.redemption_block, 'LP_WINDOW_CLOSED');
  const payments = [];
  let burned = 0;
  for (const p of quote.payments) {
    if (!p.paid_cents) break;
    const id = newId('lpp');
    const owner = book.requests.find(r => r.id === p.id).account_id;
    await client.query(
      `INSERT INTO lp_payments(id,market_id,request_id,day,units,amount_cents)
       VALUES ($1,$2,$3,COALESCE($4::date,CURRENT_DATE),$5,$6)`,
      [id,m.id,p.id,quote.as_of,p.redeemed_units,p.paid_cents]);
    await transfer(owner, p.paid_cents, id);
    burned += p.redeemed_units;
    payments.push({ ...p, payment_id: id });
  }
  if (burned) await client.query(
    'UPDATE pool_markets SET pool_size_cents=pool_size_cents-$2, updated_at=NOW() WHERE id=$1', [m.id,burned]);
  const result = { as_of: quote.as_of, payments, redeemed_units: burned, nav_before_cents: quote.nav_cents };
  await client.query('INSERT INTO lp_settlements(market_id,client_key,result) VALUES ($1,$2,$3)',
    [m.id,key,JSON.stringify(result)]);
  return { ...result, idempotent: false };
}

// Existing seniors add and new accounts join at NAV. Above par both classes participate in the same gain per unit.
export function subscription(m, book, quote, data) {
  const junior = [...book.accounts.values()].find(a => a.tranche === 'junior');
  const senior = book.accounts.get(data.account_id) ??
    (isAccountId(data.account_id) ? { account_id: data.account_id, tranche: 'senior', joins: true } : null);
  check(senior?.tranche === 'senior' && junior, 'INVALID_LP_ACCOUNT',400);
  check(m.status === 'open' && quote && !quote.redemption_block && !book.queue.length, 'LP_WINDOW_CLOSED');
  check(quote.nav_cents >= m.pool_size_cents, 'LP_CAPITAL_IMPAIRED');
  const amount = data.amount_cents;
  check(Number.isSafeInteger(amount) && amount >= 100 && amount + quote.nav_cents <= 1e14,'INVALID_AMOUNT',400);
  const units = Number(BigInt(amount)*BigInt(m.pool_size_cents)/BigInt(quote.nav_cents));
  const first = Math.ceil(units/5);
  check(first > 0 && units > first, 'LP_TOO_SMALL',400);
  const firstCash = Number((BigInt(amount)*BigInt(first)+BigInt(units-1))/BigInt(units));
  return { amount_cents:amount, account_id:data.account_id, joined:Boolean(senior.joins), units, junior_units:first, allocations:[
    {account_id:junior.account_id, units:first, amount_cents:firstCash},
    {account_id:senior.account_id, units:units-first, amount_cents:amount-firstCash},
  ] };
}

// Terminal resolution cancels the queue and pays all remaining holders together.
// Defaulted face is frozen as historical evidence. Only cash recovery is marked.
export function liquidation(m, book, state, data) {
  check(['closed','defaulted'].includes(m.status) && !state.held,'LP_NOT_TERMINAL');
  const recovery = data.recovery_cents;
  check(Number.isSafeInteger(recovery) && recovery>=0 &&
    recovery <= (m.status==='defaulted'?state.accounts[POOL].face:0),'INVALID_RECOVERY',400);
  const nav=state.accounts[POOL].cash+recovery;
  const q=previewLp({size:m.pool_size_cents,junior:m.first_loss_cents,nav,freeCash:nav,
    raised:m.raised_cents,reconciled:true,halted:false});
  let remaining=q.anchor_equity_cents, units=m.pool_size_cents-m.first_loss_cents;
  const allocations=[];
  for (const h of book.accounts.values()) {
    if (!h.units) continue;
    let cash=q.loka_equity_cents;
    if(h.tranche==='senior') {
      cash=Number(BigInt(remaining)*BigInt(h.units)/BigInt(units));
      remaining-=cash;
      units-=h.units;
    }
    allocations.push({account_id:h.account_id,units:h.units,amount_cents:cash});
  }
  check(allocations.reduce((sum,a)=>sum+a.amount_cents,0)===nav,'LP_PAYOUT_MISMATCH');
  return {recovery_cents:recovery,nav_cents:nav,allocations};
}
