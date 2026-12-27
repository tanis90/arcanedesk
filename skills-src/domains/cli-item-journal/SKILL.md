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
