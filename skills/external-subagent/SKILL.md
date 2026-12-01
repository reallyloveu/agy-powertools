---
name: external-subagent
description: Delegate local-codebase coding, refactoring, debugging, testing, or second-opinion review directly to the user's configured Direct-API model or Native OpenAI Codex engine via the zero-hook agy-powertools_external MCP server.
---

# External Subagent Delegation (Zero-Hook MCP)

Use this skill to delegate local-codebase subtasks or second-opinion reviews directly to the user's configured Direct-API custom provider model or Native OpenAI Codex engine (`子智能体 (Powertools)`) through `call_mcp_tool` on server `agy-powertools_external`. No PreInvocation hooks or wrapper subagents are required.

## 1. When to Delegate vs Keep on Parent Agent

- **Delegate to `agy-powertools_external`**:
  - Local codebase exploration, reading, searching, coding, refactoring, debugging, test execution, and independent code reviews.
  - Parallel independent slices across separate files or modules.
- **Keep on the parent agent**:
  - Browser automation, `search_web`, and third-party MCP servers or external SaaS integrations.
  - Direct-API external subagents use local workspace tools (`list_dir`, `glob_files`, `search_files`, `read_file`, `edit_file`, `write_file`, `run_command`), while Native Codex workers run inside Codex's own sandbox (`read-only` or `workspace-write`).

Before dispatch, put the goal and scope in `prompt`. For a change, include `acceptanceCriteria` with the starting behavior, a repeatable input or check, the expected result, and relevant behavior to preserve. For visual work identify the screen and state someone needs to inspect. Ask the worker to report its actual before/after observations, checks run, and any checks still outstanding. Recheck the decisive result before reporting success.

## 2. Available MCP Tools (`agy-powertools_external`)

Call these 3 tools directly with `call_mcp_tool`:

1. `external_list_workers`
   - Checks whether external subagents are enabled (`enabled: true/false`), inspects the user's configured default target and permission ceiling, reports local OpenAI Codex availability plus its dynamic `codex.models` catalog (with exact case-sensitive slugs and per-model `supportedReasoningEfforts`), lists Direct-API providers, and returns live `activeWorkers` (marked with `stillRunning: true`) and `recentWorkers` (with context window occupancy and output speed telemetry).
   - Optional argument: `forceCodexCatalog` (boolean, bypasses the 60s Codex catalog cache).
2. `external_ask`
   - Fast single-turn question, architecture check, or second-opinion request across Direct-API or Native Codex targets.
   - Arguments: `prompt` (required), plus optional `target`, `systemPrompt`, `reasoningEffort` (for Codex targets), `timeoutMs`. For Native Codex, pass the absolute project `cwd`. The read-only result includes the resolved directory. If omitted, the current conversation must identify a single workspace.
3. `external_worker_run`
   - Full autonomous workspace subagent with background execution, live session persistence, diff tracking, and context window / tok/s telemetry.
   - Always pass `prompt` and the absolute project `cwd` when starting a worker or following up on a finished session. For `waitOnly: true`, pass the `sessionId` and omit `prompt` and `cwd`.
   - Optional arguments include `target`, `sessionId`, `role`, `permission`, `reasoningEffort` (for Codex targets), `maxSteps`, `timeoutMs` (total background execution time), `waitMs` (per-call wait), and `async` (boolean, uses `waitMs: 0` unless a positive `waitMs` is supplied).

## 3. Target Formats and Exact Model Slugs

- **Direct-API target**: `<providerId>::<model>` across the 4 Direct-API protocols (`openai`, `openai-responses`, `anthropic`, `gemini`).
- **Native OpenAI Codex targets**:
  - `codex::default` uses the user's local Codex CLI/Desktop default model from `~/.codex/config.toml`.
  - `codex::<exact_slug>` targets a specific Codex model. Always preserve the **exact case-sensitive slug** returned by `external_list_workers` (for example `codex::cpa/gpt-6.2-astra` or `codex::cpa/GPT-6.2-Astra`); never lowercase or rewrite model IDs.
  - Pass `reasoningEffort` only with an effort value listed in that model's `supportedReasoningEfforts` (for example `none`, `minimal`, `low`, `medium`, `high`, `xhigh`, `max`, `ultra`). Omit it to use the user's configured `externalCodexEffort` or the model default.

## 4. Long-Running Tasks and Non-Aborting Background Wait

Antigravity enforces a hard 3-minute (`180s`) deadline per MCP tool call. To prevent long-running tasks (such as deep `GPT-6.2-Astra (high)` coding or refactoring runs) from being killed mid-work:

- **Decoupled background execution**: `external_worker_run` runs the worker in the background with a total execution ceiling (`timeoutMs`, default `1800000` = 30 min, up to `3600000` = 60 min, paired with a 5-min inactivity watchdog). Each MCP call waits up to `waitMs`, which defaults to `120000` and clamps positive values to `50..150000`. Use `waitMs: 0` to return immediately.
- **Fast tasks (< `waitMs`)**: complete and return `{ ok: true, status: "completed", text, touchedFiles, ... }` in a single tool call with zero extra round trips.
- **Long tasks (> `waitMs`)**: cleanly yield `{ ok: true, status: "running", stillRunning: true, sessionId, phase, step, durationMs, contextWindow, usage, touchedFiles, resumeCommand, message }` without aborting the running worker.
- **Continue waiting** with `{ sessionId, waitOnly: true, afterCursor: cursor }`. Save the returned cursor. An unchanged response has `changed: false`; carry forward the last state. Apply changed fields and merge receipts by ID. A `reset: true` reply replaces the snapshot. Let the normal wait elapse when no decision is pending. Request `view: "full"` when you need detailed command output, file lists, or receipts.
- Native Codex reports `turnUsage` for this turn and `sessionUsage` for the thread. Cached input is included in input. Subtract cached input to get new input. A null value means measurement was unavailable.
- **Never re-send the prompt or treat `stillRunning: true` as a failure**: re-sending the prompt is unnecessary because the worker is still making progress in the background. You can also inspect live running workers anytime via `external_list_workers`, or explicitly stop a worker from the Powertools UI Stop button.

## 5. Parallel Tasks and Multi-Turn Follow-Ups

- **Fresh task**: create a unique `requestId` and call `external_worker_run({ requestId, prompt, cwd, role, permission })`. Reuse the ID and original launch arguments after a lost response, including when the session ID never arrived. A retry recovers the earlier session. A conflicting ID reports `request-id-conflict`. For `launch-unconfirmed`, check the returned session before choosing whether to start new work. Use a fresh ID for a deliberately separate task. A request ID selects compact results by default.
- **Progress**: surface a reproduced problem, changed result or blocker when there is evidence. Native Codex reports `lastCommand.status` as `running`, `passed`, `failed`, `declined` or `unknown`. Report a check as passed only when its actual command returned exit code zero. After losing a connection, poll the same session with `waitOnly` to look up its recorded turn before sending new work. Surface decisions that need the user.
- **Active instructions**: read `instructionRunId` and `canSteer` from a status check. Send `{ sessionId, expectedRunId: instructionRunId, delivery: "current", messageId, prompt }` for a time-sensitive correction to a steerable Codex turn. For a later follow-up, choose `delivery: "next"`. Reuse the same ID on retries. Read `receipts` with `waitOnly` to see which turn acknowledged it. A queued or unconfirmed instruction still needs acknowledgement. If current delivery is unavailable or the addressed turn ended, tell the user before changing its timing. A failed or stopped run cancels queued work.
- **Parallel tasks**: start with one writer. For an independent hypothesis use a read-only second opinion when sufficient. If both alternatives will edit files, launch each with `{ prompt, acceptanceCriteria, cwd, permission: "workspace-write", isolation: "worktree", baseCommit, waitMs: 0 }`. Supply the same full commit SHA, inputs and acceptance check to both. These detached Git worktrees contain committed files at that SHA. Review the evidence and diff in each returned `worktree.root` before bringing a chosen change back. The directories persist for review. If the experiment relies on uncommitted files, establish how to include those inputs before comparing results.
- **Follow-up on a finished session**: call `external_worker_run({ sessionId, prompt, cwd })` with the returned absolute worker directory. Direct-API replays persisted messages. Native Codex resumes its stored thread.

## 6. Permission Ceiling and Disabled State

- External subagents run only when enabled in Powertools Settings (`externalSubagents: true`). When turned off, `external_ask` and `external_worker_run` return `{ ok: false, code: "disabled", error: "Powertools external subagents are disabled in Settings." }`.
- Permission tiers are strictly clamped downward to the user's configured `externalPermission` ceiling (`read-only`, `workspace-write`, `workspace-exec`). Native Codex maps `read-only` to `-s read-only` and `workspace-write`/`workspace-exec` to `-s workspace-write`, never bypassing approvals or sandboxing. Request only the minimum tier needed for the task.
- For Native Codex, the worker's `sandbox` shows the effective mode. A writable Codex sandbox permits sandboxed commands. A missing `turn.completed` returns an unconfirmed result. `touchedFiles` counts applied patches. On writable turns, `workspaceChanges` separately reports changes observed between two Git snapshots, including files that were already dirty. Concurrent changes cannot be attributed to a worker; unavailable comparisons are marked explicitly.
