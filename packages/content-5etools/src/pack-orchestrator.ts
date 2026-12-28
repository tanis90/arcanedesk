import { createHash } from "node:crypto";
import { mkdir, realpath, stat } from "node:fs/promises";
import path from "node:path";
import { compile5eClassBundleToPackDocs as defaultCompile5eClassBundleToPackDocs } from "./class-compiler.js";
import {
  fetch5eClassBundle as defaultFetch5eClassBundle,
  fetch5eSpell as defaultFetch5eSpell,
} from "./fetcher.js";
import { FOUNDRY_ID_RE, MODULE_SLUG_RE } from "./ids.js";
import { compile5eSpellToItem as defaultCompile5eSpellToItem } from "./spell-compiler.js";
import type { FetchOptions, Ruleset } from "./types.js";

const BASE62 = "0123456789ABCDEFGHIJKLMNOPQRSTUVWXYZabcdefghijklmnopqrstuvwxyz";
export const FEATURE_PLAINTEXT_MAX_CHARS = 600;

export interface CodedOrchestratorError extends Error {
  code: string;
  details?: Record<string, unknown> | undefined;
}

export function createCodedError(
  code: string,
  message: string,
  details?: Record<string, unknown>,
): CodedOrchestratorError {
  const prefixed = message.startsWith(`${code}:`) ? message : `${code}: ${message}`;
  const err = new Error(prefixed) as CodedOrchestratorError;
  err.code = code;
  if (details !== undefined) {
    err.details = details;
  }
  return err;
}

export interface PackOrchestratorDeps {
  fetch5eSpell?: ((params: any, options?: FetchOptions) => Promise<any>) | undefined;
  fetch5eClassBundle?: ((params: any, options?: FetchOptions) => Promise<any>) | undefined;
  compile5eSpellToItem?: ((spell: any, options: any) => Promise<any> | any) | undefined;
  compile5eClassBundleToPackDocs?: ((bundle: any, options: any) => Promise<any> | any) | undefined;
  compileAutomationDsl?: ((params: any) => Promise<any> | any) | undefined;
  listDslPrimitivesReference?: (() => Promise<any> | any) | undefined;
}

export interface StandaloneContentItemInput {
  identifier: string;
  kind: "spell" | "feat";
  name?: string | undefined;
  description?: string | undefined;
  source?: unknown;
  img?: string | null | undefined;
  spellClasses?: string[] | undefined;
  moduleId?: string | undefined;
  ruleset?: Ruleset | undefined;
  existingId?: string | null | undefined;
}

export interface EnrichBaselineContentItemOptions {
  identifier: string;
  kind: "feat" | "spell";
  moduleId: string;
  ruleset: Ruleset;
  fallbackRaw?: Record<string, any> | null | undefined;
  spellClasses?: string[] | undefined;
}

export interface DslBatchCompileEntryInput {
  identifier: string;
  kind: "spell" | "feat";
  dslSource: string;
  name?: string | undefined;
  ruleset?: Ruleset | undefined;
  hostModuleId?: string | undefined;
}

export interface DslBatchCompileParams {
  items: DslBatchCompileEntryInput[];
  includeReference?: boolean | undefined;
}

export interface DslBatchCompileItemPassed {
  ok: true;
  identifier: string;
  kind: "spell" | "feat";
  summary: any;
  activityNames: string[];
  effectNames: string[];
}

export interface DslBatchCompileItemFailed {
  ok: false;
  identifier: string;
  kind: "spell" | "feat";
  stage: string;
  diagnostics: any[];
}

export type DslBatchCompileItemResult = DslBatchCompileItemPassed | DslBatchCompileItemFailed;

export interface DslBatchCompileResult {
  ok: boolean;
  passedCount: number;
  failedCount: number;
  results: DslBatchCompileItemResult[];
  reference?: any;
}

export interface PackClassRequest {
  className: string;
  subclassNames?: string[] | undefined;
  maxLevel?: number | undefined;
  includeSpells?: boolean | undefined;
}

export interface PackSpellRequest {
  name: string;
  source?: string | undefined;
  spellClasses?: string[] | undefined;
}

export interface PackDslOverrideRequest {
  identifier: string;
  dslSource: string;
  kind?: "spell" | "feat" | undefined;
  name?: string | undefined;
  description?: string | undefined;
  img?: string | undefined;
  spellClasses?: string[] | undefined;
}

export interface PreparePackBuildParams {
  targetMode?: "module_zip" | "world_items" | undefined;
  moduleId?: string | undefined;
  title?: string | undefined;
  ruleset?: Ruleset | undefined;
  classes?: PackClassRequest[] | undefined;
  spells?: PackSpellRequest[] | undefined;
  dslOverrides?: PackDslOverrideRequest[] | undefined;
}

export interface PreparePackBuildRejectionPayload {
  status: "rejected";
  code: "DSL_COMPILATION_FAILED";
  message: string;
  failedCount: number;
  failures: Array<Record<string, any>>;
}

export interface PreparePackBuildRejected {
  ok: false;
  rejection: PreparePackBuildRejectionPayload;
}

export interface PreparePackBuildSuccess {
  ok: true;
  targetMode: "module_zip" | "world_items";
  moduleId: string;
  title: string;
  ruleset: Ruleset;
  nonEmptyPacks: Record<string, Record<string, any>[]>;
  packsForBuilder: Record<string, Record<string, any>[]> | Array<Record<string, any>>;
  dslCompiledIdentifiers: string[];
  worldItems: Array<Record<string, any>>;
}

export type PreparePackBuildOutcome = PreparePackBuildSuccess | PreparePackBuildRejected;

export interface VerifyBuiltModuleZipInput {
  moduleId: string;
  nonEmptyPacks: Record<string, Record<string, any>[]>;
  zipPath: string;
  zipResult?: Record<string, any> | null | undefined;
}

export interface ModuleZipProgressionSummary {
  identifier: string | null;
  classIdentifier?: string | null;
  name: string | null;
  rules: string | null;
  levelsCovered: number[];
  asiLevels?: number[];
  subclassLevel?: number | null;
  advancementCount: number;
  grantedFeatureCount: number;
}

export interface ModuleZipAutomatedFeatureSummary {
  identifier: string | null;
  name: string | null;
  activitiesCount: number;
  activityTypes: string[];
  effectsCount: number;
}

export interface ModuleZipVerificationReceipt {
  format: "foundry-v13-leveldb";
  allIdsValid16CharAlnum: boolean;
  unresolvedGrantUuids: string[];
  classes: ModuleZipProgressionSummary[];
  subclasses: ModuleZipProgressionSummary[];
  automatedFeatures: ModuleZipAutomatedFeatureSummary[];
  spellsCount: number;
}

export interface VerifiedModuleZipSummary {
  byteLength: number;
  packCounts: Record<string, number>;
  packIdsForCampaign: string[];
  verification: ModuleZipVerificationReceipt;
}

function nonEmptyTrimmed(value: unknown): string {
  return typeof value === "string" ? value.trim() : "";
}

export function slugIdentifier(value: unknown): string {
  const cleaned = String(value ?? "")
    .trim()
    .toLowerCase()
    .replace(/['’]/g, "")
    .replace(/[^a-z0-9\u4e00-\u9fff]+/g, "-")
    .replace(/^-+|-+$/g, "");
  return cleaned || "item";
}

export function deterministicFoundryId(seed: string): string {
  const digest = createHash("sha256").update(String(seed)).digest();
  let out = "";
  for (let i = 0; i < 16; i += 1) {
    const word = digest.readUInt16BE((i * 2) % 32);
    out += BASE62[word % 62]!;
  }
  return out;
}

function stripHtml(value: unknown): string {
  return String(value ?? "")
    .replace(/<br\s*\/?>/gi, "\n")
    .replace(/<\/p>/gi, "\n")
    .replace(/<[^>]+>/g, "")
    .replace(/&nbsp;/gi, " ")
    .replace(/&amp;/gi, "&")
    .replace(/&lt;/gi, "<")
    .replace(/&gt;/gi, ">")
    .replace(/&quot;/gi, "\"")
    .replace(/[ \t]+\n/g, "\n")
    .replace(/\n{3,}/g, "\n\n")
    .trim();
}

export function truncatePlainText(value: unknown, maxChars = FEATURE_PLAINTEXT_MAX_CHARS): string {
  const raw = typeof value === "string" ? value : "";
  const cleaned =
    raw.includes("<") && raw.includes(">") ? stripHtml(raw) : raw.replace(/\s+\n/g, "\n").trim();
  if (cleaned.length <= maxChars) return cleaned;
  return `${cleaned.slice(0, Math.max(1, maxChars - 1))}…`;
}

export function defaultIconForKind(kind: "spell" | "feat"): string {
  return kind === "spell"
    ? "icons/magic/light/explosion-star-glow-orange.webp"
    : "icons/sundries/books/book-red-exclamation.webp";
}

function strip5eTags(text: unknown): string {
  return String(text ?? "").replace(/\{@[a-zA-Z0-9_]+\s+([^}]+)\}/g, (_m, body) => {
    const parts = String(body).split("|");
    // In 5etools CN/EN tags: {@spell Fireball|XPHB|火球术} displays parts[2] if present, else parts[0]
    if (parts.length >= 3 && parts[2]?.trim()) return parts[2].trim();
    return (parts[0] ?? "").trim();
  });
}

function flatten5eEntries(entries: unknown): string {
  if (!entries) return "";
  if (typeof entries === "string") return strip5eTags(entries);
  if (Array.isArray(entries)) {
    return entries.map(flatten5eEntries).filter(Boolean).join("\n");
  }
  if (typeof entries === "object") {
    const obj = entries as Record<string, any>;
    const chunks: string[] = [];
    if (typeof obj.name === "string" && obj.name.trim()) {
      chunks.push(`${strip5eTags(obj.name.trim())}:`);
    }
    if (obj.entries) chunks.push(flatten5eEntries(obj.entries));
    if (Array.isArray(obj.items)) chunks.push(flatten5eEntries(obj.items));
    if (obj.entry) chunks.push(flatten5eEntries(obj.entry));
    return chunks.filter(Boolean).join(" ");
  }
  return "";
}

export function projectSpellBlueprint(
  raw: Record<string, any> | null | undefined,
  fallback: {
    name?: string | undefined;
    source?: string | null | undefined;
    ruleset?: string | null | undefined;
  } = {},
): Record<string, any> {
  const record = raw && typeof raw === "object" ? raw : {};
  const inner =
    record.rawSpell && typeof record.rawSpell === "object"
      ? record.rawSpell
      : record.record && typeof record.record === "object"
        ? record.record
        : record;
  const enName =
    record.enName ??
    inner.enName ??
    inner.ENG_name ??
    (typeof inner.name === "string" ? inner.name : null);
  const zhName = record.zhName ?? inner.zhName ?? null;
  const name =
    record.name ??
    zhName ??
    (typeof inner.name === "string" ? inner.name : null) ??
    enName ??
    fallback.name ??
    "";
  const identifier =
    nonEmptyTrimmed(record.identifier) || slugIdentifier(enName || name || fallback.name);
  const entriesText = [flatten5eEntries(inner.entries), flatten5eEntries(inner.entriesHigherLevel)]
    .filter(Boolean)
    .join("\n");
  const plainText =
    typeof record.plainText === "string"
      ? record.plainText
      : typeof record.text === "string"
        ? record.text
        : entriesText
          ? entriesText
          : typeof record.description === "string"
            ? stripHtml(record.description)
            : typeof record.system?.description?.value === "string"
              ? stripHtml(record.system.description.value)
              : "";

  return {
    identifier,
    name,
    enName: enName ?? null,
    zhName: zhName ?? null,
    source: record.source ?? inner.source ?? fallback.source ?? null,
    ruleset: record.ruleset ?? inner.ruleset ?? fallback.ruleset ?? null,
    level: record.level ?? inner.level ?? null,
    school: record.school ?? inner.school ?? null,
    time: record.time ?? inner.time ?? null,
    range: record.range ?? inner.range ?? null,
    duration: record.duration ?? inner.duration ?? null,
    components: record.components ?? inner.components ?? null,
    spellClasses: Array.isArray(record.spellClasses)
      ? record.spellClasses
      : Array.isArray(record.classes)
        ? record.classes
        : [],
    plainText,
  };
}

export function collectRawClassFeatures(bundle: Record<string, any> | null | undefined): Array<{
  feat: Record<string, any>;
  identifier: string;
  level: number;
  isSubclass: boolean;
  subclassIdentifier: string | null;
}> {
  const list: Array<{
    feat: Record<string, any>;
    identifier: string;
    level: number;
    isSubclass: boolean;
    subclassIdentifier: string | null;
  }> = [];
  const seen = new Set<string>();
  const pushFeature = (feat: any, defaultSubclassId: string | null = null): void => {
    if (!feat || typeof feat !== "object") return;
    const enName = feat.enName ?? feat.name ?? "";
    const level = Number.isFinite(Number(feat.level)) ? Number(feat.level) : 1;
    const subclassIdentifier =
      feat.subclassIdentifier ??
      defaultSubclassId ??
      (feat.subclassShortName ? slugIdentifier(feat.subclassShortName) : null);
    const isSubclass = Boolean(feat.isSubclass ?? subclassIdentifier);
    const identifier = nonEmptyTrimmed(feat.identifier) || slugIdentifier(enName || feat.name);
    const dedupeKey = `${identifier}::${level}::${subclassIdentifier ?? ""}`;
    if (seen.has(dedupeKey)) return;
    seen.add(dedupeKey);
    list.push({ feat, identifier, level, isSubclass, subclassIdentifier: subclassIdentifier ?? null });
  };

  if (Array.isArray(bundle?.features)) {
    for (const f of bundle.features) pushFeature(f);
  }
  if (Array.isArray(bundle?.classFeatures)) {
    for (const f of bundle.classFeatures) pushFeature(f);
  }
  if (Array.isArray(bundle?.subclassFeatures)) {
    for (const f of bundle.subclassFeatures) pushFeature(f, f?.subclassIdentifier ?? null);
  }
  if (Array.isArray(bundle?.subclasses)) {
    for (const sc of bundle.subclasses) {
      const scId =
        nonEmptyTrimmed(sc?.identifier) ||
        (sc?.enName || sc?.name ? slugIdentifier(sc.enName || sc.name) : null);
      if (Array.isArray(sc?.features)) {
        for (const f of sc.features) pushFeature(f, scId);
      }
    }
  }
  return list;
}

export function projectClassBlueprint(
  bundle: Record<string, any> | null | undefined,
  fallback: {
    className?: string | undefined;
    ruleset?: string | undefined;
    maxLevel?: number | undefined;
  } = {},
): Record<string, any> {
  const root = bundle && typeof bundle === "object" ? bundle : {};
  const cls =
    root.class && typeof root.class === "object"
      ? root.class
      : root.classRecord && typeof root.classRecord === "object"
        ? root.classRecord
        : root.rawClass && typeof root.rawClass === "object"
          ? root.rawClass
          : root;
  const maxLevel =
    typeof fallback.maxLevel === "number" && Number.isFinite(fallback.maxLevel)
      ? fallback.maxLevel
      : typeof root.maxLevel === "number" && Number.isFinite(root.maxLevel)
        ? root.maxLevel
        : 20;
  const enName =
    root.enName ?? cls.enName ?? cls.ENG_name ?? (typeof cls.name === "string" ? cls.name : null);
  const zhName = root.zhName ?? cls.zhName ?? null;
  const name = root.name ?? zhName ?? enName ?? fallback.className ?? "";
  const identifier =
    nonEmptyTrimmed(root.identifier ?? root.classIdentifier ?? cls.identifier) ||
    slugIdentifier(enName || name || fallback.className);
  const rawHd = root.hd ?? cls.hd ?? null;
  const hd =
    rawHd && typeof rawHd === "object" && typeof rawHd.faces === "number" ? rawHd.faces : rawHd;
  const saves = Array.isArray(root.saves)
    ? root.saves
    : Array.isArray(cls.saves)
      ? cls.saves
      : Array.isArray(cls.proficiency)
        ? cls.proficiency
        : [];
  const spellcasting =
    root.spellcasting !== undefined
      ? root.spellcasting
      : cls.spellcasting !== undefined
        ? cls.spellcasting
        : cls.spellcastingAbility
          ? { ability: cls.spellcastingAbility, progression: cls.casterProgression ?? null }
          : null;
  const ruleset = root.ruleset ?? cls.ruleset ?? fallback.ruleset ?? "2024";

  const features = collectRawClassFeatures(root)
    .filter(({ level }) => level >= 1 && level <= maxLevel)
    .map(({ feat, identifier: featId, level, isSubclass, subclassIdentifier }) => {
      const plainRaw =
        typeof feat.plainText === "string"
          ? feat.plainText
          : typeof feat.text === "string"
            ? feat.text
            : typeof feat.htmlDescription === "string"
              ? feat.htmlDescription
              : typeof feat.description === "string"
                ? feat.description
                : typeof feat.system?.description?.value === "string"
                  ? feat.system.description.value
                  : "";
      return {
        identifier: featId,
        name: feat.name ?? feat.zhName ?? feat.enName ?? featId,
        enName: feat.enName ?? feat.name ?? null,
        level,
        isSubclass,
        subclassIdentifier,
        consumes: feat.consumes ?? null,
        plainText: truncatePlainText(plainRaw, FEATURE_PLAINTEXT_MAX_CHARS),
      };
    });

  const subclasses = Array.isArray(root.subclasses)
    ? root.subclasses.map((sc: any) => ({
        identifier:
          nonEmptyTrimmed(sc?.identifier) || slugIdentifier(sc?.enName ?? sc?.name ?? "subclass"),
        name: sc?.name ?? sc?.zhName ?? sc?.enName ?? "",
        enName: sc?.enName ?? sc?.name ?? null,
        source: sc?.source ?? null,
      }))
    : undefined;

  return {
    identifier,
    name,
    ...(enName ? { enName } : {}),
    ...(zhName ? { zhName } : {}),
    hd,
    saves,
    spellcasting,
    ruleset,
    maxLevel,
    ...(subclasses && subclasses.length > 0 ? { subclasses } : {}),
    features,
  };
}

function extractActivityNames(compileOutcome: Record<string, any> | null | undefined): string[] {
  if (Array.isArray(compileOutcome?.compilation?.activityNames)) {
    return compileOutcome.compilation.activityNames.map(String).filter(Boolean);
  }
  const activitiesObj = compileOutcome?.item?.system?.activities;
  if (activitiesObj && typeof activitiesObj === "object" && !Array.isArray(activitiesObj)) {
    return Object.values(activitiesObj)
      .map((act: any) => act?.name || act?.type || act?._id)
      .filter(Boolean)
      .map(String);
  }
  if (Array.isArray(compileOutcome?.compilation?.activities)) {
    return compileOutcome.compilation.activities
      .map((act: any) => act?.name || act?.type || act?._id)
      .filter(Boolean)
      .map(String);
  }
  return [];
}

function extractEffectNames(compileOutcome: Record<string, any> | null | undefined): string[] {
  if (Array.isArray(compileOutcome?.compilation?.effectNames)) {
    return compileOutcome.compilation.effectNames.map(String).filter(Boolean);
  }
  if (Array.isArray(compileOutcome?.item?.effects)) {
    return compileOutcome.item.effects
      .map((eff: any) => eff?.name || eff?._id)
      .filter(Boolean)
      .map(String);
  }
  if (Array.isArray(compileOutcome?.compilation?.effects)) {
    return compileOutcome.compilation.effects
      .map((eff: any) => eff?.name || eff?._id)
      .filter(Boolean)
      .map(String);
  }
  return [];
}

function normalizeDiagnostics(diagnostics: unknown): any[] {
  if (Array.isArray(diagnostics)) return diagnostics;
  if (diagnostics && typeof diagnostics === "object") return [diagnostics];
  if (typeof diagnostics === "string" && diagnostics) return [{ message: diagnostics }];
  return [];
}

export function buildStandaloneContentItem(input: StandaloneContentItemInput): Record<string, any> {
  const moduleId = input.moduleId ?? "arcane-dsl-preview";
  const ruleset = input.ruleset ?? "2024";
  const id =
    typeof input.existingId === "string" && FOUNDRY_ID_RE.test(input.existingId)
      ? input.existingId
      : deterministicFoundryId(`${moduleId}:${input.kind}:${input.identifier}`);
  const normalizedSource =
    input.source && typeof input.source === "object"
      ? { ...(input.source as Record<string, any>), rules: (input.source as any).rules ?? ruleset }
      : { custom: typeof input.source === "string" ? input.source : "", rules: ruleset };
  const resolvedImg = nonEmptyTrimmed(input.img) || defaultIconForKind(input.kind);
  const descHtml = typeof input.description === "string" ? input.description : "";
  const classesList = Array.isArray(input.spellClasses)
    ? [...new Set(input.spellClasses.map((s) => String(s).trim()).filter(Boolean))]
    : [];

  return {
    _id: id,
    name: nonEmptyTrimmed(input.name) || input.identifier,
    type: input.kind,
    identifier: input.identifier,
    img: resolvedImg,
    description: descHtml,
    source: normalizedSource,
    spellClasses: classesList,
    system: {
      identifier: input.identifier,
      description: { value: descHtml },
      source: normalizedSource,
      ...(input.kind === "spell" && classesList.length > 0
        ? { classes: { value: classesList.join(", ") } }
        : {}),
    },
    effects: [],
    flags: {
      ...(moduleId
        ? {
            [moduleId]: {
              ...(classesList.length > 0 ? { spellClasses: classesList } : {}),
            },
          }
        : {}),
      arcanedesk: {
        identifier: input.identifier,
        ruleset,
        ...(classesList.length > 0 ? { spellClasses: classesList } : {}),
      },
    },
  };
}

export async function runDslBatchCompile(
  params: DslBatchCompileParams,
  deps: PackOrchestratorDeps = {},
): Promise<DslBatchCompileResult> {
  if (typeof deps.compileAutomationDsl !== "function") {
    throw createCodedError(
      "CAPABILITY_UNAVAILABLE",
      "@arcanedesk/automation-compiler does not export compileAutomationDsl",
    );
  }
  const compileAutomationDsl = deps.compileAutomationDsl;
  const results: DslBatchCompileItemResult[] = [];
  let passedCount = 0;
  let failedCount = 0;

  for (const entry of params.items) {
    const identifier = nonEmptyTrimmed(entry.identifier);
    const kind = entry.kind;
    const ruleset = entry.ruleset ?? "2024";
    const hostModuleId = nonEmptyTrimmed(entry.hostModuleId) || undefined;
    const contentItem = buildStandaloneContentItem({
      identifier,
      kind,
      name: nonEmptyTrimmed(entry.name) || identifier,
      moduleId: hostModuleId || "arcane-dsl-preview",
      ruleset,
    });

    const outcome = await compileAutomationDsl({
      dslSource: entry.dslSource,
      contentItem,
      ...(hostModuleId ? { hostModuleId } : {}),
      ruleset,
    });

    if (outcome?.ok === true) {
      passedCount += 1;
      results.push({
        ok: true,
        identifier,
        kind,
        summary: outcome.summary ?? null,
        activityNames: extractActivityNames(outcome),
        effectNames: extractEffectNames(outcome),
      });
    } else {
      failedCount += 1;
      results.push({
        ok: false,
        identifier,
        kind,
        stage: outcome?.stage ?? "compile",
        diagnostics: normalizeDiagnostics(outcome?.diagnostics),
      });
    }
  }

  const response: DslBatchCompileResult = {
    ok: failedCount === 0,
    passedCount,
    failedCount,
    results,
  };

  if (params.includeReference === true) {
    if (typeof deps.listDslPrimitivesReference !== "function") {
      throw createCodedError(
        "CAPABILITY_UNAVAILABLE",
        "@arcanedesk/automation-compiler does not export listDslPrimitivesReference",
      );
    }
    response.reference = await deps.listDslPrimitivesReference();
  }

  return response;
}

const pathKey = (value: string): string =>
  process.platform === "win32" ? path.resolve(value).toLowerCase() : path.resolve(value);

function isStrictlyInside(root: string, target: string): boolean {
  const relative = path.relative(pathKey(root), pathKey(target));
  return relative !== "" && !relative.startsWith("..") && !path.isAbsolute(relative);
}

function isInsideOrEqual(root: string, target: string): boolean {
  const relative = path.relative(pathKey(root), pathKey(target));
  return relative === "" || (!relative.startsWith("..") && !path.isAbsolute(relative));
}

export async function resolveFencedOutputZipPath(
  rootDir: string,
  moduleId: string,
  outputFileName?: string | null,
  fenceLabel = "prep directory",
): Promise<{ zipPath: string; sourcePath: string }> {
  const raw =
    outputFileName !== undefined && outputFileName !== null
      ? String(outputFileName).trim()
      : `${moduleId}.zip`;
  if (!raw || raw.includes("\0")) {
    throw createCodedError(
      "INPUT_INVALID",
      "outputFileName must be a non-empty relative .zip file name.",
    );
  }
  if (
    path.isAbsolute(raw) ||
    /^[A-Za-z]:/.test(raw) ||
    raw.startsWith("/") ||
    raw.startsWith("\\")
  ) {
    throw createCodedError(
      "FILE_OUTSIDE_FENCE",
      `outputFileName must be a relative path inside the ${fenceLabel}.`,
    );
  }
  const segments = raw.split(/[\\/]+/);
  if (segments.some((seg) => seg === "" || seg === "." || seg === "..")) {
    throw createCodedError(
      "FILE_OUTSIDE_FENCE",
      "outputFileName must not contain '..' or '.' path traversal segments.",
    );
  }
  if (!raw.toLowerCase().endsWith(".zip")) {
    throw createCodedError("INPUT_INVALID", "outputFileName must end with '.zip'.");
  }

  const resolvedRoot = path.resolve(rootDir);
  const zipPath = path.resolve(resolvedRoot, ...segments);
  if (!isStrictlyInside(resolvedRoot, zipPath)) {
    throw createCodedError(
      "FILE_OUTSIDE_FENCE",
      `outputFileName resolves outside the ${fenceLabel}.`,
    );
  }

  await mkdir(path.dirname(zipPath), { recursive: true });
  let realRoot = resolvedRoot;
  let realParent = path.dirname(zipPath);
  try {
    realRoot = await realpath(resolvedRoot);
    realParent = await realpath(path.dirname(zipPath));
  } catch {
    // keep resolved paths if realpath unavailable on virtual/non-existent test fs
  }
  if (!isInsideOrEqual(realRoot, realParent)) {
    throw createCodedError(
      "FILE_OUTSIDE_FENCE",
      `outputFileName parent directory escapes the ${fenceLabel} via symlink.`,
    );
  }

  return { zipPath, sourcePath: segments.join("/") };
}

/**
 * Create a plain object dictionary `{ [identifier]: item }` that also exposes
 * non-enumerable `.get()`, `.has()`, and `.size` helpers so downstream consumers work
 * seamlessly whether they treat overrides as a plain Record or a Map.
 */
export function createDualOverrideLookup(entriesMap: Map<string, any>): Record<string, any> {
  const record: Record<string, any> = {};
  for (const [key, value] of entriesMap.entries()) {
    record[key] = value;
  }
  Object.defineProperties(record, {
    get: {
      enumerable: false,
      value: (key: string) => (Object.hasOwn(record, key) ? record[key] : undefined),
    },
    has: {
      enumerable: false,
      value: (key: string) => Object.hasOwn(record, key),
    },
    size: {
      enumerable: false,
      value: entriesMap.size,
    },
  });
  return record;
}

export function enrichBaselineContentItem(
  doc: Record<string, any> | null | undefined,
  options: EnrichBaselineContentItemOptions,
): Record<string, any> {
  const base = doc && typeof doc === "object" ? structuredClone(doc) : {};
  const resolvedKind: "feat" | "spell" =
    base.type === "spell" || base.type === "feat" ? base.type : options.kind;
  const id =
    typeof base._id === "string" && FOUNDRY_ID_RE.test(base._id)
      ? base._id
      : deterministicFoundryId(`${options.moduleId}:${resolvedKind}:${options.identifier}`);
  const fallbackRaw = options.fallbackRaw ?? null;
  const name =
    nonEmptyTrimmed(base.name) ||
    nonEmptyTrimmed(fallbackRaw?.name) ||
    nonEmptyTrimmed(fallbackRaw?.zhName) ||
    nonEmptyTrimmed(fallbackRaw?.enName) ||
    options.identifier;
  const description =
    typeof base.system?.description?.value === "string" && base.system.description.value
      ? base.system.description.value
      : typeof base.description === "string" && base.description
        ? base.description
        : typeof fallbackRaw?.htmlDescription === "string" && fallbackRaw.htmlDescription
          ? fallbackRaw.htmlDescription
          : typeof fallbackRaw?.description === "string"
            ? fallbackRaw.description
            : typeof fallbackRaw?.plainText === "string"
              ? `<p>${fallbackRaw.plainText}</p>`
              : "";
  const rawSource = base.system?.source ?? base.source ?? fallbackRaw?.source;
  const source =
    rawSource && typeof rawSource === "object"
      ? { ...rawSource, rules: rawSource.rules ?? options.ruleset }
      : { custom: typeof rawSource === "string" ? rawSource : "", rules: options.ruleset };
  const img =
    nonEmptyTrimmed(base.img) ||
    nonEmptyTrimmed(fallbackRaw?.img) ||
    defaultIconForKind(resolvedKind);
  const rawSpellClasses = Array.isArray(options.spellClasses)
    ? options.spellClasses
    : Array.isArray(base.flags?.[options.moduleId]?.spellClasses)
      ? base.flags[options.moduleId].spellClasses
      : Array.isArray(base.spellClasses)
        ? base.spellClasses
        : Array.isArray(base.flags?.arcanedesk?.spellClasses)
          ? base.flags.arcanedesk.spellClasses
          : Array.isArray(fallbackRaw?.spellClasses)
            ? fallbackRaw.spellClasses
            : [];
  const resolvedSpellClasses = [
    ...new Set(rawSpellClasses.map((s: unknown) => String(s).trim()).filter(Boolean)),
  ];

  return {
    ...base,
    _id: id,
    name,
    type: resolvedKind,
    identifier: options.identifier,
    img,
    description,
    source,
    spellClasses: resolvedSpellClasses,
    system: {
      ...(base.system && typeof base.system === "object" ? base.system : {}),
      identifier: options.identifier,
      description: {
        ...(base.system?.description && typeof base.system.description === "object"
          ? base.system.description
          : {}),
        value: description,
      },
      source,
      ...(resolvedKind === "spell" && resolvedSpellClasses.length > 0 && !base.system?.classes
        ? { classes: { value: resolvedSpellClasses.join(", ") } }
        : {}),
    },
    effects: Array.isArray(base.effects) ? base.effects : [],
    flags: {
      ...(base.flags && typeof base.flags === "object" ? base.flags : {}),
      ...(options.moduleId
        ? {
            [options.moduleId]: {
              ...(base.flags?.[options.moduleId] &&
              typeof base.flags[options.moduleId] === "object"
                ? base.flags[options.moduleId]
                : {}),
              ...(resolvedSpellClasses.length > 0
                ? { spellClasses: resolvedSpellClasses }
                : {}),
            },
          }
        : {}),
      arcanedesk: {
        ...(base.flags?.arcanedesk && typeof base.flags.arcanedesk === "object"
          ? base.flags.arcanedesk
          : {}),
        identifier: options.identifier,
        ruleset: options.ruleset,
        ...(resolvedSpellClasses.length > 0 ? { spellClasses: resolvedSpellClasses } : {}),
      },
    },
  };
}

export function cleanFoundryDocument(
  item: Record<string, any>,
  baseline: Record<string, any>,
): Record<string, any> {
  const doc = structuredClone(item && typeof item === "object" ? item : {});
  if (!doc._id || !FOUNDRY_ID_RE.test(String(doc._id))) {
    doc._id = baseline._id;
  }
  doc.name = nonEmptyTrimmed(doc.name) || baseline.name;
  doc.type = doc.type || baseline.type;
  doc.img = nonEmptyTrimmed(doc.img) || baseline.img;
  doc.system = {
    ...(baseline.system ?? {}),
    ...(doc.system && typeof doc.system === "object" ? doc.system : {}),
    identifier: doc.system?.identifier || baseline.identifier,
  };
  if (!doc.system.description?.value && baseline.system?.description?.value) {
    doc.system.description = {
      ...(doc.system.description ?? {}),
      value: baseline.system.description.value,
    };
  }
  if (!doc.system.source && baseline.system?.source) {
    doc.system.source = baseline.system.source;
  }
  doc.effects = Array.isArray(doc.effects) ? doc.effects : [];
  doc.flags = {
    ...(baseline.flags ?? {}),
    ...(doc.flags && typeof doc.flags === "object" ? doc.flags : {}),
  };
  // Remove top-level helper mirrors that are not Foundry Item root schema fields
  delete doc.identifier;
  delete doc.description;
  delete doc.source;
  delete doc.spellClasses;
  return doc;
}

function unpackClassBundleDocs(compiledResult: any): {
  shape: "record" | "array";
  packs: Map<string, { meta?: any; docs: any[] }>;
} {
  const packs = new Map<string, { meta?: any; docs: any[] }>();
  if (!compiledResult || typeof compiledResult !== "object") {
    return { shape: "record", packs };
  }
  const container =
    compiledResult.packs && typeof compiledResult.packs === "object"
      ? compiledResult.packs
      : compiledResult;

  if (Array.isArray(container)) {
    for (const entry of container) {
      if (!entry || typeof entry !== "object") continue;
      const name = nonEmptyTrimmed(entry.name || entry.id || entry.pack);
      if (!name) continue;
      const docs = Array.isArray(entry.docs)
        ? entry.docs
        : Array.isArray(entry.entries)
          ? entry.entries
          : Array.isArray(entry.items)
            ? entry.items
            : [];
      packs.set(name, { meta: entry, docs: [...docs] });
    }
    return { shape: "array", packs };
  }

  for (const [key, value] of Object.entries(container as Record<string, any>)) {
    if (Array.isArray(value)) {
      packs.set(key, { docs: [...value] });
    } else if (
      value &&
      typeof value === "object" &&
      (Array.isArray(value.docs) || Array.isArray(value.entries) || Array.isArray(value.items))
    ) {
      const docs = Array.isArray(value.docs)
        ? value.docs
        : Array.isArray(value.entries)
          ? value.entries
          : value.items;
      packs.set(key, { meta: value, docs: [...docs] });
    }
  }
  return { shape: "record", packs };
}

function identifierOfDoc(doc: any): string {
  return (
    nonEmptyTrimmed(doc?.system?.identifier) ||
    nonEmptyTrimmed(doc?.identifier) ||
    nonEmptyTrimmed(doc?.flags?.arcanedesk?.identifier) ||
    (nonEmptyTrimmed(doc?.name) ? slugIdentifier(doc.name) : "")
  );
}

/**
 * Core compilation pipeline shared by Desktop `pack_build` and CLI `pack-build`
 * across both `module_zip` and `world_items` modes.
 */
export async function preparePackBuildArtifacts(
  params: PreparePackBuildParams,
  deps: PackOrchestratorDeps = {},
  options: { signal?: AbortSignal | undefined } = {},
): Promise<PreparePackBuildOutcome> {
  const signal = options.signal;
  const targetMode = params.targetMode ?? "module_zip";
  const ruleset: Ruleset = params.ruleset ?? "2024";
  const moduleId =
    nonEmptyTrimmed(params.moduleId) ||
    (targetMode === "world_items" ? "arcane-world-items" : "");
  const title =
    nonEmptyTrimmed(params.title) ||
    (targetMode === "world_items" ? "Arcane Automated World Items" : "");

  if (!moduleId || !MODULE_SLUG_RE.test(moduleId)) {
    throw createCodedError(
      "INPUT_INVALID",
      "moduleId is required and must match /^[a-z0-9][a-z0-9_-]*$/ (e.g. 'arcane-fighter-2024').",
    );
  }
  if (targetMode === "module_zip" && !title) {
    throw createCodedError(
      "INPUT_INVALID",
      "title is required when targetMode is 'module_zip'.",
    );
  }

  const classesReq = Array.isArray(params.classes) ? params.classes : [];
  const spellsReq = Array.isArray(params.spells) ? params.spells : [];
  const dslOverridesReq = Array.isArray(params.dslOverrides) ? params.dslOverrides : [];

  const hasStandaloneOverrides = dslOverridesReq.some(
    (entry) =>
      (entry.kind === "spell" || entry.kind === "feat") && Boolean(nonEmptyTrimmed(entry.name)),
  );
  if (classesReq.length === 0 && spellsReq.length === 0 && !hasStandaloneOverrides) {
    throw createCodedError(
      "INPUT_INVALID",
      "Supply at least one entry in classes, spells, or standalone dslOverrides ({ identifier, kind, name, dslSource }).",
    );
  }

  // Step 1: Fetch all requested classes and standalone spells
  const fetchedClassBundles: Array<{ req: PackClassRequest; bundle: any }> = [];
  if (classesReq.length > 0) {
    const fetch5eClassBundle = deps.fetch5eClassBundle ?? defaultFetch5eClassBundle;
    for (const req of classesReq) {
      const subclassNames = Array.isArray(req.subclassNames)
        ? req.subclassNames.map((s) => s.trim()).filter(Boolean)
        : [];
      const bundle = await fetch5eClassBundle(
        {
          className: req.className.trim(),
          ...(subclassNames.length > 0 ? { subclassNames } : {}),
          ruleset,
          maxLevel: req.maxLevel ?? 20,
          includeSpells: Boolean(req.includeSpells ?? false),
        },
        signal ? { signal } : undefined,
      );
      fetchedClassBundles.push({ req, bundle });
    }
  }

  const fetchedStandaloneSpells: Array<{ req: PackSpellRequest; fetched: any }> = [];
  if (spellsReq.length > 0) {
    const fetch5eSpell = deps.fetch5eSpell ?? defaultFetch5eSpell;
    for (const req of spellsReq) {
      const source = nonEmptyTrimmed(req.source);
      const fetched = await fetch5eSpell(
        {
          name: req.name.trim(),
          ...(source ? { source } : {}),
          ruleset,
        },
        signal ? { signal } : undefined,
      );
      fetchedStandaloneSpells.push({ req, fetched });
    }
  }

  // Step 2: Build baseline items for every matching feature/spell
  const baselineByIdentifier = new Map<
    string,
    { kind: "feat" | "spell"; baseline: Record<string, any>; origin: "class" | "spell" }
  >();

  const compile5eClassBundleToPackDocs =
    deps.compile5eClassBundleToPackDocs ?? defaultCompile5eClassBundleToPackDocs;
  if (fetchedClassBundles.length > 0) {
    for (const { bundle } of fetchedClassBundles) {
      for (const { feat, identifier } of collectRawClassFeatures(bundle)) {
        if (!baselineByIdentifier.has(identifier)) {
          baselineByIdentifier.set(identifier, {
            kind: "feat",
            origin: "class",
            baseline: enrichBaselineContentItem(null, {
              identifier,
              kind: "feat",
              moduleId,
              ruleset,
              fallbackRaw: feat,
            }),
          });
        }
      }
      if (Array.isArray(bundle?.spells)) {
        for (const rawSpell of bundle.spells) {
          const id =
            nonEmptyTrimmed(rawSpell?.identifier) ||
            slugIdentifier(rawSpell?.enName ?? rawSpell?.name ?? "spell");
          if (!baselineByIdentifier.has(id)) {
            baselineByIdentifier.set(id, {
              kind: "spell",
              origin: "class",
              baseline: enrichBaselineContentItem(rawSpell, {
                identifier: id,
                kind: "spell",
                moduleId,
                ruleset,
                fallbackRaw: rawSpell,
              }),
            });
          }
        }
      }

      const baselinePackDocs = await compile5eClassBundleToPackDocs(bundle, { moduleId });
      const { packs: baselinePacks } = unpackClassBundleDocs(baselinePackDocs);
      for (const { docs } of baselinePacks.values()) {
        for (const doc of docs) {
          if (doc?.type !== "feat" && doc?.type !== "spell") continue;
          const id = identifierOfDoc(doc);
          if (!id) continue;
          const prior = baselineByIdentifier.get(id)?.baseline ?? null;
          baselineByIdentifier.set(id, {
            kind: doc.type,
            origin: "class",
            baseline: enrichBaselineContentItem(doc, {
              identifier: id,
              kind: doc.type,
              moduleId,
              ruleset,
              fallbackRaw: prior,
            }),
          });
        }
      }
    }
  }

  const standaloneSpellDocsByIdentifier = new Map<string, Record<string, any>>();
  if (fetchedStandaloneSpells.length > 0) {
    const compile5eSpellToItem = deps.compile5eSpellToItem ?? defaultCompile5eSpellToItem;
    for (const { req, fetched } of fetchedStandaloneSpells) {
      const compiledSpellDoc = await compile5eSpellToItem(fetched, {
        moduleId,
        ...(Array.isArray(req.spellClasses) && req.spellClasses.length > 0
          ? { spellClasses: req.spellClasses }
          : {}),
        ruleset,
      });
      const spellId =
        identifierOfDoc(compiledSpellDoc) ||
        nonEmptyTrimmed(fetched?.identifier) ||
        slugIdentifier(fetched?.enName ?? fetched?.name ?? req.name);
      const enriched = enrichBaselineContentItem(compiledSpellDoc, {
        identifier: spellId,
        kind: "spell",
        moduleId,
        ruleset,
        fallbackRaw: fetched,
        spellClasses: req.spellClasses,
      });
      baselineByIdentifier.set(spellId, {
        kind: "spell",
        origin: "spell",
        baseline: enriched,
      });
      standaloneSpellDocsByIdentifier.set(spellId, cleanFoundryDocument(enriched, enriched));
    }
  }

  // Step 3: Compile every entry in dslOverrides
  const compiledFeatureOverrides = new Map<string, Record<string, any>>();
  const compiledSpellOverrides = new Map<string, Record<string, any>>();
  const standaloneOverrideDocs = new Map<
    string,
    { kind: "feat" | "spell"; doc: Record<string, any> }
  >();
  const dslCompiledIdentifiers: string[] = [];
  const dslFailures: Array<Record<string, any>> = [];

  if (dslOverridesReq.length > 0) {
    if (typeof deps.compileAutomationDsl !== "function") {
      throw createCodedError(
        "CAPABILITY_UNAVAILABLE",
        "@arcanedesk/automation-compiler does not export compileAutomationDsl",
      );
    }
    const compileAutomationDsl = deps.compileAutomationDsl;

    for (const override of dslOverridesReq) {
      const rawId = nonEmptyTrimmed(override.identifier);
      const matched =
        baselineByIdentifier.get(rawId) ?? baselineByIdentifier.get(slugIdentifier(rawId));
      const effectiveId = matched ? String(matched.baseline.identifier) : rawId;

      let contentItem: Record<string, any> | null = null;
      let resolvedKind: "feat" | "spell" | null = null;
      let isStandaloneOverride = false;

      if (matched) {
        contentItem = matched.baseline;
        resolvedKind = matched.kind;
      } else if (
        (override.kind === "spell" || override.kind === "feat") &&
        nonEmptyTrimmed(override.name)
      ) {
        isStandaloneOverride = true;
        resolvedKind = override.kind;
        contentItem = buildStandaloneContentItem({
          identifier: effectiveId,
          kind: override.kind,
          name: override.name!.trim(),
          description: override.description ?? "",
          img: override.img ?? null,
          spellClasses: override.spellClasses ?? [],
          moduleId,
          ruleset,
        });
      } else {
        dslFailures.push({
          identifier: rawId,
          stage: "resolve_identifier",
          diagnostics: [
            {
              code: "UNKNOWN_OVERRIDE_IDENTIFIER",
              message: `dslOverrides identifier "${rawId}" does not match any fetched class feature or spell, and standalone { kind, name } metadata was not supplied.`,
              allowedValues: [...baselineByIdentifier.keys()],
              fixHint:
                "Pass an exact identifier from content_5e_fetch / content-5e-fetch, add the missing class/spell to classes/spells, or provide standalone { kind: 'feat'|'spell', name: '...' } on the dslOverrides entry.",
            },
          ],
        });
        continue;
      }

      const compileArgs = {
        dslSource: override.dslSource,
        contentItem,
        hostModuleId: moduleId,
        ...(targetMode === "world_items" ? { documentUuid: `Item.${contentItem._id}` } : {}),
        ruleset,
      };
      const outcome = await compileAutomationDsl(compileArgs);
      if (outcome?.ok !== true) {
        dslFailures.push({
          identifier: effectiveId,
          kind: resolvedKind,
          stage: outcome?.stage ?? "compile",
          diagnostics: normalizeDiagnostics(outcome?.diagnostics),
        });
        continue;
      }

      const finalDoc = cleanFoundryDocument(outcome.item, contentItem);
      dslCompiledIdentifiers.push(effectiveId);
      if (isStandaloneOverride && resolvedKind) {
        standaloneOverrideDocs.set(effectiveId, { kind: resolvedKind, doc: finalDoc });
      } else if (resolvedKind === "spell") {
        compiledSpellOverrides.set(effectiveId, finalDoc);
        if (standaloneSpellDocsByIdentifier.has(effectiveId)) {
          standaloneSpellDocsByIdentifier.set(effectiveId, finalDoc);
        }
      } else {
        compiledFeatureOverrides.set(effectiveId, finalDoc);
      }
    }
  }

  if (dslFailures.length > 0) {
    return {
      ok: false,
      rejection: {
        status: "rejected",
        code: "DSL_COMPILATION_FAILED",
        message: `DSL compilation failed for ${dslFailures.length} override(s) (${dslFailures.map((f) => f.identifier).join(", ")}); fix the diagnostics and retry. No ZIP or world Item was written.`,
        failedCount: dslFailures.length,
        failures: dslFailures,
      },
    };
  }

  // Step 4: Merge packs
  const mergedPacks = new Map<string, { meta?: any; docs: Record<string, any>[] }>();
  let packShape: "record" | "array" = "record";

  const appendPackDoc = (packName: string, doc: Record<string, any>, meta?: any): void => {
    let bucket = mergedPacks.get(packName);
    if (!bucket) {
      bucket = { ...(meta ? { meta } : {}), docs: [] };
      mergedPacks.set(packName, bucket);
    }
    const docId = identifierOfDoc(doc);
    const existingIdx = bucket.docs.findIndex(
      (existing) =>
        (doc._id && existing?._id === doc._id) ||
        (docId && identifierOfDoc(existing) === docId && existing?.type === doc?.type),
    );
    if (existingIdx >= 0) {
      bucket.docs[existingIdx] = doc;
    } else {
      bucket.docs.push(doc);
    }
  };

  if (fetchedClassBundles.length > 0) {
    const featureOverridesObj = createDualOverrideLookup(compiledFeatureOverrides);
    const spellOverridesObj = createDualOverrideLookup(compiledSpellOverrides);
    for (const { bundle } of fetchedClassBundles) {
      const compiled = await compile5eClassBundleToPackDocs(bundle, {
        moduleId,
        ...(compiledFeatureOverrides.size > 0 ? { featureOverrides: featureOverridesObj } : {}),
        ...(compiledSpellOverrides.size > 0 ? { spellOverrides: spellOverridesObj } : {}),
      });
      const unpacked = unpackClassBundleDocs(compiled);
      if (unpacked.shape === "array") packShape = "array";
      for (const [packName, { meta, docs }] of unpacked.packs.entries()) {
        for (const rawDoc of docs) {
          const docId = identifierOfDoc(rawDoc);
          const overridden =
            rawDoc?.type === "feat"
              ? compiledFeatureOverrides.get(docId)
              : rawDoc?.type === "spell"
                ? compiledSpellOverrides.get(docId)
                : null;
          appendPackDoc(packName, overridden ?? rawDoc, meta);
        }
      }
    }
  }

  for (const spellDoc of standaloneSpellDocsByIdentifier.values()) {
    appendPackDoc("spells", spellDoc);
  }

  const featPackName = mergedPacks.has("classfeatures") ? "classfeatures" : "features";
  for (const { kind, doc } of standaloneOverrideDocs.values()) {
    appendPackDoc(kind === "spell" ? "spells" : featPackName, doc);
  }

  const nonEmptyPacks: Record<string, Record<string, any>[]> = {};
  const nonEmptyPacksArray: Array<Record<string, any>> = [];
  for (const [packName, { meta, docs }] of mergedPacks.entries()) {
    if (docs.length === 0) continue;
    nonEmptyPacks[packName] = docs;
    nonEmptyPacksArray.push({
      ...(meta && typeof meta === "object"
        ? meta
        : { name: packName, label: packName, type: "Item" }),
      name: packName,
      docs,
    });
  }

  const worldItems: Array<Record<string, any>> = [];
  const seenWorldItemKeys = new Set<string>();
  const pushWorldItem = (doc: any): void => {
    if (!doc || (doc.type !== "spell" && doc.type !== "feat")) return;
    const key = `${doc.type}::${identifierOfDoc(doc) || doc._id || doc.name}`;
    if (seenWorldItemKeys.has(key)) return;
    seenWorldItemKeys.add(key);
    worldItems.push(doc);
  };

  if (dslOverridesReq.length > 0) {
    for (const doc of compiledFeatureOverrides.values()) pushWorldItem(doc);
    for (const doc of compiledSpellOverrides.values()) pushWorldItem(doc);
    for (const { doc } of standaloneOverrideDocs.values()) pushWorldItem(doc);
    for (const doc of standaloneSpellDocsByIdentifier.values()) pushWorldItem(doc);
  } else {
    for (const doc of standaloneSpellDocsByIdentifier.values()) pushWorldItem(doc);
    for (const docs of Object.values(nonEmptyPacks)) {
      for (const doc of docs) pushWorldItem(doc);
    }
  }

  return {
    ok: true,
    targetMode,
    moduleId,
    title,
    ruleset,
    nonEmptyPacks,
    packsForBuilder: packShape === "array" ? nonEmptyPacksArray : nonEmptyPacks,
    dslCompiledIdentifiers,
    worldItems,
  };
}

/**
 * Builds the Foundry v13 LevelDB module ZIP verification receipt, pack counts,
 * byte length, and campaign pack IDs (`user-<moduleId>.<pack>`).
 */
export async function verifyBuiltModuleZip(
  input: VerifyBuiltModuleZipInput,
): Promise<VerifiedModuleZipSummary> {
  const { moduleId, nonEmptyPacks, zipPath, zipResult } = input;
  const packCounts = Object.fromEntries(
    Object.entries(nonEmptyPacks).map(([packName, docs]) => [packName, docs.length]),
  );

  let byteLength: number | null =
    typeof zipResult?.byteLength === "number"
      ? zipResult.byteLength
      : typeof zipResult?.bytes === "number"
        ? zipResult.bytes
        : typeof zipResult?.size === "number"
          ? zipResult.size
          : null;
  if (byteLength === null) {
    try {
      const st = await stat(zipPath);
      byteLength = st.size;
    } catch {
      byteLength = 0;
    }
  }

  const allBuiltUuids = new Set<string>();
  let allIdsValid16CharAlnum = true;
  for (const [packName, docs] of Object.entries(nonEmptyPacks)) {
    for (const doc of docs) {
      const id = typeof doc?._id === "string" ? doc._id : "";
      if (!FOUNDRY_ID_RE.test(id)) {
        allIdsValid16CharAlnum = false;
      } else {
        allBuiltUuids.add(`Compendium.${moduleId}.${packName}.Item.${id}`);
      }
    }
  }

  const unresolvedGrantUuids: string[] = [];
  const summarizeProgressionDoc = (
    doc: Record<string, any>,
    includeSubclassMeta = false,
  ): ModuleZipProgressionSummary => {
    const advs: Array<Record<string, any>> = Array.isArray(doc?.system?.advancement)
      ? doc.system.advancement
      : [];
    const levelsSet = new Set<number>();
    const asiLevels: number[] = [];
    let subclassLevel: number | null = null;
    let grantedFeatureCount = 0;
    for (const adv of advs) {
      if (typeof adv?.level === "number") levelsSet.add(adv.level);
      if (adv?.type === "AbilityScoreImprovement" && typeof adv?.level === "number") {
        asiLevels.push(adv.level);
      }
      if (adv?.type === "Subclass" && typeof adv?.level === "number") {
        subclassLevel = adv.level;
      }
      if (adv?.type === "ItemGrant" && Array.isArray(adv?.configuration?.items)) {
        for (const entry of adv.configuration.items) {
          const uuid = typeof entry === "string" ? entry : entry?.uuid;
          if (typeof uuid === "string" && uuid) {
            grantedFeatureCount += 1;
            if (uuid.startsWith(`Compendium.${moduleId}.`) && !allBuiltUuids.has(uuid)) {
              unresolvedGrantUuids.push(uuid);
            }
          }
        }
      }
    }
    return {
      identifier: doc?.system?.identifier ?? null,
      ...(includeSubclassMeta ? { classIdentifier: doc?.system?.classIdentifier ?? null } : {}),
      name: doc?.name ?? null,
      rules: doc?.system?.source?.rules ?? null,
      levelsCovered: [...levelsSet].sort((a, b) => a - b),
      ...(!includeSubclassMeta
        ? { asiLevels: asiLevels.sort((a, b) => a - b), subclassLevel }
        : {}),
      advancementCount: advs.length,
      grantedFeatureCount,
    };
  };

  const featureDocs: Array<Record<string, any>> = [
    ...(nonEmptyPacks.classfeatures ?? []),
    ...(nonEmptyPacks.features ?? []),
  ];
  const automatedFeatures: ModuleZipAutomatedFeatureSummary[] = featureDocs
    .map((doc) => {
      const acts: Array<Record<string, any>> =
        doc?.system?.activities && typeof doc.system.activities === "object"
          ? Object.values(doc.system.activities)
          : [];
      const effs = Array.isArray(doc?.effects) ? doc.effects : [];
      return {
        identifier: doc?.system?.identifier ?? null,
        name: doc?.name ?? null,
        activitiesCount: acts.length,
        activityTypes: [...new Set(acts.map((a) => a?.type).filter(Boolean).map(String))],
        effectsCount: effs.length,
      };
    })
    .filter((f) => f.activitiesCount > 0 || f.effectsCount > 0);

  const verification: ModuleZipVerificationReceipt = {
    format: "foundry-v13-leveldb",
    allIdsValid16CharAlnum,
    unresolvedGrantUuids,
    classes: (nonEmptyPacks.classes ?? []).map((d) => summarizeProgressionDoc(d, false)),
    subclasses: (nonEmptyPacks.subclasses ?? []).map((d) => summarizeProgressionDoc(d, true)),
    automatedFeatures,
    spellsCount: (nonEmptyPacks.spells ?? []).length,
  };

  return {
    byteLength,
    packCounts,
    packIdsForCampaign: Object.keys(nonEmptyPacks).map((p) => `user-${moduleId}.${p}`),
    verification,
  };
}

/**
 * Self-contained browser async function string to create/update compiled automated
 * Spell/Feat Items inside Foundry VTT v13 (/game) or ArcaneMap mtcompat (play.html),
 * preserving deterministic 16-char alphanumeric Item and ActiveEffect `_id`s so
 * `activity.effects[]._id` references remain intact across creates and updates.
 */
export function buildWorldItemsUpsertScript(): string {
  return `async function (payloadJson) {
  if (typeof game === "undefined" || game?.ready !== true) {
    throw new Error("PAGE_NOT_READY: Foundry VTT is not ready (game.ready !== true).");
  }
  if (game.user?.isGM !== true) {
    throw new Error("ACTION_FORBIDDEN: Importing automated world items requires GM permissions (game.user.isGM !== true).");
  }

  const payload = typeof payloadJson === "string" ? JSON.parse(payloadJson) : payloadJson;
  const itemsInput = Array.isArray(payload?.items) ? payload.items : [];
  const targetFolder = typeof payload?.targetFolder === "string" ? payload.targetFolder.trim() : "";
  const ItemClass =
    (typeof Item !== "undefined" && Item) ||
    (typeof CONFIG !== "undefined" && CONFIG?.Item?.documentClass) ||
    null;
  if (!ItemClass || (typeof ItemClass.create !== "function" && typeof ItemClass.createDocuments !== "function")) {
    throw new Error("CAPABILITY_UNAVAILABLE: Item document class is unavailable on this page.");
  }

  let folderId = null;
  if (targetFolder) {
    const folders = game.folders ? Array.from(game.folders.values ? game.folders.values() : game.folders) : [];
    let folder = folders.find((f) => f && f.type === "Item" && f.name === targetFolder);
    if (!folder && typeof Folder !== "undefined" && typeof Folder.create === "function") {
      folder = await Folder.create({ name: targetFolder, type: "Item" });
    }
    if (folder && folder.id) folderId = folder.id;
  }

  const existingItems = game.items ? Array.from(game.items.values ? game.items.values() : game.items) : [];
  const itemUuids = [];
  const createdUuids = [];
  const updatedUuids = [];
  const items = [];

  for (const rawDoc of itemsInput) {
    const doc = JSON.parse(JSON.stringify(rawDoc));
    const identifier = doc?.system?.identifier || doc?.flags?.arcanedesk?.identifier || "";
    const existing = existingItems.find((candidate) => {
      if (!candidate || candidate.type !== doc.type) return false;
      const candId = candidate?.system?.identifier || candidate?.flags?.arcanedesk?.identifier || "";
      if (identifier && candId && candId === identifier) return true;
      return !identifier && candidate.name === doc.name;
    });

    if (existing && typeof existing.update === "function") {
      const patch = {
        name: doc.name,
        ...(doc.img ? { img: doc.img } : {}),
        ...(folderId ? { folder: folderId } : {}),
        ...(doc.system ? { system: doc.system } : {}),
        ...(doc.flags ? { flags: doc.flags } : {}),
      };
      if (doc.system?.activities && existing.system?.activities) {
        const oldActIds = typeof existing.system.activities.keys === "function"
          ? Array.from(existing.system.activities.keys())
          : Object.keys(existing.system.activities);
        const nextActMap = { ...doc.system.activities };
        for (const oldId of oldActIds) {
          if (!(oldId in nextActMap)) nextActMap["-=" + oldId] = null;
        }
        patch.system = { ...doc.system, activities: nextActMap };
      }
      await existing.update(patch);
      if (Array.isArray(doc.effects)) {
        const oldEffects = existing.effects
          ? Array.from(existing.effects.values ? existing.effects.values() : existing.effects)
          : [];
        const oldEffectIds = oldEffects.map((e) => e?.id || e?._id).filter(Boolean);
        if (oldEffectIds.length > 0 && typeof existing.deleteEmbeddedDocuments === "function") {
          await existing.deleteEmbeddedDocuments("ActiveEffect", oldEffectIds);
        }
        if (doc.effects.length > 0 && typeof existing.createEmbeddedDocuments === "function") {
          const keepEffectIds = doc.effects.some((e) => typeof e?._id === "string" && /^[A-Za-z0-9]{16}$/.test(e._id));
          await existing.createEmbeddedDocuments("ActiveEffect", doc.effects, keepEffectIds ? { keepId: true } : undefined);
        }
      }
      const uuid = existing.uuid || ("Item." + (existing.id || existing._id));
      itemUuids.push(uuid);
      updatedUuids.push(uuid);
      items.push({ identifier: identifier || existing.name, name: doc.name, type: doc.type, itemUuid: uuid, action: "updated" });
    } else {
      const createData = { ...doc };
      if (folderId) createData.folder = folderId;
      const keepId = typeof createData._id === "string" && /^[A-Za-z0-9]{16}$/.test(createData._id);
      const keepEmbeddedIds = keepId || (Array.isArray(createData.effects) && createData.effects.some((e) => typeof e?._id === "string" && /^[A-Za-z0-9]{16}$/.test(e._id)));
      const createOpts = keepId
        ? { keepId: true, keepEmbeddedIds: true }
        : keepEmbeddedIds
          ? { keepEmbeddedIds: true }
          : undefined;
      let created = null;
      if (typeof ItemClass.create === "function") {
        created = await ItemClass.create(createData, createOpts);
      } else if (typeof ItemClass.createDocuments === "function") {
        const arr = await ItemClass.createDocuments([createData], createOpts);
        created = Array.isArray(arr) ? arr[0] : null;
      }
      if (!created) {
        throw new Error("ITEM_CREATE_FAILED: Item.create returned null/undefined for " + (doc.name || identifier));
      }
      existingItems.push(created);
      const uuid = created.uuid || ("Item." + (created.id || created._id));
      itemUuids.push(uuid);
      createdUuids.push(uuid);
      items.push({ identifier: identifier || created.name, name: created.name || doc.name, type: doc.type, itemUuid: uuid, action: "created" });
    }
  }

  return {
    status: "completed",
    itemUuids,
    createdUuids,
    updatedUuids,
    createdCount: createdUuids.length,
    updatedCount: updatedUuids.length,
    totalCount: itemUuids.length,
    items,
    ...(targetFolder ? { targetFolder } : {}),
  };
}`;
}
