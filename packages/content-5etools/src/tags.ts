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
    .replace(/\{@(?:book|adventure)\s+([^}]+)\}/gi, (_m, inner: string) => {
      const segments = inner.split("|");
      const label = segments[0]?.trim() || "";
      const sec = segments[3]?.trim() || "";
      if (sec && label && !label.includes(sec)) {
        return `${label} (${sec})`;
      }
      return label || sec;
    })
    .replace(/\{@chance\s+([^}]+)\}/gi, (_m, inner: string) => {
      const segments = inner.split("|");
      return segments[1]?.trim() || (segments[0]?.trim() ? `${segments[0].trim()}%` : "");
    })
    .replace(/\{@filter\s+([^|}]+)(?:\|[^}]*)?\}/gi, "$1")
    .replace(/\{@5etools\s+([^|}]+)(?:\|[^}]*)?\}/gi, "$1")
    .replace(/\{@[a-zA-Z0-9_]+\s+([^}]+)\}/g, (_m, inner: string) => {
      const segments = inner.split("|");
      return segments[2]?.trim() || segments[0]?.trim() || "";
    });
}

export function format5eInlineTags(text: string): string {
  return String(text ?? "")
    .replace(/\{@h\}/gi, "Hit: ")
    .replace(/\{@m\}/gi, "Miss: ")
    .replace(/\{@hom\}/gi, "Hit or Miss: ")
    .replace(/\{@atk\s+([^}]+)\}/gi, (_m, inner: string) => {
      const code = inner.trim().toLowerCase();
      if (code === "mw") return "Melee Weapon Attack: ";
      if (code === "rw") return "Ranged Weapon Attack: ";
      if (code === "ms") return "Melee Spell Attack: ";
      if (code === "rs") return "Ranged Spell Attack: ";
      return "Attack: ";
    })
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
    .replace(/\{@dice\s+([^|}]+)(?:\|[^}]*)?\}/gi, (_m, expr: string) => expr.trim())
    .replace(/\{@d20\s+([+-]?\d+)(?:\|[^}]*)?\}/gi, (_m, n: string) => {
      const val = Number.parseInt(n, 10);
      return val >= 0 ? `+${val}` : `${val}`;
    })
    .replace(/\{@hit\s+([+-]?\d+)\}/gi, (_m, n: string) => {
      const val = Number.parseInt(n, 10);
      return val >= 0 ? `+${val}` : `${val}`;
    })
    .replace(/\{@(?:i|italic)\s+([^}]+)\}/gi, "$1")
    .replace(/\{@(?:b|bold)\s+([^}]+)\}/gi, "**$1**")
    .replace(/\{@(?:book|adventure)\s+([^}]+)\}/gi, (_m, inner: string) => {
      const segments = inner.split("|");
      const label = segments[0]?.trim() || "";
      const sec = segments[3]?.trim() || "";
      if (sec && label && !label.includes(sec)) {
        return `${label} (${sec})`;
      }
      return label || sec;
    })
    .replace(/\{@chance\s+([^}]+)\}/gi, (_m, inner: string) => {
      const segments = inner.split("|");
      return segments[1]?.trim() || (segments[0]?.trim() ? `${segments[0].trim()}%` : "");
    })
    .replace(/\{@itemProperty\s+([^}]+)\}/gi, (_m, inner: string) => {
      const segments = inner.split("|");
      return segments[2]?.trim() || segments[0]?.trim() || "";
    })
    .replace(/\{@filter\s+([^|}]+)(?:\|[^}]*)?\}/gi, "$1")
    .replace(/\{@5etools\s+([^|}]+)(?:\|[^}]*)?\}/gi, "$1")
    .replace(/\{@([a-zA-Z0-9_]+)\s+([^}]+)\}/g, (_m, _tag: string, inner: string) => {
      const segments = inner.split("|");
      const target = segments[0]?.trim() || "";
      const display = segments[2]?.trim() || "";
      if (
        display &&
        target &&
        display !== target &&
        hasCjk(display) &&
        !hasCjk(target) &&
        /[a-zA-Z]{3,}/.test(target) &&
        !display.toLowerCase().includes(target.toLowerCase())
      ) {
        return `${display} (${target})`;
      }
      return display || target;
    });
}

function formatBilingualLabel(nameRaw: unknown, engNameRaw?: unknown): string {
  const name = typeof nameRaw === "string" ? format5eInlineTags(nameRaw).trim() : "";
  const eng = typeof engNameRaw === "string" ? format5eInlineTags(engNameRaw).trim() : "";
  if (name && eng && hasCjk(name) && !hasCjk(eng) && !name.toLowerCase().includes(eng.toLowerCase())) {
    return `${name} (${eng})`;
  }
  return name || eng;
}

function renderTableCellText(cell: unknown): string {
  if (cell == null) return "";
  if (typeof cell === "string" || typeof cell === "number") {
    return format5eInlineTags(String(cell)).replace(/\s*\n+\s*/g, " ").replace(/\|/g, "\\|").trim();
  }
  if (typeof cell === "object") {
    const obj = cell as Record<string, unknown>;
    if (obj.type === "cell") {
      let prefix = "";
      if (obj.roll && typeof obj.roll === "object") {
        const roll = obj.roll as Record<string, unknown>;
        if (roll.exact != null) prefix = String(roll.exact);
        else if (roll.min != null && roll.max != null) prefix = `${roll.min}–${roll.max}`;
      }
      const body =
        obj.entry != null
          ? renderEntriesToPlainText(obj.entry)
          : obj.entries != null
            ? renderEntriesToPlainText(obj.entries)
            : "";
      const combined = body ? (prefix && !body.startsWith(prefix) ? `${prefix} ${body}` : body) : prefix;
      return combined.replace(/\s*\n+\s*/g, " ").replace(/\|/g, "\\|").trim();
    }
    return renderEntriesToPlainText(cell).replace(/\s*\n+\s*/g, " ").replace(/\|/g, "\\|").trim();
  }
  return format5eInlineTags(String(cell)).replace(/\|/g, "\\|").trim();
}

function renderTableToMarkdown(tableObj: Record<string, unknown>): string {
  const lines: string[] = [];
  if (typeof tableObj.caption === "string" && tableObj.caption.trim()) {
    lines.push(`**${format5eInlineTags(tableObj.caption).trim()}**`);
  }

  const rawRows = Array.isArray(tableObj.rows) ? tableObj.rows : [];
  const extractedRows: string[][] = [];
  for (const rawRow of rawRows) {
    let cellsRaw: unknown[] | null = null;
    if (Array.isArray(rawRow)) {
      cellsRaw = rawRow;
    } else if (rawRow && typeof rawRow === "object" && Array.isArray((rawRow as Record<string, unknown>).row)) {
      cellsRaw = (rawRow as Record<string, unknown>).row as unknown[];
    }
    if (!cellsRaw) continue;
    extractedRows.push(cellsRaw.map((c) => renderTableCellText(c)));
  }

  const colLabels = Array.isArray(tableObj.colLabels)
    ? tableObj.colLabels.map((h) => renderTableCellText(h))
    : [];
  const colCount = Math.max(
    colLabels.length,
    ...extractedRows.map((r) => r.length),
    0,
  );
  if (colCount === 0) return lines.join("\n");

  const headers =
    colLabels.length > 0
      ? [...colLabels, ...Array.from({ length: Math.max(0, colCount - colLabels.length) }, () => "")]
      : Array.from({ length: colCount }, (_, i) => `Col ${i + 1}`);

  lines.push(`| ${headers.join(" | ")} |`);
  lines.push(`| ${headers.map(() => "---").join(" | ")} |`);

  for (const row of extractedRows) {
    const padded =
      row.length < colCount
        ? [...row, ...Array.from({ length: colCount - row.length }, () => "")]
        : row.slice(0, colCount);
    lines.push(`| ${padded.join(" | ")} |`);
  }

  return lines.join("\n");
}

function renderMarkdownNode(node: unknown, depth: number): string {
  if (node == null) return "";
  if (typeof node === "string") {
    return format5eInlineTags(node).trim();
  }
  if (typeof node === "number" || typeof node === "boolean") {
    return String(node);
  }
  if (Array.isArray(node)) {
    return node
      .map((child) => renderMarkdownNode(child, depth))
      .filter(Boolean)
      .join("\n\n");
  }
  if (typeof node === "object") {
    const obj = node as Record<string, unknown>;
    if (
      obj.type === "image" ||
      obj.type === "gallery" ||
      obj.type === "hr" ||
      obj.type === "refClassFeature" ||
      obj.type === "refSubclassFeature" ||
      obj.type === "refOptionalfeature"
    ) {
      return "";
    }
    if (obj.type === "table") {
      return renderTableToMarkdown(obj);
    }
    if (obj.type === "list" && Array.isArray(obj.items)) {
      const renderedItems = obj.items
        .map((item) => {
          if (typeof item === "string") {
            const clean = format5eInlineTags(item).trim();
            return clean ? `- ${clean}` : "";
          }
          if (item && typeof item === "object") {
            const itemObj = item as Record<string, unknown>;
            const label = formatBilingualLabel(itemObj.name, itemObj.ENG_name);
            const body =
              itemObj.entry != null
                ? renderMarkdownNode(itemObj.entry, depth + 1)
                : itemObj.entries != null
                  ? renderMarkdownNode(itemObj.entries, depth + 1)
                  : "";
            const singleLineBody = body.replace(/\n{2,}/g, "\n  ");
            if (label && singleLineBody) return `- **${label}**: ${singleLineBody}`;
            if (label) return `- **${label}**`;
            if (singleLineBody) return `- ${singleLineBody}`;
          }
          return "";
        })
        .filter(Boolean);
      return renderedItems.join("\n");
    }
    if (obj.type === "abilityDc" && Array.isArray(obj.attributes)) {
      const label = formatBilingualLabel(obj.name, obj.ENG_name) || "Spell";
      const attrs = obj.attributes.map((a) => String(a).toUpperCase()).join(" / ");
      return `**${label} Save DC** = 8 + Proficiency Bonus + ${attrs} modifier`;
    }
    if (obj.type === "abilityAttackMod" && Array.isArray(obj.attributes)) {
      const label = formatBilingualLabel(obj.name, obj.ENG_name) || "Spell";
      const attrs = obj.attributes.map((a) => String(a).toUpperCase()).join(" / ");
      return `**${label} Attack Modifier** = Proficiency Bonus + ${attrs} modifier`;
    }
    if (obj.type === "quote" && Array.isArray(obj.entries)) {
      const body = renderMarkdownNode(obj.entries, depth + 1)
        .split("\n")
        .map((line) => `> ${line}`)
        .join("\n");
      const by = typeof obj.by === "string" && obj.by.trim() ? `\n> — ${format5eInlineTags(obj.by).trim()}` : "";
      return `${body}${by}`;
    }

    const label = formatBilingualLabel(obj.name, obj.ENG_name);
    const bodyParts: string[] = [];
    if (obj.entry != null) bodyParts.push(renderMarkdownNode(obj.entry, depth + 1));
    if (obj.entries != null) bodyParts.push(renderMarkdownNode(obj.entries, depth + 1));
    if (obj.items != null) bodyParts.push(renderMarkdownNode({ type: "list", items: obj.items }, depth + 1));
    const body = bodyParts.filter(Boolean).join("\n\n");

    if (label && body) {
      if (depth <= 1) {
        return `### ${label}\n${body}`;
      }
      return `**${label}**: ${body}`;
    }
    return label ? `### ${label}` : body;
  }
  return "";
}

export function renderEntriesToPlainText(entries: unknown): string {
  return renderMarkdownNode(entries, 0).trim();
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
