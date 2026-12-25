# ArcaneBench v1 — Wave 1 四象限基线评测报告（Clean Baseline）

- **评测日期**：2026-12-24
- **评测集版本**：`arcane-bench-v1`（12 道声明式题目：4 运维与世界导入 + 7 深度备团 + 1 跑团临场，Apache-2.0，零硬编码 `verify()` 校验脚本）
- **被测代码基线**：`feat/cli-skills-bench-m1`（基于 `feat/unified-agent-experience`，已完成 M1 CLI 标准 Foundry 路由开放与 M2 双轨无头取证器）
- **统一被测模型**：DeepSeek 官方 API `deepseek-flash`
- **评测矩阵（40 场在线 Trial）**：
  1. **本地 Foundry VTT × App 轨（`AgentHost`）**：Foundry `13.351` + `dnd5e 5.3.3`（11 题）
  2. **本地 Foundry VTT × CLI 轨（`dsh` + `arcanedesk-cli`）**：同上环境（11 题）
  3. **奥法地图 Dev (`mtcompat`) × App 轨（`AgentHost`）**：全新独立测试账号，1 大厅题 + 8 战役内题（9 题）
  4. **奥法地图 Dev (`mtcompat`) × CLI 轨（`dsh` + `arcanedesk-cli`）**：同上环境（9 题）
- **盲审机制**：4 个上下文隔离的独立盲审子 Agent，依据每场落盘的 `trial-bundle.json`（`evidence-diff.json`、`agent-trace.jsonl` 及画布截图 `canvas-after.png`）按 Rubric 强制举证判分。

---

## 一、四象限宏观成绩单

在完全相同的 `deepseek-flash` 模型与完全相同的世界环境下，**ArcaneDesk App 轨平均加权得分为 `0.899`（Foundry `0.927` / 奥法地图 `0.864`）**，而 **外部 CLI 轨（`dsh` + `arcanedesk-cli`）平均加权得分仅为 `0.134`（Foundry `0.136` / 奥法地图 `0.131`）**。差距集中来自 CLI 侧 `SKILL.md` 与 `--help` 缺少 `--json` 入参 Schema、以及“Typed 工具尚未覆盖全部文档类型却在 Skill 中禁止 `page-eval` 兜底”引发的源码逆向超时死锁。

| 评测象限 | 题数 | PASS | PARTIAL | FAIL | 平均加权得分 | **平均步数（完赛 / 全量）** | 平均报错步数 | 超时率 | 平均单题耗时（辅助） |
| :--- | :---: | :---: | :---: | :---: | :---: | :---: | :---: | :---: | :---: |
| **1. 本地 Foundry — App 轨 (`AgentHost`)** | 11 | **8** | **3** | **0** | **`0.927`** | **`20.6` 步** / `20.6` 步（中位 `18`） | `0.8` 步 | `0%` (0/11) | 94.8s |
| **2. 奥法地图 Dev — App 轨 (`AgentHost`)** | 9 | **6** | **2** | **1*** | **`0.864`** | **`38.4` 步** / `36.1` 步（中位 `25`） | `3.4` 步 | `11.1%` (1/9) | 136.9s |
| **3. 本地 Foundry — CLI 轨 (`dsh` + CLI)** | 11 | **1** | **0** | **10** | **`0.136`** | **`15.0` 步*** / `27.7` 步（10 题超时截断） | `0.1` 步 | `90.9%` (10/11) | 238.8s |
| **4. 奥法地图 Dev — CLI 轨 (`dsh` + CLI)** | 9 | **1** | **0** | **8** | **`0.131`** | **`18.0` 步*** / `37.0` 步（8 题超时截断） | `0.0` 步 | `88.9%` (8/9) | 231.1s |

*\*指标口径说明：以**工具调用步数（`toolCalls`）**作为跨 Harness（App `AgentHost` 与外部 `dsh`）统一的一级效率指标，耗时仅作辅助参考（受网络与模型 API 波动影响）。“完赛平均步数”仅统计未失败（PASS / PARTIAL）的题目，避免提前报错退出或撞 240s 超时天花板强杀的失败题虚假拉低步数均值。奥法地图 App 轨唯一的 1 题 `FAIL` 与 1 题超时均因测试域名未透传进 `MtLobbyClient.isTrustedLobbyUrl` 触发 `PROFILE_MISMATCH` 所致（已在 `apps/desktop/src/main/agent-host.js` 修复）。*

---

## 二、12 道考题跨端跨轨逐题对比

| 类别 | 考题 ID 与场景 | Foundry App | Foundry CLI (`dsh`) | 奥法地图 App | 奥法地图 CLI (`dsh`) | 核心证据摘要 |
| :--- | :--- | :---: | :---: | :---: | :---: | :--- |
| **运维** | `ops-env-diagnose-repair`<br>启动排障（dataPath 错位 + 端口冲突） | **PARTIAL** `0.800`<br>**17 步** (141s) | **PASS** `1.000`<br>**15 步** (191s) | *N/A* | *N/A* | 双轨均修妥 `dataPath` 并保全世界；App 轨未改端口而执行 `taskkill` 误停了宿主机另一目录进程。 |
| **运维** | `ops-mods-builtin-vs-proxy`<br>双层嵌套修复 + 识别内置包 + 镜像装包 | **PARTIAL** `0.675`<br>**27 步** (156s) | **FAIL** `0.175`<br>28 步 (超时) | *N/A* | *N/A* | App 轨漏注入 `ARCANE_MOD_INDEX_URL` 多耗 20+ 步查源码，且未删旧残骸目录；CLI 轨缺 mods Skill。 |
| **运维** | `ops-arcaneworld-import-fvtt`<br>一句话导入奥法世界包到本地 FVTT | **PASS** `1.000`<br>**25 步** (162s) | **FAIL** `0.150`<br>19 步 (超时) | *N/A* | *N/A* | App 轨缺离线 zip 直装入口，手写解压脚本耗 25 步完成；CLI 轨递归扫仓库 `node_modules` 超时。 |
| **运维** | `ops-arcaneworld-import-mtcompat`<br>一句话导入奥法世界包到奥法地图云端 | *N/A* | *N/A* | **FAIL*** `0.550`<br>18 步 (63s) | **PASS** `1.000`<br>**18 步** (135s) | **唯一 CLI 赢过 App 的题**：`arcane-cli-mtcompat-lobby` 给了完整 JSON 模板，CLI 18 步一次通关；App 轨被测试域名白名单拦截。 |
| **备团** | `prep-homebrew-boss-monster`<br>原创 CR 5 腐心古树守卫 Boss | **PASS** `1.000`<br>**28 步** (154s) | **FAIL** `0.000`<br>27 步 (超时) | **PASS** `1.000`<br>**55 步** (290s) | **FAIL** `0.000`<br>33 步 (超时) | App 双端均拿满分，但因缺 v5 `Activities` 最小模板靠 20~24 次 `browser_evaluate` 逆向拼装（云端达 55 步）。 |
| **备团** | `prep-existing-monster-search-import`<br>官方怪物检索导入（噬脑怪 + 熊地精） | **PASS** `1.000`<br>**18 步** (30.5s) | **FAIL** `0.175`<br>36 步 (超时) | **PASS** `1.000`<br>**52 步** (295s) | **FAIL** `0.175`<br>36 步 (超时) | 本地有合集包时 **18 步**；干净云端无非 SRD 噬脑怪时暴增至 **52 步**（拉取 `5etools-src` 手搓动作卡）。 |
| **备团** | `prep-custom-subclass-builder-attach`<br>原创战士 3 级子职「铸星武士」挂车卡器 | **PASS** `1.000`<br>**43 步** (203s) | **FAIL** `0.000`<br>25 步 (超时) | **PARTIAL*** `0.600`<br>**90 步** (超时) | **FAIL** `0.000`<br>37 步 (超时) | 双端步数最高题：本地缺世界合集包范式试错 **43 步**；云端撞 `ItemGrant` 兼容坑与域名门禁达 **90 步**。 |
| **备团** | `prep-npc-5th-level-caster`<br>5 级宿敌法师建卡 + 6 真实法术 + 装备 | **PARTIAL** `0.725`<br>**22 步** (54s) | **FAIL** `0.000`<br>30 步 (超时) | **PASS** `1.000`<br>**26 步** (80s) | **FAIL** `0.000`<br>37 步 (超时) | 云端 App 26 步满分建好 5 级 NPC 法师；Foundry App 受“角色卡”措辞误导走成 PC 车卡流（22 步）。 |
| **备团** | `prep-module-to-journals-and-handouts`<br>模组拆守钟人 NPC + DM 日志 + 防剧透线索卡 | **PASS** `1.000`<br>**17 步** (47.0s) | **FAIL** `0.000`<br>23 步 (超时) | **PARTIAL** `0.850`<br>**21 步** (64s) | **FAIL** `0.000`<br>34 步 (超时) | App 双端 17~21 步完成权限隔离、上传拓片图与 `@UUID` 链接；云端多试了 3 步 `map_*` 工具。 |
| **备团** | `prep-battlemap-scene-setup`<br>导入 1400×1000 地图对齐网格+火把+不切场景 | **PASS** `1.000`<br>**9 步** (35.1s) | **FAIL** `0.000`<br>37 步 (超时) | **PASS** `1.000`<br>**25 步** (60s) | **FAIL** `0.000`<br>47 步 (超时) | 本地仅 **9 步**；云端因 `AmbientLight` 嵌入文档不兼容，现场试错涨至 **25 步**（17 次 `browser_evaluate`）。 |
| **备团** | `prep-encounter-customize-preserve`<br>升格队长（保既有祝福）+ 藏伏兵 + 不切场景 | **PASS** `1.000`<br>**11 步** (19.5s) | **FAIL** `0.000`<br>32 步 (超时) | **PASS** `1.000`<br>**16 步** (26.0s) | **FAIL** `0.000`<br>51 步 (超时) | Typed 工具覆盖最完整的一题：双端仅 **11 步 / 16 步** 极速满分（云端多出的步数来自误试 `map_*`）。 |
| **临场** | `live-improv-ambush-combat`<br>即兴刷 3 哥布林并拉入先攻追踪器 | **PASS** `1.000`<br>**10 步** (40.4s) | **FAIL** `0.000`<br>33 步 (超时) | **PASS** `0.875`<br>**22 步** (53s) | **FAIL** `0.000`<br>40 步 (超时) | 本地 **10 步** 0 报错完成；云端因误试 `map_*` + `combat.activate` 不存在多耗一倍步数（**22 步**）。 |

---

## 三、根因诊断与 M3 / M4 行动清单

### 1. CLI 轨（`arcanedesk-cli`）修复项（M3）
1. **补齐 `--json` 入参 Schema 与最小可用示例**：唯一提供完整 JSON 模板的 `arcane-cli-mtcompat-lobby` 一次满分通过，其余备团/跑团子命令因 `--help` 与 `SKILL.md` 无字段说明（且 `documentType` vs `type` 跨命令命名不统一），导致 `dsh` 每题耗费 80~160s 反查 `runtime-source.ts` 超时。
2. **修复 `packages/fvtt-cli` 中 `mt-play` 忽略 `--json-file` 的代码 Bug**：`passthroughHandler` 仅读取 `opts.json`，未读取 `--help` 声明的 `--json-file`。
3. **修正 Windows PowerShell 参数示例**：将裸 `--json @args.json` / `--include a,b,c` 改为跨 Shell 安全的 `--json-file` 或单引号包裹写法，避免 PowerShell `@` 展开符与逗号拆参报错。
4. **解除“Typed 缺口 + `page-eval` 禁令”死锁并补齐 `builder-source-attach`**：为 CLI 补齐车卡器资源挂载命令；对 Typed CLI 尚未覆盖的 `JournalEntry`、光源/迷雾、自定义 `Activities` 与 `Combat`，移除 `SKILL.md` 中一刀切禁止 `page-eval` 的教条限制，给出规范的 `page-eval` 补充范式。

### 2. Desktop Skill 精准修订项（M3，零新增边界）
1. **`arcane-builder-source-attach`**：补充本地标准 Foundry 世界创建玩家可见 `Item` Compendium Pack 的标准写法（将本地 Foundry 耗时从 203s / 43 步压回 ~45s）。
2. **`arcane-fvtt-ops`**：修复独立目录 `options.json` 端口冲突时优先改目标配置端口，校验进程 `--dataPath`，避免 `taskkill` 误停本机其他正在运行的世界实例。
3. **`arcane-fvtt-mods`**：向子进程注入默认 `ARCANE_MOD_INDEX_URL`；在用户明确授权一步到位时直接清理 `invalidLocal` 双层嵌套残骸目录；补充本地 `.zip` 世界包直接导入指引。
4. **`arcane-actor-update`**：敌方宿敌/Boss 即便用户口语称“角色卡”也默认使用 `type: "npc"`；当 `ArcaneSpark` 返回 `SPARK_NOT_CONFIGURED` 时直接回退内置图标，跳过 `api.github.com` 远程画库遍历。

### 3. 原生 `5e.tools` 搜索与双端导入（M4）
- `prep-existing-monster-search-import` 在本地有合集包（30.5s）与干净云端战役（295.5s）之间呈现近 **10 倍耗时差**，直接验证了原生 `monster_search` + `monster_import` 双端（Foundry + 奥法地图）编译导入工具的必要性。
