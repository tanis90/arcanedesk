export {
  deterministicId,
  FOUNDRY_ID_RE,
  MODULE_SLUG_RE,
  toSlugIdentifier,
} from "./ids.js";

export {
  ALL_SKILL_TRAITS,
  CANONICAL_CLASSES,
  DAMAGE_TYPE_MAP,
  inferRulesetFromRecord,
  lookupCanonicalClass,
  mapAbilityKey,
  mapArmorToTrait,
  mapCasterProgression,
  mapSkillToTrait,
  mapSpellSchool,
  mapToolEntry,
  mapWeaponToTrait,
  matchesRuleset,
  maxSpellSlotLevelForProgression,
  resolveClassIdentifier,
  SKILL_NAME_TO_KEY,
  SPELL_SCHOOL_MAP,
} from "./mappings.js";

export {
  getContentIndex,
  rankFeatIndexEntries,
  rankRuleIndexEntries,
  resolveClassIndexEntry,
  resolveSpellIndexEntry,
  resolveSubclassIndexEntry,
  searchLocalContentIndex,
} from "./content-index.js";

export {
  flattenEntriesToText,
  format5eInlineTags,
  renderEntriesToHtml,
  renderEntriesToPlainText,
  stripTags,
} from "./tags.js";

export {
  DEFAULT_BASE_URLS,
  fetch5eClassBundle,
  fetch5eFeat,
  fetch5eRule,
  fetch5eSpell,
  search5eContent,
} from "./fetcher.js";

export {
  compile5eSpellToItem,
  createNonBlockingMidiProperties,
  mergeCompiledItemOverride,
} from "./spell-compiler.js";

export { compile5eClassBundleToPackDocs } from "./class-compiler.js";

export {
  buildFoundryModuleZip,
  encodePackLevelDbRecords,
} from "./pack-builder.js";

export type {
  BuildFoundryModuleZipInput,
  BuildFoundryModuleZipResult,
  Compile5eClassBundleOptions,
  Compile5eSpellOptions,
  CompiledClassBundleResult,
  CompiledClassBundleSummary,
  ContentIndexClassEntry,
  ContentIndexEntry,
  ContentIndexFeatEntry,
  ContentIndexRuleEntry,
  ContentIndexSpellEntry,
  ContentIndexSubclassEntry,
  ContentKind,
  ContentSearchKind,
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
  RuleCategory,
  RuleLocator,
  Ruleset,
  RulesetFilter,
  Search5eContentHit,
  Search5eContentInput,
  Search5eContentResult,
  SubclassAdditionalSpellGroup,
} from "./types.js";
