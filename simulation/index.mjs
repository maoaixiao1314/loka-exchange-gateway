// Simulated money and market activity for the local copy and the test site. A production service never loads this.
import { HttpError } from '../src/errors.mjs';
import { createMarkets, START_CASH_CENTS } from './market.mjs';

export function createSimulation({ engine, assets, trade, store, historyDays }) {
  const markets = createMarkets({ engine, assets, trade, historyDays });
  store.db.exec('CREATE TABLE IF NOT EXISTS local_funding (user_id TEXT, market_id TEXT, PRIMARY KEY (user_id, market_id)) STRICT');
  const funding = new Map();

  /** Gives each account its starting simulated cash once per market, one request at a time per account. */
  function fund(userId, rows) {
    const next = (funding.get(userId) ?? Promise.resolve()).catch(() => {}).then(async () => {
      for (const m of rows) {
        if (store.get('SELECT 1 FROM local_funding WHERE user_id = ? AND market_id = ?', userId, m.id)) continue;
        await markets.deposit(userId, m.id, START_CASH_CENTS);
        store.run('INSERT INTO local_funding VALUES (?, ?)', userId, m.id);
      }
    });
    funding.set(userId, next);
    return next;
  }

  async function topUp(userId, assetId) {
    const market = (await trade.listed()).find((m) => m.asset_id === assetId);
    if (!market) throw new HttpError(404, 'ASSET_NOT_LISTED');
    await fund(userId, [market]);
    await markets.deposit(userId, market.id, 2_500_000);
    return { ok: true };
  }
  return { ...markets, fund, topUp };
}
