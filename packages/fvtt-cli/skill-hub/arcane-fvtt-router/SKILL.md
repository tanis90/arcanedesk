---
name: arcane-fvtt-router
slug: arcane-fvtt-router
displayName: Arcane FVTT Router
version: 1.2.0
description: ArcaneDesk CLI（arcanedesk-cli，兼容别名 arcane-fvtt）的稳定路由入口。当任务涉及标准 Foundry 游戏页（/game，profile=foundry）或奥法地图 mtcompat 的 lobby/play/prep/合集/排障，或需要决定加载哪个 arcane-cli-* skill 时使用。先确认可信的 Setup 结果，再按任务只加载 arcane-cli-shared 和对应的领域 skill，不默认读取整包。
requires-cli: ">=0.4.0"
---

# Arcane CLI 路由

本 skill 只做路由，不重复领域规程。稳定入口只有 Setup 和 Router 两个，二者都随 npm 包 `@arcanedesk-cli/cli` 的 `install` 命令安装；领域内容由 `skill pull` 整包下发后由 Agent 原生加载。命令示例以 `arcanedesk-cli` 为主；`arcane-fvtt` 是兼容别名，两者等价。

## 1. 快速起手

- 当本地已有 `arcane-cli-*` 领域 Skill 且目标环境明确时，**直接按下方表格加载对应的 1 个领域 skill 开始执行**，不需要每次先跑 `setup --json` / `doctor` / `wait-ready`。
- 没有安装领域 Skill 或命令报版本不足时，先读取并执行 `../arcane-fvtt-setup/SKILL.md`（若缺失则让用户执行 `npx @arcanedesk-cli/cli install --out <agent-skills-dir> --dry-run` 预览后加 `--yes`）。

## 2. 按任务加载最小 skill 集合

按任务**只加载需要的领域 skill**（连接/错误码有疑问时再查 `arcane-cli-shared/SKILL.md`）：

| 任务 | 领域 skill |
|---|---|
| 内容发现与人物：`content-search`、`compendium-browse`、`advancement-plan`、`actor-create/read/edit/grant-items/advance`、`image-apply`（**标准 Foundry `/game` 与奥法地图 `play.html` 双端通用**） | `arcane-cli-actor` |
| 物品、日志、5e 规则/专长/职业/法术核查与合集打包、车卡器接入：`content-5e-fetch`（`rule`/`feat`/`spell`/`class`）、`dsl-compile`、`pack-build`、世界 Item/活动/advancement、JournalEntry/JournalEntryPage、`builder-source-attach`（**双端通用**） | `arcane-cli-item-journal` |
| 单场景、地图导入、灯光/迷雾、遭遇 Token：`scene-read`、`scene-apply`、`image-apply`、`conditions-set`、`page-eval`（**双端通用**；`scene-import` 与 `navigate` 仅 `mtcompat` 提供） | `arcane-cli-scene-encounter` |
| 现场跑团：`static-context`、`play-context`、`execute-action`、`execute-turn`、`conditions-set`、临时开战（**双端通用**） | `arcane-cli-live-play` |
| 大厅：规则集、战役列表、空白创建、世界/合集导入与 Job、返回大厅、`lobby.html`（**仅奥法地图 `mtcompat` 大厅**） | `arcane-cli-mt-campaigns` |
| 内容包库、战役选包、删除内容包（**仅奥法地图 `mtcompat` 大厅**，`lobby.html`） | `arcane-cli-mt-packs` |
| 本机 Foundry VTT 数据目录运维：`options.json` 端口/dataPath、`Data/modules` 双层嵌套、镜像模块下载、离线 `.zip` 世界包（本地文件系统） | `arcane-cli-fvtt-ops` |
| 报错、连不上、能力缺失、结果不确定、文件/输出限制 | `arcane-cli-troubleshooting` |

- `arcane-cli-actor` / `arcane-cli-item-journal` / `arcane-cli-scene-encounter` / `arcane-cli-live-play` 同时覆盖标准 Foundry 游戏页（`/game`，`profile=foundry`）与奥法地图受信 `play.html`（`profile=mtcompat`）；`arcane-cli-mt-campaigns` 和 `arcane-cli-mt-packs` 只适用于 `mtcompat` 大厅；`arcane-cli-fvtt-ops` 操作本地文件系统（不经浏览器）。
- 不默认读取全部领域 skill，不为“先看看”加载整包。不做 `skill search`；发现依赖 Agent 原生的 skill description 与文件加载。
- 多个领域都可能涉及（例如导入后进 play）时，按当前步骤逐步加载，不一次性展开。

## 3. 领域不明确时

- 先运行 `arcanedesk-cli --help` 或 `arcanedesk-cli <command> --help`，查看真实命令和参数。
- 用 `arcanedesk-cli setup --json` 的 `skills` 字段确认已安装内容和 revision。
- 不猜命令、不猜参数、不猜页面地址；缺少必要信息时只问用户一个明确的问题。

## 4. 报告实际加载内容

- 报告本次实际使用的 skill 名称和 revision（来自 `setup --json` 的 `skills.installedRevision`）。
- 无法确认 revision 时明确说“未验证”，不要编造版本。
- 只读验收与写操作沿用 `arcane-cli-shared`：
  - 用户请求明确时直接带 `--yes` 端到端执行，不每步停下来要人类再次确认；写入范围超出用户原话时才展示摘要；
  - PowerShell 下用 `--json-file` / `--script-file`，不用 `@file`；
  - 不猜身份或 URL，不泄漏 token、session 或 readState；
  - 写后结果不确定时按 `JOB_INDETERMINATE` 对账，不自动重放；
  - 只申请完成任务所需的最小权限。
