import assert from "node:assert/strict";
import { mkdtempSync, readFileSync, rmSync, writeFileSync, mkdirSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterEach, describe, it } from "node:test";
import { ClassicLevel } from "classic-level";
import { unzipSync } from "fflate";
import {
  buildFoundryModuleZip,
  compile5eClassBundleToPackDocs,
  fetch5eClassBundle,
  FOUNDRY_ID_RE,
} from "../dist/index.js";
import { buildClericAndSpellsFixture } from "./fixtures.mjs";

// Exact KEY_RE from mt-foundry-compat/web/import-module-normalize.mjs
const MT_COMPAT_KEY_RE = /^!([a-z][a-z0-9]*(?:\.[a-z][a-z0-9]*)*)!([0-9a-zA-Z]+(?:\.[0-9a-zA-Z]+)*)$/;

const tempDirs = [];

function makeTempDir() {
  const dir = mkdtempSync(join(tmpdir(), "pack-builder-test-"));
  tempDirs.push(dir);
  return dir;
}

afterEach(() => {
  while (tempDirs.length > 0) {
    const dir = tempDirs.pop();
    rmSync(dir, { recursive: true, force: true });
  }
});

describe("buildFoundryModuleZip — LevelDB & mt-foundry-compat compatibility", () => {
  it("writes a valid Foundry v13 LevelDB module .zip with split !items! and !items.effects! records matching KEY_RE", async () => {
    const workDir = makeTempDir();
    const { clericClassFile, spellsXphb, sourcesJson } = buildClericAndSpellsFixture();
    const routes = {
      "https://cn.example/data/class/index.json": { cleric: "class-cleric.json" },
      "https://cn.example/data/class/class-cleric.json": clericClassFile,
      "https://cn.example/data/spells/index.json": { XPHB: "spells-xphb.json" },
      "https://cn.example/data/spells/spells-xphb.json": spellsXphb,
      "https://cn.example/data/spells/sources.json": sourcesJson,
    };
    const fetchImpl = async (url) => {
      const data = routes[url];
      if (!data) return new Response("Not Found", { status: 404 });
      return new Response(JSON.stringify(data), { status: 200 });
    };

    const bundle = await fetch5eClassBundle(
      { className: "牧师", subclassNames: ["生命领域"], ruleset: "2024", maxLevel: 20 },
      { baseUrls: ["https://cn.example"], cacheDir: join(workDir, "cache"), fetchImpl },
    );

    const compiled = compile5eClassBundleToPackDocs(bundle, {
      moduleId: "arcane-cleric-2024",
      spellOverrides: {
        bless: {
          system: {
            activities: {
              blessAct00000001: {
                _id: "blessAct00000001",
                type: "utility",
                activation: { type: "action", value: 1, condition: "" },
                effects: [{ _id: "blessFx000000001" }],
              },
            },
          },
          effects: [
            {
              _id: "blessFx000000001",
              type: "base",
              name: "祝福术",
              transfer: false,
              changes: [{ key: "system.bonuses.mwak.attack", mode: 2, value: "+1d4" }],
            },
          ],
        },
      },
    });

    const outZip = join(workDir, "out", "arcane-cleric-2024.zip");
    const built = await buildFoundryModuleZip({
      moduleId: "arcane-cleric-2024",
      title: "Arcane Cleric &amp; Life Domain 2024 (Lv 1–20)",
      version: "1.2.0",
      description: "Compiled Cleric + Life Domain pack",
      packs: {
        ...compiled.packs,
        feats: [
          {
            _id: "epicBoonTruesig1",
            name: "真实视觉之恩惠",
            type: "feat",
            system: { identifier: "boon-of-truesight", type: { value: "feat", subtype: "epicBoon" } },
            effects: [],
          },
        ],
      },
      outputZipPath: outZip,
    });

    assert.equal(built.zipPath, outZip);
    assert.equal(built.moduleId, "arcane-cleric-2024");
    assert.ok(built.byteLength > 500);
    assert.equal(built.packCounts.classes, 1);
    assert.equal(built.packCounts.subclasses, 1);
    assert.ok(built.packCounts.classfeatures > 10);
    assert.equal(built.packCounts.spells, 4);
    assert.equal(built.packCounts.feats, 1);

    // Unzip with fflate.unzipSync
    const rawZipBytes = readFileSync(outZip);
    const unzipped = unzipSync(new Uint8Array(rawZipBytes));

    assert.ok(unzipped["module.json"], "module.json must be at archive root");
    const manifest = JSON.parse(new TextDecoder().decode(unzipped["module.json"]));
    assert.equal(manifest.id, "arcane-cleric-2024");
    assert.equal(manifest.title, "Arcane Cleric & Life Domain 2024 (Lv 1–20)");
    assert.equal(manifest.version, "1.2.0");
    assert.deepEqual(manifest.compatibility, { minimum: "13", verified: "13" });
    assert.equal(manifest.relationships.systems[0].id, "dnd5e");
    assert.equal(manifest.relationships.systems[0].type, "system");
    assert.deepEqual(
      manifest.packs.map((p) => p.name).sort(),
      ["classes", "classfeatures", "feats", "spells", "subclasses"],
    );
    for (const packEntry of manifest.packs) {
      assert.deepEqual(packEntry.ownership, {
        PLAYER: "OBSERVER",
        ASSISTANT: "OWNER",
      });
    }

    // Extract each pack directory and reopen with ClassicLevel to verify every LevelDB key & record
    const extractRoot = join(workDir, "extracted");
    for (const [entryPath, bytes] of Object.entries(unzipped)) {
      const targetFile = join(extractRoot, ...entryPath.split("/"));
      mkdirSync(join(targetFile, ".."), { recursive: true });
      writeFileSync(targetFile, bytes);
    }

    let foundSplitEffectRecord = false;

    for (const packMeta of manifest.packs) {
      const packDir = join(extractRoot, ...packMeta.path.split("/"));
      const db = new ClassicLevel(packDir, { valueEncoding: "utf8" });
      await db.open();
      const entries = [];
      try {
        for await (const [k, v] of db.iterator()) {
          entries.push([k, v]);
        }
      } finally {
        await db.close();
      }

      assert.ok(entries.length >= built.packCounts[packMeta.name]);

      const effectKeys = new Set();
      const itemRecords = [];

      for (const [key, rawJson] of entries) {
        const match = MT_COMPAT_KEY_RE.exec(key);
        assert.ok(match, `LevelDB key "${key}" MUST match mt-foundry-compat KEY_RE`);
        const collPath = match[1].split(".");
        const ids = match[2].split(".");
        for (const idPart of ids) {
          assert.match(idPart, FOUNDRY_ID_RE);
        }

        const doc = JSON.parse(rawJson);
        assert.match(doc._id, FOUNDRY_ID_RE);

        if (collPath.length === 2 && collPath[0] === "items" && collPath[1] === "effects") {
          foundSplitEffectRecord = true;
          effectKeys.add(`${ids[0]}.${ids[1]}`);
          assert.equal(doc._id, ids[1]);
        } else {
          assert.deepEqual(collPath, ["items"]);
          itemRecords.push(doc);
        }
      }

      // Verify every top-level item.effects array holds 16-char string IDs that resolve to !items.effects!<itemId>.<fxId>
      for (const itemDoc of itemRecords) {
        assert.deepEqual(itemDoc.ownership, { default: 2 });
        assert.ok(Array.isArray(itemDoc.effects));
        for (const fxId of itemDoc.effects) {
          assert.equal(typeof fxId, "string", "Stored !items! effects field must be an array of ID strings");
          assert.ok(
            effectKeys.has(`${itemDoc._id}.${fxId}`),
            `Effect ref ${fxId} on item ${itemDoc._id} must exist as !items.effects!${itemDoc._id}.${fxId}`,
          );
        }
      }
    }

    assert.equal(foundSplitEffectRecord, true, "Must write split !items.effects!<itemId>.<effectId> record for Bless");

    // Also verify empty feats pack is still omitted when empty
    const outZipNoFeats = join(workDir, "out", "no-feats.zip");
    const builtNoFeats = await buildFoundryModuleZip({
      moduleId: "arcane-cleric-nofeats",
      title: "Cleric &amp;amp; Friends",
      packs: compiled.packs,
      outputZipPath: outZipNoFeats,
    });
    assert.equal(builtNoFeats.packCounts.feats, undefined, "Empty feats pack must be omitted");
    const manifestNoFeats = JSON.parse(
      new TextDecoder().decode(unzipSync(new Uint8Array(readFileSync(outZipNoFeats)))["module.json"]),
    );
    assert.equal(manifestNoFeats.title, "Cleric & Friends");
  });

  it("rejects invalid moduleId, invalid pack names, and non-alphanumeric _id values", async () => {
    const workDir = makeTempDir();
    const validDoc = { _id: "0123456789abcdef", name: "Valid", type: "feat", system: {}, effects: [] };

    await assert.rejects(
      () =>
        buildFoundryModuleZip({
          moduleId: "Invalid Uppercase",
          title: "Bad",
          packs: { feats: [validDoc] },
          outputZipPath: join(workDir, "bad1.zip"),
        }),
      /Invalid moduleId/,
    );

    await assert.rejects(
      () =>
        buildFoundryModuleZip({
          moduleId: "valid-mod",
          title: "Bad Pack",
          packs: { "Bad/Pack": [validDoc] },
          outputZipPath: join(workDir, "bad2.zip"),
        }),
      /Invalid pack name/,
    );

    await assert.rejects(
      () =>
        buildFoundryModuleZip({
          moduleId: "valid-mod",
          title: "Bad ID",
          packs: {
            feats: [{ _id: "bad_id-with-dash", name: "Bad", type: "feat", system: {}, effects: [] }],
          },
          outputZipPath: join(workDir, "bad3.zip"),
        }),
      /strictly alphanumeric/,
    );

    await assert.rejects(
      () =>
        buildFoundryModuleZip({
          moduleId: "valid-mod",
          title: "Bad Effect ID",
          packs: {
            feats: [
              {
                _id: "0123456789abcdef",
                name: "BadFx",
                type: "feat",
                system: {},
                effects: [{ _id: "fx_with_undersco", name: "Fx", changes: [] }],
              },
            ],
          },
          outputZipPath: join(workDir, "bad4.zip"),
        }),
      /strictly alphanumeric/,
    );
  });
});
