import { createHash } from 'node:crypto';

// Remember field fingerprints only. A client with an expired cursor gets a
// fresh snapshot. Polling never consumes progress for another reader.
export function workerProgress() {
  const cursors = new Map();
  const hash = value => createHash('sha256').update(JSON.stringify(value)).digest('base64url');
  return function project(result, after) {
    const { sessionId, status } = result;
    const summary = {};
    for (const key of ['runId','phase','step','cwd','worktree','model','instructionRunId','canSteer',
      'stillRunning','code','error','text','turnUsage','sessionUsage','permissionClamped','truncatedByMaxSteps']) {
      if (result[key] !== undefined) summary[key] = result[key];
    }
    if (result.lastCommand) {
      const { command, status, exitCode, summary: description } = result.lastCommand;
      summary.lastCommand = { command, status, exitCode, ...(status === 'failed' ? { summary: description } : {}) };
    }
    if (Array.isArray(result.touchedFiles)) summary.touchedFileCount = result.touchedFiles.length;
    if (result.workspaceChanges) summary.workspaceChanges = { status: result.workspaceChanges.status, count: result.workspaceChanges.files?.length };
    const receipts = (result.receipts || []).map(({id,status,mode,runId,turn}) => ({id,status,mode,runId,turn}));
    const fields = Object.fromEntries(Object.entries(summary).map(([key,value]) => [key,hash(value)]));
    const receiptHashes = Object.fromEntries(receipts.map(row => [row.id,hash(row)]));
    const cursor = hash([sessionId,status,result.ok,fields,receiptHashes]);
    const base = { ok: result.ok, sessionId, status, cursor };
    if (after === cursor) return { ...base, changed: false };
    const previous = cursors.get(after);
    if (!cursors.has(cursor) && cursors.size >= 256) cursors.delete(cursors.keys().next().value);
    cursors.set(cursor, { sessionId, fields, receiptHashes });
    if (!previous || previous.sessionId !== sessionId)
      return { ...base, ...summary, ...(receipts.length ? { receipts } : {}), ...(after ? { reset: true } : {}) };
    const delta = {};
    for (const key of new Set([...Object.keys(previous.fields), ...Object.keys(fields)])) {
      if (previous.fields[key] !== fields[key]) delta[key] = summary[key] ?? null;
    }
    const updates = receipts.filter(row => previous.receiptHashes[row.id] !== receiptHashes[row.id]);
    return { ...base, ...delta, ...(updates.length ? { receipts: updates } : {}), changed: true };
  };
}
