import assert from "node:assert/strict";
import { mkdtempSync, rmSync, writeFileSync } from "node:fs";
import os from "node:os";
import path from "node:path";
import test from "node:test";
import { Value } from "typebox/value";
import {
  createContentPackTools,
  deterministicFoundryId,
} from "../src/main/content-pack-tools.js";
import { createFoundryTools } from "../src/main/foundry-tools.js";
import { AgentHost } from "../src/main/agent-host.js";
import { activeToolNames, activeToolNamesForProfile } from "../src/main/foundry-tool-policy.js";
import { prepareLobbySourceFile } from "../src/main/mt-lobby-file.js";
import { classifyTask, sideEffectClass, toolFamily } from "../src/main/telemetry/task-taxonomy.js";

test("content-pack tools expose strict object root schemas and sequential execution mode on pack_build", () => {
  const tools = new Map(createContentPackTools({}).map((tool) => [tool.name, tool]));
  for (const name of ["content_5e_fetch", "dsl_compile", "pack_build"]) {
    assert.equal(tools.has(name), true, name);
    const schema = tools.get(name).parameters;
    assert.equal(schema.type, "object", `${name} root type`);
    assert.equal(schema.anyOf, undefined, `${name} must not expose root anyOf`);
  }
  assert.equal(tools.get("pack_build").executionMode, "sequential");

  const fetchSchema = tools.get("content_5e_fetch").parameters;
  assert.equal(Value.Check(fetchSchema, { action: "search", kind: "monster", query: "成年红龙", source: "MM", limit: 10 }), true);
  assert.equal(Value.Check(fetchSchema, { action: "search", kind: "spell", query: "火球", source: "XPHB", ruleset: "2024", limit: 15 }), true);
  assert.equal(Value.Check(fetchSchema, { action: "search", kind: "rule", query: "水下战斗", ruleset: "both", limit: 10 }), true);
  assert.equal(Value.Check(fetchSchema, { action: "search", kind: "feat", query: "警觉", ruleset: "both", limit: 10 }), true);
  assert.equal(Value.Check(fetchSchema, { action: "rule", name: "力竭", ruleset: "2024" }), true);
  assert.equal(Value.Check(fetchSchema, { action: "feat", query: "巨武器大师", ruleset: "both" }), true);
  assert.equal(Value.Check(fetchSchema, { action: "search", kind: "monster", query: "dragon", limit: 31 }), false);

  const dslSchema = tools.get("dsl_compile").parameters;
  assert.equal(
    Value.Check(dslSchema, {
      items: [{ identifier: "second-wind", kind: "feat", dslSource: "kind: feat\nactivities: []" }],
      includeReference: true,
    }),
    true,
  );
  assert.equal(Value.Check(dslSchema, { items: [] }), false, "minItems 1");
  assert.equal(
    Value.Check(dslSchema, {
      items: Array.from({ length: 45 }, (_, i) => ({ identifier: `f-${i}`, kind: "feat", dslSource: "x: 1" })),
    }),
    true,
    "supports >30 items without artificial batch cap",
  );
  assert.equal(
    Value.Check(dslSchema, {
      items: [{ identifier: "x", kind: "weapon", dslSource: "x: 1" }],
    }),
    false,
    "kind restricted to spell|feat",
  );

  const packSchema = tools.get("pack_build").parameters;
  assert.equal(
    Value.Check(packSchema, {
      moduleId: "arcane-all-classes",
      title: "全职业合集",
      classes: Array.from({ length: 15 }, (_, i) => ({
        className: `Class-${i}`,
        subclassNames: Array.from({ length: 12 }, (__, j) => `Sub-${j}`),
      })),
      spells: Array.from({ length: 250 }, (_, i) => ({
        name: `Spell-${i}`,
        spellClasses: Array.from({ length: 25 }, (__, j) => `cls-${j}`),
      })),
      dslOverrides: Array.from({ length: 120 }, (_, i) => ({
        identifier: `feat-${i}`,
        dslSource: "x: 1",
        spellClasses: Array.from({ length: 25 }, (__, j) => `cls-${j}`),
      })),
    }),
    true,
    "pack_build imposes no artificial upper count caps on classes, spells, dslOverrides, subclassNames, and spellClasses",
  );
});

test("content-pack tools are wired into foundry-tools, AgentHost, telemetry, and both foundry/mtcompat prep allowlists", () => {
  const names = ["content_5e_fetch", "dsl_compile", "pack_build"];
  const foundryToolNames = new Set(createFoundryTools({}).map((tool) => tool.name));
  const host = new AgentHost({ log() {} });
  const hostToolNames = new Set(host.buildTools().map((tool) => tool.name));

  const prepFoundry = activeToolNamesForProfile("prep", "foundry");
  const prepMtcompat = activeToolNamesForProfile("prep", "mtcompat");
  const combatFoundry = activeToolNames("combat");
  const combatMtcompat = activeToolNamesForProfile("combat", "mtcompat");

  for (const name of names) {
    assert.equal(foundryToolNames.has(name), true, `foundry-tools includes ${name}`);
    assert.equal(hostToolNames.has(name), true, `AgentHost includes ${name}`);
    assert.equal(prepFoundry.includes(name), true, `foundry prep includes ${name}`);
    assert.equal(prepMtcompat.includes(name), true, `mtcompat prep includes ${name}`);
    assert.equal(combatFoundry.includes(name), false, `foundry combat excludes ${name}`);
    assert.equal(combatMtcompat.includes(name), false, `mtcompat combat excludes ${name}`);
  }
  for (const retired of ["foundry_5etools_fetch", "foundry_dsl_compile", "foundry_pack_build"]) {
    assert.equal(foundryToolNames.has(retired), false, `foundry-tools excludes ${retired}`);
    assert.equal(prepFoundry.includes(retired), false, `foundry prep excludes ${retired}`);
    assert.equal(prepMtcompat.includes(retired), false, `mtcompat prep excludes ${retired}`);
  }

  assert.equal(toolFamily("content_5e_fetch"), "world.inspect");
  assert.equal(toolFamily("dsl_compile"), "world.inspect");
  assert.equal(toolFamily("pack_build"), "prep.content_publish");
  assert.equal(sideEffectClass("content_5e_fetch"), "read");
  assert.equal(sideEffectClass("dsl_compile"), "read");
  assert.equal(sideEffectClass("pack_build"), "world_write");
  assert.equal(classifyTask({ shape: [{ family: toolFamily("pack_build"), count: 1 }] }), "prep.publish_content");
});

test("content_5e_fetch runs search (monster + class/subclass/spell with source filter), spell, and class blueprint modes without an open browser", async () => {
  const calls = [];
  const host = {
    getFoundryView: () => null,
  };
  const longText = "剑术大师说明。".repeat(120); // > 600 chars
  const [fetchTool] = createContentPackTools(host, {
    searchMonsters: async (params) => {
      calls.push({ fn: "searchMonsters", params });
      return {
        query: params.query,
        total: 1,
        results: [{ id: "adult-red-dragon|mm", en: "Adult Red Dragon", zh: "成年红龙", source: "MM", cr: "17", type: "dragon", size: "H" }],
      };
    },
    search5eContent: async (params) => {
      calls.push({ fn: "search5eContent", params });
      return { total: 1, results: [{ identifier: "fighter", name: "战士", enName: "Fighter", ruleset: "2024" }] };
    },
    fetch5eSpell: async (params) => {
      calls.push({ fn: "fetch5eSpell", params });
      return {
        identifier: "fireball",
        enName: "Fireball",
        zhName: "火球术",
        source: "XPHB",
        ruleset: "2024",
        spellClasses: ["sorcerer", "wizard"],
        rawSpell: {
          name: "火球术",
          ENG_name: "Fireball",
          level: 3,
          school: "V",
          time: [{ number: 1, unit: "action" }],
          range: { type: "point", distance: { type: "feet", amount: 150 } },
          duration: [{ type: "instant" }],
          components: { v: true, s: true, m: "a tiny ball of bat guano and sulfur" },
          entries: ["一道闪亮的光束造成 {@damage 8d6} 火焰伤害。"],
        },
      };
    },
    fetch5eClassBundle: async (params) => {
      calls.push({ fn: "fetch5eClassBundle", params });
      return {
        classIdentifier: "fighter",
        name: "战士",
        enName: "Fighter",
        ruleset: "2024",
        rawClass: {
          hd: { number: 1, faces: 10 },
          proficiency: ["str", "con"],
        },
        subclasses: [{ identifier: "battle-master", name: "战斗大师", enName: "Battle Master", source: "XPHB" }],
        features: [
          {
            identifier: "second-wind",
            name: "回气",
            enName: "Second Wind",
            level: 1,
            isSubclass: false,
            consumes: { max: "2", recovery: "sr" },
            plainText: "You have a limited well of physical and mental stamina.",
          },
          {
            identifier: "combat-superiority",
            name: "战斗优越",
            enName: "Combat Superiority",
            level: 3,
            isSubclass: true,
            subclassIdentifier: "battle-master",
            consumes: { max: "4", recovery: "sr" },
            plainText: longText,
          },
          {
            identifier: "epic-boon",
            name: "传奇恩惠",
            enName: "Epic Boon",
            level: 19,
            isSubclass: false,
            plainText: "Should be filtered out when maxLevel=5.",
          },
        ],
      };
    },
    fetch5eRule: async (params) => {
      calls.push({ fn: "fetch5eRule", params });
      return {
        query: params.query,
        ruleset: params.ruleset ?? "2024",
        total: 1,
        entries: [
          {
            identifier: "exhaustion",
            category: "condition",
            name: "力竭",
            enName: "Exhaustion",
            source: "XPHB",
            ruleset: "2024",
            plainText: "D20 检定减少力竭等级×2，速度减少力竭等级×5 尺。",
          },
        ],
      };
    },
    fetch5eFeat: async (params) => {
      calls.push({ fn: "fetch5eFeat", params });
      return {
        query: params.query,
        ruleset: params.ruleset ?? "both",
        total: 2,
        entries: [
          { identifier: "alert", name: "警觉", enName: "Alert", source: "PHB", ruleset: "2014", plainText: "先攻 +5。" },
          { identifier: "alert", name: "警觉", enName: "Alert", source: "XPHB", ruleset: "2024", plainText: "先攻熟练与先攻互换。" },
        ],
      };
    },
  });

  // Invalid union branch rejected before dispatch
  const invalidBranch = await fetchTool.execute("f-bad", { action: "spell", className: "Fighter" });
  assert.equal(invalidBranch.details.status, "rejected");
  assert.equal(invalidBranch.details.code, "INPUT_INVALID");
  assert.equal(calls.length, 0);

  // Monster search requires non-empty query
  const missingMonsterQuery = await fetchTool.execute("f-m-empty-1", { action: "search", kind: "monster" });
  assert.equal(missingMonsterQuery.details.status, "rejected");
  assert.equal(missingMonsterQuery.details.code, "INPUT_INVALID");
  assert.equal(calls.length, 0);

  const blankMonsterQuery = await fetchTool.execute("f-m-empty-2", { action: "search", kind: "monster", query: "   " });
  assert.equal(blankMonsterQuery.details.status, "rejected");
  assert.equal(blankMonsterQuery.details.code, "INPUT_INVALID");
  assert.equal(calls.length, 0);

  // 1a) search (monster)
  const monsterRes = await fetchTool.execute("f-m-1", {
    action: "search",
    kind: "monster",
    query: "  成年红龙 ",
    source: " MM ",
    limit: 5,
  });
  assert.equal(monsterRes.details.total, 1);
  assert.equal(monsterRes.details.results[0].id, "adult-red-dragon|mm");
  assert.equal(JSON.parse(monsterRes.content[0].text).results[0].zh, "成年红龙");
  assert.deepEqual(calls[0], {
    fn: "searchMonsters",
    params: { query: "成年红龙", source: "MM", limit: 5 },
  });

  // 1b) search (class/spell with optional source)
  const searchRes = await fetchTool.execute("f-1", {
    action: "search",
    kind: "class",
    query: " 战士 ",
    source: " XPHB ",
    ruleset: "2024",
    limit: 5,
  });
  assert.equal(searchRes.details.total, 1);
  assert.deepEqual(calls[1], {
    fn: "search5eContent",
    params: { kind: "class", query: "战士", source: "XPHB", ruleset: "2024", limit: 5 },
  });

  // 2) spell
  const spellRes = await fetchTool.execute("f-2", {
    action: "spell",
    name: " 火球术 ",
    source: " XPHB ",
    ruleset: "2024",
  });
  assert.equal(spellRes.details.identifier, "fireball");
  assert.equal(spellRes.details.level, 3);
  assert.deepEqual(spellRes.details.spellClasses, ["sorcerer", "wizard"]);
  assert.match(spellRes.details.plainText, /8d6 火焰伤害/);

  // 3) class
  const classRes = await fetchTool.execute("f-3", {
    action: "class",
    className: "Fighter",
    subclassNames: ["Battle Master"],
    ruleset: "2024",
    maxLevel: 5,
  });
  assert.deepEqual(calls[3], {
    fn: "fetch5eClassBundle",
    params: {
      className: "Fighter",
      subclassNames: ["Battle Master"],
      ruleset: "2024",
      maxLevel: 5,
      includeSpells: false,
    },
  });
  assert.equal(classRes.details.identifier, "fighter");
  assert.equal(classRes.details.hd, 10);
  assert.deepEqual(classRes.details.saves, ["str", "con"]);
  assert.equal(classRes.details.features.length, 2, "Lv 19 feature filtered by maxLevel=5");
  assert.equal(classRes.details.features[1].identifier, "combat-superiority");
  assert.equal(classRes.details.features[1].isSubclass, true);
  assert.equal(classRes.details.features[1].subclassIdentifier, "battle-master");
  assert.ok(classRes.details.features[1].plainText.length <= 600, "plainText truncated to <= 600 chars");
  assert.ok(classRes.details.features[1].plainText.endsWith("…"));

  // 4) rule & feat (including blank rejection and ruleset='both')
  const blankRule = await fetchTool.execute("f-rule-empty", { action: "rule", name: "   " });
  assert.equal(blankRule.details.status, "rejected");
  assert.equal(blankRule.details.code, "INPUT_INVALID");

  const ruleRes = await fetchTool.execute("f-4", {
    action: "rule",
    name: " 力竭 ",
    source: " XPHB ",
    ruleset: "2024",
  });
  assert.equal(ruleRes.details.total, 1);
  assert.equal(ruleRes.details.entries[0].identifier, "exhaustion");
  assert.deepEqual(calls[4], {
    fn: "fetch5eRule",
    params: { name: "力竭", query: "力竭", source: "XPHB", ruleset: "2024" },
  });

  const featRes = await fetchTool.execute("f-5", {
    action: "feat",
    query: " 警觉 ",
    ruleset: "both",
  });
  assert.equal(featRes.details.total, 2);
  assert.deepEqual(calls[5], {
    fn: "fetch5eFeat",
    params: { name: "警觉", query: "警觉", ruleset: "both" },
  });
});

test("dsl_compile batch-compiles items offline and returns actionable diagnostics + optional reference", async () => {
  const [, dslTool] = createContentPackTools(
    {},
    {
      compileAutomationDsl: async ({ dslSource, contentItem }) => {
        assert.match(contentItem._id, /^[A-Za-z0-9]{16}$/);
        if (dslSource.includes("bad_key")) {
          return {
            ok: false,
            stage: "schema",
            diagnostics: [
              {
                code: "UNKNOWN_PROPERTY",
                path: "/activities/0/bad_key",
                message: "Unknown property 'bad_key'",
                didYouMean: "healing",
                allowedValues: ["damage", "healing", "save"],
                fixHint: "Replace 'bad_key' with 'healing'.",
              },
            ],
          };
        }
        return {
          ok: true,
          summary: `${contentItem.identifier}: 1 heal activity, 1 effect`,
          item: {
            _id: contentItem._id,
            name: contentItem.name,
            type: contentItem.type,
            system: {
              identifier: contentItem.identifier,
              activities: { act1: { _id: "act1", name: "回气治疗", type: "heal" } },
            },
            effects: [{ _id: "eff1", name: "战术移速加成" }],
          },
          compilation: {},
        };
      },
      listDslPrimitivesReference: () => ({ version: "1.0", activityTypes: ["attack", "save", "heal", "utility"] }),
    },
  );

  const batch = await dslTool.execute("dsl-1", {
    items: [
      { identifier: "second-wind", kind: "feat", name: "回气", dslSource: "activities: [{ type: heal }]" },
      { identifier: "broken-feat", kind: "feat", dslSource: "activities: [{ bad_key: true }]" },
    ],
    includeReference: true,
  });

  assert.equal(batch.details.ok, false);
  assert.equal(batch.details.passedCount, 1);
  assert.equal(batch.details.failedCount, 1);
  assert.deepEqual(batch.details.results[0], {
    ok: true,
    identifier: "second-wind",
    kind: "feat",
    summary: "second-wind: 1 heal activity, 1 effect",
    activityNames: ["回气治疗"],
    effectNames: ["战术移速加成"],
  });
  assert.equal(batch.details.results[1].ok, false);
  assert.equal(batch.details.results[1].diagnostics[0].didYouMean, "healing");
  assert.equal(batch.details.results[1].diagnostics[0].fixHint, "Replace 'bad_key' with 'healing'.");
  assert.deepEqual(batch.details.reference.activityTypes, ["attack", "save", "heal", "utility"]);

  // Batch with >30 items compiles cleanly in one call
  const largeItems = Array.from({ length: 35 }, (_, i) => ({
    identifier: `feat-${i}`,
    kind: "feat",
    name: `特性 ${i}`,
    dslSource: "activities: [{ type: heal }]",
  }));
  const largeBatch = await dslTool.execute("dsl-large", { items: largeItems });
  assert.equal(largeBatch.details.ok, true);
  assert.equal(largeBatch.details.passedCount, 35);
  assert.equal(largeBatch.details.failedCount, 0);
  assert.equal(largeBatch.details.results.length, 35);
});

test("pack_build (module_zip) builds a valid prep-fenced ZIP accepted by prepareLobbySourceFile and rejects path traversal or failed DSL", async (t) => {
  const prepDir = mkdtempSync(path.join(os.tmpdir(), "arcane-pack-build-"));
  t.after(() => rmSync(prepDir, { recursive: true, force: true }));

  let zipBuilderCalls = 0;
  /** @type {any[]} */
  const seenContentItems = [];
  const host = {
    cwd: () => prepDir,
    lobbyFileRoots: () => [prepDir],
  };

  const makeTools = (compileImpl) =>
    createContentPackTools(host, {
      fetch5eClassBundle: async ({ className }) => ({
        identifier: "fighter",
        name: className,
        enName: "Fighter",
        hd: 10,
        saves: ["str", "con"],
        ruleset: "2024",
        features: [
          {
            identifier: "second-wind",
            name: "回气",
            enName: "Second Wind",
            level: 1,
            description: "<p>恢复 1d10 + 战士等级生命值。</p>",
            source: { book: "XPHB", rules: "2024" },
          },
        ],
      }),
      fetch5eSpell: async ({ name }) => ({
        identifier: "shield",
        name,
        enName: "Shield",
        source: "XPHB",
        ruleset: "2024",
        spellClasses: ["wizard", "sorcerer"],
        description: "<p>+5 AC until start of next turn.</p>",
      }),
      compile5eSpellToItem: (spell, { moduleId, spellClasses }) => ({
        _id: deterministicFoundryId(`${moduleId}:spell:${spell.identifier}`),
        name: spell.name,
        type: "spell",
        img: "icons/magic/defensive/shield-barrier-blue.webp",
        system: {
          identifier: spell.identifier,
          description: { value: spell.description },
          source: { book: spell.source, rules: "2024" },
        },
        flags: { arcanedesk: { spellClasses: spellClasses ?? spell.spellClasses } },
      }),
      compile5eClassBundleToPackDocs: (bundle, { moduleId, featureOverrides }) => {
        const swId = deterministicFoundryId(`${moduleId}:feat:second-wind`);
        const baseFeat = {
          _id: swId,
          name: "回气",
          type: "feat",
          img: "icons/magic/life/heart-cross-strong-green.webp",
          system: {
            identifier: "second-wind",
            description: { value: "<p>恢复 1d10 + 战士等级生命值。</p>" },
            source: { book: "XPHB", rules: "2024" },
          },
        };
        const chosenFeat = featureOverrides?.["second-wind"] ?? baseFeat;
        return {
          classes: [
            {
              _id: deterministicFoundryId(`${moduleId}:class:${bundle.identifier}`),
              name: "战士",
              type: "class",
              system: { identifier: "fighter" },
            },
          ],
          features: [chosenFeat],
          spells: [],
        };
      },
      compileAutomationDsl: compileImpl,
      buildFoundryModuleZip: async ({ outputZipPath, packs }) => {
        zipBuilderCalls += 1;
        const fakeZip = Buffer.from(JSON.stringify({ packs: Object.keys(packs) }));
        writeFileSync(outputZipPath, fakeZip);
        return { zipPath: outputZipPath, byteLength: fakeZip.byteLength };
      },
    });

  const [, , packTool] = makeTools(async ({ dslSource, contentItem, hostModuleId, ruleset }) => {
    seenContentItems.push({ contentItem, hostModuleId, ruleset });
    if (dslSource.includes("SYNTAX_ERROR")) {
      return {
        ok: false,
        stage: "parse",
        diagnostics: [{ code: "PARSE_ERROR", message: "Invalid YAML", fixHint: "Check indentation." }],
      };
    }
    return {
      ok: true,
      summary: "compiled",
      item: {
        ...contentItem,
        system: {
          ...contentItem.system,
          activities: { heal1: { _id: "heal1", type: "heal", name: "Second Wind Heal" } },
        },
        effects: [{ _id: "eff1", name: "Shield +5 AC" }],
      },
      compilation: {},
    };
  });

  // 1) Reject '..' path traversal before doing any work
  const traversal = await packTool.execute("pb-traverse", {
    moduleId: "arcane-fighter-2024",
    title: "战士合集",
    outputFileName: "../escape.zip",
    classes: [{ className: "战士" }],
  });
  assert.equal(traversal.details.status, "rejected");
  assert.equal(traversal.details.code, "FILE_OUTSIDE_FENCE");
  assert.equal(zipBuilderCalls, 0);

  // 2) Reject unmatched dslOverrides identifier with DSL_COMPILATION_FAILED before writing ZIP
  const unknownId = await packTool.execute("pb-unknown", {
    moduleId: "arcane-fighter-2024",
    title: "战士合集",
    classes: [{ className: "战士" }],
    dslOverrides: [{ identifier: "non-existent-feature", dslSource: "activities: []" }],
  });
  assert.equal(unknownId.details.status, "rejected");
  assert.equal(unknownId.details.code, "DSL_COMPILATION_FAILED");
  assert.equal(unknownId.details.failures[0].diagnostics[0].code, "UNKNOWN_OVERRIDE_IDENTIFIER");
  assert.deepEqual(unknownId.details.failures[0].diagnostics[0].allowedValues, ["second-wind"]);
  assert.equal(zipBuilderCalls, 0);

  // 3) Reject failing DSL compilation with DSL_COMPILATION_FAILED before writing ZIP
  const failedDsl = await packTool.execute("pb-fail-dsl", {
    moduleId: "arcane-fighter-2024",
    title: "战士合集",
    classes: [{ className: "战士" }],
    dslOverrides: [{ identifier: "second-wind", dslSource: "SYNTAX_ERROR" }],
  });
  assert.equal(failedDsl.details.status, "rejected");
  assert.equal(failedDsl.details.code, "DSL_COMPILATION_FAILED");
  assert.equal(failedDsl.details.failures[0].diagnostics[0].code, "PARSE_ERROR");
  assert.equal(zipBuilderCalls, 0);

  // 4) Happy path: builds ZIP with hydrated contentItems and produces a lobby-ready sourcePath
  seenContentItems.length = 0;
  const okRes = await packTool.execute("pb-ok", {
    moduleId: "arcane-fighter-2024",
    title: "战士（战斗大师）1-20级自动化合集",
    ruleset: "2024",
    classes: [{ className: "战士", subclassNames: ["战斗大师"], maxLevel: 20 }],
    spells: [{ name: "护盾术", spellClasses: ["wizard", "eldritch-knight"] }],
    dslOverrides: [
      { identifier: "second-wind", dslSource: "activities: [{ type: heal }]" },
      { identifier: "shield", dslSource: "effects: [{ name: '+5 AC' }]" },
    ],
  });

  assert.equal(okRes.details.status, "completed");
  assert.equal(okRes.details.moduleId, "arcane-fighter-2024");
  assert.equal(okRes.details.sourcePath, "arcane-fighter-2024.zip");
  assert.ok(okRes.details.byteLength > 0);
  assert.deepEqual(okRes.details.packCounts, { classes: 1, features: 1, spells: 1 });
  assert.deepEqual(okRes.details.packIdsForCampaign, [
    "user-arcane-fighter-2024.classes",
    "user-arcane-fighter-2024.features",
    "user-arcane-fighter-2024.spells",
  ]);
  assert.deepEqual(okRes.details.dslCompiledIdentifiers, ["second-wind", "shield"]);
  assert.match(okRes.details.nextStepHint, /map_lobby_import_start/);

  // Verify contentItem hydration passed real description, img, spellClasses, and 16-char _id
  assert.equal(seenContentItems.length, 2);
  assert.match(seenContentItems[0].contentItem._id, /^[A-Za-z0-9]{16}$/);
  assert.match(seenContentItems[0].contentItem.description, /恢复 1d10/);
  assert.equal(seenContentItems[0].contentItem.img, "icons/magic/life/heart-cross-strong-green.webp");
  assert.deepEqual(seenContentItems[1].contentItem.spellClasses, ["wizard", "eldritch-knight"]);
  assert.deepEqual(
    seenContentItems[1].contentItem.flags["arcane-fighter-2024"].spellClasses,
    ["wizard", "eldritch-knight"],
  );
  assert.equal(seenContentItems[1].contentItem.system.classes.value, "wizard, eldritch-knight");

  // Verify map_lobby_import_start's prepareLobbySourceFile accepts sourcePath immediately!
  const preparedFile = await prepareLobbySourceFile(okRes.details.sourcePath, { roots: [prepDir] });
  assert.equal(preparedFile.filename, "arcane-fighter-2024.zip");
  assert.equal(preparedFile.size, okRes.details.byteLength);
});

test("pack_build (world_items) enforces lobby rejection, input validation, GM readiness, and creates/updates world Items", async () => {
  const EFFECT_ID = "effStarSlash0001";
  const ACT_ID = "actStarSlash0001";
  const baseDeps = {
    compileAutomationDsl: async ({ contentItem }) => ({
      ok: true,
      summary: "ok",
      item: {
        _id: contentItem._id,
        name: contentItem.name,
        type: contentItem.type,
        img: contentItem.img,
        system: {
          ...contentItem.system,
          activities: {
            [ACT_ID]: {
              _id: ACT_ID,
              type: "heal",
              name: "Heal",
              effects: [{ _id: EFFECT_ID }],
            },
          },
        },
        effects: [{ _id: EFFECT_ID, name: "Blessed" }],
        flags: contentItem.flags,
      },
      compilation: {},
    }),
  };

  // 1) Reject lobby/auth pages
  for (const kind of ["lobby", "auth"]) {
    const [, , tool] = createContentPackTools(
      {
        lobbyClient: () => ({ classifyPanelUrl: () => ({ kind }) }),
      },
      baseDeps,
    );
    const res = await tool.execute(`wi-${kind}`, {
      targetMode: "world_items",
      dslOverrides: [{ identifier: "star-slash", kind: "feat", name: "星界斩", dslSource: "x: 1" }],
    });
    assert.equal(res.details.status, "rejected");
    assert.equal(res.details.code, "PROFILE_MISMATCH");
  }

  // 2) Reject missing input and non-ready / non-GM page
  const [, , notReadyTool] = createContentPackTools(
    {
      panelProfileId: () => "foundry",
      getFoundryView: () => ({ webContents: { isDestroyed: () => false } }),
    },
    {
      ...baseDeps,
      inspectPage: async () => ({ ok: true, state: { ready: true, gm: false } }),
    },
  );
  const emptyInput = await notReadyTool.execute("wi-empty", { targetMode: "world_items" });
  assert.equal(emptyInput.details.status, "rejected");
  assert.equal(emptyInput.details.code, "INPUT_INVALID");

  const notGm = await notReadyTool.execute("wi-not-gm", {
    targetMode: "world_items",
    dslOverrides: [{ identifier: "star-slash", kind: "feat", name: "星界斩", dslSource: "x: 1" }],
  });
  assert.equal(notGm.details.status, "rejected");
  assert.equal(notGm.details.code, "PAGE_NOT_READY");

  // 3) Execute real generated world_items upsert script against simulated Foundry world (create + update!)
  const worldItems = [];
  const folders = [];
  const createItemCalls = [];
  const createEmbeddedCalls = [];
  const fakeGame = {
    ready: true,
    user: { isGM: true },
    folders,
    items: worldItems,
  };
  const fakeFolderClass = {
    create: async (data) => {
      const folder = { id: `fld-${folders.length + 1}`, ...data };
      folders.push(folder);
      return folder;
    },
  };
  const fakeItemClass = {
    create: async (data, opts) => {
      createItemCalls.push({ opts });
      const id = opts?.keepId === true && data._id ? data._id : `itmRand${worldItems.length + 1}`;
      const keepFx = opts?.keepId === true || opts?.keepEmbeddedIds === true;
      const doc = {
        id,
        _id: id,
        uuid: `Item.${id}`,
        name: data.name,
        type: data.type,
        folder: data.folder ?? null,
        system: structuredClone(data.system ?? {}),
        effects: structuredClone(data.effects ?? []).map((e, idx) => ({
          ...e,
          _id: keepFx ? e._id : `randCreateFx000${idx}`,
        })),
        flags: structuredClone(data.flags ?? {}),
        update: async (patch) => {
          doc.name = patch.name ?? doc.name;
          if (patch.system) doc.system = patch.system;
        },
        deleteEmbeddedDocuments: async (_type, ids) => {
          doc.effects = doc.effects.filter((e) => !ids.includes(e._id) && !ids.includes(e.id));
        },
        createEmbeddedDocuments: async (type, docs, options) => {
          createEmbeddedCalls.push({ type, options });
          const inserted = structuredClone(docs).map((e, idx) => ({
            ...e,
            // Simulate Foundry assigning random ActiveEffect _id when { keepId: true } is missing
            _id: options?.keepId === true ? e._id : `randUpdateFx000${idx}`,
          }));
          doc.effects.push(...inserted);
          return inserted;
        },
      };
      worldItems.push(doc);
      return doc;
    },
  };

  const [, , liveTool] = createContentPackTools(
    {
      panelProfileId: () => "foundry",
      getFoundryView: () => ({ webContents: { isDestroyed: () => false } }),
    },
    {
      ...baseDeps,
      inspectPage: async () => ({ ok: true, state: { ready: true, gm: true } }),
      evaluate: async (_wc, expression) => {
        const fn = new Function("game", "Item", "Folder", `return ${expression};`);
        const value = await fn(fakeGame, fakeItemClass, fakeFolderClass);
        return { status: "completed", value };
      },
    },
  );

  // First call: creates the automated Item in folder "自动化特性"
  const created = await liveTool.execute("wi-create", {
    targetMode: "world_items",
    targetFolder: "自动化特性",
    dslOverrides: [{ identifier: "star-slash", kind: "feat", name: "星界斩", dslSource: "x: 1" }],
  });
  assert.equal(created.details.status, "completed");
  assert.equal(created.details.createdCount, 1);
  assert.equal(created.details.updatedCount, 0);
  assert.equal(created.details.itemUuids.length, 1);
  assert.match(created.details.itemUuids[0], /^Item\.[A-Za-z0-9]{16}$/);
  assert.equal(folders.length, 1);
  assert.equal(folders[0].name, "自动化特性");

  // Seed an obsolete activity key on the world item and re-run: updates in place and cleans stale activity
  worldItems[0].system.activities.actOld = { _id: "actOld", type: "utility" };
  const updated = await liveTool.execute("wi-update", {
    targetMode: "world_items",
    targetFolder: "自动化特性",
    dslOverrides: [{ identifier: "star-slash", kind: "feat", name: "星界斩（二阶）", dslSource: "x: 2" }],
  });
  assert.equal(updated.details.status, "completed");
  assert.equal(updated.details.createdCount, 0);
  assert.equal(updated.details.updatedCount, 1);
  assert.deepEqual(updated.details.itemUuids, created.details.itemUuids);
  assert.equal(worldItems[0].name, "星界斩（二阶）");
  assert.equal("-=actOld" in worldItems[0].system.activities, true, "stale activity key cleaned via -=actOld");
  assert.deepEqual(createItemCalls[0].opts, { keepId: true, keepEmbeddedIds: true });
  assert.equal(createEmbeddedCalls.length, 1);
  assert.deepEqual(createEmbeddedCalls[0], { type: "ActiveEffect", options: { keepId: true } });
  assert.equal(worldItems[0].effects[0]._id, EFFECT_ID);
  assert.equal(
    worldItems[0].system.activities[ACT_ID].effects[0]._id,
    worldItems[0].effects[0]._id,
    "activity.effects[0]._id must preserve reference to updated ActiveEffect._id",
  );
});
