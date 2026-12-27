import {
  ARCANE_AUTOMATION_MODULE_ID,
  SPELL_AUTOMATION_COMPILER_VERSION,
  SPELL_AUTOMATION_SCHEMA_VERSION,
  bindSpellPlan,
  compileSpellAutomation,
  compileSpellDefinition,
  compileSpellPlan,
  lowerSemanticGraph,
  normalizeGraph,
  semanticHash,
  stableStringify,
  validateSemanticGraph,
} from "./compiler/spell-automation-compiler.mjs";
import {
  assertEmittedSpellItem,
  blankActiveEffect,
  blankActivity,
  blankFeatureItem,
  blankSpellItem,
  cleanRoomExecutableItemSnapshot,
  compiledSpellItemSnapshot,
  createCompiledSpellSnapshot,
  emitSpellAutomationItem,
  stableFoundryId,
} from "./compiler/spell-automation-emitter.mjs";
import {
  CLEAN_ROOM_SPELL_SCHEMA_VERSION,
  assertCleanRoomDefinition,
  cleanRoomRuntimeProfile,
  cleanRoomSemanticSource,
  extractCleanRoomDocumentIdentity,
  extractCleanRoomPackaging,
  importCleanRoomContent,
  normalizeCleanRoomOwnership,
  normalizeCleanRoomPackaging,
  prepareCleanRoomFragments,
  sanitizeCleanRoomPlainText,
  sanitizeCleanRoomRichText,
} from "./compiler/spell-automation-cleanroom.mjs";
import { composeSpellItem } from "./compiler/compose-spell-item.mjs";
import {
  ARCANE_DND5E_2014_RUNTIME_PROFILE,
  ARCANE_DND5E_2024_RUNTIME_PROFILE,
  SPELL_AUTOMATION_RUNTIME_PROFILE_VERSION,
  resolveSpellAutomationRuntimeProfile,
} from "./contracts/runtime-profile.mjs";
import { describeSpellRequirements } from "./contracts/requirements.mjs";
import { checkSpellBindings, summonProfileUuid } from "./contracts/bindings.mjs";
import { hashString } from "./contracts/semantics.mjs";
import { DslParseError, parseDslSource } from "./parser/dsl-parser.mjs";
import {
  ALLOWED_RULESETS,
  classifyCompilerError,
  createDiagnostic,
  levenshteinDistance,
  suggestClosest,
} from "./diagnostics/diagnostics.mjs";
import { listDslPrimitivesReference } from "./diagnostics/reference.mjs";

export {
  ARCANE_AUTOMATION_MODULE_ID,
  ARCANE_DND5E_2014_RUNTIME_PROFILE,
  ARCANE_DND5E_2024_RUNTIME_PROFILE,
  CLEAN_ROOM_SPELL_SCHEMA_VERSION,
  DslParseError,
  SPELL_AUTOMATION_COMPILER_VERSION,
  SPELL_AUTOMATION_RUNTIME_PROFILE_VERSION,
  SPELL_AUTOMATION_SCHEMA_VERSION,
  assertCleanRoomDefinition,
  assertEmittedSpellItem,
  bindSpellPlan,
  blankActiveEffect,
  blankActivity,
  blankFeatureItem,
  blankSpellItem,
  checkSpellBindings,
  cleanRoomExecutableItemSnapshot,
  cleanRoomRuntimeProfile,
  cleanRoomSemanticSource,
  compileSpellAutomation,
  compileSpellDefinition,
  compileSpellPlan,
  compiledSpellItemSnapshot,
  composeSpellItem,
  createCompiledSpellSnapshot,
  describeSpellRequirements,
  emitSpellAutomationItem,
  extractCleanRoomDocumentIdentity,
  extractCleanRoomPackaging,
  hashString,
  importCleanRoomContent,
  levenshteinDistance,
  listDslPrimitivesReference,
  normalizeCleanRoomOwnership,
  normalizeCleanRoomPackaging,
  parseDslSource,
  prepareCleanRoomFragments,
  resolveSpellAutomationRuntimeProfile,
  sanitizeCleanRoomPlainText,
  sanitizeCleanRoomRichText,
  semanticHash,
  stableFoundryId,
  stableStringify,
  suggestClosest,
  summonProfileUuid,
};

const FOUNDRY_ID_PATTERN = /^[0-9a-zA-Z]{16}$/;
const COMPILER_OWNED_FLAG_NAMESPACES = new Set([
  "ActiveAuras",
  "auraeffects",
  "autoanimations",
  "dae",
  "dnd5e",
  "midi-qol",
]);

function clone(value) {
  if (value === undefined) return undefined;
  return JSON.parse(JSON.stringify(value));
}

function buildEffectiveContentItem(contentItem, definition, {
  kind,
  ruleset,
}) {
  const synthesizedId = stableFoundryId(definition.id, "item");
  const defaultImg = kind === "feat" ? "icons/svg/aura.svg" : "icons/svg/book.svg";

  if (contentItem === undefined || contentItem === null) {
    return {
      ok: true,
      item: {
        _id: synthesizedId,
        type: kind,
        name: definition.id,
        img: defaultImg,
        system: {
          identifier: definition.id,
          description: { value: "", chat: "" },
          source: {
            custom: "",
            book: "",
            page: "",
            license: "",
            rules: ruleset,
            revision: 1,
          },
        },
        flags: {},
        effects: [],
        ownership: { default: 2 },
      },
      extraFlags: {},
    };
  }

  if (typeof contentItem !== "object" || Array.isArray(contentItem)) {
    return {
      ok: false,
      diagnostic: createDiagnostic({
        stage: "input",
        path: "contentItem",
        code: "INVALID_CONTENT_ITEM",
        message: "contentItem must be a plain object when provided",
      }),
    };
  }

  const cloned = clone(contentItem);
  const rawId = cloned._id === undefined || cloned._id === null ? "" : String(cloned._id).trim();
  if (rawId === "") {
    cloned._id = synthesizedId;
  } else if (!FOUNDRY_ID_PATTERN.test(rawId)) {
    return {
      ok: false,
      diagnostic: createDiagnostic({
        stage: "input",
        path: "contentItem._id",
        code: "INVALID_FOUNDRY_ID",
        message: `contentItem._id ${JSON.stringify(cloned._id)} must be a 16-character alphanumeric Foundry ID`,
        fixHint: "Omit contentItem._id to auto-synthesize a deterministic 16-character ID, or pass a 16-character [0-9a-zA-Z]{16} string.",
      }),
    };
  } else {
    cloned._id = rawId;
  }

  cloned.type = cloned.type || kind;
  cloned.name = cloned.name ?? definition.id;
  cloned.img = cloned.img ?? defaultImg;
  cloned.ownership = normalizeCleanRoomOwnership(cloned.ownership);
  cloned.system = cloned.system && typeof cloned.system === "object" && !Array.isArray(cloned.system)
    ? cloned.system
    : {};
  const existingIdentifier = cloned.system.identifier === undefined || cloned.system.identifier === null
    ? ""
    : String(cloned.system.identifier).trim();
  if (existingIdentifier === "") {
    cloned.system.identifier = definition.id;
  }
  if (cloned.system.source && typeof cloned.system.source === "object" && !cloned.system.source.rules) {
    cloned.system.source.rules = ruleset;
  } else if (!cloned.system.source) {
    cloned.system.source = {
      custom: "",
      book: "",
      page: "",
      license: "",
      rules: ruleset,
      revision: 1,
    };
  }

  const extraFlags = {};
  if (cloned.flags && typeof cloned.flags === "object" && !Array.isArray(cloned.flags)) {
    for (const [namespace, val] of Object.entries(cloned.flags)) {
      if (!COMPILER_OWNED_FLAG_NAMESPACES.has(namespace)) {
        extraFlags[namespace] = clone(val);
      }
    }
  }

  return {
    ok: true,
    item: cloned,
    extraFlags,
  };
}

function mergeExtraContentFlags(emittedItem, extraFlags, flagNamespace) {
  if (!extraFlags || Object.keys(extraFlags).length === 0) return;
  emittedItem.flags ??= {};
  for (const [namespace, value] of Object.entries(extraFlags)) {
    if (namespace === flagNamespace || namespace === ARCANE_AUTOMATION_MODULE_ID) {
      if (value && typeof value === "object" && !Array.isArray(value)) {
        const target = (emittedItem.flags[namespace] ??= {});
        for (const [k, v] of Object.entries(value)) {
          if (target[k] === undefined) {
            target[k] = clone(v);
          }
        }
      }
    } else if (emittedItem.flags[namespace] === undefined) {
      emittedItem.flags[namespace] = clone(value);
    }
  }
}

/**
 * Compile clean-room D&D 5e Spell or Feature/Feat DSL source (or pre-built definition object)
 * into a ready-to-import Foundry v13 / dnd5e 5.3.3 Item with structured 1-turn self-correction diagnostics.
 *
 * Never throws uncaught exceptions for user DSL errors.
 */
export function compileAutomationDsl(input) {
  if (!input || typeof input !== "object" || Array.isArray(input)) {
    return {
      ok: false,
      stage: "input",
      diagnostics: [
        createDiagnostic({
          stage: "input",
          path: "$",
          code: "INVALID_INPUT",
          message: "compileAutomationDsl requires an input object with dslSource or definition",
        }),
      ],
    };
  }

  const {
    dslSource,
    definition: providedDefinition,
    contentItem,
    hostModuleId,
    documentUuid,
    ruleset: requestedRuleset,
  } = input;

  if (dslSource === undefined && providedDefinition === undefined) {
    return {
      ok: false,
      stage: "input",
      diagnostics: [
        createDiagnostic({
          stage: "input",
          path: "$",
          code: "MISSING_DSL_INPUT",
          message: "compileAutomationDsl requires either dslSource (string) or definition (object)",
        }),
      ],
    };
  }

  if (
    requestedRuleset !== undefined
    && !ALLOWED_RULESETS.includes(requestedRuleset)
  ) {
    return {
      ok: false,
      stage: "input",
      diagnostics: [
        createDiagnostic({
          stage: "input",
          path: "ruleset",
          code: "INVALID_RULESET",
          message: `ruleset is unsupported: ${String(requestedRuleset)}`,
          didYouMean: suggestClosest(String(requestedRuleset), ALLOWED_RULESETS),
          allowedValues: ALLOWED_RULESETS,
          fixHint: `Pass ruleset: "2014" or ruleset: "2024" (or omit ruleset to use contract.ruleset).`,
        }),
      ],
    };
  }

  if (
    hostModuleId !== undefined
    && (typeof hostModuleId !== "string" || hostModuleId.trim() === "")
  ) {
    return {
      ok: false,
      stage: "input",
      diagnostics: [
        createDiagnostic({
          stage: "input",
          path: "hostModuleId",
          code: "INVALID_HOST_MODULE_ID",
          message: "hostModuleId must be a non-empty string when provided",
        }),
      ],
    };
  }

  const effectiveHostModuleId = hostModuleId || ARCANE_AUTOMATION_MODULE_ID;

  // Stage 1: Parse DSL source (if provided)
  let definition = providedDefinition;
  if (dslSource !== undefined) {
    try {
      definition = parseDslSource(dslSource);
    } catch (error) {
      const classified = classifyCompilerError(error, "parse");
      return {
        ok: false,
        stage: classified.stage,
        diagnostics: classified.diagnostics,
      };
    }
  } else if (!definition || typeof definition !== "object" || Array.isArray(definition)) {
    return {
      ok: false,
      stage: "input",
      diagnostics: [
        createDiagnostic({
          stage: "input",
          path: "definition",
          code: "INVALID_DEFINITION",
          message: "definition must be a cleanRoomSpell(...) or cleanRoomFeature(...) object",
        }),
      ],
    };
  }

  // Stage 2: Clean-room schema validation & ValueExpression lowering
  let prepared;
  const contractKind = definition?.contract?.kind === "feat" ? "feat" : "spell";
  const effectiveRuleset =
    requestedRuleset
    ?? definition?.contract?.ruleset
    ?? (contractKind === "feat" ? "2024" : "2014");

  if (
    requestedRuleset !== undefined
    && definition?.contract
    && typeof definition.contract === "object"
    && !Array.isArray(definition.contract)
    && ALLOWED_RULESETS.includes(definition.contract.ruleset)
    && definition.contract.ruleset !== requestedRuleset
  ) {
    definition = {
      ...definition,
      contract: {
        ...definition.contract,
        ruleset: requestedRuleset,
      },
    };
  }

  try {
    const runtimeProfile = cleanRoomRuntimeProfile({ ruleset: effectiveRuleset });
    prepared = prepareCleanRoomFragments(definition, runtimeProfile);
  } catch (error) {
    const classified = classifyCompilerError(error, "schema");
    return {
      ok: false,
      stage: classified.stage,
      diagnostics: classified.diagnostics,
    };
  }

  // Synthesize or normalize contentItem after definition.id is validated
  const contentResult = buildEffectiveContentItem(contentItem, definition, {
    kind: contractKind,
    ruleset: effectiveRuleset,
  });
  if (!contentResult.ok) {
    return {
      ok: false,
      stage: "input",
      diagnostics: [contentResult.diagnostic],
    };
  }
  const resolvedContentItem = contentResult.item;

  // Stage 3: Semantic graph materialization & validation
  let graph;
  try {
    const emptyGraph = {
      schemaVersion: SPELL_AUTOMATION_SCHEMA_VERSION,
      id: definition.id,
      support: clone(definition.support),
      actions: [],
      artifacts: [],
      rules: [],
    };
    // compileSpellDefinition runs materializeFragments -> normalizeGraph -> validateSemanticGraph -> lowerSemanticGraph.
    // Split graph vs lowering so stage attribution ("graph" vs "lowering") is exact!
    const compiledGraphOnly = (() => {
      // Reuse compileSpellPlan below after explicit graph check so hashes match 100%!
      const actions = prepared.fragments.flatMap(f => clone(f.actions ?? []));
      const artifacts = prepared.fragments.flatMap(f => clone(f.artifacts ?? []));
      const rules = prepared.fragments.flatMap(f => clone(f.rules ?? []));
      // Check duplicate node IDs across fragments before normalizeGraph
      for (const [label, list] of [["action", actions], ["artifact", artifacts], ["rule", rules]]) {
        const seen = new Set();
        for (const node of list) {
          if (node?.id && seen.has(node.id)) {
            throw new Error(`Duplicate ${label} id ${node.id}`);
          }
          if (node?.id) seen.add(node.id);
        }
      }
      return normalizeGraph({
        ...emptyGraph,
        actions,
        artifacts,
        rules,
      });
    })();
    validateSemanticGraph(compiledGraphOnly, { throwOnError: true });
    graph = compiledGraphOnly;
  } catch (error) {
    const classified = classifyCompilerError(error, "graph");
    return {
      ok: false,
      stage: classified.stage,
      diagnostics: classified.diagnostics,
    };
  }

  // Stage 4: Lowering & Plan Construction
  let plan;
  try {
    lowerSemanticGraph(
      graph,
      {},
      {
        contract: definition.contract,
        definitionId: definition.id,
        script: definition.script,
      },
    );
    plan = compileSpellPlan(definition, { runtimeProfile: prepared.runtimeProfile });
  } catch (error) {
    const classified = classifyCompilerError(error, "lowering");
    return {
      ok: false,
      stage: classified.stage,
      diagnostics: classified.diagnostics,
    };
  }

  // Stage 5: Content Binding & Foundry v13 Item Emission
  try {
    const compilation = bindSpellPlan(resolvedContentItem, plan, {
      hostModuleId: effectiveHostModuleId,
      documentIdentity: extractCleanRoomDocumentIdentity(resolvedContentItem),
      packaging: extractCleanRoomPackaging(resolvedContentItem, {
        hostModuleId: effectiveHostModuleId,
      }),
    });
    const item = emitSpellAutomationItem(resolvedContentItem, compilation, {
      hostModuleId: effectiveHostModuleId,
      documentUuid,
    });
    mergeExtraContentFlags(item, contentResult.extraFlags, effectiveHostModuleId);
    return {
      ok: true,
      item,
      compilation,
      summary: {
        id: compilation.definitionId,
        kind: contractKind,
        ruleset: compilation.contract?.ruleset ?? effectiveRuleset,
        activitiesCount: Object.keys(item.system?.activities ?? {}).length,
        effectsCount: (item.effects ?? []).length,
        runtimeRulesCount: (compilation.projection?.runtimeRules ?? []).length,
        supportLevel: compilation.support?.level ?? "full",
      },
    };
  } catch (error) {
    const classified = classifyCompilerError(error, "emission");
    return {
      ok: false,
      stage: classified.stage,
      diagnostics: classified.diagnostics,
    };
  }
}
