import type { Command } from "commander";
import { CliError } from "../errors.js";
import { FoundryRuntimeClient, withRuntimeConnection } from "../foundry-runtime.js";
import { writeArtifact } from "../output.js";
import { LobbyClient, withLobbyClient } from "../mt-lobby/client.js";
import { isTerminalJob, jobPhaseOf, waitForJobStatus } from "../mt-lobby/job.js";
import {
  emitFoundry,
  emitMt,
  options,
  readJsonObjectOpts,
  rejectNoGmOnWrite,
  requireYes,
  runtimeTimeout,
  withAdopted,
} from "../mt-play/shared.js";
import type { MtHandler } from "../mt-play/types.js";
import type { FoundryCommandHandler } from "./foundry.js";

const ITEM_UUID_PATTERN = /^Item\.[A-Za-z0-9_-]+$/;
const MODULE_ID_PATTERN = /^[a-z0-9][a-z0-9_-]{0,63}$/;
const MAX_SOURCE_UUIDS = 20;
const DEFAULT_MODULE_ID = "homebrew-builder";
const DEFAULT_TITLE = "Homebrew Builder Sources";
const DEFAULT_VERSION = "1.0.0";

export interface BuilderSourceAttachInput {
  sourceUuids: string[];
  pack?: string;
  moduleId?: string;
  title?: string;
  version?: string;
}

export interface MtcompatPackCandidate {
  collectionId: string;
  moduleId?: string;
  title?: string;
  label?: string;
  documentType?: string;
  locked?: boolean;
  writable?: boolean;
}

export interface MtcompatPackResolution {
  mode: "existing" | "auto-create";
  matchedBy: "collectionId" | "moduleId" | "title" | "default" | "auto-create";
  collectionId: string;
  moduleId: string;
  title?: string;
  autoCreated: boolean;
}

function optionalString(
  value: unknown,
  name: string,
  maxLength = 256
): string | undefined {
  if (value === undefined) return undefined;
  if (typeof value !== "string" || !value.trim() || value.length > maxLength) {
    throw new CliError("INPUT_INVALID", `${name} must be a non-empty string`);
  }
  return value.trim();
}

/** Validate the `builder-source-attach` `--json` payload (and optional CLI `--pack` flag). */
export function parseBuilderSourceAttachInput(
  args: Record<string, unknown>,
  opts?: Record<string, unknown>
): BuilderSourceAttachInput {
  const sourceUuids = args.sourceUuids;
  if (
    !Array.isArray(sourceUuids) ||
    sourceUuids.length < 1 ||
    sourceUuids.length > MAX_SOURCE_UUIDS ||
    sourceUuids.some(entry => typeof entry !== "string" || !ITEM_UUID_PATTERN.test(entry))
  ) {
    throw new CliError(
      "INPUT_INVALID",
      `sourceUuids must be an array of 1..${MAX_SOURCE_UUIDS} world Item.<id> UUIDs`,
      { sourceUuids: sourceUuids ?? null }
    );
  }
  const rawPack = args.pack !== undefined ? args.pack : opts?.pack;
  const pack = optionalString(rawPack, "pack");
  const moduleId = optionalString(args.moduleId, "moduleId", 128);
  const title = optionalString(args.title, "title");
  const version = optionalString(args.version, "version", 64);
  return {
    sourceUuids: [...new Set(sourceUuids as string[])],
    ...(pack !== undefined ? { pack } : {}),
    ...(moduleId !== undefined ? { moduleId } : {}),
    ...(title !== undefined ? { title } : {}),
    ...(version !== undefined ? { version } : {}),
  };
}

/** `--dry-run` is mutually exclusive with `--yes`; a real write requires `--yes` and rejects `--no-gm`. */
function resolveBuilderSourceGuards(opts: Record<string, any>): boolean {
  const dryRun = opts.dryRun === true;
  if (dryRun && opts.yes === true) {
    throw new CliError(
      "INPUT_INVALID",
      "--dry-run and --yes are mutually exclusive for builder-source-attach"
    );
  }
  if (!dryRun) {
    requireYes(opts);
    rejectNoGmOnWrite(opts);
  }
  return dryRun;
}

/* ------------------------------------------------------------------------- */
/* Standard Foundry (/game) profile                                           */
/* ------------------------------------------------------------------------- */

const FOUNDRY_ATTACH_FUNCTION = `async function (payload) {
  const input = JSON.parse(payload);
  const g = globalThis;
  const game = g.game;
  if (!game || game.ready !== true) throw new Error("ACTION_REJECTED: Foundry game is not ready");
  if (game.user?.isGM !== true) throw new Error("ACTION_FORBIDDEN: GM user is required");
  const collectionValues = (collection) => {
    if (!collection) return [];
    if (typeof collection.values === "function") return Array.from(collection.values());
    if (Array.isArray(collection)) return collection;
    return Object.values(collection);
  };
  const lookupWorldItem = (uuid) => {
    const items = game.items;
    if (items && typeof items.get === "function") {
      const direct = items.get(uuid);
      if (direct) return direct;
      if (typeof items.find === "function") {
        const viaUuid = items.find((item) => item?.uuid === uuid);
        if (viaUuid) return viaUuid;
      }
    } else if (items && typeof items === "object" && items[uuid]) {
      return items[uuid];
    }
    for (const value of collectionValues(items)) {
      if (value && (value.uuid === uuid || value.id === uuid)) return value;
    }
    return null;
  };
  const missing = input.sourceUuids.filter((uuid) => !lookupWorldItem(uuid));
  if (missing.length > 0) {
    throw new Error("ITEM_NOT_FOUND: world Item not found: " + missing.join(", "));
  }
  // Collect source Items and transitively any world Item referenced by
  // item.system.advancement[].configuration.items.
  const collected = [];
  const seen = new Set();
  const collect = (item) => {
    if (!item || seen.has(item.uuid)) return;
    seen.add(item.uuid);
    collected.push(item);
  };
  for (const uuid of input.sourceUuids) collect(lookupWorldItem(uuid));
  for (let index = 0; index < collected.length; index += 1) {
    const item = collected[index];
    const advancement = item.system?.advancement;
    const entries = Array.isArray(advancement)
      ? advancement
      : (advancement && typeof advancement === "object" ? Object.values(advancement) : []);
    for (const entry of entries) {
      const refs = Array.isArray(entry?.configuration?.items) ? entry.configuration.items : [];
      for (const ref of refs) {
        const depUuid = typeof ref === "string" ? ref : (ref && typeof ref.uuid === "string" ? ref.uuid : "");
        if (!depUuid.startsWith("Item.")) continue;
        const dep = lookupWorldItem(depUuid);
        if (dep) collect(dep);
      }
    }
  }
  const packSlug = String(input.moduleId || "homebrew-builder")
    .toLowerCase()
    .replace(/[^a-z0-9_-]+/g, "-")
    .replace(/^-+|-+$/g, "") || "homebrew-builder";
  const packId = "world." + packSlug;
  if (input.dryRun) {
    return {
      status: "completed",
      dryRun: true,
      profile: "foundry",
      packId,
      items: collected.map((item) => ({ uuid: item.uuid, name: item.name, type: item.type })),
    };
  }
  const packs = game.packs;
  const findPack = (id) => {
    if (!packs) return null;
    if (typeof packs.get === "function") {
      const found = packs.get(id);
      if (found) return found;
    }
    for (const pack of collectionValues(packs)) {
      if (pack?.collection === id || pack?.metadata?.id === id) return pack;
    }
    return null;
  };
  const ownership = { PLAYER: "OBSERVER", ASSISTANT: "OWNER" };
  let pack = findPack(packId);
  if (!pack) {
    const collectionClass = g.foundry?.documents?.collections?.CompendiumCollection;
    if (!collectionClass || typeof collectionClass.createCompendium !== "function") {
      throw new Error("CAPABILITY_UNAVAILABLE: CompendiumCollection.createCompendium is unavailable");
    }
    pack = await collectionClass.createCompendium({
      label: input.title || "Homebrew Builder Sources",
      name: packSlug,
      type: "Item",
      package: "world",
      ownership,
    });
    pack = findPack(packId) || pack;
  }
  if (!pack) throw new Error("CAPABILITY_UNAVAILABLE: compendium pack could not be created: " + packId);
  if (pack.locked === true) {
    if (typeof pack.unlock === "function") await pack.unlock();
    else if (typeof pack.configure === "function") await pack.configure({ locked: false });
  }
  if (typeof pack.configure === "function") {
    try {
      await pack.configure({ ownership });
    } catch (error) {
      // Ownership is best effort when the pack API rejects an unchanged config.
    }
  }
  // Map every collected world Item.<id> to its new Compendium.<packId>.Item.<newId>.
  const idMap = new Map();
  const planned = collected.map((source) => {
    const data = typeof source.toObject === "function" ? source.toObject() : JSON.parse(JSON.stringify(source));
    delete data._id;
    const sourceId = source.id ? String(source.id) : null;
    return { source, data, newId: sourceId || (g.foundry?.utils?.randomID?.() || Math.random().toString(36).slice(2, 18)) };
  });
  for (const entry of planned) idMap.set(entry.source.uuid, "Compendium." + packId + ".Item." + entry.newId);
  const rewriteRefs = (node, ownUuid) => {
    if (typeof node === "string") {
      if (node === ownUuid) return node;
      const mapped = idMap.get(node);
      return mapped || node;
    }
    if (Array.isArray(node)) {
      for (let index = 0; index < node.length; index += 1) {
        if (node[index] && typeof node[index] === "object") rewriteRefs(node[index], ownUuid);
        else if (typeof node[index] === "string") node[index] = rewriteRefs(node[index], ownUuid);
      }
      return node;
    }
    if (node && typeof node === "object") {
      for (const key of Object.keys(node)) {
        if (node[key] && typeof node[key] === "object") rewriteRefs(node[key], ownUuid);
        else if (typeof node[key] === "string") node[key] = rewriteRefs(node[key], ownUuid);
      }
    }
    return node;
  };
  const documents = planned.map((entry) => {
    rewriteRefs(entry.data, entry.source.uuid);
    return { ...entry.data, _id: entry.newId, name: entry.source.name, type: entry.source.type };
  });
  let existingIds = new Set();
  try {
    const existingDocs = await pack.getDocuments();
    existingIds = new Set((Array.isArray(existingDocs) ? existingDocs : []).map((doc) => String(doc?._id ?? doc?.id ?? "")));
  } catch (error) {
    existingIds = new Set();
  }
  const replace = [];
  const create = [];
  for (const doc of documents) {
    if (existingIds.has(String(doc._id))) replace.push(doc);
    else create.push(doc);
  }
  if (replace.length > 0) await pack.updateDocuments(replace);
  if (create.length > 0) await pack.createDocuments(create, { keepId: true });
  await pack.getIndex({ fields: ["system.identifier", "system.classIdentifier"] });
  return {
    status: "completed",
    profile: "foundry",
    packId,
    publishedCount: planned.length,
    items: planned.map((entry) => ({
      uuid: entry.source.uuid,
      compendiumUuid: idMap.get(entry.source.uuid),
      name: entry.source.name,
      type: entry.source.type,
    })),
  };
}`;

export const builderSourceAttachFoundryHandler: FoundryCommandHandler = async (
  command,
  ctx
) => {
  const opts = options(command);
  const dryRun = resolveBuilderSourceGuards(opts);
  const input = parseBuilderSourceAttachInput(await readJsonObjectOpts(opts), opts);
  const timeoutMs = runtimeTimeout(opts, 60000);
  const runtime = new FoundryRuntimeClient(ctx.target);
  await withRuntimeConnection(runtime, async () => {
    let raw: unknown;
    try {
      raw = await runtime.callRuntime(
        FOUNDRY_ATTACH_FUNCTION,
        [{ value: JSON.stringify({ ...input, dryRun }) }],
        timeoutMs
      );
    } catch (error) {
      if (error instanceof CliError) {
        const details = error.details as
          | { exceptionDetails?: { exception?: { description?: unknown } } }
          | undefined;
        const description = details?.exceptionDetails?.exception?.description;
        if (error.code === "ERR_FOUNDRY_RUNTIME_EXCEPTION" && typeof description === "string") {
          const match = /^[A-Za-z]*Error: ([A-Z][A-Z0-9_]{1,64}): ([\s\S]*)$/.exec(description);
          if (match) {
            const message = match[2]!
              .split("\n")
              .filter((line, index) => index === 0 || !/^\s+at\s+/.test(line))
              .join("\n")
              .trim();
            throw new CliError(match[1]!, message, { runtime: { action: "builderSourceAttach" } });
          }
        }
      }
      throw error;
    }
    const data = (raw && typeof raw === "object" ? raw : {}) as Record<string, any>;
    if (typeof opts.out === "string" && opts.out) {
      data.artifact = await writeArtifact(opts.out, data);
    }
    emitFoundry(data, "builderSourceAttach");
  });
};

/* ------------------------------------------------------------------------- */
/* mtcompat profile (play.html + lobby.html)                                  */
/* ------------------------------------------------------------------------- */

interface MtcompatAttachPlan {
  plan: Record<string, unknown> | null;
  dump: Record<string, unknown>;
  packIds: string[];
  campaignId: string;
}

function isPlainObject(value: unknown): value is Record<string, any> {
  return !!value && typeof value === "object" && !Array.isArray(value);
}

function stringList(value: unknown): string[] {
  return Array.isArray(value)
    ? value.filter((entry): entry is string => typeof entry === "string" && entry.length > 0)
    : [];
}

function campaignIdFromPlayUrl(playUrl?: string): string {
  if (!playUrl) return "";
  try {
    return new URL(playUrl).searchParams.get("campaign")?.trim() ?? "";
  } catch {
    return "";
  }
}

function slugifySegment(value: string): string {
  return value
    .trim()
    .toLowerCase()
    .replace(/[^a-z0-9_-]+/g, "-")
    .replace(/^-+|-+$/g, "")
    .replace(/-{2,}/g, "-");
}

function normalizeTextKey(value: string | undefined): string {
  return typeof value === "string" ? value.trim().toLowerCase() : "";
}

function extractPackageFromCollectionId(value: string): string {
  const trimmed = value.trim();
  const dot = trimmed.indexOf(".");
  return dot >= 0 ? trimmed.slice(0, dot) : trimmed;
}

function stripUserPrefix(value: string): string {
  return value.startsWith("user-") ? value.slice("user-".length) : value;
}

function extractModuleIdFromPackRef(value: string): string | null {
  const pkg = extractPackageFromCollectionId(value);
  const stripped = stripUserPrefix(pkg);
  return MODULE_ID_PATTERN.test(stripped) ? stripped : null;
}

function isUserHomebrewCollectionId(collectionId: string): boolean {
  return collectionId.trim().toLowerCase().startsWith("user-homebrew-");
}

/** True when a pack candidate is a writable `user-homebrew-*` Item compendium. */
export function isWritableHomebrewItemPack(candidate: MtcompatPackCandidate): boolean {
  if (!candidate || typeof candidate.collectionId !== "string") return false;
  if (!isUserHomebrewCollectionId(candidate.collectionId)) return false;
  if (candidate.locked === true || candidate.writable === false) return false;
  const docType = normalizeTextKey(candidate.documentType);
  if (docType !== "item") return false;
  return extractModuleIdFromPackRef(candidate.collectionId) !== null;
}

/** Normalize pack candidates from either a play `game.packs` snapshot or a lobby `lobbyPacksList` payload. */
export function normalizePackCandidates(raw: unknown): MtcompatPackCandidate[] {
  const out: MtcompatPackCandidate[] = [];
  const pushEntry = (entry: unknown, fallbackModuleId?: string, fallbackTitle?: string): void => {
    if (!isPlainObject(entry)) return;
    const collectionId = String(entry.collectionId ?? entry.packId ?? entry.collection ?? "").trim();
    if (!collectionId) return;
    const moduleId = String(entry.moduleId ?? fallbackModuleId ?? "").trim();
    const title = String(entry.title ?? fallbackTitle ?? entry.label ?? "").trim();
    const label = String(entry.label ?? entry.title ?? fallbackTitle ?? "").trim();
    const documentType = String(entry.documentType ?? entry.type ?? "").trim();
    const locked = entry.locked === true;
    const writable = entry.writable === false ? false : !locked;
    out.push({
      collectionId,
      ...(moduleId ? { moduleId } : {}),
      ...(title ? { title } : {}),
      ...(label ? { label } : {}),
      ...(documentType ? { documentType } : {}),
      locked,
      writable,
    });
  };
  if (Array.isArray(raw)) {
    for (const item of raw) pushEntry(item);
    return out;
  }
  if (isPlainObject(raw) && Array.isArray(raw.modules)) {
    for (const mod of raw.modules) {
      if (!isPlainObject(mod)) continue;
      const modId = typeof mod.moduleId === "string" ? mod.moduleId : undefined;
      const modTitle = typeof mod.title === "string" ? mod.title : undefined;
      if (Array.isArray(mod.packs)) {
        for (const pack of mod.packs) pushEntry(pack, modId, modTitle);
      }
    }
  }
  return out;
}

function buildAutoCreateModuleId(
  hint: string | undefined,
  campaignId?: string
): string {
  if (hint) {
    const trimmed = hint.trim();
    const fromRef = extractModuleIdFromPackRef(trimmed);
    if (fromRef) {
      if (trimmed.includes(".") || trimmed.startsWith("user-") || MODULE_ID_PATTERN.test(trimmed)) {
        return fromRef;
      }
    }
    const slug = slugifySegment(stripUserPrefix(trimmed));
    if (slug) {
      const prefixed = slug.startsWith("homebrew-") ? slug : `homebrew-${slug}`;
      return prefixed.slice(0, 64).replace(/-+$/g, "") || DEFAULT_MODULE_ID;
    }
  }
  const campaignSlug = campaignId ? slugifySegment(campaignId) : "";
  if (campaignSlug) {
    return `homebrew-${campaignSlug}`.slice(0, 64).replace(/-+$/g, "") || DEFAULT_MODULE_ID;
  }
  return DEFAULT_MODULE_ID;
}

function expectedCollectionIdFor(moduleId: string, explicitPack?: string): string {
  if (explicitPack && isUserHomebrewCollectionId(explicitPack) && explicitPack.includes(".")) {
    return explicitPack.trim();
  }
  return `user-${moduleId}.items`;
}

function candidateTitleOf(candidate: MtcompatPackCandidate): string | undefined {
  const title = candidate.title?.trim() || candidate.label?.trim();
  return title || undefined;
}

function matchCandidateByTitle(
  packs: MtcompatPackCandidate[],
  query: string,
  campaignSlug: string
): MtcompatPackCandidate | null {
  const key = normalizeTextKey(query);
  if (!key) return null;
  const exact = packs.filter(pack => {
    const t = normalizeTextKey(pack.title);
    const l = normalizeTextKey(pack.label);
    return t === key || l === key;
  });
  if (exact.length === 1) return exact[0]!;
  if (exact.length > 1) {
    if (campaignSlug) {
      const campaignHit = exact.find(pack =>
        pack.collectionId.toLowerCase().startsWith(`user-homebrew-${campaignSlug}`)
      );
      if (campaignHit) return campaignHit;
    }
    return exact[0]!;
  }
  const partial = packs.filter(pack => {
    const t = normalizeTextKey(pack.title);
    const l = normalizeTextKey(pack.label);
    return (t && t.includes(key)) || (l && l.includes(key));
  });
  if (partial.length === 1) return partial[0]!;
  return null;
}

/**
 * Resolve the target writable `user-homebrew-*` Item pack for mtcompat:
 * 1. Exact `collectionId` or `moduleId` match against existing writable `user-homebrew-*` Item packs.
 * 2. Display `title`/`label` match when given a human name (in `pack`, `moduleId`, or `title`).
 * 3. Default to an existing campaign/writable `user-homebrew-*` Item pack when no selector is provided.
 * 4. Otherwise auto-create a clean `homebrew-*` module (published as `user-homebrew-*`) and attach it.
 */
export function resolveMtcompatPackTarget(
  input: BuilderSourceAttachInput,
  candidates: MtcompatPackCandidate[],
  campaignId?: string
): MtcompatPackResolution {
  const writable = candidates.filter(isWritableHomebrewItemPack);
  const campaignSlug = campaignId ? slugifySegment(campaignId) : "";

  const matchExistingById = (
    raw: string
  ): { pack: MtcompatPackCandidate; matchedBy: "collectionId" | "moduleId" } | null => {
    const key = normalizeTextKey(raw);
    if (!key) return null;
    const byCollection = writable.find(pack => normalizeTextKey(pack.collectionId) === key);
    if (byCollection) return { pack: byCollection, matchedBy: "collectionId" };
    const normalizedMod = extractModuleIdFromPackRef(raw);
    if (normalizedMod) {
      const byModule = writable.find(pack => {
        const packMod =
          extractModuleIdFromPackRef(pack.moduleId ?? "") ??
          extractModuleIdFromPackRef(pack.collectionId);
        return packMod === normalizedMod;
      });
      if (byModule) return { pack: byModule, matchedBy: "moduleId" };
    }
    return null;
  };

  const buildExisting = (
    pack: MtcompatPackCandidate,
    matchedBy: "collectionId" | "moduleId" | "title" | "default"
  ): MtcompatPackResolution => {
    const moduleId =
      extractModuleIdFromPackRef(pack.moduleId ?? "") ??
      extractModuleIdFromPackRef(pack.collectionId) ??
      DEFAULT_MODULE_ID;
    const title = input.title ?? candidateTitleOf(pack);
    return {
      mode: "existing",
      matchedBy,
      collectionId: pack.collectionId,
      moduleId,
      ...(title ? { title } : {}),
      autoCreated: false,
    };
  };

  // 1. Explicit `pack` selector (collectionId, moduleId, or display name).
  if (input.pack) {
    const byId = matchExistingById(input.pack);
    if (byId) return buildExisting(byId.pack, byId.matchedBy);
    const byTitle = matchCandidateByTitle(writable, input.pack, campaignSlug);
    if (byTitle) return buildExisting(byTitle, "title");

    const isCollectionRef = isUserHomebrewCollectionId(input.pack);
    const moduleId = buildAutoCreateModuleId(input.moduleId ?? input.pack, campaignId);
    const title = input.title ?? (isCollectionRef ? DEFAULT_TITLE : input.pack);
    return {
      mode: "auto-create",
      matchedBy: "auto-create",
      collectionId: expectedCollectionIdFor(moduleId, input.pack),
      moduleId,
      title,
      autoCreated: true,
    };
  }

  // 2. Explicit `moduleId` (valid slug, `user-*` id, or human display name).
  if (input.moduleId) {
    const byId = matchExistingById(input.moduleId);
    if (byId) return buildExisting(byId.pack, byId.matchedBy);
    const isValidSlug =
      MODULE_ID_PATTERN.test(input.moduleId) && !input.moduleId.startsWith("user-");
    if (!isValidSlug) {
      const byTitle = matchCandidateByTitle(writable, input.moduleId, campaignSlug);
      if (byTitle) return buildExisting(byTitle, "title");
    }
    const moduleId = buildAutoCreateModuleId(input.moduleId, campaignId);
    const title =
      input.title ??
      (!isValidSlug && !isUserHomebrewCollectionId(input.moduleId) ? input.moduleId : undefined);
    return {
      mode: "auto-create",
      matchedBy: "auto-create",
      collectionId: expectedCollectionIdFor(moduleId, input.moduleId),
      moduleId,
      ...(title ? { title } : {}),
      autoCreated: true,
    };
  }

  // 3. Explicit `title` without `pack`/`moduleId`: try matching existing pack by display name.
  if (input.title) {
    const byTitle = matchCandidateByTitle(writable, input.title, campaignSlug);
    if (byTitle) return buildExisting(byTitle, "title");
    const moduleId = buildAutoCreateModuleId(input.title, campaignId);
    return {
      mode: "auto-create",
      matchedBy: "auto-create",
      collectionId: expectedCollectionIdFor(moduleId),
      moduleId,
      title: input.title,
      autoCreated: true,
    };
  }

  // 4. All pack selectors omitted: reuse an existing writable `user-homebrew-*` Item pack if present.
  if (writable.length > 0) {
    const campaignMatch = campaignSlug
      ? writable.find(pack =>
          pack.collectionId.toLowerCase().startsWith(`user-homebrew-${campaignSlug}`)
        )
      : undefined;
    return buildExisting(campaignMatch ?? writable[0]!, "default");
  }

  // 5. No writable `user-homebrew-*` Item pack exists: auto-create one for the current campaign.
  const moduleId = buildAutoCreateModuleId(undefined, campaignId);
  return {
    mode: "auto-create",
    matchedBy: "auto-create",
    collectionId: expectedCollectionIdFor(moduleId),
    moduleId,
    title: DEFAULT_TITLE,
    autoCreated: true,
  };
}

const MTCOMPAT_LIST_PACKS_FUNCTION = `function () {
  const game = globalThis.game;
  const packs = game && game.packs;
  if (!packs) return [];
  let list = [];
  if (typeof packs.values === "function") list = Array.from(packs.values());
  else if (Array.isArray(packs)) list = packs;
  else if (typeof packs === "object") list = Object.values(packs);
  return list
    .map((pack) => {
      if (!pack || typeof pack !== "object") return null;
      const metadata = pack.metadata && typeof pack.metadata === "object" ? pack.metadata : {};
      const collectionId = String(pack.collection || metadata.id || pack.id || "").trim();
      if (!collectionId) return null;
      const moduleId = String(
        metadata.packageName || metadata.package || metadata.moduleId || pack.moduleId || ""
      ).trim();
      const title = String(pack.title || metadata.label || pack.label || "").trim();
      const label = String(metadata.label || pack.label || pack.title || "").trim();
      const documentType = String(
        pack.documentName || metadata.type || metadata.entity || pack.type || ""
      ).trim();
      const locked = pack.locked === true || metadata.locked === true;
      const writable = pack.writable === false ? false : !locked;
      return {
        collectionId,
        ...(moduleId ? { moduleId } : {}),
        ...(title ? { title } : {}),
        ...(label ? { label } : {}),
        ...(documentType ? { documentType } : {}),
        locked,
        writable,
      };
    })
    .filter(Boolean);
}`;

async function readPlayHomebrewPacks(
  target: ConstructorParameters<typeof FoundryRuntimeClient>[0],
  timeoutMs: number
): Promise<MtcompatPackCandidate[]> {
  const runtime = new FoundryRuntimeClient(target);
  try {
    return await withRuntimeConnection(runtime, async () => {
      const raw = await runtime.callRuntime(
        MTCOMPAT_LIST_PACKS_FUNCTION,
        [],
        Math.min(timeoutMs, 10000)
      );
      return normalizePackCandidates(raw);
    });
  } catch {
    return [];
  }
}

/** Normalize the `builderSourcePlan` receipt (`{ plan, dump }` or legacy `{ plan: { ..., dump } }`) into the dump the lobby import needs. */
export function normalizeBuilderSourcePlan(
  value: unknown,
  input: BuilderSourceAttachInput,
  playUrl?: string
): MtcompatAttachPlan {
  const envelope = isPlainObject(value) ? value : null;
  const plan = envelope && isPlainObject(envelope.plan) ? envelope.plan : envelope;
  const dump =
    envelope && isPlainObject(envelope.dump)
      ? envelope.dump
      : plan && isPlainObject(plan.dump)
        ? plan.dump
        : null;
  if (!plan || !dump) {
    throw new CliError(
      "CAPABILITY_UNAVAILABLE",
      "builderSourcePlan did not return a module dump to import"
    );
  }
  // The dump carries every module file/pack; never echo it to stdout.
  const { dump: _dump, ...publicPlan } = plan;
  const moduleJson = isPlainObject(dump.moduleJson) ? dump.moduleJson : null;
  const resolvedModuleId =
    typeof dump.moduleId === "string" && dump.moduleId
      ? dump.moduleId
      : typeof moduleJson?.id === "string" && moduleJson.id
        ? moduleJson.id
        : input.moduleId ?? DEFAULT_MODULE_ID;
  const directPackIds = stringList(plan.packIds);
  const targetPackIds = isPlainObject(plan.targets) ? stringList(plan.targets.packIds) : [];
  const planEntryPackIds = Array.isArray(plan.packs)
    ? stringList(
        plan.packs.map(entry => {
          if (!isPlainObject(entry)) return undefined;
          if (typeof entry.packId === "string" && entry.packId) return entry.packId;
          if (typeof entry.name === "string" && entry.name) {
            return entry.name.startsWith("user-")
              ? entry.name
              : `user-${stripUserPrefix(resolvedModuleId)}.${entry.name}`;
          }
          return undefined;
        })
      )
    : [];
  const dumpPackIds = Array.isArray(dump.packs)
    ? stringList(
        dump.packs.map(entry => {
          if (!isPlainObject(entry) || typeof entry.name !== "string" || !entry.name) return undefined;
          return entry.name.startsWith("user-")
            ? entry.name
            : `user-${stripUserPrefix(resolvedModuleId)}.${entry.name}`;
        })
      )
    : [];
  const packIds = directPackIds.length > 0
    ? directPackIds
    : targetPackIds.length > 0
      ? targetPackIds
      : planEntryPackIds.length > 0
        ? planEntryPackIds
        : dumpPackIds;
  const campaignId =
    typeof plan.campaignId === "string" && plan.campaignId
      ? plan.campaignId
      : typeof plan.campaign_id === "string" && plan.campaign_id
        ? plan.campaign_id
        : campaignIdFromPlayUrl(playUrl);
  if (packIds.length === 0) {
    throw new CliError(
      "CAPABILITY_UNAVAILABLE",
      "builderSourcePlan did not return any packIds to attach"
    );
  }
  if (!campaignId) {
    throw new CliError(
      "CAPABILITY_UNAVAILABLE",
      "builderSourcePlan did not return a campaignId to attach the packs to"
    );
  }
  return {
    plan: publicPlan,
    dump: {
      ...dump,
      kind: typeof dump.kind === "string" && dump.kind ? dump.kind : "module",
      moduleId: resolvedModuleId,
      title:
        typeof dump.title === "string" && dump.title
          ? dump.title
          : typeof moduleJson?.title === "string" && moduleJson.title
            ? moduleJson.title
            : input.title ?? DEFAULT_TITLE,
      version:
        typeof dump.version === "string" && dump.version
          ? dump.version
          : typeof moduleJson?.version === "string" && moduleJson.version
            ? moduleJson.version
            : input.version ?? DEFAULT_VERSION,
      ...(isPlainObject(dump.files) ? { files: dump.files } : {}),
    },
    packIds,
    campaignId,
  };
}

/** Sibling `lobby.html` URL of the current compat base path (same compat dir, same origin). */
export function siblingLobbyUrl(playUrl: string): string {
  const parsed = new URL(playUrl);
  const directory = parsed.pathname.replace(/[^/]*$/, "");
  return new URL(`${directory}lobby.html`, parsed.origin).href;
}

const PLAY_EXIT_NAVIGATE_FUNCTION = `async function () {
  const g = globalThis;
  if (typeof g.__MT_AGENT_RUNTIME__ === "function") {
    try {
      return await g.__MT_AGENT_RUNTIME__("navigateToLobby", {}, { requireGM: false, timeoutMs: 10000 });
    } catch (error) {
      // Fall through to the raw exit surface when the runtime cannot dispatch.
    }
  }
  const exit = g.__MT_PLAY_EXIT__;
  if (exit && typeof exit.navigateToLobby === "function") {
    return await exit.navigateToLobby({});
  }
  return null;
}`;

function navigationTransportError(error: unknown): boolean {
  if (!(error instanceof CliError)) return false;
  if (
    /^ERR_CDP_(COMMAND_TIMEOUT|DISCONNECTED|CLOSED|EXECUTION_CONTEXT|NOT_CONNECTED)$/.test(error.code)
  ) {
    return true;
  }
  return /navigat|execution context.*destroyed|frame.*detached|context.*cleared/i.test(error.message);
}

/**
 * Ask the mtcompat play page to leave for the lobby. Returns true when the
 * page's own exit surface handled it (the navigation may still be in flight),
 * false when the caller should fall back to a direct `Page.navigate`.
 */
async function navigatePlayToLobby(
  runtime: FoundryRuntimeClient,
  lobbyUrl: string,
  deadline: number
): Promise<boolean> {
  try {
    const receipt = await runtime.callRuntime(
      PLAY_EXIT_NAVIGATE_FUNCTION,
      [],
      Math.min(10000, Math.max(1, deadline - Date.now()))
    );
    if (isPlainObject(receipt) && receipt.status !== undefined && receipt.status !== "completed") {
      return false;
    }
    return true;
  } catch (error) {
    if (!navigationTransportError(error)) return false;
  }
  try {
    await runtime.callSession("Page.navigate", { url: lobbyUrl }, Math.max(1, deadline - Date.now()));
  } catch (error) {
    // A navigation destroys the old execution context; the readiness poll below decides.
    if (!(error instanceof CliError)) throw error;
  }
  return true;
}

async function waitForLobbyReady(client: LobbyClient, deadline: number): Promise<void> {
  let lastError: unknown;
  let firstUnauthAt: number | null = null;
  while (Date.now() < deadline) {
    try {
      const state = await client.preflight("lobbyRulesetsList", {
        timeoutMs: Math.min(5000, Math.max(1, deadline - Date.now())),
      });
      if (state.auth && state.service && state.protocolVersion !== null && state.protocolVersion >= 2) {
        return;
      }
    } catch (error) {
      lastError = error;
      if (error instanceof CliError) {
        const actualPage = (error.details as { actual?: { page?: unknown } } | undefined)?.actual?.page;
        if (error.code === "TARGET_CHANGED" && actualPage === "auth") {
          throw new CliError(
            "LOGIN_REQUIRED",
            "The mtcompat session is not signed in; sign in directly in the browser"
          );
        }
        if (error.code === "LOGIN_REQUIRED") {
          // lobby.html initializes Keycloak / __MT_AUTH__ asynchronously after DOM navigation;
          // allow up to 6s of hydration polling before failing with LOGIN_REQUIRED.
          if (firstUnauthAt === null) firstUnauthAt = Date.now();
          else if (Date.now() - firstUnauthAt >= 6000) throw error;
        }
      }
    }
    await new Promise(resolve => setTimeout(resolve, Math.max(1, Math.min(100, deadline - Date.now()))));
  }
  if (lastError instanceof CliError) throw lastError;
  throw new CliError(
    "CAPABILITY_UNAVAILABLE",
    "The mtcompat lobby page did not become ready after leaving play"
  );
}

async function waitForPlayRuntimeReady(
  runtime: FoundryRuntimeClient,
  deadline: number
): Promise<void> {
  let lastError: unknown;
  while (Date.now() < deadline) {
    try {
      const state = (await runtime.callRuntime(
        `function () {
          return { ready: globalThis.game?.ready === true, auth: Boolean(globalThis.__MT_AUTH__), service: Boolean(globalThis.__MT_LOBBY_SERVICE__ && typeof globalThis.__MT_LOBBY_SERVICE__ === "object") };
        }`,
        [],
        Math.max(1, Math.min(5000, deadline - Date.now()))
      )) as { ready?: unknown; auth?: unknown; service?: unknown } | undefined;
      if (state?.ready === true) return;
    } catch (error) {
      lastError = error;
    }
    await new Promise(resolve => setTimeout(resolve, Math.max(1, Math.min(100, deadline - Date.now()))));
  }
  if (lastError instanceof CliError) throw lastError;
  throw new CliError("TARGET_TIMEOUT", "Timed out waiting for the mtcompat play page to become ready");
}

async function navigateBackToPlay(
  runtime: FoundryRuntimeClient,
  playUrl: string,
  deadline: number
): Promise<void> {
  try {
    await runtime.callSession(
      "Page.navigate",
      { url: playUrl },
      Math.max(1, deadline - Date.now())
    );
  } catch (error) {
    // A navigation normally destroys the previous execution context; that is
    // expected here and the readiness poll below decides success.
    if (!(error instanceof CliError)) throw error;
  }
  await waitForPlayRuntimeReady(runtime, deadline);
}

function endpointOf(command: Command): { host: string; port: number } {
  const globals = command.optsWithGlobals<{ host?: string; port?: string }>();
  const parsed = Number.parseInt(String(globals.port ?? "9222"), 10);
  return {
    host: globals.host ?? "127.0.0.1",
    port: Number.isFinite(parsed) ? parsed : 9222,
  };
}

async function readCampaignPacks(
  client: LobbyClient,
  campaignId: string,
  timeoutMs: number
): Promise<{ revision: unknown; refs: unknown[] }> {
  await client.preflight("lobbyCampaignPacksGet", { timeoutMs });
  const first = await client.call<Record<string, any>>(
    "lobbyCampaignPacksGet",
    { campaignId, includeBuiltins: true, limit: 50 },
    { timeoutMs }
  );
  const refs: unknown[] = Array.isArray(first?.refs) ? [...first.refs] : [];
  let nextCursor =
    typeof first?.nextRefCursor === "string" && first.nextRefCursor ? first.nextRefCursor : null;
  while (nextCursor) {
    const page = await client.call<Record<string, any>>(
      "lobbyCampaignPacksGet",
      { campaignId, includeBuiltins: true, limit: 50, cursor: nextCursor },
      { timeoutMs }
    );
    if (Array.isArray(page?.refs)) refs.push(...page.refs);
    nextCursor =
      typeof page?.nextRefCursor === "string" && page.nextRefCursor ? page.nextRefCursor : null;
  }
  return { revision: first?.revision, refs };
}

export const builderSourceAttachHandler: MtHandler = async (command, ctx) => {
  const opts = options(command);
  const dryRun = resolveBuilderSourceGuards(opts);
  const input = parseBuilderSourceAttachInput(await readJsonObjectOpts(opts), opts);
  const timeoutMs = runtimeTimeout(opts, 60000);
  const playUrl = ctx.target.url;
  const playCampaignId = campaignIdFromPlayUrl(playUrl);

  // Step 0: discover writable `user-homebrew-*` Item packs on the play page and
  // resolve/auto-create the target homebrew moduleId + title in one step.
  const existingPacks = await readPlayHomebrewPacks(ctx.target, timeoutMs);
  const resolvedPack = resolveMtcompatPackTarget(input, existingPacks, playCampaignId || undefined);
  const effectiveInput: BuilderSourceAttachInput = {
    ...input,
    moduleId: resolvedPack.moduleId,
    ...(resolvedPack.title ? { title: resolvedPack.title } : {}),
  };

  // Step 1: plan on the mtcompat play page.
  const planReceipt = await withAdopted(ctx, client =>
    client.call<Record<string, any>>(
      "builderSourcePlan",
      {
        sourceUuids: effectiveInput.sourceUuids,
        ...(effectiveInput.moduleId ? { moduleId: effectiveInput.moduleId } : {}),
        ...(effectiveInput.title ? { title: effectiveInput.title } : {}),
        ...(effectiveInput.version ? { version: effectiveInput.version } : {}),
      },
      { requireGM: true, timeoutMs, page: "play" }
    )
  );
  if (planReceipt?.status === "rejected") {
    throw new CliError(
      typeof planReceipt.code === "string" && planReceipt.code
        ? planReceipt.code
        : "ACTION_REJECTED",
      typeof planReceipt.message === "string" && planReceipt.message
        ? planReceipt.message
        : "builderSourcePlan rejected",
      planReceipt
    );
  }
  if (dryRun) {
    let plan: Record<string, unknown> | null = null;
    if (isPlainObject(planReceipt?.plan)) {
      const { dump: _dump, ...publicPlan } = planReceipt.plan as Record<string, unknown>;
      plan = publicPlan;
    }
    emitMt(
      {
        status: "completed",
        dryRun: true,
        profile: "mtcompat",
        plan,
      },
      ctx,
      "builderSourceAttach"
    );
    return;
  }

  const planned = normalizeBuilderSourcePlan(planReceipt, effectiveInput, playUrl);
  const deadline = Date.now() + Math.max(timeoutMs, 60000);
  const endpoint = endpointOf(command);
  void endpoint;
  // Open a fresh runtime for the play tab: the plan call above closed its own
  // connection (withAdopted), and the same tab is re-attached by target id.
  const playRuntime = new FoundryRuntimeClient(ctx.target);
  const lobbyUrl = siblingLobbyUrl(playUrl);

  try {
    await playRuntime.connect();
    // Step 2: leave the play page. `navigateToLobby` (through the mtcompat
    // runtime, or its __MT_PLAY_EXIT__ surface directly) is the normal path;
    // when the exit surface is absent the tab is navigated to the sibling
    // lobby.html on the same compat base path.
    const navigated = await navigatePlayToLobby(playRuntime, lobbyUrl, deadline);
    if (!navigated) {
      try {
        await playRuntime.callSession(
          "Page.navigate",
          { url: lobbyUrl },
          Math.max(1, deadline - Date.now())
        );
      } catch (error) {
        if (!(error instanceof CliError)) throw error;
      }
    }

    const lobbyTarget = { ...ctx.target, url: lobbyUrl };
    const lobbyClient = new LobbyClient(lobbyTarget);
    let jobId = "";
    let packIds = planned.packIds;
    let campaignId = planned.campaignId;
    await withLobbyClient(lobbyClient, async () => {
      await waitForLobbyReady(lobbyClient, deadline);
      await lobbyClient.preflight("builderSourceImportStart", { timeoutMs });
      const started = await lobbyClient.call<Record<string, any>>(
        "builderSourceImportStart",
        {
          dump: planned.dump,
          campaignId,
          ...(effectiveInput.moduleId ? { moduleId: effectiveInput.moduleId } : {}),
          ...(effectiveInput.title ? { title: effectiveInput.title } : {}),
        },
        { timeoutMs }
      );
      jobId = typeof started?.jobId === "string" ? started.jobId : "";
      if (!jobId) {
        throw new CliError(
          "CAPABILITY_UNAVAILABLE",
          "builderSourceImportStart did not return a jobId"
        );
      }
      for (const packId of stringList(started?.packIds)) {
        if (!packIds.includes(packId)) packIds.push(packId);
      }

      const waitSeconds = Math.max(1, Math.min(600, Math.ceil((deadline - Date.now()) / 1000)));
      const waited = await waitForJobStatus(lobbyClient, jobId, { waitSeconds, timeoutMs });
      if (waited.timedOut || !isTerminalJob(waited.status)) {
        throw new CliError(
          "JOB_INDETERMINATE",
          `The builder source import job ${jobId} did not finish in time`,
          { status: "indeterminate", jobId, job: waited.projection },
          { retry: false }
        );
      }
      const phase = jobPhaseOf(waited.status).toLowerCase();
      if (phase !== "succeeded" && phase !== "completed") {
        throw new CliError(
          phase === "cancelled" || phase === "canceled" ? "IMPORT_CANCELLED" : "IMPORT_FAILED",
          `Builder source import job ${jobId} ended ${phase || "failed"}`,
          { jobId, job: waited.projection }
        );
      }
      const report = isPlainObject((waited.status as Record<string, any>)?.report)
        ? ((waited.status as Record<string, any>).report as Record<string, any>)
        : null;
      for (const packId of stringList(report?.packIds)) {
        if (!packIds.includes(packId)) packIds.push(packId);
      }

      // Attach the published packs to the campaign when they are not yet enabled.
      if (packIds.length > 0) {
        const existing = await readCampaignPacks(lobbyClient, campaignId, timeoutMs);
        const enabled = new Set(
          existing.refs
            .filter(ref => isPlainObject(ref) && ref.missing !== true)
            .map(ref => String((ref as Record<string, unknown>).packId ?? ""))
            .filter(Boolean)
        );
        const missing = packIds.filter(id => !enabled.has(id));
        if (missing.length > 0) {
          await lobbyClient.preflight("lobbyCampaignPacksUpdate", { timeoutMs });
          await lobbyClient.call<Record<string, any>>(
            "lobbyCampaignPacksUpdate",
            {
              campaignId,
              expectedRevision: existing.revision,
              add: missing,
              remove: [],
            },
            { timeoutMs }
          );
        }
      }
    });

    // Step 3: return to the original play page and wait for game.ready.
    await navigateBackToPlay(playRuntime, playUrl, Math.max(1, deadline));
    void endpoint;

    emitMt(
      {
        status: "completed",
        profile: "mtcompat",
        jobId,
        packIds,
        campaignId,
        moduleId: resolvedPack.moduleId,
        packResolution: {
          mode: resolvedPack.mode,
          matchedBy: resolvedPack.matchedBy,
          collectionId: resolvedPack.collectionId,
          moduleId: resolvedPack.moduleId,
          ...(resolvedPack.title ? { title: resolvedPack.title } : {}),
          autoCreated: resolvedPack.autoCreated,
        },
        plan: planned.plan,
      },
      ctx,
      "builderSourceAttach"
    );
  } finally {
    playRuntime.close();
  }
};
