import { randomBytes } from 'node:crypto';
import { readFileSync, realpathSync } from 'node:fs';
import { homedir } from 'node:os';
import { dirname, isAbsolute, join, resolve } from 'node:path';
import { fileURLToPath } from 'node:url';
import { workerLaunches } from '../lib/worker-launches.mjs';
import { workerProgress } from '../lib/worker-progress.mjs';
import {
  createExternalAgentService,
  DEFAULT_WORKER_TIMEOUT_MS,
  MAX_WORKER_TIMEOUT_MS,
  normalizeConversationId,
  parseExternalTarget,
  resolveImplicitWorkspacePath,
  resolveParentConversationId
} from '../lib/external-agent.mjs';

const __dirname = dirname(fileURLToPath(import.meta.url));
const PLUGIN_ROOT = join(__dirname, '..');

export const DEFAULT_WAIT_MS = 120_000;
export const MIN_WAIT_MS = 50;
export const MAX_WAIT_MS = 150_000;
export const MAX_FINISHED_BACKGROUND_JOBS = 64;

const STILL_RUNNING_MESSAGE = 'Worker is still running in the background. Call external_worker_run({ sessionId, waitOnly: true }) to continue waiting without restarting.';
const LIST_WORKERS_WAIT_HINT = 'Active workers continue running in the background across MCP calls. Call external_worker_run({ sessionId, waitOnly: true }) to continue waiting for any active worker without restarting it.';

function readPluginVersion() {
  try {
    const pkg = JSON.parse(readFileSync(join(PLUGIN_ROOT, 'package.json'), 'utf8'));
    if (typeof pkg?.version === 'string' && pkg.version.trim()) return pkg.version.trim();
  } catch {}
  return '2.18.0';
}

function resolveDataDir() {
  const fromEnv = (process.env.PLUGIN_DATA || process.env.AGY_POWERTOOLS_DATA_DIR || '').trim();
  if (fromEnv) return fromEnv;
  return join(homedir(), '.gemini', 'antigravity', 'plugin_data', 'agy-powertools');
}

function normalizeWaitMs(raw, asyncRequested) {
  const num = typeof raw === 'string' && raw.trim() ? Number(raw) : raw;
  if (Number.isFinite(num) && num > 0) {
    return Math.min(MAX_WAIT_MS, Math.max(MIN_WAIT_MS, Math.floor(num)));
  }
  return num === 0 || asyncRequested ? 0 : DEFAULT_WAIT_MS;
}

function normalizeWorkerTimeoutMs(raw) {
  if (raw === undefined || raw === null || raw === '') return DEFAULT_WORKER_TIMEOUT_MS;
  const num = Number(raw);
  if (!Number.isFinite(num) || num <= 0) return DEFAULT_WORKER_TIMEOUT_MS;
  return Math.min(MAX_WORKER_TIMEOUT_MS, Math.max(50, Math.floor(num)));
}

function fallbackAllocateSessionId(target = '') {
  const prefix = typeof target === 'string' && target.trim().startsWith('codex::') ? 'codex' : 'ext';
  return `${prefix}_${randomBytes(8).toString('hex')}`;
}

export const SERVER_INFO = {
  name: 'agy-powertools_external',
  version: readPluginVersion()
};

export const TOOLS = [
  {
    name: 'external_list_workers',
    description: 'Inspect local Codex availability, exact model names, default model, permission ceiling, and active or recent tasks.',
    inputSchema: {
      type: 'object',
      properties: {
        forceCodexCatalog: {
          type: 'boolean',
          description: 'Refresh the cached local Codex model catalog.'
        },
        conversationId: {
          type: 'string',
          description: 'Optional Antigravity conversation ID to filter activeWorkers and recentWorkers to a single session.'
        }
      },
      additionalProperties: false
    }
  },
  {
    name: 'external_ask',
    description: 'Ask local Codex a read-only question in the specified project.',
    inputSchema: {
      type: 'object',
      properties: {
        target: {
          type: 'string',
          description: 'codex::default or codex::<exact model name>. Omit for the configured default.'
        },
        prompt: {
          type: 'string',
          description: 'Question or prompt to send.'
        },
        cwd: {
          type: 'string',
          description: 'Absolute project directory for Native Codex. If omitted, the current conversation must identify one workspace.'
        },
        systemPrompt: {
          type: 'string',
          description: 'Optional system instruction.'
        },
        reasoningEffort: {
          type: 'string',
          description: 'Optional reasoning effort override for Native Codex targets (must match a supported effort for the selected Codex model, e.g. none, minimal, low, medium, high, xhigh, max, ultra).'
        },
        timeoutMs: {
          type: 'integer',
          description: 'Optional request timeout in milliseconds.'
        }
      },
      required: ['prompt'],
      additionalProperties: false
    }
  },
  {
    name: 'external_worker_run',
    description: 'Run local Codex in the project. Launch with cwd, prompt and a unique requestId. Wait with sessionId, waitOnly and afterCursor. Use delivery to steer or queue an instruction. The configured permission ceiling applies.',
    inputSchema: {
      type: 'object',
      properties: {
        target: {
          type: 'string',
          description: 'codex::default or codex::<exact model name>. Omit for the configured default.'
        },
        prompt: {
          type: 'string',
          description: 'Clear task prompt or follow-up instructions for the external subagent. Required unless waitOnly is true with an existing sessionId.'
        },
        sessionId: {
          type: 'string',
          description: 'Optional sessionId returned by a previous external_worker_run call. Pass with waitOnly: true to continue waiting for a running background worker, or with prompt after completion to continue that session with full conversation history.'
        },
        delivery: { type: 'string', enum: ['current', 'next'], description: 'Address a running session. current requires canSteer and expectedRunId. next queues one follow-up after a successful turn.' },
        requestId: { type: 'string', pattern: '^[A-Za-z0-9_-]{1,128}$', description: 'Unique initial launch ID. Reuse for transport retries with the same task and workspace. A new intentional run gets a new ID.' },
        afterCursor: { type: 'string', description: 'On waitOnly, pass the last compact cursor for changed fields and new or updated receipts.' },
        view: { type: 'string', enum: ['compact','full'], description: 'Compact progress is automatic with requestId or afterCursor. Full includes detailed diagnostics.' },
        expectedRunId: { type: 'string', description: 'Use instructionRunId from the most recent status to address that exact turn.' },
        messageId: { type: 'string', description: 'Stable ID for retrying the same instruction without sending it twice.' },
        acceptanceCriteria: { type: 'string', description: 'A reproducible check, expected result and any constraints for the task.' },
        isolation: { type: 'string', enum: ['worktree'], description: 'Start a writable alternative in a separate local Git worktree. The result includes its cwd and baseCommit.' },
        baseCommit: { type: 'string', description: 'Full Git commit SHA shared by alternatives. Without it, isolation requires a clean source checkout.' },
        role: {
          type: 'string',
          description: 'Short name for this task in the Codex panel.'
        },
        cwd: {
          type: 'string',
          description: 'Always pass the absolute project workspace directory for launches and follow-ups. Omit for waitOnly status and result checks.'
        },
        permission: {
          type: 'string',
          enum: ['read-only', 'workspace-write', 'workspace-exec'],
          description: 'Requested permission tier (cannot exceed user settings ceiling).'
        },
        reasoningEffort: {
          type: 'string',
          description: 'Optional reasoning effort override for Native Codex targets (e.g. none, minimal, low, medium, high, xhigh, max, ultra).'
        },
        timeoutMs: {
          type: 'integer',
          description: 'Optional total background worker execution timeout in milliseconds (default 1800000 = 30 min, clamped up to 3600000 = 60 min). Decoupled from per-call waitMs.'
        },
        waitMs: {
          type: 'integer',
          description: 'Per-call wait in milliseconds (default 120000, positive values clamped to 50..150000). Set 0 to launch or check status immediately, yielding { status: "running", stillRunning: true, sessionId } if the worker is active.'
        },
        async: {
          type: 'boolean',
          description: 'When true, use waitMs: 0 unless a positive waitMs is explicitly supplied.'
        },
        waitOnly: {
          type: 'boolean',
          description: 'When true with sessionId, attach to an already-running background worker (or retrieve its completed result) without starting a new turn or requiring prompt.'
        },
        parentConversationId: {
          type: 'string',
          description: 'Optional owning Antigravity conversation ID for session-scoped display; auto-detected when omitted.'
        }
      },
      additionalProperties: false
    }
  }
];

function sleepWithAbort(ms, signal) {
  return new Promise(resolvePromise => {
    if (signal?.aborted) {
      resolvePromise('cancelled');
      return;
    }
    let settled = false;
    let timer = null;
    const finish = reason => {
      if (settled) return;
      settled = true;
      if (timer) clearTimeout(timer);
      if (signal && onAbort) signal.removeEventListener('abort', onAbort);
      resolvePromise(reason);
    };
    const onAbort = () => finish('cancelled');
    if (signal) signal.addEventListener('abort', onAbort, { once: true });
    timer = setTimeout(() => finish('elapsed'), ms);
  });
}

function buildStillRunningPayload(sessionId, worker = null, job = null) {
  const nowTs = Date.now();
  const startedAt = Number(worker?.startedAt) || Number(job?.startedAt) || nowTs;
  const elapsedMs = Math.max(0, nowTs - startedAt);
  const durationMs = Math.max(Number(worker?.durationMs) || 0, elapsedMs);
  const target = worker?.target || job?.target || '';
  const backend = worker?.backend
    || (String(target).startsWith('codex::') || String(sessionId).startsWith('codex_') ? 'codex' : 'api');

  const parentConversationId = normalizeConversationId(worker?.parentConversationId || job?.parentConversationId || '');

  return {
    ok: true,
    status: 'running',
    stillRunning: true,
    sessionId,
    ...(worker?.runId ? { runId: worker.runId } : {}),
    ...(parentConversationId ? { parentConversationId } : {}),
    role: worker?.role || job?.role || 'External Worker',
    backend,
    ...(target ? { target } : {}),
    ...(worker?.sandbox ? { sandbox: worker.sandbox } : {}),
    ...(worker?.runtime ? { runtime: worker.runtime } : {}),
    ...(worker?.cwd ? { cwd: worker.cwd } : {}),
    ...(worker?.worktree ? { worktree: worker.worktree } : {}),
    ...(worker?.lastCommand ? { lastCommand: worker.lastCommand } : {}),
    ...(worker?.providerName ? { providerName: worker.providerName } : {}),
    model: worker?.model || '',
    phase: worker?.phase || 'running',
    step: Number(worker?.step) || 0,
    ...(Number.isFinite(worker?.maxSteps) && worker.maxSteps > 0 ? { maxSteps: worker.maxSteps } : {}),
    durationMs,
    ...(worker?.contextWindow ? { contextWindow: worker.contextWindow } : {}),
    ...(worker?.usage ? { usage: worker.usage } : {}),
    ...(Object.hasOwn(worker || {}, 'turnUsage') ? { turnUsage: worker.turnUsage, sessionUsage: worker.sessionUsage } : {}),
    ...(worker?.speedTps !== undefined && worker?.speedTps !== null ? { speedTps: worker.speedTps } : {}),
    touchedFiles: Array.isArray(worker?.touchedFiles) ? worker.touchedFiles : [],
    ...(Number.isFinite(worker?.totalAdded) ? { totalAdded: worker.totalAdded } : {}),
    ...(Number.isFinite(worker?.totalRemoved) ? { totalRemoved: worker.totalRemoved } : {}),
    ...(worker?.codexThreadId ? { codexThreadId: worker.codexThreadId } : {}),
    ...(worker?.reasoningEffort ? { reasoningEffort: worker.reasoningEffort } : {}),
    resumeCommand: worker?.resumeCommand || '',
    message: STILL_RUNNING_MESSAGE
  };
}

function normalizeDiskSessionResult(sessionId, session = null, worker = null) {
  const turns = Array.isArray(session?.turns) ? session.turns : [];
  const lastTurn = turns.length > 0 ? turns[turns.length - 1] : null;
  const status = worker?.status === 'stale' && session?.status === 'running' ? 'stale' : session?.status || worker?.status || 'completed';
  const ok = status === 'completed';
  const backend = session?.backend
    || worker?.backend
    || (String(session?.target || worker?.target || '').startsWith('codex::') || String(sessionId).startsWith('codex_') ? 'codex' : 'api');
  const finalText = (typeof lastTurn?.finalText === 'string' && lastTurn.finalText)
    ? lastTurn.finalText
    : (typeof worker?.summary === 'string' ? worker.summary : '');
  const errorMsg = (typeof session?.error === 'string' && session.error)
    || (typeof lastTurn?.error === 'string' && lastTurn.error)
    || (typeof worker?.error === 'string' && worker.error)
    || (!ok ? `Worker ended with status: ${status}` : '');
  const code = !ok
    ? (status === 'aborted'
      ? 'ABORT_ERR'
      : (status === 'timeout'
        ? 'TIMEOUT'
        : (status === 'stale' ? 'worker-stale' : (lastTurn?.errorCode || worker?.errorCode || 'worker-failed'))))
    : undefined;
  const touchedFiles = Array.isArray(session?.touchedFiles)
    ? session.touchedFiles
    : (Array.isArray(worker?.touchedFiles) ? worker.touchedFiles : []);
  const totalAdded = Number.isFinite(session?.totalAdded)
    ? session.totalAdded
    : (Number.isFinite(worker?.totalAdded) ? worker.totalAdded : 0);
  const totalRemoved = Number.isFinite(session?.totalRemoved)
    ? session.totalRemoved
    : (Number.isFinite(worker?.totalRemoved) ? worker.totalRemoved : 0);
  const usage = session?.usage || worker?.usage || {
    inputTokens: 0,
    outputTokens: 0,
    cachedInputTokens: 0,
    totalTokens: 0
  };
  const contextWindow = session?.contextWindow || worker?.contextWindow || null;
  const speedTps = session?.speedTps ?? worker?.speedTps ?? null;
  const steps = Number(session?.step ?? lastTurn?.steps?.length ?? worker?.step ?? 0) || 0;
  const durationMs = Number(lastTurn?.durationMs ?? session?.durationMs ?? worker?.durationMs ?? 0) || 0;

  const parentConversationId = normalizeConversationId(session?.parentConversationId || worker?.parentConversationId || '');

  return {
    ok,
    backend,
    sessionId: session?.sessionId || worker?.sessionId || sessionId,
    ...(worker?.runId ? { runId: worker.runId } : {}),
    ...(parentConversationId ? { parentConversationId } : {}),
    ...(backend === 'codex' ? {
      codexSource: session?.codexSource || worker?.codexSource || '',
      codexThreadId: session?.codexThreadId || worker?.codexThreadId || '',
      reasoningEffort: session?.reasoningEffort || worker?.reasoningEffort || '',
      resumeCommand: session?.resumeCommand || worker?.resumeCommand || ''
    } : {}),
    target: session?.target || worker?.target || '',
    providerName: session?.providerName || worker?.providerName || '',
    model: session?.model || worker?.model || '',
    permission: session?.permission || worker?.permission || 'read-only',
    ...(session?.sandbox || worker?.sandbox ? { sandbox: session?.sandbox || worker.sandbox } : {}),
    ...(session?.runtime || worker?.runtime ? { runtime: session?.runtime || worker.runtime } : {}),
    ...(lastTurn?.workspaceChanges ? { workspaceChanges: lastTurn.workspaceChanges } : {}),
    role: session?.role || worker?.role || 'External Worker',
    cwd: session?.cwd || worker?.cwd || '',
    ...(session?.worktree || worker?.worktree ? { worktree: session?.worktree || worker.worktree } : {}),
    ...(session?.lastCommand || worker?.lastCommand ? { lastCommand: session?.lastCommand || worker.lastCommand } : {}),
    text: finalText,
    finalText,
    touchedFiles,
    totalAdded,
    totalRemoved,
    usage,
    turnUsage: lastTurn && Object.hasOwn(lastTurn, 'usage') ? lastTurn.usage : worker?.turnUsage ?? null,
    sessionUsage: session && Object.hasOwn(session, 'usage') ? session.usage : worker?.sessionUsage ?? worker?.usage ?? null,
    ...(contextWindow ? { contextWindow } : {}),
    speedTps,
    steps,
    durationMs,
    status,
    ...(!ok ? { code, error: errorMsg } : {})
  };
}

async function raceJobWithWait(job, { waitMs, signal, onProgress }) {
  if (job.done) {
    return { settled: true, result: job.result };
  }

  if (typeof onProgress === 'function') {
    job.progressListeners.add(onProgress);
  }

  let timer = null;
  let onAbort = null;
  try {
    return await new Promise(resolvePromise => {
      let finished = false;
      const done = val => {
        if (finished) return;
        finished = true;
        resolvePromise(val);
      };

      if (signal?.aborted) {
        done({ settled: false, reason: 'cancelled' });
        return;
      }

      job.promise.then(
        res => done({ settled: true, result: res }),
        err => done({
          settled: true,
          result: {
            ok: false,
            sessionId: job.sessionId,
            status: 'failed',
            code: err?.code || 'worker-exception',
            error: err?.message || String(err)
          }
        })
      );

      onAbort = () => done({ settled: false, reason: 'cancelled' });
      if (signal) signal.addEventListener('abort', onAbort, { once: true });

      timer = setTimeout(() => done({ settled: false, reason: 'wait-elapsed' }), waitMs);
    });
  } finally {
    if (timer) clearTimeout(timer);
    if (signal && onAbort) signal.removeEventListener('abort', onAbort);
    if (typeof onProgress === 'function') {
      job.progressListeners.delete(onProgress);
    }
  }
}

export function createExternalAgentMcpServer({
  service: injectedService,
  dataDir = resolveDataDir(),
  writeMessage: writeMessageFn,
  maxFinishedJobs = MAX_FINISHED_BACKGROUND_JOBS
} = {}) {
  const service = injectedService || createExternalAgentService({ dataDir, codexOnly: true });
  const backgroundJobs = new Map();
  const launches = workerLaunches(dataDir);
  const compactProgress = workerProgress();
  const inFlightRequests = new Map();
  const rootReplies = new Map();
  let supportsRoots = false;

  async function projectRoot() {
    const id = 'roots-' + randomBytes(8).toString('hex');
    const roots = await new Promise(resolveReply => {
      const finish = value => {
        clearTimeout(timer);
        rootReplies.delete(id);
        resolveReply(value);
      };
      const timer = setTimeout(() => finish([]), 2000);
      rootReplies.set(id, finish);
      writeMessage({ jsonrpc: '2.0', id, method: 'roots/list' });
    });
    if (Array.isArray(roots) && roots.length === 1 && typeof roots[0]?.uri === 'string') {
      try {
        const uri = new URL(roots[0].uri);
        if (uri.hostname && uri.hostname !== 'localhost') throw Error('Expected a local file URI');
        const path = resolveImplicitWorkspacePath(fileURLToPath(uri));
        if (path) return path;
      } catch {}
    }
    throw Object.assign(new Error('Pass the absolute project cwd; the client did not identify one local workspace.'), { code: 'cwd-required' });
  }

  const writeMessage = typeof writeMessageFn === 'function'
    ? writeMessageFn
    : (msg => {
        try {
          process.stdout.write(JSON.stringify(msg) + '\n');
        } catch {}
      });

  function sendResult(id, result) {
    writeMessage({ jsonrpc: '2.0', id, result });
  }

  function sendError(id, code, message, data) {
    const err = { code, message };
    if (data !== undefined) err.data = data;
    writeMessage({ jsonrpc: '2.0', id, error: err });
  }

  function sendProgressNotification(progressToken, progress, total, message) {
    if (progressToken === undefined || progressToken === null) return;
    const params = {
      progressToken,
      progress,
      ...(Number.isFinite(total) && total > 0 ? { total } : {}),
      ...(message ? { message: String(message).slice(0, 240) } : {})
    };
    writeMessage({
      jsonrpc: '2.0',
      method: 'notifications/progress',
      params
    });
  }

  function pruneBackgroundJobs() {
    const cap = Math.max(1, Number(maxFinishedJobs) || MAX_FINISHED_BACKGROUND_JOBS);
    let finishedCount = 0;
    for (const job of backgroundJobs.values()) {
      if (job.done) finishedCount += 1;
    }
    if (finishedCount <= cap) return;
    for (const [sid, job] of backgroundJobs.entries()) {
      if (finishedCount <= cap) break;
      if (!job.done) continue;
      backgroundJobs.delete(sid);
      finishedCount -= 1;
    }
  }

  function readLiveWorker(sessionId) {
    if (typeof service.getWorkerStatus !== 'function') return null;
    try {
      const res = service.getWorkerStatus({ sessionId });
      return res?.found ? res.worker : null;
    } catch {
      return null;
    }
  }

  async function readDiskDetail(sessionId) {
    if (typeof service.getSessionDetail !== 'function') return null;
    try {
      const res = service.recoverSessionDetail ? await service.recoverSessionDetail({ sessionId }) : service.getSessionDetail({ sessionId });
      return res?.ok ? res.session : null;
    } catch {
      return null;
    }
  }

  async function waitOnBackgroundJob(job, { waitMs, signal, onProgress }) {
    if (waitMs === 0) {
      // Let an already-settled worker record its result without waiting on a timer.
      await Promise.resolve();
    } else {
      const outcome = await raceJobWithWait(job, { waitMs, signal, onProgress });
      if (outcome.settled) {
        pruneBackgroundJobs();
        return outcome.result;
      }
    }
    if (job.done) {
      pruneBackgroundJobs();
      return job.result;
    }
    job.yielded = true;
    const liveWorker = readLiveWorker(job.sessionId);
    return buildStillRunningPayload(job.sessionId, liveWorker, job);
  }

  async function waitOnExternalDiskWorker(sessionId, initialWorker, { waitMs, signal, onProgress }) {
    const deadline = Date.now() + waitMs;
    const pollIntervalMs = Math.min(250, Math.max(20, Math.floor(waitMs / 4)));
    let latestWorker = initialWorker;
    let lastEmitKey = `${latestWorker?.updatedAt || 0}:${latestWorker?.phase || ''}:${latestWorker?.step || 0}`;

    while (Date.now() < deadline && !signal?.aborted) {
      const remaining = deadline - Date.now();
      if (remaining <= 0) break;
      const reason = await sleepWithAbort(Math.min(pollIntervalMs, remaining), signal);
      if (reason === 'cancelled') break;

      const statusRes = typeof service.getWorkerStatus === 'function'
        ? service.getWorkerStatus({ sessionId })
        : null;
      if (!statusRes?.found) {
        const diskDetail = await readDiskDetail(sessionId);
        if (diskDetail && diskDetail.status !== 'running') {
          return normalizeDiskSessionResult(sessionId, diskDetail, null);
        }
        break;
      }

      latestWorker = statusRes.worker;
      if (latestWorker?.status !== 'running') {
        const diskDetail = await readDiskDetail(sessionId);
        return normalizeDiskSessionResult(sessionId, diskDetail, latestWorker);
      }

      const emitKey = `${latestWorker.updatedAt || 0}:${latestWorker.phase || ''}:${latestWorker.step || 0}`;
      if (emitKey !== lastEmitKey) {
        lastEmitKey = emitKey;
        if (typeof onProgress === 'function') {
          onProgress({
            phase: latestWorker.phase || 'running',
            step: latestWorker.step,
            maxSteps: latestWorker.maxSteps,
            detail: latestWorker.phase || 'running'
          });
        }
      }
    }

    const finalStatus = typeof service.getWorkerStatus === 'function'
      ? service.getWorkerStatus({ sessionId })
      : null;
    if (finalStatus?.found && finalStatus.worker?.status !== 'running') {
      const diskDetail = await readDiskDetail(sessionId);
      return normalizeDiskSessionResult(sessionId, diskDetail, finalStatus.worker);
    }

    return buildStillRunningPayload(sessionId, finalStatus?.found ? finalStatus.worker : latestWorker, null);
  }

  async function handleExternalWorkerRun(args, { signal, onProgress, meta = null }) {
    const waitOnly = args.waitOnly === true;
    const waitMs = normalizeWaitMs(args.waitMs, args.async === true);
    const cleanSessionId = typeof args.sessionId === 'string' ? args.sessionId.trim() : '';
    const requestId = args.requestId;
    if (requestId !== undefined && (typeof requestId !== 'string' || !/^[A-Za-z0-9_-]{1,128}$/.test(requestId) || cleanSessionId || waitOnly))
      return { ok: false, code: 'invalid-request-id', error: 'Supply a stable requestId only on an initial launch.' };
    if (args.afterCursor !== undefined && (!waitOnly || typeof args.afterCursor !== 'string' || !args.afterCursor || args.afterCursor.length > 128))
      return { ok: false, code: 'invalid-cursor', error: 'Use afterCursor on a waitOnly poll.' };
    if (args.view !== undefined && !['full', 'compact'].includes(args.view))
      return { ok: false, code: 'invalid-view', error: 'Choose compact or full.' };

    if (waitOnly) {
      if (args.prompt || args.delivery) return { ok: false, code: 'wait-only-with-message', error: 'A status check cannot deliver an instruction. Omit waitOnly to send it.' };
      if (!cleanSessionId) {
        return {
          ok: false,
          code: 'session-id-required',
          error: 'sessionId is required when waitOnly is true'
        };
      }

      const existingJob = backgroundJobs.get(cleanSessionId);
      const live = existingJob?.done ? readLiveWorker(cleanSessionId) : null;
      const newerRun = live && (live.status === 'running' || live.runId && live.runId !== existingJob.result?.runId);
      if (existingJob && !newerRun && existingJob.result?.code !== 'codex-turn-unconfirmed') {
        return await waitOnBackgroundJob(existingJob, { waitMs, signal, onProgress });
      }

      const statusRes = typeof service.getWorkerStatus === 'function'
        ? service.getWorkerStatus({ sessionId: cleanSessionId })
        : null;
      const worker = statusRes?.found ? statusRes.worker : null;
      const hasOwner = worker?.pid || worker?.instructionRunId;
      const diskDetail = worker?.status === 'running' && (hasOwner || worker.backend !== 'codex') ? null : await readDiskDetail(cleanSessionId);

      if (!statusRes?.found && !diskDetail) {
        return {
          ok: false,
          code: 'session-not-found',
          error: statusRes?.error || `Worker session not found: ${cleanSessionId}`
        };
      }

      const currentStatus = diskDetail?.status === 'running' && worker?.status === 'stale' ? 'stale'
        : diskDetail?.status || worker?.status || 'completed';
      if (currentStatus !== 'running') {
        return normalizeDiskSessionResult(cleanSessionId, diskDetail, worker);
      }
      if (waitMs === 0) {
        return buildStillRunningPayload(cleanSessionId, worker || diskDetail);
      }

      return await waitOnExternalDiskWorker(cleanSessionId, worker || diskDetail, { waitMs, signal, onProgress });
    }

    if (typeof args.prompt !== 'string' || !args.prompt.trim()) {
      return {
        ok: false,
        code: 'prompt-required',
        error: 'Prompt must be a non-empty string unless waitOnly is true with sessionId'
      };
    }

    if (!cleanSessionId && (args.delivery || args.messageId || args.expectedRunId)) {
      return { ok: false, code: 'session-id-required', error: 'A worker sessionId is required to deliver an instruction.' };
    }
    const prompt = args.acceptanceCriteria?.trim()
      ? args.prompt + '\n\nAcceptance criteria\n' + args.acceptanceCriteria.trim()
      : args.prompt;
    if (cleanSessionId) {
      const activeJob = backgroundJobs.get(cleanSessionId);
      if (activeJob && !activeJob.done && !args.delivery && !args.messageId && activeJob.prompt === prompt) {
        return { ...await waitOnBackgroundJob(activeJob, { waitMs, signal, onProgress }), duplicateLaunch: true };
      }
      const instructions = service.getInstructionStatus?.(cleanSessionId);
      if (args.delivery || args.messageId || args.expectedRunId || instructions?.instructionRunId || (activeJob && !activeJob.done)) {
        if (!service.submitInstruction) return { ok: false, code: 'instruction-unavailable', stillRunning: true, sessionId: cleanSessionId, error: 'The running worker cannot receive this message.' };
        if (args.delivery === 'current' && !args.expectedRunId) return { ok: false, code: 'run-id-required', error: 'Pass instructionRunId as expectedRunId for current-turn delivery.' };
        const liveCwd = args.cwd && readLiveWorker(cleanSessionId)?.cwd;
        if (args.isolation || args.baseCommit || args.permission || args.reasoningEffort || args.target || (liveCwd && args.cwd !== liveCwd))
          return { ok: false, code: 'active-turn-overrides', error: 'A running instruction uses the current worker settings and working directory.' };
        return service.submitInstruction({ sessionId: cleanSessionId, prompt, messageId: args.messageId,
          delivery: args.delivery || 'next', expectedRunId: args.expectedRunId || instructions?.instructionRunId });
      }
    }

    const isResume = Boolean(cleanSessionId);
    const cwd = typeof args.cwd === 'string' ? args.cwd.trim() : '';
    const jobSessionId = isResume
      ? cleanSessionId
      : (typeof service.allocateSessionId === 'function'
        ? service.allocateSessionId(args.target)
        : fallbackAllocateSessionId(args.target));
    const workerTimeoutMs = normalizeWorkerTimeoutMs(args.timeoutMs);
    const jobRole = typeof args.role === 'string' && args.role.trim()
      ? args.role.trim().slice(0, 80)
      : 'External Worker';
    const jobTarget = typeof args.target === 'string' ? args.target.trim() : '';
    const existingResumeParent = isResume
      ? normalizeConversationId(readLiveWorker(cleanSessionId)?.parentConversationId || (await readDiskDetail(cleanSessionId))?.parentConversationId || '')
      : '';
    const resolvedParentConversationId = existingResumeParent || resolveParentConversationId({
      exactOnly: !injectedService,
      explicitId: args.parentConversationId || args.conversationId || '',
      meta,
      toolName: 'external_worker_run',
      prompt: args.prompt,
      role: jobRole,
      cwd,
      allowActiveIdFallback: Boolean(cwd),
      sessionId: isResume ? cleanSessionId : '',
      dataDir
    });

    if (requestId) {
      const claim = launches.claim(requestId, [resolvedParentConversationId, cwd && resolve(cwd), jobTarget, jobRole, prompt,
        args.permission, args.reasoningEffort, workerTimeoutMs, args.maxSteps, args.isolation, args.baseCommit], jobSessionId);
      if (claim.conflict) return { ok: false, code: 'request-id-conflict', error: 'This requestId already identifies a different launch.' };
      if (!claim.created) {
        if (claim.result && claim.result.code !== 'codex-turn-unconfirmed') return { ...claim.result, duplicateLaunch: true };
        const previous = await handleExternalWorkerRun({ sessionId: claim.sessionId, waitOnly: true, waitMs }, { signal, onProgress, meta });
        if (claim.result?.runId && previous.runId !== claim.result.runId) return { ...claim.result, duplicateLaunch: true };
        if (previous.code === 'session-not-found') return { ok: false, sessionId: claim.sessionId, status: 'unconfirmed',
          code: 'launch-unconfirmed', error: 'Launch reserved. Poll this session to check whether the worker started.' };
        return { ...previous, duplicateLaunch: true };
      }
    }

    const job = {
      sessionId: jobSessionId,
      parentConversationId: resolvedParentConversationId,
      startedAt: Date.now(),
      finishedAt: null,
      role: jobRole,
      target: jobTarget,
      prompt,
      done: false,
      yielded: false,
      result: null,
      error: null,
      progressListeners: new Set(),
      promise: null
    };

    // Refresh Map insertion order so pruning removes oldest finished entries first.
    backgroundJobs.delete(jobSessionId);
    backgroundJobs.set(jobSessionId, job);

    const forwardProgress = evt => {
      for (const listener of [...job.progressListeners]) {
        try { listener(evt); } catch {}
      }
    };

    const runOpts = {
      target: args.target,
      prompt,
      sessionId: isResume ? cleanSessionId : '',
      ...(isResume ? {} : { initialSessionId: jobSessionId }),
      ...(resolvedParentConversationId ? { parentConversationId: resolvedParentConversationId } : {}),
      ...(meta ? { meta } : {}),
      role: args.role,
      cwd,
      isolation: args.isolation,
      baseCommit: args.baseCommit,
      permission: args.permission,
      reasoningEffort: args.reasoningEffort,
      maxSteps: args.maxSteps,
      timeoutMs: workerTimeoutMs,
      onProgress: forwardProgress
    };

    let rawPromise;
    try {
      rawPromise = Promise.resolve(service.runWorker(runOpts));
    } catch (err) {
      rawPromise = Promise.reject(err);
    }

    job.promise = rawPromise.then(
      res => {
        job.done = true;
        job.finishedAt = Date.now();
        job.result = res;
        if (res?.ok === false && !res.sessionId && !job.yielded && backgroundJobs.get(jobSessionId) === job) {
          backgroundJobs.delete(jobSessionId);
        }
        pruneBackgroundJobs();
        return res;
      },
      err => {
        const errPayload = {
          ok: false,
          sessionId: jobSessionId,
          status: 'failed',
          code: err?.code || 'worker-exception',
          error: err?.message || String(err)
        };
        job.done = true;
        job.finishedAt = Date.now();
        job.error = err;
        job.result = errPayload;
        pruneBackgroundJobs();
        return errPayload;
      }
    ).then(result => {
      if (requestId) {
        try { launches.finish(requestId, jobSessionId, { ...result, sessionId: result?.sessionId || jobSessionId }); }
        catch (error) { console.error('Could not record the terminal worker receipt:', error.message); }
      }
      return result;
    });

    return await waitOnBackgroundJob(job, { waitMs, signal, onProgress });
  }

  async function handleExternalListWorkers(args) {
    const filterConvId = normalizeConversationId(args.conversationId || '');
    const rawList = await service.listWorkers({
      forceCodexCatalog: Boolean(args.forceCodexCatalog),
      ...(filterConvId ? { conversationId: filterConvId } : {})
    });
    const activeWorkers = Array.isArray(rawList?.activeWorkers)
      ? rawList.activeWorkers.map(worker => ({
          ...worker,
          stillRunning: worker?.status !== 'stale'
        }))
      : [];

    const seenActiveIds = new Set(activeWorkers.map(w => w?.sessionId).filter(Boolean));
    for (const [sid, job] of backgroundJobs.entries()) {
      if (job.done || seenActiveIds.has(sid)) continue;
      if (filterConvId && normalizeConversationId(job.parentConversationId || '') !== filterConvId) continue;
      activeWorkers.unshift({
        sessionId: sid,
        ...(job.parentConversationId ? { parentConversationId: job.parentConversationId } : {}),
        role: job.role,
        target: job.target,
        backend: job.target.startsWith('codex::') || sid.startsWith('codex_') ? 'codex' : 'api',
        status: 'running',
        phase: 'running',
        startedAt: job.startedAt,
        durationMs: Math.max(0, Date.now() - job.startedAt),
        stillRunning: true
      });
    }

    return {
      ...rawList,
      activeWorkers,
      backgroundWaitHint: LIST_WORKERS_WAIT_HINT
    };
  }

  async function handleToolCall(params, signal) {
    const name = typeof params?.name === 'string' ? params.name : '';
    const args = (params?.arguments && typeof params.arguments === 'object' && !Array.isArray(params.arguments))
      ? { ...params.arguments }
      : {};
    const progressToken = params?._meta?.progressToken;

    let progressStep = 0;
    const onProgress = evt => {
      progressStep += 1;
      const phase = evt?.phase ? `[${evt.phase}] ` : '';
      const detail = evt?.detail || '';
      const total = Number.isFinite(evt?.maxSteps) && evt.maxSteps > 0 ? evt.maxSteps : undefined;
      const current = Number.isFinite(evt?.step) && evt.step > 0 ? evt.step : progressStep;
      sendProgressNotification(progressToken, current, total, `${phase}${detail}`.trim());
    };

    try {
      let payload;
      if (!injectedService && args.target && parseExternalTarget(args.target).kind !== 'codex') {
        throw Object.assign(new Error('Choose codex::default or codex::<model>.'), { code: 'invalid-target' });
      }
      if (!injectedService && args.cwd && (typeof args.cwd !== 'string' || !isAbsolute(args.cwd)))
        throw Object.assign(new Error('Pass the absolute path to the project directory.'), { code: 'cwd-required' });
      if (supportsRoots && !args.cwd && !args.sessionId && !args.waitOnly && (name === 'external_worker_run' || name === 'external_ask'))
        args.cwd = await projectRoot();
      if (name === 'external_list_workers') {
        payload = await handleExternalListWorkers(args);
      } else if (name === 'external_ask') {
        payload = await service.ask({
          target: args.target,
          prompt: args.prompt,
          cwd: args.cwd,
          meta: params?._meta,
          systemPrompt: args.systemPrompt,
          reasoningEffort: args.reasoningEffort,
          timeoutMs: args.timeoutMs,
          signal
        });
      } else if (name === 'external_worker_run') {
        payload = await handleExternalWorkerRun(args, {
          signal,
          meta: (params?._meta && typeof params._meta === 'object') ? params._meta : null,
          onProgress: (progressToken !== undefined && progressToken !== null) ? onProgress : null
        });
        if (payload?.sessionId && payload.ok && !payload.receipt && !(payload.duplicateLaunch && payload.status === 'completed')) {
          payload = { ...payload, ...service.getInstructionStatus?.(payload.sessionId) };
        }
        if (payload?.sessionId && !payload.receipt && (args.view === 'compact' || args.view !== 'full' && (args.requestId || args.afterCursor))) {
          const projected = compactProgress(payload, args.afterCursor);
          payload = payload.duplicateLaunch ? { ...projected, duplicateLaunch: true } : projected;
        } else if (args.view === 'full' && payload?.finalText === payload?.text && payload?.finalText !== undefined) {
          const { finalText, ...detail } = payload;
          payload = detail;
        }
      } else {
        return {
          isError: true,
          content: [{ type: 'text', text: JSON.stringify({ ok: false, code: 'unknown-tool', error: `Unknown tool: ${name}` }) }]
        };
      }

      return {
        isError: payload?.ok === false,
        content: [{ type: 'text', text: JSON.stringify(payload, null, 2) }]
      };
    } catch (err) {
      return {
        isError: true,
        content: [{
          type: 'text',
          text: JSON.stringify({
            ok: false,
            code: err?.code || 'tool-exception',
            error: err?.message || String(err)
          }, null, 2)
        }]
      };
    }
  }

  async function dispatchMessage(msg) {
    if (!msg || typeof msg !== 'object' || Array.isArray(msg)) {
      sendError(null, -32600, 'Invalid Request');
      return;
    }

    const hasId = Object.hasOwn(msg, 'id') && msg.id !== undefined;
    const id = hasId ? msg.id : null;
    const method = typeof msg.method === 'string' ? msg.method : '';
    const params = msg.params && typeof msg.params === 'object' ? msg.params : {};
    if (hasId && !method) {
      rootReplies.get(id)?.(msg.result?.roots);
      return;
    }

    if (!hasId) {
      if (method === 'notifications/cancelled') {
        const reqId = params.requestId;
        const controller = inFlightRequests.get(reqId);
        if (controller) {
          try { controller.abort(new Error(params.reason || 'Cancelled by client')); } catch {}
        }
      }
      return;
    }

    if (method === 'initialize') {
      supportsRoots = Boolean(params.capabilities?.roots);
      const requestedVersion = typeof params.protocolVersion === 'string' && params.protocolVersion.trim()
        ? params.protocolVersion.trim()
        : '2024-11-05';
      sendResult(id, {
        protocolVersion: requestedVersion,
        capabilities: {
          tools: {}
        },
        serverInfo: SERVER_INFO
      });
      return;
    }

    if (method === 'ping') {
      sendResult(id, {});
      return;
    }

    if (method === 'tools/list') {
      sendResult(id, { tools: TOOLS });
      return;
    }

    if (method === 'tools/call') {
      const controller = new AbortController();
      inFlightRequests.set(id, controller);
      try {
        const toolResult = await handleToolCall(params, controller.signal);
        sendResult(id, toolResult);
      } catch (err) {
        sendResult(id, {
          isError: true,
          content: [{ type: 'text', text: JSON.stringify({ ok: false, error: err?.message || String(err) }) }]
        });
      } finally {
        inFlightRequests.delete(id);
      }
      return;
    }

    sendError(id, -32601, `Method not found: ${method}`);
  }

  async function shutdown({ abortActive = true, graceMs = 150, settleTimeoutMs = 500 } = {}) {
    for (const finish of rootReplies.values()) finish([]);
    for (const controller of inFlightRequests.values()) {
      try { controller.abort(new Error('Server shutting down')); } catch {}
    }

    const activeJobs = [...backgroundJobs.values()].filter(j => !j.done);
    if (!activeJobs.length) return;

    if (graceMs > 0) {
      await Promise.race([
        Promise.allSettled(activeJobs.map(j => j.promise)),
        new Promise(resolvePromise => {
          const t = setTimeout(resolvePromise, graceMs);
          if (typeof t.unref === 'function') t.unref();
        })
      ]);
    }

    const remaining = activeJobs.filter(j => !j.done);
    if (!remaining.length) return;

    if (abortActive && typeof service.abortWorker === 'function') {
      for (const job of remaining) {
        try { service.abortWorker({ sessionId: job.sessionId }); } catch {}
      }
      await Promise.race([
        Promise.allSettled(remaining.map(j => j.promise)),
        new Promise(resolvePromise => {
          const t = setTimeout(resolvePromise, settleTimeoutMs);
          if (typeof t.unref === 'function') t.unref();
        })
      ]);
    }
  }

  return {
    serverInfo: SERVER_INFO,
    tools: TOOLS,
    backgroundJobs,
    handleToolCall,
    dispatchMessage,
    shutdown
  };
}

function normalizeRealPath(p) {
  try {
    return realpathSync(p);
  } catch {
    return resolve(p);
  }
}

function isMainModule() {
  if (!process.argv[1]) return false;
  try {
    const selfPath = normalizeRealPath(fileURLToPath(import.meta.url));
    const entryPath = normalizeRealPath(process.argv[1]);
    return process.platform === 'win32'
      ? selfPath.toLowerCase() === entryPath.toLowerCase()
      : selfPath === entryPath;
  } catch {
    return false;
  }
}

export function startStdioServer(options = {}) {
  const server = createExternalAgentMcpServer(options);

  const inFlightDispatches = new Set();
  let shuttingDown = false;

  const trackDispatch = parsed => {
    const task = server.dispatchMessage(parsed).catch(err => {
      if (parsed && Object.hasOwn(parsed, 'id')) {
        try {
          process.stdout.write(JSON.stringify({
            jsonrpc: '2.0',
            id: parsed.id,
            error: { code: -32603, message: err?.message || 'Internal error' }
          }) + '\n');
        } catch {}
      }
    });
    inFlightDispatches.add(task);
    task.finally(() => inFlightDispatches.delete(task));
    return task;
  };

  const finishStdioShutdown = async () => {
    if (shuttingDown) return;
    shuttingDown = true;
    try {
      await Promise.allSettled([...inFlightDispatches]);
      await server.shutdown({ abortActive: true });
    } catch {}
  };

  process.stdout.on('error', () => {});

  let buffer = '';
  process.stdin.setEncoding('utf8');
  process.stdin.on('data', chunk => {
    buffer += chunk;
    const lines = buffer.split(/\r?\n/);
    buffer = lines.pop() ?? '';
    for (const rawLine of lines) {
      const line = rawLine.trim();
      if (!line) continue;
      let parsed;
      try {
        parsed = JSON.parse(line);
      } catch {
        try {
          process.stdout.write(JSON.stringify({
            jsonrpc: '2.0',
            id: null,
            error: { code: -32700, message: 'Parse error' }
          }) + '\n');
        } catch {}
        continue;
      }
      trackDispatch(parsed);
    }
  });

  process.stdin.on('end', () => {
    const trailing = buffer.trim();
    if (trailing) {
      try {
        const parsed = JSON.parse(trailing);
        trackDispatch(parsed);
      } catch {
        try {
          process.stdout.write(JSON.stringify({
            jsonrpc: '2.0',
            id: null,
            error: { code: -32700, message: 'Parse error' }
          }) + '\n');
        } catch {}
      }
    }
    finishStdioShutdown().catch(() => {});
  });

  const handleSignal = () => {
    finishStdioShutdown().finally(() => process.exit(0));
  };
  process.once('SIGTERM', handleSignal);
  process.once('SIGINT', handleSignal);
}

if (isMainModule()) {
  startStdioServer();
}
