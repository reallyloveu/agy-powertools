import { createHash, randomUUID } from 'node:crypto';
import { existsSync, mkdirSync, unlinkSync } from 'node:fs';
import { join } from 'node:path';
import { DatabaseSync } from 'node:sqlite';

// The native panel and MCP can be separate processes. A transaction closes each
// turn and claims its next message together, so a late sender gets a real answer.
export function workerInstructions(dataDir, sessionId) {
  if (!/^[a-zA-Z0-9][a-zA-Z0-9_-]{3,127}$/.test(sessionId)) throw new Error('Invalid worker session ID');
  const dir = join(dataDir, 'external-workers', 'instructions');
  const file = join(dir, sessionId + '.sqlite');

  function access(action, { create = false, write = false } = {}) {
    if (!create && !existsSync(file)) return null;
    if (create) mkdirSync(dir, { recursive: true, mode: 0o700 });
    const db = new DatabaseSync(file);
    try {
      db.exec('PRAGMA busy_timeout=3000');
      db.exec(write ? 'BEGIN IMMEDIATE' : 'BEGIN');
      if (create) db.exec(`
        CREATE TABLE IF NOT EXISTS active (slot INTEGER PRIMARY KEY, runId TEXT, pid INTEGER, turn INTEGER, steer INTEGER, stopped INTEGER);
        CREATE TABLE IF NOT EXISTS messages (id TEXT PRIMARY KEY, prompt TEXT, mode TEXT, status TEXT,
          addressedRunId TEXT, runId TEXT, turn INTEGER, codexTurnId TEXT, submittedAt INTEGER, updatedAt INTEGER);`);
      const result = action(db);
      db.exec('COMMIT');
      return result;
    } finally {
      db.close(); // Rolls back any unfinished transaction.
    }
  }
  const active = db => db.prepare('SELECT * FROM active WHERE slot=1').get();
  const read = (db, id) => db.prepare('SELECT * FROM messages WHERE id=?').get(id);
  const failure = (code, error) => ({ ok: false, sessionId, code, error });
  const receipt = row => ({ ...row, prompt: row.prompt.slice(0, 300) });
  function closeMessages(db) {
    db.prepare(`UPDATE messages SET status=CASE WHEN status='sending' THEN 'unconfirmed' ELSE 'not-delivered' END,
      updatedAt=? WHERE status IN ('sending','pending','queued')`).run(Date.now());
  }
  function ownerAlive(owner) {
    if (!owner) return false;
    try { process.kill(owner.pid, 0); return true; } catch (e) { return e.code === 'EPERM'; }
  }

  return {
    whileIdle(action) {
      return access(db => !ownerAlive(active(db)) && action(), { create: true, write: true });
    },
    open(runId, turn) {
      return access(db => {
        if (ownerAlive(active(db))) return false;
        closeMessages(db);
        db.prepare('INSERT OR REPLACE INTO active VALUES (1,?,?,?,0,0)').run(runId, process.pid, turn);
        return true;
      }, { create: true, write: true });
    },
    enableSteer(runId) {
      access(db => db.prepare('UPDATE active SET steer=1 WHERE runId=? AND stopped=0').run(runId), { write: true });
    },
    submit({ prompt, delivery = 'next', messageId, expectedRunId }) {
      if (typeof prompt !== 'string' || !prompt.trim() || prompt.length > 65536)
        return failure('invalid-instruction', 'Supply an instruction of 1 to 65536 characters.');
      if (!['current', 'next'].includes(delivery) || (messageId != null && (typeof messageId !== 'string' || !/^[\w-]{1,128}$/.test(messageId))))
        return failure('invalid-instruction', 'Invalid delivery mode or messageId.');
      if (delivery === 'current' && !expectedRunId) return failure('run-id-required', 'Address the current turn using its instructionRunId.');
      const closed = () => failure('turn-closed', 'The addressed turn is no longer running. The instruction was not sent.');
      return access(db => {
        const owner = active(db);
        const key = expectedRunId || owner?.runId || '';
        const id = messageId || createHash('sha256').update(JSON.stringify([key, delivery, prompt])).digest('hex');
        const previous = read(db, id);
        if (previous) {
          if (previous.prompt !== prompt || previous.mode !== delivery || (expectedRunId && previous.addressedRunId !== expectedRunId))
            return failure('message-id-conflict', 'This messageId belongs to a different instruction.');
          if (!ownerAlive(owner) && ['pending','queued','sending'].includes(previous.status))
            previous.status = previous.status === 'sending' ? 'unconfirmed' : 'not-delivered';
          return { ok: true, sessionId, receipt: receipt(previous) };
        }
        if (!ownerAlive(owner) || owner.stopped || (expectedRunId && owner.runId !== expectedRunId)) return closed();
        if (delivery === 'current' && !owner.steer) return failure('steer-unavailable', 'Current-turn delivery is unavailable. Choose next-turn delivery explicitly.');
        const ts = Date.now();
        db.prepare('INSERT INTO messages VALUES (?,?,?,?,?,?,?,?,?,?)').run(id, prompt, delivery,
          delivery === 'current' ? 'pending' : 'queued', owner.runId, owner.runId, delivery === 'current' ? owner.turn : null, null, ts, ts);
        return { ok: true, sessionId, receipt: receipt(read(db, id)) };
      }, { write: true }) || closed();
    },
    takeCurrent(runId) {
      return access(db => {
        const item = db.prepare("SELECT * FROM messages WHERE runId=? AND status='pending' ORDER BY rowid LIMIT 1").get(runId);
        if (item) db.prepare("UPDATE messages SET status='sending',updatedAt=? WHERE id=?").run(Date.now(), item.id);
        return item;
      }, { write: true });
    },
    settle(id, status, codexTurnId = null) {
      access(db => db.prepare("UPDATE messages SET status=?,codexTurnId=?,updatedAt=? WHERE id=? AND status IN ('sending','unconfirmed')")
        .run(status, codexTurnId, Date.now(), id), { write: true });
    },
    stop(expectedRunId) {
      return access(db => {
        const owner = active(db);
        if (!owner || (expectedRunId && expectedRunId !== owner.runId)) return false;
        db.exec('UPDATE active SET stopped=1,steer=0');
        closeMessages(db);
        return true;
      }, { write: true });
    },
    advance(runId, success) {
      return access(db => {
        const owner = active(db);
        if (!owner || owner.runId !== runId) return null;
        db.prepare("UPDATE messages SET status='not-delivered',updatedAt=? WHERE runId=? AND status='pending'").run(Date.now(), runId);
        const next = success && !owner.stopped && db.prepare("SELECT * FROM messages WHERE status='queued' ORDER BY rowid LIMIT 1").get();
        if (!next) {
          closeMessages(db);
          db.exec('DELETE FROM active');
          return null;
        }
        const nextRunId = 'run_' + randomUUID();
        db.prepare('UPDATE active SET runId=?,turn=turn+1,steer=0').run(nextRunId);
        db.prepare("UPDATE messages SET runId=?,turn=?,status='sending',updatedAt=? WHERE id=?")
          .run(nextRunId, owner.turn + 1, Date.now(), next.id);
        return { id: next.id, prompt: next.prompt, runId: nextRunId };
      }, { write: true });
    },
    snapshot() {
      return access(db => {
        const owner = active(db);
        const alive = ownerAlive(owner);
        const receipts = db.prepare('SELECT * FROM messages ORDER BY rowid DESC LIMIT 40').all().reverse();
        return {
          ...(alive && !owner.stopped ? { instructionRunId: owner.runId, canSteer: Boolean(owner.steer) } : {}),
          receipts: receipts.map(row => {
            if (!alive && ['pending','queued','sending'].includes(row.status))
              row.status = row.status === 'sending' ? 'unconfirmed' : 'not-delivered';
            return receipt(row);
          })
        };
      }) || { receipts: [] };
    },
    isActive() { return Boolean(access(db => ownerAlive(active(db)))); },
    remove() { if (existsSync(file)) unlinkSync(file); }
  };
}
