import { createHash } from "node:crypto";

const BASE62_ALPHABET = "0123456789abcdefghijklmnopqrstuvwxyzABCDEFGHIJKLMNOPQRSTUVWXYZ";
const BASE62_RADIX = 62n;
const BASE62_MOD = 62n ** 16n;

export const FOUNDRY_ID_RE = /^[0-9a-zA-Z]{16}$/;
export const MODULE_SLUG_RE = /^[a-z0-9][a-z0-9_-]*$/;

/**
 * Deterministically derives a 16-character strictly alphanumeric `[0-9a-zA-Z]{16}` ID
 * compatible with Foundry VTT v13 and `mt-foundry-compat`'s LevelDB `KEY_RE`.
 */
export function deterministicId(seed: string): string {
  const hex = createHash("sha256").update(String(seed)).digest("hex");
  let value = BigInt(`0x${hex}`) % BASE62_MOD;
  const chars = new Array<string>(16);
  for (let i = 15; i >= 0; i--) {
    const rem = Number(value % BASE62_RADIX);
    chars[i] = BASE62_ALPHABET[rem]!;
    value /= BASE62_RADIX;
  }
  return chars.join("");
}

const KNOWN_ZH_TO_SLUG: Readonly<Record<string, string>> = {
  野蛮人: "barbarian",
  吟游诗人: "bard",
  牧师: "cleric",
  德鲁伊: "druid",
  战士: "fighter",
  武僧: "monk",
  圣武士: "paladin",
  游侠: "ranger",
  游荡者: "rogue",
  盗贼: "rogue",
  术士: "sorcerer",
  魔契师: "warlock",
  邪术师: "warlock",
  契术师: "warlock",
  圣骑士: "paladin",
  法师: "wizard",
  奇械师: "artificer",
  特技: "acrobatics",
  杂技: "acrobatics",
  驯兽: "animal-handling",
  奥秘: "arcana",
  运动: "athletics",
  欺瞒: "deception",
  历史: "history",
  洞悉: "insight",
  威吓: "intimidation",
  调查: "investigation",
  医疗: "medicine",
  医药: "medicine",
  自然: "nature",
  察觉: "perception",
  表演: "performance",
  游说: "persuasion",
  宗教: "religion",
  巧手: "sleight-of-hand",
  隐匿: "stealth",
  求生: "survival",
  属性值提升: "ability-score-improvement",
  传奇恩惠: "epic-boon",
  施法: "spellcasting",
  契约魔法: "pact-magic",
  引导神力: "channel-divinity",
  回气: "second-wind",
  动作如潮: "action-surge",
  额外攻击: "extra-attack",
  不屈: "indomitable",
  战斗风格: "fighting-style",
  武器精通: "weapon-mastery",
  战斗大师: "battle-master",
  勇士: "champion",
  奥法骑士: "eldritch-knight",
  生命领域: "life-domain",
  生命: "life-domain",
  光明领域: "light-domain",
  诡术领域: "trickery-domain",
  战争领域: "war-domain",
};

/**
 * Converts an English, bilingual, or Chinese identifier/title into a clean lowercase
 * kebab-case slug (`^[a-z0-9]+(?:-[a-z0-9]+)*$`) suitable for `system.identifier`.
 */
export function toSlugIdentifier(text: string): string {
  const trimmed = String(text ?? "").trim();
  if (!trimmed) return "item";

  const exactKnown = KNOWN_ZH_TO_SLUG[trimmed];
  if (exactKnown) return exactKnown;

  // Normalize full-width digits/letters & strip accents
  const normalized = trimmed
    .normalize("NFKD")
    .replace(/[\u0300-\u036f]/g, "")
    .replace(/['’`]/g, "")
    .replace(/([a-z0-9])([A-Z])/g, "$1-$2");

  const asciiSlug = normalized
    .toLowerCase()
    .replace(/[^a-z0-9]+/g, "-")
    .replace(/^-+|-+$/g, "")
    .replace(/-{2,}/g, "-");

  if (asciiSlug && /[a-z]/.test(asciiSlug)) {
    return asciiSlug;
  }

  // Pure CJK or numeric-only fallback: check substring matches or generate deterministic slug
  for (const [zh, slug] of Object.entries(KNOWN_ZH_TO_SLUG)) {
    if (trimmed === zh) return slug;
  }

  const hashSuffix = createHash("sha256").update(trimmed).digest("hex").slice(0, 8);
  return asciiSlug ? `id-${asciiSlug}-${hashSuffix}` : `zh-${hashSuffix}`;
}
