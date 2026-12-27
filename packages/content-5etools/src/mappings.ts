import { toSlugIdentifier } from "./ids.js";
import type { Ruleset } from "./types.js";

export interface CanonicalClassMeta {
  identifier: string;
  enName: string;
  zhNames: readonly string[];
  fileName: string;
  defaultPrimaryAbility: { value: string[]; all: boolean };
  icon: string;
}

export const CANONICAL_CLASSES: readonly CanonicalClassMeta[] = [
  {
    identifier: "barbarian",
    enName: "Barbarian",
    zhNames: ["野蛮人"],
    fileName: "class-barbarian.json",
    defaultPrimaryAbility: { value: ["str"], all: true },
    icon: "icons/svg/combat.svg",
  },
  {
    identifier: "bard",
    enName: "Bard",
    zhNames: ["吟游诗人"],
    fileName: "class-bard.json",
    defaultPrimaryAbility: { value: ["cha"], all: true },
    icon: "icons/svg/sound.svg",
  },
  {
    identifier: "cleric",
    enName: "Cleric",
    zhNames: ["牧师"],
    fileName: "class-cleric.json",
    defaultPrimaryAbility: { value: ["wis"], all: true },
    icon: "icons/svg/angel.svg",
  },
  {
    identifier: "druid",
    enName: "Druid",
    zhNames: ["德鲁伊"],
    fileName: "class-druid.json",
    defaultPrimaryAbility: { value: ["wis"], all: true },
    icon: "icons/svg/oak.svg",
  },
  {
    identifier: "fighter",
    enName: "Fighter",
    zhNames: ["战士"],
    fileName: "class-fighter.json",
    defaultPrimaryAbility: { value: ["str", "dex"], all: false },
    icon: "icons/svg/sword.svg",
  },
  {
    identifier: "monk",
    enName: "Monk",
    zhNames: ["武僧"],
    fileName: "class-monk.json",
    defaultPrimaryAbility: { value: ["dex", "wis"], all: true },
    icon: "icons/svg/aura.svg",
  },
  {
    identifier: "paladin",
    enName: "Paladin",
    zhNames: ["圣武士", "圣骑士"],
    fileName: "class-paladin.json",
    defaultPrimaryAbility: { value: ["str", "cha"], all: true },
    icon: "icons/svg/shield.svg",
  },
  {
    identifier: "ranger",
    enName: "Ranger",
    zhNames: ["游侠"],
    fileName: "class-ranger.json",
    defaultPrimaryAbility: { value: ["dex", "wis"], all: true },
    icon: "icons/svg/target.svg",
  },
  {
    identifier: "rogue",
    enName: "Rogue",
    zhNames: ["游荡者", "盗贼"],
    fileName: "class-rogue.json",
    defaultPrimaryAbility: { value: ["dex"], all: true },
    icon: "icons/svg/daze.svg",
  },
  {
    identifier: "sorcerer",
    enName: "Sorcerer",
    zhNames: ["术士"],
    fileName: "class-sorcerer.json",
    defaultPrimaryAbility: { value: ["cha"], all: true },
    icon: "icons/svg/fire.svg",
  },
  {
    identifier: "warlock",
    enName: "Warlock",
    zhNames: ["邪术师", "契术师", "魔契师"],
    fileName: "class-warlock.json",
    defaultPrimaryAbility: { value: ["cha"], all: true },
    icon: "icons/svg/eye.svg",
  },
  {
    identifier: "wizard",
    enName: "Wizard",
    zhNames: ["法师"],
    fileName: "class-wizard.json",
    defaultPrimaryAbility: { value: ["int"], all: true },
    icon: "icons/svg/book.svg",
  },
  {
    identifier: "artificer",
    enName: "Artificer",
    zhNames: ["奇械师"],
    fileName: "class-artificer.json",
    defaultPrimaryAbility: { value: ["int"], all: true },
    icon: "icons/svg/LIGHTNING.svg".toLowerCase(),
  },
];

const CLASS_LOOKUP = new Map<string, CanonicalClassMeta>();
for (const meta of CANONICAL_CLASSES) {
  CLASS_LOOKUP.set(meta.identifier, meta);
  CLASS_LOOKUP.set(meta.enName.toLowerCase(), meta);
  for (const zh of meta.zhNames) {
    CLASS_LOOKUP.set(zh, meta);
  }
}

export function lookupCanonicalClass(query: string): CanonicalClassMeta | null {
  const trimmed = String(query ?? "").trim();
  if (!trimmed) return null;
  return (
    CLASS_LOOKUP.get(trimmed) ??
    CLASS_LOOKUP.get(trimmed.toLowerCase()) ??
    CLASS_LOOKUP.get(toSlugIdentifier(trimmed)) ??
    null
  );
}

export function resolveClassIdentifier(nameOrRecord: string | { ENG_name?: string; name?: string }): string {
  if (typeof nameOrRecord === "string") {
    const known = lookupCanonicalClass(nameOrRecord);
    return known ? known.identifier : toSlugIdentifier(nameOrRecord);
  }
  const en = String(nameOrRecord.ENG_name ?? "").trim();
  const raw = String(nameOrRecord.name ?? "").trim();
  const known = lookupCanonicalClass(en) ?? lookupCanonicalClass(raw);
  if (known) return known.identifier;
  return toSlugIdentifier(en || raw);
}

export const ABILITY_TO_KEY: Readonly<Record<string, "str" | "dex" | "con" | "int" | "wis" | "cha">> = {
  str: "str",
  strength: "str",
  力量: "str",
  dex: "dex",
  dexterity: "dex",
  敏捷: "dex",
  con: "con",
  constitution: "con",
  体质: "con",
  int: "int",
  intelligence: "int",
  智力: "int",
  wis: "wis",
  wisdom: "wis",
  感知: "wis",
  cha: "cha",
  charisma: "cha",
  魅力: "cha",
};

export function mapAbilityKey(raw: string): "str" | "dex" | "con" | "int" | "wis" | "cha" | null {
  const clean = String(raw ?? "").trim().toLowerCase();
  return ABILITY_TO_KEY[clean] ?? null;
}

export const SKILL_NAME_TO_KEY: Readonly<Record<string, string>> = {
  // English
  acrobatics: "acr",
  acr: "acr",
  "animal handling": "ani",
  "animal-handling": "ani",
  ani: "ani",
  arcana: "arc",
  arc: "arc",
  athletics: "ath",
  ath: "ath",
  deception: "dec",
  dec: "dec",
  history: "his",
  his: "his",
  insight: "ins",
  ins: "ins",
  intimidation: "itm",
  itm: "itm",
  investigation: "inv",
  inv: "inv",
  medicine: "med",
  med: "med",
  nature: "nat",
  nat: "nat",
  perception: "prc",
  prc: "prc",
  performance: "prf",
  prf: "prf",
  persuasion: "per",
  per: "per",
  religion: "rel",
  rel: "rel",
  "sleight of hand": "slt",
  "sleight-of-hand": "slt",
  slt: "slt",
  stealth: "ste",
  ste: "ste",
  survival: "sur",
  sur: "sur",
  // Chinese (PHB 2014 / XPHB 2024 / kiwee variants)
  特技: "acr",
  杂技: "acr",
  驯兽: "ani",
  奥秘: "arc",
  运动: "ath",
  欺瞒: "dec",
  欺骗: "dec",
  历史: "his",
  洞悉: "ins",
  洞察: "ins",
  察言观色: "ins",
  威吓: "itm",
  调查: "inv",
  医疗: "med",
  医药: "med",
  医术: "med",
  自然: "nat",
  察觉: "prc",
  感知察觉: "prc",
  表演: "prf",
  游说: "per",
  说服: "per",
  宗教: "rel",
  巧手: "slt",
  手法: "slt",
  隐匿: "ste",
  潜行: "ste",
  求生: "sur",
  生存: "sur",
};

export const ALL_SKILL_TRAITS: readonly string[] = [
  "skills:acr",
  "skills:ani",
  "skills:arc",
  "skills:ath",
  "skills:dec",
  "skills:his",
  "skills:ins",
  "skills:itm",
  "skills:inv",
  "skills:med",
  "skills:nat",
  "skills:prc",
  "skills:prf",
  "skills:per",
  "skills:rel",
  "skills:slt",
  "skills:ste",
  "skills:sur",
];

export function mapSkillToTrait(raw: string): string | null {
  const cleaned = String(raw ?? "")
    .replace(/\{@skill\s+([^|}]+)(?:\|[^}]*)?\}/gi, "$1")
    .trim()
    .toLowerCase();
  if (!cleaned) return null;
  if (cleaned === "*" || cleaned === "any" || cleaned === "skills:*") return "skills:*";
  if (cleaned.startsWith("skills:")) {
    const sub = cleaned.slice("skills:".length);
    const mapped = SKILL_NAME_TO_KEY[sub];
    return mapped ? `skills:${mapped}` : null;
  }
  const key = SKILL_NAME_TO_KEY[cleaned];
  return key ? `skills:${key}` : null;
}

const ARMOR_MAP: Readonly<Record<string, string>> = {
  light: "armor:lgt",
  lgt: "armor:lgt",
  "light armor": "armor:lgt",
  轻甲: "armor:lgt",
  medium: "armor:med",
  med: "armor:med",
  "medium armor": "armor:med",
  中甲: "armor:med",
  heavy: "armor:hvy",
  hvy: "armor:hvy",
  "heavy armor": "armor:hvy",
  重甲: "armor:hvy",
  shield: "armor:shl",
  shields: "armor:shl",
  shl: "armor:shl",
  盾牌: "armor:shl",
  盾: "armor:shl",
};

export function mapArmorToTrait(raw: unknown): string | null {
  if (!raw) return null;
  if (typeof raw === "object") {
    const obj = raw as Record<string, unknown>;
    if (typeof obj.proficiency === "string") return mapArmorToTrait(obj.proficiency);
    if (typeof obj.full === "string") return mapArmorToTrait(obj.full);
    return null;
  }
  const cleaned = String(raw)
    .replace(/\{@item\s+([^|}]+)(?:\|[^}]*)?\}/gi, "$1")
    .trim()
    .toLowerCase();
  return ARMOR_MAP[cleaned] ?? null;
}

const WEAPON_MAP: Readonly<Record<string, string>> = {
  simple: "weapon:sim",
  "simple weapons": "weapon:sim",
  "simple weapon": "weapon:sim",
  sim: "weapon:sim",
  简易: "weapon:sim",
  简易武器: "weapon:sim",
  martial: "weapon:mar",
  "martial weapons": "weapon:mar",
  "martial weapon": "weapon:mar",
  mar: "weapon:mar",
  军用: "weapon:mar",
  军用武器: "weapon:mar",
  // Specific weapons
  club: "weapon:sim:club",
  短棍: "weapon:sim:club",
  木棒: "weapon:sim:club",
  dagger: "weapon:sim:dagger",
  daggers: "weapon:sim:dagger",
  匕首: "weapon:sim:dagger",
  dart: "weapon:sim:dart",
  darts: "weapon:sim:dart",
  飞镖: "weapon:sim:dart",
  javelin: "weapon:sim:javelin",
  javelins: "weapon:sim:javelin",
  标枪: "weapon:sim:javelin",
  mace: "weapon:sim:mace",
  maces: "weapon:sim:mace",
  硬头锤: "weapon:sim:mace",
  quarterstaff: "weapon:sim:quarterstaff",
  quarterstaffs: "weapon:sim:quarterstaff",
  quarterstaves: "weapon:sim:quarterstaff",
  长棍: "weapon:sim:quarterstaff",
  长杖: "weapon:sim:quarterstaff",
  sickle: "weapon:sim:sickle",
  sickles: "weapon:sim:sickle",
  镰刀: "weapon:sim:sickle",
  spear: "weapon:sim:spear",
  spears: "weapon:sim:spear",
  矛: "weapon:sim:spear",
  "light crossbow": "weapon:sim:lightcrossbow",
  "light crossbows": "weapon:sim:lightcrossbow",
  轻弩: "weapon:sim:lightcrossbow",
  shortbow: "weapon:sim:shortbow",
  shortbows: "weapon:sim:shortbow",
  短弓: "weapon:sim:shortbow",
  sling: "weapon:sim:sling",
  slings: "weapon:sim:sling",
  投石索: "weapon:sim:sling",
  "light hammer": "weapon:sim:lighthammer",
  轻锤: "weapon:sim:lighthammer",
  handaxe: "weapon:sim:handaxe",
  手斧: "weapon:sim:handaxe",
  "hand crossbow": "weapon:mar:handcrossbow",
  "hand crossbows": "weapon:mar:handcrossbow",
  手弩: "weapon:mar:handcrossbow",
  longsword: "weapon:mar:longsword",
  longswords: "weapon:mar:longsword",
  长剑: "weapon:mar:longsword",
  rapier: "weapon:mar:rapier",
  rapiers: "weapon:mar:rapier",
  刺剑: "weapon:mar:rapier",
  shortsword: "weapon:mar:shortsword",
  shortswords: "weapon:mar:shortsword",
  短剑: "weapon:mar:shortsword",
  scimitar: "weapon:mar:scimitar",
  scimitars: "weapon:mar:scimitar",
  弯刀: "weapon:mar:scimitar",
  longbow: "weapon:mar:longbow",
  longbows: "weapon:mar:longbow",
  长弓: "weapon:mar:longbow",
  battleaxe: "weapon:mar:battleaxe",
  战斧: "weapon:mar:battleaxe",
  warhammer: "weapon:mar:warhammer",
  战锤: "weapon:mar:warhammer",
  greatsword: "weapon:mar:greatsword",
  巨剑: "weapon:mar:greatsword",
  greataxe: "weapon:mar:greataxe",
  巨斧: "weapon:mar:greataxe",
  whip: "weapon:mar:whip",
  鞭: "weapon:mar:whip",
  blowgun: "weapon:mar:blowgun",
  吹箭筒: "weapon:mar:blowgun",
};

export function mapWeaponToTrait(raw: unknown): string | null {
  if (!raw) return null;
  if (typeof raw === "object") {
    const obj = raw as Record<string, unknown>;
    if (typeof obj.proficiency === "string") return mapWeaponToTrait(obj.proficiency);
    return null;
  }
  const str = String(raw);
  // Extract {@item name|source|label} first segment
  const itemMatch = str.match(/\{@item\s+([^|}]+)(?:\|[^}]*)?\}/i);
  const candidate = (itemMatch?.[1] ?? str)
    .replace(/\{@filter\s+([^|}]+)(?:\|[^}]*)?\}/gi, "$1")
    .trim()
    .toLowerCase();
  if (WEAPON_MAP[candidate]) return WEAPON_MAP[candidate]!;
  // Check substring for complex descriptions like "martial weapons that have the Finesse or Light property"
  if (candidate.includes("简易") || /\bsimple\b/.test(candidate)) return "weapon:sim";
  if ((candidate.includes("军用") || /\bmartial\b/.test(candidate)) && !candidate.includes("轻型") && !candidate.includes("finesse")) {
    return "weapon:mar";
  }
  return null;
}

const TOOL_MAP: Readonly<Record<string, string>> = {
  "thieves' tools": "tool:thief",
  "thieves tools": "tool:thief",
  thief: "tool:thief",
  盗贼工具: "tool:thief",
  "herbalism kit": "tool:herb",
  herb: "tool:herb",
  草药工具: "tool:herb",
  草药师工具: "tool:herb",
  "tinker's tools": "tool:art:tinker",
  "tinkers tools": "tool:art:tinker",
  修补工具: "tool:art:tinker",
  "alchemist's supplies": "tool:art:alchemist",
  炼金工具: "tool:art:alchemist",
  "brewer's supplies": "tool:art:brewer",
  酿酒工具: "tool:art:brewer",
  "calligrapher's supplies": "tool:art:calligrapher",
  书法工具: "tool:art:calligrapher",
  "mason's tools": "tool:art:mason",
  石匠工具: "tool:art:mason",
  "smith's tools": "tool:art:smith",
  铁匠工具: "tool:art:smith",
  "artisan's tools": "tool:art:*",
  工匠工具: "tool:art:*",
  "musical instrument": "tool:music:*",
  "musical instruments": "tool:music:*",
  乐器: "tool:music:*",
  "gaming set": "tool:game:*",
  游戏组: "tool:game:*",
  赌具: "tool:game:*",
};

export function mapToolEntry(raw: unknown): { grants: string[]; choices: Array<{ count: number; pool: string[] }> } {
  const grants: string[] = [];
  const choices: Array<{ count: number; pool: string[] }> = [];
  if (!raw) return { grants, choices };

  if (typeof raw === "object" && !Array.isArray(raw)) {
    const obj = raw as Record<string, unknown>;
    for (const [k, v] of Object.entries(obj)) {
      if (k === "anyArtisansTool" && typeof v === "number" && v > 0) {
        choices.push({ count: v, pool: ["tool:art:*"] });
      } else if (k === "anyMusicalInstrument" && typeof v === "number" && v > 0) {
        choices.push({ count: v, pool: ["tool:music:*"] });
      } else if (k === "anyGamingSet" && typeof v === "number" && v > 0) {
        choices.push({ count: v, pool: ["tool:game:*"] });
      } else if (v === true) {
        const mapped = TOOL_MAP[k.toLowerCase()];
        if (mapped && !mapped.endsWith(":*")) grants.push(mapped);
        else if (mapped) choices.push({ count: 1, pool: [mapped] });
      }
    }
    return { grants, choices };
  }

  const text = String(raw);
  const itemMatch = text.match(/\{@item\s+([^|}]+)(?:\|[^}]*)?\}/i);
  const candidate = (itemMatch?.[1] ?? text).trim().toLowerCase();

  if (TOOL_MAP[candidate]) {
    const mapped = TOOL_MAP[candidate]!;
    if (mapped.endsWith(":*")) {
      choices.push({ count: 1, pool: [mapped] });
    } else {
      grants.push(mapped);
    }
    return { grants, choices };
  }

  if (candidate.includes("盗贼工具") || candidate.includes("thieves")) {
    grants.push("tool:thief");
  } else if (candidate.includes("草药") || candidate.includes("herbalism")) {
    grants.push("tool:herb");
  } else if (candidate.includes("修补工具") || candidate.includes("tinker")) {
    grants.push("tool:art:tinker");
  } else if (candidate.includes("乐器") || candidate.includes("musical instrument")) {
    const threeMatch = /three|三|3/i.test(candidate);
    choices.push({ count: threeMatch ? 3 : 1, pool: ["tool:music:*"] });
  } else if (candidate.includes("工匠工具") || candidate.includes("artisan")) {
    choices.push({ count: 1, pool: ["tool:art:*"] });
  }

  return { grants, choices };
}

export const SPELL_SCHOOL_MAP: Readonly<Record<string, string>> = {
  A: "abj",
  abj: "abj",
  abjuration: "abj",
  防护: "abj",
  C: "con",
  con: "con",
  conjuration: "con",
  咒法: "con",
  D: "div",
  div: "div",
  divination: "div",
  预言: "div",
  E: "enc",
  enc: "enc",
  enchantment: "enc",
  惑控: "enc",
  附魔: "enc",
  V: "evo",
  evo: "evo",
  evocation: "evo",
  塑能: "evo",
  I: "ill",
  ill: "ill",
  illusion: "ill",
  幻术: "ill",
  N: "nec",
  nec: "nec",
  necromancy: "nec",
  死灵: "nec",
  T: "trs",
  trs: "trs",
  transmutation: "trs",
  变化: "trs",
};

export function mapSpellSchool(raw: string | undefined): string {
  const clean = String(raw ?? "").trim();
  if (!clean) return "evo";
  return SPELL_SCHOOL_MAP[clean] ?? SPELL_SCHOOL_MAP[clean.toUpperCase()] ?? SPELL_SCHOOL_MAP[clean.toLowerCase()] ?? "evo";
}

export const DAMAGE_TYPE_MAP: Readonly<Record<string, string>> = {
  acid: "acid",
  bludgeoning: "bludgeoning",
  cold: "cold",
  fire: "fire",
  force: "force",
  lightning: "lightning",
  necrotic: "necrotic",
  piercing: "piercing",
  poison: "poison",
  psychic: "psychic",
  radiant: "radiant",
  slashing: "slashing",
  thunder: "thunder",
  healing: "healing",
  // Chinese
  强酸: "acid",
  酸液: "acid",
  钝击: "bludgeoning",
  冷冻: "cold",
  寒冷: "cold",
  火焰: "fire",
  力场: "force",
  闪电: "lightning",
  暗蚀: "necrotic",
  黯蚀: "necrotic",
  穿刺: "piercing",
  毒素: "poison",
  心灵: "psychic",
  光耀: "radiant",
  挥砍: "slashing",
  雷鸣: "thunder",
};

const RULESET_2024_SOURCES = new Set(["XPHB", "XDMG", "XMM", "EFA", "FRHOF", "FRAIF", "RHW", "AU"]);

export function is2024Source(source: string | undefined): boolean {
  return RULESET_2024_SOURCES.has(String(source ?? "").trim().toUpperCase());
}

export function inferRulesetFromRecord(record: { source?: string; edition?: string; srd52?: boolean; basicRules2024?: boolean }): Ruleset {
  const edition = String(record?.edition ?? "").trim().toLowerCase();
  if (edition === "one") return "2024";
  if (edition === "classic") return "2014";
  if (record?.srd52 === true || record?.basicRules2024 === true) return "2024";
  const src = String(record?.source ?? "").trim().toUpperCase();
  if (RULESET_2024_SOURCES.has(src)) return "2024";
  return "2014";
}

export function matchesRuleset(
  record: { source?: string; edition?: string; srd52?: boolean; basicRules2024?: boolean },
  ruleset: Ruleset | undefined,
): boolean {
  if (!ruleset) return true;
  return inferRulesetFromRecord(record) === ruleset;
}

export function mapCasterProgression(raw: string | undefined): "full" | "half" | "third" | "pact" | "none" {
  const clean = String(raw ?? "").trim().toLowerCase();
  if (clean === "full") return "full";
  if (clean === "1/2" || clean === "half" || clean === "artificer") return "half";
  if (clean === "1/3" || clean === "third") return "third";
  if (clean === "pact") return "pact";
  return "none";
}

export function maxSpellSlotLevelForProgression(
  progression: "full" | "half" | "third" | "pact" | "none",
  maxLevel: number,
  ruleset: Ruleset,
  classIdentifier?: string,
): number {
  const lvl = Math.max(1, Math.min(20, Math.floor(maxLevel)));
  if (progression === "none") return -1;
  if (progression === "full") {
    return Math.min(9, Math.ceil(lvl / 2));
  }
  if (progression === "half") {
    if (ruleset === "2014" && lvl < 2 && classIdentifier !== "artificer") {
      return -1;
    }
    const effectiveCasterLevel = Math.ceil(lvl / 2);
    return Math.min(5, Math.ceil(effectiveCasterLevel / 2));
  }
  if (progression === "third") {
    if (lvl < 3) return -1;
    const effectiveCasterLevel = Math.ceil(lvl / 3);
    return Math.min(4, Math.ceil(effectiveCasterLevel / 2));
  }
  if (progression === "pact") {
    // Warlocks also pick Lv 6-9 Mystic Arcanum spells from the Warlock spell list at Lv 11/13/15/17
    return Math.min(9, Math.ceil(lvl / 2));
  }
  return -1;
}
