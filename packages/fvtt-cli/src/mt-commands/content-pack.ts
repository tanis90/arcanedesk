import { readFile } from "node:fs/promises";
import path from "node:path";
import type { Command } from "commander";
import {
  buildFoundryModuleZip as defaultBuildFoundryModuleZip,
  buildWorldItemsUpsertScript,
  deterministicFoundryId,
  fetch5eClassBundle as defaultFetch5eClassBundle,
  fetch5eFeat as defaultFetch5eFeat,
  fetch5eRule as defaultFetch5eRule,
  fetch5eSpell as defaultFetch5eSpell,
  MODULE_SLUG_RE,
  preparePackBuildArtifacts as preparePackBuildArtifactsCore,
  projectClassBlueprint,
  projectSpellBlueprint,
  resolveFencedOutputZipPath,
  runDslBatchCompile,
  search5eContent as defaultSearch5eContent,
  slugIdentifier,
  truncatePlainText,
  verifyBuiltModuleZip,
  type PackOrchestratorDeps,
} from "@arcanedesk/content-5etools";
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

export {
  buildWorldItemsUpsertScript,
  deterministicFoundryId,
  projectClassBlueprint,
  projectSpellBlueprint,
  slugIdentifier,
  truncatePlainText,
};

const AUTOMATION_COMPILER_PACKAGE = "@arcanedesk/automation-compiler";

let cachedCompilerPromise: Promise<Record<string, any>> | null = null;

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

async function resolveCompilerFn<K extends "compileAutomationDsl" | "listDslPrimitivesReference">(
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
  if (typeof mod?.[key] !== "function") {
    throw new CliError(
      "CAPABILITY_UNAVAILABLE",
      `${AUTOMATION_COMPILER_PACKAGE} does not export ${key}`
    );
  }
  return mod[key] as (...args: any[]) => any;
}

function withOrchestratorDeps(deps?: ContentPackDeps): PackOrchestratorDeps {
  return {
    ...deps,
    compileAutomationDsl:
      deps?.compileAutomationDsl ??
      (async args => (await resolveCompilerFn(deps, "compileAutomationDsl"))(args)),
    listDslPrimitivesReference:
      deps?.listDslPrimitivesReference ??
      (async () => (await resolveCompilerFn(deps, "listDslPrimitivesReference"))()),
  };
}

function toCliError(error: unknown, fallbackCode = "PACK_BUILD_FAILED"): CliError {
  if (error instanceof CliError) return error;
  const code =
    typeof (error as any)?.code === "string" && (error as any).code
      ? String((error as any).code)
      : fallbackCode;
  const rawMsg = error instanceof Error ? error.message : String(error);
  const message = rawMsg.startsWith(`${code}: `) ? rawMsg.slice(code.length + 2) : rawMsg;
  const details =
    (error as any)?.details && typeof (error as any).details === "object"
      ? ((error as any).details as Record<string, unknown>)
      : undefined;
  return new CliError(code, message, details);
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
    const search5eContent = deps?.search5eContent ?? defaultSearch5eContent;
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
    const fetch5eSpell = deps?.fetch5eSpell ?? defaultFetch5eSpell;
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
    const fetchFn =
      input.action === "rule"
        ? (deps?.fetch5eRule ?? defaultFetch5eRule)
        : (deps?.fetch5eFeat ?? defaultFetch5eFeat);
    return await fetchFn({
      name: input.name,
      query: input.name,
      ...(input.source !== undefined ? { source: input.source } : {}),
      ...(input.ruleset !== undefined ? { ruleset: input.ruleset } : {}),
    });
  }
  const fetch5eClassBundle = deps?.fetch5eClassBundle ?? defaultFetch5eClassBundle;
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
  try {
    return await runDslBatchCompile(input, withOrchestratorDeps(deps));
  } catch (error) {
    throw toCliError(error, "CAPABILITY_UNAVAILABLE");
  }
}

// ---- 3. pack-build ----

export async function resolveSafeOutputZipPath(
  outDir: string,
  moduleId: string,
  outputFileName?: string
): Promise<{ zipPath: string; sourcePath: string }> {
  try {
    return await resolveFencedOutputZipPath(outDir, moduleId, outputFileName, "working directory");
  } catch (error) {
    throw toCliError(error, "INPUT_INVALID");
  }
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
    if (!moduleId || !MODULE_SLUG_RE.test(moduleId)) {
      throw new CliError(
        "INPUT_INVALID",
        "pack-build (module_zip) requires --module-id matching /^[a-z0-9][a-z0-9_-]*$/"
      );
    }
    if (!title) {
      throw new CliError("INPUT_INVALID", "pack-build (module_zip) requires --title <title>");
    }
  } else if (moduleId !== undefined && !MODULE_SLUG_RE.test(moduleId)) {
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
  let outcome;
  try {
    outcome = await preparePackBuildArtifactsCore(input, withOrchestratorDeps(deps));
  } catch (error) {
    throw toCliError(error, "PACK_BUILD_FAILED");
  }
  if (!outcome.ok) {
    throw new CliError(outcome.rejection.code, outcome.rejection.message, {
      failedCount: outcome.rejection.failedCount,
      failures: outcome.rejection.failures,
    });
  }
  return {
    moduleId: outcome.moduleId,
    title: outcome.title,
    ruleset: outcome.ruleset,
    nonEmptyPacks: outcome.nonEmptyPacks,
    packsForBuilder: outcome.packsForBuilder,
    dslCompiledIdentifiers: outcome.dslCompiledIdentifiers,
    worldItems: outcome.worldItems,
  };
}

export async function executePackBuildModuleZip(
  input: PackBuildInput,
  deps?: ContentPackDeps
): Promise<Record<string, any>> {
  const outDir = path.resolve(input.outDir ?? process.cwd());
  const moduleId = input.moduleId!;
  const outputTarget = await resolveSafeOutputZipPath(outDir, moduleId, input.outputFileName);
  const prepared = await preparePackBuildArtifacts(input, deps);
  const buildFoundryModuleZip = deps?.buildFoundryModuleZip ?? defaultBuildFoundryModuleZip;
  const zipRes = await buildFoundryModuleZip({
    moduleId: prepared.moduleId,
    title: prepared.title,
    version: "1.0.0",
    description: prepared.title,
    packs: prepared.packsForBuilder as any,
    outputZipPath: outputTarget.zipPath,
  });

  const { byteLength, packCounts, packIdsForCampaign, verification } = await verifyBuiltModuleZip({
    moduleId: prepared.moduleId,
    nonEmptyPacks: prepared.nonEmptyPacks,
    zipPath: outputTarget.zipPath,
    zipResult: zipRes,
  });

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
    packIdsForCampaign,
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
