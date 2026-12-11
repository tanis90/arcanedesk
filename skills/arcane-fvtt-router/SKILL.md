---
name: arcane-fvtt-router
slug: arcane-fvtt-router
displayName: Arcane FVTT Router
version: 1.2.0
description: Arcane CLI（arcane-fvtt）的稳定路由入口。当任务涉及奥法地图 mtcompat 的 lobby/play/prep/合集/排障，或需要决定加载哪个 arcane-cli-* skill 时使用。先确认可信的 Setup 结果，再按任务只加载 arcane-cli-shared 和对应的领域 skill，不默认读取整包。
requires-cli: ">=0.2.0"
license: Apache-2.0
homepage: https://github.com/tanis90/arcanedesk/tree/main/skills
---

# Arcane CLI 路由

本 skill 只做路由，不重复领域规程。稳定入口只有 Setup 和 Router 两个，二者由官方 Skills CLI 从 GitHub 仓库根 `skills/` 安装；领域内容由 CLI 的 `skill pull` 整包下发后由 Agent 原生加载。

## 1. 先确认可信 Setup

- 本回合已有可信的 `arcane-fvtt setup --json` 结果（CLI 可用、`skills.installedValid:true`、`skills.installedRevision` 明确）时，直接使用。
- 没有 Setup 结果，或结果来自旧会话、网络失败、`installedValid:false` 时，先读取并执行：

```text
../arcane-fvtt-setup/SKILL.md
```

- 找不到 `../arcane-fvtt-setup/SKILL.md` 时，说明 Setup/Router 尚未安装到当前 Agent Skill 目录；让用户执行 `npx skills add tanis90/arcanedesk --skill arcane-fvtt-setup arcane-fvtt-router --agent kimi-code-cli --copy -y`（其它 Agent 可省略 `--agent`，交互选择）。不要手工复制或猜路径。
- CLI 尚未安装时，由 Setup 教用户执行 `npm install -g @arcanedesk-cli/cli@latest`，再用 `arcane-fvtt skill pull` 下发领域包。`arcane-fvtt install` 只是 CLI 0.2.0 的兼容入口，不是 Router 的主路径。
- 不凭对话记忆推断 CLI 版本、Skill revision、页面 URL 或登录身份；这些以命令的真实输出为准。

## 2. 按任务加载最小 skill 集合

任何 arcane-fvtt 任务都先加载：

```text
arcane-cli-shared/SKILL.md
```

再按任务只加载需要的领域 skill：

| 任务 | 领域 skill |
|---|---|
| 大厅、规则集、战役列表、世界/合集导入、导入 Job、返回大厅 | `arcane-cli-mtcompat-lobby` |
| play 页面内的角色、文档、场景、战斗等准备与编辑 | `arcane-cli-mtcompat-prep` |
| 执行 action、回合推进、游戏内运行态操作 | `arcane-cli-mtcompat-play` |
| 合集选包、增删内容、内容查询 | `arcane-cli-mtcompat-packs` |
| 报错、连不上、能力缺失、结果不确定、文件/输出限制 | `arcane-cli-troubleshooting` |

- 不默认读取全部领域 skill，不为“先看看”加载整包。
- 不做 `skill search`；发现依赖 Agent 原生的 skill description 与文件加载。
- 多个领域都可能涉及（例如导入后进 play）时，按当前步骤逐步加载，不一次性展开。

## 3. 领域不明确时

- 先运行 `arcane-fvtt --help` 或 `arcane-fvtt <command> --help`，查看真实命令和参数。
- 用 `arcane-fvtt setup --json` 的 `skills` 字段确认已安装内容和 revision。
- 不猜命令、不猜参数、不猜页面地址；缺少必要信息时只问用户一个明确的问题。

## 4. 报告实际加载内容

- 报告本次实际使用的 skill 名称和 revision（来自 `setup --json` 的 `skills.installedRevision`）。
- 无法确认 revision 时明确说“未验证”，不要编造版本。
- 只读验收与写操作确认沿用 `arcane-cli-shared`：
  - 任何写入、取消、导航都要先展示真实摘要，用户确认后才加 `--yes`；
  - 不猜身份或 URL，不泄漏 token、session 或 readState；
  - 写后结果不确定时按 `JOB_INDETERMINATE` 对账，不自动重放；
  - 只申请完成任务所需的最小权限。