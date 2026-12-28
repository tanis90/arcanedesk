import { randomUUID } from "node:crypto";
import { CliError } from "../errors.js";
import type { ReadStateIdentity } from "./state.js";

/**
 * In-page (browser memory) cache for `readState` documents.
 *
 * Reads (`actor-read` / `scene-read`) stash their `readState` under
 * `globalThis.__ARCANE_CLI_READ_REFS__` on the live page and return a short
 * `readRef` token. Writes (`actor-edit`, `actor-grant-items`, `actor-advance`,
 * `scene-apply`, `scene-import`) can then reference that token with `--read-ref`
 * (or reuse the most recent matching entry without any flag), so hand-off
 * needs no host disk file at all (the statelessness guarantee is preserved).
 *
 * The cache lives only in the page's JavaScript heap: it is bounded (FIFO of
 * 64 entries), never touches the host file system and disappears on reload.
 */
export const READ_REF_CACHE_KEY = "__ARCANE_CLI_READ_REFS__";
export const READ_REF_CACHE_LIMIT = 64;

export interface InPageRuntime {
  callRuntime(
    functionDeclaration: string,
    args: Array<{ value: unknown }>,
    timeoutMs: number
  ): Promise<unknown>;
}

/**
 * Anything whose underlying page runtime exposes `callRuntime` (a
 * FoundryRuntimeClient or an MtPageClient wrapping one).
 */
export type ReadRefRuntimeSource = InPageRuntime | object;

export interface PageReadRefEntry {
  readRef: string;
  readState: Record<string, any>;
  actorUuid: string | null;
  sceneUuid: string | null;
  world: { origin?: unknown; id?: unknown } | null;
  savedAt: number;
}

export interface ReadRefWorldScope {
  origin?: string | undefined;
  id?: string | undefined;
}

export interface ReadRefLookupIdentity extends ReadStateIdentity {
  world?: ReadRefWorldScope | null | undefined;
}

export interface InvalidateReadRefCriteria {
  readRef?: string | undefined;
  actorUuid?: string | undefined;
  sceneUuid?: string | undefined;
  world?: { origin?: unknown; id?: unknown } | null | undefined;
}

export interface ValidateReadStateOptions {
  requireFields?: boolean | undefined;
}

export interface WriteReadRefSyncContext {
  readRef?: string | undefined;
  actorUuid?: string | undefined;
  sceneUuid?: string | undefined;
  world?: { origin?: unknown; id?: unknown } | null | undefined;
  requireFields?: boolean | undefined;
}

export function isPlainRecord(value: unknown): value is Record<string, any> {
  if (!value || typeof value !== "object" || Array.isArray(value)) return false;
  return Object.prototype.toString.call(value) === "[object Object]";
}

export function normalizeLoopbackOrigin(value: unknown): string {
  if (typeof value !== "string") return "";
  const trimmed = value.trim();
  const match = /^(https?:\/\/)(?:localhost|127[.]0[.]0[.]1|\[::1\])(:[0-9]+)?$/i.exec(trimmed);
  return match ? `${match[1]!.toLowerCase()}127.0.0.1${match[2] ?? ""}` : trimmed;
}

export function targetUuidReadRefIdentity(
  targetUuid: string | undefined
): { actorUuid?: string; sceneUuid?: string } {
  if (typeof targetUuid !== "string" || !targetUuid) return {};
  const parts = targetUuid.split(".");
  if (parts[0] === "Actor" && parts.length >= 2 && parts[1]) {
    return { actorUuid: `Actor.${parts[1]}` };
  }
  if (parts[0] === "Scene" && parts.length >= 2 && parts[1]) {
    return { sceneUuid: `Scene.${parts[1]}` };
  }
  return {};
}

export function createReadRef(): string {
  return `rr-${randomUUID().replace(/-/g, "").slice(0, 12)}`;
}

const STASH_READ_REF_FUNCTION = `function (entryJson) {
  try {
    const g = globalThis;
    const store = Array.isArray(g.${READ_REF_CACHE_KEY}) ? g.${READ_REF_CACHE_KEY} : [];
    const entry = JSON.parse(entryJson);
    store.push(entry);
    while (store.length > ${READ_REF_CACHE_LIMIT}) store.shift();
    g.${READ_REF_CACHE_KEY} = store;
    return true;
  } catch (error) {
    return false;
  }
}`;

const READ_REF_FIND_FUNCTION = `function (readRef, actorUuid, sceneUuid, worldOrigin, worldId) {
  try {
    const normOrigin = function (value) {
      if (typeof value !== "string") return "";
      const trimmed = value.trim();
      const match = /^(https?:\\/\\/)(?:localhost|127[.]0[.]0[.]1|\\[::1\\])(:[0-9]+)?$/i.exec(trimmed);
      return match ? match[1].toLowerCase() + "127.0.0.1" + (match[2] || "") : trimmed;
    };
    const g = globalThis;
    const store = Array.isArray(g.${READ_REF_CACHE_KEY}) ? g.${READ_REF_CACHE_KEY} : [];
    const wantedRef = typeof readRef === "string" ? readRef : "";
    const wantedActor = typeof actorUuid === "string" && actorUuid ? actorUuid : "";
    const wantedScene = typeof sceneUuid === "string" && sceneUuid ? sceneUuid : "";
    const wantedOrigin = typeof worldOrigin === "string" && worldOrigin.trim() ? normOrigin(worldOrigin) : "";
    const wantedWorldId = typeof worldId === "string" && worldId ? worldId : "";
    let found = null;
    for (let index = store.length - 1; index >= 0; index -= 1) {
      const item = store[index];
      if (!item || typeof item !== "object") continue;
      if (wantedRef) {
        if (item.readRef === wantedRef) { found = item; break; }
        continue;
      }
      if (!wantedActor && !wantedScene) continue;
      const itemActor = typeof item.actorUuid === "string"
        ? item.actorUuid
        : (item.readState && typeof item.readState === "object" && typeof item.readState.actorUuid === "string" ? item.readState.actorUuid : "");
      const itemScene = typeof item.sceneUuid === "string"
        ? item.sceneUuid
        : (item.readState && typeof item.readState === "object" && typeof item.readState.sceneUuid === "string" ? item.readState.sceneUuid : "");
      const actorMatch = !wantedActor || itemActor === wantedActor;
      const sceneMatch = !wantedScene || itemScene === wantedScene;
      if (!actorMatch || !sceneMatch) continue;
      if (wantedOrigin || wantedWorldId) {
        const itemWorld = item.world && typeof item.world === "object"
          ? item.world
          : (item.readState && typeof item.readState === "object" && item.readState.world && typeof item.readState.world === "object"
              ? item.readState.world
              : null);
        if (wantedOrigin) {
          const entryOrigin = itemWorld && typeof itemWorld.origin === "string" ? normOrigin(itemWorld.origin) : "";
          if (entryOrigin !== wantedOrigin) continue;
        }
        if (wantedWorldId) {
          const entryId = itemWorld && typeof itemWorld.id === "string" ? itemWorld.id : "";
          if (entryId !== wantedWorldId) continue;
        }
      }
      found = item;
      break;
    }
    if (!found) return null;
    return typeof found.readState === "string" ? found.readState : JSON.stringify(found.readState);
  } catch (error) {
    return null;
  }
}`;

const INVALIDATE_READ_REFS_FUNCTION = `function (readRef, actorUuid, sceneUuid, worldOrigin, worldId) {
  try {
    const normOrigin = function (value) {
      if (typeof value !== "string") return "";
      const trimmed = value.trim();
      const match = /^(https?:\\/\\/)(?:localhost|127[.]0[.]0[.]1|\\[::1\\])(:[0-9]+)?$/i.exec(trimmed);
      return match ? match[1].toLowerCase() + "127.0.0.1" + (match[2] || "") : trimmed;
    };
    const g = globalThis;
    if (!Array.isArray(g.${READ_REF_CACHE_KEY})) return 0;
    const store = g.${READ_REF_CACHE_KEY};
    const wantedRef = typeof readRef === "string" && readRef.trim() ? readRef.trim() : "";
    const wantedActor = typeof actorUuid === "string" && actorUuid ? actorUuid : "";
    const wantedScene = typeof sceneUuid === "string" && sceneUuid ? sceneUuid : "";
    if (!wantedRef && !wantedActor && !wantedScene) return 0;
    const wantedOrigin = typeof worldOrigin === "string" && worldOrigin.trim() ? normOrigin(worldOrigin) : "";
    const wantedWorldId = typeof worldId === "string" && worldId ? worldId : "";
    const before = store.length;
    const next = store.filter(function (item) {
      if (!item || typeof item !== "object") return false;
      if (wantedRef && item.readRef === wantedRef) return false;
      const itemActor = typeof item.actorUuid === "string"
        ? item.actorUuid
        : (item.readState && typeof item.readState === "object" && typeof item.readState.actorUuid === "string" ? item.readState.actorUuid : "");
      const itemScene = typeof item.sceneUuid === "string"
        ? item.sceneUuid
        : (item.readState && typeof item.readState === "object" && typeof item.readState.sceneUuid === "string" ? item.readState.sceneUuid : "");
      const matchesActor = Boolean(wantedActor && itemActor === wantedActor);
      const matchesScene = Boolean(wantedScene && itemScene === wantedScene);
      if (!matchesActor && !matchesScene) return true;
      if (wantedOrigin || wantedWorldId) {
        const itemWorld = item.world && typeof item.world === "object"
          ? item.world
          : (item.readState && typeof item.readState === "object" && item.readState.world && typeof item.readState.world === "object"
              ? item.readState.world
              : null);
        if (itemWorld) {
          if (
            wantedOrigin &&
            typeof itemWorld.origin === "string" &&
            itemWorld.origin.trim() &&
            normOrigin(itemWorld.origin) !== wantedOrigin
          ) {
            return true;
          }
          if (
            wantedWorldId &&
            typeof itemWorld.id === "string" &&
            itemWorld.id &&
            itemWorld.id !== wantedWorldId
          ) {
            return true;
          }
        }
      }
      return false;
    });
    g.${READ_REF_CACHE_KEY} = next;
    return before - next.length;
  } catch (error) {
    return 0;
  }
}`;

type CallRuntime = InPageRuntime["callRuntime"];

function runtimeOf(source: ReadRefRuntimeSource): { callRuntime: CallRuntime } {
  // MtPageClient exposes the underlying FoundryRuntimeClient as `.runtime`.
  const direct = (source as { callRuntime?: unknown }).callRuntime;
  if (typeof direct === "function") {
    return { callRuntime: (direct as CallRuntime).bind(source) };
  }
  const nested = (source as { runtime?: { callRuntime?: unknown } }).runtime;
  if (nested && typeof nested.callRuntime === "function") {
    return { callRuntime: (nested.callRuntime as CallRuntime).bind(nested) };
  }
  throw new CliError(
    "CAPABILITY_UNAVAILABLE",
    "The page runtime does not expose callRuntime for the in-page readRef cache"
  );
}

/**
 * Stash the `readState` handed off by a read in the page heap, without host disk I/O.
 * Returns the generated `readRef` token only when the page runtime confirmed stashing.
 */
export async function stashReadRef(
  source: ReadRefRuntimeSource,
  readState: Record<string, any>
): Promise<string | undefined> {
  const readRef = createReadRef();
  const entry: PageReadRefEntry = {
    readRef,
    readState,
    actorUuid: typeof readState.actorUuid === "string" ? readState.actorUuid : null,
    sceneUuid: typeof readState.sceneUuid === "string" ? readState.sceneUuid : null,
    world:
      readState.world && typeof readState.world === "object" && !Array.isArray(readState.world)
        ? { origin: readState.world.origin, id: readState.world.id }
        : null,
    savedAt: Date.now(),
  };
  try {
    const payload = JSON.stringify(entry);
    const ok = await runtimeOf(source).callRuntime(
      STASH_READ_REF_FUNCTION,
      [{ value: payload }],
      10000
    );
    return ok === true ? readRef : undefined;
  } catch {
    // Best effort: a read must never fail because the cache could not be stashed.
    return undefined;
  }
}

/**
 * Best-effort eviction of stale `readRef` entries from `globalThis.__ARCANE_CLI_READ_REFS__`.
 * Removes entries matching `criteria.readRef`, `criteria.actorUuid`, or `criteria.sceneUuid`
 * (scoped to `criteria.world` when provided). Never throws.
 */
export async function invalidateInPageReadRefs(
  source: ReadRefRuntimeSource,
  criteria: InvalidateReadRefCriteria
): Promise<void> {
  const wantedRef =
    typeof criteria.readRef === "string" && criteria.readRef.trim()
      ? criteria.readRef.trim()
      : "";
  const wantedActor =
    typeof criteria.actorUuid === "string" && criteria.actorUuid ? criteria.actorUuid : "";
  const wantedScene =
    typeof criteria.sceneUuid === "string" && criteria.sceneUuid ? criteria.sceneUuid : "";
  if (!wantedRef && !wantedActor && !wantedScene) return;
  const worldOrigin =
    criteria.world && typeof criteria.world.origin === "string" ? criteria.world.origin : "";
  const worldId =
    criteria.world && typeof criteria.world.id === "string" ? criteria.world.id : "";
  try {
    await runtimeOf(source).callRuntime(
      INVALIDATE_READ_REFS_FUNCTION,
      [
        { value: wantedRef },
        { value: wantedActor },
        { value: wantedScene },
        { value: worldOrigin },
        { value: worldId },
      ],
      10000
    );
  } catch {
    // Best effort: cache invalidation must never mask write receipts or errors.
  }
}

function isUsableWriteReadState(
  candidate: unknown,
  requireFields: boolean
): candidate is Record<string, any> {
  if (!isPlainRecord(candidate)) return false;
  const world = candidate.world;
  if (
    !isPlainRecord(world) ||
    typeof world.origin !== "string" ||
    !world.origin ||
    typeof world.id !== "string" ||
    !world.id
  ) {
    return false;
  }
  const hasDocIdentity =
    (typeof candidate.actorUuid === "string" && candidate.actorUuid.length > 0) ||
    (typeof candidate.sceneUuid === "string" && candidate.sceneUuid.length > 0);
  if (!hasDocIdentity) return false;
  if (requireFields && !isPlainRecord(candidate.fields)) return false;
  return true;
}

export function shouldInvalidateReadRefsOnWriteError(error: unknown): boolean {
  if (!(error instanceof CliError)) return true;
  if (error.retry === false) return true;
  return (
    error.code === "PARTIAL_WRITE" ||
    error.code === "JOB_INDETERMINATE" ||
    error.code === "READ_REF_STALE" ||
    error.code === "ERR_FOUNDRY_RUNTIME_EXCEPTION" ||
    error.code === "TARGET_TIMEOUT"
  );
}

/**
 * Reconcile in-page `readRef` entries after a write completes:
 * evicts stale entries for the consumed `readRef` and mutated `actorUuid` / `sceneUuid`,
 * and stashes `receipt.readState` if the write response returned a fresh valid `readState`.
 */
export async function syncReadRefsAfterWrite(
  source: ReadRefRuntimeSource,
  options: WriteReadRefSyncContext & { receipt?: Record<string, any> | null }
): Promise<string | undefined> {
  const receipt = options.receipt;
  const freshState =
    receipt && isUsableWriteReadState(receipt.readState, options.requireFields === true)
      ? receipt.readState
      : null;

  const actorUuids = new Set<string>();
  for (const candidate of [
    options.actorUuid,
    typeof receipt?.actorUuid === "string" ? receipt.actorUuid : undefined,
    typeof freshState?.actorUuid === "string" ? freshState.actorUuid : undefined,
  ]) {
    if (typeof candidate === "string" && candidate) actorUuids.add(candidate);
  }

  const sceneUuids = new Set<string>();
  for (const candidate of [
    options.sceneUuid,
    typeof receipt?.sceneUuid === "string" ? receipt.sceneUuid : undefined,
    typeof freshState?.sceneUuid === "string" ? freshState.sceneUuid : undefined,
  ]) {
    if (typeof candidate === "string" && candidate) sceneUuids.add(candidate);
  }

  const primaryActor = [...actorUuids][0];
  const primaryScene = [...sceneUuids][0];
  await invalidateInPageReadRefs(source, {
    ...(options.readRef ? { readRef: options.readRef } : {}),
    ...(primaryActor ? { actorUuid: primaryActor } : {}),
    ...(primaryScene ? { sceneUuid: primaryScene } : {}),
    ...(options.world !== undefined ? { world: options.world } : {}),
  });
  for (const extraActor of [...actorUuids].slice(1)) {
    await invalidateInPageReadRefs(source, {
      actorUuid: extraActor,
      ...(options.world !== undefined ? { world: options.world } : {}),
    });
  }
  for (const extraScene of [...sceneUuids].slice(1)) {
    await invalidateInPageReadRefs(source, {
      sceneUuid: extraScene,
      ...(options.world !== undefined ? { world: options.world } : {}),
    });
  }

  if (freshState) {
    return stashReadRef(source, freshState);
  }
  return undefined;
}

/**
 * Execute a dispatched write action and keep `globalThis.__ARCANE_CLI_READ_REFS__`
 * consistent on completion or post-dispatch partial/indeterminate runtime errors.
 * Call this only around the runtime dispatch itself (after pre-dispatch CLI validation).
 */
export async function runWriteWithReadRefSync<T extends Record<string, any>>(
  source: ReadRefRuntimeSource,
  context: WriteReadRefSyncContext,
  execute: () => Promise<T>
): Promise<T> {
  let receipt: T;
  try {
    receipt = await execute();
  } catch (error) {
    if (shouldInvalidateReadRefsOnWriteError(error)) {
      const details =
        error instanceof CliError && isPlainRecord(error.details) ? error.details : null;
      const errActorUuid =
        typeof details?.actorUuid === "string" && details.actorUuid
          ? details.actorUuid
          : context.actorUuid;
      const errSceneUuid =
        typeof details?.sceneUuid === "string" && details.sceneUuid
          ? details.sceneUuid
          : context.sceneUuid;
      await invalidateInPageReadRefs(source, {
        ...(context.readRef ? { readRef: context.readRef } : {}),
        ...(errActorUuid ? { actorUuid: errActorUuid } : {}),
        ...(errSceneUuid ? { sceneUuid: errSceneUuid } : {}),
        ...(context.world !== undefined ? { world: context.world } : {}),
      });
    }
    throw error;
  }

  await syncReadRefsAfterWrite(source, { ...context, receipt });
  return receipt;
}

async function lookupInPageReadRef(
  source: ReadRefRuntimeSource,
  readRef: string | undefined,
  identity: ReadRefLookupIdentity
): Promise<Record<string, any> | null> {
  const worldOrigin =
    identity.world && typeof identity.world.origin === "string" ? identity.world.origin : "";
  const worldId =
    identity.world && typeof identity.world.id === "string" ? identity.world.id : "";
  const raw = await runtimeOf(source).callRuntime(
    READ_REF_FIND_FUNCTION,
    [
      { value: readRef ?? "" },
      { value: identity.actorUuid ?? "" },
      { value: identity.sceneUuid ?? "" },
      { value: worldOrigin },
      { value: worldId },
    ],
    10000
  );
  if (typeof raw !== "string" || !raw) return null;
  try {
    const parsed = JSON.parse(raw);
    return parsed && typeof parsed === "object" && !Array.isArray(parsed)
      ? (parsed as Record<string, any>)
      : null;
  } catch {
    return null;
  }
}

export function validateReadStateObject(
  state: unknown,
  identity: ReadRefLookupIdentity = {},
  source = "--read-ref",
  options: ValidateReadStateOptions = {}
): Record<string, any> {
  if (!isPlainRecord(state)) {
    throw new CliError("READ_REF_INVALID", `The ${source} must contain a JSON object`);
  }
  const record = state;
  const world = record.world;
  if (
    !world ||
    typeof world !== "object" ||
    Array.isArray(world) ||
    typeof world.origin !== "string" ||
    typeof world.id !== "string"
  ) {
    throw new CliError("READ_REF_INVALID", `The ${source} has no bound world`);
  }
  if (identity.actorUuid !== undefined && record.actorUuid !== identity.actorUuid) {
    throw new CliError("READ_REF_INVALID", `The ${source} belongs to a different Actor`, {
      expected: identity.actorUuid,
      actual: record.actorUuid ?? null,
    });
  }
  if (identity.sceneUuid !== undefined && record.sceneUuid !== identity.sceneUuid) {
    throw new CliError("READ_REF_INVALID", `The ${source} belongs to a different Scene`, {
      expected: identity.sceneUuid,
      actual: record.sceneUuid ?? null,
    });
  }
  if (identity.world && typeof identity.world === "object") {
    const checkOrigin =
      typeof identity.world.origin === "string" && identity.world.origin.trim() !== "";
    const checkId = typeof identity.world.id === "string" && identity.world.id !== "";
    const originMismatch =
      checkOrigin &&
      normalizeLoopbackOrigin(world.origin) !== normalizeLoopbackOrigin(identity.world.origin);
    const idMismatch = checkId && world.id !== identity.world.id;
    if (originMismatch || idMismatch) {
      throw new CliError(
        "WORLD_CHANGED",
        "The bound world changed; read the document again",
        {
          expected: world,
          current: {
            origin:
              typeof identity.world.origin === "string" ? identity.world.origin : null,
            id: typeof identity.world.id === "string" ? identity.world.id : null,
          },
        }
      );
    }
  }
  if (options.requireFields === true && !isPlainRecord(record.fields)) {
    throw new CliError(
      "READ_REF_INVALID",
      "The readState is missing a valid Foundry fields map; run actor-read / scene-read on this Foundry world first"
    );
  }
  return record;
}

/**
 * Resolve a `readState` from the in-page cache.
 *
 * - With `--read-ref <ref>`: the exact cached entry must exist (otherwise
 *   `READ_REF_INVALID`) and match `world` when provided (otherwise `WORLD_CHANGED`).
 * - Without it: the most recently saved entry matching the identity
 *   (`actorUuid` / `sceneUuid`) in the active `world` must exist, otherwise
 *   `INPUT_INVALID` (the caller must run the matching read command first or
 *   pass `--read-state` / `--read-ref`).
 *
 * `adapt` lets a profile-specific caller reshape/validate the `readState`
 * right after the lookup.
 */
export async function resolveInPageReadRef(
  source: ReadRefRuntimeSource,
  readRef: string | undefined,
  identity: ReadRefLookupIdentity = {},
  adapt?:
    | ((state: Record<string, any>) => Record<string, any>)
    | {
        world?: ReadRefWorldScope | null;
        adapt?: (state: Record<string, any>) => Record<string, any>;
      },
  worldArg?: ReadRefWorldScope | null
): Promise<Record<string, any>> {
  const adaptFn = typeof adapt === "function" ? adapt : adapt?.adapt;
  const optionWorld =
    typeof adapt === "object" && adapt !== null ? adapt.world : undefined;
  const effectiveWorld = worldArg ?? optionWorld ?? identity.world;
  const scopedIdentity: ReadRefLookupIdentity =
    effectiveWorld !== undefined ? { ...identity, world: effectiveWorld } : identity;

  const explicit = typeof readRef === "string" && readRef.trim() ? readRef.trim() : undefined;
  let cached: Record<string, any> | null = null;
  try {
    cached = await lookupInPageReadRef(source, explicit, scopedIdentity);
  } catch {
    cached = null;
  }
  if (!cached) {
    if (explicit) {
      throw new CliError(
        "READ_REF_INVALID",
        `The --read-ref ${explicit} is not in the page cache; run actor-read / scene-read again`,
        { readRef: explicit }
      );
    }
    throw new CliError(
      "INPUT_INVALID",
      "--read-state <file> or --read-ref <ref> is required for this write (or run actor-read / scene-read on this page first)"
    );
  }
  const validated = validateReadStateObject(
    cached,
    scopedIdentity,
    explicit ? "--read-ref" : "page readState cache"
  );
  return adaptFn ? adaptFn(validated) : validated;
}

/** Read a `--read-ref` value out of a parsed JSON args object, if present. */
export function readRefFromJson(json: Record<string, unknown>): string | undefined {
  return typeof json.readRef === "string" && json.readRef.trim() ? json.readRef.trim() : undefined;
}
