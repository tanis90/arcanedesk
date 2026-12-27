import * as dslNamespace from "../dsl.mjs";
import {
  ABILITY_IDS,
  ATTACK_CLASSIFICATIONS,
  ATTACK_RANGES,
  ATTACK_SOURCES,
  BLOCKED_ACTION_KINDS,
  CONDITION_IDS,
  CREATURE_TYPE_IDS,
  DAMAGE_TYPES,
  DURATION_UNITS,
  FEATURE_TYPE_VALUES,
  HEALING_TYPES,
  MOVEMENT_MODES,
  OPERATION_KEYS,
  RECOVERY_PERIODS,
  RULESETS,
  SAVE_DC_CALCULATIONS,
  SAVE_OUTCOMES,
  SCHOOLS,
  SENSE_RANGES,
  SKILL_IDS,
  TRIGGER_KEYS,
} from "../compiler/spell-automation-cleanroom.mjs";
import {
  ACTION_ACTIVATIONS,
  SUPPORT_LEVELS,
} from "../compiler/spell-automation-compiler.mjs";

const sorted = values => [...values].sort();

export const ALLOWED_DSL_FUNCTIONS = Object.freeze(
  Object.entries(dslNamespace)
    .filter(([, value]) => typeof value === "function")
    .map(([name]) => name)
    .sort(),
);

export const ALLOWED_OPERATIONS = Object.freeze(
  Object.keys(OPERATION_KEYS)
    .filter(name => name !== "emit-event")
    .sort(),
);
export const ALLOWED_TRIGGERS = Object.freeze(Object.keys(TRIGGER_KEYS).sort());
export const ALLOWED_SCHOOLS = Object.freeze(sorted(SCHOOLS));
export const ALLOWED_ACTIVATIONS = Object.freeze(sorted(ACTION_ACTIVATIONS));
export const ALLOWED_DAMAGE_TYPES = Object.freeze(sorted(DAMAGE_TYPES));
export const ALLOWED_HEALING_TYPES = Object.freeze(sorted(HEALING_TYPES));
export const ALLOWED_CONDITIONS = Object.freeze(sorted(CONDITION_IDS));
export const ALLOWED_CREATURE_TYPES = Object.freeze(sorted(CREATURE_TYPE_IDS));
export const ALLOWED_ABILITIES = Object.freeze(sorted(ABILITY_IDS));
export const ALLOWED_SKILLS = Object.freeze(sorted(SKILL_IDS));
export const ALLOWED_RULESETS = Object.freeze(sorted(RULESETS));
export const ALLOWED_DURATION_UNITS = Object.freeze(sorted(DURATION_UNITS));
export const ALLOWED_SAVE_OUTCOMES = Object.freeze(sorted(SAVE_OUTCOMES));
export const ALLOWED_SAVE_DC_CALCULATIONS = Object.freeze(sorted(SAVE_DC_CALCULATIONS));
export const ALLOWED_ATTACK_SOURCES = Object.freeze(sorted(ATTACK_SOURCES));
export const ALLOWED_ATTACK_CLASSIFICATIONS = Object.freeze(sorted(ATTACK_CLASSIFICATIONS));
export const ALLOWED_ATTACK_RANGES = Object.freeze(sorted(ATTACK_RANGES));
export const ALLOWED_FEATURE_TYPES = Object.freeze(sorted(FEATURE_TYPE_VALUES));
export const ALLOWED_RECOVERY_PERIODS = Object.freeze(sorted(RECOVERY_PERIODS));
export const ALLOWED_SUPPORT_LEVELS = Object.freeze(sorted(SUPPORT_LEVELS));
export const ALLOWED_MOVEMENT_MODES = Object.freeze(sorted(MOVEMENT_MODES));
export const ALLOWED_SENSE_RANGES = Object.freeze(sorted(SENSE_RANGES));
export const ALLOWED_BLOCKED_ACTION_KINDS = Object.freeze(sorted(BLOCKED_ACTION_KINDS));
export const ALLOWED_CONSUME_RESOURCES = Object.freeze(["activity-uses", "item-uses", "spell-slot"]);
export const ALLOWED_TRIGGER_OUTCOMES = Object.freeze(["failure", "hit", "miss", "success"]);

const SCHOOL_ALIASES = Object.freeze({
  abjuration: "abj",
  conjuration: "con",
  divination: "div",
  enchantment: "enc",
  evocation: "evo",
  illusion: "ill",
  necromancy: "nec",
  transmutation: "trs",
});

const ABILITY_ALIASES = Object.freeze({
  strength: "str",
  dexterity: "dex",
  constitution: "con",
  intelligence: "int",
  wisdom: "wis",
  charisma: "cha",
});

const OPERATION_ALIASES = Object.freeze({
  heal: "healing",
  hp: "healing",
  temphp: "grant-temporary-hp",
  "temp-hp": "grant-temporary-hp",
  "temporary-hp": "grant-temporary-hp",
  save: "saving-throw",
  "saving_throw": "saving-throw",
  savingthrow: "saving-throw",
  attack: "attack-roll",
  "attack_roll": "attack-roll",
  attackroll: "attack-roll",
  effect: "apply-artifact",
  "apply-effect": "apply-artifact",
  "create-effect": "create-artifact",
  "remove-effect": "delete-artifact",
  "delete-effect": "delete-artifact",
  consume: "consume-resource",
  teleport: "move-token",
  move: "move-token",
});

const ACTIVATION_ALIASES = Object.freeze({
  "bonus-action": "bonus",
  bonusaction: "bonus",
  "bonus_action": "bonus",
  free: "none",
  passive: "none",
  "1 action": "action",
});

const RECOVERY_ALIASES = Object.freeze({
  short: "sr",
  "short-rest": "sr",
  shortrest: "sr",
  long: "lr",
  "long-rest": "lr",
  longrest: "lr",
  daily: "day",
});

const DURATION_UNIT_ALIASES = Object.freeze({
  second: "seconds",
  sec: "seconds",
  secs: "seconds",
  round: "rounds",
  rnd: "rounds",
  minute: "minutes",
  min: "minutes",
  mins: "minutes",
  hour: "hours",
  hr: "hours",
  hrs: "hours",
  day: "days",
});

const HEALING_TYPE_ALIASES = Object.freeze({
  heal: "healing",
  hp: "healing",
  temp: "temphp",
  "temp-hp": "temphp",
  temporary: "temphp",
});

const SAVE_DC_ALIASES = Object.freeze({
  fixed: "flat",
  custom: "flat",
  static: "flat",
  "": "flat",
  ...ABILITY_ALIASES,
});

export function levenshteinDistance(left, right) {
  const a = String(left ?? "").toLowerCase();
  const b = String(right ?? "").toLowerCase();
  if (a === b) return 0;
  if (a.length === 0) return b.length;
  if (b.length === 0) return a.length;

  let previous = Array.from({ length: b.length + 1 }, (_, i) => i);
  let current = new Array(b.length + 1);

  for (let i = 1; i <= a.length; i += 1) {
    current[0] = i;
    const charA = a[i - 1];
    for (let j = 1; j <= b.length; j += 1) {
      const cost = charA === b[j - 1] ? 0 : 1;
      current[j] = Math.min(
        current[j - 1] + 1,
        previous[j] + 1,
        previous[j - 1] + cost,
      );
    }
    [previous, current] = [current, previous];
  }
  return previous[b.length];
}

export function suggestClosest(input, candidates, {
  aliases = {},
  maxDistance,
} = {}) {
  const raw = String(input ?? "").trim();
  if (!raw) return undefined;
  const lower = raw.toLowerCase();

  if (Object.hasOwn(aliases, lower)) {
    return aliases[lower];
  }

  for (const candidate of candidates) {
    if (candidate.toLowerCase() === lower) {
      return candidate;
    }
  }

  // Unique prefix match (either candidate starts with lower or lower starts with candidate >= 3 chars)
  const prefixMatches = candidates.filter(candidate => {
    const c = candidate.toLowerCase();
    return c.length >= 3 && lower.length >= 3 && (c.startsWith(lower) || lower.startsWith(c));
  });
  if (prefixMatches.length === 1) {
    return prefixMatches[0];
  }

  let bestCandidate;
  let bestDistance = Infinity;
  for (const candidate of candidates) {
    if (!candidate) continue;
    const dist = levenshteinDistance(lower, candidate.toLowerCase());
    if (dist < bestDistance) {
      bestDistance = dist;
      bestCandidate = candidate;
    }
  }
  if (bestCandidate === undefined) return undefined;
  const threshold = maxDistance ?? Math.max(2, Math.floor(Math.max(lower.length, bestCandidate.length) * 0.45));
  return bestDistance <= threshold ? bestCandidate : undefined;
}

export function createDiagnostic({
  stage,
  path = "$",
  code,
  message,
  didYouMean,
  allowedValues,
  fixHint,
}) {
  const diagnostic = {
    stage,
    path,
    code,
    message,
  };
  if (didYouMean !== undefined && didYouMean !== "") {
    diagnostic.didYouMean = didYouMean;
  }
  if (Array.isArray(allowedValues) && allowedValues.length > 0) {
    diagnostic.allowedValues = [...allowedValues];
  }
  if (fixHint !== undefined && fixHint !== "") {
    diagnostic.fixHint = fixHint;
  }
  return diagnostic;
}

function extractLeadingPath(message) {
  const match = /^([A-Za-z0-9_$-]+(?:\.[A-Za-z0-9_$-]+|\[\d+\])+)\b/.exec(message);
  if (match) return match[1];
  return "$";
}

function enrichSingleMessage(rawMessage, stage) {
  const message = String(rawMessage ?? "Unknown compiler error").trim();
  const path = extractLeadingPath(message);

  // 1. Unknown operation: "<path> has unknown operation <val>" or "<ruleId> has unsupported operation <val>"
  {
    const match = /has (?:unknown|unsupported) operation ([^\s]+)/.exec(message);
    if (match) {
      const bad = match[1];
      const didYouMean = suggestClosest(bad, ALLOWED_OPERATIONS, { aliases: OPERATION_ALIASES });
      return createDiagnostic({
        stage,
        path,
        code: "UNKNOWN_OPERATION",
        message,
        didYouMean,
        allowedValues: ALLOWED_OPERATIONS,
        fixHint: didYouMean
          ? `Replace operation(${JSON.stringify(bad)}, ...) with operation(${JSON.stringify(didYouMean)}, ...).`
          : `Use one of the supported operation types in operation("<type>", { ... }).`,
      });
    }
  }

  // 2. Unsupported school: "<path>.school is unsupported: <val>"
  {
    const match = /\.school is unsupported(?::\s*(.+))?$/.exec(message);
    if (match) {
      const bad = (match[1] ?? "").trim();
      const didYouMean = suggestClosest(bad, ALLOWED_SCHOOLS, { aliases: SCHOOL_ALIASES });
      return createDiagnostic({
        stage,
        path,
        code: "INVALID_SPELL_SCHOOL",
        message,
        didYouMean,
        allowedValues: ALLOWED_SCHOOLS,
        fixHint: didYouMean
          ? `Use the 3-letter D&D 5e school code ${JSON.stringify(didYouMean)} instead of ${JSON.stringify(bad)}.`
          : `Set contract.school to one of: ${ALLOWED_SCHOOLS.join(", ")}.`,
      });
    }
  }

  // 3. Unknown trigger: "<path> has unknown trigger <val>"
  {
    const match = /has unknown trigger ([^\s]+)/.exec(message);
    if (match) {
      const bad = match[1];
      const didYouMean = suggestClosest(bad, ALLOWED_TRIGGERS);
      return createDiagnostic({
        stage,
        path,
        code: "UNKNOWN_TRIGGER",
        message,
        didYouMean,
        allowedValues: ALLOWED_TRIGGERS,
        fixHint: didYouMean
          ? `Replace trigger(${JSON.stringify(bad)}, ...) with trigger(${JSON.stringify(didYouMean)}, ...).`
          : `Use a supported trigger type from allowedValues.`,
      });
    }
  }

  // 4. Trigger outcome unsupported: "<path>.outcome is unsupported: <val>"
  {
    const match = /\.outcome is unsupported(?::\s*(.+))?$/.exec(message);
    if (match) {
      const bad = (match[1] ?? "").trim();
      const didYouMean = suggestClosest(bad, ALLOWED_TRIGGER_OUTCOMES, {
        aliases: { fail: "failure", failed: "failure", succeed: "success", succeeded: "success" },
      });
      return createDiagnostic({
        stage,
        path,
        code: "INVALID_TRIGGER_OUTCOME",
        message,
        didYouMean,
        allowedValues: ALLOWED_TRIGGER_OUTCOMES,
        fixHint: `Use "failure" or "success" for saving-throw operation-outcome triggers, and "hit" or "miss" for attack-roll operation-outcome triggers.`,
      });
    }
  }

  // 5. Activation unsupported: "<path>.activation.type is unsupported: <val>" or "has invalid activation <val>"
  {
    const match = /(?:\.activation\.type is unsupported:\s*(.+)|has invalid activation\s+(.+))$/.exec(message);
    if (match) {
      const bad = (match[1] ?? match[2] ?? "").trim();
      const didYouMean = suggestClosest(bad, ALLOWED_ACTIVATIONS, { aliases: ACTIVATION_ALIASES });
      return createDiagnostic({
        stage,
        path,
        code: "INVALID_ACTIVATION_TYPE",
        message,
        didYouMean,
        allowedValues: ALLOWED_ACTIVATIONS,
        fixHint: didYouMean
          ? `Set activationType to ${JSON.stringify(didYouMean)} (e.g. publicAction("use", "Name", { activationType: ${JSON.stringify(didYouMean)} })).`
          : `Use one of the allowed activation types: ${ALLOWED_ACTIVATIONS.join(", ")}.`,
      });
    }
  }

  // 6. Damage type unsupported
  {
    const match = /has unsupported damage type ([^\s]+)/.exec(message);
    if (match) {
      const bad = match[1];
      const didYouMean = suggestClosest(bad, ALLOWED_DAMAGE_TYPES);
      return createDiagnostic({
        stage,
        path,
        code: "INVALID_DAMAGE_TYPE",
        message,
        didYouMean,
        allowedValues: ALLOWED_DAMAGE_TYPES,
        fixHint: didYouMean
          ? `Replace damage type ${JSON.stringify(bad)} with ${JSON.stringify(didYouMean)}.`
          : `Use standard lowercase D&D 5e damage types: ${ALLOWED_DAMAGE_TYPES.join(", ")}.`,
      });
    }
    if (/\.damageTypes requires unique D&D damage types/.test(message)) {
      return createDiagnostic({
        stage,
        path,
        code: "INVALID_DAMAGE_TYPES",
        message,
        allowedValues: ALLOWED_DAMAGE_TYPES,
        fixHint: `Provide a non-empty array of unique lowercase D&D 5e damage types, e.g. damageTypes: ["fire"].`,
      });
    }
  }

  // 7. Healing type unsupported
  {
    const match = /has unsupported healing type ([^\s]+)/.exec(message);
    if (match) {
      const bad = match[1];
      const didYouMean = suggestClosest(bad, ALLOWED_HEALING_TYPES, { aliases: HEALING_TYPE_ALIASES });
      return createDiagnostic({
        stage,
        path,
        code: "INVALID_HEALING_TYPE",
        message,
        didYouMean,
        allowedValues: ALLOWED_HEALING_TYPES,
        fixHint: `Set healingTypes to ["healing"] for hit point restoration or ["temphp"] (or operation("grant-temporary-hp", ...)) for temporary HP.`,
      });
    }
    if (/\.healingTypes requires unique healing\/temphp values/.test(message)) {
      return createDiagnostic({
        stage,
        path,
        code: "INVALID_HEALING_TYPES",
        message,
        allowedValues: ALLOWED_HEALING_TYPES,
        fixHint: `Provide healingTypes: ["healing"] (or ["temphp"]).`,
      });
    }
  }

  // 8. Condition unsupported
  {
    const match = /\.condition must be a standard D&D condition(?::\s*(.+))?$/.exec(message);
    if (match) {
      const bad = (match[1] ?? "").trim();
      const didYouMean = suggestClosest(bad, ALLOWED_CONDITIONS);
      return createDiagnostic({
        stage,
        path,
        code: "INVALID_CONDITION",
        message,
        didYouMean,
        allowedValues: ALLOWED_CONDITIONS,
        fixHint: didYouMean
          ? `Replace condition ${JSON.stringify(bad)} with ${JSON.stringify(didYouMean)}.`
          : `Use one of the standard D&D 5e conditions: ${ALLOWED_CONDITIONS.join(", ")}.`,
      });
    }
  }

  // 9. Ability unsupported
  {
    const match = /(?:\.ability must be a D&D ability:\s*(.+)|\.ability must contain exactly one D&D ability \(received (.+)\))$/.exec(message);
    if (match) {
      const rawBad = (match[1] ?? match[2] ?? "").replace(/[\[\]"']/g, "").trim();
      const didYouMean = suggestClosest(rawBad, ALLOWED_ABILITIES, { aliases: ABILITY_ALIASES });
      return createDiagnostic({
        stage,
        path,
        code: "INVALID_ABILITY",
        message,
        didYouMean,
        allowedValues: ALLOWED_ABILITIES,
        fixHint: message.includes("contain exactly one")
          ? `Pass a 1-element ability array using 3-letter ability IDs, e.g. ability: [${JSON.stringify(didYouMean ?? "dex")}].`
          : `Pass a 3-letter ability ID (${ALLOWED_ABILITIES.join(", ")}), e.g. abilityModifier(${JSON.stringify(didYouMean ?? "str")}).`,
      });
    }
  }

  // 10. Save onSave unsupported
  {
    const match = /\.onSave is unsupported(?::\s*(.+))?$/.exec(message);
    if (match) {
      const bad = (match[1] ?? "").trim();
      const didYouMean = suggestClosest(bad, ALLOWED_SAVE_OUTCOMES, {
        aliases: { zero: "none", halfDamage: "half", "half-damage": "half", negate: "negates" },
      });
      return createDiagnostic({
        stage,
        path,
        code: "INVALID_ON_SAVE",
        message,
        didYouMean,
        allowedValues: ALLOWED_SAVE_OUTCOMES,
        fixHint: `Set onSave to "half" (half damage on successful save), "none" (no damage on save), or "negates".`,
      });
    }
  }

  // 11. Save DC calculation / formula / shape & Save + Damage onSave mismatch
  {
    const match = /\.dc\.calculation is unsupported:\s*(.+)$/.exec(message);
    if (match) {
      const bad = match[1].trim();
      const didYouMean = suggestClosest(bad, ALLOWED_SAVE_DC_CALCULATIONS, { aliases: SAVE_DC_ALIASES });
      return createDiagnostic({
        stage,
        path,
        code: "INVALID_SAVE_DC_CALCULATION",
        message,
        didYouMean,
        allowedValues: ALLOWED_SAVE_DC_CALCULATIONS,
        fixHint: `Use dc: { calculation: "flat", formula: 15 } for a fixed DC, dc: { calculation: "con" } (8 + prof + ability mod), or dc: { calculation: "spellcasting" }.`,
      });
    }
    if (/\.dc\.formula is required when dc\.calculation is flat/.test(message)) {
      return createDiagnostic({
        stage,
        path,
        code: "MISSING_FLAT_SAVE_DC_FORMULA",
        message,
        fixHint: `Provide formula when calculation is "flat", e.g. dc: { calculation: "flat", formula: 15 } or dc: { calculation: "flat", formula: constant(15) }.`,
      });
    }
    if (/\.dc must be an object|\.dc has unknown field\(s\):/.test(message)) {
      return createDiagnostic({
        stage,
        path,
        code: "INVALID_SAVE_DC_CONFIG",
        message,
        allowedValues: ALLOWED_SAVE_DC_CALCULATIONS,
        fixHint: `Pass dc: { calculation: "str" } (automatically computes 8 + @prof + ability mod for "str"|"dex"|"con"|"int"|"wis"|"cha"), dc: { calculation: "flat", formula: 15 } for a fixed DC, or omit dc to use spellcasting DC.`,
      });
    }
    if (/save ability\/outcome does not match the semantic operation|applies .+ on the wrong save outcome/.test(message)) {
      return createDiagnostic({
        stage,
        path,
        code: "SAVE_DAMAGE_OUTCOME_MISMATCH",
        message,
        fixHint: `Ensure operation("saving-throw", { id, target, ability: [AbilityId], onSave: "negates"|"half"|"none" }) and any paired operation("damage", { ..., onSave }) in the same rule declare matching onSave values ("half" or "none"), and apply failed-save effects in a separate trigger("operation-outcome", { operationId, outcome: "failure" }) rule.`,
      });
    }
  }

  // 12. Attack source / classification / range / shape
  {
    if (/\.attack must be an object/.test(message)) {
      return createDiagnostic({
        stage,
        path,
        code: "INVALID_ATTACK_CONFIG",
        message,
        fixHint: `Pass attack as an object inside operation("attack-roll", { id, target, attack: { source: "spellcasting"|"str"|"dex"|..., range: "melee"|"ranged" } }).`,
      });
    }
    const sourceMatch = /\.attack\.source is unsupported:\s*(.+)$/.exec(message);
    if (sourceMatch) {
      const bad = sourceMatch[1].trim();
      const didYouMean = suggestClosest(bad, ALLOWED_ATTACK_SOURCES, { aliases: SAVE_DC_ALIASES });
      return createDiagnostic({
        stage,
        path,
        code: "INVALID_ATTACK_SOURCE",
        message,
        didYouMean,
        allowedValues: ALLOWED_ATTACK_SOURCES,
        fixHint: `Set attack.source to "spellcasting", an ability ("str", "dex", ...), or "flat".`,
      });
    }
    const classMatch = /\.attack\.classification is unsupported:\s*(.+)$/.exec(message);
    if (classMatch) {
      const bad = classMatch[1].trim();
      const didYouMean = suggestClosest(bad, ALLOWED_ATTACK_CLASSIFICATIONS);
      return createDiagnostic({
        stage,
        path,
        code: "INVALID_ATTACK_CLASSIFICATION",
        message,
        didYouMean,
        allowedValues: ALLOWED_ATTACK_CLASSIFICATIONS,
        fixHint: `Set attack.classification to "weapon", "spell", or "unarmed".`,
      });
    }
    if (/\.attack\.range must be melee or ranged/.test(message)) {
      return createDiagnostic({
        stage,
        path,
        code: "INVALID_ATTACK_RANGE",
        message,
        allowedValues: ALLOWED_ATTACK_RANGES,
        fixHint: `Set attack: { source: "spellcasting", range: "ranged" } (or range: "melee").`,
      });
    }
  }

  // 13. Feature contract enums (featureType, recovery period, ruleset, duration unit)
  {
    const ftMatch = /\.featureType\.value is unsupported:\s*(.+)$/.exec(message);
    if (ftMatch) {
      const bad = ftMatch[1].trim();
      const didYouMean = suggestClosest(bad, ALLOWED_FEATURE_TYPES, {
        aliases: { subclass: "class", species: "race", ancestry: "race", trait: "race" },
      });
      return createDiagnostic({
        stage,
        path,
        code: "INVALID_FEATURE_TYPE",
        message,
        didYouMean,
        allowedValues: ALLOWED_FEATURE_TYPES,
        fixHint: `Set featureType: { value: "class", subtype: "" } for class/subclass features, or { value: "feat", subtype: "" } for feats.`,
      });
    }
    const recMatch = /\.period is unsupported:\s*(.+)$/.exec(message);
    if (recMatch) {
      const bad = recMatch[1].trim();
      const didYouMean = suggestClosest(bad, ALLOWED_RECOVERY_PERIODS, { aliases: RECOVERY_ALIASES });
      return createDiagnostic({
        stage,
        path,
        code: "INVALID_RECOVERY_PERIOD",
        message,
        didYouMean,
        allowedValues: ALLOWED_RECOVERY_PERIODS,
        fixHint: `Use "sr" for Short Rest, "lr" for Long Rest, or "day" / "dawn" / "dusk", e.g. uses: { max: 1, recovery: [{ period: "sr" }] }.`,
      });
    }
    const rulesetMatch = /ruleset is unsupported:\s*(.+)$/.exec(message);
    if (rulesetMatch) {
      const bad = rulesetMatch[1].trim();
      const didYouMean = suggestClosest(bad, ALLOWED_RULESETS);
      return createDiagnostic({
        stage,
        path,
        code: "INVALID_RULESET",
        message,
        didYouMean,
        allowedValues: ALLOWED_RULESETS,
        fixHint: `Set ruleset to "2014" or "2024".`,
      });
    }
    const unitMatch = /\.units has unsupported duration unit ([^\s]+)/.exec(message);
    if (unitMatch) {
      const bad = unitMatch[1].trim();
      const didYouMean = suggestClosest(bad, ALLOWED_DURATION_UNITS, { aliases: DURATION_UNIT_ALIASES });
      return createDiagnostic({
        stage,
        path,
        code: "INVALID_DURATION_UNIT",
        message,
        didYouMean,
        allowedValues: ALLOWED_DURATION_UNITS,
        fixHint: didYouMean
          ? `Use plural duration unit ${JSON.stringify(didYouMean)} (e.g. duration(1, ${JSON.stringify(didYouMean)})).`
          : `Use one of: ${ALLOWED_DURATION_UNITS.join(", ")}.`,
      });
    }
  }

  // 14. Common Trap #1: Save + apply-artifact in the same action-used rule without success/failure branch!
  {
    const match = /^([^\s]+) applies ([^\s]+) after a save without a success\/failure branch$/.exec(message);
    if (match) {
      const [, actionId, artifactId] = match;
      return createDiagnostic({
        stage,
        path: `actions.${actionId}`,
        code: "SAVE_EFFECT_MISSING_OUTCOME_BRANCH",
        message,
        fixHint:
          `Do not put operation("apply-artifact", { artifactId: ${JSON.stringify(artifactId)}, ... }) in the same action-used rule as operation("saving-throw", ...). `
          + `Move apply-artifact into a separate rule triggered by trigger("operation-outcome", { operationId: "<save-op-id>", outcome: "failure" }) `
          + `with targets: [eventTarget("target:failed")] and target: "target:failed".`,
      });
    }
  }

  // 15. Common Trap #2: whileSpellActive() when contract lifetime is instant()
  if (/cannot use whileSpellActive\(\) when the spell lifetime is instant/.test(message)) {
    return createDiagnostic({
      stage,
      path,
      code: "WHILE_ACTIVE_ON_INSTANT_LIFETIME",
      message,
      fixHint:
        `Either set a non-instant lifetime on the contract (e.g. lifetime: spellLifetime(duration(1, "minutes")), featureLifetime(duration(1, "minutes")), or concentration(duration(1, "minutes"))), `
        + `or give cleanRoomEffect an explicit lifecycle such as lifecycle: duration(1, "rounds"), untilTrigger(...), or manual() (for passive transfer: true effects).`,
    });
  }

  // 16. Common Trap #3: Raw Foundry @mod / @prof / system.* / flags.* provider leak strings
  if (/contains provider token|is a provider-only field|provider-only type/.test(message)) {
    return createDiagnostic({
      stage,
      path,
      code: "PROVIDER_TOKEN_LEAK",
      message,
      fixHint:
        `Clean-room DSL forbids raw Foundry roll strings (@mod, @prof, @item.level, system.*, flags.*). `
        + `Use typed DSL ValueExpressions instead: spellcastingModifier() for @mod, proficiencyBonus() for @prof, `
        + `abilityModifier("str"|"dex"|"con"|"int"|"wis"|"cha") for @abilities.<ab>.mod, characterLevel() for @details.level, `
        + `classLevel("<class>") for @classes.<class>.levels, scaleValue("<class>", "<scale>") for @scale.<class>.<scale>, and castLevel() for @item.level.`,
    });
  }

  // 17. Common Trap #4: consume() on cantrips or features
  if (/level-0 spell contracts cannot consume a spell slot/.test(message)) {
    return createDiagnostic({
      stage,
      path: "contract.level",
      code: "CANTRIP_CANNOT_CONSUME_SLOT",
      message,
      fixHint: `Remove consume() from the cantrip's rule.do list; level-0 cantrips are cast at will without expending a spell slot.`,
    });
  }
  if (/feature contracts cannot consume a spell slot/.test(message)) {
    return createDiagnostic({
      stage,
      path: "contract",
      code: "FEATURE_CANNOT_CONSUME_SPELL_SLOT",
      message,
      fixHint: `Replace consume() with consumeUses(1) (and configure uses: { max: ..., recovery: [{ period: "sr" | "lr" }] } in featureContract()), or omit consume() for at-will features.`,
    });
  }
  if (/feature contracts cannot use spell-slot ValueExpression/.test(message)) {
    return createDiagnostic({
      stage,
      path: "fragments",
      code: "FEATURE_CANNOT_USE_SPELL_SLOT_EXPRESSION",
      message,
      fixHint: `Features do not have spell slot levels. Replace castLevel() / perSlotAboveBase() / cantripProgression() with characterLevel(), classLevel("<class>"), scaleValue("<class>", "<scale>"), or tiers([...], characterLevel()).`,
    });
  }
  if (/cantripProgression requires a level-0 spell contract/.test(message)) {
    return createDiagnostic({
      stage,
      path: "contract.level",
      code: "CANTRIP_PROGRESSION_ON_LEVELED_SPELL",
      message,
      fixHint: `cantripProgression() is only valid when spellContract({ level: 0, ... }). For leveled spell upcasting, use perSlotAboveBase(baseExpr, incrementExpr) instead.`,
    });
  }

  // 18. Contract / entrypoint mismatch & missing primaryActionId
  if (/cleanRoomFeature\(\) requires featureContract/.test(message)) {
    return createDiagnostic({
      stage,
      path: "contract",
      code: "CONTRACT_KIND_MISMATCH",
      message,
      fixHint: `Pass contract: featureContract({ ruleset: "2024", ... }) when defining a feature with cleanRoomFeature().`,
    });
  }
  if (/cleanRoomSpell\(\) requires spellContract/.test(message)) {
    return createDiagnostic({
      stage,
      path: "contract",
      code: "CONTRACT_KIND_MISMATCH",
      message,
      fixHint: `Use cleanRoomFeature({ id, contract: featureContract(...), ... }) for features, or pass spellContract({ level, school, ... }) to cleanRoomSpell().`,
    });
  }
  if (/primaryActionId references missing action/.test(message)) {
    return createDiagnostic({
      stage,
      path: "contract.primaryActionId",
      code: "MISSING_PRIMARY_ACTION",
      message,
      fixHint:
        `Ensure graphFragment({ actions: [publicAction("<primaryActionId>", "<Display Name>")] }) declares an action whose id matches contract.primaryActionId `
        + `(default "cast" for spellContract, "use" for featureContract), or set primaryActionId: null in featureContract() for a purely passive feature.`,
    });
  }
  if (/primaryActionId is null \(passive feature\)/.test(message)) {
    return createDiagnostic({
      stage,
      path: "contract.primaryActionId",
      code: "PASSIVE_FEATURE_HAS_ACTIONS",
      message,
      fixHint: `Either set primaryActionId: "use" in featureContract() for an active feature, or remove actions and action-used rules for a passive transfer: true feature.`,
    });
  }
  if (/has no action-used rule/.test(message)) {
    return createDiagnostic({
      stage,
      path,
      code: "ACTION_MISSING_RULE",
      message,
      fixHint: `Add a rule({ id: "...", on: trigger("action-used", { actionId: "<actionId>" }), targets: [...], do: [...] }) for every standalone publicAction.`,
    });
  }

  // 19. Formula is not a ValueExpression
  if (/\.formula must be a ValueExpression/.test(message)) {
    return createDiagnostic({
      stage,
      path,
      code: "FORMULA_NOT_VALUE_EXPRESSION",
      message,
      fixHint: `Wrap raw numbers or dice strings in DSL ValueExpressions, e.g. dice(2, 6), constant(5), or add(dice(1, 10), classLevel("fighter")).`,
    });
  }

  // 20. Support level & omissions mismatch
  if (/support requires explicit omissions|full support cannot declare omissions/.test(message)) {
    return createDiagnostic({
      stage,
      path: "support",
      code: "INVALID_SUPPORT_CONTRACT",
      message,
      allowedValues: ALLOWED_SUPPORT_LEVELS,
      fixHint: `Use support: { level: "full", omissions: [] } when fully automated, or support: { level: "simplified", omissions: ["Explain omitted edge case"] } when partial.`,
    });
  }

  // 21. Ruleset mismatch between input.ruleset and contract.ruleset
  if (/does not match runtime profile/.test(message)) {
    return createDiagnostic({
      stage,
      path: "contract.ruleset",
      code: "RULESET_PROFILE_MISMATCH",
      message,
      allowedValues: ALLOWED_RULESETS,
      fixHint: `Ensure contract.ruleset ("2014" or "2024") matches the ruleset option passed to compileAutomationDsl().`,
    });
  }

  // 21b. Dynamic following aura target: "source" convention
  if (/dynamic membership source .+ requires exactly one action-used apply-artifact operation targeting source/.test(message)) {
    return createDiagnostic({
      stage,
      path,
      code: "FOLLOWING_AURA_REQUIRES_SOURCE_TARGET",
      message,
      fixHint: `For cleanRoomFollowingAura, target the caster with targets: [self("source")] and operation("apply-artifact", { ..., target: "source" }).`,
    });
  }

  // 21c. Weapon enchantment traps (actor vs item host, grantMagicalWeapon, creator rule, lifecycle)
  if (/item enchantment modifiers cannot be hosted on an actor/.test(message)) {
    return createDiagnostic({
      stage,
      path,
      code: "ITEM_MODIFIER_ON_ACTOR_EFFECT",
      message,
      fixHint:
        `Either use actor-level bonus(allAttackRolls(), ...) / weaponHitDamageRider(...) on cleanRoomEffect({ host: 'actor' }), `
        + `OR put weapon modifiers (with grantMagicalWeapon()) on cleanRoomWeaponEnchantment('<enchantId>', { modifiers: [grantMagicalWeapon(), ...], lifecycle: whileArtifact('<sourceBuffId>') }) `
        + `and apply it via target ownedItem('target:weapon', { itemType: 'weapon', equipped: true }) + operation('create-artifact', { id: '...', artifactId: '<enchantId>', target: 'target:weapon' }).`,
    });
  }
  if (/requires one magical-weapon modifier and at least one unique weapon modifier/.test(message)) {
    return createDiagnostic({
      stage,
      path,
      code: "ENCHANTMENT_REQUIRES_MAGICAL_AND_WEAPON_MODIFIER",
      message,
      fixHint: `Include grantMagicalWeapon() alongside your weapon modifier (e.g. modifiers: [grantMagicalWeapon(), weaponAttackBonus(abilityModifier('cha'))]).`,
    });
  }
  if (/enchantment [^\s]+ requires exactly one creator/.test(message)) {
    return createDiagnostic({
      stage,
      path,
      code: "ENCHANTMENT_MISSING_CREATOR",
      message,
      fixHint:
        `Add ownedItem('target:weapon', { itemType: 'weapon', equipped: true }) to the rule's targets: [...] `
        + `and add operation('create-artifact', { id: 'activate:enchant', artifactId: '<enchantId>', target: 'target:weapon' }) to the rule's do: [...].`,
    });
  }
  if (/item enchantment lifecycle must be owned by a source artifact/.test(message)) {
    return createDiagnostic({
      stage,
      path,
      code: "ENCHANTMENT_REQUIRES_SOURCE_LIFECYCLE",
      message,
      fixHint:
        `Set lifecycle: whileArtifact('<sourceBuffId>') on cleanRoomWeaponEnchantment, referencing a source-scoped cleanRoomEffect('<sourceBuffId>', { scope: 'source', ... }) `
        + `applied in the same rule via operation('apply-artifact', { id: 'activate:buff', artifactId: '<sourceBuffId>', target: 'source' }) (or whileArtifact('concentration') on concentration spells).`,
    });
  }
  if (/cannot be hosted on an item/.test(message)) {
    return createDiagnostic({
      stage,
      path,
      code: "ACTOR_MODIFIER_ON_ITEM_ENCHANTMENT",
      message,
      fixHint:
        `cleanRoomWeaponEnchantment only accepts weapon enchantment modifiers: grantMagicalWeapon(), weaponAttackBonus(expr), weaponAttackAndDamageBonus(expr), `
        + `weaponHitDamageRider(expr, damageType), replaceWeaponBaseDamageDie(dice(1, faces)), and useSpellcastingAbilityForWeaponAttacks(). Move actor modifiers onto a cleanRoomEffect({ scope: 'source', ... }).`,
    });
  }
  if (
    /does not match the closed source-owned weapon enchantment contract|requires a source-owned actor effect lifecycle|must create its non-concentration source lifecycle artifact in the same cast|requires one supported equipped weapon query/.test(
      message,
    )
  ) {
    return createDiagnostic({
      stage,
      path,
      code: "INVALID_WEAPON_ENCHANTMENT_CONTRACT",
      message,
      fixHint:
        `A weapon enchantment rule must trigger on trigger('action-used', { actionId }), declare targets: [self('source'), ownedItem('target:weapon', { itemType: 'weapon', equipped: true })], `
        + `apply its non-concentration source lifecycle cleanRoomEffect('<sourceBuffId>', { scope: 'source', ... }) via operation('apply-artifact', { id: 'activate:buff', artifactId: '<sourceBuffId>', target: 'source' }), `
        + `and create the enchantment via operation('create-artifact', { id: 'activate:enchant', artifactId: '<enchantId>', target: 'target:weapon' }).`,
    });
  }

  // 22. Unknown modifier / predicate / lifecycle / ValueExpression
  {
    const modMatch = /has unknown modifier ([^\s]+)/.exec(message);
    if (modMatch) {
      return createDiagnostic({
        stage,
        path,
        code: "UNKNOWN_MODIFIER",
        message,
        fixHint: `Construct modifiers using DSL modifier helpers from "@arcanedesk/automation-compiler/dsl" (e.g. grantArmorClassBonus(constant(2)), grantResistance("fire"), weaponHitDamageRider(dice(1, 6), "radiant")).`,
      });
    }
    const veMatch = /has unknown ValueExpression type ([^\s]+)/.exec(message);
    if (veMatch) {
      return createDiagnostic({
        stage,
        path,
        code: "UNKNOWN_VALUE_EXPRESSION",
        message,
        fixHint: `Construct formulas with DSL ValueExpression helpers: constant(n), dice(count, faces), add(...), multiply(...), spellcastingModifier(), proficiencyBonus(), abilityModifier("str"), characterLevel(), classLevel("fighter"), scaleValue("rogue", "sneak-attack").`,
      });
    }
  }

  // 22b. Misuse of hit-point-pool eligibility for healing features/spells
  if (/\.eligibility(?:\.|$)/.test(message) || /requiredSusceptibility/.test(message)) {
    return createDiagnostic({
      stage,
      path,
      code: "SCHEMA_VALIDATION_ERROR",
      message,
      fixHint: `hit-point-pool (with eligibility / requiredSusceptibility) is ONLY for Sleep / Color Spray current-HP-threshold status pools — never for healing! For direct healing or class-level healing pools, use operation('healing', { id, target, formula: multiply(constant(5), classLevel('<classId>')), healingTypes: ['healing'] }).`,
    });
  }

  // 23. Unknown field(s)
  {
    const unknownFieldMatch = /^(.+?) has unknown field\(s\): (.+)$/.exec(message);
    if (unknownFieldMatch) {
      const fieldPath = unknownFieldMatch[1];
      const unknownFields = unknownFieldMatch[2];
      const fieldNames = unknownFields.split(",").map(s => s.trim());
      let extraHint = "";
      if (fieldNames.some(f => ["healingTypes", "heal"].includes(f)) && /\.do\[\d+\]$/.test(fieldPath)) {
        extraHint = ` For healing or class-level healing pools, use operation('healing', { id, target, formula, healingTypes: ['healing'] }) (do NOT use hit-point-pool for healing).`;
      } else if (fieldNames.some(f => ["abilities", "save", "saveAbility", "dcCalculation"].includes(f))) {
        extraHint = ` For saving throws, use operation('saving-throw', { id, target, ability: [AbilityId], onSave: 'negates'|'half'|'none', dc?: { calculation, formula? } }).`;
      } else if (fieldNames.some(f => ["range", "source", "attackType", "classification"].includes(f)) && /\.do\[\d+\]$/.test(fieldPath)) {
        extraHint = ` For attack rolls, nest attack fields under attack: operation('attack-roll', { id, target, attack: { source: 'spellcasting'|AbilityId, range: 'melee'|'ranged' } }).`;
      }
      return createDiagnostic({
        stage,
        path: fieldPath,
        code: "UNKNOWN_FIELD",
        message,
        fixHint: `Remove unsupported field(s) (${unknownFields}) from ${fieldPath}.${extraHint} Pass includeReference: true to dsl_compile (CLI: dsl-compile) to inspect exact parameter shapes.`,
      });
    }
  }

  // Default structured diagnostic
  const defaultCodeByStage = {
    input: "INVALID_INPUT",
    parse: "DSL_SYNTAX_ERROR",
    schema: "SCHEMA_VALIDATION_ERROR",
    graph: "SEMANTIC_GRAPH_ERROR",
    lowering: "LOWERING_ERROR",
    emission: "EMISSION_ERROR",
  };
  return createDiagnostic({
    stage,
    path,
    code: defaultCodeByStage[stage] ?? "COMPILATION_ERROR",
    message,
  });
}

export function classifyCompilerError(error, defaultStage = "schema") {
  if (error && Array.isArray(error.diagnostics) && error.diagnostics.length > 0) {
    const stage = error.stage ?? error.diagnostics[0]?.stage ?? defaultStage;
    return {
      stage,
      diagnostics: error.diagnostics,
    };
  }

  const rawMessage = error instanceof Error ? error.message : String(error ?? "Unknown compiler error");
  const stage = error?.stage ?? defaultStage;

  // Handle multi-bullet error blocks from validateSemanticGraph, assertLoweringCoverage, assertEmittedSpellItem
  const multiBulletMatch = /^(Invalid spell semantic graph [^\n]+|Incomplete lowering for [^\n]+|Invalid emitted (?:spell )?Item [^\n]+):\n-\s+([\s\S]+)$/.exec(rawMessage);
  if (multiBulletMatch) {
    const header = multiBulletMatch[1];
    const inferredStage = header.startsWith("Invalid spell semantic graph")
      ? "graph"
      : header.startsWith("Incomplete lowering")
        ? "lowering"
        : "emission";
    const bullets = multiBulletMatch[2]
      .split(/\n-\s+/)
      .map(line => line.trim())
      .filter(Boolean);
    return {
      stage: inferredStage,
      diagnostics: bullets.map(bullet => enrichSingleMessage(bullet, inferredStage)),
    };
  }

  return {
    stage,
    diagnostics: [enrichSingleMessage(rawMessage, stage)],
  };
}
