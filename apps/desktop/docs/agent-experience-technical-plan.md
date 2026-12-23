# 统一助手体验技术方案

> 状态：技术评审稿。日期：2026-12-23。
> 代码基线：`feat/unified-agent-experience@18079ae`，功能代码继承 `main@1cb0975`。
> 产品契约：[统一助手、长任务通知、会话浏览器空间与桌宠模式 PRD](task-notifications-browser-spaces-pet-prd.md)。
> 交互基准：[统一助手体验原型](prototypes/agent-experience/index.html)。
> 本文负责实现拆分，不重新定义 PRD 已确认的产品行为。

## 1. 一句话需求

| 编号 | 一句话需求 | 设计稿对应 |
| --- | --- | --- |
| D：统一助手 | 将备团与跑团合并为同一 Chat 中同时具备资料、世界编辑和实时操作能力的助手，并无损继续两类历史会话。 | 场景 1：顶栏没有模式切换。 |
| A：任务通知 | 任务完成、失败或等待回答时，按应用可见性发送可全局关闭、不会重复的系统通知或跨会话 toast，并能定位到有效目标。 | 场景 2：通知、设置和定位。 |
| B：浏览器空间 | 每个 Chat 使用独立的页面、运行时、页面档位和临时权限，切换 Chat 只切换投影，后台 web use 不得改变其他 Chat 的面板。 | 场景 3：A 后台执行、B 不受影响。 |
| B：资源回收 | 整个 App 超过 4 个常驻浏览器空间时，只按 LRU 回收非当前、无活动且空闲满 30 分钟的空间，没有候选时允许暂时超额。 | 场景 5：回收判定与重建。 |
| C：桌宠模式 | 将当前 Chat 的 Foundry 铺满应用内容区，以可拖动的蓝色桌宠提供同会话、全工具的轻量对话，并可通过双击或显式按钮恢复完整 Chat。 | 场景 4：全屏 Foundry 与桌宠轻聊。 |

## 2. 对照设计稿的实现口径

| 设计场景 | 必须落地的交互 | 对应实现 |
| --- | --- | --- |
| 1：普通主模式 | 删除备团/跑团切换和额外助手身份标签；右侧依次为“面板 → VTT/文档 → 桌宠”；面板关闭时隐藏 surface 控件；窄窗使用紧凑下拉。 | M0 统一助手；M3 每会话面板状态；顶栏使用普通 HTML 控件调用 `panel:switch`，不再新建 `panelSwitchView`。 |
| 2：长任务通知 | 前台查看 B 时，A 的完成/失败/等待回答显示应用内 toast；后台使用 OS 原生通知；点击定位；统一设置关闭两类主动提示，活动标记保留。 | M1 扩展 `ActivityCenter`、`DesktopNotifications` 和 renderer toast；M5 将同一策略扩展到 Pet 窗口。 |
| 3：多 Chat 浏览器隔离 | A 在隐藏页面继续工作，B 的面板不被打开或导航；切回 A 不刷新；每个 Chat 记住自己的面板、VTT/文档状态。 | M3 `BrowserSessionManager` 持有每会话资源，`ActivePanelProjector` 只展示当前会话；后台工具结果带 `hidden:true`。 |
| 4：桌宠模式 | 顶栏进入；保留应用顶栏，Foundry 占满其下内容区；隐藏 VTT/文档切换；单击轻聊、拖动摆放、双击或按钮恢复；退出恢复进入前 surface。 | M4 `PetModeController`、透明 `pet BrowserWindow`、位置与手势；M5 接入共享命令、事件和通知深链。 |
| 5：浏览器回收 | 新建第 5 个空间触发检查；只有完全符合保护条件的旧空间被回收；切回已回收 Chat 按最后 URL 懒重建。 | M3 回收器和生命周期租约；设计稿账本只是评审控制器，产品首期不增加回收设置页或调试栏。 |

顶栏状态规则：

| 状态 | 面板 | VTT/文档 | 桌宠 |
| --- | --- | --- | --- |
| 普通模式、面板打开 | 显示 | 显示；窄窗为下拉 | 显示；窄窗可只显示图标 |
| 普通模式、面板关闭 | 显示 | 隐藏 | 显示 |
| Pet 模式 | 显示 | 隐藏 | 显示，用于恢复 |
| 面板未打开或无可用 Foundry 时点击桌宠 | 不变 | 不变 | 提示先打开面板，不自动导航 |

Windows 非全屏时继续保留现有标题栏让位，Pet 的“全屏”使用应用内容区 bounds，不覆盖系统窗口控制按钮，也不主动切换 OS 全屏。

## 3. 现状与主要差距

1. **双模式不是单一 UI 开关**：当前有两套 `SessionRegistry`，工具、内置 shell、提示词、输入投递和会话目录均由 `prep/combat` 决定，见 `src/main/main.js:1357`、`src/main/agent-host.js:142`、`src/main/foundry-tool-policy.js:12`。
2. **通知已有事件链但展示不完整**：`ActivityCenter` 已去重并抑制快照/重启重放，`DesktopNotifications` 已支持后台原生通知；但默认关闭、没有跨会话 toast，完成/失败没有回复锚点，见 `src/main/conversations/activity-center.js:76`、`src/main/conversations/desktop-notifications.js:9`。
3. **浏览器隔离需要拆运行时而非只拆视图**：当前 view、runtime、profile、权限、reader 和导航地址均为全局单例；关闭面板会销毁 view，见 `src/main/main.js:132`、`src/main/panel-surface-controller.js:161`。
4. **现有“4 个回收”属于 AgentHost**：`SessionRegistry.prune()` 回收的是会话宿主，不是浏览器空间，见 `src/main/conversations/session-registry.js:41`、`test/session-reclamation.test.mjs`。
5. **Pet 可以复用任务内核，不能复用整个 preload**：`TaskCoordinator` 已提供命令幂等、排队、停止和等待回答，但当前事件只发主窗口，且部分聊天 IPC 缺少完整 sender/session 校验，见 `src/main/main.js:2080`、`src/main/main.js:2151`。

## 4. 目标架构与不变量

```text
完整 Chat renderer ─┐
                    ├─ 受信 IPC → ConversationCommandService
Pet renderer ───────┘                     │
                                          ▼
                              单一 SessionRegistry
                                └─ AgentHost / sessionId
                                   ├─ TaskCoordinator
                                   ├─ FoundryServices
                                   └─ SessionBrowserBindings
                                          │
                                          ▼
                               BrowserSessionManager
                                ├─ SessionBrowserContext / A
                                ├─ SessionBrowserContext / B
                                └─ 回收、崩溃、删除、租约
                                          │
                        ActivePanelProjector（当前 sessionId）
                          ├─ Foundry view 投影
                          └─ 当前 Chat 单实例 reader 投影

AgentHost 事件 → RendererEventRouter ─┬─ 完整 Chat（当前会话）
                                      ├─ Pet（绑定会话，delta 合帧）
                                      └─ ActivityCenter（全事件仅消费一次）
                                             └─ DesktopNotifications / toast

PetModeController → PetWindow + ActivePanelProjector + 当前会话选择
```

实现期间始终维持以下不变量：

1. `sessionId` 是命令、浏览器资源、事件和通知的唯一跨模块地址；内部 `mode` 不再是路由依据。
2. 一个会话只有一套 `AgentHost / TaskCoordinator`；完整 Chat 和 Pet 只是两个命令入口与只读事件消费者。
3. 只有 `BrowserSessionManager` 能创建、销毁和回收 Foundry view/runtime；projector 只能管理显隐、bounds 和 surface。
4. 后台会话可以读写自己的隐藏页面，但不能调用投影动词；跨会话寻址默认拒绝。
5. `FoundryServices` 的 static/turn/readRef/world 校验和四态回执继续作为硬约束，执行正确性不依赖提示词。
6. 历史 JSONL 原地读取；统一、回收和 Pet 切换都不重写聊天正文、模型记录、草稿或未消费输入。

## 5. 共享技术契约

### 5.1 会话上下文

M0 后内部继续使用 `profile.mode = "prep"` 作为兼容键，减少 Pi 存储、遥测和工具策略的协议迁移；它表示“统一助手 profile”，不再表示用户可见的备团模式。

```js
SessionCommandContext = {
  sessionId,
  taskId,
  mode: "prep",      // PET-030/旧 IPC 兼容常量，不再用于路由或能力裁剪
  generation,        // 保留现有 IPC 防 stale 语义
  commandId,
  caller: "main" | "pet"
}
```

历史来源另以 `sourceMode: "prep" | "combat"` 表示，只用于目录校验、迁移和遥测维度，不参与 UI 切换或工具裁剪。

### 5.2 会话命令服务

新增 `src/main/conversation-command-service.js`，把现有 IPC 中的实际命令抽成主窗口和 Pet 共用服务：

```text
snapshot({ sessionId, historyQuery })
submit(context, { text, images, replacesInputId })
abort(context)
respond(context, { attentionId, response })
queuedInput(context, { inputId, action })
openNotificationTarget(notice, caller)
```

- `submit` 复用现有图片校验、`commandId` 指纹去重和 `host.submitInput()`。
- `respond` 复用 `TaskCoordinator.respond()`；工具审批首版只提供“回完整 Chat”动作。
- 所有入口统一检查 sender、主 frame、会话存在性、`deleting/retired` 和 generation。
- 同步收紧现有 `chat:prompt`、`chat:abort` 的 sender 校验，以及 `approval:respond` 遍历所有 host 的旧路径；主窗口按 `sessionId` 定位，Pet 不暴露审批通道。

### 5.3 会话面板状态与浏览器上下文

轻量面板状态独立于真正的浏览器上下文，确保只读文档的 Chat 不会因此创建 Foundry view：

```js
SessionPanelState = {
  sessionId,
  panelOpen,
  preferredSurface,  // foundry | reader
  readerSnapshot: {  // 打开文档时完整保存，不按其他会话 cwd 重解析
    rawPath,
    absolute,
    baseDir,
    payload,         // 含 empty/error/truncated 等展示状态
    scrollTop
  }
}

SessionBrowserContext = {
  sessionId,
  generation,        // 单调递增，使迟到事件失效
  view,              // 每会话一个 Foundry WebContentsView
  runtime,           // 每会话一个 PageProfileRoutedRuntime
  lobbyClient,       // 每会话一个 MtLobbyClient
  profileState,
  profileId,
  permissionOrigin,
  lastUrl,
  lastPanelNavigation,
  runtimeSourceState, // 静态共享源之外的每会话页面源采用记录
  worldInfoState,
  temporaryPermissions,
  pendingPermissionRequests,
  leases,            // tool/screenshot/load/download/media
  loadingCount,
  downloads,
  mediaPlaying,
  lastActivityAt,
  closing,
  crashed
}
```

`BrowserSessionManager` 可以同时管理两份按 sessionId 索引的数据，但只有首次 web use 才创建 `SessionBrowserContext`。回收后保留不含 Electron 对象的 `SessionPanelState + lastUrl`，供投影和懒重建使用；完整重启不自动恢复视图。

### 5.4 事件协议

所有会话事件携带 `sessionId`；页面事件还应携带浏览器 `generation`，使回收、崩溃或删除后的迟到事件失效。

| 事件/调用 | 改造 |
| --- | --- |
| `world_info` | 不再绕过会话投影；绑定产生它的会话。 |
| `panel_status / panel_layout / panel_profile` | 只由当前 projector 发出，携带当前 `sessionId`；切会话后主动拉快照。 |
| `panel_pointer` | view 监听闭包捕获 `sessionId + generation`。 |
| `permission_* / display_source_*` | 从发起请求的 webContents 反查会话；后台请求不得弹到别的 Chat。 |
| `panel:* / md-reader:open` | 新版显式传 `sessionId`；旧调用仅在可信主窗口中解析为当前会话。 |
| `task_toast / notification_target` | 携带完整 notice key 与目标锚点，不由 renderer 猜会话。 |

`RendererEventRouter` 先将原始内容事件分发到对应窗口，再让 `ActivityCenter` 对同一事件只观察一次，随后分发其派生的 `activity_update`，保持现有“内容先于活动状态”的顺序；Pet 只接收绑定会话的白名单事件。`message_delta` 按 `(sessionId, messageKey)` 约 100ms 合帧，任何非 delta 事件到达前先 flush，保持事件顺序。

## 6. D：统一备团与跑团

### 6.1 Profile 与工具策略

以现有 prep profile 为统一基座：

- 用 `UNIFIED_PROFILE` 替代 `COMBAT_PROFILE` 作为 AgentHost 构造默认值，避免依赖注入缺失时回退旧战斗行为。
- 开启内置文件/shell 工具、skills、cwd 围栏和 `followUp` 输入。
- 系统提示采用 Pi coding prompt + 新的精简统一说明，不使用 combat 全文替换。
- `foundry` 档统一 allowlist 在现有 prep 上增加 `foundry_static_context`、`foundry_execute_action`，共 31 个激活名（含 7 个内置工具）；`mtcompat` 同样增加两个工具，共 39 个。
- `web_search/web_fetch` 继续受真实工具池和凭据门控；`request_user_input` 在实时任务中也可使用。
- `browser_evaluate/map_page_eval` 保留诊断、内容同步和实时操作兜底能力；提示词引导优先使用结构化工具，能力不足时可通过公开 Document API 完成用户明确要求的操作。
- `FoundryServices`、`map-api-tools` 中现有 prep-only 能力检查在统一 profile 下继续生效；用户可见错误改为能力说明，不再提示切换模式。

### 6.2 统一提示词与输入纪律

新增统一 preamble，重写而不是拼接 `prep.md` 与 `combat.md`：

1. 同时说明资料处理、世界内容编辑和实时跑团职责，删除“实时操作需切跑团模式”等旧指令。
2. 保留 static → turn → execute、DM 裁定、提交时 selection、精确 actionRef、partial/indeterminate 禁止重放等纪律。
3. 保留 typed 工具优先、世界写入先读后写、内容工具 readRef、shell/skills 和文档展示规则。
4. eval 护栏仅保留 prompt 级谨慎纪律：结构化工具优先，能力不足时允许 eval 使用公开 Document API 兜底；写前确认目标，写后尽可能回读，结果不确定时先查状态再决定新动作。
5. 中文统一说明长度不超过当前 `prep.md` 的 110%；通过真实模型 benchmark 验证压缩没有损害正确性。

忙碌时新输入默认 `followUp` 排队；现有“立即发送”继续调用 `steerQueuedInput()` 改道 steer。取消、编辑召回、停止清队列和重启恢复全部复用 `streaming-input-queue-spec.md` 的既有实现。

### 6.3 `conditionsSet` 不再读取用户模式

现有页面 runtime 已分别支持世界 Actor 与现场 Token 解析，见 `src/main/foundry-services.js:224` 和 `packages/foundry-sdk/test/conditions-set.test.mjs:135`。首版无需修改 SDK runtime 或公开 `ConditionsSetInput`，只在 Desktop 注入内部策略：

```text
targets 全部为 actor 或 name(scope=actors) → mode = prep（世界文档目标）
targets 全部为 token、selected 或 name(scope=focus) → mode = combat（现场目标）
混合两类目标 → dispatch 前返回 INPUT_INVALID
```

这样，世界文档修改使用 Actor 选择器，实时 Token/提交时 selection 继续接受焦点和写前复核；不能利用统一 profile 的 `prep` 值绕过现场保护。需要明确记录一个迁移行为：旧 prep 中直接用 token 选择器修改非焦点对象的调用，统一后应按现场目标处理，世界文档批量修改改用 actor/actors。

未知 kind、空 targets、缺 scope 或无法分类的 name 一律在 `replay/store.execute` 之前返回 `INPUT_INVALID`，派生逻辑不接收模型传入的 mode。AgentHost attach 新会话时继续清空并重建 `_foundryServices`，不能沿用上一会话的 mode、sessionId、快照或 readRef。工具描述和统一提示词同步改为“世界文档目标/现场目标”，并为两类纯目标、旧 prep token 迁移、混合/未知目标、歧义、跨焦点和 source-managed 效果补测试。

### 6.4 单注册表与历史会话

将两套 registry 合并为一个 `SessionRegistry`，`listStored` 同时枚举 `arcane-desktop-prep` 和 `arcane-desktop-combat`：

- 新会话仍写入 prep 目录并保留 schemaVersion 1 marker；`prep` 是内部存储兼容值。
- 历史文件仍在原目录、原路径追加；`createSessionManager/openSessionManager/attach` 统一改用 `claimUnifiedSession`：新文件要求 prep marker，已有文件只要求合法历史来源，不再要求等于当前 profile。
- 已核实 Pi `SessionManager.open(path, sessionDir)` 直接打开 `path`，第二参数只用于后续 `/new`、`/branch` 目录；因此可以读取 combat 文件并让其后续分叉落在统一 prep 目录。
- `SessionManager.forkFrom()` 会复制旧 marker；统一打开器接受该来源，不改写分叉历史。目录校验规则为：combat 目录只接受 combat marker，prep 目录接受 prep marker 或从历史 combat 分叉而来的 combat marker，两个受信目录之外一律拒绝。
- `listStoredSessions/listOwnedSessionInfos` 同时枚举两个目录并按上述规则校验，不能再过滤 `readSessionMode !== prep`；`start()`、`listSessions()`、`navigationRows/navigationTarget/sessions:list` 使用同一份合并库存。
- `AgentHost.deleteSession()` 允许两个受信目录，`sessions:delete/deleteArchived` 统一调用同一 registry，不再经 `hosts[context.mode]` 路由；启动恢复、打开、分叉、归档和删除历史 combat 都必须有测试。
- `evicted` 继续保存 `sessionId → 原 path`，host 淘汰后按原路径加载；列表合并时检测重复 sessionId，重复或非法文件进入隔离错误路径，不能静默覆盖。
- `StartupReconciler` 和 registry 使用同一份合并库存，避免历史 combat 的任务、pending input、模型和活动元数据被误清理。
- 恢复时继续使用 JSONL header 的 cwd、模型和消息；历史 combat Chat 获得统一工具与统一排队行为。

### 6.5 IPC、renderer 与兼容

- 用固定统一 profile 的 host controller 替代 `ModeHostController` 的双 host 路由；generation 保留用于请求防 stale。
- `mode:get` 在过渡期返回统一快照；`mode:set` 成为只返回当前快照的 no-op，不切换 host、不写 `ui.json.mode`。
- `__arcaneAgentHost` 指向统一 registry 的 activeHost；内部消费者不再读取 `hosts.combat`。
- renderer 将 `modeContext()` 收敛为会话上下文，事件只按 `sessionId/taskId` 过滤；打开历史会话不再先 `setMode(row.mode)`。
- 删除顶栏模式控件及对应 CSS；目录 chip、工作过程块、队列列表和搜索在所有会话统一启用，首页不再按模式过滤示例。
- `ActivityCenter` 继续读取旧 `prep/combat` 摘要；新事件使用统一 profile，旧来源只作为遥测维度，避免历史数据校验失败。

## 7. A：长任务通知

### 7.1 事件生产与去重

继续由 `ActivityCenter` 消费 `task_state`、attention 和 approval 事件，不让 `TaskCoordinator` 直接知道 UI：

- `completed/failed` 使用 `task:<taskId>:<state>` 去重。
- `waiting_user` 继续由 `question:<attentionId>` 或 `approval:<approvalId>` 产生，避免与 `task_state:waiting_user` 重复通知。
- `stopped/interrupted/cancelled` 不主动通知。
- `reconcile()` 和历史快照只更新状态，不通知；重启只恢复 active/interrupted 摘要，不恢复完成通知。
- 记录当前任务最后一条 assistant `message` 的稳定 `replyKey`，终态 notice 携带该锚点；失败没有回复时允许为空，并覆盖实时 key 与历史分页 `legacyKey` 的一致性测试。
- 新增仅进程内的 `TerminalNoticeRecord {sessionId, taskId, kind, replyKey, target, clickable}`，与 live task snapshot 分开；`reconcile()` 只能更新 live 状态，不能把未读终态通知覆盖成 idle。
- 删除会话时清理该会话的去重键、TerminalNoticeRecord、回复锚点和待点击目标；去重结构增加容量上限。
- `opened()`、新任务开始或目标被回答/删除使尚未点击认领的旧通知失效；host 淘汰或重载本身不影响可点击性。

### 7.2 偏好与投递路由

`DesktopNotifications` 保留为偏好、原生通知和目标队列的 owner，新增应用内 toast 输出：

| 条件 | 行为 |
| --- | --- |
| 总开关关闭 | 不发系统通知和跨会话 toast；活动、未读和对话状态照常更新。 |
| 应用后台 | 系统支持时发送一个原生通知；不自动抢焦点。 |
| 应用前台、事件属于当前 Chat | 不弹 toast，沿用对话流和任务状态。 |
| 应用前台、事件属于其他 Chat | 显示包含会话名和状态的应用内 toast。 |
| 后台且系统通知不可用 | 保留活动中心和未读，不向隐藏窗口发送不可见 toast，也不在恢复时补发过期完成通知。 |

M1 的 `appInForeground()` 使用主窗口 `isFocused && isVisible && !isMinimized`；M5 扩展为“主窗口或 Pet 窗口处于前台”，当前会话同步取普通选择或 Pet binding。原生通知不支持时，前台跨会话 toast 仍可独立工作，因此总开关不能因 `Notification.isSupported() === false` 而禁用；设置页将偏好开关与系统能力状态分开显示。

`notifications.json` 使用原子写：

```json
{
  "schemaVersion": 1,
  "enabled": true,
  "updatedAt": 1766400000000
}
```

- 文件不存在：默认 `enabled=true`，首次显式修改时再写盘。
- 旧 `{enabled:false}` 保持关闭，旧 `{enabled:true}` 保持开启。
- 解析失败：默认开启并返回 `storageError`，设置页显示存储异常；用户修改时用 `replaceFile()` 原子替换。
- 写失败不改变内存偏好；关闭时关闭活动原生通知、清空待点击目标并移除 toast。
- 当前文件已经位于 `config/notifications.json`，无需增加目录迁移；只迁移旧 JSON 内容，旧对象缺少 enabled 或类型非法时按损坏配置处理并显示存储错误。

Electron 只能通过 `Notification.isSupported()`、`failed` 和异常观察能力；设置页如实展示“不可用/投递失败”，不把系统勿扰或静默关闭误报为已送达。

### 7.3 Toast 与深链

新增轻量 `TaskToastView`：

- toast 不抢输入焦点、不清草稿，支持多条堆叠、关闭、超时和 reduced-motion；关闭总开关或成功打开目标会话时移除对应 toast，已读/已回答/已删除的旧 toast 标记失效且不跳转，与设计稿保持一致。
- 点击时使用 notice 中的 `sessionId/taskId/replyKey/attentionId/approvalId`，先向主进程重新校验，再走统一 `openSession`，不自行拼路径。
- 完成/失败优先定位 `replyKey` 对应消息并短暂高亮；无锚点时回退到最后一条 assistant 或任务错误，不跳到无关消息。
- 等待回答定位指定 attention/approval 卡片；已回答、已撤销或已删除时提示目标失效，不打开其他卡片。

原生通知目标从单槽改为有界 FIFO，并进行两阶段校验：

1. **点击时**要求通知仍未读、任务/attention 匹配且会话存在，随后才入队和激活窗口；点击前已读的通知不能认领。
2. **消费时**检查会话、任务和目标仍存在；完成/失败不再要求 `unread=true`。成功认领后，窗口 focus/opened 只清理通知展示，不取消这次 claim；删除、回答、新任务覆盖或关闭开关仍取消，避免 focus 竞态和过期跳转两种问题。

renderer 未就绪时保留 drain 标记，在快照安装完成后消费；导航版本变化时暂存目标，不能在 `takeTarget()` 已消费后静默丢弃。连续点击多条通知按队列处理。

## 8. B：Chat 独立浏览器空间

### 8.1 所有权与必须拆分的对象

新增 `src/main/browser-session-manager.js`，提供：

```text
forSession(sessionId) → getMyView / getMyRuntime / openMyFoundry / getMyPanelProfile
panelState(sessionId) → 仅创建/返回轻量 SessionPanelState
ensure(sessionId, { fallbackUrl })
acquire(sessionId, kind, signal) → lease
touch(sessionId, reason)
destroy(sessionId, reason)
reclaim({ now, waterline, idleMs })
setProjected(sessionId | null)
disposeAll(reason)
```

每个 context 独立持有：

- `WebContentsView` 与 `PageProfileRoutedRuntime`；两个 Chat 的 SDK 调用队列、runtime source 和 worldInfo 缓存不能共享。
- Foundry client 随 context 创建；mtcompat client、`MtLobbyClient` 和页面源采用状态在首次进入 mtcompat 档时懒创建。包内不可变 runtime source 可以共享，页面实际采用源、握手和 `worldInfoState` 必须按 context 保存。
- `profileState`、`permissionOrigin` 和最后导航状态；origin 信任判定不再读取全局 `activeProfileId/foundryPermissionOrigin`。
- 临时权限、pending picker、加载/下载/媒体状态和工具 loadout 的页面档位来源。

共享仅限无会话状态的对象与配置：`PAGE_PROFILES`、纯函数、TelemetryClient、Provider/SearchStore、ExecutionScheduler、持久化 origin 权限决策、共享 Chromium session、`foundry-sessions.json` 和全局地址兜底 `panel-target.json`。共享登录 cookie 不代表共享工具访问权。

PRD 中“`lobbyClient` 等共享连接可保留”只有在先改成显式 session 调用后才成立；当前 `MtLobbyClient.assertTarget()` 绑定单一 getter，因此首版直接采用每 context 一个实例，避免 A 的 job 被 B 的页面切换判为 `TARGET_CHANGED`。

### 8.2 AgentHost 绑定

AgentHost 不再接收全局 `foundryRuntime/getFoundryView/openFoundry/getPanelProfileId`，改为接收 manager：

- 每次工具开始捕获 `{sessionId, browserGeneration}`，整个调用使用同一绑定，不能在 await 后改取“当前面板”。
- host attach 新会话后按新 sessionId 解析；未 attach、已删除或 context generation 不匹配时 fail closed。
- `refreshToolLoadout()` 只读本会话 profile，profile 变化只刷新对应 host，不再遍历所有 resident host。
- `FoundryServices.withPage` 从空调用改为真实页面租约；runtime 调用、browser/page eval、lobby 操作、截图、资源上传和导航均纳入租约。
- 后台 `foundry_open` 只导航自己的隐藏 view，不调用 projector、不发打开面板事件。
- 后台 web use 与文档工具在 Desktop 响应 envelope 统一携带 `sessionId + hidden:true`，SDK 的 typed receipt 契约保持不变；前台对应为 `hidden:false`。
- 后台 `open_document` 通过现有读链取得完整文档与授权快照，只更新该会话的 `SessionPanelState.readerSnapshot/preferredSurface` 并返回 `hidden:true`，切回该会话时再投影文档；没有 Foundry 上下文的 reader-only Chat 也只创建轻量面板状态。

### 8.3 ActivePanelProjector 与 reader

将 `PanelSurfaceController` 改为 `ActivePanelProjector`：

- 统一 registry 的 activeHost 是当前会话事实源；registry 在成功 `select`、删除后替代选择和启动恢复时发出 activation 回调，projector 据此切换。
- `showFoundry/showReader/switchSurface/closePanel/layout` 均只作用于当前 sessionId。
- 切 Chat 时隐藏旧 view、展示新 view；没有面板的 Chat 发出自己的 `open:false` 快照，不能沿用上一 Chat 状态。
- 关闭面板只设置 `panelOpen=false` 并隐藏投影，保留页面、runtime、profile 和工具 loadout。
- 删除 Chat 才立即销毁其 context；切会话、关面板和 host 淘汰都不销毁浏览器。

reader 使用“每会话完整快照、当前会话单实例视图”：

- `SessionPanelState` 保存 `readerSnapshot/preferredSurface/panelOpen`，快照包含 rawPath、absolute、baseDir、payload/empty/error 和 scrollTop；切换离开前记录滚动位置，删除 Chat 时清理快照。
- 只有当前会话的 reader WebContentsView 实际加载；切会话时直接恢复目标会话的 payload 和滚动位置，不根据另一个会话的 cwd 重解析相对路径，也不在切换时重读磁盘。
- 切会话和 Pet 往返复用已加载的 reader renderer，通过现有 content channel 替换文档，不执行 `loadFile/reload`；只有用户显式 F5 才按该会话自己的 absolute + baseDir 快照复检并重读。
- reader 不计入 4 个 Foundry/Web use 空间水线；Foundry 在 reader 下方保活，切回不导航、不刷新。

### 8.4 后台执行、权限与生命周期

- 投影可见性由“active sessionId 匹配 + 主窗口 visible 且未最小化”决定；窗口失焦不等于切换 Chat，主窗收进托盘时当前会话也按隐藏页面处理。
- 非当前或不可见页面 `setAudioMuted(true)`；成为可见投影时恢复。
- 可见前台及持有工具/加载/下载/媒体租约的隐藏页面禁用 background throttling；无活动后恢复后台节流，Pet 轻聊在主窗隐藏时仍可驱动自己的会话页面。
- 页面加载由导航流程和 `did-start/stop-loading` 双重记账；下载通过 shared session 的 `will-download` 按发起 webContents 归属，媒体通过 `media-started-playing/media-paused` 归属。
- `WebPermissionPolicy` 和 `DisplayMediaController` 建立 webContents → sessionId 映射；`permissionOrigin`、临时授权、取消和 picker 按 context 隔离，持久化 origin 决策继续共享。后台请求只记录到所属会话并提示需要用户处理，不能弹到当前 Chat。
- 共享 cookie 的 capture/restore/drop 放入 per-origin 串行事务，并为每条记忆维护单调 version：restore 只在当前 jar 没有更新值时回填，不能覆盖新 cookie；drop 必须同时匹配 origin、恢复时的 version 和条目内容，若另一会话已重新 capture 则失效请求直接忽略。
- 崩溃只作废所属 runtime、临时授权和 pending 请求，持久化 origin 权限决策保留；旧 generation 失效，管理器按 lastUrl 对该空间执行一次有冷却的有界原位重建，其他空间不变。重建失败或短时间内再次崩溃时展示显式重试入口，不进入自动重建循环，也不自动重放中断的写工具。
- 删除事务在任务停止和操作等待成功后销毁对应 context，并写删除 tombstone；迟到的 ensure、导航、attach 和事件不能复活已删除会话。

### 8.5 回收器

回收计数只包含仍持有 Foundry/Web use view 的 context，不包含 reader、Pet renderer 和已回收元数据。

```text
候选 = 非当前 sessionId
     ∧ 非 closing/crashed 重建中
     ∧ 无 running/queued/waiting_user/stopping 任务
     ∧ 无 tool/screenshot/load/download/media 租约
     ∧ now - lastActivityAt >= 30 分钟

当 liveContextCount > 4：
  候选按 lastActivityAt 升序销毁，直到数量 <= 4 或无候选
```

触发点：新建空间后、任务/租约/加载/下载/媒体结束后、切会话或关面板后、每 5 分钟定时检查。切会话和关面板只触发检查，不绕过 30 分钟；删除 Chat 和退出 App 立即销毁。`waterline/idleMs` 作为主进程可注入配置，默认分别为 4 和 30 分钟，首期不提供设置 UI。

每个 session 使用 lifecycle promise 串行化 ensure/destroy/project；manager 另设唯一 reclaim 事务，串行处理新建、定时器和租约结束触发的回收，并在每次销毁后重读总数和候选，避免并发超收。租约开始和回收二次校验都重新读取保护状态。view 回调捕获 `sessionId + generation`，销毁前先移出可寻址索引，异步完成后再核对 generation，防止新租约、迟到结果和重建互相覆盖。

`lastActivityAt` 由工具起止、导航、成功 select/投影、用户面板操作/指针、加载、截图、下载和媒体事件更新；layout、定时器和无操作心跳不刷新它。回收后的轻量元数据一直保留到 Chat 删除或 App 退出，不设置 30 分钟 TTL；切回时若需要 Foundry 投影或工具调用则按 lastUrl 重建，preferredSurface=reader 时先恢复文档，直到切到 VTT 或 web use 才重建 Foundry。现有 `SessionRegistry.prune()` 继续独立管理 AgentHost，browser 回收使用自己的定时器和测试。

### 8.6 顶栏 surface 切换

在 `index.html` 顶栏使用普通 HTML button/menu，直接调用现有 `window.arcane.switchPanelSurface(target)`：

- 控件读取当前会话 `panel_status.surface`，显示条件遵循第 2 节。
- 复用现有 `header-tight` 宽度事实源切换药丸和紧凑下拉。
- 完成迁移后删除 `panelSwitchView`、`panel-switch.html`、专用 preload、notch 和 `panel-switch:switch` IPC。
- 更新依赖独立 switch view 的 smoke/probe，使其验证真实顶栏控件和按会话 surface 状态。

## 9. C：桌宠模式与轻聊

### 9.1 模块拆分

| 模块 | 职责 |
| --- | --- |
| `src/main/pet-mode-controller.js` | `NORMAL/PET_COLLAPSED/PET_EXPANDED`、binding、返回现场、托盘和通知切换。 |
| `src/main/pet-window.js` | 透明窗口创建、bounds、菜单、失焦、崩溃重建。 |
| `src/main/pet-position.js` | 纯函数位置模型、DIP、工作区约束和显示器回退。 |
| `src/main/preload-pet.cjs` | 最小 `window.arcanePet` 白名单桥。 |
| `src/renderer/pet.*` | 图标、气泡、轻聊、手势和状态视觉。 |
| `conversation-command-service.js` | 与完整 Chat 共用的快照、输入、停止和普通回答。 |
| `renderer-event-router.js` | 双 renderer 按会话分发和 delta 合帧。 |

新增文件均放在 `src/**/*`，现有打包规则自动包含；`types/global.d.ts` 增加 Pet bridge 类型。

### 9.2 模式与几何状态机

```text
NORMAL → PET_COLLAPSED ↔ PET_EXPANDED
   ▲          │               │
   └──────────┴──── exit ─────┘
Esc：PET_EXPANDED → PET_COLLAPSED
```

- 进入前要求该会话 `panelOpen === true` 且 Foundry view 可用；阅读器下方保活的 Foundry 满足条件。面板已关闭或没有可用视图时返回 `NO_ACTIVE_FOUNDRY`，提示先打开面板且不自动导航。
- 进入时保存 `{sessionId, normalBounds, maximized, fullScreen, chatWidthPx, panelOpen, surface}`；不重启 AgentHost、不停止任务。
- projector 固定当前 Foundry，隐藏 reader 和 surface 控件，并将 view bounds 调整为顶栏下的完整内容区；主 Chat renderer 保持加载但对话区 inert。
- 双击、显式“展开完整对话”、右键、普通模式托盘项和同一快捷键恢复。Pet 中点击“面板”或“桌宠”顶栏按钮也都先恢复普通模式；会话抽屉/新会话入口停用，通知深链负责自动换绑，设置页如需打开则先恢复普通模式。
- 绑定会话未变时恢复进入前的分栏和 surface；通知导致换绑时恢复新会话自己的 surface。
- 主窗收进托盘时只隐藏主窗，Pet 和任务继续；second-instance 恢复时先退出 Pet 再展示完整 Chat。
- 进入顶栏、托盘和 `Ctrl/Cmd+Shift+D` 共用同一个 toggle。快捷键通过 main 的 `before-input-event` 绑定主窗、Foundry、reader 和 Pet 等所有投影 view，命中时 `preventDefault()`；不使用全局快捷键，避免焦点在页面时失效或在其他应用中劫持按键。

### 9.3 Pet 窗口与信任边界

窗口配置：`transparent:true`、`frame:false`、`resizable:false`、`skipTaskbar:true`、`alwaysOnTop:true`、`show:false`，preload 开启 contextIsolation、关闭 nodeIntegration，并使用 sandbox。

- 页面仅加载本地 `pet.html`，拒绝导航、新窗和 webview；Foundry 远端页面不能获得 Pet/Chat IPC。
- `window.arcanePet` 只暴露 snapshot、prompt、abort、普通 respond、queuedInput、模式/位置/菜单和事件订阅，不暴露 provider、模型、凭据、voice、权限或通用 eval。
- `isTrustedPetIpc` 要求 sender 为 Pet webContents 且来自主 frame；每个 channel 同时声明允许的 caller 和会话。
- 轻聊只取最近约 20 条消息，以纯文本和紧凑工具卡展示，不加载 Markdown/Mermaid 渲染链；图片输入、停止、等待回答和失败重试走共享校验。点击工具详情回完整 Chat 并定位对应工具卡。
- 普通 `request_user_input` 可以在气泡回答；工具审批、OS 权限和媒体源选择提供“回完整 Chat”深链，工具 allowlist 本身不变化。
- 首次进入按 `onboardingVersion` 展示“拖动摆放、单击轻聊、双击返回完整对话”，确认后持久化；后续版本升级该值时重新引导一次。右键菜单明确包含恢复完整 Chat、打开轻聊、勿扰和退出桌宠。

窗口 bounds 始终收紧到图标或“图标 + 气泡”的矩形并集，气泡优先向上、空间不足时向下或侧方展开。首版不使用全屏透明 overlay、全局鼠标钩子或默认鼠标穿透；通过实机测试控制透明区域对 Foundry 的遮挡。

### 9.4 手势与位置

renderer 负责手势仲裁，main 负责 DIP 窗口移动：

- pointer capture 后，位移超过 4px 才进入拖拽；保留图标抓取偏移。
- 移动按约 16ms/`requestAnimationFrame` 合帧发送 drag 心跳，main 用 `screen.getCursorScreenPoint()` 和窗口 bounds 采样，避免 CSS px 与 DIP 混算。
- drag-end 只保存一次；随后 500ms 抑制点击。`pointercancel` 取消本次手势且不保存。
- 单击等待 260ms；双击取消单击计时器并恢复完整 Chat；拖拽不得触发单击或双击。
- 失焦延迟约 200ms 收起气泡；`menuOpen/restoring/notificationNav` 等显式操作期间抑制该规则。
- Enter/Space 打开轻聊，Esc 收起，显式按钮提供不依赖双击的恢复路径。

位置保存到用户级 `ui.json`：

```text
inside:  { mode:"inside", displayId, corner, nx, ny }
outside: { mode:"absolute", displayId, x, y }
同时保存 onboardingVersion；Pet 位置不按 Chat 分桶。
```

- 图标中心在 Foundry 内容区内时，保存最近角落和归一化偏移；主窗 move/resize/maximize/fullscreen 后重算。
- 图标在内容区外或其他显示器时保存 DIP 绝对坐标。
- 超过图标面积 25% 移出工作区时轻推回；显示器拔插或坐标失效回当前 Foundry 右下角。
- 气泡展开/收起以图标中心为锚，避免窗口 union 改变导致图标跳动。
- 以统一 `UiStore` 替代分散的 `readUiState/writeUiState` 和直接写文件：校验 theme/locale/pet schema，theme/locale/pet 共用串行读改写 + `replaceFile()`，避免互相覆盖和拖拽期高频写入。
- `ui.json` 解析或字段校验失败时使用安全默认值并暴露 `storageError`，在设置页显示存储异常；不能在读取失败时静默清空配置，只有用户后续显式修改才原子写入。
- macOS Pet 设置 `setVisibleOnAllWorkspaces(true, { visibleOnFullScreen:true })` 并配合置顶级别，监听 Space/显示器变化后重算位置；Windows F11 保持现有窗口状态。macOS 原生全屏与 Spaces、Windows 全屏均纳入实机验收。

### 9.5 状态、通知与异常

- Pet 状态直接由绑定会话任务快照派生：idle、running/thinking、waiting_user、completed、failed、dragging；reduced-motion、勿扰和后台停止持续动画。
- Pet 模式活跃且应用前台时，其他会话的 toast 显示在 Pet 窗口的紧凑提示区/角标中，不能只发往已被 Foundry 覆盖的主 renderer；勿扰时按 PRD 聚合提示。
- 当前 Pet 会话的通知点击：展开轻聊并定位；其他会话：通过统一 registry 选择目标、切换 Chrome 投影和 Pet binding，再展开轻聊。
- M5 将通知的 `activate(notice)` 注入为 Pet 感知路由：Pet 活跃时聚焦 Pet、设置 `notificationNav` 抑制失焦收起并展开目标轻聊，不执行旧版 `mainWindow.show/focus`；只有用户选择完整 Chat 时才恢复并聚焦主窗。
- Pet 换绑同步更新主会话选择、通知当前会话判定和主 renderer 快照，避免出现命令、通知和投影各认一个 Chat。
- Pet renderer 崩溃后按位置和 binding 重建，并在 `did-finish-load` 后拉权威快照；连续重建失败则回普通模式。
- Foundry 崩溃走所属 context 的恢复流程，Pet 显示连接状态；删除当前会话时销毁其 Chrome，并选择可用会话，无可用会话则回普通空会话页。
- 勿扰只影响 Pet 动效和提示聚合，不改变全局任务通知开关或任务执行。

## 10. 持久化与迁移边界

| 数据 | 方案 |
| --- | --- |
| 历史 prep/combat JSONL | 原目录、原路径、原 marker 读取；不移动、不批量重写。 |
| 新会话与分叉 | 新文件落在 prep 目录；分叉保留来源 marker 和 parentSession 谱系。 |
| 模型、草稿、pending input、任务与操作账本 | 继续按 sessionId；启动对账使用两目录合并库存。 |
| 浏览器 view/runtime/权限临时态 | 仅进程内；回收或退出销毁，App 重启不自动恢复。 |
| 最后 URL | 进程内按 sessionId 保存；`panel-target.json` 仅作无进程状态时的地址兜底。 |
| Foundry 登录态 | 沿用共享 Chromium session 和按 origin 的 `foundry-sessions.json`。 |
| 通知偏好 | `notifications.json`，缺失默认开启，旧显式 false 保留，原子写。 |
| Pet 位置与引导 | `ui.json`，drag-end 写一次；theme/locale/pet 共用串行原子写。 |
| Pet 返回现场、通知去重与回复锚点 | 仅进程内；重启不恢复 Pet 模式、不补发完成通知。 |

## 11. 安全、性能与遥测

1. 所有 Chat/Pet IPC 校验 sender 主 frame、调用方能力和 sessionId；跨会话工具寻址 fail closed。
2. 远端 Foundry 继续 `contextIsolation:true`、`nodeIntegration:false`，不能获得 Pet 或完整 Chat bridge。
3. 视图、runtime、profile、临时权限、审批和下载/媒体请求按会话隔离；共享 cookie 不扩大工具权限。
4. 遥测只记录统一 profile、历史来源、工具类别、状态、耗时、空间数量和回收原因，不记录 URL、正文、页面内容或 Pet 精确坐标。
5. Pet 使用轻量 renderer 和 100ms delta 合帧；隐藏页面恢复后台节流并静音；持续动画在后台/reduced-motion/勿扰下停止。
6. 回收器与 AgentHost 淘汰独立记账，避免“host 已淘汰但任务仍写页面”或“页面被回收但后台工具仍持有对象”。

## 12. 分阶段实施

### M0：统一助手

- 单 registry、统一 profile/allowlist/prompt、双目录历史兼容、followUp + steer。
- `conditionsSet` 目标策略、IPC/UI 去模式化、ActivityCenter/遥测兼容。
- 验收：AC-D01～D04；历史正文、模型、草稿和未消费输入逐项对账；真实模型混合场景通过。

### M1：任务通知，可与 M0 并行

- 默认开启和配置迁移、路由策略、跨会话 toast、回复/attention 锚点、有界目标队列。
- 修复 focus 清未读、renderer 未就绪和连续点击竞态。
- 验收：AC-A01～A04；预留 caller/visibility/activate 回调供 Pet 复用。

### M2：面板协议与过渡保护

- 所有 panel/world/permission/display 事件增加 sessionId；主进程记录当前会话。
- 在独立空间尚未就绪时，后台打开/文档调用返回明确的暂不可执行结果，不能触碰当前面板；这是开发里程碑的过渡行为，不作为最终发布形态。
- 验收：A 的后台事件不污染 B；现有单会话 Foundry/reader 回归通过。

### M3：浏览器空间与回收

建议按三个可评审提交推进：

1. **M3a 所有权抽取**：单 context 包装现有 view/runtime，projector 只负责投影。
2. **M3b 多会话隔离**：每会话 view/runtime/lobby/profile/权限、后台 hidden 执行、reader 状态、顶栏 HTML 切换。
3. **M3c 回收与竞态**：租约、下载/媒体、4 水线、30 分钟、崩溃/删除/tombstone。

验收：AC-B01～B08；两个真实 resident Chat 同时 web use、视图身份保持、删除/崩溃/回收竞态通过。

### M4：桌宠外壳

- PetModeController、PetWindow、三个入口、手势、混合位置、托盘、右键、Esc、返回现场和异常重建。
- 先不接完整轻聊；用只读会话状态验证 running/waiting/completed/failed。
- 验收：AC-C01～C05、C08 的几何/手势部分；Windows/macOS、多屏和 150% DPI 实机通过。

### M5：轻聊与发布收口

- ConversationCommandService、RendererEventRouter、Pet 轻聊、普通回答、通知深链和完整 Chat 回退。
- 验收：全部 AC-C、AC-A 的 Pet 场景、双 renderer 不重复不串会话；打包 smoke 和真实 Foundry 场景通过后进入 `private-beta`。

依赖顺序：M0 先于 M2/M3，M1 可并行；M4 依赖 M3 投影；M5 依赖 M4 稳定性。任何阶段都不以尚未完成的后续能力作为当前阶段已验收结论。

## 13. 验证计划与发布门槛

### 13.1 纯逻辑与现有测试

- M0：`session-mode/catalog/registry/fork/reconciler`、`foundry-tool-policy`、`foundry-services`、`agent-host-tools`、`task-coordinator`、renderer 会话导航。
- M1：扩展 `desktop-notifications`、`activity-center`、Electron activity smoke，覆盖默认值、四类路由、去重、失效、focus 竞态和回复定位。
- M3：新增 `browser-session-manager`、`active-panel-projector`、回收租约和事件路由测试；保留 `session-reclamation` 作为 host 淘汰测试，不能冒充浏览器回收。
- M4/M5：`pet-mode-controller`、`pet-position`、`pet-gestures`、`renderer-event-router`、`conversation-command-service`；补中英文 key 和类型检查。

每个 Desktop 功能阶段必须通过：

```bash
npm run typecheck --workspace arcane-desktop
npm test --workspace arcane-desktop
```

文档与最终发布前通过：

```bash
npm run docs:check
npm run verify
```

### 13.2 真实 Electron 与 Foundry

1. A/B 同时 web use：不同 URL/profile/loadout/runtime 不串；切回 view 对象不变；后台结果 `hidden:true`。
2. 关闭只隐藏、删除只销毁所属空间；单空间崩溃有界原位重建、迟到事件、回收和删除竞态不影响其他会话；cookie restore/drop 的版本竞争不能覆盖或误删另一会话的新登录态。
3. 第 5 个空间触发 LRU；running/queued/waiting_user/stopping、工具、截图、加载、下载、媒体分别验证保护；并发触发不超收，刚切走的会话不立即回收。
4. 顶栏 VTT/文档在宽窗、窄窗、关闭面板、切 Chat 和 Pet 往返中状态正确；reader 恢复各会话 payload/empty/scrollTop，切换不重读、不重载。
5. Pet 单击/双击/拖拽/Esc/失焦/右键、托盘、second-instance、崩溃恢复和通知换绑；关闭面板拒绝进入、reader 下可进入、版本化引导和工具详情回完整 Chat 均覆盖。
6. Windows/macOS、多显示器、任务栏四方向、100%/150% DPI、F11、macOS Spaces、中英文和 reduced-motion。
7. 打包后的应用验证 Pet preload、本地资源、通知和 Foundry 视图，而不只在开发 DOM 中验证。

### 13.3 统一助手真实模型门槛

使用相同 provider/model、相同世界快照和相同 prompt 集，对合并前后进行交替测试：

- 现有 prep 核心场景、combat 核心场景全部通过。
- 新增同 Chat“创建 NPC → 布置场景 → 施法/状态操作 → 写笔记”混合场景。
- 核对工具选择、写回执、static/turn/readRef 拒绝、DM 歧义、partial/indeterminate 不重放。
- 核心实时任务每类至少取得可比较的多次有效样本，记录 P50 耗时、工具调用数和正确性；P50 退化超过 15% 或任何核心正确性回退时，先优化统一 prompt/工具描述再发布。
- 不用 mock 工具或仅有 import/typecheck 结果替代真实模型与真实 Foundry 验收。

## 14. 需求到实现与验收追踪

| 需求 | 实现章节 | 主要验收 |
| --- | --- | --- |
| MOD-001～007 | §6、§12 M0 | AC-D01～D04；双目录历史对账；统一队列与混合场景。 |
| NOT-001～023 | §7、§9.5、§12 M1/M5 | AC-A01～A04；后台原生、前台跨会话 toast、关闭、定位与 Pet 深链。 |
| BRW-001～022 | §5、§8.1～8.4、§8.6 | AC-B01/B02/B03/B07/B08；视图、runtime、权限、事件和崩溃隔离。 |
| BRW 回收规则 | §8.5 | AC-B04/B05/B06；4 水线、30 分钟、保护集、LRU 与懒重建。 |
| PET-001～036 | §9、§5.2～5.4 | AC-C01～C08；几何、手势、同会话全工具、异常和多平台。 |

## 15. 已确定的技术取舍

1. 内部暂沿用 `prep` profile key 和双历史目录，避免为 UI 去模式化引入大规模存储协议迁移。
2. `conditionsSet` 在 Desktop 按目标类型推导内部策略，首版不改 SDK 页面 runtime；混合世界/现场目标显式拒绝。
3. 每个 Chat 不仅拥有独立 view，也拥有独立 runtime 和 lobby client，避免共享队列与页面源造成隐式耦合。
4. reader 采用每会话状态、当前会话单实例投影；它不计入浏览器水线，后台打开文档只记录目标会话状态。
5. Pet 保留应用顶栏，Foundry 全屏指其下内容区；首版使用紧凑矩形窗口，不采用全屏透明 overlay 或默认鼠标穿透。
6. 普通提问可在 Pet 内完成；工具审批和复杂系统选择回完整 Chat，通过共享会话继续，不复制一套审批语义。
7. 浏览器崩溃只自动原位重建所属空间一次，并设置冷却和显式重试兜底；回收后的空间仍在需要投影或工具调用时懒重建，Chat 和持久化记录不随视图回收。
8. M2 只提供协议和过渡保护，完整后台执行以 M3 为验收点；M4 先验证窗口与手势，M5 再接轻聊，降低双 renderer 调试面。

## 16. 技术评审补充：实现风险、契约修正与原型同步记录

> 本节记录对照真实代码基线（`src/main/*`、`src/renderer/*`、`system-prompts/*`）与交互原型审查发现的机制冲突与落地修正项。其中**涉及交互原型层面的不合理设计已直接在 [统一助手体验原型](prototypes/agent-experience/index.html) 中修改完毕**（见 §16.5 清单），以下技术实现项需在 M0～M5 开发阶段同步纳入契约。

### 16.1 Electron 原生视图图层与窗口几何修正

1. **主窗口全宽顶栏重构及 macOS / F11 `topOffset` 原生遮挡**
   - **现状冲突**：当前分栏并非“上方全宽顶栏 + 下方左右分栏”，而是由 `src/renderer/chat.js:2201` 对整个 `document.body` 设置 `marginRight` 将 `.chat-header` 一并压窄到左栏 `chatWidth`（最小 320px）；且 `src/main/main.js:316` 仅在 `win32 && !isFullScreen()` 时令 `topOffset = TITLEBAR_HEIGHT(36)`，**macOS 与 Windows F11 全屏下 `topOffset` 均为 `0`**（右屏原生 `WebContentsView` 直接顶到 `y = 0`）。
   - **修正口径**：
     - 必须将 `src/renderer/index.html` 改为“顶部独立全宽 36px `.chat-header` + 下方左栏容器让出 `--panel-w`”，否则左栏 320px 放不下新增顶栏控件，且进入 Pet 模式（`chatWidth = 0`）后顶栏会随左栏一起消失。
     - **全平台（含 macOS）在普通分栏与 Pet 模式下统一令 `topOffset = TITLEBAR_HEIGHT`**，否则 macOS 下右屏原生 `WebContentsView` 会从 `y = 0` 直接盖死顶栏右侧的“面板 / VTT·文档 / 桌宠”按钮；macOS 同步评估 `titleBarStyle: "hiddenInset"`（为左侧红绿灯留 `padding-left`），避免出现“系统原生标题栏 + 36px 应用顶栏”双层顶条。Windows F11 真全屏若保持 `topOffset = 0`，需明确此时仅靠桌宠本体/快捷键退出，不依赖被遮挡的顶栏。
     - 顶栏内的控件**不得向下弹出越过 `y = 36px` 进入右屏区域的 HTML 下拉菜单**（原生 `WebContentsView` 恒在主窗口 HTML 之上，任何 CSS `z-index` 均会被腰斩）；窄窗 `VTT / 文档` 切换直接采用顶栏高度内的单按钮一键翻转（原型已同步改为该形态）。

2. **Pet 单一透明 `BrowserWindow` 动态改 `bounds` 的闪帧、吞点击与跨屏异构 DPI 跳变**
   - **风险**：§9.3/§9.4 让同一个透明 `BrowserWindow` 在 `76×62`（仅图标）和 `~360×510`（图标 ∪ 气泡外接矩形）之间调用 `setBounds` 切换。在 Windows / macOS 实机上存在三项硬伤：① 主进程 `setBounds` 移动窗口左上角立即生效，而透明窗内 DOM 将小人挪到新偏移位需等 IPC + 渲染合成，必闪 1～2 帧位置跳动；② 气泡在上方展开时，小人左右两侧大块透明空白区仍在窗口矩形内，不开启鼠标穿透会直接吞掉下方 Foundry 地图/底部宏栏的点击，且点在窗内不触发 `blur`；③ 小人靠近双屏边界（如主屏 150% DPI、副屏 100% DPI）时，展开大窗口跨屏会触发整窗 DPI 缩放比突变导致小人跳变。
   - **修正口径**：将 Pet 拆分为**“桌宠图标窗（固定尺寸 ~84×72）”**与**“轻聊/跨会话通知浮窗（独立无边框置顶窗，按需显隐定位）”两个独立 `BrowserWindow`**（浮窗可作为图标窗的 child 或同级置顶窗）。展开/收起气泡或弹出跨会话紧凑 Toast 时，图标窗 `bounds` 完全不动，从根源消除闪帧、透明空白遮挡、异构 DPI 跳变，同时自然解开 `76×62` 收起态画不下跨会话 Toast（`NOT-003`）的尺寸死锁。

### 16.2 统一助手（M0）与任务调度机制咬合修正

1. **`TaskCoordinator.captureInput` 提交瞬间冻结与“浏览器回收后懒重建 / 首轮打开即写”的 `INPUT_WORLD_UNAVAILABLE` 冲突**
   - **现状冲突**：`src/main/tasks/task-coordinator.js:155-165` 在用户按下发送的瞬间调用 `captureFoundryInputContext`，若当时无 view 或 `game.ready` 未就绪，`binding.metadata` 永久冻结为 `null`；随后 `src/main/foundry-services.js`（第 90、159、228、262 行）所有结构化写工具（`writeActor`、`writeScene`、`importScene`、`setConditions`、`executeAction`）均因 `!metadata?.world` 直接拒绝返回 `INPUT_WORLD_UNAVAILABLE`。
   - **必现故障**：① Chat 的浏览器空间空闲 30 分钟被回收后（或 `preferredSurface = "reader"` / `panelOpen = false` 尚未重建 Foundry 时），用户切回并发出第一句修改指令，提交瞬间 Foundry 尚未完成懒重建，`binding.metadata` 为 `null`——即使同一轮读工具触发懒重建成功，紧接着的结构化写工具也会 100% 失败；② 新会话首句“打开本地 FVTT 并创建 NPC”（有保存 cookie 直进 `/game`）同理全部结构化写失败，只能改走 `browser_evaluate` 兜底。
   - **修正口径**：将**提交瞬间选区快照（`selectedTokenUuids`）**与**世界身份绑定（`world`）**拆开：提交瞬间无就绪页面时 `selectedTokenUuids` 固定为空（禁止迟到补采，防焦点漂移）；但当本轮任务通过 `foundry_open` 或 `BrowserSessionManager` 懒重建首次就绪页面后，允许为该 input 一次性补绑当前 `world`（同一轮后续若再发生跨 world 变化仍拒绝）。

2. **统一提示词 110% 长度限制、工具激增对实时延迟的影响与 `eval` 兜底纪律**
   - **现状冲突**：当前 `system-prompts/prep.md` 约 3,750 字、`combat.md` 约 2,350 字（且 `combat.md:64-66` 残留硬编码测试角色名 *阿弗林/格蕾斯/汉娜/阿拉米尔*）。§6.2 要求统一说明不超过 `prep.md` 的 110%（仅剩 ~375 字净增预算），无法无损容纳 `static → turn → execute`、`declaredRiders`、`activeBuffRiderIds`、`attackRollMode`、`resolution=narrative` 与四态回执规则。同时激活工具从旧战斗模式的 6 个激增至 31～39 个并暴露内置 `read/shell` 与 `browser_evaluate/map_page_eval`，需要通过真实模型验证工具选择与实时延迟，而不是机械压缩能力或封死 eval 兜底路径。
   - **修正口径**：取消机械的“110% 字数上限”，改为受控 token 预算 + §13.3 真实模型 benchmark 正确率与 P50 耗时门槛；重写统一 prompt 时彻底清除 `combat.md:64-66` 的硬编码角色称呼。`browser_evaluate/map_page_eval` 保留完整诊断、内容同步和实时操作兜底能力，不新增针对活跃战斗或 `rejected/partial/indeterminate` 的工具层封禁，也不在代码中识别 eval 写入意图；仅在工具 `description`、`promptGuidelines` 与统一 preamble 中保留简短纪律：结构化工具优先，能力不足时使用公开 Document API 兜底，写前确认目标、写后尽可能回读，结果不确定时先查询实际状态再决定新动作，避免重复写入、补扣或盲目重放。

3. **`AgentHost` 5 分钟淘汰（`SessionRegistry.prune`）与浏览器空间 30 分钟保活的状态断层**
   - **现状冲突**：`src/main/main.js:2322` 每 60 秒执行 `registry.prune()`（默认 `idleMs = 300_000` 即 **5 分钟**淘汰空闲 `AgentHost`），而浏览器空间保活 **30 分钟**。当前 `FoundryServices` 的 `staticSnapshot`、`turnSnapshot` 和 `readRefs`（`src/main/foundry-services.js:24-26`）全部挂在 `AgentHost` 实例内存上——用户离开会话 6 分钟再切回时，页面视图未刷新、JSONL 上下文仍持有 6 分钟前的 `readRef / actionRef`，但 `AgentHost` 已被淘汰重建，导致写操作直接报 `READ_REF_INVALID` / `STATIC_CONTEXT_REQUIRED`。此外 `src/main/main.js:1444` 中 `activityCenter.describe` 仅查询驻留 `allSessionHosts()`，host 淘汰后后台页面事件反查会话信息会返回 `null`。
   - **修正口径**：将与页面实例同生命周期的读取凭证（`staticSnapshot`、`readRefs`，绑定 `{sessionId, browserGeneration}`，在页面导航/重载/崩溃/回收时自动清空）托管到 `BrowserSessionManager` 的会话槽位中，使 host 淘汰重载后只要同一代页面未变即可无缝续接；`activityCenter.describe` 在驻留 host 未命中时回退查询 `navigation` 与合并会话目录缓存。

4. **历史 `combat` 会话的内部 `cwd` 隐藏与写文件引导**
   - **现状冲突**：历史跑团会话 JSONL header 的 `cwd` 均为内部兜底目录 `userData/workspaces/combat`（`src/main/main.js:1329`），而现有 `prepDisplayCwd`（`main.js:1339`）与 `navigationRows`（`main.js:1641`）仅过滤了 `workspaces/prep`。
   - **修正口径**：将 `combatWorkspace` 与 `prepFallbackWorkspace` 一并纳入内部工作区集合（不显示内部路径目录 chip、不进入“最近的文件夹”下拉）；当用户在绑定内部工作区的非空历史会话中触发本地文件写入/备团资料落盘时，提示或允许为该会话绑定真实项目目录，避免文件静默落入 `userData/workspaces/combat`。

5. **全局 `ExecutionScheduler`（默认 `capacity = 2`）下的前台/桌宠实时交互饥饿**
   - **现状冲突**：`src/main/main.js:1358` 默认全局仅 2 个并发执行槽。当两个后台会话挂着长任务时，前台或桌宠绑定会话发送的实时跑团指令会卡在 `queued` 等待后台任务结束。
   - **修正口径**：`ExecutionScheduler` 为当前前台活跃会话（含 Pet 绑定会话）提供 1 个交互优先保底槽位（或总容量上调并区分后台/前台优先级），同时在主对话状态行与桌宠状态芯片中显式展示 `queued`（“等待执行槽位”），避免用户误判为界面卡死。

### 16.3 浏览器空间（M3）与通知（M1）实现细节修正

1. **按 `sessionId` 持久化 `lastPanelUrl`，防止重启后多会话全部串台到全局 `panel-target.json`**
   - **问题**：§10 将 `lastUrl` 定为“仅进程内保存，重启回退全局 `panel-target.json`”。若会话 A 连本地世界 X、会话 B 连线上世界 Y，重启后打开会话 A 点“面板”或调无参 `foundry_open()` 会直接连进会话 B 的世界 Y；再打开 B 还会造成同一 GM 账号双连接同世界互顶。
   - **修正口径**：在 `session-navigation.json` 中为每个 `sessionId` 持久化 `lastPanelUrl`（仅保留 http/https origin 与路径/战役标识，不落敏感凭据），优先于全局 `panel-target.json`；全新空会话用户手动点击顶栏“面板”开关时默认展示 `foundry-empty.html` 空态引导页，不静默挤入上一会话正在运行的战役房间。

2. **后台隐藏 `WebContentsView` 的初始非零视口尺寸与离屏截图验证**
   - **问题**：后台会话首次懒建的 `WebContentsView` 未经过 `ActivePanelProjector.layout()`，初始 `bounds` 为 `0×0`，直接调用 `foundry_screenshot`（`src/main/foundry-screenshot.js:97`）或触发 PixiJS WebGL 初始化会因零尺寸失败或画布塌缩。
   - **修正口径**：`BrowserSessionManager` 创建隐藏 view 时必须赋予非零默认逻辑 `bounds`（取当前主窗面板区计算尺寸，无打开面板时兜底 `1280×800`）；并在 M3a 实测验证 Windows / macOS 下 `view.setVisible(false)` 对 `capturePage(..., { stayHidden: true, stayAwake: true })` 合成帧的影响（若 `SetVisible(false)` 导致平台挂起帧提交，改为移出可视裁剪区或置于底层保活）。

3. **多会话 `DisplayMediaController` 互踩与后台 `WebPermissionPolicy` 超时/快照补推**
   - **问题**：① `src/main/permissions/display-media.js:56` 现有 `this.cancelAll("superseded")` 是全局全清，多会话下必须改为仅取消同一 `sessionId` 的旧请求；② `src/main/permissions/web-permission-policy.js:159, 185` 对未响应请求 60 秒超时计为拒绝、满 3 次永久静默拉黑，且 `permission_request` 仅单次事件广播无会话快照——后台会话请求权限若既不发跨会话提示也不在切回时恢复卡片，会静默超时锁死。
   - **修正口径**：`sessions:snapshot` / 切会话投影时同步下发该会话的 `pendingPermissionRequests`；后台会话触发权限请求时，通过跨会话提示通知用户切回处理（且后台未展示期间的超时不计入恶意重复请求的 3 次永久拒绝计数）。

4. **原生系统通知 `silent: true` 历史默认值核对**
   - `src/main/conversations/desktop-notifications.js:49` 当前写死 `silent: true`。M1 将任务通知改为默认开启的主动提醒后，应去掉硬编码 `silent: true`（或遵循系统通知声音设置），避免后台长任务通知在 Windows 下静默滑入操作中心仍被漏看。

### 16.4 桌宠与主窗口生命周期边界修正（M4/M5）

1. **主窗口隐藏在托盘（`mainWindow.hide()`）期间退出桌宠的窗口唤回**
   - §9.2 规定主窗关闭收进托盘时只隐藏主窗、Pet 继续运行，但仅描述了 `second-instance` 的恢复路径。**补充硬规则**：凡从桌宠侧触发“恢复完整 Chat / 退出桌宠”（包括双击桌宠、轻聊“展开完整对话 ↗”、右键菜单、快捷键、点击工具详情或无 Foundry 会话通知回退完整 Chat），若 `mainWindow` 当前处于 `!isVisible()` 或 `isMinimized()` 状态，必须同步执行 `restoreMainWindow()`（`restore + show + focus`）。同时明确：桌宠模式下点击主窗右上角系统关闭按钮 `×` 收进托盘时，首次给出托盘气泡/轻聊提示“主窗口已收进托盘，桌宠继续陪伴；右键桌宠或托盘可退出”。

2. **桌宠轻聊失焦收起的抑制条件与会话换绑约束**
   - **失焦收起抑制**：除 §9.4 列的 `menuOpen/restoring/notificationNav` 外，当满足任一条件时**不得因 `petWindow` 失焦（如用户点击下方 Foundry 地图核对 Token 或打开系统图片选择对话框）在 200ms 后自动收起气泡**：① 用户在气泡顶栏开启“钉住”；② 轻聊输入框存在未发送草稿文本或待发送图片附件；③ 当前绑定会话处于 `running` 流式输出中或存在待处理的 `waiting_user` 提问卡/系统权限提示；④ 正在打开本地图片文件选择器。
   - **无 Foundry 会话通知分流与换绑回切**：桌宠模式下点击其他会话通知时，必须先校验目标会话是否满足 `PET-001`（已有可用 Foundry 视图）：**若目标会话无可用 Foundry 视图（如纯文档/资料整理会话），必须自动退出桌宠恢复完整 Chat 并定位目标**，不得留在桌宠模式投影空白背景；若存在多个已打开 Foundry 视图的会话，轻聊气泡头部提供活跃 Foundry 会话快速切换，且桌宠模式下点击主窗顶栏 `☰`（会话抽屉）或 `⚙`（设置）统一先退出桌宠恢复普通模式再打开对应面板，不留无响应按钮。

3. **快捷键 `Ctrl/Cmd+Shift+D` 与设置页键位/DevTools 协调**
   - main 侧 `before-input-event` 拦截须读取与设置页统一的快捷键配置（或在设置页快捷键列表中展示该绑定并做冲突校验），避免与用户自定义语音按键冲突；同时仅绑定主窗、Foundry、reader 与 Pet 的 `webContents`，不绑定分离的 DevTools 窗口 `webContents`，避免抢占 `--dev` 调试快捷键。

### 16.5 已在交互原型中直接同步完成的修改清单

以下与设计稿/交互层直接相关的不合理点，**已直接在 [统一助手体验原型](prototypes/agent-experience/index.html) 中修改生效**，实现时可直接以更新后的原型为准：

1. **窄窗顶栏 `VTT / 文档` 切换去下拉化**：移除了向下跨越 36px 顶栏边界的 `#surface-menu` HTML 下拉浮层，改为顶栏高度内的单按钮一键翻转（`VTT ⇄` / `文档 ⇄`），避免真实 Electron 下被右屏原生 `WebContentsView` 裁切。
2. **跨会话 Toast 避让右屏原生视图 & 桌宠独立通知浮窗**：普通模式右栏打开（`.with-panel`）时，主窗 `#toast-stack` 自动避让右屏宽度落入左栏 Chat 区；桌宠模式下不再往被全屏 Foundry 覆盖的主窗顶层渲染假 Toast，改由锚定在桌宠旁的独立紧凑浮窗 `#pet-toast-stack` 承载，开启桌宠“勿扰”时自动聚合为角标计数（`+N`）并在气泡内汇总。
3. **已读 / 已回答 / 关闭通知开关时自动清理 Toast**：用户主动切换到目标会话、回答对应提问卡、删除会话或关闭“任务通知”总开关时，立即自动移除对应活跃 Toast，不再留存虚线框“已读或已失效”视觉噪音（并发失效点击保护保留在评审台“模拟过期通知”用例中独立验证）。
4. **桌宠通知深链按目标会话是否有 Foundry 智能分流 & 气泡内会话回切**：桌宠模式下点击**有活动 Foundry** 的其他会话通知时在桌宠内换绑，并在气泡头部提供已开 Foundry 会话的快速下拉切换（解决换绑后切不回原跑团会话的死胡同）；点击**无活动 Foundry** 的纯文档/资料会话通知时，自动退出桌宠回到完整 Chat 定位目标（严守 `PET-001`）。评审台场景 4 已拆分为这两个独立模拟按钮供对照验证。
5. **桌宠轻聊补齐图片附件（`PET-036`）、气泡“钉住”与智能失焦保护**：轻聊输入栏已补齐 `+` 添加图片按钮与 `#b-attach-strip` 附件芯片条；气泡头部新增“钉住”按钮，且在已钉住、有未发草稿/待发图片、任务运行中或存在待答提问卡时，点击下方 Foundry 地图核对现场会自动抑制 200ms 失焦收起。同时在状态映射中补齐了 `queued`（等待槽位）表现。
6. **修复桌宠模式下顶栏 `☰` / `⚙` 交互与后台工具 `hidden: true` 回执不可变性**：桌宠模式下点击顶栏 `☰` 会话列表或 `⚙` 设置会先自动退出桌宠恢复普通分栏再展开抽屉/设置弹窗（消除死按钮与原生视图遮挡）；切回后台执行过 web use 的会话时，历史工具卡保留 `后台隐藏视图`（`hidden: true`）不可变回执标记，不再在切换时篡改历史记录。
