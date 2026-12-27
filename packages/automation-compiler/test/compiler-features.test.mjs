import test from "node:test";
import assert from "node:assert/strict";
import {
  ARCANE_AUTOMATION_MODULE_ID,
  blankFeatureItem,
  blankSpellItem,
  compileAutomationDsl,
  extractCleanRoomDocumentIdentity,
  importCleanRoomContent,
} from "@arcanedesk/automation-compiler";
import { contentRef } from "@arcanedesk/automation-compiler/dsl";

const FOUNDRY_ID_RE = /^[0-9a-zA-Z]{16}$/;

function assertAllIdsValid(item) {
  assert.match(item._id, FOUNDRY_ID_RE, `item._id must match /^[0-9a-zA-Z]{16}$/: ${item._id}`);
  for (const [key, activity] of Object.entries(item.system?.activities ?? {})) {
    assert.equal(key, activity._id);
    assert.match(activity._id, FOUNDRY_ID_RE, `activity._id must match /^[0-9a-zA-Z]{16}$/: ${activity._id}`);
  }
  for (const effect of item.effects ?? []) {
    assert.match(effect._id, FOUNDRY_ID_RE, `effect._id must match /^[0-9a-zA-Z]{16}$/: ${effect._id}`);
  }
}

for (const ruleset of ["2014", "2024"]) {
  test(`compiles ${ruleset} active self-heal feature with short-rest uses (Second Wind style)`, () => {
    const dslSource = `
      import {
        add,
        classLevel,
        cleanRoomFeature,
        consumeUses,
        dice,
        featureContract,
        graphFragment,
        operation,
        publicAction,
        rule,
        self,
        trigger,
      } from "@arcanedesk/automation-compiler/dsl";

      export default cleanRoomFeature({
        id: "second-wind",
        contract: featureContract({
          ruleset: "${ruleset}",
          featureType: { value: "class", subtype: "" },
          prerequisites: { level: 1, repeatable: false },
          uses: { max: 2, recovery: [{ period: "sr" }] },
          primaryActionId: "use",
          requirements: "Fighter 1",
        }),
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
    `;

    const result = compileAutomationDsl({ dslSource });
    assert.equal(result.ok, true, JSON.stringify(result));
    assert.equal(result.summary.id, "second-wind");
    assert.equal(result.summary.kind, "feat");
    assert.equal(result.summary.ruleset, ruleset);
    assert.equal(result.summary.activitiesCount, 1);
    assert.equal(result.summary.effectsCount, 0);
    assert.equal(result.item.type, "feat");
    assert.deepEqual(result.item.system.type, { value: "class", subtype: "" });
    assert.deepEqual(result.item.system.prerequisites, { level: 1, repeatable: false });
    assert.equal(result.item.system.requirements, "Fighter 1");
    assert.deepEqual(result.item.system.uses, {
      max: "2",
      spent: 0,
      recovery: [{ period: "sr", type: "recoverAll" }],
    });
    assertAllIdsValid(result.item);

    const [activity] = Object.values(result.item.system.activities);
    assert.equal(activity.type, "heal");
    assert.equal(activity.activation.type, "bonus");
    assert.equal(activity.consumption.spellSlot, false);
    assert.deepEqual(activity.consumption.targets, [
      { type: "itemUses", value: "1", target: "", scaling: {} },
    ]);
    assert.equal(activity.healing.number, 1);
    assert.equal(activity.healing.denomination, 10);
    assert.equal(activity.healing.bonus, "@classes.fighter.levels");
    assert.deepEqual(activity.healing.types, ["healing"]);
    assert.ok(result.item.flags[ARCANE_AUTOMATION_MODULE_ID].spellAutomation.runtimePlan);
  });

  test(`compiles ${ruleset} active buff + weapon hit damage rider feature (Starforged / Rage style)`, () => {
    const dslSource = `
      const buffModifiers = [
        grantArmorClassBonus(constant(2)),
        weaponHitDamageRider(dice(1, 6), "radiant"),
        grantResistance("necrotic"),
      ];

      export default cleanRoomFeature({
        id: "starforged-mantle",
        contract: featureContract({
          ruleset: "${ruleset}",
          featureType: { value: "class", subtype: "" },
          uses: { max: proficiencyBonus(), recovery: [{ period: "lr" }] },
          lifetime: featureLifetime(duration(1, "minutes")),
          primaryActionId: "use",
        }),
        fragments: [
          graphFragment({
            id: "starforged-mantle-graph",
            actions: [publicAction("use", "Starforged Mantle", { activationType: "bonus" })],
            artifacts: [
              cleanRoomEffect("starforged-form", {
                scope: "source",
                name: "Starforged Form",
                modifiers: [...buffModifiers],
                lifecycle: whileFeatureActive(),
              }),
            ],
            rules: [
              rule({
                id: "activate-starforged-mantle",
                on: trigger("action-used", { actionId: "use" }),
                targets: [self("target:self")],
                do: [
                  consumeUses(1),
                  operation("apply-artifact", {
                    id: "use:apply-form",
                    artifactId: "starforged-form",
                    target: "target:self",
                  }),
                ],
              }),
            ],
          }),
        ],
      });
    `;

    const result = compileAutomationDsl({ dslSource, hostModuleId: "user-starforged-pack" });
    assert.equal(result.ok, true, JSON.stringify(result));
    assert.equal(result.item.type, "feat");
    assert.equal(result.item.system.uses.max, "@prof");
    assert.deepEqual(result.item.system.uses.recovery, [{ period: "lr", type: "recoverAll" }]);
    assert.equal(result.item.effects.length, 1);

    const [effect] = result.item.effects;
    assert.equal(effect.duration.seconds, 60);
    assert.equal(effect.transfer, false);
    assert.ok(
      effect.changes.some(c => c.key === "system.attributes.ac.value" && c.value === "2"),
    );
    assert.ok(
      effect.changes.some(c => c.key === "system.bonuses.mwak.damage" && c.value === "1d6[radiant]"),
    );
    assert.ok(
      effect.changes.some(c => c.key === "system.bonuses.rwak.damage" && c.value === "1d6[radiant]"),
    );
    assert.ok(
      effect.changes.some(c => c.key === "system.traits.dr.value" && c.value === "necrotic"),
    );
    assert.ok(result.item.flags["user-starforged-pack"].spellAutomation.runtimePlan);
    assert.equal(
      effect.origin,
      `Compendium.user-starforged-pack.feats.Item.${result.item._id}`,
    );
    assertAllIdsValid(result.item);
  });

  test(`compiles ${ruleset} purely passive feature (primaryActionId: null, transfer: true)`, () => {
    const dslSource = `
      export default cleanRoomFeature({
        id: "voidward-carapace",
        contract: featureContract({
          ruleset: "${ruleset}",
          featureType: { value: "feat", subtype: "general" },
          prerequisites: { level: 4, repeatable: false },
          primaryActionId: null,
        }),
        fragments: [
          graphFragment({
            id: "voidward-carapace-graph",
            artifacts: [
              cleanRoomEffect("voidward-passive", {
                name: "Voidward Carapace",
                transfer: true,
                scope: "source",
                lifecycle: manual(),
                modifiers: [
                  grantResistance("force"),
                  minimumSenseRange("darkvision", constant(60)),
                  grantArmorClassBonus(constant(1)),
                ],
              }),
            ],
          }),
        ],
      });
    `;

    const result = compileAutomationDsl({ dslSource });
    assert.equal(result.ok, true, JSON.stringify(result));
    assert.equal(result.summary.kind, "feat");
    assert.equal(result.summary.activitiesCount, 0);
    assert.equal(result.summary.effectsCount, 1);
    assert.equal(result.item.type, "feat");
    assert.deepEqual(result.item.system.type, { value: "feat", subtype: "general" });
    assert.deepEqual(result.item.system.activities, {});
    assert.equal(result.item.effects.length, 1);
    assert.equal(result.item.effects[0].transfer, true);
    assert.ok(
      result.item.effects[0].changes.some(
        c => c.key === "system.attributes.senses.ranges.darkvision" && c.value === "60" && c.mode === 4,
      ),
    );
    assert.ok(
      result.item.effects[0].changes.some(
        c => c.key === "system.traits.dr.value" && c.value === "force",
      ),
    );
    assert.ok(
      result.item.effects[0].changes.some(
        c => c.key === "system.attributes.ac.value" && c.value === "1",
      ),
    );
    assertAllIdsValid(result.item);
  });

  test(`compiles ${ruleset} feature with flat/ability Save DC + condition on failed save and feature ValueExpressions`, () => {
    const flatDcResult = compileAutomationDsl({
      dslSource: `
        export default cleanRoomFeature({
          id: "dread-roar",
          contract: featureContract({
            ruleset: "${ruleset}",
            featureType: { value: "monster", subtype: "" },
            uses: { max: 1, recovery: [{ period: "sr" }] },
            lifetime: featureLifetime(duration(1, "minutes")),
            primaryActionId: "use",
          }),
          fragments: [
            graphFragment({
              id: "dread-roar-graph",
              actions: [publicAction("use", "Dread Roar", { activationType: "action" })],
              artifacts: [
                cleanRoomEffect("dread-frightened", {
                  name: "Frightened",
                  modifiers: [grantStatus("frightened")],
                  lifecycle: duration(1, "rounds"),
                }),
              ],
              rules: [
                rule({
                  id: "use-dread-roar",
                  on: trigger("action-used", { actionId: "use" }),
                  targets: [
                    selected("target:foes", { min: 1, max: 3, range: 30, kind: "creature" }),
                  ],
                  do: [
                    consumeUses(1, { resource: "activity-uses" }),
                    operation("saving-throw", {
                      id: "use:save",
                      target: "target:foes",
                      ability: ["wis"],
                      onSave: "none",
                      dc: { calculation: "flat", formula: 15 },
                    }),
                  ],
                }),
                rule({
                  id: "dread-roar-failed",
                  on: trigger("operation-outcome", {
                    operationId: "use:save",
                    outcome: "failure",
                  }),
                  targets: [eventTarget("target:failed")],
                  do: [
                    operation("apply-artifact", {
                      id: "use:apply-frightened",
                      artifactId: "dread-frightened",
                      target: "target:failed",
                    }),
                  ],
                }),
              ],
            }),
          ],
        });
      `,
    });

    assert.equal(flatDcResult.ok, true, JSON.stringify(flatDcResult));
    const [flatAct] = Object.values(flatDcResult.item.system.activities);
    assert.equal(flatAct.type, "save");
    assert.deepEqual(flatAct.save.dc, { calculation: "", formula: "15" });
    assert.deepEqual(flatAct.consumption.targets, [
      { type: "activityUses", value: "1", target: "", scaling: {} },
    ]);
    assert.deepEqual(flatDcResult.item.effects[0].statuses, ["frightened"]);
    assertAllIdsValid(flatDcResult.item);

    // Ability-based DC + ability attack roll + abilityModifier / characterLevel / scaleValue
    const abilityFeatureResult = compileAutomationDsl({
      dslSource: `
        export default cleanRoomFeature({
          id: "shadow-strike",
          contract: featureContract({
            ruleset: "${ruleset}",
            featureType: { value: "class", subtype: "" },
            primaryActionId: "strike",
          }),
          fragments: [
            graphFragment({
              id: "shadow-strike-graph",
              actions: [
                publicAction("strike", "Shadow Strike", { activationType: "action" }),
                publicAction("pulse", "Shadow Pulse", { activationType: "bonus" }),
              ],
              rules: [
                rule({
                  id: "use-shadow-strike",
                  on: trigger("action-used", { actionId: "strike" }),
                  targets: [selected("target:foe", { min: 1, max: 1, range: 5 })],
                  do: [
                    operation("attack-roll", {
                      id: "strike:attack",
                      target: "target:foe",
                      attack: { source: "dex", range: "melee", classification: "weapon" },
                    }),
                    operation("damage", {
                      id: "strike:damage",
                      target: "target:foe",
                      formula: add(
                        scaleValue("rogue", "sneak-attack"),
                        abilityModifier("dex"),
                        characterLevel(),
                      ),
                      damageTypes: ["psychic"],
                    }),
                  ],
                }),
                rule({
                  id: "use-shadow-pulse",
                  on: trigger("action-used", { actionId: "pulse" }),
                  targets: [selected("target:pulse", { min: 1, max: 1, range: 30 })],
                  do: [
                    operation("saving-throw", {
                      id: "pulse:save",
                      target: "target:pulse",
                      ability: ["con"],
                      onSave: "half",
                      dc: { calculation: "dex" },
                    }),
                    operation("damage", {
                      id: "pulse:damage",
                      target: "target:pulse",
                      formula: dice(2, 6),
                      damageTypes: ["necrotic"],
                      onSave: "half",
                    }),
                  ],
                }),
              ],
            }),
          ],
        });
      `,
    });

    assert.equal(abilityFeatureResult.ok, true, JSON.stringify(abilityFeatureResult));
    assert.equal(abilityFeatureResult.summary.activitiesCount, 2);
    const activities = Object.values(abilityFeatureResult.item.system.activities);
    const strikeAct = activities.find(a => a.name === "Shadow Strike");
    const pulseAct = activities.find(a => a.name === "Shadow Pulse");
    assert.equal(strikeAct.attack.ability, "dex");
    assert.equal(strikeAct.attack.type.value, "melee");
    assert.equal(strikeAct.attack.type.classification, "weapon");
    assert.equal(
      strikeAct.damage.parts[0].custom.formula,
      "@scale.rogue.sneak-attack+@abilities.dex.mod+@details.level",
    );
    assert.deepEqual(pulseAct.save.dc, { calculation: "dex", formula: "" });
    assertAllIdsValid(abilityFeatureResult.item);
  });
}

test("aligns contract.ruleset when caller supplies explicit ruleset option (foundry_dsl_compile / foundry_pack_build integration)", () => {
  const result = compileAutomationDsl({
    ruleset: "2024",
    hostModuleId: "user-fighter-pack",
    contentItem: {
      _id: "FighterFeatId001",
      name: "回气",
      type: "feat",
      img: "icons/svg/aura.svg",
      system: {
        identifier: "second-wind",
        description: { value: "<p>回气恢复生命值。</p>" },
        source: { custom: "XPHB", rules: "2024" },
      },
      flags: {
        arcanedesk: { identifier: "second-wind", ruleset: "2024" },
      },
    },
    dslSource: `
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
    `,
  });

  assert.equal(result.ok, true, JSON.stringify(result));
  assert.equal(result.summary.ruleset, "2024");
  assert.equal(result.item._id, "FighterFeatId001");
  assert.equal(result.item.name, "回气");
  assert.deepEqual(result.item.ownership, { default: 2 });
  assert.ok(result.item.flags["user-fighter-pack"].spellAutomation.runtimePlan);
  assert.deepEqual(result.item.flags.arcanedesk, {
    identifier: "second-wind",
    ruleset: "2024",
  });
  assertAllIdsValid(result.item);
});

for (const ruleset of ["2014", "2024"]) {
  test(`compiles ${ruleset} cleanRoomWeaponEnchantment feature (Sacred Weapon style with abilityModifier('cha'))`, () => {
    const dslSource = `
      export default cleanRoomFeature({
        id: "sacred-weapon",
        contract: featureContract({
          ruleset: "${ruleset}",
          featureType: { value: "class", subtype: "channelDivinity" },
          uses: { max: 1, recovery: [{ period: "sr" }] },
          lifetime: featureLifetime(duration(1, "minutes")),
          primaryActionId: "use",
          requirements: "Paladin 3 (Oath of Devotion)",
        }),
        fragments: [
          graphFragment({
            id: "sacred-weapon-graph",
            actions: [publicAction("use", "Sacred Weapon", { activationType: "bonus" })],
            artifacts: [
              cleanRoomEffect("sacred-weapon-buff", {
                scope: "source",
                name: "Sacred Weapon (Active)",
                modifiers: [minimumTokenLight(constant(20), constant(40))],
                lifecycle: whileFeatureActive(),
              }),
              cleanRoomWeaponEnchantment("sacred-weapon-enchant", {
                name: "Sacred Weapon",
                modifiers: [
                  grantMagicalWeapon(),
                  weaponAttackBonus(abilityModifier("cha")),
                ],
                lifecycle: whileArtifact("sacred-weapon-buff"),
              }),
            ],
            rules: [
              rule({
                id: "activate-sacred-weapon",
                on: trigger("action-used", { actionId: "use" }),
                targets: [
                  self("source"),
                  ownedItem("target:weapon", { itemType: "weapon", equipped: true }),
                ],
                do: [
                  consumeUses(1),
                  operation("apply-artifact", {
                    id: "activate:buff",
                    artifactId: "sacred-weapon-buff",
                    target: "source",
                  }),
                  operation("create-artifact", {
                    id: "activate:enchant",
                    artifactId: "sacred-weapon-enchant",
                    target: "target:weapon",
                  }),
                ],
              }),
            ],
          }),
        ],
      });
    `;

    const result = compileAutomationDsl({
      dslSource,
      contentItem: {
        name: "Channel Divinity: Sacred Weapon & Radiance",
      },
    });

    assert.equal(result.ok, true, JSON.stringify(result));
    assert.equal(result.item.type, "feat");
    assert.equal(result.item.name, "Channel Divinity: Sacred Weapon & Radiance");
    assert.deepEqual(result.item.ownership, { default: 2 });
    assertAllIdsValid(result.item);

    const activities = Object.values(result.item.system.activities);
    const useAct = activities.find(a => a.type === "utility");
    const enchantAct = activities.find(a => a.type === "enchant");
    assert.ok(useAct, "expected public utility activation activity");
    assert.ok(enchantAct, "expected internal weapon enchantment activity");
    assert.deepEqual(useAct.consumption.targets, [
      { type: "itemUses", value: "1", target: "", scaling: {} },
    ]);
    assert.equal(enchantAct.restrictions.type, "weapon");

    const enchantProfile = result.item.effects.find(e => e.type === "enchantment");
    assert.ok(enchantProfile, "expected native enchantment ActiveEffect profile");
    assert.ok(
      enchantProfile.changes.some(c => c.key === "system.properties" && c.value === "mgc"),
    );
    assert.ok(
      enchantProfile.changes.some(
        c => c.key === "activities[attack].attack.bonus" && c.value === "+@abilities.cha.mod",
      ),
    );
  });
}

test("defaults item ownership to { default: 2 } (OBSERVER) while preserving explicit non-zero or custom user ownership", () => {
  const minimalFeatureDsl = `
    export default cleanRoomFeature({
      id: "keen-eye",
      contract: featureContract({ ruleset: "2024", primaryActionId: null }),
      fragments: [
        graphFragment({
          id: "keen-eye-graph",
          artifacts: [
            cleanRoomEffect("keen-eye-eff", {
              transfer: true,
              scope: "source",
              lifecycle: manual(),
              modifiers: [minimumSenseRange("darkvision", constant(60))],
            }),
          ],
        }),
      ],
    });
  `;

  // 1. Omitted contentItem -> { default: 2 }
  const noContent = compileAutomationDsl({ dslSource: minimalFeatureDsl });
  assert.equal(noContent.ok, true);
  assert.deepEqual(noContent.item.ownership, { default: 2 });

  // 2. contentItem with missing ownership or { default: 0 } without custom user keys -> { default: 2 }
  const zeroDefault = compileAutomationDsl({
    dslSource: minimalFeatureDsl,
    contentItem: { name: "Keen Eye", ownership: { default: 0 } },
  });
  assert.equal(zeroDefault.ok, true);
  assert.deepEqual(zeroDefault.item.ownership, { default: 2 });

  // 3. Explicit non-zero default ownership preserved
  const explicitLimited = compileAutomationDsl({
    dslSource: minimalFeatureDsl,
    contentItem: { name: "Keen Eye", ownership: { default: 1 } },
  });
  assert.equal(explicitLimited.ok, true);
  assert.deepEqual(explicitLimited.item.ownership, { default: 1 });

  const explicitOwner = compileAutomationDsl({
    dslSource: minimalFeatureDsl,
    contentItem: { name: "Keen Eye", ownership: { default: 3 } },
  });
  assert.equal(explicitOwner.ok, true);
  assert.deepEqual(explicitOwner.item.ownership, { default: 3 });

  // 4. Explicit custom user ownership keys with default: 0 preserved
  const customUserOwnership = compileAutomationDsl({
    dslSource: minimalFeatureDsl,
    contentItem: {
      name: "GM Secret Eye",
      ownership: { default: 0, UserAlice1234567: 3 },
    },
  });
  assert.equal(customUserOwnership.ok, true);
  assert.deepEqual(customUserOwnership.item.ownership, {
    default: 0,
    UserAlice1234567: 3,
  });

  // 5. Lower-level blankSpellItem / blankFeatureItem / extractCleanRoomDocumentIdentity
  assert.deepEqual(blankSpellItem({ identifier: "spark" }).ownership, { default: 2 });
  assert.deepEqual(
    blankSpellItem({ identifier: "spark", documentIdentity: { ownership: { default: 0 } } }).ownership,
    { default: 2 },
  );
  assert.deepEqual(blankFeatureItem({ identifier: "dash" }).ownership, { default: 2 });
  assert.deepEqual(
    extractCleanRoomDocumentIdentity({ _id: "AbCdEfGhIjKlMnOp", ownership: { default: 0 } }).ownership,
    { default: 2 },
  );
  assert.deepEqual(
    extractCleanRoomDocumentIdentity({ _id: "AbCdEfGhIjKlMnOp", ownership: { default: 3 } }).ownership,
    { default: 3 },
  );
});

test("importCleanRoomContent strips HTML tags and control chars from plain-text item.name without HTML-escaping '&'", () => {
  const imported = importCleanRoomContent(
    {
      name: "<script>alert(1)</script><b>Sword & Shield</b>\u0000\u0007",
      system: {
        identifier: "sword-and-shield",
        description: { value: "<p> guard &amp; strike </p>", chat: "" },
      },
      flags: {
        [ARCANE_AUTOMATION_MODULE_ID]: {
          localization: {
            "en-US": {
              name: "<i>Sword & Shield</i>\u001F",
            },
          },
        },
      },
    },
    contentRef("sword-and-shield"),
  );

  assert.equal(imported.name, "Sword & Shield");
  assert.ok(!imported.name.includes("&amp;"));
  assert.equal(imported.localization?.["en-US"]?.name, "Sword & Shield");
});

