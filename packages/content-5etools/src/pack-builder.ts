import { randomUUID } from "node:crypto";
import fs from "node:fs/promises";
import { tmpdir } from "node:os";
import path from "node:path";
import { ClassicLevel } from "classic-level";
import { zip, type AsyncZippable, type AsyncZippableFile } from "fflate";
import { FOUNDRY_ID_RE, MODULE_SLUG_RE } from "./ids.js";
import type { BuildFoundryModuleZipInput, BuildFoundryModuleZipResult } from "./types.js";

const ACTOR_TYPES = new Set(["npc", "character", "vehicle", "group"]);

const DEFAULT_PACK_LABELS: Readonly<Record<string, string>> = {
  classes: "职业 Classes",
  subclasses: "子职业 Subclasses",
  classfeatures: "职业特性 Class Features",
  spells: "法术 Spells",
  feats: "专长 Feats",
  races: "种族 Species",
  backgrounds: "背景 Backgrounds",
  items: "物品 Items",
  equipment: "装备 Equipment",
  monsters: "怪物 Monsters",
  actors: "角色 Actors",
};

function assertValidFoundryId(value: unknown, label: string): string {
  if (typeof value !== "string" || !FOUNDRY_ID_RE.test(value)) {
    throw new Error(
      `Invalid ${label} "${String(value)}": must be a 16-character strictly alphanumeric [0-9a-zA-Z]{16} ID.`,
    );
  }
  return value;
}

function asEmbeddedObjectArray(raw: unknown): Record<string, unknown>[] {
  if (!Array.isArray(raw)) return [];
  return raw.filter((entry): entry is Record<string, unknown> => Boolean(entry && typeof entry === "object" && !Array.isArray(entry)));
}

function ensureDefaultObserverOwnership(rawOwnership: unknown): Record<string, unknown> {
  if (rawOwnership && typeof rawOwnership === "object" && !Array.isArray(rawOwnership)) {
    return rawOwnership as Record<string, unknown>;
  }
  return { default: 2 };
}

function decodeHtmlAmpersands(value: string): string {
  let out = value;
  while (out.includes("&amp;")) {
    out = out.replace(/&amp;/g, "&");
  }
  return out;
}

export function encodePackLevelDbRecords(
  packName: string,
  documents: Record<string, unknown>[],
): { packType: "Item" | "Actor"; records: Array<[string, string]> } {
  const firstType = String(documents[0]?.type ?? "").toLowerCase();
  const packType: "Item" | "Actor" = ACTOR_TYPES.has(firstType) ? "Actor" : "Item";

  const records: Array<[string, string]> = [];
  const seenKeys = new Set<string>();

  const addRecord = (key: string, doc: Record<string, unknown>): void => {
    if (seenKeys.has(key)) {
      throw new Error(`Duplicate LevelDB key "${key}" in pack "${packName}".`);
    }
    seenKeys.add(key);
    records.push([key, JSON.stringify(doc)]);
  };

  for (const doc of documents) {
    if (!doc || typeof doc !== "object") {
      throw new Error(`Pack "${packName}" contains a non-object document.`);
    }
    const rootId = assertValidFoundryId(doc._id, `pack "${packName}" document._id`);

    if (packType === "Item") {
      const effects = asEmbeddedObjectArray(doc.effects);
      const effectIds = effects.map((fx, idx) =>
        assertValidFoundryId(fx._id, `pack "${packName}" item "${rootId}" effects[${idx}]._id`),
      );
      addRecord(`!items!${rootId}`, {
        ...doc,
        ownership: ensureDefaultObserverOwnership(doc.ownership),
        effects: effectIds,
      });
      for (let i = 0; i < effects.length; i++) {
        const fx = effects[i]!;
        const fxId = effectIds[i]!;
        addRecord(`!items.effects!${rootId}.${fxId}`, fx);
      }
    } else {
      const effects = asEmbeddedObjectArray(doc.effects);
      const effectIds = effects.map((fx, idx) =>
        assertValidFoundryId(fx._id, `pack "${packName}" actor "${rootId}" effects[${idx}]._id`),
      );
      const items = asEmbeddedObjectArray(doc.items);
      const itemIds = items.map((it, idx) =>
        assertValidFoundryId(it._id, `pack "${packName}" actor "${rootId}" items[${idx}]._id`),
      );
      addRecord(`!actors!${rootId}`, {
        ...doc,
        ownership: ensureDefaultObserverOwnership(doc.ownership),
        effects: effectIds,
        items: itemIds,
      });
      for (let i = 0; i < effects.length; i++) {
        addRecord(`!actors.effects!${rootId}.${effectIds[i]!}`, effects[i]!);
      }
      for (let i = 0; i < items.length; i++) {
        const item = items[i]!;
        const itemId = itemIds[i]!;
        const itemEffects = asEmbeddedObjectArray(item.effects);
        const itemEffectIds = itemEffects.map((fx, idx) =>
          assertValidFoundryId(
            fx._id,
            `pack "${packName}" actor "${rootId}" item "${itemId}" effects[${idx}]._id`,
          ),
        );
        addRecord(`!actors.items!${rootId}.${itemId}`, { ...item, effects: itemEffectIds });
        for (let j = 0; j < itemEffects.length; j++) {
          addRecord(`!actors.items.effects!${rootId}.${itemId}.${itemEffectIds[j]!}`, itemEffects[j]!);
        }
      }
    }
  }

  return { packType, records };
}

export async function buildFoundryModuleZip(
  input: BuildFoundryModuleZipInput,
): Promise<BuildFoundryModuleZipResult> {
  const moduleId = String(input?.moduleId ?? "").trim();
  if (!MODULE_SLUG_RE.test(moduleId)) {
    throw new Error(
      `Invalid moduleId "${moduleId}": must match /^[a-z0-9][a-z0-9_-]*$/.`,
    );
  }

  const title = decodeHtmlAmpersands(String(input?.title ?? "")).trim() || moduleId;
  const version = String(input?.version ?? "0.1.0").trim() || "0.1.0";
  const description = String(input?.description ?? "").trim();
  const outputZipPath = path.resolve(String(input?.outputZipPath ?? ""));
  if (!input?.outputZipPath || !String(input.outputZipPath).trim()) {
    throw new Error("buildFoundryModuleZip requires a non-empty `outputZipPath`.");
  }

  if (!input.packs || typeof input.packs !== "object" || Array.isArray(input.packs)) {
    throw new Error("buildFoundryModuleZip requires a `packs` object map.");
  }

  const nonEmptyPackEntries: Array<{
    name: string;
    docs: Record<string, unknown>[];
    packType: "Item" | "Actor";
    records: Array<[string, string]>;
  }> = [];

  for (const [packName, rawDocs] of Object.entries(input.packs)) {
    if (!Array.isArray(rawDocs) || rawDocs.length === 0) continue;
    if (!MODULE_SLUG_RE.test(packName)) {
      throw new Error(
        `Invalid pack name "${packName}": must match /^[a-z0-9][a-z0-9_-]*$/.`,
      );
    }
    const { packType, records } = encodePackLevelDbRecords(packName, rawDocs);
    nonEmptyPackEntries.push({
      name: packName,
      docs: rawDocs,
      packType,
      records,
    });
  }

  if (nonEmptyPackEntries.length === 0) {
    throw new Error("buildFoundryModuleZip requires at least one non-empty pack.");
  }

  const stagingDir = await fs.mkdtemp(path.join(tmpdir(), "arcanedesk-foundry-zip-"));
  try {
    const manifestPacks: Array<Record<string, unknown>> = [];
    const packCounts: Record<string, number> = {};
    let totalDocuments = 0;

    for (const pack of nonEmptyPackEntries) {
      const packDir = path.join(stagingDir, "packs", pack.name);
      await fs.mkdir(packDir, { recursive: true });

      const db = new ClassicLevel<string, string>(packDir, {
        valueEncoding: "utf8",
        errorIfExists: true,
      });
      await db.open();
      try {
        for (const [key, value] of pack.records) {
          await db.put(key, value);
        }
        await db.compactRange("", "\uffff");
      } finally {
        await db.close();
      }

      manifestPacks.push({
        name: pack.name,
        label: DEFAULT_PACK_LABELS[pack.name] ?? pack.name,
        path: `packs/${pack.name}`,
        type: pack.packType,
        system: "dnd5e",
        ownership: {
          PLAYER: "OBSERVER",
          ASSISTANT: "OWNER",
        },
      });
      packCounts[pack.name] = pack.docs.length;
      totalDocuments += pack.docs.length;
    }

    const manifest = {
      id: moduleId,
      title,
      description,
      version,
      compatibility: {
        minimum: "13",
        verified: "13",
      },
      relationships: {
        systems: [
          {
            id: "dnd5e",
            type: "system",
            compatibility: {},
          },
        ],
      },
      packs: manifestPacks,
    };

    const manifestBytes = new TextEncoder().encode(`${JSON.stringify(manifest, null, 2)}\n`);
    const fixedMtime = new Date(2000, 0, 1, 0, 0, 0);
    const zipEntries: AsyncZippable = {
      "module.json": [manifestBytes, { mtime: fixedMtime }] as AsyncZippableFile,
    };

    for (const pack of nonEmptyPackEntries) {
      const packDir = path.join(stagingDir, "packs", pack.name);
      const fileNames = (await fs.readdir(packDir)).sort();
      for (const fileName of fileNames) {
        const fullPath = path.join(packDir, fileName);
        const stat = await fs.lstat(fullPath);
        if (!stat.isFile()) continue;
        // Skip empty LevelDB LOCK file if zero-byte lockfile remains on Windows; keep all table/manifest/current/log files
        if (fileName === "LOCK" && stat.size === 0) continue;
        const bytes = await fs.readFile(fullPath);
        zipEntries[`packs/${pack.name}/${fileName}`] = [
          new Uint8Array(bytes),
          { mtime: fixedMtime },
        ] as AsyncZippableFile;
      }
    }

    const zippedBytes = await new Promise<Uint8Array>((resolve, reject) => {
      zip(zipEntries, { level: 6 }, (err, data) => {
        if (err) reject(err);
        else resolve(data);
      });
    });

    await fs.mkdir(path.dirname(outputZipPath), { recursive: true });
    const tempZipPath = `${outputZipPath}.${randomUUID()}.tmp`;
    try {
      await fs.writeFile(tempZipPath, zippedBytes);
      await fs.rename(tempZipPath, outputZipPath);
    } catch (err) {
      await fs.rm(tempZipPath, { force: true }).catch(() => {});
      throw err;
    }

    return {
      zipPath: outputZipPath,
      byteLength: zippedBytes.byteLength,
      moduleId,
      packCounts,
      totalDocuments,
    };
  } finally {
    await fs.rm(stagingDir, { recursive: true, force: true }).catch(() => {});
  }
}
