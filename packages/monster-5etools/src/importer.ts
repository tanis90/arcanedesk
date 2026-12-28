import { convertMonsterToDnd5e } from "./converter.js";
import { resolveMonsterSource } from "./fetcher.js";
import type {
  ConvertMonsterOptions,
  FetchOptions,
  ImportMonsterPayloadInput,
  ImportMonsterPayloadMeta,
  ImportMonsterPayloadResult,
  ResolveMonsterInput,
} from "./types.js";

export async function importMonsterPayload(
  input: ImportMonsterPayloadInput,
  options?: FetchOptions,
): Promise<ImportMonsterPayloadResult> {
  const resolveInput: ResolveMonsterInput = {};
  if (input.id !== undefined) resolveInput.id = input.id;
  if (input.name !== undefined) resolveInput.name = input.name;
  if (input.source !== undefined) resolveInput.source = input.source;

  const resolved = await resolveMonsterSource(resolveInput, options);

  const convertOptions: ConvertMonsterOptions = {};
  if (input.overrides !== undefined) convertOptions.overrides = input.overrides;
  if (resolved.zhName !== undefined) convertOptions.zhName = resolved.zhName;

  const converted = convertMonsterToDnd5e(resolved.record, convertOptions);

  const meta: ImportMonsterPayloadMeta = {
    enName: resolved.enName,
    source: resolved.source,
    origin: resolved.origin,
    fellBackToEnglish: resolved.fellBackToEnglish,
  };
  if (resolved.zhName !== undefined) meta.zhName = resolved.zhName;
  if (input.targetFolder !== undefined) meta.targetFolder = input.targetFolder;

  return {
    actorData: converted.actorData,
    itemsData: converted.itemsData,
    spellNames: converted.summary.spellNames,
    meta,
  };
}

/**
 * Returns a self-contained browser-side async function string that imports a
 * monster payload into either standard Foundry VTT (/game) or mtcompat (play.html).
 */
export function buildFoundryImportScript(): string {
  return `async function (payloadJson) {
  if (typeof game === "undefined" || game?.ready !== true) {
    throw new Error("Foundry VTT is not ready (game.ready !== true).");
  }
  if (game.user?.isGM !== true) {
    throw new Error("Importing monsters requires GM permissions (game.user.isGM !== true).");
  }

  const payload = typeof payloadJson === "string" ? JSON.parse(payloadJson) : payloadJson;
  if (!payload || typeof payload !== "object" || !payload.actorData) {
    throw new Error("Invalid monster import payload: missing actorData.");
  }

  const meta = payload.meta || {};
  const actorPayload = JSON.parse(JSON.stringify(payload.actorData));
  const itemsData = Array.isArray(payload.itemsData) ? payload.itemsData : [];

  if (typeof meta.targetFolder === "string" && meta.targetFolder.trim()) {
    const folderName = meta.targetFolder.trim();
    const folders = game.folders ? Array.from(game.folders.values ? game.folders.values() : game.folders) : [];
    let folder = folders.find((f) => f && f.type === "Actor" && f.name === folderName);
    const FolderCls = (typeof Folder !== "undefined" && typeof Folder?.create === "function")
      ? Folder
      : (typeof CONFIG !== "undefined" ? CONFIG?.Folder?.documentClass : undefined);
    if (!folder && FolderCls && typeof FolderCls.create === "function") {
      folder = await FolderCls.create({ name: folderName, type: "Actor" });
    }
    if (folder && folder.id) {
      actorPayload.folder = folder.id;
    }
  }

  const actor = await Actor.create(actorPayload);
  if (!actor) {
    throw new Error("Actor.create returned null/undefined.");
  }

  if (itemsData.length > 0) {
    const keepItemIds = itemsData.some((it) => typeof it?._id === "string" && /^[A-Za-z0-9]{16}$/.test(it._id));
    if (keepItemIds) {
      await actor.createEmbeddedDocuments("Item", itemsData, { keepId: true });
    } else {
      await actor.createEmbeddedDocuments("Item", itemsData);
    }
  }

  const itemCollection = actor.items ? Array.from(actor.items.values ? actor.items.values() : actor.items) : [];
  let activitiesCount = 0;
  for (const item of itemCollection) {
    const acts = item?.system?.activities;
    if (!acts) continue;
    if (typeof acts.size === "number") {
      activitiesCount += acts.size;
    } else if (typeof acts === "object") {
      activitiesCount += Object.keys(acts).length;
    }
  }

  return {
    status: "completed",
    actorUuid: actor.uuid,
    actorId: actor.id,
    name: actor.name,
    itemCount: typeof actor.items?.size === "number" ? actor.items.size : itemCollection.length,
    activitiesCount,
    source: meta.source || "",
    origin: meta.origin || "",
    fellBackToEnglish: Boolean(meta.fellBackToEnglish),
  };
}`;
}
