// Drive one Codex turn over a private stdio connection. Project the documented
// app-server events into the same stream consumed by the CLI telemetry parser.
export function codexTurnConnection({ child, cwd, sandbox, model, effort, sessionId, prompt, onEvent, onSteerReady, onFinish }) {
  let seq = 0;
  let threadId = '';
  let turnId = '';
  let turnRequested = false;
  let finished = false;
  const pending = new Map();
  const write = message => child.stdin.write(JSON.stringify(message) + '\n');
  function request(method, params) {
    return new Promise((resolve, reject) => {
      const id = ++seq;
      pending.set(id, { method, resolve, reject });
      try { write({ id, method, params }); } catch (err) { pending.delete(id); reject(err); }
    });
  }
  const input = text => [{ type: 'text', text, text_elements: [] }];
  function setTurn(id) {
    if (!id || turnId || finished) return;
    turnId = id;
    onSteerReady(async text => {
      if (finished) throw Object.assign(new Error('The turn has ended.'), { rejected: true });
      const reply = await request('turn/steer', { threadId, expectedTurnId: id, input: input(text) });
      if (reply?.turnId !== id) throw new Error('Codex did not confirm the addressed turn.');
      return id;
    }, id);
    onEvent({ type: 'turn.started', turnId });
  }
  function finish(error) {
    if (finished) return;
    finished = true;
    if (error) onEvent({ type: 'turn.failed', message: String(error.message || error),
      ...(error.rpcCode === -32601 && !turnRequested ? { code: 'codex-app-server-unsupported' } : {}) });
    onFinish();
  }
  async function start() {
    try {
      await request('initialize', { clientInfo: { name: 'agy_powertools', title: 'Agy Powertools', version: '1' } });
      write({ method: 'initialized', params: {} });
      const options = { cwd, sandbox, approvalPolicy: 'never', ...(model ? { model } : {}) };
      const thread = sessionId
        ? await request('thread/resume', { ...options, threadId: sessionId })
        : await request('thread/start', options);
      threadId = thread?.thread?.id;
      if (!threadId || (sessionId && threadId !== sessionId)) throw new Error('Codex returned an unexpected thread ID.');
      onEvent({ type: 'thread.started', thread_id: threadId });
      turnRequested = true;
      const response = await request('turn/start', { threadId, input: input(prompt), ...(effort ? { effort } : {}) });
      if (!response?.turn?.id) throw new Error('Codex did not identify the started turn.');
      setTurn(response?.turn?.id);
    } catch (err) { finish(err); }
  }
  function receive(msg) {
    if (msg.id != null && !msg.method) {
      const call = pending.get(msg.id);
      if (!call) return;
      pending.delete(msg.id);
      if (msg.error) {
        // An explicit unknown-method reply proves this server did not start the turn.
        if (call.method === 'turn/start' && msg.error.code === -32601 && !turnId) turnRequested = false;
        call.reject(Object.assign(new Error(msg.error.message), { rejected: true, rpcCode: msg.error.code }));
      }
      else {
        if (call.method === 'turn/start') setTurn(msg.result?.turn?.id);
        call.resolve(msg.result);
      }
      return;
    }
    if (msg.id != null && msg.method) {
      // Headless workers cannot grant additional permissions or answer a user prompt.
      write({ id: msg.id, error: { code: -32601, message: 'Interactive requests are unavailable in this worker.' } });
      return;
    }
    const p = msg.params || {};
    if (finished || !threadId || p.threadId !== threadId) return;
    if (msg.method === 'turn/started') return setTurn(p.turn?.id);
    if (!turnId || (p.turnId && p.turnId !== turnId)) return;
    if (msg.method === 'turn/completed' && p.turn?.id === turnId) {
      if (p.turn.status !== 'completed') return finish(new Error(p.turn.error?.message || p.turn.status));
      onEvent({ type: 'turn.completed' });
      return finish();
    }
    if (msg.method === 'thread/tokenUsage/updated' && p.tokenUsage) {
      const { total, last, modelContextWindow } = p.tokenUsage;
      return onEvent({ type: 'token_count', info: { totalTokenUsage: total, lastTokenUsage: last, modelContextWindow } });
    }
    if (!['item/started', 'item/completed'].includes(msg.method) || !p.item) return;
    const item = p.item;
    const type = item.type.replace(/[A-Z]/g, c => '_' + c.toLowerCase());
    onEvent({ type: msg.method.replace('/', '.'), item: {
      ...item, type, aggregated_output: item.aggregatedOutput,
      ...(Array.isArray(item.changes) ? { changes: item.changes.map(change => ({
        ...change, kind: change.kind?.type || change.kind
      })) } : {})
    } });
  }
  function close() {
    finished = true;
    for (const call of pending.values()) call.reject(new Error('Codex connection closed before acknowledgement.'));
    pending.clear();
  }
  return { start, receive, close };
}
