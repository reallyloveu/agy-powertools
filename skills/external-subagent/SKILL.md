---
name: external-subagent
description: 在用户要求反重力调用本机 Codex 检查项目、找资源、改文件、跑测试或继续已有 Codex 任务时使用。
---

通过 `agy-powertools_external` 调用本机 Codex。直接使用当前项目的绝对目录作为 `cwd`。多个项目时按用户指定的项目选择。已知当前反重力对话 ID 时传 `parentConversationId`，任务会出现在该对话的「Codex 任务」侧栏。

- 简短的只读问题用 `external_ask({prompt, cwd})`。改动、测试或需从侧栏管理的任务用 `external_worker_run({requestId, prompt, cwd, permission, acceptanceCriteria})`。写项目用 `workspace-write`，其余优先 `read-only`。权限受用户在侧栏设置的上限约束。
- 给 Codex 足够的复现条件和验收标准。需要项目资源管理器或项目回放时，在提示中点名相应的本机技能和目标，让 Codex 在该目录按需读取。复用项目数据，无需把完整项目说明贴进聊天。
- 每个新任务用一个唯一的 `requestId`。重试沿用原 ID 和参数。收到 `stillRunning` 后用 `external_worker_run({sessionId, waitOnly:true, afterCursor})` 等待。保留上次的游标、未变字段和回执。需要详细文件列表、测试回执或完整输出时用 `view:"full"`。断线续查也使用同一个会话 ID。
- 运行中先查 `instructionRunId` 和 `canSteer`。追加用 `{sessionId,prompt,expectedRunId,messageId,delivery:"current"}`。用户希望在下一轮执行时传 `delivery:"next"`。同一消息重试沿用 `messageId`。按回执报告已排队、已接收或未送达。已完成的任务可用同一 `sessionId` 和返回的 `cwd` 继续。
- 默认沿用本机模型和推理等级。只有检查可用性或选择模型时才调 `external_list_workers`。显式选择使用目录中的原始模型名 `codex::<model>` 和该模型支持的推理强度。
- 报告实际改动、测试命令及退出状态，保留待确认事项。用户可随时在侧栏停止当前轮。
