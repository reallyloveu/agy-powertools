import { existsSync, readFileSync } from 'node:fs';
import { join } from 'node:path';
import { atomicWriteJson } from './atomic-fs.mjs';
import { isValidReasoningEffort } from './codex-bridge.mjs';
import { EXTERNAL_PERMISSIONS, normalizeConversationId, parseExternalTarget, readExternalSubagentSettings } from './external-agent.mjs';

export function taskPanel(service, dataDir) {
  const settings = () => readExternalSubagentSettings(dataDir, { codexOnly: true });
  const missing = { ok: false, code: 'session-not-found', error: '当前对话没有这个 Codex 任务。' };
  function owned(input) {
    const owner = normalizeConversationId(input.conversationId);
    if (!owner || typeof input.sessionId !== 'string' || !input.sessionId) return null;
    const row = service.getWorkerStatus({ sessionId: input.sessionId }).worker;
    return row?.sessionId === input.sessionId && row.backend === 'codex' && row.parentConversationId === owner ? row : null;
  }

  function list({ conversationId }) {
    const owner = normalizeConversationId(conversationId);
    if (!owner) return { ok: true, tasks: [] };
    const { active, recent } = service.getWorkerStatus({ conversationId: owner });
    const tasks = [...active, ...recent.slice(0, 6)]
      .filter(row => row.parentConversationId === owner && row.backend === 'codex')
      .map(row => {
        const channel = service.getInstructionStatus(row.sessionId);
        return {
          sessionId: row.sessionId, role: row.role, status: row.status, cwd: row.cwd,
          model: row.model, finishedAt: row.finishedAt, hasResult: row.status !== 'running', error: row.error || '',
          runId: channel.instructionRunId || '', canSteer: Boolean(channel.canSteer),
          receipts: (channel.receipts || []).slice(-3).map(({ prompt, status }) => ({ prompt, status }))
        };
      });
    return { ok: true, tasks };
  }

  function detail(input) {
    const row = owned(input);
    if (!row) return missing;
    const session = service.getSessionDetail({ sessionId: row.sessionId }).session;
    const turn = session?.turns.at(-1);
    const files = (session?.touchedFiles || row.touchedFiles || []).map(file => typeof file === 'string' ? file : file.path).filter(Boolean);
    return { ok: true, text: turn?.finalText || session?.error || row.error || row.summary || '', files };
  }

  function action(input) {
    if (!owned(input)) return missing;
    const { sessionId, expectedRunId, prompt, delivery, messageId } = input;
    if (!expectedRunId) return { ok: false, code: 'run-id-required', error: '请刷新任务后重试。' };
    if (input.action === 'stop') return service.abortWorker({ sessionId, expectedRunId });
    if (input.action === 'append') return service.submitInstruction({ sessionId, expectedRunId, prompt, delivery, messageId });
    return { ok: false, error: '未知操作。' };
  }

  function save(input) {
    const target = parseExternalTarget(input.externalWorkerTarget);
    const effort = input.externalCodexEffort;
    if (target.kind !== 'codex' || (effort !== '' && !isValidReasoningEffort(effort)) ||
        !EXTERNAL_PERMISSIONS.includes(input.externalPermission) || typeof input.externalSubagents !== 'boolean')
      return { ok: false, error: '请检查模型、推理强度和权限。' };
    const path = join(dataDir, 'settings.json');
    const previous = existsSync(path) ? JSON.parse(readFileSync(path, 'utf8')) : {};
    if (!previous || typeof previous !== 'object' || Array.isArray(previous)) throw Error('设置文件格式无效。');
    atomicWriteJson(path, { ...previous, enabled: true, externalSubagents: input.externalSubagents,
      externalWorkerTarget: target.canonical, externalCodexEffort: effort, externalPermission: input.externalPermission },
    { mode: 0o600, dirMode: 0o700 });
    return { ok: true, settings: settings() };
  }

  return { list, detail, action, settings, save };
}
