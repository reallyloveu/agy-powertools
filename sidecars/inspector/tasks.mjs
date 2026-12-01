import { readFileSync } from 'node:fs';
import { createHash } from 'node:crypto';
import { homedir } from 'node:os';
import { join } from 'node:path';
import { pathToFileURL } from 'node:url';
import { createExternalAgentService } from '../../lib/external-agent.mjs';
import { serveRuntime } from '../../lib/runtime-control.mjs';
import { taskPanel } from '../../lib/task-panel.mjs';

const appDir = process.env.ANTIGRAVITY_APP_DATA_DIR || join(homedir(), '.gemini', 'antigravity');
const dataDir = process.env.PLUGIN_DATA || process.env.AGY_POWERTOOLS_DATA_DIR || join(appDir, 'plugin_data', 'agy-powertools');
if (!process.env.ANTIGRAVITY_SIDECAR_UI_TOKEN?.trim()) throw Error('需要反重力提供的侧栏访问令牌。');
const { SidecarApp } = await import(pathToFileURL(join(appDir, 'lib', 'node_modules', 'sidecar_sdk', 'index.mjs')).href);
const app = new SidecarApp();
const panel = taskPanel(createExternalAgentService({ dataDir, codexOnly: true }), dataDir);
const html = readFileSync(new URL('tasks.html', import.meta.url), 'utf8');
const script = readFileSync(new URL('tasks.js', import.meta.url), 'utf8');
const viewHash = createHash('sha256').update(html).update('\0').update(script).digest('hex');
app.page('/', () => html);
app.page('/tasks.js', () => script);
app.api('/tasks/list', panel.list);
app.api('/tasks/detail', panel.detail);
app.api('/tasks/action', panel.action);
app.api('/settings/read', () => ({ ok: true, settings: panel.settings() }));
app.api('/settings/save', panel.save);
await app.run();
await serveRuntime({ directory: join(dataDir, 'runtime'), version: process.env.AGY_POWERTOOLS_VERSION,
  health: () => ({ healthy: true, mode: 'codex-only', viewHash }), stop: () => app.close() });
