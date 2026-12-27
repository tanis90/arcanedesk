import test from "node:test";
import assert from "node:assert/strict";
import { readFileSync } from "node:fs";
import {
  DslParseError,
  compileAutomationDsl,
  parseDslSource,
} from "@arcanedesk/automation-compiler";

test("dsl-parser implementation contains zero eval, Function constructor, or node:vm calls", () => {
  const parserUrl = new URL("../src/parser/dsl-parser.mjs", import.meta.url);
  const source = readFileSync(parserUrl, "utf8");
  assert.doesNotMatch(source, /\beval\s*\(/);
  assert.doesNotMatch(source, /\bnew\s+Function\b/);
  assert.doesNotMatch(source, /node:vm|['"]vm['"]/);
});

test("rejects RCE, prototype pollution, closures, and property access vectors cleanly", () => {
  const maliciousInputs = [
    { label: "process.exit()", code: `process.exit(1)` },
    { label: "nested process.exit()", code: `cleanRoomSpell({ id: process.exit(1) })` },
    { label: "({}).constructor", code: `({}).constructor` },
    {
      label: "Function constructor escape",
      code: `({}).constructor.constructor("return process")()`,
    },
    { label: "arrow function () => {}", code: `const fn = () => {}; export default fn;` },
    { label: "single-arg arrow x => x", code: `const fn = x => x;` },
    { label: "function declaration", code: `function exploit() { return 1; }` },
    { label: "property access", code: `const a = { b: "x" }; cleanRoomSpell({ id: a.b })` },
    { label: "bracket property access", code: `const a = { b: "x" }; cleanRoomSpell({ id: a["b"] })` },
    { label: "__proto__ object key", code: `cleanRoomSpell({ __proto__: {} })` },
    { label: "constructor object key", code: `cleanRoomSpell({ constructor: {} })` },
    { label: "prototype object key", code: `cleanRoomSpell({ prototype: {} })` },
    { label: "object method", code: `cleanRoomSpell({ toString() { return "x"; } })` },
    { label: "object getter", code: `cleanRoomSpell({ get id() { return "x"; } })` },
    { label: "computed key", code: `cleanRoomSpell({ ["__proto__"]: {} })` },
    { label: "template literal interpolation", code: "cleanRoomSpell({ id: `${1 + 1}` })" },
    { label: "dynamic import()", code: `import("node:fs")` },
    { label: "globalThis reference", code: `cleanRoomSpell({ id: globalThis })` },
    { label: "eval call", code: `eval("1+1")` },
    { label: "new expression", code: `new Object()` },
  ];

  for (const entry of maliciousInputs) {
    assert.throws(
      () => parseDslSource(entry.code),
      DslParseError,
      `parseDslSource must reject: ${entry.label}`,
    );

    const compiled = compileAutomationDsl({ dslSource: entry.code });
    assert.equal(compiled.ok, false, `compileAutomationDsl must return ok:false for ${entry.label}`);
    assert.ok(compiled.diagnostics.length >= 1);
  }
});

test("supports comments, trailing commas, static template strings, unary minus, const bindings, shorthand keys, and array spreads", () => {
  const dslSource = `
    // Leading line comment
    /* Multi-line
       block comment */
    import {
      cleanRoomFeature as defineFeat,
      featureContract,
      graphFragment,
      cleanRoomEffect,
      transformPhysicalSize,
      constant,
      manual,
    } from "@arcanedesk/automation-compiler/dsl";

    const id = \`shrink-stance\`;
    const baseModifiers = [
      transformPhysicalSize({
        sizeCategorySteps: -1,
        dimensionScale: constant(0.5),
        weightScale: constant(0.125),
      }),
    ];
    const contract = featureContract({
      ruleset: '2024',
      primaryActionId: null,
    });

    export default defineFeat({
      id,
      contract,
      support: {
        level: "simplified",
        omissions: ["Cosmetic shrinkage flavour omitted",],
      },
      fragments: [
        graphFragment({
          id: "shrink-stance-graph",
          artifacts: [
            cleanRoomEffect("shrink-effect", {
              transfer: true,
              scope: "source",
              lifecycle: manual(),
              modifiers: [
                ...baseModifiers,
              ],
            }),
          ],
        }),
      ],
    });
  `;

  const parsed = parseDslSource(dslSource);
  assert.equal(parsed.id, "shrink-stance");
  assert.equal(parsed.contract.kind, "feat");

  const result = compileAutomationDsl({ dslSource });
  assert.equal(result.ok, true, JSON.stringify(result));
  assert.equal(result.summary.id, "shrink-stance");
  assert.equal(result.summary.supportLevel, "simplified");
});
