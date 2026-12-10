# Arcane CLI 奥法地图适配技术方案

> 状态：草案 v2，待评审
> 范围：`packages/fvtt-cli`（`arcane-fvtt`）+ 新增 CLI skills bundle
> 基线：Desktop 0.9.0、mtcompat page runtime v0.8.0、Desktop skills r49
> 原则：CLI 无隐藏会话状态；页面/后端持有业务状态，调用方 Agent 保管回执；完整上下文走文件，LLM 只看紧凑投影；typed action 优先，`page-eval` 作为 Agent 显式能力

## 1. 目标与非目标

### 1.1 目标

让 `arcane-fvtt` 能作为独立 CLI 驱动奥法地图（mtcompat）的备团与跑团工作流：

- 识别 mtcompat 的 `play`、`lobby`、`auth` 页面，不再只认 Foundry `/game`。
- 在 play 页使用页面自带的 `__MT_AGENT_RUNTIME_SOURCE__`，通过无状态适配器支持 Desktop 已有的 prep/play 工作流。
- 提供 9 个大厅能力的 CLI 等价命令：规则列表、世界/合集导入、导入任务、战役列表、战役选包、合集库读取/删除、返回大厅。
- 提供 CLI 专用 Agent Skills，支持从对象存储拉取、校验并写入显式目录，再由调用方 Agent 安装到自己的 skill 空间。
- 对 mtcompat 不支持的 Foundry-only 命令明确报 `UNSUPPORTED_ON_MTCOMPAT`，不静默失败；Agent 可以显式决定使用 `page-eval`。
- 任意业务命令都能在全新进程中执行，只依赖当前页面、命令参数和调用方显式保留的文件/JSON 回执。

### 1.2 无状态定义

本方案中的“无状态”是指：

- CLI 不维护跨命令的 `readRef`、static/turn snapshot、`operationStore`、Job Map 或导航 epoch。
- 业务命令不读写用户级状态目录，不依赖常驻 daemon。
- 单次命令内部允许完成有界编排，例如“预检 → 读取 → 校验 → 写入 → 回读”。
- 调用方通过显式参数传回 `jobId`、`requestId`、`expectedRevision`、`expectedPlanSha256` 或文件路径。
- `readState`、完整 plan/report、完整 context 等大对象走调用方指定的文件，不默认进入 stdout，也不要求 Agent 阅读其内容。
- CLI 下载/安装 Skills 时只写显式 `--out`，不记录“当前已安装 revision”。

无状态不等于禁止单次命令内的多步操作，也不等于承诺 exactly-once。页面已接收写入但回执丢失时，只能按 action 自身能力对账，不能自动重放。

### 1.3 非目标

- 不在 CLI 内重写世界导入、合集上传、云端写入业务；继续调用大厅服务。
- 不把 Desktop 的 Pi/TypeBox 工具定义、审批卡或常驻 session 搬进 CLI。
- 不实现 CLI 侧 `readRef` 状态库、`operationStore`、Job 账本、文件锁、崩溃恢复账本或常驻 daemon。
- 不开放任意 CDP 方法，不把 Foundry `debug-eval` 当 mtcompat 的第二套 eval；mtcompat 的页面代码执行统一使用 `page-eval`。
- 不通过旧命令到新 action 的静默映射维持表面兼容。
- 不承诺跨页面、跨客户端或跨机器的 exactly-once；并发能力以页面/后端真实契约为准。
- 不把 CLI skills 和 Desktop skills 混在同一个 bundle 中发布。

## 2. 现状与差距

### 2.1 CLI 当前模型

- 目标选择只认 Foundry `/game`，见 `packages/fvtt-cli/src/foundry-runtime.ts` 的 `selectFoundryTarget`。
- 普通命令注入 SDK 自带 Foundry runtime，见 `FoundryRuntimeClient.direct`。
- `doctor` / `wait-ready` 绑定 Foundry GM、`dnd5e`、`midiQol`。
- `login` 只处理 Foundry `/join` 表单。
- 当前 CLI 已有 `battle-context` 的“完整 JSON 落文件、stdout 只给索引”模式，可复用到大输出设计。
- 当前 runtime 异常通常收敛为 `ERR_FOUNDRY_RUNTIME_EXCEPTION`；mtcompat 的 `CODE: message` 需要新增显式解析。

### 2.2 Desktop mtcompat 模型

- 页面档位与受信 origin：`apps/desktop/src/main/page-profiles.js`。
- 页面 runtime：`apps/desktop/runtime/mt-agent-runtime.js`。
- play 工具不只依赖页面 action，还依赖宿主 `FoundryServices`：
  - `readRef → readState`：`apps/desktop/src/main/foundry-services.js`。
  - static/turn snapshot 与 `actionRef → resolvedActions`：同文件及 `foundry-operation-store.js`。
  - `requestId/operationRef` 与不确定回执：`apps/desktop/src/main/foundry-operation-store.js`。
  - 本地图片读取、Chromium 解码与上传载荷组装：`foundry-services.js`、`foundry-assets.js`。
- 大厅是独立通道：`apps/desktop/src/main/mt-lobby-client.js`。
- 原生文件通道：`apps/desktop/src/main/mt-lobby-file.js`。
- 9 个 lobby 工具：`apps/desktop/src/main/lobby-tools.js`。
- Desktop 的共享串行队列和内存 Job 状态不直接适用于逐命令退出的 CLI。

### 2.3 关键差距与决策

| 维度 | CLI 现状 | 本方案 |
|---|---|---|
| 页面档位 | 只有 Foundry `/game` | `--profile auto\|foundry\|mtcompat`，按受信 URL 识别 |
| runtime | SDK 自带 Foundry runtime | play 读取页面源；缺失则 fail closed，无离线兜底 |
| play 工作流 | 直接 action 转发 | 单次调用内读取/解析/注入；`readState` 显式文件交接 |
| lobby | 无 | 独立 preflight，不经过 Foundry `/game` 或 GM 检查 |
| GM | 默认要求 GM | mtcompat 只读默认不要求；写命令固定要求 GM |
| Job | 无 | 页面任务 + `jobId` 回执；无本地记录、无软锁 |
| 并发 | 无 | 不承诺 exactly-once；以后端幂等/CAS 能力为准 |
| 输出 | 多数命令直接输出完整 JSON | 默认紧凑；完整大对象落显式文件 |
| skills | 无 | 独立 bundle；无安装状态、无缓存、无子集安装 |

## 3. 总体架构

```text
调用方 Agent / 用户
  ├─ 小回执：jobId、requestId、revision、hash、摘要
  └─ 显式文件：readState、完整 plan/report/context
          ↓
arcane-fvtt（逐命令进程，无隐藏会话）
  ├─ Page profile / target / error / output 公共层
  ├─ PlayRuntimeClient
  │    └─ 页面 __MT_AGENT_RUNTIME_SOURCE__
  ├─ PlayWorkflowAdapter
  │    └─ readState 文件、world 注入、actionRef 解析、图片适配
  ├─ LobbyClient
  │    └─ __MT_AUTH__ / __MT_LOBBY_SERVICE__ / 固定 action 白名单
  └─ NativeFileAdapter
       └─ getFileInput + DOM.setFileInputFiles
          ↓
mtcompat play / lobby 页面与大厅服务
```

### 3.1 页面档位与目标选择

profile 归一逻辑放在 CLI 内部，后续确有复用需求再抽共享包：

- `foundry`：未命中 mtcompat 的 http(s) 页面，保持现有 Foundry 行为。
- `mtcompat`：受信 origin 上的：
  - play：`/user-files/compat(?:-<slug>)?/play.html`
  - lobby：`/user-files/compat(?:-<slug>)?/lobby.html`
  - auth：`/auth/**`
- 默认受信 origin 精确为：
  - `https://arcanemap.ssskill.cn`
  - `https://arcanemap.com`
  - `https://arcanemap.cn`
- 只保留一种运维覆盖：`ARCANE_FVTT_PROFILE_OVERRIDES`，采用 Desktop 同构的 `{ "<url prefix>": "<profileId>" }`。不再增加第二个 trusted-origin 环境变量。
- `--profile` 是调用方的期望/过滤器，不是信任授权。显式指定 `mtcompat` 不能让非受信 origin 获得能力；不匹配报 `PROFILE_MISMATCH`。
- URL 只按 pathname 匹配，query/hash 不影响档位；play 的 `?campaign=` 只用于战役身份，不用于受信判定。

目标选择：

- `--target-id` 精确选择 CDP target；`--target-url` 接受 origin 或完整 URL。
- 先按命令所需的 page kind 过滤，再判断候选是否唯一，避免仅因同源同时开 play/lobby 而无条件要求 `--target-id`。
- 同类候选仍多于一个时 fail closed，不选择第一个。
- 每次写调用前重新校验当前 URL、主 frame 和 execution context；命令执行中导航不得静默切换目标。
- `tabs` 输出增加 `profile`、`page`、`trusted`；auth 页可以识别和诊断，但不派发业务 action。

### 3.2 Play runtime 与握手

1. 连接目标，读取 `window.__MT_AGENT_RUNTIME_SOURCE__`。
2. 校验源是非空函数表达式，再用现有 `Runtime.callFunctionOn` 机制装载；不记录或输出整份源码。
3. 使用 `worldInfo` 握手，调用时显式 `requireGM:false`：
   - `runtime.name === "mt-agent-runtime"`；
   - `protocolVersion >= 2`；
   - world/user/page 状态与当前 profile 一致。
4. 协议握手不替代 action 能力检查。每个命令仍受 CLI 与 runtime 双重白名单约束；`ACTION_UNKNOWN/CAPABILITY_UNAVAILABLE` 原样映射。
5. 页面无源、源无效或握手失败均报 `CAPABILITY_UNAVAILABLE`，提示升级奥法地图前端；V1 不打包 Desktop runtime 作为离线兜底。

`navigateToLobby` 是跨仓能力依赖：`origin/main` 上的 runtime 副本已是 v0.10.0（protocolVersion 4），白名单包含该 action 并薄分发到 `__MT_PLAY_EXIT__`；真实部署版本仍需 Stage 0 探针确认。线上若未提供，先在 mt-foundry-compat 补齐并同步本仓 parity，不能只用 `protocolVersion >= 2` 宣称支持。实现层的窄接口与冻结算法见 [`mtcompat-contracts.md`](./mtcompat-contracts.md)。

### 3.3 Lobby 独立 preflight

lobby 不执行 `worldInfo/doctor` 握手，也不加载 Foundry SDK preflight：

- 校验受信 origin + lobby path。
- 检查 `__MT_AUTH__`，只返回是否已登录，不读取或输出 token。
- 检查 `__MT_LOBBY_SERVICE__.dispatch`、协议版本及本次 action 所需方法。
- `lobbyRulesetsList` 保持 Desktop 的特殊路径：优先服务方法，否则读取当前部署的 `rulesets.mjs`。
- 文件导入额外检查 `getFileInput`。
- 缺少认证报 `LOGIN_REQUIRED`；缺少 runtime/service/action 报 `CAPABILITY_UNAVAILABLE`。
- lobby 命令不要求 `game`、world 或 GM。

`doctor` 按 page kind 返回不同诊断：play 返回 runtime/world/user/能力状态；lobby 返回 auth/runtime/service/文件通道状态；auth 返回 `LOGIN_REQUIRED`。`setup` 不冒充 runtime 握手工具。

### 3.4 GM 与写授权

- mtcompat 的 `doctor`、`wait-ready`、`world-info` 和只读 action 由 CLI 传 `requireGM:false`，不再要求 `--no-gm`。
- mtcompat 写命令固定 `requireGM:true`，不提供关闭 GM 的参数。既有命令在 mtcompat 写路径上收到 `--no-gm` 时必须明确拒绝，不能静默忽略；Foundry 原有 `--no-gm` 行为不变。
- mtcompat play 就绪仍为 `game.ready && game.world && game.user && play path && runtime fingerprint`。
- 新增 mtcompat 写命令必须显式 `--yes`。它表示调用方声明已完成用户确认；CLI 没有 UI，不能证明审批真实发生，因此 Skills 必须先展示实际变更摘要。
- `--dry-run` 只用于有真实 inspect/preview 语义的命令，不用一个空的“打印参数”冒充预演。
- `page-eval` 是面向 Agent 的一等能力，不设置“仅维护者”环境变量。因为它可能产生副作用，每次调用都要求受信 play、GM 和 `--yes`；不提供“声明只读”即可绕过这些要求的参数。

## 4. 无状态工作流与输出契约

### 4.1 readState 文件交接

`actorRead/sceneRead` 的 `readState` 是写守卫快照，不是合集库清单，也不包含完整 Item 文档：

- `actorRead(include=["items"])` 的 `readState.items` 包含该 Actor 全部 Item 身份；展示用 `items` 仍分页。
- `sceneRead(include=["tokens"])` 的 `readState.tokens` 包含场景全部 Token 字段和指纹；展示用 placeables 仍分页。

CLI 契约：

- `actor-read/scene-read` 默认只输出分页投影和摘要，不把 `readState` 写入 stdout。
- 需要后续编辑时显式使用 `--state-out <file>`：
  - 文件只保存完整、未截断的 `readState` JSON；
  - stdout 返回 `artifact: { path, bytes, sha256 }`；
  - 默认拒绝覆盖已有文件，原子写入，文件权限 0600。
- `actor-edit/actor-grant-items/actor-advance/scene-apply(update)` 必须通过 `--read-state <file>` 回传该快照。
- CLI 校验文件 JSON、目标身份与当前 world；runtime 继续执行字段、Item、Token 的陈旧状态守卫。
- 不得用摘要、截断 JSON 或重新读取的新快照悄悄替代原 `readState`，否则会破坏“读过什么再改什么”的保护。

CLI 在写命令的同一次调用内读取 `worldInfo`，自动注入 `{origin,id}` 并与 `readState.world` 比较；调用方无需传递 world。

### 4.2 Play 上下文与 execute-action

- `static-context/play-context` 默认返回紧凑投影；完整结果通过 `--out <file>` 落盘。
- 两者支持 `--token-uuid <uuid>` 过滤 Token、`--action-query <text>` 匹配 actionRef/action name/id，以及 `--offset/--limit` 对 Action 目录分页（默认 50、最大 100）。CLI 可在单次调用内读取完整上下文后做确定性的 Node 侧过滤，返回 `total/nextOffset`；过滤只影响 stdout，`--out` 仍保存完整原始结果。
- `execute-action` 不依赖这些展示过滤参数，始终在内部用完整上下文解析并校验 actionRef；因此 Agent 只需读取紧凑目录，不需要打开完整 artifact。
- `play-context` 只支持 `current|turn` 视图，不提供依赖 `operationStore` 的 `operation` 视图。
- `execute-action` 接受 `actionRef` 或 `actions[]`，在同一次调用内：
  1. 读取 `staticContext` 与当前 `playContext`；
  2. 将每个 `actionRef` 解析为 `resolvedActions`；
  3. 注入 `world/contextRef/turn`；
  4. 调用 `executeAction` 并返回回执。
- runtime 继续校验 world、contextRef、turn、焦点和 action 身份；上下文变化时零写拒绝。
- CLI 不向调用方输出中间 static/turn 大对象，也不保存 snapshot。
- `conditions-set` 必须显式指定 `--mode prep|combat`。CLI V1 不支持依赖 UI 提交时 Selection 快照的 `kind=selected`，要求显式 actor/token/name 选择器。

### 4.3 requestId 与不确定回执

- `actor-create/actor-edit/actor-grant-items/actor-advance/scene-apply/image-apply` 使用页面契约支持的 `requestId`，由调用方提供并在一次逻辑操作中保持稳定。
- `conditions-set/execute-action/execute-turn/page-eval` 等未提供通用 requestId 幂等恢复的命令，不伪造 `operationRef` 或 exactly-once；page-eval 即使被 Agent 标注为“只读脚本”，dispatch 后中断也按未知副作用处理。
- 写调用 dispatch 后发生超时、导航或执行上下文丢失：
  - 返回 `status:"indeterminate"` 或 `JOB_INDETERMINATE`；
  - `retry:false`；
  - 不自动重放，也不静默改用 `page-eval`。
- 只有页面明确支持 requestId 幂等恢复的 prep action，才允许在用户确认后使用同一 requestId 对账；其余情况必须先读取新状态。
- CLI 不提供 `play-context(view=operation)`，也不在本地保存 operation 结果。

### 4.4 大输出与文件纪律

新增 mtcompat/lobby 命令遵循：

- stdout 默认只含摘要、计数、哈希、游标和小回执。
- 完整 plan、report、context、预览通过 `--out <file>` 写入调用方指定文件；stdout 返回 `artifact`。
- 默认 stdout JSON 上限为 32 KiB。超限且没有 `--out` 时报 `OUTPUT_TOO_LARGE`，不得静默截断后继续工作流。
- `OUTPUT_TOO_LARGE` 主要用于读取和 dry-run。写命令的回执必须投影为稳定的小 JSON；承诺写后完整回执的命令必须在 dispatch 前创建并校验 staging/目标路径，若 dispatch 后落盘/格式化失败，仍须返回包含 `action/requestId/status/retry` 的最小真实回执，并单独报告 artifact 错误，不能谎报未写入。
- 所有 artifact 默认拒绝覆盖已有文件；调用方使用唯一文件名，避免把新旧 readState/plan/report 混用。
- `planSha256` 基于完整、确定性、规范化后的 plan 计算：对象键排序、数组保持顺序、无多余空白；`preparationId`、时间戳等每次 inspect 会变化的字段不得进入哈希 plan。
- 若服务无法生成稳定 plan，Stage 0 先修服务契约；不得用展示摘要的哈希替代完整计划哈希。
- 文件只输出调用方传入的路径形式，不输出 realpath；其他结果中的完整本地路径继续脱敏。
- ZIP 字节、图片 base64、token、`preparationId`、完整 `readState` 不得进入 stdout、日志或模型结果。
- `page-eval` 的脚本与结果遵循同一输出纪律：脚本不写日志，结果递归脱敏已知凭证字段，大结果只能落 `--out`；脱敏不能替代 Agent 对脚本副作用的判断。
- 图片 base64 只允许作为 CLI 内部传给页面固定上传适配器的载荷，不得出现在命令行参数、日志或回执。

### 4.5 通用输出与错误

新增 mtcompat/lobby 命令成功输出：

```json
{ "ok": true, "data": {}, "meta": { "profile": "mtcompat", "page": "lobby", "action": "..." } }
```

失败输出：

```json
{ "ok": false, "error": { "code": "...", "message": "...", "details": {}, "retry": false } }
```

- `retry:false` 只在相应写调用已 dispatch 且结果不确定时出现在 `error` 中；普通输入校验失败不携带该语义。
- Foundry 既有命令的输出形状保持不变；新命令统一使用上述 envelope。
- 预期页面错误统一解析 `CODE: message`，不再以裸 `ERR_FOUNDRY_RUNTIME_EXCEPTION` 代替稳定错误码。
- 稳定错误码至少覆盖：
  - `PROFILE_MISMATCH`、`TARGET_UNAVAILABLE`、`TARGET_CHANGED`、`TARGET_TIMEOUT`
  - `LOGIN_REQUIRED`、`CAPABILITY_UNAVAILABLE`、`UNSUPPORTED_ON_MTCOMPAT`
  - `READ_REF_INVALID`、`READ_REF_STALE`、`WORLD_CHANGED`
  - `STATIC_CONTEXT_REQUIRED`、`STATIC_CONTEXT_STALE`、`TURN_CHANGED`
  - `JOB_INDETERMINATE`、`JOB_NOT_FOUND`
  - `REVISION_MISMATCH`、`PLAN_CHANGED`、`OUTPUT_TOO_LARGE`
  - `FILE_OUTSIDE_FENCE`、`FILE_NOT_FOUND`、`FILE_NOT_REGULAR`、`FILE_EMPTY`、`FILE_CHANGED`
  - `INPUT_INVALID`、`ACTION_FORBIDDEN`、`ABORTED`
- 该清单允许按真实页面契约扩展，但不得把未知错误都折叠成同一个泛化异常。

## 5. Lobby 命令

9 个命令对应 Desktop 的 9 个 lobby tools，但内部按实际通道分发，不要求全部经过同一 runtime：

| CLI 命令 | 通道/action | 行为 |
|---|---|---|
| `lobby-rulesets` | 服务方法或 `rulesets.mjs` | 当前部署支持的规则列表 |
| `lobby-campaigns` | `lobbyCampaignsList` | 当前用户可见战役 |
| `lobby-import-start` | 文件绑定 + `lobbyImportInspect/Run` | 世界/合集导入 |
| `lobby-import-job` | `lobbyImportStatus/Cancel` | 查询/取消任务，不依赖本地记录 |
| `lobby-campaign-packs-get` | `lobbyCampaignPacksGet` | 读取选包与 revision |
| `lobby-campaign-packs-update` | Get + `lobbyCampaignPacksUpdate` | 增量更新并回读 |
| `lobby-packs-read` | `lobbyPacksList` / `lobbyPackRead` | 合集库清单/条目分页预览 |
| `lobby-packs-delete` | List + DeletePreview + `lobbyPacksDelete` | 预览后删除并回读 |
| `lobby-return` | play 扩展 `navigateToLobby` | play → lobby，确认就绪后返回回程 URL |

公共规则：

- 复杂参数使用 `--json <json>`、`--json @file.json` 或 `--json @-`；`-` 不是 stdin 标记。
- 9 个命令中，只有实际写入、取消和导航必须 `--yes`；规则、战役、选包读取、合集读取和 Job 状态查询均不得携带该参数。
- 完整结果通过 `--out` 落盘时，stdout 始终保持紧凑。
- 写后回读失败不把已成功的写入改报“未执行”；回执必须区分写入结果与回读结果。

### 5.1 导入：dry-run 与正式执行绑定

导入输入沿用 Desktop 的公共语义：

- world：`sourcePath`、`ruleset` 必填，`campaignName/expectedKind/failurePolicy` 可选；
- collection：`sourcePath`、`expectedKind:"collection"`，调用 runtime 前归一为内部 `module`；
- world 的 ruleset 必须来自 `lobby-rulesets` 并由用户明确选择，不使用默认规则。

流程：

```text
lobby-import-start --dry-run --json @import.json --out plan.json
  → 规则检查 → 文件围栏/hash → 绑定真实 File → inspect
  → 完整 plan 落文件，stdout 返回摘要 + planSha256
  → 不调用 Run

lobby-import-start --yes --expected-plan-sha256 <hash> --json @import.json
  → 重新执行规则/文件/绑定/inspect
  → 比较完整 planSha256
  → 一致后使用本次 preparationId 调用 Run
  → 返回 jobId；可选 --wait 同进程轮询
```

- `--dry-run` 与 `--yes` 互斥；正式导入必须提供 `--expected-plan-sha256`。
- 重新 inspect 的计划不一致报 `PLAN_CHANGED`，`jobStarted:false`，零写入。
- `preparationId` 只存在于单次进程内，不进入输出或跨进程状态。
- `--wait <seconds>` 默认 0，范围 1–600（显式传入时）；只影响当前进程是否等待，不改变 Job 的页面生命周期。

### 5.2 Job：回执驱动，无本地账本

```text
lobby-import-start --yes ...
  → { jobId, planSha256, target: { id, urlDigest } }

lobby-import-job --job-id <id> --expected-url-digest <digest>
  --action status --target-url <lobby-url> [--target-id <id>] [--wait] [--out report.json]
```

- `urlDigest` 由 CLI 对规范化后的 `{ origin, pathname, campaign? }` 做 SHA256；算法在 Stage 0 冻结，play 的 campaign 只取 `?campaign=`，lobby 不添加 world id。
- CLI 不写 Job 记录，不扫描“进行中任务”，不提供 `--force` 或 `IMPORT_IN_PROGRESS` 软锁。
- status/cancel 直接调用当前 lobby 的对应 action；调用方必须把导入回执中的 `urlDigest` 作为 `--expected-url-digest` 回传，当前页面不一致时零写拒绝。
- 不依赖 `targetId + loaderId` 的历史记录。`target.id` 仅作为同浏览器会话的消歧提示，不作为恢复依据。
- 服务明确返回不存在时为 `JOB_NOT_FOUND`。
- 页面导航、刷新、崩溃导致原 lobby 文档消失时，不自动重开页面查旧任务，更不重新导入。
- status 是只读调用：导航/目标问题返回 `TARGET_CHANGED/TARGET_UNAVAILABLE`；服务返回 indeterminate 时才为 `JOB_INDETERMINATE`。
- cancel 是写调用：`--yes` 后才 dispatch；dispatch 后结果不确定为 `JOB_INDETERMINATE + retry:false`。
- “cancel accepted”不等于任务停止；Skills 必须继续 status 到终态。
- status 查询本身成功时 `ok:true`，任务结果由 `phase/terminal` 表达；等待到终态 failed/cancelled 时，start/wait 路径返回 `ok:false` 和稳定任务错误码。等待超时仍为非终态时返回当前状态，不伪造成功或失败。
- 终态完整 report/failures 通过 `--out` 输出；stdout 只给 phase、进度、计数和少量样例，不能只保留前 50 条失败当作完整报告。

并发边界：

- 页面“每页一个活动导入”只约束同一 lobby 文档。
- CLI 不承诺跨 tab、跨客户端防双写。若业务需要硬保证，应新增后端幂等键或条件写，而不是后续用本机文件锁冒充解决方案。
- 本地 `dispatching` 账本和 prune 均不在 V1/V2 默认范围；只有出现明确恢复产品需求时另立方案。

### 5.3 选包与合集删除

- update/delete 都要求 `expectedRevision`。
- CLI 在同一次调用内重新 Get/List 并比较 revision；不一致报 `REVISION_MISMATCH`，在 preview/write 前零写退出。
- `--dry-run` 只执行读取、revision 比较和可用的 preview/校验；`--yes` 才写。
- 写后分别回读当前选包/合集库，并返回真实 revision。
- `expectedRevision` 是读模型指纹，不假装后端已有 CAS；跨客户端仍存在“最后读取 → 写入”的竞态窗。

### 5.4 合集条目预览与 2000 条包示例

合集导入与 `actorRead/sceneRead.readState` 无关：

- ZIP 始终走磁盘 File 和页面 Blob 管线，不整包读入 Node，也不进入 LLM。
- inspect 默认只输出 `kind/entryCount/assetCount/planSha256` 等摘要。
- `lobby-packs-read` 不传 `packId` 时列合集库；传 `packId` 时按 `query/cursor/limit` 预览条目，`limit` 最大 50。
- 2000 条合集的一页仍是最多 50 条，Agent 不应为导入或验收默认遍历至少 40 页。
- 导入成功后先核对 `entryCount/successCount/failureCount`，再按 query 抽查；需要完整结果时读 `--out` 文件，而不是把 2000 条展开到模型上下文。
- 如果某个 Actor 本身有 2000 个 Item，才使用 `actor-read --state-out` 控制 `readState` 输出；两者不得混为同一状态模型。

### 5.5 返回大厅与回 play

`lobby-return`：

1. 仅接受受信 play/lobby；play 必须带非空 `?campaign=`。
2. 保存当前 play URL 作为 `returnPlayUrl`，不根据 world id 猜测。
3. 调用页面 `navigateToLobby`；预期的 CDP 导航中断不是可重放失败。
4. 有界轮询受信 lobby 的 auth/runtime/service，全部就绪后才返回成功。
5. 返回 `{ status, from, to, returnPlayUrl }`；已在 lobby 时完成 preflight 后返回 `alreadyInLobby:true`。
6. 到达 auth 报 `LOGIN_REQUIRED`，到达非受信/错误页面报 `TARGET_CHANGED`；无法确认最终结果时报 `JOB_INDETERMINATE`，均不自动重放。
7. 该导航协议不自动改用 `page-eval` 或裸 `location` 赋值，也不自动重试；Agent 另行显式使用 `page-eval` 不受此限制。

`navigate --url <url> --yes` 是 P0 的受限导航命令：

- 只允许受信 mtcompat play/lobby/auth URL，不作为通用 Foundry 导航器。
- 用于携带 `returnPlayUrl` 回 play；导航后等待对应 ready 状态。
- 不承诺“浏览器绝不发生重定向”；最终页面必须重新通过受信 URL、档位和 preflight 校验，未通过则不继续派发业务 action。

## 6. Tool 适配清单

优先级：

- **P0**：profile/target/error/output、`tabs`、`doctor`、`wait-ready`、`navigate`、`page-eval`、9 个 `lobby-*` 命令，以及下列 play/prep 主链路。
- **P1**：本地图片上传、`api-surface`、进一步的大输出体验优化。
- **不做**：旧命令静默兼容映射、通用 `schema` 命令、CLI 侧 operation/job 状态库、任意 CDP 方法执行器。

### 6.1 连接与诊断

| 命令 | mtcompat 处理 |
|---|---|
| `tabs`（改造） | 增加 profile/page/trusted；保留原有 Foundry 标记 |
| `doctor`（改造） | play/lobby/auth 分型诊断；不要求 dnd5e/midiQol；只读不要求 GM |
| `wait-ready`（改造） | play 按档位就绪；lobby 等待 auth/service；不把 GM 当 readiness |
| `login`（保持） | mtcompat 上报 `LOGIN_REQUIRED`，由用户在浏览器完成 Keycloak 登录 |
| `navigate`（新增） | 受限 mtcompat 导航，必须 `--yes`，导航后重新预检 |
| `page-reload`（保持） | mtcompat 上报不支持；不悄悄改用 navigate/eval |

### 6.2 Prep typed commands

| 命令 | action | 无状态适配 |
|---|---|---|
| `content-search` | `contentSearch` | 分页紧凑输出 |
| `scene-read` | `sceneRead` | `--state-out` 保存完整 readState |
| `scene-apply` | `sceneApply` | update 需要 `--read-state`；create 注入 world/requestId |
| `image-apply`（P1） | `imageApply` | dataPath 优先；sourcePath 走文件围栏、固定 Chromium 解码和内部上传载荷 |
| `scene-import`（P1） | sceneImport | 奥法地图"地图描述"原生导入的 Agent 入口：Foundry 场景 JSON / UVTT / 纯图片三格式，扩展名判型；纯图片经同一解码/上传适配器；update 需 `--read-state`；换底图优先用它而非 `scene-apply` |
| `conditions-set` | `conditionsSet` | 显式 mode；CLI 注入 world，不支持 selected 选择器 |
| `actor-read` | `actorRead` | `--state-out` 保存完整 readState |
| `actor-create` | `actorCreate` | 注入 world；要求调用方 requestId 和明确 name |
| `actor-edit` | `actorEdit` | 需要 `--read-state`；注入 world/requestId |
| `actor-grant-items` | `actorGrantItems` | 需要 `--read-state`；注入 world/requestId |
| `actor-advance` | `actorAdvance` | 需要 `--read-state`；注入 world/requestId |
| `compendium-browse` | `compendiumBrowse` | 保持分页，不展开无界文档 |
| `advancement-plan` | `advancementPlan` | 只读计划；完整结果可落文件 |

本地图片 P1 的边界：

- 仅支持 Desktop 已定义的 PNG/JPEG/WebP，最大 32 MiB（runtime 与 Desktop 的真实上限）；格式由字节魔数判定并在页面 Chromium 真实解码，不信任文件扩展名。设计与流程见 [`image-upload-design.md`](./image-upload-design.md)。
- 使用 CLI 持有的固定 Chromium 表达式调用 `createImageBitmap` 校验尺寸，不接受模型代码。
- 页面上传通道或凭据不可用时返回 `CAPABILITY_UNAVAILABLE`；未通过真实图片上传验收前，不宣称 sourcePath 已完成支持。
- Scene 的本地背景图复用同一适配器；不提供独立 `asset-upload` 别名。

### 6.3 Play typed commands

| 命令 | action | 无状态适配 |
|---|---|---|
| `static-context` | `staticContext` | 默认紧凑，完整内容 `--out` |
| `play-context` | `playContext` | 仅 current/turn；完整内容可 `--out` |
| `execute-action` | `executeAction` | 单次调用内解析 actionRef、读取上下文并注入 world |
| `execute-turn`（已有） | `executeTurn` | mtcompat 上要求 GM 和 `--yes`，保留 typed interruption 回执并紧凑输出 |
| `conditions-set` | `conditionsSet` | 显式 prep/combat；不依赖 UI selection |
| `battle-context` / `turn-context`（已有） | `battleContext` / `turnContext` | 保留旧回合协议；mtcompat 完整内容仅通过显式 `--out`，不自动写 `.tmp`；Foundry 原行为不变 |
| `page-eval` | `pageEval` | Agent 显式执行页面 async 函数体；统一授权、脱敏、输出和中断语义 |
| `api-surface`（P1） | `apiSurface` | 支持面查询；完整结果可落文件 |

`page-eval` 的调用契约：

```bash
arcane-fvtt page-eval --script @script.js --yes [--target-url <play-url>] [--out result.json]
```

- `--script` 只接受 `@file.js` 或 `@-`，避免 shell 引号改写和脚本进入进程参数；CLI 读取后作为 `pageEval.code` 传入页面，不记录脚本。
- 不需要额外环境变量或 `--allow-eval`；每次都必须显式 `--yes`，由 Agent 判断用途并与用户确认潜在副作用。
- completed 返回 `value/touched/missing` 的紧凑投影；完整 receipt 通过 `--out` 落盘。rejected 映射页面返回的稳定错误码。
- CDP dispatch 后超时、导航或上下文丢失均按未知副作用返回 indeterminate、`retry:false`，不因为脚本自称只读而自动重试。
- 该能力允许 Agent 补齐 typed action 尚未覆盖的诊断、维护和工作流；Skills 应优先使用稳定的 typed action，但可以把 `page-eval` 作为显式工作路径，而不是自动重试失败命令的隐藏兜底。

`debug-eval` 在 mtcompat 上返回 `UNSUPPORTED_ON_MTCOMPAT`。Foundry 的 `debug-eval` 继续保留原环境变量门禁；mtcompat 只维护 `page-eval` 这一统一页面执行入口，不开放任意 CDP 方法。

### 6.4 既有命令在 mtcompat 上的处理

以下命令不做静默参数/语义转换，统一返回 `UNSUPPORTED_ON_MTCOMPAT` 和 `alternatives`：

| 既有命令 | 明确替代 |
|---|---|
| `actor-search` | `content-search` |
| `actor-get` | `actor-read` |
| `actor-update` | 使用新 `actor-edit` 契约和 `--read-state`；旧 `actor-edit` 参数不符新契约时返回 `INPUT_INVALID`，不静默转换 |
| `actor-create-from-compendium` | `actor-create`，显式提供 source/name |
| `actor-add-items` / `actor-add-items-from-compendium` | `actor-grant-items` |
| `actor-set-image` | `image-apply`（P1） |
| `use-action` | `execute-action` |
| `apply-token-state` | 分别调用 `actor-edit` 与 `conditions-set`，不自动合并写 |
| `scene-snapshot` / `combat-snapshot` | `scene-read` / `play-context`，输出契约重新设计 |
| `create-token` / `delete-token` | `scene-apply` 的 token layout |
| `start-combat` / `next-turn` | 页面原生战斗入口；已有战斗用 `execute-action`/`execute-turn` |
| `actor-export/import`、迁移/双语同步、QA/Token 维护命令 | V1 无 mtcompat 等价能力 |
| `asset-upload` | `image-apply`（P1），不是任意素材上传 |
| `debug-eval`、`profile-execute-turn` | 不支持；页面代码执行使用显式 `page-eval` |

Foundry 上这些命令保持原行为。mtcompat 上只有本方案明确列出的命令可用。

## 7. 文件围栏与原生 File 通道

- 导入只允许 cwd 或 `--allow-root` 显式授权根内的普通 `.zip`；P1 图片只允许 PNG/JPEG/WebP，最大 10 MiB。
- 对文件和允许根分别 `realpath`；根不存在/不可解析时 fail closed，不回退到未解析路径。
- 校验普通文件、非空、size、mtime 和流式 SHA256；读取期间变化报 `FILE_CHANGED`。
- 导入顺序固定为：本地校验 → lobby preflight → `getFileInput` → `DOM.setFileInputFiles` → inspect。
- CDP 表达式和命令由 CLI 固定持有；模型只提供路径和 typed 参数，不能提供代码或任意 CDP 方法。
- inspect 使用本地计算的 filename/size/sha256，并以页面实际绑定的 File 为最终校验依据。
- `preparationId` 不输出；不把文件字节、base64、完整本地路径写入结果。
- 大包继续由页面 Blob 分块和惰性解压处理；CLI 不增加整包 `readFile/arrayBuffer` 主通道。

## 8. Skill 适配

### 8.1 为什么不能直接抄 Desktop skill

- Desktop 的 `foundry_open`、typed tools、审批卡、panel、mode、内存 Job 和安装目录假设在 CLI 中不存在。
- CLI Skills 只使用 `arcane-fvtt` 命令、显式 `--yes`、文件/回执交接和调用方 Agent 的对话确认。
- 可以复用工作流顺序、安全底线、错误语义和验收场景；不能复制工具名、环境变量、审批假设或状态生命周期。

### 8.2 Skill 列表

第一版 6 个 skill，全部放在 `packages/fvtt-cli/skills/` 并作为完整 bundle 交付：

| Skill | 作用 |
|---|---|
| `arcane-cli-shared` | 安装/连接/认证/profile/输出/文件交接/错误码/安全规则；所有任务必装 |
| `arcane-cli-mtcompat-lobby` | 规则、世界导入、Job、战役、返回大厅 |
| `arcane-cli-mtcompat-packs` | 合集预览、选包、删除、revision |
| `arcane-cli-mtcompat-prep` | 搜索、建卡/升级、角色/场景编辑、readState 文件交接 |
| `arcane-cli-mtcompat-play` | static/play context、execute action/turn、conditions、显式 `page-eval` |
| `arcane-cli-troubleshooting` | 登录、profile、能力缺失、indeterminate、文件和输出错误 |

可选 P1 的 mods/D&D rules skill 不阻塞本方案。

### 8.3 Skill 内容契约

每个 skill 包含：

- frontmatter：`name`、`description`、提示性的 `requires-cli`；真正的版本门禁使用 manifest `minCliVersion`。
- 安装后先运行 `arcane-fvtt setup --json`，业务操作前再运行 `arcane-fvtt doctor --target-url ...`；setup 不宣称完成 runtime 握手。
- 命令写全 `--json @file`、`--target-url`、`--dry-run/--yes`、`--expected-plan-sha256` 等关键参数。
- 写前展示实际变更摘要；`--yes` 不能代替用户确认。
- `readState` 只传文件路径，不复制进对话；禁止 `cat` 完整 artifact。
- 大合集默认只看计数、 query 抽查和分页预览；不默认遍历所有条目。
- 错误表至少覆盖 `LOGIN_REQUIRED`、`CAPABILITY_UNAVAILABLE`、`REVISION_MISMATCH`、`PLAN_CHANGED`、`JOB_INDETERMINATE`、`UNSUPPORTED_ON_MTCOMPAT`。
- 不接收密码、验证码、token；indeterminate 不自动重放。
- typed action 优先，但允许 Agent 根据任务显式使用 `page-eval` 补齐诊断、维护或未覆盖工作流；不得用它自动重放刚失败的命令，也不提供任意 CDP 方法。
- `page-eval` 脚本通过 `@file/@-` 传入，大结果落文件；可能产生副作用时先向用户说明并取得确认，不在对话或日志中展开脚本和凭证。
- 不引用 Desktop 工具名，不维护另一套“当前安装 revision”状态。

### 8.4 Bundle 与 npm baseline

```text
<cliSkillsRoot>/latest.json                 # { schemaVersion, revision }
<cliSkillsRoot>/<revision>/manifest.json    # { schemaVersion, revision, minCliVersion, bundle, files }
<cliSkillsRoot>/<revision>/bundle.tar.gz    # packages/fvtt-cli/skills 全量
```

建议 OSS 根：

- cn：`https://arcane-package.oss-cn-beijing.aliyuncs.com/desktop/arcane-desk/cli-skills`
- intl：`https://dl.arcanedesk.app/desktop/arcane-desk-intl/cli-skills`

- CLI 按 `ARCANE_REGION`/构建 region 选择根，允许 `--skills-base-url` 或 `ARCANE_CLI_SKILLS_BASE_URL` 覆盖；仅 HTTPS，精确 loopback 可用于联调。
- npm 包的 `files` 加入 `skills/`，同时携带 bundle.json 和 baseline manifest，供显式 `--offline` 校验。
- 两个 region 独立指针、同一份中文单源树；远端 revision 内容不可变。
- 发布脚本新增独立入口，可复用 Desktop 发布脚本中的纯函数；npm CLI 运行时不得依赖 Desktop 源码。

### 8.5 setup 与 skill 子命令

只保留三个入口：

```bash
arcane-fvtt setup --json
arcane-fvtt skill list [--json] [--offline]
arcane-fvtt skill pull --out <dir> [--revision <n>] [--offline] [--update]
```

删除 `skill install/status/package`、缓存、`--refresh`、`--skill` 子集过滤和 `installedRevision`。

`setup --json` 输出示意：

```json
{
  "ok": true,
  "cli": { "version": "0.2.0", "node": "24.x" },
  "cdp": { "reachable": true, "tabs": 2, "foundry": 0, "mtcompat": 1 },
  "skills": {
    "source": "https://arcane-package.oss-cn-beijing.aliyuncs.com/desktop/arcane-desk/cli-skills",
    "latestRevision": 3,
    "bundledRevision": 3,
    "minCliVersion": "0.2.0",
    "pullAllowed": true
  },
  "next": {
    "pull": "arcane-fvtt skill pull --out .arcane-cli-skills",
    "doctor": "arcane-fvtt doctor --target-url <mtcompat-url>"
  }
}
```

`skill pull` 语义：

- 默认联网，依次校验 pointer、manifest、bundle；没有自动网络失败回退。
- `--offline` 只使用 npm baseline；显式 `--revision` 与 baseline 不一致时拒绝。
- 默认 `--out` 必须不存在或为空；`--update` 仅允许覆盖带有有效 Arcane manifest 的目录，拒绝降级和无关文件。
- 下载、解压和逐文件校验全部在 staging 完成，再原子替换；失败保留旧目录。
- 输出完整 bundle 和 `.arcane-skill-manifest.json`，不做子集安装。
- 校验包括 HTTPS、禁 redirect、15s 超时、pointer/manifest/bundle 大小上限、解压总大小/条目数、tar 路径安全、拒绝符号链接和逐文件 SHA256。
- 这里是完整性校验，不宣称发布者签名；如未来增加签名，需另立密钥与验签契约。
- 安装目录权限 0700、普通文件 0600；不执行下载的脚本。

### 8.6 Agent 自己安装

```text
Agent 运行 setup --json
  → skill pull --out .arcane-cli-skills
  → CLI 验证并交付完整 bundle
  → Agent 将完整 skill 树（至少包含 shared 及所需 skill）复制到自己的 skill 空间
  → Agent 自己决定加载哪些 skill、如何保留 revision
```

CLI 不猜测 `.claude/skills`、`.codex/skills`、`.kimi/skills`，也不写 Agent 私有目录。由于 CLI 不跟踪手动安装，后续不再提供 `skill status`。

## 9. 实施阶段

| 阶段 | 内容 | 估算 |
|---|---|---:|
| 0 | 冻结 profile/命令/错误/文件 schema；核对 navigateToLobby 部署；确认 plan 稳定性与图片通道 | 1–2 人日 |
| 1 | 最小 fake CDP 页面桩、公共 output/error、Play runtime、readState/artifact、prep/play 只读与写适配 | 8–10 人日 |
| 2 | Lobby 独立通道、原生 File、9 命令、plan hash、navigate/return | 8–11 人日 |
| 3 | 6 个 Skills、setup/list/pull、发布脚本 | 4–6 人日 |
| 4 | 扩展 fake CDP 场景（大输出、2000 条、断连/indeterminate）、真实导入/选包/删除/往返验收 | 5–6 人日 |
| 合计 | 不含后端新增幂等/CAS；跨仓缺失能力另计 | 26–35 人日 |

### 9.1 测试策略：fake CDP 先行

- **假的远端，CLI 真实。** 端到端测试不 mock `CdpSession` 或 `send`，而是起本地 fake 端点，让真实 CLI 入口（argv → runtime → 真实 WebSocket → 输出/落盘）跑完整链路；纯函数继续直接单测。只 mock `send` 会绕过协议层的 pending map、事件分发、超时和失败关闭，正是当前测试最薄的地方。
- **最小 `FakeCdpServer` 随 Stage 1 交付**，放在测试工具目录、不进 dist，接口由主代理冻结后再分给 Stage 2/3 的子代理扩展：
  - `http` 服务提供 `GET /json/list`，返回带 `webSocketDebuggerUrl` 的 target；`ws` 作为 devDependency 提供 `/devtools/page/<id>` WebSocket 服务端（`CdpSession` 用 Node 内置 `WebSocket`，只有客户端）。
  - 按 `{id, method, params}` 分发，覆盖 `Page.enable`、`Runtime.enable`、`Runtime.callFunctionOn`、`Page.getFrameTree`、`Page.navigate`、`Page.reload`、`DOM.getDocument`、`DOM.querySelector`、`DOM.setFileInputFiles`，并能主动推送 `Runtime.executionContext*` 与 `Page.frameNavigated`。
  - 页面模型用 `node:vm` 沙箱提供 `location`、`__MT_AGENT_RUNTIME_SOURCE__`、`__MT_AUTH__`、`__MT_LOBBY_SERVICE__` 等 globals；`Runtime.callFunctionOn` 与 `page-eval` 真的在沙箱里执行传入的函数体，不按表达式字符串查表，避免 CLI 侧重构表达式就让假页面失效。
  - 故障注入：dispatch 后断连、延迟、超大结果、导航/上下文销毁、非 GM 页面、无 `game` 的 lobby 页。
  - 假页面的 action/schema 必须对照本仓 `apps/desktop/runtime/mt-agent-runtime.js` 与 lobby service 的真实契约编写；Stage 0 探针和 M4 真实环境跑通后若有漂移，以真实部署为准回填假页面。
- **TDD 节奏。** 每个 Stage 先写失败的场景测试（命令 → fake page → 期望 stdout/文件/退出码），再实现到通过。子代理在同一个 fake CDP 之上扩展自己的场景，不得各自在 `CdpSession` 层另造一套 mock。
- **覆盖分工。** CI 只跑 fake CDP；真实部署验收（§10.3、§10.4）手动或半自动执行，不进 CI。

后续硬化优先级：

1. 真实出现跨客户端写冲突时，推动后端幂等键/CAS。
2. 真实出现恢复产品需求时，再评估 Job/operation 对账协议。
3. 不把本机文件锁、dispatching 账本或 prune 当作第一版并发/恢复的默认补救。

## 10. 验收

### 10.1 Tool 与无状态

- 在全新进程、无用户级业务状态目录下完成：
  - `actor-read --state-out → actor-edit --read-state`；
  - `scene-read --state-out → scene-apply(update) --read-state`；
  - `static/play context → execute-action`；
  - `lobby-rulesets → import dry-run → import --yes → status`。
- 业务命令除调用方显式 `--out/--state-out` 外不创建状态文件；重复执行不依赖前次进程 Map。
- `tabs/doctor/wait-ready` 正确区分 play/lobby/auth；非 GM 只读可用，写命令仍要求 GM。
- `world-info/content-search/actor-read/scene-read` 等只读命令在 mtcompat play 可用。
- `execute-action/conditions-set/actor-*` 写命令返回真实 typed 回执；dispatch 后不确定时 `retry:false`。
- 旧 Foundry-only 命令在 mtcompat 上返回 `UNSUPPORTED_ON_MTCOMPAT`，没有静默 eval 降级或裸 CDP 异常；Agent 可以按 §6.3 显式调用 `page-eval`。
- `page-eval` 分别覆盖 completed、rejected 和 dispatch 后 indeterminate：脚本不写日志，结果脱敏，大结果落文件，缺少 `--yes`/GM 时拒绝，中断后不自动重试。
- Foundry 既有命令回归不受 profile 改造影响。

### 10.2 大输出与文件

- 使用包含 2000 个 Item 身份的 Actor、大 Token 场景和长 Action 目录测试：
  - `readState` 文件完整，后续写入的陈旧校验有效；
  - stdout 不超过 32 KiB，且不含完整 `readState`；
  - `--token-uuid/--action-query/--offset/--limit` 能在不读取完整 artifact 的情况下定位并执行 actionRef；
  - 文件缺失/损坏/目标不匹配时在写入前拒绝。
- 使用 2000 条目合集包测试：
  - ZIP 字节和全部条目不进入 stdout/LLM；
  - inspect 只输出计数和 `planSha256`；
  - 条目预览每页最多 50 条；
  - 完整终态报告可落文件，失败条目不被静默裁掉；
  - 计数和 query 抽查正确，不要求遍历 2000 条才验收。
- 超过 stdout 上限时明确报 `OUTPUT_TOO_LARGE`，不输出半截 JSON。

### 10.3 Lobby 与 Job

- 9 个 lobby 命令全部跑通世界导入、合集替换、选包、删除和 play → lobby → play 往返。
- dry-run 不启动任务；正式执行重新 inspect 后，计划一致才 Run。
- 文件、规则、目标或完整 plan 改变时返回 `PLAN_CHANGED`，`jobStarted:false`。
- 进程退出后，用 `jobId + expected-url-digest + target-url` 能在同一 lobby 文档查询同一任务；无需本地记录，错误目标/页面不能查询或取消。
- 页面导航/刷新后不自动重放；status/cancel 按各自读写语义返回稳定错误。
- 取消后继续 poll 到终态，不把 accepted 当停止。
- 同页活动导入约束按真实服务验收；跨 tab/跨客户端只验证“不自动重试、错误诚实”，不虚构“绝不双写”。

### 10.4 Skill

- `setup --json` 不输出不存在的 `installedRevision`，能区分 latest、bundled 和 `pullAllowed`。
- `skill list` 能列出 6 个 skill 及来源 revision。
- `skill pull --out` 落盘后逐文件 SHA256 与 manifest 一致，默认输出保持紧凑。
- 损坏 bundle、错误 revision、低 CLI 版本、解压越界均 fail closed，不覆盖旧目录。
- 网络失败不自动回退或降级；`--offline` 只使用经过校验的 baseline。
- Agent 复制完整 skill 树后，shared 依赖齐全；CLI 不写 Agent 私有目录。
- 用真实 Agent（Claude Code/Codex/Kimi 之一）完成一次世界导入、一次跑团动作和一次只读 `page-eval` 诊断；验证 Agent 未读取完整 readState、ZIP 或全量合集条目。

## 11. 风险与待定

- **跨仓能力**：`navigateToLobby`、稳定 plan、本地图片上传必须在 Stage 0 按真实部署确认；缺失时先补跨仓契约，不用 CLI 特判掩盖。
- **无状态边界**：调用方丢失 `readState/jobId/requestId` 后，CLI 不能凭空恢复；这是显式回执模型的预期行为。
- **大文件交接**：文件避免 LLM 膨胀，但仍占磁盘并需要调用方管理生命周期；CLI 不偷偷清理或上传。
- **任务生命周期**：Job 只活在当前 lobby 文档；页面关闭/刷新后的旧任务只能按服务能力对账。
- **并发**：revision 不是后端 CAS，每页单导入不是跨客户端锁；需要硬保证时必须改后端。
- **能力漂移**：CLI skills、页面 runtime、lobby service 独立演进；除 minCliVersion 外，还要以 doctor/真实 action 验收，不以 skill 文本推断能力。
- **页面代码执行**：`page-eval` 依赖页面内部对象，允许 Agent 快速补齐能力，也要求 Agent 自行识别页面漂移和脚本副作用；稳定工作流仍应逐步收敛为 typed action，结果不承诺通用 schema。
- **Agent 差异**：不同 Agent 的目录和 frontmatter 支持不同；CLI 只交付完整文件，加载与安装由 Agent 负责。
- **真实环境**：需要可用的 mtcompat 部署、Keycloak 账号、测试战役、2000 条合集及清理流程；CI 只覆盖 §9.1 的 fake CDP 页面桩，假页面与真实部署的漂移靠 M4 真实环境验收发现。

## 12. 参考

- 实现合同（模块、接口、算法、命令面、测试接线）：[`mtcompat-contracts.md`](./mtcompat-contracts.md)
- 飞书 CLI：[larksuite/cli](https://github.com/larksuite/cli)。配套 Agent Skills 与命令自省仅作产品参考，不为 CLI 增设常驻服务。
- 现有 Desktop skills 发布：[`apps/desktop/scripts/publish-skills.mjs`](../../../apps/desktop/scripts/publish-skills.mjs)
- 现有 Desktop skills 更新：[`apps/desktop/src/main/skills-updater.mjs`](../../../apps/desktop/src/main/skills-updater.mjs)
- 现有 Desktop lobby 方案：[`apps/desktop/docs/lobby-actions-plan.md`](../../../apps/desktop/docs/lobby-actions-plan.md)
- 现有 Desktop 大厅往返方案：[`apps/desktop/docs/foundry-open-lobby-return-plan.md`](../../../apps/desktop/docs/foundry-open-lobby-return-plan.md)
