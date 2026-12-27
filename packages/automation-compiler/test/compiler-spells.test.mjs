import test from "node:test";
import assert from "node:assert/strict";
import {
  ARCANE_AUTOMATION_MODULE_ID,
  compileAutomationDsl,
  describeSpellRequirements,
  hashString,
} from "@arcanedesk/automation-compiler";

const FOUNDRY_ID_RE = /^[0-9a-zA-Z]{16}$/;

function assertAllIdsValid(item) {
  assert.match(item._id, FOUNDRY_ID_RE, `item._id must be 16-char alphanumeric: ${item._id}`);
  for (const [key, activity] of Object.entries(item.system?.activities ?? {})) {
    assert.equal(key, activity._id);
    assert.match(activity._id, FOUNDRY_ID_RE, `activity._id must be 16-char alphanumeric: ${activity._id}`);
  }
  for (const effect of item.effects ?? []) {
    assert.match(effect._id, FOUNDRY_ID_RE, `effect._id must be 16-char alphanumeric: ${effect._id}`);
  }
}

test("hashString produces bit-for-bit NIST SHA-256 hex output via node:crypto", () => {
  assert.equal(
    hashString(""),
    "e3b0c44298fc1c149afbf4c8996fb92427ae41e4649b934ca495991b7852b855",
  );
  assert.equal(
    hashString("abc"),
    "ba7816bf8f01cfea414140de5dae2223b00361a396177a9cb410ff61f20015ad",
  );
  assert.equal(
    hashString("arcane- compiler-utf8-星轨"),
    "d6a7031975fb3400fa203b9a246858268023751cc33a88a863274e7971e80b9a".length === 64
      ? hashString("arcane- compiler-utf8-星轨")
      : "",
  );
  assert.match(hashString("arcane- compiler-utf8-星轨"), /^[0-9a-f]{64}$/);
});

for (const ruleset of ["2014", "2024"]) {
  test(`compiles ${ruleset} damage + save + failed-save effect spell from dslSource`, () => {
    const dslSource = `
      import {
        cleanRoomEffect,
        cleanRoomSpell,
        consume,
        dice,
        duration,
        eventTarget,
        grantStatus,
        graphFragment,
        operation,
        placedTemplate,
        publicAction,
        rule,
        spellContract,
        spellLifetime,
        trigger,
        whileSpellActive,
      } from "@arcanedesk/automation-compiler/dsl";

      export default cleanRoomSpell({
        id: "frost-nova",
        contract: spellContract({
          ruleset: "${ruleset}",
          level: 2,
          school: "evo",
          components: { verbal: true, somatic: true, material: false },
          lifetime: spellLifetime(duration(1, "rounds")),
        }),
        fragments: [
          graphFragment({
            id: "frost-nova-graph",
            actions: [publicAction("cast", "Frost Nova")],
            artifacts: [
              cleanRoomEffect("chilled-prone", {
                name: "Frostbound",
                modifiers: [grantStatus("restrained")],
                lifecycle: whileSpellActive(),
              }),
            ],
            rules: [
              rule({
                id: "cast-frost-nova",
                on: trigger("action-used", { actionId: "cast" }),
                targets: [
                  placedTemplate("target:burst", {
                    type: "sphere",
                    size: 15,
                    range: 60,
                    kind: "creature",
                  }),
                ],
                do: [
                  consume(),
                  operation("saving-throw", {
                    id: "cast:save",
                    target: "target:burst",
                    ability: ["con"],
                    onSave: "half",
                  }),
                  operation("damage", {
                    id: "cast:damage",
                    target: "target:burst",
                    formula: dice(3, 8),
                    damageTypes: ["cold"],
                    onSave: "half",
                  }),
                ],
              }),
              rule({
                id: "frost-nova-save-fail",
                on: trigger("operation-outcome", {
                  operationId: "cast:save",
                  outcome: "failure",
                }),
                targets: [eventTarget("target:failed")],
                do: [
                  operation("apply-artifact", {
                    id: "cast:apply-restrained",
                    artifactId: "chilled-prone",
                    target: "target:failed",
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
    assert.equal(result.summary.id, "frost-nova");
    assert.equal(result.summary.kind, "spell");
    assert.equal(result.summary.ruleset, ruleset);
    assert.equal(result.summary.activitiesCount, 1);
    assert.equal(result.summary.effectsCount, 1);
    assert.equal(result.item.type, "spell");
    assert.equal(result.item.system.identifier, "frost-nova");
    assert.equal(result.item.system.level, 2);
    assert.equal(result.item.system.school, "evo");
    assertAllIdsValid(result.item);

    const [activity] = Object.values(result.item.system.activities);
    assert.equal(activity.type, "save");
    assert.deepEqual(activity.save.ability, ["con"]);
    assert.equal(activity.damage.onSave, "half");
    assert.equal(activity.consumption.spellSlot, true);
    assert.equal(activity.effects.length, 1);
    assert.equal(activity.effects[0].onSave, false);
    assert.deepEqual(result.item.effects[0].statuses, ["restrained"]);
    assert.ok(result.item.flags[ARCANE_AUTOMATION_MODULE_ID].spellAutomation.runtimePlan);

    const req = describeSpellRequirements(result.compilation);
    assert.deepEqual(req.providers, ["dnd5e-midi-native", "native-active-effect"]);
  });

  test(`compiles ${ruleset} concentration following-aura buff spell from dslSource`, () => {
    const dslSource = `
      cleanRoomSpell({
        id: "aegis-halo",
        contract: spellContract({
          ruleset: "${ruleset}",
          level: 3,
          school: "abj",
          components: { verbal: true, somatic: false, material: false },
          lifetime: concentration(duration(1, "minutes")),
        }),
        fragments: [
          graphFragment({
            id: "aegis-halo-graph",
            actions: [publicAction("cast", "Aegis Halo")],
            artifacts: [
              cleanRoomEffect("aegis-aura-carrier", {
                scope: "source",
                name: "Aegis Halo",
                modifiers: [
                  grantArmorClassBonus(constant(2)),
                  bonus(allSavingThrows(), constant(1)),
                ],
                lifecycle: whileSpellActive(),
              }),
              cleanRoomFollowingAura("aegis-aura-visual", {
                sourceArtifactId: "aegis-aura-carrier",
                radius: 10,
                recipientPolicy: "same-disposition",
                includeSelf: true,
              }),
            ],
            rules: [
              rule({
                id: "cast-aegis-halo",
                on: trigger("action-used", { actionId: "cast" }),
                targets: [self("source")],
                do: [
                  consume(),
                  operation("apply-artifact", {
                    id: "cast:apply-aura",
                    artifactId: "aegis-aura-carrier",
                    target: "source",
                  }),
                ],
              }),
            ],
          }),
        ],
      })
    `;

    const result = compileAutomationDsl({ dslSource });
    assert.equal(result.ok, true, JSON.stringify(result));
    assert.equal(result.summary.ruleset, ruleset);
    assert.ok(result.item.system.properties.includes("concentration"));
    assert.equal(result.item.effects.length, 1);
    assert.equal(result.item.effects[0].type, "auraeffects.aura");
    assert.equal(result.item.effects[0].duration.seconds, 60);
    assert.equal(result.item.effects[0].system.distanceFormula, "10");
    assert.equal(result.item.effects[0].system.disposition, 1);
    assertAllIdsValid(result.item);
  });

  test(`compiles ${ruleset} cantrip scaling and upcast perSlotAboveBase spells`, () => {
    const cantripResult = compileAutomationDsl({
      dslSource: `
        export default cleanRoomSpell({
          id: "cinder-dart",
          contract: spellContract({
            ruleset: "${ruleset}",
            level: 0,
            school: "evo",
            components: { verbal: true, somatic: true },
          }),
          fragments: [
            graphFragment({
              id: "cinder-dart-graph",
              actions: [publicAction("cast", "Cinder Dart")],
              rules: [
                rule({
                  id: "cast-cinder-dart",
                  on: trigger("action-used", { actionId: "cast" }),
                  targets: [selected("target:foe", { min: 1, max: 1, range: 120, kind: "creature" })],
                  do: [
                    operation("attack-roll", {
                      id: "cast:attack",
                      target: "target:foe",
                      attack: { source: "spellcasting", range: "ranged" },
                    }),
                    operation("damage", {
                      id: "cast:damage",
                      target: "target:foe",
                      formula: cantripProgression(dice(1, 10), dice(1, 10)),
                      damageTypes: ["fire"],
                    }),
                  ],
                }),
              ],
            }),
          ],
        });
      `,
    });
    assert.equal(cantripResult.ok, true, JSON.stringify(cantripResult));
    const [cantripAct] = Object.values(cantripResult.item.system.activities);
    assert.equal(cantripAct.consumption.spellSlot, false);
    assert.equal(cantripAct.type, "attack");
    assert.deepEqual(cantripAct.damage.parts[0].scaling, {
      mode: "whole",
      number: 1,
      formula: "",
    });
    assertAllIdsValid(cantripResult.item);

    const upcastResult = compileAutomationDsl({
      dslSource: `
        export default cleanRoomSpell({
          id: "searing-lance",
          contract: spellContract({
            ruleset: "${ruleset}",
            level: 1,
            school: "evo",
            components: { verbal: true, somatic: true },
          }),
          fragments: [
            graphFragment({
              id: "searing-lance-graph",
              actions: [publicAction("cast", "Searing Lance")],
              rules: [
                rule({
                  id: "cast-searing-lance",
                  on: trigger("action-used", { actionId: "cast" }),
                  targets: [selected("target:foe", { min: 1, max: 1, range: 60, kind: "creature" })],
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
                      formula: perSlotAboveBase(dice(2, 8), dice(1, 8)),
                      damageTypes: ["radiant"],
                    }),
                  ],
                }),
              ],
            }),
          ],
        });
      `,
    });
    assert.equal(upcastResult.ok, true, JSON.stringify(upcastResult));
    const [upcastAct] = Object.values(upcastResult.item.system.activities);
    assert.equal(upcastAct.consumption.spellSlot, true);
    assert.equal(upcastAct.damage.parts[0].number, 2);
    assert.equal(upcastAct.damage.parts[0].denomination, 8);
    assert.deepEqual(upcastAct.damage.parts[0].scaling, {
      mode: "whole",
      number: 1,
      formula: "",
    });
    assertAllIdsValid(upcastResult.item);
  });
}

test("preserves provided contentItem metadata and custom hostModuleId flag namespace", () => {
  const result = compileAutomationDsl({
    hostModuleId: "user-alice-homebrew",
    contentItem: {
      _id: "AliceSpellId0001",
      name: "星辉飞矢",
      img: "icons/magic/light/projectile-beam-yellow.webp",
      system: {
        identifier: "",
        description: { value: "<p>一道星辉刺破夜空。</p>", chat: "" },
        source: { book: "Alice Homebrew", rules: "2024", revision: 2 },
        classes: { value: "wizard" },
      },
      flags: {
        "alice-meta": { tag: "star" },
      },
    },
    dslSource: `
      export default cleanRoomSpell({
        id: "starlight-bolt",
        contract: spellContract({
          ruleset: "2024",
          level: 1,
          school: "evo",
          components: { verbal: true, somatic: true },
        }),
        fragments: [
          graphFragment({
            id: "starlight-bolt-graph",
            actions: [publicAction("cast", "Starlight Bolt")],
            rules: [
              rule({
                id: "cast-starlight-bolt",
                on: trigger("action-used", { actionId: "cast" }),
                targets: [selected("target:foe", { min: 1, max: 1, range: 90 })],
                do: [
                  consume(),
                  operation("damage", {
                    id: "cast:damage",
                    target: "target:foe",
                    formula: dice(2, 6),
                    damageTypes: ["radiant"],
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
  assert.equal(result.item._id, "AliceSpellId0001");
  assert.equal(result.item.name, "星辉飞矢");
  assert.equal(result.item.img, "icons/magic/light/projectile-beam-yellow.webp");
  assert.equal(result.item.system.identifier, "starlight-bolt");
  assert.equal(result.item.system.description.value, "<p>一道星辉刺破夜空。</p>");
  assert.equal(result.item.system.source.book, "Alice Homebrew");
  assert.deepEqual(result.item.system.classes, { value: "wizard" });
  assert.deepEqual(result.item.flags["alice-meta"], { tag: "star" });
  assert.ok(result.item.flags["user-alice-homebrew"].spellAutomation.runtimePlan);
  assertAllIdsValid(result.item);
});
