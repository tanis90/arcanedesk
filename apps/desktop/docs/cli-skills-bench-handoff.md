# CLI / Skills 统一重构与双轨基准评测交接文档（M1–M3 已完成 & 后续待办）

> 更新日期：2026-12-25  
> 适用分支：`feat/cli-skills-bench-m1`（基于 `feat/unified-agent-experience` 切出）  
> 关联独立评测集私有仓库：`https://github.com/tanis90/arcane-bench`（`main` 分支）  
> 关联详尽评测报告：[Wave 1 基线报告](./arcane-bench-wave1-baseline.md) · [M3 终验报告与最优 Skill 规律总结](./arcane-bench-m3-report.md)

---

## 一、背景与总体里程碑进度

围绕外部副 DM Skill 包对比暴露出的 **CLI 工具面残缺、App 与 CLI 双套 Skill 割裂、缺少可复现双轨无头评测基线** 三大核心痛点，我们按「先修工具与评测器 → 固化零污染评测集 → 数据驱动重构 Skill 与清理历史包袱 → 再扩充外部规则/怪物数据基础能力」推进：

| 里程碑 | 目标 | 当前状态 |
| :--- | :--- | :--- |
| **M1** | `arcanedesk-cli` 本地 Foundry 与奥法地图（`mtcompat`）工具面对齐、参数人体工学改造、彻底删净初代遗留重复命令 | **已完成** |
| **M2** | Desk App 与 CLI（`dsh`）双轨无头评测器（`headless-app-benchmark` / `headless-cli-benchmark`）+ 独立零污染基准仓 `arcane-bench`（12 题） | **已完成** |
| **M3** | `skills-src/` 同源双端编译、三维渐进披露重构、去过拟合、编译/发版硬门禁固化、四象限 128 Trials（Wave 1 → 2A → 2B → 2C）闭环验证 | **已完成** |
| **M4** | `5e.tools` 怪物模糊检索（`monster_search`）+ 双端确定性导入（`monster_import`）基础能力建设与评测对比 | **待启动（下一阶段首优）** |
| **M5** | 离线规则核查索引方案预研与基准验证 + 既有 Typed 工具消融实验（Ablation）精简 | **待规划验证** |

---

## 二、我们已经改了什么（M1–M3 完整变更清单）

### 1. M1：`arcanedesk-cli` 双端工具面对齐与历史包袱清零

1. **本地 Foundry（`/game`）与奥法地图（`mtcompat`）统一 Typed 命令面**：
   - 在 [`packages/fvtt-cli/src/mt-commands/foundry.ts`](../../../packages/fvtt-cli/src/mt-commands/foundry.ts) 与 [`foundry-supported.ts`](../../../packages/fvtt-cli/src/mt-commands/foundry-supported.ts) 中将全套结构化命令（`content-search`、`compendium-browse`、`actor-read/create/edit/delete`、`actor-grant-items`、`advancement-plan`、`actor-advance`、`builder-source-attach`、`scene-read/apply`、`image-apply`、`static-context`、`play-context`、`execute-action`、`execute-turn`、`conditions-set`、`page-eval`）在标准 Foundry `/game` 页面全量打通，不再强制绕路整页裸脚本。
   - 新增 [`builder-source.ts`](../../../packages/fvtt-cli/src/mt-commands/builder-source.ts)：实现 `builder-source-attach` 双端支持（将自创职业/子职及其传递依赖特性写入/挂载到角色构筑器可见源包）。
2. **彻底消除 Windows Shell 引号逃逸与 `readState` 落盘摩擦**：
   - 所有复杂写入与查询命令统一支持 `--json-file <path>`，`page-eval` 支持 `--script-file <path>`（见 [`schema-help.ts`](../../../packages/fvtt-cli/src/mt-commands/schema-help.ts)），`--help` 直接输出最小 JSON 入参模板与 `--json-file` 示例。
   - 新增页内 `readRef` 缓存（[`read-ref-cache.ts`](../../../packages/fvtt-cli/src/mt-play/read-ref-cache.ts)）：`actor-read` / `scene-read` 返回 `readRef` 后，后续 `actor-edit` / `actor-grant-items` / `actor-advance` / `scene-apply` 可自动衔接最新快照，省掉临时 `state.json` 中转；`requestId` 缺省时自动生成 UUID。
   - 容错归一化：`content-search` 兼容 `type` 别名与 `scope: "all"` 自动扇出；`scene-apply` 自动剥离误传的 `scene.padding` 并归一化扁平 `tokens.update` / `tokens.delete`；`tabs` / `doctor` / `world-info` 兼容 `--json` 参数。
3. **彻底删净 30 个一代遗留 CLI 子命令（不做向后兼容残留）**：
   - 从 [`packages/fvtt-cli/src/cli.ts`](../../../packages/fvtt-cli/src/cli.ts) 与 [`packages/fvtt-cli/src/mt-commands/play.ts`](../../../packages/fvtt-cli/src/mt-commands/play.ts) 彻底删除 `start-combat`、`next-turn`、`advance-turn`、`actor-search`、`actor-get`、`actor-update`、`create-token`、`delete-token`、`scene-snapshot`、`combat-snapshot`、`debug-eval` 等 30 个仅原生 Foundry 可用、参数不一致的初代命令（约 1,000 行旧代码）以及 `MT_COMPAT_UNSUPPORTED_ALTERNATIVES` 兼容映射表。
   - 战斗开场与布场在本地 Foundry 与奥法地图统一走 `page-eval` 创建 `Combat` + `combat.createEmbeddedDocuments("Combatant", [...])` + `combat.startCombat()`（无需调用 `combat.activate()`），并清零全仓 `"双档"` 等内部术语。

### 2. M2：双轨无头评测器与独立 `arcane-bench` 仓库

1. **Desk 内置双轨无头评测器（App 轨 + CLI 轨共享契约与证据采集）**：
   - **App 无头评测器**：[`apps/desktop/test/headless-app-benchmark.mjs`](../test/headless-app-benchmark.mjs) + [`fixtures/headless-app-eval.cjs`](../test/fixtures/headless-app-eval.cjs)，支持真实 Electron Runtime 挂接外部 CDP 靶场（本地 Foundry `:9230` 或奥法地图 `:9231`），支持 `--baseline-skills-dir` 成对 A/B 交错消融。
   - **CLI 无头评测器**：[`apps/desktop/test/headless-cli-benchmark.mjs`](../test/headless-cli-benchmark.mjs) + [`fixtures/headless-cli-eval.cjs`](../test/fixtures/headless-cli-eval.cjs)，在隔离工作区注入 `.bin/arcanedesk-cli` 与 `.agents/skills`，直接驱动本地 `dsh` 执行任务。
   - **共享证据包与汇总器**：[`apps/desktop/test/benchmark-shared/`](../test/benchmark-shared/evidence-harvester.mjs) 与 [`summarize-dual-benchmark.mjs`](../test/summarize-dual-benchmark.mjs)，每道题自动采集执行前/后世界全量快照 Diff（Actors / Items / Activities / ActiveEffects / Scenes / Tokens / Combats / Journals / Compendium Packs）、文件系统 Diff、完整工具调用链、步数（`toolCalls`）与墙钟耗时，并生成剥离实验臂标签的盲评证据包（`blind-evidence.json`）。
2. **独立零污染评测集仓库 `tanis90/arcane-bench`（`v0.1.0`，12 题）**：
   - 权重贴合真实 DM 诉求：**4 道运维与世界包导入（33.3%）+ 7 道深度备团与自创内容（58.3%）+ 1 道跑团即兴开战（8.3%）**。
   - 只定义自然语言题面、隔离沙箱/清洁室合成资产（PNG 地图/拓片/纹章 + 合成 ArcaneWorld ZIP）与推荐判题标准（`rubric`），零评测器耦合、零死板 `verify()` 脚本。
3. **奥法地图云端域名与鉴权对齐**：
   - Desk 区域配置 [`apps/desktop/src/main/region.mjs`](../src/main/region.mjs) 与 VTT 后端 `jdcloud-dev` 统一对齐至正式域名 `https://map.criticalrole.top`（前端入口 `/user-files/compat-dev/lobby.html`）。

### 3. M3：`skills-src/` 同源编译、去过拟合、硬门禁与 128 Trials 实证收敛

1. **建立 `skills-src/` 同源双端编译架构**：
   - 编译器 [`scripts/build-unified-skills.mjs`](../../../scripts/build-unified-skills.mjs) 从 [`skills-src/`](../../../skills-src/) 单一事实源同时编译出：
     - **Desktop App 端 16 个 Skill**（`apps/desktop/skills/prep/*`，合并清理了原先碎片化重叠的 `arcane-world-create`、`arcane-world-import`、`arcane-mt-lobby`、`arcane-scene-import`）；
     - **CLI 端 9 个内嵌基线 Skill**（`packages/fvtt-cli/skills/*`，由 `arcanedesk-cli skills setup` 分发到外部 Coding Agent）。
2. **确立并由自动化门禁强制执行的五条 Skill 组织规律**：
   - **目标端倒置语序（CLI 60/120 行铁律）**：`build-unified-skills.mjs` 强制所有同时含 `cli-*` 与 `domains/*` 的 CLI Skill 必须 `cli-*` 置顶，**前 60 行必现具体 `arcanedesk-cli <子命令>`、前 120 行必现 `--json-file` 或 `--script-file` 最小范式**；违反直接编译报错并阻断 `npm run verify`、`publish-cli-skills.mjs` 与 `publish-skills.mjs`。
   - **三级渐进披露 + 零人为边界**：L1 正文只给最短路径与反直觉止损（不设确认仪式、不设禁用 `eval` 教条），深水区 Schema（如 dnd5e 5.x `Activities` 豁免 `dc.calculation: ""`、武器反应 `parts[0].bonus: ""`、`ActiveEffect` 标准键）下沉至 `references/`。
   - **全面去过拟合与专有名词扫描门禁**：清空 `skills-src/` 中全部 `arcane-bench` 题面专有名词，抽象出通用**「装备两轮剥离法（精确名 → 剥离修饰词搜基底原型改名 / 最小新建）」**，并在 [`apps/desktop/test/skill-architecture-guard.test.mjs`](../test/skill-architecture-guard.test.mjs) 中建立永久防过拟合扫描单测。
3. **四轮评测最终收敛结果（统一模型 `deepseek-flash`，Wave 2C 去过拟合终验 5 核心代表题 × 四象限）**：
   - **本地 Foundry — App**：**`5/5 100% PASS`**，均分 **`0.993`**，完赛平均步数 **`16.60` 步**（较 Wave 1 步数下降约 `27%`）；
   - **奥法地图 — App**：**`5/5 100% PASS`**，均分 **`0.997`**，完赛平均步数 **`17.20` 步**；
   - **奥法地图 — CLI (`dsh`)**：**`4/5 PASS`**，自创 Boss 满分 `1.000`（`28` 步）、5 级施法者满分 `1.000`（`31` 步）、即兴遭遇战 `0.925 PASS`（完赛步数较 Wave 2A 下降逾 `45%`）；
   - **本地 Foundry — CLI (`dsh`)**：通用两轮剥离法使 5 级施法者从 `0.035 FAIL (30 步)` 直接跃升至 **`1.000 PASS (19 步)`**，全量平均步数降至 `15.40` 步。

---

## 三、接下来还要改什么（换机后续开发路线图）

### 1. M4（下一阶段首要任务）：`5e.tools` 怪物检索与双端确定性导入基础能力

当前 `arcane-bench` 中的 `prep-existing-monster-search-import`（导入熊地精 + 噬脑怪等非 SRD 经典怪物）在无专门工具时只能靠模型自身记忆手写近似卡。按已对齐的架构方案落地：

- **工具拆分（两步组合，不靠单工具盲猜）**：
  1. `monster_search({ query, limit })`：支持中英文名、常见译名别名与模糊子串检索，返回精简候选列表（`id` / 中英双语名 / `source` / `cr` / `type`），解决用户只报模糊怪物名或头衔时的前置路由问题（搜得到直接走导入，搜不到或用户明确要求魔改/原创则走自创流程）。
  2. `monster_import({ id | name, source, targetFolder, overrides })`：确定性转换器，直接输出完整 dnd5e 5.x Actor + `Activities`（攻击、豁免、充能、传奇动作、施法），**同时写入本地 Foundry（`/game`）或奥法地图（`mtcompat`）**，彻底跳过 Plutonium 等第三方 FVTT 模组依赖。
- **数据源与合规边界**：
  - 假设公网 `5e.tools` 静态 JSON 数据源可达（按需拉取 + 本地轻量缓存索引，不在安装包内捆绑庞大原始书库）；
  - 转换逻辑采用 **Clean-Room 独立实现**（直接面向 dnd5e 5.x `Activities` 数据模型编写，不拷贝 Plutonium 代码）。
- **双端暴露与验收指标**：
  - 同时在 Desk App 工具面与 `arcanedesk-cli` 子命令（`monster-search` / `monster-import`）开放，并在 `skills-src/domains/actor` 与 `cli-actor` 更新一页最短路由说明；
  - 用 `arcane-bench` 的 `prep-existing-monster-search-import` 跑四象限回归，验证步数显著下降且非 SRD 怪物特殊动作数值 100% 精确。

### 2. CLI 剩余两处边角摩擦打磨

从 Wave 2B / 2C 的 CLI 轨迹中已定位出两处纯工具人体工学小尾项，可在 M4 顺手收掉：

1. **`builder-source-attach` 自动建包/选包容错**：
   - 在奥法地图 CLI 下，当模型未提前建好自定义用户合集包、或 `--pack` 传入了显示名而非 `collectionId` 时，支持自动查找当前战役可写的 `user-homebrew-*` Item 包（不存在则自动创建并挂载到当前战役），把 CLI 自创子职挂载从 3 步收拢为 1 步。
2. **本地 Foundry CLI 的内置模组与代下镜像快捷命令**：
   - Desktop App 有现成的 `foundry_mods`（内置 `bundled` 模组清单 + 镜像代下安装），而 CLI 目前需要靠文件系统操作与镜像检索拼装；若给 `arcanedesk-cli` 暴露同源的 `mods-list / mods-install` 本地文件层命令，`ops-mods-builtin-vs-proxy` 在 CLI 轨也能稳拿满分。

### 3. M5：离线规则核查预研与既有工具消融实验（Ablation）

1. **规则核查能力（先证价值再定形态）**：
   - 不在 Desk 发版包中携带冗余原始规则书；
   - 设计针对易错规则裁定/法术细节的小型对照题集，先实测对比 **「模型先验 + 联网搜索」vs「Agent 结构化索引」vs「倒排索引」vs「向量检索」**；只有显著优于联网搜索 + 模型先验时才合入主线。
2. **既有 Typed 工具消融实验**：
   - 利用 `headless-app-benchmark.mjs` 已就位的成对 A/B 能力，对低频或可被高层组合替代的旧 Typed 工具逐个做消融实验：若去掉后得分不降且平均步数不增，则安全拆减；若去掉后步数暴涨或产生未决脏状态，则保留。

### 4. 合入主线与发版收尾检查项

- 将 `feat/cli-skills-bench-m1` 合入 `feat/unified-agent-experience` / `main` 前：
  - 确认国际版提示词目录 `apps/desktop/system-prompts-intl/` 与新 Skill 名称保持同步（当前已同步并由 `skill-content.test.mjs` 守护）；
  - 发版时执行 `npm run verify`（已串联 `build-unified-skills.mjs --check` 校验源码与产物字节一致），再按标准流程提升 `@arcanedesk-cli/cli` 版本并发布 CLI 与 OSS Skill 清单。

---

## 四、在另一台电脑上拉取与恢复工作的快捷指南

### 1. 并排克隆 / 拉取两个仓库

建议保持两个仓库位于同一父目录下（如 `code/arcane-family/`）：

```powershell
# 1) 拉取 ArcaneDesk 并切到开发分支
git clone git@github.com:tanis90/arcanedesk.git
cd arcanedesk
git checkout feat/cli-skills-bench-m1
npm install

# 2) 在同级目录拉取私有评测集仓库 arcane-bench
cd ..
git clone git@github.com:tanis90/arcane-bench.git
cd arcane-bench
npm run validate
npm test
```

### 2. 日常修改 Skill 与全套门禁自检

所有双端共享 Skill 统一改 `arcanedesk/skills-src/`，**不要直接手改编译产物目录**（`apps/desktop/skills/prep/` 或 `packages/fvtt-cli/skills/`）：

```powershell
cd arcanedesk

# 编译同步 Desktop (16 skills) + CLI (9 skills) 并自动校验 60/120 行置顶门禁
node scripts/build-unified-skills.mjs

# 校验全仓规范、Markdown 链接、CLI 构建、Skill 架构与防过拟合门禁
node scripts/verify-repository.mjs
node scripts/check-markdown-links.mjs
npm run build --workspace @arcanedesk-cli/cli
node --test apps/desktop/test/skill-architecture-guard.test.mjs apps/desktop/test/fvtt-skills.test.mjs apps/desktop/test/skill-content.test.mjs
npx vitest run --dir packages/fvtt-cli
```

### 3. 一键复跑双轨无头 Benchmark

```powershell
# Dry-run 检查评测计划（无需启动靶场或配置 Key）
node apps/desktop/test/headless-app-benchmark.mjs `
  --suite ../arcane-bench/suites/arcane-bench-v1.mjs `
  --profile foundry `
  --dry-run

node apps/desktop/test/headless-cli-benchmark.mjs `
  --suite ../arcane-bench/suites/arcane-bench-v1.mjs `
  --profile foundry `
  --dry-run

# 真实跑分（以本地 Foundry :9230 或奥法地图 :9231 CDP 端口为例）
# App 轨（通过环境变量注入 OPENAI_API_KEY / DEEPSEEK_API_KEY）：
node apps/desktop/test/headless-app-benchmark.mjs `
  --suite ../arcane-bench/suites/arcane-bench-v1.mjs `
  --profile foundry `
  --cdp-url http://127.0.0.1:9230 `
  --base-url https://api.deepseek.com/v1 `
  --model deepseek-chat `
  --api-key-env DEEPSEEK_API_KEY `
  --artifacts-dir ../arcane-bench/runs/my-run-app

# CLI 轨（驱动本机 dsh）：
node apps/desktop/test/headless-cli-benchmark.mjs `
  --suite ../arcane-bench/suites/arcane-bench-v1.mjs `
  --profile foundry `
  --cdp-url http://127.0.0.1:9230 `
  --dsh-model deepseek-v4.1-flash `
  --artifacts-dir ../arcane-bench/runs/my-run-cli
```
