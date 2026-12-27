import { createHash } from "node:crypto";
import { mkdir, readFile, realpath, stat } from "node:fs/promises";
import path from "node:path";
import type { Command } from "commander";
import {
  searchMonsters,
  type MonsterSearchInput,
} from "@arcanedesk/monster-5etools";
import { cdpEndpointForCommand } from "../cli-runtime-context.js";
import { CliError } from "../errors.js";
import {
  findFoundryTarget,
  FoundryRuntimeClient,
  withRuntimeConnection,
} from "../foundry-runtime.js";
import { emitSuccess, redactLocalPaths, writeArtifact } from "../output.js";
import {
  emitFoundry,
  emitMt,
  options,
  parseIntegerOption,
  readObjectJson,
  rejectNoGmOnWrite,
  requireYes,
  resolveJsonArg,
  runtimeTimeout,
  withAdopted,
} from "../mt-play/shared.js";
import type { MtHandler } from "../mt-play/types.js";
import { asPageTarget, type FoundryCommandHandler } from "./foundry.js";
import { COMMAND_SCHEMA_HELP } from "./schema-help.js";

const AUTOMATION_COMPILER_PACKAGE: string = "@arcanedesk/automation-compiler";
const CONTENT_5ETOOLS_PACKAGE: string = "@arcanedesk/content-5etools";

const MODULE_ID_RE = /^[a-z0-9][a-z0-9_-]*$/;
const FOUNDRY_ID_RE = /^[A-Za-z0-9]{16}$/;
const BASE62 = "0123456789ABCDEFGHIJKLMNOPQRSTUVWXYZabcdefghijklmnopqrstuvwxyz";
const FEATURE_PLAINTEXT_MAX_CHARS = 600;

let cachedCompilerPromise: Promise<Record<string, any>> | null = null;
let cachedContentPromise: Promise<Record<string, any>> | null = null;

export type RulesetEdition = "2014" | "2024";
export type RulesetFilter = RulesetEdition | "both";

export interface ContentPackDeps {
  searchMonsters?: (params: MonsterSearchInput) => Promise<any> | any;
  search5eContent?: (params: Record<string, any>, options?: Record<string, any>) => Promise<any> | any;
  fetch5eSpell?: (params: Record<string, any>, options?: Record<string, any>) => Promise<any>;
  fetch5eClassBundle?: (params: Record<string, any>, options?: Record<string, any>) => Promise<any>;
  fetch5eRule?: (params: Record<string, any>, options?: Record<string, any>) => Promise<any>;
  fetch5eFeat?: (params: Record<string, any>, options?: Record<string, any>) => Promise<any>;
  compile5eSpellToItem?: (spell: any, options: Record<string, any>) => Promise<any> | any;
  compile5eClassBundleToPackDocs?: (bundle: any, options: Record<string, any>) => Promise<any> | any;
  buildFoundryModuleZip?: (options: Record<string, any>) => Promise<any>;
  compileAutomationDsl?: (params: Record<string, any>) => Promise<any> | any;
  listDslPrimitivesReference?: () => Promise<any> | any;
  buildWorldItemsScript?: () => string;
}

export type Content5eFetchInput =
  | {
      action: "search";
      kind: "monster" | "class" | "subclass" | "spell" | "rule" | "feat";
      query?: string;
      source?: string;
      className?: string;
      ruleset?: RulesetFilter;
      limit?: number;
    }
  | {
      action: "spell";
      name: string;
      source?: string;
      ruleset?: RulesetEdition;
    }
  | {
      action: "class";
      className: string;
      subclassNames?: string[];
      ruleset?: RulesetEdition;
      maxLevel?: number;
    }
  | {
      action: "rule";
      name: string;
      source?: string;
      ruleset?: RulesetFilter;
    }
  | {
      action: "feat";
      name: string;
      source?: string;
      ruleset?: RulesetFilter;
    };

export interface DslCompileBatchItemInput {
  identifier: string;
  kind: "spell" | "feat";
  dslSource: string;
  name?: string;
  ruleset?: RulesetEdition;
  hostModuleId?: string;
}

export interface DslCompileBatchInput {
  items: DslCompileBatchItemInput[];
  includeReference?: boolean;
}

export interface PackClassRequestInput {
  className: string;
  subclassNames?: string[];
  maxLevel?: number;
  includeSpells?: boolean;
}

export interface PackSpellRequestInput {
  name: string;
  source?: string;
  spellClasses?: string[];
}

export interface PackDslOverrideInput {
  identifier: string;
  dslSource: string;
  kind?: "spell" | "feat";
  name?: string;
  description?: string;
  img?: string;
  spellClasses?: string[];
}

export interface PackBuildInput {
  targetMode: "module_zip" | "world_items";
  moduleId?: string;
  title?: string;
  ruleset: RulesetEdition;
  outputFileName?: string;
  outDir?: string;
  targetFolder?: string;
  classes?: PackClassRequestInput[];
  spells?: PackSpellRequestInput[];
  dslOverrides?: PackDslOverrideInput[];
}

async function resolveCompilerFn<K extends keyof ContentPackDeps>(
  deps: ContentPackDeps | undefined,
  key: K
): Promise<(...args: any[]) => any> {
  const injected = deps?.[key];
  if (typeof injected === "function") return injected as (...args: any[]) => any;
  if (!cachedCompilerPromise) {
    cachedCompilerPromise = (
      import("@arcanedesk/automation-compiler") as Promise<Record<string, any>>
    ).catch(err => {
      cachedCompilerPromise = null;
      throw err;
    });
  }
  const mod = await cachedCompilerPromise;
  if (typeof mod?.[key as string] !== "function") {
    throw new CliError(
      "CAPABILITY_UNAVAILABLE",
      `${AUTOMATION_COMPILER_PACKAGE} does not export ${String(key)}`
    );
  }
  return mod[key as string] as (...args: any[]) => any;
}

async function resolveContentFn<K extends keyof ContentPackDeps>(
  deps: ContentPackDeps | undefined,
  key: K
): Promise<(...args: any[]) => any> {
  const injected = deps?.[key];
  if (typeof injected === "function") return injected as (...args: any[]) => any;
  if (!cachedContentPromise) {
    cachedContentPromise = (
      import("@arcanedesk/content-5etools") as Promise<Record<string, any>>
    ).catch(err => {
      cachedContentPromise = null;
      throw err;
    });
  }
  const mod = await cachedContentPromise;
  if (typeof mod?.[key as string] !== "function") {
    throw new CliError(
      "CAPABILITY_UNAVAILABLE",
      `${CONTENT_5ETOOLS_PACKAGE} does not export ${String(key)}`
    );
  }
  return mod[key as string] as (...args: any[]) => any;
}

function optionalNonEmptyString(value: unknown, fieldName: string): string | undefined {
  if (value === undefined || value === null) return undefined;
  if (typeof value !== "string") {
    throw new CliError("INPUT_INVALID", `${fieldName} must be a string`);
  }
  const trimmed = value.trim();
  return trimmed.length > 0 ? trimmed : undefined;
}

function parseRuleset(value: unknown, fieldName = "ruleset"): RulesetEdition | undefined {
  if (value === undefined || value === null) return undefined;
  const text = String(value).trim();
  if (!text) return undefined;
  if (text !== "2014" && text !== "2024") {
    throw new CliError("INPUT_INVALID", `${fieldName} must be "2014" or "2024"`, { value });
  }
  return text;
}

function parseRulesetFilter(value: unknown, fieldName = "ruleset"): RulesetFilter | undefined {
  if (value === undefined || value === null) return undefined;
  const text = String(value).trim();
  if (!text) return undefined;
  if (text !== "2014" && text !== "2024" && text !== "both") {
    throw new CliError("INPUT_INVALID", `${fieldName} must be "2014", "2024", or "both"`, { value });
  }
  return text;
}

async function readOptionalJsonPayload(opts: Record<string, any>): Promise<Record<string, any>> {
  const rawJson = resolveJsonArg(opts);
  if (rawJson === undefined) return {};
  return readObjectJson(rawJson);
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

function defaultIconForKind(kind: "spell" | "feat"): string {
  return kind === "spell"
    ? "icons/magic/light/explosion-star-glow-orange.webp"
    : "icons/sundries/books/book-red-exclamation.webp";
}

// ---- 1. content-5e-fetch ----

export async function parseContent5eFetchInput(
  opts: Record<string, any>
): Promise<Content5eFetchInput> {
  const jsonArgs = await readOptionalJsonPayload(opts);
  const action =
    optionalNonEmptyString(opts.action, "--action") ??
    optionalNonEmptyString(jsonArgs.action, "action");
  if (
    action !== "search" &&
    action !== "spell" &&
    action !== "class" &&
    action !== "rule" &&
    action !== "feat"
  ) {
    throw new CliError(
      "INPUT_INVALID",
      "content-5e-fetch requires --action <search|spell|class|rule|feat> (or action in --json / --json-file)"
    );
  }

  if (action === "search") {
    const ruleset = parseRulesetFilter(opts.ruleset ?? jsonArgs.ruleset, "--ruleset");
    const kind =
      optionalNonEmptyString(opts.kind, "--kind") ??
      optionalNonEmptyString(jsonArgs.kind, "kind");
    if (
      kind !== "monster" &&
      kind !== "class" &&
      kind !== "subclass" &&
      kind !== "spell" &&
      kind !== "rule" &&
      kind !== "feat"
    ) {
      throw new CliError(
        "INPUT_INVALID",
        "content-5e-fetch --action search requires --kind <monster|class|subclass|spell|rule|feat>"
      );
    }
    const query =
      optionalNonEmptyString(opts.query, "--query") ??
      optionalNonEmptyString(jsonArgs.query, "query");
    if (kind === "monster" && !query) {
      throw new CliError(
        "INPUT_INVALID",
        "content-5e-fetch --action search --kind monster requires --query <text> (or query in --json / --json-file)"
      );
    }
    const source =
      optionalNonEmptyString(opts.source, "--source") ??
      optionalNonEmptyString(jsonArgs.source, "source");
    const className =
      optionalNonEmptyString(opts.className, "--class-name") ??
      optionalNonEmptyString(jsonArgs.className, "className");
    const limitRaw = opts.limit !== undefined ? opts.limit : jsonArgs.limit;
    const limit =
      limitRaw !== undefined ? parseIntegerOption(limitRaw, "--limit", 10, 1, 30) : undefined;
    return {
      action: "search",
      kind,
      ...(query !== undefined ? { query } : {}),
      ...(source !== undefined ? { source } : {}),
      ...(className !== undefined ? { className } : {}),
      ...(ruleset !== undefined ? { ruleset } : {}),
      ...(limit !== undefined ? { limit } : {}),
    };
  }

  if (action === "rule" || action === "feat") {
    const ruleset = parseRulesetFilter(opts.ruleset ?? jsonArgs.ruleset, "--ruleset");
    const name =
      optionalNonEmptyString(opts.name, "--name") ??
      optionalNonEmptyString(jsonArgs.name, "name") ??
      optionalNonEmptyString(opts.query, "--query") ??
      optionalNonEmptyString(jsonArgs.query, "query");
    if (!name) {
      throw new CliError(
        "INPUT_INVALID",
        `content-5e-fetch --action ${action} requires --name <topic> or --query <topic>`
      );
    }
    const source =
      optionalNonEmptyString(opts.source, "--source") ??
      optionalNonEmptyString(jsonArgs.source, "source");
    return {
      action,
      name,
      ...(source !== undefined ? { source } : {}),
      ...(ruleset !== undefined ? { ruleset } : {}),
    };
  }

  const ruleset = parseRuleset(opts.ruleset ?? jsonArgs.ruleset, "--ruleset");

  if (action === "spell") {
    const name =
      optionalNonEmptyString(opts.name, "--name") ??
      optionalNonEmptyString(jsonArgs.name, "name");
    if (!name) {
      throw new CliError("INPUT_INVALID", "content-5e-fetch --action spell requires --name <spell>");
    }
    const source =
      optionalNonEmptyString(opts.source, "--source") ??
      optionalNonEmptyString(jsonArgs.source, "source");
    return {
      action: "spell",
      name,
      ...(source !== undefined ? { source } : {}),
      ...(ruleset !== undefined ? { ruleset } : {}),
    };
  }

  const className =
    optionalNonEmptyString(opts.className, "--class-name") ??
    optionalNonEmptyString(jsonArgs.className, "className");
  if (!className) {
    throw new CliError(
      "INPUT_INVALID",
      "content-5e-fetch --action class requires --class-name <class>"
    );
  }
  const flagSubclasses = Array.isArray(opts.subclass)
    ? opts.subclass.map((s: unknown) => String(s).trim()).filter(Boolean)
    : [];
  const jsonSubclasses = Array.isArray(jsonArgs.subclassNames)
    ? jsonArgs.subclassNames.map((s: unknown) => String(s).trim()).filter(Boolean)
    : [];
  const subclassNames = flagSubclasses.length > 0 ? flagSubclasses : jsonSubclasses;
  const maxLevelRaw = opts.maxLevel !== undefined ? opts.maxLevel : jsonArgs.maxLevel;
  const maxLevel =
    maxLevelRaw !== undefined ? parseIntegerOption(maxLevelRaw, "--max-level", 20, 1, 20) : undefined;

  return {
    action: "class",
    className,
    ...(subclassNames.length > 0 ? { subclassNames } : {}),
    ...(ruleset !== undefined ? { ruleset } : {}),
    ...(maxLevel !== undefined ? { maxLevel } : {}),
  };
}

function strip5eTags(text: unknown): string {
  return String(text ?? "").replace(/\{@[a-zA-Z0-9_]+\s+([^}]+)\}/g, (_m, body) => {
    const parts = String(body).split("|");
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
  raw: Record<string, any>,
  fallback: { name?: string; source?: string | null; ruleset?: string | null } = {}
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
    (typeof record.identifier === "string" && record.identifier.trim()) ||
    slugIdentifier(enName || name || fallback.name);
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

function collectRawClassFeatures(bundle: Record<string, any>): Array<{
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
    const identifier =
      (typeof feat.identifier === "string" && feat.identifier.trim()) ||
      slugIdentifier(enName || feat.name);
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
        (typeof sc?.identifier === "string" && sc.identifier.trim()) ||
        (sc?.enName || sc?.name ? slugIdentifier(sc.enName || sc.name) : null);
      if (Array.isArray(sc?.features)) {
        for (const f of sc.features) pushFeature(f, scId);
      }
    }
  }
  return list;
}

export function projectClassBlueprint(
  bundle: Record<string, any>,
  fallback: { className?: string; ruleset?: string; maxLevel?: number } = {}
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
    typeof fallback.maxLevel === "number"
      ? fallback.maxLevel
      : typeof root.maxLevel === "number"
        ? root.maxLevel
        : 20;
  const enName =
    root.enName ?? cls.enName ?? cls.ENG_name ?? (typeof cls.name === "string" ? cls.name : null);
  const zhName = root.zhName ?? cls.zhName ?? null;
  const name = root.name ?? zhName ?? enName ?? fallback.className ?? "";
  const identifier =
    (typeof (root.identifier ?? root.classIdentifier ?? cls.identifier) === "string" &&
      String(root.identifier ?? root.classIdentifier ?? cls.identifier).trim()) ||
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
          (typeof sc?.identifier === "string" && sc.identifier.trim()) ||
          slugIdentifier(sc?.enName ?? sc?.name ?? "subclass"),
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

export async function executeContent5eFetch(
  input: Content5eFetchInput,
  deps?: ContentPackDeps
): Promise<Record<string, any>> {
  if (input.action === "search") {
    if (input.kind === "monster") {
      const query = typeof input.query === "string" ? input.query.trim() : "";
      if (!query) {
        throw new CliError(
          "INPUT_INVALID",
          "content-5e-fetch --action search --kind monster requires --query <text> (or query in --json / --json-file)"
        );
      }
      const searchMonstersFn = deps?.searchMonsters ?? searchMonsters;
      return await searchMonstersFn({
        query,
        ...(input.source ? { source: input.source } : {}),
        ...(input.limit !== undefined ? { limit: input.limit } : {}),
      });
    }
    const search5eContent = await resolveContentFn(deps, "search5eContent");
    return await search5eContent({
      kind: input.kind,
      ...(input.query !== undefined ? { query: input.query } : {}),
      ...(input.source !== undefined ? { source: input.source } : {}),
      ...(input.className !== undefined ? { className: input.className } : {}),
      ...(input.ruleset !== undefined ? { ruleset: input.ruleset } : {}),
      ...(input.limit !== undefined ? { limit: input.limit } : {}),
    });
  }
  if (input.action === "spell") {
    const fetch5eSpell = await resolveContentFn(deps, "fetch5eSpell");
    const raw = await fetch5eSpell({
      name: input.name,
      ...(input.source !== undefined ? { source: input.source } : {}),
      ...(input.ruleset !== undefined ? { ruleset: input.ruleset } : {}),
    });
    return projectSpellBlueprint(raw, {
      name: input.name,
      source: input.source ?? null,
      ruleset: input.ruleset ?? null,
    });
  }
  if (input.action === "rule" || input.action === "feat") {
    const fnName = input.action === "rule" ? "fetch5eRule" : "fetch5eFeat";
    const fetchFn = await resolveContentFn(deps, fnName);
    return await fetchFn({
      name: input.name,
      query: input.name,
      ...(input.source !== undefined ? { source: input.source } : {}),
      ...(input.ruleset !== undefined ? { ruleset: input.ruleset } : {}),
    });
  }
  const fetch5eClassBundle = await resolveContentFn(deps, "fetch5eClassBundle");
  const maxLevel = input.maxLevel ?? 20;
  const bundle = await fetch5eClassBundle({
    className: input.className,
    ...(input.subclassNames !== undefined ? { subclassNames: input.subclassNames } : {}),
    ...(input.ruleset !== undefined ? { ruleset: input.ruleset } : {}),
    maxLevel,
    includeSpells: false,
  });
  return projectClassBlueprint(bundle, {
    className: input.className,
    ruleset: input.ruleset ?? "2024",
    maxLevel,
  });
}

// ---- 2. dsl-compile ----

function buildStandaloneContentItem(input: {
  identifier: string;
  kind: "spell" | "feat";
  name: string;
  description?: string;
  source?: unknown;
  img?: string | null;
  spellClasses?: string[];
  moduleId?: string;
  ruleset?: RulesetEdition;
  existingId?: string | null;
}): Record<string, any> {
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
  const resolvedImg =
    (typeof input.img === "string" && input.img.trim()) || defaultIconForKind(input.kind);
  const descHtml = typeof input.description === "string" ? input.description : "";
  const classesList = Array.isArray(input.spellClasses)
    ? [...new Set(input.spellClasses.map(s => String(s).trim()).filter(Boolean))]
    : [];

  return {
    _id: id,
    name: input.name.trim() || input.identifier,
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

function extractActivityNames(compileOutcome: Record<string, any>): string[] {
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

function extractEffectNames(compileOutcome: Record<string, any>): string[] {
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

export async function parseDslCompileInput(
  opts: Record<string, any>
): Promise<DslCompileBatchInput> {
  const jsonArgs = await readOptionalJsonPayload(opts);
  const includeReference =
    opts.includeReference === true || jsonArgs.includeReference === true;

  let rawItems: unknown[] | undefined = Array.isArray(jsonArgs.items) ? jsonArgs.items : undefined;
  if (!rawItems) {
    const identifier = optionalNonEmptyString(opts.identifier, "--identifier");
    const kind = optionalNonEmptyString(opts.kind, "--kind");
    let dslSource = optionalNonEmptyString(opts.dsl, "--dsl");
    const dslFile = optionalNonEmptyString(opts.dslFile, "--dsl-file");
    if (!dslSource && dslFile) {
      dslSource = await readFile(dslFile, "utf8");
    }
    if (identifier || kind || dslSource) {
      rawItems = [
        {
          identifier,
          kind,
          dslSource,
          ...(opts.name !== undefined ? { name: opts.name } : {}),
          ...(opts.ruleset !== undefined ? { ruleset: opts.ruleset } : {}),
          ...(opts.hostModuleId !== undefined ? { hostModuleId: opts.hostModuleId } : {}),
        },
      ];
    }
  }

  if (!Array.isArray(rawItems) || rawItems.length < 1) {
    throw new CliError(
      "INPUT_INVALID",
      "dsl-compile requires at least 1 item (via --json / --json-file { items: [...] } or --identifier/--kind/--dsl[-file])"
    );
  }

  const items: DslCompileBatchItemInput[] = rawItems.map((entry, idx) => {
    if (!entry || typeof entry !== "object" || Array.isArray(entry)) {
      throw new CliError("INPUT_INVALID", `items[${idx}] must be an object`);
    }
    const rec = entry as Record<string, unknown>;
    const identifier = optionalNonEmptyString(rec.identifier, `items[${idx}].identifier`);
    if (!identifier) {
      throw new CliError("INPUT_INVALID", `items[${idx}].identifier must be a non-empty string`);
    }
    if (rec.kind !== "spell" && rec.kind !== "feat") {
      throw new CliError("INPUT_INVALID", `items[${idx}].kind must be "spell" or "feat"`);
    }
    const dslSource = optionalNonEmptyString(rec.dslSource, `items[${idx}].dslSource`);
    if (!dslSource) {
      throw new CliError("INPUT_INVALID", `items[${idx}].dslSource must be a non-empty string`);
    }
    const name = optionalNonEmptyString(rec.name, `items[${idx}].name`);
    const ruleset = parseRuleset(rec.ruleset, `items[${idx}].ruleset`);
    const hostModuleId = optionalNonEmptyString(rec.hostModuleId, `items[${idx}].hostModuleId`);
    return {
      identifier,
      kind: rec.kind,
      dslSource,
      ...(name !== undefined ? { name } : {}),
      ...(ruleset !== undefined ? { ruleset } : {}),
      ...(hostModuleId !== undefined ? { hostModuleId } : {}),
    };
  });

  return {
    items,
    ...(includeReference ? { includeReference: true } : {}),
  };
}

export async function executeDslCompileBatch(
  input: DslCompileBatchInput,
  deps?: ContentPackDeps
): Promise<Record<string, any>> {
  const compileAutomationDsl = await resolveCompilerFn(deps, "compileAutomationDsl");
  const results: Array<Record<string, any>> = [];
  let passedCount = 0;
  let failedCount = 0;

  for (const entry of input.items) {
    const ruleset = entry.ruleset ?? "2024";
    const contentItem = buildStandaloneContentItem({
      identifier: entry.identifier,
      kind: entry.kind,
      name: entry.name ?? entry.identifier,
      moduleId: entry.hostModuleId ?? "arcane-dsl-preview",
      ruleset,
    });
    const outcome = await compileAutomationDsl({
      dslSource: entry.dslSource,
      contentItem,
      ...(entry.hostModuleId !== undefined ? { hostModuleId: entry.hostModuleId } : {}),
      ruleset,
    });

    if (outcome?.ok === true) {
      passedCount += 1;
      results.push({
        ok: true,
        identifier: entry.identifier,
        kind: entry.kind,
        summary: outcome.summary ?? null,
        activityNames: extractActivityNames(outcome),
        effectNames: extractEffectNames(outcome),
      });
    } else {
      failedCount += 1;
      results.push({
        ok: false,
        identifier: entry.identifier,
        kind: entry.kind,
        stage: outcome?.stage ?? "compile",
        diagnostics: normalizeDiagnostics(outcome?.diagnostics),
      });
    }
  }

  const response: Record<string, any> = {
    ok: failedCount === 0,
    passedCount,
    failedCount,
    results,
  };
  if (input.includeReference) {
    const listDslPrimitivesReference = await resolveCompilerFn(deps, "listDslPrimitivesReference");
    response.reference = await listDslPrimitivesReference();
  }
  return response;
}

// ---- 3. pack-build ----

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

export async function resolveSafeOutputZipPath(
  outDir: string,
  moduleId: string,
  outputFileName?: string
): Promise<{ zipPath: string; sourcePath: string }> {
  const raw = outputFileName !== undefined ? outputFileName.trim() : `${moduleId}.zip`;
  if (!raw || raw.includes("\0")) {
    throw new CliError("INPUT_INVALID", "outputFileName must be a non-empty relative .zip file name");
  }
  if (
    path.isAbsolute(raw) ||
    /^[A-Za-z]:/.test(raw) ||
    raw.startsWith("/") ||
    raw.startsWith("\\")
  ) {
    throw new CliError(
      "FILE_OUTSIDE_FENCE",
      "outputFileName must be a relative path inside the working directory"
    );
  }
  const segments = raw.split(/[\\/]+/);
  if (segments.some(seg => seg === "" || seg === "." || seg === "..")) {
    throw new CliError(
      "FILE_OUTSIDE_FENCE",
      "outputFileName must not contain '..' or '.' path traversal segments"
    );
  }
  if (!raw.toLowerCase().endsWith(".zip")) {
    throw new CliError("INPUT_INVALID", "outputFileName must end with '.zip'");
  }

  const resolvedRoot = path.resolve(outDir);
  const zipPath = path.resolve(resolvedRoot, ...segments);
  if (!isStrictlyInside(resolvedRoot, zipPath)) {
    throw new CliError("FILE_OUTSIDE_FENCE", "outputFileName resolves outside the working directory");
  }

  await mkdir(path.dirname(zipPath), { recursive: true });
  let realRoot = resolvedRoot;
  let realParent = path.dirname(zipPath);
  try {
    realRoot = await realpath(resolvedRoot);
    realParent = await realpath(path.dirname(zipPath));
  } catch {
    // keep resolved paths if realpath fails on virtual fs
  }
  if (!isInsideOrEqual(realRoot, realParent)) {
    throw new CliError(
      "FILE_OUTSIDE_FENCE",
      "outputFileName parent directory escapes the working directory"
    );
  }

  return { zipPath, sourcePath: segments.join("/") };
}

function createDualOverrideLookup(entriesMap: Map<string, any>): Record<string, any> {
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

function enrichBaselineContentItem(
  doc: Record<string, any> | null,
  options: {
    identifier: string;
    kind: "feat" | "spell";
    moduleId: string;
    ruleset: RulesetEdition;
    fallbackRaw?: Record<string, any> | null;
    spellClasses?: string[] | undefined;
  }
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
    (typeof base.name === "string" && base.name.trim()) ||
    (typeof fallbackRaw?.name === "string" && fallbackRaw.name.trim()) ||
    (typeof fallbackRaw?.zhName === "string" && fallbackRaw.zhName.trim()) ||
    (typeof fallbackRaw?.enName === "string" && fallbackRaw.enName.trim()) ||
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
    (typeof base.img === "string" && base.img.trim()) ||
    (typeof fallbackRaw?.img === "string" && fallbackRaw.img.trim()) ||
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

function cleanFoundryDocument(
  item: Record<string, any>,
  baseline: Record<string, any>
): Record<string, any> {
  const doc = structuredClone(item && typeof item === "object" ? item : {});
  if (!doc._id || !FOUNDRY_ID_RE.test(String(doc._id))) {
    doc._id = baseline._id;
  }
  doc.name = (typeof doc.name === "string" && doc.name.trim()) || baseline.name;
  doc.type = doc.type || baseline.type;
  doc.img = (typeof doc.img === "string" && doc.img.trim()) || baseline.img;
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
      const name = String(entry.name || entry.id || entry.pack || "").trim();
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
    (typeof doc?.system?.identifier === "string" && doc.system.identifier.trim()) ||
    (typeof doc?.identifier === "string" && doc.identifier.trim()) ||
    (typeof doc?.flags?.arcanedesk?.identifier === "string" &&
      doc.flags.arcanedesk.identifier.trim()) ||
    (typeof doc?.name === "string" && doc.name.trim() ? slugIdentifier(doc.name) : "")
  );
}

export async function peekPackBuildTargetMode(
  opts: Record<string, any>
): Promise<"module_zip" | "world_items"> {
  const flagMode = optionalNonEmptyString(opts.targetMode, "--target-mode");
  if (flagMode !== undefined) {
    if (flagMode !== "module_zip" && flagMode !== "world_items") {
      throw new CliError("INPUT_INVALID", '--target-mode must be "module_zip" or "world_items"');
    }
    return flagMode;
  }
  const jsonArgs = await readOptionalJsonPayload(opts);
  const jsonMode = optionalNonEmptyString(jsonArgs.targetMode, "targetMode");
  if (jsonMode === undefined) return "module_zip";
  if (jsonMode !== "module_zip" && jsonMode !== "world_items") {
    throw new CliError("INPUT_INVALID", 'targetMode must be "module_zip" or "world_items"');
  }
  return jsonMode;
}

export async function parsePackBuildInput(opts: Record<string, any>): Promise<PackBuildInput> {
  const jsonArgs = await readOptionalJsonPayload(opts);
  const targetModeRaw =
    optionalNonEmptyString(opts.targetMode, "--target-mode") ??
    optionalNonEmptyString(jsonArgs.targetMode, "targetMode") ??
    "module_zip";
  if (targetModeRaw !== "module_zip" && targetModeRaw !== "world_items") {
    throw new CliError("INPUT_INVALID", 'targetMode must be "module_zip" or "world_items"');
  }
  const ruleset = parseRuleset(opts.ruleset ?? jsonArgs.ruleset, "--ruleset") ?? "2024";
  const moduleId =
    optionalNonEmptyString(opts.moduleId, "--module-id") ??
    optionalNonEmptyString(jsonArgs.moduleId, "moduleId");
  const title =
    optionalNonEmptyString(opts.title, "--title") ??
    optionalNonEmptyString(jsonArgs.title, "title");
  const outputFileName =
    optionalNonEmptyString(opts.outputFile, "--output-file") ??
    optionalNonEmptyString(jsonArgs.outputFileName, "outputFileName");
  const outDir =
    optionalNonEmptyString(opts.outDir, "--out-dir") ??
    optionalNonEmptyString(jsonArgs.outDir, "outDir");
  const targetFolder =
    optionalNonEmptyString(opts.targetFolder, "--target-folder") ??
    optionalNonEmptyString(jsonArgs.targetFolder, "targetFolder");

  if (targetModeRaw === "module_zip") {
    if (!moduleId || !MODULE_ID_RE.test(moduleId)) {
      throw new CliError(
        "INPUT_INVALID",
        "pack-build (module_zip) requires --module-id matching /^[a-z0-9][a-z0-9_-]*$/"
      );
    }
    if (!title) {
      throw new CliError("INPUT_INVALID", "pack-build (module_zip) requires --title <title>");
    }
  } else if (moduleId !== undefined && !MODULE_ID_RE.test(moduleId)) {
    throw new CliError("INPUT_INVALID", "moduleId must match /^[a-z0-9][a-z0-9_-]*$/");
  }

  const classes: PackClassRequestInput[] | undefined = Array.isArray(jsonArgs.classes)
    ? jsonArgs.classes.map((c: any, idx: number) => {
        const className = optionalNonEmptyString(c?.className, `classes[${idx}].className`);
        if (!className) {
          throw new CliError("INPUT_INVALID", `classes[${idx}].className is required`);
        }
        const subclassNames = Array.isArray(c?.subclassNames)
          ? c.subclassNames.map((s: unknown) => String(s).trim()).filter(Boolean)
          : undefined;
        const maxLevel =
          c?.maxLevel !== undefined
            ? parseIntegerOption(c.maxLevel, `classes[${idx}].maxLevel`, 20, 1, 20)
            : undefined;
        return {
          className,
          ...(subclassNames && subclassNames.length > 0 ? { subclassNames } : {}),
          ...(maxLevel !== undefined ? { maxLevel } : {}),
          ...(typeof c?.includeSpells === "boolean" ? { includeSpells: c.includeSpells } : {}),
        };
      })
    : undefined;

  const spells: PackSpellRequestInput[] | undefined = Array.isArray(jsonArgs.spells)
    ? jsonArgs.spells.map((s: any, idx: number) => {
        const name = optionalNonEmptyString(s?.name, `spells[${idx}].name`);
        if (!name) throw new CliError("INPUT_INVALID", `spells[${idx}].name is required`);
        const source = optionalNonEmptyString(s?.source, `spells[${idx}].source`);
        const spellClasses = Array.isArray(s?.spellClasses)
          ? s.spellClasses.map((sc: unknown) => String(sc).trim()).filter(Boolean)
          : undefined;
        return {
          name,
          ...(source !== undefined ? { source } : {}),
          ...(spellClasses && spellClasses.length > 0 ? { spellClasses } : {}),
        };
      })
    : undefined;

  const dslOverrides: PackDslOverrideInput[] | undefined = Array.isArray(jsonArgs.dslOverrides)
    ? jsonArgs.dslOverrides.map((d: any, idx: number) => {
        const identifier = optionalNonEmptyString(
          d?.identifier,
          `dslOverrides[${idx}].identifier`
        );
        const dslSource = optionalNonEmptyString(d?.dslSource, `dslOverrides[${idx}].dslSource`);
        if (!identifier || !dslSource) {
          throw new CliError(
            "INPUT_INVALID",
            `dslOverrides[${idx}] requires non-empty identifier and dslSource`
          );
        }
        const kind = d?.kind;
        if (kind !== undefined && kind !== "spell" && kind !== "feat") {
          throw new CliError("INPUT_INVALID", `dslOverrides[${idx}].kind must be "spell" or "feat"`);
        }
        const name = optionalNonEmptyString(d?.name, `dslOverrides[${idx}].name`);
        const description =
          typeof d?.description === "string" ? d.description : undefined;
        const img = optionalNonEmptyString(d?.img, `dslOverrides[${idx}].img`);
        const spellClasses = Array.isArray(d?.spellClasses)
          ? d.spellClasses.map((sc: unknown) => String(sc).trim()).filter(Boolean)
          : undefined;
        return {
          identifier,
          dslSource,
          ...(kind !== undefined ? { kind } : {}),
          ...(name !== undefined ? { name } : {}),
          ...(description !== undefined ? { description } : {}),
          ...(img !== undefined ? { img } : {}),
          ...(spellClasses && spellClasses.length > 0 ? { spellClasses } : {}),
        };
      })
    : undefined;

  const hasStandaloneOverrides = (dslOverrides ?? []).some(
    d => (d.kind === "spell" || d.kind === "feat") && Boolean(d.name)
  );
  if (
    (!classes || classes.length === 0) &&
    (!spells || spells.length === 0) &&
    !hasStandaloneOverrides
  ) {
    throw new CliError(
      "INPUT_INVALID",
      "pack-build requires at least one entry in classes, spells, or standalone dslOverrides ({ identifier, kind, name, dslSource })"
    );
  }

  return {
    targetMode: targetModeRaw,
    ...(moduleId !== undefined ? { moduleId } : {}),
    ...(title !== undefined ? { title } : {}),
    ruleset,
    ...(outputFileName !== undefined ? { outputFileName } : {}),
    ...(outDir !== undefined ? { outDir } : {}),
    ...(targetFolder !== undefined ? { targetFolder } : {}),
    ...(classes !== undefined ? { classes } : {}),
    ...(spells !== undefined ? { spells } : {}),
    ...(dslOverrides !== undefined ? { dslOverrides } : {}),
  };
}

export async function preparePackBuildArtifacts(
  input: PackBuildInput,
  deps?: ContentPackDeps
): Promise<{
  moduleId: string;
  title: string;
  ruleset: RulesetEdition;
  nonEmptyPacks: Record<string, any[]>;
  packsForBuilder: Record<string, any[]> | any[];
  dslCompiledIdentifiers: string[];
  worldItems: any[];
}> {
  const moduleId = input.moduleId ?? "arcane-world-items";
  const title = input.title ?? "Arcane Automated World Items";
  const ruleset = input.ruleset;
  const classesReq = input.classes ?? [];
  const spellsReq = input.spells ?? [];
  const dslOverridesReq = input.dslOverrides ?? [];

  const fetchedClassBundles: Array<{ req: PackClassRequestInput; bundle: any }> = [];
  if (classesReq.length > 0) {
    const fetch5eClassBundle = await resolveContentFn(deps, "fetch5eClassBundle");
    for (const req of classesReq) {
      const bundle = await fetch5eClassBundle({
        className: req.className,
        ...(req.subclassNames !== undefined ? { subclassNames: req.subclassNames } : {}),
        ruleset,
        maxLevel: req.maxLevel ?? 20,
        includeSpells: Boolean(req.includeSpells ?? false),
      });
      fetchedClassBundles.push({ req, bundle });
    }
  }

  const fetchedStandaloneSpells: Array<{ req: PackSpellRequestInput; fetched: any }> = [];
  if (spellsReq.length > 0) {
    const fetch5eSpell = await resolveContentFn(deps, "fetch5eSpell");
    for (const req of spellsReq) {
      const fetched = await fetch5eSpell({
        name: req.name,
        ...(req.source !== undefined ? { source: req.source } : {}),
        ruleset,
      });
      fetchedStandaloneSpells.push({ req, fetched });
    }
  }

  const baselineByIdentifier = new Map<
    string,
    { kind: "feat" | "spell"; baseline: Record<string, any>; origin: "class" | "spell" }
  >();

  let compile5eClassBundleToPackDocs: ((...args: any[]) => any) | null = null;
  if (fetchedClassBundles.length > 0) {
    compile5eClassBundleToPackDocs = await resolveContentFn(
      deps,
      "compile5eClassBundleToPackDocs"
    );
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
            (typeof rawSpell?.identifier === "string" && rawSpell.identifier.trim()) ||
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
    const compile5eSpellToItem = await resolveContentFn(deps, "compile5eSpellToItem");
    for (const { req, fetched } of fetchedStandaloneSpells) {
      const compiledSpellDoc = await compile5eSpellToItem(fetched, {
        moduleId,
        ...(req.spellClasses !== undefined ? { spellClasses: req.spellClasses } : {}),
        ruleset,
      });
      const spellId =
        identifierOfDoc(compiledSpellDoc) ||
        (typeof fetched?.identifier === "string" && fetched.identifier.trim()) ||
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

  const compiledFeatureOverrides = new Map<string, Record<string, any>>();
  const compiledSpellOverrides = new Map<string, Record<string, any>>();
  const standaloneOverrideDocs = new Map<
    string,
    { kind: "feat" | "spell"; doc: Record<string, any> }
  >();
  const dslCompiledIdentifiers: string[] = [];
  const dslFailures: Array<Record<string, any>> = [];

  if (dslOverridesReq.length > 0) {
    const compileAutomationDsl = await resolveCompilerFn(deps, "compileAutomationDsl");
    for (const override of dslOverridesReq) {
      const rawId = override.identifier.trim();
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
        typeof override.name === "string" &&
        override.name.trim()
      ) {
        isStandaloneOverride = true;
        resolvedKind = override.kind;
        contentItem = buildStandaloneContentItem({
          identifier: effectiveId,
          kind: override.kind,
          name: override.name.trim(),
          ...(override.description !== undefined ? { description: override.description } : {}),
          ...(override.img !== undefined ? { img: override.img } : {}),
          ...(override.spellClasses !== undefined ? { spellClasses: override.spellClasses } : {}),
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
                "Use an exact identifier from content-5e-fetch, add the class/spell to classes/spells, or provide standalone { kind: 'feat'|'spell', name: '...' } on the dslOverrides entry.",
            },
          ],
        });
        continue;
      }

      const outcome = await compileAutomationDsl({
        dslSource: override.dslSource,
        contentItem,
        hostModuleId: moduleId,
        ...(input.targetMode === "world_items"
          ? { documentUuid: `Item.${contentItem._id}` }
          : {}),
        ruleset,
      });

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
    throw new CliError(
      "DSL_COMPILATION_FAILED",
      `DSL compilation failed for ${dslFailures.length} override(s) (${dslFailures.map(f => f.identifier).join(", ")}); fix diagnostics and retry`,
      { failedCount: dslFailures.length, failures: dslFailures }
    );
  }

  const mergedPacks = new Map<string, { meta?: any; docs: any[] }>();
  let packShape: "record" | "array" = "record";

  const appendPackDoc = (packName: string, doc: any, meta?: any): void => {
    let bucket = mergedPacks.get(packName);
    if (!bucket) {
      bucket = { ...(meta ? { meta } : {}), docs: [] };
      mergedPacks.set(packName, bucket);
    }
    const docId = identifierOfDoc(doc);
    const existingIdx = bucket.docs.findIndex(
      existing =>
        (doc._id && existing?._id === doc._id) ||
        (docId && identifierOfDoc(existing) === docId && existing?.type === doc?.type)
    );
    if (existingIdx >= 0) bucket.docs[existingIdx] = doc;
    else bucket.docs.push(doc);
  };

  if (fetchedClassBundles.length > 0 && compile5eClassBundleToPackDocs) {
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

  const nonEmptyPacks: Record<string, any[]> = {};
  const nonEmptyPacksArray: any[] = [];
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

  const worldItems: any[] = [];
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
    moduleId,
    title,
    ruleset,
    nonEmptyPacks,
    packsForBuilder: packShape === "array" ? nonEmptyPacksArray : nonEmptyPacks,
    dslCompiledIdentifiers,
    worldItems,
  };
}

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
          await existing.createEmbeddedDocuments("ActiveEffect", doc.effects);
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
      let created = null;
      if (typeof ItemClass.create === "function") {
        created = await ItemClass.create(createData, keepId ? { keepId: true } : undefined);
      } else if (typeof ItemClass.createDocuments === "function") {
        const arr = await ItemClass.createDocuments([createData], keepId ? { keepId: true } : undefined);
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

export async function executePackBuildModuleZip(
  input: PackBuildInput,
  deps?: ContentPackDeps
): Promise<Record<string, any>> {
  const outDir = path.resolve(input.outDir ?? process.cwd());
  const moduleId = input.moduleId!;
  const outputTarget = await resolveSafeOutputZipPath(outDir, moduleId, input.outputFileName);
  const prepared = await preparePackBuildArtifacts(input, deps);
  const buildFoundryModuleZip = await resolveContentFn(deps, "buildFoundryModuleZip");
  const zipRes = await buildFoundryModuleZip({
    moduleId: prepared.moduleId,
    title: prepared.title,
    version: "1.0.0",
    description: prepared.title,
    packs: prepared.packsForBuilder,
    outputZipPath: outputTarget.zipPath,
  });

  const packCounts = Object.fromEntries(
    Object.entries(prepared.nonEmptyPacks).map(([packName, docs]) => [packName, docs.length])
  );
  let byteLength: number | null =
    typeof zipRes?.byteLength === "number"
      ? zipRes.byteLength
      : typeof zipRes?.bytes === "number"
        ? zipRes.bytes
        : typeof zipRes?.size === "number"
          ? zipRes.size
          : null;
  if (byteLength === null) {
    try {
      const st = await stat(outputTarget.zipPath);
      byteLength = st.size;
    } catch {
      byteLength = 0;
    }
  }

  const allBuiltUuids = new Set<string>();
  let allIdsValid16CharAlnum = true;
  for (const [packName, docs] of Object.entries(prepared.nonEmptyPacks)) {
    for (const doc of docs) {
      const id = typeof doc?._id === "string" ? doc._id : "";
      if (!/^[0-9a-zA-Z]{16}$/.test(id)) allIdsValid16CharAlnum = false;
      else allBuiltUuids.add(`Compendium.${prepared.moduleId}.${packName}.Item.${id}`);
    }
  }
  const unresolvedGrantUuids: string[] = [];
  const summarizeProgressionDoc = (doc: Record<string, any>, includeSubclassMeta = false) => {
    const advs: Array<Record<string, any>> = Array.isArray(doc?.system?.advancement) ? doc.system.advancement : [];
    const levelsSet = new Set<number>();
    const asiLevels: number[] = [];
    let subclassLevel: number | null = null;
    let grantedFeatureCount = 0;
    for (const adv of advs) {
      if (typeof adv?.level === "number") levelsSet.add(adv.level);
      if (adv?.type === "AbilityScoreImprovement" && typeof adv?.level === "number") asiLevels.push(adv.level);
      if (adv?.type === "Subclass" && typeof adv?.level === "number") subclassLevel = adv.level;
      if (adv?.type === "ItemGrant" && Array.isArray(adv?.configuration?.items)) {
        for (const entry of adv.configuration.items) {
          const uuid = typeof entry === "string" ? entry : entry?.uuid;
          if (typeof uuid === "string" && uuid) {
            grantedFeatureCount += 1;
            if (uuid.startsWith(`Compendium.${prepared.moduleId}.`) && !allBuiltUuids.has(uuid)) {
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
      ...(!includeSubclassMeta ? { asiLevels: asiLevels.sort((a, b) => a - b), subclassLevel } : {}),
      advancementCount: advs.length,
      grantedFeatureCount,
    };
  };
  const featureDocs: Array<Record<string, any>> = [
    ...(prepared.nonEmptyPacks.classfeatures ?? []),
    ...(prepared.nonEmptyPacks.features ?? []),
  ];
  const automatedFeatures = featureDocs
    .map(doc => {
      const acts: Array<Record<string, any>> =
        doc?.system?.activities && typeof doc.system.activities === "object"
          ? Object.values(doc.system.activities)
          : [];
      const effs = Array.isArray(doc?.effects) ? doc.effects : [];
      return {
        identifier: doc?.system?.identifier ?? null,
        name: doc?.name ?? null,
        activitiesCount: acts.length,
        activityTypes: [...new Set(acts.map(a => a?.type).filter(Boolean))],
        effectsCount: effs.length,
      };
    })
    .filter(f => f.activitiesCount > 0 || f.effectsCount > 0);
  const verification = {
    format: "foundry-v13-leveldb",
    allIdsValid16CharAlnum,
    unresolvedGrantUuids,
    classes: (prepared.nonEmptyPacks.classes ?? []).map((d: Record<string, any>) => summarizeProgressionDoc(d, false)),
    subclasses: (prepared.nonEmptyPacks.subclasses ?? []).map((d: Record<string, any>) => summarizeProgressionDoc(d, true)),
    automatedFeatures,
    spellsCount: (prepared.nonEmptyPacks.spells ?? []).length,
  };

  return {
    status: "completed",
    targetMode: "module_zip",
    moduleId: prepared.moduleId,
    title: prepared.title,
    ruleset: prepared.ruleset,
    zipPath: outputTarget.zipPath,
    sourcePath: outputTarget.sourcePath,
    byteLength,
    packCounts,
    verification,
    packIdsForCampaign: Object.keys(prepared.nonEmptyPacks).map(
      p => `user-${prepared.moduleId}.${p}`
    ),
    dslCompiledIdentifiers: prepared.dslCompiledIdentifiers,
    nextStepHint:
      "Use map_lobby_return (if on play.html) -> map_lobby_import_start({ sourcePath, expectedKind: 'collection' }) -> map_lobby_import_job -> map_api_call({ id: 'lobbyCampaignPacksGet' / 'lobbyCampaignPacksUpdate' }) to import and enable in the campaign.",
  };
}

function normalizeFoundryRuntimeError(error: unknown): never {
  if (error instanceof CliError && error.code === "ERR_FOUNDRY_RUNTIME_EXCEPTION") {
    const details = error.details as
      | { exceptionDetails?: { exception?: { description?: unknown } } }
      | undefined;
    const description = details?.exceptionDetails?.exception?.description;
    if (typeof description === "string") {
      const match = /^[A-Za-z]*Error: ([A-Z][A-Z0-9_]{1,64}): ([\s\S]*)$/.exec(description);
      if (match) {
        const message = match[2]!
          .split("\n")
          .filter((line, index) => index === 0 || !/^\s+at\s+/.test(line))
          .join("\n")
          .trim();
        throw new CliError(match[1]!, redactLocalPaths(message), {
          runtime: { action: "packBuild" },
        });
      }
      const firstLine = description.split("\n")[0]?.replace(/^[A-Za-z]*Error:\s*/, "").trim();
      if (firstLine) {
        throw new CliError("WORLD_ITEMS_BUILD_FAILED", redactLocalPaths(firstLine), {
          runtime: { action: "packBuild" },
        });
      }
    }
  }
  throw error;
}

// ---- Command Registration & Handlers ----

function collectRepeatable(value: string, previous: string[]): string[] {
  return [...previous, value];
}

/**
 * Register offline `content-5e-fetch` and `dsl-compile` commands on the root CLI program.
 */
export function registerContentPackCommands(
  program: Command,
  deps?: ContentPackDeps
): void {
  const fetchCmd = program
    .command("content-5e-fetch")
    .description(
      "Search 5e.tools monsters/classes/subclasses/spells/rules/feats or fetch authoritative rules, feats, spell & class blueprints (offline / no CDP required)"
    )
    .option("--action <mode>", "Fetch mode: search | rule | feat | spell | class")
    .option("--kind <kind>", "Search category when --action search: monster | class | subclass | spell | rule | feat")
    .option("--query <text>", "Search keyword or rule/feat topic (Chinese or English)")
    .option("--name <name>", "Spell, rule, or feat name (Chinese or English)")
    .option("--class-name <name>", "Class name when --action class (or parent class filter for search)")
    .option(
      "--subclass <name>",
      "Subclass name to include when --action class (repeatable)",
      collectRepeatable,
      []
    )
    .option("--source <book>", "5e.tools source book code (e.g. MM, XMM, MPMM, XPHB, PHB, XGE, TCE)")
    .option("--ruleset <year>", "Ruleset edition: 2014 | 2024 | both")
    .option("--max-level <n>", "Maximum class level 1..20 when --action class")
    .option("--limit <n>", "Maximum search results 1..30 when --action search")
    .option("--out <path>", "Write the complete result JSON to this path")
    .option("--json [json]", "JSON object args or @file path (or boolean flag for JSON output)")
    .option("--json-file <path>", "JSON object args file (quoting-safe alias for --json @path)")
    .action(async function (this: Command) {
      const opts = options(this);
      const input = await parseContent5eFetchInput(opts);
      const result = await executeContent5eFetch(input, deps);
      const data: Record<string, unknown> = { ...result };
      if (typeof opts.out === "string" && opts.out) {
        data.artifact = await writeArtifact(opts.out, result);
      }
      emitSuccess({
        data,
        meta: { action: "content-5e-fetch", mode: input.action, offline: true },
      });
    });

  const fetchHelp = COMMAND_SCHEMA_HELP["content-5e-fetch"];
  if (fetchHelp) {
    fetchCmd.addHelpText("after", `\n${fetchHelp.join("\n")}\n`);
  }

  const dslCmd = program
    .command("dsl-compile")
    .description(
      "Validate and compile Foundry v13 dnd5e 5.x + Midi-QOL Automation DSL definitions offline in one batch"
    )
    .option("--identifier <id>", "Single-item identifier shorthand")
    .option("--kind <kind>", "Single-item kind shorthand: spell | feat")
    .option("--name <name>", "Single-item display name shorthand")
    .option("--dsl <source>", "Single-item DSL source string shorthand")
    .option("--dsl-file <path>", "Single-item DSL source file path shorthand")
    .option("--ruleset <year>", "Single-item ruleset shorthand: 2014 | 2024")
    .option("--host-module-id <id>", "Single-item host moduleId shorthand")
    .option("--include-reference", "Include listDslPrimitivesReference() in output")
    .option("--out <path>", "Write the complete compilation report JSON to this path")
    .option("--json [json]", "JSON object args or @file path (or boolean flag for JSON output)")
    .option("--json-file <path>", "JSON object args file (quoting-safe alias for --json @path)")
    .action(async function (this: Command) {
      const opts = options(this);
      const input = await parseDslCompileInput(opts);
      const result = await executeDslCompileBatch(input, deps);
      const data: Record<string, unknown> = { ...result };
      if (typeof opts.out === "string" && opts.out) {
        data.artifact = await writeArtifact(opts.out, result);
      }
      emitSuccess({ data, meta: { action: "dsl-compile", offline: true } });
    });

  const dslHelp = COMMAND_SCHEMA_HELP["dsl-compile"];
  if (dslHelp) {
    dslCmd.addHelpText("after", `\n${dslHelp.join("\n")}\n`);
  }
}

export function createPackBuildModuleZipCliHandler(
  deps?: ContentPackDeps
): (command: Command) => Promise<void> {
  return async (command: Command) => {
    const opts = options(command);
    const input = await parsePackBuildInput(opts);
    const receipt = await executePackBuildModuleZip(input, deps);
    if (typeof opts.out === "string" && opts.out) {
      receipt.artifact = await writeArtifact(opts.out, receipt);
    }
    emitSuccess({
      data: receipt,
      meta: { action: "pack-build", targetMode: "module_zip", offline: true },
    });
  };
}

export const packBuildModuleZipCliHandler = createPackBuildModuleZipCliHandler();

/**
 * Standard Foundry (`/game`) handler for `pack-build --target-mode world_items`.
 */
export function createPackBuildFoundryHandler(
  deps?: ContentPackDeps
): FoundryCommandHandler {
  return async (command, ctx) => {
    const opts = options(command);
    requireYes(opts);
    rejectNoGmOnWrite(opts);
    const input = await parsePackBuildInput({ ...opts, targetMode: "world_items" });
    const prepared = await preparePackBuildArtifacts(input, deps);
    const script = (deps?.buildWorldItemsScript ?? buildWorldItemsUpsertScript)();
    const payload = {
      items: prepared.worldItems,
      ...(input.targetFolder !== undefined ? { targetFolder: input.targetFolder } : {}),
    };
    const timeoutMs = runtimeTimeout(opts, 60000);
    const runtime = new FoundryRuntimeClient(ctx.target);

    await withRuntimeConnection(runtime, async () => {
      let raw: unknown;
      try {
        raw = await runtime.callRuntime(
          script,
          [{ value: JSON.stringify(payload) }],
          timeoutMs
        );
      } catch (error) {
        normalizeFoundryRuntimeError(error);
      }
      const record = (raw && typeof raw === "object" ? raw : {}) as Record<string, any>;
      const receipt: Record<string, any> = {
        status: "completed",
        profile: "foundry",
        targetMode: "world_items",
        ruleset: prepared.ruleset,
        itemUuids: Array.isArray(record.itemUuids) ? record.itemUuids : [],
        createdUuids: Array.isArray(record.createdUuids) ? record.createdUuids : [],
        updatedUuids: Array.isArray(record.updatedUuids) ? record.updatedUuids : [],
        createdCount: record.createdCount ?? 0,
        updatedCount: record.updatedCount ?? 0,
        dslCompiledIdentifiers: prepared.dslCompiledIdentifiers,
        items: Array.isArray(record.items) ? record.items : [],
        ...(input.targetFolder !== undefined ? { targetFolder: input.targetFolder } : {}),
      };
      if (typeof opts.out === "string" && opts.out) {
        receipt.artifact = await writeArtifact(opts.out, receipt);
      }
      emitFoundry(receipt, "packBuild");
    });
  };
}

export const packBuildFoundryHandler: FoundryCommandHandler = createPackBuildFoundryHandler();

/**
 * mtcompat (`play.html`) handler for `pack-build --target-mode world_items`.
 */
export function createPackBuildMtHandler(deps?: ContentPackDeps): MtHandler {
  return async (command, ctx) => {
    if (ctx.page !== "play") {
      throw new CliError(
        "PAGE_UNEXPECTED",
        "pack-build --target-mode world_items requires an mtcompat play page (use --target-mode module_zip for lobby imports)",
        { expected: "play", page: ctx.page }
      );
    }
    const opts = options(command);
    requireYes(opts);
    rejectNoGmOnWrite(opts);
    const input = await parsePackBuildInput({ ...opts, targetMode: "world_items" });
    const prepared = await preparePackBuildArtifacts(input, deps);
    const scriptFn = (deps?.buildWorldItemsScript ?? buildWorldItemsUpsertScript)();
    const payload = {
      items: prepared.worldItems,
      ...(input.targetFolder !== undefined ? { targetFolder: input.targetFolder } : {}),
    };
    const code =
      `const __upsertWorldItems = (${scriptFn});\n` +
      `return await __upsertWorldItems(${JSON.stringify(JSON.stringify(payload))});`;
    const timeoutMs = runtimeTimeout(opts, 60000);

    const raw = await withAdopted(ctx, client =>
      client.call<Record<string, any>>(
        "pageEval",
        { code },
        { requireGM: true, timeoutMs, page: "play" }
      )
    );
    const unwrapped =
      raw && typeof raw === "object" && raw.value && typeof raw.value === "object"
        ? (raw.value as Record<string, any>)
        : ((raw && typeof raw === "object" ? raw : {}) as Record<string, any>);
    const receipt: Record<string, any> = {
      status: "completed",
      profile: "mtcompat",
      targetMode: "world_items",
      ruleset: prepared.ruleset,
      itemUuids: Array.isArray(unwrapped.itemUuids) ? unwrapped.itemUuids : [],
      createdUuids: Array.isArray(unwrapped.createdUuids) ? unwrapped.createdUuids : [],
      updatedUuids: Array.isArray(unwrapped.updatedUuids) ? unwrapped.updatedUuids : [],
      createdCount: unwrapped.createdCount ?? 0,
      updatedCount: unwrapped.updatedCount ?? 0,
      dslCompiledIdentifiers: prepared.dslCompiledIdentifiers,
      items: Array.isArray(unwrapped.items) ? unwrapped.items : [],
      ...(input.targetFolder !== undefined ? { targetFolder: input.targetFolder } : {}),
    };
    if (typeof opts.out === "string" && opts.out) {
      receipt.artifact = await writeArtifact(opts.out, receipt);
    }
    emitMt(receipt, ctx, "packBuild");
  };
}

export const packBuildHandler: MtHandler = createPackBuildMtHandler();

export function registerPackBuildCommand(
  program: Command,
  route: (command: Command, foundry: () => Promise<void>) => Promise<void>,
  handlers: Record<string, MtHandler>,
  foundryHandlers: Record<string, FoundryCommandHandler>,
  deps?: ContentPackDeps
): void {
  const zipHandler = deps ? createPackBuildModuleZipCliHandler(deps) : packBuildModuleZipCliHandler;
  const mtHandler = deps ? createPackBuildMtHandler(deps) : packBuildHandler;

  const cmd = program
    .command("pack-build")
    .description(
      "Fetch 5e.tools classes/spells, compile Automation DSL overrides, and build a Foundry v13 LevelDB Module .zip (module_zip) or create/update live world Items (world_items)"
    )
    .option("--target-mode <mode>", "Output target: module_zip (default, offline) | world_items (live CDP)")
    .option("--module-id <id>", "Module ID matching /^[a-z0-9][a-z0-9_-]*$/ (required for module_zip)")
    .option("--title <title>", "Human-readable module title (required for module_zip)")
    .option("--ruleset <year>", "Ruleset edition: 2014 | 2024")
    .option("--output-file <filename>", "Relative output .zip filename inside working directory (default <moduleId>.zip)")
    .option("--out-dir <dir>", "Working directory for module_zip output (defaults to process.cwd())")
    .option("--target-folder <folder>", "Target world Item folder name when --target-mode world_items")
    .option("--timeout <ms>", "Runtime call timeout in milliseconds (world_items)", "60000")
    .option("--json [json]", "JSON object args or @file path")
    .option("--json-file <path>", "JSON object args file (quoting-safe alias for --json @path)")
    .option("--yes", "Confirm the live world write when --target-mode world_items")
    .option("--no-gm", "Not allowed on world_items writes")
    .option("--out <path>", "Write the complete build receipt JSON to this path")
    .action(async function (this: Command) {
      const opts = options(this);
      const targetMode = await peekPackBuildTargetMode(opts);
      if (targetMode === "module_zip") {
        await zipHandler(this);
        return;
      }
      await route(this, async () => {
        const foundryHandler = deps
          ? createPackBuildFoundryHandler(deps)
          : foundryHandlers["pack-build"];
        if (foundryHandler) {
          const endpoint = cdpEndpointForCommand(this);
          const target = asPageTarget(await findFoundryTarget(endpoint));
          await foundryHandler(this, { target, endpoint });
          return;
        }
        throw new CliError("CAPABILITY_UNAVAILABLE", "pack-build world_items handler unavailable");
      });
    });

  const helpLines = COMMAND_SCHEMA_HELP["pack-build"];
  if (helpLines) {
    cmd.addHelpText("after", `\n${helpLines.join("\n")}\n`);
  }
  handlers["pack-build"] = mtHandler;
}
