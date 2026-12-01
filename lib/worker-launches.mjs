import { createHash } from 'node:crypto';
import { mkdirSync } from 'node:fs';
import { join } from 'node:path';
import { DatabaseSync } from 'node:sqlite';

// Reserve the ID before invoking the provider. A lost response or another MCP
// process can look up the reservation without issuing a second model turn.
export function workerLaunches(dataDir) {
  function access(action) {
    const dir = join(dataDir, 'external-workers');
    mkdirSync(dir, { recursive: true, mode: 0o700 });
    const db = new DatabaseSync(join(dir, 'launches.sqlite'));
    try {
      db.exec('PRAGMA busy_timeout=3000');
      db.exec('CREATE TABLE IF NOT EXISTS launches (id TEXT PRIMARY KEY, fingerprint TEXT NOT NULL, session TEXT NOT NULL, result TEXT)');
      return action(db);
    } finally { db.close(); }
  }
  return {
    claim(id, parameters, sessionId) {
      const fingerprint = createHash('sha256').update(JSON.stringify(parameters)).digest('hex');
      return access(db => {
        const inserted = db.prepare('INSERT INTO launches (id,fingerprint,session) VALUES (?,?,?) ON CONFLICT(id) DO NOTHING')
          .run(id, fingerprint, sessionId);
        if (inserted.changes) return { created: true };
        const row = db.prepare('SELECT fingerprint,session,result FROM launches WHERE id=?').get(id);
        if (row.fingerprint !== fingerprint) return { conflict: true };
        return { sessionId: row.session, result: row.result ? JSON.parse(row.result) : null };
      });
    },
    finish(id, sessionId, result) {
      access(db => db.prepare('UPDATE launches SET result=? WHERE id=? AND session=? AND result IS NULL')
        .run(JSON.stringify(result), id, sessionId));
    }
  };
}
