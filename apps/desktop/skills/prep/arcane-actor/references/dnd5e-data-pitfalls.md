# dnd5e 5.x Actor 默认字段与坑位速查

供 `arcane-actor` 在建/改卡、NPC 建档、`advance` 与原生 Document API 路径使用。原则：**最小必要输入 → 一次写入 → 一次 read-back**；不要为了确认系统默认值去翻 dnd5e 源码。

## 1. 默认字段由系统负责

创建或更新 Actor 时，下面这些是 Foundry/dnd5e 数据模型的系统职责；没有用户或 spec 的明确值就不要传：

| 字段/问题 | 默认动作 | 只有何时才写 |
|---|---|---|
| `system.skills.<key>.ability` | 省略；`CONFIG.DND5E.skills` 会初始化技能对应属性，不要根据主属性或名称猜测映射 | 用户要求替代属性，或来源文档明确给出合法覆盖；写后回读每个被选择技能的最终 `ability`，空值或不符合要求必须修复 |
| `system.tools` 的 key、`art:*` / `vehicle:*` 等 MappingField 结构 | 省略；不要研究或重建 `MappingField` 的初始 key | 用户明确要求某项工具熟练/专精，并且写入后回读确认 |
| `system.attributes.ac` 的派生/默认值 | 省略；让 dnd5e 计算 | spec 明确要求固定 AC 或 flat AC（见 §2） |
| `system.resources`、法术位和 Item 派生 uses | 省略；由系统和导入的原生 Item 初始化 | spec 明确要求具体资源数值；只写要求的槽位/资源并回读 |
| NPC 与 Character 的 HP 派生差异 | 不阅读系统源码猜公式；按 Actor 类型创建，读取实际结果 | spec 明确 HP 时写 `system.attributes.hp.value/max`，然后 read-back |
| `system.attributes.movement.walk` | 未指定时可省略（系统可能得到 0） | spec 或来源明确要求速度时显式写入并回读 |

不要把所有未指定字段都当成安全默认值：最小 NPC 的技能映射和基础 AC 由 dnd5e 初始化，但 **HP 和移动速度可能默认为 0**。用户或来源没有给出时可以省略并报告实际值；用户或 spec 有要求时，必须显式写入并回读 `system.attributes.hp` 和 `system.attributes.movement.walk`。

## 2. 固定 AC 与 `SetField` 抗性/免疫/语言读写坑位

- **固定 AC（天生护甲 / 怪物面板固定值，显式设 `ac.calc: "flat"`）**：

```js
dnd5e: { ac: { calc: "flat", flat: 16 } }
// 或在原生 actor.update 中：
"system.attributes.ac": { calc: "flat", flat: 16 }
```

- **`SetField`（`traits.dr/di/dv/ci/languages.value`）写数组、读 `Set`**：
  - **写入时传普通字符串数组**：`"system.traits.dr.value": ["bludgeoning", "piercing"]`、`"system.traits.ci.value": ["charmed", "frightened"]`、`"system.traits.languages.value": ["common", "sylvan"]`；
  - **运行态读取时它是 JS `Set`**（没有 `.includes()`！）：一律用 `Array.from(actor.system.traits.dr.value)` 或 `actor.toObject().system.traits.dr.value` 回读，不要调 `actor.system.traits.dr.value.includes(...)` 导致报错重试；
  - **裸 JS 返回值只回纯 JSON 摘要**，绝不要 `return actor` 活实例。

## 3. NPC 建档速查（含施法者等级 `spell.level` 与故事传记 `biography`）

```js
foundry_actor_create({
  source: { kind: "blank", actorType: "npc" },
  name: "教堂守卫",
  dnd5e: {
    abilities: { str: 14, dex: 12, con: 13, int: 10, wis: 11, cha: 8 },
    hp: { value: 22, max: 22 },
    ac: { flat: 13 },
    movement: { walk: 30, units: "ft" },
  },
})
```

- **施法 NPC 必补 `attributes.spell.level` 与匹配 `details.cr`**：
  NPC 不挂玩家职业 Item，若只写 `spells.spell1..3` 而漏写 `system.attributes.spell.level`，施法者等级默认为 `0`（戏法伤害骰不会按 5 级/11 级升档！），且 `details.cr` 默认 `0` 时熟练加值固定 `+2`。建 N 级施法 NPC（如 5 级宿敌法师）时，一次 `actor.update` 同步写齐：

```js
await actor.update({
  "system.attributes.spellcasting": "int",
  "system.attributes.spell.level": 5,
  "system.details.cr": 5, // 或 spec 指定 CR（5..8 对应熟练加值 +3）
  "system.spells.spell1": { value: 4, max: 4, override: 4 },
  "system.spells.spell2": { value: 3, max: 3, override: 3 },
  "system.spells.spell3": { value: 2, max: 2, override: 2 },
});
```

- **NPC 穿戴的武器/护甲置 `equipped: true`**（否则卡面不显示已装备、护甲不计入 AC）：

```js
await actor.updateEmbeddedDocuments(
  "Item",
  actor.items.filter(i => ["weapon", "equipment"].includes(i.type)).map(i => ({ _id: i.id, "system.equipped": true }))
);
```

- **故事/模组 NPC 传记同步（`details.biography.value`）**：从模组文本拆解重要 NPC 并与 DM 日志互链（`@UUID[Actor.<id>{姓名}]`）时，同步往 `system.details.biography.value` 写入简明 HTML 身份、外观与动机摘要（不留空白角色传记页）。
- **NPC 技能与豁免熟练**：技能只写 `"system.skills.arc.value": 1`（`2` 为专精，不写 `ability`）；豁免写 `"system.abilities.int.proficient": 1`。

## 4. Character 预设卡/手工字段速查（仅 DM 确认后）

以下只在默认 advance 结果与模组卡不一致、DM 评审后明确要直接改卡时用：

```js
await Actor.create({ name, type: 'character', folder: folderId, system: {
  abilities: { str: { value: 8 }, /* … */ },
  attributes: { hp: { value: 10, max: 10, formula: '1d8+2' },
    spellcasting: 'int',
    init: { bonus: '2' },
    ac: { calc: 'flat', flat: 15 }
  },
  traits: { languages: { value: ['common','infernal'], custom: '盗贼黑话' },
    dr: { value: ['fire'] },
    senses: { darkvision: 60, units: 'ft' } },
  currency: { gp: 24 },
  spells: { spell1: { value: 2, override: 2 } }
} });
```

技能熟练/专精：`'system.skills.slt.value': 1`（熟练）/`2`（专精）；豁免：`'system.abilities.int.proficient': 1`。角色不挂任何 class item 时 level=0、`attributes.prof` 算成 1，需挂原生职业条目让熟练加值正确。

## 5. 授予与图片

- 法术/装备批量查找用 `foundry_compendium_browse` 的 `names` 模式；`uuids` 模式只用于语义选择与异常对账。
- 授予条目一律从 compendium 文档拷贝 `toObject()`，按来源去重；同来源已存在回执记 `skippedExisting`。
- 图片统一 `foundry_image`（`sourcePath` 或已有 `dataPath`）；`syncPlacedTokens:true` 同步存量 Token。只改单一图像字段时先不带 `targetUuid` 上传拿 `dataPath`，再原生只改该字段。
- 普通修改（改名/加法术/升级/改属性）不触碰 `img`、`prototypeToken.texture.src`、`prototypeToken.ring.subject.texture` 和存量 Token 的 `texture.src`。

## 6. 场景切图与 Token 速查

- `foundry_scene_apply` 背景用 Data 相对路径或裸 HTTPS（mtcompat）；update 前先 `foundry_scene_get` 拿 readRef。
- 隐藏 Token：`hidden: true`；大型怪：`width/height: 2`。
- 写超时/结果不确定时先查世界现状再决定，不盲目重放。
