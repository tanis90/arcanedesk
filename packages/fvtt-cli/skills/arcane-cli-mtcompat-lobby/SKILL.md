---
name: arcane-cli-mtcompat-lobby
description: 用 arcane-fvtt 驱动奥法地图 mtcompat 大厅：列规则集、导入世界/合集、跟进与取消导入 Job、查看战役、从 play 返回大厅再回原战役。当用户要“导入世界包/内容包”“看导入进度”“取消导入”“列出规则集/战役”“回大厅处理内容”时使用。先读 arcane-cli-shared；合集选包与删除另见 arcane-cli-mtcompat-packs。
requires-cli: ">=0.1.0"
---

# mtcompat 大厅与导入

大厅命令只选 `pageKinds:["lobby"]` 的受信 `lobby.html`，不要求 game 页面或 GM。写操作、取消和导航必须先展示真实摘要并取得用户确认，再加 `--yes`。开工前先读 `arcane-cli-shared`，确认 `setup`、`tabs`、`doctor` 的连接与登录状态。

## 进入大厅

```bash
arcane-fvtt tabs
arcane-fvtt doctor --target-url <lobby-url>
arcane-fvtt wait-ready --target-url <lobby-url> [--timeout <s>]
```

- 没有大厅 tab 时，用受限导航把**当前 mtcompat 页面**导航到受信大厅地址（它不会打开新 tab）：

```bash
arcane-fvtt navigate --url <lobby-url> --yes [--target-id <current-tab-id>]
```

  同时开着多个 mtcompat 页面时必须用 `--target-id`（或完整的 `--target-url`）指明导航哪个 tab，否则返回 `TARGET_UNAVAILABLE` 并列出候选。

- 未登录返回 `LOGIN_REQUIRED`：请用户在浏览器完成登录，再重跑 `doctor`/`wait-ready`。不要代填账号、密码或验证码。
- 缺 `__MT_LOBBY_SERVICE__`、方法或版本不足时返回 `CAPABILITY_UNAVAILABLE`：让用户更新/重开前端，不要改用 `page-eval` 调服务。
- 已在某个战役的 play 页而需要回大厅时，见本文末“返回大厅”。

## 规则集与战役

```bash
arcane-fvtt lobby-rulesets
arcane-fvtt lobby-campaigns [--limit <n>] [--cursor <c>] [--out <file>]
```

- `lobby-rulesets` 返回 `{rulesets:[{id,label,system,supportLevel?}]}`。世界导入必须由用户明确选择其中一个 `id`，不要用默认规则。
- `lobby-campaigns` 透传 `{campaigns,total,limit,nextCursor}`。按名字找战役；重名且无法唯一确定时只问一句“是哪一个”，不要按列表顺序猜。完整列表用 `--out`，对话里只说总数、命中项和分页游标。

## 导入世界或合集

先写导入参数文件（不要用 shell 拼接大 JSON）：

```json
{
  "sourcePath": "<zip-path>",
  "ruleset": "<ruleset-id>",
  "campaignName": "<name>",
  "failurePolicy": "abort"
}
```

合集把 `ruleset` 换成 `expectedKind:"collection"`；CLI 会在调用 runtime 前把 `collection` 归一为内部 `module`。世界（或未指定 `expectedKind`）必须是 `ruleset`，且来自 `lobby-rulesets`。

### 1. dry-run：只 inspect，不写

```bash
arcane-fvtt lobby-import-start --dry-run --json @import.json [--allow-root <dir>] --out <plan.json>
```

- 文件必须是非空普通 `.zip`，位于 cwd 或显式 `--allow-root` 内。
- 先核对本地计数与摘要：`kind`、`filename`、`size`、`sha256`、`planSha256`、`planSummary`（`entryCount`/`assetCount` 等）。
- 完整 plan 已落在 `<plan.json>`。不要 `cat`/`Read` 完整 plan，只把 `planSha256` 和摘要展示给用户。
- 2000 条的合集不要为了验收逐条展开；先看 `entryCount/assetCount`，导入后再按 query 抽查（见 `arcane-cli-mtcompat-packs`）。

### 2. 正式导入：绑定哈希，零意外

```bash
arcane-fvtt lobby-import-start --yes --expected-plan-sha256 <hash> --json @import.json [--allow-root <dir>] [--wait <s>] [--out <receipt.json>]
```

- `--dry-run` 与 `--yes` 互斥；正式导入必须带 `--expected-plan-sha256`。哈希接受带或不带 `sha256:` 前缀的 64 位小写 hex。
- CLI 会重新执行文件围栏、绑定与 inspect；完整 plan 哈希与期望不一致时返回 `PLAN_CHANGED`（`jobStarted:false`），零写入。不要自动换哈希重试，重新 dry-run 并让用户确认新计划。
- 成功回执含 `jobStarted:true`、`jobId`、`planSha256`、`target:{id,urlDigest}`。把 `jobId` 和 `urlDigest` 原样留住；`preparationId` 不输出，也不要尝试获取。
- `--wait <s>` 只影响本进程等待（显式传入时 1–600），不改变 Job 在页面上的生命周期。

## 跟进 Job

```bash
arcane-fvtt lobby-import-job --job-id <id> --expected-url-digest <digest> --action status [--target-url <lobby-url>] [--wait <s>] [--out <report.json>]
arcane-fvtt lobby-import-job --job-id <id> --expected-url-digest <digest> --action cancel --yes [--target-url <lobby-url>] [--out <report.json>]
```

- status 是只读；`--expected-url-digest` 必须回传导入回执里的 `urlDigest`，当前页面不一致时零写拒绝。
- stdout 只给 `jobId/status/terminal/progress/currentItem/failureCount/failureSample(≤5)/startedAt/endedAt/elapsedMs`。完整 report、failures、warnings 用 `--out` 落盘后按需核对，不 `cat`。
- 终态失败/取消时命令返回 `ok:false` 与 `IMPORT_FAILED`/`IMPORT_CANCELLED`；等待超时但未终态时返回当前状态并带 `waitTimedOut:true`，不要伪造成功或失败。
- “cancel accepted”不等于任务已停止；继续 status 到终态。
- 服务返回 `JOB_NOT_FOUND` 时如实报告；导航/刷新导致原 lobby 消失时按 `TARGET_CHANGED`/`TARGET_UNAVAILABLE` 处理，不要重新导入。
- Job 调用已 dispatch 但结果不确定时返回 `JOB_INDETERMINATE` + `retry:false`；先查 status 对账，绝不自动重放 cancel 或导入。

## 返回大厅与回 play

```bash
arcane-fvtt lobby-return [--yes] [--timeout <s>=30]
```

- 只接受受信 play（必须带非空 `?campaign=`）或 lobby。成功回执给出 `from`、`to`、`returnPlayUrl`；已在 lobby 时返回 `alreadyInLobby:true`。
- 把 `returnPlayUrl` 原样保存，不要自己拼。导航中断不是可重放失败；到达 auth 是 `LOGIN_REQUIRED`，到达非受信/错误页是 `TARGET_CHANGED`，无法确认是 `JOB_INDETERMINATE`，都不自动重试。
- 大厅工作结束后回到原战役：

```bash
arcane-fvtt navigate --url <returnPlayUrl> --target-id <returned-tab-id> --yes
```

  `lobby-return` 是原 tab 原地导航到大厅，所以回程就用同一个 tab id（先 `tabs` 查）；大厅若另有 tab 也开着，不指明会歧义。
- 回程后 `wait-ready --target-url <returnPlayUrl>` 确认 play 就绪（页面启动要几秒，navigate/wait-ready 会等到就绪），再继续游戏内操作。

## 错误与处置

| code | 处置 |
|---|---|
| `LOGIN_REQUIRED` | 让用户自行登录后重跑 `doctor`/`wait-ready` |
| `CAPABILITY_UNAVAILABLE` | 前端版本或服务方法缺失；更新/重开前端，不用 `page-eval` 绕过 |
| `RULESET_REQUIRED` | 世界导入或 play 启动缺规则集；先让用户选择规则集 |
| `PLAN_CHANGED` | 零写入；重新 dry-run、展示新 `planSha256`、重新确认 |
| `REVISION_MISMATCH` | 目标状态已变；重新读取后让用户决定，不强行覆盖 |
| `JOB_INDETERMINATE` | 先查 status 对账；不自动重放，`retry:false` |
| `TARGET_CHANGED` / `TARGET_UNAVAILABLE` / `TARGET_TIMEOUT` | 重新 `tabs`/`doctor`；不要假设原 lobby 还在 |
| `OUTPUT_TOO_LARGE` | 加 `--out` 重跑，stdout 不截断 |
| `OUTPUT_FILE_EXISTS` | 换唯一文件名；plan/report 不复用旧路径 |
| `UNSUPPORTED_ON_MTCOMPAT` | 看 `alternatives` 改用 typed 命令 |
| `PROFILE_MISMATCH` | 核对 `--profile` 与 `tabs` 的 `profile/page/trusted` |
| `INPUT_INVALID` | 修正 `.zip`、围栏路径、`--yes`、哈希或 requestId 等参数 |