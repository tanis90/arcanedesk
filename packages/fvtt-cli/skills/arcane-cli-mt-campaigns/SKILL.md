---
name: arcane-cli-mt-campaigns
description: 用 arcanedesk-cli（兼容别名 arcane-fvtt）驱动奥法地图 mtcompat 大厅：lobby-rulesets、lobby-import（世界/合集 ZIP 导入 dry-run→确认→Job）、lobby-import-job、lobby-campaigns、api-call（lobbyCampaignCreate 创建空白战役）、lobby-return（play→lobby→play）。仅奥法地图受信 lobby.html（profile=mtcompat）。先读 arcane-cli-shared；内容包/选包见 arcane-cli-mt-packs。
requires-cli: ">=0.3.1"
---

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

---

# 奥法地图大厅：战役与世界导入

本 skill 自包含大厅总则与专项流程。**任何大厅动作前读本文件即可**；当前已经是 mtcompat 大厅或游戏页时，**优先复用当前 URL 的 origin**（包括内部 dev 部署）；只有没有现成页面时才使用公共主入口 `https://arcanemap.com/`（`foundry_open` 会归一到 `/user-files/compat/lobby.html`），不要把默认域名当成必须重新打开的目标。

## 页面与登录

- 用 `foundry_open` 进入或复用受信大厅。`foundry_open` 返回 `profile`、`page.path` 与 `activatedTools`；`profile` 必须是 `mtcompat`，`page.path` 必须命中受信 compat 目录的 `lobby.html`；`activatedTools` 只表示当前产品档位的工具面，不代表大厅已登录或游戏页已就绪。大厅工具还没出现在 `activatedTools` 里时，说明页面档位不对或 App 版本不足——停下来让用户更新/重开 App，不要改用页面脚本、裸 HTTP 或旧脚本。工具激活会在下一次模型请求生效，不需要让用户再发一轮“继续”。
- 未登录（右侧出现 Keycloak 登录屏或 `LOGIN_REQUIRED`）：结束本轮，请用户直接在右侧面板登录/注册；**绝不索取密码、验证码或 token**。确认后重试原大厅操作，不用 `foundry_open` 轮询，不用 `world_status` 检查大厅，也不在 `lobby.html` 或 `/auth/**` 调用 `map_page_eval`、`foundry_screenshot`。
- 当前在游戏页（`play.html`）而任务必须进大厅时，先一句话说明“要暂时离开当前游戏、回大厅处理，完成后再回到这个战役”，再调用无参数 `map_lobby_return({})`：
  - 成功回执 `status:"completed"` 带 `from`、`to` 与真实 `returnPlayUrl`；`alreadyInLobby:true` 表示本来就在大厅，直接继续。**原样留住 `returnPlayUrl`，不要自己拼。**
  - 内部导航可能以 `NAVIGATED` 结束，这不是失败：Desktop 随后确认大厅已就绪；不要重放，也不要在确认前再调一次或改走页面脚本。`completed` 与预期 `NAVIGATED` 都只表示导航已发起。
  - 大厅动作结束后用 `foundry_open({url:returnPlayUrl})` 回到原战役；回执显示 `mtcompat` 的 `play.html` 后再继续游戏内操作。
  - `map_lobby_return` 是唯一能安全送游戏页回大厅的 typed action：不要用 `map_page_eval` 执行 `location.assign`、`ui.nav` 或任何跳转，也不要期望 `foundry_open` 放宽同源/同 pathname 幂等。它只在 mtcompat 游戏页提供；标准 Foundry 没有奥法地图大厅能力。

## 能力发现与执行分流

1. **先使用当前已激活的 Desk 工具**。模型工具列表和 `activatedTools` 是 Desk 自己的能力发现，不把 Desk 工具名写进 Map 的声明。
2. 没有合适的 Desk 工具时，用 `map_api_search` 查询 **Map 自有 API**。`map_api_call` 只接 Map 的轻量、同步、JSON action（如 `lobbyRulesetsList`、`lobbyCampaignsList`、`lobbyCampaignCreate`），**不走 `map_api_call`** 处理 JavaScript、文件、Desk 工具名或任意 action 名。
3. `action/workflow/job`：`workflow` 和 `job` 不走通用 `map_api_call`：文件 workflow 走对应专用工具，长程 job 走对应的 start/status/cancel。收到 `OPERATION_KIND_UNSUPPORTED` 时不硬试、不换 eval。
4. 游戏页的原生 Foundry 兼容面先查对应 `apiSurface` 前缀，再使用 `map_page_eval` 并读取 `touched/missing`；声明条目不是 Desk 工具名，也不是通用调用许可。

## 写入原则

- 空白创建和世界 ZIP 导入前，先用 `map_api_call({ id: "lobbyRulesetsList", args: {} })` 读取真实规则（`{id,label,system,supportLevel?}`）；规则创建后不可改。合集包上传不套用规则选择。
- 写操作沿用 App 现有审批；拒绝即零写入。先查同名、已有 id、revision 或 readRef，避免重复创建与陈旧写入。
- 成功后按实际类型回读：战役看 id/ruleset/playUrl，job 看 phase/progress/failureCount，合集与选包看 revision 和实际 refs。
- `partial/indeterminate` 不重放，先按已有 id、jobId、批次或 revision 对账；部分成功不删除、不重建，除非用户明确指定清理范围。
- 最终报告实际完成的文档、链接、权限和未完成项，不把“已发起”“已上传”或“审批通过”当成任务全部完成。

## 从空白创建战役

调用 Map 自己的 `lobbyCampaignCreate` 轻量 action。Desk 的世界导入工具不参与，不能把创建空白战役写成上传空 ZIP。

1. `map_api_call({ id: "lobbyCampaignsList", args: {} })` 读取已有战役，避免重名重复创建，并保留已有 id 供异常对账。已经存在同名战役时默认报告现有战役，不重复创建。
2. `map_api_call({ id: "lobbyRulesetsList", args: {} })` 读取当前支持的规则并让用户明确选择 `id`；不在列表中的规则不创建。
3. 用 `map_api_search` 确认它是允许通用调用的轻量 action：

   ```js
   map_api_search({
     query: "创建战役",
     prefix: "lobbyCampaignCreate",
     kind: "action",
     limit: 1,
   })
   ```

   必须找到 `id="lobbyCampaignCreate"`、`kind="action"` 的操作。`job`、`workflow` 或 `ACTION_UNKNOWN` 都不能用通用调用硬试；旧 Map 缺少 `apiOperationSearch` 时报告版本缺口，不改成裸 REST 或页面 eval。
4. 使用 Map 操作 id 与 JSON 参数创建：

   ```js
   map_api_call({
     id: "lobbyCampaignCreate",
     args: { name: "渡鸦岭", ruleset: "2024" },
   })
   ```

   `map_api_call` 只接受 Map 的轻量同步 JSON action，不接受 Desk 工具名、JavaScript、文件或导入任务。
5. 成功后检查 `status:"completed"`、战役 `id/name/ruleset` 与 `playUrl`，再用 `lobbyCampaignsList` 回读同一战役。CoC 等规则若被 Map 的创建门禁拒绝，照实报告，不绕过可用性检查。

战役名使用用户提供的名称；未起名时用“未命名战役”并在报告里说明可后续改名，不为此多问一次。

异常与完成：`partial`、`CAMPAIGN_CREATE_PARTIAL` 或 `JOB_INDETERMINATE` 不重放，用创建前的战役 id 清单与当前列表对账；部分回执带 `campaignId` 时以该 id 查询，不能只凭名称猜创建结果。创建成功但封面/规则落档等后续步骤失败时，保留已有战役并报告未完成项，不删除、不重建。从原战役来且不进入新战役时，用保留的 `returnPlayUrl` 调用 `foundry_open` 返回；用户明确要求进入新战役时才打开返回的 `playUrl`。

## 世界 ZIP 导入（`map_lobby_import_start` / `map_lobby_import_job`）

把本机 FVTT 世界 zip 交给 mt compat 大厅：大厅负责解析、素材上传、创建或复用战役、文档写入、导入批次与失败清理。**不要手写 HTTP、在页面里跑脚本或用 shell 调云端接口。**

### 用户交互预算（恒定 3 点）

1. **规则选择**（每次世界导入必需）：先用 `map_api_call({ id: "lobbyRulesetsList", args: {} })` 获取当前 VTT 实际支持的规则。用户尚未明确选择时，把返回的 `label`（必要时附 `supportLevel`）交给用户选择；战役的规则创建后不可变，不能替用户决定，也不能沿用另一个世界或上一次导入的选择。**若用户已经在提示里写明规则（如“2014 规则”“D&D 2014”“用 2024”），直接匹配返回列表的 `id` 并继续，不要停下来重复追问。**
2. **登录**（仅未登录时）：用户在右侧面板的 Keycloak 登录页自己登录。你不收账号密码、不代填、不猜测，也不把登录成功当成计划授权。
3. **导入计划确认**：`map_lobby_import_start` 生成计划后走 App 现有审批（是否弹审批卡、缺省放行完全由 App 决定）。用户拒绝即零写入。

除这三点外不再提问：世界包发现、战役命名、失败处理都有默认值，用报告交代。登录后的“继续”和审批的“可以”都不是新交互点，也不能代替规则版本选择。

### 文件边界（硬规则）

- 接受**当前备团工作目录（agent cwd）内**的 zip、Desktop 已下载并管理的镜像缓存，以及**用户明确点名的本机文件**。用户给出 cwd 之外的准确文件路径并要求导入，就是授权你读取并暂存这个文件，不再拒绝或要求用户手动复制。
- 目录外文件先检查为普通 `.zip`，再用平台原生命令复制到 cwd 内本次任务专用子目录：Windows 用 `Copy-Item -NoClobber`，macOS/Linux 用 `cp -n`。不得覆盖已有文件，复制后核对源文件与副本的字节数及 SHA-256 一致；源文件不动，副本路径写进报告。随后把**副本路径**交给 `map_lobby_import_start`，不要直接传目录外路径。
- 暂存只针对用户点名的单个文件，不扩展成整目录信任。不要扫描磁盘、复制整个目录、读取无关配置/凭据，或用 shell 直接调云端接口。工具原有的 realpath、普通文件和读取稳定性检查保持不变。
- 只接受普通 `.zip` 文件；目录形态的世界不走这条通道。路径不存在、不是普通文件、读取中被改动都由工具在写前拒绝，照实报告，零重试。

### 工具面

- `foundry_open`：打开/复用右侧大厅页。默认主入口 `https://arcanemap.com/`（工具归一到 compat 大厅）；用户已用其它受信地址时沿用，不臆造 IP、端口或分支域名。
- `map_lobby_return`：无参数，把当前游戏页送回大厅；回执给出真实 `returnPlayUrl`，导入结束后用它回原战役。
- `map_api_call({ id: "lobbyRulesetsList", args: {} })`：只读；获取当前 VTT 支持的 `{id,label,system,supportLevel?}`，每次世界导入前都要调用，不凭记忆列规则。
- `map_lobby_import_start`：唯一的世界导入写入口，入参 `{sourcePath, expectedKind?, campaignName?, ruleset, failurePolicy?}`；世界导入（含不指定 `expectedKind` 的自动识别）必须传 `ruleset`，合集包导入不需要。
- `map_lobby_import_job`：`{jobId, action:"status", waitMs?}` 或 `{jobId, action:"cancel"}`。
- `map_api_call({ id: "lobbyCampaignsList", args: {} })`：只读；核对导入后的战役与 `playUrl`。

### 主流程

1. **定位世界包**：用户点名的文件优先；在 cwd 之外时，按“文件边界”先自行暂存并核对副本，不再要求用户手动复制。未点名时只在当前备团目录用只读的 `ls`/`find` 找 `.zip`，取最近修改的，不递归扫描整块磁盘。不确定是不是世界包时不要猜，交给 `import_start` 嗅探，计划里的世界标题会让用户发现选错。
2. **打开大厅**：`foundry_open` 传入大厅地址。当前已经开着某个战役的游戏页时，先用 `map_lobby_return({})` 回大厅，不要直接 `foundry_open` 大厅地址。若右侧出现 Keycloak 登录屏，结束本轮，请用户直接在右侧面板登录/注册；用户说登录好了再继续。
3. **确认本次规则**：`map_api_call({ id: "lobbyRulesetsList", args: {} })`，把当前返回的 `label` 和支持级别展示给用户；用户已经明确选择时核对其 `id` 在返回列表中即可，不重复追问；不在列表中时不能导入，照实给出当前支持项。`world.json`、镜像简介、模组宣传、系统版本和大厅预选都不能代替用户选择，skill 自身也不预设只有 DND 2014/2024。
4. **启动导入**：调用 `map_lobby_import_start`：
   - `sourcePath` 用 cwd 内路径（相对或绝对均可，但必须在 cwd 内）；
   - `expectedKind: "world"`（用户已明确是世界包时）；不确定就不传，让工具嗅探并在计划里给出结论；
   - `campaignName` 用用户起的名字；没起名就不传，沿用世界标题，不追问。这个名字决定计划是新建还是复用同名战役；
   - `ruleset` 必须传用户本次从当前规则列表中明确选择的 `id`；工具没有默认值，省略或传列表外的值都会被拒绝，不能落入大厅预选；
   - `failurePolicy` 默认 `"abort"`。只有用户明确说“能导多少导多少”时才用 `"continue"`，并且它必须出现在批准的计划里。
   工具会先解析、生成真实计划并走 App 现有审批；返回 `{jobId, plan}` 才表示已启动。
5. **讲清计划**：把 `plan` 翻成一句话——世界名/系统版本、战役名与计划给出的 `new`/`existing` 结论（`new` 新建 / `existing` 复用同名战役）、用户选定的规则、文档与素材数量、缺失素材、失败策略。审批计划必须明确 new/existing：不存在才新建；同名且 ruleset 一致时复用并追加，ruleset 不一致会被拒绝。不要在审批之外再要一次“开始吗”。
6. **跟进任务**：用 `map_lobby_import_job` 的 `status` 配 `waitMs` 等待。轮询期间只说 `phase`/`progress`/`currentItem`/`failureCount`，不要每轮复述整份报告；完整 failures/report 只在终态或显式错误时读。
7. **收尾报告**：给出战役名、各集合写入数、素材上传数与缺失清单、失败项、跳过项（聊天记录/世界设置/世界自有 compendium 不导入），以及 `playUrl` 可点击链接。`playUrl` 以工具返回为准，不要自己拼。
8. **需要取消**：`action:"cancel"`。被接受不等于已停止和清理，继续 `status` 到终态，照实报告残留的战役/批次；不要立刻重导。

### 失败处置

| 工具结果 | 含义与下一步 |
|---|---|
| `LOGIN_REQUIRED` | 大厅未登录：结束本轮，请用户在右侧面板自己登录；确认后重试 `import_start`，不要用 `foundry_open` 轮询。 |
| `PROFILE_MISMATCH` / `CAPABILITY_UNAVAILABLE` | 页面不是受信 mt compat 大厅，或 App/页面 runtime 版本不足：重开大厅；仍不行就让用户更新 ArcaneDesk，不要降级到页面脚本或裸 HTTP。 |
| `FILE_OUTSIDE_FENCE` / `FILE_NOT_FOUND` / `FILE_NOT_REGULAR` / `FILE_EMPTY` / `FILE_CHANGED` / `FILE_NOT_READABLE` | 目录外路径直接传给了工具：按“文件边界”先自行暂存用户点名的文件，再传副本，不让用户手动复制。其它情况是文件不存在、不是普通文件、为空、读取中被改动或不可读：修正后重新调用，不沿用旧路径。 |
| `TARGET_UNAVAILABLE` / `TARGET_CHANGED` / `TARGET_TIMEOUT` | 大厅页被关闭、切走或导航打断：结果未知时不重放；重开大厅后查状态对账。 |
| `map_lobby_return` 报错 | `CAPABILITY_UNAVAILABLE` = 页面/runtime 版本不足：重开大厅或让用户更新 App；`PROFILE_MISMATCH` = 当前不是 ready 的 mtcompat 游戏页（或 URL 缺 `?campaign=`），从大厅重新打开该战役；`TARGET_CHANGED` = 面板没有落到预期大厅：不重放，先 `foundry_open` 确认当前页面再按实际情况重来；`LOGIN_REQUIRED` = 结束本轮让用户登录；`JOB_INDETERMINATE` = 结果无法确认，不要自动重放。 |
| `JOB_NOT_FOUND` | 这个 job 不在当前 App 会话里（App 重启或页面已换）：不要重放；回大厅查战役与批次状态。 |
| `INPUT_INVALID` / `ABORTED` | 参数不合法或调用被取消：修正参数/报告取消；缺少 `ruleset` 或值不在当前支持列表时，先重新读取规则列表并让用户明确选择，不要原样重试或用默认值补齐。 |
| `JOB_INDETERMINATE` | 页面导航、刷新或崩溃打断：任务结果未知。重开大厅后先用 `lobbyCampaignsList` 查战役状态，批次/库状态以大厅界面和已有结果为准，**不要自动重放**；已生成或半写入的战役请用户在右侧大厅里处理后再决定是否重导。 |
| 旧版 dnd5e（< 5.3.0）被拒 | 与大厅面板同一门：请用户在 FVTT 里把 dnd5e 系统升级到 5.3.x，打开该世界完成一次系统迁移，再重新导出 zip 后重试。没有旧 CLI/ROPC 降级通道，不要尝试本地脚本。 |
| 纯素材 zip / 非世界包被拒 | 大厅只把带 `world.json` 的世界包交给世界导入；素材包不是世界，按大厅提示处理，不硬塞。 |
| `DECLINED`（审批被拒） | 零写入。不要绕过审批重新调用，也不要把拒绝解释成技术失败。 |
| 终态 `failures` / 部分写入 | 报告失败项；不要盲目重试（会叠数据）。若这次是 `campaign.mode:"new"` 且半写入，可让用户在大厅删除这个半成品战役后重导；若是 `campaign.mode:"existing"`，不要删既有战役，报告已追加的文档与批次，让用户决定是否清理后再重导。 |

## 边界

- 批量内容包上传/替换、库清单、战役选包、删除内容包转 `arcane-mt-packs`（同样自包含大厅边界）。
- 地图图片、场景 JSON、UVTT 等场景导入转 `arcane-scene-encounter`，不从空白战役名称反推场景创建方式。
- 没有单独的 `campaignId`/合并参数，不等于永远新建：工具按 `campaignName`（默认世界标题）查同名战役；不存在才新建，同名且 ruleset 一致时复用并追加，ruleset 不一致直接拒绝。不要盲目重复导入同一战役，追加会叠文档。
- 不导入聊天记录、世界设置、世界自有 compendium packs；这些在报告中说明即可。
- 缺失素材（`icons/`、`modules/`、未随包携带）只报告，不阻断导入；超限文件按工具/服务端政策报错，不另造大小门槛。
- 非 dnd5e 世界按大厅现有映射导入，不做系统迁移；旧版 dnd5e 不迁移、直接拒绝并指引升级。
- 客户端只做读取、校验与报告；所有云端写入、替换、清理都在大厅服务里完成，你只按工具返回值汇报。

---

<!-- target adapter: cli -->

## 领域速查（v0.3.1 / revision 4）

- 仅 `mtcompat` 大厅 `lobby.html`：`lobby-rulesets`、`lobby-campaigns`、`api-call`（`lobbyCampaignCreate`）、`lobby-import-start`（`--dry-run` → `--expected-plan-sha256` + `--yes`）、`lobby-import-job`、`lobby-return`、`navigate`。
- `lobbyRulesetsList` 返回真实 `{id,label,system}`；用户已写明规则时直接匹配 `id` 继续，不重复追问。
- `lobby-return --yes` 保留 `returnPlayUrl`，回程用同一 tab id `navigate --url <returnPlayUrl> --target-id <id> --yes`。
- 内容包/选包/删除见 `arcane-cli-mt-packs`。
