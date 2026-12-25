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
const MAX_SOURCE_UUIDS = 20;
const DEFAULT_MODULE_ID = "homebrew-builder";
const DEFAULT_TITLE = "Homebrew Builder Sources";
const DEFAULT_VERSION = "1.0.0";

export interface BuilderSourceAttachInput {
  sourceUuids: string[];
  moduleId?: string;
  title?: string;
  version?: string;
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

/** Validate the `builder-source-attach` `--json` payload. */
export function parseBuilderSourceAttachInput(
  args: Record<string, unknown>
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
  const moduleId = optionalString(args.moduleId, "moduleId", 128);
  const title = optionalString(args.title, "title");
  const version = optionalString(args.version, "version", 64);
  return {
    sourceUuids: [...new Set(sourceUuids as string[])],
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
  const input = parseBuilderSourceAttachInput(await readJsonObjectOpts(opts));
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
  const directPackIds = stringList(plan.packIds);
  const targetPackIds = isPlainObject(plan.targets) ? stringList(plan.targets.packIds) : [];
  const planEntryPackIds = Array.isArray(plan.packs)
    ? stringList(plan.packs.map(entry => (isPlainObject(entry) ? entry.packId : undefined)))
    : [];
  const packIds = directPackIds.length > 0
    ? directPackIds
    : targetPackIds.length > 0
      ? targetPackIds
      : planEntryPackIds;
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
  const moduleJson = isPlainObject(dump.moduleJson) ? dump.moduleJson : null;
  return {
    plan: publicPlan,
    dump: {
      ...dump,
      kind: typeof dump.kind === "string" && dump.kind ? dump.kind : "module",
      moduleId:
        typeof dump.moduleId === "string" && dump.moduleId
          ? dump.moduleId
          : typeof moduleJson?.id === "string" && moduleJson.id
            ? moduleJson.id
            : input.moduleId ?? DEFAULT_MODULE_ID,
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
      if (error instanceof CliError && error.code === "LOGIN_REQUIRED") throw error;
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
  const input = parseBuilderSourceAttachInput(await readJsonObjectOpts(opts));
  const timeoutMs = runtimeTimeout(opts, 60000);

  // Step 1: plan on the mtcompat play page.
  const planReceipt = await withAdopted(ctx, client =>
    client.call<Record<string, any>>(
      "builderSourcePlan",
      {
        sourceUuids: input.sourceUuids,
        ...(input.moduleId ? { moduleId: input.moduleId } : {}),
        ...(input.title ? { title: input.title } : {}),
        ...(input.version ? { version: input.version } : {}),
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

  const playUrl = ctx.target.url;
  const planned = normalizeBuilderSourcePlan(planReceipt, input, playUrl);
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
          ...(input.moduleId ? { moduleId: input.moduleId } : {}),
          ...(input.title ? { title: input.title } : {}),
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
        plan: planned.plan,
      },
      ctx,
      "builderSourceAttach"
    );
  } finally {
    playRuntime.close();
  }
};
