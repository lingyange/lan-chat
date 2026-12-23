import { DatabaseSync } from 'node:sqlite';

// A reconnect retries the same target, never a replica or a local key cache.
export function pendingClaim(account, device, revision) {
  let state = 'waiting';
  return {
    async attempt(home) {
      if (state !== 'waiting' || !home) return state;
      state = 'pending';
      try {
        const result = await home.claim(account, device, revision);
        state = 'finished';
        return result;
      } catch (error) {
        if (error.code !== 'ENETUNREACH') {
          state = 'failed';
          throw error;
        }
        state = 'waiting';
        return state;
      }
    },
  };
}

// Single-home fixture only: caller supplies an already authorized device and revision.
export function openDirectory(file) {
  const db = new DatabaseSync(file, { timeout: 3000 });
  db.exec(`
    CREATE TABLE IF NOT EXISTS devices (
      account TEXT, device TEXT, revision INTEGER, revoked INTEGER,
      PRIMARY KEY(account, device)
    ) STRICT;
    CREATE TABLE IF NOT EXISTS prekeys (
      account TEXT, device TEXT, revision INTEGER, id TEXT, material TEXT NOT NULL,
      payload TEXT NOT NULL, spent INTEGER DEFAULT 0, PRIMARY KEY(account, device, id), UNIQUE(material)
    ) STRICT;
  `);
  const register = db.prepare(`INSERT INTO devices VALUES (?, ?, ?, ?)
    ON CONFLICT(account, device) DO UPDATE SET revision=excluded.revision, revoked=excluded.revoked
    WHERE excluded.revision > revision OR (excluded.revision = revision AND excluded.revoked >= revoked)`);
  const insert = db.prepare(`INSERT INTO prekeys VALUES (?, ?, ?, ?, ?, ?, 0) ON CONFLICT DO NOTHING`);
  // Keep spent IDs and key material as tombstones even if an upload is retried.
  const take = db.prepare(`UPDATE prekeys SET spent=1 WHERE rowid = (
    SELECT p.rowid FROM prekeys p JOIN devices d USING(account, device, revision)
    WHERE p.account=? AND p.device=? AND p.revision=? AND d.revoked=0 AND p.spent=0
    ORDER BY p.rowid LIMIT 1
  ) RETURNING id, payload`);
  function update(account, device, revision, keys) {
    db.exec('BEGIN IMMEDIATE');
    try {
      if (register.run(account, device, revision, keys ? 0 : 1).changes && keys) {
        for (const [id, value] of Object.entries(keys)) {
          insert.run(account, device, revision, id, value.key, JSON.stringify(value));
        }
      }
      db.exec('COMMIT');
    } catch (error) {
      db.exec('ROLLBACK');
      throw error;
    }
  }
  return {
    publish: update,
    revoke: (account, device, revision) => update(account, device, revision, null),
    claim(account, device, revision) {
      const [row] = take.all(account, device, revision);
      return row ? { [row.id]: JSON.parse(row.payload) } : null;
    },
    close: () => db.close(),
  };
}
