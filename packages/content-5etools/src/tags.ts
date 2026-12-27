import { ABILITY_TO_KEY, DAMAGE_TYPE_MAP } from "./mappings.js";

export function hasCjk(value: string): boolean {
  return /[\u3400-\u9fff]/.test(value);
}

export function stripTags(text: string): string {
  return String(text ?? "")
    .replace(/\{@h\}/gi, "Hit: ")
    .replace(/\{@m\}/gi, "Miss: ")
    .replace(/\{@hom\}/gi, "Hit or Miss: ")
    .replace(/\{@dc\s+(\d+)(?:\|[^}]*)?\}/gi, "DC $1")
    .replace(/\{@scaledamage\s+([^}]+)\}/gi, (_m, inner: string) => {
      const parts = inner.split("|");
      return parts[2]?.trim() || parts[0]?.trim() || "";
    })
    .replace(/\{@scaledice\s+([^}]+)\}/gi, (_m, inner: string) => {
      const parts = inner.split("|");
      return parts[2]?.trim() || parts[0]?.trim() || "";
    })
    .replace(/\{@damage\s+([^|}]+)(?:\|[^}]*)?\}/gi, "$1")
    .replace(/\{@dice\s+([^|}]+)(?:\|[^}]*)?\}/gi, (_m, expr: string, offset: number, full: string) => {
      // Check if display label exists: {@dice 5d4 × 10|5d4 × 10|起始金币} -> keep dice expr
      void offset;
      void full;
      return expr.trim();
    })
    .replace(/\{@hit\s+([+-]?\d+)\}/gi, (_m, n: string) => {
      const val = Number.parseInt(n, 10);
      return val >= 0 ? `+${val}` : `${val}`;
    })
    .replace(/\{@(?:i|italic)\s+([^}]+)\}/gi, "$1")
    .replace(/\{@(?:b|bold)\s+([^}]+)\}/gi, "$1")
    .replace(/\{@filter\s+([^|}]+)(?:\|[^}]*)?\}/gi, "$1")
    .replace(/\{@5etools\s+([^|}]+)(?:\|[^}]*)?\}/gi, "$1")
    .replace(/\{@[a-zA-Z0-9_]+\s+([^}]+)\}/g, (_m, inner: string) => {
      const segments = inner.split("|");
      return segments[2]?.trim() || segments[0]?.trim() || "";
    });
}

export function flattenEntriesToText(entries: unknown): string {
  if (entries == null) return "";
  if (typeof entries === "string") return stripTags(entries);
  if (Array.isArray(entries)) {
    return entries
      .map((e) => flattenEntriesToText(e))
      .filter(Boolean)
      .join("\n");
  }
  if (typeof entries === "object") {
    const obj = entries as Record<string, unknown>;
    if (obj.type === "refClassFeature" || obj.type === "refSubclassFeature") {
      return "";
    }
    const parts: string[] = [];
    if (typeof obj.name === "string") parts.push(stripTags(obj.name));
    if (obj.entry != null) parts.push(flattenEntriesToText(obj.entry));
    if (obj.entries != null) parts.push(flattenEntriesToText(obj.entries));
    if (obj.items != null) parts.push(flattenEntriesToText(obj.items));
    return parts.filter(Boolean).join("\n");
  }
  return stripTags(String(entries));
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
    const cleaned = stripTags(node).trim();
    return cleaned ? `<p>${escapeHtml(cleaned)}</p>` : "";
  }
  if (Array.isArray(node)) {
    return node.map((item) => renderEntryNode(item)).filter(Boolean).join("");
  }
  if (typeof node === "object") {
    const obj = node as Record<string, unknown>;
    if (obj.type === "refClassFeature" || obj.type === "refSubclassFeature" || obj.type === "refOptionalfeature") {
      return "";
    }
    if (obj.type === "list" && Array.isArray(obj.items)) {
      const lis = obj.items
        .map((item) => {
          if (typeof item === "string") return `<li>${escapeHtml(stripTags(item))}</li>`;
          if (item && typeof item === "object") {
            const itemObj = item as Record<string, unknown>;
            const name =
              typeof itemObj.name === "string"
                ? `<strong>${escapeHtml(stripTags(itemObj.name))}.</strong> `
                : "";
            const body = itemObj.entry
              ? escapeHtml(stripTags(String(itemObj.entry)))
              : itemObj.entries
                ? escapeHtml(flattenEntriesToText(itemObj.entries))
                : "";
            return name || body ? `<li>${name}${body}</li>` : "";
          }
          return "";
        })
        .filter(Boolean)
        .join("");
      return lis ? `<ul>${lis}</ul>` : "";
    }
    if (obj.type === "table" && Array.isArray(obj.rows)) {
      const caption =
        typeof obj.caption === "string" && obj.caption.trim()
          ? `<caption>${escapeHtml(stripTags(obj.caption))}</caption>`
          : "";
      const headers = Array.isArray(obj.colLabels)
        ? `<thead><tr>${obj.colLabels.map((h) => `<th>${escapeHtml(stripTags(String(h)))}</th>`).join("")}</tr></thead>`
        : "";
      const rows = obj.rows
        .map((r) => {
          const cells = Array.isArray(r) ? r : [];
          return `<tr>${cells.map((c) => `<td>${escapeHtml(flattenEntriesToText(c))}</td>`).join("")}</tr>`;
        })
        .join("");
      return `<table>${caption}${headers}<tbody>${rows}</tbody></table>`;
    }
    if (obj.type === "entries" || obj.type === "inset" || obj.type === "section" || obj.type === "quote") {
      const heading =
        typeof obj.name === "string" && obj.name.trim()
          ? `<p><strong>${escapeHtml(stripTags(obj.name))}.</strong></p>`
          : "";
      const body = renderEntryNode(obj.entries);
      return `${heading}${body}`;
    }
    if (obj.type === "options" && Array.isArray(obj.entries)) {
      return renderEntryNode(obj.entries);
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

export interface ParsedDice {
  number: number | null;
  denomination: number | null;
  bonus: string;
}

export function parseDiceExpression(expr: string): ParsedDice {
  const cleaned = String(expr ?? "").split("|")[0]?.trim() ?? "";
  const diceMatch = cleaned.match(/^(\d+)\s*d\s*(\d+)(?:\s*([+-])\s*(\d+))?$/i);
  if (diceMatch?.[1] && diceMatch[2]) {
    const number = Number.parseInt(diceMatch[1], 10);
    const denomination = Number.parseInt(diceMatch[2], 10);
    let bonus = "";
    if (diceMatch[3] && diceMatch[4]) {
      bonus = diceMatch[3] === "-" ? `-${diceMatch[4]}` : diceMatch[4];
    }
    return { number, denomination, bonus };
  }
  const flatMatch = cleaned.match(/^(\d+)$/);
  if (flatMatch?.[1]) {
    return { number: null, denomination: null, bonus: flatMatch[1] };
  }
  return { number: null, denomination: null, bonus: cleaned };
}

export function findDamageTypeNear(text: string, startIndex: number, fallbackTypes?: string[]): string[] {
  const window = text.slice(startIndex, startIndex + 55);
  const enMatch = window.match(
    /\b(acid|bludgeoning|cold|fire|force|lightning|necrotic|piercing|poison|psychic|radiant|slashing|thunder)\b/i,
  );
  if (enMatch?.[1]) {
    const mapped = DAMAGE_TYPE_MAP[enMatch[1].toLowerCase()];
    if (mapped) return [mapped];
  }
  for (const [key, canonical] of Object.entries(DAMAGE_TYPE_MAP)) {
    if (hasCjk(key) && window.includes(key)) {
      return [canonical];
    }
  }
  if (fallbackTypes && fallbackTypes.length > 0) {
    const mapped = fallbackTypes
      .map((t) => DAMAGE_TYPE_MAP[String(t).toLowerCase()] ?? String(t).toLowerCase())
      .filter(Boolean);
    if (mapped.length > 0) return [mapped[0]!];
  }
  return [];
}

export interface FoundryDamagePart {
  number: number | null;
  denomination: number | null;
  bonus: string;
  types: string[];
  custom: { enabled: boolean; formula: string };
  scaling: { mode: "" | "whole" | "half"; number: number | null; formula: string };
}

export function extractRawEntriesText(entries: unknown): string {
  if (entries == null) return "";
  if (typeof entries === "string") return entries;
  if (Array.isArray(entries)) return entries.map(extractRawEntriesText).filter(Boolean).join("\n");
  if (typeof entries === "object") {
    const obj = entries as Record<string, unknown>;
    return [obj.entry, obj.entries, obj.items].map(extractRawEntriesText).filter(Boolean).join("\n");
  }
  return String(entries);
}

export function parseScaleIncrementTag(higherRawText: string): { increment: string; mode: "whole" | "half" } | null {
  const match = higherRawText.match(/\{@scale(?:damage|dice)\s+([^}]+)\}/i);
  if (!match?.[1]) return null;
  const parts = match[1].split("|").map((s) => s.trim());
  const rangePart = parts[1] ?? "";
  const incPart = parts[2] ?? "";
  if (!incPart) return null;
  // Range like "3-9" -> whole; "2,4,6,8" -> half
  const isHalf = /^\d+(?:\s*,\s*\d+)+$/.test(rangePart) && (() => {
    const nums = rangePart.split(",").map((n) => Number.parseInt(n.trim(), 10));
    return nums.length >= 2 && (nums[1]! - nums[0]!) === 2;
  })();
  return { increment: incPart, mode: isHalf ? "half" : "whole" };
}

export function buildScalingSpec(
  baseDenom: number | null,
  scaleTag: { increment: string; mode: "whole" | "half" } | null,
  isCantripScaling: boolean,
): { mode: "" | "whole" | "half"; number: number | null; formula: string } {
  if (isCantripScaling && baseDenom) {
    return { mode: "whole", number: 1, formula: "" };
  }
  if (!scaleTag) {
    return { mode: "", number: null, formula: "" };
  }
  const incDice = parseDiceExpression(scaleTag.increment);
  if (incDice.number !== null && incDice.denomination !== null && incDice.denomination === baseDenom && !incDice.bonus) {
    return { mode: scaleTag.mode, number: incDice.number, formula: "" };
  }
  return { mode: scaleTag.mode, number: null, formula: scaleTag.increment };
}

export function parseFeatureActivationHint(
  rawText: string,
): "action" | "bonus" | "reaction" | "minute" | "hour" | "special" | "" {
  const text = stripTags(rawText);
  if (/附赠动作|bonus\s+action/i.test(text)) return "bonus";
  if (/以一个反应|用一个反应|使用反应|执行反应|as\s+a\s+reaction|take\s+a\s+reaction/i.test(text)) return "reaction";
  if (
    /以一个(?:魔法|攻击|利用)?动作|用一个(?:魔法)?动作|使用一个动作|执行一个额外的动作|as\s+an?\s+(?:magic\s+)?action/i.test(
      text,
    )
  ) {
    return "action";
  }
  if (/观察.*至少\s*1\s*分钟|spend\s+1\s+minute/i.test(text)) return "minute";
  return "";
}

export function parseFeatureUsesHint(rawText: string): { max: string; per: "sr" | "lr" | "day" | "" } | undefined {
  const text = stripTags(rawText);
  const isShortRest = /短休或长休|短休后|short\s+or\s+long\s+rest|finish\s+a\s+short\s+rest/i.test(text);
  const isLongRest = !isShortRest && /完成一次长休|长休后|finish\s+a\s+long\s+rest/i.test(text);
  if (!isShortRest && !isLongRest) return undefined;

  const per: "sr" | "lr" = isShortRest ? "sr" : "lr";
  let max = "1";
  if (/熟练加值|proficiency\s+bonus/i.test(text)) {
    max = "@prof";
  } else {
    for (const [word, ab] of Object.entries(ABILITY_TO_KEY)) {
      if (word.length >= 2 && (text.includes(`${word}调整值`) || new RegExp(`${word}\\s+modifier`, "i").test(text))) {
        max = `max(1, @abilities.${ab}.mod)`;
        break;
      }
    }
  }
  return { max, per };
}

export function isAsiFeatureRecord(enName: string, name: string): boolean {
  const en = enName.trim().toLowerCase();
  const zh = name.trim();
  return (
    en === "ability score improvement" ||
    zh === "属性值提升"
  );
}
