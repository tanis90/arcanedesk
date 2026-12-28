import assert from "node:assert/strict";
import { mkdtempSync, readdirSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterEach, describe, it } from "node:test";
import {
  compile5eClassBundleToPackDocs,
  compile5eSpellToItem,
  fetch5eClassBundle,
  fetch5eSpell,
  FOUNDRY_ID_RE,
  resolveDefaultCacheDir,
  search5eContent,
} from "../dist/index.js";
import { buildClericAndSpellsFixture, buildFighterClassFixture } from "./fixtures.mjs";

const tempDirs = [];

function makeTempCache() {
  const dir = mkdtempSync(join(tmpdir(), "content-5etools-test-"));
  tempDirs.push(dir);
  return dir;
}

afterEach(() => {
  while (tempDirs.length > 0) {
    const dir = tempDirs.pop();
    rmSync(dir, { recursive: true, force: true });
  }
});

function createMockFetch(routes) {
  const calls = [];
  const fetchImpl = async (url) => {
    calls.push(url);
    const handler = routes[url];
    if (!handler) {
      return new Response("Not Found", { status: 404 });
    }
    if (typeof handler === "function") {
      return await handler(url);
    }
    return new Response(JSON.stringify(handler), {
      status: 200,
      headers: { "content-type": "application/json" },
    });
  };
  return { fetchImpl, calls };
}

describe("search5eContent, fetch5eSpell & compile5eSpellToItem", () => {
  it("searches classes/subclasses/spells, caches on disk, falls back to English mirror, and compiles spells", async () => {
    const cacheDir = makeTempCache();
    const fighterData = buildFighterClassFixture();
    const { clericClassFile, spellsXphb, sourcesJson } = buildClericAndSpellsFixture();

    const { fetchImpl, calls } = createMockFetch({
      "https://cn.example/data/class/index.json": {
        fighter: "class-fighter.json",
        cleric: "class-cleric.json",
      },
      "https://cn.example/data/class/class-fighter.json": fighterData,
      "https://cn.example/data/class/class-cleric.json": clericClassFile,
      "https://cn.example/data/spells/index.json": { XPHB: "spells-xphb.json" },
      "https://cn.example/data/spells/spells-xphb.json": spellsXphb,
      "https://cn.example/data/spells/sources.json": sourcesJson,
    });

    const opts = { baseUrls: ["https://cn.example"], cacheDir, fetchImpl };

    const callsBeforeSearch = calls.length;
    const classHits = await search5eContent({ kind: "class", query: "牧师", ruleset: "2024" }, opts);
    assert.equal(classHits.total, 1);
    assert.equal(classHits.results[0].identifier, "cleric");

    const subHits = await search5eContent(
      { kind: "subclass", className: "战士", query: "Battle Master", ruleset: "2024" },
      opts,
    );
    assert.equal(subHits.total, 1);
    assert.equal(subHits.results[0].identifier, "battle-master");
    assert.equal(subHits.results[0].source, "XPHB");

    const spellSearchHits = await search5eContent(
      { kind: "spell", className: "牧师", ruleset: "2024" },
      opts,
    );
    assert.ok(spellSearchHits.total >= 50, "Local 2024 Cleric spell index should contain full official Cleric list");
    assert.ok(spellSearchHits.results.every((s) => s.spellClasses.includes("cleric")));
    assert.equal(calls.length, callsBeforeSearch, "search5eContent must run 100% offline with zero network calls");

    const fireball = await fetch5eSpell({ name: "火球术", ruleset: "2024" }, opts);
    assert.equal(fireball.identifier, "fireball");
    assert.equal(fireball.enName, "Fireball");
    assert.equal(fireball.zhName, "火球术");
    assert.deepEqual(fireball.spellClasses, ["sorcerer", "wizard"]); // WoW "Mage" filtered out!
    assert.equal(fireball.fellBackToEnglish, false);

    // Second fetch hits 7-day disk cache with 0 network requests
    const callsAfterFirstSpell = calls.length;
    const fireballCached = await fetch5eSpell({ name: "Fireball", ruleset: "2024" }, opts);
    assert.equal(calls.length, callsAfterFirstSpell, "Disk cache should prevent redundant network calls");
    assert.equal(fireballCached.identifier, "fireball");

    const fireballItem = compile5eSpellToItem(fireball, { moduleId: "test-mod" });
    assert.match(fireballItem._id, FOUNDRY_ID_RE);
    assert.equal(fireballItem.type, "spell");
    assert.deepEqual(fireballItem.ownership, { default: 2 });
    assert.equal(fireballItem.system.school, "evo");
    assert.equal(fireballItem.system.source.rules, "2024");
    assert.deepEqual(fireballItem.flags["test-mod"].spellClasses, ["sorcerer", "wizard"]);
    assert.equal(fireballItem.system.classes.value, "sorcerer, wizard");
    assert.ok(fireballItem.system.description.value.includes("升环施法 / At Higher Levels."));
    assert.equal(fireballItem.system.target.template.type, "sphere");
    assert.equal(fireballItem.system.target.template.size, "20");

    const fbActs = Object.values(fireballItem.system.activities);
    assert.equal(fbActs.length, 1);
    assert.equal(fbActs[0].type, "save");
    assert.deepEqual(fbActs[0].save.ability, ["dex"]);
    assert.equal(fbActs[0].damage.onSave, "half");
    assert.equal(fbActs[0].damage.parts[0].number, 8);
    assert.equal(fbActs[0].damage.parts[0].denomination, 6);
    assert.deepEqual(fbActs[0].damage.parts[0].types, ["fire"]);
    assert.equal(fbActs[0].damage.parts[0].scaling.mode, "whole");
    assert.equal(fbActs[0].damage.parts[0].scaling.number, 1);
    assert.equal(fbActs[0].consumption.spellSlot, true);
    assert.equal(fbActs[0].midiProperties.confirmTargets, "never");
    assert.equal(fbActs[0].midiProperties.forceDialog, false);

    // Check Revivify cp -> gp conversion & Cure Wounds heal activity
    const revivify = await fetch5eSpell({ name: "回生术", ruleset: "2024" }, opts);
    const revItem = compile5eSpellToItem(revivify, { moduleId: "test-mod" });
    assert.equal(revItem.system.materials.cost, 300);
    assert.equal(revItem.system.materials.consumed, true);
    assert.ok(revItem.system.properties.includes("material"));

    const cure = await fetch5eSpell({ name: "Cure Wounds", ruleset: "2024" }, opts);
    const cureItem = compile5eSpellToItem(cure, { moduleId: "test-mod" });
    const cureAct = Object.values(cureItem.system.activities)[0];
    assert.equal(cureAct.type, "heal");
    assert.equal(cureAct.healing.number, 2);
    assert.equal(cureAct.healing.denomination, 8);
    assert.equal(cureAct.healing.bonus, "@mod");
    assert.equal(cureAct.healing.scaling.mode, "whole");
    assert.equal(cureAct.healing.scaling.number, 2);

    // Verify English mirror fallback when primary mirror fails
    const fallbackCacheDir = makeTempCache();
    const { fetchImpl: fbFetch } = createMockFetch({
      "https://broken-cn.example/data/spells/index.json": () => new Response("Upstream Error", { status: 502 }),
      "https://en-mirror.example/data/spells/index.json": { PHB: "spells-phb.json" },
      "https://en-mirror.example/data/spells/spells-phb.json": {
        spell: [
          {
            name: "Eldritch Blast",
            source: "PHB",
            level: 0,
            school: "V",
            time: [{ number: 1, unit: "action" }],
            range: { type: "point", distance: { type: "feet", amount: 120 } },
            components: { v: true, s: true },
            duration: [{ type: "instant" }],
            entries: ["A beam of crackling energy streaks toward a creature. {@damage 1d10} force damage."],
            spellAttack: ["R"],
            damageInflict: ["force"],
          },
        ],
      },
      "https://en-mirror.example/data/spells/sources.json": {
        PHB: {
          "Eldritch Blast": {
            class: [{ name: "Warlock", source: "PHB" }],
          },
        },
      },
    });

    const eb = await fetch5eSpell(
      { name: "Eldritch Blast", ruleset: "2014" },
      { baseUrls: ["https://broken-cn.example", "https://en-mirror.example"], cacheDir: fallbackCacheDir, fetchImpl: fbFetch },
    );
    assert.equal(eb.fellBackToEnglish, true);
    assert.equal(eb.origin, "https://en-mirror.example");
    assert.deepEqual(eb.spellClasses, ["warlock"]);
    const ebItem = compile5eSpellToItem(eb, { moduleId: "test-mod" });
    const ebAct = Object.values(ebItem.system.activities)[0];
    assert.equal(ebAct.type, "attack");
    assert.equal(ebAct.consumption.spellSlot, false);
  });
});

describe("compile5eClassBundleToPackDocs — Martial (Fighter + Battle Master Lv 1–20)", () => {
  it("compiles full Lv 1–20 Fighter + Battle Master advancements (2024 & 2014), extra ASIs at 6 & 14, and traits", async () => {
    const cacheDir = makeTempCache();
    const fighterData = buildFighterClassFixture();
    // Add 2014 PHB Fighter entry with Lv 19 ASI and 5d4 × 10 goldAlternative
    fighterData.class.push({
      name: "战士",
      ENG_name: "Fighter",
      source: "PHB",
      edition: "classic",
      hd: { number: 1, faces: 10 },
      proficiency: ["str", "con"],
      startingProficiencies: {
        armor: ["light", "medium", "heavy", "shield"],
        weapons: ["simple", "martial"],
        skills: [{ choose: { from: ["athletics", "perception", "survival"], count: 2 } }],
      },
      startingEquipment: {
        goldAlternative: "{@dice 5d4 × 10|5d4 × 10|起始金币}",
      },
      classFeatures: [
        "回气|战士||1",
        "动作如潮|战士||2",
        { classFeature: "武术范型|战士||3", gainSubclassFeature: true },
        "属性值提升|战士||4",
        "额外攻击|战士||5",
        "属性值提升|战士||6",
        "属性值提升|战士||8",
        "属性值提升|战士||12",
        "属性值提升|战士||14",
        "属性值提升|战士||16",
        "属性值提升|战士||19",
      ],
    });
    for (const lv of [1, 2, 3, 4, 5, 6, 8, 12, 14, 16, 19]) {
      const isAsi = [4, 6, 8, 12, 14, 16, 19].includes(lv);
      fighterData.classFeature.push({
        name: isAsi ? "属性值提升" : lv === 1 ? "回气" : lv === 2 ? "动作如潮" : lv === 3 ? "武术范型" : "额外攻击",
        ENG_name: isAsi
          ? "Ability Score Improvement"
          : lv === 1
            ? "Second Wind"
            : lv === 2
              ? "Action Surge"
              : lv === 3
                ? "Martial Archetype"
                : "Extra Attack",
        source: "PHB",
        className: "战士",
        classSource: "PHB",
        level: lv,
        entries: ["2014 PHB 特性。"],
      });
    }

    const { fetchImpl } = createMockFetch({
      "https://cn.example/data/class/index.json": { fighter: "class-fighter.json" },
      "https://cn.example/data/class/class-fighter.json": fighterData,
    });

    const bundle = await fetch5eClassBundle(
      {
        className: "战士",
        subclassNames: ["战斗大师"],
        ruleset: "2024",
        maxLevel: 20,
      },
      { baseUrls: ["https://cn.example"], cacheDir, fetchImpl },
    );

    assert.equal(bundle.classIdentifier, "fighter");
    assert.equal(bundle.subclassUnlockLevel, 3);
    assert.deepEqual(bundle.asiLevels, [4, 6, 8, 12, 14, 16]);
    assert.ok(!bundle.classFeatures.some((f) => f.enName === "Martial Versatility"));
    assert.ok(bundle.subclasses[0].features.some((f) => f.identifier === "combat-superiority"));
    assert.ok(bundle.subclasses[0].features.some((f) => f.identifier === "student-of-war"));

    const compiled = compile5eClassBundleToPackDocs(bundle, { moduleId: "fighter-pack" });
    assert.equal(compiled.packs.classes.length, 1);
    assert.equal(compiled.packs.subclasses.length, 1);
    assert.equal(compiled.packs.spells.length, 0);

    const classDoc = compiled.packs.classes[0];
    assert.match(classDoc._id, FOUNDRY_ID_RE);
    assert.equal(classDoc.system.identifier, "fighter");
    assert.equal(classDoc.system.hitDice, "d10");
    assert.equal(classDoc.system.hd.denomination, "d10");
    assert.equal(classDoc.system.wealth, "155");
    assert.equal(classDoc.system.spellcasting.progression, "none");
    assert.deepEqual(classDoc.system.primaryAbility, { value: ["str", "dex"], all: false });

    const advs = classDoc.system.advancement;
    assert.ok(advs.some((a) => a.type === "HitPoints"));

    const primaryTraits = advs.filter((a) => a.type === "Trait" && a.classRestriction === "primary");
    const allPrimaryGrants = primaryTraits.flatMap((t) => t.configuration.grants);
    assert.ok(allPrimaryGrants.includes("saves:str") && allPrimaryGrants.includes("saves:con"));
    assert.ok(allPrimaryGrants.includes("weapon:sim") && allPrimaryGrants.includes("weapon:mar"));
    assert.ok(allPrimaryGrants.includes("armor:hvy") && allPrimaryGrants.includes("armor:shl"));

    const skillTrait = primaryTraits.find((t) => t.configuration.choices.length > 0);
    assert.equal(skillTrait.configuration.choices[0].count, 2);
    assert.ok(skillTrait.configuration.choices[0].pool.includes("skills:ath"));
    assert.ok(skillTrait.configuration.choices[0].pool.includes("skills:prc"));

    const multiTrait = advs.find((a) => a.type === "Trait" && a.classRestriction === "secondary");
    assert.ok(multiTrait);
    assert.ok(multiTrait.configuration.grants.includes("weapon:mar"));

    const subAdv = advs.find((a) => a.type === "Subclass");
    assert.equal(subAdv.level, 3);

    const asiAdvs = advs.filter((a) => a.type === "AbilityScoreImprovement");
    assert.deepEqual(
      asiAdvs.map((a) => a.level),
      [4, 6, 8, 12, 14, 16, 19],
    );
    const lv19EpicBoonAdv = asiAdvs.find((a) => a.level === 19);
    assert.equal(lv19EpicBoonAdv.title, "传奇恩惠 / Epic Boon");
    assert.deepEqual(lv19EpicBoonAdv.configuration, {
      points: 2,
      fixed: { str: 0, dex: 0, con: 0, int: 0, wis: 0, cha: 0 },
      cap: 2,
      locked: [],
    });
    assert.ok(
      !advs.some((a) => a.type === "ItemGrant" && a.level === 19),
      "2024 Level 19 Epic Boon must be emitted as an ASI/Feat choice slot instead of a static ItemGrant",
    );

    // 2024 Fighter Weapon Mastery Trait advancements: Lv 1 (count 3) + incremental +1 at Lv 4, 10, 16
    const masteryTraits = advs.filter(
      (a) => a.type === "Trait" && a.configuration?.mode === "mastery",
    );
    assert.deepEqual(
      masteryTraits.map((a) => ({ level: a.level, count: a.configuration.choices[0].count, title: a.title })),
      [
        { level: 1, count: 3, title: "武器精通" },
        { level: 4, count: 1, title: "武器精通" },
        { level: 10, count: 1, title: "武器精通" },
        { level: 16, count: 1, title: "武器精通" },
      ],
    );
    for (const mt of masteryTraits) {
      assert.equal(mt.configuration.allowReplacements, true);
      assert.deepEqual(mt.configuration.grants, []);
      assert.deepEqual(mt.configuration.choices[0].pool, ["weapon:sim:*", "weapon:mar:*"]);
    }
    // Fighter ALSO keeps the Lv 1 Weapon Mastery class feature ItemGrant
    assert.ok(
      compiled.packs.classfeatures.some((f) => f.system.identifier === "weapon-mastery"),
      "Weapon Mastery class feature item must also remain in packs.classfeatures",
    );

    // Default OBSERVER ownership on all compiled docs
    for (const doc of [
      ...compiled.packs.classes,
      ...compiled.packs.subclasses,
      ...compiled.packs.classfeatures,
    ]) {
      assert.deepEqual(doc.ownership, { default: 2 });
    }

    const scaleIds = advs.filter((a) => a.type === "ScaleValue").map((a) => a.configuration.identifier);
    assert.ok(scaleIds.includes("second-wind"));
    assert.ok(scaleIds.includes("weapon-mastery"));

    const subDoc = compiled.packs.subclasses[0];
    assert.equal(subDoc.system.classIdentifier, "fighter");
    const coveredLevels = new Set([
      ...advs.filter((a) => typeof a.level === "number").map((a) => a.level),
      ...subDoc.system.advancement.filter((a) => typeof a.level === "number").map((a) => a.level),
    ]);
    for (let lv = 1; lv <= 20; lv++) {
      assert.ok(coveredLevels.has(lv), `Fighter + Battle Master must have progression advancement at level ${lv}`);
    }

    const featIds = new Set(compiled.packs.classfeatures.map((f) => f._id));
    for (const grantAdv of [...advs, ...subDoc.system.advancement].filter((a) => a.type === "ItemGrant")) {
      assert.equal(grantAdv.configuration.optional, false);
      for (const item of grantAdv.configuration.items) {
        assert.equal(item.optional, false);
        const refId = item.uuid.split(".").pop();
        assert.ok(featIds.has(refId), `UUID ${item.uuid} must resolve in packs.classfeatures`);
      }
    }

    // Also verify 2014 PHB Fighter ASI levels [4, 6, 8, 12, 14, 16, 19] & wealth "5d4 * 10"
    const bundle2014 = await fetch5eClassBundle(
      { className: "Fighter", ruleset: "2014", maxLevel: 20 },
      { baseUrls: ["https://cn.example"], cacheDir, fetchImpl },
    );
    const compiled2014 = compile5eClassBundleToPackDocs(bundle2014, { moduleId: "fighter-2014" });
    const cls2014 = compiled2014.packs.classes[0];
    assert.equal(cls2014.system.wealth, "5d4 * 10");
    assert.equal(cls2014.system.source.rules, "2014");
    assert.deepEqual(
      cls2014.system.advancement.filter((a) => a.type === "AbilityScoreImprovement").map((a) => a.level),
      [4, 6, 8, 12, 14, 16, 19],
    );
    assert.equal(
      cls2014.system.advancement.filter((a) => a.type === "Trait" && a.configuration?.mode === "mastery").length,
      0,
      "2014 classes must not emit 2024 Weapon Mastery Trait advancements",
    );
  });
});

describe("compile5eClassBundleToPackDocs — 2024 Paladin, Barbarian & Epic Boon / Weapon Mastery edge cases", () => {
  it("emits Paladin Lv 1 Weapon Mastery (count: 2) + Lv 19 Epic Boon ASI/Feat slot, Barbarian scaling masteries, and Cleric 0 masteries", () => {
    // 1. 2024 Paladin (no weapon mastery column in classTableGroups; featProgression category ["EB"])
    const paladinBundle = {
      classIdentifier: "paladin",
      name: "圣武士",
      enName: "Paladin",
      zhName: "圣武士",
      source: "XPHB",
      ruleset: "2024",
      maxLevel: 20,
      subclassUnlockLevel: 3,
      subclassHeaderTitle: "圣武士子职",
      asiLevels: [4, 8, 12, 16],
      rawClass: {
        name: "圣武士",
        ENG_name: "Paladin",
        source: "XPHB",
        edition: "one",
        hd: { number: 1, faces: 10 },
        proficiency: ["wis", "cha"],
        casterProgression: "half",
        spellcastingAbility: "cha",
        preparedSpellsProgression: [2, 3, 4, 5, 6, 6, 7, 7, 9, 9, 10, 10, 11, 11, 12, 12, 14, 14, 15, 15],
        featProgression: [
          { ENG_name: "Fighting Style", name: "战斗风格", category: ["FS", "FS:P"], progression: { "2": 1 } },
          { ENG_name: "Epic Boon", name: "传奇恩惠", category: ["EB"], progression: { "19": 1 } },
        ],
        classTableGroups: [
          {
            colLabels: ["引导神力", "{@filter 准备法术|spells|level=!0|class=圣武士}"],
            rows: Array.from({ length: 20 }, (_, i) => [i < 2 ? 0 : i < 10 ? 2 : 3, 2 + Math.floor(i * 0.7)]),
          },
        ],
      },
      classFeatures: [
        {
          identifier: "lay-on-hands",
          baseIdentifier: "lay-on-hands",
          name: "圣疗",
          enName: "Lay on Hands",
          zhName: "圣疗",
          source: "XPHB",
          level: 1,
          isSubclass: false,
          plainText: "你拥有治疗能量池。",
          htmlDescription: "<p>你拥有治疗能量池。</p>",
          rawFeature: { entries: ["你拥有治疗能量池。"] },
        },
        {
          identifier: "weapon-mastery",
          baseIdentifier: "weapon-mastery",
          name: "武器精通",
          enName: "Weapon Mastery",
          zhName: "武器精通",
          source: "XPHB",
          level: 1,
          isSubclass: false,
          plainText: "你能够运用两种自选武器的精通词条。",
          htmlDescription: "<p>你能够运用两种自选武器的精通词条。</p>",
          rawFeature: { entries: ["你能够运用两种自选武器的精通词条。"] },
        },
        {
          identifier: "epic-boon",
          baseIdentifier: "epic-boon",
          name: "传奇恩惠",
          enName: "Epic Boon",
          zhName: "传奇恩惠",
          source: "XPHB",
          level: 19,
          isSubclass: false,
          plainText: "你获得一项传奇恩惠专长。",
          htmlDescription: "<p>你获得一项传奇恩惠专长。</p>",
          rawFeature: { entries: ["你获得一项传奇恩惠专长。"] },
        },
      ],
      subclasses: [],
      features: [],
      spells: [],
      origin: "https://cn.example",
      fellBackToEnglish: false,
    };

    const compiledPaladin = compile5eClassBundleToPackDocs(paladinBundle, { moduleId: "paladin-2024" });
    const palClass = compiledPaladin.packs.classes[0];
    const palAdvs = palClass.system.advancement;

    const palMastery = palAdvs.filter((a) => a.type === "Trait" && a.configuration?.mode === "mastery");
    assert.equal(palMastery.length, 1);
    assert.equal(palMastery[0].level, 1);
    assert.equal(palMastery[0].title, "武器精通");
    assert.deepEqual(palMastery[0].configuration, {
      mode: "mastery",
      allowReplacements: true,
      grants: [],
      choices: [{ count: 2, pool: ["weapon:sim:*", "weapon:mar:*"] }],
    });
    assert.ok(compiledPaladin.packs.classfeatures.some((f) => f.system.identifier === "weapon-mastery"));
    assert.ok(!compiledPaladin.packs.classfeatures.some((f) => f.system.identifier === "epic-boon"));

    const palAsis = palAdvs.filter((a) => a.type === "AbilityScoreImprovement");
    assert.deepEqual(palAsis.map((a) => a.level), [4, 8, 12, 16, 19]);
    assert.equal(palAsis[4].title, "传奇恩惠 / Epic Boon");
    assert.equal(palAsis[4].configuration.points, 2);
    assert.equal(palAsis[4].configuration.cap, 2);
    assert.deepEqual(compiledPaladin.summary.asiLevels, [4, 8, 12, 16, 19]);

    // 2. English 2024 Rogue with Epic Boon solely via rawClass.featProgression category ["EB"]
    const rogueEnBundle = {
      classIdentifier: "rogue",
      name: "Rogue",
      enName: "Rogue",
      source: "XPHB",
      ruleset: "2024",
      maxLevel: 20,
      subclassUnlockLevel: 3,
      asiLevels: [4, 8, 10, 12, 16],
      rawClass: {
        name: "Rogue",
        source: "XPHB",
        edition: "one",
        hd: { number: 1, faces: 8 },
        proficiency: ["dex", "int"],
        featProgression: [{ name: "Epic Boon", category: ["EB"], progression: { "19": 1 } }],
      },
      classFeatures: [
        {
          identifier: "weapon-mastery",
          baseIdentifier: "weapon-mastery",
          name: "Weapon Mastery",
          enName: "Weapon Mastery",
          source: "XPHB",
          level: 1,
          isSubclass: false,
          plainText: "Your training with weapons allows you to use the mastery properties of two kinds of weapons.",
          htmlDescription: "<p>Weapon Mastery.</p>",
          rawFeature: { entries: ["Weapon Mastery."] },
        },
      ],
      subclasses: [],
      features: [],
      spells: [],
      origin: "https://en.example",
      fellBackToEnglish: true,
    };

    const compiledRogue = compile5eClassBundleToPackDocs(rogueEnBundle, { moduleId: "rogue-2024" });
    const rogueAdvs = compiledRogue.packs.classes[0].system.advancement;
    const rogueMastery = rogueAdvs.filter((a) => a.type === "Trait" && a.configuration?.mode === "mastery");
    assert.equal(rogueMastery.length, 1);
    assert.equal(rogueMastery[0].title, "Weapon Mastery");
    assert.equal(rogueMastery[0].configuration.choices[0].count, 2);
    const rogueLv19 = rogueAdvs.find((a) => a.type === "AbilityScoreImprovement" && a.level === 19);
    assert.ok(rogueLv19);
    assert.equal(rogueLv19.title, "Epic Boon");

    // 3. 2024 Barbarian scaling Weapon Mastery table (2 -> 3 at Lv 4 -> 4 at Lv 10)
    const barbBundle = {
      classIdentifier: "barbarian",
      name: "野蛮人",
      enName: "Barbarian",
      zhName: "野蛮人",
      source: "XPHB",
      ruleset: "2024",
      maxLevel: 20,
      subclassUnlockLevel: 3,
      asiLevels: [4, 8, 12, 16],
      rawClass: {
        name: "野蛮人",
        ENG_name: "Barbarian",
        source: "XPHB",
        edition: "one",
        hd: { number: 1, faces: 12 },
        proficiency: ["str", "con"],
        classTableGroups: [
          {
            colLabels: ["狂暴次数", "武器精通"],
            rows: Array.from({ length: 20 }, (_, i) => [
              i < 2 ? 2 : i < 5 ? 3 : 4,
              i < 3 ? 2 : i < 9 ? 3 : 4,
            ]),
          },
        ],
      },
      classFeatures: [],
      subclasses: [],
      features: [],
      spells: [],
      origin: "https://cn.example",
      fellBackToEnglish: false,
    };

    const compiledBarb = compile5eClassBundleToPackDocs(barbBundle, { moduleId: "barb-2024" });
    const barbMastery = compiledBarb.packs.classes[0].system.advancement.filter(
      (a) => a.type === "Trait" && a.configuration?.mode === "mastery",
    );
    assert.deepEqual(
      barbMastery.map((a) => ({ level: a.level, count: a.configuration.choices[0].count })),
      [
        { level: 1, count: 2 },
        { level: 4, count: 1 },
        { level: 10, count: 1 },
      ],
    );
  });
});

describe("compile5eClassBundleToPackDocs — Prepared Caster (Cleric + Life Domain Lv 1–20 + Overrides)", () => {
  it("compiles ScaleValues, companion spells, Domain always-prepared grants, and merges overrides with _id closure", async () => {
    const cacheDir = makeTempCache();
    const { clericClassFile, spellsXphb, sourcesJson } = buildClericAndSpellsFixture();
    const { fetchImpl } = createMockFetch({
      "https://cn.example/data/class/index.json": { cleric: "class-cleric.json" },
      "https://cn.example/data/class/class-cleric.json": clericClassFile,
      "https://cn.example/data/spells/index.json": { XPHB: "spells-xphb.json" },
      "https://cn.example/data/spells/spells-xphb.json": spellsXphb,
      "https://cn.example/data/spells/sources.json": sourcesJson,
    });

    const bundle = await fetch5eClassBundle(
      {
        className: "牧师",
        subclassNames: ["生命领域"],
        ruleset: "2024",
        maxLevel: 20,
      },
      { baseUrls: ["https://cn.example"], cacheDir, fetchImpl },
    );

    assert.equal(bundle.classIdentifier, "cleric");
    assert.ok(bundle.classFeatures.some((f) => f.identifier === "protector"));
    assert.ok(bundle.classFeatures.some((f) => f.identifier === "thaumaturge"));
    const bundledSpellIds = bundle.spells.map((s) => s.identifier);
    assert.ok(bundledSpellIds.includes("sacred-flame"));
    assert.ok(bundledSpellIds.includes("bless"));
    assert.ok(bundledSpellIds.includes("cure-wounds"));
    assert.ok(bundledSpellIds.includes("revivify"));
    assert.ok(!bundledSpellIds.includes("fireball"));

    const baseline = compile5eClassBundleToPackDocs(bundle, { moduleId: "cleric-life" });
    const basePreserveLife = baseline.packs.classfeatures.find((f) => f.system.identifier === "preserve-life");
    const baseChannelDivinity = baseline.packs.classfeatures.find((f) => f.system.identifier === "channel-divinity");
    const baseBless = baseline.packs.spells.find((s) => s.system.identifier === "bless");
    assert.ok(basePreserveLife && baseChannelDivinity && baseBless);

    const basePlAct = Object.values(basePreserveLife.system.activities)[0];
    assert.equal(basePlAct.consumption.targets[0].type, "itemUses");
    assert.equal(basePlAct.consumption.targets[0].target, baseChannelDivinity._id);

    const compiled = compile5eClassBundleToPackDocs(bundle, {
      moduleId: "cleric-life",
      featureOverrides: {
        "preserve-life": {
          _id: "TEMP_COMPILER_ID_IGNORED",
          system: {
            uses: { max: "1", spent: 0, recovery: [{ period: "sr", type: "recoverAll" }] },
            activities: {
              healAct: {
                _id: "non_alnum_act_id",
                type: "heal",
                activation: { type: "action", value: 1, condition: "" },
                healing: {
                  number: null,
                  denomination: null,
                  bonus: "",
                  types: ["healing"],
                  custom: { enabled: true, formula: "5 * @classes.cleric.levels" },
                  scaling: { mode: "", number: null, formula: "" },
                },
                effects: [{ _id: "non-alnum-fx-id" }],
              },
            },
          },
          effects: [
            {
              _id: "non-alnum-fx-id",
              name: "圣光庇护",
              transfer: false,
              changes: [{ key: "system.attributes.ac.bonus", mode: 2, value: "+1" }],
            },
          ],
          flags: {
            "arcane-automation": { compiled: true },
          },
        },
      },
      spellOverrides: {
        bless: {
          _id: "OTHER_IGNORED_ID",
          system: {
            activities: {
              blessBuff0000001: {
                _id: "blessBuff0000001",
                type: "utility",
                activation: { type: "action", value: 1, condition: "" },
                effects: [{ _id: "blessEffect00001" }],
              },
            },
          },
          effects: [
            {
              _id: "blessEffect00001",
              name: "祝福术增益",
              transfer: false,
              changes: [
                { key: "system.bonuses.mwak.attack", mode: 2, value: "+1d4" },
                { key: "system.bonuses.abilities.save", mode: 2, value: "+1d4" },
              ],
            },
          ],
          flags: {
            "arcane-automation": { dslVersion: 1 },
          },
        },
      },
    });

    const classDoc = compiled.packs.classes[0];
    assert.equal(
      classDoc.system.advancement.filter((a) => a.type === "Trait" && a.configuration?.mode === "mastery").length,
      0,
      "2024 Cleric must not emit Weapon Mastery Trait advancements",
    );
    assert.deepEqual(
      classDoc.system.advancement.filter((a) => a.type === "AbilityScoreImprovement").map((a) => a.level),
      [4, 8, 12, 16, 19],
    );
    assert.equal(classDoc.system.spellcasting.progression, "full");
    assert.equal(classDoc.system.spellcasting.ability, "wis");
    assert.equal(classDoc.system.spellcasting.preparation.formula, "@scale.cleric.max-prepared");

    const cantripsScale = classDoc.system.advancement.find(
      (a) => a.type === "ScaleValue" && a.configuration.identifier === "cantrips-known",
    );
    const maxPrepScale = classDoc.system.advancement.find(
      (a) => a.type === "ScaleValue" && a.configuration.identifier === "max-prepared",
    );
    const cdScale = classDoc.system.advancement.find(
      (a) => a.type === "ScaleValue" && a.configuration.identifier === "channel-divinity",
    );
    assert.ok(cantripsScale && maxPrepScale && cdScale);
    assert.equal(cantripsScale.configuration.scale["1"].value, 3);
    assert.equal(maxPrepScale.configuration.scale["1"].value, 4);
    assert.equal(maxPrepScale.configuration.scale["20"].value, 22);
    assert.equal(cdScale.level, 2);
    assert.equal(cdScale.configuration.scale["2"].value, 2);

    const subDoc = compiled.packs.subclasses[0];
    const domainSpellGrants = subDoc.system.advancement.filter(
      (a) => a.type === "ItemGrant" && a.configuration.spell !== null,
    );
    assert.equal(domainSpellGrants.length, 2);
    assert.deepEqual(domainSpellGrants[0].configuration.spell, {
      ability: [""],
      preparation: "always",
      uses: { max: "", per: "", requireSlot: false },
    });
    assert.equal(domainSpellGrants[0].configuration.optional, false);

    const mergedPl = compiled.packs.classfeatures.find((f) => f.system.identifier === "preserve-life");
    assert.equal(mergedPl._id, basePreserveLife._id, "featureOverrides MUST preserve exact _id");
    assert.deepEqual(mergedPl.ownership, { default: 2 });
    assert.equal(mergedPl.system.type.value, "class");
    assert.equal(mergedPl.system.source.rules, "2024");
    assert.equal(mergedPl.flags["arcane-automation"].compiled, true);
    assert.equal(mergedPl.effects.length, 1);
    assert.match(mergedPl.effects[0]._id, FOUNDRY_ID_RE);
    assert.equal(
      mergedPl.effects[0].origin,
      `Compendium.cleric-life.classfeatures.Item.${basePreserveLife._id}`,
    );
    const mergedPlAct = Object.values(mergedPl.system.activities)[0];
    assert.match(mergedPlAct._id, FOUNDRY_ID_RE);
    assert.equal(mergedPlAct.effects[0]._id, mergedPl.effects[0]._id);

    const mergedBless = compiled.packs.spells.find((s) => s.system.identifier === "bless");
    assert.equal(mergedBless._id, baseBless._id, "spellOverrides MUST preserve exact _id");
    assert.deepEqual(mergedBless.ownership, { default: 2 });
    assert.ok(mergedBless.flags["cleric-life"].spellClasses.includes("cleric"));
    assert.ok(mergedBless.system.classes.value.includes("cleric"));
    assert.equal(mergedBless.effects[0]._id, "blessEffect00001");
    assert.equal(
      mergedBless.effects[0].origin,
      `Compendium.cleric-life.spells.Item.${baseBless._id}`,
    );

    const lv3GrantedSpellUuids = domainSpellGrants[0].configuration.items.map((i) => i.uuid);
    assert.ok(lv3GrantedSpellUuids.includes(`Compendium.cleric-life.spells.Item.${mergedBless._id}`));

    // Verify per-user default cache dir resolution and atomic disk cache cleanup
    assert.equal(
      resolveDefaultCacheDir("win32", { LOCALAPPDATA: "C:\\Users\\Bob\\AppData\\Local" }, "C:\\Users\\Bob"),
      join("C:\\Users\\Bob\\AppData\\Local", "ArcaneDesk", "5etools-cache"),
    );
    assert.equal(
      resolveDefaultCacheDir("darwin", {}, "/Users/bob"),
      join("/Users/bob", "Library", "Caches", "ArcaneDesk", "5etools-cache"),
    );
    assert.equal(
      resolveDefaultCacheDir("linux", { XDG_CACHE_HOME: "/home/bob/.cache" }, "/home/bob", 1001),
      join("/home/bob/.cache", "arcanedesk", "5etools-cache"),
    );
    assert.equal(
      resolveDefaultCacheDir("linux", {}, "/home/bob", 1001),
      join(tmpdir(), "arcanedesk-5etools-cache-1001"),
    );
    assert.equal(
      readdirSync(cacheDir).some((f) => f.endsWith(".tmp")),
      false,
      "Atomic disk cache writes must not leave .tmp files behind",
    );
  });
});
