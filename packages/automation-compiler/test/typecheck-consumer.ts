import {
  compileAutomationDsl,
  listDslPrimitivesReference,
  parseDslSource,
  type AutomationDiagnostic,
  type CompileAutomationInput,
  type CompileAutomationResult,
} from "@arcanedesk/automation-compiler";
import {
  abilityModifier,
  add,
  characterLevel,
  classLevel,
  cleanRoomEffect,
  cleanRoomFeature,
  cleanRoomSpell,
  consume,
  consumeUses,
  constant,
  dice,
  duration,
  featureContract,
  featureLifetime,
  grantArmorClassBonus,
  grantResistance,
  graphFragment,
  manual,
  operation,
  proficiencyBonus,
  publicAction,
  rule,
  scaleValue,
  self,
  spellContract,
  trigger,
  weaponHitDamageRider,
  whileFeatureActive,
} from "@arcanedesk/automation-compiler/dsl";

const featDef = cleanRoomFeature({
  id: "ts-second-wind",
  contract: featureContract({
    ruleset: "2024",
    featureType: { value: "class", subtype: "" },
    uses: { max: proficiencyBonus(), recovery: [{ period: "sr" }] },
    lifetime: featureLifetime(duration(1, "minutes")),
    primaryActionId: "use",
  }),
  fragments: [
    graphFragment({
      id: "ts-graph",
      actions: [publicAction("use", "Second Wind", { activationType: "bonus" })],
      artifacts: [
        cleanRoomEffect("ts-buff", {
          scope: "source",
          modifiers: [
            grantArmorClassBonus(constant(1)),
            grantResistance("fire"),
            weaponHitDamageRider(dice(1, 6), "radiant"),
          ],
          lifecycle: whileFeatureActive(),
        }),
        cleanRoomEffect("ts-passive", {
          transfer: true,
          scope: "source",
          lifecycle: manual(),
          modifiers: [grantResistance("cold")],
        }),
      ],
      rules: [
        rule({
          id: "ts-rule",
          on: trigger("action-used", { actionId: "use" }),
          targets: [self("target:self")],
          do: [
            consumeUses(1),
            operation("healing", {
              id: "use:heal",
              target: "target:self",
              formula: add(
                dice(1, 10),
                classLevel("fighter"),
                abilityModifier("con"),
                characterLevel(),
                scaleValue("fighter", "second-wind"),
              ),
              healingTypes: ["healing"],
            }),
          ],
        }),
      ],
    }),
  ],
});

const spellDef = cleanRoomSpell({
  id: "ts-spark",
  contract: spellContract({
    ruleset: "2024",
    level: 1,
    school: "evo",
  }),
  fragments: [
    graphFragment({
      id: "ts-spark-graph",
      actions: [publicAction("cast", "Spark")],
      rules: [
        rule({
          id: "cast-spark",
          on: trigger("action-used", { actionId: "cast" }),
          targets: [self("target:self")],
          do: [consume()],
        }),
      ],
    }),
  ],
});

const optionalHost: string | undefined = undefined;
const input: CompileAutomationInput = {
  definition: featDef as unknown as Record<string, unknown>,
  hostModuleId: optionalHost,
  ruleset: "2024",
};

const result: CompileAutomationResult = compileAutomationDsl(input);
if (result.ok) {
  const id: string = result.item._id;
  const kind: "spell" | "feat" = result.summary.kind;
  void id;
  void kind;
} else {
  const diags: AutomationDiagnostic[] = result.diagnostics;
  const hint: string | undefined = diags[0]?.fixHint;
  void hint;
}

const parsed = parseDslSource(`export default cleanRoomFeature({ id: "x", contract: featureContract({ primaryActionId: null }), fragments: [] })`);
const ref = listDslPrimitivesReference();
const atkSig: string | undefined = ref.operationSignatures["attack-roll"];
void spellDef;
void parsed;
void ref;
void atkSig;
