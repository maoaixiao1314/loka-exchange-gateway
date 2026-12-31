// In-memory PostgreSQL (PGlite) for the demo and tests. No server needed; data is
// lost on exit. Exposes only the parts of pg.Pool that the engine uses.
import { PGlite } from '@electric-sql/pglite';
import { migrate } from '../src/db.mjs';

const shape = ({ rows, affectedRows }) => ({ rows, rowCount: rows.length || (affectedRows ?? 0) });

export async function openLocalDb({ mode = 'simulated' } = {}) {
  const lite = await PGlite.create();
  // Without parameters a query may hold several statements (migrations do).
  const run = async (sql, params) => shape(params ? await lite.query(sql, params) : ((await lite.exec(sql)).at(-1) ?? { rows: [] }));

  // There is a single connection, so callers queue until the current one releases it.
  let tail = Promise.resolve();
  const acquire = async () => {
    const previous = tail;
    let release;
    tail = new Promise((resolve) => { release = resolve; });
    await previous;
    return release;
  };
  const db = {
    async query(sql, params) {
      const release = await acquire();
      try { return await run(sql, params); } finally { release(); }
    },
    async connect() {
      const release = await acquire();
      return { query: run, release };
    },
    end: () => lite.close(),
  };
  await migrate(db);
  await db.query("UPDATE engine_settings SET value = $1 WHERE key = 'mode'", [mode]);
  return db;
}
