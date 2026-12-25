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

const READ_REF_FIND_FUNCTION = `function (readRef, actorUuid, sceneUuid) {
  try {
    const g = globalThis;
    const store = Array.isArray(g.${READ_REF_CACHE_KEY}) ? g.${READ_REF_CACHE_KEY} : [];
    const wantedRef = typeof readRef === "string" ? readRef : "";
    const wantedActor = typeof actorUuid === "string" && actorUuid ? actorUuid : "";
    const wantedScene = typeof sceneUuid === "string" && sceneUuid ? sceneUuid : "";
    let found = null;
    for (let index = store.length - 1; index >= 0; index -= 1) {
      const item = store[index];
      if (!item || typeof item !== "object") continue;
      if (wantedRef) {
        if (item.readRef === wantedRef) { found = item; break; }
        continue;
      }
      if (!wantedActor && !wantedScene) continue;
      const actorMatch = !wantedActor || item.actorUuid === wantedActor;
      const sceneMatch = !wantedScene || item.sceneUuid === wantedScene;
      if (actorMatch && sceneMatch) { found = item; break; }
    }
    if (!found) return null;
    return typeof found.readState === "string" ? found.readState : JSON.stringify(found.readState);
  } catch (error) {
    return null;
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

/** Return the `readState` handed off by a previous read, without host disk I/O. */
export async function stashReadRef(
  source: ReadRefRuntimeSource,
  readState: Record<string, any>
): Promise<string> {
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
    await runtimeOf(source).callRuntime(STASH_READ_REF_FUNCTION, [{ value: payload }], 10000);
  } catch {
    // Best effort: a read must never fail because the cache could not be stashed.
  }
  return readRef;
}

async function lookupInPageReadRef(
  source: ReadRefRuntimeSource,
  readRef: string | undefined,
  identity: ReadStateIdentity
): Promise<Record<string, any> | null> {
  const raw = await runtimeOf(source).callRuntime(
    READ_REF_FIND_FUNCTION,
    [
      { value: readRef ?? "" },
      { value: identity.actorUuid ?? "" },
      { value: identity.sceneUuid ?? "" },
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
  identity: ReadStateIdentity = {},
  source = "--read-ref"
): Record<string, any> {
  if (!state || typeof state !== "object" || Array.isArray(state)) {
    throw new CliError("READ_REF_INVALID", `The ${source} must contain a JSON object`);
  }
  const record = state as Record<string, any>;
  const world = record.world;
  if (
    !world ||
    typeof world !== "object" ||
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
  return record;
}

/**
 * Resolve a `readState` from the in-page cache.
 *
 * - With `--read-ref <ref>`: the exact cached entry must exist, otherwise
 *   `READ_REF_INVALID`.
 * - Without it: the most recently saved entry matching the identity
 *   (`actorUuid` / `sceneUuid`) must exist, otherwise `INPUT_INVALID`
 *   (the caller must run the matching read command first or pass
 *   `--read-state` / `--read-ref`).
 *
 * `adapt` lets a profile-specific caller reshape the validated `readState`
 * right after the lookup (the Foundry SDK runtime expects `{fields, include}`
 * whereas the mtcompat runtime carries its projection keys directly).
 */
export async function resolveInPageReadRef(
  source: ReadRefRuntimeSource,
  readRef: string | undefined,
  identity: ReadStateIdentity,
  adapt?: (state: Record<string, any>) => Record<string, any>
): Promise<Record<string, any>> {
  const explicit = typeof readRef === "string" && readRef.trim() ? readRef.trim() : undefined;
  let cached: Record<string, any> | null = null;
  try {
    cached = await lookupInPageReadRef(source, explicit, identity);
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
    identity,
    explicit ? "--read-ref" : "page readState cache"
  );
  return adapt ? adapt(validated) : validated;
}

/** Read a `--read-ref` value out of a parsed JSON args object, if present. */
export function readRefFromJson(json: Record<string, unknown>): string | undefined {
  return typeof json.readRef === "string" && json.readRef.trim() ? json.readRef.trim() : undefined;
}
