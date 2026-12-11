---
name: arcanedesk-cli
slug: arcanedesk-cli
displayName: ArcaneDesk CLI
version: 1.3.1
description: ArcaneDesk CLI 让 AI Agent 直接操作 Foundry VTT 和奥法地图，完成备团与世界维护：导入世界与合集，管理战役选包，创建、编辑和升级角色，配置物品、法术与头像，制作并导入地图和场景。把 DM 从重复的浏览器操作中解放出来，同时保留写入确认、过程审计和结果核验，让时间回到世界观与故事本身。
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