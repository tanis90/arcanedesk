---
name: arcanedesk-cli
slug: arcanedesk-cli
displayName: ArcaneDesk CLI
version: 1.4.0
description: ArcaneDesk CLI 让 AI Agent 直接操作 Foundry VTT 和奥法地图，完成备团与世界维护：导入世界与合集，管理战役选包，创建、编辑和升级角色，配置物品、法术与头像，制作并导入地图和场景，以及临时开战。把 DM 从重复的浏览器操作中解放出来，同时保留写入确认、过程审计和结果核验，让时间回到世界观与故事本身。
requires-cli: ">=0.3.1"
license: Apache-2.0
homepage: https://github.com/tanis90/arcanedesk/tree/main/skills/arcanedesk-cli
---

# ArcaneDesk CLI

本 Skill 是 ArcaneDesk CLI 的单一入口，只负责状态检查和文档路由；安装步骤在 `./setup.md`，领域路由在 `./router.md`。不在此复制整份安装教程或领域规程。

## 1. 快速路由（已知技能树时直奔业务，零前置仪式）

- **快速通道（推荐）**：当当前工作区/技能目录已存在 `arcane-cli-*` 领域 Skill（且环境已配置 `ARCANE_FVTT_TARGET_URL` / `ARCANE_FVTT_CDP_PORT` 或用户已给目标地址/本地数据目录）时，**不要**先跑 `--version`、`setup --json`、`tabs`、`doctor`、`wait-ready` 等前置仪式——直接读取 `./router.md`（或直接读取对应 1 个 `arcane-cli-<domain>/SKILL.md`）开始执行第一条业务命令；只有当业务命令返回连接/版本错误时再运行下方自检。
- **首次安装或命令缺失时**，才确认 CLI 与 Skill 状态：

```bash
arcanedesk-cli --version
arcanedesk-cli setup --json
```

出现以下任一情况时，读取并执行 `./setup.md`：

- `arcanedesk-cli` 命令不存在，或版本低于 `0.3.1`；
- `setup --json` 失败或 `skills.installedValid` 不为 `true`。

按 `./router.md` 为当前任务加载**最小**领域 Skill 集合（通常只需目标领域的 1 个 `arcane-cli-<domain>/SKILL.md`）。

## 2. 文档路由

- 安装、升级、拉取领域 Skill 与只读验收：读 `./setup.md`。
- 任务路由与领域 Skill 选择：读 `./router.md`。

`arcane-fvtt` 是 CLI 的兼容别名，不是主命令。`arcane-fvtt install` 是旧兼容安装入口；CLI 的安装与更新仍以 `./setup.md` 的正式流程为准。