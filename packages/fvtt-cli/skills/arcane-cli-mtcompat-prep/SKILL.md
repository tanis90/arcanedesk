---
name: arcane-cli-mtcompat-prep
description: 用 arcane-fvtt 在奥法地图 mtcompat 的 play 页做备团：搜索内容、浏览 compendium、生成升级计划、读角色/场景并落 readState、建卡、编辑、发物品、升级、场景写入、设置状态。当用户要“找规则内容/物品/法术”“建角色卡”“给角色升级/加物品”“改场景/角色”“设置状态”时使用。先读 arcane-cli-shared。
requires-cli: ">=0.1.0"
---

# mtcompat 备团（Prep）

所有命令都在受信 `play.html` 上执行，写操作要求 GM 且必须 `--target-url <play-url>` 指向当前战役。开工前先读 `arcane-cli-shared`，并完成：

```bash
arcane-fvtt doctor --target-url <play-url>
arcane-fvtt wait-ready --target-url <play-url>
```

若返回 `LOGIN_REQUIRED`，请用户在浏览器登录；`RULESET_REQUIRED` 表示战役没有规则集，先让用户在大厅选择，不要重试等待。

## 只读查询

```bash
arcane-fvtt content-search --json @query.json [--out <file>] [--target-url <play-url>]
arcane-fvtt compendium-browse --json @browse.json [--out <file>] [--target-url <play-url>]
arcane-fvtt advancement-plan --json @plan-input.json [--out <file>] [--target-url <play-url>]
arcane-fvtt world-info [--out <file>] [--target-url <play-url>]
```

- `--json` 接受内联 JSON、`@file.json` 或 `@-`（stdin）；复杂参数写文件，避免 shell 引号改写。
- 分页结果只读当前页；用返回的游标继续，不要一次拉全库。超过 32 KiB 且没有 `--out` 时返回 `OUTPUT_TOO_LARGE`。
- `advancement-plan` 只生成计划，不写角色；真正升级用 `actor-advance`。

## 读角色与场景：readState 文件交接

```bash
arcane-fvtt actor-read --actor-uuid <uuid> [--include <a,b>] [--limit <n>] [--cursor <c>] --state-out <state.json> [--target-url <play-url>]
arcane-fvtt scene-read --scene-uuid <uuid> [--include <a,b>] [--limit <n>] [--cursor <c>] --state-out <state.json> [--target-url <play-url>]
```

- stdout 不含完整 `readState`；完整内容只落在 `--state-out`。
- `--state-out` 是后续写命令的 `--read-state` 来源。不要把 readState 复制进对话、不要 `cat`、不要用编辑器改写后凑用。
- `--limit` 控制分页；大角色（例如 2000 个 Item）只用 `actor-read --state-out` 控制输出，不要把它和合集导入混淆。
- 写前 CLI 会校验 `readState.world`、`readState.actorUuid`/`sceneUuid` 与目标一致，并与当前 `worldInfo` 比较。不一致返回 `READ_REF_INVALID`/`READ_REF_STALE`/`WORLD_CHANGED`：重新读取生成新文件，不要改旧文件。

## 写角色

```bash
arcane-fvtt actor-create --json @actor.json --request-id <id> --yes [--out <receipt.json>] [--target-url <play-url>]
arcane-fvtt actor-edit --actor-uuid <uuid> --json @changes.json --read-state <state.json> --request-id <id> --yes [--out <receipt.json>] [--target-url <play-url>]
arcane-fvtt actor-grant-items --actor-uuid <uuid> --json @args.json --read-state <state.json> --request-id <id> --yes [--out <receipt.json>] [--target-url <play-url>]
arcane-fvtt actor-advance --actor-uuid <uuid> --json @args.json --read-state <state.json> --request-id <id> --yes [--out <receipt.json>] [--target-url <play-url>]
```

规则：

1. 先用只读命令确认目标、现有值与将要发生的变化，向用户展示真实的变更摘要（角色名、字段、物品、等级/特性）。
2. `--request-id` 由调用方生成并保留，格式 `/^[A-Za-z0-9._-]{8,128}$/`。同一个逻辑写入的核对以它为准。
3. 编辑、发物品、升级必须带刚读取的 `--read-state`；`actor-create` 不需要 readState，但必须显式给 `name` 与来源。
4. 用户确认后才加 `--yes`；`--yes` 不是用户确认本身。
5. 写回执 stdout 只含 `status/code/actorUuid/revision/steps/warnings(≤50)/verification/recovered` 等投影；完整回执用 `--out`。
6. 写调用 dispatch 后超时、导航或上下文丢失返回 `JOB_INDETERMINATE` + `retry:false`。先重新读取角色对账，不要自动重放同一写入。

## 写场景

```bash
arcane-fvtt scene-apply --json @scene.json --request-id <id> --yes [--out <receipt.json>] [--target-url <play-url>]
arcane-fvtt scene-apply --json @scene.json --read-state <state.json> --request-id <id> --yes [--out <receipt.json>] [--target-url <play-url>]
```

- `operation=create` 不需要 `--read-state`；`operation=update` 必须带刚读取的场景 readState。
- token 布局、场景字段等活动写在一次命令内提交；不要用 `page-eval` 绕过 typed 场景写入。
- 先只读核对现有场景与将变更的字段/token，再让用户确认。

## 设置状态

```bash
arcane-fvtt conditions-set --mode prep --json @conditions.json --yes [--out <receipt.json>] [--target-url <play-url>]
arcane-fvtt conditions-set --mode combat --json @conditions.json --yes [--out <receipt.json>] [--target-url <play-url>]
```

- `conditions.json` 形如 `{targets:[…],conditions:[…]}`；目标必须是明确的 actor/token uuid。
- `targets[].kind === "selected"` 会返回 `INPUT_INVALID`：CLI 不依赖 UI 选区，改为显式 uuid。
- 先展示将添加/移除的状态与目标，再 `--yes`。战斗中改状态同样走本命令，不要求 `execute-turn`。

## 图片上传（P1 限制）

```bash
arcane-fvtt image-apply --json @image.json --yes [--out <receipt.json>] [--target-url <play-url>]
```

当前 mtcompat 上可能返回 `CAPABILITY_UNAVAILABLE`（本地图片上传尚未验收）。如实告知用户，不要改用 `page-eval` 手工上传，也不要把图片 base64 放进对话或命令行。

## 错误与处置

| code | 处置 |
|---|---|
| `LOGIN_REQUIRED` | 让用户自行登录后重跑 `doctor`/`wait-ready` |
| `CAPABILITY_UNAVAILABLE` | 页面 runtime/action 或版本不足，或图片通道未验收；更新前端或改用可行路径 |
| `RULESET_REQUIRED` | play 页启动缺规则集；先在大厅选择规则集 |
| `READ_REF_INVALID` / `READ_REF_STALE` | 重新读取目标生成新 readState，不改旧文件 |
| `WORLD_CHANGED` | 重新读取；不要跨世界复用 readState |
| `REVISION_MISMATCH` | 目标已变化；重新读取并展示新状态后让用户决定 |
| `JOB_INDETERMINATE` | 先读取对账，不自动重放，`retry:false` |
| `OUTPUT_TOO_LARGE` | 加 `--out` 重跑，不截断 |
| `OUTPUT_FILE_EXISTS` | 换唯一文件名；readState 不复用旧路径 |
| `UNSUPPORTED_ON_MTCOMPAT` | 看 `alternatives` 改用 typed 命令（如 `content-search`、`actor-read`） |
| `PROFILE_MISMATCH` | 核对 `--profile` 与 `tabs` 的 `profile/page/trusted` |
| `TARGET_CHANGED` / `TARGET_UNAVAILABLE` / `TARGET_TIMEOUT` | 重新 `tabs`/`doctor`；启动失败按 `RULESET_REQUIRED` 等码处理 |
| `INPUT_INVALID` | 修正 uuid、requestId、`--read-state` 路径或 `--yes` |
| `ACTION_FORBIDDEN` | 非 GM 写操作；换 GM 或只做只读 |