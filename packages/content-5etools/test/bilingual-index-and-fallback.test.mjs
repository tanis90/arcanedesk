import assert from "node:assert/strict";
import { execFileSync } from "node:child_process";
import { mkdtempSync, readFileSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { dirname, join, resolve } from "node:path";
import { afterEach, describe, it } from "node:test";
import { fileURLToPath } from "node:url";
import {
  compile5eClassBundleToPackDocs,
  compile5eSpellToItem,
  fetch5eClassBundle,
  fetch5eSpell,
  getContentIndex,
  search5eContent,
} from "../dist/index.js";

const __dirname = dirname(fileURLToPath(import.meta.url));
const INDEX_JSON_PATH = resolve(__dirname, "../data/content-index.json");

const tempDirs = [];

function makeTempCache() {
  const dir = mkdtempSync(join(tmpdir(), "bilingual-index-test-"));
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

describe("content-index.json metadata integrity & __ARCANEDESK_CONTENT_INDEX__ bundle support", () => {
  it("contains pure identification metadata (zero rules text/descriptions) and supports injected __ARCANEDESK_CONTENT_INDEX__", () => {
    const rawJson = readFileSync(INDEX_JSON_PATH, "utf8");
    assert.ok(!rawJson.includes("\n"), "content-index.json must be minified single-line JSON");
    const entries = getContentIndex();
    assert.ok(entries.length > 1000, `Expected >1000 entries, got ${entries.length}`);

    const allowedKeysByKind = {
      class: new Set(["id", "kind", "identifier", "en", "zh", "s", "r"]),
      subclass: new Set(["id", "kind", "identifier", "cls", "en", "enShort", "zh", "zhShort", "s", "cs", "r"]),
      spell: new Set(["id", "kind", "identifier", "en", "zh", "s", "r", "lv", "sch", "cls"]),
      feat: new Set(["id", "kind", "identifier", "en", "zh", "s", "r", "cat"]),
      rule: new Set(["id", "kind", "identifier", "en", "zh", "s", "r", "cat", "loc"]),
    };
    const allowedRuleLocKeys = new Set(["file", "arrayKey", "abbreviation", "sectionId"]);

    for (const entry of entries) {
      const allowed = allowedKeysByKind[entry.kind];
      assert.ok(allowed, `Unexpected entry kind: ${entry.kind}`);
      for (const k of Object.keys(entry)) {
        assert.ok(allowed.has(k), `Forbidden/unexpected key "${k}" on ${entry.id} (must have zero rules prose)`);
      }
      if (entry.kind === "rule") {
        assert.ok(entry.loc && typeof entry.loc === "object", `Rule ${entry.id} must carry compact locator`);
        for (const lk of Object.keys(entry.loc)) {
          assert.ok(allowedRuleLocKeys.has(lk), `Unexpected locator key "${lk}" on ${entry.id}`);
        }
      }
      assert.notEqual(String(entry.s).toUpperCase(), "WOW", "Homebrew WOW entries must be excluded");
      assert.ok(entry.en && entry.zh, `Entry ${entry.id} should carry bilingual en + zh names`);
    }

    // Verify __ARCANEDESK_CONTENT_INDEX__ global/define takes precedence without reading disk
    const distContentIndexUrl = new URL("../dist/content-index.js", import.meta.url).href;
    const probeOut = execFileSync(
      process.execPath,
      [
        "--input-type=module",
        "-e",
        `globalThis.__ARCANEDESK_CONTENT_INDEX__ = [{ id: "paladin:xphb", kind: "class", identifier: "paladin", en: "Paladin", zh: "圣武士", s: "XPHB", r: "2024" }];
         const mod = await import(${JSON.stringify(distContentIndexUrl)});
         console.log(JSON.stringify(mod.getContentIndex()));`,
      ],
      { encoding: "utf8" },
    ).trim();
    const parsedProbe = JSON.parse(probeOut);
    assert.equal(parsedProbe.length, 1);
    assert.equal(parsedProbe[0].id, "paladin:xphb");
  });
});

describe("0ms offline bilingual search5eContent", () => {
  const noNetworkOpts = {
    baseUrls: ["https://offline.invalid"],
    fetchImpl: async () => {
      throw new Error("NO_NETWORK");
    },
  };

  it("searches Chinese & English classes, subclasses, and spells 100% offline with zero network calls", async () => {
    // 1. Classes (Chinese & English & aliases)
    const palZh = await search5eContent({ kind: "class", query: "圣武士", ruleset: "2024" }, noNetworkOpts);
    assert.equal(palZh.total, 1);
    assert.equal(palZh.results[0].identifier, "paladin");
    assert.equal(palZh.results[0].enName, "Paladin");
    assert.equal(palZh.results[0].zhName, "圣武士");
    assert.equal(palZh.results[0].source, "XPHB");

    const palEn = await search5eContent({ kind: "class", query: "Paladin", ruleset: "2014" }, noNetworkOpts);
    assert.equal(palEn.total, 1);
    assert.equal(palEn.results[0].identifier, "paladin");
    assert.equal(palEn.results[0].source, "PHB");

    const warlockAlias = await search5eContent({ kind: "class", query: "邪术师", ruleset: "2024" }, noNetworkOpts);
    assert.equal(warlockAlias.results[0].identifier, "warlock");

    // 2. Subclasses ("奉献之誓" -> oath-of-devotion, "战斗大师" -> battle-master, "狂战士" -> path-of-the-berserker, "生命领域" -> life-domain)
    const devotion = await search5eContent(
      { kind: "subclass", query: "奉献之誓", ruleset: "2024" },
      noNetworkOpts,
    );
    assert.ok(devotion.total >= 1);
    assert.equal(devotion.results[0].identifier, "oath-of-devotion");
    assert.equal(devotion.results[0].enName, "Oath of Devotion");
    assert.equal(devotion.results[0].zhName, "奉献之誓");
    assert.equal(devotion.results[0].classIdentifier, "paladin");

    const battleMaster = await search5eContent(
      { kind: "subclass", query: "战斗大师", ruleset: "2024" },
      noNetworkOpts,
    );
    assert.equal(battleMaster.results[0].identifier, "battle-master");
    assert.equal(battleMaster.results[0].enName, "Battle Master");
    assert.equal(battleMaster.results[0].classIdentifier, "fighter");

    const berserker = await search5eContent(
      { kind: "subclass", query: "狂战士", ruleset: "2024" },
      noNetworkOpts,
    );
    assert.equal(berserker.results[0].identifier, "path-of-the-berserker");
    assert.equal(berserker.results[0].enName, "Path of the Berserker");
    assert.equal(berserker.results[0].shortName, "狂战士");

    const lifeDomain = await search5eContent(
      { kind: "subclass", className: "牧师", query: "生命领域", ruleset: "2024" },
      noNetworkOpts,
    );
    assert.equal(lifeDomain.results[0].identifier, "life-domain");
    assert.equal(lifeDomain.results[0].enName, "Life Domain");

    // Filter subclasses by Chinese / TitleCase / lowercase className + source
    const palSubsZh = await search5eContent(
      { kind: "subclass", className: "圣武士", source: "XPHB" },
      noNetworkOpts,
    );
    const palSubsEn = await search5eContent(
      { kind: "subclass", className: "Paladin", source: "xphb" },
      noNetworkOpts,
    );
    const palSubsSlug = await search5eContent(
      { kind: "subclass", className: "paladin", source: "XPHB" },
      noNetworkOpts,
    );
    assert.ok(palSubsZh.total >= 4);
    assert.deepEqual(
      palSubsZh.results.map((r) => r.identifier),
      palSubsEn.results.map((r) => r.identifier),
    );
    assert.deepEqual(
      palSubsZh.results.map((r) => r.identifier),
      palSubsSlug.results.map((r) => r.identifier),
    );

    // 3. Spells ("灼热射线" -> scorching-ray, "火球术" -> fireball) & exact > prefix > substring ranking
    const scorching = await search5eContent(
      { kind: "spell", query: "灼热射线", ruleset: "2024" },
      noNetworkOpts,
    );
    assert.equal(scorching.results[0].identifier, "scorching-ray");
    assert.equal(scorching.results[0].enName, "Scorching Ray");
    assert.equal(scorching.results[0].zhName, "灼热射线");
    assert.equal(scorching.results[0].source, "XPHB");

    const fireball = await search5eContent(
      { kind: "spell", query: "火球术", ruleset: "2024" },
      noNetworkOpts,
    );
    assert.equal(fireball.results[0].identifier, "fireball");
    assert.equal(fireball.results[0].enName, "Fireball");
    assert.equal(fireball.results[0].zhName, "火球术");

    // Exact match ("Shield") ranks ahead of prefix ("Shield of Faith") and substring ("Fire Shield")
    const shieldRanking = await search5eContent(
      { kind: "spell", query: "Shield", ruleset: "2024", limit: 10 },
      noNetworkOpts,
    );
    const shieldIds = shieldRanking.results.map((r) => r.identifier);
    assert.equal(shieldIds[0], "shield");
    assert.ok(shieldIds.indexOf("shield") < shieldIds.indexOf("shield-of-faith"));
    assert.ok(shieldIds.indexOf("shield-of-faith") < shieldIds.indexOf("fire-shield"));

    // Filter spells by Chinese className ("圣武士") vs English ("Paladin")
    const paladinSpellsZh = await search5eContent(
      { kind: "spell", className: "圣武士", ruleset: "2024", limit: 200 },
      noNetworkOpts,
    );
    const paladinSpellsEn = await search5eContent(
      { kind: "spell", className: "Paladin", ruleset: "2024", limit: 200 },
      noNetworkOpts,
    );
    assert.ok(paladinSpellsZh.total >= 30);
    assert.equal(paladinSpellsZh.total, paladinSpellsEn.total);
  });
});

describe("Bulletproof Chinese -> English-only mirror fallback in fetch5eSpell & fetch5eClassBundle", () => {
  it("resolves fetch5eSpell({ name: '灼热射线', ruleset: '2024' }) on an English-only mirror in a single spell-book fetch and preserves zhName + spellClasses", async () => {
    const cacheDir = makeTempCache();

    const { fetchImpl, calls } = createMockFetch({
      "https://en-only.example/data/spells/index.json": {
        PHB: "spells-phb.json",
        XGE: "spells-xge.json",
        TCE: "spells-tce.json",
        XPHB: "spells-xphb.json",
      },
      "https://en-only.example/data/spells/spells-xphb.json": {
        spell: [
          {
            name: "Scorching Ray",
            source: "XPHB",
            edition: "one",
            level: 2,
            school: "V",
            time: [{ number: 1, unit: "action" }],
            range: { type: "point", distance: { type: "feet", amount: 120 } },
            components: { v: true, s: true },
            duration: [{ type: "instant" }],
            entries: [
              "You hurl three fiery rays. Make a ranged spell attack for each ray. On a hit, the target takes {@damage 2d6} Fire damage.",
            ],
            entriesHigherLevel: [
              {
                type: "entries",
                name: "Using a Higher-Level Spell Slot",
                entries: ["You create one additional ray for each spell slot level above 2."],
              },
            ],
            spellAttack: ["R"],
            damageInflict: ["fire"],
          },
          {
            name: "Fireball",
            source: "XPHB",
            edition: "one",
            level: 3,
            school: "V",
            time: [{ number: 1, unit: "action" }],
            range: { type: "point", distance: { type: "feet", amount: 150 } },
            components: { v: true, s: true, m: "a ball of bat guano and sulfur" },
            duration: [{ type: "instant" }],
            entries: [
              "Each creature in a 20-foot-radius Sphere makes a Dexterity saving throw, taking {@damage 8d6} Fire damage on a failed save or half as much damage on a successful one.",
            ],
            savingThrow: ["dexterity"],
            damageInflict: ["fire"],
          },
        ],
      },
      "https://en-only.example/data/spells/spells-tce.json": {
        spell: [
          {
            name: "Tasha's Mind Whip",
            source: "TCE",
            level: 2,
            school: "E",
            time: [{ number: 1, unit: "action" }],
            range: { type: "point", distance: { type: "feet", amount: 90 } },
            components: { v: true },
            duration: [{ type: "timed", duration: { type: "round", amount: 1 } }],
            entries: ["You psychically lash out at one creature you can see within range. {@damage 3d6} psychic damage."],
            savingThrow: ["intelligence"],
            damageInflict: ["psychic"],
          },
        ],
      },
      // Note: sources.json intentionally omitted (404) to verify index `cls` fallback!
    });

    const scorching = await fetch5eSpell(
      { name: "灼热射线", ruleset: "2024" },
      { baseUrls: ["https://en-only.example"], cacheDir, fetchImpl },
    );

    assert.equal(scorching.identifier, "scorching-ray");
    assert.equal(scorching.enName, "Scorching Ray");
    assert.equal(scorching.zhName, "灼热射线");
    assert.equal(scorching.source, "XPHB");
    assert.equal(scorching.ruleset, "2024");
    assert.deepEqual(scorching.spellClasses, ["sorcerer", "wizard"]);
    assert.equal(scorching.fellBackToEnglish, true);

    const spellBookCalls = calls.filter((u) => u.includes("/data/spells/spells-"));
    assert.deepEqual(
      spellBookCalls,
      ["https://en-only.example/data/spells/spells-xphb.json"],
      "Must jump straight to spells-xphb.json without scanning other multi-MB spell files",
    );

    const compiledScorching = compile5eSpellToItem(scorching, { moduleId: "en-fallback-pack" });
    assert.equal(compiledScorching.system.identifier, "scorching-ray");
    assert.equal(compiledScorching.flags["en-fallback-pack"].zhName, "灼热射线");
    assert.deepEqual(compiledScorching.flags["en-fallback-pack"].spellClasses, ["sorcerer", "wizard"]);

    // Verify TCE supplement spell in Chinese jumps straight to spells-tce.json (not PHB/XGE)
    calls.length = 0;
    const tceIdxHit = getContentIndex().find(
      (e) => e.kind === "spell" && e.identifier === "tashas-mind-whip" && e.s === "TCE",
    );
    assert.ok(tceIdxHit && tceIdxHit.zh);
    const mindWhip = await fetch5eSpell(
      { name: tceIdxHit.zh, ruleset: "2014" },
      { baseUrls: ["https://en-only.example"], cacheDir, fetchImpl },
    );
    assert.equal(mindWhip.identifier, "tashas-mind-whip");
    assert.equal(mindWhip.enName, "Tasha's Mind Whip");
    assert.equal(mindWhip.zhName, tceIdxHit.zh);
    assert.deepEqual(
      calls.filter((u) => u.includes("/data/spells/spells-")),
      ["https://en-only.example/data/spells/spells-tce.json"],
    );
  });

  it("resolves fetch5eClassBundle({ className: '圣武士', subclassNames: ['奉献之誓'], ruleset: '2024' }) against an English-only mirror", async () => {
    const cacheDir = makeTempCache();

    const pureEnglishPaladinClassFile = {
      class: [
        {
          name: "Paladin",
          source: "XPHB",
          edition: "one",
          hd: { number: 1, faces: 10 },
          proficiency: ["wis", "cha"],
          primaryAbility: [{ str: true, cha: true }],
          casterProgression: "half",
          spellcastingAbility: "cha",
          preparedSpellsProgression: [2, 3, 4, 5, 6, 6, 7, 7, 9, 9, 10, 10, 11, 11, 12, 12, 14, 14, 15, 15],
          startingProficiencies: {
            armor: ["light", "medium", "heavy", "shield"],
            weapons: ["simple", "martial"],
            skills: [{ choose: { from: ["athletics", "insight", "intimidation", "medicine", "persuasion", "religion"], count: 2 } }],
          },
          classFeatures: [
            "Lay on Hands|Paladin|XPHB|1",
            "Spellcasting|Paladin|XPHB|1",
            "Weapon Mastery|Paladin|XPHB|1",
            "Channel Divinity|Paladin|XPHB|3",
            { classFeature: "Paladin Subclass|Paladin|XPHB|3", gainSubclassFeature: true },
            "Ability Score Improvement|Paladin|XPHB|4",
            "Extra Attack|Paladin|XPHB|5",
          ],
        },
      ],
      subclass: [
        {
          name: "Oath of Devotion",
          shortName: "Devotion",
          source: "XPHB",
          className: "Paladin",
          classSource: "XPHB",
          edition: "one",
          additionalSpells: [
            {
              prepared: {
                "3": ["protection from evil and good|xphb", "shield of faith|xphb"],
                "5": ["aid|xphb"],
              },
            },
          ],
          subclassFeatures: [
            "Oath of Devotion|Paladin|XPHB|Devotion|XPHB|3",
            "Aura of Devotion|Paladin|XPHB|Devotion|XPHB|7",
          ],
        },
      ],
      classFeature: [
        {
          name: "Lay on Hands",
          source: "XPHB",
          className: "Paladin",
          classSource: "XPHB",
          level: 1,
          entries: ["You have a pool of healing power that replenishes when you finish a Long Rest."],
        },
        {
          name: "Spellcasting",
          source: "XPHB",
          className: "Paladin",
          classSource: "XPHB",
          level: 1,
          entries: ["You have learned to cast spells through prayer and meditation."],
        },
        {
          name: "Weapon Mastery",
          source: "XPHB",
          className: "Paladin",
          classSource: "XPHB",
          level: 1,
          entries: ["Your training with weapons allows you to use the mastery properties of two kinds of weapons."],
        },
        {
          name: "Channel Divinity",
          source: "XPHB",
          className: "Paladin",
          classSource: "XPHB",
          level: 3,
          entries: ["You can channel divine energy directly from the Outer Planes."],
        },
        {
          name: "Paladin Subclass",
          source: "XPHB",
          className: "Paladin",
          classSource: "XPHB",
          level: 3,
          entries: ["You gain a Paladin subclass of your choice."],
        },
        {
          name: "Ability Score Improvement",
          source: "XPHB",
          className: "Paladin",
          classSource: "XPHB",
          level: 4,
          entries: ["Ability Score Improvement."],
        },
        {
          name: "Extra Attack",
          source: "XPHB",
          className: "Paladin",
          classSource: "XPHB",
          level: 5,
          entries: ["You can attack twice instead of once whenever you take the Attack action on your turn."],
        },
      ],
      subclassFeature: [
        {
          name: "Oath of Devotion",
          source: "XPHB",
          className: "Paladin",
          classSource: "XPHB",
          subclassShortName: "Devotion",
          subclassSource: "XPHB",
          level: 3,
          entries: [
            "The Oath of Devotion binds a paladin to the loftiest ideals of justice and order.",
            { type: "refSubclassFeature", subclassFeature: "Sacred Weapon|Paladin|XPHB|Devotion|XPHB|3" },
          ],
        },
        {
          name: "Sacred Weapon",
          source: "XPHB",
          className: "Paladin",
          classSource: "XPHB",
          subclassShortName: "Devotion",
          subclassSource: "XPHB",
          level: 3,
          consumes: { name: "Channel Divinity" },
          entries: ["When you take the Attack action, you can expend one use of Channel Divinity to imbue one melee weapon."],
        },
        {
          name: "Aura of Devotion",
          source: "XPHB",
          className: "Paladin",
          classSource: "XPHB",
          subclassShortName: "Devotion",
          subclassSource: "XPHB",
          level: 7,
          entries: ["You and your allies within 10 feet have Immunity to the Charmed condition."],
        },
      ],
    };

    const pureEnglishSpellsXphb = {
      spell: [
        {
          name: "Protection from Evil and Good",
          source: "XPHB",
          edition: "one",
          level: 1,
          school: "A",
          time: [{ number: 1, unit: "action" }],
          range: { type: "point", distance: { type: "touch" } },
          components: { v: true, s: true },
          duration: [{ type: "timed", duration: { type: "minute", amount: 10 }, concentration: true }],
          entries: ["Until the spell ends, one willing creature you touch is protected."],
        },
        {
          name: "Shield of Faith",
          source: "XPHB",
          edition: "one",
          level: 1,
          school: "A",
          time: [{ number: 1, unit: "bonus" }],
          range: { type: "point", distance: { type: "feet", amount: 60 } },
          components: { v: true, s: true },
          duration: [{ type: "timed", duration: { type: "minute", amount: 10 }, concentration: true }],
          entries: ["A shimmering field surrounds a creature of your choice within range, granting it a +2 bonus to AC."],
        },
        {
          name: "Aid",
          source: "XPHB",
          edition: "one",
          level: 2,
          school: "A",
          time: [{ number: 1, unit: "action" }],
          range: { type: "point", distance: { type: "feet", amount: 30 } },
          components: { v: true, s: true },
          duration: [{ type: "timed", duration: { type: "hour", amount: 8 } }],
          entries: ["Your spell bolsters your allies with toughness and resolve."],
        },
      ],
    };

    const { fetchImpl } = createMockFetch({
      "https://en-only.example/data/class/index.json": { paladin: "class-paladin.json" },
      "https://en-only.example/data/class/class-paladin.json": pureEnglishPaladinClassFile,
      "https://en-only.example/data/spells/index.json": { XPHB: "spells-xphb.json" },
      "https://en-only.example/data/spells/spells-xphb.json": pureEnglishSpellsXphb,
      // sources.json intentionally omitted (404) so class spell list also relies on content-index.json fallback
    });

    const bundle = await fetch5eClassBundle(
      {
        className: "圣武士",
        subclassNames: ["奉献之誓"],
        ruleset: "2024",
        maxLevel: 7,
      },
      { baseUrls: ["https://en-only.example"], cacheDir, fetchImpl },
    );

    assert.equal(bundle.classIdentifier, "paladin");
    assert.equal(bundle.enName, "Paladin");
    assert.equal(bundle.zhName, "圣武士");
    assert.equal(bundle.fellBackToEnglish, true);
    assert.equal(bundle.subclasses.length, 1);

    const devotionSub = bundle.subclasses[0];
    assert.equal(devotionSub.identifier, "oath-of-devotion");
    assert.equal(devotionSub.enName, "Oath of Devotion");
    assert.equal(devotionSub.zhName, "奉献之誓");
    assert.ok(devotionSub.features.some((f) => f.identifier === "sacred-weapon"));
    assert.ok(devotionSub.features.some((f) => f.identifier === "aura-of-devotion"));

    const bundledSpellIds = bundle.spells.map((s) => s.identifier);
    assert.ok(bundledSpellIds.includes("protection-from-evil-and-good"));
    assert.ok(bundledSpellIds.includes("shield-of-faith"));
    assert.ok(bundledSpellIds.includes("aid"));
    const shieldOfFaith = bundle.spells.find((s) => s.identifier === "shield-of-faith");
    assert.equal(shieldOfFaith.zhName, "虔诚护盾");

    const compiled = compile5eClassBundleToPackDocs(bundle, { moduleId: "paladin-devotion-en" });
    assert.equal(compiled.packs.classes.length, 1);
    assert.equal(compiled.packs.subclasses.length, 1);
    assert.equal(compiled.packs.subclasses[0].system.identifier, "oath-of-devotion");
    assert.equal(compiled.packs.spells.length, 3);
  });
});
