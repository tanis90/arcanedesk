# Arcane CLI 与 Skill 分发设计

状态：发布链已实现，首次发布待执行。本文记录 Setup、Skill 内容更新和 CLI 分发的边界；实现以现有代码契约为准。

## 1. 目标与结论

- Hub 上长期只保留 `arcane-fvtt-setup` 与 `arcane-fvtt-router` 两个稳定 Skill，不随领域规程频繁更新。
- 这两个薄 Skill 由独立零依赖 npm 包 `@arcanedesk-cli/skill-hub` 分发，由 `install` 命令写入用户显式指定的 Agent Skill 目录；不走远程注入，也不改领域整包的下发模型。
- 其它领域 Skill 由一个目录整包下发，Agent 按自己的仓库规则安放并原生渐进式加载。
- 固定顺序：先装薄 Skill（`@arcanedesk-cli/skill-hub`）→ Setup 安装/升级 CLI（`@arcanedesk-cli/cli`）→ `skill pull` 下发领域包 → Router 按任务路由。
- 不做 `skill search`，不把远端 Skill 文本直接注入模型，不要求每次改内容都更新各个 Hub。
- Skill 沿用 Desk 的 `latest.json + revision + manifest` 更新模型。
- CLI 推荐通过 npm 分发，OSS 只负责 Skill 内容，不维护第二套 CLI 活跃发布真源。
- 公开 npm 发布 `@arcanedesk-cli/skill-hub` 与 `@arcanedesk-cli/cli`；内部 `@arcanedesk/foundry-sdk` 在构建时内嵌进 CLI，不作为公开包发布。
- Setup 默认只做纯 CLI 安装/更新，不把“更新 CLI”和“更新全量 Skill”隐式绑定。

## 2. 两个稳定 Skill

### 2.1 `arcane-fvtt-setup`

职责：

1. 检查 CLI 是否存在、版本是否兼容、Skill 当前 revision 和最新 revision。
2. 经用户明确同意后安装或升级 CLI，展示来源、目标版本、安装目录和影响范围。
3. 指导一次性下载 Skill 包，说明如何放进 Agent 自己的 Skill 仓库。
4. 用 `setup --json`、`tabs`、`doctor` 和 `world-info`/`lobby-rulesets` 做真实只读验收。
5. 报告 CLI 版本、Skill revision、页面 runtime、当前身份及只读结果，不输出 Token 或 session 内容。

Setup 不创建战役、角色、文档，不修改 SaaS 数据，不覆盖用户其它 Skill。没有真实只读调用时，只能报告“CLI 与 Skill 已安装，奥法地图连接尚未验证”。

### 2.2 `arcane-fvtt-router`

只保存稳定路由规则：

1. 本回合没有可信 Setup 结果时，先读取并执行 `../arcane-fvtt-setup/SKILL.md`。
2. 根据任务加载相应领域 Skill，不默认读取整包。
3. 领域不明确时查看 CLI `--help` 或候选说明，不猜命令。
4. 报告实际使用的 Skill 和 revision。

Agent 原生 skill description 可以承担发现与路由时，不另造搜索命令。

### 2.3 薄 Skill 的 npm/npx 安装入口

Setup 与 Router 不需要用户手工复制，也不通过 `skill pull` 下发。独立零依赖 npm 包 `@arcanedesk-cli/skill-hub` 固定携带 `skills/arcane-fvtt-setup` 与 `skills/arcane-fvtt-router`，由 `arcane-skill-hub install` 子命令安装；包内不依赖 `@arcanedesk-cli/cli`、Foundry SDK、commander 或任何运行时依赖：

```bash
npx @arcanedesk-cli/skill-hub install --out <agent-skills-dir> --dry-run
npx @arcanedesk-cli/skill-hub install --out <agent-skills-dir> --yes
npx @arcanedesk-cli/skill-hub install --out <agent-skills-dir> --update --yes
```

行为边界：

- `--out` 必填，命令不猜全局目录；只创建 `<out>/arcane-fvtt-setup` 与 `<out>/arcane-fvtt-router`，每个目录只有 `SKILL.md` 和隐藏 manifest `.arcane-fvtt-install.json`。
- manifest 记录 `source=@arcanedesk-cli/skill-hub`、`sourceVersion`（当前 skill-hub 版本，初始 `0.1.0`）、`skillVersion`（初始 `1.2.0`）和 `SKILL.md` SHA-256；相同 sourceVersion 与 hash 重复执行返回 `unchanged`。
- `--dry-run` 零写入并输出同结构计划；有变更但缺 `--yes` 时同样只输出计划。版本或内容变化必须显式 `--update`。
- 目标目录无 manifest 时以 `OUTPUT_FILE_EXISTS` 拒绝覆盖；受管目录被改 `SKILL.md`、缺文件、追加额外文件或 manifest 无效时拒绝更新，不静默修复或删除用户内容。
- 两个 slug 先完整校验再写；staging 与备份位于目标父目录，失败回滚并清理，不同目录的其它 Agent Skill 不受影响。
- 不联网、不安装领域包、不改 PATH 或 Agent 配置、不使用 `postinstall`。
- 领域内容仍由第 3 节的 `skill pull` 远程 revision 整包下发；npm/npx 入口只负责两个薄 Skill，不是远程 Skill 注入器。

CLI 0.2.0 的用户已有 `source=@arcanedesk-cli/cli/skill-hub` 的受管安装。文件集、`SKILL.md` 哈希和 frontmatter version 仍与旧 manifest 完全一致时，新包允许在显式 `--update` 下迁移到新 source；任何用户修改仍拒绝。新包写出的 manifest 不由旧 CLI 安装器回迁。

CLI 的 `arcane-fvtt install`（或 `npx @arcanedesk-cli/cli install`）只保留为兼容入口，从 CLI 包复制同一对薄 Skill。新安装和更新一律使用 `@arcanedesk-cli/skill-hub`；CLI 自身的安装与升级继续走 npm，不是离线备用。

## 3. Skill 一把下发

下发目录只包含领域内容，不包含 Setup/Router：

```text
arcane-fvtt/
  arcane-cli-shared/SKILL.md
  arcane-cli-mtcompat-lobby/SKILL.md
  arcane-cli-mtcompat-prep/SKILL.md
  arcane-cli-mtcompat-play/SKILL.md
  arcane-cli-mtcompat-packs/SKILL.md
  arcane-cli-troubleshooting/SKILL.md
  bundle.json
  .arcane-skill-manifest.json
```

首次下载：

```bash
arcane-fvtt skill pull --out .arcane-fvtt-download
```

更新同一受管目录：

```bash
arcane-fvtt skill pull --out .arcane-fvtt-download --update
```

Setup 要求核对 `revision`、`manifestSha256`、`fileCount`、`minCliVersion` 和实际输出目录。Agent 再按平台规则安放：

- 支持嵌套的仓库可保留 `arcane-fvtt/<domain>/SKILL.md`；
- 不支持嵌套时按平台要求平铺各领域目录，不能只丢一个总目录进去；
- 更新只替换 Agent 仓库中的 `arcane-fvtt` 内容，不动 Setup、Router 和其它 Skill；
- CLI 不主动写 Agent 的私有 Skill 目录，复制/替换由 Agent 按当前平台规则执行。

下发以声明式文档为主，不通过 npm postinstall 或 Setup 自动替换全局 Skill。

## 4. Skill 版本与更新检测

### 4.1 OSS 布局

```text
desktop/arcane-desk/cli-skills/latest.json
desktop/arcane-desk/cli-skills/<revision>/manifest.json
desktop/arcane-desk/cli-skills/<revision>/bundle.tar.gz
```

`latest.json` 是可变指针，至少包含：

```json
{
  "schemaVersion": 1,
  "revision": 2
}
```

`<revision>/manifest.json` 至少包含：

- `schemaVersion`、`revision`、`minCliVersion`；
- bundle 文件名、大小和 SHA-256；
- 每个文件的相对路径、大小和 SHA-256。

不可变对象上传并验收后，才能切换 `latest.json`。intl 只镜像同一版本，不单独产生 revision。

### 4.2 版本规则

- `revision` 是严格递增的正整数，每次内容变化都递增，不复用、不覆盖。
- CLI 使用独立 semver；Skill 不借 CLI 版本号表达内容版本。
- `minCliVersion` 表示能理解和执行该 bundle 的最低 CLI 版本。
- 只有出现新基础能力时才提高 `minCliVersion`，普通文本修订不强迫升级 CLI。
- 发布 Skill 时，其 `minCliVersion` 不得高于 CLI 稳定最新版本。

### 4.3 本地状态与检测

本地同时保留三种 revision：

- `installedRevision`：从当前受管目录的 manifest 读取、已校验通过的版本，不从 Agent 对话记忆推断；
- `bundledRevision`：CLI 包内离线 baseline 的版本；
- `latestRevision`：OSS `latest.json` 的版本。

`arcane-fvtt setup --json` 应返回这些值以及 `updateAvailable`、兼容性和实际 Skill 目录。当前实现已有 `latestRevision`、`bundledRevision` 和 `minCliVersion`，还需补 `installedRevision` 与明确的更新判断。

更新判断：

- `latestRevision > installedRevision`：有内容更新；
- 相等：无需更新；
- `latestRevision < installedRevision`：拒绝降级，不静默覆盖；
- `minCliVersion > 当前 CLI`：先升级 CLI，不写入新 Skill；
- 无网络或 manifest 错误：保留当前已验证版本，报告检查失败，不伪造成功。

`skill pull` 已具备下载、哈希/文件校验、路径限制、拒绝降级和原子替换能力，应复用，不另写一套更新器。`--update` 只更新带有效 `.arcane-skill-manifest.json` 的受管目录，拒绝覆盖无关文件。

## 5. CLI 的最佳 npm 形态

### 5.1 发布包

公开 npm 包有两个：

```text
@arcanedesk-cli/skill-hub   (bin: arcane-skill-hub, version 0.1.0, Node >=24 <25)
@arcanedesk-cli/cli         (bin: arcane-fvtt, version 0.2.0, Node >=24 <25)
```

`@arcanedesk-cli/skill-hub` 是纯 Node ESM、零运行时依赖、无构建步骤的薄安装器，包内自带两个 canonical `SKILL.md`；`files` 只包含 `src`、`skills`、`README.md`、`LICENSE`、`NOTICE`，没有消费者 `install`/`postinstall`。

`@arcanedesk/foundry-sdk` 保持仓库内现有包名，继续供 Desktop、WebMCP 和 CLI 构建依赖使用；公开 npm 版本不发布它，用户不需要也不应该单独安装。

CLI 安装与更新：

```bash
npm install -g @arcanedesk-cli/cli@latest
```

CLI 对 SDK 的依赖放在 `devDependencies` 并钉精确版本，运行时 `dependencies` 只保留 `commander`。构建时用 esbuild 把 `src/cli.ts` 和 SDK 打进 `dist/cli.js`，`commander` 保持 external；发布后的 CLI 包若仍声明 SDK 运行时依赖，npm 安装会因 SDK 未公开发布而 404。esbuild 与仓库现有 `@arcanedesk/foundry-webmcp` 使用同一精确版本 `0.28.1`，不引入第二个版本或宽松 range。

### 5.2 包内容与体积

2026-12-10 对当前 CLI/SDK 工作树、2026-12-11 对 skill-hub 执行 `npm pack --dry-run --ignore-scripts --json` 的实测：

| 包 | 压缩包 | 解包 | 说明 |
| --- | ---: | ---: | --- |
| `@arcanedesk-cli/skill-hub` | 17,241 bytes（约 17 KiB） | 51,058 bytes（约 50 KiB） | 公开发布包之一，纯 ESM，无构建、无运行时依赖 |
| `@arcanedesk-cli/cli` | 363,976 bytes（约 356 KiB） | 1,643,951 bytes（约 1.57 MiB） | 公开发布包之一，已内嵌 SDK |
| `@arcanedesk/foundry-sdk` | 146,981 bytes（约 144 KiB） | 668,222 bytes（约 653 KiB） | 仅内部打包验收，不发布 |

CLI 仍是小型纯 JavaScript 包，不需要原生二进制，也不应内置 Node、Chromium、Foundry、战役数据或游戏内容包。Node `>=24 <25` 是显式外部环境要求。

CLI 发布包只包含编译后的 `dist/`、必要的离线 Skill baseline、README、LICENSE 和 NOTICE。`dist/cli.js` 是内嵌 SDK 的 esbuild bundle；其余 `dist/` 编译产物用于保持编译模块路径可用。包内不得出现测试、`src/`、`testing/`、`node_modules`、SDK tarball、浏览器、用户配置或生产数据。`@arcanedesk-cli/skill-hub` 发布包直接携带 `src/`、canonical `skills/`、README、LICENSE 和 NOTICE，不包含测试、发布脚本或 `node_modules`。

保持纯 JavaScript、跨平台 npm shim：

- 无 `node-gyp`、原生扩展或平台二进制；
- 无消费者侧 `install`/`postinstall` 脚本；
- `prepack` 的构建与测试只在发布端执行；
- 不使用 `curl | bash`、自解压脚本或安装后自动写全局 Skill；
- CLI 仍只导出 `./package.json`，不成为 SDK 公共库。

### 5.3 npm 发布纪律

- 稳定通道使用 dist-tag `latest`；候选版本使用 `next`；正式版本使用独立 exact semver。
- 首次 `stage` 只用于创建包设置页和配置 npm Trusted Publisher，不能移动 `latest`；配置完成后立即撤销 bootstrap token。
- 后续正式版本从匹配的 `cli-v<version>` tag 出发：版本检查 → 全量验证 → `npm pack` 内容检查 → Linux/macOS/Windows tarball 安装与 `arcane-fvtt --version`、`--help`、`skill pull --offline` 冒烟 → OIDC direct `npm publish --provenance`。正常发版不要求 npm 2FA、长期 Token 或逐次 staged publishing，与 Desktop App 自动发版同级。
- 正式 tag 的 `publish` 在三平台 tarball 验收后以 `--tag latest` 发布，并立即做 registry 安装验收；`verify` 也可在已发布版本验收后通过 OIDC `dist-tag` 提升 `latest`。`next` 只用于候选验证，不得改动 `latest`。
- CLI 发布 workflow 固定为 `cli-npm-release.yml`；薄 Skill 包使用独立的 `skill-hub-npm-release.yml`。每个包各自只有一套发布流水线。
- 发布 job 使用 `npm-production` Environment，Skill 发布使用 `oss-production`；两者均已创建，用于权限和渠道隔离，不要求每次人工审批。
- 发布 runner 使用 Node 24，并显式安装/核对支持 OIDC trusted publishing 与 dist-tag 的 npm CLI；不能只依赖 Node 自带的 npm 版本。
- npm 发布 scope 为 `arcanedesk-cli`，公开包名为 `@arcanedesk-cli/skill-hub` 与 `@arcanedesk-cli/cli`；不得把 Token 写入仓库或日志。
- OSS 只上传 Skill bundle（`latest.json`、manifest、`bundle.tar.gz`），不上传 CLI 或 skill-hub tarball；npm 是这两个包的唯一活跃发布真源。

`cli-npm-release.yml` 的发布/验收模式为：

- `stage`：仅首次 bootstrap，创建 staging 和包设置页；不能移动 latest，配置 trusted publisher 后撤销 bootstrap token。
- `publish`：正常版本的 OIDC direct publish；从匹配 `cli-v<version>` tag 的提交执行全量验证和三平台 tarball 安装冒烟，发布前检查版本不存在。不要求每次 staged publishing。
- `verify`：对已发布版本只做 registry 安装验收，可在匹配的 `cli-v<version>` tag 上通过 OIDC dist-tag 切 latest，**不重复发布同一版本**。

`arcane-fvtt update cli` 应只是 npm 安装/版本核验的薄封装，不再自建 OSS CLI 下载器。Setup 也可以直接教授上述 npm 命令。

## 6. OSS 与 npm 的职责边界

选择 npm 后：

- **npm 是 CLI 的唯一活跃发布真源**：版本、dist-tag、完整性和安装由 npm 负责。
- **OSS 是 Skill 内容的发布真源**：`latest.json`、revision、manifest 和不可变 bundle。
- OSS 可以以后增加 CLI 离线镜像，但不能与 npm 同时维护两个自动更新的 latest 指针。
- CLI 更新与 Skill 更新分别展示和执行，禁止默认裸 `update` 隐式替换用户的全部 Skill。

## 7. 最小验收链

1. `npx @arcanedesk-cli/skill-hub install --out <agent-skills-dir> --dry-run` 查看计划，确认后加 `--yes` 安装 Setup 与 Router；核对两个目录、manifest source 和 `SKILL.md` SHA-256。
2. 由 Setup 执行 `npm install -g @arcanedesk-cli/cli@<精确版本>`，核对 bin、Node 版本和实际安装版本；不要要求安装 `@arcanedesk/foundry-sdk`。
3. `setup --json` 显示 CLI、installed/bundled/latest revision 与 `updateAvailable`。
4. `skill pull` 一次性下载，核对 revision、manifest、fileCount 和内容目录。
5. Agent 将目录放入自己的 Skill 仓库，原生发现并渐进式加载一个领域 Skill；Router 只按任务路由。
6. 执行 `doctor` 与一个真实只读 Map 请求，区分“安装成功”和“业务已验证”。
7. 只提升 Skill revision，验证 Setup 能发现更新，`skill pull --update` 保留旧版直至新包验证通过。
8. 验证降级拒绝、`minCliVersion` 拦截、断网使用已验证副本、哈希错误零替换及重复执行幂等。
9. 用最小 Setup + Router 做真实 Hub 送审，再扩到其它 Hub，不为每个领域重复上传。

## 8. 运行环境要求

当前 npm 分发方案要求本机具备 **Node.js 24.x 与 npm**，安装和运行都需要。即使改从 OSS 下载同一份 JavaScript，也不会消除这个依赖。

Setup 必须先执行：

```bash
node --version
npm --version
```

- 缺失或版本不符时，先引导用户安装 Node 24，再继续安装 CLI；不得提前报告环境可用。
- 不静默安装 Node、不自动提权、不修改系统级 PATH 或配置。
- 当前不随 CLI 携带 Node 运行时，保持包小、跨平台、易审计。
- 若真实用户证明大量目标机器没有 Node，再另立独立运行时发行版，覆盖 Windows/macOS/Linux，并单独处理签名、SmartScreen、Gatekeeper、安全扫描、更新与回滚。Skill 分发协议不需要因此改变。

## 9. 推进分工与里程碑

### 我负责的设计、实现与验证

1. **更新读模型**：补齐 `setup --json` 的 `installedRevision`、`latestRevision`、`bundledRevision`、`updateAvailable`、兼容性和实际目录。
2. **CLI 更新**：实现或收敛 `update cli` 为 npm 安装与版本核验的薄封装；`update --check` 保持只读；不增加 OSS CLI 更新器。
3. **Setup/Router**：编写最小稳定 Skill，落实 `@arcanedesk-cli/skill-hub install` 安装两个薄 Skill、Setup 安装 CLI、`skill pull` 下发领域内容、Agent 原生目录安放、Router 渐进式加载和真实只读验收。
4. **npm 发布工程**：完善包内容与精确依赖、版本检查、跨平台安装冒烟、provenance/trusted publishing 工作流和发布回执。
5. **测试**：覆盖首次安装、重复执行、revision 更新、拒绝降级、`minCliVersion` 拦截、断网、哈希错误、撤销和 Windows 环境；保留本地证据。
6. **交付**：提交实现 PR、发布候选包、Setup/Router 送审材料和验证报告；未经最终授权不执行 npm 正式发布、生产 OSS 切换或 Hub 上架。

### 需要你提供或决策的事项

1. **npm 权限**：确认 `@arcanedesk-cli` scope 的归属和可用发布账号；配置 trusted publishing/OIDC，或明确另一种安全发布方式。
2. **OSS 发布面**：确认 Skill bucket、路径、region 和发布凭证的归属；生产凭证只通过安全渠道提供，不写进文档或聊天。
3. **发布决策**：确认首个 npm 版本、是否进入 `latest`、生产 OSS 指针切换和正式发布时间。
4. **Hub 账号与审核**：完成需要的实名/组织认证，决定是否提交 Setup + Router，并处理只有账号持有人能完成的确认。
5. **用户侧验收**：在一台干净的 Node 24 环境完成首次安装和原生 Skill 加载，确认实际体验符合预期。
6. **最终风险拍板**：审核安全扫描、依赖漏洞或 Hub 审核中的剩余风险，决定接受、退回修改还是暂停发布。

### 推荐推进顺序

- **M1 本地可用**：完成 npm 包、版本检测、Setup/Router 和本地测试；不发布。
- **M2 候选发布**：跑通 npm 候选包、OSS 候选 bundle、首次安装和 Skill 更新；准备真实 Hub 送审。
- **M3 首次发布**：你确认账号权限、发布版本和生产影响后，发布 npm 与 OSS，并验证真实安装和更新。
- **M4 按需扩展**：依据无 Node 用户比例和 Hub 审核结果，决定是否增加独立运行时发行版。

## 10. 首次后的自动发布与卡点

首次 `stage` 只用于创建包设置页、配置 Trusted Publisher 和完成首版审核，不要求后续每次人工批准。后续正式版本从匹配 `cli-v<version>` 的受保护 tag 出发，经全量验证和三平台 tarball 安装后 OIDC direct publish：

```text
cli-v<version> tag → CI 验证与构建 → Linux/macOS/Windows tarball 安装冒烟
→ OIDC npm publish --tag latest → 从 registry 安装验收
（已发布版本提升通道：verify → registry 安装验收 → OIDC dist-tag latest）
→ 上传 OSS Skill bundle
```

- 普通版本不再需要 npm Token、逐次 2FA 或逐次 staged publishing；需要额外人工审核的大版本可单独处理，但不作为默认流程。
- npm trusted publishing 的发布 job 必须使用 GitHub-hosted runner，不能使用 self-hosted runner。
- 首次 bootstrap token 仅用于创建 `@arcanedesk-cli/cli` 的 staging 和包设置页，配置 trusted publisher 后立即撤销并删除对应 Secret；不要用它发布内部 SDK。使用短期、最小读写权限的 granular token；`npm stage publish` 不需要 Bypass 2FA。
- 新建的 `workflow_dispatch` 必须先进入默认分支 `main`，GitHub 才允许从 Actions 手动触发；仅合并 release 不足以执行 dry-run。首次执行前需要一次 main 合并（合入代码不等于发布包），该合并单独授权，不能用提前合并来绕过。
- 发布 job 使用 `npm-production`，Skill 发布使用 `oss-production`；两个 Environment 均已创建，用于权限和渠道隔离，不要求每次人工审批。
- OSS 只上传 Skill bundle，不上传 CLI tarball；npm 是 CLI 的唯一发布真源。
- `next` 用于候选版本验证，不改动 `latest`。`latest` 只能从匹配的 `cli-v<version>` tag 发布或提升；发布前必须通过三平台 tarball 验收，发布后必须做 registry 安装验收。

### 首发前现状核查（2026-12-10）

- `cli-skills/latest.json` 与 r2 manifest 目前均为 404，表示 Skill 尚未正式发布；首次发布前应以缺失处理，不能伪造已安装/最新 revision。
- npm 已发布 `@arcanedesk-cli/cli@0.2.0`；新 `@arcanedesk-cli/skill-hub` 首发需要 `arcanedesk-cli` scope、发布账号和 trusted publisher 配置。公开版本包含这两个包，不发布 `@arcanedesk/foundry-sdk`。
- GitHub 仓库已有 `OSS_RELEASE_KEY_ID` / `OSS_RELEASE_KEY_SECRET`，可评审后复用，不默认新办 OSS 密钥。
- `npm-production` 与 `oss-production` Environment 已创建；首次 stage 只用于 bootstrap 和 Trusted Publisher 配置。
