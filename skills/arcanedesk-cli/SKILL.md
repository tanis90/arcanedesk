---
name: arcanedesk-cli
slug: arcanedesk-cli
displayName: ArcaneDesk CLI
version: 1.3.0
description: ArcaneDesk CLI 的统一入口。当用户首次使用 arcanedesk-cli、需要安装或更新 CLI、拉取领域 Skill、确认环境与只读连通性，或要把奥法地图任务路由到对应领域 Skill 时使用。本入口只负责环境状态检查、安装验收和文档路由，不创建战役、角色或文档，不修改业务数据。
requires-cli: ">=0.3.0"
license: Apache-2.0
homepage: https://github.com/tanis90/arcanedesk/tree/main/skills/arcanedesk-cli
---

# ArcaneDesk CLI

本 Skill 是 ArcaneDesk CLI 的单一入口，只负责状态检查和文档路由；安装步骤在 `./setup.md`，领域路由在 `./router.md`。不在此复制整份安装教程或领域规程。

## 1. 检查状态

先确认 CLI 与 Skill 的当前状态，不凭对话记忆推断：

```bash
arcanedesk-cli --version
arcanedesk-cli setup --json
```

出现以下任一情况时，读取并执行 `./setup.md`：

- `arcanedesk-cli` 命令不存在，或版本低于 `0.3.0`；
- `setup --json` 失败、网络检查失败，或 `skills.installedValid` 不为 `true`；
- 当前环境没有可信的 `setup --json` 结果，或结果来自旧会话。

CLI 版本满足要求且 `setup --json` 显示 Skill 状态可信后，读取并执行 `./router.md`，按任务加载最小领域 Skill 集合。

## 2. 文档路由

- 安装、升级、拉取领域 Skill 与只读验收：读 `./setup.md`。
- 任务路由与领域 Skill 选择：读 `./router.md`。

`arcane-fvtt` 是 CLI 的兼容别名，不是主命令。`arcane-fvtt install` 是旧兼容安装入口；CLI 的安装与更新仍以 `./setup.md` 的正式流程为准。