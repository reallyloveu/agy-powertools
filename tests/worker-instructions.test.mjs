import test from 'node:test';
import assert from 'node:assert/strict';
import { execFileSync } from 'node:child_process';
import { mkdtempSync, mkdirSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join, resolve } from 'node:path';
import { setTimeout as delay } from 'node:timers/promises';
import { createExternalAgentService } from '../lib/external-agent.mjs';
import { workerInstructions } from '../lib/worker-instructions.mjs';
import { codexTurnConnection } from '../lib/codex-turn.mjs';
import { createExternalAgentMcpServer } from '../scripts/external-agent-mcp.mjs';

function fixture(t, runCodexExecFn, options = {}) {
  const root = mkdtempSync(join(tmpdir(), 'agy-instruction-'));
  t.after(() => rmSync(root, { recursive: true, force: true }));
  const dataDir = join(root, 'data');
  const cwd = join(root, 'project');
  mkdirSync(dataDir);
  mkdirSync(cwd);
  writeFileSync(join(dataDir, 'settings.json'), JSON.stringify({ externalSubagents: true, externalWorkerTarget: 'codex::default', externalPermission: 'workspace-write' }));
  const service = createExternalAgentService({ dataDir, home: root, env: {},
    listCodexModelsFn: async () => ({ available: true, path: 'mock-codex', supportsAppServer: true, models: [] }),
    runCodexExecFn, ...options });
  const mcp = createExternalAgentMcpServer({ dataDir, service });
  async function call(args) {
    const res = await mcp.handleToolCall({ name: 'external_worker_run', arguments: { parentConversationId: 'test-owner', ...args } });
    return JSON.parse(res.content[0].text);
  }
  return { cwd, dataDir, service, call };
}
async function until(read) {
  for (let i = 0; i < 150; i++) {
    const value = read();
    if (value) return value;
    await delay(20);
  }
  assert.fail('Expected worker state did not arrive');
}

test('an initial launch survives a lost response and compact polling across MCP clients', async t => {
  let starts = 0;
  const unblock = Promise.withResolvers();
  t.after(() => unblock.resolve());
  const f = fixture(t, async opts => {
    starts++;
    opts.onSteerReady(async () => 'native-turn', 'native-turn');
    await unblock.promise;
    return { threadId: 'thread-1234', text: 'verified outcome', steps: [],
      usage: { inputTokens: 100, cachedInputTokens: 80, outputTokens: 10, totalTokens: 110 } };
  });
  const other = createExternalAgentMcpServer({ dataDir: f.dataDir, service: createExternalAgentService({ dataDir: f.dataDir }) });
  async function reconnect(args) {
    const res = await other.handleToolCall({ name: 'external_worker_run', arguments: { parentConversationId: 'test-owner', ...args } });
    return JSON.parse(res.content[0].text);
  }
  const args = { requestId: 'shop-transaction-1', cwd: f.cwd, prompt: 'Check the two clicks', waitMs: 0 };
  const [launch, duplicate] = await Promise.all([f.call(args), reconnect(args)]);
  assert.equal(duplicate.sessionId, launch.sessionId);
  await until(() => f.service.getInstructionStatus(launch.sessionId).canSteer);
  assert.equal((await reconnect(args)).duplicateLaunch, true);
  assert.equal((await reconnect({ ...args, prompt: 'Different transaction' })).code, 'request-id-conflict');
  const sessionId = launch.sessionId;
  const poll = { sessionId, waitOnly: true, waitMs: 0 };
  const first = await f.call({ ...poll, view: 'compact' });
  for (let n = 0; n < 8; n++)
    await f.call({ sessionId, expectedRunId: first.instructionRunId, delivery: 'current', messageId: 'note-' + n, prompt: 'Record check ' + n });
  await until(() => f.service.getInstructionStatus(sessionId).receipts.filter(r => r.status === 'delivered').length === 8);
  const changed = await f.call({ ...poll, afterCursor: first.cursor });
  assert.equal(changed.changed, true);
  assert.equal(changed.receipts.length, 8);
  assert.equal(changed.cwd, undefined);
  const full = await f.call({ ...poll, view: 'full' });
  for (let n = 0; n < 10; n++) {
    const unchanged = await f.call({ ...poll, afterCursor: changed.cursor });
    assert.deepEqual(unchanged, { ok: true, sessionId, status: 'running', cursor: changed.cursor, changed: false });
    assert.ok(JSON.stringify(unchanged).length < JSON.stringify(full).length / 5);
  }
  const reset = await reconnect({ ...poll, afterCursor: 'expired-reader' });
  assert.equal(reset.reset, true);
  assert.equal(reset.receipts.length, 8);
  assert.equal(starts, 1);
  unblock.resolve();
  const end = await f.call({ sessionId, waitOnly: true, afterCursor: changed.cursor });
  assert.equal(end.text, 'verified outcome');
  assert.equal(end.turnUsage.totalTokens, 110);
  assert.equal(end.sessionUsage.totalTokens, 110);
  assert.equal(end.finalText, undefined);
  const retry = await reconnect(args);
  assert.equal(retry.text, end.text);
  assert.equal(retry.duplicateLaunch, true);
  assert.equal((await f.call({ sessionId, waitOnly: true, afterCursor: end.cursor })).changed, false);
  assert.equal(starts, 1);
  assert.equal((await f.call({ ...args, requestId: 'new-task', waitMs: 1000 })).status, 'completed');
  assert.equal(starts, 2);
  t.diagnostic(`Eight receipts, JSON characters per unchanged poll: full ${JSON.stringify(full).length}, compact ${JSON.stringify({ok:true,sessionId,status:'running',cursor:changed.cursor,changed:false}).length}`);
});

test('MCP and the panel share targeted receipts, accept once, poll without dispatch and resume queued work in order', async t => {
  const calls = [];
  const steered = [];
  const first = Promise.withResolvers();
  const f = fixture(t, async opts => {
    calls.push(opts);
    const id = 'turn-' + calls.length;
    opts.onSteerReady(async msg => { steered.push(msg); return id; }, id);
    if (calls.length === 1) await first.promise;
    return { threadId: 'thread-1234', text: 'done ' + id, steps: [] };
  });
  const launch = await f.call({ cwd: f.cwd, prompt: 'Fix loading', acceptanceCriteria: 'Same state after loading', waitMs: 0 });
  const sessionId = launch.sessionId;
  const panel = createExternalAgentService({ dataDir: f.dataDir });
  const expectedRunId = await until(() => {
    const s = panel.getInstructionStatus(sessionId);
    return s.canSteer && s.instructionRunId;
  });
  const current = { sessionId, expectedRunId, delivery: 'current', messageId: 'keep-format', prompt: 'Keep the format' };
  assert.equal((await f.call(current)).receipt.status, 'pending');
  assert.equal(panel.submitInstruction(current).receipt.id, 'keep-format');
  const next = { sessionId, expectedRunId, delivery: 'next', messageId: 'docs', prompt: 'Update help' };
  assert.equal(panel.submitInstruction(next).receipt.status, 'queued');
  assert.equal((await f.call({ ...next, prompt: 'Different' })).code, 'message-id-conflict');
  assert.equal((await f.call({ ...current, messageId: 'old', expectedRunId: 'old-run' })).code, 'turn-closed');
  assert.equal((await f.call({ sessionId, waitOnly: true, prompt: 'discard me' })).code, 'wait-only-with-message');
  await until(() => panel.getInstructionStatus(sessionId).receipts.find(r => r.id === 'keep-format' && r.status === 'delivered'));
  const poll = await f.call({ sessionId, waitOnly: true, waitMs: 0 });
  assert.equal(poll.receipts[0].codexTurnId, 'turn-1');
  assert.equal(poll.receipts[0].turn, 1);
  assert.equal(calls.length, 1);
  first.resolve();
  const end = await f.call({ sessionId, waitOnly: true });
  assert.equal(end.text, 'done turn-2');
  assert.deepEqual(steered, ['Keep the format']);
  assert.deepEqual(calls.map(c => c.prompt), ['Fix loading\n\nAcceptance criteria\nSame state after loading', 'Update help']);
  assert.equal(calls[1].sessionId, 'thread-1234');
  assert.equal((await f.call(next)).receipt.turn, 2);
  assert.equal((await f.call(next)).receipt.status, 'delivered');
  assert.equal((await f.call({ ...current, messageId: 'too-late' })).code, 'turn-closed');
});

test('stop, failure and lost acknowledgements never replay instructions on another turn', async t => {
  const f = fixture(t);
  const inbox = workerInstructions(f.dataDir, 'codex-test');
  assert.ok(inbox.open('first', 2));
  assert.equal(inbox.open('duplicate', 1), false);
  assert.equal(inbox.submit({ prompt: 'now', delivery: 'current', expectedRunId: 'first' }).code, 'steer-unavailable');
  inbox.enableSteer('first');
  inbox.submit({ prompt: 'now', delivery: 'current', expectedRunId: 'first', messageId: 'now' });
  inbox.submit({ prompt: 'later', messageId: 'later' });
  assert.equal(inbox.takeCurrent('first').id, 'now');
  inbox.stop('first');
  assert.equal(inbox.advance('first', true), null);
  assert.deepEqual(inbox.snapshot().receipts.map(r => r.status), ['unconfirmed', 'not-delivered']);
  assert.ok(inbox.open('another', 3));
  inbox.submit({ prompt: 'follow-up', messageId: 'after-failure' });
  assert.equal(inbox.advance('another', false), null);
  assert.equal(inbox.snapshot().receipts.at(-1).status, 'not-delivered');
});

test('writable alternatives use separate Git roots, a shared commit and pinned resume directories', async t => {
  const f = fixture(t, async opts => {
    const file = join(opts.cwd, 'result.txt');
    if (opts.prompt === 'again') assert.equal(readFileSync(file, 'utf8'), 'first');
    writeFileSync(file, opts.prompt);
    return { threadId: 'thread-worktree', text: 'done', steps: [] };
  });
  const git = (...args) => execFileSync('git', args, { cwd: f.cwd, encoding: 'utf8', windowsHide: true }).trim();
  git('init', '--quiet');
  writeFileSync(join(f.cwd, 'result.txt'), 'baseline');
  git('add', 'result.txt');
  git('-c','user.name=Fixture','-c','user.email=fixture@example.invalid','-c','commit.gpgsign=false','commit','--quiet','-m','base');
  const baseCommit = git('rev-parse','HEAD');
  writeFileSync(join(f.cwd, 'result.txt'), 'user edit');
  const shared = { cwd: f.cwd, isolation: 'worktree', prompt: 'first', permission: 'workspace-write' };
  assert.equal((await f.call(shared)).code, 'worktree-unavailable');
  assert.equal((await f.call({ ...shared, permission: 'read-only' })).code, 'worktree-write-required');
  const [a, b] = await Promise.all([f.call({ ...shared, baseCommit }), f.call({ ...shared, baseCommit, prompt: 'second' })]);
  assert.equal(a.worktree.baseCommit, baseCommit, JSON.stringify(a));
  assert.equal(b.worktree.baseCommit, baseCommit);
  assert.notEqual(a.cwd, b.cwd);
  assert.equal(readFileSync(join(a.cwd, 'result.txt'), 'utf8'), 'first');
  assert.equal(readFileSync(join(b.cwd, 'result.txt'), 'utf8'), 'second');
  assert.equal((await f.call({ sessionId: a.sessionId, prompt: 'again', cwd: f.cwd })).code, 'worktree-mismatch');
  const resumed = await f.call({ sessionId: a.sessionId, prompt: 'again', cwd: a.cwd });
  assert.equal(resumed.ok, true, JSON.stringify(resumed));
  assert.equal(resolve(resumed.worktree.root), resolve(a.cwd));
  assert.ok(resolve(a.cwd).startsWith(resolve(f.cwd + '.agy-worktrees')));
  assert.equal(readFileSync(join(f.cwd, 'result.txt'), 'utf8'), 'user edit');
});

test('old servers fall back to CLI only after a confirmed unsupported method', async t => {
  const modes = [];
  let failure = 'codex-app-server-unsupported';
  const f = fixture(t, async opts => {
    modes.push(Boolean(opts.onSteerReady));
    if (opts.onSteerReady) throw Object.assign(new Error('Rejected'), { code: failure });
    return { threadId: 'thread-legacy', text: 'CLI result', steps: [] };
  });
  assert.equal((await f.call({ cwd: f.cwd, prompt: 'First check' })).text, 'CLI result');
  assert.deepEqual(modes, [true, false]);
  failure = 'codex-turn-unconfirmed';
  const lost = await f.call({ cwd: f.cwd, prompt: 'Second check' });
  assert.equal(lost.code, 'codex-turn-unconfirmed');
  assert.deepEqual(modes, [true, false, true]);
});

test('a fresh panel and MCP recover the recorded native turn once, without redispatching the prompt', async t => {
  let launches = 0;
  const f = fixture(t, async opts => {
    launches++;
    opts.onStepUpdate({ eventType: 'turn.started', threadId: 'thread-recovery', turnId: 'turn-123',
      runtime: { model: 'actual-model', sandbox: 'read-only', cwd: opts.cwd, reasoningEffort: 'medium' } });
    opts.onStepUpdate({ eventType: 'item.started', steps: [{ toolCalls: [{ id: 'cmd', name: 'run_command',
      args: { command: 'check' }, status: 'running', ok: null, output: 'waiting' }] }] });
    throw Object.assign(new Error('connection closed'), { code: 'codex-turn-unconfirmed' });
  });
  const first = await f.call({ cwd: f.cwd, prompt: 'Check', permission: 'workspace-write' });
  assert.equal(first.status, 'unconfirmed');
  assert.equal(first.model, 'actual-model');
  assert.equal(first.sandbox, 'read-only');
  assert.equal(first.effectivePermission, 'workspace-write');
  const { sessionId } = first;
  let lookups = 0;
  const fresh = createExternalAgentService({ dataDir: f.dataDir, runCodexExecFn: () => assert.fail('Unexpected execution'),
    readCodexTurnFn: async args => {
      lookups++;
      assert.deepEqual([args.threadId, args.turnId], ['thread-recovery', 'turn-123']);
      return { id: 'turn-123', status: 'completed', finalText: 'Recovered report', commands: [
        { id: 'cmd', name: 'run_command', args: { command: 'check' }, status: 'declined', ok: false, exitCode: null, summary: 'declined' }
      ] };
    } });
  const mcp = createExternalAgentMcpServer({ dataDir: f.dataDir, service: fresh });
  const [panel, res] = await Promise.all([fresh.recoverSessionDetail({ sessionId }),
    mcp.handleToolCall({ name: 'external_worker_run', arguments: { sessionId, waitOnly: true, waitMs: 0 } })]);
  const poll = JSON.parse(res.content[0].text);
  assert.equal(launches, 1);
  assert.equal(lookups, 1);
  assert.equal(panel.session.status, 'completed');
  assert.equal(poll.status, 'completed');
  assert.equal(poll.text, 'Recovered report');
  assert.equal(poll.lastCommand.status, 'declined');
  assert.equal(poll.lastCommand.ok, false);
  assert.equal(poll.lastCommand.exitCode, null);
  assert.equal(fresh.getWorkerStatus({ sessionId }).worker.status, 'completed');
  assert.equal((await fresh.recoverSessionDetail({ sessionId })).session.turns.length, 1);
  assert.equal(lookups, 1);
});

test('old native exit-zero summaries remain unconfirmed without changing stored records or Direct-API evidence', async t => {
  const f = fixture(t, async () => ({ threadId: 'thread-old', steps: [], text: 'done' }));
  const completed = await f.call({ cwd: f.cwd, prompt: 'Check', permission: 'read-only' });
  const files = join(f.dataDir, 'external-workers');
  const sessionPath = join(files, 'sessions', completed.sessionId + '.json');
  const saved = JSON.parse(readFileSync(sessionPath, 'utf8'));
  saved.turns.at(-1).steps = [{ toolCalls: [
    { name: 'run_command', args: { command: 'check' }, ok: true, summary: 'exit 0 (0ms)' }
  ] }];
  writeFileSync(sessionPath, JSON.stringify(saved));
  const archived = f.service.getSessionDetail({ sessionId: completed.sessionId }).session;
  assert.equal(archived.lastCommand.status, 'unknown');
  assert.equal(archived.lastCommand.ok, null);
  assert.equal(archived.turns.at(-1).steps[0].toolCalls[0].exitCode, null);
  assert.equal(readFileSync(sessionPath, 'utf8'), JSON.stringify(saved));
  saved.backend = 'api';
  saved.target = 'test::model';
  writeFileSync(sessionPath, JSON.stringify(saved));
  assert.equal(f.service.getSessionDetail({ sessionId: completed.sessionId }).session.lastCommand.ok, true);
});

test('stdio RPC correlates steer acknowledgements to the active Codex turn and preserves sandbox settings', async () => {
  const sent = [];
  const events = [];
  let steer;
  const rpc = codexTurnConnection({ child: { stdin: { write: line => sent.push(JSON.parse(line)) } },
    cwd: '/project', sandbox: 'read-only', model: 'exact/model', effort: 'high', sessionId: 'thread-1', prompt: 'inspect',
    onEvent: e => events.push(e), onSteerReady: send => { steer = send; }, onFinish() {} });
  const start = rpc.start();
  rpc.receive({ id: 1, result: {} });
  await Promise.resolve();
  assert.deepEqual(sent.at(-1).params, { cwd: '/project', sandbox: 'read-only', approvalPolicy: 'never', model: 'exact/model', threadId: 'thread-1' });
  rpc.receive({ id: 2, result: { thread: { id: 'thread-1' } } });
  await Promise.resolve();
  assert.equal(sent.at(-1).method, 'turn/start');
  rpc.receive({ id: 3, result: { turn: { id: 'turn-1' } } });
  await start;
  const ack = steer('keep save format');
  assert.equal(sent.at(-1).method, 'turn/steer');
  assert.equal(sent.at(-1).params.expectedTurnId, 'turn-1');
  rpc.receive({ id: 4, result: { turnId: 'turn-1' } });
  assert.equal(await ack, 'turn-1');
  const ambiguous = steer('one more');
  rpc.receive({ id: 5, result: { turnId: 'different' } });
  await assert.rejects(ambiguous, /did not confirm/);
  rpc.receive({ method: 'turn/completed', params: { threadId: 'other', turn: { id: 'turn-1', status: 'completed' } } });
  assert.equal(events.at(-1).type, 'turn.started');
  rpc.receive({ method: 'turn/completed', params: { threadId: 'thread-1', turn: { id: 'turn-1', status: 'completed' } } });
  assert.equal(events.at(-1).type, 'turn.completed');
  rpc.close();
});
