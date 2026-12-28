import assert from "node:assert/strict";
import { describe, it } from "node:test";
import {
  buildStandaloneContentItem,
  buildWorldItemsUpsertScript,
  createDualOverrideLookup,
  defaultIconForKind,
  deterministicFoundryId,
  enrichBaselineContentItem,
  FOUNDRY_ID_RE,
  preparePackBuildArtifacts,
  runDslBatchCompile,
  verifyBuiltModuleZip,
} from "../dist/index.js";

describe("pack-orchestrator shared primitives", () => {
  it("exports deterministicFoundryId, defaultIconForKind, createDualOverrideLookup, buildStandaloneContentItem, and enrichBaselineContentItem", () => {
    const id = deterministicFoundryId("arcane-test:feat:second-wind");
    assert.match(id, FOUNDRY_ID_RE);
    assert.equal(id, deterministicFoundryId("arcane-test:feat:second-wind"));

    assert.match(defaultIconForKind("spell"), /explosion-star/);
    assert.match(defaultIconForKind("feat"), /book-red/);

    const map = new Map([["second-wind", { name: "回气" }]]);
    const dual = createDualOverrideLookup(map);
    assert.deepEqual(dual["second-wind"], { name: "回气" });
    assert.deepEqual(dual.get("second-wind"), { name: "回气" });
    assert.equal(dual.has("second-wind"), true);
    assert.equal(dual.has("missing"), false);
    assert.equal(dual.size, 1);
    assert.deepEqual(Object.keys(dual), ["second-wind"]);

    const standalone = buildStandaloneContentItem({
      identifier: "star-slash",
      kind: "feat",
      name: "星界斩",
      moduleId: "arcane-test",
    });
    assert.match(standalone._id, FOUNDRY_ID_RE);
    assert.equal(standalone.system.identifier, "star-slash");

    const enriched = enrichBaselineContentItem(null, {
      identifier: "shield",
      kind: "spell",
      moduleId: "arcane-test",
      ruleset: "2024",
      fallbackRaw: { name: "护盾术", plainText: "+5 AC", spellClasses: ["wizard"] },
    });
    assert.match(enriched._id, FOUNDRY_ID_RE);
    assert.equal(enriched.system.description.value, "<p>+5 AC</p>");
    assert.deepEqual(enriched.flags["arcane-test"].spellClasses, ["wizard"]);
  });

  it("runs runDslBatchCompile, preparePackBuildArtifacts, verifyBuiltModuleZip, and buildWorldItemsUpsertScript with { keepId: true }", async () => {
    const fxId = deterministicFoundryId("fx:bless-bonus");
    const actId = deterministicFoundryId("act:bless-cast");

    const compileAutomationDsl = async ({ contentItem, dslSource }) => {
      if (dslSource === "FAIL") {
        return { ok: false, stage: "schema", diagnostics: [{ code: "BAD", message: "bad" }] };
      }
      return {
        ok: true,
        summary: "ok",
        item: {
          ...contentItem,
          system: {
            ...contentItem.system,
            activities: {
              [actId]: {
                _id: actId,
                name: "Cast",
                type: "utility",
                effects: [{ _id: fxId }],
              },
            },
          },
          effects: [{ _id: fxId, name: "Blessed +1d4" }],
        },
      };
    };

    const batch = await runDslBatchCompile(
      {
        items: [
          { identifier: "bless", kind: "spell", dslSource: "ok: 1" },
          { identifier: "bad", kind: "feat", dslSource: "FAIL" },
        ],
      },
      { compileAutomationDsl },
    );
    assert.equal(batch.ok, false);
    assert.equal(batch.passedCount, 1);
    assert.equal(batch.failedCount, 1);

    const prepared = await preparePackBuildArtifacts(
      {
        targetMode: "module_zip",
        moduleId: "arcane-mini",
        title: "Mini Pack",
        dslOverrides: [{ identifier: "bless", kind: "spell", name: "祝福术", dslSource: "ok: 1" }],
      },
      { compileAutomationDsl },
    );
    assert.equal(prepared.ok, true);
    if (!prepared.ok) throw new Error("Expected ok");

    const verified = await verifyBuiltModuleZip({
      moduleId: prepared.moduleId,
      nonEmptyPacks: prepared.nonEmptyPacks,
      zipPath: "nonexistent.zip",
      zipResult: { byteLength: 1024 },
    });
    assert.equal(verified.byteLength, 1024);
    assert.deepEqual(verified.packCounts, { spells: 1 });
    assert.equal(verified.verification.allIdsValid16CharAlnum, true);
    assert.equal(verified.verification.spellsCount, 1);

    // Execute buildWorldItemsUpsertScript create + update and verify { keepId: true } on ActiveEffects
    const worldItems = [];
    const embeddedCalls = [];
    const fakeGame = { ready: true, user: { isGM: true }, items: worldItems, folders: [] };
    const fakeItem = {
      create: async (data, opts) => {
        const doc = {
          id: opts?.keepId ? data._id : "randItem00000001",
          _id: opts?.keepId ? data._id : "randItem00000001",
          uuid: `Item.${opts?.keepId ? data._id : "randItem00000001"}`,
          name: data.name,
          type: data.type,
          system: structuredClone(data.system),
          effects: (data.effects ?? []).map((e, i) => ({
            ...e,
            _id: opts?.keepId || opts?.keepEmbeddedIds ? e._id : `randEffect00000${i}`,
          })),
          flags: structuredClone(data.flags ?? {}),
          update: async (patch) => {
            if (patch.name) doc.name = patch.name;
            if (patch.system) doc.system = patch.system;
          },
          deleteEmbeddedDocuments: async (_t, ids) => {
            doc.effects = doc.effects.filter((e) => !ids.includes(e._id));
          },
          createEmbeddedDocuments: async (type, docs, options) => {
            embeddedCalls.push({ type, options });
            const created = docs.map((e, i) => ({
              ...e,
              _id: options?.keepId === true ? e._id : `brokenRandomFx0${i}`,
            }));
            doc.effects.push(...created);
            return created;
          },
        };
        worldItems.push(doc);
        return doc;
      },
    };

    const upsertFn = new Function("game", "Item", `return (${buildWorldItemsUpsertScript()});`)(
      fakeGame,
      fakeItem,
    );
    await upsertFn({ items: prepared.worldItems });
    assert.equal(worldItems[0].effects[0]._id, fxId);

    // Update existing world item -> must pass { keepId: true } to createEmbeddedDocuments("ActiveEffect", ...)
    await upsertFn({ items: prepared.worldItems });
    assert.equal(embeddedCalls.length, 1);
    assert.deepEqual(embeddedCalls[0], { type: "ActiveEffect", options: { keepId: true } });
    assert.equal(
      worldItems[0].system.activities[actId].effects[0]._id,
      worldItems[0].effects[0]._id,
      "activity.effects[0]._id must still match updated ActiveEffect._id",
    );
  });
});
