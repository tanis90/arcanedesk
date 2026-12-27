# 机制 DSL 速查表（`cleanRoomFeature` / `cleanRoomSpell` 一页通）

> **严禁用 `grep`/`powershell`/`read` 翻找编译器源码（用户环境无源码目录）**；本速查表已涵盖全部常用原语，不确定时直接调一次 `dsl_compile`（CLI：`arcanedesk-cli dsl-compile`）看结构化 `diagnostics.fixHint` / `allowedValues` 即可 1 轮修正。

传给 `dsl_compile`（CLI：`dsl-compile`，`items[].dslSource`）与 `pack_build`（CLI：`pack-build`，`dslOverrides[].dslSource`）的每一项都是**自包含 ESM 模块源码**：从 `"@arcanedesk/spell-compiler/dsl"` 按需 `import` 原语，并用 `export default cleanRoomFeature({...})` 或 `export default cleanRoomSpell({...})` 导出定义。

## 5 条黄金铁律（防 99% 编译报错）

1. **`id` 必须与目标条目 `identifier` 逐字一致**：必须原样照抄 `content_5e_fetch`（CLI：`content-5e-fetch`）返回的 `identifier`（如 `"second-wind"`、`"action-surge"`、`"thunderwave"`），否则 `dslOverrides` 无法匹配合并。
2. **纯数据 DSL，严禁出现 Foundry / Midi-QOL / DAE 裸字符串**：禁止写 `"@mod"`、`"@item"`、`"system.attributes.ac.value"`、`"flags.midi-qol..."`、`"mwak"`/`"rwak"`/`"msak"`/`"rsak"` 或原生 ActiveEffect 的 `key`/`mode`！属性、熟练、等级与特质骰一律用值表达式：`spellcastingModifier()`、`abilityModifier("wis")`、`proficiencyBonus()`、`classLevel("fighter")`、`scaleValue("fighter", "combat-superiority-dice")`；固定数值在公式与修饰器中一律包 `constant(n)`（如 `grantArmorClassBonus(constant(2))`）。
3. **`support` 契约严守 `full` / `simplified` 配对**：机制 100% 覆盖写 `{ level: "full", omissions: [] }`；凡有叙事或边缘条件交由 DM 裁定，写 `{ level: "simplified", omissions: ["简述交由 DM 裁定的条款"] }`（**`"simplified"` 的 `omissions` 必须非空！** `"full"` 的 `omissions` 必须为空数组 `[]`）。
4. **`whileSpellActive()` 与 `contract.lifetime` 必须匹配**：只有 `contract.lifetime` 非瞬时（如 `spellLifetime(duration(1, "minutes"))`、`concentration(duration(1, "minutes"))`、`featureLifetime(duration(1, "minutes"))`）时，Effect 才能用 `lifecycle: whileSpellActive()`。若契约是 `instant()`，Effect 必须显式指定 `lifecycle: duration(1, "rounds")` 或 `untilTrigger(trigger("turn-end", { subject: "effect-target" }))`。
5. **豁免必填 `onSave`（非施法属性 DC 用 `dc: { calculation: "str" }`），且“仅豁免失败才挂状态/推拉”必须拆成两条 `rule`**：**`operation("saving-throw", { id, target, ability: ["wis"], onSave: "negates" | "half" | "none", dc? })` 中 `onSave` 必填（纯状态豁免填 `"negates"`，减半伤害填 `"half"`）！** 缺省 `dc` 自动取施法 DC；武技/职业特性按 `8 + 熟练加值 + 属性调整值` 算 DC 时直接传 **`dc: { calculation: "str" }`（或 `"dex"|"con"|"int"|"wis"|"cha"`）**，固定数值 DC 传 `dc: { calculation: "flat", formula: 15 }`（禁止把 `add(...)` 值表达式直接传给 `dc`）。在 `action-used` 规则里执行 `"saving-throw"`（及 `onSave: "half"` 的伤害）；再**单独建第二条规则** `on: trigger("operation-outcome", { operationId: "cast:save", outcome: "failure" }), targets: [eventTarget("target:fail")]`，在里面执行 `"apply-artifact"` 或 `"move-token"`（放同一条规则会导致豁免成功也挂上状态！）。

## 6 套即抄即用最小模板

### 模板 1：主动自疗 / 短休资源职业特性（如回气 `second-wind`）

```js
import {
  add, classLevel, cleanRoomFeature, consumeUses, dice,
  featureContract, graphFragment, operation, publicAction, rule, self, trigger,
} from "@arcanedesk/spell-compiler/dsl";

export default cleanRoomFeature({
  id: "second-wind",
  contract: featureContract({
    ruleset: "2014",
    uses: { max: 1, recovery: [{ period: "sr" }] },
    primaryActionId: "use",
  }),
  support: { level: "full", omissions: [] },
  fragments: [
    graphFragment({
      id: "second-wind-graph",
      actions: [publicAction("use", "Second Wind", { activationType: "bonus" })],
      rules: [
        rule({
          id: "use-second-wind",
          on: trigger("action-used", { actionId: "use" }),
          targets: [self("target:self")],
          do: [
            consumeUses(1),
            operation("healing", {
              id: "use:heal",
              target: "target:self",
              formula: add(dice(1, 10), classLevel("fighter")),
              healingTypes: ["healing"],
            }),
          ],
        }),
      ],
    }),
  ],
});
```

### 模板 2：附赠动作自身增益 + 武器命中附伤特性

```js
import {
  cleanRoomEffect, cleanRoomFeature, constant, consumeUses, dice, duration,
  featureContract, featureLifetime, grantArmorClassBonus, graphFragment,
  operation, proficiencyBonus, publicAction, rule, self, trigger, weaponHitDamageRider,
} from "@arcanedesk/spell-compiler/dsl";

export default cleanRoomFeature({
  id: "sacred-aegis",
  contract: featureContract({
    ruleset: "2014",
    lifetime: featureLifetime(duration(1, "minutes")),
    uses: { max: proficiencyBonus(), recovery: [{ period: "lr" }] },
    primaryActionId: "activate",
  }),
  support: { level: "full", omissions: [] },
  fragments: [
    graphFragment({
      id: "sacred-aegis-graph",
      actions: [publicAction("activate", "Sacred Aegis", { activationType: "bonus" })],
      artifacts: [
        cleanRoomEffect("sacred-aegis-buff", {
          host: "actor",
          scope: "source",
          identityKeys: ["sourceUuid"],
          reapply: "replace",
          name: "Sacred Aegis",
          lifecycle: duration(1, "minutes"),
          modifiers: [
            grantArmorClassBonus(constant(2)),
            weaponHitDamageRider(dice(1, 6), "radiant"),
          ],
        }),
      ],
      rules: [
        rule({
          id: "activate-sacred-aegis",
          on: trigger("action-used", { actionId: "activate" }),
          targets: [self("target:self")],
          do: [
            consumeUses(1),
            operation("apply-artifact", {
              id: "activate:buff",
              artifactId: "sacred-aegis-buff",
              target: "target:self",
            }),
          ],
        }),
      ],
    }),
  ],
});
```

### 模板 3：常驻被动特性（抗性 / 黑暗视觉，无主动动作）

```js
import {
  cleanRoomEffect, cleanRoomFeature, constant, featureContract,
  grantResistance, graphFragment, manual, minimumSenseRange,
} from "@arcanedesk/spell-compiler/dsl";

export default cleanRoomFeature({
  id: "flameborn-ward",
  contract: featureContract({ ruleset: "2014", primaryActionId: null }),
  support: { level: "full", omissions: [] },
  fragments: [
    graphFragment({
      id: "flameborn-ward-graph",
      actions: [],
      artifacts: [
        cleanRoomEffect("flameborn-ward-passive", {
          host: "actor",
          transfer: true,
          scope: "source",
          identityKeys: ["sourceUuid"],
          reapply: "replace",
          name: "Flameborn Ward",
          lifecycle: manual(),
          modifiers: [
            grantResistance("fire"),
            minimumSenseRange("darkvision", constant(60)),
          ],
        }),
      ],
      rules: [],
    }),
  ],
});
```

### 模板 4：环阶豁免减半伤害 + 失败挂状态法术

```js
import {
  cleanRoomEffect, cleanRoomSpell, consume, dice, duration, eventTarget,
  grantStatus, graphFragment, instant, operation, perSlotAboveBase,
  publicAction, rule, selected, spellContract, spellLifetime, trigger,
} from "@arcanedesk/spell-compiler/dsl";

export default cleanRoomSpell({
  id: "thunderous-blast",
  contract: spellContract({
    ruleset: "2014",
    level: 1,
    school: "evo",
    components: { verbal: true, somatic: true, material: false },
    lifetime: spellLifetime(instant()),
  }),
  emission: { contentVersion: 1 },
  support: { level: "simplified", omissions: ["声响惊动周边生物的叙事后果由 DM 裁定"] },
  fragments: [
    graphFragment({
      id: "thunderous-blast-graph",
      actions: [publicAction("cast", "Thunderous Blast", { activationType: "action" })],
      artifacts: [
        cleanRoomEffect("thunderous-blast-prone", {
          host: "actor",
          scope: "source-target",
          reapply: "replace",
          name: "Knocked Prone",
          lifecycle: duration(1, "rounds"),
          modifiers: [grantStatus("prone")],
        }),
      ],
      rules: [
        rule({
          id: "cast-thunderous-blast",
          on: trigger("action-used", { actionId: "cast" }),
          targets: [selected("target:cast", { min: 1, max: 1, range: 60, kind: "creature" })],
          do: [
            consume(),
            operation("saving-throw", { id: "cast:save", ability: ["con"], target: "target:cast", onSave: "half" }),
            operation("damage", {
              id: "cast:damage",
              target: "target:cast",
              formula: perSlotAboveBase(dice(3, 8), dice(1, 8)),
              damageTypes: ["thunder"],
              onSave: "half",
            }),
          ],
        }),
        rule({
          id: "cast-save-failed",
          on: trigger("operation-outcome", { operationId: "cast:save", outcome: "failure" }),
          targets: [eventTarget("target:fail")],
          do: [
            operation("apply-artifact", {
              id: "fail:apply-prone",
              artifactId: "thunderous-blast-prone",
              target: "target:fail",
            }),
          ],
        }),
      ],
    }),
  ],
});
```

### 模板 5：远程/近战法术攻击 + 升环多发投射物（`attack-roll` + `independentProjectiles`）

```js
import {
  add, cleanRoomSpell, constant, consume, dice, graphFragment,
  independentProjectiles, instant, levelsAboveBase, operation,
  perSlotAboveBase, publicAction, rule, selected, spellContract,
  spellLifetime, trigger,
} from "@arcanedesk/spell-compiler/dsl";

export default cleanRoomSpell({
  id: "searing-rays",
  contract: spellContract({
    ruleset: "2024",
    level: 2,
    school: "evo",
    components: { verbal: true, somatic: true, material: false },
    lifetime: spellLifetime(instant()),
  }),
  support: { level: "full", omissions: [] },
  fragments: [
    graphFragment({
      id: "searing-rays-graph",
      actions: [
        publicAction("cast", "Searing Rays", {
          activationType: "action",
          resolution: independentProjectiles(perSlotAboveBase(constant(3), constant(1))),
        }),
      ],
      rules: [
        rule({
          id: "cast-searing-rays",
          on: trigger("action-used", { actionId: "cast" }),
          targets: [
            selected("target:foe", {
              min: 1,
              max: add(constant(3), levelsAboveBase()),
              range: 120,
              kind: "creature",
            }),
          ],
          do: [
            consume(),
            operation("attack-roll", {
              id: "cast:attack",
              target: "target:foe",
              attack: { source: "spellcasting", range: "ranged" },
            }),
            operation("damage", {
              id: "cast:damage",
              target: "target:foe",
              formula: dice(2, 6),
              damageTypes: ["fire"],
            }),
          ],
        }),
      ],
    }),
  ],
});
```

### 模板 6：武器祝圣/附魔特性与法术（`bonus(allAttackRolls())` vs `cleanRoomWeaponEnchantment` + `ownedItem` + `create-artifact`）

- **重要契约分流**：
  - **带 `consumeUses` 或属性调整值（如 `+CHA` 攻击检定 + Token 发光）的职业特性（6A）**：用 Actor 级 `cleanRoomEffect` + `bonus(allAttackRolls(), abilityModifier("cha"))` + `minimumTokenLight(constant(20), constant(40))`（`dim >= bright >= 0`）！**不要对 `cleanRoomFeature` 使用 `cleanRoomWeaponEnchantment`**（`cleanRoomWeaponEnchantment` 是仅接受法术位 `consume()` 与 `tiers(..., castLevel())` 的法术闭合契约，混入 `consumeUses` 或特性属性表达式会报 `does not match the closed source-owned weapon enchantment contract`）。
  - **装备武器附魔法术（6B，`cleanRoomSpell`）**：用 `cleanRoomWeaponEnchantment` + `grantMagicalWeapon()` + `ownedItem("target:weapon", { itemType: "weapon", equipped: true })` + `operation("create-artifact", ...)`。附魔上的 `weaponAttackAndDamageBonus` / `weaponAttackBonus` / `weaponHitDamageRider` 数值必须包 `tiers([{ minimum: 2, value: constant(1) }, ...])`；搭配非专注载体 `whileArtifact("...-carrier")` 时，`self("source")` 与 `apply-artifact` 的 `target` **必须写字面量 `"source"`**（专注附魔法术直接写 `lifecycle: whileArtifact("concentration")` 即可，无需自建载体）。

```js
// 6A：职业特性给自身攻击加属性调整值 + 点亮 Token（支持 consumeUses）
import {
  abilityModifier, allAttackRolls, bonus, cleanRoomEffect, cleanRoomFeature,
  constant, consumeUses, duration, featureContract, featureLifetime,
  graphFragment, minimumTokenLight, operation, publicAction, rule, self, trigger,
} from "@arcanedesk/spell-compiler/dsl";

export default cleanRoomFeature({
  id: "holy-blade",
  contract: featureContract({
    ruleset: "2024",
    lifetime: featureLifetime(duration(10, "minutes")),
    uses: { max: 1, recovery: [{ period: "sr" }] },
    primaryActionId: "use",
  }),
  support: { level: "simplified", omissions: ["武器临时魔法属性与自由开关光亮由 DM 裁定"] },
  fragments: [
    graphFragment({
      id: "holy-blade-graph",
      actions: [publicAction("use", "Holy Blade", { activationType: "bonus" })],
      artifacts: [
        cleanRoomEffect("holy-blade-buff", {
          host: "actor",
          scope: "source",
          identityKeys: ["sourceUuid"],
          reapply: "replace",
          name: "Holy Blade",
          lifecycle: duration(10, "minutes"),
          modifiers: [
            bonus(allAttackRolls(), abilityModifier("cha")),
            minimumTokenLight(constant(20), constant(40)),
          ],
        }),
      ],
      rules: [
        rule({
          id: "use-holy-blade",
          on: trigger("action-used", { actionId: "use" }),
          targets: [self("target:self")],
          do: [
            consumeUses(1),
            operation("apply-artifact", {
              id: "use:buff",
              artifactId: "holy-blade-buff",
              target: "target:self",
            }),
          ],
        }),
      ],
    }),
  ],
});
```

```js
// 6B：法术给已装备武器附魔 + Token 发光（cleanRoomWeaponEnchantment + ownedItem + create-artifact）
import {
  cleanRoomEffect, cleanRoomSpell, cleanRoomWeaponEnchantment, constant, consume,
  duration, grantMagicalWeapon, graphFragment, minimumTokenLight, operation,
  ownedItem, publicAction, rule, self, spellContract, spellLifetime, tiers,
  trigger, weaponAttackAndDamageBonus, whileArtifact,
} from "@arcanedesk/spell-compiler/dsl";

export default cleanRoomSpell({
  id: "radiant-edge",
  contract: spellContract({
    ruleset: "2024",
    level: 2,
    school: "trs",
    components: { verbal: true, somatic: true, material: false },
    lifetime: spellLifetime(duration(1, "hours")),
  }),
  support: { level: "full", omissions: [] },
  fragments: [
    graphFragment({
      id: "radiant-edge-graph",
      actions: [publicAction("cast", "Radiant Edge", { activationType: "bonus" })],
      artifacts: [
        cleanRoomEffect("radiant-edge-carrier", {
          host: "actor",
          scope: "source",
          identityKeys: ["sourceUuid"],
          reapply: "replace",
          name: "Radiant Edge",
          lifecycle: duration(1, "hours"),
          modifiers: [minimumTokenLight(constant(20), constant(40))],
        }),
        cleanRoomWeaponEnchantment("radiant-edge-weapon", {
          name: "Radiant Edge",
          modifiers: [
            grantMagicalWeapon(),
            weaponAttackAndDamageBonus(
              tiers([
                { minimum: 2, value: constant(1) },
                { minimum: 4, value: constant(2) },
                { minimum: 6, value: constant(3) },
              ]),
            ),
          ],
          lifecycle: whileArtifact("radiant-edge-carrier"),
        }),
      ],
      rules: [
        rule({
          id: "cast-radiant-edge",
          on: trigger("action-used", { actionId: "cast" }),
          targets: [
            self("source"),
            ownedItem("target:weapon", { itemType: "weapon", equipped: true }),
          ],
          do: [
            consume(),
            operation("apply-artifact", {
              id: "cast:carrier",
              artifactId: "radiant-edge-carrier",
              target: "source",
            }),
            operation("create-artifact", {
              id: "cast:enchant",
              artifactId: "radiant-edge-weapon",
              target: "target:weapon",
            }),
          ],
        }),
      ],
    }),
  ],
});
```

### 模板 7：复合法术「主目标攻击 + 命中点周围范围豁免溅射」（`selected` + `eventNeighborhood` 同 `rule`）

当法术先对单个主目标投攻击检定造成伤害，随后无论命中与否以该目标为中心对周围半径内生物触发豁免与二次伤害时，**在同一个 `rule` 的 `targets` 里并列声明 `selected` 与 `eventNeighborhood(..., { anchor: "target", radius, units: "ft", includeAnchor: true, kind: "creature" })`**，并在同一个 `do` 数组里依次写出攻击+伤害与范围豁免+伤害（编译器会自动拆分为主攻击活动与溅射豁免跟进活动）：

```js
import {
  cleanRoomSpell, consume, dice, eventNeighborhood, graphFragment, instant,
  operation, perSlotAboveBase, publicAction, rule, selected, spellContract,
  spellLifetime, trigger,
} from "@arcanedesk/spell-compiler/dsl";

export default cleanRoomSpell({
  id: "shard-burst",
  contract: spellContract({
    ruleset: "2024",
    level: 1,
    school: "con",
    components: { verbal: false, somatic: true, material: true },
    lifetime: spellLifetime(instant()),
  }),
  support: { level: "full", omissions: [] },
  fragments: [
    graphFragment({
      id: "shard-burst-graph",
      actions: [publicAction("cast", "Shard Burst", { activationType: "action" })],
      rules: [
        rule({
          id: "cast-shard-burst",
          on: trigger("action-used", { actionId: "cast" }),
          targets: [
            selected("target:foe", { min: 1, max: 1, range: 60, kind: "creature" }),
            eventNeighborhood("target:burst", {
              anchor: "target",
              radius: 5,
              units: "ft",
              includeAnchor: true,
              kind: "creature",
            }),
          ],
          do: [
            consume(),
            operation("attack-roll", {
              id: "cast:attack",
              target: "target:foe",
              attack: { source: "spellcasting", range: "ranged" },
            }),
            operation("damage", {
              id: "cast:primary",
              target: "target:foe",
              formula: dice(1, 10),
              damageTypes: ["piercing"],
            }),
            operation("saving-throw", {
              id: "cast:save",
              ability: ["dex"],
              target: "target:burst",
              onSave: "negates",
            }),
            operation("damage", {
              id: "cast:splash",
              target: "target:burst",
              formula: perSlotAboveBase(dice(2, 6), dice(1, 6)),
              damageTypes: ["cold"],
              onSave: "negates",
            }),
          ],
        }),
      ],
    }),
  ],
});
```

### 模板 8：按职业等级缩放的治疗特性 / 治疗池（`operation("healing", ...)` + `multiply(constant(N), classLevel(...))`）

- **严禁把 `hit-point-pool` 用于治疗特性**（`hit-point-pool` 仅用于催眠术/七彩喷射这类按当前 HP 阈值施加状态的法术）；按职业等级缩放的治疗或治疗能量池统一用 `operation("healing", { id, target, formula: multiply(constant(5), classLevel("<classId>")), healingTypes: ["healing"] })`，自由分配与上限说明写入 `support.omissions`。

## 合法枚举与高频原语速查表

| 类别 | 合法取值 / 签名 |
|---|---|
| `school` | `"abj" \| "con" \| "div" \| "enc" \| "evo" \| "ill" \| "nec" \| "trs"` |
| `activationType` | `"action" \| "bonus" \| "reaction" \| "minute" \| "hour" \| "special"` |
| `ability` / 休整 / 时长 | 属性：`"str"\|"dex"\|"con"\|"int"\|"wis"\|"cha"`（`saving-throw` 传数组如 `["dex"]`，且**必填 `onSave: "negates"\|"half"\|"none"`**）；`recovery.period`：`"sr"\|"lr"`；`duration`：`"rounds"\|"minutes"\|"hours"` |
| `damageTypes` | `"acid" \| "bludgeoning" \| "cold" \| "fire" \| "force" \| "lightning" \| "necrotic" \| "piercing" \| "poison" \| "psychic" \| "radiant" \| "slashing" \| "thunder"` |
| `healingTypes` | `"healing" \| "temphp"`（**严禁写 `"heal"`！**） |
| `grantStatus` / 状态 | `"blinded" \| "charmed" \| "deafened" \| "exhaustion" \| "frightened" \| "grappled" \| "incapacitated" \| "invisible" \| "paralyzed" \| "petrified" \| "poisoned" \| "prone" \| "restrained" \| "stunned" \| "unconscious"` |
| 目标选择器 | `self("target:self")`（非专注武器附魔载体写 `self("source")`）、`selected("target:cast", { min: 1, max: 1, range: 60, kind: "creature" })`、`ownedItem("target:weapon", { itemType: "weapon", equipped: true })`、`placedTemplate("target:aoe", { type: "sphere"\|"cube"\|"cone"\|"line", size: 20, range: 120 })`、`eventTarget("target:fail")` |
| 高频修饰器 `modifiers` | `bonus(allAttackRolls(), abilityModifier("cha"))`、`bonus(allSavingThrows(), abilityModifier("cha"))`、`grantArmorClassBonus(constant(2))`、`weaponHitDamageRider(dice(1, 6), "radiant")`、`grantResistance("fire")`、`grantDamageImmunity("poison")`、`grantConditionImmunity("charmed")`、`grantStatus("prone")`、`gainAttackAdvantage()`、`grantAttackAdvantage()`、`grantAbilitySavingThrowAdvantage(["dex"])`、`increaseAllMovement(constant(10))`、`halveAllMovement()`、`minimumSenseRange("darkvision", constant(60))`、`minimumTokenLight(constant(20), constant(40))`、`dropToOneHitPointOnDamage()`；法术武器附魔专属：`grantMagicalWeapon()`、`weaponAttackAndDamageBonus(tiers([...]))`、`weaponAttackBonus(tiers([...]))`、`useSpellcastingAbilityForWeaponAttacks()`、`replaceWeaponBaseDamageDie(dice(1, 8))` |
| 高频操作 `do` | `consume()`（**仅环阶法术**！戏法与特性禁用）、`consumeUses(1)`（**仅带 `uses` 的特性**！）、`"saving-throw"`（**`onSave` 必填**）、`"attack-roll"`、`"damage"`、`"healing"`、`"grant-temporary-hp"`、`"apply-artifact"`、`"create-artifact"`（武器附魔挂载）、`"remove-statuses"`、`"move-token"` |
