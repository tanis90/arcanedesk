## CLI 命令与 JSON 契约（arcane-cli-mt-campaigns）

仅覆盖奥法地图受信 `lobby.html`（`profile=mtcompat`），不适用于标准 Foundry（`/game`）。大厅命令只选 `pageKinds:["lobby"]` 的受信 `lobby.html`，不要求 GM。登录与写审批沿用 App 现有流程；用户请求明确时直接 `--yes` 走完 dry-run→导入→跟进 Job。

### 进入大厅与连接

```bash
arcanedesk-cli tabs
arcanedesk-cli doctor --target-url <lobby-url>
arcanedesk-cli wait-ready --target-url <lobby-url> [--timeout <s>]
```

没有大厅 tab 时，用受限导航把**当前 mtcompat 页面**导航到受信大厅地址（它不打开新 tab）：

```bash
arcanedesk-cli navigate --url <lobby-url> --yes [--target-id <current-tab-id>]
```

同时开着多个 mtcompat 页面时必须用 `--target-id`（或完整 `--target-url`）指定导航哪个 tab，否则 `TARGET_UNAVAILABLE` 并列出候选。`LOGIN_REQUIRED` → 用户在浏览器自行登录；缺 `__MT_LOBBY_SERVICE__`/方法 → `CAPABILITY_UNAVAILABLE`，让用户更新/重开前端。

### 规则集、战役列表与空白创建

```bash
arcanedesk-cli lobby-rulesets [--target-url <lobby-url>]
arcanedesk-cli lobby-campaigns [--limit <n>] [--cursor <c>] [--out <file>] [--target-url <lobby-url>]
```

```bash
arcanedesk-cli api-call --json-file campaign-create.json [--out result.json] [--target-url <lobby-url>]
```

`campaign-create.json`（`api-call` 只接轻量同步 JSON action；`lobbyCampaignCreate` 创建空白战役）：

```json
{ "id": "lobbyCampaignCreate", "args": { "name": "渡鸦岭", "ruleset": "2014" } }
```

- 先 `lobby-rulesets` 拿真实 `{id,label,system,supportLevel?}`；用户已在提示里写明规则（如“2014 规则”）时直接匹配返回 `id` 继续，不重复追问。
- 先 `lobby-campaigns` 查重名，再创建；成功后回读 `lobby-campaigns` 确认 `id/name/ruleset` 与 `playUrl`。

### 导入世界 / 合集：dry-run → 确认 → 跟进 Job

先写导入参数文件：

```json
{ "sourcePath": "<zip-path>", "ruleset": "<ruleset-id>", "campaignName": "<name>", "failurePolicy": "abort" }
```

合集把 `ruleset` 换成 `"expectedKind": "collection"`（CLI 会把 `collection` 归一为内部 `module`）。世界（或未指定 `expectedKind`）必须是 `ruleset` 且来自 `lobby-rulesets`。文件必须是 cwd 或 `--allow-root` 内的非空普通 `.zip`。

```bash
arcanedesk-cli lobby-import-start --dry-run --json-file import.json [--allow-root <dir>] --out plan.json
arcanedesk-cli lobby-import-start --yes --expected-plan-sha256 <hash> --json-file import.json [--allow-root <dir>] [--wait <s>] [--out receipt.json]
```

- `--dry-run` 与 `--yes` 互斥；正式导入必须带 `--expected-plan-sha256`（接受带或不带 `sha256:` 前缀的 64 位 hex）。哈希与期望不一致返回 `PLAN_CHANGED`（`jobStarted:false`），零写入；重新 dry-run 再确认。
- 成功回执含 `jobStarted:true`、`jobId`、`planSha256`、`target:{id,urlDigest}`。把 `jobId` 和 `urlDigest` 原样留住。
- 完整 plan 在 `--out` 文件；对话里只说 `kind/filename/size/sha256/planSha256` 与 `planSummary`（`entryCount`/`assetCount`），不 `cat`。

```bash
arcanedesk-cli lobby-import-job --job-id <id> --expected-url-digest <digest> --action status [--target-url <lobby-url>] [--wait <s>] [--out report.json]
arcanedesk-cli lobby-import-job --job-id <id> --expected-url-digest <digest> --action cancel --yes [--target-url <lobby-url>] [--out report.json]
```

- status 只读；`--expected-url-digest` 必须回传导入回执的 `urlDigest`，不一致零写拒绝。stdout 只给 `jobId/status/terminal/progress/currentItem/failureCount/failureSample(≤5)`；完整 report/failures 用 `--out`。
- 终态失败/取消返回 `ok:false` + `IMPORT_FAILED`/`IMPORT_CANCELLED`；等待超时未终态带 `waitTimedOut:true`。cancel 被接受不等于已停止，继续 status 到终态。

### 返回大厅与回 play

```bash
arcanedesk-cli lobby-return --yes [--timeout <s>=30]
```

- 只接受受信 play（必须带非空 `?campaign=`）或 lobby。回执给出 `from`、`to`、`returnPlayUrl`（已在 lobby 时 `alreadyInLobby:true`）。原样保存 `returnPlayUrl`，不要自己拼。
- 大厅动作结束后回原战役（`lobby-return` 是原 tab 原地导航到大厅，回程用同一个 tab id）：

```bash
arcanedesk-cli navigate --url <returnPlayUrl> --target-id <returned-tab-id> --yes
arcanedesk-cli wait-ready --target-url <returnPlayUrl>
```

### 错误速查

| code | 处置 |
|---|---|
| `LOGIN_REQUIRED` | 用户自行登录后重跑 `doctor`/`wait-ready` |
| `CAPABILITY_UNAVAILABLE` | 前端版本或服务方法缺失；更新/重开前端，不用 `page-eval` 绕过 |
| `RULESET_REQUIRED` | 世界导入或 play 启动缺规则集；先选规则集 |
| `PLAN_CHANGED` | 零写入；重新 dry-run、展示新 `planSha256`、重新确认 |
| `JOB_INDETERMINATE` | 先查 status 对账；不自动重放，`retry:false` |
| `TARGET_CHANGED` / `TARGET_UNAVAILABLE` / `TARGET_TIMEOUT` | 重新 `tabs`/`doctor`；不要假设原 lobby 还在 |
| `OUTPUT_TOO_LARGE` | 加 `--out` 重跑 |
| `PROFILE_MISMATCH` | 核对 `--profile` 与 `tabs` 的 `profile/page/trusted` |
| `INPUT_INVALID` | 修正 `.zip`、围栏路径、`--yes`、哈希或 requestId |
