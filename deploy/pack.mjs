// Rebuilds server/: everything the test site needs. On the server: git pull, then ./start.sh in that folder.
import { execFileSync } from 'node:child_process';
import { cpSync, existsSync, mkdirSync, rmSync, writeFileSync } from 'node:fs';
import { fileURLToPath } from 'node:url';

const at = (p) => fileURLToPath(new URL(`../${p}`, import.meta.url));
const run = (cmd, args, options = {}) => execFileSync(cmd, args, { maxBuffer: 1 << 28, ...options });
if (!existsSync(at('vendor/page/markets.js'))) throw new Error('Run npm run setup first.');
const out = at('server');
for (const d of ['gateway', 'engine']) rmSync(`${out}/${d}`, { recursive: true, force: true }); // keeps .env and backups
mkdirSync(`${out}/gateway/page`, { recursive: true });
mkdirSync(`${out}/engine`);
for (const d of ['src', 'config', 'simulation', 'package.json']) cpSync(at(d), `${out}/gateway/${d}`, { recursive: true });
cpSync(at('deploy/Dockerfile'), `${out}/gateway/Dockerfile`);
cpSync(at('vendor/exchange/web'), `${out}/gateway/page/web`, { recursive: true });
cpSync(at('vendor/page'), `${out}/gateway/page/match-v12`, { recursive: true });
run('tar', ['-x', '-C', `${out}/engine`], { input: run('git', ['archive', 'HEAD'], { cwd: at('vendor/pool-engine') }) });
run('patch', ['-s', '-p1', '-i', at('engine-patch/lp-join.patch')], { cwd: `${out}/engine` });
for (const f of ['compose.yaml', 'Caddyfile', 'env.example', 'start.sh', 'backup.sh']) cpSync(at(`deploy/${f}`), `${out}/${f}`);
const version = (d) => run('git', ['rev-parse', '--short', 'HEAD'], { cwd: at(d) }).toString().trim();
writeFileSync(`${out}/VERSIONS`, `engine ${version('vendor/pool-engine')} + engine-patch/lp-join.patch\nexchange page ${version('vendor/exchange')}\n`);
console.log('server/ is ready.');
