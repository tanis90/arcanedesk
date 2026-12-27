// content-pack-tools.js — 5etools 怪物/职业/法术拉取、自动化 DSL 离线批量编译、以及 Foundry v13 合集包 / 世界物品构建工具。
//
// 三个 prep 模式工具（foundry 与 mtcompat 双档位激活）：
// - content_5e_fetch: 只读（search [monster/class/subclass/spell] / spell / class 三态），返回高信噪比检索或蓝图，无需页面就绪。
// - dsl_compile: 只读离线批量编译器，返回 1-turn 自纠错 diagnostics 或精简通过摘要。
// - pack_build: sequential 构建工具，支持 module_zip（在 prep 目录生成 LevelDB Module .zip，
//   可直接交给 map_lobby_import_start({ sourcePath, expectedKind: "collection" })）与 world_items
//   （经 GM 就绪校验后在当前活跃的 Foundry /game 或 mtcompat play.html 创建/更新自动化物品）。
import { createHash } from "node:crypto";
import { mkdir, realpath, stat } from "node:fs/promises";
import path from "node:path";
import { Type } from "typebox";
import { Value } from "typebox/value";
import { defineTool as definePiTool } from "@earendil-works/pi-coding-agent";
import { evaluateNavigationSafe, readFoundryPageState } from "./foundry-web.js";
import { jsonSafe } from "./json-safe.js";

const AUTOMATION_COMPILER_PACKAGE = /** @type {string} */ ("@arcanedesk/automation-compiler");
const CONTENT_5ETOOLS_PACKAGE = /** @type {string} */ ("@arcanedesk/content-5etools");
const MONSTER_5ETOOLS_PACKAGE = /** @type {string} */ ("@arcanedesk/monster-5etools");

const MODULE_ID_RE = /^[a-z0-9][a-z0-9_-]*$/;
const FOUNDRY_ID_RE = /^[A-Za-z0-9]{16}$/;
const BASE62 = "0123456789ABCDEFGHIJKLMNOPQRSTUVWXYZabcdefghijklmnopqrstuvwxyz";
const FEATURE_PLAINTEXT_MAX_CHARS = 600;
const PAGE_INSPECT_TIMEOUT_MS = 3_000;
const PAGE_IMPORT_TIMEOUT_MS = 60_000;

/** @type {Promise<any> | null} */
let cachedCompilerModulePromise = null;
/** @type {Promise<any> | null} */
let cachedContentModulePromise = null;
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

// ---- Package & Helper Utilities ----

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

async function resolveContentExport(deps, key) {
  if (typeof deps?.[key] === "function") return deps[key];
  if (!cachedContentModulePromise) {
    cachedContentModulePromise = import(CONTENT_5ETOOLS_PACKAGE).catch((error) => {
      cachedContentModulePromise = null;
      throw error;
    });
  }
  const mod = await cachedContentModulePromise;
  if (typeof mod?.[key] !== "function") {
    throw new Error(`CAPABILITY_UNAVAILABLE: ${CONTENT_5ETOOLS_PACKAGE} does not export ${key}`);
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

function errorCodeOf(error, fallback) {
  if (typeof error?.code === "string" && error.code) return error.code;
  const message = String(error?.message ?? error ?? "");
  const matched = /^([A-Z][A-Z0-9_]+):/.exec(message);
  return matched ? matched[1] : fallback;
}

function nonEmptyTrimmed(value) {
  return typeof value === "string" ? value.trim() : "";
}

export function slugIdentifier(value) {
  const cleaned = String(value ?? "")
    .trim()
    .toLowerCase()
    .replace(/['’]/g, "")
    .replace(/[^a-z0-9\u4e00-\u9fff]+/g, "-")
    .replace(/^-+|-+$/g, "");
  return cleaned || "item";
}

export function deterministicFoundryId(seed) {
  const digest = createHash("sha256").update(String(seed)).digest();
  let out = "";
  for (let i = 0; i < 16; i += 1) {
    const word = digest.readUInt16BE((i * 2) % 32);
    out += BASE62[word % 62];
  }
  return out;
}

function stripHtml(value) {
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

export function truncatePlainText(value, maxChars = FEATURE_PLAINTEXT_MAX_CHARS) {
  const raw = typeof value === "string" ? value : "";
  const cleaned = raw.includes("<") && raw.includes(">") ? stripHtml(raw) : raw.replace(/\s+\n/g, "\n").trim();
  if (cleaned.length <= maxChars) return cleaned;
  return `${cleaned.slice(0, Math.max(1, maxChars - 1))}…`;
}

function defaultIconForKind(kind) {
  return kind === "spell"
    ? "icons/magic/light/explosion-star-glow-orange.webp"
    : "icons/sundries/books/book-red-exclamation.webp";
}

function strip5eTags(text) {
  return String(text ?? "").replace(/\{@[a-zA-Z0-9_]+\s+([^}]+)\}/g, (_m, body) => {
    const parts = String(body).split("|");
    // In 5etools CN/EN tags: {@spell Fireball|XPHB|火球术} displays parts[2] if present, else parts[0]
    if (parts.length >= 3 && parts[2].trim()) return parts[2].trim();
    return parts[0].trim();
  });
}

function flatten5eEntries(entries) {
  if (!entries) return "";
  if (typeof entries === "string") return strip5eTags(entries);
  if (Array.isArray(entries)) {
    return entries.map(flatten5eEntries).filter(Boolean).join("\n");
  }
  if (typeof entries === "object") {
    const chunks = [];
    if (typeof entries.name === "string" && entries.name.trim()) {
      chunks.push(`${strip5eTags(entries.name.trim())}:`);
    }
    if (entries.entries) chunks.push(flatten5eEntries(entries.entries));
    if (Array.isArray(entries.items)) chunks.push(flatten5eEntries(entries.items));
    if (entries.entry) chunks.push(flatten5eEntries(entries.entry));
    return chunks.filter(Boolean).join(" ");
  }
  return "";
}

// ---- Blueprint Projections for content_5e_fetch ----

export function projectSpellBlueprint(raw, fallback = {}) {
  const record = raw && typeof raw === "object" ? raw : {};
  const inner =
    record.rawSpell && typeof record.rawSpell === "object"
      ? record.rawSpell
      : record.record && typeof record.record === "object"
        ? record.record
        : record;
  const enName =
    record.enName ?? inner.enName ?? inner.ENG_name ?? (typeof inner.name === "string" ? inner.name : null);
  const zhName = record.zhName ?? inner.zhName ?? null;
  const name = record.name ?? zhName ?? (typeof inner.name === "string" ? inner.name : null) ?? enName ?? fallback.name ?? "";
  const identifier = nonEmptyTrimmed(record.identifier) || slugIdentifier(enName || name || fallback.name);
  const entriesText = [flatten5eEntries(inner.entries), flatten5eEntries(inner.entriesHigherLevel)]
    .filter(Boolean)
    .join("\n");
  const plainSource =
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
    plainText: plainSource,
  };
}

function collectRawClassFeatures(bundle) {
  const list = [];
  const seen = new Set();
  const pushFeature = (feat, defaultSubclassId = null) => {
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
      const scId = nonEmptyTrimmed(sc?.identifier) || (sc?.enName || sc?.name ? slugIdentifier(sc.enName || sc.name) : null);
      if (Array.isArray(sc?.features)) {
        for (const f of sc.features) pushFeature(f, scId);
      }
    }
  }
  return list;
}

export function projectClassBlueprint(bundle, fallback = {}) {
  const root = bundle && typeof bundle === "object" ? bundle : {};
  const cls = root.class && typeof root.class === "object"
    ? root.class
    : root.classRecord && typeof root.classRecord === "object"
      ? root.classRecord
      : root.rawClass && typeof root.rawClass === "object"
        ? root.rawClass
        : root;
  const maxLevel = Number.isInteger(fallback.maxLevel) ? fallback.maxLevel : (Number.isInteger(root.maxLevel) ? root.maxLevel : 20);
  const enName = root.enName ?? cls.enName ?? cls.ENG_name ?? (typeof cls.name === "string" ? cls.name : null);
  const zhName = root.zhName ?? cls.zhName ?? null;
  const name = root.name ?? zhName ?? enName ?? fallback.className ?? "";
  const identifier =
    nonEmptyTrimmed(root.identifier ?? root.classIdentifier ?? cls.identifier) ||
    slugIdentifier(enName || name || fallback.className);
  const rawHd = root.hd ?? cls.hd ?? null;
  const hd = rawHd && typeof rawHd === "object" && typeof rawHd.faces === "number" ? rawHd.faces : rawHd;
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

  const rawFeatures = collectRawClassFeatures(root);
  const features = rawFeatures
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
    ? root.subclasses.map((sc) => ({
        identifier: nonEmptyTrimmed(sc?.identifier) || slugIdentifier(sc?.enName ?? sc?.name ?? "subclass"),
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

// ---- DSL Batch Compilation Helpers ----

function extractActivityNames(compileOutcome) {
  if (Array.isArray(compileOutcome?.compilation?.activityNames)) {
    return compileOutcome.compilation.activityNames.map(String).filter(Boolean);
  }
  const activitiesObj = compileOutcome?.item?.system?.activities;
  if (activitiesObj && typeof activitiesObj === "object" && !Array.isArray(activitiesObj)) {
    return Object.values(activitiesObj)
      .map((act) => act?.name || act?.type || act?._id)
      .filter(Boolean)
      .map(String);
  }
  if (Array.isArray(compileOutcome?.compilation?.activities)) {
    return compileOutcome.compilation.activities
      .map((act) => act?.name || act?.type || act?._id)
      .filter(Boolean)
      .map(String);
  }
  return [];
}

function extractEffectNames(compileOutcome) {
  if (Array.isArray(compileOutcome?.compilation?.effectNames)) {
    return compileOutcome.compilation.effectNames.map(String).filter(Boolean);
  }
  if (Array.isArray(compileOutcome?.item?.effects)) {
    return compileOutcome.item.effects
      .map((eff) => eff?.name || eff?._id)
      .filter(Boolean)
      .map(String);
  }
  if (Array.isArray(compileOutcome?.compilation?.effects)) {
    return compileOutcome.compilation.effects
      .map((eff) => eff?.name || eff?._id)
      .filter(Boolean)
      .map(String);
  }
  return [];
}

function normalizeDiagnostics(diagnostics) {
  if (Array.isArray(diagnostics)) return diagnostics;
  if (diagnostics && typeof diagnostics === "object") return [diagnostics];
  if (typeof diagnostics === "string" && diagnostics) return [{ message: diagnostics }];
  return [];
}

export function buildStandaloneContentItem({
  identifier,
  kind,
  name,
  description = "",
  source = null,
  img = null,
  spellClasses = [],
  moduleId = "arcane-dsl-preview",
  ruleset = "2024",
  existingId = null,
}) {
  const id = typeof existingId === "string" && FOUNDRY_ID_RE.test(existingId)
    ? existingId
    : deterministicFoundryId(`${moduleId}:${kind}:${identifier}`);
  const normalizedSource =
    source && typeof source === "object"
      ? { ...source, rules: source.rules ?? ruleset }
      : { custom: typeof source === "string" ? source : "", rules: ruleset };
  const resolvedImg = nonEmptyTrimmed(img) || defaultIconForKind(kind);
  const descHtml = typeof description === "string" ? description : "";
  const classesList = Array.isArray(spellClasses)
    ? [...new Set(spellClasses.map((s) => String(s).trim()).filter(Boolean))]
    : [];

  return {
    _id: id,
    name: nonEmptyTrimmed(name) || identifier,
    type: kind,
    identifier,
    img: resolvedImg,
    description: descHtml,
    source: normalizedSource,
    spellClasses: classesList,
    system: {
      identifier,
      description: { value: descHtml },
      source: normalizedSource,
      ...(kind === "spell" && classesList.length > 0 ? { classes: { value: classesList.join(", ") } } : {}),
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
        identifier,
        ruleset,
        ...(classesList.length > 0 ? { spellClasses: classesList } : {}),
      },
    },
  };
}

export async function runDslBatchCompile(params, deps = {}) {
  const compileAutomationDsl = await resolveCompilerExport(deps, "compileAutomationDsl");
  const results = [];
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

  /** @type {Record<string, any>} */
  const response = {
    ok: failedCount === 0,
    passedCount,
    failedCount,
    results,
  };

  if (params.includeReference === true) {
    const listDslPrimitivesReference = await resolveCompilerExport(deps, "listDslPrimitivesReference");
    response.reference = await listDslPrimitivesReference();
  }

  return response;
}

// ---- Pack Build & Prep Fence Helpers ----

const pathKey = (value) => (process.platform === "win32" ? path.resolve(value).toLowerCase() : path.resolve(value));

function isStrictlyInside(root, target) {
  const relative = path.relative(pathKey(root), pathKey(target));
  return relative !== "" && !relative.startsWith("..") && !path.isAbsolute(relative);
}

function isInsideOrEqual(root, target) {
  const relative = path.relative(pathKey(root), pathKey(target));
  return relative === "" || (!relative.startsWith("..") && !path.isAbsolute(relative));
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
  const raw = outputFileName !== undefined && outputFileName !== null
    ? String(outputFileName).trim()
    : `${moduleId}.zip`;
  if (!raw || raw.includes("\0")) {
    const err = new Error("INPUT_INVALID: outputFileName must be a non-empty relative .zip file name.");
    /** @type {any} */ (err).code = "INPUT_INVALID";
    throw err;
  }
  if (path.isAbsolute(raw) || /^[A-Za-z]:/.test(raw) || raw.startsWith("/") || raw.startsWith("\\")) {
    const err = new Error("FILE_OUTSIDE_FENCE: outputFileName must be a relative path inside the prep directory.");
    /** @type {any} */ (err).code = "FILE_OUTSIDE_FENCE";
    throw err;
  }
  const segments = raw.split(/[\\/]+/);
  if (segments.some((seg) => seg === "" || seg === "." || seg === "..")) {
    const err = new Error("FILE_OUTSIDE_FENCE: outputFileName must not contain '..' or '.' path traversal segments.");
    /** @type {any} */ (err).code = "FILE_OUTSIDE_FENCE";
    throw err;
  }
  if (!raw.toLowerCase().endsWith(".zip")) {
    const err = new Error("INPUT_INVALID: outputFileName must end with '.zip'.");
    /** @type {any} */ (err).code = "INPUT_INVALID";
    throw err;
  }

  const resolvedPrep = path.resolve(prepDir);
  const zipPath = path.resolve(resolvedPrep, ...segments);
  if (!isStrictlyInside(resolvedPrep, zipPath)) {
    const err = new Error("FILE_OUTSIDE_FENCE: outputFileName resolves outside the prep directory.");
    /** @type {any} */ (err).code = "FILE_OUTSIDE_FENCE";
    throw err;
  }

  await mkdir(path.dirname(zipPath), { recursive: true });
  let realPrep = resolvedPrep;
  let realParent = path.dirname(zipPath);
  try {
    realPrep = await realpath(resolvedPrep);
    realParent = await realpath(path.dirname(zipPath));
  } catch {
    // keep resolved paths if realpath unavailable on virtual/non-existent test fs
  }
  if (!isInsideOrEqual(realPrep, realParent)) {
    const err = new Error("FILE_OUTSIDE_FENCE: outputFileName parent directory escapes the prep directory via symlink.");
    /** @type {any} */ (err).code = "FILE_OUTSIDE_FENCE";
    throw err;
  }

  const sourcePath = segments.join("/");
  return { zipPath, sourcePath };
}

/**
 * Create a plain object dictionary `{ [identifier]: item }` that also exposes
 * non-enumerable `.get()` and `.has()` helpers so downstream consumers work
 * seamlessly whether they treat overrides as a plain Record or a Map.
 */
function createDualOverrideLookup(entriesMap) {
  /** @type {Record<string, any>} */
  const record = {};
  for (const [key, value] of entriesMap.entries()) {
    record[key] = value;
  }
  Object.defineProperties(record, {
    get: {
      enumerable: false,
      value: (key) => (Object.hasOwn(record, key) ? record[key] : undefined),
    },
    has: {
      enumerable: false,
      value: (key) => Object.hasOwn(record, key),
    },
    size: {
      enumerable: false,
      value: entriesMap.size,
    },
  });
  return record;
}

function enrichBaselineContentItem(doc, { identifier, kind, moduleId, ruleset, fallbackRaw = null, spellClasses = undefined }) {
  const base = doc && typeof doc === "object" ? structuredClone(doc) : {};
  const resolvedKind = base.type === "spell" || base.type === "feat" ? base.type : kind;
  const id = typeof base._id === "string" && FOUNDRY_ID_RE.test(base._id)
    ? base._id
    : deterministicFoundryId(`${moduleId}:${resolvedKind}:${identifier}`);
  const name =
    nonEmptyTrimmed(base.name) ||
    nonEmptyTrimmed(fallbackRaw?.name) ||
    nonEmptyTrimmed(fallbackRaw?.zhName) ||
    nonEmptyTrimmed(fallbackRaw?.enName) ||
    identifier;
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
      ? { ...rawSource, rules: rawSource.rules ?? ruleset }
      : { custom: typeof rawSource === "string" ? rawSource : "", rules: ruleset };
  const img = nonEmptyTrimmed(base.img) || nonEmptyTrimmed(fallbackRaw?.img) || defaultIconForKind(resolvedKind);
  const rawSpellClasses = Array.isArray(spellClasses)
    ? spellClasses
    : Array.isArray(base.flags?.[moduleId]?.spellClasses)
      ? base.flags[moduleId].spellClasses
      : Array.isArray(base.spellClasses)
        ? base.spellClasses
        : Array.isArray(base.flags?.arcanedesk?.spellClasses)
          ? base.flags.arcanedesk.spellClasses
          : Array.isArray(fallbackRaw?.spellClasses)
            ? fallbackRaw.spellClasses
            : [];
  const resolvedSpellClasses = [...new Set(rawSpellClasses.map((s) => String(s).trim()).filter(Boolean))];

  return {
    ...base,
    _id: id,
    name,
    type: resolvedKind,
    identifier,
    img,
    description,
    source,
    spellClasses: resolvedSpellClasses,
    system: {
      ...(base.system && typeof base.system === "object" ? base.system : {}),
      identifier,
      description: {
        ...(base.system?.description && typeof base.system.description === "object" ? base.system.description : {}),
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
      ...(moduleId
        ? {
            [moduleId]: {
              ...(base.flags?.[moduleId] && typeof base.flags[moduleId] === "object" ? base.flags[moduleId] : {}),
              ...(resolvedSpellClasses.length > 0 ? { spellClasses: resolvedSpellClasses } : {}),
            },
          }
        : {}),
      arcanedesk: {
        ...(base.flags?.arcanedesk && typeof base.flags.arcanedesk === "object" ? base.flags.arcanedesk : {}),
        identifier,
        ruleset,
        ...(resolvedSpellClasses.length > 0 ? { spellClasses: resolvedSpellClasses } : {}),
      },
    },
  };
}

function cleanFoundryDocument(item, baseline) {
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

/**
 * Normalize return value of `compile5eClassBundleToPackDocs` into:
 * `{ shape: "record" | "array", packs: Map<string, { meta?: any, docs: any[] }> }`.
 */
function unpackClassBundleDocs(compiledResult) {
  /** @type {Map<string, { meta?: any, docs: any[] }>} */
  const packs = new Map();
  if (!compiledResult || typeof compiledResult !== "object") {
    return { shape: /** @type {const} */ ("record"), packs };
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
    return { shape: /** @type {const} */ ("array"), packs };
  }

  for (const [key, value] of Object.entries(container)) {
    if (Array.isArray(value)) {
      packs.set(key, { docs: [...value] });
    } else if (value && typeof value === "object" && (Array.isArray(value.docs) || Array.isArray(value.entries) || Array.isArray(value.items))) {
      const docs = Array.isArray(value.docs) ? value.docs : Array.isArray(value.entries) ? value.entries : value.items;
      packs.set(key, { meta: value, docs: [...docs] });
    }
  }
  return { shape: /** @type {const} */ ("record"), packs };
}

function identifierOfDoc(doc) {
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
export async function preparePackBuildArtifacts(params, deps = {}, options = {}) {
  const signal = options.signal;
  const targetMode = params.targetMode ?? "module_zip";
  const ruleset = params.ruleset ?? "2024";
  const moduleId = nonEmptyTrimmed(params.moduleId) || (targetMode === "world_items" ? "arcane-world-items" : "");
  const title = nonEmptyTrimmed(params.title) || (targetMode === "world_items" ? "Arcane Automated World Items" : "");

  if (!moduleId || !MODULE_ID_RE.test(moduleId)) {
    const err = new Error("INPUT_INVALID: moduleId is required and must match /^[a-z0-9][a-z0-9_-]*$/ (e.g. 'arcane-fighter-2024').");
    /** @type {any} */ (err).code = "INPUT_INVALID";
    throw err;
  }
  if (targetMode === "module_zip" && !title) {
    const err = new Error("INPUT_INVALID: title is required when targetMode is 'module_zip'.");
    /** @type {any} */ (err).code = "INPUT_INVALID";
    throw err;
  }

  const classesReq = Array.isArray(params.classes) ? params.classes : [];
  const spellsReq = Array.isArray(params.spells) ? params.spells : [];
  const dslOverridesReq = Array.isArray(params.dslOverrides) ? params.dslOverrides : [];

  const hasStandaloneOverrides = dslOverridesReq.some(
    (entry) => (entry.kind === "spell" || entry.kind === "feat") && Boolean(nonEmptyTrimmed(entry.name)),
  );
  if (classesReq.length === 0 && spellsReq.length === 0 && !hasStandaloneOverrides) {
    const err = new Error(
      "INPUT_INVALID: Supply at least one entry in classes, spells, or standalone dslOverrides ({ identifier, kind, name, dslSource }).",
    );
    /** @type {any} */ (err).code = "INPUT_INVALID";
    throw err;
  }

  // Step 1: Fetch all requested classes and standalone spells
  /** @type {Array<{ req: any, bundle: any }>} */
  const fetchedClassBundles = [];
  if (classesReq.length > 0) {
    const fetch5eClassBundle = await resolveContentExport(deps, "fetch5eClassBundle");
    for (const req of classesReq) {
      const bundle = await fetch5eClassBundle(
        {
          className: req.className.trim(),
          ...(Array.isArray(req.subclassNames) && req.subclassNames.length > 0
            ? { subclassNames: req.subclassNames.map((s) => s.trim()).filter(Boolean) }
            : {}),
          ruleset,
          maxLevel: req.maxLevel ?? 20,
          includeSpells: Boolean(req.includeSpells ?? false),
        },
        signal ? { signal } : undefined,
      );
      fetchedClassBundles.push({ req, bundle });
    }
  }

  /** @type {Array<{ req: any, fetched: any }>} */
  const fetchedStandaloneSpells = [];
  if (spellsReq.length > 0) {
    const fetch5eSpell = await resolveContentExport(deps, "fetch5eSpell");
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

  // Step 2: Build baseline items for every matching feature/spell so contentItem has its
  // real name, description, source, img, spellClasses, and deterministic 16-char _id!
  /** @type {Map<string, { kind: "feat" | "spell", baseline: any, origin: "class" | "spell" }>} */
  const baselineByIdentifier = new Map();

  let compile5eClassBundleToPackDocs = null;
  if (fetchedClassBundles.length > 0) {
    compile5eClassBundleToPackDocs = await resolveContentExport(deps, "compile5eClassBundleToPackDocs");
    for (const { bundle } of fetchedClassBundles) {
      // Index raw bundle features & spells first as fallback metadata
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
          const id = nonEmptyTrimmed(rawSpell?.identifier) || slugIdentifier(rawSpell?.enName ?? rawSpell?.name ?? "spell");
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

      // Run a baseline compile pass on the bundle so baseline _id, description HTML, img,
      // and advancements match @arcanedesk/content-5etools's exact deterministic IDs.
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

  /** @type {Map<string, any>} */
  const standaloneSpellDocsByIdentifier = new Map();
  if (fetchedStandaloneSpells.length > 0) {
    const compile5eSpellToItem = await resolveContentExport(deps, "compile5eSpellToItem");
    for (const { req, fetched } of fetchedStandaloneSpells) {
      const compiledSpellDoc = await compile5eSpellToItem(fetched, {
        moduleId,
        ...(Array.isArray(req.spellClasses) && req.spellClasses.length > 0 ? { spellClasses: req.spellClasses } : {}),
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

  // Step 3: Compile every entry in dslOverrides via compileAutomationDsl.
  // Reject cleanly with DSL_COMPILATION_FAILED and full diagnostics before writing any ZIP or world items
  // if ANY override fails compilation OR its identifier does not match any fetched feature/spell
  // (unless standalone { kind, name } metadata is provided).
  /** @type {Map<string, any>} */
  const compiledFeatureOverrides = new Map();
  /** @type {Map<string, any>} */
  const compiledSpellOverrides = new Map();
  /** @type {Map<string, { kind: "feat" | "spell", doc: any }>} */
  const standaloneOverrideDocs = new Map();
  /** @type {string[]} */
  const dslCompiledIdentifiers = [];
  /** @type {any[]} */
  const dslFailures = [];

  if (dslOverridesReq.length > 0) {
    const compileAutomationDsl = await resolveCompilerExport(deps, "compileAutomationDsl");
    for (const override of dslOverridesReq) {
      const rawId = nonEmptyTrimmed(override.identifier);
      const matched = baselineByIdentifier.get(rawId) ?? baselineByIdentifier.get(slugIdentifier(rawId));
      const effectiveId = matched ? matched.baseline.identifier : rawId;

      let contentItem = null;
      /** @type {"feat" | "spell" | null} */
      let resolvedKind = null;
      let isStandaloneOverride = false;

      if (matched) {
        contentItem = matched.baseline;
        resolvedKind = matched.kind;
      } else if ((override.kind === "spell" || override.kind === "feat") && nonEmptyTrimmed(override.name)) {
        isStandaloneOverride = true;
        resolvedKind = override.kind;
        contentItem = buildStandaloneContentItem({
          identifier: effectiveId,
          kind: override.kind,
          name: override.name.trim(),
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
                "Pass an exact identifier from content_5e_fetch, add the missing class/spell to classes/spells, or provide standalone { kind: 'feat'|'spell', name: '...' } on the dslOverrides entry.",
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
      if (isStandaloneOverride) {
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

  // Step 4: Call compile5eClassBundleToPackDocs (passing featureOverrides & spellOverrides)
  // + merge standalone spells and any standalone dslOverrides feats/spells.
  /** @type {Map<string, { meta?: any, docs: any[] }>} */
  const mergedPacks = new Map();
  /** @type {"record" | "array"} */
  let packShape = "record";

  const appendPackDoc = (packName, doc, meta = undefined) => {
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
          // Guarantee compiled override takes effect even if downstream ignored override map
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

  // Merge standalone spells into "spells" pack
  for (const spellDoc of standaloneSpellDocsByIdentifier.values()) {
    appendPackDoc("spells", spellDoc);
  }

  // Merge standalone dslOverrides into "spells" or existing features pack ("classfeatures" | "features")
  const featPackName = mergedPacks.has("classfeatures") ? "classfeatures" : "features";
  for (const { kind, doc } of standaloneOverrideDocs.values()) {
    appendPackDoc(kind === "spell" ? "spells" : featPackName, doc);
  }

  /** @type {Record<string, any[]>} */
  const nonEmptyPacks = {};
  const nonEmptyPacksArray = [];
  for (const [packName, { meta, docs }] of mergedPacks.entries()) {
    if (docs.length === 0) continue;
    nonEmptyPacks[packName] = docs;
    nonEmptyPacksArray.push({
      ...(meta && typeof meta === "object" ? meta : { name: packName, label: packName, type: "Item" }),
      name: packName,
      docs,
    });
  }

  // Assemble world_items target list:
  // - When dslOverrides are provided: all dslOverrides-compiled Spell/Feat items + all explicitly requested standalone spells
  // - When dslOverrides are omitted: all explicitly requested standalone spells + all Spell/Feat items from classes
  /** @type {any[]} */
  const worldItems = [];
  const seenWorldItemKeys = new Set();
  const pushWorldItem = (doc) => {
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
 * Self-contained browser async function string to create/update compiled automated
 * Spell/Feat Items inside Foundry VTT v13 (/game) or ArcaneMap mtcompat (play.html).
 */
export function buildWorldItemsUpsertScript() {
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

          const search5eContent = await resolveContentExport(deps, "search5eContent");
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
          const fetch5eSpell = await resolveContentExport(deps, "fetch5eSpell");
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
          const fetch5eClassBundle = await resolveContentExport(deps, "fetch5eClassBundle");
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
            const compile5eClassBundleToPackDocs = await resolveContentExport(deps, "compile5eClassBundleToPackDocs");
            const previewDocs = compile5eClassBundleToPackDocs(bundle, { moduleId: "preview" });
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
          const exportName = params.action === "rule" ? "fetch5eRule" : "fetch5eFeat";
          const fetchFn = await resolveContentExport(deps, exportName);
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
        if (!moduleId || !MODULE_ID_RE.test(moduleId)) {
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
          const buildFoundryModuleZip = await resolveContentExport(deps, "buildFoundryModuleZip");
          const zipResult = await buildFoundryModuleZip({
            moduleId: prepared.moduleId,
            title: prepared.title,
            version: "1.0.0",
            description: prepared.title,
            packs: prepared.packsForBuilder,
            outputZipPath: outputTarget.zipPath,
          });

          const packCounts = Object.fromEntries(
            Object.entries(prepared.nonEmptyPacks).map(([packName, docs]) => [packName, docs.length]),
          );
          let byteLength =
            typeof zipResult?.byteLength === "number"
              ? zipResult.byteLength
              : typeof zipResult?.bytes === "number"
                ? zipResult.bytes
                : typeof zipResult?.size === "number"
                  ? zipResult.size
                  : null;
          if (byteLength === null) {
            try {
              const st = await stat(outputTarget.zipPath);
              byteLength = st.size;
            } catch {
              byteLength = 0;
            }
          }

          const allBuiltUuids = new Set();
          let allIdsValid16CharAlnum = true;
          for (const [packName, docs] of Object.entries(prepared.nonEmptyPacks)) {
            for (const doc of docs) {
              const id = typeof doc?._id === "string" ? doc._id : "";
              if (!/^[0-9a-zA-Z]{16}$/.test(id)) allIdsValid16CharAlnum = false;
              else allBuiltUuids.add(`Compendium.${prepared.moduleId}.${packName}.Item.${id}`);
            }
          }
          const unresolvedGrantUuids = [];
          const summarizeProgressionDoc = (doc, includeSubclassMeta = false) => {
            const advs = Array.isArray(doc?.system?.advancement) ? doc.system.advancement : [];
            const levelsSet = new Set();
            const asiLevels = [];
            let subclassLevel = null;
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
          const featureDocs = [
            ...(prepared.nonEmptyPacks.classfeatures ?? []),
            ...(prepared.nonEmptyPacks.features ?? []),
          ];
          const automatedFeatures = featureDocs
            .map((doc) => {
              const acts = doc?.system?.activities && typeof doc.system.activities === "object"
                ? Object.values(doc.system.activities)
                : [];
              const effs = Array.isArray(doc?.effects) ? doc.effects : [];
              return {
                identifier: doc?.system?.identifier ?? null,
                name: doc?.name ?? null,
                activitiesCount: acts.length,
                activityTypes: [...new Set(acts.map((a) => a?.type).filter(Boolean))],
                effectsCount: effs.length,
              };
            })
            .filter((f) => f.activitiesCount > 0 || f.effectsCount > 0);
          const verification = {
            format: "foundry-v13-leveldb",
            allIdsValid16CharAlnum,
            unresolvedGrantUuids,
            classes: (prepared.nonEmptyPacks.classes ?? []).map((d) => summarizeProgressionDoc(d, false)),
            subclasses: (prepared.nonEmptyPacks.subclasses ?? []).map((d) => summarizeProgressionDoc(d, true)),
            automatedFeatures,
            spellsCount: (prepared.nonEmptyPacks.spells ?? []).length,
          };

          return textResult({
            status: "completed",
            moduleId: prepared.moduleId,
            title: prepared.title,
            ruleset: prepared.ruleset,
            zipPath: outputTarget.zipPath,
            sourcePath: outputTarget.sourcePath,
            byteLength,
            packCounts,
            packIdsForCampaign: Object.keys(prepared.nonEmptyPacks).map((p) => `user-${prepared.moduleId}.${p}`),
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
      if (params.moduleId !== undefined && !MODULE_ID_RE.test(nonEmptyTrimmed(params.moduleId))) {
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
