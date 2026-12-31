import { migrate, openDatabase } from '../src/db.mjs';

const db = openDatabase(process.env.DATABASE_URL);
try {
  const applied = await migrate(db);
  console.log(applied.length ? `Applied: ${applied.join(', ')}` : 'Already up to date.');
} finally {
  await db.end();
}
