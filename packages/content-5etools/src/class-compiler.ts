import { deterministicId, toSlugIdentifier } from "./ids.js";
import {
  lookupCanonicalClass,
  mapAbilityKey,
  mapArmorToTrait,
  mapCasterProgression,
  mapSkillToTrait,
  mapToolEntry,
  mapWeaponToTrait,
} from "./mappings.js";
import {
  compile5eSpellToItem,
  createNonBlockingMidiProperties,
  mergeCompiledItemOverride,
} from "./spell-compiler.js";
import {
  extractRawEntriesText,
  findDamageTypeNear,
  hasCjk,
  parseDiceExpression,
  stripTags,
  type FoundryDamagePart,
} from "./tags.js";
import type {
  Compile5eClassBundleOptions,
  CompiledClassBundleResult,
  Fetched5eClassBundle,
  ResolvedFeatureSummary,
  ResolvedSubclassBundle,
  Ruleset,
} from "./types.js";

function extractPrimaryAbility(
  rawClass: Record<string, any>,
  classIdentifier: string,
): { value: string[]; all: boolean } {
  const rawPrimary = rawClass.primaryAbility;
  if (Array.isArray(rawPrimary) && rawPrimary.length > 0) {
    if (rawPrimary.length === 1 && rawPrimary[0] && typeof rawPrimary[0] === "object") {
      const keys = Object.keys(rawPrimary[0] as Record<string, unknown>)
        .map((k) => mapAbilityKey(k))
        .filter((k): k is "str" | "dex" | "con" | "int" | "wis" | "cha" => Boolean(k));
      if (keys.length > 0) {
        return { value: keys, all: true };
      }
    } else {
      const keys: string[] = [];
      for (const entry of rawPrimary) {
        if (entry && typeof entry === "object") {
          for (const k of Object.keys(entry as Record<string, unknown>)) {
            const mapped = mapAbilityKey(k);
            if (mapped && !keys.includes(mapped)) keys.push(mapped);
          }
        }
      }
      if (keys.length > 0) {
        return { value: keys, all: false };
      }
    }
  }

  const canonical = lookupCanonicalClass(classIdentifier);
  return canonical ? { value: [...canonical.defaultPrimaryAbility.value], all: canonical.defaultPrimaryAbility.all } : { value: ["str"], all: true };
}

function extractWealthFormula(rawClass: Record<string, any>, ruleset: Ruleset): string {
  const se = rawClass.startingEquipment;
  if (se && typeof se === "object") {
    // 1. 2014 goldAlternative: "{@dice 5d4 × 10|5d4 × 10|起始金币}"
    if (typeof se.goldAlternative === "string") {
      const cleaned = stripTags(se.goldAlternative)
        .replace(/[×xX]/g, "*")
        .replace(/gp|金币/gi, "")
        .trim();
      const m = cleaned.match(/(\d+\s*d\s*\d+)(?:\s*\*\s*(\d+))?/i);
      if (m?.[1]) {
        const dice = m[1].replace(/\s+/g, "").toLowerCase();
        return m[2] ? `${dice} * ${m[2]}` : dice;
      }
    }

    // 2. 2024 defaultData pure gold alternative option (e.g. { C: [{ value: 15500 }] } in cp)
    if (Array.isArray(se.defaultData)) {
      let maxPureGoldCp = 0;
      for (const group of se.defaultData) {
        if (!group || typeof group !== "object") continue;
        for (const items of Object.values(group as Record<string, unknown>)) {
          if (
            Array.isArray(items) &&
            items.length === 1 &&
            items[0] &&
            typeof items[0] === "object" &&
            typeof (items[0] as Record<string, unknown>).value === "number" &&
            Object.keys(items[0] as Record<string, unknown>).length === 1
          ) {
            const cp = Number((items[0] as Record<string, unknown>).value);
            if (cp > maxPureGoldCp) maxPureGoldCp = cp;
          }
        }
      }
      if (maxPureGoldCp > 0) {
        return String(Math.round(maxPureGoldCp / 100));
      }
    }
  }

  return ruleset === "2024" ? "100" : "4d4 * 10";
}

function buildPreparationFormula(
  rawClass: Record<string, any>,
  classIdentifier: string,
  ruleset: Ruleset,
  progression: "full" | "half" | "third" | "pact" | "none",
): string {
  if (progression === "none") return "";
  if (Array.isArray(rawClass.preparedSpellsProgression) && rawClass.preparedSpellsProgression.length > 0) {
    return `@scale.${classIdentifier}.max-prepared`;
  }
  if (typeof rawClass.preparedSpells === "string" && rawClass.preparedSpells.trim()) {
    const ab = mapAbilityKey(String(rawClass.spellcastingAbility ?? "wis")) ?? "wis";
    if (rawClass.preparedSpells.includes("/ 2") || progression === "half") {
      return `@abilities.${ab}.mod + floor(@classes.${classIdentifier}.levels / 2)`;
    }
    return `@abilities.${ab}.mod + @classes.${classIdentifier}.levels`;
  }
  // 2014 prepared casters fallback if 5e.tools omitted preparedSpells field
  if (ruleset === "2014" && ["cleric", "druid", "wizard"].includes(classIdentifier)) {
    const ab = mapAbilityKey(String(rawClass.spellcastingAbility ?? (classIdentifier === "wizard" ? "int" : "wis"))) ?? "wis";
    return `@abilities.${ab}.mod + @classes.${classIdentifier}.levels`;
  }
  if (ruleset === "2014" && ["paladin", "artificer"].includes(classIdentifier)) {
    const ab = mapAbilityKey(String(rawClass.spellcastingAbility ?? (classIdentifier === "artificer" ? "int" : "cha"))) ?? "cha";
    return `@abilities.${ab}.mod + floor(@classes.${classIdentifier}.levels / 2)`;
  }
  return "";
}

function extractProficiencyGrantsAndChoices(profBlock: Record<string, any> | undefined): {
  armorGrants: string[];
  weaponGrants: string[];
  toolGrants: string[];
  toolChoices: Array<{ count: number; pool: string[] }>;
  skillGrants: string[];
  skillChoices: Array<{ count: number; pool: string[] }>;
} {
  const armorSet = new Set<string>();
  const weaponSet = new Set<string>();
  const toolGrantSet = new Set<string>();
  const toolChoices: Array<{ count: number; pool: string[] }> = [];
  const skillGrantSet = new Set<string>();
  const skillChoices: Array<{ count: number; pool: string[] }> = [];

  if (!profBlock || typeof profBlock !== "object") {
    return {
      armorGrants: [],
      weaponGrants: [],
      toolGrants: [],
      toolChoices: [],
      skillGrants: [],
      skillChoices: [],
    };
  }

  for (const a of profBlock.armor ?? []) {
    const mapped = mapArmorToTrait(a);
    if (mapped) armorSet.add(mapped);
  }
  if (armorSet.size === 0 && Array.isArray(profBlock.armorProficiencies)) {
    for (const ap of profBlock.armorProficiencies) {
      if (ap && typeof ap === "object") {
        for (const [k, v] of Object.entries(ap as Record<string, unknown>)) {
          if (v === true) {
            const mapped = mapArmorToTrait(k);
            if (mapped) armorSet.add(mapped);
          }
        }
      }
    }
  }

  for (const w of profBlock.weapons ?? []) {
    const mapped = mapWeaponToTrait(w);
    if (mapped) weaponSet.add(mapped);
  }
  if (weaponSet.size === 0 && Array.isArray(profBlock.weaponProficiencies)) {
    for (const wp of profBlock.weaponProficiencies) {
      if (wp && typeof wp === "object") {
        for (const [k, v] of Object.entries(wp as Record<string, unknown>)) {
          if (v === true) {
            const mapped = mapWeaponToTrait(k.split("|")[0]);
            if (mapped) weaponSet.add(mapped);
          }
        }
      }
    }
  }

  const rawToolSources = [
    ...(Array.isArray(profBlock.toolProficiencies) ? profBlock.toolProficiencies : []),
    ...(Array.isArray(profBlock.tools) ? profBlock.tools : []),
  ];
  // Deduplicate if both tools and toolProficiencies are present
  const toolSourceToUse =
    Array.isArray(profBlock.toolProficiencies) && profBlock.toolProficiencies.length > 0
      ? profBlock.toolProficiencies
      : rawToolSources;

  for (const t of toolSourceToUse) {
    const parsed = mapToolEntry(t);
    for (const g of parsed.grants) toolGrantSet.add(g);
    for (const c of parsed.choices) toolChoices.push(c);
  }

  for (const sk of profBlock.skills ?? []) {
    if (!sk || typeof sk !== "object") continue;
    const skObj = sk as Record<string, any>;
    if (typeof skObj.any === "number" && skObj.any > 0) {
      skillChoices.push({ count: skObj.any, pool: ["skills:*"] });
    } else if (skObj.choose && typeof skObj.choose === "object") {
      const fromArr: unknown[] = Array.isArray(skObj.choose.from) ? skObj.choose.from : [];
      const count = typeof skObj.choose.count === "number" ? skObj.choose.count : 1;
      const pool: string[] = fromArr
        .map((s: unknown) => mapSkillToTrait(String(s)))
        .filter((s: string | null): s is string => Boolean(s));
      if (count > 0 && pool.length > 0) {
        skillChoices.push({ count, pool: [...new Set<string>(pool)] });
      }
    } else {
      for (const [k, v] of Object.entries(skObj)) {
        if (v === true) {
          const mapped = mapSkillToTrait(k);
          if (mapped && mapped !== "skills:*") skillGrantSet.add(mapped);
        }
      }
    }
  }

  return {
    armorGrants: [...armorSet],
    weaponGrants: [...weaponSet],
    toolGrants: [...toolGrantSet],
    toolChoices,
    skillGrants: [...skillGrantSet],
    skillChoices,
  };
}

function buildNumericScaleAdvancement(
  seedPrefix: string,
  identifier: string,
  title: string,
  valuesByIndex: number[],
  maxLevel: number,
): Record<string, unknown> | null {
  const scale: Record<string, { value: number }> = {};
  let prev: number | null = null;
  let firstLevel: number | null = null;

  for (let i = 0; i < Math.min(valuesByIndex.length, maxLevel); i++) {
    const lvl = i + 1;
    const val = Number(valuesByIndex[i] ?? 0);
    if (!Number.isFinite(val)) continue;
    if (firstLevel === null && val <= 0) continue;
    if (prev === null || val !== prev) {
      scale[String(lvl)] = { value: val };
      prev = val;
      if (firstLevel === null) firstLevel = lvl;
    }
  }

  if (firstLevel === null || Object.keys(scale).length === 0) return null;

  return {
    _id: deterministicId(`${seedPrefix}:scale:${identifier}`),
    type: "ScaleValue",
    title,
    level: firstLevel,
    configuration: {
      identifier,
      type: "number",
      distance: { units: "" },
      scale,
    },
    value: {},
  };
}

const KNOWN_TABLE_COL_SLUGS: Readonly<Record<string, string>> = {
  引导神力: "channel-divinity",
  回气: "second-wind",
  武器精通: "weapon-mastery",
  狂暴次数: "rages",
  狂暴: "rages",
  狂暴伤害: "rage-damage",
  武艺: "martial-arts",
  气点数: "ki-points",
  专注点: "focus-points",
  无甲移动: "unarmored-movement",
  偷袭: "sneak-attack",
  法术点: "sorcery-points",
  术法点: "sorcery-points",
  魔能祈唤: "eldritch-invocations",
  已知祈唤: "invocations-known",
  法术位: "pact-slots",
  法术位环阶: "slot-level",
  吟游诗人激励: "bardic-inspiration",
};

function parseClassTableCell(cell: unknown):
  | { kind: "dice"; number: number; faces: number }
  | { kind: "distance"; value: number }
  | { kind: "number"; value: number }
  | null {
  if (typeof cell === "number") {
    return cell > 0 ? { kind: "number", value: cell } : null;
  }
  let text = "";
  if (typeof cell === "string") {
    text = stripTags(cell).trim();
  } else if (cell && typeof cell === "object") {
    const obj = cell as Record<string, any>;
    if (obj.type === "bonus" && typeof obj.value === "number") {
      return { kind: "number", value: obj.value };
    }
    if (obj.type === "bonusSpeed" && typeof obj.value === "number") {
      return obj.value > 0 ? { kind: "distance", value: obj.value } : null;
    }
    if (obj.type === "dice" && Array.isArray(obj.toRoll) && obj.toRoll[0]) {
      const r = obj.toRoll[0];
      if (typeof r.number === "number" && typeof r.faces === "number") {
        return { kind: "dice", number: r.number, faces: r.faces };
      }
    }
    text = stripTags(String(obj.value ?? obj.roll ?? "")).trim();
  }

  if (!text || text === "—" || text === "-" || text === "0") return null;
  if (/无限|unlimited/i.test(text)) return { kind: "number", value: 99 };

  const diceMatch = text.match(/^(\d+)\s*d\s*(\d+)$/i);
  if (diceMatch?.[1] && diceMatch[2]) {
    return {
      kind: "dice",
      number: Number.parseInt(diceMatch[1], 10),
      faces: Number.parseInt(diceMatch[2], 10),
    };
  }

  const distMatch = text.match(/^\+?\s*(\d+)\s*(?:ft\.?|feet|尺)$/i);
  if (distMatch?.[1]) {
    const v = Number.parseInt(distMatch[1], 10);
    return v > 0 ? { kind: "distance", value: v } : null;
  }

  const numMatch = text.match(/^\+?(\d+)$/);
  if (numMatch?.[1]) {
    const v = Number.parseInt(numMatch[1], 10);
    return v > 0 ? { kind: "number", value: v } : null;
  }

  return null;
}

const DEFAULT_2024_WEAPON_MASTERY_COUNT: Readonly<Record<string, number>> = {
  fighter: 3,
  paladin: 2,
  barbarian: 2,
  rogue: 2,
  ranger: 2,
};

function isEpicBoonFeature(feat: Pick<ResolvedFeatureSummary, "enName" | "name" | "baseIdentifier">): boolean {
  const en = String(feat.enName ?? "").trim().toLowerCase();
  const name = String(feat.name ?? "").trim();
  const base = String(feat.baseIdentifier ?? "").trim().toLowerCase();
  return (
    en === "epic boon" ||
    name === "传奇恩惠" ||
    base === "epic-boon" ||
    name.toLowerCase() === "epic boon"
  );
}

function isWeaponMasteryFeature(feat: Pick<ResolvedFeatureSummary, "enName" | "name" | "baseIdentifier">): boolean {
  const en = String(feat.enName ?? "").trim().toLowerCase();
  const name = String(feat.name ?? "").trim();
  const base = String(feat.baseIdentifier ?? "").trim().toLowerCase();
  return (
    en === "weapon mastery" ||
    name === "武器精通" ||
    base === "weapon-mastery" ||
    name.toLowerCase() === "weapon mastery"
  );
}

function isWeaponMasteryColumnLabel(cleanLabel: string): boolean {
  return (
    KNOWN_TABLE_COL_SLUGS[cleanLabel] === "weapon-mastery" ||
    /^(?:武器精通|weapon\s+mastery)$/i.test(cleanLabel)
  );
}

function extractWeaponMasteryTableProgression(
  classTableGroups: unknown,
  maxLevel: number,
): { label: string; totalsByLevel: Map<number, number> } | null {
  if (!Array.isArray(classTableGroups)) return null;

  for (const group of classTableGroups) {
    if (!group || typeof group !== "object") continue;
    const gObj = group as Record<string, any>;
    if (Array.isArray(gObj.rowsSpellProgression) && !Array.isArray(gObj.rows)) continue;
    const colLabels = Array.isArray(gObj.colLabels) ? gObj.colLabels : [];
    const rows = Array.isArray(gObj.rows) ? gObj.rows : [];
    if (colLabels.length === 0 || rows.length === 0) continue;

    for (let colIdx = 0; colIdx < colLabels.length; colIdx++) {
      const cleanLabel = stripTags(String(colLabels[colIdx] ?? "")).trim();
      if (!cleanLabel || !isWeaponMasteryColumnLabel(cleanLabel)) continue;

      const totalsByLevel = new Map<number, number>();
      for (let rowIdx = 0; rowIdx < Math.min(rows.length, maxLevel); rowIdx++) {
        const row = Array.isArray(rows[rowIdx]) ? rows[rowIdx] : [];
        const parsed = parseClassTableCell(row[colIdx]);
        if (parsed && parsed.kind === "number" && parsed.value > 0) {
          totalsByLevel.set(rowIdx + 1, parsed.value);
        }
      }

      if (totalsByLevel.size > 0) {
        return { label: cleanLabel, totalsByLevel };
      }
    }
  }

  return null;
}

function inferDefaultWeaponMasteryCount(
  classIdentifier: string,
  wmFeature: ResolvedFeatureSummary | undefined,
): number {
  const known = DEFAULT_2024_WEAPON_MASTERY_COUNT[classIdentifier];
  if (typeof known === "number" && known > 0) return known;

  const prose = String(wmFeature?.plainText ?? "");
  if (/四种|\bfour\b/i.test(prose)) return 4;
  if (/三种|\bthree\b/i.test(prose)) return 3;
  if (/两种|\btwo\b/i.test(prose)) return 2;
  if (/一种|\bone\b/i.test(prose)) return 1;
  return 2;
}

function collect2024EpicBoonTitlesByLevel(
  bundle: Fetched5eClassBundle,
  rawClass: Record<string, any>,
  maxLevel: number,
): Map<number, string> {
  const byLevel = new Map<number, string>();
  const bundleHasZh = Boolean(bundle.zhName) || hasCjk(String(bundle.name ?? ""));

  for (const feat of bundle.classFeatures ?? []) {
    if (feat.isSubclass || !isEpicBoonFeature(feat)) continue;
    if (feat.level < 1 || feat.level > maxLevel) continue;
    const hasZh = Boolean(feat.zhName) || hasCjk(feat.name) || bundleHasZh;
    byLevel.set(feat.level, hasZh ? "传奇恩惠 / Epic Boon" : "Epic Boon");
  }

  if (Array.isArray(rawClass.featProgression)) {
    for (const entry of rawClass.featProgression) {
      if (!entry || typeof entry !== "object") continue;
      const fp = entry as Record<string, unknown>;
      const categories = Array.isArray(fp.category)
        ? fp.category.map((c) => String(c ?? "").trim().toUpperCase())
        : [];
      const fpEn = String(fp.ENG_name ?? "").trim().toLowerCase();
      const fpName = String(fp.name ?? "").trim();
      const isEb =
        categories.includes("EB") ||
        fpEn === "epic boon" ||
        fpName === "传奇恩惠" ||
        fpName.toLowerCase() === "epic boon";
      if (!isEb) continue;

      const hasZh = hasCjk(fpName) || bundleHasZh;
      const title = hasZh ? "传奇恩惠 / Epic Boon" : "Epic Boon";
      const prog =
        fp.progression && typeof fp.progression === "object" && !Array.isArray(fp.progression)
          ? (fp.progression as Record<string, unknown>)
          : { "19": 1 };

      for (const [lvlStr, countVal] of Object.entries(prog)) {
        const lvl = Number.parseInt(lvlStr, 10);
        if (Number.isFinite(lvl) && Number(countVal) > 0 && lvl >= 1 && lvl <= maxLevel) {
          if (!byLevel.has(lvl)) {
            byLevel.set(lvl, title);
          }
        }
      }
    }
  }

  return byLevel;
}

function buildClassTableScaleAdvancements(
  seedPrefix: string,
  classTableGroups: unknown,
  maxLevel: number,
  reservedScaleIds: Set<string>,
): Record<string, unknown>[] {
  if (!Array.isArray(classTableGroups)) return [];
  const advancements: Record<string, unknown>[] = [];

  for (const group of classTableGroups) {
    if (!group || typeof group !== "object") continue;
    const gObj = group as Record<string, any>;
    // Skip pure spell slot matrix groups (rowsSpellProgression)
    if (Array.isArray(gObj.rowsSpellProgression) && !Array.isArray(gObj.rows)) continue;
    const colLabels = Array.isArray(gObj.colLabels) ? gObj.colLabels : [];
    const rows = Array.isArray(gObj.rows) ? gObj.rows : [];
    if (colLabels.length === 0 || rows.length === 0) continue;

    for (let colIdx = 0; colIdx < colLabels.length; colIdx++) {
      const cleanLabel = stripTags(String(colLabels[colIdx] ?? "")).trim();
      if (!cleanLabel) continue;
      // Skip cantrips / spells known / prepared spells columns already handled by canonical ScaleValues
      if (
        /戏法|cantrip|准备法术|prepared\s+spells|已知法术|spells\s+known/i.test(cleanLabel)
      ) {
        continue;
      }

      let scaleId = KNOWN_TABLE_COL_SLUGS[cleanLabel] ?? toSlugIdentifier(cleanLabel);
      if (reservedScaleIds.has(scaleId)) continue;

      let detectedKind: "dice" | "distance" | "number" | null = null;
      const scale: Record<string, unknown> = {};
      let prevJson = "";
      let firstLevel: number | null = null;

      for (let rowIdx = 0; rowIdx < Math.min(rows.length, maxLevel); rowIdx++) {
        const row = Array.isArray(rows[rowIdx]) ? rows[rowIdx] : [];
        const parsed = parseClassTableCell(row[colIdx]);
        if (!parsed) continue;
        if (!detectedKind) detectedKind = parsed.kind;
        const lvl = rowIdx + 1;
        const entryVal =
          parsed.kind === "dice"
            ? { number: parsed.number, faces: parsed.faces, modifiers: [] }
            : { value: parsed.value };
        const serialized = JSON.stringify(entryVal);
        if (serialized !== prevJson) {
          scale[String(lvl)] = entryVal;
          prevJson = serialized;
          if (firstLevel === null) firstLevel = lvl;
        }
      }

      if (!detectedKind || firstLevel === null || Object.keys(scale).length === 0) continue;
      reservedScaleIds.add(scaleId);

      advancements.push({
        _id: deterministicId(`${seedPrefix}:scale:${scaleId}`),
        type: "ScaleValue",
        title: cleanLabel,
        level: firstLevel,
        configuration: {
          identifier: scaleId,
          type: detectedKind,
          distance: { units: detectedKind === "distance" ? "ft" : "" },
          scale,
        },
        value: {},
      });
    }
  }

  return advancements;
}

function buildBaselineFeatureItem(
  feat: ResolvedFeatureSummary,
  context: {
    moduleId: string;
    classIdentifier: string;
    className: string;
    ruleset: Ruleset;
    featureIdByBaseSlug: Map<string, string>;
  },
): Record<string, unknown> {
  const scopeSlug = feat.isSubclass ? feat.subclassIdentifier ?? "sub" : "base";
  const itemId = deterministicId(
    `${context.moduleId}:feat:${context.classIdentifier}:${scopeSlug}:${feat.identifier}:${context.ruleset}`,
  );

  const rawEntriesText = extractRawEntriesText(feat.rawFeature?.entries);
  const cleanText = feat.plainText;

  // Determine uses
  let uses: Record<string, unknown> = {
    max: "",
    spent: 0,
    recovery: [],
  };
  if (feat.usesHint && !feat.consumes) {
    uses = {
      max: feat.usesHint.max,
      spent: 0,
      recovery: feat.usesHint.per
        ? [{ period: feat.usesHint.per, type: "recoverAll" }]
        : [],
    };
  }

  // Determine consumption target (parent feature _id when consumes is present, or self "" when usesHint is present)
  const consumptionTargets: Record<string, unknown>[] = [];
  if (feat.consumes) {
    const parentId = context.featureIdByBaseSlug.get(feat.consumes.targetIdentifier) ?? "";
    consumptionTargets.push({
      type: "itemUses",
      value: String(feat.consumes.amount ?? 1),
      target: parentId,
      scaling: {},
    });
  } else if (feat.usesHint) {
    consumptionTargets.push({
      type: "itemUses",
      value: "1",
      target: "",
      scaling: {},
    });
  }

  // Determine baseline Activity if the feature has an activation, consumption, heal, save, or damage roll
  const activities: Record<string, unknown> = {};
  const activationType = feat.activationHint || (consumptionTargets.length > 0 ? "special" : "");

  if (activationType) {
    const actId = deterministicId(`${itemId}:activity:primary`);
    const isHealing =
      /恢复.*生命值|恢复等同于|治疗能量|regain\s+hit\s+points|restore.*hit\s+points/i.test(cleanText);
    const dcMatch =
      rawEntriesText.match(/\{@dc\s+(\d+)\}/i) ??
      (/豁免\s*DC|saving\s+throw/i.test(cleanText) ? ["", ""] : null);

    // Parse any explicit {@damage ...} or {@dice ...}
    const damageRegex = /\{@damage\s+([^}]+)\}/gi;
    const damageParts: FoundryDamagePart[] = [];
    let dm: RegExpExecArray | null;
    while ((dm = damageRegex.exec(rawEntriesText)) !== null) {
      const expr = dm[1]?.trim() ?? "";
      if (!expr) continue;
      const parsed = parseDiceExpression(expr);
      const types = findDamageTypeNear(rawEntriesText, dm.index + dm[0].length);
      damageParts.push({
        number: parsed.number,
        denomination: parsed.denomination,
        bonus: parsed.bonus,
        types,
        custom: { enabled: false, formula: "" },
        scaling: { mode: "", number: null, formula: "" },
      });
    }

    const baseActCommon = {
      _id: actId,
      name: "",
      activation: {
        type: activationType,
        value: 1,
        condition: "",
        override: false,
      },
      consumption: {
        spellSlot: false,
        targets: consumptionTargets,
        scaling: { allowed: false, max: "" },
      },
      description: { chatFlavor: "" },
      duration: { value: "", units: "inst", special: "", override: false },
      effects: [],
      range: { value: "", units: "self", special: "", override: false },
      target: {
        template: { count: "", contiguous: false, type: "", size: "", width: "", height: "", units: "ft" },
        affects: { count: "", type: "self", choice: false, special: "" },
        override: false,
        prompt: false,
      },
      uses: { spent: 0, recovery: [], max: "" },
      sort: 0,
      midiProperties: createNonBlockingMidiProperties("primary"),
    };

    if (isHealing) {
      const healDiceMatch = rawEntriesText.match(/\{@dice\s+([^}]+)\}/i);
      const parsedDice = healDiceMatch?.[1] ? parseDiceExpression(healDiceMatch[1]) : null;
      const timesFiveMatch = /等级五倍|five\s+times\s+your.*level/i.test(cleanText);
      const plusLevelMatch = /＋你的.*等级|\+\s*your.*level/i.test(cleanText);

      const healing: FoundryDamagePart = parsedDice
        ? {
            number: parsedDice.number,
            denomination: parsedDice.denomination,
            bonus: plusLevelMatch
              ? `@classes.${context.classIdentifier}.levels`
              : parsedDice.bonus,
            types: ["healing"],
            custom: { enabled: false, formula: "" },
            scaling: { mode: "", number: null, formula: "" },
          }
        : timesFiveMatch
          ? {
              number: null,
              denomination: null,
              bonus: "",
              types: ["healing"],
              custom: { enabled: true, formula: `5 * @classes.${context.classIdentifier}.levels` },
              scaling: { mode: "", number: null, formula: "" },
            }
          : {
              number: 1,
              denomination: 8,
              bonus: "",
              types: ["healing"],
              custom: { enabled: false, formula: "" },
              scaling: { mode: "", number: null, formula: "" },
            };

      activities[actId] = {
        ...baseActCommon,
        type: "heal",
        healing,
      };
    } else if (dcMatch && /豁免|saving\s+throw/i.test(cleanText)) {
      let saveAb: string = "wis";
      for (const [k, ab] of [
        ["力量", "str"],
        ["敏捷", "dex"],
        ["体质", "con"],
        ["智力", "int"],
        ["感知", "wis"],
        ["魅力", "cha"],
        ["strength", "str"],
        ["dexterity", "dex"],
        ["constitution", "con"],
        ["intelligence", "int"],
        ["wisdom", "wis"],
        ["charisma", "cha"],
      ] as const) {
        if (cleanText.toLowerCase().includes(k)) {
          saveAb = ab;
          break;
        }
      }
      activities[actId] = {
        ...baseActCommon,
        type: "save",
        save: {
          ability: [saveAb],
          dc: {
            calculation: dcMatch[1] ? "" : "spellcasting",
            formula: dcMatch[1] ?? "",
          },
        },
        damage: {
          onSave: /减半|half/i.test(cleanText) ? "half" : "none",
          parts: damageParts,
        },
      };
    } else if (damageParts.length > 0) {
      activities[actId] = {
        ...baseActCommon,
        type: "damage",
        damage: {
          critical: { allow: false },
          parts: damageParts,
        },
      };
    } else {
      activities[actId] = {
        ...baseActCommon,
        type: "utility",
        roll: {
          prompt: false,
          visible: false,
          name: "",
          formula: "",
        },
      };
    }
  }

  const subtype =
    feat.baseIdentifier === "channel-divinity" || feat.consumes?.targetIdentifier === "channel-divinity"
      ? "channelDivinity"
      : feat.baseIdentifier === "fighting-style"
        ? "fightingStyle"
        : "";

  const requirements = feat.isSubclass && feat.subclassName
    ? `${context.className} ${feat.level} (${feat.subclassName})`
    : `${context.className} ${feat.level}`;

  return {
    _id: itemId,
    name: feat.name,
    type: "feat",
    img: feat.isSubclass ? "icons/svg/book.svg" : "icons/svg/aura.svg",
    system: {
      identifier: feat.identifier,
      description: {
        value: feat.htmlDescription,
        chat: "",
      },
      source: {
        book: feat.source,
        page: feat.page != null ? String(feat.page) : "",
        custom: "",
        license: "",
        rules: context.ruleset,
        revision: 1,
      },
      type: {
        value: "class",
        subtype,
      },
      requirements,
      prerequisites: {
        level: feat.level,
        repeatable: false,
      },
      properties: [],
      uses,
      activities,
    },
    effects: [],
    ownership: { default: 2 },
    flags: {
      [context.moduleId]: {
        source: "5etools",
        ruleset: context.ruleset,
        enName: feat.enName,
        ...(feat.zhName ? { zhName: feat.zhName } : {}),
        level: feat.level,
        classIdentifier: context.classIdentifier,
        ...(feat.subclassIdentifier ? { subclassIdentifier: feat.subclassIdentifier } : {}),
      },
    },
  };
}

export function compile5eClassBundleToPackDocs(
  bundle: Fetched5eClassBundle,
  options: Compile5eClassBundleOptions,
): CompiledClassBundleResult {
  if (!bundle || typeof bundle !== "object" || !bundle.rawClass) {
    throw new Error("compile5eClassBundleToPackDocs requires a valid `bundle` from `fetch5eClassBundle`.");
  }
  if (!options?.moduleId) {
    throw new Error("compile5eClassBundleToPackDocs requires `options.moduleId`.");
  }

  const moduleId = options.moduleId.trim();
  const ruleset: Ruleset = bundle.ruleset ?? "2024";
  const classIdentifier = bundle.classIdentifier;
  const maxLevel = Math.max(1, Math.min(20, bundle.maxLevel ?? 20));
  const rawClass = bundle.rawClass as Record<string, any>;
  const canonicalMeta = lookupCanonicalClass(classIdentifier);

  // 1. Compile Spells Pack (+ merge spellOverrides)
  const spellItems: Record<string, unknown>[] = [];
  const spellIdByIdentifier = new Map<string, string>();
  const overriddenSpells: string[] = [];

  for (const spBundle of bundle.spells ?? []) {
    let spItem = compile5eSpellToItem(spBundle, {
      moduleId,
      spellClasses: spBundle.spellClasses,
      ruleset,
    });
    const override = options.spellOverrides?.[spBundle.identifier];
    if (override && typeof override === "object") {
      spItem = mergeCompiledItemOverride(spItem, override, {
        moduleId,
        packName: "spells",
        ruleset,
      });
      overriddenSpells.push(spBundle.identifier);
    }
    spellItems.push(spItem);
    spellIdByIdentifier.set(spBundle.identifier, String(spItem._id));
  }

  // 2. Determine which class features become ItemGrants vs ASI / 2024 Epic Boon vs Subclass header
  const epicBoonTitlesByLevel =
    ruleset === "2024" ? collect2024EpicBoonTitlesByLevel(bundle, rawClass, maxLevel) : new Map<number, string>();

  const grantableClassFeatures = (bundle.classFeatures ?? []).filter(
    (f) =>
      !f.isAsi &&
      !f.gainSubclassFeature &&
      !(ruleset === "2024" && isEpicBoonFeature(f)) &&
      f.level >= 1 &&
      f.level <= maxLevel,
  );

  // Pre-compute deterministic _id map for parent-feature consumption links (e.g. Channel Divinity -> Preserve Life)
  const featureIdByBaseSlug = new Map<string, string>();
  const featureIdByExactSlug = new Map<string, string>();

  for (const feat of grantableClassFeatures) {
    const fId = deterministicId(
      `${moduleId}:feat:${classIdentifier}:base:${feat.identifier}:${ruleset}`,
    );
    featureIdByExactSlug.set(feat.identifier, fId);
    if (!featureIdByBaseSlug.has(feat.baseIdentifier)) {
      featureIdByBaseSlug.set(feat.baseIdentifier, fId);
    }
  }
  for (const sub of bundle.subclasses ?? []) {
    for (const feat of sub.features) {
      if (feat.level < 1 || feat.level > maxLevel) continue;
      const fId = deterministicId(
        `${moduleId}:feat:${classIdentifier}:${sub.identifier}:${feat.identifier}:${ruleset}`,
      );
      featureIdByExactSlug.set(feat.identifier, fId);
      if (!featureIdByBaseSlug.has(feat.baseIdentifier)) {
        featureIdByBaseSlug.set(feat.baseIdentifier, fId);
      }
    }
  }

  // 3. Compile Class & Subclass Feature Items (+ merge featureOverrides)
  const classFeatureItems: Record<string, unknown>[] = [];
  const overriddenFeatures: string[] = [];

  const compileAndMergeFeature = (feat: ResolvedFeatureSummary): Record<string, unknown> => {
    let item = buildBaselineFeatureItem(feat, {
      moduleId,
      classIdentifier,
      className: bundle.name,
      ruleset,
      featureIdByBaseSlug,
    });
    const override =
      options.featureOverrides?.[feat.identifier] ??
      (feat.identifier === feat.baseIdentifier ? undefined : undefined);
    if (override && typeof override === "object") {
      item = mergeCompiledItemOverride(item, override, {
        moduleId,
        packName: "classfeatures",
        ruleset,
      });
      overriddenFeatures.push(feat.identifier);
    }
    classFeatureItems.push(item);
    return item;
  };

  for (const feat of grantableClassFeatures) {
    compileAndMergeFeature(feat);
  }
  for (const sub of bundle.subclasses ?? []) {
    for (const feat of sub.features) {
      if (feat.level < 1 || feat.level > maxLevel) continue;
      compileAndMergeFeature(feat);
    }
  }

  // 4. Build Class Advancements (Lv 1..maxLevel)
  const classSeedPrefix = `${moduleId}:class:${classIdentifier}:${ruleset}`;
  const classAdvancements: Record<string, unknown>[] = [];

  // 4.1 HitPoints
  classAdvancements.push({
    _id: deterministicId(`${classSeedPrefix}:adv:hp`),
    type: "HitPoints",
    configuration: {},
    value: {},
  });

  // 4.2 Primary Traits (level: 1, classRestriction: "primary")
  const saveGrants = (Array.isArray(rawClass.proficiency) ? rawClass.proficiency : [])
    .map((s: unknown) => mapAbilityKey(String(s)))
    .filter((k: string | null): k is "str" | "dex" | "con" | "int" | "wis" | "cha" => Boolean(k))
    .map((k: string) => `saves:${k}`);

  if (saveGrants.length > 0) {
    classAdvancements.push({
      _id: deterministicId(`${classSeedPrefix}:adv:trait:saves`),
      type: "Trait",
      title: "豁免熟练",
      level: 1,
      classRestriction: "primary",
      configuration: {
        mode: "default",
        allowReplacements: false,
        grants: saveGrants,
        choices: [],
      },
      value: {},
    });
  }

  const primaryProfs = extractProficiencyGrantsAndChoices(rawClass.startingProficiencies);
  const equipmentGrants = [
    ...primaryProfs.armorGrants,
    ...primaryProfs.weaponGrants,
    ...primaryProfs.toolGrants,
  ];
  if (equipmentGrants.length > 0 || primaryProfs.toolChoices.length > 0) {
    classAdvancements.push({
      _id: deterministicId(`${classSeedPrefix}:adv:trait:proficiencies`),
      type: "Trait",
      title: "护甲、武器与工具熟练",
      level: 1,
      classRestriction: "primary",
      configuration: {
        mode: "default",
        allowReplacements: false,
        grants: equipmentGrants,
        choices: primaryProfs.toolChoices,
      },
      value: {},
    });
  }

  if (primaryProfs.skillGrants.length > 0 || primaryProfs.skillChoices.length > 0) {
    classAdvancements.push({
      _id: deterministicId(`${classSeedPrefix}:adv:trait:skills`),
      type: "Trait",
      title: "技能熟练",
      level: 1,
      classRestriction: "primary",
      configuration: {
        mode: "default",
        allowReplacements: false,
        grants: primaryProfs.skillGrants,
        choices: primaryProfs.skillChoices,
      },
      value: {},
    });
  }

  // 4.3 Multiclass Trait (level: 1, classRestriction: "secondary")
  const multiProfs = extractProficiencyGrantsAndChoices(rawClass.multiclassing?.proficienciesGained);
  const multiGrants = [
    ...multiProfs.armorGrants,
    ...multiProfs.weaponGrants,
    ...multiProfs.toolGrants,
    ...multiProfs.skillGrants,
  ];
  const multiChoices = [...multiProfs.toolChoices, ...multiProfs.skillChoices];
  if (multiGrants.length > 0 || multiChoices.length > 0) {
    classAdvancements.push({
      _id: deterministicId(`${classSeedPrefix}:adv:trait:multiclass`),
      type: "Trait",
      title: "兼职熟练",
      level: 1,
      classRestriction: "secondary",
      configuration: {
        mode: "default",
        allowReplacements: false,
        grants: multiGrants,
        choices: multiChoices,
      },
      value: {},
    });
  }

  // 4.35 2024 Weapon Mastery Trait Advancements (mode: "mastery", Lv 1 + incremental scaling)
  if (ruleset === "2024") {
    const lv1WeaponMasteryFeat = (bundle.classFeatures ?? []).find(
      (f) => !f.isSubclass && f.level === 1 && isWeaponMasteryFeature(f),
    );
    const masteryTable = extractWeaponMasteryTableProgression(rawClass.classTableGroups, maxLevel);

    if (lv1WeaponMasteryFeat || masteryTable) {
      const wmTitle =
        lv1WeaponMasteryFeat?.name ||
        masteryTable?.label ||
        (Boolean(bundle.zhName) || hasCjk(String(bundle.name ?? "")) ? "武器精通" : "Weapon Mastery");

      const incrementalMasteryByLevel: Array<{ level: number; count: number }> = [];
      if (masteryTable && masteryTable.totalsByLevel.size > 0) {
        let prevTotal = 0;
        for (const [lvl, total] of [...masteryTable.totalsByLevel.entries()].sort((a, b) => a[0] - b[0])) {
          if (lvl < 1 || lvl > maxLevel) continue;
          if (total > prevTotal) {
            incrementalMasteryByLevel.push({ level: lvl, count: total - prevTotal });
            prevTotal = total;
          }
        }
      } else if (maxLevel >= 1) {
        const masteryCount = inferDefaultWeaponMasteryCount(classIdentifier, lv1WeaponMasteryFeat);
        incrementalMasteryByLevel.push({ level: 1, count: masteryCount });
      }

      for (const { level: wmLvl, count: wmCount } of incrementalMasteryByLevel) {
        classAdvancements.push({
          _id: deterministicId(`${classSeedPrefix}:adv:trait:weapon-mastery:lv${wmLvl}`),
          type: "Trait",
          title: wmTitle,
          level: wmLvl,
          configuration: {
            mode: "mastery",
            allowReplacements: true,
            grants: [],
            choices: [
              {
                count: wmCount,
                pool: ["weapon:sim:*", "weapon:mar:*"],
              },
            ],
          },
          value: {},
        });
      }
    }
  }

  // 4.4 Subclass Advancement at exact unlock level
  if (bundle.subclassUnlockLevel !== null && bundle.subclassUnlockLevel <= maxLevel) {
    const subHeader = (bundle.classFeatures ?? []).find(
      (f) => f.gainSubclassFeature && f.level === bundle.subclassUnlockLevel,
    );
    classAdvancements.push({
      _id: deterministicId(`${classSeedPrefix}:adv:subclass`),
      type: "Subclass",
      title: bundle.subclassHeaderTitle ?? subHeader?.name ?? "子职业",
      level: bundle.subclassUnlockLevel,
      configuration: {},
      value: {},
    });
  }

  // 4.5 ItemGrant (configuration.optional: false) grouped by level 1..maxLevel
  const classFeaturesByLevel = new Map<number, ResolvedFeatureSummary[]>();
  for (const feat of grantableClassFeatures) {
    const list = classFeaturesByLevel.get(feat.level) ?? [];
    list.push(feat);
    classFeaturesByLevel.set(feat.level, list);
  }
  for (const [lvl, feats] of [...classFeaturesByLevel.entries()].sort((a, b) => a[0] - b[0])) {
    const items = feats.map((f) => ({
      uuid: `Compendium.${moduleId}.classfeatures.Item.${featureIdByExactSlug.get(f.identifier)!}`,
      optional: false,
    }));
    classAdvancements.push({
      _id: deterministicId(`${classSeedPrefix}:adv:grant:lv${lvl}`),
      type: "ItemGrant",
      title: "职业特性",
      level: lvl,
      configuration: {
        items,
        optional: false,
        spell: null,
      },
      value: {},
    });
  }

  // 4.6 AbilityScoreImprovement at exact ASI levels (+ 2024 Level 19 Epic Boon ASI/Feat slot)
  const emittedAsiLevels = new Set<number>();
  for (const asiLvl of bundle.asiLevels) {
    if (asiLvl > maxLevel || emittedAsiLevels.has(asiLvl)) continue;
    emittedAsiLevels.add(asiLvl);
    classAdvancements.push({
      _id: deterministicId(`${classSeedPrefix}:adv:asi:lv${asiLvl}`),
      type: "AbilityScoreImprovement",
      title: "属性值提升",
      level: asiLvl,
      configuration: {
        points: 2,
        fixed: { str: 0, dex: 0, con: 0, int: 0, wis: 0, cha: 0 },
        cap: 2,
        locked: [],
      },
      value: {},
    });
  }
  for (const [ebLvl, ebTitle] of [...epicBoonTitlesByLevel.entries()].sort((a, b) => a[0] - b[0])) {
    if (ebLvl < 1 || ebLvl > maxLevel || emittedAsiLevels.has(ebLvl)) continue;
    emittedAsiLevels.add(ebLvl);
    classAdvancements.push({
      _id: deterministicId(`${classSeedPrefix}:adv:asi:lv${ebLvl}`),
      type: "AbilityScoreImprovement",
      title: ebTitle,
      level: ebLvl,
      configuration: {
        points: 2,
        fixed: { str: 0, dex: 0, con: 0, int: 0, wis: 0, cha: 0 },
        cap: 2,
        locked: [],
      },
      value: {},
    });
  }

  // 4.7 ScaleValue Advancements
  const reservedScaleIds = new Set<string>();

  if (Array.isArray(rawClass.cantripProgression) && rawClass.cantripProgression.length > 0) {
    const cantripAdv = buildNumericScaleAdvancement(
      classSeedPrefix,
      "cantrips-known",
      "已知戏法",
      rawClass.cantripProgression.map(Number),
      maxLevel,
    );
    if (cantripAdv) {
      classAdvancements.push(cantripAdv);
      reservedScaleIds.add("cantrips-known");
    }
  }

  if (Array.isArray(rawClass.preparedSpellsProgression) && rawClass.preparedSpellsProgression.length > 0) {
    const prepAdv = buildNumericScaleAdvancement(
      classSeedPrefix,
      "max-prepared",
      "准备法术",
      rawClass.preparedSpellsProgression.map(Number),
      maxLevel,
    );
    if (prepAdv) {
      classAdvancements.push(prepAdv);
      reservedScaleIds.add("max-prepared");
    }
  } else if (Array.isArray(rawClass.spellsKnownProgression) && rawClass.spellsKnownProgression.length > 0) {
    const knownAdv = buildNumericScaleAdvancement(
      classSeedPrefix,
      "spells-known",
      "已知法术",
      rawClass.spellsKnownProgression.map(Number),
      maxLevel,
    );
    if (knownAdv) {
      classAdvancements.push(knownAdv);
      reservedScaleIds.add("spells-known");
    }
  }

  const tableScaleAdvs = buildClassTableScaleAdvancements(
    classSeedPrefix,
    rawClass.classTableGroups,
    maxLevel,
    reservedScaleIds,
  );
  classAdvancements.push(...tableScaleAdvs);

  // 5. Build Class Item
  const hdFaces = Number(rawClass.hd?.faces ?? 8);
  const hitDiceStr = `d${Number.isFinite(hdFaces) && hdFaces > 0 ? hdFaces : 8}`;
  const classProgression = mapCasterProgression(rawClass.casterProgression);
  const spellAbility = mapAbilityKey(String(rawClass.spellcastingAbility ?? "")) ?? "";
  const prepFormula = buildPreparationFormula(rawClass, classIdentifier, ruleset, classProgression);

  const classId = deterministicId(classSeedPrefix);
  const classSummaryHtml = `<p><strong>${bundle.name} (${bundle.enName})</strong> — ${bundle.source} (${ruleset})</p>`;

  const classItem: Record<string, unknown> = {
    _id: classId,
    name: bundle.name,
    type: "class",
    img: canonicalMeta?.icon ?? "icons/svg/combat.svg",
    system: {
      identifier: classIdentifier,
      description: {
        value: classSummaryHtml,
        chat: "",
      },
      source: {
        book: bundle.source,
        page: rawClass.page != null ? String(rawClass.page) : "",
        custom: "",
        license: "",
        rules: ruleset,
        revision: 1,
      },
      levels: 1,
      hitDice: hitDiceStr,
      hd: {
        denomination: hitDiceStr,
        spent: 0,
        additional: "",
      },
      hitDiceUsed: 0,
      primaryAbility: extractPrimaryAbility(rawClass, classIdentifier),
      wealth: extractWealthFormula(rawClass, ruleset),
      spellcasting: {
        progression: classProgression,
        ability: spellAbility,
        preparation: {
          formula: prepFormula,
        },
      },
      startingEquipment: [],
      advancement: classAdvancements,
    },
    effects: [],
    ownership: { default: 2 },
    flags: {
      [moduleId]: {
        source: "5etools",
        ruleset,
        enName: bundle.enName,
        ...(bundle.zhName ? { zhName: bundle.zhName } : {}),
      },
    },
  };

  // 6. Build Subclass Items
  const subclassItems: Record<string, unknown>[] = (bundle.subclasses ?? []).map((sub: ResolvedSubclassBundle) => {
    const subSeedPrefix = `${moduleId}:subclass:${classIdentifier}:${sub.identifier}:${ruleset}`;
    const subId = deterministicId(subSeedPrefix);
    const subAdvancements: Record<string, unknown>[] = [];

    // 6.1 Subclass Feature ItemGrants grouped by level
    const subFeatsByLevel = new Map<number, ResolvedFeatureSummary[]>();
    for (const feat of sub.features) {
      if (feat.level < 1 || feat.level > maxLevel) continue;
      const list = subFeatsByLevel.get(feat.level) ?? [];
      list.push(feat);
      subFeatsByLevel.set(feat.level, list);
    }

    for (const [lvl, feats] of [...subFeatsByLevel.entries()].sort((a, b) => a[0] - b[0])) {
      const items = feats.map((f) => ({
        uuid: `Compendium.${moduleId}.classfeatures.Item.${featureIdByExactSlug.get(f.identifier)!}`,
        optional: false,
      }));
      subAdvancements.push({
        _id: deterministicId(`${subSeedPrefix}:adv:grant:lv${lvl}`),
        type: "ItemGrant",
        title: `${sub.name}特性`,
        level: lvl,
        configuration: {
          items,
          optional: false,
          spell: null,
        },
        value: {},
      });
    }

    // 6.2 Subclass additionalSpells always-prepared ItemGrants
    for (const group of sub.additionalSpellGroups) {
      if (group.level < 1 || group.level > maxLevel) continue;
      const items = group.spellIdentifiers
        .map((spSlug) => spellIdByIdentifier.get(spSlug))
        .filter((id): id is string => Boolean(id))
        .map((spDocId) => ({
          uuid: `Compendium.${moduleId}.spells.Item.${spDocId}`,
          optional: false,
        }));
      if (items.length === 0) continue;

      subAdvancements.push({
        _id: deterministicId(`${subSeedPrefix}:adv:spells:lv${group.level}`),
        type: "ItemGrant",
        title: `${sub.name}法术`,
        level: group.level,
        configuration: {
          items,
          optional: false,
          spell: {
            ability: [""],
            preparation: "always",
            uses: {
              max: "",
              per: "",
              requireSlot: false,
            },
          },
        },
        value: {},
      });
    }

    // 6.3 Subclass third-caster ScaleValues (e.g. Eldritch Knight / Arcane Trickster)
    const subProg = mapCasterProgression(sub.casterProgression);
    if (subProg !== "none") {
      if (Array.isArray(sub.rawSubclass?.cantripProgression)) {
        const cAdv = buildNumericScaleAdvancement(
          subSeedPrefix,
          "cantrips-known",
          "已知戏法",
          sub.rawSubclass.cantripProgression.map(Number),
          maxLevel,
        );
        if (cAdv) subAdvancements.push(cAdv);
      }
      if (Array.isArray(sub.rawSubclass?.spellsKnownProgression)) {
        const sAdv = buildNumericScaleAdvancement(
          subSeedPrefix,
          "spells-known",
          "已知法术",
          sub.rawSubclass.spellsKnownProgression.map(Number),
          maxLevel,
        );
        if (sAdv) subAdvancements.push(sAdv);
      }
    }

    const introHtml = sub.features[0]?.htmlDescription || `<p><strong>${sub.name} (${sub.enName})</strong></p>`;
    const subSpellAbility = mapAbilityKey(String(sub.spellcastingAbility ?? "")) ?? (subProg === "third" ? "int" : "");

    return {
      _id: subId,
      name: sub.name,
      type: "subclass",
      img: "icons/svg/book.svg",
      system: {
        identifier: sub.identifier,
        classIdentifier,
        description: {
          value: introHtml,
          chat: "",
        },
        source: {
          book: sub.source,
          page: sub.rawSubclass?.page != null ? String(sub.rawSubclass.page) : "",
          custom: "",
          license: "",
          rules: ruleset,
          revision: 1,
        },
        spellcasting: {
          progression: subProg,
          ability: subSpellAbility,
          preparation: {
            formula: "",
          },
        },
        advancement: subAdvancements,
      },
      effects: [],
      ownership: { default: 2 },
      flags: {
        [moduleId]: {
          source: "5etools",
          ruleset,
          enName: sub.enName,
          ...(sub.zhName ? { zhName: sub.zhName } : {}),
        },
      },
    };
  });

  const classesPack = [classItem];

  return {
    moduleId,
    ruleset,
    packs: {
      classes: classesPack,
      subclasses: subclassItems,
      classfeatures: classFeatureItems,
      spells: spellItems,
      feats: [],
    },
    summary: {
      moduleId,
      ruleset,
      classIdentifier,
      className: bundle.name,
      maxLevel,
      subclassIdentifiers: (bundle.subclasses ?? []).map((s) => s.identifier),
      asiLevels: [...emittedAsiLevels].sort((a, b) => a - b),
      subclassUnlockLevel:
        bundle.subclassUnlockLevel !== null && bundle.subclassUnlockLevel <= maxLevel
          ? bundle.subclassUnlockLevel
          : null,
      counts: {
        classes: classesPack.length,
        subclasses: subclassItems.length,
        classfeatures: classFeatureItems.length,
        spells: spellItems.length,
        feats: 0,
      },
      overriddenFeatures,
      overriddenSpells,
    },
  };
}
