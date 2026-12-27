---
name: arcane-cli-actor
description: "用 arcanedesk-cli 在标准 Foundry 游戏页（/game，profile=foundry）或奥法地图受信 play.html（profile=mtcompat）上做内容发现与人物操作：content-search、compendium-browse、advancement-plan、content-5e-fetch（--action search --kind monster）、monster-import、actor-create/read/edit/grant-items/advance、image-apply，browse→plan→advance 车卡链、spellBudget/fullList/autoGrantedSpells/subclassUuid、NPC 与 PC 路由、equipped: true 与头像快速回退。当用户要“找规则内容/物品/法术”“导入官方/非 SRD 怪物”“建角色卡”“给角色升级/加物品/改角色卡”“换头像”时使用。先读 arcane-cli-shared。"
requires-cli: ">=0.3.1"
---

## CLI 命令与 JSON 契约（arcane-cli-actor）

所有写命令在 PowerShell 下用 `--json-file`（或 `--script-file`），加 `--yes` 直接执行用户已明确的请求；刚 `actor-read` 后可直接省略 `--read-state`/`--read-ref`（自动复用页内最近一次读取）。`--include "items,prototypeToken"` 等逗号列表在 PowerShell 中加引号。**页面已就绪时直接跑下方业务命令，无需前置 `doctor`/`wait-ready`（仅连接报错时排障使用）。**

### 内容发现与官方怪物导入

```bash
arcanedesk-cli content-search --json-file search.json [--out result.json] [--target-url <page-url>]
arcanedesk-cli compendium-browse --json-file browse.json [--out result.json] [--target-url <page-url>]
arcanedesk-cli advancement-plan --json-file plan-input.json [--out plan.json] [--target-url <page-url>]
arcanedesk-cli content-5e-fetch --action search --kind monster --query "<中英文怪物名>" [--source <书目>] [--limit 10]
arcanedesk-cli monster-import --json-file monster.json --yes [--out receipt.json] [--target-url <page-url>]
```

`monster.json`（官方/非 SRD 怪物导入：先 `content-5e-fetch --action search --kind monster`（或 `--json-file`）查本地双语索引拿 `id`/`name`/`source`，再 `monster-import` 确定性建 dnd5e 5.x Actor + `Activities` + `actorLink: false`，双端通用；仅原创/未收录时才手搓空白 NPC）：

```json
{ "name": "眼魔", "source": "MM", "targetFolder": "怪物库", "overrides": { "name": "深渊眼魔" } }
```

`search.json`（`content-search` 兜底身份解析；`scope: "world" | "compendium" | "all"`，找合集怪物推荐显式 `"scope": "compendium"`，`"all"` 会自动合并世界+合集结果）：

```json
{ "query": "食人魔", "documentType": "Actor", "scope": "compendium", "limit": 10 }
```

`browse.json`（发现主工具；`scope` 默认 `"compendium"`，也可显式写出）：目录型 `type: "class" | "subclass" | "race"`；法术/物品 `type: "spell" | "item"` + `names[]` / `query` / `classUuid` / `maxLevel` / `itemType`；`uuids[]` 仅语义选择与异常对账：

```json
{ "scope": "compendium", "type": "class" }
{ "scope": "compendium", "type": "spell", "classUuid": "Compendium.dnd5e.classes.Item.xxx", "names": ["火球术", "法师护甲"] }
{ "scope": "compendium", "type": "item", "names": ["长剑", "皮甲"] }
```

- **修饰词剥离与基础原型回退（至多 2 轮检索）**：官方/SRD 合集只收录通用基础器物（通用护甲、衣物、基础武器、工具套组），不收录带剧情身份或材质前缀的定制称谓（如“皇家卫队披风”“学徒木杖”）。复合名称首轮未命中时，**只再查 1 次剥离修饰词后的核心器物原型词**，命中基础原型后授予并按需改名（或直接创建自定义 Item），不要围绕同义词做 3 轮以上穷举搜索。

`plan-input.json`（`advancement-plan`；`rules` 不传；`raceUuid` 必传）：

```json
{ "actorUuid": "Actor.abc", "classUuid": "Compendium.dnd5e.classes.Item.xxx", "raceUuid": "Compendium.dnd5e.races.Item.xxx", "characterLevel": 5 }
```

### 读角色：`readRef` 零文件交接

```bash
arcanedesk-cli actor-read --actor-uuid <uuid> --include "items,prototypeToken" [--state-out state.json] [--target-url <page-url>]
```

- stdout 返回 `readRef`（页面内存缓存）；随后写命令传 `--read-ref <ref>` 或**省略**（自动复用该页最近一次匹配读取）。完整 `readState` 只在需要落盘时用 `--state-out`，不要 `cat`。
- `--include` 可选 `items`、`resources`、`prototypeToken`、`sceneTokens`；分页 `--limit`/`--cursor`。

### 写角色（NPC 与 PC 路由见 core）

```bash
arcanedesk-cli actor-create --json-file actor.json --yes [--out receipt.json] [--target-url <page-url>]
arcanedesk-cli actor-edit --actor-uuid <uuid> --json-file changes.json --yes [--out receipt.json] [--target-url <page-url>]
arcanedesk-cli actor-grant-items --actor-uuid <uuid> --json-file items.json --yes [--out receipt.json] [--target-url <page-url>]
arcanedesk-cli actor-advance --actor-uuid <uuid> --json-file advance.json --yes [--out receipt.json] [--target-url <page-url>]
```

- `--request-id` 自动生成；需要跨调用对账时显式传 `/^[A-Za-z0-9._-]{8,128}$/`。
- 写命令在读后自动带 `--read-ref`（或省略），不需要手工 `--read-state`。

`actor.json`（建空白 NPC / 空白 PC / 从合集复制；**注意 `actor-create` 的 `dnd5e` 只收 `abilities` 六维基础值**——NPC 的 `hp`/`ac` 随后用 `actor-read` + `actor-edit` 写入，移动速度/施法属性/法术位/技能熟练等深层字段用一次 `page-eval` `actor.update({...})` 写入）：

```json
{ "name": "教堂守卫", "source": { "kind": "blank", "actorType": "npc" },
  "dnd5e": { "abilities": { "str": 14, "dex": 12, "con": 13, "int": 10, "wis": 11, "cha": 8 } } }
```

```json
{ "name": "艾拉", "source": { "kind": "blank", "actorType": "character" },
  "dnd5e": { "abilities": { "str": 15, "dex": 14, "con": 13, "int": 12, "wis": 10, "cha": 8 } } }
```

```json
{ "name": "食人魔", "source": { "kind": "compendium", "packId": "dnd5e.monsters", "entryId": "<entryId>" } }
```

`changes.json`（`actor-edit`；字段变更包在 `changes` 下；`image.sourcePath` 带 `syncPlacedTokens`）：

```json
{ "changes": { "name": "新名字",
  "dnd5e": { "hp": { "value": 45, "max": 45 }, "ac": { "flat": 15 } },
  "prototypeToken": { "name": "新名字" },
  "image": { "sourcePath": "assets/portrait.png", "syncPlacedTokens": true } } }
```

`items.json`（`actor-grant-items`；同来源去重）：

```json
{ "items": [ { "uuid": "Compendium.dnd5e.items.Item.xxx", "quantity": 1 } ] }
```

`advance.json`（`actor-advance`；从 `advancement-plan` 的 `actorAdvanceArgs` 起，填 `choices.bySlot`）：

```json
{ "...actorAdvanceArgsFromPlan": true,
  "choices": { "bySlot": { "<slotKey>": { "choose": "<candidateId>" } } },
  "additionalItems": [ { "uuid": "Compendium.dnd5e.spells.Item.xxx" } ],
  "fullSpellList": true }
```

> 实际操作时把 `actorAdvanceArgs` 展开原样放入，不要真的写 `"...actorAdvanceArgsFromPlan": true`。

### NPC 物品装备（`equipped: true`）：`page-eval --script-file`

`actor-grant-items` 只授予；NPC 的武器/护甲要 `system.equipped: true` 才能计入 AC / 显示已装备。用脚本一次授予并置 equipped：

```js
// equip-npc-items.js — page-eval 异步函数体（顶层 await 可用，return 结果）
const actor = await fromUuid("Actor.<npcId>");
const uuids = ["Compendium.dnd5e.items.Item.xxx"];
const created = [];
for (const uuid of uuids) {
  const doc = await fromUuid(uuid);
  if (!doc) continue;
  const [item] = await actor.createEmbeddedDocuments("Item", [doc.toObject()]);
  created.push(item);
}
const equip = created.filter(i => ["weapon", "equipment"].includes(i.type)).map(i => ({ _id: i.id, "system.equipped": true }));
if (equip.length) await actor.updateEmbeddedDocuments("Item", equip);
return { actorUuid: actor.uuid, created: created.map(i => ({ id: i.id, name: i.name, type: i.type })), equipped: equip.length };
```

```bash
arcanedesk-cli page-eval --script-file equip-npc-items.js --yes [--target-url <page-url>] --out equip-result.json
```

### 头像/Token 图：`image-apply`（`--allow-root`）

```bash
arcanedesk-cli image-apply --json-file image.json --yes [--allow-root <dir>] [--out receipt.json] [--target-url <page-url>]
```

```json
{ "sourcePath": "assets/church-guard.webp", "targetUuid": "Actor.<id>", "syncPlacedTokens": true }
```

- `sourcePath` 必须在 cwd 或 `--allow-root` 内（越界 `FILE_OUTSIDE_FENCE`）；也可用 `dataPath`（已上传 Data 路径）不重复上传。
- **快速回退**：用户未提供本地图片时，直接复用相近 SRD 怪物/物品自带图标或写 `dataPath: "icons/svg/mystery-man.svg"` 等 Foundry 内置图标；**不要**在 `/modules/arcane-assets/index.json` 做多轮画库检索，也**不要**用 shell/curl 去 GitHub 找 `arcane-assets`。

### 车卡链（browse → plan → advance）

1. `compendium-browse` `{ "type": "class" }` → 选行拿 `classUuid`；`{ "type": "race" }` → `raceUuid`。
2. `advancement-plan`（`actorUuid`、`classUuid`、`raceUuid`、`characterLevel`）→ 拿 `steps`/`choices[]`/`spellBudget`/`autoGrantedSpells`/`actorAdvanceArgs`。
   - 子职业：先不带 `subclassUuid` 拿候选池，定下后带 `subclassUuid` 重调一次。
   - `fullList` 职业：`actor-advance` 传 `"fullSpellList": true`；`autoGrantedSpells` 里的 uuid 不要重复选。
3. `actor-read` → `actor-advance`（`choices.bySlot` 按 plan 的 `key` 填）。HP、法术位、资源由 dnd5e 计算。
4. 写回执 `completed` 即当前运行时对账；要证明持久化时用 `navigate --url <同一 play URL> --yes`（mtcompat）或新文档再 `actor-read`。

### 错误速查

| code | 处置 |
|---|---|
| `LOGIN_REQUIRED` | 让用户自行登录后重跑 `doctor`/`wait-ready` |
| `CAPABILITY_UNAVAILABLE` | 更新前端或 CLI；核对 `setup`/`doctor` |
| `READ_REF_INVALID` / `READ_REF_STALE` | 重新 `actor-read` 生成新 `readRef`，不改旧文件 |
| `WORLD_CHANGED` | 重新读取；不跨世界复用 |
| `REVISION_MISMATCH` | 重读目标，展示新状态后决定 |
| `JOB_INDETERMINATE` | 先 `actor-read` 对账，不自动重放，`retry:false` |
| `FILE_OUTSIDE_FENCE` | 源文件不在 cwd/`--allow-root`；移动或补 `--allow-root` |
| `OUTPUT_TOO_LARGE` | 加 `--out` 重跑 |
| `ACTION_FORBIDDEN` | 非 GM 写操作；换 GM 或只读 |
| `INPUT_INVALID` | 修正 uuid、JSON、`--yes` 或 requestId |

---

# 人物（Actor）与内容发现

本 skill 合并了内容发现（职业/子职/种族/法术/装备候选与来源 UUID）与人物写入（建档、编辑、升级、授予、图片）。一个任务内不需要在多个 skill 之间跳转。

## 页面与工具准入

- 先用 `world_status` 确认当前是 ready 游戏页：Foundry 的 `/game` 且当前用户是 GM，或 mtcompat 的 `play.html` 且 world/user/runtime 已就绪。`profile` 与 `activatedTools` 只表示产品档位和工具面，不能代替这个判断；`lobby.html` 与 `/auth/**` 不做任何 Actor 读写。
- 全程优先本 skill 的结构化工具。确需裸 JS 的自定义步骤：Foundry 用 `browser_evaluate`；mtcompat 的 ready `play.html` 先用 `map_api_search({ prefix: "game.actors" })` 读取声明面，再用 `map_page_eval` 并读取 `touched/missing` 注记，不把 `map_page_eval` 用于大厅或登录页。
- `foundry_screenshot` 只在页面已经 detected 后做视觉核对，不在大厅或登录页调用。

## 先判定操作范围

| 用户意图 | 默认动作 |
|---|---|
| 新建或复制 NPC/PC | 完成建档；未提供图片且未明确要求保留来源图时，走「人物头像与 Token 图像同步」 |
| 改名、加法术、升级、改属性等普通修改 | 只改请求涉及的字段，保持 `img`、原型和存量 Token 图像不变（见「保持 `img`、原型和存量 Token 图像不变」） |
| 新增、替换或修复人物图像 | 使用用户提供的图片；未提供时走「人物头像与 Token 图像同步」 |
| 没区分头像和 Token 图 | 使用同一张图，同步头像、原型和存量 Token |
| 明确只改某一个图像字段 | 只改该字段，不用默认同步覆盖其它图像 |

## NPC 与 PC 路由（关键）

先根据用户意图选择 Actor 类型，**不要因为卡面复杂就把敌怪建错**：

- **`type: "npc"`**：敌人、反派、首领、宿敌、守卫、怪物、随从、故事 NPC —— **即使 DM 口语说“宿敌/反派…的角色卡”或“给他建个角色卡”，也一律用 NPC**。NPC 直接写属性值、HP/AC、`system.spells.spell1..9` 法术位与 `attributes.spellcasting`，授予法术/装备 Item，并对穿戴的武器/护甲调用 `actor.updateEmbeddedDocuments("Item", ...)` 置 `system.equipped: true`（见下）。不跑玩家升级流。
- **`type: "character"`**：玩家角色（PC）、“我的 5 级法师”、明确要求建玩家角色/升级卡，或用户**明确**要求给某只怪物/敌怪 **追加玩家职业等级**（如“兽人法师 5 级”）。走 `foundry_advancement_plan` → `foundry_actor_advance`；导入职业、种族、背景和子职的原生 Item，让 dnd5e 准备等级、HP、AC、技能、法术位和资源，然后 read-back 实际结果。

添加职业能力不会改变 Actor 类型；类型由用户意图决定。Character 路径中，模型只负责选择来源、等级和明确选项。不要自己计算 HP、AC、技能映射、法术位或资源；让 dnd5e 计算并通过一次 read-back 验证。

### NPC 建档要点

- 优先导入完整 stat block（`source.kind: "compendium"`）再打补丁；没有合适底版时建空白 NPC，显式写 `dnd5e.abilities`（六属性 1..20）、HP/AC（和速度，若 spec 有要求）。
- NPC 技能默认映射与基础 AC 由 dnd5e 初始化；HP 与移动速度可能默认为 0。用户/spec 有要求时显式写入并回读 `system.attributes.hp` 与 `system.attributes.movement.walk`。
- 施法 NPC：在同一次更新里写齐 `system.attributes.spellcasting`（如 `"int"`）、**`system.attributes.spell.level: <施法者等级>`**（如 5 级施法者填 `5`，保证戏法升档计算正确，不留默认 `0`！）、匹配等级的 `system.details.cr`、以及 `system.spells.spell1..9.{value,max,override}`；把法术作为嵌入 Item 授予（见「给人物添加法术 / 职业能力」），`system.prepared` 保持合集默认值。
- 穿戴的武器/护甲用 `actor.updateEmbeddedDocuments("Item", [...])` 置 `system.equipped: true`，否则 NPC 卡不显示已装备/不加 AC。把授予与置 equipped 合并到同一批原生写入即可。
- **复合装备称谓的修饰词剥离回退（至多 2 轮检索）**：官方/SRD 合集只收录通用基础器物（通用护甲、衣物、基础武器、工具套组），不收录带剧情身份或材质前缀的定制称谓（如“皇家卫队披风”“学徒木杖”）。首轮精确检索未命中时，**只再查 1 次剥离前缀修饰词后的核心器物原型词**，命中基础原型后授予并按需改名（或直接创建自定义 Item），不要围绕同义词做 3 轮以上穷举检索。
- 故事/模组 NPC：与 DM 日志互链时，同步往 `system.details.biography.value` 写入简明 HTML 身份、外观与动机摘要（不留空传记栏）。
- 自建或补全非 SRD 怪物的攻击/豁免/反应等 `system.activities` 结构见 `arcane-item-update/references/dnd5e-activity-eval.md`（一次 `createEmbeddedDocuments("Item", [...])` 成型，不要花十几步 `browser_evaluate`/`page-eval` 翻合集怪物逆向）。
- `SetField`（`traits.dr/di/ci/languages.value` 写数组、读 `Array.from`）、`ac.calc: "flat"`、`skills.<key>.ability` 等见 [references/dnd5e-data-pitfalls.md](references/dnd5e-data-pitfalls.md)。

### 官方/非 SRD 怪物导入（`content_5e_fetch` → `monster_import`）

当 DM 点名已有的官方 D&D 5e 怪物（尤其是世界 `dnd5e.monsters` 合集里没有的非 SRD 怪物，如“眼魔 / Beholder”、“枭熊 / Owlbear”变体等）时，**先检索导入，不要手搓**：

1. **查索引**：调用 `content_5e_fetch({ action: "search", kind: "monster", query, source?, limit? })`（本地双语索引秒级命中，中英文名均可），从结果中确认 `id` / `name` 与 `source`（如 `MM`、`MPMM`）。
2. **一键导入**：调用 `monster_import({ id | name, source?, targetFolder?, overrides? })`：
   - 工具自动拉取数据（支持中文优先、英文自动回退），在 Foundry 与 mtcompat 双端确定性构建 dnd5e 5.x 原生 `Actor` + 完整 `system.activities` 动作项，并默认 `prototypeToken.actorLink: false`（不链接原型，适合多次拖放遭遇）。
   - 需要微调名字、HP、AC 或归类文件夹时，直接通过 `targetFolder` 与 `overrides` 传入，无需二次裸 JS 重建。
3. **何时才手搓**：仅当怪物为**原创/自制（homebrew）**，或 `content_5e_fetch`（`action: "search", kind: "monster"`）确认官方源未收录时，才新建空白 NPC 并按 `arcane-item-update/references/dnd5e-activity-eval.md` 手工构建。

## 最小建档示例

空白 NPC：

```js
foundry_actor_create({
  source: { kind: "blank", actorType: "npc" },
  name: "教堂守卫",
})
```

从合集复制完整 NPC（packId/entryId 必须来自实际 browse 结果）：

```js
foundry_actor_create({
  source: { kind: "compendium", packId: "<合集包id>", entryId: "<条目id>" },
  name: "腐朽牧师",
})
```

空白 PC 与基础属性（标准数组；后续种族/ASI 由 advance 加法处理）：

```js
foundry_actor_create({
  source: { kind: "blank", actorType: "character" },
  name: "艾拉",
  dnd5e: { abilities: { str: 15, dex: 14, con: 13, int: 12, wis: 10, cha: 8 } },
})
```

这些只是建档，不是完整车卡。PC 继续「车卡发现流程」→ `foundry_advancement_plan` → `foundry_actor_advance`；NPC 优先使用完整 stat block，只有用户明确要求给怪物追加玩家职业等级才走 plan/advance（新增等级用怪物体型骰的固定均值，medium 是 d8→5，没有玩家角色的首级满骰，也不会在收尾自动满血——HP 终值以 advance 回执为准）。图片统一交给 `foundry_image`，不在 create 里传本机路径或 Base64。

## 分工（写死，不要互换）

- `foundry_compendium_browse`：回答"满足条件的候选有哪些"。发现阶段的主工具。
- `foundry_advancement_plan`：回答"这个 actor 拿这个职业到 N 级，native 自动给什么、我必须填什么"。是 `foundry_actor_advance` 的唯一计划来源。
- `foundry_content_search`：身份解析兜底——"我知道它叫什么，给我确切 UUID"。仅三个合法用途：找世界内预制 actor、找 compendium 怪物（复制源）、browse 查无此物时的兜底。禁止用它做条件枚举（那是 browse），禁止用它发现职业/种族/子职业（那是 browse 目录类型）。

## 车卡发现流程：三次拿全

1. `foundry_compendium_browse`（`type:"class"`）：全部职业目录，按 `rules+identifier` 去重、arcane 模块包优先；2014/2024 双版本各自成行，按用户指定的规则版本选行拿 `classUuid`。
2. `foundry_compendium_browse`（`type:"race"`）：同理选种族行拿 `raceUuid`。
3. `foundry_advancement_plan`（传 `actorUuid`、`classUuid`、`raceUuid`、目标 `characterLevel`）：完整升级计划 + 子职业候选池 + `spellBudget`；`raceUuid` 必须传——种族侧的选择（语言、技能、工具熟练等）才进 `choiceRequirements`。

`rules` 参数一律不传：目录自然呈现双版本供选行，plan 的规则版本由 `classUuid` 锚定自动推导。

### browse 过滤与 uuids 模式

- 法术/物品发现的首选形态是 `names` 批量解析：把记得的名单一次传给 `foundry_compendium_browse`（`type:"spell"/"item"`，≤50 个），每个名字独立按单一语言名称或 identifier 子串匹配——一条名字只用一种语言，中英不要组合进同一个字符串；identifier 匹配忽略标点（`Explorer's Pack` 能命中 identifier `explorers-pack`）。`names` 模式不要加 `itemType`：它把候选收窄到单一原生类别，equipment 不含武器，会漏掉长剑这类条目。逐名返回 `status`：`unique` 直接取 uuid；`ambiguous` 多为 2014/2024 双版本重名，加 `rules` 收窄即可；`miss` 才换拼写重试，或转 `query` 分页浏览（`page`/`pageSize`，`maxLevel` 限环位、戏法传 0，`itemType` 过滤物品类别）。法术传同一 `classUuid` 时候选带 `eligibility`：`legal` 在该职业法术列表上；`auto-grant` 由职业/子职自动授予，不要再手工授予；`name-match` 仅名称命中，授予前自行核实。
- uuids 模式（传 `uuids`，≤20 个）：返回完整文档（summary + document）。仅两个用途：语义选择（用户要"控场法术"这类理解题）与异常对账（授予不符预期时排查）。发现流程不得使用。

查询失败时修正参数或报告未解析来源，禁止凭名称或记忆猜测 UUID。

## advancement_plan 契约

- `automaticSteps` 由 `foundry_actor_advance` 自动完成，不手工重复添加。
- `choiceRequirements` 是唯一的填写清单：每条带 `key`、`valueFormat`、`count`/`cap` 和候选池；写入时把 `key` 原样抄进 advance 的 `choices.bySlot`（`choicesTemplate` 给每个 key 一个骨架：trait/池槽是 `[]`，ASI 槽是 `{ abilityScore: {} }`），只填这些要求，从池里选，不凭记忆。`valueFormat:"trait-key"` 的池（技能/工具/语言，含种族侧）已展开为具体 key（如 `languages:standard:elvish`）并附本地化 `candidateNames`，照抄池中的 key 即可。ASI 槽填 `{ abilityScore: {...} }` 浮动加点（`automaticSteps` 摘要里的种族固定加成自动并入，不重复加）；`asi-or-feat` 槽二选一 `{ abilityScore: … }` 或 `{ feat: "<uuid>" }`；`subclass-uuid` 那条的 `key` 是 `subclassUuid`，填顶层入参，不进 bySlot。专精槽（带 `mode:"expertise"` 与 `note`）同此键法：每个值必须是卡面已有、或本次调用前面槽位已选的熟练项，非法值会在写入前整体拒绝并点名。
- `automaticSteps` 的 `summary` 带具体值：种族 ASI 逐属性列明（如 `str+1, dex+1…`）、体型、职业 scale 骰（如 `scale: 2d6`）、HP 公式；种族移动速度在顶层 `race.movement`（种族条目直接携带，不走 advancement 步骤）。这些都不需要翻种族/职业原文核对。
- `spellBudget` 是施法数量契约：`cantrips` 戏法数、`known` 已知法术数（2014 诗/术/契/游）、`book` 法术书容量（法师），选满这个数。准备施法者（2014 牧师/德鲁伊/圣武士/奇械）改发 `fullList`：他们能会的全部法术候选（带 uuid/名称/环位，上限为最高法术位环）——这类职业"会"整个职业法术列表，准备是 DM 与玩家游戏时决定的页签标记，工具不管理；建卡时给 advance 传 `fullSpellList:true` 一次授满。子职业引入的施法（2014 奥法骑士/诡术师）发 `source:"subclass"` + `known` + `spellListClassUuid`（列表挂在法师职业上）+ `maxSpellLevel`；戏法不在此预算，走子职业自身的选择槽。
- `autoGrantedSpells` 是本次升级会**自动授予**的法术清单（子职业固定赠法术、种族法术，带 uuid/名称/环位/来源）：known/戏法自选时避开它们——重复选择会被写入去重，白白烧掉一个自选名额。
- 子职业两次调用约定：先不带 `subclassUuid` 拿计划（`subclass-uuid` 步骤自带 `candidates`/`candidateNames` 池，按职业与规则版本过滤）；定下后带它重调一次，子职业自身的授予/选择步骤（`subclass:` 前缀）才进输出。
- HP 不进 `choiceRequirements`：1 级满骰、后续级固定均值，由 advance 原生完成，`automaticSteps` 带信息摘要。HP 不需要选择、不需要验算，advance 回执的 `hp`/`hpFill` 即终态。NPC（怪物加职业等级）同样走 plan/advance：新增等级用怪物体型骰的固定均值（无首级满骰），摘要照常下发。
- `actorAdvanceArgs` 原样传给 `foundry_actor_advance`。

## 车卡 / 升级：写入工具链

车卡与升级全程走结构化写工具，不裸写世界：

1. 建档：`foundry_actor_create` 建空白 `character`（`source.kind:"blank"`），基础属性（标准数组/购点分配，整数 1..20）随 `dnd5e.abilities` 同批下发——种族/ASI 加成是 advance 时对基础值做加法，属性必须先于 advance 落地，create 天然满足这个顺序。怪物复制用 `source.kind:"compendium"` + packId/entryId。同名冲突按回执处理，不重复创建。
2. readRef：一切写操作前用 `foundry_actor_get` 读 actor 拿 `readRef`；advance 与授予前必须 `include:["items"]`，改 prototype Token 前 `include:["prototypeToken"]`。授予条目只传 `{uuid}` 或 `{packId,entryId}`，不要两者混传；browse 已返回 uuid 时直接传 `{uuid,quantity}`。
3. 事后改属性：`foundry_actor_update` 的 `dnd5e.abilities` 是 SET 语义修正路径——advance 之后写入的必须是含种族/ASI 加成的最终基础值；名称/HP/AC/token 同此出口。种族侧选择（技能/工具/语言/自选属性点/变体专长）同样进 plan 的 `choiceRequirements`，与职业侧同法填写；没出现在清单里的才在 advance 后按回执核对，用本工具 SET 补终值，并在报告里注明哪些是手工补的。
4. 升级写入：`foundry_actor_advance` 一次完成——`actorAdvanceArgs` 来自 `foundry_advancement_plan`，choices 按槽位寻址：把 `choiceRequirements` 每条的 `key` 原样抄进 `choices.bySlot` 填值（plan 的 `choicesTemplate` 已给每个 key 备好填空骨架）。trait/候选池槽填数组（trait key 或池内 UUID，长度等于该条的 `count`）；ASI 槽填 `{ abilityScore: { dex: 1, con: 1 } }` 浮动加点——种族固定加成（如半精灵魅力+2）自动并入，不要重复加；`asi-or-feat` 槽二选一 `{ abilityScore: … }` 或 `{ feat: "<uuid>" }`；`subclass-uuid` 那条不进 bySlot，仍填顶层 `subclassUuid` 入参。plan 没列出的 key 会在写入前以 `CHOICE_SLOT_UNKNOWN` 整体拒绝并列出合法槽位。专精槽（plan 里带 `mode:"expertise"` 与说明）同此键法：每个值必须是卡面已有熟练、或本次调用前面槽位已选的项；把未熟练的 key 填进专精槽会在写入前整体拒绝并点名（dnd5e 原生对未熟练目标静默丢弃，工具把这件事提前成显式拒绝；万一仍被丢弃，回执 warnings 报 `EXPERTISE_NOT_LANDED`）。镜像规则：普通熟练槽（default 模式）不得重复选卡面已熟练或本次调用前面槽位已选的 skills:/tool: 项——dnd5e 对 default 模式无条件写熟练值 1，重选会把已落的专精（2）踩回 1，工具同样在写入前整体拒绝并点名。装备、法术书法术等额外条目随 `additionalItems`（≤50）同一批写入：用户点名的装备精确解析来源，未点名的起始装备按职业常识一次 `names` 批量解析带过，不逐件考证；`fullList` 职业改传 `fullSpellList:true`。`expectedName`/`expectedType` 是全等漂移校验：照抄 browse 返回的 `name` 原串或整个省略，凭记忆拼写（含自创中英组合）会让整批在写入前拒绝。HP 由 dnd5e 原生计算（1 级满骰、后续级固定均值），plan 不会询问 HP，也不需要自行验算。0 级建档的 advance 收尾自动满血、自动把法术位 `value` 填到 `max`（回执 `hpFill`/`slotFill` 可见），既有角色升级不动当前 HP 与法术位余量——都不需要额外补写操作。
5. 补充授予：advance 之外的零散授予走 `foundry_actor_grant_items`（1~50 条/批，按来源去重不叠加）。能走 `additionalItems` 的优先随 advance 一次写入。
6. 当前运行时对账：advance 回执的 verification 是**当前页面 runtime 内**的 actor 终态报告——abilities（每属性 before/after + race/asi 分解）、subclass、race（含 size）、movement、languages、traits（豁免/技能/护甲/武器/工具熟练 + expertise 专精级技能/工具清单）、proficiency.bonus、spellcasting（ability/slots/戏法与法术计数 + byLevel 按环计数）、ac、init、scale（职业 scale 值，如 sneak-attack 骰）、resources、grantedItems（advancement 实际授予的条目名/类型清单，含职业特性与种族条目，带 identifier 与 `activities` 活动计数）、createdItems（additionalItems 授予，同带 activities）、preservedItems（既有条目保留计数）、preservation（仅 NPC：怪物固有特性族——伤害抗免/状态免疫/感官/体型/语言/生物类型/移动——的 before/after diff，`changed` 为空即原卡分毫未动，不需要再翻 traits 原文核对）、hpFill/slotFill/spellFill 全在其中；回执顶层 `durability` 标为 `not-verified / current-runtime`，即 `completed` 只证明当前页面执行完成，不是刷新或新会话后的持久化证明；字段对不上或不在回执里时视为工具缺口，在报告里注明。回执 warnings 的 `TRAIT_GRANT_NOT_LANDED` 是 dnd5e 原生静默丢弃的显性化：该 actor 类型在当前系统版本没有对应字段（典型：NPC 卡没有护甲/武器熟练字段，怪物挂职业等级后这两族熟练天然落空）——收到即在报告里披露，不要回读数据模型求证，也不要手工修补。`partial`/`indeterminate` 按回执指引处理，不重放整批。需要证明持久化（交付、刷新或新会话验收）时，在导航/刷新后的新文档用 `foundry_actor_get` 重新读取该 actor，对照回执逐项核对；普通每次写入不需要刷新页面。

## 车卡 / 升级施法职业：法术数量契约

车卡或升级施法职业时优先工具流，不凭记忆推规则数量。发现流程（browse 目录 → plan）见上；写入侧契约：

1. 计划即填写清单：`automaticSteps` 由 `foundry_actor_advance` 自动完成，不手工重复添加；`choiceRequirements` 每条带 `key`（抄进 advance `choices.bySlot` 的槽位键）、`valueFormat`、`count`/`cap`，只填这些要求。
2. 数量预算：`spellBudget` 是该等级的施法数量契约——`cantrips` 戏法数、`known` 已知法术数（2014 诗/术/契/游）、`book` 法术书容量（法师）。选满这个数，不多不少。准备施法者（2014 牧师/德鲁伊/圣武士/奇械）没有数量，改发 `fullList`：他们"会"整个职业法术列表，建卡时给 advance 传 `fullSpellList:true` 一次授满（领域法术等已有条目按来源 UUID 自动去重，高级别自动分批）；`system.prepared` 页签标记留给 DM 和玩家在游戏中自行决定，一律不设置。子职业引入的施法（2014 奥法骑士/诡术师）发 `source:"subclass"` + `known`：环级法术按数选满；戏法不在预算里，走子职业自带的选择槽（`subclass:` 前缀槽位）。
3. 候选：法术候选用 `foundry_compendium_browse`（`type:"spell"`，传同一 `classUuid`；budget 带 `spellListClassUuid` 时改传它——子职业施法者的列表挂在法师职业上）分页列取并带 `eligibility`；戏法传 `maxLevel:0`。环位上限：budget 带 `maxSpellLevel` 时照传，否则按目标等级的规则知识传 `maxLevel`；总数不背表，以 `spellBudget` 为准。budget 的 `note` 是规则提示（如学派限制、固定戏法），遵循但不需验算。`fullList` 职业的候选已在 `spellBudget.fullList.candidates` 里给全，不必再分页搜。计划带 `autoGrantedSpells` 时（子职业固定赠法术、种族法术），自选避开清单内的 uuid——撞上会被写入去重，白烧一个自选名额。
4. 子职业：先不带 `subclassUuid` 调计划拿候选池（`candidates`/`candidateNames`）；用户指定学派时按名称从池里选，未指定时按任务默认或从池里挑。定下 `subclassUuid` 后必须带它重调一次计划：子职业自身的授予/选择步骤（`subclass:` 前缀）才进输出，`actorAdvanceArgs` 也会带上它传给 advance。
5. 落地与对账：法术书法术、装备随 `additionalItems` 交给 advance 一次写入；用户明确只点名少数几个法术而不要全列表时，才省略 `fullSpellList` 改用 `additionalItems` 按名授予。advance 回执带 verification（含 `fullSpellList` 时的 `spellFill` 授予计数），先做当前运行时对账；要证明刷新或新会话后仍在，刷新后用 `foundry_actor_get` 在新文档读取一次，不要求每次写入都刷新。

授予文档直接用 browse 返回的 UUID：它的去重已按模块包优先呈现。

## 给人物添加法术 / 职业能力

零散"给某人加指定法术/特性"（非整体车卡升级）优先工具路径：用 `foundry_compendium_browse`/`foundry_content_search` 定位来源 UUID，再用 `foundry_actor_grant_items` 授予（回执作当前运行时对账；最终持久化以新文档读取为准）。下面的裸 JS 路径仅在需要自定义字段或写工具不可用时使用（例如给 NPC 批量授予并把穿戴物置 `equipped: true`）。

禁止凭记忆手写条目数据——一律从 compendium 文档拷贝，避免字段版本漂移。

1. 定位来源：沿用上面的 browse/search 拿来源 UUID（browse 带上目标角色的规则版本，即职业条目的 `system.source.rules`），再用 `fromUuid` 取完整文档；目标版本里没有的条目如实报告，不拿另一版顶替。
2. 条目名是中英双语（如 `法师护甲 Mage Armor`，也有纯中文条目），按名称匹配候选时用大小写不敏感的包含匹配兼容中文或英文片段，禁止拿用户给的单一语言名称做全串精确匹配。多个候选时取名称最接近的一个并在报告里说明，不中断流程反问。
3. 授予：`await actor.createEmbeddedDocuments("Item", [doc.toObject()])`；一次给多个条目就把多个 `toObject()` 放进同一个数组一次调用。穿戴的武器/护甲随后 `await actor.updateEmbeddedDocuments("Item", created.filter(i => ["weapon","equipment"].includes(i.type)).map(i => ({ _id: i.id, "system.equipped": true })))`。
4. 回读 `actor.items` 确认条目已在该人物身上，报告条目名和来源包 id。
5. 法术的 `system.prepared` 只是法术书页签标记，不影响施放：授予保持合集默认值即可，不要额外设置准备状态，除非用户明确要求。

## 不要自行推导 Foundry 默认字段

下面这些是 Foundry/dnd5e 数据模型的系统职责，创建 NPC 时没有用户或 spec 的明确值就不要传（完整表格与 `ac.calc: "flat"`、`skills.<key>.ability` 细节见 [references/dnd5e-data-pitfalls.md](references/dnd5e-data-pitfalls.md)）：

- `system.skills.<key>.ability` 默认省略，由 `CONFIG.DND5E.skills` 初始化；只有用户要求替代属性或来源文档明确覆盖才写，写后回读每个被选择技能的最终值。
- `system.tools` 的 key、`art:*`/`vehicle:*` 等 MappingField 结构省略；`system.attributes.ac` 的派生默认值省略，spec 明确要求固定/flat AC 才写 `ac.calc: "flat"`。
- `system.resources`、法术位与 Item 派生 uses 省略；HP/速度缺省时按 Actor 类型创建并读实际结果，spec 有要求时显式写入并回读 `system.attributes.hp` 与 `system.attributes.movement.walk`。
- 不要为了确认这些默认值调用 `browser_evaluate` 去翻 dnd5e 源码。最小必要输入 → 一次写入 → 一次 read-back；结果与明确 spec 不符再针对该字段修复。

## 人物头像与 Token 图像同步

人物图像分布在 `actor.img`、`actor.prototypeToken.texture.src` 和场景中各 Token 的 `texture.src`。启用动态 Token 环时，画面主体还可能来自 `prototypeToken.ring.subject.texture`。默认同图同步，但用户明确只改一个字段时，以用户范围为准。

### 选图与快速回退（不要卡在 GitHub）

只有新建、复制或用户明确要求图像时才进入本流程。按角色的种族、职业、性别、时代、装备和风格选图，不只按职业名猜一个通用立绘。

1. **已有画库时一次完成**：当前世界能读取 `modules/arcane-assets/index.json` 和对应图片时，用 `type/style/attrs/tags/name/name_zh/desc/desc_zh` 过滤少量候选并选 `file` 真实存在、以 `.png/.jpg/.jpeg/.webp` 结尾的条目（原始 `.svg` 不传给 `foundry_image`），直接用 `dataPath: "modules/arcane-assets/<条目的 file>"`，不重复上传。
2. **未装画库时最多查一次**：调用 `foundry_module_prepare({ query: "arcane-assets" })` 最多一次。`ready`/`preparing` 时按其 `poll_url` 等待，`ready` 后把 ZIP 下载到本次备团目录的专用子目录，核对返回的 `size` 和 `sha256`，解压读取 `index.json`，选图后把选中文件的 cwd 相对路径作为 `sourcePath`。`foundry_module_prepare` 本身不下载或安装；这里不安装、不启用模块，也不修改 Foundry Data。
3. **立即回退**：若 `foundry_module_prepare` 返回 `not_configured` / `SPARK_NOT_CONFIGURED` / `blocked` 或报错，**不要反复重试，立刻改用标准 Foundry 自带 `icons/...` 路径**（例如 `icons/svg/mystery-man.svg`、`icons/svg/mystery-man-black.svg`、`icons/svg/skull.svg`、`icons/svg/aura.svg` 或主题相关的 `icons/...` PNG/SVG），把 `dataPath` 交给 `foundry_image` 或直接写 `img`/`prototypeToken.texture.src`，并在报告里说明“使用 Foundry 内置图标，未从画库取图”。
4. **禁止 GitHub 侦探**：**绝不要**用 shell/curl/git 访问 `github.com` 或 `api.github.com` 去搜寻 `arcane-assets`（即使镜像/搜索返回不可用）。镜像未收录不等于画库不存在，但这不是阻塞点。确实手动安装过模块时才读 `modules/arcane-assets/module.json` 的 `download` 作为离线来源；网络失败如实报告，不改用 dnd5e 或无关图片。
5. 报告实际选择的资源和匹配依据。确实无法取得画库或没有合适图片时，保留已建 Actor 并明确报告“头像未完成”，不退回 dnd5e 默认图，也不重复创建 Actor。

竖长人物立绘裁切为 Token 时，用 `arcane-module-to-fvtt/scripts/crop-token.mjs`（或内置 `foundry_image` 处理）。

### 应用图片

用户未区分头像和 Token 图时，用 `foundry_image` 一次完成上传和应用：

```js
foundry_image({
  sourcePath: "assets/church-guard.webp",
  targetUuid: "Actor.<id>",
  syncPlacedTokens: true,
})
```

Actor 应用会同时更新 `actor.img` 与原型 Token，启用 ring 时同步 subject texture；`syncPlacedTokens:true` 同步当前世界各场景的 linked/unlinked 存量 Token，保留名称、位置和尺寸。已有模块图片改用 `dataPath` 入参，其余相同。

用户明确只改角色卡头像或只改某一个 Token 图像字段时，先以不带 `targetUuid` 的 `foundry_image` 取得持久 `dataPath`，再用当前运行时的原生 Document API 只更新指定字段。不要把会同步原型 Token 的默认 Actor 应用用于“只换头像”。

返回的持久路径以回执为准，不猜 OSS 地址，不把签名 query 写回文档。核对回执中的 `img`、原型和各 Token 步骤；未覆盖的字段才用 `foundry_actor_get` 补读。上传成功而应用失败时保留 `dataPath` 对账，`partial/indeterminate` 不自动重放。

## 验收

1. 创建、升级和授予先以 typed 工具的 verification 回执做当前运行时对账；要证明刷新或新会话后仍在，在新文档用 `foundry_actor_get` 读取目标一次。裸 JS 路径仍需自行回读对应文档。
2. 图像任务核对实际资源、`actor.img`、原型 Token 和请求范围内的存量 Token；不为验收额外创建场景 Token。
3. 普通修改不调用 `foundry_image`，也不把图像字段塞进更新补丁；明确只改一个图像字段时，回读确认其它图像字段未变。
4. 未完成的头像或其它步骤明确列出，不把部分完成说成全部完成。

---

<!-- target adapter: cli -->

## 领域速查

- 命令：`content-search`、`compendium-browse`、`advancement-plan`、`content-5e-fetch`（`--action search --kind monster`）、`monster-import`、`actor-create`、`actor-read`、`actor-edit`、`actor-grant-items`、`actor-advance`、`image-apply`（Foundry 与奥法地图双端通用）。
- 车卡顺序：`compendium-browse class` → `compendium-browse race` → `advancement-plan`（带 `raceUuid`）→ `actor-advance`（`choices.bySlot`）；子职业两次调用。
- NPC 要 `equipped: true` 时用 `page-eval --script-file` 授予并 `updateEmbeddedDocuments("Item", ...)`；头像无画库时直接回退 `icons/svg/mystery-man.svg` 等内置图标，**不去 GitHub 找 `arcane-assets`**。
