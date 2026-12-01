const find = id => document.getElementById(id);
const cards = new Map();
const bridge = window.sidecar;
const owner = bridge?.conversationId || '';
const states = { running: '运行中', completed: '已完成', failed: '失败', aborted: '已停止',
  stale: '连接已中断', unconfirmed: '结果待确认', timeout: '超时', pending: '等待接收',
  queued: '已排队', sending: '发送中', delivered: '已送达', acknowledged: '已确认', 'not-delivered': '未送达' };
const label = value => states[value] || value || '';
async function api(path, input = {}) {
  const response = await bridge.fetch(path, { method: 'POST', body: JSON.stringify(input) });
  if (!response.ok) throw Error('侧栏连接失败，请刷新重试。');
  const result = await response.json();
  if (!result.ok) throw Error(result.error || '操作失败。');
  return result;
}
function write(el, text) { if (el.textContent !== text) el.textContent = text; }

function card(id) {
  const el = find('task').content.firstElementChild.cloneNode(true);
  const form = el.querySelector('form'), draft = el.querySelector('textarea'), delivery = el.querySelector('select');
  const feedback = el.querySelector('.feedback'), stop = el.querySelector('.stop');
  const result = el.querySelector('.result');
  const state = { el, form, delivery, result, runId: '', pendingStop: '', key: '', messageId: '', busy: false };
  result.ontoggle = async () => {
    if (!result.open) return;
    try {
      const data = await api('/tasks/detail', { conversationId: owner, sessionId: id });
      write(el.querySelector('.summary'), data.text || '没有记录到结果文本。');
      write(el.querySelector('.files'), data.files.length ? '改动文件\n' + data.files.join('\n') : '');
    } catch (error) { write(el.querySelector('.summary'), error.message); }
  };
  async function act(action) {
    const prompt = draft.value.trim();
    if (state.busy || !state.runId || (action === 'append' && !prompt)) return;
    const runId = state.runId;
    const key = JSON.stringify([runId, delivery.value, prompt]);
    if (key !== state.key) { state.key = key; state.messageId = crypto.randomUUID(); }
    state.busy = true;
    try {
      const result = await api('/tasks/action', { conversationId: owner, sessionId: id, expectedRunId: runId,
        action, prompt, delivery: delivery.value, messageId: state.messageId });
      if (action === 'stop') {
        state.pendingStop = runId;
        write(feedback, '已请求停止，等待 Codex 确认。');
      } else {
        write(feedback, label(result.receipt?.status));
        if (draft.value.trim() === prompt) draft.value = '';
        state.key = '';
      }
    } catch (error) { write(feedback, error.message); }
    finally { state.busy = false; refresh(); }
  }
  form.onsubmit = event => { event.preventDefault(); act('append'); };
  stop.onclick = () => act('stop');
  cards.set(id, state);
  return state;
}

function render(rows) {
  const container = find('tasks');
  const ids = new Set(rows.map(row => row.sessionId));
  for (const [id, node] of cards) if (!ids.has(id)) { node.el.remove(); cards.delete(id); }
  rows.forEach((row, index) => {
    const state = cards.get(row.sessionId) || card(row.sessionId);
    const { el, form, delivery } = state;
    if (el !== container.children[index]) container.insertBefore(el, container.children[index] || null);
    write(el.querySelector('h2'), row.role && row.role !== 'External Worker' ? row.role : 'Codex');
    write(el.querySelector('.meta'), [label(row.status), row.model, row.cwd].filter(Boolean).join('  /  '));
    write(el.querySelector('.error'), row.error);
    state.result.hidden = !row.hasResult;
    if (state.finishedAt !== row.finishedAt) state.result.open = false;
    state.finishedAt = row.finishedAt;
    write(el.querySelector('.receipts'), row.receipts.map(r => label(r.status) + '　' + r.prompt).join('\n'));
    const changedRun = state.runId !== row.runId;
    if (changedRun) write(el.querySelector('.feedback'), '');
    state.runId = row.runId;
    form.hidden = !row.runId || state.pendingStop === row.runId;
    delivery.options[0].disabled = !row.canSteer;
    if (!row.canSteer) delivery.value = 'next';
    else if (changedRun) delivery.value = 'current';
  });
}

let timer, loading = false;
async function refresh() {
  clearTimeout(timer);
  if (loading || document.hidden) return;
  if (!owner) { write(find('status'), '从反重力的项目对话中打开此侧栏。'); return; }
  loading = true;
  let delay = 15000;
  try {
    const { tasks } = await api('/tasks/list', { conversationId: owner });
    render(tasks);
    write(find('status'), tasks.length ? '' : '当前对话还没有 Codex 任务。可在聊天中说“让 Codex 检查当前项目”。');
    if (tasks.some(task => task.status === 'running')) delay = 2500;
  } catch (error) { write(find('status'), error.message); }
  finally { loading = false; if (!document.hidden) timer = setTimeout(refresh, delay); }
}
for (const effort of ['none','minimal','low','medium','high','xhigh','max','ultra']) find('effort').add(new Option(effort, effort));
find('settings').ontoggle = async event => {
  if (!event.target.open) return;
  find('save').disabled = true;
  try {
    const { settings } = await api('/settings/read');
    find('enabled').checked = settings.enabled && settings.externalSubagents;
    find('model').value = settings.externalWorkerTarget === 'codex::default' ? '' : settings.externalWorkerTarget.slice(7);
    find('effort').value = settings.externalCodexEffort;
    find('permission').value = settings.externalPermission;
    find('save').disabled = false;
    write(find('settings-message'), '');
  } catch (error) { write(find('settings-message'), error.message); }
};
find('preferences').onsubmit = async event => {
  event.preventDefault();
  find('save').disabled = true;
  try {
    await api('/settings/save', { externalSubagents: find('enabled').checked,
      externalWorkerTarget: 'codex::' + (find('model').value.trim() || 'default'),
      externalPermission: find('permission').value, externalCodexEffort: find('effort').value });
    write(find('settings-message'), '已保存。');
  } catch (error) { write(find('settings-message'), error.message); }
  finally { find('save').disabled = false; }
};
find('refresh').onclick = refresh;
document.addEventListener('visibilitychange', () => document.hidden ? clearTimeout(timer) : refresh());
refresh();
