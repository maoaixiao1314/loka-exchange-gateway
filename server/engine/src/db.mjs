import { createHash } from 'node:crypto';
import { readdirSync, readFileSync } from 'node:fs';
import pg from 'pg';

const MIGRATIONS = new URL('../migrations/', import.meta.url);

// BIGINT as a number when it is exact, otherwise as a string.
pg.types.setTypeParser(20, (v) => (Number.isSafeInteger(Number(v)) ? Number(v) : v));

export function openDatabase(connectionString) {
  if (!connectionString) throw new Error('DATABASE_URL is required.');
  return new pg.Pool({ connectionString, max: 10, connectionTimeoutMillis: 5_000, application_name: 'loka-pool-engine' });
}

export async function withTransaction(db, fn) {
  const client = await db.connect();
  try {
    await client.query('BEGIN');
    const result = await fn(client);
    await client.query('COMMIT');
    return result;
  } catch (err) {
    await client.query('ROLLBACK').catch(() => {}); // keep the original error
    throw err;
  } finally {
    client.release();
  }
}

/** Apply pending migrations in order. Refuses to continue if an applied file was edited. */
export async function migrate(db) {
  await db.query('CREATE TABLE IF NOT EXISTS schema_migrations (filename TEXT PRIMARY KEY, sha256 TEXT NOT NULL, applied_at TIMESTAMPTZ NOT NULL DEFAULT NOW())');
  const applied = [];
  for (const file of readdirSync(MIGRATIONS).filter((f) => f.endsWith('.sql')).sort()) {
    const sql = readFileSync(new URL(file, MIGRATIONS), 'utf8');
    const sha256 = createHash('sha256').update(sql).digest('hex');
    const { rows } = await db.query('SELECT sha256 FROM schema_migrations WHERE filename = $1', [file]);
    if (rows[0]) {
      if (rows[0].sha256 !== sha256) throw new Error(`Migration ${file} changed after it was applied.`);
      continue;
    }
    await withTransaction(db, async (client) => {
      await client.query(sql);
      await client.query('INSERT INTO schema_migrations (filename, sha256) VALUES ($1, $2)', [file, sha256]);
    });
    applied.push(file);
  }
  return applied;
}
