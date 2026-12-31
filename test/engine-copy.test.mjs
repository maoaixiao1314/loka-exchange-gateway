import assert from 'node:assert/strict';
import { readdirSync, readFileSync } from 'node:fs';
import { test } from 'node:test';
import { at } from '../local/env.mjs';

// server/engine is a generated copy. This fails if anyone edits it by hand or forgets `npm run pack`.
test('the deployed engine is the pinned engine', () => {
  for (const dir of ['src', 'migrations']) {
    const files = (root) => readdirSync(at(`${root}/${dir}`), { recursive: true, withFileTypes: true }).filter((f) => f.isFile()).map((f) => `${f.parentPath}/${f.name}`.slice(at(root).length)).sort();
    assert.deepEqual(files('server/engine'), files('vendor/pool-engine'));
    for (const f of files('server/engine')) assert.equal(readFileSync(at('server/engine') + f, 'utf8'), readFileSync(at('vendor/pool-engine') + f, 'utf8'), f);
  }
});

test('both deployment manifests leave model settings empty until explicitly configured', () => {
  for (const file of ['deploy/compose.yaml', 'server/compose.yaml']) {
    const lines = readFileSync(at(file), 'utf8').split('\n').map(line => line.trim());
    for (const field of ['URL', 'NAME', 'KEY']) {
      const key = 'RISK_MODEL_' + field;
      assert.ok(lines.includes(key + ': ${' + key + ':-}'), file + ' ' + key);
    }
  }
});
