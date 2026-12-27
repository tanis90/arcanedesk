import assert from "node:assert/strict";
import { describe, it } from "node:test";
import { buildFoundryImportScript, convertMonsterToDnd5e } from "../dist/index.js";

const INTELLECT_DEVOURER = {
  name: "噬脑怪",
  ENG_name: "Intellect Devourer",
  source: "MM",
  size: ["T"],
  type: "aberration",
  alignment: ["L", "E"],
  ac: [12],
  hp: { average: 21, formula: "6d4 + 6" },
  speed: { walk: 40 },
  str: 6,
  dex: 14,
  con: 13,
  int: 12,
  wis: 11,
  cha: 10,
  skill: { perception: "+2", stealth: "+4" },
  senses: ["blindsight 60 ft. (blind beyond this radius)"],
  resist: [{ resist: ["bludgeoning", "piercing", "slashing"], note: "from nonmagical attacks" }],
  conditionImmune: ["blinded"],
  languages: ["understands Deep Speech but can't speak", "telepathy 60 ft."],
  cr: "2",
  trait: [
    {
      name: "侦测感知 Detect Sentience",
      entries: ["噬脑怪可以感知300尺内智力至少为3的生物。"],
    },
  ],
  action: [
    {
      name: "多重攻击 Multiattack",
      entries: ["噬脑怪发动一次利爪攻击并使用吞噬智力。"],
    },
    {
      name: "利爪 Claws",
      entries: ["{@atk mw} 命中{@hit 4}，触及5尺，单一目标。{@h}7（{@damage 2d4 + 2}）点挥砍伤害。"],
    },
    {
      name: "吞噬智力 Devour Intellect",
      entries: [
        "噬脑怪指定10尺内一个它能看见的生物。目标必须进行一次{@dc 12}的智力豁免，失败则受到11（{@damage 2d10}）点心灵伤害。",
      ],
    },
    {
      name: "窃取身躯 Body Thief",
      entries: ["噬脑怪与5尺内一个失能类人生物进行智力对抗检定。"],
    },
  ],
};

const BUGBEAR = {
  name: "Bugbear",
  source: "MM",
  size: ["M"],
  type: { type: "humanoid", tags: ["goblinoid"] },
  alignment: ["C", "E"],
  ac: [{ ac: 16, from: ["hide armor", "shield"] }],
  hp: { average: 27, formula: "5d8 + 5" },
  speed: { walk: 30 },
  str: 15,
  dex: 14,
  con: 13,
  int: 8,
  wis: 11,
  cha: 9,
  skill: { stealth: "+6", survival: "+2" },
  senses: ["darkvision 60 ft."],
  languages: ["Common", "Goblin"],
  cr: "1",
  trait: [
    {
      name: "Brute",
      entries: ["A melee weapon deals one extra die of its damage when the bugbear hits with it."],
    },
  ],
  action: [
    {
      name: "Morningstar",
      entries: ["{@atk mw} {@hit 4} to hit, reach 5 ft., one target. {@h}11 ({@damage 2d8 + 2}) piercing damage."],
    },
    {
      name: "Javelin",
      entries: [
        "{@atk mw,rw} {@hit 4} to hit, reach 5 ft. or range 30/120 ft., one target. {@h}9 ({@damage 2d6 + 2}) piercing damage in melee or 5 ({@damage 1d6 + 2}) piercing damage at range.",
      ],
    },
  ],
};

const SPELLCASTER = {
  name: "Mage",
  source: "MM",
  size: ["M"],
  type: "humanoid",
  ac: [12],
  hp: { average: 40, formula: "9d8" },
  speed: { walk: 30 },
  str: 9,
  dex: 14,
  con: 11,
  int: 17,
  wis: 12,
  cha: 11,
  save: { int: "+6", wis: "+4" },
  cr: "6",
  spellcasting: [
    {
      name: "Spellcasting",
      headerEntries: ["The mage is a 9th-level spellcaster. Its spellcasting ability is Intelligence (spell save {@dc 14}, {@hit 6} to hit with spell attacks)."],
      ability: "int",
      spells: {
        "0": { spells: ["{@spell fire bolt}", "{@spell mage hand}"] },
        "1": { slots: 4, spells: ["{@spell magic missile}", "{@spell shield}"] },
        "3": { slots: 3, spells: ["{@spell counterspell}", "{@spell fireball}"] },
        "5": { slots: 1, spells: ["{@spell cone of cold}"] },
      },
    },
  ],
  action: [
    {
      name: "Dagger",
      entries: ["{@atk mw,rw} {@hit 5} to hit, {@h}4 ({@damage 1d4 + 2}) piercing damage."],
    },
  ],
};

const LEGENDARY_BOSS = {
  name: "Adult Red Dragon",
  source: "MM",
  size: ["H"],
  type: "dragon",
  ac: [19],
  hp: { average: 256, formula: "19d12 + 133" },
  speed: { walk: 40, climb: 40, fly: 80 },
  str: 27,
  dex: 10,
  con: 25,
  int: 16,
  wis: 13,
  cha: 21,
  save: { dex: "+6", con: "+13", wis: "+7", cha: "+11" },
  immune: ["fire"],
  cr: "17",
  action: [
    {
      name: "Fire Breath {@recharge 5}",
      entries: [
        "The dragon exhales fire in a 60-foot cone. Each creature in that area must make a {@dc 21} Dexterity saving throw, taking 63 ({@damage 18d6}) fire damage on a failed save, or half as much damage on a successful one.",
      ],
    },
  ],
  legendary: [
    {
      name: "Tail Attack",
      entries: ["The dragon makes a tail attack."],
    },
    {
      name: "Wing Attack (Costs 2 Actions)",
      entries: [
        "The dragon beats its wings. Each creature within 10 feet must succeed on a {@dc 22} Dexterity saving throw or take 15 ({@damage 2d6 + 8}) bludgeoning damage and be knocked {@condition prone}.",
      ],
    },
  ],
};

describe("convertMonsterToDnd5e", () => {
  it("converts Intellect Devourer with attacks, fixed DC 12 INT save, and Body Thief", () => {
    const { actorData, itemsData, summary } = convertMonsterToDnd5e(INTELLECT_DEVOURER);

    assert.equal(actorData.type, "npc");
    assert.equal(actorData.name, "噬脑怪");
    assert.equal(actorData.img, "icons/svg/mystery-man.svg");
    assert.equal(actorData.prototypeToken.actorLink, false);
    assert.equal(actorData.prototypeToken.width, 1);
    assert.equal(actorData.system.traits.size, "tiny");
    assert.equal(actorData.system.attributes.ac.flat, 12);
    assert.equal(actorData.system.attributes.hp.value, 21);
    assert.equal(actorData.system.attributes.senses.blindsight, 60);
    assert.deepEqual(actorData.system.traits.ci.value, ["blinded"]);

    const claws = itemsData.find((i) => i.name.includes("Claws"));
    assert.equal(claws.type, "weapon");
    const clawsAct = Object.values(claws.system.activities)[0];
    assert.equal(clawsAct.type, "attack");
    assert.equal(clawsAct.attack.bonus, "4");
    assert.equal(clawsAct.attack.flat, true);
    assert.equal(clawsAct.attack.type.value, "melee");
    assert.equal(clawsAct.attack.type.classification, "weapon");
    assert.equal(clawsAct.damage.parts[0].number, 2);
    assert.equal(clawsAct.damage.parts[0].denomination, 4);
    assert.equal(clawsAct.damage.parts[0].bonus, "2");
    assert.deepEqual(clawsAct.damage.parts[0].types, ["slashing"]);

    const devour = itemsData.find((i) => i.name.includes("Devour Intellect"));
    assert.equal(devour.type, "feat");
    const devourAct = Object.values(devour.system.activities)[0];
    assert.equal(devourAct.type, "save");
    assert.deepEqual(devourAct.save.ability, ["int"]);
    assert.equal(devourAct.save.dc.calculation, "");
    assert.equal(devourAct.save.dc.formula, "12");
    assert.deepEqual(devourAct.damage.parts[0].types, ["psychic"]);

    const bodyThief = itemsData.find((i) => i.name.includes("Body Thief"));
    assert.equal(bodyThief.type, "feat");
    assert.equal(Object.values(bodyThief.system.activities)[0].type, "utility");
    assert.ok(summary.activitiesCount >= 4);
  });

  it("converts Bugbear with Brute trait, Morningstar/Javelin, expertise stealth, and overrides", () => {
    const { actorData, itemsData } = convertMonsterToDnd5e(BUGBEAR, {
      zhName: "熊地精",
      overrides: { hp: 35, ac: 17 },
    });

    assert.equal(actorData.name, "熊地精 (Bugbear)");
    assert.equal(actorData.system.attributes.hp.value, 35);
    assert.equal(actorData.system.attributes.ac.flat, 17);
    assert.equal(actorData.system.skills.ste.value, 2); // +6 = +2 DEX + 2*2 PB -> expertise
    assert.equal(actorData.system.skills.sur.value, 1);

    const brute = itemsData.find((i) => i.name === "Brute");
    assert.equal(brute.type, "feat");
    const morningstar = itemsData.find((i) => i.name === "Morningstar");
    assert.equal(morningstar.type, "weapon");
    const javelin = itemsData.find((i) => i.name === "Javelin");
    assert.equal(javelin.type, "weapon");
  });

  it("converts Spellcaster with spellcasting ability, level, slots, and spellNames", () => {
    const { actorData, summary } = convertMonsterToDnd5e(SPELLCASTER);

    assert.equal(actorData.system.attributes.spellcasting, "int");
    assert.equal(actorData.system.attributes.spell.level, 9);
    assert.equal(actorData.system.spells.spell1.max, 4);
    assert.equal(actorData.system.spells.spell3.max, 3);
    assert.equal(actorData.system.spells.spell5.max, 1);
    assert.equal(actorData.system.abilities.int.proficient, 1);
    assert.equal(actorData.system.abilities.wis.proficient, 1);
    assert.ok(summary.spellNames.includes("fireball"));
    assert.ok(summary.spellNames.includes("counterspell"));
  });

  it("converts Legendary Boss with recharge recovery, huge token grid, and legendary cost", () => {
    const { actorData, itemsData } = convertMonsterToDnd5e(LEGENDARY_BOSS);

    assert.equal(actorData.prototypeToken.width, 3);
    assert.equal(actorData.prototypeToken.height, 3);
    assert.equal(actorData.system.traits.size, "huge");
    assert.equal(actorData.system.resources.legact.max, 3);

    const breath = itemsData.find((i) => i.name.includes("Fire Breath"));
    assert.equal(breath.system.uses.recovery[0].period, "recharge");
    assert.equal(breath.system.uses.recovery[0].formula, "5");
    const breathAct = Object.values(breath.system.activities)[0];
    assert.equal(breathAct.type, "save");
    assert.equal(breathAct.save.dc.calculation, "");
    assert.equal(breathAct.save.dc.formula, "21");
    assert.equal(breathAct.damage.onSave, "half");

    const wing = itemsData.find((i) => i.name.includes("Wing Attack"));
    const wingAct = Object.values(wing.system.activities)[0];
    assert.equal(wingAct.activation.type, "legendary");
    assert.equal(wingAct.activation.value, 2);
  });

  it("produces a working browser-side Foundry import script", async () => {
    const scriptSrc = buildFoundryImportScript();
    const fn = new Function(`return (${scriptSrc});`)();
    const converted = convertMonsterToDnd5e(INTELLECT_DEVOURER);

    const createdFolders = [];
    const createdItems = [];
    const mockActor = {
      id: "actor123",
      uuid: "Actor.actor123",
      name: converted.actorData.name,
      items: new Map(),
      async createEmbeddedDocuments(_type, docs) {
        for (const d of docs) {
          createdItems.push(d);
          this.items.set(d._id, d);
        }
        return docs;
      },
    };

    globalThis.game = {
      ready: true,
      user: { isGM: true },
      folders: new Map(),
    };
    globalThis.Folder = {
      async create(data) {
        const f = { id: "folder99", ...data };
        createdFolders.push(f);
        return f;
      },
    };
    globalThis.Actor = {
      async create(data) {
        assert.equal(data.folder, "folder99");
        return mockActor;
      },
    };

    try {
      const result = await fn(
        JSON.stringify({
          actorData: converted.actorData,
          itemsData: converted.itemsData,
          meta: {
            source: "MM",
            origin: "https://5e.kiwee.top",
            fellBackToEnglish: false,
            targetFolder: "M4 Imported",
          },
        }),
      );

      assert.equal(result.status, "completed");
      assert.equal(result.actorUuid, "Actor.actor123");
      assert.equal(result.actorId, "actor123");
      assert.equal(result.itemCount, converted.itemsData.length);
      assert.equal(result.activitiesCount, converted.summary.activitiesCount);
      assert.equal(createdFolders.length, 1);
      assert.equal(createdItems.length, converted.itemsData.length);
    } finally {
      delete globalThis.game;
      delete globalThis.Folder;
      delete globalThis.Actor;
    }
  });
});
