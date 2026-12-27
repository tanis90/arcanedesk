import { readFileSync } from "node:fs";
import { toSlugIdentifier } from "./ids.js";
import { lookupCanonicalClass, resolveClassIdentifier } from "./mappings.js";
import type {
  ContentIndexClassEntry,
  ContentIndexEntry,
  ContentIndexSpellEntry,
  ContentIndexSubclassEntry,
  Ruleset,
  Search5eContentHit,
  Search5eContentInput,
  Search5eContentResult,
} from "./types.js";

declare const __ARCANEDESK_CONTENT_INDEX__: ContentIndexEntry[] | undefined;

const SOURCE_PRIORITY: Readonly<Record<string, number>> = {
  XPHB: 100,
  PHB: 96,
  TCE: 92,
  XGE: 90,
  EFA: 88,
  FRHOF: 86,
  FTD: 84,
  BGG: 82,
  SCAG: 80,
  VRGR: 78,
  EGW: 76,
  SCC: 74,
  AAG: 72,
  BMT: 70,
  RHW: 68,
  AU: 66,
  DMG: 64,
  XDMG: 64,
  AI: 60,
  IDROTF: 58,
  GGR: 56,
  SATO: 54,
  LLK: 52,
};

let cachedIndex: ContentIndexEntry[] | null = null;

export function getContentIndex(): ContentIndexEntry[] {
  if (!cachedIndex) {
    cachedIndex =
      typeof __ARCANEDESK_CONTENT_INDEX__ !== "undefined" && Array.isArray(__ARCANEDESK_CONTENT_INDEX__)
        ? __ARCANEDESK_CONTENT_INDEX__
        : (JSON.parse(
            readFileSync(new URL("../data/content-index.json", import.meta.url), "utf8"),
          ) as ContentIndexEntry[]);
  }
  return cachedIndex;
}

function getSourceWeight(source: string): number {
  return SOURCE_PRIORITY[source.trim().toUpperCase()] ?? 40;
}

function normalizeSearchText(value: string): string {
  return value
    .normalize("NFKD")
    .replace(/[\u0300-\u036f]/g, "")
    .toLowerCase()
    .replace(/['’`·\-_()/]+/g, " ")
    .replace(/\s+/g, " ")
    .trim();
}

function resolveTargetClassFilter(classNameInput: string): string {
  const trimmed = classNameInput.trim();
  const canonical = lookupCanonicalClass(trimmed);
  if (canonical) return canonical.identifier;

  const lower = trimmed.toLowerCase();
  const index = getContentIndex();
  for (const entry of index) {
    if (entry.kind !== "class") continue;
    if (
      entry.identifier === lower ||
      entry.en.toLowerCase() === lower ||
      (entry.zh && entry.zh === trimmed)
    ) {
      return entry.identifier;
    }
  }

  return resolveClassIdentifier(trimmed);
}

function scoreCandidates(
  rawQuery: string,
  normQuery: string,
  querySlug: string | null,
  tokens: string[],
  entryId: string,
  primary: Array<string | undefined>,
  secondary: Array<string | undefined>,
): number {
  if (!rawQuery) return 1;

  if (entryId.toLowerCase() === rawQuery) return 1050;

  let best = 0;

  const evaluate = (rawCandidate: string | undefined, exactWeight: number, prefixWeight: number, subWeight: number) => {
    if (!rawCandidate) return;
    const cand = rawCandidate.trim();
    if (!cand) return;
    const candLower = cand.toLowerCase();
    const candNorm = normalizeSearchText(cand);

    if (candLower === rawQuery || (normQuery && candNorm === normQuery)) {
      best = Math.max(best, exactWeight);
      return;
    }
    if (querySlug && /[a-z0-9]/i.test(cand) && toSlugIdentifier(cand) === querySlug) {
      best = Math.max(best, exactWeight - 10);
      return;
    }
    if (candLower.startsWith(rawQuery) || (normQuery && candNorm.startsWith(normQuery))) {
      best = Math.max(best, prefixWeight);
      return;
    }
    if (normQuery && /[a-z]/i.test(candNorm)) {
      const words = candNorm.split(" ");
      if (words.some((w) => w === normQuery)) {
        best = Math.max(best, prefixWeight - 30);
        return;
      }
      if (words.some((w) => w.startsWith(normQuery))) {
        best = Math.max(best, prefixWeight - 60);
        return;
      }
    }
    if (candLower.includes(rawQuery) || (normQuery && candNorm.includes(normQuery))) {
      best = Math.max(best, subWeight);
    }
  };

  for (const p of primary) {
    evaluate(p, 1000, 800, 600);
  }
  for (const s of secondary) {
    evaluate(s, 980, 780, 580);
  }

  if (best === 0 && tokens.length > 1) {
    const haystack = [...primary, ...secondary]
      .filter((x): x is string => Boolean(x))
      .map((x) => `${x.toLowerCase()} ${normalizeSearchText(x)}`)
      .join(" ");
    if (tokens.every((t) => haystack.includes(t))) {
      best = 500;
    }
  }

  return best;
}

function toSearchHit(entry: ContentIndexEntry): Search5eContentHit {
  if (entry.kind === "class") {
    const hit: Search5eContentHit = {
      kind: "class",
      identifier: entry.identifier,
      name: entry.zh || entry.en,
      enName: entry.en,
      source: entry.s,
      ruleset: entry.r,
    };
    if (entry.zh) hit.zhName = entry.zh;
    return hit;
  }

  if (entry.kind === "subclass") {
    const clsMeta = lookupCanonicalClass(entry.cls);
    const clsDisplayName = clsMeta ? (entry.zh ? clsMeta.zhNames[0]! : clsMeta.enName) : entry.cls;
    const hit: Search5eContentHit = {
      kind: "subclass",
      identifier: entry.identifier,
      name: entry.zh || entry.en,
      shortName: entry.zhShort || entry.zh || entry.enShort || entry.en,
      enName: entry.en,
      source: entry.s,
      ruleset: entry.r,
      className: clsDisplayName,
      classIdentifier: entry.cls,
    };
    if (entry.enShort) hit.enShortName = entry.enShort;
    if (entry.zh) hit.zhName = entry.zh;
    return hit;
  }

  const hit: Search5eContentHit = {
    kind: "spell",
    identifier: entry.identifier,
    name: entry.zh || entry.en,
    enName: entry.en,
    source: entry.s,
    ruleset: entry.r,
    level: entry.lv,
    school: entry.sch,
    spellClasses: entry.cls ? [...entry.cls] : [],
  };
  if (entry.zh) hit.zhName = entry.zh;
  return hit;
}

export function searchLocalContentIndex(input: Search5eContentInput): Search5eContentResult {
  const kind = input.kind;
  if (kind !== "class" && kind !== "subclass" && kind !== "spell") {
    throw new Error(`Unsupported search kind "${String(kind)}"`);
  }

  const query = String(input.query ?? "").trim();
  const limitRaw = input.limit ?? 25;
  const limit = Math.max(1, Math.min(200, Math.floor(Number.isFinite(limitRaw) ? limitRaw : 25)));
  const rulesetFilter = input.ruleset;
  const sourceFilter = input.source?.trim().toLowerCase();
  const targetClassId = input.className?.trim() ? resolveTargetClassFilter(input.className) : null;

  const rawQuery = query.toLowerCase();
  const normQuery = normalizeSearchText(query);
  const querySlug = /[a-z0-9]/i.test(query) ? toSlugIdentifier(query) : null;
  const tokens = normQuery.split(" ").filter(Boolean);

  const index = getContentIndex();
  const scored: Array<{ score: number; sourceWeight: number; entry: ContentIndexEntry; hit: Search5eContentHit }> = [];

  for (const entry of index) {
    if (entry.kind !== kind) continue;
    if (rulesetFilter && entry.r !== rulesetFilter) continue;
    if (sourceFilter && entry.s.toLowerCase() !== sourceFilter) continue;

    if (targetClassId) {
      if (entry.kind === "class" && entry.identifier !== targetClassId) continue;
      if (entry.kind === "subclass" && entry.cls !== targetClassId) continue;
      if (entry.kind === "spell" && (!entry.cls || !entry.cls.includes(targetClassId))) continue;
    }

    let score = 0;
    if (entry.kind === "class") {
      const canonical = lookupCanonicalClass(entry.identifier);
      score = scoreCandidates(
        rawQuery,
        normQuery,
        querySlug,
        tokens,
        entry.id,
        [entry.zh, entry.en, entry.identifier],
        canonical ? [...canonical.zhNames] : [],
      );
    } else if (entry.kind === "subclass") {
      score = scoreCandidates(
        rawQuery,
        normQuery,
        querySlug,
        tokens,
        entry.id,
        [entry.zh, entry.en, entry.identifier],
        [entry.zhShort, entry.enShort],
      );
    } else {
      score = scoreCandidates(
        rawQuery,
        normQuery,
        querySlug,
        tokens,
        entry.id,
        [entry.zh, entry.en, entry.identifier],
        [],
      );
    }

    if (score <= 0) continue;

    scored.push({
      score,
      sourceWeight: getSourceWeight(entry.s),
      entry,
      hit: toSearchHit(entry),
    });
  }

  scored.sort((a, b) => {
    if (b.score !== a.score) return b.score - a.score;
    if (kind === "spell" && !rawQuery) {
      const lvDiff = (a.hit.level ?? 0) - (b.hit.level ?? 0);
      if (lvDiff !== 0) return lvDiff;
    }
    if (b.sourceWeight !== a.sourceWeight) return b.sourceWeight - a.sourceWeight;
    if (kind === "spell") {
      const lvDiff = (a.hit.level ?? 0) - (b.hit.level ?? 0);
      if (lvDiff !== 0) return lvDiff;
    }
    if (a.entry.en.length !== b.entry.en.length) return a.entry.en.length - b.entry.en.length;
    return a.hit.identifier.localeCompare(b.hit.identifier);
  });

  return {
    kind,
    total: scored.length,
    results: scored.slice(0, limit).map((s) => s.hit),
  };
}

export function resolveClassIndexEntry(
  classQuery: string,
  ruleset?: Ruleset,
): ContentIndexClassEntry | undefined {
  const trimmed = String(classQuery ?? "").trim();
  if (!trimmed) return undefined;
  const targetId = resolveTargetClassFilter(trimmed);
  const index = getContentIndex();

  const candidates = index.filter(
    (e): e is ContentIndexClassEntry => e.kind === "class" && e.identifier === targetId,
  );
  if (candidates.length === 0) return undefined;

  const preferredRuleset = ruleset ?? "2024";
  const inRuleset = candidates.filter((c) => c.r === preferredRuleset);
  const pool = inRuleset.length > 0 ? inRuleset : candidates;
  pool.sort((a, b) => getSourceWeight(b.s) - getSourceWeight(a.s));
  return pool[0];
}

function stripSubclassAffixesEn(text: string): string {
  return text
    .toLowerCase()
    .replace(/^(?:oath of (?:the )?|path of (?:the )?|circle of (?:the )?|college of (?:the )?|way of (?:the )?|school of (?:the )?)/i, "")
    .replace(/\s+(?:domain|oath|circle|college|way|school|path|patron|archetype|conclave)$/i, "")
    .trim();
}

function stripSubclassAffixesZh(text: string): string {
  return text.replace(/(?:领域|之誓|结社|学院|宗派|学派|道途|范型)$/, "").trim();
}

export function resolveSubclassIndexEntry(
  subQuery: string,
  classIdentifier?: string,
  ruleset?: Ruleset,
  explicitSource?: string,
): ContentIndexSubclassEntry | undefined {
  const trimmed = String(subQuery ?? "").trim();
  if (!trimmed) return undefined;

  const qLower = trimmed.toLowerCase();
  const qNorm = normalizeSearchText(trimmed);
  const qSlug = /[a-z0-9]/i.test(trimmed) ? toSlugIdentifier(trimmed) : null;
  const qStrippedEn = /[a-z]/i.test(qLower) ? stripSubclassAffixesEn(qLower) : "";
  const qStrippedZh = stripSubclassAffixesZh(trimmed);
  const sourceLower = explicitSource?.trim().toLowerCase();

  const index = getContentIndex();
  const matches: Array<{ entry: ContentIndexSubclassEntry; matchTier: number }> = [];

  for (const entry of index) {
    if (entry.kind !== "subclass") continue;
    if (classIdentifier && entry.cls !== classIdentifier) continue;

    let tier = 0;
    if (entry.id.toLowerCase() === qLower) {
      tier = 100;
    } else if (
      (entry.zh && entry.zh === trimmed) ||
      entry.en.toLowerCase() === qLower ||
      normalizeSearchText(entry.en) === qNorm ||
      entry.identifier === qLower ||
      (qSlug && entry.identifier === qSlug)
    ) {
      tier = 95;
    } else if (
      (entry.zhShort && entry.zhShort === trimmed) ||
      (entry.enShort && entry.enShort.toLowerCase() === qLower) ||
      (entry.enShort && normalizeSearchText(entry.enShort) === qNorm)
    ) {
      tier = 90;
    } else if (
      (qStrippedEn && qStrippedEn.length >= 3 && stripSubclassAffixesEn(entry.en) === qStrippedEn) ||
      (qStrippedZh && qStrippedZh.length >= 2 && entry.zh && stripSubclassAffixesZh(entry.zh) === qStrippedZh)
    ) {
      tier = 85;
    }

    if (tier > 0) {
      matches.push({ entry, matchTier: tier });
    }
  }

  if (matches.length === 0) return undefined;

  matches.sort((a, b) => {
    if (sourceLower) {
      const aSrc = a.entry.s.toLowerCase() === sourceLower ? 1 : 0;
      const bSrc = b.entry.s.toLowerCase() === sourceLower ? 1 : 0;
      if (bSrc !== aSrc) return bSrc - aSrc;
    }
    if (ruleset) {
      const aRule = a.entry.r === ruleset ? 1 : 0;
      const bRule = b.entry.r === ruleset ? 1 : 0;
      if (bRule !== aRule) return bRule - aRule;
    }
    if (b.matchTier !== a.matchTier) return b.matchTier - a.matchTier;
    return getSourceWeight(b.entry.s) - getSourceWeight(a.entry.s);
  });

  return matches[0]?.entry;
}

export function resolveSpellIndexEntry(
  spellQuery: string,
  explicitSource?: string,
  ruleset?: Ruleset,
): ContentIndexSpellEntry | undefined {
  const trimmed = String(spellQuery ?? "").replace(/#c$/i, "").trim();
  if (!trimmed) return undefined;

  const qLower = trimmed.toLowerCase();
  const qNorm = normalizeSearchText(trimmed);
  const qSlug = /[a-z0-9]/i.test(trimmed) ? toSlugIdentifier(trimmed) : null;
  const sourceLower = explicitSource?.trim().toLowerCase();

  const index = getContentIndex();
  const matches: Array<{ entry: ContentIndexSpellEntry; matchTier: number }> = [];

  for (const entry of index) {
    if (entry.kind !== "spell") continue;

    let tier = 0;
    if (entry.id.toLowerCase() === qLower) {
      tier = 100;
    } else if (
      (entry.zh && entry.zh === trimmed) ||
      entry.en.toLowerCase() === qLower
    ) {
      tier = 95;
    } else if (
      entry.identifier === qLower ||
      (qSlug && entry.identifier === qSlug) ||
      (qNorm && normalizeSearchText(entry.en) === qNorm) ||
      (entry.zh && normalizeSearchText(entry.zh) === qNorm)
    ) {
      tier = 90;
    }

    if (tier > 0) {
      matches.push({ entry, matchTier: tier });
    }
  }

  if (matches.length === 0) return undefined;

  matches.sort((a, b) => {
    if (sourceLower) {
      const aSrc = a.entry.s.toLowerCase() === sourceLower ? 1 : 0;
      const bSrc = b.entry.s.toLowerCase() === sourceLower ? 1 : 0;
      if (bSrc !== aSrc) return bSrc - aSrc;
    }
    if (ruleset) {
      const aRule = a.entry.r === ruleset ? 1 : 0;
      const bRule = b.entry.r === ruleset ? 1 : 0;
      if (bRule !== aRule) return bRule - aRule;
    } else {
      // When ruleset is unspecified, prefer 2024 XPHB before 2014 via sourceWeight
      const a24 = a.entry.r === "2024" ? 1 : 0;
      const b24 = b.entry.r === "2024" ? 1 : 0;
      if (b24 !== a24 && getSourceWeight(a.entry.s) === getSourceWeight(b.entry.s)) return b24 - a24;
    }
    if (b.matchTier !== a.matchTier) return b.matchTier - a.matchTier;
    return getSourceWeight(b.entry.s) - getSourceWeight(a.entry.s);
  });

  return matches[0]?.entry;
}
