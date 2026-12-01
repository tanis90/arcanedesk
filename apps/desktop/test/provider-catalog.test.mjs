import assert from "node:assert/strict";
import { readFileSync } from "node:fs";
import test from "node:test";

import { listPresets, resolveContextWindow, resolveVision } from "../src/main/provider-catalog.js";

const catalog = JSON.parse(readFileSync(new URL("../src/main/provider-catalog.json", import.meta.url), "utf8"));
const table = catalog.contextWindow;

test("context window table entries are lowercase ids with positive safe integer windows", () => {
  for (const [id, value] of Object.entries(table.exact)) {
    assert.equal(id, id.toLowerCase(), `exact key must be lowercase: ${id}`);
    assert.equal(Number.isSafeInteger(value) && value > 0, true, `${id}: ${value}`);
  }
  for (const { pattern, value } of table.patterns) {
    assert.doesNotThrow(() => new RegExp(pattern, "i"), `bad pattern: ${pattern}`);
    assert.equal(Number.isSafeInteger(value) && value > 0, true, `${pattern}: ${value}`);
  }
});

test("resolveContextWindow answers from exact first, then patterns, else null", () => {
  assert.equal(resolveContextWindow("deepseek-flash"), 1000000);
  assert.equal(resolveContextWindow("DeepSeek-Flash"), 1000000, "ids are matched case-insensitively");
  assert.equal(resolveContextWindow("glm-4v-plus"), 16384);
  assert.equal(resolveContextWindow("kimi-k2.9"), 262144, "series pattern covers ids without an exact entry");
  assert.equal(resolveContextWindow("kimi-k2.6"), 262144, "exact entry wins over the pattern");
  assert.equal(resolveContextWindow("custom-model"), null);
  assert.equal(resolveContextWindow(""), null);
  assert.equal(resolveContextWindow(undefined), null);
});

test("every catalog model has a known context window or is on the unknown list", () => {
  const unknown = new Set(table.unknown.map((id) => id.toLowerCase()));
  const missing = [];
  for (const provider of catalog.providers) {
    for (const id of provider.models ?? []) {
      if (resolveContextWindow(id) === null && !unknown.has(id.toLowerCase())) missing.push(`${provider.id}/${id}`);
    }
  }
  assert.deepEqual(
    missing,
    [],
    `no context window for: ${missing.join(", ")} — add it to contextWindow.exact, or to contextWindow.unknown on purpose`,
  );
});

test("the unknown list only names models that really have no entry", () => {
  for (const id of table.unknown) assert.equal(resolveContextWindow(id), null, `${id} resolves now; drop it from unknown`);
});

test("presets carry vision and the known context window per model", () => {
  const deepseek = listPresets().find((p) => p.id === "deepseek");
  assert.deepEqual(deepseek.models.find((m) => m.id === "deepseek-flash"), {
    id: "deepseek-flash",
    vision: resolveVision("deepseek-flash"),
    contextWindow: 1000000,
  });
  const inkstone = listPresets().find((p) => p.id === "intern-inkstone");
  assert.deepEqual(inkstone.models.find((m) => m.id === "Agents-A1"), { id: "Agents-A1", vision: resolveVision("Agents-A1"), contextWindow: null });
});
