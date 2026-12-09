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
- `actor-read` 原样透传页面 runtime 提供的 `level`、`acDetail` 与 `items.effects`：`level` 用于确认角色等级并与 `advancement-plan`/`actor-advance` 的升级目标对齐；`acDetail` 用于解释 AC 终值构成、核对改 AC 前后的差异，不要手写推导派生字段；`items.effects` 用于核对物品自带的主动效果是否已在角色上，排查重复授予或效果未落地。这些字段由前端 runtime 提供，CLI 只透传、不补写；字段缺失时按当前 runtime 版本如实说明。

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
5. 写回执 stdout 只含 `status/code/actorUuid/revision/steps/warnings(≤50)/verification/recovered/durability` 等投影；完整回执用 `--out`。`durability:{status:"not-verified",verificationScope:"current-runtime"}` 表示 `completed` + `verification` 只是当前页面 runtime 的终态，不是刷新或新会话后的持久化证明；`not-verified` 不代表未保存。
6. 写调用 dispatch 后超时、导航或上下文丢失返回 `JOB_INDETERMINATE` + `retry:false`。先重新读取角色对账，不要自动重放同一写入。
7. 需要证明持久化（交付、刷新或新会话验收）时，用 `navigate --url <同一 play URL> --yes` 真实导航到新文档，再 `actor-read` 重新读取对照；不要在每次写操作后自动导航、刷新或重放。

## 写场景

```bash
arcane-fvtt scene-apply --json @scene.json --request-id <id> --yes [--out <receipt.json>] [--target-url <play-url>]
arcane-fvtt scene-apply --json @scene.json --read-state <state.json> --request-id <id> --yes [--out <receipt.json>] [--target-url <play-url>]
```

- `operation=create` 不需要 `--read-state`；`operation=update` 必须带刚读取的场景 readState。
- token 布局、场景字段等活动写在一次命令内提交；不要用 `page-eval` 绕过 typed 场景写入。
- 先只读核对现有场景与将变更的字段/token，再让用户确认。
- 场景写回执的 `durability` 同样是当前运行时语义；需要持久化证明时按“写角色”第 7 条导航到新文档后重新 `scene-read`。

## 设置状态

```bash
arcane-fvtt conditions-set --mode prep --json @conditions.json --yes [--out <receipt.json>] [--target-url <play-url>]
arcane-fvtt conditions-set --mode combat --json @conditions.json --yes [--out <receipt.json>] [--target-url <play-url>]
```

- `conditions.json` 形如 `{targets:[…],conditions:[…]}`；目标必须是明确的 actor/token uuid。
- `targets[].kind === "selected"` 会返回 `INPUT_INVALID`：CLI 不依赖 UI 选区，改为显式 uuid。
- 先展示将添加/移除的状态与目标，再 `--yes`。战斗中改状态同样走本命令，不要求 `execute-turn`。

## 本地图片与地图导入

```bash
arcane-fvtt image-apply --json @image.json --request-id <id> --yes [--allow-root <dir>]… [--out <receipt.json>] [--target-url <play-url>]
arcane-fvtt scene-import --json @import.json --request-id <id> --yes [--read-state <state.json>] [--allow-root <dir>]… [--out <receipt.json>] [--target-url <play-url>]
```

- `sourcePath` 是本地文件路径，CLI 负责围栏、SHA-256、页面解码与上传；`dataPath` 是已经存在的 Data 相对路径或裸 HTTPS 图片 URL，只校验形状，不上传、不解码。
- 文件必须位于当前工作目录或 `--allow-root` 指定目录内（可重复）；越界返回 `FILE_OUTSIDE_FENCE`。图片上限 32 MiB，Foundry 场景 JSON 上限 10 MiB。
- 只支持 PNG/JPEG/WebP，以字节魔数判定，扩展名不参与；截断图在页面解码阶段拒绝（`IMAGE_DECODE_FAILED`），不会上传。
- 不要把图片字节、base64 或 data URL 放进对话、命令行参数或 `--json`；只给路径。回执只含文件名、大小、SHA-256、MIME、扩展名与宽高。
- `scene-import` 按扩展名判型：`.json` 为 Foundry 场景 JSON，`.dd2vtt/.uvtt/.df2vtt` 为 UVTT，`.png/.jpg/.jpeg/.webp` 为纯图片背景。纯图片可带 `name` 与 `grid`；`name` 也可用于 UVTT create；`backgroundSourcePath` 只用于 Foundry JSON。
- `scene-import --operation update` 必须带 `--read-state`（来自 `scene-read --state-out`）；成功后页面指纹已变，需要重新 `scene-read`。
- 换地图底图优先用 `scene-import`（纯图片格式），不要用 `scene-apply` 的 `scene.background`：后者只是普通字段更新，不处理旋转元数据、缩略图与网格。
- 上传或写入 dispatch 后中断返回 `JOB_INDETERMINATE`（`retry:false`）：先读回目标对账，不要自动重放。
- `image-apply`/`scene-import` 回执同样带 `durability`；它只说明当前页面 runtime 完成，最终持久化仍以新文档读取为准。

## 错误与处置

| code | 处置 |
|---|---|
| `LOGIN_REQUIRED` | 让用户自行登录后重跑 `doctor`/`wait-ready` |
| `CAPABILITY_UNAVAILABLE` | 页面 runtime/action 或版本不足，或图片上传通道缺席；更新前端或对图片改用 `dataPath` |
| `RULESET_REQUIRED` | play 页启动缺规则集；先在大厅选择规则集 |
| `READ_REF_INVALID` / `READ_REF_STALE` | 重新读取目标生成新 readState，不改旧文件 |
| `WORLD_CHANGED` | 重新读取；不要跨世界复用 readState |
| `REVISION_MISMATCH` | 目标已变化；重新读取并展示新状态后让用户决定 |
| `IMAGE_DECODE_FAILED` | 图片损坏或格式伪装；换算一张可解码的 PNG/JPEG/WebP，不要重试同一文件 |
| `FILE_OUTSIDE_FENCE` | 源文件不在 cwd 或 `--allow-root` 内；移动文件或补允许目录 |
| `JOB_INDETERMINATE` | 先读取对账，不自动重放，`retry:false` |
| `OUTPUT_TOO_LARGE` | 加 `--out` 重跑，不截断 |
| `OUTPUT_FILE_EXISTS` | 换唯一文件名；readState 不复用旧路径 |
| `UNSUPPORTED_ON_MTCOMPAT` | 看 `alternatives` 改用 typed 命令（如 `content-search`、`actor-read`） |
| `PROFILE_MISMATCH` | 核对 `--profile` 与 `tabs` 的 `profile/page/trusted` |
| `TARGET_CHANGED` / `TARGET_UNAVAILABLE` / `TARGET_TIMEOUT` | 重新 `tabs`/`doctor`；启动失败按 `RULESET_REQUIRED` 等码处理 |
| `INPUT_INVALID` | 修正 uuid、requestId、`--read-state` 路径或 `--yes` |
| `ACTION_FORBIDDEN` | 非 GM 写操作；换 GM 或只做只读 |