import { randomUUID } from 'node:crypto';
import pg from 'pg';
import { migrate } from '../src/db.mjs';
import { openLocalDb as local } from '../scripts/local-db.mjs';

export async function openLocalDb({mode='simulated'}={}) {
  if (!process.env.TEST_DATABASE_URL) return local({mode});
  const schema = 'test_' + randomUUID().replaceAll('-', '');
  const url = new URL(process.env.TEST_DATABASE_URL);
  url.searchParams.set('options','-c search_path='+schema);
  const pool = new pg.Pool({connectionString:url.href});
  await pool.query('CREATE SCHEMA '+schema);
  const close = pool.end.bind(pool);
  pool.end = async () => {
    try { await pool.query('DROP SCHEMA '+schema+' CASCADE'); }
    finally { await close(); }
  };
  try {
    await migrate(pool);
    await pool.query("UPDATE engine_settings SET value = $1 WHERE key='mode'",[mode]);
    return pool;
  } catch (err) { await pool.end(); throw err; }
}
