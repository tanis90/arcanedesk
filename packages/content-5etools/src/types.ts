export type Ruleset = "2014" | "2024";

export interface FetchOptions {
  baseUrls?: string[];
  cacheDir?: string;
  cacheTtlMs?: number;
  timeoutMs?: number;
  fetchImpl?: typeof fetch;
  signal?: AbortSignal;
}

export type ContentKind = "class" | "subclass" | "spell";

export interface ContentIndexClassEntry {
  id: string;
  kind: "class";
  identifier: string;
  en: string;
  zh: string;
  s: string;
  r: Ruleset;
}

export interface ContentIndexSubclassEntry {
  id: string;
  kind: "subclass";
  identifier: string;
  cls: string;
  en: string;
  enShort?: string;
  zh: string;
  zhShort?: string;
  s: string;
  cs: string;
  r: Ruleset;
}

export interface ContentIndexSpellEntry {
  id: string;
  kind: "spell";
  identifier: string;
  en: string;
  zh: string;
  s: string;
  r: Ruleset;
  lv: number;
  sch: string;
  cls?: string[];
}

export type ContentIndexEntry =
  | ContentIndexClassEntry
  | ContentIndexSubclassEntry
  | ContentIndexSpellEntry;

export interface Search5eContentInput {
  kind: ContentKind;
  query?: string;
  className?: string;
  ruleset?: Ruleset;
  source?: string;
  limit?: number;
}

export interface Search5eContentHit {
  kind: ContentKind;
  identifier: string;
  name: string;
  enName: string;
  zhName?: string;
  source: string;
  ruleset: Ruleset;
  className?: string;
  classIdentifier?: string;
  level?: number;
  school?: string;
  shortName?: string;
  enShortName?: string;
  spellClasses?: string[];
}

export interface Search5eContentResult {
  kind: string;
  total: number;
  results: any[];
}

export interface Fetch5eSpellInput {
  name: string;
  source?: string;
  ruleset?: Ruleset;
}

export interface Fetched5eSpell {
  rawSpell: any;
  identifier: string;
  enName: string;
  zhName?: string;
  source: string;
  ruleset: Ruleset;
  spellClasses: string[];
  origin: string;
  fellBackToEnglish: boolean;
}

export interface Fetch5eClassBundleInput {
  className: string;
  subclassNames?: string[];
  ruleset?: Ruleset;
  maxLevel?: number;
  includeSpells?: boolean;
  includeAllSubclasses?: boolean;
  includeVariants?: boolean;
}

export interface ResolvedFeatureSummary {
  identifier: string;
  baseIdentifier: string;
  name: string;
  enName: string;
  zhName?: string;
  source: string;
  page?: number;
  level: number;
  isSubclass: boolean;
  subclassIdentifier?: string;
  subclassName?: string;
  gainSubclassFeature?: boolean;
  isAsi?: boolean;
  consumes?: {
    name: string;
    enName?: string;
    targetIdentifier: string;
    amount?: number;
  };
  activationHint?: "action" | "bonus" | "reaction" | "minute" | "hour" | "special" | "";
  usesHint?: {
    max: string;
    per: "sr" | "lr" | "day" | "";
  };
  plainText: string;
  htmlDescription: string;
  rawFeature: any;
}

export interface SubclassAdditionalSpellGroup {
  level: number;
  spellIdentifiers: string[];
  preparation: "always" | "prepared";
}

export interface ResolvedSubclassBundle {
  identifier: string;
  classIdentifier: string;
  name: string;
  shortName: string;
  enName: string;
  zhName?: string;
  source: string;
  ruleset: Ruleset;
  casterProgression?: string;
  spellcastingAbility?: string;
  additionalSpellGroups: SubclassAdditionalSpellGroup[];
  features: ResolvedFeatureSummary[];
  rawSubclass: any;
}

export interface Fetched5eClassBundle {
  classIdentifier: string;
  name: string;
  enName: string;
  zhName?: string;
  source: string;
  ruleset: Ruleset;
  maxLevel: number;
  subclassUnlockLevel: number | null;
  subclassHeaderTitle?: string;
  asiLevels: number[];
  rawClass: any;
  classFeatures: ResolvedFeatureSummary[];
  subclasses: ResolvedSubclassBundle[];
  features: ResolvedFeatureSummary[];
  spells: Fetched5eSpell[];
  origin: string;
  fellBackToEnglish: boolean;
}

export interface Compile5eSpellOptions {
  moduleId: string;
  spellClasses?: string[];
  ruleset?: Ruleset;
  idSeed?: string;
}

export interface Compile5eClassBundleOptions {
  moduleId: string;
  featureOverrides?: Record<string, Record<string, unknown>>;
  spellOverrides?: Record<string, Record<string, unknown>>;
}

export interface CompiledClassBundleSummary {
  moduleId: string;
  ruleset: Ruleset;
  classIdentifier: string;
  className: string;
  maxLevel: number;
  subclassIdentifiers: string[];
  asiLevels: number[];
  subclassUnlockLevel: number | null;
  counts: {
    classes: number;
    subclasses: number;
    classfeatures: number;
    spells: number;
    feats: number;
  };
  overriddenFeatures: string[];
  overriddenSpells: string[];
}

export interface CompiledClassBundleResult {
  moduleId: string;
  ruleset: Ruleset;
  packs: {
    classes: Record<string, unknown>[];
    subclasses: Record<string, unknown>[];
    classfeatures: Record<string, unknown>[];
    spells: Record<string, unknown>[];
    feats?: Record<string, unknown>[];
  };
  summary: CompiledClassBundleSummary;
}

export interface BuildFoundryModuleZipInput {
  moduleId: string;
  title: string;
  version?: string;
  description?: string;
  packs: Record<string, Record<string, unknown>[]>;
  outputZipPath: string;
}

export interface BuildFoundryModuleZipResult {
  zipPath: string;
  byteLength: number;
  moduleId: string;
  packCounts: Record<string, number>;
  totalDocuments: number;
}
