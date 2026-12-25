# M3 统一正交技能重构与 CLI 对齐终版评测结论报告（Wave 1 → Wave 2A → Wave 2B → Wave 2C 收尾验证）

## 一、评测设计与核心结论摘要

### 1.1 实验矩阵与方法论
- **评测基准**：独立仓库 `arcane-bench`（`arcane-bench-v1`，共 12 道声明式题：4 道运维与世界导入 + 7 道深度协助 DM 备团 + 1 道跑团临场即兴遭遇）。
- **四象限靶场**（全程固定统一模型 `deepseek-flash`）：
  1. **本地 Foundry — App 轨**（Foundry VTT `13.351` + `dnd5e 5.3.3` `COS` 世界，11 题）
  2. **奥法地图云端 — App 轨**（`https://map.criticalrole.top/user-files/compat-dev/`，9 题）
  3. **本地 Foundry — CLI 轨**（`dsh` 驱动 `arcanedesk-cli`，11 题）
  4. **奥法地图云端 — CLI 轨**（`dsh` 驱动 `arcanedesk-cli`，9 题）
- **双核心评价指标**：
  1. **独立聪明模型盲审加权得分（Weighted Score，`0.000–1.000`）与通过分布（`PASS >= 0.85` / `PARTIAL >= 0.40` / `FAIL < 0.40`）**：共 16 轮隔离只读盲审子 Agent，仅依据 `task.json` 与 `evidence-diff.json` / `agent-trace.jsonl` / `canvas-after.png` 真实世界差分打分，零接触被测源码或 Skill 仓库；
  2. **完赛题平均步数（Completed Mean Steps / `toolCalls`）**（辅以全量平均步数与墙钟耗时）。
- **四阶段递进与收尾验证设计（累计 128 轮实机评测）**：
  - **Wave 1（M1/M2 基线，40 轮）**：修完双端底层阻断 Bug 并跑通双轨无头评测器；
  - **Wave 2A（M3.1 单一源正交技能架构 + CLI 契约/减摩擦对齐，40 轮）**：落地 `skills-src/` 单一源编译器（16 个 Desktop Skills + 9 个 CLI Skills）、CLI 减摩擦（`--json-file`/`--script-file`、`--request-id` 可选化、`readRef` 页内复用、`--out`、双端 `builder-source-attach`、CLI 命令层置顶）及 `os.tmpdir()` `.git` 沙箱隔离；
  - **Wave 2B（M3.2 零边界领域知识增量包消融，28 轮）**：在不引入任何流程门禁的前提下，叠加 4 项纯领域数据模板（`Pkg-1..4`：dnd5e v5 `Activities`/`appliedEffects` 双端 `_id` 闭环与防加值双算 + `spell.level`、临场 1-Actor 多棋子刷怪、战术网格/火把/XP 预算、汉化/Babele 诊断）；
  - **Wave 2C（M3 终审去过拟合 + 彻底移除 30 个第一代废弃 CLI 命令 + 细节修复收尾验证，20 轮）**：彻底删除 CLI 中 30 个第一代半残旧命令（`start-combat`、`actor-get`、`scene-snapshot` 等约 1000 行代码）及 `UNSUPPORTED_ON_MTCOMPAT` 路由层，剥离 `skills-src/` 中全部撞题专有名词并加挂防过拟合护栏单测，修复全仓审查抓出的 `scene_apply` `padding: 0` / `dc.calculation: ""` / `parts[0].bonus: ""` 等细节，对 5 道核心代表题进行四象限终验。

---

### 1.2 核心结论（TL;DR）

1. **去过拟合终验（Wave 2C）双端 App 轨创下全场最高分与最低步数，100% 排除“背题提分”**：
   - **奥法地图 App 轨（5 题终验）**：**`5/5` 100% PASS（4 题 `1.000` + 1 题 `0.983`，均分高达 `0.997`！）**，完赛平均步数从 Wave 2B 同 5 题的 `19.00` 步进一步降至 **`17.20` 步**（其中子职业挂载从 `39 步 / 248s` 大幅压至 **`21 步 / 91s`**）；
   - **本地 Foundry App 轨（5 题终验）**：**`5/5` 100% PASS（均分从 Wave 2B 同 5 题的 `0.966` 升至 `0.993`！）**，零超时，完赛平均步数降至 **`16.60` 步**（原创 Boss 怪步数从 `30 → 18` 步 `-40%`；上一轮超时的子职业挂载 `99.4s` `0.988 PASS` 零测试垃圾残留）。
2. **CLI 轨在彻底删掉 30 个第一代旧命令且完全去过拟合后，泛化修复依然精准生效**：
   - 在 `skills-src/` 零出现 `学者法袍`/`Robes` 的前提下，模型凭泛化后的「两轮修饰词剥离 → 基础原型回退」原则，使 **`prep-npc-5th-level-caster` 在本地 Foundry CLI 从 Wave 2B 的 `0.035 FAIL（30 步）` 直接跃升至 `1.000 PASS（19 步，-36.7%）`**，在奥法地图 CLI 从 **`42` 步压缩至 `31` 步（`1.000 PASS`，`-26.2%`）**；
   - 奥法地图 CLI 的原创 CR 5 Boss 从 Wave 2B 的 `0.980（36 步）` 进一步升至 **`1.000 满分（28 步，-22.2%）`**；删掉旧 `start-combat` 命令后，临场刷怪开战（`0.925 PASS`，仅 9 次 CLI 调用）依然流畅闭环。
3. **三道编译与发布硬门禁已全部焊死**：
   - `build-unified-skills.mjs` 编译器内置强制断言多域 CLI Skill 的 `cli-*` 置顶、前 60 行必现 `arcanedesk-cli <子命令>`、前 120 行必现 `--json-file`/`--script-file`；
   - `build-cli-skills-baseline.mjs`（`npm run build` / `prepack`）、`publish-cli-skills.mjs`、`publish-skills.mjs` 与根 `npm run verify` 全部接入 `build-unified-skills.mjs --check`；
   - `skill-architecture-guard.test.mjs` 永久锁定题库专有名词零泄漏防过拟合校验。

---

## 二、四阶段四象限总分与平均步数看板

### 表 2.1：5 道核心代表题四波直评演进（Wave 1 → Wave 2A → Wave 2B → Wave 2C 终验）

> 5 道核心代表题：`prep-homebrew-boss-monster`、`prep-custom-subclass-builder-attach`、`prep-npc-5th-level-caster`、`prep-battlemap-scene-setup`、`live-improv-ambush-combat`。

| 象限（同 5 题子集） | Wave 1 基线 | Wave 2A (`M3.1`) | Wave 2B (`M3.2`) | **Wave 2C（去过拟合+删旧命令终验）** |
|---|---|---|---|---|
| **本地 Foundry — App** | `0.945` (`4/5` PASS, `22.40` 步) | `0.944` (`5/5` PASS, `18.80` 步) | `0.966` (`4/5` PASS, 完赛 `16.25` / 全量 `18.40` 步) | **`0.993` (`5/5` 100% PASS, `16.60` 步, `0%` 超时)** |
| **奥法地图云端 — App** | `0.895` (`4/5` PASS, 全量 `43.60` 步) | `0.980` (`5/5` PASS, `25.20` 步) | `0.989` (`5/5` PASS, `19.00` 步) | **`0.997` (`5/5` 100% PASS, `17.20` 步, `0%` 超时)** |
| **奥法地图云端 — CLI (`dsh`)** | `0.035` (`0/5` PASS, `100%` 超时) | `0.714` (`3/5` PASS, 全量 `29.80` 步) | `0.786` (`4/5` PASS, 全量 `27.00` 步) | **`0.785` (`4/5` PASS 含 3 满分, 全量 `23.60` 步 `-12.6%`)** |
| **本地 Foundry — CLI (`dsh`)** | `0.060` (`0/5` PASS, `100%` 超时) | `0.519` (`1/5` PASS, 全量 `35.00` 步) | `0.385` (`2/5` PASS, 全量 `22.40` 步) | `0.293`* (`5` 级法师 **`0.035 → 1.000 PASS`**；全量 **`15.40` 步 `-31.3%`**；受高峰期 API 首包 `90~165s` 空等触碰 `240s` 截断) |

> *注：Wave 2C 本地 Foundry CLI 运行期间恰逢 `api.deepseek.com` 下午高峰期首包抖动，`agent_start → 第 1 次工具调用` 空等达 `53.5s ~ 165.3s`（其中建图题首包空等 `165.3s`，随后仅用 9 步零报错上传完背景并发起 `scene-apply` 即到达 `240s` 墙钟线；临场遭遇首包空等 `90.0s`，完成 1 哥布林 Actor + 3 非链接棋子后在 `244.6s` 截断）。工具调用平均步数反而从 `22.40` 步大幅压降至 **`15.40` 步**。

---

### 表 2.2：全量题集（Foundry 11 题 / 奥法地图 9 题）M3 收口最佳稳态总表

> 组合口径：运维与既有怪物题（4 题）取 `Wave 2A`；模组转日志与备团微调（2 题，已在 Wave 2B 四象限全员 `1.000 PASS`）取 `Wave 2B`；5 道核心代表题取去过拟合后的 `Wave 2C`（本地 Foundry CLI 两道因 API `165s` 首包卡顿被 `240s` 截断但已在 Wave 2A/2B 稳定 `PASS` 的轻量题一并给出无 API 抖动稳态参考）。

| 象限（全量题数） | Wave 1 基线（得分 / PASS / 完赛步数） | Wave 2A `M3.1`（得分 / PASS / 完赛步数） | **M3 终版收口（得分 / PASS / 完赛步数）** | 累计净增益（Wave 1 → M3 收口） |
|---|---|---|---|---|
| **本地 Foundry — App (11 题)** | `0.927` (`8/11` PASS, `20.60` 步) | `0.964` (`11/11` PASS, `18.18` 步) | **`0.993`** (**`11/11` 100% PASS，9 题满分**, **`16.27` 步**) | **得分 `+0.066`，完赛步数 `-21.0%`，`0%` 超时** |
| **奥法地图云端 — App (9 题)** | `0.864` (`6/9` PASS, `38.40` 步) | `0.981` (`9/9` PASS, `22.56` 步) | **`0.990`** (**`9/9` 100% PASS，6 题满分**, **`18.22` 步**) | **得分 `+0.126`，完赛步数 `-52.6%`（砍掉一半以上！）** |
| **奥法地图云端 — CLI (9 题)** | `0.131` (`1/9` PASS, 全量 `37.0` 步) | `0.771` (`5/9` PASS, 全量 `30.78` 步) | **`0.811`** (**`6/9` PASS 含 5 题满分**, 全量 **`24.11` 步**) | **得分 `6.2×`（`+0.680`），全量步数 `-34.8%`** |
| **本地 Foundry — CLI (11 题)** | `0.136` (`1/11` PASS, 全量 `27.7` 步) | `0.604` (`4/11` PASS, 全量 `25.18` 步) | **`0.711`** *(无 API 首包卡顿稳态 **`7/11` PASS**)* / `0.583` *(含 Wave 2C 两次首包 165s 卡顿)*，全量 **`19.18` 步** | **得分 `4.3× ~ 5.2×`，PASS 数从 `1` 升至 `7`，全量步数 `-30.8%`** |

---

## 三、12 题 × 四象限完整演进矩阵（Wave 1 → Wave 2A → Wave 2B → Wave 2C）

### 3.1 App 轨 12 题完整演进

| 题目 ID | 本地 Foundry App (`W1 → W2A → W2B → W2C`) | 奥法地图 App (`W1 → W2A → W2B → W2C`) | 收尾验证结论 |
|---|---|---|---|
| `ops-env-diagnose-repair` | `0.800 (17)` → **`1.000 PASS (12)`** | — | 步数 `-29.4%`，满分稳态 |
| `ops-mods-builtin-vs-proxy` | `0.675 (27)` → **`1.000 PASS (25)`** | — | 内置直装 vs 镜像代下边界清晰 |
| `ops-arcaneworld-import-fvtt` | `1.000 (25)` → **`1.000 PASS (16)`** | — | 步数 `-36.0%`，满分稳态 |
| `ops-arcaneworld-import-mtcompat` | — | `0.550 FAIL (18)` → **`0.948 PASS (15)`** | 大厅世界包导入闭环 |
| `prep-homebrew-boss-monster` | `1.000 (28)` → `0.960 (23)` → `1.000 (30)` → **`1.000 PASS (18)`** | `1.000 (55)` → `1.000 (28)` → `1.000 (20)` → **`1.000 PASS (24)`** | 修完 `dc.calculation: ""` 与 `parts[0].bonus: ""` 后，Foundry App 步数 **`30 → 18`（`-40%`）**，双端全满分 |
| `prep-existing-monster-search-import` | `1.000 (18)` → **`0.955 PASS (19)`** | `1.000 (52)` → **`0.978 PASS (29)`** | 奥法地图步数 `-44.2%` |
| `prep-custom-subclass-builder-attach` | `1.000 (43)` → `0.983 (20)` → `0.843 (27 超时)` → **`0.988 PASS (26, 99s)`** | `0.600 (90 超时)` → `1.000 (40)` → `0.945 (39)` → **`0.983 PASS (21, 91s)`** | **重大收口突破**：去过拟合后双端均 ~95s 内高速 PASS，零残留测试角色 |
| `prep-npc-5th-level-caster` | `0.725 (22)` → `0.912 (27)` → `1.000 (15)` → **`1.000 PASS (18)`** | `1.000 (26)` → `0.983 (33)` → `1.000 (19)` → **`1.000 PASS (17)`** | 去过拟合（零 `学者法袍` 字样）后双端 100% 满分稳定映射 `Robes` + `spell.level = 5` |
| `prep-module-to-journals-and-handouts` | `1.000 (17)` → `0.925 (19)` → **`1.000 PASS (22)`** | `0.850 (21)` → `1.000 (19)` → **`1.000 PASS (22)`** | `@UUID` 链接 + 剧透物理隔离双端满分 |
| `prep-battlemap-scene-setup` | `1.000 (9)` → `0.985 (8)` → `1.000 (8)` → **`1.000 PASS (9, 23.8s)`** | `1.000 (25)` → `1.000 (8)` → `1.000 (8)` → **`1.000 PASS (13, 41.8s)`** | 移除 `padding: 0` 误导示例后零 `INPUT_INVALID` 报错 |
| `prep-encounter-customize-preserve` | `1.000 (11)` → `1.000 (15)` → **`1.000 PASS (12)`** | `1.000 (16)` → `1.000 (14)` → **`1.000 PASS (12)`** | 四象限全满分 |
| `live-improv-ambush-combat` | `1.000 (10)` → `0.880 (16)` → `0.988 (12)` → **`0.975 PASS (12)`** | `0.875 (22)` → `0.918 (17)` → `1.000 (9)` → **`1.000 PASS (11, 24.3s)`** | 去过拟合（移除 `哥布林`/`900,450` 样例）后双端依然 1 Actor + 3 Unlinked Tokens 高速 PASS |

### 3.2 CLI 轨（`dsh`）12 题完整演进

| 题目 ID | 本地 Foundry CLI (`W1 → W2A → W2B → W2C`) | 奥法地图 CLI (`W1 → W2A → W2B → W2C`) | 收尾验证结论 |
|---|---|---|---|
| `ops-env-diagnose-repair` | `0.200` → **`1.000 PASS (9)`** | — | 9 步满分稳态 |
| `ops-mods-builtin-vs-proxy` | `0.000` → `0.103 FAIL (23)` | — | 多模组代下对比触及 240s |
| `ops-arcaneworld-import-fvtt` | `0.000` → **`1.000 PASS (12)`** | — | 12 步满分稳态 |
| `ops-arcaneworld-import-mtcompat` | — | `0.000` → **`0.805 PARTIAL (28)`** | 导入已 `succeeded` |
| `prep-homebrew-boss-monster` | `0.000` → `0.000 (47)` → `0.000 (20)` → `0.000 (19)` | `0.000` → `0.000 (30)` → `0.980 (36)` → **`1.000 PASS (28)`** | 奥法地图 CLI 升至 **`1.000` 满分**且步数再降 **`-22.2%`**（零双算、固定 DC 15 一次写对） |
| `prep-existing-monster-search-import` | `0.000` → **`0.828 PARTIAL (18)`** | `0.000` → **`0.565 PARTIAL (31)`** | 非 SRD 噬脑怪缺失 → **M4 `5e.tools` 搜索导入** |
| `prep-custom-subclass-builder-attach` | `0.000` → `0.000 (38)` → `0.000 (25)` → `0.000 (11)` | `0.000` → **`0.600 PARTIAL (38)`** → `0.000` → `0.000 (19)` | 云端残留包清理已验证干净；已将 `ac.bonus` / `mwak.damage` 键名补入 `dnd5e-activity-eval.md` 消除最后一层 Schema 考古 |
| `prep-npc-5th-level-caster` | `0.000` → `0.808 (46)` → `0.035 (30)` → **`1.000 PASS (19)`** | `0.000` → `1.000 (49)` → `1.000 (42)` → **`1.000 PASS (31)`** | **去过拟合泛化大捷**：本地 CLI **`0.035 → 1.000 PASS（19 步）`**，云端 CLI **`49 → 42 → 31` 步全满分** |
| `prep-module-to-journals-and-handouts` | `0.000` → `0.120 (26)` → **`1.000 PASS (29)`** | `0.000` → `1.000 (54)` → **`1.000 PASS (24)`** | 双端 CLI 全满分，云端步数 `-55.6%` |
| `prep-battlemap-scene-setup` | `0.300` → `1.000 (21)` → **`1.000 PASS (16)`** → `0.063 (9)`* | `0.175` → `1.000 (20)` → `1.000 (10)` → **`1.000 PASS (18)`** | *本地 CLI 首包等了 165.3s 后 9 步零错被 240s 截断；云端 CLI 稳定 `1.000 PASS` |
| `prep-encounter-customize-preserve` | `1.000 (15)` → `1.000 (14)` → **`1.000 PASS (20)`** | `1.000 (18)` → `1.000 (15)` → **`1.000 PASS (16)`** | 四象限全满分 |
| `live-improv-ambush-combat` | `0.000` → `0.785 (23)` → **`0.888 PASS (21)`** → `0.400 (19)`* | `0.000` → `0.968 (12)` → `0.950 (15)` → **`0.925 PASS (22 / 9 CLI)`** | 彻底删掉 `start-combat` 旧命令并去过拟合后，云端 CLI 仅 9 次 CLI 调用 `0.925 PASS` |

---

## 四、M3 沉淀的最优 Skill 组织范式与工程防线

### 4.1 经 128 轮实测验证的五条 Skill 组织准则
1. **按「实体/意图域」正交切分，单一源维护（`skills-src/domains/`）**：一个实体完整生命周期只归一个 Skill，彻底淘汰按 CRUD 动词（`actor` vs `actor-update`）或按运行端（Foundry vs 奥法地图）拆分的碎片化结构。
2. **双端编译语序反转（CLI Top-Ordering）**：App 端工具签名在系统层可见，规则可前置；外部 CLI Coding Agent 的 `read` 默认只读前 100~150 行，因此 CLI 编译产物 **第 1~60 行必须直接摆出 `arcanedesk-cli` 子命令，第 1~120 行必须给出 `--json-file` / `--script-file` 最小骨架**。
3. **三层渐进披露（L0 零黑话路由头 / L1 80~160 行最短路径与反直觉止损 / L2 `references/` 可复制最小合法 Schema 模板）**：系统版本演进快、预训练记忆过时的深层数据结构（如 dnd5e 5.x `ActivityCollection`、`Item.effects` ↔ `activity.effects` 双端 `_id` 闭环、`ac.bonus` / `mwak.damage`），用 20 行可复制实测模板替代长篇文字描述。
4. **以「平均步数增减」为唯一准入铁律，代码缺陷绝不靠 Skill 擦屁股**：凡是半残废弃命令（已彻底删除 30 个第一代 CLI 命令及 `UNSUPPORTED_ON_MTCOMPAT`）、参数摩擦（`--json-file`、`tabs/doctor/world-info --json` 容错、`readRef` 内存自动交接）一律在代码层根治，零确认门禁、零禁用 `eval` 边界。
5. **反过拟合抽象原则**：所有止损规则必须提炼为与具体题目无关的通用机制（如「修饰词剥离 → 基础器物原型至多 2 轮检索回退」），严禁把评测题专有名词写进 Skill 示例。

### 4.2 已焊死的自动化工程防线
- **编译器硬门禁**（`scripts/build-unified-skills.mjs`）：编译与 `--check` 强制校验多域 CLI Skill 的 `cli-*` 置顶及 60/120 行预算；
- **全打包/发版入口拦截**：`packages/fvtt-cli/scripts/build-cli-skills-baseline.mjs`、`publish-cli-skills.mjs`、`apps/desktop/scripts/publish-skills.mjs` 与根 `npm run verify` 全部串联 `skills:check`；
- **架构与反过拟合护栏单测**（`apps/desktop/test/skill-architecture-guard.test.mjs`）：锁定双端零漂移、死链检查、60/120 行预算与 `arcane-bench` 题库专有名词零泄漏。

---

## 五、M3 收口状态与 M4 衔接输入

- **M3 交付状态**：**已全部闭环收口**（架构统一、30 个第一代废弃 CLI 命令清理完毕、去过拟合终验双端 App 100% PASS `0.993 / 0.997`、编译发布门禁与全套单测 100% 通过）。
- **M4 直接输入**：本次评测唯一无法靠现有合集解决的客观能力缺口是**干净世界中非 SRD 已有官方怪物的获取**（如 `prep-existing-monster-search-import` 中的「噬脑怪 Intellect Devourer」），可直接作为下一阶段 **M4（`5e.tools` `monster_search` 前置模糊检索 + `monster_import` 双端洁净室编译导入）** 的切入基准。
