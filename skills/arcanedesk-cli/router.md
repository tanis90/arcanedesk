# ArcaneDesk CLI 路由

本文件是 `arcanedesk-cli` 单入口 Skill 的路由文档，只做路由，不重复领域规程。领域内容由 CLI 的 `skill pull` 整包下发后由 Agent 原生加载，保持渐进式加载。

## 1. 快速起手（零冗余前置检查）

- 当本地技能目录已有 `arcane-cli-*` 且环境已设置 `ARCANE_FVTT_TARGET_URL` / `ARCANE_FVTT_CDP_PORT`（或任务为纯本地目录运维 `arcane-cli-fvtt-ops`）时，**直接加载下方对应的 1 个领域 skill 开始执行业务命令**，无需先跑 `--version`、`setup --json`、`tabs`、`doctor`、`wait-ready` 或读取全部 skill。
- 仅在命令报不存在、`CAPABILITY_UNAVAILABLE` 或领域 skill 缺失时，才读取并执行 `./setup.md`（未装 CLI 时 `npm install -g @arcanedesk-cli/cli@latest` + `arcanedesk-cli skill pull`；未装单入口 Skill 时让用户执行 `npx skills add tanis90/arcanedesk --skill arcanedesk-cli --copy -y`）。
- `arcane-fvtt` 是兼容别名，不是主命令；PowerShell 下始终用 `--json-file <path>` / `--script-file <path>`（不要 `--json @file.json` / `--script @script.js`，会触发 `@` splatting 报错）；`--include "items,prototypeToken"` 逗号列表加引号。

## 2. 按任务加载最小 skill 集合

按任务**只加载需要的 1 个领域 skill**（连接/错误码有疑问时再查 `arcane-cli-shared/SKILL.md`）：

| 任务 | 领域 skill |
|---|---|
| 内容发现与人物：`content-search`、`compendium-browse`、`advancement-plan`、`actor-create`、`actor-read`、`actor-edit`、`actor-grant-items`、`actor-advance`、`image-apply`（**标准 Foundry `/game` 与奥法地图 `play.html` 双端通用**） | `arcane-cli-actor` |
| 物品、日志、5e 规则/专长/职业/法术核查与合集打包、车卡器接入：`content-5e-fetch`（`rule`/`feat`/`spell`/`class`）、`dsl-compile`、`pack-build`、世界 Item/活动/advancement、`actor-grant-items`、`image-apply`、JournalEntry/JournalEntryPage 单页循环创建、`builder-source-attach`（**双端通用**） | `arcane-cli-item-journal` |
| 单场景、地图导入、灯光/迷雾、遭遇 Token：`scene-read`、`scene-apply`、`image-apply`、`conditions-set`、`page-eval`（**双端通用**；`scene-import` 与 `navigate` 仅 `mtcompat` 提供） | `arcane-cli-scene-encounter` |
| 现场跑团：`static-context`、`play-context`、`execute-action`、`execute-turn`、`conditions-set`、临时开战 `page-eval`（**双端通用**） | `arcane-cli-live-play` |
| 奥法地图大厅：规则集、战役列表、空白创建 `lobbyCampaignCreate`、世界/合集导入 dry-run→Job、`lobby-return`（**仅奥法地图 `mtcompat` 大厅**，`lobby.html`） | `arcane-cli-mt-campaigns` |
| 奥法地图内容包库、战役选包、删除内容包、`builder-source-attach` 发布（**仅奥法地图 `mtcompat` 大厅**，`lobby.html`） | `arcane-cli-mt-packs` |
| 本机 Foundry VTT 数据目录运维：`options.json` 端口/dataPath 冲突、`Data/modules` 双层嵌套 `invalidLocal` 清理、镜像模块下载、离线 `.zip` 世界包（**本地文件系统，不经 CDP**） | `arcane-cli-fvtt-ops` |
| 报错、连不上、能力缺失、结果不确定、文件/输出限制 | `arcane-cli-troubleshooting` |

- `arcane-cli-actor` / `arcane-cli-item-journal` / `arcane-cli-scene-encounter` / `arcane-cli-live-play` 覆盖标准 Foundry 游戏页（`/game`，`profile=foundry`）与奥法地图受信 `play.html`（`profile=mtcompat`）双端；`arcane-cli-mt-campaigns` 与 `arcane-cli-mt-packs` 只适用于 `mtcompat` 大厅；`arcane-cli-fvtt-ops` 操作本地文件系统（不经浏览器）。
- 命令示例以 `arcanedesk-cli` 为主；`arcane-fvtt` 是兼容别名，两者等价。
- 不默认读取全部领域 skill，不为“先看看”加载整包。不做 `skill search`；发现依赖 Agent 原生的 skill description 与文件加载。
- 多个领域都可能涉及（例如导入后进 play）时，按当前步骤逐步加载，不一次性展开。

## 3. 领域不明确时

- 先运行 `arcanedesk-cli --help` 或 `arcanedesk-cli <command> --help`，查看真实命令和参数。
- 用 `arcanedesk-cli setup --json` 的 `skills` 字段确认已安装内容和 revision。
- 不猜命令、不猜参数、不猜页面地址；缺少必要信息时只问用户一个明确的问题。

## 4. 报告实际加载内容

- 报告本次实际使用的 skill 名称和 revision（来自 `setup --json` 的 `skills.installedRevision`）。
- 无法确认 revision 时明确说“未验证”，不要编造版本。
- 执行与安全沿用 `arcane-cli-shared`：
  - **用户请求明确时直接带 `--yes` 端到端执行**，不要每步停下来要人类再次确认；写入范围超出用户原话（删除/批量替换）时才展示摘要。`--request-id` 自动生成；`actor-read`/`scene-read` 返回的 `readRef` 可直接用于后续写入或省略。
  - 不猜身份或 URL，不泄漏 token、session 或 readState；
  - 写后结果不确定时按 `JOB_INDETERMINATE` 对账，不自动重放；
  - 只申请完成任务所需的最小权限。
