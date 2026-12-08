---
name: arcane-cli-mtcompat-packs
description: 用 arcane-fvtt 管理奥法地图 mtcompat 的个人内容包库与战役选包：预览合集条目、给战役勾选/取消内容包、删除内容包、核对 revision。当用户要“看看库里有什么包”“预览包里有什么”“给战役加/去包”“删掉某个内容包”时使用。先读 arcane-cli-shared；导入世界/合集与 Job 跟进见 arcane-cli-mtcompat-lobby。
requires-cli: ">=0.1.0"
---

# mtcompat 内容包与战役选包

本 skill 只管两件事：**个人内容包库**（上传后归当前账号所有）和**战役选包**（战役引用库里的包）。合集导入的写入口是 `lobby-import-start`，流程与 Job 见 `arcane-cli-mtcompat-lobby`。开工前先读 `arcane-cli-shared`，确认大厅已连接并登录。

## 库清单与条目预览（只读）

```bash
arcane-fvtt lobby-packs-read [--cursor <c>] [--limit <n≤50>] [--out <file>]
arcane-fvtt lobby-packs-read --pack-id <id> [--query <text>] [--cursor <c>] [--limit <n≤50>] [--out <file>]
```

- 不传 `--pack-id`：列库清单。看 `revision`、`packCount`（整库包数）和当前页的包名/条目数。
- 传 `--pack-id`：分页预览条目。一次只取一页，`--limit` 最大 50；需要下一页时带上 `nextCursor`。
- 用 `--query` 缩小范围。对话里只说命中数、首页样例和翻页状态，不倾倒整份清单，不逐条复述。
- 2000 条的包不要为了“看全”遍历至少 40 页；导入后先核对 `entryCount/successCount/failureCount`，再按 query 抽查。完整结果需要时读 `--out` 文件，不 `cat`。
- 读取失败不等于空库；明确说“读取失败”，不要让用户以为包丢了而重复上传。

## 战役选包

```bash
arcane-fvtt lobby-campaigns [--limit <n>] [--cursor <c>] [--out <file>]
arcane-fvtt lobby-campaign-packs-get --campaign-id <id> [--no-builtins] [--limit <n>] [--cursor <c>] [--out <file>]
```

1. 用 `lobby-campaigns` 按名字找战役；重名且无法唯一确定时只问“是哪一个”。不要按列表顺序猜。
2. 用 `lobby-campaign-packs-get` 读当前状态：`selectedCount`、`missingCount`、`revision`、当前页 refs（每条带 `missing` 标记）、`refTotal`/`nextRefCursor`。`--no-builtins` 可省略内建只读来源。
3. 有 `nextRefCursor` 时按游标收齐再汇总；`selectedCount`/`revision` 是全量，不随页变化。
4. 用大白话说明将发生的变化：新增哪些包、取消哪些包、哪些 missing、哪些内建组只读。新增前用 `lobby-packs-read` 确认包在本人库里，不要引用别人的包。

### 改选包

```bash
arcane-fvtt lobby-campaign-packs-update --campaign-id <id> --expected-revision <rev> --dry-run --add <a,b> --remove <c,d> [--json @patch.json] [--out <file>]
arcane-fvtt lobby-campaign-packs-update --campaign-id <id> --expected-revision <rev> --yes --add <a,b> --remove <c,d> [--json @patch.json] [--out <file>]
```

- `--dry-run` 与 `--yes` 互斥。先 dry-run 或先读，把 before/预测变化给用户看；用户确认后才 `--yes`。
- `expectedRevision` 必须是刚读到的 `revision`，原样传回。CLI 会在同一次调用里重新读取并比较；不一致返回 `REVISION_MISMATCH`，零写入。不要自己递增 revision，也不要“读到新值就默默重试”。
- 成功输出 `{campaignId, expectedRevision, before:{revision}, updated, write, after:{revision}}`；`after.revision` 是回读的真实值。需要在报告里给用户看的是实际计数和 revision，不是猜测。
- `revision` 是读模型指纹，不是服务端 CAS；不要承诺跨客户端绝对不冲突。

## 删除内容包

```bash
arcane-fvtt lobby-packs-delete --pack-ids <a,b> --expected-revision <rev> --dry-run [--out <preview.json>]
arcane-fvtt lobby-packs-delete --pack-ids <a,b> --expected-revision <rev> --yes [--out <receipt.json>]
```

- 先 dry-run：输出影响预览计数（受影响战役数、引用数等）。把“哪些战役会被影响、哪些引用会变成 missing”讲清楚，再让用户确认。
- `--yes` 后 CLI 先比较 revision 再删除；不一致返回 `REVISION_MISMATCH`，零写入。写入后回读库 `revision`，报告实际结果。
- 删除不会改写已导入世界的文档快照，也不级联删除战役引用；后续 play 聚合视图把缺失引用标为 missing。
- 不要为了“更新”先删旧包再上传：同 moduleId 的合集导入自带替换语义，先删只会白丢素材与批次。

## 导入合集时

合集仍走大厅导入，不在本 skill 里另起写入通道：

```bash
arcane-fvtt lobby-import-start --dry-run --json @import.json --out <plan.json>
arcane-fvtt lobby-import-start --yes --expected-plan-sha256 <hash> --json @import.json [--wait <s>]
```

`import.json` 用 `sourcePath` + `expectedKind:"collection"`。dry-run 只展示 `kind/filename/size/sha256/planSha256` 与 `entryCount/assetCount`；正式导入必须回传同一哈希。完整 plan/report 落文件，不 `cat`。

## 错误与处置

| code | 处置 |
|---|---|
| `LOGIN_REQUIRED` | 让用户自行登录后重跑 `doctor`/`wait-ready` |
| `CAPABILITY_UNAVAILABLE` | 大厅服务/方法或版本缺失；更新/重开前端 |
| `REVISION_MISMATCH` | 重新读取目标，展示新 revision，让用户重新确认；不自动覆盖或降级 |
| `PLAN_CHANGED` | 零写入；重新 dry-run、展示新 `planSha256`、重新确认 |
| `JOB_INDETERMINATE` | 先读取库/战役/Job 状态对账；不自动重放，`retry:false` |
| `UNSUPPORTED_ON_MTCOMPAT` | 看 `alternatives` 改用 typed 命令 |
| `OUTPUT_TOO_LARGE` | 加 `--out` 重跑，不截断继续 |
| `OUTPUT_FILE_EXISTS` | 换唯一文件名 |
| `TARGET_CHANGED` / `TARGET_UNAVAILABLE` / `TARGET_TIMEOUT` | 重新 `tabs`/`doctor`，不要假设原 lobby 还在 |
| `PROFILE_MISMATCH` | 核对 `--profile` 与 `tabs` 的 `profile/page/trusted` |
| `RULESET_REQUIRED` | 只在世界导入/play 启动时出现；先选择规则集 |
| `INPUT_INVALID` | 修正 `--limit`（≤50）、revision、pack id、`--yes`/`--dry-run` 等参数 |