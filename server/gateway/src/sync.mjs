// Tells the user's LokaChat Twin about their exchange orders: who placed them, fills, cancellations and declined requests.
const RETRY_LIMIT_MS = 3600_000;
const MAX_ATTEMPTS = 40;
const usd = (cents) => `$${(cents / 100).toLocaleString('en-US')}`;
const per1000 = (e4) => `$${(e4 / 10).toLocaleString('en-US')}`;

export function orderEvent(o, pageUrl) {
  const what = `${o.side === 'buy' ? 'Buy' : 'Sell'} ${o.asset_name}, face value ${usd(o.face_cents)}`;
  const cash = o.fills.reduce((n, f) => n + f.cash_cents, 0);
  const result = {
    open: 'submitted, waiting for the daily auction (not filled yet)',
    filled: `filled for ${usd(cash)}`,
    partial: `partly filled: ${usd(o.filled_cents)} of face value for ${usd(cash)}; the rest expired`,
    unfilled: 'not filled in the daily auction',
    cancelled: 'cancelled',
  }[o.status] ?? o.status;
  return {
    event_type: 'exchange_order', title: `${what}: ${o.status}`.slice(0, 240),
    summary: `Loka Exchange (simulated funds). ${what}, limit ${per1000(o.limit_e4)} per $1,000. Placed by ${o.by_twin ? 'the Twin, as the user allowed' : 'the user'}. Result: ${result}. Order ${o.id}.`,
    source_url: pageUrl, metadata: { event_id: `order:${o.id}:${o.status}`, simulated: true, order_id: o.id, status: o.status },
  };
}

function requestEvent(p, pageUrl) {
  const what = `${p.side === 'buy' ? 'Buy' : 'Sell'} ${p.asset_name}, face value ${usd(p.face_cents)}`;
  const result = { rejected: 'the user declined it', expired: 'it expired without an answer from the user', failed: `the exchange could not submit it (${p.error})` }[p.status];
  return {
    event_type: 'exchange_request', title: `${what}: ${p.status}`.slice(0, 240),
    summary: `Loka Exchange (simulated funds). The Twin asked to ${what.toLowerCase()}; ${result}. No order was placed.`,
    source_url: pageUrl, metadata: { event_id: `request:${p.id}:${p.status}`, simulated: true, status: p.status },
  };
}

export function createSync({ store, trade, links, pageUrl, now = Date.now, log = console.error }) {
  let running = null;

  const queue = (link, event) => store.run('INSERT INTO outbox (id, user_id, grant_id, event, next_at) VALUES (?, ?, ?, ?, ?) ON CONFLICT DO NOTHING',
    `${link.grant_id}:${event.metadata.event_id}`, link.user_id, link.grant_id, JSON.stringify(event), now());

  /** Compares the engine's orders with what was reported before, and queues each change once. */
  async function collect(userId) {
    const link = store.link(userId);
    if (!link || link.broken) return;
    const { orders } = await trade.portfolio(userId);
    store.atomic(() => {
      if (store.link(userId)?.grant_id !== link.grant_id) return; // disconnected meanwhile
      for (const o of orders.reverse()) {
        const seen = store.get('SELECT status FROM seen_orders WHERE user_id = ? AND order_id = ?', userId, o.id);
        if (seen?.status === o.status) continue;
        store.run('INSERT INTO seen_orders VALUES (?, ?, ?) ON CONFLICT DO UPDATE SET status = excluded.status', userId, o.id, o.status);
        // Orders from before the connection are not sent; the user agreed to share from then on.
        if (seen || Date.parse(o.created_at) >= link.created_at) queue(link, orderEvent(o, pageUrl));
      }
      for (const p of store.all("SELECT * FROM proposals WHERE grant_id = ? AND status IN ('rejected', 'expired', 'failed')", link.grant_id)) {
        const key = `request:${p.id}`;
        if (store.run('INSERT INTO seen_orders VALUES (?, ?, ?) ON CONFLICT DO NOTHING', userId, key, p.status)) queue(link, requestEvent(p, pageUrl));
      }
    });
  }

  async function deliver() {
    const stopped = new Set(); // keep each account's events in order: stop at its first failure
    for (const row of store.all('SELECT * FROM outbox ORDER BY rowid LIMIT 500')) {
      if (stopped.has(row.user_id)) continue;
      if (row.next_at > now()) { stopped.add(row.user_id); continue; }
      try {
        await links.withAccess(row.user_id, (access) => links.sendEvent(access, JSON.parse(row.event)));
        store.run('DELETE FROM outbox WHERE id = ?', row.id);
      } catch (err) {
        stopped.add(row.user_id);
        // Only the event itself being refused is final; sign-in and connection problems may be repaired.
        const refused = err.rejected && [400, 413, 422].includes(err.status) && !['invalid_grant', 'invalid_client'].includes(err.code);
        if (refused || row.attempts + 1 >= MAX_ATTEMPTS) {
          log('Gave up on a LokaChat event:', row.id, err.code);
          store.run('DELETE FROM outbox WHERE id = ?', row.id);
        } else {
          store.run('UPDATE outbox SET attempts = attempts + 1, next_at = ? WHERE id = ?', now() + Math.min(RETRY_LIMIT_MS, 30_000 * 2 ** row.attempts), row.id);
        }
      }
    }
  }

  async function tick() {
    for (const userId of store.linkedUsers()) await collect(userId).catch((err) => { if (err.status !== 503) log(err); });
    await deliver();
  }

  return {
    /** One pass at a time; a second caller gets the pass that is already running. */
    run() {
      running ??= tick().finally(() => { running = null; });
      return running;
    },
  };
}
