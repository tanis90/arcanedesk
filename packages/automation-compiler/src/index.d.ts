import type {
  CleanRoomDefinition,
  FeatureContract,
  Ruleset,
  SpellContract,
  SupportLevel,
} from "./dsl.js";

export type {
  CleanRoomDefinition,
  FeatureContract,
  Ruleset,
  SpellContract,
  SupportLevel,
} from "./dsl.js";

export type CompilationStage =
  | "input"
  | "parse"
  | "schema"
  | "graph"
  | "lowering"
  | "emission";

export interface AutomationDiagnostic {
  stage: CompilationStage;
  path: string;
  code: string;
  message: string;
  didYouMean?: string | undefined;
  allowedValues?: string[] | undefined;
  fixHint?: string | undefined;
}

export interface AutomationCompilationSummary {
  id: string;
  kind: "spell" | "feat";
  ruleset: Ruleset;
  activitiesCount: number;
  effectsCount: number;
  runtimeRulesCount: number;
  supportLevel: SupportLevel;
}

export interface EmittedFoundryItem {
  _id: string;
  name: string;
  type: "spell" | "feat";
  img: string;
  system: {
    identifier: string;
    activities: Record<string, Record<string, unknown>>;
    [key: string]: unknown;
  };
  effects: Array<{
    _id: string;
    name: string;
    transfer: boolean;
    changes: Array<{
      key: string;
      mode: number;
      value: string;
      priority: number | null;
    }>;
    flags: Record<string, unknown>;
    [key: string]: unknown;
  }>;
  flags: Record<string, Record<string, unknown>>;
  [key: string]: unknown;
}

export interface CompileAutomationInput {
  dslSource?: string | undefined;
  definition?: Record<string, unknown> | undefined;
  contentItem?: Record<string, unknown> | undefined;
  hostModuleId?: string | undefined;
  documentUuid?: string | undefined;
  ruleset?: Ruleset | undefined;
}

export interface CompileAutomationSuccess {
  ok: true;
  item: EmittedFoundryItem;
  compilation: Record<string, unknown>;
  summary: AutomationCompilationSummary;
}

export interface CompileAutomationFailure {
  ok: false;
  stage: CompilationStage;
  diagnostics: AutomationDiagnostic[];
}

export type CompileAutomationResult =
  | CompileAutomationSuccess
  | CompileAutomationFailure;

export interface DslPrimitivesReference {
  packageVersion: string;
  compilerVersion: string;
  schemaVersion: number;
  entrypoints: Record<string, string>;
  contracts: Record<string, string>;
  graph: Record<string, string>;
  operationSignatures: Record<string, string>;
  consumption: Record<string, string>;
  targets: string[];
  valueExpressions: Record<string, string>;
  lifecycles: string[];
  artifacts: string[];
  modifiers: string[];
  operations: string[];
  triggers: string[];
  dslFunctions: string[];
  enums: {
    rulesets: string[];
    schools: string[];
    abilities: string[];
    skills: string[];
    activations: string[];
    damageTypes: string[];
    healingTypes: string[];
    conditions: string[];
    creatureTypes: string[];
    durationUnits: string[];
    saveOutcomes: string[];
    saveDcCalculations: string[];
    attackSources: string[];
    attackClassifications: string[];
    attackRanges: string[];
    featureTypes: string[];
    recoveryPeriods: string[];
    consumeResources: string[];
    supportLevels: string[];
    movementModes: string[];
    senseRanges: string[];
    blockedActionKinds: string[];
    triggerOutcomes: string[];
  };
}

export declare class DslParseError extends Error {
  stage: CompilationStage;
  code: string;
  path: string;
  diagnostics: AutomationDiagnostic[];
  constructor(diagnostic: AutomationDiagnostic);
}

export const SPELL_AUTOMATION_SCHEMA_VERSION: 1;
export const SPELL_AUTOMATION_COMPILER_VERSION: string;
export const SPELL_AUTOMATION_RUNTIME_PROFILE_VERSION: 1;
export const CLEAN_ROOM_SPELL_SCHEMA_VERSION: 1;
export const ARCANE_AUTOMATION_MODULE_ID: "arcane-dnd5e-2014-automation";
export const ARCANE_DND5E_2014_RUNTIME_PROFILE: Record<string, unknown>;
export const ARCANE_DND5E_2024_RUNTIME_PROFILE: Record<string, unknown>;

export function compileAutomationDsl(input: CompileAutomationInput): CompileAutomationResult;
export function parseDslSource(dslSource: string): CleanRoomDefinition<SpellContract | FeatureContract>;
export function listDslPrimitivesReference(): DslPrimitivesReference;

// Lower-level compiler, emitter, and contract APIs
export function compileSpellPlan(
  definition: Record<string, unknown>,
  options?: { runtimeProfile?: Record<string, unknown> | undefined },
): Record<string, unknown>;
export function bindSpellPlan(
  item: Record<string, unknown>,
  plan: Record<string, unknown>,
  options?: {
    documentIdentity?: Record<string, unknown> | undefined;
    packaging?: Record<string, unknown> | undefined;
    resourceBindings?: Record<string, unknown> | undefined;
    hostModuleId?: string | undefined;
  },
): Record<string, unknown>;
export function compileSpellAutomation(
  item: Record<string, unknown>,
  definition: Record<string, unknown>,
  options?: {
    runtimeProfile?: Record<string, unknown> | undefined;
    documentIdentity?: Record<string, unknown> | undefined;
    packaging?: Record<string, unknown> | undefined;
    hostModuleId?: string | undefined;
  },
): Record<string, unknown>;
export function compileSpellDefinition(
  definition: Record<string, unknown>,
  options?: { liftedGraph?: Record<string, unknown> | null | undefined },
): Record<string, unknown>;
export function composeSpellItem(
  contentItem: Record<string, unknown>,
  definition: Record<string, unknown>,
  options?: Record<string, unknown>,
): { item: EmittedFoundryItem; compilation: Record<string, unknown> };
export function emitSpellAutomationItem(
  sourceItem: Record<string, unknown>,
  compilation: Record<string, unknown>,
  options?: {
    profile?: Record<string, unknown> | undefined;
    moduleId?: string | undefined;
    hostModuleId?: string | undefined;
    documentUuid?: string | undefined;
  },
): EmittedFoundryItem;
export function assertEmittedSpellItem(
  item: Record<string, unknown>,
  compilation: Record<string, unknown>,
  options?: { hostModuleId?: string | undefined; moduleId?: string | undefined },
): true;
export function assertCleanRoomDefinition(definition: Record<string, unknown>): true;
export function prepareCleanRoomFragments(
  definition: Record<string, unknown>,
  runtimeProfile?: Record<string, unknown>,
): { fragments: Record<string, unknown>[]; runtimeProfile: Record<string, unknown> };
export function cleanRoomRuntimeProfile(profile?: Record<string, unknown>): Record<string, unknown>;
export function cleanRoomSemanticSource(definition: Record<string, unknown>): Record<string, unknown>;
export function resolveSpellAutomationRuntimeProfile(profile?: Record<string, unknown>): Record<string, unknown>;
export function describeSpellRequirements(plan: Record<string, unknown>): Record<string, unknown>;
export function checkSpellBindings(
  plan: Record<string, unknown>,
  bindings: Record<string, unknown>,
  documentId: string,
): { valid: boolean; errors: Record<string, unknown>[]; requirements: Record<string, unknown> };
export function summonProfileUuid(
  profile: Record<string, unknown>,
  bindings: Record<string, unknown> | undefined,
  legacyModuleId: string,
): string;
export function blankSpellItem(options?: Record<string, unknown>): EmittedFoundryItem;
export function blankFeatureItem(options?: Record<string, unknown>): EmittedFoundryItem;
export function blankActivity(
  type?: string,
  options?: { runtimeProfile?: Record<string, unknown> | undefined },
): Record<string, unknown>;
export function blankActiveEffect(type?: string): Record<string, unknown>;
export function stableFoundryId(...parts: unknown[]): string;
export function hashString(value: string): string;
export function semanticHash(value: unknown): string;
export function stableStringify(value: unknown, spaces?: number): string;
export function sanitizeCleanRoomPlainText(value: unknown): string;
export function sanitizeCleanRoomRichText(value: unknown): string;
export function normalizeCleanRoomOwnership(ownership: unknown): Record<string, number>;
export function extractCleanRoomDocumentIdentity(item: Record<string, unknown>): Record<string, unknown>;
export function extractCleanRoomPackaging(
  item: Record<string, unknown>,
  options?: { hostModuleId?: string | undefined },
): Record<string, unknown>;
export function normalizeCleanRoomPackaging(
  packaging?: Record<string, unknown>,
  options?: { hostModuleId?: string | undefined },
): Record<string, unknown>;
export function importCleanRoomContent(
  sourceItem: Record<string, unknown>,
  reference: Record<string, unknown>,
  options?: { hostModuleId?: string | undefined; isFeature?: boolean | undefined },
): Record<string, unknown>;
export function cleanRoomExecutableItemSnapshot(
  item: Record<string, unknown>,
  options?: { documentUuid?: string | undefined; hostModuleId?: string | undefined },
): Record<string, unknown>;
export function compiledSpellItemSnapshot(
  item: Record<string, unknown>,
  options?: { hostModuleId?: string | undefined },
): Record<string, unknown>;
export function createCompiledSpellSnapshot(items: Record<string, unknown>[]): Record<string, unknown>;
export function levenshteinDistance(left: string, right: string): number;
export function suggestClosest(
  input: string,
  candidates: readonly string[],
  options?: { aliases?: Record<string, string> | undefined; maxDistance?: number | undefined },
): string | undefined;
