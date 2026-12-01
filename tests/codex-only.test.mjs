import test from 'node:test';
import assert from 'node:assert/strict';
import { existsSync, mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { pathToFileURL } from 'node:url';
import { createExternalAgentService, readExternalSubagentSettings } from '../lib/external-agent.mjs';
import { taskPanel } from '../lib/task-panel.mjs';
import { workerInstructions } from '../lib/worker-instructions.mjs';
import { createExternalAgentMcpServer } from '../scripts/external-agent-mcp.mjs';

function fixture(t) {
  const dir = mkdtempSync(join(tmpdir(), 'agy-codex-only-'));
  t.after(() => rmSync(dir, { recursive: true, force: true }));
  const workers = join(dir, 'external-workers');
  mkdirSync(join(workers, 'sessions'), { recursive: true });
  const save = (path, data) => writeFileSync(path, JSON.stringify(data));
  return { dir, workers, save };
}

test('Codex-only entry points reject provider requests, legacy session IDs and relative project paths before launching', async t => {
  const { dir, workers, save } = fixture(t);
  const mcp = createExternalAgentMcpServer({ dataDir: dir });
  const call = async (name, args) => JSON.parse((await mcp.handleToolCall({ name, arguments: args })).content[0].text);
  const sessionId = 'ext_previous';
  const legacy = { sessionId, backend: 'api', target: 'vendor::legacy', status: 'completed' };
  save(join(workers, 'sessions', sessionId + '.json'), legacy);
  save(join(workers, 'live-status.json'), { recent: [legacy], active: [] });
  for (const name of ['external_ask', 'external_worker_run']) {
    assert.equal((await call(name, { target: legacy.target, prompt: 'check', cwd: dir })).code, 'invalid-target');
    assert.equal((await call(name, { prompt: 'check', cwd: '.' })).code, 'cwd-required');
  }
  const service = createExternalAgentService({ dataDir: dir, codexOnly: true });
  assert.equal(service.getWorkerStatus({ sessionId }).found, false);
  assert.deepEqual(service.getWorkerStatus().recent, []);
  assert.equal((await service.continueWorker({ sessionId, prompt: 'check', cwd: dir })).code, 'invalid-target');
  assert.equal(mcp.backgroundJobs.size, 0);
});

test('the host workspace root is requested only when needed and ambiguous roots cannot launch a task', async t => {
  const { dir } = fixture(t);
  let roots = [{ uri: pathToFileURL(dir).href }];
  const requests = [];
  const service = { ask: async ({ cwd }) => ({ ok: true, cwd }) };
  const mcp = createExternalAgentMcpServer({ dataDir: dir, service, writeMessage: msg => {
    if (msg.method === 'roots/list') {
      requests.push(msg.id);
      queueMicrotask(() => mcp.dispatchMessage({ jsonrpc: '2.0', id: msg.id, result: { roots } }));
    }
  } });
  await mcp.dispatchMessage({ jsonrpc: '2.0', id: 1, method: 'initialize', params: { capabilities: { roots: {} } } });
  const ask = async args => JSON.parse((await mcp.handleToolCall({ name: 'external_ask', arguments: { prompt: 'check', ...args } })).content[0].text);
  assert.equal((await ask({})).cwd, dir);
  roots = [roots[0], roots[0]];
  assert.equal((await ask({})).code, 'cwd-required');
  assert.equal((await ask({ cwd: dir })).cwd, dir);
  assert.equal(requests.length, 2);
});

test('panel scopes old results and live instructions to their conversation and stops only the addressed turn', t => {
  const { dir, workers, save } = fixture(t);
  const service = createExternalAgentService({ dataDir: dir, codexOnly: true });
  const panel = taskPanel(service, dir), owner = 'game-owner', other = 'other-owner';
  const row = { sessionId: 'codex_local', parentConversationId: owner, runId: 'run_first', backend: 'codex', target: 'codex::default',
    status: 'running', cwd: dir, role: 'Lookup' };
  const previous = { ...row, sessionId: 'codex_old', status: 'completed', role: 'Replay', summary: 'short preview' };
  const privateRow = { ...row, sessionId: 'codex_other', parentConversationId: other };
  save(join(workers, 'live-status.json'), { active: [row, privateRow], recent: [previous] });
  save(join(workers, 'sessions', previous.sessionId + '.json'), { ...previous, turns: [{ finalText: 'complete saved result' }], touchedFiles: [{path:'asset.png'}] });
  const channel = workerInstructions(dir, row.sessionId);
  assert.ok(channel.open(row.runId, 1));
  channel.enableSteer(row.runId);
  assert.deepEqual(panel.list({}).tasks, []);
  assert.deepEqual(panel.list({ conversationId: owner }).tasks.map(r=>r.sessionId), [row.sessionId,previous.sessionId]);
  assert.deepEqual(panel.detail({conversationId:owner,sessionId:previous.sessionId}), {ok:true,text:'complete saved result',files:['asset.png']});
  assert.equal(panel.detail({conversationId:other,sessionId:previous.sessionId}).ok, false);
  const input = { conversationId: owner, sessionId: row.sessionId, expectedRunId: row.runId };
  const append = { ...input, action:'append', prompt:'Check the icon', delivery:'current', messageId:'unique-message' };
  assert.equal(panel.action({ ...append, conversationId: other }).ok, false);
  assert.equal(panel.action(append).receipt.status, 'pending');
  assert.equal(panel.action(append).receipt.id, 'unique-message');
  assert.equal(channel.snapshot().receipts.length, 1);
  assert.equal(panel.action({ ...append, delivery:'next', messageId:'next-message' }).receipt.status, 'queued');
  const next = channel.advance(row.runId, true);
  assert.ok(next.runId && next.runId !== row.runId);
  assert.equal(panel.action({ ...input, action:'stop' }).code, 'turn-closed');
  assert.equal(channel.snapshot().instructionRunId, next.runId);
  assert.equal(panel.action({ ...input, expectedRunId:next.runId, action:'stop' }).signaled, true);
  assert.ok(existsSync(join(workers, 'abort', next.runId + '.abort')));
  assert.equal(existsSync(join(workers, 'abort', row.sessionId + '.abort')), false);
});

test('a fresh install defaults to read-only, migrated settings retain the permission ceiling, and malformed settings fail closed', t => {
  const { dir, save } = fixture(t);
  const panel = taskPanel({}, dir);
  assert.equal(panel.settings().externalSubagents, true);
  assert.equal(panel.settings().externalPermission, 'read-only');
  const path = join(dir, 'settings.json');
  save(path, { externalSubagents: false, externalWorkerTarget:'vendor::old', externalPermission:'workspace-write', legacySetting:42 });
  const migrated = panel.settings();
  assert.equal(migrated.externalWorkerTarget, 'codex::default');
  assert.equal(migrated.externalPermission, 'workspace-write');
  assert.equal(migrated.externalSubagents, false);
  assert.ok(panel.save({ ...migrated, externalWorkerTarget:'codex::TestModel', externalCodexEffort:'low' }).ok);
  assert.equal(JSON.parse(readFileSync(path)).legacySetting, 42);
  assert.equal(panel.save({ ...migrated, externalPermission:'full-access' }).ok, false);
  writeFileSync(path, '{');
  assert.equal(readExternalSubagentSettings(dir, {codexOnly:true}).externalSubagents, false);
});
