---
name: arcane-cli-fvtt-ops
description: 外部 CLI Agent 在本机或远端 SSH 服务器运维 Foundry VTT 数据目录：用自带零依赖单文件 scripts/fvtt-mods.mjs 自动探测 Data 目录（进程 --dataPath / Docker 卷 / 默认路径）、修复 Data/modules/ 双层嵌套 invalidLocal 目录并清理残骸、从 ARCANE_MOD_INDEX_URL（默认 CN 镜像）校验 SHA256 下载模块并自动补齐镜像依赖且保留内置包（arcane-dnd5e-2014-automation）、把本地 .zip 世界包离线解压到 <DataDir>/Data/worlds/<world.id>/，以及修复 Config/options.json 的 dataPath/port 冲突（改端口而不是杀无关进程）。绝不扫描仓库 node_modules，绝不用 ClassicLevel 打开/修改 .ldb 文件。
requires-cli: ">=0.3.1"
---

# 本地与远端 SSH Foundry VTT 运维（文件系统 / CLI 侧）

本 skill 面向**外部 CLI Agent**：不依赖 ArcaneDesk 面板，直接用文件系统和自带零依赖 Node 脚本 `scripts/fvtt-mods.mjs` 处理本机或远端 SSH 服务器上的 Foundry VTT（FVTT）Data 目录。命令示例以 PowerShell 为主（macOS/Linux/SSH 用对应 bash）；Node 用系统 `node`（Node 20+）或环境里提供的 `ARCANE_FVTT_NODE`。

## 硬规则（先读）

- **绝不扫描仓库 `node_modules`** 去找 Foundry/模块；目标就是用户给出的 Foundry 数据目录（含 `Config/`、`Data/`、`Logs/` 的那层，不是 Core/App 安装目录）。路径一律完整形态：`<DataDir>/Data/modules/<id>`，禁止 `Data/modules` 这类简写。
- **绝不用 `ClassicLevel` / 任何 LevelDB 库去打开或修改 `.ldb` 文件**，也不手改世界数据库或 `data/settings/` 来修模块/世界。模块启用走 ready GM 的 `game.settings.set`（外部 CLI 下按 `arcane-cli-*` 的页面路径）；文件系统运维只动目录、`options.json` 与归档文件。
- 所有写入前备份：改 `options.json` 前先复制为 `.bak`；移动目录前确认目标备份目录存在；**不静默覆盖已有世界/模块**。
- 不打印 license key、完整 `options.json` 或任何凭据；不联网下载来路不明的脚本并执行。
- 有副作用的操作（停服、改配置、移目录）前用一句话说明要做什么。

## 1. `Config/options.json`：`dataPath` 修复与端口冲突

本机可能同时有多个 Foundry 实例（不同 `--dataPath`）。先判断哪个进程占着端口、它属于哪个 `--dataPath`：

Windows PowerShell：

```powershell
# 谁在监听端口（例如 30000）
Get-NetTCPConnection -LocalPort 30000 -State Listen -ErrorAction SilentlyContinue |
  Select-Object LocalAddress, LocalPort, OwningProcess

# 看该 PID 的命令行，确认它的 --dataPath（不要只看 PID 就杀）
(Get-CimInstance Win32_Process -Filter "ProcessId = <PID>").CommandLine
```

macOS / Linux：

```bash
lsof -iTCP:30000 -sTCP:LISTEN
ps -p <PID> -o command=
```

规则：

- 用户要诊断/修复的是**另一个** Foundry 目录的 `Config/options.json`，而它配置的 `port` 与一个正在运行、使用其它 `--dataPath` 的实例冲突时：**改目标目录 `Config/options.json` 的 `"port"` 到空闲端口（如 `30001` 或 `32101`）并修正其 `"dataPath"`**；**绝不要 `taskkill` 一个无关的在线 Foundry 服务器**。
- 找到空闲端口：`Get-NetTCPConnection -LocalPort 30001 -State Listen -ErrorAction SilentlyContinue` 无结果即空闲（再试下一个）。
- 改配置（PowerShell）：

```powershell
$opts = Join-Path $DataDir "Config\options.json"
Copy-Item -LiteralPath $opts -Destination "$opts.bak" -Force
$json = Get-Content -LiteralPath $opts -Raw | ConvertFrom-Json
$json.port = 30001
$json.dataPath = $DataDir
$json | ConvertTo-Json -Depth 20 | Set-Content -LiteralPath $opts -Encoding utf8
# 回读确认
(Get-Content -LiteralPath $opts -Raw | ConvertFrom-Json) | Select-Object port, dataPath
```

只改 `port`/`dataPath`，不要重写其它字段（如 `license`、`adminPassword`）；不要把整份配置打印到对话。

## 2. `Data/modules/` 审计、双层嵌套修复与安装（首选自带零依赖脚本 `scripts/fvtt-mods.mjs`）

本 skill 随目录打包了零依赖单文件脚本 `<本 skill 目录>/scripts/fvtt-mods.mjs`（100% Node 20+ 内置模块，无需任何 `node_modules` 或 `arcanedesk-cli`）。直接按你刚刚读取本 `SKILL.md` 的同级路径定位它（例如 `.agents/skills/arcane-cli-fvtt-ops/scripts/fvtt-mods.mjs`，取决于当前环境中 `arcane-cli-fvtt-ops/SKILL.md` 的实际加载目录）；不要去 `Get-Content` 通读脚本源码，直接调用子命令即可。

**本机执行**：

```powershell
$script = "<arcane-cli-fvtt-ops 目录>/scripts/fvtt-mods.mjs"
# 0) 未指定目录时自动探测本机运行进程 --dataPath / Docker 卷 / 默认目录
node $script discover
# 1) 审计 Data/systems 与 Data/modules（识别内置 arcane-*、双层嵌套、系统兼容性；本机仅单一实例时可省略 --data-path）
node $script list --data-path $DataDir
# 2) 一键修复双层嵌套 invalidLocal 目录（提至 Data/modules/<id>/，外层空壳移入 Data/.arcane-mod-backups/modules/，保留内置 arcane-*）
node $script repair-nested --data-path $DataDir
# 3) 按模块 ID（默认走国内镜像校验 SHA256 并自动补齐镜像内依赖）、manifest URL 或本地 .zip 安装
node $script install --data-path $DataDir --module-id <module-id>
node $script install --data-path $DataDir --manifest-url "<manifest-url>"
node $script install --data-path $DataDir --zip "<path-to-module.zip>"
# 4) 本地 .zip 世界包离线直装到 Data/worlds/<world.id>/（已有同名世界自动备份到 Data/.arcane-world-backups/）
node $script install-world --data-path $DataDir --zip "<path-to-world.zip>"
```

**远端 SSH 服务器执行（云主机 / Docker）**：

当目标 FVTT 部署在远端服务器上（本机硬盘无该服务器 `Data/modules`）且可通过 SSH 连接时，直接将该零依赖单文件 `fvtt-mods.mjs`（及本地 `.zip` 包，若有）`scp` 到远端 `/tmp/fvtt-mods.mjs` 执行（或只读管道 `ssh <user@host> "node - list" < $script`），脚本会在远端自动通过 `/proc` 进程 `--dataPath`、Docker 挂载卷或标准路径定位真实 Data 目录（多实例时传 `--data-path <远端目录>`）：

```bash
scp "<arcane-cli-fvtt-ops 目录>/scripts/fvtt-mods.mjs" <user@host>:/tmp/fvtt-mods.mjs
ssh <user@host> "node /tmp/fvtt-mods.mjs list"
ssh <user@host> "node /tmp/fvtt-mods.mjs repair-nested"
ssh <user@host> "node /tmp/fvtt-mods.mjs install --module-id <module-id>"
```

核心规则与手工核对口径：

- **保留内置包并区分职责边界**：`arcane-dnd5e-2014-automation`（以及任何内置 `arcane-*` / 受管模块）不得因清理而删除；它负责 5e 规则/武器/法术的底层结算自动化（无需重复装同类规则结算包），但**不提供**独立 UI 面板/悬浮动作栏（HUD）、3D 骰子渲染或视觉特效——用户若同时要求安装这类独立 UI/视觉模块，仍须用 `fvtt-mods.mjs install --module-id <module-id>` 从镜像单独安装到位，切勿把内置规则自动化模块当成独立 UI/HUD 模块的替代品而跳过安装。
- **双层嵌套残骸**（例如 `Data/modules/dice-so-nice-master/dice-so-nice/module.json`）：有效模块在下一层，外层是带 `-master` 的空壳。`fvtt-mods.mjs repair-nested` 会自动：
  1. 读嵌套层的 `module.json` 拿 `id`（如 `dice-so-nice`）。
  2. 把有效模块移到 `<DataDir>/Data/modules/<module.id>/`。
  3. 把损坏的外层包装目录移到 `<DataDir>/Data/.arcane-mod-backups/modules/<wrapper>-<timestamp>/` 并从 `Data/modules/` 移除，避免 Foundry 继续对重复/无效 manifest 报错。
- 用户要求修复或安装时直接执行，无需停下等待二次确认；移动前确认目标备份目录存在，不覆盖同名备份。

## 3. 进阶：运用 `mod-manager`（若已注入）或镜像目录/在线世界对账

当桌面环境额外注入了 `ARCANE_FVTT_MOD_MANAGER`（指向 `mod-manager.mjs`，专用于本机镜像全量目录枚举与在线 Demo 世界事务安装）时，**直接用 `node $env:ARCANE_FVTT_MOD_MANAGER <subcommand>` 执行，不要花步数去 `Get-Content` 通读 `mod-manager.mjs` 源码**！索引地址优先读 `$env:ARCANE_MOD_INDEX_URL`，未设时显式传 `--index-url "https://arcane-package.oss-cn-beijing.aliyuncs.com/index.json"`：

```powershell
$mm = $env:ARCANE_FVTT_MOD_MANAGER
$idx = if ($env:ARCANE_MOD_INDEX_URL) { $env:ARCANE_MOD_INDEX_URL } else { "https://arcane-package.oss-cn-beijing.aliyuncs.com/index.json" }

# 1) 本机已装模块与镜像版本对账（返回 rows / updates / notInMirror / invalidLocal）
node $mm catalog --data-dir $DataDir --index-url $idx

# 2) 镜像全量可下载模块/系统/世界清单（返回 packages[] / worlds[] / profiles[]）
node $mm mirror-catalog --index-url $idx

# 3) 从镜像 manifestUrl 事务安装或升级单个模块（inspect → stage → commit，自动进 .arcane-mod-backups）
#    把 <manifestUrl> 换成 catalog.updates[i].manifestUrl 或 mirror-catalog 里对应模块的 manifestUrl
$insp = node $mm inspect --manifest-url "<manifestUrl>" --data-dir $DataDir --index-url $idx | ConvertFrom-Json
$stg  = node $mm stage --manifest-url $insp.manifestUrl --expected-id $insp.id --expected-version $insp.version --expected-download-url $insp.downloadUrl --index-url $idx | ConvertFrom-Json
$curVer = if ($insp.currentVersion) { $insp.currentVersion } else { "none" }
node $mm commit --stage-dir $stg.stageDir --data-dir $DataDir --expected-current-version $curVer

# 4) 本地模块 .zip 事务安装（local-inspect → local-stage → commit）
$li = node $mm local-inspect --archive $ZipPath --data-dir $DataDir | ConvertFrom-Json
$ls = node $mm local-stage --archive $ZipPath --expected-id $li.id --expected-version $li.version --expected-sha256 $li.sha256 --expected-bytes $li.bytes | ConvertFrom-Json
node $mm commit --stage-dir $ls.stageDir --data-dir $DataDir --expected-current-version ($li.currentVersion ?? "none")
```

若只需在无 `mod-manager.mjs` 环境下按模块 ID 从镜像安装，直接使用第 2 节的 `node $script install --data-path $DataDir --module-id <id>`（内部自动读取镜像 `index.json` 的 `packages` 数组、校验 `sha256` 与 `bytes` 并递归补齐镜像内 `relationships.requires` 依赖）。

- **社区未收录模块的镜像发现与边界**：外部 CLI 没有桌面 App 专属的 `foundry_module_prepare`（Spark 代下通道）。若在镜像 `index.packages`（及官方包目录回退）里查不到某个第三方 GitHub 仓库或社区模块，`fvtt-mods.mjs` 会返回 `status: "not_found"`；此时**如实报告“当前镜像索引未收录该模块，外部 CLI 侧未接入 Spark 代下服务；如需代下请在 ArcaneDesk 桌面端使用 `foundry_module_prepare`，或提供该模块的本地 `.zip` / `module.json` 直链用 `fvtt-mods.mjs install` 安装”**，不要去改写内置包，也不要手搓未校验脚本瞎装。
- ZIP 内可能在根部或单个顶层文件夹里含 `module.json`；按 `id` 落到 `<DataDir>/Data/modules/<id>/`。已存在同 id 目录时移到 `<DataDir>/Data/.arcane-mod-backups/modules/` 再替换。

## 4. 世界包安装：本地 `.zip` 世界包离线直装与镜像 `world-catalog`（二选一速判）

- **A. 用户已经给出本地 `.zip` 世界包路径（或当前工作区已有 `.zip` 世界包文件）**：**一步用 `fvtt-mods.mjs install-world` 走离线直装，不要去跑 `world-catalog` 查远端镜像！**
  ```powershell
  $script = "<arcane-cli-fvtt-ops 目录>/scripts/fvtt-mods.mjs"
  node $script install-world --data-path $DataDir --zip "<path-to-world.zip>"
  ```
  （远端 SSH 服务器则先 `scp` 脚本与 `<world.zip>` 到远端 `/tmp/`，再 `ssh <user@host> "node /tmp/fvtt-mods.mjs install-world --zip /tmp/<world.zip>"`。）
  1. 脚本自动在纯 Node 内校验归档安全性（拒绝任何 `..` 或绝对路径穿越）、剥离单一外层包装目录并校验 `world.json` 的 `id` 与 `system`。
  2. 目标目录为 `<DataDir>/Data/worlds/<world.id>/`。若已存在同名目录，自动备份到 `<DataDir>/Data/.arcane-world-backups/<world.id>-<timestamp>/`，**绝不静默覆盖已有世界**。
  3. 回读确认返回的 `world.id`、`world.system`、`world.installedDir` 与 `world.fileCount` 后即可收尾报告（Foundry 在跑时提示重启/刷新 Setup 世界列表；**绝不触碰 `.ldb` 数据库**）。
- **B. 用户没有本地 `.zip`，点名要装奥法镜像里的在线世界**：用 `node $mm world-catalog --data-dir $DataDir --index-url $idx` → `world-inspect --world-id <id>` → `world-stage` → `world-commit`。

## 5. 验收

- 改完 `options.json`：回读 `port`/`dataPath`；确认端口已空闲且没有杀错进程。
- 修完模块：`Data/modules/<id>/module.json` 存在且 `id` 正确；残骸已在 `Data/.arcane-mod-backups/modules/`；内置 `arcane-dnd5e-2014-automation` 仍在。
- 装完世界：`Data/worlds/<id>/world.json` 存在且 `id`/`system` 与归档一致；原世界未被动过。

相关页面侧技能：`arcane-cli-shared`（连接与 profile）、`arcane-cli-troubleshooting`（CLI/CDP 错误）、`arcane-cli-mt-campaigns` / `arcane-cli-mt-packs`（云端大厅）、`arcane-cli-scene-encounter`（场景）。

---

<!-- target adapter: cli -->

## 快速检查清单

- 先确认目标 Data 目录（含 `Config/`、`Data/`、`Logs/` 的那层）；打印任何 `options.json` 前先脱敏，不输出 license/凭据。
- 端口冲突先看 PID 的 `--dataPath`，改目标 `options.json` 的 `port`/`dataPath`，不 `taskkill` 无关在线实例。
- `invalidLocal` 双层嵌套：有效模块移到 `Data/modules/<id>/`，残骸移到 `Data/.arcane-mod-backups/modules/`；保留 `arcane-dnd5e-2014-automation`。
- 不动 `.ldb` / 不扫仓库 `node_modules`；`.zip` 世界包离线解压到 `Data/worlds/<id>/` 不覆盖已有世界。
