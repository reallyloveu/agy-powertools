import assert from 'node:assert/strict';
import { EventEmitter } from 'node:events';
import { execFileSync } from 'node:child_process';
import { mkdir, mkdtemp, rm, writeFile } from 'node:fs/promises';
import { createServer } from 'node:http';
import { PassThrough, Writable } from 'node:stream';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import test from 'node:test';
import { clearCodexCaches, listCodexModels, readCodexTurn, runCodexExec } from '../lib/codex-bridge.mjs';

const threadId = 'thread-fixture';
const turnId = 'turn-fixture';
function appServer(handle) {
  const requests = [];
  const signals = [];
  function spawnFn(_bin, _args, options) {
    const child = new EventEmitter();
    child.stdout = new PassThrough();
    child.stderr = new PassThrough();
    child.exitCode = null;
    function close(code = 0) {
      if (child.exitCode !== null) return;
      child.exitCode = code;
      child.stdout.end();
      child.stderr.end();
      child.emit('close', code);
    }
    child.kill = signal => { signals.push(signal); setImmediate(() => close(1)); };
    const send = msg => child.stdout.write(JSON.stringify(msg) + '\n');
    child.stdin = new Writable({
      write(chunk, _encoding, done) {
        const req = JSON.parse(chunk);
        requests.push(req);
        queueMicrotask(() => {
          const reply = result => send({ id: req.id, result });
          const notify = (method, params) => send({ method, params: { threadId, turnId, ...params } });
          if (req.method === 'initialize') reply({});
          else if (req.method === 'initialized') return;
          else if (req.method === 'thread/start') reply({ thread: { id: threadId }, model: 'project-model',
            cwd: options.cwd, sandbox: { type: 'readOnly' }, approvalPolicy: 'never', reasoningEffort: 'medium' });
          else handle({ req, reply, notify, close, send, options });
        });
        done();
      },
      final(done) { done(); setImmediate(close); }
    });
    return child;
  }
  return { spawnFn, requests, signals };
}

function run(fixture, options) {
  const home = join(tmpdir(), 'unused-agy-protocol-home');
  return runCodexExec({ binPath: 'fixture', home, codexHome: home, env: {}, cwd: tmpdir(), prompt: 'Check',
    onSteerReady() {}, spawnFn: fixture.spawnFn, timeoutMs: 3_000, idleTimeoutMs: 0, ...options });
}

test('resuming without a rollout keeps cumulative usage out of the current turn', async t => {
  const home = await mkdtemp(join(tmpdir(), 'agy-no-baseline-'));
  t.after(() => rm(home, { recursive: true, force: true }));
  const total = { inputTokens: 1100, cachedInputTokens: 200, outputTokens: 110, totalTokens: 1210 };
  const last = { inputTokens: 100, cachedInputTokens: 30, outputTokens: 10, totalTokens: 110 };
  const fixture = appServer(({req,reply,notify}) => {
    if (req.method === 'thread/resume') return reply({ thread: { id: threadId } });
    reply({ turn: { id: turnId } });
    notify('thread/tokenUsage/updated', { tokenUsage: { total, last, modelContextWindow: 20000 } });
    notify('turn/completed', { turn: { id: turnId, status: 'completed' } });
  });
  const result = await run(fixture, { home, codexHome: home, sessionId: threadId });
  assert.equal(result.usage, null);
  assert.deepEqual(result.threadUsage, total);
  assert.equal(result.codexContextWindow.newInputTokens, 70);
  assert.equal(result.speedTps, null);
});

test('commands keep their observed verdict and stream output before they finish', async () => {
  const snapshots = [];
  const fixture = appServer(({ reply, notify }) => {
    reply({ turn: { id: turnId } });
    const item = { type: 'commandExecution', id: 'long', command: 'check', status: 'inProgress' };
    notify('item/started', { item });
    notify('item/commandExecution/outputDelta', { turnId: 'another', itemId: 'long', delta: 'wrong turn' });
    notify('item/commandExecution/outputDelta', { itemId: 'long', delta: 'first result' });
    notify('item/commandExecution/outputDelta', { itemId: 'long', delta: '\nlast result' });
    notify('item/completed', { item: { ...item, status: 'completed', exitCode: 0, aggregatedOutput: '' } });
    for (const [id, status, exitCode] of [['denied','declined',null], ['missing','completed',null],
      ['failed','completed',7], ['failed-no-code','failed',null]]) {
      notify('item/completed', { item: { ...item, id, status, exitCode } });
    }
    notify('turn/plan/updated', { plan: [{ step: 'Run tests', status: 'completed' }] });
    notify('turn/diff/updated', { diff: '+changed' });
    notify('item/agentMessage/delta', { itemId: 'msg', delta: 'Partial' });
    notify('item/completed', { item: { id: 'msg', type: 'agentMessage', text: 'Final answer', phase: 'final_answer' } });
    notify('model/rerouted', { fromModel: 'project-model', toModel: 'actual-model' });
    notify('turn/completed', { turn: { id: turnId, status: 'completed' } });
  });
  const result = await run(fixture, { onStepUpdate: snap => snapshots.push(snap) });
  const live = snapshots.find(s => s.eventType === 'command.output');
  assert.equal(live.steps[0].toolCalls[0].status, 'running');
  assert.equal(live.steps[0].toolCalls[0].output, 'first result');
  const calls = result.steps.flatMap(s => s.toolCalls);
  assert.deepEqual(calls.map(c => [c.status, c.ok, c.exitCode]), [
    ['passed',true,0], ['declined',false,null], ['unknown',null,null], ['failed',false,7], ['failed',false,null]
  ]);
  assert.equal(calls[0].output, 'first result\nlast result');
  assert.ok(calls.slice(1).every(c => !c.summary.includes('exit 0')));
  assert.deepEqual(result.plan, [{ step: 'Run tests', status: 'completed' }]);
  assert.equal(result.diff, '+changed');
  assert.equal(result.runtime.model, 'actual-model');
  assert.equal(result.runtime.sandbox, 'read-only');
  assert.equal(result.turnId, turnId);
  assert.deepEqual(result.steps.map(s => s.text).filter(Boolean), ['Final answer']);
});

test('stop waits for the addressed terminal event and reports a lost acknowledgement as unconfirmed', async () => {
  for (const outcome of ['interrupted', 'disconnected', 'completed']) {
    const controller = new AbortController();
    const fixture = appServer(({ req, reply, notify, close }) => {
      if (req.method === 'turn/start') return reply({ turn: { id: turnId } });
      assert.equal(req.method, 'turn/interrupt');
      assert.deepEqual(req.params, { threadId, turnId });
      reply({});
      if (outcome === 'disconnected') return close(1);
      notify('turn/completed', { turn: { id: 'other', status: 'completed' } });
      notify('turn/completed', { turn: { id: turnId, status: outcome } });
    });
    const task = run(fixture, { signal: controller.signal, onSteerReady: () => controller.abort('Stop') });
    if (outcome === 'completed') assert.equal((await task).ok, true);
    else await assert.rejects(task, { code: outcome === 'interrupted' ? 'ABORT_ERR' : 'codex-turn-unconfirmed' });
    assert.deepEqual(fixture.signals, []);
    assert.equal(fixture.requests.filter(req => req.method === 'turn/start').length, 1);
    assert.equal(fixture.requests.filter(req => req.method === 'turn/interrupt').length, 1);
  }
});

test('catalog handshake, pagination and effective configuration are scoped to the project', async () => {
  clearCodexCaches();
  const fixture = appServer(({ req, reply, options }) => {
    if (req.method === 'model/list') {
      const second = Boolean(req.params.cursor);
      return reply({ data: [{ model: second ? 'page-two' : 'page-one' }], nextCursor: second ? null : 'next' });
    }
    assert.equal(req.method, 'config/read');
    assert.equal(req.params.cwd, options.cwd);
    reply({ config: { model: options.cwd.endsWith('A') ? 'project-A' : 'project-B' } });
  });
  const opts = { env: {}, home: tmpdir(), spawnFn: fixture.spawnFn, existsFn: () => false,
    detectFn: async () => ({ available: true, path: 'fixture' }) };
  for (const label of ['A','B','A']) {
    const data = await listCodexModels({ ...opts, cwd: join(tmpdir(), label) });
    assert.equal(data.defaultModel, 'project-' + label);
    assert.deepEqual(data.models.map(x => x.model), ['page-one', 'page-two']);
  }
  assert.equal(fixture.requests.filter(r => r.method === 'initialized').length, 2);
  assert.equal(fixture.requests.filter(r => r.method === 'config/read').length, 2);
});

test('recovery reads the exact turn across history pages and supports older servers without starting work', async () => {
  for (const legacy of [false, true]) {
    const turn = { id: turnId, status: 'completed', items: [
      { type: 'agentMessage', text: 'Recovered' },
      { type: 'commandExecution', id: 'c1', command: 'check', status: 'declined', exitCode: null }
    ] };
    const fixture = appServer(({ req, reply, send }) => {
      assert.equal(req.params.threadId, threadId);
      if (req.method === 'thread/read') return reply({ thread: { id: threadId, turns: [turn] } });
      assert.equal(req.method, 'thread/turns/list');
      if (legacy) return send({ id: req.id, error: { code: -32601, message: 'Unsupported' } });
      if (req.params.cursor) return reply({ data: [turn], nextCursor: null });
      reply({ data: [{ id: 'another', status: 'failed' }], nextCursor: 'older' });
    });
    const result = await readCodexTurn({ binPath: 'fixture', spawnFn: fixture.spawnFn, env: {}, threadId, turnId });
    assert.equal(result.status, 'completed');
    assert.equal(result.finalText, 'Recovered');
    assert.equal(result.commands[0].status, 'declined');
    assert.deepEqual(fixture.requests.map(r => r.method),
      ['initialize','initialized','thread/turns/list',legacy ? 'thread/read' : 'thread/turns/list']);
  }
});

// Opt in with the absolute path to the Codex binary whose protocol is being checked.
test('installed Codex reads project config and persists the interrupted turn', {
  skip: !process.env.AGY_TEST_CODEX_BIN, timeout: 25_000
}, async t => {
  const binPath = process.env.AGY_TEST_CODEX_BIN;
  const root = await mkdtemp(join(tmpdir(), 'agy-codex-contract-'));
  t.after(() => rm(root, { recursive: true, force: true, maxRetries: 8, retryDelay: 150 }));
  const home = join(root, 'home');
  const codexHome = join(home, '.codex');
  const cwd = join(root, 'project');
  await mkdir(codexHome, { recursive: true });
  await mkdir(join(cwd, '.codex'), { recursive: true });
  const env = {};
  for (const key of ['PATH','SystemRoot','windir','COMSPEC','PATHEXT','SystemDrive','TMP','TEMP','TMPDIR']) {
    if (process.env[key]) env[key] = process.env[key];
  }
  Object.assign(env, { HOME: home, USERPROFILE: home, APPDATA: home, LOCALAPPDATA: home, CODEX_HOME: codexHome });
  execFileSync('git', ['init', '--quiet', cwd], { cwd: root, env, windowsHide: true });

  const controller = new AbortController();
  let modelRequests = 0;
  const server = createServer((req, res) => {
    req.resume();
    if (!req.url.endsWith('/responses')) { res.writeHead(404).end(); return; }
    modelRequests++;
    res.writeHead(200, { 'Content-Type': 'text/event-stream' });
    res.flushHeaders();
    controller.abort('Stop the fixture turn');
  });
  await new Promise(resolve => server.listen(0, '127.0.0.1', resolve));
  t.after(() => { server.closeAllConnections(); server.close(); });
  await writeFile(join(codexHome, 'config.toml'), [
    'model = "global-fixture"', 'model_provider = "fixture"', '[model_providers.fixture]', 'name = "Local fixture"',
    'base_url = "http://127.0.0.1:' + server.address().port + '/v1"', 'wire_api = "responses"',
    'request_max_retries = 0', 'stream_max_retries = 0',
    '[projects.' + JSON.stringify(cwd) + ']', 'trust_level = "trusted"'
  ].join('\n'));
  await writeFile(join(cwd, '.codex', 'config.toml'), 'model = "project-fixture"\n');
  const opts = { cwd, home, env, binPath };
  const detectFn = async () => ({ available: true, path: binPath });
  assert.equal((await listCodexModels({ ...opts, detectFn })).defaultModel, 'project-fixture');
  assert.equal((await listCodexModels({ ...opts, cwd: root, detectFn })).defaultModel, 'global-fixture');

  let observed;
  await assert.rejects(runCodexExec({ ...opts, prompt: 'Wait for cancellation', signal: controller.signal,
    timeoutMs: 12_000, onSteerReady() {}, onStepUpdate: snap => { if (snap.turnId) observed = snap; }
  }), { code: 'ABORT_ERR' });
  assert.equal(observed.runtime.model, 'project-fixture');
  assert.equal(observed.runtime.sandbox, 'read-only');
  const stored = await readCodexTurn({ ...opts, threadId: observed.threadId, turnId: observed.turnId });
  assert.equal(stored.status, 'interrupted');
  assert.equal(modelRequests, 1);
});
