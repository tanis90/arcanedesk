# Arcane CLI 与 Skill 分发设计

状态：方案收敛，尚未实现完整发布链。本文记录 Setup、Skill 内容更新和 CLI 分发的边界；实现时以本文为设计基线，以现有代码契约为准。

## 1. 目标与结论

- Hub 上长期只保留 `arcane-fvtt-setup` 与 `arcane-fvtt-router` 两个稳定 Skill，不随领域规程频繁更新。
- 其它领域 Skill 由一个目录整包下发，Agent 按自己的仓库规则安放并原生渐进式加载。
- 不做 `skill search`，不把远端 Skill 文本直接注入模型，不要求每次改内容都更新各个 Hub。
- Skill 沿用 Desk 的 `latest.json + revision + manifest` 更新模型。
- CLI 推荐通过 npm 分发，OSS 只负责 Skill 内容，不维护第二套 CLI 活跃发布真源。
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

```text
@arcanedesk/fvtt-cli
@arcanedesk/foundry-sdk
```

CLI 对用户暴露一个 bin：

```text
arcane-fvtt
```

安装与更新：

```bash
npm install -g @arcanedesk/fvtt-cli@latest
```

CLI 对 SDK 的依赖必须钉精确版本，不能用 `latest` 或宽松 range 拼接不可复现的组合。两个包可以独立 semver，但发布验收必须覆盖实际组合。

### 5.2 包内容与体积

2026-12-10 对当前工作树执行 `npm pack --dry-run --ignore-scripts --json` 的实测：

| 包 | 压缩包 | 解包 |
| --- | ---: | ---: |
| `@arcanedesk/fvtt-cli` | 193,136 bytes（约 189 KiB） | 872,259 bytes（约 852 KiB） |
| `@arcanedesk/foundry-sdk` | 146,981 bytes（约 144 KiB） | 668,222 bytes（约 653 KiB） |
| 合计 | 340,117 bytes（约 332 KiB） | 1,540,481 bytes（约 1.47 MiB） |

因此 CLI 本身是小型 JavaScript 包，不需要做成原生二进制，也不应内置 Node、Chromium、Foundry、战役数据或游戏内容包。Node `>=24 <25` 是显式外部环境要求。

发布包只包含编译后的 `dist/`、必要的离线 Skill baseline、README、LICENSE 和 NOTICE。不得包含测试、源码工作区、`node_modules`、浏览器、用户配置或生产数据。

保持纯 JavaScript、跨平台 npm shim：

- 无 `node-gyp`、原生扩展或平台二进制；
- 无消费者侧 `install`/`postinstall` 脚本；
- `prepack` 的构建与测试只在发布端执行；
- 不使用 `curl | bash`、自解压脚本或安装后自动写全局 Skill。

### 5.3 npm 发布纪律

- 稳定通道使用 dist-tag `latest`，预发布可用 `next`，正式版本使用独立 semver。
- 通过 GitHub Actions 显式发布：版本检查 → 全量验证 → `npm pack` 内容检查 → Linux/macOS/Windows 安装与 `arcane-fvtt --version` 冒烟 → `npm publish --provenance`。
- 发布 runner 使用 Node 24，并显式安装/核对 npm CLI `11.21.0`（或 `12.2.0+`），覆盖 OIDC 与 dist-tag；不能只依赖 Node 自带的 npm 版本。
- 优先使用 npm trusted publishing/OIDC 和 provenance，避免长期 npm Token；不得把 Token 写入仓库或日志。
- 发布前处理现有生产依赖审计和 Windows 测试问题，不以跳过检查换取发布。
- `latest` 面向普通安装，CI/隔离验收同时支持精确版本，防止新发布立即影响所有用户。

`cli-npm-release.yml` 的三种发布/验收模式固定为：

- `stage`：仅首次 bootstrap，CI 创建 staging 和包设置页；不能移动 latest。配置 trust、审批后撤销 bootstrap token。
- `publish`：后续版本的 OIDC direct publish；发布前检查版本不存在，验收后才可移动 latest。
- `verify`：对已 staged/approved 的版本只做 registry 安装验收，可在匹配的 `cli-v<version>` tag 上切 latest，**不重复发布同一版本**。

`arcane-fvtt update cli` 若保留，应只是 npm 安装/版本核验的薄封装，不再自建 OSS CLI 下载器。Setup 也可以直接教授上述 npm 命令。

## 6. OSS 与 npm 的职责边界

选择 npm 后：

- **npm 是 CLI 的唯一活跃发布真源**：版本、dist-tag、完整性和安装由 npm 负责。
- **OSS 是 Skill 内容的发布真源**：`latest.json`、revision、manifest 和不可变 bundle。
- OSS 可以以后增加 CLI 离线镜像，但不能与 npm 同时维护两个自动更新的 latest 指针。
- CLI 更新与 Skill 更新分别展示和执行，禁止默认裸 `update` 隐式替换用户的全部 Skill。

## 7. 最小验收链

1. 首次 `npm install -g @arcanedesk/fvtt-cli@<精确版本>`，核对 bin、Node 版本和实际安装版本。
2. `setup --json` 显示 CLI、installed/bundled/latest revision 与 `updateAvailable`。
3. `skill pull` 一次性下载，核对 revision、manifest、fileCount 和内容目录。
4. Agent 将目录放入自己的 Skill 仓库，原生发现并渐进式加载一个领域 Skill。
5. 执行 `doctor` 与一个真实只读 Map 请求，区分“安装成功”和“业务已验证”。
6. 只提升 Skill revision，验证 Setup 能发现更新，`skill pull --update` 保留旧版直至新包验证通过。
7. 验证降级拒绝、`minCliVersion` 拦截、断网使用已验证副本、哈希错误零替换及重复执行幂等。
8. 用最小 Setup + Router 做真实 Hub 送审，再扩到其它 Hub，不为每个领域重复上传。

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
3. **Setup/Router**：编写最小稳定 Skill，落实一次性 `skill pull`、Agent 原生目录安放、渐进式加载和真实只读验收。
4. **npm 发布工程**：完善包内容与精确依赖、版本检查、跨平台安装冒烟、provenance/trusted publishing 工作流和发布回执。
5. **测试**：覆盖首次安装、重复执行、revision 更新、拒绝降级、`minCliVersion` 拦截、断网、哈希错误、撤销和 Windows 环境；保留本地证据。
6. **交付**：提交实现 PR、发布候选包、Setup/Router 送审材料和验证报告；未经最终授权不执行 npm 正式发布、生产 OSS 切换或 Hub 上架。

### 需要你提供或决策的事项

1. **npm 权限**：确认 `@arcanedesk` scope 的归属和可用发布账号；配置 trusted publishing/OIDC，或明确另一种安全发布方式。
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

首次 staging 只用于创建包设置页、配置 trusted publisher 和完成首版审核，不要求后续每次人工批准。后续采用受保护版本 tag + OIDC `npm publish`：

```text
cli-v* tag → CI 验证与构建 → 跨平台安装冒烟 → OIDC 发布
→ 从 npm 安装验收 → 切换 latest → 更新 OSS Skill
```

- 普通版本不再需要 npm Token、逐次 2FA 或网页审批；需要人工审核的大版本可单独使用 staged publishing。
- npm trusted publishing 的发布 job 必须使用 GitHub-hosted runner，不能使用 self-hosted runner。
- 首次 bootstrap token 仅用于创建两个包的 staging，配置 trusted publisher 后立即撤销并删除对应 Secret。
- 新建的 `workflow_dispatch` 必须先进入默认分支 `main`，GitHub 才允许从 Actions 手动触发；仅合并 release 不足以执行 dry-run。首次执行前需要一次 main 合并（合入代码不等于发布包），该合并单独授权，不能用提前合并来绕过。
- 发布 job 使用 `npm-production`，Skill 发布使用 `oss-production`；这些 Environment 用于权限和渠道隔离，不要求每次人工审批。
- 稳定 `latest` 只从受保护 ref/版本 tag 发布，未通过真实安装验收不得切换 dist-tag。

### 首发前现状核查（2026-12-10）

- `cli-skills/latest.json` 与 r2 manifest 目前均为 404，表示 Skill 尚未正式发布；首次发布前应以缺失处理，不能伪造已安装/最新 revision。
- npm 上尚未发布 `@arcanedesk/fvtt-cli`，首发需要账号、scope 和 trusted publisher 配置。
- GitHub 仓库已有 `OSS_RELEASE_KEY_ID` / `OSS_RELEASE_KEY_SECRET`，可评审后复用，不默认新办 OSS 密钥。
- GitHub 当前只有 `desktop-release` Environment，`npm-production` 与 `oss-production` 尚待创建。
