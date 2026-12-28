import { readFileSync } from "node:fs";
import { toSlugIdentifier } from "./ids.js";
import { lookupCanonicalClass, resolveClassIdentifier } from "./mappings.js";
import type {
  ContentIndexClassEntry,
  ContentIndexEntry,
  ContentIndexFeatEntry,
  ContentIndexRuleEntry,
  ContentIndexSpellEntry,
  ContentIndexSubclassEntry,
  RuleCategory,
  Ruleset,
  RulesetFilter,
  Search5eContentHit,
  Search5eContentInput,
  Search5eContentResult,
} from "./types.js";

declare const __ARCANEDESK_CONTENT_INDEX__: ContentIndexEntry[] | undefined;
declare const __ARCANEDESK_CONTENT_INDEX_JSON__: string | undefined;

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

const RULE_CATEGORY_PRIORITY: Readonly<Record<RuleCategory, number>> = {
  condition: 10,
  status: 9,
  "weapon-mastery": 9,
  "weapon-property": 8,
  "core-glossary": 8,
  action: 7,
  hazard: 7,
  "variant-rule": 6,
  "book-section": 5,
};

const SYNONYM_GROUPS: readonly (readonly string[])[] = [
  ["迅捷", "迅击", "nick"],
  ["散华", "光环", "emanation"],
  ["擦伤", "擦掠", "graze"],
  ["击倒", "失衡", "topple"],
  ["烦扰", "侵扰", "vex"],
  ["减速", "缓速", "slow"],
  ["横扫", "cleave"],
  ["推离", "push"],
  ["削弱", "sap"],
  ["突袭", "受惊", "被突袭", "surprised", "surprise"],
  ["屏息", "憋气", "呛水", "溺水", "窒息", "suffocating", "suffocation"],
  ["水下", "水下战斗", "水战", "underwater combat"],
  ["双持", "双武器", "双武器战斗", "two-weapon fighting", "two weapon fighting", "light", "轻型"],
  [
    "一回合双法术",
    "双法术",
    "附赠动作施法",
    "附赠法术",
    "法术位限制",
    "每回合仅能施放一个消耗法术位的法术",
    "one spell with a spell slot per turn",
    "bonus action",
    "casting time",
  ],
  ["喝药", "喝血瓶", "饮用药水", "治疗药水", "potion of healing"],
  ["重甲", "护甲力量", "重甲力量", "护甲受训", "heavy armor", "armor", "armor training"],
  ["巨武器大师", "重武器大师", "gwm", "great weapon master"],
  ["神射手", "sharpshooter"],
  ["长柄武器大师", "长柄大师", "pam", "polearm master"],
  ["哨兵", "sentinel"],
  ["战地施法者", "战斗施法者", "war caster"],
  ["警觉", "警戒", "alert"],
  ["幸运", "鸿运", "lucky"],
  ["擒抱", "抓抱", "受擒", "grapple", "grappling", "grappled", "unarmed strike", "徒手打击"],
  ["推撞", "推挤", "推开", "shove", "shoving", "shoving a creature", "unarmed strike", "徒手打击"],
  ["掩护", "半掩护", "四分之三掩护", "全掩护", "cover"],
  ["坠落", "高空坠落", "掉落", "摔落", "falling"],
  ["专注", "维持专注", "专注检定", "concentration"],
  ["浴血", "半血", "bloodied"],
  ["力竭", "疲劳", "exhaustion"],
  ["躲藏", "隐匿", "潜行", "hide", "hiding"],
  ["借机攻击", "借机", "opportunity attack", "opportunity attacks"],
  ["死亡豁免", "濒死", "死亡豁免检定", "death saving throws", "death saving throw", "dropping to 0 hit points"],
  ["短休", "short rest"],
  ["长休", "long rest"],
  ["同调", "attunement"],
  ["倒地", "俯卧", "俯卧倒地", "prone"],
  ["隐形", "不可见", "invisible"],
  ["失能", "incapacitated"],
];

let cachedIndex: ContentIndexEntry[] | null = null;

export function getContentIndex(): ContentIndexEntry[] {
  if (!cachedIndex) {
    cachedIndex =
      typeof __ARCANEDESK_CONTENT_INDEX_JSON__ === "string"
        ? (JSON.parse(__ARCANEDESK_CONTENT_INDEX_JSON__) as ContentIndexEntry[])
        : typeof __ARCANEDESK_CONTENT_INDEX__ !== "undefined" && Array.isArray(__ARCANEDESK_CONTENT_INDEX__)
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

function stripDisambiguatorBrackets(value: string | undefined): string | undefined {
  if (!value) return undefined;
  const stripped = value
    .replace(/\s*\[[^\]]*\]\s*/g, " ")
    .replace(/\s*（[^）]*）\s*/g, " ")
    .replace(/\s*\([^)]*\)\s*/g, " ")
    .replace(/\s+/g, " ")
    .trim();
  return stripped && stripped !== value.trim() ? stripped : undefined;
}

function expandSearchAliases(rawQuery: string, normQuery: string): string[] {
  if (!rawQuery) return [];
  const aliases = new Set<string>();

  for (const group of SYNONYM_GROUPS) {
    let matched = false;
    for (const term of group) {
      const termLower = term.toLowerCase();
      const termNorm = normalizeSearchText(term);
      if (termLower === rawQuery || (normQuery && termNorm === normQuery)) {
        matched = true;
        break;
      }
      if (rawQuery.length >= 2 && /[\u3400-\u9fff]/.test(termLower) && termLower.length >= 2 && rawQuery.includes(termLower)) {
        matched = true;
        break;
      }
      if (normQuery.length >= 4 && !/[\u3400-\u9fff]/.test(termNorm) && termNorm.includes(" ") && termNorm.length >= 6 && normQuery.includes(termNorm)) {
        matched = true;
        break;
      }
    }
    if (matched) {
      for (const term of group) {
        const termLower = term.toLowerCase();
        const termNorm = normalizeSearchText(term);
        if (termLower !== rawQuery && termNorm !== normQuery) {
          aliases.add(term);
        }
      }
    }
  }

  return [...aliases];
}

function mapAliasScore(score: number): number {
  if (score >= 980) return 960;
  if (score >= 780) return 760;
  if (score >= 580) return 560;
  if (score > 0) return 480;
  return 0;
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

  if (entry.kind === "feat") {
    const hit: Search5eContentHit = {
      kind: "feat",
      identifier: entry.identifier,
      name: entry.zh || entry.en,
      enName: entry.en,
      source: entry.s,
      ruleset: entry.r,
    };
    if (entry.zh) hit.zhName = entry.zh;
    if (entry.cat) hit.featCategory = entry.cat;
    return hit;
  }

  if (entry.kind === "rule") {
    const hit: Search5eContentHit = {
      kind: "rule",
      identifier: entry.identifier,
      name: entry.zh || entry.en,
      enName: entry.en,
      source: entry.s,
      ruleset: entry.r,
      ruleCategory: entry.cat,
      locator: { ...entry.loc },
    };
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

export interface ScoredIndexCandidate<T extends ContentIndexEntry = ContentIndexEntry> {
  score: number;
  sourceWeight: number;
  catPriority: number;
  entry: T;
  hit: Search5eContentHit;
}

function rankIndexCandidates(input: Search5eContentInput): ScoredIndexCandidate[] {
  const kind = input.kind;
  if (
    kind !== "class" &&
    kind !== "subclass" &&
    kind !== "spell" &&
    kind !== "rule" &&
    kind !== "feat"
  ) {
    throw new Error(`Unsupported search kind "${String(kind)}"`);
  }

  const query = String(input.query ?? "").trim();
  const rulesetFilter: Ruleset | undefined =
    input.ruleset === "2014" || input.ruleset === "2024" ? input.ruleset : undefined;
  const isBothEditions = !rulesetFilter;
  const sourceFilter = input.source?.trim().toLowerCase();
  const targetClassId = input.className?.trim() ? resolveTargetClassFilter(input.className) : null;

  const rawQuery = query.toLowerCase();
  const normQuery = normalizeSearchText(query);
  const querySlug = /[a-z0-9]/i.test(query) ? toSlugIdentifier(query) : null;
  const tokens = normQuery.split(" ").filter(Boolean);

  const expandedAliases =
    (kind === "rule" || kind === "feat") && rawQuery
      ? expandSearchAliases(rawQuery, normQuery).map((alias) => {
          const aRaw = alias.trim().toLowerCase();
          const aNorm = normalizeSearchText(alias);
          const aSlug = /[a-z0-9]/i.test(alias) ? toSlugIdentifier(alias) : null;
          const aTokens = aNorm.split(" ").filter(Boolean);
          return { aRaw, aNorm, aSlug, aTokens };
        })
      : [];

  const index = getContentIndex();
  const scored: ScoredIndexCandidate[] = [];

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
    } else if (entry.kind === "rule" || entry.kind === "feat") {
      const primary = [entry.zh, entry.en, entry.identifier];
      const secondary: Array<string | undefined> = [
        stripDisambiguatorBrackets(entry.zh),
        stripDisambiguatorBrackets(entry.en),
        entry.kind === "rule" ? entry.loc.abbreviation : undefined,
      ];
      score = scoreCandidates(
        rawQuery,
        normQuery,
        querySlug,
        tokens,
        entry.id,
        primary,
        secondary,
      );
      if (score < 980 && expandedAliases.length > 0) {
        for (const al of expandedAliases) {
          const aliasRawScore = scoreCandidates(
            al.aRaw,
            al.aNorm,
            al.aSlug,
            al.aTokens,
            entry.id,
            primary,
            secondary,
          );
          const mapped = mapAliasScore(aliasRawScore);
          if (mapped > score) {
            score = mapped;
          }
        }
      }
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
      catPriority: entry.kind === "rule" ? (RULE_CATEGORY_PRIORITY[entry.cat] ?? 5) : 0,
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
    if (b.catPriority !== a.catPriority) return b.catPriority - a.catPriority;
    if (kind === "spell") {
      const lvDiff = (a.hit.level ?? 0) - (b.hit.level ?? 0);
      if (lvDiff !== 0) return lvDiff;
    }
    if (a.entry.en.length !== b.entry.en.length) return a.entry.en.length - b.entry.en.length;
    return a.hit.identifier.localeCompare(b.hit.identifier);
  });

  // When ruleset is omitted or "both" on rule/feat queries, interleave top high-confidence 2024 & 2014 hits
  // so both editions surface side-by-side at the top of search results instead of one edition crowding out the other.
  if (isBothEditions && (kind === "rule" || kind === "feat") && rawQuery && scored.length >= 2) {
    const topScore = scored[0]!.score;
    const tierFloor = Math.max(560, topScore - 60);
    const topTier2024 = scored.filter((s) => s.score >= tierFloor && s.entry.r === "2024");
    const topTier2014 = scored.filter((s) => s.score >= tierFloor && s.entry.r === "2014");
    if (topTier2024.length > 0 && topTier2014.length > 0) {
      const rest = scored.filter((s) => s.score < tierFloor);
      const interleaved: ScoredIndexCandidate[] = [];
      const maxLen = Math.max(topTier2024.length, topTier2014.length);
      for (let i = 0; i < maxLen; i++) {
        if (topTier2024[i]) interleaved.push(topTier2024[i]!);
        if (topTier2014[i]) interleaved.push(topTier2014[i]!);
      }
      return [...interleaved, ...rest];
    }
  }

  return scored;
}

export function searchLocalContentIndex(input: Search5eContentInput): Search5eContentResult {
  const limitRaw = input.limit ?? 25;
  const limit = Math.max(1, Math.min(200, Math.floor(Number.isFinite(limitRaw) ? limitRaw : 25)));
  const scored = rankIndexCandidates(input);

  return {
    kind: input.kind,
    total: scored.length,
    results: scored.slice(0, limit).map((s) => s.hit),
  };
}

export function rankRuleIndexEntries(
  query: string,
  ruleset?: RulesetFilter,
  source?: string,
): Array<ScoredIndexCandidate<ContentIndexRuleEntry>> {
  const input: Search5eContentInput = { kind: "rule", query };
  if (ruleset) input.ruleset = ruleset;
  if (source) input.source = source;
  return rankIndexCandidates(input) as Array<ScoredIndexCandidate<ContentIndexRuleEntry>>;
}

export function rankFeatIndexEntries(
  query: string,
  ruleset?: RulesetFilter,
  source?: string,
): Array<ScoredIndexCandidate<ContentIndexFeatEntry>> {
  const input: Search5eContentInput = { kind: "feat", query };
  if (ruleset) input.ruleset = ruleset;
  if (source) input.source = source;
  return rankIndexCandidates(input) as Array<ScoredIndexCandidate<ContentIndexFeatEntry>>;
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
