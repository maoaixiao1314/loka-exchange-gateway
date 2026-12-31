import { writeFileSync } from 'node:fs';
import { randomBytes } from 'node:crypto';
const names=['PG_ADMIN_PASSWORD','APP_DB_PASSWORD','POOL_ENGINE_OPERATOR_KEY','POOL_ENGINE_TRADER_KEY',
  'POOL_ENGINE_RISK_KEY','POOL_ENGINE_METRICS_KEY','POOL_ENGINE_FEED_KEY','POOL_ENGINE_TWIN_KEY','ADMIN_PASSWORD','VIEWER_PASSWORD'];
writeFileSync('.env.docker',names.map(k=>k+'='+randomBytes(32).toString('hex')).join('\n')+
  '\nPOOL_ENGINE_CUTOFF_UTC=09:00\nRISK_MODEL_URL=\nRISK_MODEL_NAME=\nRISK_MODEL_KEY=\nALERT_WEBHOOK_URL=\n',
  {flag:'wx',mode:0o600});
console.log('Created .env.docker. Keep it private and retain it for restarts.');
