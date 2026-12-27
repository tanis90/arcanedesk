import test from "node:test";
import assert from "node:assert/strict";
import {
  compileAutomationDsl,
  listDslPrimitivesReference,
} from "@arcanedesk/automation-compiler";

test('diagnostics suggest didYouMean "healing" and allowedValues on operation("heal", ...)', () => {
  const result = compileAutomationDsl({
    dslSource: `
      export default cleanRoomFeature({
        id: "bad-heal",
        contract: featureContract({ ruleset: "2024", primaryActionId: "use" }),
        fragments: [
          graphFragment({
            id: "bad-heal-graph",
            actions: [publicAction("use", "Bad Heal")],
            rules: [
              rule({
                id: "use-bad-heal",
                on: trigger("action-used", { actionId: "use" }),
                targets: [self("target:self")],
                do: [
                  operation("heal", {
                    id: "use:heal",
                    target: "target:self",
                    formula: dice(1, 8),
                  }),
                ],
              }),
            ],
          }),
        ],
      });
    `,
  });

  assert.equal(result.ok, false);
  assert.equal(result.stage, "schema");
  const [diag] = result.diagnostics;
  assert.equal(diag.code, "UNKNOWN_OPERATION");
  assert.equal(diag.didYouMean, "healing");
  assert.ok(Array.isArray(diag.allowedValues));
  assert.ok(diag.allowedValues.includes("healing"));
  assert.ok(diag.fixHint?.includes("healing"));
});

test('diagnostics suggest didYouMean "evo" and allowedValues on school: "evocation"', () => {
  const result = compileAutomationDsl({
    dslSource: `
      export default cleanRoomSpell({
        id: "bad-school",
        contract: spellContract({
          ruleset: "2024",
          level: 1,
          school: "evocation",
        }),
        fragments: [
          graphFragment({
            id: "bad-school-graph",
            actions: [publicAction("cast", "Bad School")],
            rules: [
              rule({
                id: "cast-bad-school",
                on: trigger("action-used", { actionId: "cast" }),
                targets: [self("target:self")],
                do: [consume()],
              }),
            ],
          }),
        ],
      });
    `,
  });

  assert.equal(result.ok, false);
  assert.equal(result.stage, "schema");
  const [diag] = result.diagnostics;
  assert.equal(diag.code, "INVALID_SPELL_SCHOOL");
  assert.equal(diag.didYouMean, "evo");
  assert.deepEqual(diag.allowedValues, ["abj", "con", "div", "enc", "evo", "ill", "nec", "trs"]);
});

test("diagnostics emit actionable fixHint for save + apply-artifact without outcome branch trap", () => {
  const result = compileAutomationDsl({
    dslSource: `
      export default cleanRoomSpell({
        id: "trap-save-effect",
        contract: spellContract({
          ruleset: "2024",
          level: 1,
          school: "enc",
          lifetime: spellLifetime(duration(1, "minutes")),
        }),
        fragments: [
          graphFragment({
            id: "trap-graph",
            actions: [publicAction("cast", "Trap")],
            artifacts: [
              cleanRoomEffect("charmed-eff", {
                modifiers: [grantStatus("charmed")],
                lifecycle: whileSpellActive(),
              }),
            ],
            rules: [
              rule({
                id: "cast-trap",
                on: trigger("action-used", { actionId: "cast" }),
                targets: [selected("target:foe", { min: 1, max: 1, range: 30 })],
                do: [
                  consume(),
                  operation("saving-throw", {
                    id: "cast:save",
                    target: "target:foe",
                    ability: ["wis"],
                    onSave: "none",
                  }),
                  operation("apply-artifact", {
                    id: "cast:apply",
                    artifactId: "charmed-eff",
                    target: "target:foe",
                  }),
                ],
              }),
            ],
          }),
        ],
      });
    `,
  });

  assert.equal(result.ok, false);
  assert.equal(result.stage, "emission");
  const [diag] = result.diagnostics;
  assert.equal(diag.code, "SAVE_EFFECT_MISSING_OUTCOME_BRANCH");
  assert.match(diag.fixHint ?? "", /operation-outcome/);
  assert.match(diag.fixHint ?? "", /eventTarget/);
});

test("diagnostics emit actionable fixHints for instant+whileSpellActive, raw @mod strings, consume() on features, and unknown DSL functions", () => {
  // 1. whileSpellActive() on instant() contract
  const instantTrap = compileAutomationDsl({
    dslSource: `
      export default cleanRoomFeature({
        id: "instant-trap",
        contract: featureContract({ ruleset: "2024", primaryActionId: "use" }),
        fragments: [
          graphFragment({
            id: "instant-trap-graph",
            actions: [publicAction("use", "Instant Trap")],
            artifacts: [
              cleanRoomEffect("buff", {
                scope: "source",
                modifiers: [grantArmorClassBonus(constant(2))],
                lifecycle: whileSpellActive(),
              }),
            ],
            rules: [
              rule({
                id: "use-trap",
                on: trigger("action-used", { actionId: "use" }),
                targets: [self("target:self")],
                do: [
                  operation("apply-artifact", {
                    id: "use:apply",
                    artifactId: "buff",
                    target: "target:self",
                  }),
                ],
              }),
            ],
          }),
        ],
      });
    `,
  });
  assert.equal(instantTrap.ok, false);
  assert.equal(instantTrap.diagnostics[0].code, "WHILE_ACTIVE_ON_INSTANT_LIFETIME");
  assert.ok(instantTrap.diagnostics[0].fixHint);

  // 2. Raw @mod Foundry string leak
  const rawFormulaTrap = compileAutomationDsl({
    dslSource: `
      export default cleanRoomFeature({
        id: "raw-mod-trap",
        contract: featureContract({
          ruleset: "2024",
          uses: { max: "@prof", recovery: [{ period: "lr" }] },
          primaryActionId: "use",
        }),
        fragments: [
          graphFragment({
            id: "raw-mod-graph",
            actions: [publicAction("use", "Raw Mod")],
            rules: [
              rule({
                id: "use-raw",
                on: trigger("action-used", { actionId: "use" }),
                targets: [self("target:self")],
                do: [consumeUses(1)],
              }),
            ],
          }),
        ],
      });
    `,
  });
  assert.equal(rawFormulaTrap.ok, false);
  assert.equal(rawFormulaTrap.diagnostics[0].code, "PROVIDER_TOKEN_LEAK");
  assert.match(rawFormulaTrap.diagnostics[0].fixHint ?? "", /proficiencyBonus\(\)/);

  // 3. consume() spell-slot on feature
  const featureConsumeTrap = compileAutomationDsl({
    dslSource: `
      export default cleanRoomFeature({
        id: "slot-on-feat",
        contract: featureContract({ ruleset: "2024", primaryActionId: "use" }),
        fragments: [
          graphFragment({
            id: "slot-on-feat-graph",
            actions: [publicAction("use", "Use")],
            rules: [
              rule({
                id: "use-rule",
                on: trigger("action-used", { actionId: "use" }),
                targets: [self("target:self")],
                do: [consume()],
              }),
            ],
          }),
        ],
      });
    `,
  });
  assert.equal(featureConsumeTrap.ok, false);
  assert.equal(featureConsumeTrap.diagnostics[0].code, "FEATURE_CANNOT_CONSUME_SPELL_SLOT");
  assert.match(featureConsumeTrap.diagnostics[0].fixHint ?? "", /consumeUses/);

  // 4. Unknown DSL function typo
  const fnTypo = compileAutomationDsl({
    dslSource: `cleanRoomFeatur({ id: "typo" })`,
  });
  assert.equal(fnTypo.ok, false);
  assert.equal(fnTypo.stage, "parse");
  assert.equal(fnTypo.diagnostics[0].code, "UNKNOWN_DSL_FUNCTION");
  assert.equal(fnTypo.diagnostics[0].didYouMean, "cleanRoomFeature");
  assert.ok(fnTypo.diagnostics[0].allowedValues?.includes("cleanRoomFeature"));
});

test("diagnostics emit actionable fixHints for all 3 weapon enchantment traps and saving-throw / attack-roll mistakes", () => {
  // Trap 3a: item enchantment modifier hosted on actor cleanRoomEffect
  const actorHostTrap = compileAutomationDsl({
    dslSource: `
      export default cleanRoomFeature({
        id: "sacred-weapon-trap-a",
        contract: featureContract({
          ruleset: "2024",
          lifetime: featureLifetime(duration(1, "minutes")),
          primaryActionId: "use",
        }),
        fragments: [
          graphFragment({
            id: "trap-a-graph",
            actions: [publicAction("use", "Sacred Weapon")],
            artifacts: [
              cleanRoomEffect("sacred-buff", {
                scope: "source",
                modifiers: [weaponAttackBonus(abilityModifier("cha"))],
                lifecycle: whileFeatureActive(),
              }),
            ],
            rules: [
              rule({
                id: "use-trap-a",
                on: trigger("action-used", { actionId: "use" }),
                targets: [self("target:self")],
                do: [
                  operation("apply-artifact", {
                    id: "use:apply",
                    artifactId: "sacred-buff",
                    target: "target:self",
                  }),
                ],
              }),
            ],
          }),
        ],
      });
    `,
  });
  assert.equal(actorHostTrap.ok, false);
  assert.equal(actorHostTrap.diagnostics[0].code, "ITEM_MODIFIER_ON_ACTOR_EFFECT");
  assert.match(actorHostTrap.diagnostics[0].message, /item enchantment modifiers cannot be hosted on an actor/);
  assert.equal(
    actorHostTrap.diagnostics[0].fixHint,
    "Either use actor-level bonus(allAttackRolls(), ...) / weaponHitDamageRider(...) on cleanRoomEffect({ host: 'actor' }), OR put weapon modifiers (with grantMagicalWeapon()) on cleanRoomWeaponEnchantment('<enchantId>', { modifiers: [grantMagicalWeapon(), ...], lifecycle: whileArtifact('<sourceBuffId>') }) and apply it via target ownedItem('target:weapon', { itemType: 'weapon', equipped: true }) + operation('create-artifact', { id: '...', artifactId: '<enchantId>', target: 'target:weapon' }).",
  );

  // Trap 3b: cleanRoomWeaponEnchantment missing grantMagicalWeapon()
  const missingMagicalTrap = compileAutomationDsl({
    dslSource: `
      export default cleanRoomFeature({
        id: "sacred-weapon-trap-b",
        contract: featureContract({
          ruleset: "2024",
          lifetime: featureLifetime(duration(1, "minutes")),
          primaryActionId: "use",
        }),
        fragments: [
          graphFragment({
            id: "trap-b-graph",
            actions: [publicAction("use", "Sacred Weapon")],
            artifacts: [
              cleanRoomEffect("sacred-buff", {
                scope: "source",
                markerOnly: true,
                lifecycle: whileFeatureActive(),
              }),
              cleanRoomWeaponEnchantment("sacred-enchant", {
                name: "Sacred Weapon",
                modifiers: [weaponAttackBonus(abilityModifier("cha"))],
                lifecycle: whileArtifact("sacred-buff"),
              }),
            ],
            rules: [
              rule({
                id: "use-trap-b",
                on: trigger("action-used", { actionId: "use" }),
                targets: [self("source")],
                do: [
                  operation("apply-artifact", {
                    id: "use:apply",
                    artifactId: "sacred-buff",
                    target: "source",
                  }),
                ],
              }),
            ],
          }),
        ],
      });
    `,
  });
  assert.equal(missingMagicalTrap.ok, false);
  assert.equal(
    missingMagicalTrap.diagnostics[0].code,
    "ENCHANTMENT_REQUIRES_MAGICAL_AND_WEAPON_MODIFIER",
  );
  assert.match(
    missingMagicalTrap.diagnostics[0].message,
    /requires one magical-weapon modifier and at least one unique weapon modifier/,
  );
  assert.equal(
    missingMagicalTrap.diagnostics[0].fixHint,
    "Include grantMagicalWeapon() alongside your weapon modifier (e.g. modifiers: [grantMagicalWeapon(), weaponAttackBonus(abilityModifier('cha'))]).",
  );

  // Trap 3c: cleanRoomWeaponEnchantment declared without create-artifact creator rule
  const missingCreatorTrap = compileAutomationDsl({
    dslSource: `
      export default cleanRoomFeature({
        id: "sacred-weapon-trap-c",
        contract: featureContract({
          ruleset: "2024",
          lifetime: featureLifetime(duration(1, "minutes")),
          primaryActionId: "use",
        }),
        fragments: [
          graphFragment({
            id: "trap-c-graph",
            actions: [publicAction("use", "Sacred Weapon")],
            artifacts: [
              cleanRoomEffect("sacred-buff", {
                scope: "source",
                markerOnly: true,
                lifecycle: whileFeatureActive(),
              }),
              cleanRoomWeaponEnchantment("sacred-enchant", {
                name: "Sacred Weapon",
                modifiers: [
                  grantMagicalWeapon(),
                  weaponAttackBonus(abilityModifier("cha")),
                ],
                lifecycle: whileArtifact("sacred-buff"),
              }),
            ],
            rules: [
              rule({
                id: "use-trap-c",
                on: trigger("action-used", { actionId: "use" }),
                targets: [self("source")],
                do: [
                  operation("apply-artifact", {
                    id: "use:apply",
                    artifactId: "sacred-buff",
                    target: "source",
                  }),
                ],
              }),
            ],
          }),
        ],
      });
    `,
  });
  assert.equal(missingCreatorTrap.ok, false);
  assert.equal(missingCreatorTrap.diagnostics[0].code, "ENCHANTMENT_MISSING_CREATOR");
  assert.match(missingCreatorTrap.diagnostics[0].message, /enchantment sacred-enchant requires exactly one creator/);
  assert.equal(
    missingCreatorTrap.diagnostics[0].fixHint,
    "Add ownedItem('target:weapon', { itemType: 'weapon', equipped: true }) to the rule's targets: [...] and add operation('create-artifact', { id: 'activate:enchant', artifactId: '<enchantId>', target: 'target:weapon' }) to the rule's do: [...].",
  );

  // Saving-throw & attack-roll shape diagnostics
  const badSaveDcShape = compileAutomationDsl({
    dslSource: `
      export default cleanRoomFeature({
        id: "bad-save-dc",
        contract: featureContract({ ruleset: "2024", primaryActionId: "use" }),
        fragments: [
          graphFragment({
            id: "bad-save-dc-graph",
            actions: [publicAction("use", "Bad Save")],
            rules: [
              rule({
                id: "use-bad-save",
                on: trigger("action-used", { actionId: "use" }),
                targets: [selected("target:foe", { min: 1, max: 1, range: 30 })],
                do: [
                  operation("saving-throw", {
                    id: "use:save",
                    target: "target:foe",
                    ability: ["wis"],
                    onSave: "negates",
                    dc: 15,
                  }),
                ],
              }),
            ],
          }),
        ],
      });
    `,
  });
  assert.equal(badSaveDcShape.ok, false);
  assert.equal(badSaveDcShape.diagnostics[0].code, "INVALID_SAVE_DC_CONFIG");
  assert.match(badSaveDcShape.diagnostics[0].fixHint ?? "", /dc: \{ calculation:/);

  const badAttackShape = compileAutomationDsl({
    dslSource: `
      export default cleanRoomFeature({
        id: "bad-attack-shape",
        contract: featureContract({ ruleset: "2024", primaryActionId: "use" }),
        fragments: [
          graphFragment({
            id: "bad-attack-graph",
            actions: [publicAction("use", "Bad Attack")],
            rules: [
              rule({
                id: "use-bad-attack",
                on: trigger("action-used", { actionId: "use" }),
                targets: [selected("target:foe", { min: 1, max: 1, range: 30 })],
                do: [
                  operation("attack-roll", {
                    id: "use:atk",
                    target: "target:foe",
                  }),
                ],
              }),
            ],
          }),
        ],
      });
    `,
  });
  assert.equal(badAttackShape.ok, false);
  assert.equal(badAttackShape.diagnostics[0].code, "INVALID_ATTACK_CONFIG");
  assert.match(badAttackShape.diagnostics[0].fixHint ?? "", /attack: \{ source:/);
});

test("listDslPrimitivesReference returns complete structured reference metadata", () => {
  const ref = listDslPrimitivesReference();
  assert.equal(ref.packageVersion, "0.1.0");
  assert.ok(ref.entrypoints.cleanRoomSpell);
  assert.ok(ref.entrypoints.cleanRoomFeature);
  assert.ok(ref.contracts.featureContract);
  assert.ok(ref.consumption.consumeUses);
  assert.ok(ref.valueExpressions.proficiencyBonus);
  assert.ok(ref.valueExpressions.abilityModifier);
  assert.ok(ref.valueExpressions.characterLevel);
  assert.ok(ref.valueExpressions.classLevel);
  assert.ok(ref.valueExpressions.scaleValue);
  assert.ok(ref.dslFunctions.includes("cleanRoomFeature"));
  assert.ok(ref.dslFunctions.includes("consumeUses"));
  assert.deepEqual(ref.enums.rulesets, ["2014", "2024"]);
  assert.ok(ref.enums.operations === undefined || Array.isArray(ref.operations));
  assert.ok(ref.operations.includes("healing"));

  // Loop 2 enriched exact parameter signatures
  assert.equal(
    ref.graph.independentProjectiles,
    "independentProjectiles(countExpr, { allocation?: 'optional-explicit', defaultTarget?: 'concentrate' })",
  );
  assert.ok(
    ref.artifacts.some(sig =>
      sig.includes(
        "cleanRoomWeaponEnchantment(id, { name, modifiers: [grantMagicalWeapon(), ...], lifecycle: whileArtifact(sourceBuffId) })",
      ),
    ),
  );
  assert.ok(
    ref.targets.some(sig =>
      sig.includes("ownedItem(id, { itemType: 'weapon', equipped: true })"),
    ),
  );
  assert.ok(
    ref.operationSignatures["attack-roll"]?.includes(
      "operation('attack-roll', { id, target, attack: { source: 'spellcasting'|AbilityId, range: 'melee'|'ranged' } })",
    ),
  );
  assert.ok(
    ref.operationSignatures["saving-throw"]?.includes(
      "operation('saving-throw', { id, target, ability: [AbilityId], onSave: 'negates'|'half'|'none' })",
    ),
  );
});
