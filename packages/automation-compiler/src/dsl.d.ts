export type Ruleset = "2014" | "2024";
export type SpellSchool = "abj" | "con" | "div" | "enc" | "evo" | "ill" | "nec" | "trs";
export type AbilityId = "str" | "dex" | "con" | "int" | "wis" | "cha";
export type SkillId =
  | "acr" | "ani" | "arc" | "ath" | "dec" | "his"
  | "ins" | "itm" | "inv" | "med" | "nat" | "prc"
  | "prf" | "per" | "rel" | "slt" | "ste" | "sur";
export type ConditionId =
  | "blinded" | "charmed" | "deafened" | "exhaustion" | "frightened"
  | "grappled" | "incapacitated" | "invisible" | "paralyzed" | "petrified"
  | "poisoned" | "prone" | "restrained" | "stunned" | "unconscious";
export type CreatureTypeId =
  | "aberration" | "beast" | "celestial" | "construct" | "dragon"
  | "elemental" | "fey" | "fiend" | "giant" | "humanoid"
  | "monstrosity" | "ooze" | "plant" | "undead";
export type DamageType =
  | "acid" | "bludgeoning" | "cold" | "fire" | "force"
  | "lightning" | "necrotic" | "piercing" | "poison"
  | "psychic" | "radiant" | "slashing" | "thunder";
export type HealingType = "healing" | "temphp";
export type ActivationType =
  | "action" | "bonus" | "reaction" | "minute"
  | "hour" | "day" | "special" | "none";
export type DurationUnit = "seconds" | "rounds" | "minutes" | "hours" | "days";
export type MovementMode = "burrow" | "climb" | "fly" | "swim" | "walk";
export type SenseRange = "blindsight" | "darkvision" | "tremorsense" | "truesight";
export type BlockedActionKind = "attack" | "spell" | "reaction" | "action";
export type SupportLevel = "full" | "simplified" | "marker-only" | "manual";
export type FeatureTypeValue =
  | "class" | "feat" | "race" | "background"
  | "monster" | "supernaturalGift" | "";
export type RecoveryPeriod = "sr" | "lr" | "day" | "dawn" | "dusk";

export interface DslPrimitiveNode {
  primitive: string;
  type?: string | undefined;
  [key: string]: unknown;
}

export interface ValueExpression extends DslPrimitiveNode {
  primitive: "value-expression";
  type: string;
}

export interface LifecycleNode extends DslPrimitiveNode {
  primitive: "lifecycle";
  type: string;
}

export interface LifetimeContract {
  primitive: "spell-lifetime";
  duration: LifecycleNode;
  concentration: boolean;
}

export interface ContentReference {
  schemaVersion: number;
  source: "dnd5e-item";
  identifier: string;
  fields: string[];
}

export interface SpellContractOptions {
  ruleset?: Ruleset | undefined;
  level: number;
  school: SpellSchool;
  components?: {
    verbal?: boolean | undefined;
    somatic?: boolean | undefined;
    material?: boolean | undefined;
  } | undefined;
  material?: {
    cost?: number | undefined;
    consumed?: boolean | undefined;
  } | undefined;
  ritual?: boolean | undefined;
  lifetime?: LifetimeContract | undefined;
  primaryActionId?: string | undefined;
}

export interface SpellContract {
  schemaVersion: number;
  ruleset: Ruleset;
  level: number;
  school: SpellSchool;
  components: {
    verbal: boolean;
    somatic: boolean;
    material: boolean;
  };
  material: {
    cost: number;
    consumed: boolean;
  };
  ritual: boolean;
  lifetime: LifetimeContract;
  primaryActionId: string;
}

export interface FeatureUsesRecoveryEntry {
  period: RecoveryPeriod;
  type?: "recoverAll" | undefined;
}

export interface FeatureUsesContract {
  max: number | string | ValueExpression;
  recovery: FeatureUsesRecoveryEntry[];
}

export interface FeatureContractOptions {
  ruleset?: Ruleset | undefined;
  featureType?: {
    value?: FeatureTypeValue | undefined;
    subtype?: string | undefined;
  } | undefined;
  prerequisites?: {
    level?: number | null | undefined;
    repeatable?: boolean | undefined;
  } | undefined;
  properties?: string[] | undefined;
  uses?: FeatureUsesContract | null | undefined;
  lifetime?: LifetimeContract | undefined;
  primaryActionId?: string | null | undefined;
  requirements?: string | undefined;
}

export interface FeatureContract {
  schemaVersion: number;
  kind: "feat";
  ruleset: Ruleset;
  featureType: {
    value: FeatureTypeValue;
    subtype: string;
  };
  prerequisites: {
    level: number | null;
    repeatable: boolean;
  };
  properties: string[];
  uses: FeatureUsesContract | null;
  lifetime: LifetimeContract;
  primaryActionId: string | null;
  requirements: string;
}

export interface SupportContract {
  level?: SupportLevel | undefined;
  omissions?: string[] | undefined;
}

export interface GraphFragment {
  id?: string | undefined;
  provides?: string[] | undefined;
  requires?: string[] | undefined;
  actions?: Record<string, unknown>[] | undefined;
  artifacts?: Record<string, unknown>[] | undefined;
  rules?: Record<string, unknown>[] | undefined;
  mutations?: Record<string, unknown>[] | undefined;
}

export interface CleanRoomDefinition<TContract = SpellContract | FeatureContract> {
  schemaVersion: number;
  id: string;
  sourceMode: "explicit" | "lift";
  support: {
    level: SupportLevel;
    omissions: string[];
  };
  contract: TContract;
  content: ContentReference;
  fragments: GraphFragment[];
  emission: {
    mode: "clean-room";
    contentVersion?: number | undefined;
    [key: string]: unknown;
  };
  acceptance?: Record<string, unknown> | undefined;
  script?: Record<string, unknown> | undefined;
}

export interface CleanRoomSpellInput {
  id: string;
  contract: SpellContract;
  content?: ContentReference | undefined;
  support?: SupportContract | undefined;
  fragments?: GraphFragment[] | undefined;
  emission?: Record<string, unknown> | undefined;
  accepted?: Record<string, unknown> | undefined;
  script?: Record<string, unknown> | undefined;
}

export interface CleanRoomFeatureInput {
  id: string;
  contract: FeatureContract;
  content?: ContentReference | undefined;
  support?: SupportContract | undefined;
  fragments?: GraphFragment[] | undefined;
  emission?: Record<string, unknown> | undefined;
  accepted?: Record<string, unknown> | undefined;
  script?: Record<string, unknown> | undefined;
}

export const CLEAN_ROOM_SPELL_SCHEMA_VERSION: 1;

// Entrypoints & Contracts
export function cleanRoomSpell(input: CleanRoomSpellInput): CleanRoomDefinition<SpellContract>;
export function cleanRoomFeature(input: CleanRoomFeatureInput): CleanRoomDefinition<FeatureContract>;
export function spellContract(options: SpellContractOptions): SpellContract;
export function featureContract(options?: FeatureContractOptions): FeatureContract;
export function spellLifetime(
  durationValue?: LifecycleNode,
  options?: { concentration?: boolean | undefined },
): LifetimeContract;
export function featureLifetime(
  durationValue?: LifecycleNode,
  options?: { concentration?: boolean | undefined },
): LifetimeContract;
export function concentration(durationValue: LifecycleNode): LifetimeContract;
export function contentRef(
  identifier: string,
  options?: { fields?: readonly string[] | undefined },
): ContentReference;
export function defineSpell(options: Record<string, unknown>): Record<string, unknown>;
export function explicitSpell(options: Record<string, unknown>): Record<string, unknown>;
export function liftedSpell(options: Record<string, unknown>): Record<string, unknown>;
export function acceptance(
  source: string,
  invariants: string[],
  options?: { status?: string | undefined },
): Record<string, unknown>;
export function compilerAcceptance(source: string, invariants: string[]): Record<string, unknown>;

// Graph Primitives
export function graphFragment(options?: GraphFragment): GraphFragment;
export function activation(type?: ActivationType, cost?: number): { type: ActivationType; cost: number };
export function action(value: Record<string, unknown>): DslPrimitiveNode;
export function publicAction(
  id: string,
  name: string,
  options?: {
    activationType?: ActivationType | undefined;
    delivery?: "standalone" | "declared-rider" | undefined;
    parameters?: DslPrimitiveNode[] | undefined;
    availableWhen?: Record<string, unknown>[] | undefined;
    defaultTargetSelection?: DslPrimitiveNode | undefined;
    resolution?: DslPrimitiveNode | undefined;
  },
): DslPrimitiveNode;
export function rule(value: {
  id: string;
  on: DslPrimitiveNode;
  when?: DslPrimitiveNode[] | undefined;
  targets?: DslPrimitiveNode[] | undefined;
  do?: DslPrimitiveNode[] | undefined;
}): DslPrimitiveNode;
export function trigger(type: string, value?: Record<string, unknown>): DslPrimitiveNode;
export function predicate(type: string, value?: Record<string, unknown>): DslPrimitiveNode;
export function operation(type: string, value?: Record<string, unknown>): DslPrimitiveNode;
export function artifact(value: Record<string, unknown>): DslPrimitiveNode;
export function lifecycle(type: string, value?: Record<string, unknown>): LifecycleNode;
export function targetQuery(value: Record<string, unknown>): DslPrimitiveNode;
export function replaceNode(
  kind: string,
  id: string,
  expected: Record<string, unknown>,
  next: Record<string, unknown>,
): DslPrimitiveNode;
export function removeNode(
  kind: string,
  id: string,
  reason: string,
  expected?: Record<string, unknown>,
): DslPrimitiveNode;

// Resource Consumption
export function consume(id?: string, timing?: "on-use" | "on-hit"): DslPrimitiveNode;
export function consumeUses(
  amount?: number | ValueExpression,
  options?: {
    id?: string | undefined;
    resource?: "item-uses" | "activity-uses" | undefined;
  },
): DslPrimitiveNode;

// Targets & Availability
export function self(id?: string): DslPrimitiveNode;
export function selected(
  id: string,
  options?: {
    max?: number | "any" | ValueExpression | undefined;
    min?: number | ValueExpression | undefined;
    range?: number | null | undefined;
    units?: "ft" | "mi" | "self" | "touch" | "spec" | undefined;
    kind?: string | undefined;
    predicates?: DslPrimitiveNode[] | undefined;
  },
): DslPrimitiveNode;
export function placedTemplate(
  id: string,
  options: {
    type: string;
    size: number | ValueExpression;
    width?: number | ValueExpression | null | undefined;
    height?: number | ValueExpression | null | undefined;
    range: number | null;
    rangeUnits?: "ft" | "mi" | "self" | "touch" | "spec" | undefined;
    kind?: string | undefined;
    evaluation?: "snapshot" | "live" | undefined;
    predicates?: DslPrimitiveNode[] | undefined;
  },
): DslPrimitiveNode;
export function placedPoint(id: string, range: number): DslPrimitiveNode;
export function eventTarget(id: string, predicates?: DslPrimitiveNode[]): DslPrimitiveNode;
export function eventNeighborhood(
  id: string,
  options: {
    anchor?: "target" | undefined;
    radius: number;
    units?: "ft" | "mi" | undefined;
    includeAnchor?: boolean | undefined;
    kind?: string | undefined;
  },
): DslPrimitiveNode;
export function zoneMembers(id: string, zoneId: string, predicates?: DslPrimitiveNode[]): DslPrimitiveNode;
export function ownedItem(
  id: string,
  options: {
    itemType: string;
    equipped: boolean;
    magical?: boolean | undefined;
    attackRange?: "melee" | undefined;
    baseItems?: string[] | undefined;
    selection?: "first-stable" | undefined;
  },
): DslPrimitiveNode;
export function defaultTargetSelection(options: {
  cardinality?: "any" | undefined;
  polarity: "helpful" | "harmful";
  targetPolicy: "same-disposition-all" | "opposing-disposition-all";
  timing?: "cast" | undefined;
  includeSelf?: boolean | undefined;
  requiresTargetCanSeeSource?: boolean | undefined;
}): DslPrimitiveNode;
export function excludeSource(): DslPrimitiveNode;
export function pairwiseWithinDistance(
  distance: number,
  options?: { units?: "ft" | undefined },
): DslPrimitiveNode;
export function temporaryHitPointsFromArtifact(
  artifactId: string,
  options?: { subject?: string | undefined },
): DslPrimitiveNode;
export function requiresSourceArtifact(artifactId: string): Record<string, unknown>;
export function consumesSourceArtifact(artifactId: string): Record<string, unknown>;

// Lifecycles
export function instant(): LifecycleNode;
export function duration(value: number, units: DurationUnit): LifecycleNode;
export function durationSeconds(value: number): LifecycleNode;
export function whileSpellActive(): LifecycleNode;
export function whileFeatureActive(): LifecycleNode;
export function whileArtifact(artifactId: string): LifecycleNode;
export function firstOf(...values: LifecycleNode[]): LifecycleNode;
export function manual(): LifecycleNode;
export function untilTrigger(triggerValue: DslPrimitiveNode): LifecycleNode;

// Value Expressions (Spells & Features)
export function constant(value: number): ValueExpression;
export function dice(count: number, faces: number): ValueExpression;
export function add(...terms: Array<ValueExpression | ValueExpression[]>): ValueExpression;
export function multiply(...factors: Array<ValueExpression | ValueExpression[]>): ValueExpression;
export function roundDown(value: ValueExpression): ValueExpression;
export function tiers(
  entries: Array<{ minimum: number; value: ValueExpression }>,
  selector?: ValueExpression,
): ValueExpression;
export function perSlotAboveBase(base: ValueExpression, increment: ValueExpression): ValueExpression;
export function cantripProgression(base: ValueExpression, increment: ValueExpression): ValueExpression;
export function castLevel(): ValueExpression;
export function levelsAboveBase(): ValueExpression;
export function spellcastingModifier(): ValueExpression;
export function proficiencyBonus(): ValueExpression;
export function abilityModifier(ability: AbilityId): ValueExpression;
export function characterLevel(): ValueExpression;
export function classLevel(classId: string): ValueExpression;
export function scaleValue(classId: string, scaleId: string): ValueExpression;
export function spellAttackBonus(): ValueExpression;
export function spellSaveDc(): ValueExpression;
export function actualDamage(): ValueExpression;
export function operationResult(
  operationId: string,
  options?: { value?: "rolled-amount" | undefined },
): ValueExpression;
export function independentProjectiles(
  count: ValueExpression,
  options?: {
    allocation?: "optional-explicit" | undefined;
    defaultTarget?: "concentrate" | undefined;
  },
): DslPrimitiveNode;

// Parameters & Scripts
export function parameterValue(id: string): DslPrimitiveNode;
export function enumParameter(
  id: string,
  values: string[],
  options?: { labels?: Record<string, string> | undefined },
): DslPrimitiveNode;
export function requiredEnumSelection(
  id: string,
  values: string[],
  options?: { labels?: Record<string, string> | undefined },
): DslPrimitiveNode;
export function parentPrimaryDamageType(): "parent-primary";
export function spellScriptHandler(
  id: string,
  event: string,
  options?: Record<string, unknown>,
): Record<string, unknown>;
export function spellScript(
  id: string,
  options?: { version?: number | undefined; handlers?: Record<string, unknown>[] | undefined },
): Record<string, unknown>;

// Artifacts
export function cleanRoomEffect(
  id: string,
  options?: {
    host?: "actor" | "item" | undefined;
    scope?: "source" | "target" | "source-target" | "source-item" | "cast-target" | undefined;
    identityKeys?: string[] | undefined;
    reapply?: "replace" | "stack" | undefined;
    name?: string | undefined;
    img?: string | undefined;
    markerOnly?: boolean | undefined;
    disabled?: boolean | undefined;
    transfer?: boolean | undefined;
    modifiers?: DslPrimitiveNode[] | undefined;
    sourceTermination?: DslPrimitiveNode | undefined;
    outcomeRace?: DslPrimitiveNode | undefined;
    lifecycle?: LifecycleNode | undefined;
  },
): DslPrimitiveNode;
export function cleanRoomFollowingAura(
  id: string,
  options: {
    sourceArtifactId: string;
    radius: number;
    units?: "ft" | undefined;
    recipientPolicy: "same-disposition" | "opposing-disposition" | "all";
    includeSelf: boolean;
    color?: string | undefined;
    opacity?: number | undefined;
  },
): DslPrimitiveNode;
export function cleanRoomRangeIndicator(
  id: string,
  options: {
    sourceArtifactId: string;
    radius: number;
    units?: "ft" | undefined;
    color?: string | undefined;
    opacity?: number | undefined;
  },
): DslPrimitiveNode;
export function castOriginStaticMarker(
  id: string,
  options: {
    sourceArtifactId: string;
    radius: number | ValueExpression;
    units?: "ft" | undefined;
    color?: string | undefined;
    opacity?: number | undefined;
  },
): DslPrimitiveNode;
export function cleanRoomWeaponEnchantment(
  id: string,
  options: {
    name?: string | undefined;
    img?: string | undefined;
    modifiers: DslPrimitiveNode[];
    lifecycle: LifecycleNode;
  },
): DslPrimitiveNode;
export function cleanRoomSummonedEntity(
  id: string,
  options: Record<string, unknown>,
): DslPrimitiveNode;
export function nativeSummonControl(options: {
  duration: LifecycleNode;
  expiry: string;
}): DslPrimitiveNode;
export function endSourceWhenLastDependentEnds(): DslPrimitiveNode;
export function outcomeRace(options: Record<string, unknown>): DslPrimitiveNode;
export function sourceConcentration(id: string, seconds: number): DslPrimitiveNode;
export function effectArtifact(
  id: string,
  options?: {
    scope?: "source" | "target" | "source-target" | undefined;
    state?: Record<string, unknown> | undefined;
    lifecycle?: LifecycleNode | undefined;
  },
): DslPrimitiveNode;

// Selectors & Modifiers
export function allAttackRolls(): DslPrimitiveNode;
export function allAbilityChecks(): DslPrimitiveNode;
export function allSavingThrows(): DslPrimitiveNode;
export function abilitySavingThrows(abilities: AbilityId | AbilityId[]): DslPrimitiveNode;
export function allWeaponHits(): DslPrimitiveNode;

export function bonus(selector: DslPrimitiveNode, value: ValueExpression): DslPrimitiveNode;
export function optionalRollBonus(
  selector: DslPrimitiveNode,
  value: ValueExpression,
  options?: { uses?: number | undefined; label: string },
): DslPrimitiveNode;
export function grantArmorClassBonus(value: ValueExpression): DslPrimitiveNode;
export function grantSkillCheckBonus(skill: SkillId, value: ValueExpression): DslPrimitiveNode;
export function grantSkillCheckDisadvantage(skill: SkillId): DslPrimitiveNode;
export function grantStatus(status: string): DslPrimitiveNode;
export function grantConditionImmunity(condition: ConditionId): DslPrimitiveNode;
export function grantDamageImmunity(damageType: DamageType): DslPrimitiveNode;
export function setMovement(movement: MovementMode, value: ValueExpression): DslPrimitiveNode;
export function increaseMovement(movement: MovementMode, value: ValueExpression): DslPrimitiveNode;
export function minimumMovement(movement: MovementMode, value: ValueExpression): DslPrimitiveNode;
export function minimumSenseRange(sense: SenseRange, value: ValueExpression): DslPrimitiveNode;
export function minimumTokenLight(bright: ValueExpression, dim: ValueExpression): DslPrimitiveNode;
export function setAllMovement(value: ValueExpression): DslPrimitiveNode;
export function increaseAllMovement(value: ValueExpression): DslPrimitiveNode;
export function decreaseAllMovement(value: ValueExpression): DslPrimitiveNode;
export function scaleAllMovement(value: ValueExpression): DslPrimitiveNode;
export function halveAllMovement(): DslPrimitiveNode;
export function grantHover(): DslPrimitiveNode;
export function grantResistance(damageType: DamageType | DslPrimitiveNode): DslPrimitiveNode;
export function grantNonmagicalDamageResistance(): DslPrimitiveNode;
export function dropToOneHitPointOnDamage(): DslPrimitiveNode;
export function blockHealing(): DslPrimitiveNode;
export function blockVocalSpell(): DslPrimitiveNode;
export function grantSavingThrowAdvantage(against: string | string[]): DslPrimitiveNode;
export function grantAbilitySavingThrowAdvantage(abilities: AbilityId | AbilityId[]): DslPrimitiveNode;
export function grantAbilitySavingThrowDisadvantage(abilities: AbilityId | AbilityId[]): DslPrimitiveNode;
export function grantDeathSavingThrowAdvantage(): DslPrimitiveNode;
export function maximizeHealingReceived(): DslPrimitiveNode;
export function grantAttackAdvantage(selector?: DslPrimitiveNode): DslPrimitiveNode;
export function gainAttackAdvantage(selector?: DslPrimitiveNode): DslPrimitiveNode;
export function gainAttackDisadvantage(selector?: DslPrimitiveNode): DslPrimitiveNode;
export function grantIncomingAttackDisadvantage(options: {
  attackerCreatureTypes: CreatureTypeId[];
}): DslPrimitiveNode;
export function grantWeaponAttackDamageResistance(
  damageTypes: DamageType | DamageType[],
  options?: { weaponMagic?: "any" | "nonmagical" | undefined },
): DslPrimitiveNode;
export function nextTurnAttackAdvantageAgainstMarkedTarget(): DslPrimitiveNode;
export function scaleJumpDistance(value: ValueExpression): DslPrimitiveNode;
export function grantSightDependentIncomingAttackDisadvantage(): DslPrimitiveNode;
export function transformPhysicalSize(options: {
  sizeCategorySteps: -1 | 1;
  dimensionScale: ValueExpression;
  weightScale: ValueExpression;
  tokenFootprint?: "from-resulting-size-category" | undefined;
}): DslPrimitiveNode;
export function grantAbilityCheckAdvantage(abilities: AbilityId | AbilityId[] | DslPrimitiveNode[]): DslPrimitiveNode;
export function grantAbilityCheckDisadvantage(abilities: AbilityId | AbilityId[] | DslPrimitiveNode[]): DslPrimitiveNode;
export function adjustWeaponHitDamage(options: {
  direction: "add" | "subtract";
  value: ValueExpression;
  damageType: DamageType | "parent-primary";
  minimumTotal?: ValueExpression | undefined;
}): DslPrimitiveNode;
export function scaleWeaponHitDamage(options: {
  abilities: AbilityId | AbilityId[];
  multiplier: ValueExpression;
}): DslPrimitiveNode;
export function weaponHitDamageRider(
  value: ValueExpression,
  damageType: DamageType | DslPrimitiveNode,
): DslPrimitiveNode;
export function grantMagicalWeapon(): DslPrimitiveNode;
export function weaponAttackAndDamageBonus(value: ValueExpression): DslPrimitiveNode;
export function weaponAttackBonus(value: ValueExpression): DslPrimitiveNode;
export function replaceWeaponBaseDamageDie(value: ValueExpression): DslPrimitiveNode;
export function useSpellcastingAbilityForWeaponAttacks(): DslPrimitiveNode;
export function blockActionKinds(kinds: BlockedActionKind[]): DslPrimitiveNode;
