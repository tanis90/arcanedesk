# 统一助手、长任务通知、会话浏览器空间与桌宠模式产品需求（PRD）

> 状态：评审稿。日期：2026-12-22。
> 范围：ArcaneDesk Desktop（Windows / macOS），覆盖备团与跑团模式统一、长任务完成提示、
> Chat 与 Chrome/Foundry 浏览器空间解耦、桌宠及轻量对话。本文是四项需求的统一产品与验收口径；
> 实施时可按第 12 节拆分。
> 可交互设计稿：[统一助手体验原型](prototypes/agent-experience/index.html)（离线 HTML，包含五个评审场景）。
> 技术方案：[统一助手体验技术方案](agent-experience-technical-plan.md)。

## 1. 背景

当前 Desktop 已支持多个 resident Chat 和后台任务，但四项体验仍不完整：

1. 长任务在后台完成后，系统通知默认关闭；应用在前台时，其他会话完成只有较弱的活动标记，
   用户容易错过结果。
2. 多个 `AgentHost` 共用同一套 `foundryView / foundryRuntime / panel profile`。Chat A 在后台
   执行 web use 时，可以直接打开或改变 Chat B 正在使用的右侧面板。
3. 用户希望专注于 Foundry 页面时，仍能通过轻量对话使用完整 Agent 能力。现有分栏需要持续
   为 Chat 留出空间，缺少可自由摆放、随时恢复完整 Chat 的桌宠形态。
4. 备团与跑团被拆成两个模式，用户需要在内容准备和实时操作之间显式切换。跑团模式早期的
   轻量化价值随着模型能力提升已减弱，当前分离反而增加了理解成本和重复工作。

相关现状：

- 多会话宿主已经存在：`src/main/conversations/session-registry.js`。
- 面板和 Foundry 运行时仍是全局单例：`src/main/main.js`、`src/main/panel-surface-controller.js`。
- 任务状态、活动中心和系统通知链路已经存在：
  `src/main/tasks/task-coordinator.js`、`src/main/conversations/activity-center.js`、
  `src/main/conversations/desktop-notifications.js`。

## 2. 产品目标

1. 备团与跑团合并为一个助手，同一 Chat 可以完成内容准备、世界编辑和实时跑团操作。
2. 长任务在后台或其他会话完成时，用户能明确收到提示，并能通过一个设置彻底关闭主动提示。
3. 每个 Chat 在自己的浏览器空间中执行 web use；后台任务不能打开、导航或改变其他 Chat 的面板。
4. 切换 Chat 只切换浏览器投影，页面和后台任务保持运行；系统以可解释的资源策略回收长期空闲页面。
5. 用户可以把当前 Foundry 页面扩展到整个应用内容区，将 Chat 收为可拖动的蓝色桌宠，并随时进行
   轻量对话或恢复完整分栏。
6. 普通 Chat、桌宠和通知深链始终使用同一个 `sessionId / AgentHost / TaskCoordinator`，不产生
   第二份会话或第二套工具能力。

## 3. 非目标

- 不在本期提供每个 Chat 多个浏览器标签页。
- 不在本期按 Chat 隔离 Foundry cookie 或支持同站多账号；浏览器控制权隔离与登录态隔离分开处理。
- 不新建独立于现有 Foundry/WebContents 工具链的通用 browser-use 子系统。
- 不引入任务时长阈值、按会话通知开关或按通知类型设置的多组开关。
- 不在桌宠中内嵌操作系统媒体权限、显示器选择等复杂系统选择器；这些场景可回到完整 Chat 处理。
- 不采用全屏透明 overlay、全局鼠标钩子或默认鼠标穿透。
- 不在首期引入 Live2D/Spine、宠物商店、角色包生态或桌宠主动闲聊。
- 应用完整重启后不自动恢复任何浏览器视图；聊天历史仍按现有机制恢复。

## 4. 用户与核心场景

### 4.1 后台长任务

用户在 Chat A 发起备团或世界构建任务，切到 Chat B 继续聊天。A 完成、失败或需要用户回答时，
用户看到明确提示；点击后进入 A 的对应位置。应用处于后台时，用户收到系统原生通知。

### 4.2 多会话 web use

Chat A 在一个 Foundry 页面执行任务，用户切到 Chat B 进行普通对话。B 的右栏保持自己的状态，
A 继续在隐藏页面中执行。切回 A 时恢复同一页面，不发生重新加载。

### 4.3 多会话并存与资源回收

多个 Chat 可以同时进行 web use。系统只在浏览器空间超过回收水线后，回收非当前、无活动且长期
空闲的页面。任务活跃、等待用户或近期仍有交互的页面不因数量超限被关闭。

### 4.4 桌宠轻聊

用户打开 Foundry 后进入桌宠模式，Foundry 占满应用内容区，蓝色桌宠出现在用户指定位置。
用户单击桌宠进行轻量对话，所有 Agent 工具仍可使用；双击或点击显式按钮恢复完整 Chat。

## 5. 范围与优先级

| 模块 | 需求 | 优先级 | 依赖 |
| --- | --- | --- | --- |
| D | 备团与跑团统一为单助手，历史会话兼容 | P0 | 现有 Agent 与任务能力 |
| A | 默认任务通知、跨会话应用内提示、通知定位与关闭 | P0 | 现有任务与活动中心 |
| B | 每 Chat 一个浏览器空间、前台投影、后台保活 | P0 | 多 resident AgentHost |
| B | 4 个常驻空间回收水线、30 分钟空闲宽限期 | P0 | 浏览器空间管理器 |
| C | 桌宠进入/退出、独立窗口、拖拽与位置记忆 | P1 | B 的会话投影能力 |
| C | 轻量对话、工具状态、通知深链、异常恢复 | P1 | 桌宠外壳与共享会话命令链 |

## 6. A：长任务完成提示

### 6.1 通知触发

| ID | 需求 |
| --- | --- |
| NOT-001 | `completed / failed / waiting_user` 复用现有任务状态链生成通知；`stopped / interrupted` 不主动通知。 |
| NOT-002 | 应用不在前台时，使用系统原生通知。 |
| NOT-003 | 应用在前台但事件属于非当前 Chat 时，显示应用内 toast，包含会话名称与完成、失败或等待回答状态。 |
| NOT-004 | 用户正在查看的当前 Chat 不弹完成 toast，沿用对话流、任务状态和未读标记。 |
| NOT-005 | 首版不按任务时长过滤。是否提示由任务终态和会话可见性决定。 |
| NOT-006 | 同一任务同一终态只通知一次；应用重启和历史快照恢复不补发完成通知。 |

### 6.2 默认开启与关闭

| ID | 需求 |
| --- | --- |
| NOT-010 | 设置页提供统一的“任务通知”开关。无配置文件的新安装默认开启。 |
| NOT-011 | 用户显式关闭的偏好持久化，升级和重启不得重新打开。 |
| NOT-012 | 关闭后，系统通知和跨会话完成 toast 都停止；活动中心、会话未读标记和对话内状态仍保留。 |
| NOT-013 | 系统不支持或拒绝原生通知时，设置页显示真实状态；应用内活动中心继续可用。 |

### 6.3 点击定位

| ID | 需求 |
| --- | --- |
| NOT-020 | 点击完成或失败通知，切换到目标 Chat 并滚动到最后一条回复，短暂标识任务终态。 |
| NOT-021 | 点击等待回答通知，切换到目标 Chat 并定位到提问或审批卡。 |
| NOT-022 | 通知失效、会话已删除或任务已被读取时，不跳转到过期目标。 |
| NOT-023 | 桌宠模式下点击通知，展开目标会话的轻聊并投影该会话的 Chrome；用户可再选择完整 Chat。 |

## 7. B：Chat 与浏览器空间解耦

### 7.1 所有权模型

每个 Chat 在首次 web use 时懒创建一个 `SessionBrowserContext`，归属固定为当前 `sessionId`：

```text
SessionBrowserContext
├─ view: WebContentsView
├─ runtime: PageProfileRoutedRuntime
├─ profileId
├─ permissionState
├─ preferredSurface: foundry | reader
├─ panelOpen
├─ lastActivityAt
└─ operationState
```

| ID | 需求 |
| --- | --- |
| BRW-001 | 每个 Chat 首版最多持有一个独立浏览器空间；不同 Chat 的 view 和 runtime 不共用。 |
| BRW-002 | `AgentHost` 只能通过 `getMyView / getMyRuntime / openMyFoundry / getMyPanelProfile` 访问自己的空间。 |
| BRW-003 | 浏览器归属在 attach 时冻结；工具不能枚举、认领或操作其他 `sessionId` 的空间。 |
| BRW-004 | `profileId`、临时权限、工具 loadout、导航和崩溃状态按会话隔离。 |
| BRW-005 | `panel_status / panel_layout / panel_pointer / world_info` 携带 `sessionId`，renderer 只消费当前会话事件。 |
| BRW-006 | `lobbyClient` 等共享连接可以保留，但页面 getter 和运行时调用必须按会话绑定。 |

### 7.2 前台投影与后台执行

新增 main 侧 `BrowserSessionManager` 作为空间唯一所有者；现有面板控制器调整为
`ActivePanelProjector`，只管理当前会话视图的显隐、bounds 和 surface。

| ID | 需求 |
| --- | --- |
| BRW-010 | 当前 Chat 显式打开 Foundry 时，可以展开右栏。 |
| BRW-011 | 非当前 Chat 执行 web use 时，在自己的隐藏视图中执行，不发送打开面板事件；工具结果标记 `hidden: true`。 |
| BRW-012 | A 切到 B 时隐藏 A 的视图并展示 B 自己的面板状态；B 无面板时右栏收起。 |
| BRW-013 | 切回 A 时恢复原视图和 preferred surface，切会话本身不导航、不刷新、不销毁。 |
| BRW-014 | 用户手动关闭面板只隐藏投影，后台任务和页面继续运行。 |
| BRW-015 | 非当前会话页面静音；执行需要活跃页面的工具时禁用对应后台节流，空闲后恢复节流。 |
| BRW-016 | 删除 Chat 时销毁其视图、runtime、监听器和临时权限；其他会话不受影响。 |
| BRW-017 | 单个视图崩溃时只原位重建所属空间；持久化权限选择与 Chat 历史保留。 |
| BRW-018 | 普通模式的 VTT/文档 切换位于 ArcaneDesk 顶栏“面板”和“桌宠”之间；面板关闭时隐藏，窄窗使用紧凑下拉。 |

### 7.3 Cookie 与登录态

| ID | 需求 |
| --- | --- |
| BRW-020 | 默认沿用共享 Chromium session 和现有 `foundry-sessions.json`，同 origin 的 Foundry 登录态可复用。 |
| BRW-021 | 共享登录态不赋予跨会话工具访问权；view、runtime、profile 和临时权限仍按 `sessionId` 隔离。 |
| BRW-022 | 用户级 `panel-target.json` 继续作为重建时的地址兜底；进程内各空间另记自己的最后 URL。 |
| BRW-023 | 同站多账号所需的 per-session partition 留待独立需求评审。 |

### 7.4 “4 个浏览器空间”的准确语义

4 是当前单主窗口下的**默认常驻回收水线**。按当前产品形态，它表示整个 App 合计 4 个
Foundry/Web use `WebContentsView`，不是每个 Chat 4 个。

以下对象不计入该预算：本地 Markdown reader、surface 切换器和桌宠 renderer。

Chat 数量、同时进行 web use 的 Chat 数量均不受 4 限制；系统允许在保护对象较多时暂时超过水线。
水线值做成主进程配置项，首期不提供设置页。

### 7.5 回收算法

**候选条件必须全部满足：**

1. 不是当前正在展示的 Chat。
2. 没有 `running / queued / waiting_user / stopping` 任务。
3. 没有工具操作、截图、页面加载、下载或媒体播放。
4. 最近 30 分钟没有工具调用、页面导航或用户交互。

**触发检查的时点：**

- 新建空间后总数超过 4 个。
- 任务、工具、截图、加载或下载结束。
- 切换会话或关闭面板。
- 每 5 分钟定时检查。

**回收过程：**

1. 从满足全部条件的候选中按 `lastActivityAt` 从最旧到最新排序。
2. 依次销毁视图、runtime、监听器和临时权限，直到总数不超过 4 个或没有候选。
3. 没有候选时允许暂时超额保留，不强制关闭任何页面。
4. 切换会话本身不直接回收；关闭面板也不会让未满 30 分钟的页面立即失效。
5. 删除 Chat 立即销毁所属空间；退出 App 销毁全部空间，二者均不受 30 分钟限制。

**回收后恢复：**

- Chat、模型、任务记录和持久化设置保留。
- 用户切回被回收的 Chat 时，按该会话最后 URL 懒重建视图。
- 页面重新加载，未提交的页面本地状态可能丢失。
- 重建后再次超过水线时，重新执行同一算法。

**示例：**

A 正在执行，B 等待用户，C 空闲 5 分钟，D 空闲 35 分钟。E 创建第 5 个空间时，只有 D
符合条件，因此立即回收 D，保留 A/B/C/E。若 D 也只空闲 5 分钟，则暂时保留 5 个；待 D
空闲达到 30 分钟后的下一次检查再回收。

### 7.6 分阶段迁移

1. 面板事件协议增加 `sessionId`，后台会话禁止直接打开当前面板。
2. 抽离 `BrowserSessionManager`，先保持单会话行为兼容，再迁移 view 工厂、导航、权限和崩溃监听。
3. `AgentHost` 改为注入会话绑定的 runtime/view/open/profile，完成多会话隐藏视图执行。
4. 面板控制器改为投影器，关闭面板只隐藏；清理全局 `activeProfileId` 和临时权限写路径。
5. 加入回收策略、后台静音和完整生命周期回归。

## 8. C：桌宠模式与轻量对话

### 8.1 进入桌宠模式

提供三个入口：

1. **顶栏主入口**：现有“面板”按钮旁新增蓝色小人“桌宠”按钮；宽窗显示文字，窄窗只显示图标。
2. **托盘模式项**：“普通模式 / 桌宠模式”二选一。
3. **应用内快捷键**：`Ctrl/Cmd + Shift + D`，接入现有快捷键注册表。

| ID | 需求 |
| --- | --- |
| PET-001 | 当前 Chat 已有可用的 Foundry 视图时才可进入（Foundry 可在阅读器下方保活）；否则提示先打开面板，不自动导航。 |
| PET-002 | 进入前保存窗口 bounds、最大化/全屏状态、分栏宽度和当前 surface，作为返回现场。 |
| PET-003 | 进入后当前会话 Foundry 视图占满应用内容区，隐藏 VTT/文档切换且不提供文档 surface；Chat renderer 保持加载但不接收交互。 |
| PET-004 | 桌宠全屏指应用内容区全屏；不主动切换操作系统全屏。进入前已处于 F11 状态时保持并在返回时还原。 |
| PET-005 | 首次使用显示版本化引导：“拖动摆放，单击轻聊，双击返回完整对话”；后续版本可用新 `onboardingVersion` 再引导一次。 |
| PET-006 | 进入和退出不重启 AgentHost、不中断任务、不新建会话。 |

### 8.2 窗口与状态机

采用独立透明 `pet BrowserWindow`，主窗口继续承载 Foundry。Pet 窗口透明、无边框、置顶、
不进入任务栏；轻聊气泡在同一 Pet 窗口内展开。

```text
NORMAL ↔ PET_COLLAPSED ↔ PET_EXPANDED
```

`PetModeController` 是模式切换唯一 owner；`ActivePanelProjector` 提供当前会话 Chrome 全屏和恢复
分栏两个动词，Pet 不直接操作其他会话的 view。

### 8.3 退出与恢复

| ID | 需求 |
| --- | --- |
| PET-010 | 双击桌宠恢复完整 Chat。 |
| PET-011 | 轻聊顶部常驻“展开完整对话 ↗”按钮，提供不依赖双击的可发现入口。 |
| PET-012 | 右键菜单、托盘模式项和同一快捷键也可恢复普通模式。 |
| PET-013 | 恢复时还原进入前的窗口几何、分栏宽度、VTT/文档 surface 和切换控件；Pet 退出不销毁 Chrome。 |
| PET-014 | 主窗收进托盘时 Pet 保留，任务和轻聊继续；通过 second-instance 恢复时回到完整主模式。 |

### 8.4 拖拽手势

| ID | 需求 |
| --- | --- |
| PET-020 | 使用 pointer capture；移动超过 4px 才进入拖拽，并保留按下点与桌宠的相对偏移。 |
| PET-021 | 拖动更新按 16ms 合帧后调用 `setPosition`，拖动过程不写配置。 |
| PET-022 | drag-end 才持久化位置；拖拽后 500ms 内抑制普通点击动作。 |
| PET-023 | 单击延迟 260ms 等待双击；超时后展开/收起轻聊。双击取消单击计时器并恢复完整 Chat。 |
| PET-024 | 拖拽取消本次单击和双击，松手不得误开轻聊。 |

### 8.5 位置记忆与屏幕适配

首次进入时，桌宠默认位于 Foundry 内容区右下角。位置是用户级 UI 偏好，不按 Chat 分开保存。

采用混合位置模型：

- **Foundry 内容区内**：保存 `displayId`、最近角落和归一化偏移。主窗口移动、resize、最大化、
  还原或全屏变化时，按当前 Foundry 内容区重新计算。
- **内容区外或其他显示器**：保存 `displayId + 绝对坐标`，允许用户按桌面习惯摆放。
- **显示器拔插或坐标失效**：回退到当前 Foundry 右下角。
- **防丢失**：桌宠超过自身 25% 被拖出可用工作区时，自动轻推回可见区域。

位置持久化到现有 `ui.json`，拖动结束写入一次。Pet 与 Foundry 的几何计算统一使用 DIP，避免
Windows DPI 缩放导致偏移；右键菜单使用系统默认光标锚点，不手算屏幕坐标。

### 8.6 轻聊与工具

| ID | 需求 |
| --- | --- |
| PET-030 | Pet 继续传当前 `sessionId + mode + generation`，与完整 Chat 共用会话命令服务。 |
| PET-031 | AgentHost、TaskCoordinator 和审批语义不复制；当前会话在完整 Chat 中已有的全部工具保持可用，工具 allowlist 不因 Pet 扩大或缩小。 |
| PET-032 | 主 Chat 与 Pet 消费同一会话事件流；Pet 只接收绑定会话的内容，高频 `message_delta` 按约 100ms 合帧。 |
| PET-033 | 轻聊显示最近消息和紧凑工具卡；点击工具详情可回完整 Chat 定位。 |
| PET-034 | 普通提问可在气泡内回答；操作系统权限、媒体源选择等复杂交互提供一键回完整 Chat。 |
| PET-035 | Pet 使用独立最小 preload 和 sender 校验，不开放 provider、凭据或其他敏感设置接口。 |
| PET-036 | 图片输入、停止任务、等待回答和失败重试沿用完整 Chat 的参数校验与任务语义。 |

### 8.7 气泡与辅助交互

- 单击桌宠展开/收起轻聊。
- 气泡优先向上展开，空间不足时向下或向侧方展开，并限制在工作区内。
- Esc 收起气泡，不退出桌宠。
- Pet 失焦后延迟约 200ms 收起气泡；恢复完整 Chat 等显式操作不误触该规则。
- 右键菜单包含：恢复完整 Chat、打开轻聊、勿扰、退出桌宠。
- 勿扰只影响桌宠主动动效与提示聚合，不停止任务，不改变全局任务通知设置。

### 8.8 桌宠状态与视觉

沿用已确认的圆润蓝色小人，首版使用 SVG/WebP + CSS 或少量序列帧：

| 状态 | 表现 |
| --- | --- |
| idle | 静态或低频呼吸 |
| running / thinking | 眼部或外圈低频动效 |
| waiting_user | 明确角标 |
| completed | 一次短促弹跳或对勾 |
| failed | 红色状态点 |
| dragging | 抓取/悬空姿态，可沿方向做轻量变化 |

动画遵循系统 reduced-motion；勿扰或后台时停止持续动画。Pet 页面不加载完整 Markdown/Mermaid
渲染链，控制额外 renderer 开销。

### 8.9 通知与异常恢复

- 通知属于当前 Pet 会话：展开轻聊并定位目标。
- 通知属于其他会话：经用户点击后切换 Pet 绑定和 Chrome 投影，再展开目标会话。
- Pet renderer 崩溃：按保存位置与当前 `sessionId` 重建并重新拉取会话快照。
- Foundry 视图崩溃：走所属会话的独立恢复流程，Pet 保持并展示连接状态。
- 当前会话被删除：关闭对应 Chrome，Pet 回退到可用的当前会话；无可用会话时恢复普通空会话页。

## 9. 统一技术契约

```text
SessionRegistry
  └─ AgentHost（每 Chat 一个）
       ├─ TaskCoordinator
       └─ SessionBrowserContext（首次 web use 懒建）

BrowserSessionManager：空间所有权、保护状态、LRU 回收
ActivePanelProjector：当前 Chat 的右栏/全屏投影
ConversationCommandService：完整 Chat 与 Pet 共用的输入、停止、回答和快照
PetModeController：NORMAL / PET_COLLAPSED / PET_EXPANDED
RendererEventRouter：按窗口和 sessionId 路由事件
```

数据与持久化边界：

| 数据 | 作用域 | 持久化 |
| --- | --- | --- |
| Chat、模型、任务记录 | sessionId | 沿用现有会话存储 |
| 浏览器 view/runtime | sessionId | 仅进程内 |
| 进程内最后 URL、preferred surface | sessionId | 进程内；地址兜底沿用 panel-target |
| Foundry 登录 cookie | origin | 沿用现有共享登录记忆 |
| 任务通知开关 | 用户全局 | `notifications.json` |
| 桌宠位置、引导版本 | 用户全局 | `ui.json` |
| 浏览器回收水线与空闲宽限期 | App 配置 | 主进程常量或可部署配置，首期无 UI |

安全约束：

- 远端 Foundry/Web 页面继续 `contextIsolation: true`、`nodeIntegration: false`，不获得 Pet/Chat IPC。
- Pet IPC 只信任自己的本地主 frame；完整 Chat 的信任校验不向 Pet 或远端页面放宽。
- 工具跨会话寻址 fail closed；迟到的 attach、事件和回收事务不能复活已删除会话的 view。
- 遥测只记录功能类别、状态、耗时和数量，不采集 URL、页面内容、对话文本或桌宠精确位置。

## 10. 异常、兼容与可访问性

1. **配置损坏**：通知或 UI 配置无法解析时使用安全默认值，并在设置页显示存储错误；不影响 Chat。
2. **原生通知不可用**：保留应用内 toast 和活动中心，不重复请求系统权限。
3. **多显示器/DPI**：覆盖 Windows 100%/150% 缩放、任务栏位于上/下/左/右、显示器拔插和 macOS 多屏。
4. **窗口极窄**：顶栏桌宠按钮退为图标；轻聊尺寸受工作区约束，不遮挡系统窗口控制按钮。
5. **键盘可操作**：进入、轻聊、收起和恢复均有键盘或显式按钮路径，双击不是唯一退出方式。
6. **i18n**：所有按钮、toast、引导、右键菜单、错误和空态同步交付 zh-CN / en-US。
7. **Reduced motion**：持续动效关闭，模式切换退化为即时显隐。

## 11. 验收标准

### 11.1 A：通知

- **AC-A01**：新安装默认开启任务通知；关闭并重启后保持关闭，系统通知和跨会话 toast 均不再出现。
- **AC-A02**：应用在后台时，A 完成只发一次系统通知；重启不补发。
- **AC-A03**：用户正在 B 时，A 完成/失败/等待回答显示对应应用内 toast；当前 B 完成不额外汇弹 toast。
- **AC-A04**：完成通知定位到 A 的最后回复，等待回答通知定位到对应卡片；已删除会话不产生过期跳转。

### 11.2 B：浏览器空间

- **AC-B01**：A 后台持续 web use，切到 B 后 B 的右栏不被打开或导航；切回 A 时 view 对象和页面保持一致。
- **AC-B02**：A/B 可同时持有不同 URL、profile、工具 loadout 和 runtime 调用，结果互不串扰。
- **AC-B03**：关闭 A 面板只隐藏视图，任务继续；删除 A 只销毁 A 的空间。
- **AC-B04**：四个空间中仅 D 空闲超过 30 分钟时，新建 E 立即回收 D；C 空闲不足 30 分钟不得被回收。
- **AC-B05**：所有超额空间均受保护时允许暂时超过 4 个；保护解除且达到空闲宽限期后，后续检查自动收敛。
- **AC-B06**：切回被回收的 Chat 时按最后 URL 重建，Chat 和模型历史不变；未提交页面状态丢失有明确实现说明。
- **AC-B07**：同 origin 登录态可复用，但 A 的工具无法枚举或调用 B 的 view/runtime。
- **AC-B08**：单空间崩溃、迟到事件和删除竞态不影响其他会话，不复活已销毁空间。

### 11.3 C：桌宠

- **AC-C01**：无活动 Foundry 时入口给出引导；有活动 Foundry 时进入不新建 AgentHost，退出后窗口和分栏现场一致。
- **AC-C02**：移动小于 4px 保持点击语义，超过 4px 进入拖拽；拖拽松手不误开轻聊。
- **AC-C03**：双击恢复时不先闪过单击气泡；轻聊顶部按钮和快捷键也能恢复。
- **AC-C04**：拖动过程无配置文件高频写入，drag-end 只保存一次；重启后恢复位置。
- **AC-C05**：主窗移动、resize、最大化和全屏变化后，Pet 按 Foundry 内容区重定位；区外绝对坐标与显示器失效回退有效。
- **AC-C06**：Pet 发出的消息在完整 Chat 中属于同一 `sessionId`；工具事件只投影一次，所有工具能力保持。
- **AC-C07**：Esc、失焦、右键、通知深链、Pet 崩溃重建和托盘行为符合第 8 节。
- **AC-C08**：Windows/macOS、多屏、150% DPI、中英文和 reduced-motion 下无遮挡、漂移或不可恢复状态。

## 12. 分阶段交付

### M0：统一备团与跑团模式

- 统一为单助手，取消用户侧模式切换。
- 同一 Chat 支持内容准备、世界编辑和实时跑团操作。
- 保留历史会话、输入与执行纪律，完成 AC-D01～AC-D04。

### M1：任务通知

- 默认开启与设置迁移。
- 跨会话应用内 toast。
- 完成/失败定位与桌宠通知协议预留。
- 完成 AC-A01～AC-A04。

### M2：面板协议与即时止烦

- 面板事件增加 `sessionId`。
- 后台会话禁止直接打开当前面板。
- 增加 A 后台 web use、B 普通聊天的回归用例。

### M3：浏览器空间与回收

- `BrowserSessionManager`、per-session runtime/view/profile/权限。
- 前台投影、后台隐藏执行、关闭只隐藏、崩溃与删除生命周期。
- 4 个水线、30 分钟宽限期、保护集和 LRU。
- 完成 AC-B01～AC-B08。

### M4：桌宠外壳

- `PetModeController`、独立 Pet 窗口、三个进入入口与显式恢复。
- 4px/16ms/260ms 手势、混合位置模型、首次引导、右键与 Esc。
- 完成桌宠几何和手势验收后再接轻聊。

### M5：轻聊与发布收口

- 共享会话命令服务、双 renderer 事件路由、工具卡与通知深链。
- 完成全部 AC-C 用例和 Windows/macOS 实机回归。
- 先进入 `private-beta`，通过后再扩大发布。

M0 先于 M2/M3，避免在两种模式上重复改造；M1 可与 M0 并行；M4 依赖 M3 的会话投影；
M5 依赖 M4 的窗口与手势稳定性。

## 13. 测试与质量门槛

1. 新增纯逻辑单测：回收候选与排序、Pet 状态机、手势仲裁、位置锚点、通知可见性。
2. 扩展现有测试：`desktop-notifications`、`activity-center`、`panel-surface-controller`、
   `session-registry`、`agent-host-tools`、`direct-foundry-runtime`。
3. 真实 Electron 集成：两个 resident Chat 同时 web use、视图身份保持、删除/崩溃/回收竞态。
4. Pet 双 renderer：同一任务事件不重复、不串会话，恢复完整 Chat 后历史和流式状态一致。
5. 每次 Desktop 代码变更必须通过 `npm run typecheck --workspace arcane-desktop` 与
   `npm test --workspace arcane-desktop`；发布前执行仓库标准验证和对应 e2e。

## 14. 已拍板决策

- 备团与跑团统一为单助手，不再提供用户侧模式切换；实时执行纪律继续保留。
- 任务通知默认开启，可全局关闭；首版不按任务时长过滤。
- 每 Chat 一个浏览器空间，cookie 默认共享，工具与运行时按会话隔离。
- 4 个是整个 App 的默认回收水线；只允许回收非当前、无活动且空闲超过 30 分钟的空间。
- 桌宠使用独立透明小窗，Foundry 占满应用内容区；桌宠内隐藏 VTT/文档切换，退出后恢复原 surface；主 Chat 不重构为 WebContentsView。
- 普通模式的 VTT/文档 切换放在顶栏“面板”和“桌宠”之间，不再占用 Foundry 页面工具栏。
- 顶栏“桌宠”是主入口，托盘和快捷键为辅助入口；双击与显式按钮都可恢复。
- 桌宠可拖动，Foundry 内使用相对锚点，区外使用绝对坐标；drag-end 才保存。
- 轻聊复用同一 AgentHost 和当前会话全部工具，复杂系统选择器可回完整 Chat。
- 首版不做全屏透明 overlay、鼠标穿透和 Live2D。

## 15. 参考资料

- ZCode：[对话级标签页隔离](https://github.com/zai-org/ZCode/blob/main/docs/browser-use/2026-07-14-browser-tab-conversation-isolation-spec.md)
- ZCode：[共享浏览器登录分区设计](https://github.com/zai-org/ZCode/blob/main/docs/browser-use/2026-07-07-unified-webcontentsview-browser-design.md)
- ZCode：[浏览器资源预算与 LRU](https://github.com/zai-org/ZCode/blob/main/docs/browser-use/2026-07-31-browser-tab-residency-budget-spec.md)
- [dsh-pet-codex](https://github.com/zhengendong/dsh-pet-codex)：独立 Electron Pet、4px 拖拽阈值、260ms 单击延迟、drag-end 保存。
- [VPet](https://github.com/LorisYounger/VPet)：拖拽抓取点和 25% 防丢规则。
- [duzexu/desktop-pet](https://github.com/duzexu/desktop-pet)：16ms 拖动合帧、拖拽事件抑制、版本化引导；GPL-3.0，仅借鉴交互，不复制代码。
- [Open-LLM-VTuber](https://github.com/Open-LLM-VTuber/Open-LLM-VTuber)：普通/Pet 模式切换与窗口几何恢复；不采用其全屏透明 overlay 路线。


## 16. D：统一备团与跑团模式（增补）

### 16.1 产品原则

跑团模式是早期为降低模型理解和执行成本而做的轻量化特化。随着模型能力提升，统一助手
已经可以同时承担内容准备和实时操作，不再要求用户理解或管理两个模式。

统一后仍保留 DM 裁定边界、先读现场再执行、结果不确定时不重放等执行纪律。统一模式
不以牺牲世界写入正确性换取界面简化。

### 16.2 产品行为

| ID | 需求 |
| --- | --- |
| MOD-001 | 产品只提供一个 Arcane 助手，顶栏移除备团/跑团切换。 |
| MOD-002 | 同一 Chat 可以整理资料、创建和编辑世界内容、施法、攻击、管理状态及处理实时跑团指令。 |
| MOD-003 | 用户不需要因当前处于备团、探索或战斗而手动切换能力；实时操作仍遵循现有执行纪律。 |
| MOD-004 | 长任务中的新消息默认排队，需要立即插话时提供明确的“立即发送”操作。 |
| MOD-005 | 历史备团和跑团会话继续可见、可打开，正文、模型选择、草稿和未消费输入保留。 |
| MOD-006 | 历史跑团会话使用统一助手继续工作，不恢复独立模式切换或另一套用户行为。 |
| MOD-007 | 工作目录、任务通知、会话管理、浏览器投影和桌宠在统一助手下表现一致。 |

### 16.3 质量要求

- 现有备团和跑团核心场景的正确性不得因合并下降。
- 使用真实模型和 Foundry 场景比较合并前后的工具调用、耗时与错误路径。
- 核心实时任务若出现明显耗时或正确性回退，先优化统一助手再发布。
- 结构化实时操作不应退回到临时页面脚本；诊断和内容同步仍保留必要的高级能力。

### 16.4 验收标准

- **AC-D01**：同一 Chat 创建 NPC、编辑场景后，直接让该 NPC 施法或执行状态操作，全程无模式切换。
- **AC-D02**：历史备团和跑团会话均可打开，正文、模型选择、草稿和未消费输入不丢失。
- **AC-D03**：长任务中消息默认排队，选择“立即发送”后按预期进入当前任务。
- **AC-D04**：现有备团和跑团核心场景全部通过；静态现场、最新回合和不确定结果保护不回退。
