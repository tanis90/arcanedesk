---
name: arcane-cli-item-journal
description: 用 arcanedesk-cli 在标准 Foundry（/game）或奥法地图（mtcompat play.html）从 5e.tools 拉取职业/子职（1–20 级）/法术、用 DSL 批量编译自动化并构建 LevelDB 合集包或直写世界（content-5e-fetch → dsl-compile → pack-build），创建/更新世界 Item、给 Actor 授予/换图、创建或续写 JournalEntry（HTML 文字页、handout 权限）、以及用 builder-source-attach 把手建世界 Item 接入车卡器（双端通用）。含机制 DSL 一页通速查表、dnd5e v5 system.activities 与 ItemGrant 的 page-eval 配方、日志单页循环创建配方。当用户要“从 5e.tools 做 1–20 级自动化职业/法术包”“建物品/改物品/给玩家写日志/把自建职业接入车卡器”时使用。先读 arcane-cli-shared。
requires-cli: ">=0.3.1"
---

## CLI 命令与 `page-eval` 配方（arcane-cli-item-journal）

PowerShell 下用 `--json-file` / `--script-file`，用户请求明确时直接加 `--yes` 端到端执行。`page-eval` 脚本是**异步函数体**（允许顶层 `await`，用 `return` 返回结果），写成文件后 `--script-file script.js`。

### 0. 5e.tools 职业/子职（1–20 级）与法术 DSL 自动化打包流水线

```bash
arcanedesk-cli content-5e-fetch --json-file fetch.json --out fetch-out.json
arcanedesk-cli dsl-compile --json-file dsl-batch.json --out dsl-out.json
arcanedesk-cli pack-build --json-file pack.json --yes --out pack-out.json
```

1. **拉取清单与规则原文（`content-5e-fetch`）**：先确认当前战役 `ruleset`（`"2014"` 或 `"2024"`，必须与战役规则一致，否则车卡器按 `source.rules` 过滤不显示）。`fetch.json` 支持 `{ "action": "search", "kind": "monster"|"class"|"subclass"|"spell"|"rule"|"feat", "query": "...", "ruleset": "2014" }`、`{ "action": "class", "className": "Fighter", "subclassNames": ["Battle Master"], "ruleset": "2014", "maxLevel": 20 }`（返回 1–20 级 `features[]` 的确切 `identifier`、`level`、`consumes` 与 `plainText`）、`{ "action": "spell", "name": "Thunderwave", "ruleset": "2014" }`，以及 `{ "action": "rule"|"feat", "name": "...", "ruleset": "2014"|"2024"|"both" }`（核查通用规则、状态、武器精通与专长原文）。
2. **批量离线校验 DSL（`dsl-compile`）**：挑选核心主动/增益/附伤/豁免/常驻抗性特性（通常 4–10 个标志性特性，纯叙事特性不必强写 DSL）或目标法术，对照 `references/dsl-authoring-cheatsheet.md` 编写 `cleanRoomFeature` / `cleanRoomSpell`（`id` 严格等于 `identifier`），**一次性把全部待定制条目放进同一个 `items: [...]` 批量校验**（严禁用 `powershell`/`grep` 翻找编译器源码）。`dsl-batch.json`：`{ "items": [{ "identifier": "second-wind", "kind": "feat", "dslSource": "...", "ruleset": "2014" }] }`；若有 `diagnostics`，按 `didYouMean` / `allowedValues` / `fixHint` 一轮修绿。
3. **一步构建合集包或直写世界（`pack-build`）**：`pack.json` 传 `{ "targetMode": "module_zip", "moduleId": "fighter-auto", "title": "战士自动化合集", "outputFileName": "fighter-auto.zip", "ruleset": "2014", "classes": [{ "className": "Fighter", "subclassNames": ["Battle Master"], "maxLevel": 20, "includeSpells": true }], "dslOverrides": [{ "identifier": "second-wind", "dslSource": "..." }] }`，**一次直接输出最终目标 `outputFileName`**，自动写出含完整 1–20 级 `Advancement` 与伴随法术包的 LevelDB `.zip`（`sourcePath`）并返回 `packIdsForCampaign` 及结构化 `verification`（内含 1–20 级覆盖、ASI/传奇恩惠等级、`ItemGrant` 闭环校验与 `automatedFeatures` 活动计数——**直接读 `verification` 验收，严禁先打临时 baseline 包或手写脚本解压/解析二进制 `.ldb` 文件**）；若只需直写当前已就绪的 `/game` 或 `play.html` 世界条目，设 `"targetMode": "world_items"`（`dsl-compile` 通过后一步调用 `pack-build --yes` 落盘，无需反复用 `page-eval` 探查 SRD 合集）。
4. **奥法地图（`mtcompat`）导入当前战役并启用**：`lobby-return`（返回的 `from.campaignId` 或 `status` 的 `world.id` 即当前 `campaignId`，无需额外 `page-eval`/`lobby-campaigns` 查询；同时留存 `returnPlayUrl`）→ `lobby-import-start --dry-run --json-file import.json` + `lobby-import-start --yes --expected-plan-sha256 <hash> --json-file import.json --wait 30`（`import.json` 传 `{ "sourcePath": "<sourcePath>", "expectedKind": "collection" }`）→ `lobby-campaign-packs-get --campaign-id <id> --no-builtins` 拿 `revision` → `lobby-campaign-packs-update --campaign-id <id> --expected-revision <rev> --yes --add <packIdsForCampaign逗号拼接>` → `open --url <returnPlayUrl>` 回到战役验证！

### 1. 世界 Item / 嵌入 Item 创建与更新（`page-eval`）

```bash
arcanedesk-cli page-eval --script-file create-item.js --yes [--target-url <page-url>] --out item-result.json
```

`create-item.js`（直接一次创建自建武器/豁免特性/反应动作——**dnd5e 5.x 没有 `type: "reaction"`，反应用 `type: "attack"` 或 `"utility"` 配 `activation.type: "reaction"`；豁免挂状态用顶层 `Item.effects` + `activity.effects: [{ _id, onSave: false }]` 引用闭环；`weapon` 的 `damage.base.bonus` 留空 `""` 防属性双算**，无需先跑多次 `page-eval` 探查合集怪物！）：

```js
const atkId = foundry.utils.randomID();
const saveId = foundry.utils.randomID();
const effectId = foundry.utils.randomID();
const reactId = foundry.utils.randomID();

// 示例 A：武器/天生攻击（base.bonus 留空 ""，includeBase: true 自动加一次 STR 调整值）
const weaponItem = {
  name: "腐木猛击", type: "weapon", img: "icons/weapons/clubs/club-simple-brown.webp",
  system: {
    type: { value: "natural", baseItem: "" }, equipped: true, proficient: 1,
    range: { reach: 10, units: "ft" },
    damage: { base: { number: 2, denomination: 8, bonus: "", types: ["bludgeoning"] } },
    activities: {
      [atkId]: {
        _id: atkId, type: "attack", name: "腐木猛击",
        activation: { type: "action", value: 1, condition: "" },
        attack: { ability: "str", bonus: "", flat: false, type: { value: "melee", classification: "weapon" } },
        damage: { includeBase: true, parts: [] },
      },
    },
  },
};

// 示例 B：充能 5-6 豁免 + 失败自动挂状态（Item.effects 与 activity.effects 通过 effectId 配对；固定 DC 用 calculation: ""）
const saveFeat = {
  name: "蛛网喷吐", type: "feat", img: "icons/magic/nature/web-spider-white.webp",
  effects: [{
    _id: effectId, name: "蛛网束缚", img: "icons/magic/nature/web-spider-white.webp",
    transfer: false, disabled: false, duration: { rounds: 1, turns: 0 }, statuses: ["restrained"], changes: [],
  }],
  system: {
    uses: { spent: 0, max: "1", recovery: [{ period: "recharge", formula: "5", type: "recoverAll" }] },
    activities: {
      [saveId]: {
        _id: saveId, type: "save", name: "蛛网喷吐（充能 5–6）",
        activation: { type: "action", value: 1, condition: "" },
        consumption: { targets: [{ type: "itemUses", value: "1", target: "" }], scaling: { allowed: false, max: "" } },
        save: { ability: ["dex"], dc: { calculation: "", formula: "15" } },
        damage: { onSave: "half", parts: [{ number: 3, denomination: 6, bonus: "", types: ["acid"] }] },
        target: { template: { type: "radius", size: "20", units: "ft" }, affects: { type: "creature", count: "" } },
        range: { value: 60, units: "ft" },
        effects: [{ _id: effectId, onSave: false }],
      },
    },
  },
};

// 示例 C：反应动作（用 type: "attack" 或 "utility"，配 activation.type: "reaction"；weapon 分类自动加 @mod，parts[0].bonus 留空 ""）
const reactionFeat = {
  name: "盾牌格挡反击", type: "feat", img: "icons/skills/melee/shield-block-gray-yellow.webp",
  system: {
    activities: {
      [reactId]: {
        _id: reactId, type: "attack", name: "盾牌格挡反击",
        activation: { type: "reaction", value: 1, condition: "受到近战攻击时" },
        attack: { ability: "str", bonus: "", flat: false, type: { value: "melee", classification: "weapon" } },
        damage: { includeBase: false, parts: [{ number: 2, denomination: 6, bonus: "", types: ["bludgeoning"] }] },
      },
    },
  },
};

// 挂到 NPC 身上直接用 actor.createEmbeddedDocuments("Item", [weaponItem, saveFeat, reactionFeat]) 一次落盘！
// 创建独立世界 Item 则用 CONFIG.Item.documentClass.create(data)。永远只 return 纯 JSON 摘要！
```

- 编辑既有 `Item` 的 `system.activities` 先读 `item.toObject().system.activities` 保留原键再合并；子职业 `system.advancement` 同样是 `{ [_id]: adv }` 键控对象，不能整字段换成数组。
- `ItemGrant` advancement 必须有合法 dnd5e v5 `configuration`：`{ items: [{ uuid: "Item.<featId>", optional: false }], optional: false, spell: null }`，整数 `level`（如 3），`value: {}`。
- 更完整的活动最小结构与坑位见 `references/dnd5e-activity-eval.md` 与 `references/dnd5e-data-pitfalls.md`。

### 2. 授予 Actor / 换图

```bash
arcanedesk-cli actor-grant-items --actor-uuid <uuid> --json-file grants.json --yes [--target-url <page-url>]
arcanedesk-cli image-apply --json-file image.json --yes [--allow-root <dir>] [--target-url <page-url>]
```

```json
{ "items": [ { "uuid": "Compendium.dnd5e.items.Item.xxx", "quantity": 1 } ] }
```

```json
{ "sourcePath": "assets/sun-sword.png", "targetUuid": "Item.<world-item-id>" }
```

嵌入 Item 换图 `targetUuid` 用 `Actor.<actorId>.Item.<itemId>`；`image-apply` 传 `--allow-root` 允许 cwd 之外的源目录。

### 3. JournalEntry / JournalEntryPage 单页循环创建配方（`page-eval`）

```js
// create-journal.js
const pages = [
  { name: "第一次调查", type: "text", text: { content: "<h2>调查发现</h2><p>我们发现了<strong>被移动过的暗门</strong>。</p>" } },
  { name: "线索列表", type: "text", text: { content: "<ul><li>暗门通往地下室</li><li>门后留有拖拽痕迹</li></ul>" } },
];
const isHandout = false; // 玩家 handout 设为 true → ownership: { default: 2 }
const journal = await CONFIG.JournalEntry.documentClass.create({
  name: "教堂调查记录",
  ownership: { default: isHandout ? 2 : 0 },
});
const created = [];
for (const page of pages) {
  const [p] = await journal.createEmbeddedDocuments("JournalEntryPage", [page]);
  created.push({ uuid: p.uuid, name: p.name, type: p.type });
}
return { journalUuid: journal.uuid, pages: created };
```

- **多页必须循环单页创建**（一次传多页会失败）。
- `ownership: { default: 0 }` 是 DM 私有；`{ default: 2 }` 是玩家可见 handout（**无剧透**，只写玩家已知内容）。Observer ≠ 已在玩家屏幕弹窗展示。
- 正文是 HTML 字符串（`text.content`），不用 Markdown；`@UUID[Actor.<id>]{显示名}` 可在正文中链接世界文档。
- 续写/改页用 `page.update({ "text.content": updatedHtml })` 字段级更新，不整份覆盖 `toObject()`。
- 插图：先用 `arcanedesk-cli image-apply --json-file image.json --yes`（不带 `targetUuid`）上传拿 `dataPath`，再写 `<img src="...">`；`type:"image"` 页则上传后把 `targetUuid` 设为 `pageUuid`。**注意**：奥法地图（`mtcompat`）的 `image-apply` 返回私有桶未签名 OSS URL，游戏页面渲染时会自动换签显示——回执 `status: "completed"` 即上传成功，**不要**在外部 PowerShell 用 `Invoke-WebRequest`/`curl` 裸请求该 URL（未签名直连必返 `403`）。
- 拆解模组故事 NPC 并写 `@UUID[Actor.<id>]{显示名}` 日志时，同步往该 NPC 的 `system.details.biography.value` 填入简明 HTML 传记摘要（不要留空白传记页）。

```bash
arcanedesk-cli page-eval --script-file create-journal.js --yes [--target-url <page-url>] --out journal-result.json
```

### 4. 接入车卡器：`builder-source-attach`（Foundry 与奥法地图双端通用）

先创作世界 Item（上节），再发布：

```bash
arcanedesk-cli builder-source-attach --json-file attach.json --dry-run [--out plan.json] [--target-url <page-url>]
arcanedesk-cli builder-source-attach --json-file attach.json --yes [--out receipt.json] [--target-url <page-url>]
```

`attach.json`（`sourceUuids` 为 1..20 个世界 `Item.<id>`；工具会传递收集 advancement 引用的世界 Item）：

```json
{ "sourceUuids": ["Item.<subclassId>", "Item.<featId>", "Item.<spellId>"], "title": "星轨学派", "moduleId": "homebrew-starforged", "version": "1.0.0" }
```

- **标准 Foundry（`/game`）**：在浏览器内建 `world.homebrew-builder`（或 `world.<moduleId去前缀>`）世界 Item 合集包，`ownership` 用字符串键 `"OBSERVER"`/`"OWNER"`（**绝不写数字 2**），`pack.importDocument(doc)` 导入。
- **奥法地图（mtcompat play.html）**：经大厅 `builderSourcePlan`/`builderSourceImportStart` 发布为 `user-<moduleId>` 并给当前战役选包。
- 结果四态 `completed`/`partial`/`indeterminate`/`rejected`：只有 `completed` 且回执回读通过才报完成；`partial`/`indeterminate` 不重放，先按 `jobId`/`operationRef` 对账。
- 给系统/他人包职业加子职业：只创建子职业（`system.classIdentifier` 指向目标职业 `system.identifier`），不复制那门职业。

### 错误速查

| code | 处置 |
|---|---|
| `LOGIN_REQUIRED` | 用户自行登录后再试 |
| `CAPABILITY_UNAVAILABLE` | 更新前端；本地 Foundry 走世界合集包分支 |
| `JOB_INDETERMINATE` | 读回执/`builderSourceAttach` 对账，不自动重放，`retry:false` |
| `REVISION_MISMATCH` / `PLAN_CHANGED` | 重读/重新 dry-run 后重新确认 |
| `OUTPUT_TOO_LARGE` | 加 `--out` 重跑 |
| `INPUT_INVALID` | 修正 JSON/uuid/`--yes`/`--dry-run` |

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

# 日志与 Handout

这里处理世界里的 **JournalEntry / JournalEntryPage**，不是聊天消息或操作审计日志。当前没有结构化日志写入工具，使用原生 Document API，并以真实 UUID 和回读结果验收。

## 页面、运行时与默认范围

- 先用 `world_status` 确认 ready 游戏页和 GM 身份。大厅、登录页和玩家账号不做日志写入。
- mtcompat 使用 `map_page_eval`，读取 `touched/missing` 注记；原生 Foundry 使用 `browser_evaluate`，传入一个异步 IIFE 表达式，不使用顶层 `return`。
- 在 mtcompat 写原生日志 API 前，先调用 `map_api_search({ prefix: "game.journal" })`，读取 `surface.entries` 中的状态和 `note/use`，再按 Document API 示例执行。不要查 `JournalEntry` 或 `CONFIG.JournalEntry` 后把空结果当成不支持。
- 不为文风、排版或默认可见性追问：已有标题和正文就直接写，要求润色或创作时直接完成。续写或修改的目标无法唯一确定时，不猜文档、不写入，报告需要的具体目标。
- 默认创建 DM 私有日志，创建参数始终显式带 `ownership: { default: 0 }`，不依赖运行时默认值；只有明确给玩家的 handout 才设 `ownership: { default: 2 }`（Observer），并按故事需要保证**无剧透**（只写玩家已知事实）。已有日志的权限不被静默扩大。Observer 表示玩家可查看，不等于已经在玩家屏幕弹窗展示。
- 用户给的是事实记录时，只做语言组织，不增加任何事实；未经提供的环境痕迹、程度、时间和因果推断也不能补。用户要求创作或润色时才发挥，并保持已有事实不变。
- 日志内容涉及 D&D 5e 官方通用规则、状态、武器精通、环境机制或专长细节（含 2014 PHB 与 2024 XPHB 版本差异对照）时，写日志前先调用 `content_5e_fetch({ action: "rule"|"feat", name, ruleset: "2014"|"2024"|"both" })` 拉取权威原文核对数值与豁免条款，绝不凭记忆混入旧版或测试版规则。

## 正文使用 HTML

`text.content` 是 HTML 字符串。根据内容使用段落、标题、加粗、列表、引用或表格，不用 Markdown 代替 HTML，也不要给短记录强套长模板。例如：

```html
<h2>教堂调查</h2>
<p>我们在祭坛后发现了<strong>被移动过的暗门</strong>。</p>
<ul>
  <li>暗门通往地下室</li>
  <li>门后留有拖拽痕迹</li>
</ul>
<blockquote>“今晚不要靠近钟楼。”</blockquote>
```

只使用必要的排版标签和属性，不写脚本、事件属性、iframe 或外部跟踪资源，不写入密码、token 或无关隐私。

## 创建文字日志：mtcompat

创建前按名称查询，避免重复创建；用户要求续写时转入后面的编辑流程。以下示例创建一个 JournalEntry 和一个文字页：

```js
map_page_eval({
  code: `const content = [
    "<h2>调查发现</h2>",
    "<p>我们在祭坛后发现了<strong>被移动过的暗门</strong>。</p>",
    "<ul><li>暗门通往地下室</li><li>门后留有拖拽痕迹</li></ul>",
  ].join("\\n");
  const journal = await CONFIG.JournalEntry.documentClass.create({
    name: "教堂调查记录",
    ownership: { default: 0 },
  });
  const pages = await journal.createEmbeddedDocuments("JournalEntryPage", [{
    name: "第一次调查",
    type: "text",
    text: { content },
  }]);
  return {
    journalUuid: journal.uuid,
    pageUuid: pages[0]?.uuid,
    content: pages[0]?.text?.content,
  };`,
})
```

给玩家的 handout 只把示例中的 `ownership: { default: 0 }` 改为 `ownership: { default: 2 }`，不为正文另造权限字段。

**多页必须循环单页创建**，每次向 `createEmbeddedDocuments` 传一页。每页都有明确的 `name` 和 `type`。

## 创建文字日志：原生 Foundry

同样的 Document API 在 `browser_evaluate` 中必须作为异步 IIFE 表达式执行：

```js
browser_evaluate({
  code: `(async () => {
    const content = "<h2>调查发现</h2><p>我们发现了<strong>被移动过的暗门</strong>。</p>";
    const journal = await CONFIG.JournalEntry.documentClass.create({
      name: "教堂调查记录",
      ownership: { default: 0 },
    });
    const pages = await journal.createEmbeddedDocuments("JournalEntryPage", [{
      name: "第一次调查",
      type: "text",
      text: { content },
    }]);
    return {
      journalUuid: journal.uuid,
      pageUuid: pages[0]?.uuid,
      content: pages[0]?.text?.content,
    };
  })()`,
})
```

## 续写与编辑

1. 用 `fromUuid` 读取真实 JournalEntry 和目标页，确认不是合集条目或错误文档。
2. 续写时保留旧 HTML，在其后追加新段落；修改时只更新用户指定的标题、正文、图片或权限。正文用 `page.update({ "text.content": updatedHtml })` 做字段级更新，不整份覆盖 `toObject()`，不改其它页面。
3. 追加一页仍按单页创建执行，不重写已有页面。删除页面是独立破坏性操作，必须先取得用户对删除范围的明确确认。
4. 回读 JournalEntry 的名称、权限和目标页的 `uuid/name/type/text.content`，报告实际改动。`partial/indeterminate` 不自动重放，先按 UUID 对账。

## 图片与插图页

- 创建 `type:"image"` 的页面后，把返回的 `pageUuid` 交给 `foundry_image({ sourcePath, targetUuid })`，由工具上传并设置 `src`。
- 文字页插图先用不带 `targetUuid` 的 `foundry_image` 上传，再把返回的持久 `dataPath` 写入简单 `<img>`；不要把文字页当图片页覆盖。私有 URL 由页面换签显示，不把签名 query 写进文档。
- 从模组文本同步创建关联 NPC 并在 DM 日志中用 `@UUID[Actor.<id>]{姓名}` 引用时，同步把该 NPC 的身份、外貌与核心动机简明写入 `actor.system.details.biography.value`（HTML），保证点开角色卡即可直读。
- 只为用户点名或内容需要的页面配图。人物头像归 `arcane-actor`，地图归 `arcane-scene-encounter`。

## 完成标准

- 报告 `journalUuid`、相关 `pageUuid`、实际标题、页名、类型和玩家可见性。
- 回读确认页面真实存在，HTML 正文或图片地址正确，未要求的页面、权限和图像保持不变。
- 不把模型生成的文字当作已落库日志，也不把 Observer 权限当作已向玩家弹窗展示。

---

# 自定义内容接入车卡器

本 skill 负责“世界 Item → 用户合集/世界合集包 → 战役选包 → 车卡器候选可用”这条发布链。内容本身的创建与修改归 `arcane-item-update`；本 skill 自包含大厅登录/页面往返/写入边界，不需要预先加载其它 skill。

## 分工与前置

1. **先创作世界 Item**：按 `arcane-item-update` 在当前世界创建或修改 `Item.<id>`。本工具只接受世界 Item UUID，不接受合集 UUID、名称、ZIP、user-* 包名或 revision。
2. **发布会走 play → 大厅 → play**（mtcompat）：登录、页面往返与统一写入门沿用大厅总则（就在本 skill 的「页面与边界」内）；同一页面档位下不需要再读别的 skill。
3. **发布用 `map_builder_source_attach`**：默认一次调用完成规划、导入、选包、回原 play 与回读。不要自己上传 ZIP、拼 `module.json`、改 `user-*` 包或调用裸 REST。标准 Foundry（`/game`）没有奥法地图大厅能力，走本 skill 的「标准 Foundry 分支」。
4. 数据字段不确定时读随包参考 `references/userpack-data-spec.md`；它是本 skill 的运行时规范，不依赖仓库外文件。

## 能接什么

DND 2014/2024：

- 身份：职业、子职业、种族/物种、背景；
- 玩家可直接选择的专长（`system.type.value: "feat"`）；
- 法术与装备/武器/工具/消耗品；
- 由 advancement、起始装备或特性间接授予的内容。

CoC：`skill` 与 `occupation`，以及它们引用的技能与装备。

首版不承诺：商店目录、可执行脚本/宏/runtimeHost、条目删除、真实玩家建卡或升级自动化验收。世界 Item 创建成功不等于玩家可用。

## 跨来源组合：系统职业、其他用户包职业、自建职业

车卡器按 `system.classIdentifier` 匹配子职业、按 `system.source.rules` 区分规则版本，不要求主职业和子职业来自同一个包：

- **自建全新职业**：`system.identifier` 必须唯一，不要复用系统、其他作者或本包已有职业的标识；它的子职业用同一 `system.classIdentifier`。全新子职业也用未被占用的 identifier，避免同名条目互相遮挡。
- **给系统职业加子职业**：只创建子职业及其特性、法术。`classIdentifier` 填目标职业的 `system.identifier`（例如 `wizard`），`source.rules` 与目标职业一致。
- **给其他用户包职业加子职业**：同样只创建子职业，`classIdentifier` 指向那门职业的标识。不复制那门职业进自己的包，不改对方的职业文档，不写对方的模块。

主职业无论来自系统包还是他人的包，都不放进 `sourceUuids`；工具把它当外部依赖，目标职业所在的来源需要在战役里已启用（内置来源开着，或那门职业所在的用户包已选包）。

发布并选包后，任意来源的匹配职业都能在车卡器里选到这门子职业。自定义法术要进入该职业的法术列表，用 `flags.<moduleId>.spellClasses` 写目标职业的 identifier。

子职业、它的特性和法术都要写上目标职业的规则版本（`system.source.rules`，例如 `"2024"`）。漏写时回读可能把正确发布的 2024 内容误报成 `partial`（法术列表检查没通过）：先补字段，再用同一 `moduleId` 发布一次即可，不要另建包。

自己发布的内容只写进自己的 `moduleId`（缺省 `homebrew-<campaignId>`）。不要写他人的模块（第三方内容包、汉化包等），也不要为绕过来源限制去复制职业、改包名或把内容直接写进 Actor。

```js
map_builder_source_attach({
  sourceUuids: ["Item.<子职业id>", "Item.<法术id>"],
  title: "星轨学派",
})
```

## 调用方式（奥法地图 / mtcompat）

```js
map_builder_source_attach({
  sourceUuids: ["Item.<职业id>", "Item.<子职业id>", "Item.<法术id>"],
  title: "灰烬秘法",
})
```

- `sourceUuids` 只放本次要公开的**根** Item（1..20 个）。依赖由工具推导，不要逐项列举玩家看不到的内部特性。
- `moduleId` 可省略，缺省 `homebrew-<campaignId>`；不要自带 `user-` 前缀。
- `title` 可省略；`version` 可省略，由工具/Map 按同合集已有版本决定。
- 同一次发布多个根（例如职业 + 多个子职业）传同一个调用；不要拆成多次导入。
- 同 `moduleId` 的后续发布会增量合并旧条目并保留未涉及的旧条目；不要为“更新”另建 moduleId。

### 什么时候用 dryRun

`dryRun: true` 只返回结构化计划（digest、根/依赖数量、曝光、目标 pack、素材、coverage、issues），零写入、不返回 dump/base64。

由你自己判断是否先 dry run：首次发布、依赖多、素材多、身份/法术列表标注不确定时先用 dryRun；计划 clean 后再正式发布。没有人工审批步骤，也不要向用户询问技术参数。

dry run 中 `issues.errors` 必须为空才继续；`issues.warnings` 要如实转述，例如某项自动化不会被发布链路验证。

## 标准 Foundry（`/game`）分支：世界 Item → 玩家可见合集包

本地 Foundry 没有奥法地图大厅。**不要**调用 `foundry_open` 去云端，也不要在本地 Foundry 上调 `map_builder_source_attach` 或假设存在 `builder-source-attach` 这类改写世界数据的命令；正确做法是在浏览器里直接创建/维护一个**玩家可见的世界 Item 合集包**并导入世界 Item：

```js
const pack = game.packs.get("world.homebrew-builder")
  ?? await foundry.documents.collections.CompendiumCollection.createCompendium({
    label: "自定义车卡资源",
    name: "homebrew-builder",
    type: "Item",
    package: "world",
    ownership: { PLAYER: "OBSERVER", ASSISTANT: "OWNER" },
  });
// NOTE: Compendium ownership MUST use string keys ("OBSERVER"/"OWNER"/"NONE"), NEVER numeric 2!
```

要点：

1. **先创建子职业 `ItemGrant` 引用的特性/法术世界 Item**。`ItemGrant` advancement 的 `configuration` 必须是合法的 dnd5e v5 结构：`{ items: [{ uuid: "Item.<featId>", optional: false }], optional: false, spell: null }`，`level` 是整数（如 `3`），`value: {}` 必填——否则 `relevantLevel` 会抛错。
2. 用上面的代码创建/复用 `world.homebrew-builder` 包，`ownership` 的键必须是字符串 `"OBSERVER"`/`"OWNER"`/`"NONE"`，**绝不能写数字 `2`**。
3. 导入世界特性与子职业 Item：`await pack.importDocument(item)`（对每个要发布的根与依赖 Item 执行）。
4. 若 `ItemGrant` 的 `uuid` 仍指向 `Item.<featId>`（世界 Item），导入后改为指向 `Compendium.world.homebrew-builder.Item.<id>`（保持 `_id` 一致即可自动解析，也可按导入回传的 `_id` 显式改写）。
5. 用 `foundry_advancement_plan` 校验 3 级子职业选择可见（`subclass-uuid` 候选池应包含新子职业），并回读包内文档数与 `ownership`。候选池确认后直接收工汇报，**不要**在世界里新建临时测试角色跑升级验收。

```js
// 完整示例（browser_evaluate）
(async () => {
  const pack = game.packs.get("world.homebrew-builder")
    ?? await foundry.documents.collections.CompendiumCollection.createCompendium({
      label: "自定义车卡资源", name: "homebrew-builder", type: "Item", package: "world",
      ownership: { PLAYER: "OBSERVER", ASSISTANT: "OWNER" },
    });
  const roots = ["Item.<subclassId>", "Item.<featId>", "Item.<spellId>"];
  const imported = [];
  for (const uuid of roots) {
    const doc = await fromUuid(uuid);
    if (!doc) continue;
    const [out] = await pack.importDocument(doc);
    imported.push({ from: uuid, to: out.uuid });
  }
  return { packId: pack.collection, count: pack.index.size, imported };
})()
```

## 回执四态（mtcompat）

- `completed`：导入无条目/素材失败、所有必需 pack 已加入战役、回原 play 后回读通过。回执里的 `published.uuidMap`、`campaign.attachedPackIds`、`verification` 才是对账依据。
- `partial`：导入或选包已开始但未全部成功。带 `jobId`、完成阶段、实际 packIds 和 `entryFailures`/`assetFailures`。
- `indeterminate`：导航、超时或页面中断导致结果未知。带 `operationRef`，可能带 `jobId`。
- `rejected`：写入前失败，带 `code/issues`；不会产生合集或选包变更。发布前会再规划一次比对 digest，世界 Item 在规划后被改动时返回 `TARGET_CHANGED` 且零写入，先重新 dryRun 再重试。

条目/素材失败、选包未完成或回读失败都不得当成 `completed` 汇报。

## partial / indeterminate 对账

1. **不重放本工具**，也不要换 `map_page_eval`、裸 REST 或重新上传 ZIP。
2. 有 `jobId` 时先用 `map_lobby_import_job({ jobId, action: "status" })` 等到终态，读 report/failures。
3. 选包问题用 `map_api_call` 的 `lobbyCampaignPacksGet` 重新读取；revision 漂移只重读选包，不重跑导入。
4. 需要继续修复时，先根据实际状态决定是补发内容还是只补选包；不要盲目再调一次本工具。
5. 回执里的 `navigation.returnedToPlay=false` 时，先 `foundry_open({url: returnPlayUrl})` 回原战役再继续。

## 页面与边界

- 不接触 Keycloak 账号、密码、验证码或 token；登录由用户在右侧面板完成。
- 大厅页与登录页不做 `map_page_eval`、`browser_evaluate` 或裸导航；play↔lobby 往返只用 typed 通道（`map_lobby_return({})` 与 `foundry_open`）。
- 不把 dump、文档全文、base64、素材字节或本机路径写进对话、报告或文件。
- 写操作沿用 App 现有统一写入门；被拒绝即零写入，不重试。

## 验收边界

- 工具回原 play 后会先用 typed `worldInfo` 确认同一战役的 `game.ready`，再执行回读；未就绪时结果是 `partial`，不会把大厅或登录页当 ready play。
- 工具回读覆盖：用户包注册、根 UUID 解析、identity 候选（class/subclass/race/background 按 `_id + pack` 进入 `listChoices`）、可选择专长候选、法术选项与职业法术过滤（按 dump 中全部 spell 文档和 `spellClasses`）、内部引用闭包；读面失败会明确标 `readback: failed`。不覆盖真实玩家建卡、升级、战斗或刷新持久化。
- 世界里看得到 Item、合集导入成功、统一写入门放行，都不是“玩家已能选择并使用”。
- 回读只证明本次发布的内容进入了候选与法术检查；给系统或他人包职业加的子职业是否在该职业下真实可选，属于车卡器的跨来源匹配结果，需要真实玩家验收，不由本回执证明。
- 最终报告写清实际发布的 moduleId/version、pack、根 UUID、未覆盖项和失败项，不把 `partial` 写成完成。
- 发布后要验证玩家侧时，另走真实账号验收；没有执行就明确写“未执行”。

## 参考

- `references/userpack-data-spec.md`：五种 advancement 根 Item、法术列表、装备组、CoC 技能/职业、素材与引用闭包、发布前检查。

---

<!-- target adapter: cli -->

## 领域速查

- 命令：`content-5e-fetch`、`dsl-compile`、`pack-build`（5e.tools 1–20 级职业/法术 DSL 自动化打包，见 `references/dsl-authoring-cheatsheet.md`）、`actor-grant-items`、`image-apply`、`page-eval --script-file`、`builder-source-attach`（Foundry 与奥法地图双端通用）。
- 世界 Item 绑定 dnd5e 活动：`system.activities` 是 16 位 ID 键控对象（`attack`/`save` + `ActiveEffect statuses`/`reaction`/`utility`），见 `references/dnd5e-activity-eval.md`。
- Journal：`ownership: { default: 0 }` 私有 / `{ default: 2 }` 玩家 handout（无剧透）；**多页循环单页创建**；`text.content` 为 HTML；`@UUID[Actor.<id>]{显示名}`。
- `builder-source-attach --json-file attach.json --yes`：本地 Foundry 建 `world.homebrew-builder` 世界 Item 合集包（ownership 字符串键）；mtcompat 走大厅发布。
