import assert from "node:assert/strict";
import { describe, it } from "node:test";
import { buildFoundryImportScript, convertMonsterToDnd5e } from "../dist/index.js";

describe("buildFoundryImportScript", () => {
  it("passes { keepId: true } to actor.createEmbeddedDocuments('Item', ...) and preserves deterministic item _ids", async () => {
    const converted = convertMonsterToDnd5e(
      {
        name: "噬脑怪",
        ENG_name: "Intellect Devourer",
        source: "MM",
        size: ["T"],
        type: "aberration",
        ac: [12],
        hp: { average: 21, formula: "6d4 + 6" },
        trait: [{ name: "探测感知", entries: ["噬脑怪能感知 300 尺内的智力生物。"] }],
        action: [
          {
            name: "利爪",
            entries: ["{@atk mw} 命中{@hit 4}，{@h}7（{@damage 2d4 + 2}）点挥砍伤害。"],
          },
        ],
      },
      { zhName: "噬脑怪" },
    );

    assert.ok(converted.itemsData.length >= 2);
    const expectedIds = converted.itemsData.map((it) => it._id);
    for (const id of expectedIds) {
      assert.match(String(id), /^[A-Za-z0-9]{16}$/);
    }

    const createEmbeddedCalls = [];
    const createdActors = [];
    const folders = [];

    const mockGame = {
      ready: true,
      user: { isGM: true },
      folders,
    };

    const mockFolder = {
      create: async (data) => {
        const folder = { id: "folderActor00001", ...data };
        folders.push(folder);
        return folder;
      },
    };

    const mockActor = {
      create: async (actorPayload) => {
        const items = [];
        const actor = {
          id: "actorCreated0001",
          uuid: "Actor.actorCreated0001",
          name: actorPayload.name,
          folder: actorPayload.folder ?? null,
          items,
          createEmbeddedDocuments: async (embeddedName, docs, options) => {
            createEmbeddedCalls.push({ embeddedName, docs, options });
            const inserted = docs.map((doc, idx) => ({
              ...doc,
              // Simulate Foundry discarding _id when { keepId: true } is omitted
              _id: options?.keepId === true ? doc._id : `randomFoundry${String(idx).padStart(3, "0")}`,
            }));
            items.push(...inserted);
            return inserted;
          },
        };
        createdActors.push(actor);
        return actor;
      },
    };

    const scriptSource = buildFoundryImportScript();
    const importFn = new Function(
      "game",
      "Actor",
      "Folder",
      `return (${scriptSource});`,
    )(mockGame, mockActor, mockFolder);

    const payload = {
      actorData: converted.actorData,
      itemsData: converted.itemsData,
      meta: {
        enName: "Intellect Devourer",
        zhName: "噬脑怪",
        source: "MM",
        origin: "https://5e.kiwee.top",
        fellBackToEnglish: false,
        targetFolder: "导入怪物",
      },
    };

    const result = await importFn(JSON.stringify(payload));
    assert.equal(result.status, "completed");
    assert.equal(result.actorUuid, "Actor.actorCreated0001");
    assert.equal(result.itemCount, converted.itemsData.length);
    assert.equal(createdActors[0].folder, "folderActor00001");

    assert.equal(createEmbeddedCalls.length, 1);
    assert.equal(createEmbeddedCalls[0].embeddedName, "Item");
    assert.deepEqual(createEmbeddedCalls[0].options, { keepId: true });
    assert.deepEqual(
      createdActors[0].items.map((it) => it._id),
      expectedIds,
    );
  });
});
