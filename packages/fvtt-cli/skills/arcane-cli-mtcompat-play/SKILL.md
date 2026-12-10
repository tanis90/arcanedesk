---
name: arcane-cli-mtcompat-play
description: 用 arcane-fvtt 在奥法地图 mtcompat 的 play 页跑团：读取 static/play context、执行动作与回合、看战斗上下文、设置战斗状态，以及在明确需要时用 page-eval 做诊断/维护。当用户要“看当前有哪些动作”“执行某个动作”“过回合”“看战斗/回合信息”“跑一个页面脚本排查”时使用。先读 arcane-cli-shared。
requires-cli: ">=0.1.0"
---

# mtcompat 跑团（Play）

所有命令都在受信 `play.html` 上执行。读命令不要求 GM；写命令和 `execute-turn` 要求 GM 与 `--yes`。开工前先读 `arcane-cli-shared`，并运行 `doctor`/`wait-ready --target-url <play-url>`。`RULESET_REQUIRED` 表示战役启动失败，先让用户在大厅选择规则集。

## 读取上下文

```bash
arcane-fvtt static-context [--token-uuid <uuid>] [--action-query <text>] [--offset <n>] [--limit <n≤100>] [--out <file>] [--target-url <play-url>]
arcane-fvtt play-context [--view current|turn] [--token-uuid <uuid>] [--action-query <text>] [--offset <n>] [--limit <n≤100>] [--out <file>] [--target-url <play-url>]
arcane-fvtt battle-context [--out <file>] [--target-url <play-url>]
arcane-fvtt turn-context [--out <file>] [--target-url <play-url>]
```

- `static-context` 是角色/动作定义视图；`play-context` 是当前回合与可用性视图。默认都返回紧凑投影：`contextRef`、`scope`、`turn`、`combatants`、`total/offset/limit/nextOffset`、`actions`。
- 分页只作用于扁平化 action 条目：默认 50，最大 100。用 `--token-uuid` 过滤 token，用 `--action-query` 对 `actionRef/id/name/itemId/activityId` 做大小写无关子串匹配。
- `play-context` 的 `staticContextValid` 表示与同次 static 读取的 `contextRef` 一致；不一致按 `STATIC_CONTEXT_STALE` 处理，重新读取。
- `battle-context`/`turn-context` 的完整内容只经显式 `--out`；没有 `--out` 且超过 32 KiB 时返回 `OUTPUT_TOO_LARGE`，不自动落临时文件。
- 不要为了找动作遍历所有页；先用 `--action-query` 和 token 过滤，报告命中数、首页样例和 `nextOffset`。

## 执行动作

```bash
arcane-fvtt execute-action --action-ref <ref> --yes [--target-token-uuid <uuid>] [--input @input.json|--json <json>] [--resolution auto|narrative] [--advance] [--out <receipt.json>] [--target-url <play-url>]
arcane-fvtt execute-action --actions @actions.json --yes [--target-token-uuid <uuid>] [--resolution auto|narrative] [--advance] [--out <receipt.json>] [--target-url <play-url>]
```

流程：

1. 用 `static-context`/`play-context` 找到目标动作，把 `actionRef`、动作名、来源 token、目标、预计结果（`resolution`）展示给用户。
2. 用户确认效果与目标后才加 `--yes`。`--yes` 不是用户确认本身；不要连续自动执行多个动作。
3. CLI 在单次调用内重新读取 static/play、解析 `actionRef` 并注入 `world/contextRef/turn/resolvedActions`。`play.contextRef !== static.contextRef` 时返回 `STATIC_CONTEXT_STALE`，零写入；找不到动作返回 `ACTION_REFERENCE_UNKNOWN`。
4. `--resolution auto|narrative` 按动作资源选择；`--advance` 表示结算后推进回合，只在用户明确要求时使用。
5. 回执投影为 `status/code/actorUuid/sceneUuid/revision/steps/warnings(≤50)/verification/recovered/durability`。完整回执用 `--out`，不 `cat`。`durability:{status:"not-verified",verificationScope:"current-runtime"}` 表示 `completed` + `verification` 只是当前页面 runtime 的终态，不是刷新或新会话后的持久化证明；`not-verified` 不代表未保存。需要持久化验收时，用 `navigate --url <同一 play URL> --yes` 导航到新文档后重新读取对照，不在每次执行后自动导航或重放。
6. `partial`/`indeterminate` 回执映射为稳定错误码并带 `retry:false`。先重新读取角色/回合对账，绝不自动重放。

## 回合与战斗状态

```bash
arcane-fvtt execute-turn --yes [--out <receipt.json>] [--target-url <play-url>]
arcane-fvtt conditions-set --mode combat --json @conditions.json --yes [--out <receipt.json>] [--target-url <play-url>]
```

- `execute-turn` 在 mtcompat 上要求 GM 与 `--yes`，保留 typed interruption 回执；stdout 只看紧凑结果，完整内容用 `--out`。
- 战斗中加/减状态用 `conditions-set --mode combat`；目标必须是显式 uuid，`targets[].kind === "selected"` 会返回 `INPUT_INVALID`。
- `start-combat`/`next-turn` 等 Foundry-only 命令在 mtcompat 返回 `UNSUPPORTED_ON_MTCOMPAT`；按 `alternatives` 改用页面原生入口、`execute-action` 或 `execute-turn`。

## page-eval：显式的一等能力

```bash
arcane-fvtt page-eval --script @script.js --yes [--target-url <play-url>] [--out <result.json>] [--timeout <ms>]
```

- 仅在 typed 命令覆盖不到、且确实需要时使用：诊断页面状态、维护性修补、确认某能力是否存在。先向用户说明脚本目的和可能的副作用，再让用户确认 `--yes`。
- `--script` 只接受 `@file.js` 或 `@-`，不接受内联代码字符串；脚本不写日志、不接收密码/token。
- completed 回执给出 `value/touched/missing` 投影；完整 receipt 用 `--out`。rejected 返回页面稳定错误码。
- dispatch 后超时、导航或上下文丢失一律按未知副作用处理：`JOB_INDETERMINATE` + `retry:false`，不因为脚本“看起来只读”就自动重试。
- 不用 `page-eval` 自动重放刚失败的 typed 命令，也不请求任意 CDP 方法。`debug-eval` 在 mtcompat 上是 `UNSUPPORTED_ON_MTCOMPAT`。

## 错误与处置

| code | 处置 |
|---|---|
| `LOGIN_REQUIRED` | 让用户自行登录后重跑 `doctor`/`wait-ready` |
| `CAPABILITY_UNAVAILABLE` | runtime/action/协议版本不足；更新前端，不猜 action |
| `RULESET_REQUIRED` | play 启动失败缺规则集；先在大厅选择 |
| `STATIC_CONTEXT_REQUIRED` / `STATIC_CONTEXT_STALE` | 重新读取 static/play context，重新展示后执行 |
| `TURN_CHANGED` | 回合已变；重新读取 `play-context`，不要复用旧 turn |
| `PLAN_CHANGED` | 导入计划变化（非执行动作）；重新 dry-run 确认 |
| `JOB_INDETERMINATE` | 已 dispatch 且不确定；先读取对账，不自动重放，`retry:false` |
| `REVISION_MISMATCH` | 目标状态已变；重新读取后让用户决定 |
| `OUTPUT_TOO_LARGE` | 加 `--out` 重跑，不截断 |
| `OUTPUT_FILE_EXISTS` | 换唯一文件名 |
| `UNSUPPORTED_ON_MTCOMPAT` | 看 `alternatives` 改用 `execute-action`/`execute-turn`/`page-eval`（显式） |
| `PROFILE_MISMATCH` | 核对 `--profile` 与 `tabs` 的 `profile/page/trusted` |
| `TARGET_CHANGED` / `TARGET_UNAVAILABLE` / `TARGET_TIMEOUT` | 重新 `tabs`/`doctor`；导航后重新握手 |
| `ACTION_FORBIDDEN` | 非 GM 写操作；换 GM 或只做只读 |
| `INPUT_INVALID` | 修正 actionRef、目标、`--yes`、脚本路径或 requestId |