// Usage: npm run mode -- simulated | disabled
import { openDatabase } from '../src/db.mjs';

const mode = process.argv[2];
if (!['simulated', 'disabled'].includes(mode)) {
  console.error('Usage: npm run mode -- simulated | disabled');
  process.exit(1);
}
const db = openDatabase(process.env.DATABASE_URL);
try {
  await db.query("UPDATE engine_settings SET value = $1, updated_at = NOW() WHERE key = 'mode'", [mode]);
  console.log(`Engine mode: ${mode}`);
} finally {
  await db.end();
}
