# dnd5e 5.x Actor 默认字段与坑位速查

供 `arcane-actor` 的在建/改卡、NPC 建档、`advance` 与原生 Document API 路径使用。原则：**最小必要输入 → 一次写入 → 一次 read-back**；不要为了确认系统默认值去翻 dnd5e 源码。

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

## 2. 固定 AC：`system.attributes.ac.calc = "flat"`

原卡 AC 与系统计算不符（天生护甲、模组特例、非标准装备）时：

```js
dnd5e: { ac: { calc: "flat", flat: 16 } }
```

改 `flat` 后回读 `system.attributes.ac.value` 确认；改回系统计算用 `calc: "default"`（或删除 `flat`/`calc` 覆盖）。

## 3. NPC 建档速查

```js
foundry_actor_create({
  source: { kind: "blank", actorType: "npc" },
  name: "教堂守卫",
  dnd5e: {
    abilities: { str: 14, dex: 12, con: 13, int: 10, wis: 11, cha: 8 },
    hp: { value: 22, max: 22 },
    ac: { flat: 13 },
    movement: { walk: 30, units: "ft" },
    spellcasting: "wis",
    spells: { spell1: { value: 2, max: 2 } },
  },
})
```

- NPC 穿戴的武器/护甲要 `equipped: true`，否则卡面不显示已装备、不会叠加 AC：

```js
await actor.updateEmbeddedDocuments("Item", items.filter(i => ["weapon", "equipment"].includes(i.type)).map(i => ({ _id: i.id, "system.equipped": true })));
```

- NPC 技能熟练：`dnd5e: { skills: { per: { value: 1 }, stl: { value: 1 } } }`（只写 `value`，不写 `ability`）。
- NPC 豁免熟练：`abilities: { con: { proficient: 1 } }` 或通过 `system.abilities.<key>.proficient`。
- 施法 NPC：`system.spells.spellN.{value,max}` 与 `system.attributes.spellcasting` 一起写；法术 Item 用 `foundry_actor_grant_items` 或 `actor.createEmbeddedDocuments("Item", ...)` 授予，`system.prepared` 保持合集默认值。
- 感官/抗性/免疫等怪物固有特性族以完整 stat block 为准；怪物挂玩家职业等级时回执 `preservation.changed` 为空即原卡保留。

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
