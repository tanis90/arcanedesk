---
name: arcane-fvtt-setup
slug: arcane-fvtt-setup
displayName: Arcane FVTT Setup
version: 1.2.0
description: 安装、升级并验证 Arcane CLI（arcane-fvtt）与 Arcane Skill 包。当用户首次使用 arcane-fvtt、需要安装或更新 CLI、拉取或更新领域 Skill、或确认环境与只读连通性时使用。只做环境检查、安装、下载和只读验收，不创建战役、角色或文档，不修改业务数据。
requires-cli: ">=0.2.0"
license: Apache-2.0
homepage: https://github.com/tanis90/arcanedesk/tree/main/packages/skill-hub
---

# Arcane CLI 安装与验收

本 skill 只负责“让 CLI 和 Skill 可用，并证明它们真的可用”。它不替代领域 skill，也不写入用户的业务数据。

## 安全底线

- 安装、升级、覆盖任何目录前，先把来源、目标版本、目标路径和影响范围展示给用户，得到明确同意后再执行。
- 不猜用户身份、租户、页面 URL 或 Skill 仓库路径；缺信息时只问必要的那个问题。
- 不接收、不复述、不记录账号、密码、验证码、token、`sessionStorage` 或 readState 内容。
- 不自动提权，不修改系统级 PATH 或配置，不用 `curl | bash` 之类的远程脚本执行方式。
- 只申请完成当前任务所需的最小权限；写操作在领域 skill 中另行确认。

## 0. 依赖顺序

固定顺序，不跳步、不把后续步骤描述成前一步的“离线备用”：

1. 用 `@arcanedesk-cli/skill-hub` 安装 Setup 与 Router 两个薄 Skill。
2. 由本 Setup 安装或升级 CLI（`@arcanedesk-cli/cli`）。
3. 用 `arcane-fvtt skill pull` 下发领域 Skill 包。
4. 由 Router 按任务只加载需要的领域 Skill。

## 1. 检查运行环境

```bash
node --version
npm --version
```

- 要求 Node.js 24.x（`>=24 <25`）与 npm。版本不符或命令缺失时，先引导用户安装 Node 24，再继续。
- 不静默安装 Node，不代替用户改系统环境；环境未满足时不能提前报告“可用”。

## 2. 安装或升级 CLI

本步骤的前提是两个薄 Skill 已可用（见第 3 节）。CLI 安装与更新始终保留，是正式入口，不是离线备用。

先确认是否已安装：

```bash
arcane-fvtt --version
```

- 已安装且版本满足要求：进入下一步；需要升级时，取得用户同意后执行：

```bash
arcane-fvtt update cli --json
```

- 尚未安装：取得用户同意后从 npm 安装：

```bash
npm install -g @arcanedesk-cli/cli@latest
```

安装或升级后重新执行 `arcane-fvtt --version`，以实际输出为准，不凭计划中的版本号报告成功。`update cli` 只是 npm 安装与版本核验的薄封装；不要改用 OSS 下载器或手工替换全局文件。

CLI 构建时已内嵌内部 SDK；用户只需安装 `@arcanedesk-cli/cli`，不要要求或建议单独安装 `@arcanedesk/foundry-sdk`。

## 3. 安装或更新 Setup / Router

Setup 和 Router 两个稳定 Skill 由独立 npm 包 `@arcanedesk-cli/skill-hub` 分发，安装到用户明确指定的 Agent Skill 目录：

```bash
# 先看计划，零写入
npx @arcanedesk-cli/skill-hub install --out <agent-skills-dir> --dry-run

# 用户确认后安装
npx @arcanedesk-cli/skill-hub install --out <agent-skills-dir> --yes

# 已有受管安装的后续更新
npx @arcanedesk-cli/skill-hub install --out <agent-skills-dir> --update --yes
```

- `--out` 必须由用户给出，不猜全局目录；命令只写 `<out>/arcane-fvtt-setup` 与 `<out>/arcane-fvtt-router` 两个目录，各含 `SKILL.md` 和隐藏 manifest `.arcane-fvtt-install.json`。
- manifest 的 `source` 为 `@arcanedesk-cli/skill-hub`，`sourceVersion` 为该 npm 包版本。没有 `--yes` 时只输出计划，不写盘；`--update` 只用于已有受管安装，不能拿来首次安装。
- 目标目录已有无 manifest 的文件、受管文件被修改/缺失或 manifest 无效时，命令拒绝覆盖，不静默修复或删除用户内容。
- 旧版 `@arcanedesk-cli/cli` 的 `install` 命令生成的 manifest 使用 `source=@arcanedesk-cli/cli/skill-hub`。文件集和 `SKILL.md` 哈希仍完全匹配旧 manifest 时，可显式加 `--update` 迁移到新 source；用户改过的内容仍会被拒绝。
- 不拉远端、不安装领域包、不修改 PATH 或 Agent 配置，也不使用 postinstall。

`arcane-fvtt install` 只是 CLI 0.2.0 的兼容入口，从 CLI 包复制同一对薄 Skill。新安装和更新一律使用 `@arcanedesk-cli/skill-hub`；CLI 本身的安装与升级仍按第 2 节执行。

## 4. 读取 Skill 状态

```bash
arcane-fvtt setup --json
```

重点字段：

| 字段 | 含义 |
|---|---|
| `skills.directory` | 当前受管 Skill 目录（默认 `~/.arcane-fvtt/skills`，可用 `ARCANE_FVTT_SKILL_HOME` 覆盖） |
| `skills.installedRevision` | 从该目录 `.arcane-skill-manifest.json` 校验出的 revision；未安装为 `0` |
| `skills.installedValid` / `installedReason` | 已安装状态是否可信；损坏或不可信时为 `false` 并给出原因 |
| `skills.latestRevision` | 远端 `latest.json` 的 revision；网络失败为 `null` |
| `skills.bundledRevision` | CLI 包内离线 baseline 的 revision |
| `skills.minCliVersion` | 可执行该 bundle 的最低 CLI 版本 |
| `skills.updateAvailable` | 远端 revision 高于当前已安装 revision |
| `skills.pullAllowed` | 远端 bundle 可拉取且当前 CLI 满足 `minCliVersion` |
| `skills.reason` | 不可更新、无需更新、拒绝降级或检查失败的原因 |

- `latestRevision:null` 或 `installedValid:false` 时，只报告检查失败或状态不可信，不伪造“已是最新”或“更新成功”。
- `latestRevision < installedRevision` 时拒绝降级；不要手工改 revision 或覆盖目录来绕过。
- `updateAvailable:false` 且 reason 表示已是最新时，不重复下载。

## 5. 一次性下载领域 Skill

首次下载到新的空目录：

```bash
arcane-fvtt skill pull --out <skills-dir>
```

更新同一个受管目录：

```bash
arcane-fvtt skill pull --out <skills-dir> --update
```

- `--update` 只接受带有效 `.arcane-skill-manifest.json` 的目录，拒绝覆盖无关文件；失败时旧目录保留。
- 需要固定版本时用 `--revision <n>`；只有明确需要离线 baseline 时才用 `--offline`，不要把它当作联网失败后的静默回退。
- 核对回执中的 `source`、`revision`、`minCliVersion`、`manifestSha256`、文件数量和实际输出目录。
- CLI 不写 Agent 的私有 Skill 仓库。下载完成后由 Agent 按当前平台规则安放：
  - 支持嵌套的仓库保留 `arcane-fvtt/<domain>/SKILL.md`；
  - 不支持嵌套时按平台要求平铺各领域目录，不能只丢一个总目录；
  - 只替换 `arcane-fvtt` 领域内容，不动本 Setup、Router 和其它 skill。

`arcane-fvtt update skills --json` 是后续可用于更新 Skill 的 CLI 入口；其行为以当前 CLI 的 `--help` 与真实输出为准。

## 6. 只读验收

安装成功不等于业务可用。至少完成一项真实只读调用：

```bash
arcane-fvtt doctor --target-url <page-url>
arcane-fvtt world-info --target-url <play-url>
arcane-fvtt lobby-rulesets --target-url <lobby-url>
```

- `doctor` 检查页面 runtime、world、user、ready 和 capabilities；`world-info`、`lobby-rulesets` 是只读查询。
- 未登录时按 `LOGIN_REQUIRED` 让用户在浏览器自行登录，再重跑只读检查。
- 没有真实请求时，只能报告“CLI 与 Skill 已安装，奥法地图连接尚未验证”，不能说业务已验证。
- 不输出 token、session、完整 readState 或页面内部对象；只看状态、计数、版本和错误码。

## 7. 交付报告

向用户报告：实际 CLI 版本、Node/npm 版本、`skills.directory`、`installedRevision`、`latestRevision`、`bundledRevision`、`minCliVersion`、更新判断，以及只读验收的结果。区分“已安装”“已下载”“已通过真实只读请求验证”三种状态。