import assert from "node:assert/strict";
import { describe, it } from "node:test";
import {
  ALL_SKILL_TRAITS,
  CANONICAL_CLASSES,
  deterministicId,
  FOUNDRY_ID_RE,
  lookupCanonicalClass,
  mapArmorToTrait,
  mapSkillToTrait,
  mapSpellSchool,
  mapWeaponToTrait,
  resolveClassIdentifier,
  toSlugIdentifier,
} from "../dist/index.js";

describe("deterministicId & toSlugIdentifier", () => {
  it("produces deterministic 16-character strictly alphanumeric [0-9a-zA-Z]{16} IDs", () => {
    const seeds = [
      "",
      "fighter",
      "arcane-pack:class:cleric:2024",
      "牧师:生命领域:维持生命:3",
      "spell:fireball:火球术!@#$%^&*()_+-=",
      ...Array.from({ length: 250 }, (_, i) => `seed-${i}-测试-${i * 17}`),
    ];

    const seen = new Set();
    for (const seed of seeds) {
      const id1 = deterministicId(seed);
      const id2 = deterministicId(seed);
      assert.equal(id1, id2, `deterministicId must be deterministic for "${seed}"`);
      assert.equal(id1.length, 16);
      assert.match(id1, FOUNDRY_ID_RE, `ID "${id1}" must strictly match /^[0-9a-zA-Z]{16}$/`);
      assert.ok(!id1.includes("-") && !id1.includes("_"), `ID "${id1}" must never contain '-' or '_'`);
      seen.add(id1);
    }
    assert.equal(seen.size, seeds.length, "250+ distinct seeds should have zero collisions");
  });

  it("normalizes English, camelCase, punctuation, and Chinese terms into clean kebab-case identifiers", () => {
    assert.equal(toSlugIdentifier("Channel Divinity: Preserve Life"), "channel-divinity-preserve-life");
    assert.equal(toSlugIdentifier("Tasha's Hideous Laughter"), "tashas-hideous-laughter");
    assert.equal(toSlugIdentifier("BattleMaster"), "battle-master");
    assert.equal(toSlugIdentifier("战士"), "fighter");
    assert.equal(toSlugIdentifier("牧师"), "cleric");
    assert.equal(toSlugIdentifier("属性值提升"), "ability-score-improvement");

    const unknownCjk = toSlugIdentifier("星界裂隙斩");
    assert.match(unknownCjk, /^[a-z0-9]+(?:-[a-z0-9]+)*$/);
    assert.equal(unknownCjk, toSlugIdentifier("星界裂隙斩"));
  });
});

describe("Bilingual 5e.tools -> Foundry dnd5e mappings", () => {
  it("maps all 13 official classes in both Chinese and English", () => {
    const pairs = [
      ["野蛮人", "Barbarian", "barbarian"],
      ["吟游诗人", "Bard", "bard"],
      ["牧师", "Cleric", "cleric"],
      ["德鲁伊", "Druid", "druid"],
      ["战士", "Fighter", "fighter"],
      ["武僧", "Monk", "monk"],
      ["圣武士", "Paladin", "paladin"],
      ["游侠", "Ranger", "ranger"],
      ["游荡者", "Rogue", "rogue"],
      ["术士", "Sorcerer", "sorcerer"],
      ["邪术师", "Warlock", "warlock"],
      ["法师", "Wizard", "wizard"],
      ["奇械师", "Artificer", "artificer"],
    ];
    assert.equal(CANONICAL_CLASSES.length, 13);
    for (const [zh, en, slug] of pairs) {
      assert.equal(resolveClassIdentifier(zh), slug);
      assert.equal(resolveClassIdentifier(en), slug);
      assert.equal(lookupCanonicalClass(zh)?.identifier, slug);
      assert.equal(lookupCanonicalClass(en)?.identifier, slug);
    }
  });

  it("maps all 18 skills in both Chinese and English to Studio skills:<key>", () => {
    const skillPairs = [
      ["特技", "Acrobatics", "skills:acr"],
      ["驯兽", "Animal Handling", "skills:ani"],
      ["奥秘", "Arcana", "skills:arc"],
      ["运动", "Athletics", "skills:ath"],
      ["欺瞒", "Deception", "skills:dec"],
      ["历史", "History", "skills:his"],
      ["洞悉", "Insight", "skills:ins"],
      ["威吓", "Intimidation", "skills:itm"],
      ["调查", "Investigation", "skills:inv"],
      ["医疗", "Medicine", "skills:med"],
      ["自然", "Nature", "skills:nat"],
      ["察觉", "Perception", "skills:prc"],
      ["表演", "Performance", "skills:prf"],
      ["游说", "Persuasion", "skills:per"],
      ["宗教", "Religion", "skills:rel"],
      ["巧手", "Sleight of Hand", "skills:slt"],
      ["隐匿", "Stealth", "skills:ste"],
      ["求生", "Survival", "skills:sur"],
    ];
    assert.equal(ALL_SKILL_TRAITS.length, 18);
    for (const [zh, en, expected] of skillPairs) {
      assert.equal(mapSkillToTrait(zh), expected);
      assert.equal(mapSkillToTrait(en), expected);
    }
    assert.equal(mapSkillToTrait("any"), "skills:*");
  });

  it("maps weapon, armor, and spell school codes across Chinese and English", () => {
    assert.equal(mapWeaponToTrait("simple"), "weapon:sim");
    assert.equal(mapWeaponToTrait("简易"), "weapon:sim");
    assert.equal(mapWeaponToTrait("简易武器"), "weapon:sim");
    assert.equal(mapWeaponToTrait("martial"), "weapon:mar");
    assert.equal(mapWeaponToTrait("军用"), "weapon:mar");
    assert.equal(mapWeaponToTrait("军用武器"), "weapon:mar");
    assert.equal(mapWeaponToTrait("{@item 长剑|phb}"), "weapon:mar:longsword");
    assert.equal(mapWeaponToTrait("{@item 匕首|phb}"), "weapon:sim:dagger");

    assert.equal(mapArmorToTrait("light"), "armor:lgt");
    assert.equal(mapArmorToTrait("轻甲"), "armor:lgt");
    assert.equal(mapArmorToTrait("medium"), "armor:med");
    assert.equal(mapArmorToTrait("中甲"), "armor:med");
    assert.equal(mapArmorToTrait("heavy"), "armor:hvy");
    assert.equal(mapArmorToTrait("重甲"), "armor:hvy");
    assert.equal(mapArmorToTrait("shield"), "armor:shl");
    assert.equal(mapArmorToTrait("盾牌"), "armor:shl");

    const schools = [
      ["A", "abj"],
      ["C", "con"],
      ["D", "div"],
      ["E", "enc"],
      ["V", "evo"],
      ["I", "ill"],
      ["N", "nec"],
      ["T", "trs"],
    ];
    for (const [code, expected] of schools) {
      assert.equal(mapSpellSchool(code), expected);
    }
  });
});
