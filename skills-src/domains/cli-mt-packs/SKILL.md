## CLI 命令与 JSON 契约（arcane-cli-mt-packs）

仅覆盖奥法地图受信 `lobby.html`（`profile=mtcompat`）。开头先 `lobby-return` 回大厅或按 `arcane-cli-shared` 连接；合集导入写入口是 `lobby-import-start`，流程与 Job 见 `arcane-cli-mt-campaigns`。用户请求明确时直接 dry-run/读后 `--yes` 执行。

### 库清单与条目预览（只读）

```bash
arcanedesk-cli lobby-packs-read [--cursor <c>] [--limit <n≤50>] [--out <file>]
arcanedesk-cli lobby-packs-read --pack-id <id> [--query <text>] [--cursor <c>] [--limit <n≤50>] [--out <file>]
```

- 不传 `--pack-id`：列库清单，看 `revision`、`packCount`（整库包数）与当前页包名/条目数。
- 传 `--pack-id`：分页预览条目，一次一页，`--limit` 最大 50，下一页带 `nextCursor`。用 `--query` 缩小范围；只说命中数、首页样例与翻页状态。
- 2000 条的包不要遍历 ≥40 页“看全”；导入后先看 `entryCount/successCount/failureCount`，再按 query 抽查。读取失败不等于空库。

### 战役选包

```bash
arcanedesk-cli lobby-campaigns [--limit <n>] [--cursor <c>] [--out <file>]
arcanedesk-cli lobby-campaign-packs-get --campaign-id <id> [--no-builtins] [--limit <n>] [--cursor <c>] [--out <file>]
arcanedesk-cli lobby-campaign-packs-update --campaign-id <id> --expected-revision <rev> --dry-run --add <a,b> --remove <c,d> [--json-file patch.json] [--out <file>]
arcanedesk-cli lobby-campaign-packs-update --campaign-id <id> --expected-revision <rev> --yes --add <a,b> --remove <c,d> [--json-file patch.json] [--out <file>]
```

- 用 `lobby-campaigns` 按名字找战役；重名且无法唯一确定时只问“是哪一个”。
- `lobby-campaign-packs-get` 返回 `selectedCount`、`missingCount`、`revision`、当前页 refs（每条带 `missing`）、`refTotal`/`nextRefCursor`；有 `nextRefCursor` 时按游标收齐。
- `--dry-run` 与 `--yes` 互斥。`expectedRevision` 用刚读到的 `revision` 原样传回；不一致返回 `REVISION_MISMATCH`，零写入。不自己递增 revision 也不默默重试。
- `patch.json` 可选字段：`enabledSourcesPatch`（只改 SRD 开关时用，合并补丁）。新增前用 `lobby-packs-read` 确认包在本人库里。

### 删除内容包

```bash
arcanedesk-cli lobby-packs-delete --pack-ids <a,b> --expected-revision <rev> --dry-run [--out preview.json]
arcanedesk-cli lobby-packs-delete --pack-ids <a,b> --expected-revision <rev> --yes [--out receipt.json]
```

- 先 dry-run 看影响预览（受影响战役数、引用数）；讲清“哪些战役受影响、哪些引用变 missing”再 `--yes`。
- `--yes` 后 CLI 先比较 revision 再删除；不一致 `REVISION_MISMATCH` 零写入。每批 ≤100 个 pack，批间重新读 revision 并重新审批。
- 删除不改写已导入世界快照，也不级联删战役引用；后续 play 聚合把缺失引用标为 missing。不要为了“更新”先删旧包——同 moduleId 的合集导入自带替换语义。

### 导入合集时

```bash
arcanedesk-cli lobby-import-start --dry-run --json-file import.json --out plan.json
arcanedesk-cli lobby-import-start --yes --expected-plan-sha256 <hash> --json-file import.json [--wait <s>]
```

`import.json` 用 `sourcePath` + `"expectedKind": "collection"`（无 `ruleset`）。dry-run 展示 `kind/filename/size/sha256/planSha256` 与 `entryCount/assetCount`；正式导入回传同一哈希。
- **与 `pack-build`（5e.tools / DSL 自动化包）衔接**：`arcanedesk-cli pack-build`（见 `arcane-cli-item-journal`）已在当前备团目录写出就绪的 LevelDB Module `.zip`（`sourcePath`）并返回 `packIdsForCampaign`。直接将该 `sourcePath` 填入 `import.json`（`"expectedKind": "collection"`）走 `lobby-import-start` 导入，随后用 `lobby-campaign-packs-get` + `lobby-campaign-packs-update --yes --expected-revision <rev> --add <packIdsForCampaign逗号拼接>` 即可在当前战役启用。

### 错误速查

| code | 处置 |
|---|---|
| `LOGIN_REQUIRED` | 用户自行登录后重跑 `doctor`/`wait-ready` |
| `CAPABILITY_UNAVAILABLE` | 大厅服务/方法或版本缺失；更新/重开前端 |
| `REVISION_MISMATCH` | 重读目标，展示新 revision，让用户重新确认；不自动覆盖或降级 |
| `PLAN_CHANGED` | 零写入；重新 dry-run、展示新 `planSha256`、重新确认 |
| `JOB_INDETERMINATE` | 先读库/战役/Job 状态对账；不自动重放，`retry:false` |
| `OUTPUT_TOO_LARGE` | 加 `--out` 重跑 |
| `PROFILE_MISMATCH` | 核对 `--profile` 与 `tabs` 的 `profile/page/trusted` |
| `INPUT_INVALID` | 修正 `--limit`（≤50）、revision、pack id、`--yes`/`--dry-run` |
