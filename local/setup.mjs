// Fetches both projects at fixed commits into vendor/ and applies the page patch to a copy.
import { execFileSync } from 'node:child_process';
import { cpSync, existsSync, mkdirSync, rmSync } from 'node:fs';
import { at } from './env.mjs';

const SOURCES = [
  ['vendor/pool-engine', process.env.ENGINE_REPO || 'https://github.com/loka-network/loka-pool-engine.git', '384cb43'],
  ['vendor/exchange', process.env.EXCHANGE_REPO || 'https://github.com/YingHe-CMYK/loka-exchange-storage.git', '6f8e2aa'],
];
const run = (cmd, args, cwd) => execFileSync(cmd, args, { cwd, stdio: 'inherit' });
function hasCommit(dir, commit) {
  try { execFileSync('git', ['cat-file', '-e', `${commit}^{commit}`], { cwd: at(dir), stdio: 'ignore' }); return true; } catch { return false; }
}

mkdirSync(at('vendor'), { recursive: true });
for (const [dir, repo, commit] of SOURCES) {
  if (!existsSync(at(dir))) run('git', ['clone', '-q', repo, at(dir)]);
  else if (!hasCommit(dir, commit)) run('git', ['fetch', '-q', 'origin'], at(dir));
  run('git', ['-c', 'advice.detachedHead=false', 'checkout', '-q', '-f', commit], at(dir)); // drops any edits to these copies
}
if (!existsSync(at('vendor/pool-engine/node_modules'))) run('npm', ['ci', '--no-audit', '--no-fund'], at('vendor/pool-engine'));

// The page checkout itself is never edited.
rmSync(at('vendor/page'), { recursive: true, force: true });
mkdirSync(at('vendor/page'), { recursive: true });
for (const f of ['markets.js', 'data.js', 'compute.js']) cpSync(at(`vendor/exchange/web/match-v12/${f}`), at(`vendor/page/${f}`));
run('patch', ['-s', '-p1', '-i', at('product-patch/markets.patch')], at('vendor/page'));
for (const f of ['engine-client.js', 'twin-panel.js']) cpSync(at(`product-patch/${f}`), at(`vendor/page/${f}`));
console.log('Ready. Run: npm start');
