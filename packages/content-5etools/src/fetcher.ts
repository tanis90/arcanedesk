import { createHash } from "node:crypto";
import { mkdirSync, readFileSync, statSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { toSlugIdentifier } from "./ids.js";
import {
  inferRulesetFromRecord,
  lookupCanonicalClass,
  mapCasterProgression,
  matchesRuleset,
  maxSpellSlotLevelForProgression,
  resolveClassIdentifier,
} from "./mappings.js";
import {
  extractRawEntriesText,
  flattenEntriesToText,
  hasCjk,
  isAsiFeatureRecord,
  parseFeatureActivationHint,
  parseFeatureUsesHint,
  renderEntriesToHtml,
} from "./tags.js";
import type {
  Fetch5eClassBundleInput,
  Fetch5eSpellInput,
  Fetched5eClassBundle,
  Fetched5eSpell,
  FetchOptions,
  ResolvedFeatureSummary,
  ResolvedSubclassBundle,
  Ruleset,
  Search5eContentHit,
  Search5eContentInput,
  Search5eContentResult,
  SubclassAdditionalSpellGroup,
} from "./types.js";

export const DEFAULT_BASE_URLS: readonly string[] = [
  "https://5e.kiwee.top",
  "https://cdn.jsdelivr.net/gh/5etools-mirror-3/5etools-src@main",
  "https://raw.githubusercontent.com/5etools-mirror-3/5etools-src/main",
];

const DEFAULT_CACHE_TTL_MS = 7 * 24 * 60 * 60 * 1000; // 7 days
const DEFAULT_TIMEOUT_MS = 15_000;

const HOMEBREW_OVERLAY_SOURCES = new Set(["WOW"]);

interface RawClassFile {
  class?: Record<string, any>[];
  subclass?: Record<string, any>[];
  classFeature?: Record<string, any>[];
  subclassFeature?: Record<string, any>[];
}

interface RawSpellBookFile {
  spell?: Record<string, any>[];
}

type RawSpellSourcesJson = Record<
  string,
  Record<
    string,
    {
      class?: Array<{ name?: string; ENG_name?: string; source?: string; definedInSource?: string }>;
      classVariant?: Array<{ name?: string; ENG_name?: string; source?: string; definedInSource?: string }>;
    }
  >
>;

function getBaseUrls(options?: FetchOptions): string[] {
  if (options?.baseUrls && options.baseUrls.length > 0) {
    return options.baseUrls.map((u) => u.replace(/\/+$/, ""));
  }
  const envUrls = process.env.ARCANEDESK_5ETOOLS_BASE_URLS;
  if (envUrls && envUrls.trim()) {
    const parsed = envUrls
      .split(",")
      .map((u) => u.trim().replace(/\/+$/, ""))
      .filter(Boolean);
    if (parsed.length > 0) return parsed;
  }
  return [...DEFAULT_BASE_URLS];
}

function getCacheDir(options?: FetchOptions): string {
  return options?.cacheDir ?? join(tmpdir(), "arcanedesk-5etools-cache");
}

function cacheFilePath(cacheDir: string, origin: string, relativePath: string): string {
  const originHash = createHash("sha256").update(origin).digest("hex").slice(0, 12);
  const safePath = relativePath.replace(/[^a-zA-Z0-9._-]+/g, "_");
  return join(cacheDir, `${originHash}__${safePath}`);
}

function readDiskCache<T>(filePath: string, ttlMs: number): T | null {
  try {
    const stats = statSync(filePath);
    if (Date.now() - stats.mtimeMs > ttlMs) {
      return null;
    }
    const raw = readFileSync(filePath, "utf8");
    return JSON.parse(raw) as T;
  } catch {
    return null;
  }
}

function writeDiskCache(filePath: string, cacheDir: string, data: unknown): void {
  try {
    mkdirSync(cacheDir, { recursive: true });
    writeFileSync(filePath, JSON.stringify(data), "utf8");
  } catch {
    // Best-effort cache write; ignore read-only or transient filesystem errors.
  }
}

async function fetchJsonCached<T>(
  origin: string,
  relativePath: string,
  options: FetchOptions | undefined,
  memCache?: Map<string, Promise<unknown>>,
): Promise<T> {
  const cleanRel = relativePath.replace(/^\/+/, "");
  const memKey = `${origin}::${cleanRel}`;
  if (memCache?.has(memKey)) {
    return (await memCache.get(memKey)) as T;
  }

  const run = (async (): Promise<T> => {
    const useDiskCache = !options?.fetchImpl || Boolean(options?.cacheDir);
    const cacheDir = getCacheDir(options);
    const ttlMs = options?.cacheTtlMs ?? DEFAULT_CACHE_TTL_MS;
    const filePath = cacheFilePath(cacheDir, origin, cleanRel);

    if (useDiskCache && ttlMs > 0) {
      const cached = readDiskCache<T>(filePath, ttlMs);
      if (cached !== null) {
        return cached;
      }
    }

    const url = `${origin}/${cleanRel}`;
    const timeoutMs = options?.timeoutMs ?? DEFAULT_TIMEOUT_MS;
    const fetchFn = options?.fetchImpl ?? globalThis.fetch;

    const controller = new AbortController();
    const timer = setTimeout(() => controller.abort(), timeoutMs);
    const combinedSignal = options?.signal
      ? AbortSignal.any([controller.signal, options.signal])
      : controller.signal;
    try {
      const response = await fetchFn(url, {
        signal: combinedSignal,
        headers: { "user-agent": "arcanedesk-content-5etools/0.1" },
      });
      if (!response.ok) {
        throw new Error(`HTTP ${response.status} fetching ${url}`);
      }
      const json = (await response.json()) as T;
      if (useDiskCache && ttlMs > 0) {
        writeDiskCache(filePath, cacheDir, json);
      }
      return json;
    } finally {
      clearTimeout(timer);
    }
  })();

  memCache?.set(memKey, run);
  try {
    return await run;
  } catch (err) {
    memCache?.delete(memKey);
    throw err;
  }
}

function deepClone<T>(val: T): T {
  return JSON.parse(JSON.stringify(val)) as T;
}

function lookupCaseInsensitive<T>(map: Record<string, T> | undefined, key: string): T | undefined {
  if (!map) return undefined;
  if (Object.prototype.hasOwnProperty.call(map, key)) return map[key];
  const lower = key.toLowerCase();
  for (const [k, v] of Object.entries(map)) {
    if (k.toLowerCase() === lower) return v;
  }
  return undefined;
}

function resolveSpellClassesForRecord(
  rawSpell: Record<string, any>,
  sourcesJson: RawSpellSourcesJson | null,
): string[] {
  const classes = new Set<string>();

  // 1. Check inline classes field if present on custom/fixture rawSpell
  const inlineClasses = rawSpell.classes?.fromClassList ?? rawSpell.classes?.fromClassListVariant;
  if (Array.isArray(inlineClasses)) {
    for (const c of inlineClasses) {
      const src = String(c?.source ?? "").toUpperCase();
      const defSrc = String(c?.definedInSource ?? "").toUpperCase();
      if (HOMEBREW_OVERLAY_SOURCES.has(src) || HOMEBREW_OVERLAY_SOURCES.has(defSrc)) continue;
      const id = resolveClassIdentifier(c);
      if (id) classes.add(id);
    }
  }
  if (Array.isArray(rawSpell.spellClasses)) {
    for (const c of rawSpell.spellClasses) {
      const id = resolveClassIdentifier(String(c));
      if (id) classes.add(id);
    }
  }

  // 2. Check data/spells/sources.json
  if (sourcesJson) {
    const spellSource = String(rawSpell.source ?? "PHB").trim();
    const sourceBucket = lookupCaseInsensitive(sourcesJson, spellSource);
    if (sourceBucket) {
      const rawName = String(rawSpell.name ?? "").trim();
      const enName = String(rawSpell.ENG_name ?? "").trim();
      const entry =
        (rawName ? lookupCaseInsensitive(sourceBucket, rawName) : undefined) ??
        (enName ? lookupCaseInsensitive(sourceBucket, enName) : undefined);
      if (entry) {
        const list = [...(entry.class ?? []), ...(entry.classVariant ?? [])];
        for (const c of list) {
          const src = String(c?.source ?? "").toUpperCase();
          const defSrc = String(c?.definedInSource ?? "").toUpperCase();
          if (HOMEBREW_OVERLAY_SOURCES.has(src) || HOMEBREW_OVERLAY_SOURCES.has(defSrc)) continue;
          const id = resolveClassIdentifier(c);
          if (id) classes.add(id);
        }
      }
    }
  }

  return [...classes].sort();
}

function scoreQueryMatch(query: string, candidates: Array<string | undefined>): number {
  const q = query.trim().toLowerCase();
  if (!q) return 1;
  const qSlug = toSlugIdentifier(q);
  let best = 0;
  for (const raw of candidates) {
    if (!raw) continue;
    const c = raw.trim().toLowerCase();
    if (!c) continue;
    if (c === q) best = Math.max(best, 100);
    else if (toSlugIdentifier(c) === qSlug) best = Math.max(best, 95);
    else if (c.startsWith(q)) best = Math.max(best, 80);
    else if (c.includes(q)) best = Math.max(best, 60);
  }
  return best;
}

function selectSpellBookSources(
  spellIndex: Record<string, string>,
  ruleset: Ruleset | undefined,
  explicitSource?: string,
): string[] {
  const indexKeys = Object.keys(spellIndex);
  if (explicitSource) {
    const matched = indexKeys.find((k) => k.toLowerCase() === explicitSource.toLowerCase());
    const rest = selectSpellBookSources(spellIndex, ruleset);
    return matched ? [matched, ...rest.filter((k) => k !== matched)] : rest;
  }

  if (ruleset === "2024") {
    const preferred = ["XPHB", "EFA", "FRHoF"];
    const hits = preferred.filter((p) => indexKeys.some((k) => k.toLowerCase() === p.toLowerCase()));
    if (hits.length > 0) {
      return hits.map((h) => indexKeys.find((k) => k.toLowerCase() === h.toLowerCase())!);
    }
    return indexKeys;
  }

  if (ruleset === "2014") {
    const preferred = ["PHB", "TCE", "XGE", "FTD", "SCAG", "EGW", "AI", "AAG", "SCC", "IDRotF"];
    const hits = preferred
      .map((p) => indexKeys.find((k) => k.toLowerCase() === p.toLowerCase()))
      .filter((k): k is string => Boolean(k));
    const remaining = indexKeys.filter(
      (k) => !hits.includes(k) && k.toUpperCase() !== "XPHB" && k.toUpperCase() !== "EFA" && k.toUpperCase() !== "FRHOF",
    );
    return hits.length > 0 ? [...hits, ...remaining] : indexKeys;
  }

  const preferredAll = ["XPHB", "PHB", "TCE", "XGE"];
  const hits = preferredAll
    .map((p) => indexKeys.find((k) => k.toLowerCase() === p.toLowerCase()))
    .filter((k): k is string => Boolean(k));
  const remaining = indexKeys.filter((k) => !hits.includes(k));
  return [...hits, ...remaining];
}

function resolveSubclassCopy(
  sub: Record<string, any>,
  allSubclasses: Record<string, any>[],
  depth = 0,
): Record<string, any> {
  if (!sub._copy || depth > 5) return sub;
  const copySpec = sub._copy as Record<string, any>;
  const parent = allSubclasses.find((candidate) => {
    if (candidate === sub) return false;
    const sameSource = String(candidate.source ?? "").toUpperCase() === String(copySpec.source ?? "").toUpperCase();
    const sameClassSource =
      String(candidate.classSource ?? "PHB").toUpperCase() === String(copySpec.classSource ?? "PHB").toUpperCase();
    const sameShort =
      String(candidate.shortName ?? "") === String(copySpec.shortName ?? "") ||
      (copySpec.ENG_name && String(candidate.ENG_name ?? "") === String(copySpec.ENG_name));
    const sameName =
      String(candidate.name ?? "") === String(copySpec.name ?? "") ||
      (copySpec.ENG_name && String(candidate.ENG_name ?? "") === String(copySpec.ENG_name));
    return sameSource && sameClassSource && (sameShort || sameName);
  });
  if (!parent) return sub;
  const resolvedParent = resolveSubclassCopy(parent, allSubclasses, depth + 1);
  const merged = deepClone(resolvedParent);
  for (const [k, v] of Object.entries(sub)) {
    if (k === "_copy") continue;
    merged[k] = deepClone(v);
  }
  delete merged._copy;
  return merged;
}

function resolveFeatureCopy(
  feat: Record<string, any>,
  allFeatures: Record<string, any>[],
  isSubclass: boolean,
  depth = 0,
): Record<string, any> {
  if (!feat._copy || depth > 5) return feat;
  const copySpec = feat._copy as Record<string, any>;
  const parent = allFeatures.find((candidate) => {
    if (candidate === feat) return false;
    const sameName =
      String(candidate.name ?? "") === String(copySpec.name ?? "") ||
      (copySpec.ENG_name && String(candidate.ENG_name ?? "") === String(copySpec.ENG_name));
    const sameSource =
      String(candidate.source ?? "PHB").toUpperCase() === String(copySpec.source ?? "PHB").toUpperCase();
    const sameClassSource =
      String(candidate.classSource ?? "PHB").toUpperCase() === String(copySpec.classSource ?? "PHB").toUpperCase();
    const sameLevel = Number(candidate.level ?? 0) === Number(copySpec.level ?? 0);
    if (!sameName || !sameSource || !sameClassSource || !sameLevel) return false;
    if (isSubclass) {
      return (
        String(candidate.subclassShortName ?? "") === String(copySpec.subclassShortName ?? "") &&
        String(candidate.subclassSource ?? "PHB").toUpperCase() ===
          String(copySpec.subclassSource ?? "PHB").toUpperCase()
      );
    }
    return true;
  });
  if (!parent) return feat;
  const resolvedParent = resolveFeatureCopy(parent, allFeatures, isSubclass, depth + 1);
  const merged = deepClone(resolvedParent);
  for (const [k, v] of Object.entries(feat)) {
    if (k === "_copy") continue;
    merged[k] = deepClone(v);
  }
  delete merged._copy;
  return merged;
}

interface ParsedClassFeatureRef {
  name: string;
  className: string;
  classSource: string;
  level: number;
  source: string;
  gainSubclassFeature: boolean;
}

function parseClassFeatureRef(raw: unknown): ParsedClassFeatureRef | null {
  let refStr = "";
  let gainSubclassFeature = false;
  if (typeof raw === "string") {
    refStr = raw;
  } else if (raw && typeof raw === "object") {
    const obj = raw as Record<string, unknown>;
    if (typeof obj.classFeature === "string") {
      refStr = obj.classFeature;
      gainSubclassFeature = Boolean(obj.gainSubclassFeature);
    }
  }
  if (!refStr) return null;
  const parts = refStr.split("|");
  const name = parts[0]?.trim() ?? "";
  const className = parts[1]?.trim() ?? "";
  const classSource = parts[2]?.trim() || "PHB";
  const level = Number.parseInt(parts[3]?.trim() ?? "1", 10);
  const source = parts[4]?.trim() || classSource;
  if (!name || !Number.isFinite(level)) return null;
  return { name, className, classSource, level, source, gainSubclassFeature };
}

interface ParsedSubclassFeatureRef {
  name: string;
  className: string;
  classSource: string;
  subclassShortName: string;
  subclassSource: string;
  level: number;
  source: string;
}

function parseSubclassFeatureRef(raw: unknown): ParsedSubclassFeatureRef | null {
  const refStr =
    typeof raw === "string"
      ? raw
      : raw && typeof raw === "object" && typeof (raw as Record<string, unknown>).subclassFeature === "string"
        ? String((raw as Record<string, unknown>).subclassFeature)
        : "";
  if (!refStr) return null;
  const parts = refStr.split("|");
  const name = parts[0]?.trim() ?? "";
  const className = parts[1]?.trim() ?? "";
  const classSource = parts[2]?.trim() || "PHB";
  const subclassShortName = parts[3]?.trim() ?? "";
  const subclassSource = parts[4]?.trim() || "PHB";
  const level = Number.parseInt(parts[5]?.trim() ?? "1", 10);
  const source = parts[6]?.trim() || subclassSource;
  if (!name || !Number.isFinite(level)) return null;
  return { name, className, classSource, subclassShortName, subclassSource, level, source };
}

function findMatchingClassFeature(
  ref: ParsedClassFeatureRef,
  allFeatures: Record<string, any>[],
): Record<string, any> | null {
  const targetNameLower = ref.name.toLowerCase();
  const targetClassSource = ref.classSource.toUpperCase();
  const targetSource = ref.source.toUpperCase();

  // Exact match on name + level + classSource + source
  for (const f of allFeatures) {
    const fName = String(f.name ?? "").trim().toLowerCase();
    const fEn = String(f.ENG_name ?? "").trim().toLowerCase();
    const fClassSrc = String(f.classSource ?? "PHB").toUpperCase();
    const fSrc = String(f.source ?? fClassSrc).toUpperCase();
    if (
      Number(f.level) === ref.level &&
      fClassSrc === targetClassSource &&
      fSrc === targetSource &&
      (fName === targetNameLower || (fEn && fEn === targetNameLower))
    ) {
      return resolveFeatureCopy(f, allFeatures, false);
    }
  }

  // Fallback ignoring feature source
  for (const f of allFeatures) {
    const fName = String(f.name ?? "").trim().toLowerCase();
    const fEn = String(f.ENG_name ?? "").trim().toLowerCase();
    const fClassSrc = String(f.classSource ?? "PHB").toUpperCase();
    if (
      Number(f.level) === ref.level &&
      fClassSrc === targetClassSource &&
      (fName === targetNameLower || (fEn && fEn === targetNameLower))
    ) {
      return resolveFeatureCopy(f, allFeatures, false);
    }
  }

  return null;
}

function findMatchingSubclassFeature(
  ref: ParsedSubclassFeatureRef,
  allFeatures: Record<string, any>[],
): Record<string, any> | null {
  const targetNameLower = ref.name.toLowerCase();
  const targetClassSource = ref.classSource.toUpperCase();
  const targetSubShort = ref.subclassShortName.toLowerCase();
  const targetSubSource = ref.subclassSource.toUpperCase();
  const targetSource = ref.source.toUpperCase();

  for (const f of allFeatures) {
    const fName = String(f.name ?? "").trim().toLowerCase();
    const fEn = String(f.ENG_name ?? "").trim().toLowerCase();
    const fClassSrc = String(f.classSource ?? "PHB").toUpperCase();
    const fSubShort = String(f.subclassShortName ?? "").trim().toLowerCase();
    const fSubEnShort = String(f.ENG_subclassShortName ?? "").trim().toLowerCase();
    const fSubSrc = String(f.subclassSource ?? "PHB").toUpperCase();
    const fSrc = String(f.source ?? fSubSrc).toUpperCase();
    const shortMatch = !targetSubShort || fSubShort === targetSubShort || (fSubEnShort && fSubEnShort === targetSubShort);
    if (
      Number(f.level) === ref.level &&
      fClassSrc === targetClassSource &&
      fSubSrc === targetSubSource &&
      fSrc === targetSource &&
      shortMatch &&
      (fName === targetNameLower || (fEn && fEn === targetNameLower))
    ) {
      return resolveFeatureCopy(f, allFeatures, true);
    }
  }

  // Fallback relaxing classSource/source for _copy bridge subclasses
  for (const f of allFeatures) {
    const fName = String(f.name ?? "").trim().toLowerCase();
    const fEn = String(f.ENG_name ?? "").trim().toLowerCase();
    const fSubShort = String(f.subclassShortName ?? "").trim().toLowerCase();
    const fSubSrc = String(f.subclassSource ?? "PHB").toUpperCase();
    const shortMatch = !targetSubShort || fSubShort === targetSubShort;
    if (
      Number(f.level) === ref.level &&
      fSubSrc === targetSubSource &&
      shortMatch &&
      (fName === targetNameLower || (fEn && fEn === targetNameLower))
    ) {
      return resolveFeatureCopy(f, allFeatures, true);
    }
  }

  return null;
}

function collectEmbeddedFeatureRefs(
  entries: unknown,
  out: Array<{ kind: "class" | "subclass"; raw: Record<string, unknown> }>,
): void {
  if (!entries) return;
  if (Array.isArray(entries)) {
    for (const item of entries) collectEmbeddedFeatureRefs(item, out);
    return;
  }
  if (typeof entries === "object") {
    const obj = entries as Record<string, unknown>;
    if (obj.type === "refClassFeature" && typeof obj.classFeature === "string") {
      out.push({ kind: "class", raw: obj });
      return;
    }
    if (obj.type === "refSubclassFeature" && typeof obj.subclassFeature === "string") {
      out.push({ kind: "subclass", raw: obj });
      return;
    }
    if (obj.entries != null) collectEmbeddedFeatureRefs(obj.entries, out);
    if (obj.items != null) collectEmbeddedFeatureRefs(obj.items, out);
  }
}

export async function search5eContent(
  input: Search5eContentInput,
  options?: FetchOptions,
): Promise<Search5eContentResult> {
  const kind = input.kind;
  const query = String(input.query ?? "").trim();
  const limit = Math.max(1, Math.min(200, input.limit ?? 25));
  const baseUrls = getBaseUrls(options);
  const errors: string[] = [];

  for (const origin of baseUrls) {
    const memCache = new Map<string, Promise<unknown>>();
    try {
      if (kind === "class" || kind === "subclass") {
        const classIndex = await fetchJsonCached<Record<string, string>>(origin, "data/class/index.json", options, memCache);
        let entriesToLoad = Object.entries(classIndex);

        if (input.className) {
          const targetClassId = resolveClassIdentifier(input.className);
          const filtered = entriesToLoad.filter(([key]) => resolveClassIdentifier(key) === targetClassId);
          if (filtered.length > 0) entriesToLoad = filtered;
        }

        const loadedFiles = await Promise.allSettled(
          entriesToLoad.map(async ([key, file]) => ({
            key,
            data: await fetchJsonCached<RawClassFile>(origin, `data/class/${file}`, options, memCache),
          })),
        );

        const scoredHits: Array<{ score: number; hit: Search5eContentHit }> = [];

        if (kind === "class") {
          for (const res of loadedFiles) {
            if (res.status !== "fulfilled") continue;
            for (const cls of res.value.data.class ?? []) {
              const src = String(cls.source ?? "PHB").trim();
              if (HOMEBREW_OVERLAY_SOURCES.has(src.toUpperCase())) continue;
              const recRuleset = inferRulesetFromRecord(cls);
              if (input.ruleset && recRuleset !== input.ruleset) continue;
              const enName = String(cls.ENG_name ?? cls.name ?? "").trim();
              const rawName = String(cls.name ?? enName).trim();
              const zhName = hasCjk(rawName) ? rawName : undefined;
              const identifier = resolveClassIdentifier(cls);
              const score = scoreQueryMatch(query, [rawName, enName, identifier]);
              if (score <= 0) continue;
              const hit: Search5eContentHit = {
                kind: "class",
                identifier,
                name: rawName,
                enName,
                source: src,
                ruleset: recRuleset,
              };
              if (zhName) hit.zhName = zhName;
              scoredHits.push({ score, hit });
            }
          }
        } else {
          // subclass
          for (const res of loadedFiles) {
            if (res.status !== "fulfilled") continue;
            const rawSubs = res.value.data.subclass ?? [];
            // Deduplicate backwards-compat PHB-on-XPHB copies if native exists
            const seenSubKeys = new Set<string>();
            for (const rawSub of rawSubs) {
              const sub = resolveSubclassCopy(rawSub, rawSubs);
              const src = String(sub.source ?? "PHB").trim();
              if (HOMEBREW_OVERLAY_SOURCES.has(src.toUpperCase())) continue;
              const classSrc = String(sub.classSource ?? "PHB").trim();
              // Backwards-compat bridge entry: source="PHB", classSource="XPHB" without edition="one"
              const isBridge = classSrc.toUpperCase() === "XPHB" && src.toUpperCase() !== "XPHB" && sub.edition !== "one";
              if (isBridge && rawSubs.some((other) => other.ENG_name === sub.ENG_name && String(other.source).toUpperCase() === "XPHB")) {
                continue;
              }
              const recRuleset: Ruleset = classSrc.toUpperCase() === "XPHB" || inferRulesetFromRecord(sub) === "2024" ? "2024" : "2014";
              if (input.ruleset && recRuleset !== input.ruleset) continue;

              const classIdentifier = resolveClassIdentifier(String(sub.className ?? res.value.key));
              if (input.className && classIdentifier !== resolveClassIdentifier(input.className)) continue;

              const enName = String(sub.ENG_name ?? sub.ENG_shortName ?? sub.name ?? "").trim();
              const rawName = String(sub.name ?? enName).trim();
              const shortName = String(sub.shortName ?? rawName).trim();
              const zhName = hasCjk(rawName) ? rawName : undefined;
              const identifier = toSlugIdentifier(enName || shortName || rawName);
              const dedupeKey = `${classIdentifier}:${identifier}:${recRuleset}:${src}`;
              if (seenSubKeys.has(dedupeKey)) continue;
              seenSubKeys.add(dedupeKey);

              const score = scoreQueryMatch(query, [
                rawName,
                shortName,
                enName,
                String(sub.ENG_shortName ?? ""),
                identifier,
              ]);
              if (score <= 0) continue;

              const hit: Search5eContentHit = {
                kind: "subclass",
                identifier,
                name: rawName,
                shortName,
                enName,
                source: src,
                ruleset: recRuleset,
                className: String(sub.className ?? ""),
                classIdentifier,
              };
              if (zhName) hit.zhName = zhName;
              scoredHits.push({ score, hit });
            }
          }
        }

        scoredHits.sort((a, b) => b.score - a.score || a.hit.identifier.localeCompare(b.hit.identifier));
        return {
          kind,
          total: scoredHits.length,
          results: scoredHits.slice(0, limit).map((s) => s.hit),
        };
      }

      if (kind === "spell") {
        const spellIndex = await fetchJsonCached<Record<string, string>>(origin, "data/spells/index.json", options, memCache);
        const sourcesJson = await fetchJsonCached<RawSpellSourcesJson>(
          origin,
          "data/spells/sources.json",
          options,
          memCache,
        ).catch(() => null);

        const targetBooks = selectSpellBookSources(
          spellIndex,
          input.ruleset,
          undefined,
        ).slice(0, input.ruleset ? 6 : 4);

        const books = await Promise.allSettled(
          targetBooks.map(async (srcKey) => ({
            srcKey,
            data: await fetchJsonCached<RawSpellBookFile>(origin, `data/spells/${spellIndex[srcKey]!}`, options, memCache),
          })),
        );

        const targetClassId = input.className ? resolveClassIdentifier(input.className) : null;
        const scoredHits: Array<{ score: number; hit: Search5eContentHit & { spellClasses: string[] } }> = [];

        for (const res of books) {
          if (res.status !== "fulfilled") continue;
          for (const sp of res.value.data.spell ?? []) {
            if (!matchesRuleset(sp, input.ruleset)) continue;
            const spellClasses = resolveSpellClassesForRecord(sp, sourcesJson);
            if (targetClassId && !spellClasses.includes(targetClassId)) continue;

            const enName = String(sp.ENG_name ?? sp.name ?? "").trim();
            const rawName = String(sp.name ?? enName).trim();
            const zhName = hasCjk(rawName) ? rawName : undefined;
            const identifier = toSlugIdentifier(enName || rawName);
            const score = scoreQueryMatch(query, [rawName, enName, identifier]);
            if (score <= 0) continue;

            const hit: Search5eContentHit & { spellClasses: string[] } = {
              kind: "spell",
              identifier,
              name: rawName,
              enName,
              source: String(sp.source ?? res.value.srcKey),
              ruleset: inferRulesetFromRecord(sp),
              level: Number(sp.level ?? 0),
              school: String(sp.school ?? "V"),
              spellClasses,
            };
            if (zhName) hit.zhName = zhName;
            scoredHits.push({ score, hit });
          }
        }

        scoredHits.sort(
          (a, b) =>
            b.score - a.score ||
            (a.hit.level ?? 0) - (b.hit.level ?? 0) ||
            a.hit.identifier.localeCompare(b.hit.identifier),
        );
        return {
          kind,
          total: scoredHits.length,
          results: scoredHits.slice(0, limit).map((s) => s.hit),
        };
      }

      throw new Error(`Unsupported search kind "${String(kind)}"`);
    } catch (err) {
      errors.push(`${origin}: ${err instanceof Error ? err.message : String(err)}`);
    }
  }

  throw new Error(`Failed to search 5e.tools (${kind}) across all mirrors:\n- ${errors.join("\n- ")}`);
}

async function fetchSpellFromOrigin(
  origin: string,
  isPrimary: boolean,
  input: Fetch5eSpellInput,
  options: FetchOptions | undefined,
  memCache: Map<string, Promise<unknown>>,
): Promise<Fetched5eSpell | null> {
  const rawInputName = String(input.name ?? "").replace(/#c$/i, "").trim();
  if (!rawInputName) throw new Error("fetch5eSpell requires a non-empty `name`.");
  const [namePart, inlineSource] = rawInputName.split("|").map((s) => s.trim());
  const targetName = namePart || rawInputName;
  const explicitSource = input.source?.trim() || inlineSource || undefined;

  const spellIndex = await fetchJsonCached<Record<string, string>>(origin, "data/spells/index.json", options, memCache);
  const sourcesJson = await fetchJsonCached<RawSpellSourcesJson>(
    origin,
    "data/spells/sources.json",
    options,
    memCache,
  ).catch(() => null);

  const bookSources = selectSpellBookSources(spellIndex, input.ruleset, explicitSource);
  const lowerTarget = targetName.toLowerCase();
  const slugTarget = toSlugIdentifier(targetName);

  for (const srcKey of bookSources) {
    const file = spellIndex[srcKey];
    if (!file) continue;
    let book: RawSpellBookFile;
    try {
      book = await fetchJsonCached<RawSpellBookFile>(origin, `data/spells/${file}`, options, memCache);
    } catch {
      continue;
    }
    const spells = Array.isArray(book?.spell) ? book.spell : [];
    const found = spells.find((sp) => {
      if (explicitSource && String(sp.source ?? "").toLowerCase() !== explicitSource.toLowerCase() && srcKey.toLowerCase() === explicitSource.toLowerCase()) {
        // allow matching inside explicit book
      }
      const rawName = String(sp.name ?? "").trim();
      const enName = String(sp.ENG_name ?? "").trim();
      if (rawName.toLowerCase() === lowerTarget) return true;
      if (enName && enName.toLowerCase() === lowerTarget) return true;
      if (toSlugIdentifier(enName || rawName) === slugTarget && /[a-z]/i.test(targetName)) return true;
      return false;
    });
    if (!found) continue;

    const enName = String(found.ENG_name ?? found.name ?? targetName).trim();
    const rawName = String(found.name ?? enName).trim();
    const zhName = hasCjk(rawName) ? rawName : undefined;
    const actualSource = String(found.source ?? srcKey).trim();
    const ruleset = inferRulesetFromRecord(found);
    const identifier = toSlugIdentifier(enName || rawName);
    const spellClasses = resolveSpellClassesForRecord(found, sourcesJson);

    const result: Fetched5eSpell = {
      rawSpell: deepClone(found),
      identifier,
      enName,
      source: actualSource,
      ruleset,
      spellClasses,
      origin,
      fellBackToEnglish: !isPrimary || !hasCjk(rawName),
    };
    if (zhName) result.zhName = zhName;
    return result;
  }

  return null;
}

export async function fetch5eSpell(
  input: Fetch5eSpellInput,
  options?: FetchOptions,
): Promise<Fetched5eSpell> {
  const baseUrls = getBaseUrls(options);
  const errors: string[] = [];

  for (let i = 0; i < baseUrls.length; i++) {
    const origin = baseUrls[i]!;
    const memCache = new Map<string, Promise<unknown>>();
    try {
      const found = await fetchSpellFromOrigin(origin, i === 0, input, options, memCache);
      if (found) return found;
      errors.push(`${origin}: spell "${input.name}" not found`);
    } catch (err) {
      errors.push(`${origin}: ${err instanceof Error ? err.message : String(err)}`);
    }
  }

  throw new Error(`Failed to fetch 5e.tools spell "${input.name}" across all mirrors:\n- ${errors.join("\n- ")}`);
}

function selectClassRecordForRuleset(
  classes: Record<string, any>[],
  requestedRuleset: Ruleset | undefined,
): { rawClass: Record<string, any>; ruleset: Ruleset } {
  const valid = classes.filter((c) => !HOMEBREW_OVERLAY_SOURCES.has(String(c.source ?? "").toUpperCase()));
  const pool = valid.length > 0 ? valid : classes;
  if (pool.length === 0) {
    throw new Error("Class file contains no class entries.");
  }

  if (requestedRuleset === "2024") {
    const xphb =
      pool.find((c) => String(c.source ?? "").toUpperCase() === "XPHB") ??
      pool.find((c) => inferRulesetFromRecord(c) === "2024");
    if (xphb) return { rawClass: xphb, ruleset: "2024" };
    return { rawClass: pool[0]!, ruleset: "2024" };
  }

  if (requestedRuleset === "2014") {
    const phb =
      pool.find((c) => String(c.source ?? "").toUpperCase() === "PHB") ??
      pool.find((c) => inferRulesetFromRecord(c) === "2014") ??
      pool[0]!;
    return { rawClass: phb, ruleset: "2014" };
  }

  // Default when omitted: prefer 2024 XPHB if available, otherwise 2014 PHB
  const xphb = pool.find((c) => String(c.source ?? "").toUpperCase() === "XPHB" || inferRulesetFromRecord(c) === "2024");
  if (xphb) return { rawClass: xphb, ruleset: "2024" };
  return { rawClass: pool[0]!, ruleset: inferRulesetFromRecord(pool[0]!) };
}

function subclassMatchesQuery(sub: Record<string, any>, query: string): boolean {
  const q = query.trim().toLowerCase();
  if (!q) return false;
  const qSlug = toSlugIdentifier(q);
  const candidates = [
    String(sub.name ?? ""),
    String(sub.shortName ?? ""),
    String(sub.ENG_name ?? ""),
    String(sub.ENG_shortName ?? ""),
  ]
    .map((s) => s.trim())
    .filter(Boolean);

  for (const c of candidates) {
    const cl = c.toLowerCase();
    if (cl === q) return true;
    if (toSlugIdentifier(cl) === qSlug) return true;
    // Match "Life" <-> "Life Domain" or "生命" <-> "生命领域"
    const strippedEn = cl.replace(/\s+(?:domain|oath|circle|college|way|school|path|patron|archetype|conclave)$/i, "");
    const strippedQueryEn = q.replace(/\s+(?:domain|oath|circle|college|way|school|path|patron|archetype|conclave)$/i, "");
    if (strippedEn && strippedEn === strippedQueryEn) return true;
    const strippedZh = cl.replace(/(?:领域|之誓|结社|学院|宗派|学派|道途|范型)$/, "");
    const strippedQueryZh = q.replace(/(?:领域|之誓|结社|学院|宗派|学派|道途|范型)$/, "");
    if (strippedZh && strippedZh.length >= 2 && strippedZh === strippedQueryZh) return true;
  }
  return false;
}

function scoreSubclassRulesetAffinity(sub: Record<string, any>, ruleset: Ruleset, classSource: string): number {
  const src = String(sub.source ?? "PHB").toUpperCase();
  const cSrc = String(sub.classSource ?? "PHB").toUpperCase();
  const targetClassSrc = classSource.toUpperCase();

  if (ruleset === "2024") {
    if (src === "XPHB" && cSrc === "XPHB") return 100;
    if (sub.edition === "one") return 95;
    if (cSrc === targetClassSrc) return 80;
    return 40;
  }

  // 2014
  if (src === "XPHB" || sub.edition === "one") return -1;
  if (cSrc === "XPHB") return -1;
  if (cSrc === targetClassSrc && src === "PHB") return 100;
  if (cSrc === targetClassSrc) return 90;
  return 50;
}

function buildFeatureSummary(
  rawFeat: Record<string, any>,
  opts: {
    level: number;
    isSubclass: boolean;
    subclassIdentifier?: string;
    subclassName?: string;
    gainSubclassFeature?: boolean;
    usedIdentifiers: Set<string>;
  },
): ResolvedFeatureSummary {
  const enName = String(rawFeat.ENG_name ?? rawFeat.name ?? "Feature").trim();
  const name = String(rawFeat.name ?? enName).trim();
  const zhName = hasCjk(name) ? name : undefined;
  const baseIdentifier = toSlugIdentifier(enName || name);

  let identifier = baseIdentifier;
  if (opts.usedIdentifiers.has(identifier)) {
    if (opts.isSubclass && opts.subclassIdentifier && !identifier.startsWith(`${opts.subclassIdentifier}-`)) {
      const subScoped = `${opts.subclassIdentifier}-${baseIdentifier}`;
      identifier = opts.usedIdentifiers.has(subScoped) ? `${subScoped}-lv${opts.level}` : subScoped;
    } else {
      identifier = `${baseIdentifier}-lv${opts.level}`;
    }
    let counter = 2;
    while (opts.usedIdentifiers.has(identifier)) {
      identifier = `${baseIdentifier}-lv${opts.level}-${counter++}`;
    }
  }
  opts.usedIdentifiers.add(identifier);

  const rawEntriesText = extractRawEntriesText(rawFeat.entries);
  const plainText = flattenEntriesToText(rawFeat.entries);
  const htmlDescription = renderEntriesToHtml(rawFeat.entries);
  const activationHint = parseFeatureActivationHint(rawEntriesText);
  const usesHint = parseFeatureUsesHint(rawEntriesText);
  const isAsi = !opts.isSubclass && isAsiFeatureRecord(enName, name);

  const summary: ResolvedFeatureSummary = {
    identifier,
    baseIdentifier,
    name,
    enName,
    source: String(rawFeat.source ?? (opts.isSubclass ? rawFeat.subclassSource : rawFeat.classSource) ?? "PHB").trim(),
    level: opts.level,
    isSubclass: opts.isSubclass,
    isAsi,
    plainText,
    htmlDescription,
    rawFeature: deepClone(rawFeat),
  };

  if (zhName) summary.zhName = zhName;
  if (typeof rawFeat.page === "number") summary.page = rawFeat.page;
  if (opts.subclassIdentifier) summary.subclassIdentifier = opts.subclassIdentifier;
  if (opts.subclassName) summary.subclassName = opts.subclassName;
  if (opts.gainSubclassFeature) summary.gainSubclassFeature = true;
  if (activationHint) summary.activationHint = activationHint;
  if (usesHint) summary.usesHint = usesHint;

  if (rawFeat.consumes && typeof rawFeat.consumes === "object") {
    const c = rawFeat.consumes as Record<string, unknown>;
    const cEn = typeof c.ENG_name === "string" ? c.ENG_name.trim() : undefined;
    const cName = String(c.name ?? cEn ?? "").trim();
    if (cName) {
      const consumeObj: NonNullable<ResolvedFeatureSummary["consumes"]> = {
        name: cName,
        targetIdentifier: toSlugIdentifier(cEn || cName),
      };
      if (cEn) consumeObj.enName = cEn;
      if (typeof c.amount === "number") consumeObj.amount = c.amount;
      summary.consumes = consumeObj;
    }
  }

  return summary;
}

function extractAdditionalSpellRefsByLevel(
  additionalSpells: unknown,
  maxLevel: number,
): {
  grantByLevel: Map<number, string[]>;
  allExtraRefs: string[];
} {
  const grantByLevel = new Map<number, string[]>();
  const allExtraRefs = new Set<string>();

  if (!Array.isArray(additionalSpells) || additionalSpells.length === 0) {
    return { grantByLevel, allExtraRefs: [] };
  }

  // If there are multiple named variant blocks (e.g., Land Druid terrains), include all spells in pack
  // but only auto-grant on Subclass Item when there's a single block or unnamed block.
  const canAutoGrant =
    additionalSpells.length === 1 ||
    additionalSpells.every((b) => b && typeof b === "object" && !(b as Record<string, unknown>).name);

  for (const block of additionalSpells) {
    if (!block || typeof block !== "object") continue;
    const obj = block as Record<string, unknown>;
    for (const bucketKey of ["prepared", "known", "innate"] as const) {
      const bucket = obj[bucketKey];
      if (!bucket || typeof bucket !== "object") continue;
      for (const [lvlStr, listRaw] of Object.entries(bucket as Record<string, unknown>)) {
        const reqLevel = Number.parseInt(lvlStr, 10);
        if (!Number.isFinite(reqLevel) || reqLevel > maxLevel) continue;
        const collectStrings = (node: unknown): string[] => {
          if (typeof node === "string") return [node];
          if (Array.isArray(node)) return node.flatMap(collectStrings);
          if (node && typeof node === "object") {
            const nObj = node as Record<string, unknown>;
            if (Array.isArray(nObj._)) return nObj._.flatMap(collectStrings);
          }
          return [];
        };
        const refs = collectStrings(listRaw)
          .map((r) => r.replace(/#c$/i, "").trim())
          .filter(Boolean);

        for (const r of refs) allExtraRefs.add(r);
        if (canAutoGrant && (bucketKey === "prepared" || bucketKey === "known") && refs.length > 0) {
          const existing = grantByLevel.get(reqLevel) ?? [];
          for (const r of refs) {
            if (!existing.includes(r)) existing.push(r);
          }
          grantByLevel.set(reqLevel, existing);
        }
      }
    }
  }

  return { grantByLevel, allExtraRefs: [...allExtraRefs] };
}

export async function fetch5eClassBundle(
  input: Fetch5eClassBundleInput,
  options?: FetchOptions,
): Promise<Fetched5eClassBundle> {
  const classQuery = String(input.className ?? "").trim();
  if (!classQuery) {
    throw new Error("fetch5eClassBundle requires a non-empty `className`.");
  }
  const maxLevel = Math.max(1, Math.min(20, Math.floor(input.maxLevel ?? 20)));
  const includeSpells = input.includeSpells !== false;
  const includeVariants = Boolean(input.includeVariants);
  const canonicalMeta = lookupCanonicalClass(classQuery);

  const baseUrls = getBaseUrls(options);
  const errors: string[] = [];

  for (let i = 0; i < baseUrls.length; i++) {
    const origin = baseUrls[i]!;
    const isPrimary = i === 0;
    const memCache = new Map<string, Promise<unknown>>();

    try {
      const classIndex = await fetchJsonCached<Record<string, string>>(origin, "data/class/index.json", options, memCache);

      // Locate class file in index.json
      let classFile: string | undefined;
      if (canonicalMeta) {
        classFile = lookupCaseInsensitive(classIndex, canonicalMeta.identifier) ?? canonicalMeta.fileName;
      } else {
        const slug = toSlugIdentifier(classQuery);
        classFile = lookupCaseInsensitive(classIndex, slug) ?? lookupCaseInsensitive(classIndex, classQuery);
      }

      if (!classFile) {
        // Scan class files in index to match Chinese / English name inside
        for (const [, candidateFile] of Object.entries(classIndex)) {
          try {
            const candidateData = await fetchJsonCached<RawClassFile>(
              origin,
              `data/class/${candidateFile}`,
              options,
              memCache,
            );
            const hit = (candidateData.class ?? []).some(
              (c) =>
                String(c.name ?? "").trim().toLowerCase() === classQuery.toLowerCase() ||
                String(c.ENG_name ?? "").trim().toLowerCase() === classQuery.toLowerCase(),
            );
            if (hit) {
              classFile = candidateFile;
              break;
            }
          } catch {
            // ignore broken homebrew entries
          }
        }
      }

      if (!classFile) {
        errors.push(`${origin}: class "${classQuery}" not found in data/class/index.json`);
        continue;
      }

      const rawClassFile = await fetchJsonCached<RawClassFile>(origin, `data/class/${classFile}`, options, memCache);
      const { rawClass, ruleset } = selectClassRecordForRuleset(rawClassFile.class ?? [], input.ruleset);

      const classIdentifier = resolveClassIdentifier(rawClass);
      const enName = String(rawClass.ENG_name ?? canonicalMeta?.enName ?? rawClass.name ?? classIdentifier).trim();
      const rawName = String(rawClass.name ?? enName).trim();
      const zhName = hasCjk(rawName) ? rawName : undefined;
      const classSource = String(rawClass.source ?? (ruleset === "2024" ? "XPHB" : "PHB")).trim();

      const allRawClassFeatures = rawClassFile.classFeature ?? [];
      const allRawSubclassFeatures = rawClassFile.subclassFeature ?? [];
      const allRawSubclasses = (rawClassFile.subclass ?? []).map((s) =>
        resolveSubclassCopy(s, rawClassFile.subclass ?? []),
      );

      // Compute subclassUnlockLevel across full class progression
      let subclassUnlockLevel: number | null = null;
      for (const cfEntry of rawClass.classFeatures ?? []) {
        const parsed = parseClassFeatureRef(cfEntry);
        if (parsed?.gainSubclassFeature) {
          if (subclassUnlockLevel === null || parsed.level < subclassUnlockLevel) {
            subclassUnlockLevel = parsed.level;
          }
        }
      }

      const usedIdentifiers = new Set<string>();
      const resolvedClassFeatures: ResolvedFeatureSummary[] = [];
      const visitedClassFeatKeys = new Set<string>();

      const expandClassFeature = (ref: ParsedClassFeatureRef): void => {
        if (ref.level < 1 || ref.level > maxLevel) return;
        const visitKey = `${ref.name}|${ref.classSource}|${ref.level}|${ref.source}`;
        if (visitedClassFeatKeys.has(visitKey)) return;
        visitedClassFeatKeys.add(visitKey);

        const rawFeat = findMatchingClassFeature(ref, allRawClassFeatures);
        if (!rawFeat) return;
        if (rawFeat.isClassFeatureVariant === true && !includeVariants) return;

        const summary = buildFeatureSummary(rawFeat, {
          level: ref.level,
          isSubclass: false,
          gainSubclassFeature: ref.gainSubclassFeature,
          usedIdentifiers,
        });
        resolvedClassFeatures.push(summary);

        const embeddedRefs: Array<{ kind: "class" | "subclass"; raw: Record<string, unknown> }> = [];
        collectEmbeddedFeatureRefs(rawFeat.entries, embeddedRefs);
        for (const child of embeddedRefs) {
          if (child.kind === "class") {
            const childRef = parseClassFeatureRef(child.raw);
            if (childRef) expandClassFeature(childRef);
          }
        }
      };

      for (const cfEntry of rawClass.classFeatures ?? []) {
        const parsed = parseClassFeatureRef(cfEntry);
        if (parsed) expandClassFeature(parsed);
      }

      const asiLevels = [
        ...new Set(resolvedClassFeatures.filter((f) => f.isAsi).map((f) => f.level)),
      ].sort((a, b) => a - b);

      const subclassHeaderFeat = resolvedClassFeatures.find(
        (f) => f.gainSubclassFeature && f.level === subclassUnlockLevel,
      );
      const grantableClassFeatures = resolvedClassFeatures.filter(
        (f) => !f.isAsi && !f.gainSubclassFeature,
      );

      // Resolve requested subclasses
      const selectedRawSubclasses: Record<string, any>[] = [];
      if (input.subclassNames && input.subclassNames.length > 0) {
        for (const subQuery of input.subclassNames) {
          const candidates = allRawSubclasses
            .filter((s) => !HOMEBREW_OVERLAY_SOURCES.has(String(s.source ?? "").toUpperCase()))
            .filter((s) => subclassMatchesQuery(s, subQuery))
            .map((s) => ({ s, score: scoreSubclassRulesetAffinity(s, ruleset, classSource) }))
            .filter((x) => x.score >= 0)
            .sort((a, b) => b.score - a.score);

          if (candidates[0]) {
            selectedRawSubclasses.push(candidates[0].s);
          } else {
            // Fallback without strict 2014/2024 negative filter if user explicitly named an off-edition subclass
            const anyMatch = allRawSubclasses.find((s) => subclassMatchesQuery(s, subQuery));
            if (anyMatch) selectedRawSubclasses.push(anyMatch);
          }
        }
      } else if (input.includeAllSubclasses) {
        const bestBySlug = new Map<string, { s: Record<string, any>; score: number }>();
        for (const s of allRawSubclasses) {
          if (HOMEBREW_OVERLAY_SOURCES.has(String(s.source ?? "").toUpperCase())) continue;
          const score = scoreSubclassRulesetAffinity(s, ruleset, classSource);
          if (score < 0) continue;
          const slug = toSlugIdentifier(String(s.ENG_name ?? s.shortName ?? s.name ?? ""));
          const prev = bestBySlug.get(slug);
          if (!prev || score > prev.score) {
            bestBySlug.set(slug, { s, score });
          }
        }
        for (const { s } of bestBySlug.values()) {
          selectedRawSubclasses.push(s);
        }
      }

      const resolvedSubclasses: ResolvedSubclassBundle[] = [];
      const pendingSubclassSpellGrants = new Map<string, Map<number, string[]>>();
      const allExtraSpellRefs = new Set<string>();

      // Class-level additionalSpells (if any)
      for (const r of extractAdditionalSpellRefsByLevel(rawClass.additionalSpells, maxLevel).allExtraRefs) {
        allExtraSpellRefs.add(r);
      }

      for (const rawSub of selectedRawSubclasses) {
        const subEnName = String(rawSub.ENG_name ?? rawSub.ENG_shortName ?? rawSub.name ?? "Subclass").trim();
        const subName = String(rawSub.name ?? subEnName).trim();
        const subShortName = String(rawSub.shortName ?? subName).trim();
        const subZhName = hasCjk(subName) ? subName : undefined;
        const subIdentifier = toSlugIdentifier(subEnName || subShortName || subName);
        const subFeatures: ResolvedFeatureSummary[] = [];
        const visitedSubFeatKeys = new Set<string>();

        const expandSubclassFeature = (ref: ParsedSubclassFeatureRef): void => {
          if (ref.level < 1 || ref.level > maxLevel) return;
          const visitKey = `${ref.name}|${ref.classSource}|${ref.subclassShortName}|${ref.subclassSource}|${ref.level}|${ref.source}`;
          if (visitedSubFeatKeys.has(visitKey)) return;
          visitedSubFeatKeys.add(visitKey);

          const rawFeat = findMatchingSubclassFeature(ref, allRawSubclassFeatures);
          if (!rawFeat) return;
          if (rawFeat.isClassFeatureVariant === true && !includeVariants) return;

          const embeddedRefs: Array<{ kind: "class" | "subclass"; raw: Record<string, unknown> }> = [];
          collectEmbeddedFeatureRefs(rawFeat.entries, embeddedRefs);

          // Note: Top-level subclass intro feature at unlock level often wraps child refSubclassFeatures
          // AND has flavor prose/tables. Keep it if it has non-empty plainText or no children, and expand all children!
          const plain = flattenEntriesToText(rawFeat.entries).trim();
          if (plain || embeddedRefs.length === 0) {
            const summary = buildFeatureSummary(rawFeat, {
              level: ref.level,
              isSubclass: true,
              subclassIdentifier: subIdentifier,
              subclassName: subName,
              usedIdentifiers,
            });
            subFeatures.push(summary);
          }

          for (const child of embeddedRefs) {
            if (child.kind === "subclass") {
              const childRef = parseSubclassFeatureRef(child.raw);
              if (childRef) expandSubclassFeature(childRef);
            } else {
              const childRef = parseClassFeatureRef(child.raw);
              if (childRef) expandClassFeature(childRef);
            }
          }
        };

        for (const sfEntry of rawSub.subclassFeatures ?? []) {
          const parsed = parseSubclassFeatureRef(sfEntry);
          if (parsed) expandSubclassFeature(parsed);
        }

        const extractedSpells = extractAdditionalSpellRefsByLevel(rawSub.additionalSpells, maxLevel);
        pendingSubclassSpellGrants.set(subIdentifier, extractedSpells.grantByLevel);
        for (const r of extractedSpells.allExtraRefs) allExtraSpellRefs.add(r);

        const subBundle: ResolvedSubclassBundle = {
          identifier: subIdentifier,
          classIdentifier,
          name: subName,
          shortName: subShortName,
          enName: subEnName,
          source: String(rawSub.source ?? classSource).trim(),
          ruleset,
          additionalSpellGroups: [],
          features: subFeatures,
          rawSubclass: deepClone(rawSub),
        };
        if (subZhName) subBundle.zhName = subZhName;
        if (typeof rawSub.casterProgression === "string") subBundle.casterProgression = rawSub.casterProgression;
        if (typeof rawSub.spellcastingAbility === "string") subBundle.spellcastingAbility = rawSub.spellcastingAbility;
        resolvedSubclasses.push(subBundle);
      }

      // Bundle companion spells when includeSpells !== false
      const bundledSpellsMap = new Map<string, Fetched5eSpell>();
      if (includeSpells) {
        const classProgression = mapCasterProgression(rawClass.casterProgression);
        const hasClassCantrips = Array.isArray(rawClass.cantripProgression) && rawClass.cantripProgression.length > 0;
        let maxClassSlot = maxSpellSlotLevelForProgression(classProgression, maxLevel, ruleset, classIdentifier);
        if (maxClassSlot < 0 && hasClassCantrips) maxClassSlot = 0;

        // Check subclass third-casters (e.g., Eldritch Knight / Arcane Trickster -> Wizard spell list)
        let maxThirdCasterSlot = -1;
        for (const sub of resolvedSubclasses) {
          const subProg = mapCasterProgression(sub.casterProgression);
          if (subProg !== "none") {
            const slot = maxSpellSlotLevelForProgression(subProg, maxLevel, ruleset, classIdentifier);
            maxThirdCasterSlot = Math.max(maxThirdCasterSlot, slot, 0);
          }
        }

        const needsSpellFetch = maxClassSlot >= 0 || maxThirdCasterSlot >= 0 || allExtraSpellRefs.size > 0;
        if (needsSpellFetch) {
          const spellIndex = await fetchJsonCached<Record<string, string>>(
            origin,
            "data/spells/index.json",
            options,
            memCache,
          );
          const sourcesJson = await fetchJsonCached<RawSpellSourcesJson>(
            origin,
            "data/spells/sources.json",
            options,
            memCache,
          ).catch(() => null);

          const editionBooks =
            ruleset === "2024"
              ? selectSpellBookSources(spellIndex, "2024").slice(0, 1) // XPHB
              : ["PHB", "XGE", "TCE"]
                  .map((b) => Object.keys(spellIndex).find((k) => k.toLowerCase() === b.toLowerCase()))
                  .filter((k): k is string => Boolean(k));

          const booksToScan = editionBooks.length > 0 ? editionBooks : Object.keys(spellIndex).slice(0, 3);
          const loadedBooks = await Promise.allSettled(
            booksToScan.map(async (srcKey) => ({
              srcKey,
              data: await fetchJsonCached<RawSpellBookFile>(
                origin,
                `data/spells/${spellIndex[srcKey]!}`,
                options,
                memCache,
              ),
            })),
          );

          const allEditionSpells: Array<{ raw: Record<string, any>; srcKey: string; spellClasses: string[] }> = [];
          for (const res of loadedBooks) {
            if (res.status !== "fulfilled") continue;
            for (const sp of res.value.data.spell ?? []) {
              const spellClasses = resolveSpellClassesForRecord(sp, sourcesJson);
              allEditionSpells.push({ raw: sp, srcKey: res.value.srcKey, spellClasses });
            }
          }

          const addRawSpellToMap = (
            sp: Record<string, any>,
            srcKey: string,
            spellClasses: string[],
            extraClassTag?: string,
          ): Fetched5eSpell => {
            const spEn = String(sp.ENG_name ?? sp.name ?? "Spell").trim();
            const spRawName = String(sp.name ?? spEn).trim();
            const spZh = hasCjk(spRawName) ? spRawName : undefined;
            const spId = toSlugIdentifier(spEn || spRawName);
            const existing = bundledSpellsMap.get(spId);
            const mergedClasses = new Set<string>([...(existing?.spellClasses ?? []), ...spellClasses]);
            if (extraClassTag) mergedClasses.add(extraClassTag);
            const entry: Fetched5eSpell = {
              rawSpell: existing ? existing.rawSpell : deepClone(sp),
              identifier: spId,
              enName: existing?.enName || spEn,
              source: existing?.source || String(sp.source ?? srcKey).trim(),
              ruleset: inferRulesetFromRecord(sp),
              spellClasses: [...mergedClasses].sort(),
              origin,
              fellBackToEnglish: !isPrimary || !hasCjk(spRawName),
            };
            if (spZh || existing?.zhName) entry.zhName = (existing?.zhName ?? spZh)!;
            bundledSpellsMap.set(spId, entry);
            return entry;
          };

          // 1. Class list spells
          if (maxClassSlot >= 0) {
            for (const item of allEditionSpells) {
              const lvl = Number(item.raw.level ?? 0);
              if (lvl <= maxClassSlot && item.spellClasses.includes(classIdentifier)) {
                addRawSpellToMap(item.raw, item.srcKey, item.spellClasses);
              }
            }
          }

          // 2. Third-caster subclass spells (Wizard spell list for EK / AT)
          if (maxThirdCasterSlot >= 0 && maxClassSlot < 0) {
            for (const item of allEditionSpells) {
              const lvl = Number(item.raw.level ?? 0);
              if (lvl <= maxThirdCasterSlot && item.spellClasses.includes("wizard")) {
                // Tag classIdentifier as well so Studio's classSpellFilter allows selection on Fighter/Rogue
                addRawSpellToMap(item.raw, item.srcKey, item.spellClasses, classIdentifier);
              }
            }
          }

          // 3. Resolve all additionalSpells (Domain / Oath / Circle / etc.)
          const resolveSpellRefIdentifier = async (ref: string): Promise<string | null> => {
            const [refNameRaw, refSrcRaw] = ref.split("|").map((s) => s.trim());
            const refName = refNameRaw || ref;
            const refLower = refName.toLowerCase();
            const refSlug = toSlugIdentifier(refName);

            // Fast lookup in already-loaded edition books
            const inLoaded = allEditionSpells.find(({ raw }) => {
              if (refSrcRaw && String(raw.source ?? "").toLowerCase() !== refSrcRaw.toLowerCase()) {
                return false;
              }
              const rName = String(raw.name ?? "").trim().toLowerCase();
              const eName = String(raw.ENG_name ?? "").trim().toLowerCase();
              return rName === refLower || (eName && eName === refLower) || (/[a-z]/i.test(refName) && toSlugIdentifier(eName || rName) === refSlug);
            }) ?? allEditionSpells.find(({ raw }) => {
              const rName = String(raw.name ?? "").trim().toLowerCase();
              const eName = String(raw.ENG_name ?? "").trim().toLowerCase();
              return rName === refLower || (eName && eName === refLower) || (/[a-z]/i.test(refName) && toSlugIdentifier(eName || rName) === refSlug);
            });

            if (inLoaded) {
              const added = addRawSpellToMap(inLoaded.raw, inLoaded.srcKey, inLoaded.spellClasses);
              return added.identifier;
            }

            // Fetch from other spell books via fetchSpellFromOrigin
            const fetched = await fetchSpellFromOrigin(
              origin,
              isPrimary,
              refSrcRaw ? { name: refName, source: refSrcRaw, ruleset } : { name: refName, ruleset },
              options,
              memCache,
            ).catch(() => null);

            if (fetched) {
              if (!bundledSpellsMap.has(fetched.identifier)) {
                bundledSpellsMap.set(fetched.identifier, fetched);
              }
              return fetched.identifier;
            }
            return null;
          };

          for (const extraRef of allExtraSpellRefs) {
            await resolveSpellRefIdentifier(extraRef);
          }

          for (const sub of resolvedSubclasses) {
            const byLvl = pendingSubclassSpellGrants.get(sub.identifier);
            if (!byLvl) continue;
            const groups: SubclassAdditionalSpellGroup[] = [];
            for (const [lvl, refs] of [...byLvl.entries()].sort((a, b) => a[0] - b[0])) {
              const spellIdentifiers: string[] = [];
              for (const r of refs) {
                const spId = await resolveSpellRefIdentifier(r);
                if (spId && !spellIdentifiers.includes(spId)) {
                  spellIdentifiers.push(spId);
                }
              }
              if (spellIdentifiers.length > 0) {
                groups.push({
                  level: lvl,
                  spellIdentifiers,
                  preparation: "always",
                });
              }
            }
            sub.additionalSpellGroups = groups;
          }
        }
      }

      const allFeatures: ResolvedFeatureSummary[] = [
        ...grantableClassFeatures,
        ...resolvedSubclasses.flatMap((s) => s.features),
      ];

      const spells = [...bundledSpellsMap.values()].sort(
        (a, b) => Number(a.rawSpell.level ?? 0) - Number(b.rawSpell.level ?? 0) || a.identifier.localeCompare(b.identifier),
      );

      const bundle: Fetched5eClassBundle = {
        classIdentifier,
        name: rawName,
        enName,
        source: classSource,
        ruleset,
        maxLevel,
        subclassUnlockLevel,
        asiLevels,
        rawClass: deepClone(rawClass),
        classFeatures: grantableClassFeatures,
        subclasses: resolvedSubclasses,
        features: allFeatures,
        spells,
        origin,
        fellBackToEnglish: !isPrimary || !hasCjk(rawName),
      };
      if (zhName) bundle.zhName = zhName;
      if (subclassHeaderFeat?.name) bundle.subclassHeaderTitle = subclassHeaderFeat.name;
      return bundle;
    } catch (err) {
      errors.push(`${origin}: ${err instanceof Error ? err.message : String(err)}`);
    }
  }

  throw new Error(
    `Failed to fetch 5e.tools class bundle "${input.className}" across all mirrors:\n- ${errors.join("\n- ")}`,
  );
}
