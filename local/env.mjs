import { appendFileSync, existsSync, readFileSync, writeFileSync } from 'node:fs';
import { randomBytes } from 'node:crypto';
import { fileURLToPath } from 'node:url';

export const root = fileURLToPath(new URL('..', import.meta.url));
export const at = (path) => fileURLToPath(new URL(`../${path}`, import.meta.url));
const ROLES = ['trader', 'twin', 'risk', 'operator', 'feed'];

/** Service keys for this computer only, generated on first use. */
export function localKeys() {
  const file = at('.env.local');
  if (!existsSync(file)) {
    writeFileSync(file, ROLES.map((r) => `POOL_ENGINE_${r.toUpperCase()}_KEY=${randomBytes(32).toString('hex')}\n`).join(''), { mode: 0o600, flag: 'wx' });
  }
  const values = Object.fromEntries(readFileSync(file, 'utf8').split('\n').filter(Boolean).map((l) => l.split(/=(.*)/s).slice(0, 2)));
  return Object.fromEntries(ROLES.map((r) => [r, values[`POOL_ENGINE_${r.toUpperCase()}_KEY`]]));
}

/** Other secrets for this computer only; added to .env.local when missing. */
export function localSecrets() {
  localKeys();
  const file = at('.env.local');
  const text = readFileSync(file, 'utf8');
  const missing = ['GATEWAY_SECRET', 'TWIN_SERVICE_KEY', 'FAKE_LOKACHAT_SECRET'].filter((n) => !text.includes(`${n}=`));
  if (missing.length) appendFileSync(file, missing.map((n) => `${n}=${randomBytes(32).toString('hex')}\n`).join(''));
  return Object.fromEntries(readFileSync(file, 'utf8').split('\n').filter(Boolean).map((l) => l.split(/=(.*)/s).slice(0, 2)));
}

export const assets = () => JSON.parse(readFileSync(at('config/markets.json'), 'utf8'));
export const ENGINE_PORT = Number(process.env.ENGINE_PORT || 8080);
export const GATEWAY_PORT = Number(process.env.GATEWAY_PORT || 3000);
export const CHAT_PORT = Number(process.env.CHAT_PORT || 3100);
