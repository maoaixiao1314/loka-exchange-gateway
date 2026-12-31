// Local-only additions: test accounts and a button for the daily auction.
import { HttpError } from '../src/errors.mjs';

const TEST_ACCOUNTS = { a: 'test-a@example.invalid', b: 'test-b@example.invalid' };

export function createLocal({ simulation }) {
  let running = null;
  async function route(name, body, { signIn }) {
    if (name === 'GET /api/local/status') return simulation.daysLeft();
    if (name === 'POST /api/local/test-login') {
      const email = Object.hasOwn(TEST_ACCOUNTS, body.account) ? TEST_ACCOUNTS[body.account] : null;
      if (!email) throw new HttpError(400, 'UNKNOWN_TEST_ACCOUNT');
      return signIn({ id: `local:test-${body.account}`, email, exp: Math.floor(Date.now() / 1000) + 8 * 3600 });
    }
    if (name === 'POST /api/local/run-auction') {
      running ??= simulation.runNextDay().finally(() => { running = null; });
      return running;
    }
    return null;
  }
  return { route };
}
