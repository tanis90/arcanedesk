# `@arcanedesk/automation-compiler`

Zero-dependency clean-room D&D 5e (`2014` & `2024`) automation DSL parser, validator, compiler, and Foundry VTT v13 (`dnd5e` 5.3.x) Item emitter for **Spells (`type: "spell"`)** and **Class/Subclass Features & Feats (`type: "feat"`)**.

## Features

- **Zero External Runtime Dependencies**: Pure Node.js ESM (`node:crypto` SHA-256).
- **Spells & Features**: Compiles both `cleanRoomSpell` + `spellContract` and `cleanRoomFeature` + `featureContract` (active abilities, limited-use features, reactions, weapon hit riders, auras, and passive `transfer: true` features).
- **Zero-RCE DSL Sandbox Parser (`parseDslSource`)**: Recursive-descent tokenizer and evaluator over whitelisted DSL constructors — no `eval`, no `new Function`, and no `node:vm`.
- **1-Turn Self-Correction Diagnostics (`compileAutomationDsl`)**: Never throws uncaught exceptions on user DSL input; returns structured `{ ok: false, stage, diagnostics }` with Levenshtein `didYouMean`, closed-enum `allowedValues`, and actionable `fixHint` guidance.

## Usage

```js
import { compileAutomationDsl } from "@arcanedesk/automation-compiler";

const result = compileAutomationDsl({
  dslSource: `
    export default cleanRoomFeature({
      id: "second-wind",
      contract: featureContract({
        ruleset: "2024",
        featureType: { value: "class", subtype: "" },
        uses: { max: 2, recovery: [{ period: "sr" }] },
        primaryActionId: "use",
      }),
      fragments: [
        graphFragment({
          id: "second-wind-graph",
          actions: [publicAction("use", "Second Wind", { activationType: "bonus" })],
          rules: [
            rule({
              id: "use-second-wind",
              on: trigger("action-used", { actionId: "use" }),
              targets: [self("target:self")],
              do: [
                consumeUses(1),
                operation("healing", {
                  id: "use:heal",
                  target: "target:self",
                  formula: add(dice(1, 10), classLevel("fighter")),
                  healingTypes: ["healing"],
                }),
              ],
            }),
          ],
        }),
      ],
    });
  `,
});
```
