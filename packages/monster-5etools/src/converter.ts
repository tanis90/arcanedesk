import { createHash } from "node:crypto";
import {
  extractSpellNames,
  flattenEntriesToText,
  hasCjk,
  parseAttackTag,
  parseDamageParts,
  parseHitBonus,
  parseRecharge,
  parseSaveInfo,
  renderEntriesToHtml,
  stripTags,
} from "./tags.js";
import type {
  ConvertedMonster,
  ConvertMonsterOptions,
  RawMonster,
  RawMonsterEntry,
  RawMonsterSpellcasting,
} from "./types.js";

const SIZE_TO_DND5E: Record<string, { code: string; grid: number }> = {
  T: { code: "tiny", grid: 1 },
  S: { code: "sm", grid: 1 },
  M: { code: "med", grid: 1 },
  L: { code: "lg", grid: 2 },
  H: { code: "huge", grid: 3 },
  G: { code: "grg", grid: 4 },
};

const SKILL_TO_DND5E: Record<string, { key: string; ability: "str" | "dex" | "con" | "int" | "wis" | "cha" }> = {
  acrobatics: { key: "acr", ability: "dex" },
  "animal handling": { key: "ani", ability: "wis" },
  arcana: { key: "arc", ability: "int" },
  athletics: { key: "ath", ability: "str" },
  deception: { key: "dec", ability: "cha" },
  history: { key: "his", ability: "int" },
  insight: { key: "ins", ability: "wis" },
  intimidation: { key: "itm", ability: "cha" },
  investigation: { key: "inv", ability: "int" },
  medicine: { key: "med", ability: "wis" },
  nature: { key: "nat", ability: "int" },
  perception: { key: "prc", ability: "wis" },
  performance: { key: "prf", ability: "cha" },
  persuasion: { key: "per", ability: "cha" },
  religion: { key: "rel", ability: "int" },
  "sleight of hand": { key: "slt", ability: "dex" },
  stealth: { key: "ste", ability: "dex" },
  survival: { key: "sur", ability: "wis" },
};

const ALIGNMENT_MAP: Record<string, string> = {
  L: "Lawful",
  N: "Neutral",
  NX: "Neutral",
  NY: "Neutral",
  C: "Chaotic",
  G: "Good",
  E: "Evil",
  U: "Unaligned",
  A: "Any alignment",
};

const KNOWN_DAMAGE_TYPES = new Set([
  "acid",
  "bludgeoning",
  "cold",
  "fire",
  "force",
  "lightning",
  "necrotic",
  "piercing",
  "poison",
  "psychic",
  "radiant",
  "slashing",
  "thunder",
]);

const KNOWN_CONDITIONS = new Set([
  "blinded",
  "charmed",
  "deafened",
  "exhaustion",
  "frightened",
  "grappled",
  "incapacitated",
  "invisible",
  "paralyzed",
  "petrified",
  "poisoned",
  "prone",
  "restrained",
  "stunned",
  "unconscious",
]);

const KNOWN_LANGUAGES = new Set([
  "aarakocra",
  "abyssal",
  "aquan",
  "auran",
  "celestial",
  "common",
  "deep",
  "draconic",
  "druidic",
  "dwarvish",
  "elvish",
  "giant",
  "gith",
  "gnoll",
  "gnomish",
  "goblin",
  "halfling",
  "ignan",
  "infernal",
  "orc",
  "primordial",
  "sylvan",
  "terran",
  "cant",
  "undercommon",
]);

function foundryId(seed: string): string {
  const hash = createHash("sha256").update(seed).digest("hex");
  return hash.slice(0, 16);
}

function parseCrValue(cr: RawMonster["cr"]): number {
  if (cr == null) return 0;
  const raw = typeof cr === "object" ? String(cr.cr ?? "0") : String(cr);
  const trimmed = raw.trim();
  if (trimmed.includes("/")) {
    const [numStr, denStr] = trimmed.split("/");
    const num = Number(numStr);
    const den = Number(denStr);
    if (Number.isFinite(num) && Number.isFinite(den) && den > 0) {
      return num / den;
    }
  }
  const val = Number(trimmed);
  return Number.isFinite(val) ? val : 0;
}

function proficiencyBonusFromCr(cr: number): number {
  if (cr < 5) return 2;
  if (cr < 9) return 3;
  if (cr < 13) return 4;
  if (cr < 17) return 5;
  if (cr < 21) return 6;
  if (cr < 25) return 7;
  if (cr < 29) return 8;
  return 9;
}

function abilityMod(score: number): number {
  return Math.floor((score - 10) / 2);
}

function parseAc(ac: RawMonster["ac"]): number {
  if (!Array.isArray(ac) || ac.length === 0) return 10;
  const first = ac[0];
  if (typeof first === "number") return first;
  if (first && typeof first === "object") {
    const obj = first as Record<string, unknown>;
    if (typeof obj.ac === "number") return obj.ac;
  }
  return 10;
}

function parseHp(hp: RawMonster["hp"]): { value: number; max: number; formula: string } {
  if (!hp || typeof hp !== "object") {
    return { value: 10, max: 10, formula: "" };
  }
  const avg = typeof hp.average === "number" ? hp.average : 10;
  const formula = typeof hp.formula === "string" ? hp.formula : "";
  return { value: avg, max: avg, formula };
}

function parseSpeed(speed: RawMonster["speed"]): Record<string, unknown> {
  const movement: Record<string, unknown> = {
    walk: 0,
    fly: 0,
    swim: 0,
    climb: 0,
    burrow: 0,
    hover: false,
    units: "ft",
  };
  if (!speed || typeof speed !== "object") return movement;

  for (const key of ["walk", "fly", "swim", "climb", "burrow"] as const) {
    const val = speed[key];
    if (typeof val === "number") {
      movement[key] = val;
    } else if (val && typeof val === "object") {
      const num = (val as Record<string, unknown>).number;
      if (typeof num === "number") movement[key] = num;
    }
  }
  if (speed.canHover === true) {
    movement.hover = true;
  }
  return movement;
}

function parseSenses(senses: RawMonster["senses"]): Record<string, unknown> {
  const out: Record<string, unknown> = {
    darkvision: 0,
    blindsight: 0,
    tremorsense: 0,
    truesight: 0,
    units: "ft",
    special: "",
  };
  if (!Array.isArray(senses)) return out;
  const specials: string[] = [];

  for (const entry of senses) {
    const text = stripTags(String(entry ?? ""));
    const dv = text.match(/darkvision\s+(\d+)/i) ?? text.match(/黑暗视觉\s*(\d+)/);
    if (dv && dv[1]) out.darkvision = Number.parseInt(dv[1], 10);

    const bs = text.match(/blindsight\s+(\d+)/i) ?? text.match(/盲视\s*(\d+)/);
    if (bs && bs[1]) out.blindsight = Number.parseInt(bs[1], 10);

    const ts = text.match(/tremorsense\s+(\d+)/i) ?? text.match(/震颤感知\s*(\d+)/);
    if (ts && ts[1]) out.tremorsense = Number.parseInt(ts[1], 10);

    const tr = text.match(/truesight\s+(\d+)/i) ?? text.match(/真实视觉\s*(\d+)/);
    if (tr && tr[1]) out.truesight = Number.parseInt(tr[1], 10);

    if (/\([^)]+\)/.test(text) || /（[^）]+）/.test(text)) {
      specials.push(text);
    }
  }
  if (specials.length > 0) {
    out.special = specials.join("; ");
  }
  out.ranges = {
    darkvision: out.darkvision,
    blindsight: out.blindsight,
    tremorsense: out.tremorsense,
    truesight: out.truesight,
  };
  return out;
}

function parseCreatureType(type: RawMonster["type"]): {
  value: string;
  subtype: string;
  swarm: string;
  custom: string;
} {
  if (!type) return { value: "custom", subtype: "", swarm: "", custom: "" };
  if (typeof type === "string") {
    return { value: type.toLowerCase(), subtype: "", swarm: "", custom: "" };
  }
  const baseType =
    typeof type.type === "string"
      ? type.type.toLowerCase()
      : Array.isArray(type.type?.choose)
        ? String(type.type.choose[0] ?? "custom").toLowerCase()
        : "custom";
  const tags = Array.isArray(type.tags)
    ? type.tags
        .map((t) => (typeof t === "string" ? t : typeof t === "object" && t && "tag" in t ? String((t as { tag: unknown }).tag) : ""))
        .filter(Boolean)
    : [];
  const swarm = type.swarmSize ? (SIZE_TO_DND5E[type.swarmSize.toUpperCase()]?.code ?? "") : "";
  return { value: baseType, subtype: tags.join(", "), swarm, custom: "" };
}

function parseAlignment(alignment: RawMonster["alignment"]): string {
  if (!Array.isArray(alignment) || alignment.length === 0) return "";
  const parts: string[] = [];
  for (const item of alignment) {
    if (typeof item === "string") {
      parts.push(ALIGNMENT_MAP[item.toUpperCase()] ?? item);
    } else if (item && typeof item === "object") {
      const obj = item as Record<string, unknown>;
      if (Array.isArray(obj.alignment)) {
        parts.push(obj.alignment.map((a) => ALIGNMENT_MAP[String(a).toUpperCase()] ?? String(a)).join(" "));
      } else if (typeof obj.special === "string") {
        parts.push(obj.special);
      }
    }
  }
  return parts.filter(Boolean).join(" ").trim();
}

function parseDamageTraitList(raw: unknown[] | undefined): { value: string[]; custom: string } {
  const value = new Set<string>();
  const custom: string[] = [];
  if (!Array.isArray(raw)) return { value: [], custom: "" };

  const visit = (item: unknown): void => {
    if (typeof item === "string") {
      const lower = item.toLowerCase().trim();
      if (KNOWN_DAMAGE_TYPES.has(lower)) {
        value.add(lower);
      } else if (lower) {
        custom.push(item);
      }
      return;
    }
    if (item && typeof item === "object") {
      const obj = item as Record<string, unknown>;
      const nested = obj.resist ?? obj.immune ?? obj.vulnerable;
      const note = typeof obj.note === "string" ? obj.note : "";
      if (Array.isArray(nested)) {
        if (note) {
          custom.push(`${nested.map(String).join(", ")} ${note}`.trim());
        } else {
          for (const sub of nested) visit(sub);
        }
      } else if (typeof obj.special === "string") {
        custom.push(obj.special);
      }
    }
  };

  for (const item of raw) visit(item);
  return { value: Array.from(value), custom: custom.join("; ") };
}

function parseConditionImmunities(raw: unknown[] | undefined): { value: string[]; custom: string } {
  const value = new Set<string>();
  const custom: string[] = [];
  if (!Array.isArray(raw)) return { value: [], custom: "" };

  for (const item of raw) {
    if (typeof item === "string") {
      const lower = item.toLowerCase().trim();
      if (KNOWN_CONDITIONS.has(lower)) value.add(lower);
      else if (lower) custom.push(item);
    } else if (item && typeof item === "object") {
      const obj = item as Record<string, unknown>;
      if (Array.isArray(obj.conditionImmune)) {
        for (const sub of obj.conditionImmune) {
          const lower = String(sub).toLowerCase().trim();
          if (KNOWN_CONDITIONS.has(lower)) value.add(lower);
          else if (lower) custom.push(String(sub));
        }
      }
    }
  }
  return { value: Array.from(value), custom: custom.join("; ") };
}

function parseLanguages(raw: string[] | undefined): { value: string[]; custom: string } {
  const value = new Set<string>();
  const custom: string[] = [];
  if (!Array.isArray(raw)) return { value: [], custom: "" };

  for (const entry of raw) {
    const cleaned = stripTags(String(entry ?? "")).trim();
    if (!cleaned) continue;
    const lower = cleaned.toLowerCase();
    if (lower === "deep speech") {
      value.add("deep");
    } else if (lower === "thieves' cant") {
      value.add("cant");
    } else if (KNOWN_LANGUAGES.has(lower)) {
      value.add(lower);
    } else {
      custom.push(cleaned);
    }
  }
  return { value: Array.from(value), custom: custom.join("; ") };
}

function parseSpellcastingMeta(spellcasting?: RawMonsterSpellcasting[]): {
  ability: string;
  level: number;
  slots: Record<string, { value: number; max: number; override: number }>;
  spellNames: string[];
} {
  const spellNames = extractSpellNames(spellcasting);
  const slots: Record<string, { value: number; max: number; override: number }> = {};
  let ability = "";
  let level = 0;

  if (!Array.isArray(spellcasting) || spellcasting.length === 0) {
    return { ability, level, slots, spellNames };
  }

  for (const sc of spellcasting) {
    if (!ability && typeof sc.ability === "string") {
      ability = sc.ability.toLowerCase();
    }
    const headerText = flattenEntriesToText(sc.headerEntries);
    if (!level) {
      const enLevel = headerText.match(/(\d+)(?:st|nd|rd|th)-level\s+spellcaster/i);
      const zhLevel = headerText.match(/(\d+)\s*级施法者/);
      if (enLevel && enLevel[1]) level = Number.parseInt(enLevel[1], 10);
      else if (zhLevel && zhLevel[1]) level = Number.parseInt(zhLevel[1], 10);
    }
    if (sc.spells && typeof sc.spells === "object") {
      for (const [lvlKey, lvlData] of Object.entries(sc.spells)) {
        const lvlNum = Number.parseInt(lvlKey, 10);
        if (lvlNum >= 1 && lvlNum <= 9 && lvlData && typeof lvlData.slots === "number") {
          slots[`spell${lvlNum}`] = {
            value: lvlData.slots,
            max: lvlData.slots,
            override: lvlData.slots,
          };
        }
      }
    }
  }

  return { ability, level, slots, spellNames };
}

function parseLegendaryCost(name: string, text: string): number {
  const combined = `${name} ${text}`;
  const en = combined.match(/costs\s+(\d+)\s+actions?/i);
  if (en && en[1]) return Number.parseInt(en[1], 10);
  const zh = combined.match(/消耗\s*(\d+)\s*动作/);
  if (zh && zh[1]) return Number.parseInt(zh[1], 10);
  return 1;
}

function parseLimitedUses(name: string): number | null {
  const en = name.match(/(\d+)\s*\/\s*day/i);
  if (en && en[1]) return Number.parseInt(en[1], 10);
  const zh = name.match(/(\d+)\s*\/\s*日/);
  if (zh && zh[1]) return Number.parseInt(zh[1], 10);
  return null;
}

function buildEntryItem(
  monsterKey: string,
  section: "trait" | "action" | "bonus" | "reaction" | "legendary" | "mythic",
  entry: RawMonsterEntry,
  index: number,
): { item: Record<string, unknown>; activitiesCount: number } {
  const rawName = String(entry.name ?? `${section}-${index + 1}`);
  const cleanName = stripTags(rawName).trim();
  const rawText = flattenEntriesToText(entry.entries);
  const htmlDescription = renderEntriesToHtml(entry.entries);

  const attack = parseAttackTag(rawText);
  const hitBonus = parseHitBonus(rawText);
  const damageParts = parseDamageParts(rawText);
  const save = parseSaveInfo(rawText);
  const recharge = parseRecharge(rawName, rawText);
  const limitedUses = parseLimitedUses(rawName);

  const activationType =
    section === "action"
      ? "action"
      : section === "bonus"
        ? "bonus"
        : section === "reaction"
          ? "reaction"
          : section === "legendary"
            ? "legendary"
            : section === "mythic"
              ? "mythic"
              : "";
  const activationCost = section === "legendary" ? parseLegendaryCost(rawName, rawText) : 1;

  const activities: Record<string, unknown> = {};
  let activitiesCount = 0;

  if (attack) {
    const actId = foundryId(`${monsterKey}:${section}:${index}:attack`);
    activities[actId] = {
      _id: actId,
      type: "attack",
      activation: {
        type: activationType || "action",
        value: activationCost,
        condition: "",
      },
      attack: {
        bonus: String(hitBonus ?? 0),
        flat: true,
        type: {
          value: attack.attackType,
          classification: attack.classification,
        },
      },
      damage: {
        includeBase: false,
        parts: damageParts,
      },
    };
    activitiesCount += 1;
  }

  if (save) {
    const actId = foundryId(`${monsterKey}:${section}:${index}:save`);
    activities[actId] = {
      _id: actId,
      type: "save",
      activation: {
        type: activationType || "action",
        value: activationCost,
        condition: "",
      },
      save: {
        ability: [save.ability],
        dc: {
          calculation: "",
          formula: String(save.dc),
        },
      },
      damage: {
        onSave: save.onSave,
        parts: attack ? [] : damageParts,
      },
    };
    activitiesCount += 1;
  }

  // Non-attack, non-save active abilities still get a utility activity so they are actionable in dnd5e 5.x
  if (activitiesCount === 0 && activationType !== "") {
    const actId = foundryId(`${monsterKey}:${section}:${index}:utility`);
    activities[actId] = {
      _id: actId,
      type: "utility",
      activation: {
        type: activationType,
        value: activationCost,
        condition: "",
      },
      roll: {
        formula: "",
        name: "",
      },
    };
    activitiesCount += 1;
  }

  const isWeapon = Boolean(attack && attack.classification === "weapon");
  const itemType = isWeapon ? "weapon" : "feat";
  const img = isWeapon
    ? attack?.attackType === "ranged"
      ? "icons/svg/bow.svg"
      : "icons/svg/sword.svg"
    : save
      ? "icons/svg/fire.svg"
      : section === "reaction"
        ? "icons/svg/shield.svg"
        : "icons/svg/aura.svg";

  const uses: Record<string, unknown> | undefined = recharge
    ? {
        max: "1",
        spent: 0,
        recovery: [
          {
            period: "recharge",
            formula: String(recharge.minRoll),
            type: "recoverAll",
          },
        ],
      }
    : limitedUses !== null
      ? {
          max: String(limitedUses),
          spent: 0,
          recovery: [
            {
              period: "lr",
              type: "recoverAll",
            },
          ],
        }
      : undefined;

  const system: Record<string, unknown> = {
    description: { value: htmlDescription },
    activities,
  };
  if (uses) {
    system.uses = uses;
  }
  if (isWeapon) {
    system.type = {
      value: attack?.attackType === "ranged" ? "simpleR" : "natural",
      baseItem: "",
    };
    system.equipped = true;
    system.proficient = 1;
  } else {
    system.type = {
      value: "monster",
      subtype: section,
    };
  }

  return {
    item: {
      _id: foundryId(`${monsterKey}:${section}:${index}:${cleanName}`),
      name: cleanName,
      type: itemType,
      img,
      system,
    },
    activitiesCount,
  };
}

function buildSpellcastingItem(
  monsterKey: string,
  sc: RawMonsterSpellcasting,
  index: number,
): Record<string, unknown> {
  const name = stripTags(String(sc.name ?? "Spellcasting")).trim();
  const blocks: string[] = [];
  if (sc.headerEntries) blocks.push(renderEntriesToHtml(sc.headerEntries));

  if (Array.isArray(sc.will) && sc.will.length > 0) {
    blocks.push(`<p><strong>At will:</strong> ${sc.will.map((s) => stripTags(flattenEntriesToText(s))).join(", ")}</p>`);
  }
  if (sc.daily && typeof sc.daily === "object") {
    for (const [freq, list] of Object.entries(sc.daily)) {
      const label = freq.replace(/e$/, "/day each").replace(/^(\d+)$/, "$1/day");
      const spells = Array.isArray(list) ? list.map((s) => stripTags(flattenEntriesToText(s))).join(", ") : "";
      if (spells) blocks.push(`<p><strong>${label}:</strong> ${spells}</p>`);
    }
  }
  if (sc.spells && typeof sc.spells === "object") {
    for (const [lvl, data] of Object.entries(sc.spells)) {
      const list = Array.isArray(data?.spells) ? data.spells.map((s) => stripTags(s)).join(", ") : "";
      if (!list) continue;
      const label = lvl === "0" ? "Cantrips (at will)" : `Level ${lvl} (${data.slots ?? 0} slots)`;
      blocks.push(`<p><strong>${label}:</strong> ${list}</p>`);
    }
  }
  if (sc.footerEntries) blocks.push(renderEntriesToHtml(sc.footerEntries));

  return {
    _id: foundryId(`${monsterKey}:spellcasting:${index}:${name}`),
    name,
    type: "feat",
    img: "icons/svg/book.svg",
    system: {
      description: { value: blocks.join("") },
      activities: {},
      type: { value: "monster", subtype: "spellcasting" },
    },
  };
}

export function convertMonsterToDnd5e(
  record: RawMonster,
  options?: ConvertMonsterOptions,
): ConvertedMonster {
  const enName = String(record.ENG_name ?? record.name ?? "Unknown Monster").trim();
  const rawName = String(record.name ?? enName).trim();
  const recordIsChinese = hasCjk(rawName);
  const zhName = recordIsChinese ? rawName : options?.zhName;
  const source = String(record.source ?? "MM").trim();

  const displayName =
    options?.overrides?.name?.trim() ||
    (recordIsChinese ? rawName : zhName ? `${zhName} (${enName})` : enName);

  const rawSize = Array.isArray(record.size) ? String(record.size[0] ?? "M") : String(record.size ?? "M");
  const sizeInfo = SIZE_TO_DND5E[rawSize.toUpperCase()] ?? { code: "med", grid: 1 };

  const cr = options?.overrides?.cr ?? parseCrValue(record.cr);
  const pb = proficiencyBonusFromCr(cr);
  const ac = options?.overrides?.ac ?? parseAc(record.ac);
  const hpParsed = parseHp(record.hp);
  const hpValue = options?.overrides?.hp ?? hpParsed.value;
  const hpFormula = options?.overrides?.hp !== undefined ? "" : hpParsed.formula;

  const scores = {
    str: record.str ?? 10,
    dex: record.dex ?? 10,
    con: record.con ?? 10,
    int: record.int ?? 10,
    wis: record.wis ?? 10,
    cha: record.cha ?? 10,
  };

  const saveKeys = new Set(Object.keys(record.save ?? {}).map((k) => k.toLowerCase()));
  const abilities: Record<string, { value: number; proficient: number }> = {
    str: { value: scores.str, proficient: saveKeys.has("str") ? 1 : 0 },
    dex: { value: scores.dex, proficient: saveKeys.has("dex") ? 1 : 0 },
    con: { value: scores.con, proficient: saveKeys.has("con") ? 1 : 0 },
    int: { value: scores.int, proficient: saveKeys.has("int") ? 1 : 0 },
    wis: { value: scores.wis, proficient: saveKeys.has("wis") ? 1 : 0 },
    cha: { value: scores.cha, proficient: saveKeys.has("cha") ? 1 : 0 },
  };

  const skills: Record<string, { value: number; ability: string }> = {};
  if (record.skill && typeof record.skill === "object") {
    for (const [skillName, bonusRaw] of Object.entries(record.skill)) {
      const mapping = SKILL_TO_DND5E[skillName.toLowerCase()];
      if (!mapping) continue;
      const bonus = Number.parseInt(String(bonusRaw), 10);
      const baseMod = abilityMod(scores[mapping.ability]);
      const profLevel = Number.isFinite(bonus) && bonus >= baseMod + pb * 2 ? 2 : 1;
      skills[mapping.key] = { value: profLevel, ability: mapping.ability };
    }
  }

  const spellMeta = parseSpellcastingMeta(record.spellcasting);
  const movement = parseSpeed(record.speed);
  const senses = parseSenses(record.senses);
  const creatureType = parseCreatureType(record.type);
  const alignment = parseAlignment(record.alignment);

  const traits = {
    size: sizeInfo.code,
    languages: parseLanguages(record.languages),
    dr: parseDamageTraitList(record.resist),
    di: parseDamageTraitList(record.immune),
    ci: parseConditionImmunities(record.conditionImmune),
    dv: parseDamageTraitList(record.vulnerable),
  };

  const biographyLines: string[] = [
    `<p><strong>Source:</strong> ${source} (5e.tools)</p>`,
  ];
  if (zhName && enName !== zhName) {
    biographyLines.push(`<p><strong>English Name:</strong> ${enName}</p>`);
  }

  const attributes: Record<string, unknown> = {
    ac: { flat: ac, calc: "flat" },
    hp: { value: hpValue, max: hpValue, formula: hpFormula },
    movement,
    senses,
  };
  if (spellMeta.ability) {
    attributes.spellcasting = spellMeta.ability;
  }
  if (spellMeta.level > 0) {
    attributes.spell = { level: spellMeta.level };
  }

  const system: Record<string, unknown> = {
    abilities,
    attributes,
    details: {
      cr,
      type: creatureType,
      alignment,
      biography: { value: biographyLines.join("") },
    },
    traits,
    skills,
  };

  if (Object.keys(spellMeta.slots).length > 0) {
    system.spells = spellMeta.slots;
  }

  if (Array.isArray(record.legendary) && record.legendary.length > 0) {
    const legCount = record.legendaryActions ?? 3;
    system.resources = {
      legact: { value: legCount, max: legCount },
    };
  }

  const monsterKey = `${enName.toLowerCase()}:${source.toLowerCase()}`;
  const itemsData: Record<string, unknown>[] = [];
  let activitiesCount = 0;

  const sections: Array<["trait" | "action" | "bonus" | "reaction" | "legendary" | "mythic", RawMonsterEntry[] | undefined]> = [
    ["trait", record.trait],
    ["action", record.action],
    ["bonus", record.bonus],
    ["reaction", record.reaction],
    ["legendary", record.legendary],
    ["mythic", record.mythic],
  ];

  for (const [sectionName, list] of sections) {
    if (!Array.isArray(list)) continue;
    for (let i = 0; i < list.length; i++) {
      const entry = list[i];
      if (!entry) continue;
      const built = buildEntryItem(monsterKey, sectionName, entry, i);
      itemsData.push(built.item);
      activitiesCount += built.activitiesCount;
    }
  }

  if (Array.isArray(record.spellcasting)) {
    for (let i = 0; i < record.spellcasting.length; i++) {
      const sc = record.spellcasting[i];
      if (!sc) continue;
      itemsData.push(buildSpellcastingItem(monsterKey, sc, i));
    }
  }

  const actorData: Record<string, unknown> = {
    name: displayName,
    type: "npc",
    img: "icons/svg/mystery-man.svg",
    prototypeToken: {
      name: displayName,
      actorLink: false,
      disposition: -1,
      width: sizeInfo.grid,
      height: sizeInfo.grid,
      texture: {
        src: "icons/svg/mystery-man.svg",
      },
    },
    system,
  };

  const summary = {
    name: displayName,
    enName,
    ...(zhName ? { zhName } : {}),
    source,
    cr,
    hp: hpValue,
    ac,
    itemCount: itemsData.length,
    activitiesCount,
    spellNames: spellMeta.spellNames,
  };

  return { actorData, itemsData, summary };
}
