---
name: arcane-cli-mt-packs
description: 用 arcanedesk-cli（兼容别名 arcane-fvtt）管理奥法地图 mtcompat 的个人内容包库与战役选包：lobby-packs-read、lobby-campaign-packs-get、lobby-campaign-packs-update、lobby-packs-delete、以及 builder-source-attach 发布自建内容。仅奥法地图受信 lobby.html（profile=mtcompat）。先读 arcane-cli-shared；世界导入见 arcane-cli-mt-campaigns。
requires-cli: ">=0.3.1"
---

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

---

# 奥法地图 mt compat 内容包与战役选包

mt compat 大厅里有两层内容资源：**个人内容包库**（上传后归当前账号所有，物理存在大厅）和**战役选包**（战役引用库里的包，play 页据此聚合 compendium）。本 skill 自包含大厅登录、页面往返与 action/job 分工，不是先读大厅总则才动手。当前已经是 mtcompat 大厅或游戏页时，**复用当前 URL 的 origin**（包括内部 dev 部署），不要改成公共主入口。本 skill 只管这两层，以及删除包后的影响说明；世界包导入属于 `arcane-mt-campaigns`。

打开大厅用 `foundry_open`；上传/替换走 `map_lobby_import_start` / `map_lobby_import_job`；库清单、条目读取、选包与删除走 `map_api_call`。不要手写 HTTP、在页面里跑脚本或用 shell 调云端接口。

## 页面、登录与边界

- `foundry_open` 进入/复用右侧大厅页；返回的 `profile` 必须是 `mtcompat`，`page.path` 必须命中受信 compat 目录的 `lobby.html`，大厅工具应出现在 `activatedTools` 里；这个名单只表示当前产品档位的工具面，不代表大厅已登录或游戏页已就绪。工具不在 `activatedTools` 里、`profile` 不是 `mtcompat`，或 `page.path` 不是大厅时，停下来让用户更新/重开 ArcaneDesk；不要改用页面脚本、裸 HTTP 或旧脚本。
- 未登录（右侧 Keycloak 页或 `LOGIN_REQUIRED`）：结束本轮，请用户在右侧面板自己登录；你不收账号密码、不代填、不猜测。确认后重试原操作，不用 `foundry_open` 轮询，不用 `world_status` 检查大厅，也不在 `lobby.html` 或 `/auth/**` 调用 `map_page_eval`、`foundry_screenshot`。
- `map_api_call` 只接 Map 的轻量同步 JSON action；`workflow`/`job`（文件导入）不走通用 `map_api_call`；收到 `OPERATION_KIND_UNSUPPORTED` 时不硬试、不换 eval。
- **用户交互预算**：自有提问最多 1 次（只在战役重名、工具无法唯一确定目标时问“是哪一个”）；登录与写操作审批（上传/替换、选包、删除）沿用 App 现有审批，拒绝即零写入，不计入自有提问。

## 当前在游戏页时（play → lobby → play）

1. 先一句话说明“要暂时离开当前游戏、回大厅处理，完成后再回到这个战役”，然后调用无参数 `map_lobby_return({})`。
2. 成功回执 `status:"completed"` 带 `from`、`to` 和真实 `returnPlayUrl`；`alreadyInLobby:true` 表示本来就在大厅，直接继续。把 `returnPlayUrl` 原样留住，不要自己拼。
3. 内部导航可能以 `NAVIGATED` 结束，这不是失败：Desktop 会接着确认大厅已就绪。不要重放，也不要在确认前再调一次或改走页面脚本。
4. 大厅动作结束（成功、失败或取消）后，用 `foundry_open({url:returnPlayUrl})` 回到原战役；回执显示 `mtcompat` 的 `play.html` 后再继续游戏内操作。

只有这个工具能把游戏页安全送回大厅：不要用 `map_page_eval` 执行 `location.assign`、`ui.nav` 或任何跳转，也不要指望 `foundry_open` 放宽幂等去帮你回大厅。它只在 mtcompat 游戏页（play.html）提供；标准 Foundry 没有奥法地图大厅能力。

## 文件边界（硬规则）

- 接受**当前备团工作目录（agent cwd）内**的 zip、Desktop 已下载并管理的镜像缓存，以及**用户明确点名的本机文件**。用户给出 cwd 之外的准确文件路径并要求上传/替换，就是授权你读取并暂存这个文件，不再拒绝或要求用户手动复制。
- 目录外文件先检查为普通 `.zip`，再用平台原生命令复制到 cwd 内本次任务专用子目录：Windows 用 `Copy-Item -NoClobber`，macOS/Linux 用 `cp -n`。不得覆盖已有文件，复制后核对源文件与副本的字节数及 SHA-256 一致；源文件不动，副本路径写进报告。随后把**副本路径**交给 `map_lobby_import_start`，不要直接传目录外路径。
- 暂存只针对用户点名的单个文件，不扩展成整目录信任。不要扫描磁盘、复制整个目录、读取无关配置/凭据，或用 shell 直接调云端接口。工具原有的 realpath、普通文件和读取稳定性检查保持不变。
- 只接受普通 `.zip`；目录形态不走这条通道。

## 工具面

- `foundry_open`：打开/复用大厅。默认主入口 `https://arcanemap.com/`（工具归一到 compat 大厅）；用户已用其它受信地址时沿用。
- `map_lobby_return`：无参数，把当前游戏页送回大厅；回执给出真实 `returnPlayUrl`，大厅动作结束后用它回原战役。
- `map_lobby_import_start`：上传/替换内容包的写入口，入参 `{sourcePath, expectedKind?, failurePolicy?}`。
- `map_lobby_import_job`：`{jobId, action:"status", waitMs?}` 或 `{jobId, action:"cancel"}`。
- `map_api_call（lobbyPacksList / lobbyPackRead）`：只读。`{moduleId?, cursor?, limit?}` 读库清单（默认 50 / 最大 100）；`{packId, query?, cursor?, limit?}` 分页预览条目（默认 50 / 最大 100）。
- `map_api_call({ id: "lobbyCampaignsList", args: {} })`：只读，按名字找战役 `id`。
- `map_api_call({ id: "lobbyCampaignPacksGet", args: { campaignId, includeBuiltins?, cursor?, limit? } })`：只读，分页读战役 `refs`（默认 50 / 最大 50），含 `ownerPid`/`addedAt`/`missing`；每页带 `refTotal`/`refLimit`/`nextRefCursor`，`selectedCount`/`missingCount`/`revision` 始终是全量。需要完整选区时按 `nextRefCursor` 收齐；后续页可传 `includeBuiltins:false` 省略内建组。
- `map_api_call({ id: "lobbyCampaignPacksUpdate", args: { campaignId, expectedRevision, add, remove, enabledSourcesPatch } })`：选包唯一写入口。回执是精简版：`before`/`after`/`readback` 都只有计数与来源，`after` 不再带 `refs`；完整写前/写后状态用上面的分页 `lobbyCampaignPacksGet` 取。
- `map_api_call({ id: "lobbyPacksDeletePreview", args: { packIds, expectedRevision?, campaignCursor?, campaignLimit? } })`：只读影响预览；受影响战役默认 50 / 最大 50 分页，按 `nextCampaignCursor` 翻页，`affectedCampaignCount` 是全量。
- `map_api_call({ id: "lobbyPacksDelete", args: { packIds, expectedRevision } })`：库删除唯一写入口；工具会自动先取一次影响预览再审批。

## 先分清四个概念

- **`revision`**：读取时的状态指纹。删除和改选包都要把刚读到的 `revision` 原样作为 `expectedRevision` 传回；工具会重新读取并比较，不一致就零写入拒绝（`REVISION_MISMATCH`）。它只在本客户端内发现“读完到写前状态变了”，不是服务端的硬并发锁。
- **世界快照**：已经导入某个战役世界的文档是导入时的副本。之后更新或删除内容包**不会改写**世界里已有的 Actor/Item/Scene 等数据；新包内容在后续从 compendium 取用时才生效。
- **missing refs**：战役仍引用某个包，但包已从库主那里删除。读选包时该引用标 `missing`；play 聚合视图跳过它，不报错、不留空壳。删除包不会级联删引用，也不会自动 detach。
- **`packsRev`**：战役档里的选包版本戳。`lobbyCampaignPacksUpdate` 成功后恰好 bump 一次，play 端收到广播后重拉聚合内容；删除包没有主动推送，play 下次重拉时按 missing 呈现。

## 上传 / 替换内容包

1. 在大厅页用 `foundry_open` 打开；当前已经开着某个战役的游戏页时，先用 `map_lobby_return({})` 回大厅，不要直接 `foundry_open` 大厅地址。未登录就请用户自己登录。
2. 找到用户点名的 module zip（含 `module.json` 与 `packs/`）；在 cwd 之外时，按“文件边界”先自行暂存并核对副本，不再要求用户手动复制。纯 `world.json` 世界包不是内容包，转 `arcane-mt-campaigns`。
3. 调用 `map_lobby_import_start({sourcePath, expectedKind:"collection"})`。不要传 `campaignName`/`ruleset`；内容包不创建战役。
4. 工具解析后会给出 module id、版本、包数量、条目数、素材体积与“同 moduleId 将替换旧包”的判断（以返回的 `plan` 为准）。走 App 现有审批；拒绝则零写入。
5. 返回 `{jobId, plan}` 后，用 `map_lobby_import_job` 跟进。轮询只说 `phase`/`progress`/`currentItem`/`failureCount`，完整报告在终态读。
6. 替换语义：同 moduleId 的旧包会在本次素材上传/复用完成后、新包写库前 purge（只清旧包的 meta/条目/批次，保留本次要用的资源），随后写入新包；**其它 moduleId 的包不动**，世界快照不动，可复用的素材继续复用。不要为了“更新”先删旧包——替换会自动完成，先删只会白丢素材与批次。
7. 完成后用 `map_api_call({ id: "lobbyPacksList", args: {} })` 回读库清单与新的 `revision`（`packCount` 是整库包数；有 `moduleId` 过滤时看 `total`），在报告里给出实际包名、条目数与替换结果。

> **与 `foundry_pack_build`（5e.tools / DSL 自动化包）衔接**：由 `arcane-item-update` 的 `foundry_pack_build`（`targetMode: "module_zip"`）生成的 Foundry v13 LevelDB 模块 `.zip` 已直接落在当前备团工作目录（`sourcePath`），并随回执给出 `packIdsForCampaign`（`["user-<moduleId>.classes", ...]`）。无需额外暂存或手改 `module.json`：直接传 `map_lobby_import_start({ sourcePath, expectedKind: "collection" })` + `map_lobby_import_job` 导入，再用下方 `lobbyCampaignPacksGet` + `lobbyCampaignPacksUpdate({ campaignId, expectedRevision, add: packIdsForCampaign })` 一步勾选进当前战役即可。

## 清单与条目预览（只读）

- `map_api_call({ id: "lobbyPacksList", args: { cursor?, limit? } })`：库清单，含 `revision` 与按 moduleId 分组的当前页包。默认 50 / 最大 100；`packCount` 是整库包数，`total` 才是当前过滤的命中数。报告总数、模块数、包名与条目数即可，不倾倒整份清单。
- `map_api_call({ id: "lobbyPacksList", args: { moduleId, cursor?, limit? } })`：只看某个 module 的包；判断“是否已上传/是否需要替换/整组合集删除”时用，按 `nextCursor` 翻到末页再汇总。
- `map_api_call({ id: "lobbyPackRead", args: { packId, query?, cursor?, limit? } })`：条目预览，强制分页（默认 50 / `limit` 最大 100）。一次只取一页；用 `query` 缩小范围；需要继续时带上一页返回的 `nextCursor`。不要为了“看全”把几千条一次拉进上下文，也不要逐条复述——只说命中数、首页样例与分页状态。
- 读取失败不等于空库：保留上次已知信息，明确说“读取失败”，不要让用户以为包丢了而重复上传。

## 战役选包：勾选 / 取消

1. `map_api_call({ id: "lobbyCampaignsList", args: {} })` 按名字找战役；重名且无法唯一确定时只问这一句。不要按列表顺序猜。
2. `map_api_call({ id: "lobbyCampaignPacksGet", args: { campaignId, limit: 50 } })` 读当前状态：当前页 `refs`（`missing` 标在每条引用上）、`refTotal`/`nextRefCursor`、全量 `selectedCount`/`missingCount`、内建只读组（SRD/核心来源）、SRD 两旗与 `revision`；有 `nextRefCursor` 时继续翻页收齐。
3. 用大白话说明将发生的变化：新增哪些包、取消哪些包、哪些是 missing、哪些内建组只读不可动。新增前用 `lobbyPacksList` 确认包在本人库里；不要引用别人的包。
4. 调用 `map_api_call({ id: "lobbyCampaignPacksUpdate", args: { campaignId, expectedRevision, add, remove, enabledSourcesPatch } })`：
   - `expectedRevision` 用第 2 步读到的值，原样传；
   - `add`/`remove` 是 `packId` 字符串数组；身份/归属由工具按当前会话合并，不要传对象或手填别人的 `ownerPid`；
   - 只改 SRD 2024/2014 开关时才传 `enabledSourcesPatch`，它是合并补丁，不覆盖其它字段；
   - 增量合并：未涉及的引用、missing 引用、`ownerPid`、其它 `enabledSources` 字段都保留。
5. 走 App 现有审批；成功后用回执的 `after.selectedCount` 核对计数。需要完整 `refs` 时，从首页重新调用分页 `lobbyCampaignPacksGet` 并按 `nextRefCursor` 收齐（`readback` 只有计数与来源，不要再找 `refs`/`selected`/`missing` 数组）。`packsRev` 由服务在 PUT 后恰好 bump 一次，你不需要手动写；play 端收到广播后重拉聚合内容。世界里已导入的文档不变，新选包从后续取用开始生效。
6. `expectedRevision` 过期：零写入。重新调用 `lobbyCampaignPacksGet`，把新状态重新讲给用户再走审批，不要用旧 revision 重试。

## 删除内容包

1. 先用 `map_api_call({ id: "lobbyPacksList", args: {} })` 拿最新的库 `revision`；要删整个 module 时用 `{moduleId, cursor?, limit?}` 分页读到末页（默认 50 / 最大 100），收集它的全部 `packId`。超过 100 个时按每批 ≤100 分批，每批前重新读库 revision 并走一次审批，不要写“一次提交全部”或逐包循环。
2. 讲清影响后再走 App 审批：
   - 删除的是库里的包：meta、全部条目与关联导入批次一起清理；素材按大厅的引用保护规则处理，以工具返回的清理结果为准；
   - 引用它的战役会显示 `missing`，play 聚合跳过；**已导入世界的快照不变**；
   - 引用不会自动移除；用户想清掉引用，事后再用 `lobbyCampaignPacksUpdate` 的 `remove`（另一次审批）；
   - 内建 SRD/未知来源不可删，工具会拒绝。
3. 先用 `map_api_call({ id: "lobbyPacksDeletePreview", args: { packIds, expectedRevision, campaignLimit: 50 } })` 只读汇总影响面；有 `nextCampaignCursor` 就按游标翻页。然后调用 `map_api_call({ id: "lobbyPacksDelete", args: { packIds, expectedRevision } })`，`expectedRevision` 必须是本批刚读到的库 revision。工具自动先取一次影响预览，再审批执行，不要传 JavaScript 或额外文件。每批 ≤100 个 pack，批与批之间重新读 revision 并重新审批。
4. 成功后报告实际清理结果（包/条目/批次/素材）。`expectedRevision` 过期时零写入，重读后再来；不要盲目重试。
5. 删除不推送 play 端；用户下次重拉时看到 missing 属正常现象，不要把它当故障自动补包。

## 失败处置

| 结果 | 含义与下一步 |
|---|---|
| `LOGIN_REQUIRED` | 未登录：结束本轮，请用户在右侧面板自己登录；确认后重试原操作，不用 `foundry_open` 轮询。 |
| `PROFILE_MISMATCH` / `CAPABILITY_UNAVAILABLE` | 页面不是受信大厅或 App/runtime 版本不足：重开大厅；仍不行让用户更新 ArcaneDesk。 |
| `FILE_OUTSIDE_FENCE` / `FILE_NOT_FOUND` / `FILE_NOT_REGULAR` / `FILE_EMPTY` / `FILE_CHANGED` / `FILE_NOT_READABLE` | 目录外路径直接传给了工具：按“文件边界”先自行暂存用户点名的文件，再传副本，不让用户手动复制。其它情况是文件不存在、不是普通文件、为空、读取中被改动或不可读：修正后重新调用。 |
| `TARGET_UNAVAILABLE` / `TARGET_CHANGED` / `TARGET_TIMEOUT` | 大厅页被关闭、切走或导航打断：结果未知时不重放；重开大厅后对账。 |
| `map_lobby_return` 报错 | `CAPABILITY_UNAVAILABLE` = 页面/runtime 版本不足：重开大厅或让用户更新 App；`PROFILE_MISMATCH` = 当前不是 ready 的 mtcompat 游戏页（或 URL 缺 `?campaign=`），从大厅重新打开该战役；`TARGET_CHANGED` = 面板没有落到预期大厅：不重放，先 `foundry_open` 确认当前页面再按实际情况重来；`LOGIN_REQUIRED` = 结束本轮让用户登录；`JOB_INDETERMINATE` = 结果无法确认，不要自动重放。 |
| `JOB_NOT_FOUND` | 这个 job 不在当前 App 会话里（App 重启或页面已换）：不要重放；回大厅用库清单/战役状态对账。 |
| `INPUT_INVALID` / `ABORTED` | 参数不合法或调用被取消：修正参数/报告取消；不要原样重试。 |
| `OUTPUT_TOO_LARGE` | 单次工具输出超过 32,000 字符（按 pretty JSON 计长），整份结果被扣下。不要提高上限或重试同一参数；库/条目/战役选区按 `nextCursor`/`nextRefCursor` 分页，删除预览按 `nextCampaignCursor` 分页，或用 `moduleId`/`query` 收窄。写操作 `retry:false` 且原状态已保留，先用窄读核对实际状态，不要重放写入。 |
| `REVISION_MISMATCH` | 读后状态已变（当前 revision 已变）：零写入，重新读取并把新状态重新展示、重新审批。 |
| 选包写入被拒 | 包不存在于本人库、引用了别人的包、或超过战役包数上限：照工具错误说明，不猜、不绕过。 |
| `JOB_INDETERMINATE` | 页面导航/刷新/崩溃打断：结果未知。重开大厅先用 `lobbyPacksList` / `lobbyCampaignsList` 对账，不自动重放导入。 |
| `DECLINED`（审批被拒） | 零写入。不要绕过审批重新调用。 |
| 终态 `failures` / 部分写入 | 报告失败项；不要盲目重试（替换/导入会叠数据或重复清理）。让用户在大厅里处理残留后再决定。 |

## 边界

- 内容包在库里是**不可编辑**的：改条目 = 用同 moduleId 重新上传替换，不提供单条编辑。
- 只引用本人库里的包；一期不支持引用别人的库。
- 删除不级联删战役引用，也不改写世界快照；需要清引用时单独走选包更新。
- 世界 ZIP 导入、空白战役创建与规则选择见 `arcane-mt-campaigns`（自包含，无需另读）；规则创建后不可改。
- 所有云端写入、替换与清理都在大厅服务里完成；你只按工具返回值汇报，失败时不改用其它通道。

---

<!-- target adapter: cli -->

## 领域速查

- 仅 `mtcompat` 大厅 `lobby.html`：`lobby-packs-read`、`lobby-campaigns`、`lobby-campaign-packs-get`、`lobby-campaign-packs-update`（`--dry-run`/`--yes` + `--expected-revision`）、`lobby-packs-delete`。
- 另有 `builder-source-attach` 可发布自建内容到当前战役（见 `arcane-cli-item-journal`）。
- 同 moduleId 的合集导入自带替换语义，不要先删旧包。
