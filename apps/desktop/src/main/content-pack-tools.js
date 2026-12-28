// content-pack-tools.js — 5etools 怪物/职业/法术拉取、自动化 DSL 离线批量编译、以及 Foundry v13 合集包 / 世界物品构建工具。
//
// 三个 prep 模式工具（foundry 与 mtcompat 双档位激活）：
// - content_5e_fetch: 只读（search [monster/class/subclass/spell/rule/feat] / rule / feat / spell / class），返回高信噪比检索或蓝图，无需页面就绪。
// - dsl_compile: 只读离线批量编译器，返回 1-turn 自纠错 diagnostics 或精简通过摘要。
// - pack_build: sequential 构建工具，支持 module_zip（在 prep 目录生成 LevelDB Module .zip，
//   可直接交给 map_lobby_import_start({ sourcePath, expectedKind: "collection" })）与 world_items
//   （经 GM 就绪校验后在当前活跃的 Foundry /game 或 mtcompat play.html 创建/更新自动化物品）。
import path from "node:path";
import { Type } from "typebox";
import { Value } from "typebox/value";
import { defineTool as definePiTool } from "@earendil-works/pi-coding-agent";
import {
  buildFoundryModuleZip as defaultBuildFoundryModuleZip,
  buildStandaloneContentItem,
  buildWorldItemsUpsertScript,
  compile5eClassBundleToPackDocs as defaultCompile5eClassBundleToPackDocs,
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
  runDslBatchCompile as runDslBatchCompileCore,
  search5eContent as defaultSearch5eContent,
  slugIdentifier,
  truncatePlainText,
  verifyBuiltModuleZip,
} from "@arcanedesk/content-5etools";
import { evaluateNavigationSafe, readFoundryPageState } from "./foundry-web.js";
import { jsonSafe } from "./json-safe.js";

export {
  buildStandaloneContentItem,
  buildWorldItemsUpsertScript,
  deterministicFoundryId,
  projectClassBlueprint,
  projectSpellBlueprint,
  slugIdentifier,
  truncatePlainText,
};

const AUTOMATION_COMPILER_PACKAGE = /** @type {string} */ ("@arcanedesk/automation-compiler");
const MONSTER_5ETOOLS_PACKAGE = /** @type {string} */ ("@arcanedesk/monster-5etools");

const PAGE_INSPECT_TIMEOUT_MS = 3_000;
const PAGE_IMPORT_TIMEOUT_MS = 60_000;

/** @type {Promise<any> | null} */
let cachedCompilerModulePromise = null;
/** @type {Promise<any> | null} */
let cachedMonsterModulePromise = null;

/** @template {import("typebox").TProperties} P @param {P} properties */
const exact = (properties) => Type.Object(properties, { additionalProperties: false });

const rulesetSchema = Type.Union([Type.Literal("2014"), Type.Literal("2024")], {
  description: "D&D 5e ruleset edition ('2014' or '2024').",
});

const rulesetFilterSchema = Type.Union([Type.Literal("2014"), Type.Literal("2024"), Type.Literal("both")], {
  description: "D&D 5e ruleset filter ('2014', '2024', or 'both' to compare 2014 PHB/DMG/XGE and 2024 XPHB/XDMG side-by-side).",
});

const textResult = (data) => {
  const safe = jsonSafe(data);
  return { content: [{ type: /** @type {const} */ ("text"), text: JSON.stringify(safe) }], details: safe };
};

// Keep root schema type=object without top-level anyOf for strict model providers,
// while validating exact union branches before dispatch.
function defineTool(definition) {
  const contract = definition.parameters;
  if (!Array.isArray(contract.anyOf)) return definePiTool(definition);
  const branches = /** @type {any[]} */ (contract.anyOf);
  const properties = /** @type {Record<string, any>} */ ({});
  const required = /** @type {any} */ (Type.Required);
  for (const key of new Set(branches.flatMap((branch) => Object.keys(branch.properties)))) {
    const variants = [
      ...new Map(
        branches
          .filter((branch) => key in branch.properties)
          .map((branch) => {
            const schema = required(exact({ value: branch.properties[key] })).properties.value;
            return [JSON.stringify(schema), schema];
          }),
      ).values(),
    ];
    const schema = variants.length === 1 ? variants[0] : Type.Union(variants);
    properties[key] = branches.every((branch) => branch.required?.includes(key)) ? schema : Type.Optional(schema);
  }
  return definePiTool({
    ...definition,
    parameters: exact(properties),
    execute: async (id, params, signal, update, context) => {
      if (!Value.Check(contract, params)) {
        return textResult({
          status: "rejected",
          code: "INPUT_INVALID",
          message: "Arguments do not match a supported parameter combination; no action was dispatched.",
        });
      }
      return definition.execute(id, params, signal, update, context);
    },
  });
}

// ---- Schemas ----

const sourceBookSchema = Type.String({
  minLength: 1,
  maxLength: 64,
  description: "Optional 5etools source book code (e.g. 'MM', 'XMM', 'XPHB', 'PHB', 'XGE', 'TCE').",
});

const fetchParamsContract = Type.Union([
  exact({
    action: Type.Literal("search"),
    kind: Type.Union(
      [
        Type.Literal("monster"),
        Type.Literal("class"),
        Type.Literal("subclass"),
        Type.Literal("spell"),
        Type.Literal("rule"),
        Type.Literal("feat"),
      ],
      {
        description: "5etools content category to search ('monster', 'class', 'subclass', 'spell', 'rule', or 'feat').",
      },
    ),
    query: Type.Optional(
      Type.String({
        minLength: 1,
        maxLength: 200,
        description: "Chinese or English keyword filter (required when kind='monster').",
      }),
    ),
    source: Type.Optional(sourceBookSchema),
    className: Type.Optional(Type.String({ minLength: 1, maxLength: 120, description: "Optional parent class filter (for subclass or class spell search)." })),
    ruleset: Type.Optional(rulesetFilterSchema),
    limit: Type.Optional(Type.Integer({ minimum: 1, maximum: 30, description: "Maximum results to return (1..30)." })),
  }),
  exact({
    action: Type.Literal("spell"),
    name: Type.String({ minLength: 1, maxLength: 200, description: "Chinese or English spell name (e.g. '火球术', 'Fireball')." }),
    source: Type.Optional(sourceBookSchema),
    ruleset: Type.Optional(rulesetSchema),
  }),
  exact({
    action: Type.Literal("class"),
    className: Type.String({ minLength: 1, maxLength: 120, description: "Chinese or English class name (e.g. '战士', 'Fighter')." }),
    subclassNames: Type.Optional(Type.Array(Type.String({ minLength: 1, maxLength: 120 }), {
      description: "Optional subclass names to include in the blueprint (e.g. ['Battle Master'] or ['战斗大师']).",
    })),
    ruleset: Type.Optional(rulesetSchema),
    maxLevel: Type.Optional(Type.Integer({ minimum: 1, maximum: 20, description: "Maximum class level to include (1..20, defaults to 20)." })),
  }),
  exact({
    action: Type.Literal("rule"),
    name: Type.Optional(Type.String({ minLength: 1, maxLength: 200, description: "Chinese or English rule/condition/action/weapon-mastery/hazard topic (e.g. '力竭', 'Exhaustion', '突袭', '躲藏', '擒抱', '迅捷', '专注', '浴血', '水下战斗', '窒息', '掩护', '坠落')." })),
    query: Type.Optional(Type.String({ minLength: 1, maxLength: 200, description: "Alias for name when looking up a rule topic." })),
    source: Type.Optional(sourceBookSchema),
    ruleset: Type.Optional(rulesetFilterSchema),
  }),
  exact({
    action: Type.Literal("feat"),
    name: Type.Optional(Type.String({ minLength: 1, maxLength: 200, description: "Chinese or English feat name (e.g. '警觉', 'Alert', '巨武器大师', 'Great Weapon Master', '幸运', 'Lucky')." })),
    query: Type.Optional(Type.String({ minLength: 1, maxLength: 200, description: "Alias for name when looking up a feat." })),
    source: Type.Optional(sourceBookSchema),
    ruleset: Type.Optional(rulesetFilterSchema),
  }),
]);

const dslCompileItemSchema = exact({
  identifier: Type.String({
    minLength: 1,
    maxLength: 128,
    description: "Feature or spell identifier (e.g. 'second-wind', 'fireball').",
  }),
  kind: Type.Union([Type.Literal("spell"), Type.Literal("feat")], {
    description: "Target Foundry dnd5e Item type ('spell' or 'feat').",
  }),
  dslSource: Type.String({
    minLength: 1,
    maxLength: 64_000,
    description: "Automation DSL source string (YAML/JSON) to validate and compile.",
  }),
  name: Type.Optional(Type.String({ minLength: 1, maxLength: 200, description: "Optional human-readable display name." })),
  ruleset: Type.Optional(rulesetSchema),
  hostModuleId: Type.Optional(Type.String({ minLength: 1, maxLength: 64, description: "Optional target moduleId for origin UUID generation." })),
});

const dslCompileParamsSchema = exact({
  items: Type.Array(dslCompileItemSchema, {
    minItems: 1,
    description: "Batch of spell/feat DSL definitions to validate and compile in a single call.",
  }),
  includeReference: Type.Optional(Type.Boolean({
    description: "Set true to include listDslPrimitivesReference() alongside compilation results.",
  })),
});

const packClassRequestSchema = exact({
  className: Type.String({ minLength: 1, maxLength: 120, description: "Chinese or English 5etools class name." }),
  subclassNames: Type.Optional(Type.Array(Type.String({ minLength: 1, maxLength: 120 }))),
  maxLevel: Type.Optional(Type.Integer({ minimum: 1, maximum: 20 })),
  includeSpells: Type.Optional(Type.Boolean()),
});

const packSpellRequestSchema = exact({
  name: Type.String({ minLength: 1, maxLength: 200, description: "Chinese or English 5etools spell name." }),
  source: Type.Optional(Type.String({ minLength: 1, maxLength: 64 })),
  spellClasses: Type.Optional(Type.Array(Type.String({ minLength: 1, maxLength: 64 }))),
});

const packDslOverrideSchema = exact({
  identifier: Type.String({
    minLength: 1,
    maxLength: 128,
    description: "Exact feature or spell identifier from content_5e_fetch, or a custom identifier when standalone { kind, name } are provided.",
  }),
  dslSource: Type.String({
    minLength: 1,
    maxLength: 64_000,
    description: "Automation DSL source string for this feature or spell.",
  }),
  kind: Type.Optional(Type.Union([Type.Literal("spell"), Type.Literal("feat")], {
    description: "Standalone item kind ('spell' or 'feat') when identifier is not fetched from 5etools classes/spells.",
  })),
  name: Type.Optional(Type.String({
    minLength: 1,
    maxLength: 200,
    description: "Standalone display name when identifier is not fetched from 5etools classes/spells.",
  })),
  description: Type.Optional(Type.String({
    maxLength: 32_000,
    description: "Optional HTML/plain description for standalone items.",
  })),
  img: Type.Optional(Type.String({ minLength: 1, maxLength: 512 })),
  spellClasses: Type.Optional(Type.Array(Type.String({ minLength: 1, maxLength: 64 }))),
});

const packBuildParamsSchema = exact({
  targetMode: Type.Optional(Type.Union([Type.Literal("module_zip"), Type.Literal("world_items")], {
    description: "Output target: 'module_zip' (default, writes a Foundry v13 LevelDB Module .zip in the prep directory) or 'world_items' (creates/updates Spell/Feat Items directly in the open Foundry /game or mtcompat play.html world).",
  })),
  moduleId: Type.Optional(Type.String({
    minLength: 1,
    maxLength: 64,
    description: "Module ID matching /^[a-z0-9][a-z0-9_-]*$/ (required for module_zip, e.g. 'arcane-fighter-2024').",
  })),
  title: Type.Optional(Type.String({
    minLength: 1,
    maxLength: 200,
    description: "Human-readable module title (required for module_zip, e.g. '战士（战斗大师）1-20级自动化合集').",
  })),
  ruleset: Type.Optional(rulesetSchema),
  outputFileName: Type.Optional(Type.String({
    minLength: 1,
    maxLength: 256,
    description: "Output .zip path relative to the prep directory (default '${moduleId}.zip'; '..' traversal is rejected).",
  })),
  targetFolder: Type.Optional(Type.String({
    minLength: 1,
    maxLength: 200,
    description: "Optional world Item folder name when targetMode='world_items'.",
  })),
  classes: Type.Optional(Type.Array(packClassRequestSchema)),
  spells: Type.Optional(Type.Array(packSpellRequestSchema)),
  dslOverrides: Type.Optional(Type.Array(packDslOverrideSchema)),
});

// ---- Package & Adapter Helpers ----

async function resolveCompilerExport(deps, key) {
  if (typeof deps?.[key] === "function") return deps[key];
  if (!cachedCompilerModulePromise) {
    cachedCompilerModulePromise = import(AUTOMATION_COMPILER_PACKAGE).catch((error) => {
      cachedCompilerModulePromise = null;
      throw error;
    });
  }
  const mod = await cachedCompilerModulePromise;
  if (typeof mod?.[key] !== "function") {
    throw new Error(`CAPABILITY_UNAVAILABLE: ${AUTOMATION_COMPILER_PACKAGE} does not export ${key}`);
  }
  return mod[key];
}

async function resolveMonsterExport(deps, key) {
  if (typeof deps?.[key] === "function") return deps[key];
  if (!cachedMonsterModulePromise) {
    cachedMonsterModulePromise = import(MONSTER_5ETOOLS_PACKAGE).catch((error) => {
      cachedMonsterModulePromise = null;
      throw error;
    });
  }
  const mod = await cachedMonsterModulePromise;
  if (typeof mod?.[key] !== "function") {
    throw new Error(`CAPABILITY_UNAVAILABLE: ${MONSTER_5ETOOLS_PACKAGE} does not export ${key}`);
  }
  return mod[key];
}

function withOrchestratorDeps(deps = {}) {
  return {
    ...deps,
    compileAutomationDsl:
      deps.compileAutomationDsl ??
      (async (args) => (await resolveCompilerExport(deps, "compileAutomationDsl"))(args)),
    listDslPrimitivesReference:
      deps.listDslPrimitivesReference ??
      (async () => (await resolveCompilerExport(deps, "listDslPrimitivesReference"))()),
  };
}

function errorCodeOf(error, fallback) {
  if (typeof error?.code === "string" && error.code) return error.code;
  const message = String(error?.message ?? error ?? "");
  const matched = /^([A-Z][A-Z0-9_]+):/.exec(message);
  return matched ? matched[1] : fallback;
}

function nonEmptyTrimmed(value) {
  return typeof value === "string" ? value.trim() : "";
}

export async function runDslBatchCompile(params, deps = {}) {
  return runDslBatchCompileCore(params, withOrchestratorDeps(deps));
}

export function resolvePrepDirectory(host) {
  for (const getter of [
    () => (typeof host?.prepCwd === "function" ? host.prepCwd() : null),
    () => (typeof host?.cwd === "function" ? host.cwd() : null),
    () => (typeof host?.profile?.getCwd === "function" ? host.profile.getCwd() : null),
    () => (typeof host?.lobbyFileRoots === "function" ? host.lobbyFileRoots()?.[0] : null),
  ]) {
    try {
      const candidate = getter();
      if (typeof candidate === "string" && candidate.trim() !== "") {
        return path.resolve(candidate.trim());
      }
    } catch {
      // fall through to next candidate
    }
  }
  return path.resolve(process.cwd());
}

/**
 * Validates and resolves `outputFileName` strictly inside `prepDir`, disallowing
 * absolute paths, drive prefixes, and `..` traversal, and returns `{ zipPath, sourcePath }`
 * where `sourcePath` is the forward-slash relative path inside `prepDir` ready for
 * `map_lobby_import_start({ sourcePath, expectedKind: "collection" })`.
 */
export async function resolveSafeOutputZipPath(prepDir, moduleId, outputFileName) {
  return resolveFencedOutputZipPath(prepDir, moduleId, outputFileName, "prep directory");
}

export async function preparePackBuildArtifacts(params, deps = {}, options = {}) {
  return preparePackBuildArtifactsCore(params, withOrchestratorDeps(deps), options);
}

function buildPageExpression(scriptSource, payload) {
  const cleaned = String(scriptSource ?? "").trim().replace(/;+$/, "");
  const payloadJsonLiteral = JSON.stringify(JSON.stringify(payload));
  return `(${cleaned})(${payloadJsonLiteral})`;
}

async function runWithBrowserLease(host, signal, operation) {
  const binding = typeof host?.currentBrowserBinding === "function" ? host.currentBrowserBinding() : null;
  if (typeof host?.withBrowserLease === "function") {
    return host.withBrowserLease("tool", signal, () => operation(binding), { binding });
  }
  return operation(binding);
}

/**
 * Definitions are mode-independent; activation belongs to `foundry-tool-policy.js`.
 * @param {any} host
 * @param {{
 *   searchMonsters?: (params: any) => Promise<any> | any,
 *   search5eContent?: (params: any, options?: any) => Promise<any> | any,
 *   fetch5eSpell?: (params: any, options?: any) => Promise<any>,
 *   fetch5eClassBundle?: (params: any, options?: any) => Promise<any>,
 *   fetch5eRule?: (params: any, options?: any) => Promise<any>,
 *   fetch5eFeat?: (params: any, options?: any) => Promise<any>,
 *   compile5eSpellToItem?: (spell: any, options: any) => Promise<any> | any,
 *   compile5eClassBundleToPackDocs?: (bundle: any, options: any) => Promise<any> | any,
 *   buildFoundryModuleZip?: (options: any) => Promise<any>,
 *   compileAutomationDsl?: (params: any) => Promise<any> | any,
 *   listDslPrimitivesReference?: () => Promise<any> | any,
 *   buildWorldItemsScript?: () => string,
 *   evaluate?: typeof evaluateNavigationSafe,
 *   inspectPage?: typeof readFoundryPageState,
 * }} [deps]
 */
export function createContentPackTools(host, deps = {}) {
  const evaluate = deps.evaluate ?? evaluateNavigationSafe;
  const inspectPage = deps.inspectPage ?? readFoundryPageState;
  const getWorldItemsScript = deps.buildWorldItemsScript ?? buildWorldItemsUpsertScript;

  const fiveEToolsFetch = defineTool({
    name: "content_5e_fetch",
    label: "Fetch 5etools Content, Rules & Blueprints",
    description:
      "Read-only 5etools D&D 5e (2014/2024, Chinese + English) lookup requiring no open VTT page. " +
      "Five modes via `action`: " +
      "(1) 'search': { action:'search', kind:'monster'|'class'|'subclass'|'spell'|'rule'|'feat', query?, source?, className?, ruleset?:'2014'|'2024'|'both', limit?:1..30 } -> instant offline bilingual catalog search; " +
      "(2) 'rule': { action:'rule', name|query, source?, ruleset?:'2014'|'2024'|'both' } -> authoritative rules text & tables for conditions, combat actions, 2024 Rules Glossary, weapon masteries/properties, hazards, and PHB/XPHB core sections (underwater combat, cover, falling, suffocation, spellcasting slot limits, heavy armor, grappling, surprise, exhaustion, concentration, etc.; pass ruleset:'both' to compare 2014 vs 2024 side-by-side); " +
      "(3) 'feat': { action:'feat', name|query, source?, ruleset?:'2014'|'2024'|'both' } -> authoritative feat prerequisites, ability increases, and rules text (pass ruleset:'both' to compare 2014 PHB vs 2024 XPHB side-by-side); " +
      "(4) 'spell': { action:'spell', name, source?, ruleset? } -> full spell blueprint for dsl_compile / pack_build; " +
      "(5) 'class': { action:'class', className, subclassNames?, ruleset?, maxLevel?:1..20 } -> Lv 1-20 class + subclass blueprint for dsl_compile / pack_build.",
    parameters: fetchParamsContract,
    execute: async (_toolCallId, params, signal) => {
      try {
        if (params.action === "search") {
          const query = nonEmptyTrimmed(params.query);
          const source = nonEmptyTrimmed(params.source);
          if (params.kind === "monster") {
            if (!query) {
              return textResult({
                status: "rejected",
                code: "INPUT_INVALID",
                message: "query is required and must not be blank when kind is 'monster'.",
              });
            }
            const searchMonsters = await resolveMonsterExport(deps, "searchMonsters");
            const result = await searchMonsters({
              query: query || "",
              ...(source ? { source } : {}),
              ...(params.limit !== undefined ? { limit: params.limit } : {}),
            });
            return textResult(result);
          }

          const search5eContent = deps.search5eContent ?? defaultSearch5eContent;
          const className = nonEmptyTrimmed(params.className);
          const result = await search5eContent(
            {
              kind: params.kind,
              ...(query ? { query } : {}),
              ...(source ? { source } : {}),
              ...(className ? { className } : {}),
              ...(params.ruleset ? { ruleset: params.ruleset } : {}),
              ...(params.limit !== undefined ? { limit: params.limit } : {}),
            },
            signal ? { signal } : undefined,
          );
          return textResult(result);
        }

        if (params.action === "spell") {
          const name = nonEmptyTrimmed(params.name);
          if (!name) {
            return textResult({ status: "rejected", code: "INPUT_INVALID", message: "name must not be blank." });
          }
          const fetch5eSpell = deps.fetch5eSpell ?? defaultFetch5eSpell;
          const source = nonEmptyTrimmed(params.source);
          const raw = await fetch5eSpell(
            {
              name,
              ...(source ? { source } : {}),
              ...(params.ruleset ? { ruleset: params.ruleset } : {}),
            },
            signal ? { signal } : undefined,
          );
          return textResult(projectSpellBlueprint(raw, { name, source: source || null, ruleset: params.ruleset ?? null }));
        }

        if (params.action === "class") {
          const className = nonEmptyTrimmed(params.className);
          if (!className) {
            return textResult({ status: "rejected", code: "INPUT_INVALID", message: "className must not be blank." });
          }
          const fetch5eClassBundle = deps.fetch5eClassBundle ?? defaultFetch5eClassBundle;
          const subclassNames = Array.isArray(params.subclassNames)
            ? params.subclassNames.map((s) => nonEmptyTrimmed(s)).filter(Boolean)
            : [];
          const maxLevel = params.maxLevel ?? 20;
          const bundle = await fetch5eClassBundle(
            {
              className,
              ...(subclassNames.length > 0 ? { subclassNames } : {}),
              ...(params.ruleset ? { ruleset: params.ruleset } : {}),
              maxLevel,
              includeSpells: false,
            },
            signal ? { signal } : undefined,
          );
          const blueprint = projectClassBlueprint(bundle, { className, ruleset: params.ruleset ?? "2024", maxLevel });
          /** @type {Array<{ id: string, title: string, type: string, usage: string }>} */
          let scaleValues = [];
          try {
            const compile5eClassBundleToPackDocs =
              deps.compile5eClassBundleToPackDocs ?? defaultCompile5eClassBundleToPackDocs;
            const previewDocs = await compile5eClassBundleToPackDocs(bundle, { moduleId: "preview" });
            const classDoc = previewDocs?.packs?.classes?.[0];
            scaleValues = (classDoc?.system?.advancement ?? [])
              .filter((adv) => adv?.type === "ScaleValue" && adv?.configuration?.identifier)
              .map((adv) => ({
                id: String(adv.configuration.identifier),
                title: String(adv.title ?? adv.configuration.identifier),
                type: String(adv.configuration.type ?? "number"),
                usage: `scaleValue("${blueprint.identifier}", "${adv.configuration.identifier}")`,
              }));
          } catch {
            // Optional preview enrichment only; never fail fetch if preview throws in unit mocks.
          }
          return textResult(scaleValues.length > 0 ? { ...blueprint, scaleValues } : blueprint);
        }

        if (params.action === "rule" || params.action === "feat") {
          const topic = nonEmptyTrimmed(params.name) || nonEmptyTrimmed(params.query);
          if (!topic) {
            return textResult({
              status: "rejected",
              code: "INPUT_INVALID",
              message: `name or query is required when action is '${params.action}'.`,
            });
          }
          const source = nonEmptyTrimmed(params.source);
          const fetchFn =
            params.action === "rule"
              ? (deps.fetch5eRule ?? defaultFetch5eRule)
              : (deps.fetch5eFeat ?? defaultFetch5eFeat);
          const result = await fetchFn(
            {
              name: topic,
              query: topic,
              ...(source ? { source } : {}),
              ...(params.ruleset ? { ruleset: params.ruleset } : {}),
            },
            signal ? { signal } : undefined,
          );
          return textResult(result);
        }

        return textResult({ status: "rejected", code: "INPUT_INVALID", message: `Unsupported action: ${String(params.action)}` });
      } catch (error) {
        return textResult({
          status: "rejected",
          code: errorCodeOf(error, "CONTENT_5E_FETCH_FAILED"),
          message: String(error?.message ?? error),
        });
      }
    },
  });

  const dslCompile = defineTool({
    name: "dsl_compile",
    label: "Compile & Validate Automation DSL Batch",
    description:
      "Read-only offline batch compiler and validator for Foundry v13 dnd5e 5.x + Midi-QOL Automation DSL. " +
      "Validate one or more spell/feat DSL definitions in ONE tool call (`items: [{ identifier, kind:'spell'|'feat', dslSource, name?, ruleset?, hostModuleId? }]`). " +
      "Returns `{ ok, passedCount, failedCount, results }` with actionable 1-turn self-correction `diagnostics` (`didYouMean`, `allowedValues`, `fixHint`) for failed items, " +
      "and compact `{ ok:true, identifier, kind, summary, activityNames, effectNames }` for passed items. " +
      "Pass `includeReference: true` when you need the full DSL primitives reference.",
    parameters: dslCompileParamsSchema,
    execute: async (_toolCallId, params) => {
      if (!Value.Check(dslCompileParamsSchema, params)) {
        return textResult({
          status: "rejected",
          code: "INPUT_INVALID",
          message: "Invalid dsl_compile arguments; supply a non-empty items array (entries with identifier, kind, and dslSource).",
        });
      }
      for (const entry of params.items) {
        if (!nonEmptyTrimmed(entry.identifier) || !nonEmptyTrimmed(entry.dslSource)) {
          return textResult({
            status: "rejected",
            code: "INPUT_INVALID",
            message: "Every item in dsl_compile must have non-empty identifier and dslSource.",
          });
        }
      }
      try {
        const result = await runDslBatchCompile(params, deps);
        return textResult(result);
      } catch (error) {
        return textResult({
          status: "rejected",
          code: errorCodeOf(error, "DSL_COMPILER_UNAVAILABLE"),
          message: String(error?.message ?? error),
        });
      }
    },
  });

  const packBuild = defineTool({
    name: "pack_build",
    label: "Build Automation Pack or World Items",
    description:
      "Fetch 5etools classes/subclasses/spells, apply compiled Automation DSL overrides (`dslOverrides`), and output either: " +
      "(1) `targetMode: 'module_zip'` (default): builds a Foundry v13 LevelDB Module `.zip` inside the prep directory and returns `sourcePath` ready for `map_lobby_import_start({ sourcePath, expectedKind: 'collection' })` plus `packIdsForCampaign` (`user-<moduleId>.<pack>`); " +
      "(2) `targetMode: 'world_items'`: directly creates/updates the compiled automated Spell/Feat Items in the open Foundry `/game` or `mtcompat` `play.html` world (requires ready GM page), returning `itemUuids`. " +
      "Fails closed with `DSL_COMPILATION_FAILED` and full diagnostics before writing any ZIP or world Item if any `dslOverrides` entry fails compilation or has an unknown `identifier`.",
    parameters: packBuildParamsSchema,
    executionMode: "sequential",
    execute: async (_toolCallId, params, signal) => {
      if (!Value.Check(packBuildParamsSchema, params)) {
        return textResult({
          status: "rejected",
          code: "INPUT_INVALID",
          message: "Invalid pack_build parameters; check field types, limits, and allowed keys.",
        });
      }
      if (signal?.aborted) {
        return textResult({ status: "rejected", code: "ABORTED", message: "Cancelled before pack build." });
      }

      const targetMode = params.targetMode ?? "module_zip";

      if (targetMode === "module_zip") {
        const moduleId = nonEmptyTrimmed(params.moduleId);
        const title = nonEmptyTrimmed(params.title);
        if (!moduleId || !MODULE_SLUG_RE.test(moduleId)) {
          return textResult({
            status: "rejected",
            code: "INPUT_INVALID",
            message: "moduleId is required for module_zip and must match /^[a-z0-9][a-z0-9_-]*$/ (e.g. 'arcane-fighter-2024').",
          });
        }
        if (!title) {
          return textResult({
            status: "rejected",
            code: "INPUT_INVALID",
            message: "title is required for module_zip.",
          });
        }

        const prepDir = resolvePrepDirectory(host);
        let outputTarget;
        try {
          outputTarget = await resolveSafeOutputZipPath(prepDir, moduleId, params.outputFileName);
        } catch (error) {
          return textResult({
            status: "rejected",
            code: errorCodeOf(error, "INPUT_INVALID"),
            message: String(error?.message ?? error),
          });
        }

        let prepared;
        try {
          prepared = await preparePackBuildArtifacts(params, deps, { signal });
        } catch (error) {
          return textResult({
            status: "rejected",
            code: errorCodeOf(error, "PACK_BUILD_FAILED"),
            message: String(error?.message ?? error),
          });
        }

        if (!prepared.ok) {
          return textResult(prepared.rejection);
        }

        if (signal?.aborted) {
          return textResult({ status: "rejected", code: "ABORTED", message: "Cancelled before writing module ZIP." });
        }

        try {
          const buildFoundryModuleZip = deps.buildFoundryModuleZip ?? defaultBuildFoundryModuleZip;
          const zipResult = await buildFoundryModuleZip({
            moduleId: prepared.moduleId,
            title: prepared.title,
            version: "1.0.0",
            description: prepared.title,
            packs: /** @type {any} */ (prepared.packsForBuilder),
            outputZipPath: outputTarget.zipPath,
          });

          const { byteLength, packCounts, packIdsForCampaign, verification } = await verifyBuiltModuleZip({
            moduleId: prepared.moduleId,
            nonEmptyPacks: prepared.nonEmptyPacks,
            zipPath: outputTarget.zipPath,
            zipResult,
          });

          return textResult({
            status: "completed",
            moduleId: prepared.moduleId,
            title: prepared.title,
            ruleset: prepared.ruleset,
            zipPath: outputTarget.zipPath,
            sourcePath: outputTarget.sourcePath,
            byteLength,
            packCounts,
            packIdsForCampaign,
            dslCompiledIdentifiers: prepared.dslCompiledIdentifiers,
            verification,
            nextStepHint:
              "LevelDB archive verified in `verification` (no need to extract or parse binary .ldb files). If importing into ArcaneMap, use map_lobby_return (if on play.html) -> map_lobby_import_start({ sourcePath, expectedKind: 'collection' }) -> map_lobby_import_job -> map_api_call({ id: 'lobbyCampaignPacksGet' / 'lobbyCampaignPacksUpdate' }).",
          });
        } catch (error) {
          return textResult({
            status: "rejected",
            code: errorCodeOf(error, "PACK_ZIP_BUILD_FAILED"),
            message: String(error?.message ?? error),
          });
        }
      }

      // targetMode === "world_items"
      if (params.moduleId !== undefined && !MODULE_SLUG_RE.test(nonEmptyTrimmed(params.moduleId))) {
        return textResult({
          status: "rejected",
          code: "INPUT_INVALID",
          message: "moduleId (when provided) must match /^[a-z0-9][a-z0-9_-]*$/.",
        });
      }

      // Reject mt-compat lobby/auth pages before building world items.
      let panel = null;
      try {
        panel = host?.lobbyClient?.()?.classifyPanelUrl?.();
      } catch {
        panel = null;
      }
      if (panel && (panel.kind === "lobby" || panel.kind === "auth")) {
        return textResult({
          status: "rejected",
          code: "PROFILE_MISMATCH",
          message:
            "pack_build with targetMode='world_items' requires an active Foundry /game or mt-compat play.html page; lobby and login pages are not supported. Use targetMode='module_zip' to build a lobby collection ZIP.",
        });
      }

      // Validate input presence before compilation
      const classesCount = Array.isArray(params.classes) ? params.classes.length : 0;
      const spellsCount = Array.isArray(params.spells) ? params.spells.length : 0;
      const standaloneCount = Array.isArray(params.dslOverrides)
        ? params.dslOverrides.filter((d) => (d.kind === "spell" || d.kind === "feat") && Boolean(nonEmptyTrimmed(d.name))).length
        : 0;
      if (classesCount === 0 && spellsCount === 0 && standaloneCount === 0) {
        return textResult({
          status: "rejected",
          code: "INPUT_INVALID",
          message:
            "Supply at least one entry in classes, spells, or standalone dslOverrides ({ identifier, kind, name, dslSource }).",
        });
      }

      let prepared;
      try {
        prepared = await preparePackBuildArtifacts(params, deps, { signal });
      } catch (error) {
        return textResult({
          status: "rejected",
          code: errorCodeOf(error, "PACK_BUILD_FAILED"),
          message: String(error?.message ?? error),
        });
      }

      if (!prepared.ok) {
        return textResult(prepared.rejection);
      }

      if (signal?.aborted) {
        return textResult({ status: "rejected", code: "ABORTED", message: "Cancelled before world Item dispatch." });
      }

      const targetFolder = nonEmptyTrimmed(params.targetFolder);
      const expression = buildPageExpression(getWorldItemsScript(), {
        items: prepared.worldItems,
        ...(targetFolder ? { targetFolder } : {}),
      });

      try {
        return await runWithBrowserLease(host, signal, async (binding) => {
          const view = binding ? binding.getMyView?.() : host?.getFoundryView?.();
          const webContents = view?.webContents;
          if (!webContents || webContents.isDestroyed?.()) {
            return textResult({
              status: "rejected",
              code: "CAPABILITY_UNAVAILABLE",
              message: "No Foundry panel is open yet — call foundry_open first and wait for the world to finish loading.",
            });
          }

          const profileId = host?.panelProfileId?.() ?? undefined;
          const inspected = await inspectPage(webContents, {
            timeoutMs: PAGE_INSPECT_TIMEOUT_MS,
            signal,
            ...(profileId ? { profileId } : {}),
          });
          if (!inspected?.ok) {
            return textResult({
              status: "rejected",
              code: "PAGE_UNAVAILABLE",
              message: `Foundry page could not be inspected before world_items import: ${inspected?.error ?? inspected?.status ?? "unknown"}`,
            });
          }
          if (!inspected.state?.ready || !inspected.state?.gm) {
            return textResult({
              status: "rejected",
              code: "PAGE_NOT_READY",
              message:
                "The active Foundry /game or mt-compat play.html page must be loaded (game.ready) with a GM user before writing world Items.",
            });
          }

          const outcome = await evaluate(webContents, expression, {
            timeoutMs: PAGE_IMPORT_TIMEOUT_MS,
            signal,
          });

          if (outcome.status === "aborted") {
            return textResult({ status: "rejected", code: "ABORTED", message: "World item creation was cancelled." });
          }
          if (outcome.status === "timeout") {
            return textResult({
              status: "indeterminate",
              code: "TIMEOUT",
              message: `World item creation timed out after ${outcome.timeoutMs}ms; inspect world Items before retrying.`,
            });
          }
          if (outcome.status === "navigated") {
            return textResult({
              status: "indeterminate",
              code: "NAVIGATED",
              url: outcome.url,
              message: "The Foundry page navigated during world item creation; inspect world Items before retrying.",
            });
          }
          if (outcome.status !== "completed") {
            return textResult({
              status: "rejected",
              code: "EVALUATION_FAILED",
              message: outcome.error ?? "World item creation script failed in page.",
            });
          }

          const pageResult = outcome.value && typeof outcome.value === "object" ? outcome.value : null;
          if (!pageResult) {
            return textResult({
              status: "rejected",
              code: "INVALID_PAGE_RESULT",
              message: "World item creation script returned an empty or non-object result.",
            });
          }
          if (pageResult.status === "rejected" || pageResult.status === "error") {
            return textResult(pageResult);
          }

          return textResult({
            status: pageResult.status ?? "completed",
            targetMode: "world_items",
            ruleset: prepared.ruleset,
            itemUuids: Array.isArray(pageResult.itemUuids) ? pageResult.itemUuids : [],
            createdUuids: Array.isArray(pageResult.createdUuids) ? pageResult.createdUuids : [],
            updatedUuids: Array.isArray(pageResult.updatedUuids) ? pageResult.updatedUuids : [],
            createdCount: pageResult.createdCount ?? 0,
            updatedCount: pageResult.updatedCount ?? 0,
            dslCompiledIdentifiers: prepared.dslCompiledIdentifiers,
            items: Array.isArray(pageResult.items) ? pageResult.items : [],
            ...(targetFolder ? { targetFolder } : {}),
          });
        });
      } catch (error) {
        return textResult({
          status: "rejected",
          code: errorCodeOf(error, "WORLD_ITEMS_BUILD_FAILED"),
          message: String(error?.message ?? error),
        });
      }
    },
  });

  return [fiveEToolsFetch, dslCompile, packBuild];
}
