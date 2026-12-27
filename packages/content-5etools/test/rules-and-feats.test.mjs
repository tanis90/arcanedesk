import assert from "node:assert/strict";
import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterEach, describe, it } from "node:test";
import {
  fetch5eFeat,
  fetch5eRule,
  format5eInlineTags,
  getContentIndex,
  renderEntriesToPlainText,
  search5eContent,
} from "../dist/index.js";

const tempDirs = [];

function makeTempCache() {
  const dir = mkdtempSync(join(tmpdir(), "rules-and-feats-test-"));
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

describe("Offline bilingual rule & feat index coverage and synonym expansion", () => {
  const noNetworkOpts = {
    baseUrls: ["https://offline.invalid"],
    fetchImpl: async () => {
      throw new Error("NO_NETWORK");
    },
  };

  it("indexes feats and all required discrete & book rule categories with compact metadata", () => {
    const index = getContentIndex();
    const feats = index.filter((e) => e.kind === "feat");
    const rules = index.filter((e) => e.kind === "rule");

    assert.ok(feats.length >= 250, `Expected >=250 feats, got ${feats.length}`);
    assert.ok(rules.length >= 600, `Expected >=600 rules, got ${rules.length}`);

    const ruleCats = new Set(rules.map((r) => r.cat));
    for (const expectedCat of [
      "condition",
      "status",
      "action",
      "core-glossary",
      "variant-rule",
      "hazard",
      "weapon-mastery",
      "weapon-property",
      "book-section",
    ]) {
      assert.ok(ruleCats.has(expectedCat), `Expected ruleCategory "${expectedCat}" in content-index.json`);
    }
  });

  it("resolves bilingual D&D 5e rule & feat synonyms offline and surfaces both 2014 + 2024 editions when ruleset is omitted or 'both'", async () => {
    // 1. 2024-specific terminology aliases ("迅捷" -> Nick, "散华" -> Emanation, "浴血" -> Bloodied)
    const nick = await search5eContent({ kind: "rule", query: "迅捷", ruleset: "2024" }, noNetworkOpts);
    assert.ok(nick.total >= 1);
    assert.equal(nick.results[0].identifier, "nick");
    assert.equal(nick.results[0].ruleCategory, "weapon-mastery");

    const emanation = await search5eContent({ kind: "rule", query: "散华", ruleset: "2024" }, noNetworkOpts);
    assert.ok(emanation.total >= 1);
    assert.ok(emanation.results[0].enName.startsWith("Emanation"));
    assert.equal(emanation.results[0].ruleset, "2024");

    const bloodied = await search5eContent({ kind: "rule", query: "浴血", ruleset: "2024" }, noNetworkOpts);
    assert.equal(bloodied.results[0].identifier, "bloodied");
    assert.equal(bloodied.results[0].ruleCategory, "status");

    // 2. Natural Chinese colloquial rule queries across both editions
    const suffocate = await search5eContent({ kind: "rule", query: "憋气", ruleset: "both" }, noNetworkOpts);
    const suffocateTop4Editions = new Set(suffocate.results.slice(0, 4).map((r) => r.ruleset));
    assert.ok(suffocateTop4Editions.has("2014") && suffocateTop4Editions.has("2024"));

    const surprise = await search5eContent({ kind: "rule", query: "受惊" }, noNetworkOpts);
    const surpriseTop4Editions = new Set(surprise.results.slice(0, 4).map((r) => r.ruleset));
    assert.ok(surpriseTop4Editions.has("2014") && surpriseTop4Editions.has("2024"));

    const underwater = await search5eContent({ kind: "rule", query: "水下" }, noNetworkOpts);
    assert.equal(underwater.results[0].identifier, "underwater-combat");
    assert.equal(underwater.results[1].identifier, "underwater-combat");
    assert.deepEqual(
      new Set([underwater.results[0].ruleset, underwater.results[1].ruleset]),
      new Set(["2014", "2024"]),
    );

    const dualWield = await search5eContent({ kind: "rule", query: "双持", ruleset: "both" }, noNetworkOpts);
    const dualTop4Editions = new Set(dualWield.results.slice(0, 4).map((r) => r.ruleset));
    assert.ok(dualTop4Editions.has("2014") && dualTop4Editions.has("2024"));

    const doubleSpell = await search5eContent({ kind: "rule", query: "一回合双法术", ruleset: "both" }, noNetworkOpts);
    const doubleSpellTop4Editions = new Set(doubleSpell.results.slice(0, 4).map((r) => r.ruleset));
    assert.ok(doubleSpellTop4Editions.has("2014") && doubleSpellTop4Editions.has("2024"));

    const potion = await search5eContent({ kind: "rule", query: "喝药", ruleset: "both" }, noNetworkOpts);
    assert.equal(potion.results[0].identifier, "potion-of-healing");
    assert.equal(potion.results[1].identifier, "potion-of-healing");
    assert.deepEqual(
      new Set([potion.results[0].ruleset, potion.results[1].ruleset]),
      new Set(["2014", "2024"]),
    );

    const heavyArmor = await search5eContent({ kind: "rule", query: "护甲力量", ruleset: "both" }, noNetworkOpts);
    const heavyTop4Editions = new Set(heavyArmor.results.slice(0, 4).map((r) => r.ruleset));
    assert.ok(heavyTop4Editions.has("2014") && heavyTop4Editions.has("2024"));

    const grapple24 = await search5eContent({ kind: "rule", query: "抓抱", ruleset: "2024" }, noNetworkOpts);
    const grapple24Ids = grapple24.results.slice(0, 4).map((r) => r.identifier);
    assert.ok(grapple24Ids.includes("grappling") || grapple24Ids.includes("unarmed-strike"));
    assert.ok(grapple24Ids.includes("grappled"));

    // 3. Feats ("gwm" / "巨武器大师", "警觉", "幸运") return both 2014 & 2024 at top 2 when ruleset is omitted or "both"
    for (const [q, expectedId] of [
      ["gwm", "great-weapon-master"],
      ["巨武器大师", "great-weapon-master"],
      ["警觉", "alert"],
      ["幸运", "lucky"],
    ]) {
      const hits = await search5eContent({ kind: "feat", query: q, ruleset: "both" }, noNetworkOpts);
      assert.ok(hits.total >= 2, `Expected >=2 feat hits for ${q}`);
      assert.equal(hits.results[0].identifier, expectedId);
      assert.equal(hits.results[1].identifier, expectedId);
      assert.deepEqual(
        new Set([hits.results[0].ruleset, hits.results[1].ruleset]),
        new Set(["2014", "2024"]),
      );
    }

    //Ensure "躲藏" in 2014 does NOT match Medium "Hide" Armor ("兽皮甲")
    const hide2014 = await search5eContent({ kind: "rule", query: "躲藏", ruleset: "2014" }, noNetworkOpts);
    assert.ok(!hide2014.results.some((r) => r.zhName === "兽皮甲"), "Hide Armor (兽皮甲) must not pollute 躲藏 search");
    assert.ok(hide2014.results.some((r) => r.identifier === "hide" || r.identifier === "hiding"));
  });
});

describe("renderEntriesToPlainText & format5eInlineTags", () => {
  it("renders Markdown pipe tables (including {type:'row'} and {type:'cell'}), lists, headings, and bilingual tags", () => {
    assert.equal(format5eInlineTags("检定 {@dc 15}，受到 {@dice 20d6} 钝击伤害"), "检定 DC 15，受到 20d6 钝击伤害");
    assert.equal(format5eInlineTags("陷入 {@condition Invisible|XPHB|隐形} 状态"), "陷入 隐形 (Invisible) 状态");
    assert.equal(format5eInlineTags("参见 {@book 玩家手册|PHB|8|坠落}"), "参见 玩家手册 (坠落)");

    const md = renderEntriesToPlainText([
      "力竭分为六个等级：",
      {
        type: "table",
        caption: "力竭效应表",
        colLabels: ["等级", "效应"],
        rows: [
          ["1", "属性检定具有劣势"],
          {
            type: "row",
            style: "row-indent-first",
            row: [
              { type: "cell", roll: { exact: 2 } },
              { type: "cell", entry: "速度减半，检定 {@dc 10}" },
            ],
          },
        ],
      },
      {
        type: "entries",
        name: "移除力竭",
        ENG_name: "Finishing a Long Rest",
        entries: [
          {
            type: "list",
            items: [
              "完成长休降低 1 级。",
              {
                type: "item",
                name: "死亡",
                ENG_name: "Death",
                entry: "达到 6 级时死亡。",
              },
            ],
          },
        ],
      },
    ]);

    assert.ok(md.includes("**力竭效应表**"));
    assert.ok(md.includes("| 等级 | 效应 |"));
    assert.ok(md.includes("| --- | --- |"));
    assert.ok(md.includes("| 1 | 属性检定具有劣势 |"));
    assert.ok(md.includes("| 2 | 速度减半，检定 DC 10 |"));
    assert.ok(md.includes("### 移除力竭 (Finishing a Long Rest)"));
    assert.ok(md.includes("- 完成长休降低 1 级。"));
    assert.ok(md.includes("- **死亡 (Death)**: 达到 6 级时死亡。"));
  });
});

describe("fetch5eRule — 2014 vs 2024 side-by-side comparison, book sections, disk cache & English fallback", () => {
  it("fetches discrete rules and book subsections across 2014 & 2024, caches on disk, and falls back to English-only mirrors", async () => {
    const cacheDir = makeTempCache();

    // Locate dynamic sectionIds from index so mock book matches real index sectionIds
    const index = getContentIndex();
    const phbPotionEntry = index.find(
      (e) => e.kind === "rule" && e.identifier === "potion-of-healing" && e.s === "PHB",
    );
    const xphbPotionEntry = index.find(
      (e) => e.kind === "rule" && e.identifier === "potion-of-healing" && e.s === "XPHB",
    );
    assert.ok(phbPotionEntry?.loc?.sectionId && xphbPotionEntry?.loc?.sectionId);

    const { fetchImpl, calls } = createMockFetch({
      "https://cn.example/data/conditionsdiseases.json": {
        condition: [
          {
            name: "力竭",
            ENG_name: "Exhaustion",
            source: "PHB",
            entries: [
              "力竭分为六个等级。",
              {
                type: "table",
                colLabels: ["等级", "效应"],
                rows: [
                  ["1", "属性检定具有劣势"],
                  ["6", "死亡"],
                ],
              },
            ],
          },
          {
            name: "力竭",
            ENG_name: "Exhaustion",
            source: "XPHB",
            entries: [
              "力竭状态期间：",
              {
                type: "entries",
                name: "D20 检定受影响",
                ENG_name: "D20 Tests Affected",
                entries: ["D20 检定结果减去力竭等级 × 2，速度减少力竭等级 × 5 尺。"],
              },
            ],
          },
        ],
        status: [
          {
            name: "浴血",
            ENG_name: "Bloodied",
            source: "XPHB",
            entries: ["生命值只有一半或不足一半期间处于浴血。"],
          },
        ],
      },
      "https://cn.example/data/book/book-phb.json": {
        bookData: [
          {
            id: "PHB",
            source: "PHB",
            data: [
              {
                type: "section",
                id: phbPotionEntry.loc.sectionId,
                name: "治疗药水",
                ENG_name: "Potion of Healing",
                entries: ["饮用者恢复 {@dice 2d4+2} 生命值。喝药或者喂人喝药需要使用一个动作。"],
              },
            ],
          },
        ],
      },
      "https://cn.example/data/book/book-xphb.json": {
        bookData: [
          {
            id: "XPHB",
            source: "XPHB",
            data: [
              {
                type: "entries",
                id: xphbPotionEntry.loc.sectionId,
                name: "治疗药水（50GP）",
                ENG_name: "Potion of Healing (50 GP)",
                entries: ["以一个附赠动作，你可以喝掉它或喂给 5 尺内生物，恢复 {@dice 2d4 + 2} 点生命值。"],
              },
              {
                type: "entries",
                id: "723",
                name: "酿造治疗药水",
                ENG_name: "Brewing Potions of Healing",
                entries: ["使用草药工具和 25 GP 原料耗时 1 天酿造。"],
              },
            ],
          },
        ],
      },
    });

    const opts = { baseUrls: ["https://cn.example"], cacheDir, fetchImpl };

    // 1. Exhaustion ("力竭", ruleset: "both") returns both 2014 Markdown pipe table and 2024 formula
    const exhaustion = await fetch5eRule({ query: "力竭", ruleset: "both" }, opts);
    assert.equal(exhaustion.kind, "rule");
    assert.equal(exhaustion.ruleset, "both");
    assert.equal(exhaustion.entries.length, 2);
    const ex14 = exhaustion.entries.find((e) => e.ruleset === "2014");
    const ex24 = exhaustion.entries.find((e) => e.ruleset === "2024");
    assert.ok(ex14 && ex24);
    assert.ok(ex14.plainText.includes("| 等级 | 效应 |"));
    assert.ok(ex24.plainText.includes("力竭等级 × 2"));
    assert.equal(ex24.fellBackToEnglish, false);

    // Disk cache hit: second query on conditionsdiseases.json makes 0 network calls
    const callsAfterFirst = calls.length;
    const bloodied = await fetch5eRule({ name: "浴血", ruleset: "2024" }, opts);
    assert.equal(calls.length, callsAfterFirst, "7-day disk cache should avoid re-fetching conditionsdiseases.json");
    assert.equal(bloodied.entries.length, 1);
    assert.equal(bloodied.entries[0].identifier, "bloodied");
    assert.ok(bloodied.entries[0].plainText.includes("一半"));

    // 2. Book section extraction ("喝药", ruleset: "both") compares 2014 Action vs 2024 Bonus Action
    const potion = await fetch5eRule({ query: "喝药", ruleset: "both" }, opts);
    const pot14 = potion.entries.find((e) => e.ruleset === "2014");
    const pot24 = potion.entries.find((e) => e.ruleset === "2024" && e.identifier === "potion-of-healing");
    assert.ok(pot14 && pot24);
    assert.ok(pot14.plainText.includes("一个动作"));
    assert.ok(pot24.plainText.includes("附赠动作"));

    // 3. Chinese query ("迅捷") falling back to a pure-English mirror when primary mirror fails
    const fbCacheDir = makeTempCache();
    const { fetchImpl: fbFetch } = createMockFetch({
      "https://broken-cn.example/data/items-base.json": () => new Response("Bad Gateway", { status: 502 }),
      "https://en-only.example/data/items-base.json": {
        itemMastery: [
          {
            name: "Nick",
            source: "XPHB",
            entries: [
              "When you make the extra attack of the Light property, you can make it as part of the Attack action instead of as a Bonus Action.",
            ],
          },
        ],
      },
    });

    const nickEn = await fetch5eRule(
      { query: "迅捷", ruleset: "2024" },
      { baseUrls: ["https://broken-cn.example", "https://en-only.example"], cacheDir: fbCacheDir, fetchImpl: fbFetch },
    );
    assert.equal(nickEn.entries.length, 1);
    assert.equal(nickEn.entries[0].identifier, "nick");
    assert.equal(nickEn.entries[0].enName, "Nick");
    assert.equal(nickEn.entries[0].zhName, "迅击");
    assert.equal(nickEn.entries[0].fellBackToEnglish, true);
    assert.equal(nickEn.entries[0].origin, "https://en-only.example");
    assert.ok(nickEn.entries[0].plainText.includes("Light property"));
  });
});

describe("fetch5eFeat — 2014 vs 2024 side-by-side comparison, ability increases, prerequisites & English fallback", () => {
  it("renders 2014 + 2024 feats side-by-side with explicit +1 ability score increases, prerequisites, categories, and English fallback", async () => {
    const cacheDir = makeTempCache();
    const { fetchImpl } = createMockFetch({
      "https://cn.example/data/feats.json": {
        feat: [
          {
            name: "巨武器大师",
            ENG_name: "Great Weapon Master",
            source: "PHB",
            entries: [
              "你获得下列增益：",
              {
                type: "list",
                items: [
                  "重击或将生物降至 0 HP 时可用附赠动作近战攻击。",
                  "重型武器攻击检定 -5，命中伤害 +10。",
                ],
              },
            ],
          },
          {
            name: "巨武器大师",
            ENG_name: "Great Weapon Master",
            source: "XPHB",
            category: "G",
            prerequisite: [{ level: 4, ability: [{ str: 13 }] }],
            ability: [{ str: 1 }],
            entries: [
              {
                type: "entries",
                name: "重武器掌握",
                ENG_name: "Heavy Weapon Mastery",
                entries: ["重型武器命中额外造成熟练加值点伤害。"],
              },
              {
                type: "entries",
                name: "砍伐者",
                ENG_name: "Hew",
                entries: ["重击或降至 0 HP 时附赠动作额外攻击一次。"],
              },
            ],
          },
          {
            name: "警觉",
            ENG_name: "Alert",
            source: "PHB",
            entries: ["先攻 +5，清醒时无法被突袭。"],
          },
          {
            name: "警觉",
            ENG_name: "Alert",
            source: "XPHB",
            category: "O",
            entries: ["先攻加入熟练加值，且掷先攻后可与自愿盟友交换先攻。"],
          },
          {
            name: "元素导师",
            ENG_name: "Elemental Adept",
            source: "XPHB",
            category: "G",
            repeatable: true,
            prerequisite: [{ level: 4, spellcasting2020: true }],
            ability: [{ choose: { from: ["int", "wis", "cha"], amount: 1 } }],
            entries: ["选定伤害类型无视抗性，伤害骰 1 视为 2。"],
          },
        ],
      },
    });

    const opts = { baseUrls: ["https://cn.example"], cacheDir, fetchImpl };

    // 1. GWM ("巨武器大师", ruleset: "both") returns 2014 (-5/+10) + 2024 (+1 STR, Level 4+, STR 13+)
    const gwm = await fetch5eFeat({ query: "巨武器大师", ruleset: "both" }, opts);
    assert.equal(gwm.kind, "feat");
    assert.equal(gwm.entries.length, 2);
    const gwm14 = gwm.entries.find((e) => e.ruleset === "2014");
    const gwm24 = gwm.entries.find((e) => e.ruleset === "2024");
    assert.ok(gwm14 && gwm24);
    assert.ok(gwm14.plainText.includes("-5") && gwm14.plainText.includes("+10"));
    assert.equal(gwm24.featCategory, "G");
    assert.ok(gwm24.prerequisite?.includes("Level 4+") && gwm24.prerequisite?.includes("Strength 13+"));
    assert.ok(gwm24.abilityIncrease?.includes("Strength") && gwm24.abilityIncrease?.includes("+1"));
    assert.ok(
      gwm24.plainText.includes("力量 (Strength) +1"),
      "2024 GWM plainText must render embedded entry.ability +1 Strength explicitly",
    );
    assert.ok(gwm24.plainText.includes("重武器掌握 (Heavy Weapon Mastery)"));

    // 2. Single-edition filter (ruleset: "2024") on Alert ("警觉")
    const alert24 = await fetch5eFeat({ name: "警觉", ruleset: "2024" }, opts);
    assert.equal(alert24.entries.length, 1);
    assert.equal(alert24.entries[0].featCategory, "O");
    assert.ok(alert24.entries[0].prerequisite?.includes("Origin Feat"));
    assert.equal(alert24.entries[0].repeatable, false);

    // 3. Repeatable feat with choose ability increase ("Elemental Adept")
    const elem24 = await fetch5eFeat({ name: "Elemental Adept", ruleset: "2024" }, opts);
    assert.equal(elem24.entries.length, 1);
    assert.equal(elem24.entries[0].repeatable, true);
    assert.ok(elem24.entries[0].plainText.includes("可重复选择 (Repeatable)：是 (Yes)"));
    assert.ok(elem24.entries[0].abilityIncrease?.includes("Intelligence"));

    // 4. English-only mirror fallback for Chinese query "巨武器大师"
    const enCacheDir = makeTempCache();
    const { fetchImpl: enFetch } = createMockFetch({
      "https://en-only.example/data/feats.json": {
        feat: [
          {
            name: "Great Weapon Master",
            source: "XPHB",
            edition: "one",
            category: "G",
            prerequisite: [{ level: 4, ability: [{ str: 13 }] }],
            ability: [{ str: 1 }],
            entries: ["Heavy Weapon Mastery and Hew."],
          },
        ],
      },
    });
    const gwmEn = await fetch5eFeat(
      { name: "巨武器大师", ruleset: "2024" },
      { baseUrls: ["https://en-only.example"], cacheDir: enCacheDir, fetchImpl: enFetch },
    );
    assert.equal(gwmEn.entries.length, 1);
    assert.equal(gwmEn.entries[0].identifier, "great-weapon-master");
    assert.equal(gwmEn.entries[0].enName, "Great Weapon Master");
    assert.equal(gwmEn.entries[0].zhName, "巨武器大师");
    assert.equal(gwmEn.entries[0].fellBackToEnglish, true);
    assert.ok(gwmEn.entries[0].plainText.includes("Strength") && gwmEn.entries[0].plainText.includes("+1"));
  });
});
