// Sessions, Twins, LokaChat links, Twin order requests and the outbox. Money and orders live only in the engine.
import { createCipheriv, createDecipheriv, createHash, randomBytes, randomUUID } from 'node:crypto';
import { DatabaseSync } from 'node:sqlite';

const hash = (v) => createHash('sha256').update(v).digest('hex');
const seconds = () => Math.floor(Date.now() / 1000);

/** AES-256-GCM for LokaChat tokens, so a copied database file is not enough to use them. */
function sealer(secret) {
  const key = Buffer.from(secret, 'hex');
  if (key.length !== 32) throw new Error('GATEWAY_SECRET must be 64 hexadecimal characters.');
  return {
    seal(text) {
      const iv = randomBytes(12);
      const c = createCipheriv('aes-256-gcm', key, iv);
      return Buffer.concat([iv, c.update(text, 'utf8'), c.final(), c.getAuthTag()]).toString('base64');
    },
    open(sealed) {
      const b = Buffer.from(sealed, 'base64');
      const d = createDecipheriv('aes-256-gcm', key, b.subarray(0, 12));
      d.setAuthTag(b.subarray(-16));
      return Buffer.concat([d.update(b.subarray(12, -16)), d.final()]).toString('utf8');
    },
  };
}

export function openStore(path, { secret }) {
  const box = sealer(secret);
  const db = new DatabaseSync(path);
  db.exec(`PRAGMA journal_mode = WAL; PRAGMA busy_timeout = 5000;
    CREATE TABLE IF NOT EXISTS sessions (hash TEXT PRIMARY KEY, user_id TEXT NOT NULL, email TEXT NOT NULL, expires_at INTEGER NOT NULL) STRICT;
    CREATE TABLE IF NOT EXISTS twins (user_id TEXT PRIMARY KEY, twin_id TEXT NOT NULL UNIQUE, name TEXT NOT NULL, risk_tier TEXT NOT NULL, created_at INTEGER NOT NULL) STRICT;
    CREATE TABLE IF NOT EXISTS oauth_states (hash TEXT PRIMARY KEY, user_id TEXT NOT NULL, verifier TEXT NOT NULL, expires_at INTEGER NOT NULL) STRICT;
    CREATE TABLE IF NOT EXISTS links (user_id TEXT PRIMARY KEY, twin_id TEXT NOT NULL UNIQUE, grant_id TEXT NOT NULL UNIQUE, scope TEXT NOT NULL, name TEXT NOT NULL,
      access TEXT NOT NULL, refresh TEXT NOT NULL, access_expires_at INTEGER NOT NULL, broken INTEGER NOT NULL DEFAULT 0, created_at INTEGER NOT NULL) STRICT;
    CREATE TABLE IF NOT EXISTS auto_modes (user_id TEXT PRIMARY KEY, order_cents INTEGER NOT NULL, day_cents INTEGER NOT NULL,
      assets TEXT NOT NULL, sides TEXT NOT NULL, expires_at INTEGER NOT NULL) STRICT;
    CREATE TABLE IF NOT EXISTS proposals (id TEXT PRIMARY KEY, user_id TEXT NOT NULL, grant_id TEXT NOT NULL, request_id TEXT NOT NULL,
      asset_id TEXT NOT NULL, asset_name TEXT NOT NULL, market_id TEXT NOT NULL, side TEXT NOT NULL, face_cents INTEGER NOT NULL, limit_e4 INTEGER NOT NULL,
      input TEXT NOT NULL, reason TEXT NOT NULL, auto INTEGER NOT NULL, hold TEXT, engine_twin_id TEXT, status TEXT NOT NULL, order_id TEXT, error TEXT,
      created_at INTEGER NOT NULL, expires_at INTEGER NOT NULL, updated_at INTEGER NOT NULL, UNIQUE (grant_id, request_id)) STRICT;
    CREATE INDEX IF NOT EXISTS proposals_user ON proposals (user_id, created_at);
    CREATE INDEX IF NOT EXISTS proposals_status ON proposals (status);
    CREATE TABLE IF NOT EXISTS seen_orders (user_id TEXT NOT NULL, order_id TEXT NOT NULL, status TEXT NOT NULL, PRIMARY KEY (user_id, order_id)) STRICT;
    CREATE TABLE IF NOT EXISTS outbox (id TEXT PRIMARY KEY, user_id TEXT NOT NULL, grant_id TEXT NOT NULL, event TEXT NOT NULL,
      attempts INTEGER NOT NULL DEFAULT 0, next_at INTEGER NOT NULL) STRICT;`);

  const run = (sql, ...args) => db.prepare(sql).run(...args).changes;
  const get = (sql, ...args) => db.prepare(sql).get(...args) ?? null;
  const all = (sql, ...args) => db.prepare(sql).all(...args);
  const openLink = (row) => row && { ...row, access: box.open(row.access), refresh: box.open(row.refresh) };

  /** All-or-nothing. The callback must not await: that is also what keeps limit checks free of races. */
  function atomic(fn) {
    db.exec('BEGIN IMMEDIATE');
    try {
      const result = fn();
      db.exec('COMMIT');
      return result;
    } catch (err) {
      db.exec('ROLLBACK');
      throw err;
    }
  }

  return {
    db, run, get, all, atomic,
    createSession({ id, email, exp }) {
      const token = randomBytes(32).toString('base64url');
      run('DELETE FROM sessions WHERE expires_at <= ?', seconds());
      run('INSERT INTO sessions VALUES (?, ?, ?, ?)', hash(token), id, email, exp);
      return token;
    },
    readSession: (token) => (token ? get('SELECT user_id AS id, email FROM sessions WHERE hash = ? AND expires_at > ?', hash(token), seconds()) : null),
    endSession(token) {
      if (token) run('DELETE FROM sessions WHERE hash = ?', hash(token));
    },

    twin: (userId) => get('SELECT twin_id, name, risk_tier FROM twins WHERE user_id = ?', userId),
    /** Renaming keeps the same twin_id, so earlier approvals still belong to it. */
    saveTwin(userId, name, riskTier) {
      run(`INSERT INTO twins VALUES (?, ?, ?, ?, ?)
        ON CONFLICT (user_id) DO UPDATE SET name = excluded.name, risk_tier = excluded.risk_tier`, userId, `twin-${randomUUID()}`, name, riskTier, seconds());
      return this.twin(userId);
    },

    saveState(stateHash, userId, verifier, expiresAt) {
      run('DELETE FROM oauth_states WHERE user_id = ? OR expires_at <= ?', userId, seconds()); // only the newest attempt counts
      run('INSERT INTO oauth_states VALUES (?, ?, ?, ?)', stateHash, userId, verifier, expiresAt);
    },
    /** Works once. */
    takeState: (stateHash, now) => get('DELETE FROM oauth_states WHERE hash = ? AND expires_at > ? RETURNING user_id, verifier', stateHash, now),

    link: (userId) => openLink(get('SELECT * FROM links WHERE user_id = ?', userId)),
    linkByGrant: (grantId) => openLink(get('SELECT * FROM links WHERE grant_id = ? AND broken = 0', grantId)),
    linkedUsers: () => all('SELECT user_id FROM links WHERE broken = 0').map((r) => r.user_id),
    /** False when this account or this Twin is already linked. */
    saveLink(l) {
      return run(`INSERT INTO links (user_id, twin_id, grant_id, scope, name, access, refresh, access_expires_at, created_at)
        VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?) ON CONFLICT DO NOTHING`,
      l.user_id, l.twin_id, l.grant_id, l.scope, l.name, box.seal(l.access), box.seal(l.refresh), l.access_expires_at, l.created_at) === 1;
    },
    saveTokens: (grantId, t) => run('UPDATE links SET access = ?, refresh = ?, access_expires_at = ? WHERE grant_id = ?', box.seal(t.access), box.seal(t.refresh), t.access_expires_at, grantId),
    breakLink: (grantId) => run('UPDATE links SET broken = 1 WHERE grant_id = ?', grantId),
    removeLink: (userId) => atomic(() => {
      run('DELETE FROM links WHERE user_id = ?', userId);
      run('DELETE FROM auto_modes WHERE user_id = ?', userId);
      run("UPDATE proposals SET status = 'cancelled', updated_at = ? WHERE user_id = ? AND status = 'pending'", Date.now(), userId);
      run('DELETE FROM outbox WHERE user_id = ?', userId);
      run('DELETE FROM seen_orders WHERE user_id = ?', userId);
    }),
    close: () => db.close(),
  };
}
