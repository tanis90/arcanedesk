import { createHash, randomUUID } from "node:crypto";
import { mkdir, readFile, rename, rm, stat, writeFile } from "node:fs/promises";
import { homedir, tmpdir } from "node:os";
import { join } from "node:path";
import {
  rankFeatIndexEntries,
  rankRuleIndexEntries,
  resolveClassIndexEntry,
  resolveSpellIndexEntry,
  resolveSubclassIndexEntry,
  searchLocalContentIndex,
  type ScoredIndexCandidate,
} from "./content-index.js";
import { toSlugIdentifier } from "./ids.js";
import {
  inferRulesetFromRecord,
  is2024Source,
  lookupCanonicalClass,
  mapCasterProgression,
  maxSpellSlotLevelForProgression,
  resolveClassIdentifier,
} from "./mappings.js";
import {
  extractRawEntriesText,
  flattenEntriesToText,
  format5eInlineTags,
  hasCjk,
  isAsiFeatureRecord,
  parseFeatureActivationHint,
  parseFeatureUsesHint,
  renderEntriesToHtml,
  renderEntriesToPlainText,
} from "./tags.js";
import type {
  ContentIndexFeatEntry,
  ContentIndexRuleEntry,
  ContentIndexSubclassEntry,
  Fetch5eClassBundleInput,
  Fetch5eFeatInput,
  Fetch5eOptions,
  Fetch5eRuleInput,
  Fetch5eSpellInput,
  Fetched5eClassBundle,
  Fetched5eFeatEntry,
  Fetched5eFeatResult,
  Fetched5eRuleEntry,
  Fetched5eRuleResult,
  Fetched5eSpell,
  FetchOptions,
  ResolvedFeatureSummary,
  ResolvedSubclassBundle,
  Ruleset,
  RulesetFilter,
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

export function resolveDefaultCacheDir(
  platform: NodeJS.Platform = process.platform,
  env: NodeJS.ProcessEnv = process.env,
  home: string = homedir(),
  uid?: number | string,
): string {
  if (platform === "win32" && typeof env.LOCALAPPDATA === "string" && env.LOCALAPPDATA.trim()) {
    return join(env.LOCALAPPDATA.trim(), "ArcaneDesk", "5etools-cache");
  }
  if (platform === "darwin" && typeof home === "string" && home.trim()) {
    return join(home.trim(), "Library", "Caches", "ArcaneDesk", "5etools-cache");
  }
  if (typeof env.XDG_CACHE_HOME === "string" && env.XDG_CACHE_HOME.trim()) {
    return join(env.XDG_CACHE_HOME.trim(), "arcanedesk", "5etools-cache");
  }
  const resolvedUid = uid ?? (typeof process.getuid === "function" ? process.getuid() : "user");
  return join(tmpdir(), `arcanedesk-5etools-cache-${resolvedUid}`);
}

function getCacheDir(options?: FetchOptions): string {
  return options?.cacheDir ?? resolveDefaultCacheDir();
}

function cacheFilePath(cacheDir: string, origin: string, relativePath: string): string {
  const originHash = createHash("sha256").update(origin).digest("hex").slice(0, 12);
  const safePath = relativePath.replace(/[^a-zA-Z0-9._-]+/g, "_");
  return join(cacheDir, `${originHash}__${safePath}`);
}

async function readDiskCache<T>(filePath: string, ttlMs: number): Promise<T | null> {
  try {
    const stats = await stat(filePath);
    if (Date.now() - stats.mtimeMs > ttlMs) {
      return null;
    }
    const raw = await readFile(filePath, "utf8");
    return JSON.parse(raw) as T;
  } catch {
    return null;
  }
}

async function writeDiskCache(filePath: string, cacheDir: string, data: unknown): Promise<void> {
  const tmpPath = `${filePath}.${process.pid}.${randomUUID()}.tmp`;
  try {
    await mkdir(cacheDir, { recursive: true, mode: 0o700 });
    await writeFile(tmpPath, JSON.stringify(data), "utf8");
    await rename(tmpPath, filePath);
  } catch {
    // Best-effort cache write; clean up partial temp file and ignore read-only or transient filesystem errors.
    await rm(tmpPath, { force: true }).catch(() => {});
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
      const cached = await readDiskCache<T>(filePath, ttlMs);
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
        await writeDiskCache(filePath, cacheDir, json);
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
    const preferred = ["XPHB", "EFA", "FRHoF", "AU"];
    const hits = preferred.filter((p) => indexKeys.some((k) => k.toLowerCase() === p.toLowerCase()));
    if (hits.length > 0) {
      return hits.map((h) => indexKeys.find((k) => k.toLowerCase() === h.toLowerCase())!);
    }
    return indexKeys;
  }

  if (ruleset === "2014") {
    const preferred = ["PHB", "TCE", "XGE", "FTD", "SCAG", "EGW", "AI", "AAG", "SCC", "IDRotF", "BMT"];
    const hits = preferred
      .map((p) => indexKeys.find((k) => k.toLowerCase() === p.toLowerCase()))
      .filter((k): k is string => Boolean(k));
    const remaining = indexKeys.filter(
      (k) => !hits.includes(k) && !is2024Source(k),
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
  _options?: FetchOptions,
): Promise<Search5eContentResult> {
  return searchLocalContentIndex(input);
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

  // Look up target spell in compact bilingual local index first (0ms offline)
  const indexHit = resolveSpellIndexEntry(targetName, explicitSource, input.ruleset);
  const preferredSource = explicitSource ?? indexHit?.s;

  const spellIndex = await fetchJsonCached<Record<string, string>>(origin, "data/spells/index.json", options, memCache);
  const sourcesJson = await fetchJsonCached<RawSpellSourcesJson>(
    origin,
    "data/spells/sources.json",
    options,
    memCache,
  ).catch(() => null);

  const bookSources = selectSpellBookSources(spellIndex, input.ruleset, preferredSource);
  const lowerTarget = targetName.toLowerCase();
  const slugTarget = /[a-z0-9]/i.test(targetName) ? toSlugIdentifier(targetName) : "";
  const resolvedEnLower = indexHit?.en.toLowerCase() ?? "";
  const resolvedZh = indexHit?.zh ?? "";
  const resolvedSlug = indexHit?.identifier ?? "";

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
      const rawName = String(sp.name ?? "").trim();
      const rawLower = rawName.toLowerCase();
      const enField = String(sp.ENG_name ?? "").trim();
      const enLower = enField.toLowerCase();

      if (rawLower === lowerTarget) return true;
      if (enLower && enLower === lowerTarget) return true;
      if (resolvedEnLower && (rawLower === resolvedEnLower || (enLower && enLower === resolvedEnLower))) {
        return true;
      }
      if (resolvedZh && rawName === resolvedZh) return true;

      const recordSlug = toSlugIdentifier(enField || rawName);
      if (resolvedSlug && recordSlug === resolvedSlug) return true;
      if (slugTarget && recordSlug === slugTarget) return true;
      return false;
    });
    if (!found) continue;

    const enName = String(found.ENG_name ?? indexHit?.en ?? found.name ?? targetName).trim();
    const rawName = String(found.name ?? enName).trim();
    const zhName = hasCjk(rawName) ? rawName : indexHit?.zh || undefined;
    const actualSource = String(found.source ?? srcKey).trim();
    const ruleset = inferRulesetFromRecord(found);
    const identifier = indexHit?.identifier ?? toSlugIdentifier(enName || rawName);
    const fromSources = resolveSpellClassesForRecord(found, sourcesJson);
    const spellClasses =
      fromSources.length > 0 ? fromSources : indexHit?.cls ? [...indexHit.cls] : [];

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
    if (is2024Source(src) && cSrc === targetClassSrc) return 100;
    if (sub.edition === "one" || is2024Source(src)) return 95;
    if (cSrc === targetClassSrc) return 80;
    return 40;
  }

  // 2014
  if (is2024Source(src) || sub.edition === "one") return -1;
  if (is2024Source(cSrc)) return -1;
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
  const initialClassIndexHit = resolveClassIndexEntry(classQuery, input.ruleset);
  const canonicalMeta =
    lookupCanonicalClass(classQuery) ??
    (initialClassIndexHit ? lookupCanonicalClass(initialClassIndexHit.identifier) : null);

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
      } else if (initialClassIndexHit) {
        classFile = lookupCaseInsensitive(classIndex, initialClassIndexHit.identifier);
      } else {
        const slug = toSlugIdentifier(classQuery);
        classFile = lookupCaseInsensitive(classIndex, slug) ?? lookupCaseInsensitive(classIndex, classQuery);
      }

      if (!classFile) {
        // Scan class files in index to match Chinese / English name inside
        const targetLower = (initialClassIndexHit?.en ?? classQuery).toLowerCase();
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
                String(c.name ?? "").trim().toLowerCase() === targetLower ||
                String(c.ENG_name ?? "").trim().toLowerCase() === classQuery.toLowerCase() ||
                String(c.ENG_name ?? "").trim().toLowerCase() === targetLower,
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
      const exactClassIndexHit = resolveClassIndexEntry(classIdentifier, ruleset) ?? initialClassIndexHit;
      const enName = String(
        rawClass.ENG_name ?? exactClassIndexHit?.en ?? canonicalMeta?.enName ?? rawClass.name ?? classIdentifier,
      ).trim();
      const rawName = String(rawClass.name ?? enName).trim();
      const zhName = hasCjk(rawName)
        ? rawName
        : exactClassIndexHit?.zh || canonicalMeta?.zhNames[0] || undefined;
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

      // Resolve requested subclasses (using local bilingual content-index first so Chinese queries resolve on pure-English mirrors)
      const selectedRawSubclasses: Record<string, any>[] = [];
      const matchedSubIndexMap = new Map<Record<string, any>, ContentIndexSubclassEntry>();

      if (input.subclassNames && input.subclassNames.length > 0) {
        for (const subQuery of input.subclassNames) {
          const subIndexHit = resolveSubclassIndexEntry(subQuery, classIdentifier, ruleset);
          const matchesRequestedSub = (s: Record<string, any>): boolean => {
            if (subclassMatchesQuery(s, subQuery)) return true;
            if (subIndexHit) {
              if (subclassMatchesQuery(s, subIndexHit.en)) return true;
              if (subIndexHit.enShort && subclassMatchesQuery(s, subIndexHit.enShort)) return true;
              if (subIndexHit.zh && subclassMatchesQuery(s, subIndexHit.zh)) return true;
              if (subIndexHit.zhShort && subclassMatchesQuery(s, subIndexHit.zhShort)) return true;
            }
            return false;
          };

          const candidates = allRawSubclasses
            .filter((s) => !HOMEBREW_OVERLAY_SOURCES.has(String(s.source ?? "").toUpperCase()))
            .filter(matchesRequestedSub)
            .map((s) => ({
              s,
              score:
                scoreSubclassRulesetAffinity(s, ruleset, classSource) +
                (subIndexHit && String(s.source ?? "").toUpperCase() === subIndexHit.s.toUpperCase() ? 5 : 0),
            }))
            .filter((x) => x.score >= 0)
            .sort((a, b) => b.score - a.score);

          if (candidates[0]) {
            selectedRawSubclasses.push(candidates[0].s);
            if (subIndexHit) matchedSubIndexMap.set(candidates[0].s, subIndexHit);
          } else {
            // Fallback without strict 2014/2024 negative filter if user explicitly named an off-edition subclass
            const anyMatch = allRawSubclasses.find(matchesRequestedSub);
            if (anyMatch) {
              selectedRawSubclasses.push(anyMatch);
              if (subIndexHit) matchedSubIndexMap.set(anyMatch, subIndexHit);
            }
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
        const preMatchedHit = matchedSubIndexMap.get(rawSub);
        const subEnCandidate = String(
          rawSub.ENG_name ?? rawSub.ENG_shortName ?? preMatchedHit?.en ?? rawSub.name ?? "Subclass",
        ).trim();
        const subIndexHit =
          preMatchedHit ??
          resolveSubclassIndexEntry(
            subEnCandidate,
            classIdentifier,
            ruleset,
            String(rawSub.source ?? ""),
          );
        const subEnName = String(
          rawSub.ENG_name ?? rawSub.ENG_shortName ?? subIndexHit?.en ?? rawSub.name ?? "Subclass",
        ).trim();
        const subName = String(rawSub.name ?? subEnName).trim();
        const subShortName = String(rawSub.shortName ?? subIndexHit?.enShort ?? subName).trim();
        const subZhName = hasCjk(subName) ? subName : subIndexHit?.zh || undefined;
        const subIdentifier = subIndexHit?.identifier ?? toSlugIdentifier(subEnName || subShortName || subName);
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
              const fromSources = resolveSpellClassesForRecord(sp, sourcesJson);
              let spellClasses = fromSources;
              if (spellClasses.length === 0) {
                const spHit = resolveSpellIndexEntry(
                  String(sp.ENG_name ?? sp.name ?? ""),
                  String(sp.source ?? res.value.srcKey),
                  ruleset,
                );
                if (spHit?.cls) spellClasses = [...spHit.cls];
              }
              allEditionSpells.push({ raw: sp, srcKey: res.value.srcKey, spellClasses });
            }
          }

          const addRawSpellToMap = (
            sp: Record<string, any>,
            srcKey: string,
            spellClasses: string[],
            extraClassTag?: string,
          ): Fetched5eSpell => {
            const spRawName = String(sp.name ?? "Spell").trim();
            const spIndexHit = resolveSpellIndexEntry(
              String(sp.ENG_name ?? spRawName),
              String(sp.source ?? srcKey),
              ruleset,
            );
            const spEn = String(sp.ENG_name ?? spIndexHit?.en ?? spRawName).trim();
            const spZh = hasCjk(spRawName) ? spRawName : spIndexHit?.zh || undefined;
            const spId = spIndexHit?.identifier ?? toSlugIdentifier(spEn || spRawName);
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
            const refIndexHit = resolveSpellIndexEntry(refName, refSrcRaw || undefined, ruleset);
            const refLower = refName.toLowerCase();
            const refEnLower = refIndexHit?.en.toLowerCase() ?? "";
            const refZh = refIndexHit?.zh ?? "";
            const refSlug = refIndexHit?.identifier ?? (/[a-z0-9]/i.test(refName) ? toSlugIdentifier(refName) : "");

            const matchesLoadedSpell = (raw: Record<string, any>, checkSrc: boolean): boolean => {
              if (checkSrc && refSrcRaw && String(raw.source ?? "").toLowerCase() !== refSrcRaw.toLowerCase()) {
                return false;
              }
              const rName = String(raw.name ?? "").trim();
              const rLower = rName.toLowerCase();
              const eName = String(raw.ENG_name ?? "").trim();
              const eLower = eName.toLowerCase();
              if (rLower === refLower || (eLower && eLower === refLower)) return true;
              if (refEnLower && (rLower === refEnLower || (eLower && eLower === refEnLower))) return true;
              if (refZh && rName === refZh) return true;
              if (refSlug && toSlugIdentifier(eName || rName) === refSlug) return true;
              return false;
            };

            // Fast lookup in already-loaded edition books
            const inLoaded =
              allEditionSpells.find(({ raw }) => matchesLoadedSpell(raw, true)) ??
              allEditionSpells.find(({ raw }) => matchesLoadedSpell(raw, false));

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

const DEFAULT_MAX_RULE_CHARS = 6_000;
const DEFAULT_MAX_FEAT_CHARS = 6_000;

const SELF_CONTAINED_DISCRETE_RULE_CATS = new Set([
  "condition",
  "weapon-mastery",
  "weapon-property",
  "hazard",
]);

function capPlainTextGenerously(text: string, maxChars: number): string {
  const trimmed = text.trim();
  if (trimmed.length <= maxChars) return trimmed;
  const slice = trimmed.slice(0, maxChars);
  const paraBreak = slice.lastIndexOf("\n\n");
  if (paraBreak >= Math.floor(maxChars * 0.6)) {
    return `${slice.slice(0, paraBreak).trim()}\n\n…`;
  }
  const lineBreak = slice.lastIndexOf("\n");
  if (lineBreak >= Math.floor(maxChars * 0.6)) {
    return `${slice.slice(0, lineBreak).trim()}\n…`;
  }
  return `${slice.trim()}…`;
}

function selectEditionRuleCandidates(
  candidates: Array<ScoredIndexCandidate<ContentIndexRuleEntry>>,
  maxCount: number,
  overallFloorScore: number,
): ContentIndexRuleEntry[] {
  if (candidates.length === 0 || maxCount <= 0) return [];
  const editionTopScore = candidates[0]!.score;
  if (editionTopScore < overallFloorScore) return [];

  const minScore = Math.max(560, editionTopScore - 420, overallFloorScore - 400);
  const picked: ContentIndexRuleEntry[] = [];
  const discreteCoveredKeys = new Set<string>();

  for (const cand of candidates) {
    if (picked.length >= maxCount) break;
    if (cand.score < minScore) continue;
    const entry = cand.entry;
    const idSourceKey = `${entry.identifier}|${entry.s.toUpperCase()}`;

    if (entry.cat === "book-section" && discreteCoveredKeys.has(idSourceKey)) {
      // Skip duplicate book-section download when an identical self-contained discrete entry is already selected
      continue;
    }

    picked.push(entry);
    if (SELF_CONTAINED_DISCRETE_RULE_CATS.has(entry.cat)) {
      discreteCoveredKeys.add(idSourceKey);
    }
  }

  return picked;
}

function selectRuleEntriesForFetch(
  ranked: Array<ScoredIndexCandidate<ContentIndexRuleEntry>>,
  requestedRuleset: RulesetFilter,
  maxEntries?: number,
): ContentIndexRuleEntry[] {
  if (ranked.length === 0) return [];
  const overallTopScore = ranked[0]!.score;

  if (requestedRuleset === "2014" || requestedRuleset === "2024") {
    const cap = Math.max(1, Math.min(10, Math.floor(maxEntries ?? 3)));
    return selectEditionRuleCandidates(ranked, cap, 0);
  }

  // "both": pick top 2 from 2014 + top 2 from 2024 (unless one edition has no high-signal match)
  const totalCap = maxEntries != null ? Math.max(1, Math.min(10, Math.floor(maxEntries))) : 4;
  const perEditionCap = Math.max(1, Math.ceil(totalCap / 2));
  const editionFloor = Math.max(560, overallTopScore - 250);

  const pool2014 = ranked.filter((c) => c.entry.r === "2014");
  const pool2024 = ranked.filter((c) => c.entry.r === "2024");

  const picked2014 = selectEditionRuleCandidates(pool2014, perEditionCap, editionFloor);
  const picked2024 = selectEditionRuleCandidates(pool2024, perEditionCap, editionFloor);

  if (picked2014.length > 0 && picked2024.length > 0) {
    return [...picked2014, ...picked2024].slice(0, totalCap);
  }
  // Single-edition rule (e.g. 2024-only Nick, Emanation, Bloodied)
  const activePool = picked2024.length > 0 ? pool2024 : pool2014;
  return selectEditionRuleCandidates(activePool, Math.min(3, totalCap), 0);
}

function findBookSectionNode(
  node: unknown,
  targetSectionId: string | undefined,
  targetEn: string,
  targetZh: string,
): Record<string, any> | null {
  if (!node || typeof node !== "object") return null;
  if (Array.isArray(node)) {
    for (const item of node) {
      const hit = findBookSectionNode(item, targetSectionId, targetEn, targetZh);
      if (hit) return hit;
    }
    return null;
  }

  const obj = node as Record<string, any>;
  if (targetSectionId && typeof obj.id === "string" && obj.id === targetSectionId) {
    return obj;
  }
  if (!targetSectionId && typeof obj.name === "string") {
    const rawName = obj.name.trim();
    const enField = typeof obj.ENG_name === "string" ? obj.ENG_name.trim() : "";
    if (
      rawName.toLowerCase() === targetEn.toLowerCase() ||
      (enField && enField.toLowerCase() === targetEn.toLowerCase()) ||
      (targetZh && rawName === targetZh)
    ) {
      return obj;
    }
  }

  for (const key of ["bookData", "data", "entries"]) {
    if (obj[key] != null) {
      const hit = findBookSectionNode(obj[key], targetSectionId, targetEn, targetZh);
      if (hit) return hit;
    }
  }

  return null;
}

function findDiscreteRuleRecord(
  arr: unknown,
  entry: ContentIndexRuleEntry,
): Record<string, any> | null {
  if (!Array.isArray(arr)) return null;
  const targetSrc = entry.s.toLowerCase();
  const targetEnLower = entry.en.toLowerCase();
  const targetZh = entry.zh;
  const targetAbbr = entry.loc.abbreviation?.toLowerCase();

  const matchesRecord = (rec: Record<string, any>, requireSource: boolean): boolean => {
    if (requireSource && String(rec.source ?? "PHB").trim().toLowerCase() !== targetSrc) {
      return false;
    }
    if (targetAbbr) {
      return String(rec.abbreviation ?? "").trim().toLowerCase() === targetAbbr;
    }
    const e0 =
      Array.isArray(rec.entries) && rec.entries[0] && typeof rec.entries[0] === "object"
        ? (rec.entries[0] as Record<string, any>)
        : null;
    const rawName = String(rec.name ?? e0?.name ?? "").trim();
    const rawLower = rawName.toLowerCase();
    const enField = String(rec.ENG_name ?? e0?.ENG_name ?? "").trim();
    const enLower = enField.toLowerCase();

    if (enLower && enLower === targetEnLower) return true;
    if (rawLower === targetEnLower) return true;
    if (targetZh && rawName === targetZh) return true;
    const slug = toSlugIdentifier(enField || rawName);
    return Boolean(slug && slug === entry.identifier);
  };

  for (const item of arr) {
    if (item && typeof item === "object" && matchesRecord(item as Record<string, any>, true)) {
      return item as Record<string, any>;
    }
  }
  for (const item of arr) {
    if (item && typeof item === "object" && matchesRecord(item as Record<string, any>, false)) {
      return item as Record<string, any>;
    }
  }
  return null;
}

async function fetchSingleRuleEntryFromOrigin(
  origin: string,
  isPrimary: boolean,
  entry: ContentIndexRuleEntry,
  maxChars: number,
  options: Fetch5eOptions | undefined,
  memCache: Map<string, Promise<unknown>>,
): Promise<Fetched5eRuleEntry | null> {
  const isBook = Boolean(entry.loc.sectionId) || entry.loc.file.startsWith("book/");
  const effectiveOptions: Fetch5eOptions | undefined =
    isBook && options?.timeoutMs == null
      ? { ...options, timeoutMs: Math.max(DEFAULT_TIMEOUT_MS, 25_000) }
      : options;

  const json = await fetchJsonCached<Record<string, any>>(
    origin,
    `data/${entry.loc.file}`,
    effectiveOptions,
    memCache,
  );

  let record: Record<string, any> | null = null;
  if (entry.loc.sectionId) {
    record =
      findBookSectionNode(json, entry.loc.sectionId, entry.en, entry.zh) ??
      findBookSectionNode(json, undefined, entry.en, entry.zh);
  } else if (entry.loc.arrayKey) {
    record = findDiscreteRuleRecord(json?.[entry.loc.arrayKey], entry);
  }

  if (!record) return null;

  let entriesPayload: unknown = record.entries;
  if (
    entry.loc.arrayKey === "itemProperty" &&
    Array.isArray(record.entries) &&
    record.entries.length === 1 &&
    record.entries[0] &&
    typeof record.entries[0] === "object" &&
    (record.entries[0] as Record<string, unknown>).entries != null
  ) {
    entriesPayload = (record.entries[0] as Record<string, unknown>).entries;
  }

  let rendered = renderEntriesToPlainText(entriesPayload);
  if (!rendered && record.entriesTemplate != null) {
    rendered = renderEntriesToPlainText(record.entriesTemplate);
  }
  if (!rendered) {
    rendered = `${entry.zh || entry.en} (${entry.en})`;
  }

  const plainText = capPlainTextGenerously(rendered, maxChars);
  const rawName = String(
    record.name ??
      (Array.isArray(record.entries) && typeof record.entries[0]?.name === "string"
        ? record.entries[0].name
        : ""),
  ).trim();
  const hasChineseContent = hasCjk(rawName) || hasCjk(plainText);
  const zhName = hasCjk(rawName) ? rawName : entry.zh || undefined;
  const displayName = hasChineseContent ? zhName || entry.en : entry.en;

  const result: Fetched5eRuleEntry = {
    identifier: entry.identifier,
    name: displayName,
    enName: entry.en,
    source: entry.s,
    ruleset: entry.r,
    ruleCategory: entry.cat,
    plainText,
    origin,
    fellBackToEnglish: !isPrimary || !hasChineseContent,
  };
  if (zhName) result.zhName = zhName;
  return result;
}

export async function fetch5eRule(
  params: Fetch5eRuleInput,
  options?: Fetch5eOptions,
): Promise<Fetched5eRuleResult> {
  const rawQueryInput = String(params.name ?? params.query ?? "").trim();
  if (!rawQueryInput) {
    throw new Error("fetch5eRule requires a non-empty `name` or `query`.");
  }
  const [queryPart, inlineSource] = rawQueryInput.split("|").map((s) => s.trim());
  const targetQuery = queryPart || rawQueryInput;
  const explicitSource = params.source?.trim() || inlineSource || undefined;
  const requestedRuleset: RulesetFilter = params.ruleset ?? "both";
  const maxChars = Math.max(500, Math.floor(params.maxCharsPerEntry ?? DEFAULT_MAX_RULE_CHARS));

  const ranked = rankRuleIndexEntries(targetQuery, requestedRuleset, explicitSource);
  const selected = selectRuleEntriesForFetch(ranked, requestedRuleset, params.maxEntries);
  if (selected.length === 0) {
    throw new Error(`No matching 5e.tools rule found for "${targetQuery}" (ruleset: ${requestedRuleset}).`);
  }

  const baseUrls = getBaseUrls(options);
  const memCachesByOrigin = new Map<string, Map<string, Promise<unknown>>>();
  const getMemCache = (origin: string): Map<string, Promise<unknown>> => {
    let cache = memCachesByOrigin.get(origin);
    if (!cache) {
      cache = new Map();
      memCachesByOrigin.set(origin, cache);
    }
    return cache;
  };

  const resolvedEntries: Fetched5eRuleEntry[] = [];
  const errors: string[] = [];

  for (const ruleEntry of selected) {
    let fetchedEntry: Fetched5eRuleEntry | null = null;
    for (let i = 0; i < baseUrls.length; i++) {
      const origin = baseUrls[i]!;
      try {
        fetchedEntry = await fetchSingleRuleEntryFromOrigin(
          origin,
          i === 0,
          ruleEntry,
          maxChars,
          options,
          getMemCache(origin),
        );
        if (fetchedEntry) break;
        errors.push(`${origin}: rule "${ruleEntry.en}" (${ruleEntry.s}) not found in ${ruleEntry.loc.file}`);
      } catch (err) {
        errors.push(`${origin} (${ruleEntry.loc.file}): ${err instanceof Error ? err.message : String(err)}`);
      }
    }
    if (fetchedEntry) {
      resolvedEntries.push(fetchedEntry);
    }
  }

  if (resolvedEntries.length === 0) {
    throw new Error(
      `Failed to fetch 5e.tools rule "${targetQuery}" across all mirrors:\n- ${errors.join("\n- ")}`,
    );
  }

  return {
    kind: "rule",
    query: targetQuery,
    ruleset: requestedRuleset,
    entries: resolvedEntries,
  };
}

const FEAT_CATEGORY_LABELS: Readonly<Record<string, string>> = {
  O: "起源专长 (Origin Feat)",
  G: "通用专长 (General Feat)",
  FS: "战斗风格专长 (Fighting Style Feat)",
  "FS:P": "战斗风格专长：圣武士 (Fighting Style Feat: Paladin)",
  "FS:R": "战斗风格专长：游侠 (Fighting Style Feat: Ranger)",
  EB: "传奇恩惠专长 (Epic Boon Feat)",
  D: "龙纹专长 (Dragonmark Feat)",
  DG: "黑暗赠礼 (Dark Gift)",
};

const ABILITY_BILINGUAL_LABELS: Readonly<Record<string, { zh: string; en: string }>> = {
  str: { zh: "力量", en: "Strength" },
  dex: { zh: "敏捷", en: "Dexterity" },
  con: { zh: "体质", en: "Constitution" },
  int: { zh: "智力", en: "Intelligence" },
  wis: { zh: "感知", en: "Wisdom" },
  cha: { zh: "魅力", en: "Charisma" },
};

function formatAbilityLabel(code: string): string {
  const hit = ABILITY_BILINGUAL_LABELS[code.trim().toLowerCase()];
  return hit ? `${hit.zh} (${hit.en})` : code.toUpperCase();
}

function formatFeatAbilityIncrease(abilityRaw: unknown): string | undefined {
  if (!Array.isArray(abilityRaw) || abilityRaw.length === 0) return undefined;
  const optionStrings: string[] = [];

  for (const item of abilityRaw) {
    if (!item || typeof item !== "object") continue;
    const obj = item as Record<string, any>;
    const parts: string[] = [];
    const maxCap = Number(obj.max ?? obj.choose?.max ?? 20);

    for (const abKey of ["str", "dex", "con", "int", "wis", "cha"] as const) {
      if (typeof obj[abKey] === "number" && obj[abKey] !== 0) {
        const sign = obj[abKey] > 0 ? `+${obj[abKey]}` : `${obj[abKey]}`;
        parts.push(`${formatAbilityLabel(abKey)} ${sign}`);
      }
    }

    if (obj.choose && typeof obj.choose === "object") {
      const choose = obj.choose as Record<string, any>;
      const from: string[] = Array.isArray(choose.from) ? choose.from.map(String) : [];
      const amount = Number(choose.amount ?? 1);
      const count = Number(choose.count ?? 1);
      const sign = amount >= 0 ? `+${amount}` : `${amount}`;
      const isAllSix = from.length === 6;

      if (isAllSix && count === 2 && amount === 1) {
        parts.push("任选两项属性各 +1 (+1 to two abilities)");
      } else if (isAllSix && count === 1) {
        parts.push(`任选一项属性 ${sign} (${sign} to any one ability)`);
      } else if (from.length > 0) {
        const list = from.map(formatAbilityLabel).join(" / ");
        if (count > 1) {
          parts.push(`从 ${list} 中任选 ${count} 项各 ${sign}`);
        } else {
          parts.push(`${list} ${sign}`);
        }
      }
    }

    if (parts.length > 0) {
      optionStrings.push(`${parts.join("，")}（上限 ${maxCap} / max ${maxCap}）`);
    }
  }

  return optionStrings.length > 0 ? optionStrings.join("；或 ") : undefined;
}

function cleanPipeTagRef(raw: unknown): string {
  const s = String(raw ?? "").trim();
  if (!s) return "";
  const cleaned = format5eInlineTags(s);
  const parts = cleaned.split("|").map((p) => p.trim());
  return parts[2] || parts[0] || cleaned;
}

function formatFeatPrerequisite(prereqRaw: unknown, featCategory?: string): string | undefined {
  if (!Array.isArray(prereqRaw) || prereqRaw.length === 0) {
    if (featCategory === "O") {
      return "起源专长 (Origin Feat)";
    }
    return undefined;
  }

  const branchStrings: string[] = [];

  for (const branch of prereqRaw) {
    if (!branch || typeof branch !== "object") continue;
    const obj = branch as Record<string, any>;
    const conds: string[] = [];

    if (obj.level != null) {
      if (typeof obj.level === "number") {
        conds.push(`等级 ${obj.level}+ (Level ${obj.level}+)`);
      } else if (typeof obj.level === "object") {
        const lv = obj.level.level ?? 1;
        const clsName = obj.level.class?.name ? `${cleanPipeTagRef(obj.level.class.name)} ` : "";
        conds.push(`${clsName}等级 ${lv}+ (Level ${lv}+)`);
      }
    }

    if (Array.isArray(obj.ability) && obj.ability.length > 0) {
      const abParts: string[] = [];
      for (const abObj of obj.ability) {
        if (!abObj || typeof abObj !== "object") continue;
        for (const [k, v] of Object.entries(abObj)) {
          const hit = ABILITY_BILINGUAL_LABELS[k.toLowerCase()];
          if (hit) {
            abParts.push(`${hit.zh} ${v}+ (${hit.en} ${v}+)`);
          } else {
            abParts.push(`${k.toUpperCase()} ${v}+`);
          }
        }
      }
      if (abParts.length > 0) conds.push(abParts.join(" 或 "));
    }

    if (obj.spellcasting || obj.spellcasting2020 || obj.spellcastingFeature) {
      conds.push("施法或契约魔法特性 (Spellcasting or Pact Magic Feature)");
    }

    if (Array.isArray(obj.featCategory) && obj.featCategory.length > 0) {
      const cats = obj.featCategory.map((c: string) => FEAT_CATEGORY_LABELS[c] ?? c).join(" / ");
      conds.push(cats);
    }

    if (Array.isArray(obj.proficiency) && obj.proficiency.length > 0) {
      const profParts: string[] = [];
      for (const prof of obj.proficiency) {
        if (!prof || typeof prof !== "object") continue;
        for (const [pk, pv] of Object.entries(prof)) {
          const val = String(pv).toLowerCase();
          if (pk === "weapon" && val === "martial") {
            profParts.push("军用武器熟练 (Martial Weapon Proficiency)");
          } else if (pk === "armor") {
            profParts.push(`${pv} 护甲熟练 (${pv} Armor Proficiency)`);
          } else {
            profParts.push(`${pk}: ${pv}`);
          }
        }
      }
      if (profParts.length > 0) conds.push(profParts.join("，"));
    }

    if (Array.isArray(obj.race) && obj.race.length > 0) {
      const races = obj.race
        .map((r: any) => {
          if (typeof r === "string") return cleanPipeTagRef(r);
          const zh = typeof r?.name === "string" ? r.name.trim() : "";
          const en = typeof r?.ENG_name === "string" ? r.ENG_name.trim() : "";
          const disp = typeof r?.displayEntry === "string" ? format5eInlineTags(r.displayEntry) : "";
          return disp || (zh && en && zh !== en ? `${zh} (${en})` : zh || en);
        })
        .filter(Boolean);
      if (races.length > 0) conds.push(races.join(" 或 "));
    }

    if (Array.isArray(obj.feat) && obj.feat.length > 0) {
      const feats = obj.feat.map(cleanPipeTagRef).filter(Boolean);
      if (feats.length > 0) conds.push(`专长：${feats.join("、")}`);
    }

    if (Array.isArray(obj.feature) && obj.feature.length > 0) {
      const features = obj.feature.map(cleanPipeTagRef).filter(Boolean);
      if (features.length > 0) conds.push(`特性：${features.join("、")}`);
    }

    if (Array.isArray(obj.background) && obj.background.length > 0) {
      const bgs = obj.background
        .map((b: any) => (typeof b === "string" ? cleanPipeTagRef(b) : cleanPipeTagRef(b?.name ?? b?.ENG_name)))
        .filter(Boolean);
      if (bgs.length > 0) conds.push(`背景：${bgs.join(" 或 ")}`);
    }

    if (obj.otherSummary && typeof obj.otherSummary === "object") {
      const summary = obj.otherSummary.entrySummary ?? obj.otherSummary.entry;
      if (summary) conds.push(format5eInlineTags(String(summary)));
    } else if (typeof obj.other === "string" && obj.other.trim()) {
      conds.push(format5eInlineTags(obj.other.trim()));
    }

    if (conds.length > 0) {
      branchStrings.push(conds.join("，"));
    }
  }

  return branchStrings.length > 0 ? branchStrings.join("；或 ") : undefined;
}

function selectFeatEntriesForFetch(
  ranked: Array<ScoredIndexCandidate<ContentIndexFeatEntry>>,
  requestedRuleset: RulesetFilter,
  maxEntries?: number,
): ContentIndexFeatEntry[] {
  if (ranked.length === 0) return [];

  if (requestedRuleset === "2014" || requestedRuleset === "2024") {
    const cap = Math.max(1, Math.min(10, Math.floor(maxEntries ?? 1)));
    const topScore = ranked[0]!.score;
    return ranked
      .filter((c, idx) => idx === 0 || c.score >= Math.max(760, topScore - 40))
      .slice(0, cap)
      .map((c) => c.entry);
  }

  // "both": return both 2014 and 2024 versions side-by-side when both exist!
  const best2024 = ranked.find((c) => c.entry.r === "2024");
  const best2014 = ranked.find((c) => c.entry.r === "2014");

  if (best2014 && best2024) {
    const topScore = Math.max(best2014.score, best2024.score);
    const sameIdentifier = best2014.entry.identifier === best2024.entry.identifier;
    const bothHighSignal = Math.min(best2014.score, best2024.score) >= topScore - 80;
    if (sameIdentifier || bothHighSignal) {
      const cap = maxEntries != null ? Math.max(1, Math.floor(maxEntries)) : 2;
      return [best2014.entry, best2024.entry].slice(0, cap);
    }
  }

  const single = best2024 ?? best2014;
  return single ? [single.entry] : [];
}

function findMatchingFeatRecord(
  featsArr: unknown,
  entry: ContentIndexFeatEntry,
): Record<string, any> | null {
  if (!Array.isArray(featsArr)) return null;
  const targetSrc = entry.s.toLowerCase();
  const targetEnLower = entry.en.toLowerCase();
  const targetZh = entry.zh;

  const matches = (f: Record<string, any>, requireSource: boolean): boolean => {
    if (requireSource && String(f.source ?? "PHB").trim().toLowerCase() !== targetSrc) {
      return false;
    }
    const rawName = String(f.name ?? "").trim();
    const rawLower = rawName.toLowerCase();
    const enField = String(f.ENG_name ?? "").trim();
    const enLower = enField.toLowerCase();
    if (enLower && enLower === targetEnLower) return true;
    if (rawLower === targetEnLower) return true;
    if (targetZh && rawName === targetZh) return true;
    return toSlugIdentifier(enField || rawName) === entry.identifier;
  };

  for (const item of featsArr) {
    if (item && typeof item === "object" && matches(item as Record<string, any>, true)) {
      return item as Record<string, any>;
    }
  }
  for (const item of featsArr) {
    if (item && typeof item === "object" && matches(item as Record<string, any>, false)) {
      return item as Record<string, any>;
    }
  }
  return null;
}

export async function fetch5eFeat(
  params: Fetch5eFeatInput,
  options?: Fetch5eOptions,
): Promise<Fetched5eFeatResult> {
  const rawQueryInput = String(params.name ?? params.query ?? "").trim();
  if (!rawQueryInput) {
    throw new Error("fetch5eFeat requires a non-empty `name` or `query`.");
  }
  const [queryPart, inlineSource] = rawQueryInput.split("|").map((s) => s.trim());
  const targetQuery = queryPart || rawQueryInput;
  const explicitSource = params.source?.trim() || inlineSource || undefined;
  const requestedRuleset: RulesetFilter = params.ruleset ?? "both";
  const maxChars = Math.max(500, Math.floor(params.maxCharsPerEntry ?? DEFAULT_MAX_FEAT_CHARS));

  const ranked = rankFeatIndexEntries(targetQuery, requestedRuleset, explicitSource);
  const selected = selectFeatEntriesForFetch(ranked, requestedRuleset, params.maxEntries);
  if (selected.length === 0) {
    throw new Error(`No matching 5e.tools feat found for "${targetQuery}" (ruleset: ${requestedRuleset}).`);
  }

  const baseUrls = getBaseUrls(options);
  const memCachesByOrigin = new Map<string, Map<string, Promise<unknown>>>();
  const getMemCache = (origin: string): Map<string, Promise<unknown>> => {
    let cache = memCachesByOrigin.get(origin);
    if (!cache) {
      cache = new Map();
      memCachesByOrigin.set(origin, cache);
    }
    return cache;
  };

  const resolvedEntries: Fetched5eFeatEntry[] = [];
  const errors: string[] = [];

  for (const featIndexEntry of selected) {
    let built: Fetched5eFeatEntry | null = null;
    for (let i = 0; i < baseUrls.length; i++) {
      const origin = baseUrls[i]!;
      const isPrimary = i === 0;
      try {
        const featsJson = await fetchJsonCached<{ feat?: Record<string, any>[] }>(
          origin,
          "data/feats.json",
          options,
          getMemCache(origin),
        );
        const found = findMatchingFeatRecord(featsJson?.feat, featIndexEntry);
        if (!found) {
          errors.push(`${origin}: feat "${featIndexEntry.en}" (${featIndexEntry.s}) not found in data/feats.json`);
          continue;
        }

        const enName = String(found.ENG_name ?? featIndexEntry.en ?? found.name ?? targetQuery).trim();
        const rawName = String(found.name ?? enName).trim();
        const bodyText = renderEntriesToPlainText(found.entries);
        const hasChineseContent = hasCjk(rawName) || hasCjk(bodyText);
        const zhName = hasCjk(rawName) ? rawName : featIndexEntry.zh || undefined;
        const displayName = hasChineseContent ? zhName || enName : enName;
        const actualSource = String(found.source ?? featIndexEntry.s).trim();
        const ruleset = inferRulesetFromRecord(found);
        const featCategory =
          typeof found.category === "string" && found.category.trim()
            ? found.category.trim()
            : featIndexEntry.cat;
        const repeatable = Boolean(found.repeatable);
        const prerequisite = formatFeatPrerequisite(found.prerequisite, featCategory);
        const abilityIncrease = formatFeatAbilityIncrease(found.ability);

        const headerLines: string[] = [];
        if (featCategory) {
          headerLines.push(`类别 (Category)：${FEAT_CATEGORY_LABELS[featCategory] ?? featCategory}`);
        }
        if (prerequisite) {
          headerLines.push(`先决条件 (Prerequisite)：${prerequisite}`);
        }
        if (repeatable) {
          headerLines.push("可重复选择 (Repeatable)：是 (Yes)");
        }
        if (abilityIncrease) {
          headerLines.push(`属性值提升 (Ability Score Increase)：${abilityIncrease}`);
        }

        const fullText =
          headerLines.length > 0
            ? `${headerLines.join("\n")}\n\n${bodyText}`
            : bodyText;

        built = {
          identifier: featIndexEntry.identifier,
          name: displayName,
          enName,
          source: actualSource,
          ruleset,
          repeatable,
          plainText: capPlainTextGenerously(fullText, maxChars),
          rawFeat: deepClone(found),
          origin,
          fellBackToEnglish: !isPrimary || !hasChineseContent,
        };
        if (zhName) built.zhName = zhName;
        if (featCategory) built.featCategory = featCategory;
        if (prerequisite) built.prerequisite = prerequisite;
        if (abilityIncrease) built.abilityIncrease = abilityIncrease;
        break;
      } catch (err) {
        errors.push(`${origin}: ${err instanceof Error ? err.message : String(err)}`);
      }
    }

    if (built) {
      resolvedEntries.push(built);
    }
  }

  if (resolvedEntries.length === 0) {
    throw new Error(
      `Failed to fetch 5e.tools feat "${targetQuery}" across all mirrors:\n- ${errors.join("\n- ")}`,
    );
  }

  return {
    kind: "feat",
    query: targetQuery,
    ruleset: requestedRuleset,
    entries: resolvedEntries,
  };
}
