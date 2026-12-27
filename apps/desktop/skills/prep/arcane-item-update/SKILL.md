---
name: arcane-item-update
description: 在 Foundry（/game）或奥法地图（mtcompat play）中从 5e.tools 拉取职业/子职（1–20 级）/法术、用机制 DSL 编译自动化并构建 LevelDB 合集包或直写世界（content_5e_fetch → dsl_compile → pack_build），复制合集物品、创建自定义世界 Item（装备/武器/法术/特性/职业/子职业），给已有物品换图，或需要区分“创建世界 Item”和“把物品授予 Actor”时使用。来源查找配合 arcane-actor；人物授予配合 arcane-actor；世界内手建自定义职业/种族/专长要接入车卡器时，创作完世界 Item 后接 arcane-builder-source-attach。
---

# 物品（Item）创建与更新

先分清目标：**世界里独立存在的 Item**，还是 **某个 Actor 身上的一件物品**。两者不是同一个操作。

## 页面与交互预算

- 自有提问为 0：能复用合集来源就不自建；缺少自定义字段时保留来源默认值并在报告里说明，不凭记忆编字段。登录与写操作审批沿用 App 既有流程。
- 先用 `world_status` 确认 ready 游戏页与 GM 身份。大厅、登录页和玩家账号不做物品写入。
- 发现来源用 `arcane-actor` 的 `foundry_compendium_browse`；确需按名称兜底用 `foundry_content_search`。不要猜 UUID，不要拿世界 Item 当 compendium Item。

## 5e.tools 职业/子职（1–20 级）与法术自动化合集包流水线

当用户要求从 5e.tools 拉取职业+子职业（1–20 级）或法术、补齐核心机制自动化并生成合集包导入战役（或直写当前世界）时，**直接走下面四步确定性流水线**（不要用 `browser_evaluate` / `map_page_eval` 手搓 20 级 `Advancement` 或逐条建特性）：

1. **对齐战役 `ruleset` 并拉取清单（`content_5e_fetch`）**：先通过 `world_status` 或大厅战役信息确认当前战役 `ruleset`（`"2014"` 或 `"2024"`——**拉取、编译、打包必须与战役规则一致**，否则车卡器按 `source.rules` 过滤不显示！）。英文名不确定先 `content_5e_fetch({ action: "search", kind: "monster"|"class"|"subclass"|"spell"|"rule"|"feat", query, className?, ruleset })`；再调 `content_5e_fetch({ action: "class", className, subclassNames: [...], ruleset, maxLevel: 20 })` 拿 1–20 级 `features[]`（确切 `identifier`、`level`、`consumes` 与规则 `plainText`），`action: "spell"` 拿法术 `identifier`、`level`、`school`、`spellClasses` 与原文，或 `action: "rule"` / `"feat"`（支持 `ruleset: "2014"|"2024"|"both"` 同屏对照）核查通用规则、状态、武器精通与专长原文。
2. **编写核心机制 DSL 并一次批量校验（`dsl_compile`）**：从清单挑选核心主动/增益/附伤/豁免/常驻抗性特性（通常 **4–10 个标志性特性**即可，纯叙事特性保留原文不必强写 DSL）或目标法术，严格对照 [references/dsl-authoring-cheatsheet.md](references/dsl-authoring-cheatsheet.md) 编写 `cleanRoomFeature` / `cleanRoomSpell`（`id` 必须严格等于 `identifier`）。**一次性把本次要定制的全部特性/法术放进同一个 `items: [...]` 数组批量调用 `dsl_compile({ items: [{ identifier, kind: "feat"|"spell", dslSource, ruleset }] })`**（无数量上限，<5ms；不要拆成单条逐个调，也**严禁用 `powershell`/`grep` 翻找本地包或编译器源码**）；若有 `diagnostics`，按 `didYouMean` / `allowedValues` / `fixHint` 一轮全部修绿。
3. **一步构建 LevelDB 合集包或直写世界（`pack_build`）**：调用 **`pack_build({ targetMode: "module_zip", moduleId, title, outputFileName?, ruleset, classes: [{ className, subclassNames, maxLevel: 20, includeSpells: true }], spells?: [...], dslOverrides: [{ identifier, dslSource }] })`** 自动生成完整 1–20 级 `Advancement` 树（`HitPoints`/`Trait`/`Subclass`/`ItemGrant`/`ASI`/`ScaleValue`）、伴随职业法术包（带 `spellClasses`）并合并 DSL 自动化，输出 Foundry v13 LevelDB `.zip`（`sourcePath`）、`packIdsForCampaign`（`["user-<moduleId>.classes", ...]`）及结构化 `verification`（内含 1–20 级演进覆盖、ASI/传奇恩惠等级、`ItemGrant` 闭环校验与 `automatedFeatures` 活动计数——**直接读 `verification` 验收，无需解压或手写脚本解析二进制 `.ldb` 文件**）。仅需把编译好的法术/特性直接写入当前已就绪的 `/game` 或 `play.html` 世界时，传 `targetMode: "world_items"` 一步落盘。
4. **奥法地图（`mtcompat`）导入当前战役并启用（4 步闭环）**：
   - 在奥法地图 `play.html` 上，`world_status` 返回的 `world.id`（以及 `map_lobby_return({})` 返回的 `from.campaignId`）**就是当前 `campaignId`**，直接用于选包接口，**无需额外跑 `map_page_eval` 或 `lobbyCampaignsList` 查战役 ID**；调 `map_lobby_return({})` 回大厅并留存 `returnPlayUrl` 与 `from.campaignId`；
   - 调 `map_lobby_import_start({ sourcePath, expectedKind: "collection" })` → 轮询 `map_lobby_import_job({ jobId, action: "status", waitMs: 25000 })` 直至 `succeeded`；
   - 调 `map_api_call({ id: "lobbyCampaignPacksGet", args: { campaignId, includeBuiltins: false } })` 拿 `revision` → 调 `map_api_call({ id: "lobbyCampaignPacksUpdate", args: { campaignId, expectedRevision: revision, add: packIdsForCampaign } })` 把 `packIdsForCampaign` 全勾上；
   - 调 `foundry_open({ url: returnPlayUrl })` 回到战役验证（若建了临时验收 Actor，验完用一次 `await game.actors.get(actorId)?.delete()` 清理即可）！

## 已有合集物品：授予 Actor 用 typed 工具

`foundry_actor_grant_items` 只负责把**已存在的合集 Item**授予 Actor，不会在世界物品目录创建独立 Item。

```js
foundry_actor_grant_items({
  actorUuid: "Actor.<id>",
  readRef: "<foundry_actor_get(include:['items']) 的返回值>",
  items: [{
    uuid: "Compendium.<pack>.Item.<entry>",
    expectedName: "<照抄 browse 返回的 name>",
    expectedType: "weapon",
    quantity: 1,
  }],
})
```

授予前读取 Actor 的 `items` 投影；同来源已存在时回执记 `skippedExisting`，不叠加、不替换。装备或整批起始物品优先随 `foundry_actor_advance` 的 `additionalItems` 一次落地。

## 世界 Item 创建：当前没有独立 typed 工具

没有 `foundry_item_create`，不要虚构这个调用，也不要用 `foundry_actor_grant_items` 冒充世界创建。

优先复用合集文档并改名/做有限自定义：

1. 用 browse 找到精确合集 UUID，读取完整来源文档。
2. 在 ready 游戏页走原生 Document API：Foundry 用 `browser_evaluate`；mtcompat 先用 `map_api_search({ prefix: "game.items" })` 读取声明面，再用 `map_page_eval` 并读取 `touched/missing`。真实 Document 用 `toObject()` 取源数据；若合集读取返回的是 plain object，按回执改用 `JSON.parse(JSON.stringify(doc))`，不要继续调用不存在的 `toObject()`。去掉原 `_id`、合集 `uuid` 与不适用于目标世界的目录归属，再用 `CONFIG.Item.documentClass.create` 创建世界 Item；保留来源类型和未明确要求修改的字段。
3. 编辑既有职业/子职业的 `system.advancement` 时，先用 `toObject()` 读取整份源数据：持久化形态通常是 `{[advancement._id]: advancement}` 键控对象。保留原键和 `_id` 增删目标节点，不能用数组覆盖整个字段；活实例上的 `AdvancementCollection` 也不要误当普通对象用 `Object.values()` 计数。提交后按 advancement id 回读原节点与新增节点，确认未丢失。
4. 回读新 Item 的 `uuid/name/type/system`，以及与任务相关的 `activities/effects`。只完成创建不等于规则自动化已经可用；来源缺失、字段不兼容或执行能力未知要照实报告。
5. 需要给 NPC/PC 使用时，另走 `foundry_actor_grant_items`（合集来源）或原生嵌入 Item 路径，并核对实际归属，不把“世界已创建”当成“Actor 已持有”。

自定义规则字段没有可靠来源时，不从物品名称猜结构。只改用户明确要求的字段；`partial/indeterminate` 不自动重放，先按 UUID 对账。同一任务涉及日志或富文本页面时，也必须读取 `arcane-journal-update`，不能用本 skill 代替日志的 HTML、权限和页面创建流程。

### dnd5e v5 活动（`system.activities`）与 `appliedEffects` 一次成型结构

自己写怪物攻击、技能、反应或法术 Item 时，**直接套用下面的 dnd5e 5.3 验证结构一次写入**，不要花十几步 `browser_evaluate` / `page-eval` 去翻查合集怪物反推 Schema（完整复制粘贴模板见 [references/dnd5e-activity-eval.md](references/dnd5e-activity-eval.md)）：

- **`system.activities` 是 16 位 ID 键控对象**（`ActivityCollection`）；运行态活实例用 `item.toObject().system.activities` 回读，且裸 JS 脚本**永远只 `return` 纯 JSON 摘要**（绝不 `return actor` 活实例）。
- **武器攻击（防属性加值双算）**：`type: "weapon"` 的基础骰写在 `system.damage.base: { number: 2, denomination: 8, bonus: "", types: ["bludgeoning"] }`，**`base.bonus` 必须留空 `""`**；活动写 `{ _id, type: "attack", activation: { type: "action", value: 1 }, attack: { ability: "str", bonus: "", flat: false, type: { value: "melee", classification: "weapon" } }, damage: { includeBase: true, parts: [] } }`（系统自动加 1 次 STR 调整值，往 `base.bonus` 再填 `"+5"` 会双算成 `+10`！）。
- **豁免 + 状态自动挂载（`Item.effects` 与 `activity.effects` 双端 `_id` 闭环）**：在 Item 顶层 `effects: [{ _id: effectId, name: "蛛网束缚", transfer: false, statuses: ["restrained"], duration: { rounds: 1 } }]` 放完整 `ActiveEffect`；在 `save` 活动的 `effects: [{ _id: effectId, onSave: false }]` 只放引用 ID！固定数值 DC 写 `dc: { calculation: "", formula: "15" }`（不要写 `"flat"`）；充能 5–6 写 `system.uses: { spent: 0, max: "1", recovery: [{ period: "recharge", formula: "5", type: "recoverAll" }] }`。
- **反应动作（dnd5e 5.x 没有 `type: "reaction"` 活动类型！）**：反应反击用 `type: "attack"` + `activation: { type: "reaction", value: 1, condition: "受到近战攻击时" }`；无攻击检定的反应护盾/特性用 `type: "utility"` + `activation: { type: "reaction", value: 1, condition: "..." }`。

## 物品图片：使用 foundry_image

已有世界 Item（含 Actor 的嵌入 Item）换图时，不需要重写物品数据：

```js
foundry_image({
  sourcePath: "assets/sun-sword.png",
  targetUuid: "Item.<world-item-id>",
})
```

嵌入 Item 使用完整 UUID，如 `Actor.<actorId>.Item.<itemId>`。工具内部上传并更新 `img`，返回的 `dataPath` 可复用；私有地址的读取由页面换签处理。合集目标不直接改写，先复制到世界再换图。人物头像和 Token 图仍归 `arcane-actor`，场景背景归 `arcane-scene-encounter`。

## 验收边界

- 报告实际完成的是世界 Item、Actor 嵌入 Item，还是仅发现来源；给出 UUID 和来源。
- 图片看 `dataPath` 与文档步骤，写入失败不重复上传。
- 不把合集物品默认字段当作自定义规则已验证，也不把物品卡可显示当作自动化可执行。

## 自定义内容要接入车卡器

创建世界 Item 只是第一步。用户要把自建职业、子职业、物种/种族、背景、专长、法术、装备或 CoC 技能/职业放进奥法地图车卡器时：

1. 先按本 skill 在当前世界创建或修改这些 Item，并回读 `uuid/name/type/system` 与相关 `advancement/activities/effects`。
2. 再读 `arcane-builder-source-attach`，用它的 `map_builder_source_attach` 发布为用户合集并给当前战役选包（自包含，无需另读大厅总则）。
3. 不要自己上传 ZIP、拼 `module.json`、改 `user-*` 包名、写 revision 或调用裸 HTTP；也不要把“世界 Item 已创建”当成“玩家车卡器已可用”。
4. 发布回执的 `completed/partial/indeterminate/rejected` 按该 skill 对账；条目/素材失败或回读失败不能报成完成。
5. 给已有职业（系统或其他用户包）加子职业时，只创作子职业、特性与法术并让 `system.classIdentifier` 指向目标职业，不复制那门职业；发布与回读细节见 `arcane-builder-source-attach`。

---

<!-- target adapter: desktop -->

## 桌面端（ArcaneDesk）工具对齐

- 5e.tools 职业/子职（1–20 级）与法术自动化打包：`content_5e_fetch` → `dsl_compile`（DSL 模板见 `references/dsl-authoring-cheatsheet.md`）→ `pack_build`（`targetMode: "module_zip"` 接大厅导入勾选，或 `"world_items"` 直写当前世界）。
- 发现来源：`foundry_compendium_browse`（合集）/ `foundry_content_search`（名称兜底）。
- 授予 Actor：`foundry_actor_grant_items`（先 `foundry_actor_get(include:["items"])` 拿 `readRef`）。
- 世界 Item 创建/编辑：`browser_evaluate`（Foundry）或 `map_api_search({ prefix: "game.items" })` + `map_page_eval`（mtcompat）。
- 换图：`foundry_image({ sourcePath, targetUuid: "Item.<id>" 或 "Actor.<id>.Item.<id>" })`。
- 活动/advancement 最小结构详见 `references/dnd5e-activity-eval.md`；数据层坑见 `references/dnd5e-data-pitfalls.md`。
