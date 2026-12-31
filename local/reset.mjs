// Deletes this folder's simulated orders and accounts. Stop npm start first.
import { rmSync } from 'node:fs';
import { at, GATEWAY_PORT } from './env.mjs';

if (await fetch(`http://localhost:${GATEWAY_PORT}/health`).then(() => true, () => false)) {
  console.error('Stop npm start first.');
  process.exit(1);
}
rmSync(at('data'), { recursive: true, force: true });
console.log('Simulated data removed. Run npm start for a fresh market.');
