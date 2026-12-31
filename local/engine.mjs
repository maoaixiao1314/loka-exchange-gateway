// Runs the real loka-pool-engine HTTP server on an embedded PostgreSQL (PGlite) stored
// in data/engine, so orders survive restarts. A real deployment uses the engine's own Docker setup.
import { createRequire } from 'node:module';
import { mkdirSync } from 'node:fs';
import { pathToFileURL } from 'node:url';
import { at, ENGINE_PORT, localKeys } from './env.mjs';

const engineDir = at('vendor/pool-engine/');
const load = (path) => import(pathToFileURL(path).href);
const { migrate } = await load(`${engineDir}src/db.mjs`);
const { createApp } = await load(`${engineDir}src/server.mjs`);
const { revenueDropMonitor } = await load(`${engineDir}src/risk.mjs`);
const { PGlite } = await load(createRequire(`${engineDir}package.json`).resolve('@electric-sql/pglite').replace(/\.cjs$/, '.js'));

export async function openPersistentDb(dataDir) {
  if (dataDir) mkdirSync(dataDir, { recursive: true });
  const lite = await PGlite.create(dataDir);
  const shape = ({ rows, affectedRows }) => ({ rows, rowCount: rows.length || (affectedRows ?? 0) });
  const query = async (sql, params) => shape(params ? await lite.query(sql, params) : ((await lite.exec(sql)).at(-1) ?? { rows: [] }));
  // One connection: callers take turns, and a transaction keeps its turn until released.
  let tail = Promise.resolve();
  async function turn() {
    const previous = tail;
    let release;
    tail = new Promise((r) => { release = r; });
    await previous;
    return release;
  }
  const db = {
    async query(sql, params) {
      const release = await turn();
      try { return await query(sql, params); } finally { release(); }
    },
    async connect() { return { query, release: await turn() }; },
    end: () => lite.close(),
  };
  await migrate(db);
  await db.query("UPDATE engine_settings SET value = 'simulated' WHERE key = 'mode'");
  return db;
}

export async function startEngine({ dataDir, port, keys }) {
  const db = await openPersistentDb(dataDir);
  const app = createApp({ db, keys, monitor: revenueDropMonitor });
  await new Promise((ok, fail) => app.once('error', fail).listen(port, '127.0.0.1', ok));
  return {
    db,
    url: `http://127.0.0.1:${app.address().port}`,
    async close() {
      app.closeAllConnections();
      await new Promise((r) => app.close(r));
      await db.end();
    },
  };
}

if (import.meta.url === pathToFileURL(process.argv[1] ?? '').href) {
  const engine = await startEngine({ dataDir: at('data/engine'), port: ENGINE_PORT, keys: localKeys() });
  console.log('engine', engine.url);
  for (const signal of ['SIGINT', 'SIGTERM']) process.once(signal, () => engine.close().then(() => process.exit(0)));
}
