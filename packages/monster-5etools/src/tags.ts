import type { RawMonsterSpellcasting } from "./types.js";

export interface ParsedAttack {
  attackType: "melee" | "ranged";
  classification: "weapon" | "spell";
  isDual: boolean;
}

export interface ParsedDamagePart {
  number: number | null;
  denomination: number | null;
  bonus: string;
  types: string[];
}

export interface ParsedSave {
  dc: number;
  ability: string;
  onSave: "half" | "none";
}

export interface ParsedRecharge {
  minRoll: number;
}

const VALID_ATK_CODES = new Set(["mw", "rw", "ms", "rs", "m", "r", "a", "aw", "as"]);

const DAMAGE_TYPE_MAP: Record<string, string> = {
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
  // Chinese damage types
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

const ABILITY_MAP: Record<string, string> = {
  strength: "str",
  dexterity: "dex",
  constitution: "con",
  intelligence: "int",
  wisdom: "wis",
  charisma: "cha",
  str: "str",
  dex: "dex",
  con: "con",
  int: "int",
  wis: "wis",
  cha: "cha",
  力量: "str",
  敏捷: "dex",
  体质: "con",
  智力: "int",
  感知: "wis",
  魅力: "cha",
};

export function hasCjk(value: string): boolean {
  return /[\u3400-\u9fff]/.test(value);
}

export function flattenEntriesToText(entries: unknown): string {
  if (entries == null) return "";
  if (typeof entries === "string") return entries;
  if (Array.isArray(entries)) {
    return entries.map((e) => flattenEntriesToText(e)).filter(Boolean).join("\n");
  }
  if (typeof entries === "object") {
    const obj = entries as Record<string, unknown>;
    const parts: string[] = [];
    if (typeof obj.name === "string") parts.push(obj.name);
    if (obj.entry != null) parts.push(flattenEntriesToText(obj.entry));
    if (obj.entries != null) parts.push(flattenEntriesToText(obj.entries));
    if (obj.items != null) parts.push(flattenEntriesToText(obj.items));
    return parts.filter(Boolean).join("\n");
  }
  return String(entries);
}

export function checkTextTagIntegrity(text: string): string | null {
  // Check for unclosed {@ tag
  let idx = text.indexOf("{@");
  while (idx !== -1) {
    const close = text.indexOf("}", idx + 2);
    if (close === -1) {
      return `Unclosed 5e.tools tag starting at offset ${idx}`;
    }
    const inner = text.slice(idx + 2, close);
    const spaceIdx = inner.indexOf(" ");
    const tag = (spaceIdx === -1 ? inner : inner.slice(0, spaceIdx)).trim();
    const arg = spaceIdx === -1 ? "" : inner.slice(spaceIdx + 1).trim();

    if (tag === "atk" || tag === "atkr") {
      const codes = arg
        .split(",")
        .map((c) => c.trim().toLowerCase())
        .filter(Boolean);
      if (codes.length === 0 || codes.some((c) => !VALID_ATK_CODES.has(c))) {
        return `Malformed {@${tag} ${arg}} tag`;
      }
    } else if (tag === "hit") {
      if (!/^[+-]?\d+$/.test(arg)) {
        return `Malformed {@hit ${arg}} tag`;
      }
    } else if (tag === "dc") {
      const dcNum = arg.split("|")[0]?.trim() ?? "";
      if (!/^\d+$/.test(dcNum)) {
        return `Malformed {@dc ${arg}} tag`;
      }
    }
    idx = text.indexOf("{@", close + 1);
  }
  return null;
}

export function parseAttackTag(text: string): ParsedAttack | null {
  const match = text.match(/\{@atkr?\s+([^}]+)\}/i);
  if (match && match[1]) {
    const codes = match[1]
      .split(",")
      .map((c) => c.trim().toLowerCase())
      .filter(Boolean);
    const primary = codes[0] ?? "mw";
    const attackType: "melee" | "ranged" = primary.startsWith("r") ? "ranged" : "melee";
    const classification: "weapon" | "spell" = primary.endsWith("s") ? "spell" : "weapon";
    return {
      attackType,
      classification,
      isDual: codes.length > 1,
    };
  }

  // Plain-text fallback
  if (/\bMelee\s+Weapon\s+Attack\b/i.test(text) || /近战武器攻击/.test(text)) {
    return { attackType: "melee", classification: "weapon", isDual: false };
  }
  if (/\bRanged\s+Weapon\s+Attack\b/i.test(text) || /远程武器攻击/.test(text)) {
    return { attackType: "ranged", classification: "weapon", isDual: false };
  }
  if (/\bMelee\s+Spell\s+Attack\b/i.test(text) || /近战法术攻击/.test(text)) {
    return { attackType: "melee", classification: "spell", isDual: false };
  }
  if (/\bRanged\s+Spell\s+Attack\b/i.test(text) || /远程法术攻击/.test(text)) {
    return { attackType: "ranged", classification: "spell", isDual: false };
  }
  return null;
}

export function parseHitBonus(text: string): number | null {
  const tagMatch = text.match(/\{@hit\s+([+-]?\d+)\}/i);
  if (tagMatch && tagMatch[1]) {
    return Number.parseInt(tagMatch[1], 10);
  }
  const enMatch = text.match(/([+-]\d+)\s+to\s+hit/i);
  if (enMatch && enMatch[1]) {
    return Number.parseInt(enMatch[1], 10);
  }
  const zhMatch = text.match(/命中\s*([+-]?\d+)/);
  if (zhMatch && zhMatch[1]) {
    return Number.parseInt(zhMatch[1], 10);
  }
  return null;
}

function findDamageTypeAfter(text: string, startIndex: number): string | null {
  const window = text.slice(startIndex, startIndex + 60);
  // Check English damage types
  const enMatch = window.match(
    /\b(acid|bludgeoning|cold|fire|force|lightning|necrotic|piercing|poison|psychic|radiant|slashing|thunder)\b/i,
  );
  if (enMatch && enMatch[1]) {
    return DAMAGE_TYPE_MAP[enMatch[1].toLowerCase()] ?? null;
  }
  // Check Chinese damage types
  for (const [key, canonical] of Object.entries(DAMAGE_TYPE_MAP)) {
    if (hasCjk(key) && window.includes(key)) {
      return canonical;
    }
  }
  return null;
}

function parseFormula(expr: string): { number: number | null; denomination: number | null; bonus: string } {
  const cleaned = expr.split("|")[0]?.trim() ?? "";
  const diceMatch = cleaned.match(/^(\d+)d(\d+)(?:\s*([+-])\s*(\d+))?$/i);
  if (diceMatch && diceMatch[1] && diceMatch[2]) {
    const number = Number.parseInt(diceMatch[1], 10);
    const denomination = Number.parseInt(diceMatch[2], 10);
    let bonus = "";
    if (diceMatch[3] && diceMatch[4]) {
      bonus = diceMatch[3] === "-" ? `-${diceMatch[4]}` : diceMatch[4];
    }
    return { number, denomination, bonus };
  }
  const flatMatch = cleaned.match(/^(\d+)$/);
  if (flatMatch && flatMatch[1]) {
    return { number: null, denomination: null, bonus: flatMatch[1] };
  }
  return { number: null, denomination: null, bonus: cleaned };
}

export function parseDamageParts(text: string): ParsedDamagePart[] {
  const parts: ParsedDamagePart[] = [];
  const regex = /\{@damage\s+([^}]+)\}/gi;
  let match: RegExpExecArray | null;
  while ((match = regex.exec(text)) !== null) {
    const rawExpr = match[1]?.trim() ?? "";
    if (!rawExpr) continue;
    const parsed = parseFormula(rawExpr);
    const damageType = findDamageTypeAfter(text, match.index + match[0].length);
    parts.push({
      ...parsed,
      types: damageType ? [damageType] : [],
    });
  }
  return parts;
}

export function parseSaveInfo(text: string): ParsedSave | null {
  let dc: number | null = null;
  let matchIndex = 0;

  const dcTag = text.match(/\{@dc\s+(\d+)(?:\|[^}]*)?\}/i);
  if (dcTag && dcTag[1]) {
    dc = Number.parseInt(dcTag[1], 10);
    matchIndex = dcTag.index ?? 0;
  } else {
    const dcPlain = text.match(/\bDC\s*(\d+)\b/i);
    if (dcPlain && dcPlain[1]) {
      dc = Number.parseInt(dcPlain[1], 10);
      matchIndex = dcPlain.index ?? 0;
    }
  }

  if (dc == null) return null;

  const window = text.slice(Math.max(0, matchIndex - 20), matchIndex + 80);
  let ability = "dex";

  // Try English ability name near DC
  const enAb = window.match(/\b(strength|dexterity|constitution|intelligence|wisdom|charisma)\b/i);
  if (enAb && enAb[1]) {
    ability = ABILITY_MAP[enAb[1].toLowerCase()] ?? "dex";
  } else {
    // Try Chinese ability name near DC
    for (const [zhKey, abKey] of [
      ["力量", "str"],
      ["敏捷", "dex"],
      ["体质", "con"],
      ["智力", "int"],
      ["感知", "wis"],
      ["魅力", "cha"],
    ] as const) {
      if (window.includes(zhKey)) {
        ability = abKey;
        break;
      }
    }
  }

  const isHalf =
    /\bhalf as much damage\b/i.test(text) ||
    /\bhalf damage\b/i.test(text) ||
    /伤害减半/.test(text) ||
    /受到一半/.test(text);

  return {
    dc,
    ability,
    onSave: isHalf ? "half" : "none",
  };
}

export function parseRecharge(name: string, text: string): ParsedRecharge | null {
  const combined = `${name} ${text}`;
  const tagMatch = combined.match(/\{@recharge(?:\s+(\d))?(?:\|[^}]*)?\}/i);
  if (tagMatch) {
    const minRoll = tagMatch[1] ? Number.parseInt(tagMatch[1], 10) : 6;
    return { minRoll: Math.max(2, Math.min(6, minRoll)) };
  }
  const plainEn = combined.match(/recharge\s+(\d)(?:\s*[–-]\s*6)?/i);
  if (plainEn && plainEn[1]) {
    const minRoll = Number.parseInt(plainEn[1], 10);
    return { minRoll: Math.max(2, Math.min(6, minRoll)) };
  }
  const plainZh = combined.match(/充能\s*(\d)(?:\s*[–-]\s*6)?/);
  if (plainZh && plainZh[1]) {
    const minRoll = Number.parseInt(plainZh[1], 10);
    return { minRoll: Math.max(2, Math.min(6, minRoll)) };
  }
  return null;
}

export function stripTags(text: string): string {
  return text
    .replace(/\{@h\}/gi, "Hit: ")
    .replace(/\{@m\}/gi, "Miss: ")
    .replace(/\{@hom\}/gi, "Hit or Miss: ")
    .replace(/\{@atkr?\s+([^}]+)\}/gi, (_m, codes: string) => {
      const first = codes.split(",")[0]?.trim().toLowerCase() ?? "mw";
      if (first === "mw") return "Melee Weapon Attack:";
      if (first === "rw") return "Ranged Weapon Attack:";
      if (first === "ms") return "Melee Spell Attack:";
      if (first === "rs") return "Ranged Spell Attack:";
      if (first === "m") return "Melee Attack:";
      if (first === "r") return "Ranged Attack:";
      return "Attack:";
    })
    .replace(/\{@hit\s+([+-]?\d+)\}/gi, (_m, n: string) => {
      const val = Number.parseInt(n, 10);
      return val >= 0 ? `+${val}` : `${val}`;
    })
    .replace(/\{@dc\s+(\d+)(?:\|[^}]*)?\}/gi, "DC $1")
    .replace(/\{@recharge(?:\s+(\d))?(?:\|[^}]*)?\}/gi, (_m, n?: string) => {
      const min = n ? Number.parseInt(n, 10) : 6;
      return min >= 6 ? "(Recharge 6)" : `(Recharge ${min}–6)`;
    })
    .replace(/\{@damage\s+([^|}]+)(?:\|[^}]*)?\}/gi, "$1")
    .replace(/\{@dice\s+([^|}]+)(?:\|[^}]*)?\}/gi, "$1")
    .replace(/\{@hitYourSpellAttack(?:\s+([^}]+))?\}/gi, (_m, label?: string) => label ?? "your spell attack modifier")
    .replace(/\{@[a-zA-Z]+\s+([^}]+)\}/g, (_m, inner: string) => {
      const segments = inner.split("|");
      // 5e.tools format: {@tag name|source|displayText}
      const display = segments[2]?.trim() || segments[0]?.trim() || "";
      return display;
    });
}

function escapeHtml(value: string): string {
  return value
    .replace(/&/g, "&amp;")
    .replace(/</g, "&lt;")
    .replace(/>/g, "&gt;")
    .replace(/"/g, "&quot;");
}

function renderEntryNode(node: unknown): string {
  if (node == null) return "";
  if (typeof node === "string") {
    return `<p>${escapeHtml(stripTags(node))}</p>`;
  }
  if (Array.isArray(node)) {
    return node.map((item) => renderEntryNode(item)).filter(Boolean).join("");
  }
  if (typeof node === "object") {
    const obj = node as Record<string, unknown>;
    if (obj.type === "list" && Array.isArray(obj.items)) {
      const lis = obj.items
        .map((item) => {
          if (typeof item === "string") return `<li>${escapeHtml(stripTags(item))}</li>`;
          if (item && typeof item === "object") {
            const itemObj = item as Record<string, unknown>;
            const name = typeof itemObj.name === "string" ? `<strong>${escapeHtml(stripTags(itemObj.name))}</strong> ` : "";
            const body = itemObj.entry
              ? escapeHtml(stripTags(String(itemObj.entry)))
              : itemObj.entries
                ? escapeHtml(stripTags(flattenEntriesToText(itemObj.entries)))
                : "";
            return `<li>${name}${body}</li>`;
          }
          return "";
        })
        .filter(Boolean)
        .join("");
      return lis ? `<ul>${lis}</ul>` : "";
    }
    if (obj.type === "entries" || obj.type === "inset" || obj.type === "section") {
      const heading = typeof obj.name === "string" ? `<p><strong>${escapeHtml(stripTags(obj.name))}.</strong></p>` : "";
      const body = renderEntryNode(obj.entries);
      return `${heading}${body}`;
    }
    if (obj.type === "table" && Array.isArray(obj.rows)) {
      const headers = Array.isArray(obj.colLabels)
        ? `<thead><tr>${obj.colLabels.map((h) => `<th>${escapeHtml(stripTags(String(h)))}</th>`).join("")}</tr></thead>`
        : "";
      const rows = obj.rows
        .map((r) => {
          const cells = Array.isArray(r) ? r : [];
          return `<tr>${cells.map((c) => `<td>${escapeHtml(stripTags(flattenEntriesToText(c)))}</td>`).join("")}</tr>`;
        })
        .join("");
      return `<table>${headers}<tbody>${rows}</tbody></table>`;
    }
    if (obj.entries != null) {
      return renderEntryNode(obj.entries);
    }
    if (obj.entry != null) {
      return `<p>${escapeHtml(stripTags(String(obj.entry)))}</p>`;
    }
  }
  return "";
}

export function renderEntriesToHtml(entries: unknown): string {
  return renderEntryNode(entries);
}

export function extractSpellNames(spellcasting?: RawMonsterSpellcasting[]): string[] {
  if (!Array.isArray(spellcasting) || spellcasting.length === 0) return [];
  const names = new Set<string>();

  const collectFromList = (list: unknown): void => {
    if (!Array.isArray(list)) return;
    for (const item of list) {
      const text = typeof item === "string" ? item : flattenEntriesToText(item);
      const tagMatches = text.matchAll(/\{@spell\s+([^}]+)\}/gi);
      let foundTag = false;
      for (const m of tagMatches) {
        foundTag = true;
        const inner = m[1] ?? "";
        const canonical = inner.split("|")[0]?.trim();
        if (canonical) names.add(canonical);
      }
      if (!foundTag && typeof item === "string" && item.trim()) {
        names.add(stripTags(item).trim());
      }
    }
  };

  for (const sc of spellcasting) {
    collectFromList(sc.will);
    collectFromList(sc.ritual);
    for (const bucket of [sc.daily, sc.rest, sc.weekly, sc.yearly]) {
      if (bucket && typeof bucket === "object") {
        for (const list of Object.values(bucket)) {
          collectFromList(list);
        }
      }
    }
    if (sc.spells && typeof sc.spells === "object") {
      for (const levelObj of Object.values(sc.spells)) {
        if (levelObj && typeof levelObj === "object") {
          collectFromList(levelObj.spells);
        }
      }
    }
  }

  return Array.from(names);
}
