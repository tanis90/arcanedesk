import { deterministicId, FOUNDRY_ID_RE, toSlugIdentifier } from "./ids.js";
import {
  inferRulesetFromRecord,
  mapAbilityKey,
  mapSpellSchool,
  resolveClassIdentifier,
} from "./mappings.js";
import {
  buildScalingSpec,
  extractRawEntriesText,
  findDamageTypeNear,
  hasCjk,
  parseDiceExpression,
  parseScaleIncrementTag,
  renderEntriesToHtml,
  stripTags,
  type FoundryDamagePart,
} from "./tags.js";
import type { Compile5eSpellOptions, Fetched5eSpell, Ruleset } from "./types.js";

const SCHOOL_ICONS: Readonly<Record<string, string>> = {
  abj: "icons/svg/shield.svg",
  con: "icons/svg/portal.svg",
  div: "icons/svg/eye.svg",
  enc: "icons/svg/daze.svg",
  evo: "icons/svg/fire.svg",
  ill: "icons/svg/mystery-man.svg",
  nec: "icons/svg/skull.svg",
  trs: "icons/svg/regen.svg",
};

export function createNonBlockingMidiProperties(identifier = "primary"): Record<string, unknown> {
  return {
    identifier,
    ignoreTraits: [],
    triggeredActivityId: "none",
    triggeredActivityConditionText: "",
    triggeredActivityTargets: "targets",
    triggeredActivityRollAs: "self",
    forceDialog: false,
    confirmTargets: "never",
    autoTargetType: "any",
    autoTargetAction: "default",
    automationOnly: false,
    otherActivityCompatible: true,
    displayActivityName: false,
    rollMode: "default",
    chooseEffects: false,
    toggleEffect: false,
    ignoreFullCover: false,
  };
}

function mapDurationUnit(rawUnit: string | undefined): string {
  const u = String(rawUnit ?? "").trim().toLowerCase();
  if (u === "round" || u === "rounds") return "round";
  if (u === "minute" || u === "minutes") return "minute";
  if (u === "hour" || u === "hours") return "hour";
  if (u === "day" || u === "days") return "day";
  if (u === "month" || u === "months") return "month";
  if (u === "year" || u === "years") return "year";
  if (u === "turn" || u === "turns") return "turn";
  return "inst";
}

function mapSpellActivation(timeArr: unknown): { type: string; value: number | null; condition: string; override: boolean } {
  const first = Array.isArray(timeArr) && timeArr[0] && typeof timeArr[0] === "object"
    ? (timeArr[0] as Record<string, unknown>)
    : null;
  if (!first) {
    return { type: "action", value: 1, condition: "", override: false };
  }
  const rawUnit = String(first.unit ?? "action").trim().toLowerCase();
  const unit =
    rawUnit === "action"
      ? "action"
      : rawUnit === "bonus"
        ? "bonus"
        : rawUnit === "reaction"
          ? "reaction"
          : rawUnit === "minute"
            ? "minute"
            : rawUnit === "hour"
              ? "hour"
              : "special";
  const num = typeof first.number === "number" ? first.number : 1;
  const condition = typeof first.condition === "string" ? stripTags(first.condition).trim() : "";
  return { type: unit, value: num, condition, override: false };
}

function mapSpellRangeAndTemplate(
  rawRange: unknown,
  rawProse: string,
): {
  range: { value: string; units: string; special: string; override: boolean };
  template: { count: string; contiguous: boolean; type: string; size: string; width: string; height: string; units: string };
} {
  const emptyTemplate = {
    count: "",
    contiguous: false,
    type: "",
    size: "",
    width: "",
    height: "",
    units: "ft",
  };

  if (!rawRange || typeof rawRange !== "object") {
    return {
      range: { value: "", units: "self", special: "", override: false },
      template: emptyTemplate,
    };
  }

  const rObj = rawRange as Record<string, unknown>;
  const rType = String(rObj.type ?? "point").toLowerCase();
  const dist = (rObj.distance && typeof rObj.distance === "object" ? rObj.distance : {}) as Record<string, unknown>;
  const distType = String(dist.type ?? "self").toLowerCase();
  const amount = typeof dist.amount === "number" ? String(dist.amount) : "";

  let rangeUnits = "self";
  let rangeValue = "";

  if (rType === "point") {
    if (distType === "feet") {
      rangeUnits = "ft";
      rangeValue = amount;
    } else if (distType === "miles") {
      rangeUnits = "mi";
      rangeValue = amount;
    } else if (distType === "touch") {
      rangeUnits = "touch";
    } else if (distType === "self") {
      rangeUnits = "self";
    } else {
      rangeUnits = "spec";
    }
  } else if (rType === "special") {
    rangeUnits = "spec";
  } else {
    // Self-originating AoE: cone, line, sphere, hemisphere, radius, cube
    rangeUnits = "self";
    const tplType =
      rType === "hemisphere" ? "sphere" : ["cone", "line", "sphere", "radius", "cube", "cylinder"].includes(rType) ? rType : "";
    if (tplType && amount) {
      return {
        range: { value: "", units: "self", special: "", override: false },
        template: {
          ...emptyTemplate,
          type: tplType,
          size: amount,
          units: distType === "miles" ? "mi" : "ft",
        },
      };
    }
  }

  // Check prose for point-targeted AoE templates (e.g., Fireball 20-foot-radius sphere / 半径 20 尺球状)
  const cleanProse = stripTags(rawProse);
  const zhSphere = cleanProse.match(/半径\s*(\d+)\s*尺.*?(?:球状|球形|圆柱)/) ?? cleanProse.match(/(\d+)\s*尺\s*(?:球状|球形)/);
  const enSphere = cleanProse.match(/(\d+)-foot(?:-radius)?\s+sphere/i);
  if (zhSphere?.[1] || enSphere?.[1]) {
    return {
      range: { value: rangeValue, units: rangeUnits, special: "", override: false },
      template: { ...emptyTemplate, type: "sphere", size: (zhSphere?.[1] ?? enSphere?.[1])! },
    };
  }
  const zhCube = cleanProse.match(/(?:边长|边长不大于)?\s*(\d+)\s*尺\s*立方/);
  const enCube = cleanProse.match(/(\d+)-foot\s+cube/i);
  if (zhCube?.[1] || enCube?.[1]) {
    return {
      range: { value: rangeValue, units: rangeUnits, special: "", override: false },
      template: { ...emptyTemplate, type: "cube", size: (zhCube?.[1] ?? enCube?.[1])! },
    };
  }
  const zhCone = cleanProse.match(/(\d+)\s*尺\s*锥(?:状|形)/);
  const enCone = cleanProse.match(/(\d+)-foot\s+cone/i);
  if (zhCone?.[1] || enCone?.[1]) {
    return {
      range: { value: rangeValue, units: rangeUnits, special: "", override: false },
      template: { ...emptyTemplate, type: "cone", size: (zhCone?.[1] ?? enCone?.[1])! },
    };
  }

  return {
    range: { value: rangeValue, units: rangeUnits, special: "", override: false },
    template: emptyTemplate,
  };
}

function mapSpellDuration(rawDuration: unknown): {
  duration: { value: string; units: string; special: string; override: boolean };
  isConcentration: boolean;
} {
  const first = Array.isArray(rawDuration) && rawDuration[0] && typeof rawDuration[0] === "object"
    ? (rawDuration[0] as Record<string, unknown>)
    : null;
  if (!first) {
    return {
      duration: { value: "", units: "inst", special: "", override: false },
      isConcentration: false,
    };
  }

  const isConcentration = Boolean(first.concentration);
  const dType = String(first.type ?? "instant").toLowerCase();
  if (dType === "instant") {
    return {
      duration: { value: "", units: "inst", special: "", override: false },
      isConcentration,
    };
  }
  if (dType === "timed") {
    const inner = (first.duration && typeof first.duration === "object" ? first.duration : {}) as Record<string, unknown>;
    const amount = typeof inner.amount === "number" ? String(inner.amount) : "1";
    const units = mapDurationUnit(typeof inner.type === "string" ? inner.type : "minute");
    return {
      duration: { value: amount, units, special: "", override: false },
      isConcentration,
    };
  }
  if (dType === "permanent") {
    const ends = Array.isArray(first.ends) ? first.ends.map(String) : [];
    const units = ends.includes("dispel") ? (ends.includes("trigger") ? "dstr" : "disp") : "perm";
    return {
      duration: { value: "", units, special: "", override: false },
      isConcentration,
    };
  }
  return {
    duration: { value: "", units: "spec", special: "", override: false },
    isConcentration,
  };
}

function parseSpellDamageParts(
  rawSpell: Record<string, any>,
  rawEntriesText: string,
  higherRawText: string,
): FoundryDamagePart[] {
  const level = Number(rawSpell.level ?? 0);
  const fallbackTypes = Array.isArray(rawSpell.damageInflict) ? rawSpell.damageInflict.map(String) : [];
  const scaleTag = parseScaleIncrementTag(higherRawText);
  const isCantripScaling =
    level === 0 &&
    (Boolean(rawSpell.scalingLevelDice) ||
      (Array.isArray(rawSpell.miscTags) && rawSpell.miscTags.includes("SCL") && /damage|伤害/i.test(higherRawText)));

  // 1. If cantrip has explicit scalingLevelDice.scaling["1"], use that as canonical primary part
  if (level === 0 && rawSpell.scalingLevelDice && !Array.isArray(rawSpell.scalingLevelDice)) {
    const sld = rawSpell.scalingLevelDice as Record<string, any>;
    const lv1Expr = sld.scaling?.["1"];
    if (typeof lv1Expr === "string") {
      const parsed = parseDiceExpression(lv1Expr);
      const types = findDamageTypeNear(String(sld.label ?? ""), 0, fallbackTypes);
      return [
        {
          number: parsed.number,
          denomination: parsed.denomination,
          bonus: parsed.bonus,
          types,
          custom: { enabled: false, formula: "" },
          scaling: buildScalingSpec(parsed.denomination, null, true),
        },
      ];
    }
  }

  // 2. Scan {@damage ...} tags in main entries (NOT entriesHigherLevel, which repeats cantrip tier dice)
  const parts: FoundryDamagePart[] = [];
  const regex = /\{@damage\s+([^}]+)\}/gi;
  let match: RegExpExecArray | null;
  while ((match = regex.exec(rawEntriesText)) !== null) {
    const expr = match[1]?.trim() ?? "";
    if (!expr) continue;
    const parsed = parseDiceExpression(expr);
    const types = findDamageTypeNear(rawEntriesText, match.index + match[0].length, fallbackTypes);
    parts.push({
      number: parsed.number,
      denomination: parsed.denomination,
      bonus: parsed.bonus,
      types,
      custom: { enabled: false, formula: "" },
      scaling: parts.length === 0 ? buildScalingSpec(parsed.denomination, scaleTag, isCantripScaling) : { mode: "", number: null, formula: "" },
    });
  }

  return parts;
}

function parseSpellHealingPart(
  rawEntriesText: string,
  higherRawText: string,
): FoundryDamagePart | null {
  const diceMatch = rawEntriesText.match(/\{@dice\s+([^}]+)\}/i);
  if (!diceMatch?.[1]) return null;
  const parsed = parseDiceExpression(diceMatch[1]);
  const cleanProse = stripTags(rawEntriesText);
  const addsSpellMod =
    /施法属性调整值|spellcasting\s+ability\s+modifier/i.test(cleanProse);
  const bonus = parsed.bonus
    ? addsSpellMod
      ? `${parsed.bonus} + @mod`
      : parsed.bonus
    : addsSpellMod
      ? "@mod"
      : "";
  const scaleTag = parseScaleIncrementTag(higherRawText);
  return {
    number: parsed.number,
    denomination: parsed.denomination,
    bonus,
    types: ["healing"],
    custom: { enabled: false, formula: "" },
    scaling: buildScalingSpec(parsed.denomination, scaleTag, false),
  };
}

export function compile5eSpellToItem(
  spellBundleOrRaw: any,
  options: Compile5eSpellOptions,
): Record<string, unknown> {
  if (!options?.moduleId) {
    throw new Error("compile5eSpellToItem requires `options.moduleId`.");
  }
  const isFetchedBundle = Boolean(
    spellBundleOrRaw &&
      typeof spellBundleOrRaw === "object" &&
      spellBundleOrRaw.rawSpell &&
      typeof spellBundleOrRaw.rawSpell === "object",
  );
  const rawSpell: Record<string, any> = isFetchedBundle
    ? (spellBundleOrRaw as Fetched5eSpell).rawSpell
    : (spellBundleOrRaw as Record<string, any>);

  if (!rawSpell || typeof rawSpell !== "object") {
    throw new Error("compile5eSpellToItem received an invalid spell object.");
  }

  const enName = String(
    (isFetchedBundle ? spellBundleOrRaw.enName : undefined) ?? rawSpell.ENG_name ?? rawSpell.name ?? "Spell",
  ).trim();
  const displayName = String(rawSpell.name ?? enName).trim();
  const zhName = hasCjk(displayName) ? displayName : isFetchedBundle ? spellBundleOrRaw.zhName : undefined;
  const identifier = String(
    (isFetchedBundle ? spellBundleOrRaw.identifier : undefined) ?? toSlugIdentifier(enName || displayName),
  ).trim();
  const ruleset: Ruleset =
    options.ruleset ??
    (isFetchedBundle ? spellBundleOrRaw.ruleset : undefined) ??
    inferRulesetFromRecord(rawSpell);
  const sourceBook = String(
    (isFetchedBundle ? spellBundleOrRaw.source : undefined) ?? rawSpell.source ?? (ruleset === "2024" ? "XPHB" : "PHB"),
  ).trim();

  const rawClassesInput: string[] =
    options.spellClasses ??
    (isFetchedBundle && Array.isArray(spellBundleOrRaw.spellClasses) ? spellBundleOrRaw.spellClasses : []);
  const spellClasses = [...new Set(rawClassesInput.map((c) => resolveClassIdentifier(String(c))).filter(Boolean))].sort();

  const itemId = deterministicId(options.idSeed ?? `${options.moduleId}:spell:${identifier}:${ruleset}`);
  const level = Math.max(0, Math.min(9, Number(rawSpell.level ?? 0)));
  const school = mapSpellSchool(rawSpell.school);

  const rawEntriesText = extractRawEntriesText(rawSpell.entries);
  const higherRawText = extractRawEntriesText(rawSpell.entriesHigherLevel);

  let htmlDesc = renderEntriesToHtml(rawSpell.entries);
  if (Array.isArray(rawSpell.entriesHigherLevel) && rawSpell.entriesHigherLevel.length > 0) {
    const higherFlattened = rawSpell.entriesHigherLevel
      .map((entry: any) => {
        if (entry && typeof entry === "object" && Array.isArray(entry.entries)) {
          return entry.entries.map((e: unknown) => stripTags(String(e))).join(" ");
        }
        return stripTags(String(entry));
      })
      .filter(Boolean)
      .join(" ")
      .trim();
    if (higherFlattened) {
      htmlDesc += `<p><strong>升环施法 / At Higher Levels.</strong> ${higherFlattened
        .replace(/&/g, "&amp;")
        .replace(/</g, "&lt;")
        .replace(/>/g, "&gt;")}</p>`;
    }
  }

  const components = (rawSpell.components && typeof rawSpell.components === "object" ? rawSpell.components : {}) as Record<
    string,
    unknown
  >;
  const { duration, isConcentration } = mapSpellDuration(rawSpell.duration);
  const isRitual = Boolean(rawSpell.meta?.ritual);

  const properties: string[] = [];
  if (components.v) properties.push("vocal");
  if (components.s) properties.push("somatic");
  if (components.m) properties.push("material");
  if (isConcentration) properties.push("concentration");
  if (isRitual) properties.push("ritual");

  let materials = {
    value: "",
    consumed: false,
    cost: 0,
    supply: 0,
  };
  if (typeof components.m === "string") {
    materials = {
      value: stripTags(components.m).trim(),
      consumed: false,
      cost: 0,
      supply: 0,
    };
  } else if (components.m && typeof components.m === "object") {
    const mObj = components.m as Record<string, unknown>;
    const cpCost = typeof mObj.cost === "number" ? mObj.cost : 0;
    materials = {
      value: stripTags(String(mObj.text ?? "")).trim(),
      consumed: Boolean(mObj.consume),
      cost: cpCost > 0 ? Number((cpCost / 100).toFixed(2)) : 0,
      supply: 0,
    };
  }

  const activation = mapSpellActivation(rawSpell.time);
  const { range, template } = mapSpellRangeAndTemplate(rawSpell.range, rawEntriesText);
  const affectsType = range.units === "self" && !template.type ? "self" : "creature";
  const target = {
    template,
    affects: {
      count: "",
      type: affectsType,
      choice: false,
      special: "",
    },
    override: false,
    prompt: Boolean(template.type),
  };

  // Build baseline executable Activity
  const actId = deterministicId(`${itemId}:activity:primary`);
  const damageParts = parseSpellDamageParts(rawSpell, rawEntriesText, higherRawText);
  const isHealSpell = Array.isArray(rawSpell.miscTags) && rawSpell.miscTags.includes("HL");
  const healingPart = isHealSpell ? parseSpellHealingPart(rawEntriesText, higherRawText) : null;

  const baseActivityCommon = {
    _id: actId,
    name: "",
    activation,
    consumption: {
      spellSlot: level > 0,
      targets: [],
      scaling: {
        allowed: false,
        max: "",
      },
    },
    description: { chatFlavor: "" },
    duration,
    effects: [],
    range,
    target,
    uses: {
      spent: 0,
      recovery: [],
      max: "",
    },
    sort: 0,
    midiProperties: createNonBlockingMidiProperties("primary"),
  };

  let primaryActivity: Record<string, unknown>;

  if (Array.isArray(rawSpell.spellAttack) && rawSpell.spellAttack.length > 0) {
    const atkCode = String(rawSpell.spellAttack[0] ?? "R").toUpperCase();
    primaryActivity = {
      ...baseActivityCommon,
      type: "attack",
      attack: {
        ability: "",
        bonus: "",
        critical: { threshold: null },
        flat: false,
        type: {
          value: atkCode === "M" ? "melee" : "ranged",
          classification: "spell",
        },
      },
      damage: {
        critical: { allow: true },
        includeBase: false,
        parts: damageParts,
      },
    };
  } else if (Array.isArray(rawSpell.savingThrow) && rawSpell.savingThrow.length > 0) {
    const saveAb = mapAbilityKey(String(rawSpell.savingThrow[0] ?? "dex")) ?? "dex";
    const cleanText = stripTags(rawEntriesText);
    const isHalf =
      /half\s+(?:as\s+much\s+)?damage|伤害减半|受到一半/i.test(cleanText);
    primaryActivity = {
      ...baseActivityCommon,
      type: "save",
      save: {
        ability: [saveAb],
        dc: {
          calculation: "spellcasting",
          formula: "",
        },
      },
      damage: {
        onSave: isHalf ? "half" : "none",
        parts: damageParts,
      },
    };
  } else if (healingPart) {
    primaryActivity = {
      ...baseActivityCommon,
      type: "heal",
      healing: healingPart,
    };
  } else {
    primaryActivity = {
      ...baseActivityCommon,
      type: "utility",
      roll: {
        prompt: false,
        visible: false,
        name: "",
        formula: "",
      },
    };
  }

  const moduleFlags: Record<string, unknown> = {
    spellClasses,
    source: "5etools",
    ruleset,
    enName,
  };
  if (zhName) moduleFlags.zhName = zhName;

  return {
    _id: itemId,
    name: displayName,
    type: "spell",
    img: SCHOOL_ICONS[school] ?? "icons/svg/fire.svg",
    system: {
      identifier,
      description: {
        value: htmlDesc,
        chat: "",
      },
      source: {
        book: sourceBook,
        page: rawSpell.page != null ? String(rawSpell.page) : "",
        custom: "",
        license: "",
        rules: ruleset,
        revision: 1,
      },
      activation,
      duration,
      range,
      target,
      level,
      school,
      properties,
      materials,
      method: "spell",
      prepared: 0,
      classes: {
        value: spellClasses.join(", "),
      },
      uses: {
        max: "",
        spent: 0,
        recovery: [],
      },
      activities: {
        [actId]: primaryActivity,
      },
    },
    effects: [],
    ownership: { default: 2 },
    flags: {
      [options.moduleId]: moduleFlags,
    },
  };
}

/**
 * Normalizes and merges a compiled DSL override into a base Spell or Feature Item while
 * strictly preserving `_id`, pack origin UUIDs, effect-activity 16-char ID closure,
 * `system.source.rules`, and required Studio metadata.
 */
export function mergeCompiledItemOverride(
  baseItem: Record<string, unknown>,
  override: Record<string, unknown>,
  context: {
    moduleId: string;
    packName: "spells" | "classfeatures";
    ruleset: Ruleset;
  },
): Record<string, unknown> {
  const itemId = String(baseItem._id);
  const originUuid = `Compendium.${context.moduleId}.${context.packName}.Item.${itemId}`;

  const baseSystem = (baseItem.system ?? {}) as Record<string, unknown>;
  const overrideSystem = (
    override.system && typeof override.system === "object" ? override.system : {}
  ) as Record<string, unknown>;

  // 1. Normalize embedded ActiveEffects and remap any non-[0-9a-zA-Z]{16} effect IDs deterministically
  const rawEffects = Array.isArray(override.effects)
    ? override.effects
    : Array.isArray(baseItem.effects)
      ? (baseItem.effects as unknown[])
      : [];

  const effectIdRemap = new Map<string, string>();
  const normalizedEffects: Record<string, unknown>[] = [];

  for (let i = 0; i < rawEffects.length; i++) {
    const rawFx = rawEffects[i];
    if (!rawFx || typeof rawFx !== "object") continue;
    const fx = JSON.parse(JSON.stringify(rawFx)) as Record<string, unknown>;
    const origId = typeof fx._id === "string" ? fx._id.trim() : "";
    const validId = FOUNDRY_ID_RE.test(origId)
      ? origId
      : deterministicId(`${originUuid}:effect:${origId || i}`);
    if (origId && origId !== validId) {
      effectIdRemap.set(origId, validId);
    }
    fx._id = validId;
    fx.origin = originUuid;
    if (typeof fx.type !== "string" || !fx.type) fx.type = "base";
    if (typeof fx.name !== "string" || !fx.name) fx.name = String(baseItem.name ?? "Effect");
    if (!Array.isArray(fx.changes)) fx.changes = [];
    if (!Array.isArray(fx.statuses)) fx.statuses = [];
    if (!fx.duration || typeof fx.duration !== "object") fx.duration = {};
    if (!fx.flags || typeof fx.flags !== "object") fx.flags = {};
    if (typeof fx.disabled !== "boolean") fx.disabled = false;
    if (typeof fx.transfer !== "boolean") fx.transfer = false;
    normalizedEffects.push(fx);
  }

  // 2. Normalize system.activities and rewrite remapped effect IDs in activity.effects
  const rawActivities =
    (overrideSystem.activities && typeof overrideSystem.activities === "object"
      ? overrideSystem.activities
      : override.activities && typeof override.activities === "object"
        ? override.activities
        : baseSystem.activities) ?? {};

  const normalizedActivities: Record<string, unknown> = {};
  for (const [rawKey, rawAct] of Object.entries(rawActivities as Record<string, unknown>)) {
    if (!rawAct || typeof rawAct !== "object") continue;
    const act = JSON.parse(JSON.stringify(rawAct)) as Record<string, unknown>;
    const candidateId = typeof act._id === "string" && act._id.trim() ? act._id.trim() : rawKey;
    const actId = FOUNDRY_ID_RE.test(candidateId)
      ? candidateId
      : deterministicId(`${originUuid}:activity:${candidateId}`);
    act._id = actId;

    if (Array.isArray(act.effects)) {
      act.effects = act.effects.map((ref: unknown) => {
        if (typeof ref === "string") {
          const mapped = effectIdRemap.get(ref) ?? ref;
          return { _id: mapped };
        }
        if (ref && typeof ref === "object") {
          const rObj = { ...(ref as Record<string, unknown>) };
          if (typeof rObj._id === "string" && effectIdRemap.has(rObj._id)) {
            rObj._id = effectIdRemap.get(rObj._id)!;
          }
          return rObj;
        }
        return ref;
      });
    }

    if (context.packName === "spells" && act.consumption && typeof act.consumption === "object") {
      const cObj = act.consumption as Record<string, unknown>;
      if (cObj.spellSlot === undefined) {
        cObj.spellSlot = Number(baseSystem.level ?? 0) > 0;
      }
    }

    if (!act.midiProperties || typeof act.midiProperties !== "object") {
      act.midiProperties = createNonBlockingMidiProperties(actId);
    }

    normalizedActivities[actId] = act;
  }

  // 3. Merge system fields preserving required structural contracts
  const mergedSystem: Record<string, unknown> = {
    ...baseSystem,
    ...overrideSystem,
    identifier: baseSystem.identifier,
    activities: normalizedActivities,
  };

  // Preserve rich HTML description unless override explicitly provides a non-empty HTML description
  const overrideDescVal = (overrideSystem.description as Record<string, unknown> | undefined)?.value;
  if (typeof overrideDescVal !== "string" || !overrideDescVal.trim()) {
    mergedSystem.description = baseSystem.description;
  }

  // Preserve uses if provided at top-level or system.uses
  if (overrideSystem.uses && typeof overrideSystem.uses === "object") {
    mergedSystem.uses = overrideSystem.uses;
  } else if (override.uses && typeof override.uses === "object") {
    mergedSystem.uses = override.uses;
  }

  // Preserve source.rules
  const baseSource = (baseSystem.source ?? {}) as Record<string, unknown>;
  const ovSource = (overrideSystem.source && typeof overrideSystem.source === "object"
    ? overrideSystem.source
    : {}) as Record<string, unknown>;
  mergedSystem.source = {
    ...baseSource,
    ...ovSource,
    rules: context.ruleset,
  };

  if (context.packName === "classfeatures") {
    const baseType = (baseSystem.type ?? { value: "class", subtype: "" }) as Record<string, unknown>;
    const ovType = (overrideSystem.type && typeof overrideSystem.type === "object"
      ? overrideSystem.type
      : {}) as Record<string, unknown>;
    mergedSystem.type = {
      ...baseType,
      ...ovType,
      value: "class",
    };
    mergedSystem.requirements = baseSystem.requirements;
  } else if (context.packName === "spells") {
    mergedSystem.classes = baseSystem.classes;
    mergedSystem.level = baseSystem.level;
    mergedSystem.school = baseSystem.school;
  }

  // 4. Deep-merge flags while preserving flags[moduleId].spellClasses
  const baseFlags = (baseItem.flags && typeof baseItem.flags === "object" ? baseItem.flags : {}) as Record<
    string,
    unknown
  >;
  const ovFlags = (override.flags && typeof override.flags === "object" ? override.flags : {}) as Record<
    string,
    unknown
  >;
  const mergedFlags: Record<string, unknown> = {
    ...baseFlags,
    ...ovFlags,
  };
  for (const [ns, val] of Object.entries(ovFlags)) {
    const bNs = baseFlags[ns];
    if (bNs && typeof bNs === "object" && val && typeof val === "object" && !Array.isArray(bNs) && !Array.isArray(val)) {
      mergedFlags[ns] = { ...(bNs as Record<string, unknown>), ...(val as Record<string, unknown>) };
    }
  }
  if (context.packName === "spells") {
    const baseModFlag = (baseFlags[context.moduleId] ?? {}) as Record<string, unknown>;
    const curModFlag = (mergedFlags[context.moduleId] ?? {}) as Record<string, unknown>;
    mergedFlags[context.moduleId] = {
      ...curModFlag,
      spellClasses: baseModFlag.spellClasses,
    };
  }

  const mergedOwnership =
    override.ownership && typeof override.ownership === "object" && !Array.isArray(override.ownership)
      ? (override.ownership as Record<string, unknown>)
      : baseItem.ownership && typeof baseItem.ownership === "object" && !Array.isArray(baseItem.ownership)
        ? (baseItem.ownership as Record<string, unknown>)
        : { default: 2 };

  return {
    ...baseItem,
    ...(typeof override.img === "string" && override.img.trim() ? { img: override.img } : {}),
    _id: itemId,
    name: typeof override.name === "string" && override.name.trim() ? override.name : baseItem.name,
    type: baseItem.type,
    system: mergedSystem,
    effects: normalizedEffects,
    ownership: mergedOwnership,
    flags: mergedFlags,
  };
}
