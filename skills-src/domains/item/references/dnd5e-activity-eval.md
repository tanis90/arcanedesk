# dnd5e v5 `system.activities` 与 `appliedEffects` 最小结构速查

`system.activities` 是 dnd5e 5.x 的 `ActivityCollection`：**16 位 ID 键控对象**（`{ "<16-char-id>": { _id, type, ... } }`），不是数组。
- **活实例读取注意**：运行态 `item.system.activities` 是类 `Map` 集合，`Object.keys(item.system.activities)` 返回空数组 `[]`！回读验收一律读 `item.toObject().system.activities` 或 `Array.from(item.system.activities.values())`。
- **脚本返回值铁律**：在 `browser_evaluate` / `map_page_eval` / `page-eval` 中，**永远只 `return` 纯标量/纯 JSON 摘要对象**（如 `{ id: actor.id, items: actor.items.map(i => i.name) }`），绝不要直接 `return actor` 或活 `Document` 实例（会触发结构化克隆序列化报错白耗一步重试）。

在创建或补丁自建怪物动作、武器、专长或法术 Item 时，直接套用下面经过 dnd5e 5.3 验证的最小模板，无需先翻十几份合集文档逆向。

## 1. 武器/天生武器攻击（`type: "weapon"` + `attack` 活动）——防属性加值双算！

**关键坑位**：`type: "weapon"` 条目的基础伤害骰住在 `system.damage.base`，且 `attack` 活动的 `damage.includeBase` 默认为 `true`，会自动加上一次对应的属性调整值（如 `STR +5`）。
- **正确做法（推荐）**：`system.damage.base.bonus` **留空 `""`**，`attack.ability: "str"`（或 `"dex"`），`attack.flat: false`——系统自动算出命中 `STR + PB`、伤害 `骰子 + STR`，**绝不要再往 `base.bonus` 填 `"+5"`**（否则伤害会被双算成 `+10`！）。
- 若要完全脱离属性与熟练度硬写死命中 `+8`、伤害 `3d6+5`：才设 `attack.flat: true, attack.bonus: "8"`，并把伤害写在 `activity.damage.parts` 且设 `activity.damage.includeBase: false`。

```js
const atkId = foundry.utils.randomID();
const [slam] = await actor.createEmbeddedDocuments("Item", [{
  name: "腐木猛击",
  type: "weapon",
  img: "icons/weapons/clubs/club-wooden- gnarled.webp",
  system: {
    type: { value: "natural", baseItem: "" },
    equipped: true,
    proficient: 1,
    range: { reach: 10, units: "ft" },
    damage: {
      base: { number: 2, denomination: 8, bonus: "", types: ["bludgeoning"] },
    },
    activities: {
      [atkId]: {
        _id: atkId,
        type: "attack",
        name: "腐木猛击",
        activation: { type: "action", value: 1, condition: "" },
        attack: { ability: "str", bonus: "", flat: false, type: { value: "melee", classification: "weapon" } },
        damage: {
          includeBase: true,
          parts: [
            // 附加异种伤害段（如额外 1d6 黯蚀）放这里；无附加段则留空数组 []
            { number: 1, denomination: 6, bonus: "", types: ["necrotic"] },
          ],
        },
        range: { value: 10, units: "ft" },
      },
    },
  },
}]);
```

## 2. 豁免 + 充能 + 状态自动挂载（`save` + `Item.effects` 引用闭环）

**关键坑位**：在 dnd5e 5.x 中，豁免失败自动挂状态（聊天卡出 Apply Effects 按钮）由**两处 `_id` 配对闭环**组成：
1. 条目顶层的 **`effects` 数组**存放完整 `ActiveEffect`（`_id: effectId, transfer: false, statuses: ["restrained"]`）；
2. `system.activities[saveId].effects` 只放**引用条目** `[{ _id: effectId, onSave: false }]`（`onSave: false` 表示仅豁免失败时生效）。

```js
const saveId = foundry.utils.randomID();
const effectId = foundry.utils.randomID();
const [web] = await actor.createEmbeddedDocuments("Item", [{
  name: "蛛网喷吐",
  type: "feat",
  img: "icons/magic/nature/web-spider-white.webp",
  effects: [{
    _id: effectId,
    name: "蛛网束缚",
    img: "icons/magic/nature/web-spider-white.webp",
    transfer: false,
    disabled: false,
    duration: { rounds: 1, turns: 0 },
    statuses: ["restrained"],
    changes: [],
  }],
  system: {
    uses: {
      spent: 0,
      max: "1",
      recovery: [{ period: "recharge", formula: "5", type: "recoverAll" }], // 充能 5–6
    },
    description: { value: "<p>20 尺半径内的敌对生物须进行 DC 15 敏捷豁免，失败受到 3d6 强酸伤害并陷入束缚。</p>" },
    activities: {
      [saveId]: {
        _id: saveId,
        type: "save",
        name: "蛛网喷吐（充能 5–6）",
        activation: { type: "action", value: 1, condition: "" },
        consumption: {
          targets: [{ type: "itemUses", value: "1", target: "" }],
          scaling: { allowed: false, max: "" },
        },
        save: { ability: ["str"], dc: { calculation: "", formula: "15" } },
        damage: {
          onSave: "half",
          parts: [{ number: 3, denomination: 6, bonus: "", types: ["bludgeoning"] }],
        },
        range: { value: 60, units: "ft" },
        target: {
          template: { type: "radius", size: "20", units: "ft", contiguous: false, count: "" },
          affects: { type: "creature", count: "", special: "" },
        },
        effects: [{ _id: effectId, onSave: false }],
      },
    },
  },
}]);
```

- `save.dc` 写固定数值 DC 时设 `calculation: ""` + `formula: "15"`（不要写 `"flat"`，否则 dnd5e 5.3 会回退到默认施法 DC）；按施法属性自动计算时设 `calculation: "spellcasting"`；`save.ability` 必须是数组（如 `["dex"]`、`["con"]`）。
- 常用原生状态 ID（`statuses`）：`"restrained"`、`"prone"`、`"poisoned"`、`"grappled"`、`"frightened"`、`"charmed"`、`"blinded"`、`"stunned"`、`"paralyzed"`。

## 3. 反应与通用特性活动（`reaction` / `utility` / 反应反击）

- 不含攻击检定的护盾/减伤/增益反应用 `type: "utility"`（或 `"heal"` / `"damage"`）配 `activation: { type: "reaction", value: 1, condition: "受到攻击命中时" }`；
- 含反击检定的反应直接用 `type: "attack"` 配 `activation: { type: "reaction", value: 1, condition: "..." }`。

```js
const reactId = foundry.utils.randomID();
await actor.createEmbeddedDocuments("Item", [{
  name: "盾牌格挡反击",
  type: "feat",
  img: "icons/skills/melee/shield-block-gray-yellow.webp",
  system: {
    description: { value: "<p>当 10 尺内盟友或自身受到近战攻击后，以反应发动一次反击。</p>" },
    activities: {
      [reactId]: {
        _id: reactId,
        type: "attack",
        name: "盾牌格挡反击",
        activation: { type: "reaction", value: 1, condition: "10 尺内受到近战攻击时" },
        attack: { ability: "str", bonus: "", flat: false, type: { value: "melee", classification: "weapon" } },
        // classification: "weapon" + attack.ability 非空时，dnd5e 5.x 会自动向 parts[0] 加一次属性修正，故 parts[0].bonus 留空 "" 防双算
        damage: { includeBase: false, parts: [{ number: 2, denomination: 6, bonus: "", types: ["bludgeoning"] }] },
        range: { value: 10, units: "ft" },
      },
    },
  },
}]);
```

- 向既有 Item 补充活动时，先 `const prev = item.toObject().system.activities ?? {};` 合并原键再 `item.update({ "system.activities": { ...prev, [newId]: ... } })`，不覆盖已有活动。
- 消耗法术位的特性：`consumption.targets: [{ type: "spellSlots", target: "1", value: "1" }]`（或物品充能 `type: "itemUses"`）。

## 4. 子职业 `ItemGrant` 与附魔/护盾增益特性（`utility` + `ActiveEffect.changes`）最小结构

常见职业/子职业增益特性（如奖励动作开启临时护甲加值或武器附加元素伤害）直接用 `utility` 活动配非常驻 `ActiveEffect`（`transfer: false`），常用 dnd5e 原生 `changes` 键名无需反查 Schema：
- 护甲等级加值：`{ key: "system.attributes.ac.bonus", mode: 2, value: "+2" }`（`mode: 2` 为 `ADD`；不要改派生字段 `ac.value`）
- 近战/远程武器附加伤害：`{ key: "system.bonuses.mwak.damage", mode: 2, value: "+1d6[fire]" }`、`{ key: "system.bonuses.rwak.damage", mode: 2, value: "+1d6[fire]" }`（伤害类型写在方括号内，如 `[radiant]`、`[cold]`、`[lightning]`）

```js
const utilId = foundry.utils.randomID();
const buffEffectId = foundry.utils.randomID();
const feat = await CONFIG.Item.documentClass.create({
  name: "符文炽甲",
  type: "feat",
  effects: [{
    _id: buffEffectId,
    name: "符文炽甲",
    transfer: false,
    disabled: false,
    duration: { rounds: 10, seconds: 60 },
    changes: [
      { key: "system.attributes.ac.bonus", mode: 2, value: "+1" },
      { key: "system.bonuses.mwak.damage", mode: 2, value: "+1d6[fire]" },
      { key: "system.bonuses.rwak.damage", mode: 2, value: "+1d6[fire]" },
    ],
  }],
  system: {
    type: { value: "class", subtype: "" },
    uses: { spent: 0, max: "@attributes.prof", recovery: [{ period: "lr", type: "recoverAll" }] },
    activities: {
      [utilId]: {
        _id: utilId,
        type: "utility",
        activation: { type: "bonus", value: 1, condition: "" },
        consumption: { targets: [{ type: "itemUses", value: "1", target: "" }], scaling: { allowed: false, max: "" } },
        duration: { value: "1", units: "minute" },
        target: { affects: { type: "self" } },
        effects: [{ _id: buffEffectId }],
      },
    },
  },
});

const advId = foundry.utils.randomID();
const advancement = {
  [advId]: {
    _id: advId,
    type: "ItemGrant",
    title: "符文剑士特性",
    level: 3,
    configuration: {
      items: [{ uuid: feat.uuid, optional: false }],
      optional: false,
      spell: null,
    },
    value: {},
  },
};
await subclass.update({ "system.advancement": advancement });
```

- `level` 为整数；`configuration.items[].uuid` 指向真实存在的世界/合集 Item UUID（发布进世界合集包后同步更新为包内 `Compendium.<pack>.Item.<id>` UUID 以保证跨卡闭环）；`value: {}` 必填。

## 5. 一次纯 JSON 验收回读模板

```js
const raw = actor.toObject();
return {
  actorUuid: actor.uuid,
  hp: raw.system.attributes?.hp,
  ac: actor.system.attributes?.ac?.value,
  cr: raw.system.details?.cr,
  dr: raw.system.traits?.dr?.value,
  items: raw.items.map(it => ({
    name: it.name,
    type: it.type,
    equipped: it.system?.equipped ?? null,
    effects: (it.effects ?? []).map(e => ({ id: e._id, statuses: e.statuses })),
    activities: Object.values(it.system?.activities ?? {}).map(a => ({
      id: a._id,
      type: a.type,
      activation: a.activation?.type,
      effectRefs: a.effects,
    })),
  })),
};
```
