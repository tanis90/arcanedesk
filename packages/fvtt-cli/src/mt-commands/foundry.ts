import { randomUUID } from "node:crypto";
import type { Command } from "commander";
import { CliError } from "../errors.js";
import {
  FoundryRuntimeClient,
  withRuntimeConnection,
  type DirectAction,
  type FoundryTargetOptions,
} from "../foundry-runtime.js";
import { parseJsonInput, writeJson } from "../json.js";
import { classifyUrl, loadProfileOverrides } from "../page-profile.js";
import type { PageTarget } from "../page-target.js";
import {
  assembleRuntimeImage,
  imageFormat,
  imageTargetKind,
  MAX_IMAGE_UPLOAD_BYTES,
  validateDataImagePath,
} from "../mt-play/image.js";
import { readSourceFile } from "../mt-play/file-fence.js";
import { readPageEvalScript, redactCredentials } from "../mt-play/page-eval.js";
import {
  projectWriteReceipt,
  withWriteReceiptDurability,
  type WriteReceiptIdentity,
} from "../mt-play/receipts.js";
import {
  options,
  expandContentSearchScopes,
  normalizeConditionsSetArgs,
  normalizeContentSearchArgs,
  normalizeSceneApplyArgs,
  parseInclude,
  parseIntegerOption,
  rejectNoGmOnWrite,
  requireYes,
  resolveJsonArg,
  resolveScriptArg,
} from "../mt-play/shared.js";
import {
  readReadStateFile,
  REQUEST_ID_PATTERN,
  type ReadStateIdentity,
} from "../mt-play/state.js";
import {
  isPlainRecord,
  readRefFromJson,
  resolveInPageReadRef,
  runWriteWithReadRefSync,
  stashReadRef,
  targetUuidReadRefIdentity,
  validateReadStateObject,
} from "../mt-play/read-ref-cache.js";
import { projectContext } from "../mt-play/context.js";
import { redactLocalPaths, writeArtifact } from "../output.js";
import type { SupportedDirectAction } from "./foundry-supported.js";
import { builderSourceAttachFoundryHandler } from "./builder-source.js";
import { packBuildFoundryHandler } from "./content-pack.js";
import { monsterImportFoundryHandler } from "./monster.js";

export interface FoundryRouteContext {
  target: PageTarget;
  endpoint: FoundryTargetOptions;
}

export type FoundryCommandHandler = (
  command: Command,
  ctx: FoundryRouteContext
) => Promise<void>;

/** Resolve a CdpTarget into a classified PageTarget for the given overrides. */
export function asPageTarget(target: CdpTargetLike): PageTarget {
  const overrides = loadProfileOverrides();
  return { ...(target as PageTarget), classified: classifyUrl(target.url, overrides) };
}

type CdpTargetLike = import("../cdp-client.js").CdpTarget;

interface WorldBinding {
  origin: string;
  id: string;
}

export interface FoundryPageClient {
  target: PageTarget;
  origin: string;
  world(): Promise<WorldBinding>;
  currentWorld(): WorldBinding;
  assertWorld(bound: WorldBinding | undefined | null): Promise<void>;
  runtime(): FoundryRuntimeClient;
  call<T = unknown>(
    action: SupportedDirectAction,
    args?: Record<string, unknown>,
    callOptions?: { requireGM?: boolean; timeoutMs?: number }
  ): Promise<T>;
}

const READ_DIRECT_ACTIONS = new Set([
  "contentSearch",
  "sceneRead",
  "actorRead",
  "advancementPlan",
  "compendiumBrowse",
  "staticContext",
  "playContext",
  "worldInfo",
]);

function loopbackOrigin(value: unknown): unknown {
  if (typeof value !== "string") return value;
  const match = /^(https?:\/\/)(?:localhost|127[.]0[.]0[.]1|\[::1\])(:[0-9]+)?$/i.exec(value);
  return match ? `${match[1]}127.0.0.1${match[2] ?? ""}` : value;
}

function parseRuntimeErrorDescription(
  description: unknown
): { code: string; message: string } | null {
  if (typeof description !== "string") return null;
  const match = /^[A-Za-z]*Error: ([A-Z][A-Z0-9_]{1,64}): ([\s\S]*)$/.exec(description);
  if (!match) return null;
  const body = match[2]!.split("\n");
  const frameIndex = body.findIndex((line, index) => index > 0 && /^\s+at\s+/.test(line));
  return {
    code: match[1]!,
    message: (frameIndex >= 0 ? body.slice(0, frameIndex) : body).join("\n").trimEnd(),
  };
}

function isTransportInterruption(error: unknown): boolean {
  if (!(error instanceof CliError)) return false;
  return (
    /^ERR_CDP_(COMMAND_TIMEOUT|DISCONNECTED|CLOSED|EXECUTION_CONTEXT|NOT_CONNECTED)$/.test(
      error.code
    ) ||
    /navigat|execution context.*destroyed|frame.*detached|context.*cleared/i.test(error.message)
  );
}

function runtimeStatusOf(error: unknown): "timeout" | "navigated" | "error" {
  if (!(error instanceof CliError)) return "error";
  if (error.code.includes("TIMEOUT")) return "timeout";
  if (/navigat/i.test(error.message) || error.code === "ERR_CDP_EXECUTION_CONTEXT") {
    return "navigated";
  }
  return "error";
}

function isWriteActionName(action: string): boolean {
  return !READ_DIRECT_ACTIONS.has(action);
}

function normalizeFoundryReceipt(receipt: unknown, action: string): unknown {
  if (!receipt || typeof receipt !== "object" || Array.isArray(receipt)) return receipt;
  const value = receipt as Record<string, unknown>;
  if (value.status === "completed") return value;
  if (
    value.status !== "rejected" &&
    value.status !== "partial" &&
    value.status !== "indeterminate"
  ) {
    return value;
  }
  const { status, ...details } = value;
  const code =
    typeof value.code === "string" && value.code
      ? value.code
      : status === "rejected"
        ? "ACTION_REJECTED"
        : status === "partial"
          ? "PARTIAL_WRITE"
          : "JOB_INDETERMINATE";
  const rawMessage =
    typeof value.message === "string" && value.message
      ? value.message
      : `${action} returned status ${String(status)}`;
  const message = rawMessage.startsWith(`${code}: `) ? rawMessage.slice(code.length + 2) : rawMessage;
  if (status === "rejected") {
    throw new CliError(code, redactLocalPaths(message), details);
  }
  throw new CliError(code, redactLocalPaths(message), details, { retry: false });
}

function runtimeTimeoutOf(opts: Record<string, any>, fallback: number): number {
  const value = Number.parseInt(String(opts.timeout ?? ""), 10);
  return Number.isFinite(value) && value > 0 ? value : fallback;
}

function createFoundryPageClient(
  ctx: FoundryRouteContext,
  runtime: FoundryRuntimeClient,
  defaultTimeoutMs: number
): FoundryPageClient {
  let world: WorldBinding | undefined;

  const call: FoundryPageClient["call"] = async (action, args = {}, callOptions = {}) => {
    const limitMs = callOptions.timeoutMs ?? defaultTimeoutMs;
    let dispatched = false;
    try {
      const raw = await runtime.direct(action as DirectAction, args, {
        requireGM: callOptions.requireGM !== false,
        timeoutMs: limitMs,
      });
      return normalizeFoundryReceipt(raw, action) as never;
    } catch (error) {
      if (error instanceof CliError && error.code === "ERR_FOUNDRY_RUNTIME_EXCEPTION") {
        const details = error.details as
          | { exceptionDetails?: { exception?: { description?: unknown } } }
          | undefined;
        const description = details?.exceptionDetails?.exception?.description;
        const parsed = parseRuntimeErrorDescription(description);
        if (parsed) {
          throw new CliError(parsed.code, redactLocalPaths(parsed.message), {
            runtime: { action },
          });
        }
        throw new CliError("ERR_FOUNDRY_RUNTIME_EXCEPTION", "Foundry runtime threw an exception", {
          runtime: { action },
          description:
            typeof description === "string" ? redactLocalPaths(description) : undefined,
        });
      }
      if (isTransportInterruption(error)) {
        if (dispatched && isWriteActionName(action)) {
          throw new CliError(
            "JOB_INDETERMINATE",
            `${action} was interrupted after CDP dispatch; inspect fresh state before any further action.`,
            { status: "indeterminate", action, runtimeStatus: runtimeStatusOf(error) },
            { retry: false }
          );
        }
        if (error instanceof CliError && error.code.includes("TIMEOUT")) {
          throw new CliError("TARGET_TIMEOUT", `The Foundry page did not answer ${action} in time`, {
            action,
            cause: error.code,
          });
        }
        throw new CliError(
          "TARGET_CHANGED",
          `The Foundry page changed while calling ${action}; run the command again`,
          { action, cause: error instanceof CliError ? error.code : null }
        );
      }
      throw error;
    }
  };

  const worldFor = async (): Promise<WorldBinding> => {
    if (!world) {
      const info = await call<Record<string, any>>("worldInfo", {}, { requireGM: false });
      world = { origin: ctx.target.classified.origin, id: String(info?.world?.id ?? "") };
    }
    return world;
  };

  return {
    target: ctx.target,
    origin: ctx.target.classified.origin,
    world: worldFor,
    currentWorld(): WorldBinding {
      return world ?? { origin: ctx.target.classified.origin, id: "" };
    },
    async assertWorld(bound) {
      if (!bound || typeof bound.origin !== "string" || typeof bound.id !== "string") {
        throw new CliError("WORLD_CHANGED", "The read state does not contain a bound world", {
          world: bound ?? null,
        });
      }
      const current = await worldFor();
      if (
        current.id !== bound.id ||
        loopbackOrigin(current.origin) !== loopbackOrigin(bound.origin)
      ) {
        throw new CliError("WORLD_CHANGED", "The bound world changed; read the document again", {
          expected: bound,
          current,
        });
      }
    },
    call,
    runtime(): FoundryRuntimeClient {
      return runtime;
    },
  };
}

async function runFoundry(
  command: Command,
  ctx: FoundryRouteContext,
  timeoutFallback: number,
  fn: (client: FoundryPageClient) => Promise<void>
): Promise<void> {
  const opts = options(command);
  const timeoutMs = runtimeTimeoutOf(opts, timeoutFallback);
  const runtime = new FoundryRuntimeClient(ctx.target);
  await withRuntimeConnection(runtime, async () => {
    await fn(createFoundryPageClient(ctx, runtime, timeoutMs));
  });
}

import { emitFoundry } from "../mt-play/shared.js";
export { emitFoundry };

function emitFoundryWrite(data: unknown, action: string): void {
  writeJson({ ok: true, data, meta: { action, directCdp: true, write: true } });
}

async function readArtifactOut(
  opts: Record<string, any>,
  value: unknown
): Promise<{ artifact: unknown } | undefined> {
  if (typeof opts.out !== "string" || !opts.out) return undefined;
  return { artifact: await writeArtifact(opts.out, value) };
}

async function finishFoundryWrite(
  opts: Record<string, any>,
  action: string,
  receipt: Record<string, any>,
  identity: WriteReceiptIdentity,
  extras: Record<string, unknown> = {}
): Promise<void> {
  const stored = withWriteReceiptDurability(receipt);
  const data: Record<string, any> = { ...projectWriteReceipt(stored, identity) };
  for (const [key, value] of Object.entries(extras)) {
    if (value !== undefined) data[key] = value;
  }
  if (typeof opts.out === "string" && opts.out) {
    try {
      data.artifact = await writeArtifact(opts.out, stored);
    } catch (error) {
      if (!(error instanceof CliError)) throw error;
      data.artifactError = { code: error.code, message: redactLocalPaths(error.message) };
      emitFoundryWrite(data, action);
      process.exitCode = 1;
      return;
    }
  }
  emitFoundryWrite(data, action);
}

function defaultRequestId(opts: Record<string, any>, args: Record<string, any>): string {
  const candidate =
    typeof opts.requestId === "string" && opts.requestId.trim()
      ? opts.requestId
      : typeof args.requestId === "string" && args.requestId.trim()
        ? args.requestId
        : `arcanedesk-${randomUUID()}`;
  if (!REQUEST_ID_PATTERN.test(candidate)) {
    throw new CliError(
      "INPUT_INVALID",
      "--request-id must be 8..128 characters of A-Z, a-z, 0-9, dot, underscore or dash",
      { value: candidate }
    );
  }
  return candidate;
}

async function readJsonArgs(opts: Record<string, any>): Promise<Record<string, any>> {
  const parsed = await parseJsonInput(resolveJsonArg(opts));
  if (!parsed || typeof parsed !== "object" || Array.isArray(parsed)) {
    throw new CliError("INPUT_INVALID", "--json must be a JSON object");
  }
  return parsed as Record<string, any>;
}

function hasJsonInput(opts: Record<string, any>): boolean {
  return resolveJsonArg(opts) !== undefined;
}

interface ResolvedFoundryReadState {
  readState: Record<string, any>;
  consumedReadRef?: string;
}

/**
 * Resolve the readState guard for a Foundry write.
 * Priority: `--read-state <file>` > in-JSON `readState` object > `--read-ref`
 * (in-page cache) > most recent matching entry of the in-page cache.
 */
async function resolveFoundryReadState(
  client: FoundryPageClient,
  opts: Record<string, any>,
  json: Record<string, any>,
  identity: ReadStateIdentity
): Promise<ResolvedFoundryReadState> {
  if (typeof opts.readState === "string" && opts.readState) {
    const fileState = await readReadStateFile(opts.readState, identity);
    delete json.readState;
    delete json.readRef;
    return { readState: normalizeSdkReadState(fileState) };
  }
  if (json.readState !== undefined) {
    const rawInline = json.readState;
    delete json.readState;
    delete json.readRef;
    const validated = validateReadStateObject(rawInline, identity, "readState");
    return { readState: normalizeSdkReadState(validated) };
  }
  const readRef =
    typeof opts.readRef === "string" && opts.readRef.trim()
      ? opts.readRef.trim()
      : readRefFromJson(json);
  // Strip any cached readState/readRef echo from the forwarded args: the direct action
  // payload must carry only the normalized readState computed below.
  delete json.readState;
  delete json.readRef;
  const currentWorld = await client.world();
  // Resolve from the in-page cache (validated against active world), then validate SDK fields.
  const state = await resolveInPageReadRef(
    client.runtime(),
    readRef,
    { ...identity, world: currentWorld },
    normalizeSdkReadState
  );
  return {
    readState: state,
    ...(readRef ? { consumedReadRef: readRef } : {}),
  };
}

/**
 * Foundry SDK runtime actions expect `readState` in the compact shape the page
 * runtime itself produces (`{actorUuid|sceneUuid, world, fields, include}`).
 * Reject any `readState` lacking a valid `fields` plain object rather than
 * substituting `{}` and silently disabling optimistic concurrency checks.
 */
export function normalizeSdkReadState(state: Record<string, any>): Record<string, any> {
  const fields = state.fields;
  if (!isPlainRecord(fields)) {
    throw new CliError(
      "READ_REF_INVALID",
      "The readState is missing a valid Foundry fields map; run actor-read / scene-read on this Foundry world first"
    );
  }
  return {
    ...state,
    fields,
    include: Array.isArray(state.include) ? state.include : [],
  };
}

async function readProjection(
  command: Command,
  ctx: FoundryRouteContext,
  action: "actorRead" | "sceneRead",
  args: Record<string, unknown>,
  stateOut: unknown
): Promise<void> {
  const opts = options(command);
  await runFoundry(command, ctx, 30000, async client => {
    const result = await client.call<Record<string, any>>(action, args, { requireGM: false });
    const { readState, ...data } = result;
    if (!readState || typeof readState !== "object" || Array.isArray(readState)) {
      throw new CliError(
        "ERR_FOUNDRY_RUNTIME_EXCEPTION",
        `${action} did not return a usable readState`
      );
    }
    const readRef = await stashReadRef(client.runtime(), readState as Record<string, any>);
    if (typeof readRef === "string") {
      data.readRef = readRef;
    }
    if (typeof stateOut === "string" && stateOut) {
      data.artifact = await writeArtifact(stateOut, readState);
      if (typeof opts.out === "string" && opts.out) {
        data.projectionArtifact = await writeArtifact(opts.out, data);
      }
      emitFoundry(data, action);
      return;
    }
    if (typeof opts.out === "string" && opts.out) {
      const artifact = await writeArtifact(opts.out, data);
      emitFoundry({ ...data, readState, artifact }, action);
      return;
    }
    // Existing standard-Foundry callers read the inline readState from stdout.
    emitFoundry({ ...data, readState }, action);
  });
}

export const contentSearchFoundryHandler: FoundryCommandHandler = async (command, ctx) => {
  const opts = options(command);
  const rawArgs = normalizeContentSearchArgs(await readJsonArgs(opts));
  const scopes = expandContentSearchScopes(rawArgs);
  await runFoundry(command, ctx, 30000, async client => {
    let data: Record<string, any>;
    if (scopes.length === 1) {
      data = await client.call<Record<string, any>>(
        "contentSearch",
        { ...rawArgs, scope: scopes[0] },
        { requireGM: false }
      );
    } else {
      const explicitLimit = Number.isInteger(rawArgs.limit) ? Number(rawArgs.limit) : undefined;
      const mergedEntries: unknown[] = [];
      const seenKeys = new Set<string>();
      let total = 0;
      let countedDistinct = 0;
      for (const scope of scopes) {
        const { cursor: _cursor, ...perScope } = rawArgs;
        const part = await client.call<Record<string, any>>(
          "contentSearch",
          { ...perScope, scope },
          { requireGM: false }
        );
        if (Array.isArray(part?.entries)) {
          for (const entry of part.entries) {
            const rec = entry && typeof entry === "object" ? (entry as Record<string, unknown>) : null;
            const key =
              typeof rec?.uuid === "string" && rec.uuid
                ? `uuid:${rec.uuid}`
                : typeof rec?.id === "string" && rec.id
                  ? `id:${rec.id}`
                  : null;
            if (key) {
              if (seenKeys.has(key)) continue;
              seenKeys.add(key);
            }
            mergedEntries.push(entry);
            countedDistinct += 1;
          }
        }
        if (typeof part?.total === "number" && Number.isFinite(part.total)) {
          total += part.total;
        }
      }
      const entries =
        explicitLimit !== undefined ? mergedEntries.slice(0, explicitLimit) : mergedEntries;
      data = {
        status: "completed",
        scope: "all",
        documentType: rawArgs.documentType,
        query: rawArgs.query,
        entries,
        total: total > 0 ? Math.max(total, entries.length) : countedDistinct,
        nextCursor: null,
      };
    }
    const artifact = await readArtifactOut(opts, data);
    emitFoundry(artifact ? { ...data, ...artifact } : data, "contentSearch");
  });
};

export const actorReadFoundryHandler: FoundryCommandHandler = async (command, ctx) => {
  const opts = options(command);
  const jsonArgs = hasJsonInput(opts) ? await readJsonArgs(opts) : {};
  const actorUuid = opts.actorUuid ?? jsonArgs.actorUuid;
  if (typeof actorUuid !== "string" || !actorUuid) {
    throw new CliError("INPUT_INVALID", "actor-read requires --actor-uuid");
  }
  const args: Record<string, unknown> = {
    actorUuid,
    include:
      opts.include !== undefined
        ? parseInclude(opts.include)
        : Array.isArray(jsonArgs.include)
          ? jsonArgs.include
          : [],
    limit:
      opts.limit !== undefined
        ? parseIntegerOption(opts.limit, "--limit", 30, 1, 100)
        : parseIntegerOption(jsonArgs.limit, "--limit", 30, 1, 100),
  };
  if (typeof opts.cursor === "string" && opts.cursor) args.cursor = opts.cursor;
  else if (typeof jsonArgs.cursor === "string" && jsonArgs.cursor) args.cursor = jsonArgs.cursor;
  await readProjection(command, ctx, "actorRead", args, opts.stateOut);
};

export const sceneReadFoundryHandler: FoundryCommandHandler = async (command, ctx) => {
  const opts = options(command);
  const jsonArgs = hasJsonInput(opts) ? await readJsonArgs(opts) : {};
  const sceneUuid = opts.sceneUuid ?? jsonArgs.sceneUuid;
  if (typeof sceneUuid !== "string" || !sceneUuid) {
    throw new CliError("INPUT_INVALID", "scene-read requires --scene-uuid");
  }
  const args: Record<string, unknown> = {
    sceneUuid,
    include:
      opts.include !== undefined
        ? parseInclude(opts.include)
        : Array.isArray(jsonArgs.include)
          ? jsonArgs.include
          : [],
    limit:
      opts.limit !== undefined
        ? parseIntegerOption(opts.limit, "--limit", 50, 1, 100)
        : parseIntegerOption(jsonArgs.limit, "--limit", 50, 1, 100),
  };
  if (typeof opts.cursor === "string" && opts.cursor) args.cursor = opts.cursor;
  else if (typeof jsonArgs.cursor === "string" && jsonArgs.cursor) args.cursor = jsonArgs.cursor;
  await readProjection(command, ctx, "sceneRead", args, opts.stateOut);
};

function validateImageObject(value: unknown): Record<string, unknown> {
  if (!value || typeof value !== "object" || Array.isArray(value)) {
    throw new CliError("INPUT_INVALID", "image must be a JSON object");
  }
  const record = value as Record<string, unknown>;
  const allowed = new Set(["sourcePath", "dataPath", "syncPlacedTokens"]);
  const unknown = Object.keys(record).filter(key => !allowed.has(key));
  if (unknown.length > 0) {
    throw new CliError("INPUT_INVALID", "image has unsupported fields", { fields: unknown });
  }
  if (record.sourcePath !== undefined && record.dataPath !== undefined) {
    throw new CliError("INPUT_INVALID", "Choose one image source: sourcePath or dataPath");
  }
  if (record.syncPlacedTokens !== undefined && typeof record.syncPlacedTokens !== "boolean") {
    throw new CliError("INPUT_INVALID", "image.syncPlacedTokens must be boolean");
  }
  return record;
}

async function adaptFoundryImage(
  value: unknown,
  opts: Record<string, any>
): Promise<{ image: Record<string, unknown>; summary?: Record<string, unknown> }> {
  const record = validateImageObject(value);
  const syncPlacedTokens =
    typeof record.syncPlacedTokens === "boolean" ? record.syncPlacedTokens : undefined;

  if (record.sourcePath !== undefined) {
    if (typeof record.sourcePath !== "string" || !record.sourcePath.trim()) {
      throw new CliError("INPUT_INVALID", "image.sourcePath must be a non-empty string");
    }
    const allowRoots = Array.isArray(opts.allowRoot)
      ? opts.allowRoot.filter(
          (root: unknown): root is string => typeof root === "string" && root.trim() !== ""
        )
      : [];
    const file = await readSourceFile(record.sourcePath, {
      cwd: process.cwd(),
      allowRoots,
      maxBytes: MAX_IMAGE_UPLOAD_BYTES,
    });
    const format = imageFormat(file.bytes);
    const assembled = assembleRuntimeImage(
      {
        filename: file.filename,
        size: file.size,
        sha256: file.sha256,
        extension: format.extension,
        mimeType: format.mimeType,
        bytes: file.bytes,
      },
      { width: 0, height: 0 },
      syncPlacedTokens
    );
    return {
      image: assembled.image as unknown as Record<string, unknown>,
      summary: {
        filename: file.filename,
        size: file.size,
        sha256: file.sha256,
        mimeType: format.mimeType,
        extension: format.extension,
      },
    };
  }

  if (record.dataPath !== undefined) {
    const dataPath = validateDataImagePath(record.dataPath);
    return {
      image: {
        dataPath,
        ...(syncPlacedTokens !== undefined ? { syncPlacedTokens } : {}),
      },
    };
  }

  throw new CliError("INPUT_INVALID", "image requires sourcePath or dataPath");
}

function trimmedChanges(json: Record<string, any>): Record<string, unknown> {
  if (json.changes && typeof json.changes === "object" && !Array.isArray(json.changes)) {
    return { ...(json.changes as Record<string, unknown>) };
  }
  const changes = { ...json } as Record<string, unknown>;
  delete changes.actorUuid;
  delete changes.requestId;
  delete changes.readState;
  delete changes.readRef;
  delete changes.world;
  return changes;
}

export const actorCreateFoundryHandler: FoundryCommandHandler = async (command, ctx) => {
  const opts = options(command);
  requireYes(opts);
  rejectNoGmOnWrite(opts);
  const args = await readJsonArgs(opts);
  const requestId = defaultRequestId(opts, args);
  await runFoundry(command, ctx, 60000, async client => {
    const world = await client.world();
    const adapted = args.image !== undefined ? await adaptFoundryImage(args.image, opts) : null;
    const receipt = await runWriteWithReadRefSync(
      client.runtime(),
      { world, requireFields: true },
      () =>
        client.call<Record<string, any>>(
          "actorCreate",
          { ...args, ...(adapted ? { image: adapted.image } : {}), world, requestId },
          { requireGM: true, timeoutMs: runtimeTimeoutOf(opts, 60000) }
        )
    );
    await finishFoundryWrite(opts, "actorCreate", receipt, {}, { image: adapted?.summary });
  });
};

export const actorEditFoundryHandler: FoundryCommandHandler = async (command, ctx) => {
  const opts = options(command);
  requireYes(opts);
  rejectNoGmOnWrite(opts);
  const json = await readJsonArgs(opts);
  const actorUuid = String(opts.actorUuid ?? json.actorUuid ?? "");
  if (!actorUuid) throw new CliError("INPUT_INVALID", "actor-edit requires --actor-uuid");
  const requestId = defaultRequestId(opts, json);
  const changes = trimmedChanges(json);
  await runFoundry(command, ctx, 30000, async client => {
    const { readState, consumedReadRef } = await resolveFoundryReadState(client, opts, json, {
      actorUuid,
    });
    await client.assertWorld(readState.world);
    const adapted = changes.image !== undefined ? await adaptFoundryImage(changes.image, opts) : null;
    const world = await client.world();
    const receipt = await runWriteWithReadRefSync(
      client.runtime(),
      {
        ...(consumedReadRef ? { readRef: consumedReadRef } : {}),
        actorUuid,
        world,
        requireFields: true,
      },
      () =>
        client.call<Record<string, any>>(
          "actorEdit",
          {
            actorUuid,
            changes: adapted ? { ...changes, image: adapted.image } : changes,
            readState,
            world,
            requestId,
          },
          { requireGM: true, timeoutMs: runtimeTimeoutOf(opts, 30000) }
        )
    );
    await finishFoundryWrite(opts, "actorEdit", receipt, { actorUuid }, { image: adapted?.summary });
  });
};

export const actorGrantItemsFoundryHandler: FoundryCommandHandler = async (command, ctx) => {
  const opts = options(command);
  requireYes(opts);
  rejectNoGmOnWrite(opts);
  const args = await readJsonArgs(opts);
  const actorUuid = String(opts.actorUuid ?? args.actorUuid ?? "");
  if (!actorUuid) throw new CliError("INPUT_INVALID", "actor-grant-items requires --actor-uuid");
  const requestId = defaultRequestId(opts, args);
  await runFoundry(command, ctx, 60000, async client => {
    const { readState, consumedReadRef } = await resolveFoundryReadState(client, opts, args, {
      actorUuid,
    });
    await client.assertWorld(readState.world);
    const world = await client.world();
    const receipt = await runWriteWithReadRefSync(
      client.runtime(),
      {
        ...(consumedReadRef ? { readRef: consumedReadRef } : {}),
        actorUuid,
        world,
        requireFields: true,
      },
      () =>
        client.call<Record<string, any>>(
          "actorGrantItems",
          { ...args, actorUuid, readState, world, requestId },
          { requireGM: true, timeoutMs: runtimeTimeoutOf(opts, 60000) }
        )
    );
    await finishFoundryWrite(opts, "actorGrantItems", receipt, { actorUuid });
  });
};

export const actorAdvanceFoundryHandler: FoundryCommandHandler = async (command, ctx) => {
  const opts = options(command);
  requireYes(opts);
  rejectNoGmOnWrite(opts);
  const args = await readJsonArgs(opts);
  const actorUuid = String(opts.actorUuid ?? args.actorUuid ?? "");
  if (!actorUuid) throw new CliError("INPUT_INVALID", "actor-advance requires --actor-uuid");
  const requestId = defaultRequestId(opts, args);
  await runFoundry(command, ctx, 60000, async client => {
    const { readState, consumedReadRef } = await resolveFoundryReadState(client, opts, args, {
      actorUuid,
    });
    await client.assertWorld(readState.world);
    const world = await client.world();
    const receipt = await runWriteWithReadRefSync(
      client.runtime(),
      {
        ...(consumedReadRef ? { readRef: consumedReadRef } : {}),
        actorUuid,
        world,
        requireFields: true,
      },
      () =>
        client.call<Record<string, any>>(
          "actorAdvance",
          { ...args, actorUuid, readState, world, requestId },
          { requireGM: true, timeoutMs: runtimeTimeoutOf(opts, 60000) }
        )
    );
    await finishFoundryWrite(opts, "actorAdvance", receipt, { actorUuid });
  });
};

function sceneBackgroundInput(args: Record<string, unknown>): unknown {
  const scene = args.scene;
  if (!scene || typeof scene !== "object" || Array.isArray(scene)) return undefined;
  return (scene as Record<string, unknown>).background;
}

export const sceneApplyFoundryHandler: FoundryCommandHandler = async (command, ctx) => {
  const opts = options(command);
  requireYes(opts);
  rejectNoGmOnWrite(opts);
  const rawJson = await readJsonArgs(opts);
  const inlineReadRef = typeof rawJson.readRef === "string" ? rawJson.readRef : undefined;
  const args = normalizeSceneApplyArgs(rawJson);
  const operation = args.operation;
  const requestId = defaultRequestId(opts, args);
  const backgroundInput = sceneBackgroundInput(args);

  if (operation === "update") {
    const sceneUuid = typeof args.sceneUuid === "string" ? args.sceneUuid : "";
    if (!sceneUuid) {
      throw new CliError("INPUT_INVALID", "scene-apply update requires sceneUuid in --json");
    }
    await runFoundry(command, ctx, 60000, async client => {
      const { readState, consumedReadRef } = await resolveFoundryReadState(
        client,
        inlineReadRef && !opts.readRef ? { ...opts, readRef: inlineReadRef } : opts,
        args,
        { sceneUuid }
      );
      await client.assertWorld(readState.world);
      const adapted =
        backgroundInput !== undefined ? await adaptFoundryImage(backgroundInput, opts) : null;
      const scene = adapted
        ? { ...(args.scene as Record<string, unknown>), background: adapted.image }
        : args.scene;
      const world = await client.world();
      const payload: Record<string, unknown> = {
        operation: "update",
        sceneUuid,
        readState,
        world,
        requestId,
      };
      if (scene !== undefined) payload.scene = scene;
      if (args.tokens !== undefined) payload.tokens = args.tokens;
      const receipt = await runWriteWithReadRefSync(
        client.runtime(),
        {
          ...(consumedReadRef ? { readRef: consumedReadRef } : {}),
          sceneUuid,
          world,
          requireFields: true,
        },
        () =>
          client.call<Record<string, any>>(
            "sceneApply",
            payload,
            { requireGM: true, timeoutMs: runtimeTimeoutOf(opts, 60000) }
          )
      );
      await finishFoundryWrite(opts, "sceneApply", receipt, { sceneUuid }, { image: adapted?.summary });
    });
    return;
  }

  if (operation === "create") {
    if (opts.readState !== undefined || opts.readRef !== undefined) {
      throw new CliError("INPUT_INVALID", "scene-apply create does not accept --read-state or --read-ref");
    }
    await runFoundry(command, ctx, 60000, async client => {
      const adapted =
        backgroundInput !== undefined ? await adaptFoundryImage(backgroundInput, opts) : null;
      const scene = adapted
        ? { ...(args.scene as Record<string, unknown>), background: adapted.image }
        : args.scene;
      const world = await client.world();
      const payload: Record<string, unknown> = {
        operation: "create",
        world,
        requestId,
      };
      if (scene !== undefined) payload.scene = scene;
      if (args.tokens !== undefined) payload.tokens = args.tokens;
      const receipt = await runWriteWithReadRefSync(
        client.runtime(),
        { world, requireFields: true },
        () =>
          client.call<Record<string, any>>(
            "sceneApply",
            payload,
            { requireGM: true, timeoutMs: runtimeTimeoutOf(opts, 60000) }
          )
      );
      await finishFoundryWrite(opts, "sceneApply", receipt, {}, { image: adapted?.summary });
    });
    return;
  }

  throw new CliError("INPUT_INVALID", "scene-apply requires operation=create or update");
};

export const conditionsSetFoundryHandler: FoundryCommandHandler = async (command, ctx) => {
  const opts = options(command);
  requireYes(opts);
  rejectNoGmOnWrite(opts);
  const mode = opts.mode ?? "prep";
  if (mode !== "prep" && mode !== "combat") {
    throw new CliError("INPUT_INVALID", "--mode prep|combat is required");
  }
  const json = normalizeConditionsSetArgs(await readJsonArgs(opts));
  const targets = json.targets;
  if (!Array.isArray(targets) || targets.length === 0) {
    throw new CliError("INPUT_INVALID", "--json targets must be a non-empty array");
  }
  if (
    targets.some(
      target =>
        target &&
        typeof target === "object" &&
        (target as Record<string, unknown>).kind === "selected"
    )
  ) {
    throw new CliError(
      "INPUT_INVALID",
      "kind=selected needs a UI selection snapshot; name or token selectors are required"
    );
  }
  const conditions = json.conditions;
  if (!Array.isArray(conditions) || conditions.length === 0) {
    throw new CliError("INPUT_INVALID", "--json conditions must be a non-empty array");
  }
  await runFoundry(command, ctx, 30000, async client => {
    const receipt = await client.call<Record<string, any>>(
      "conditionsSet",
      {
        targets,
        conditions,
        mode,
        world: await client.world(),
        selectedTokenUuids: [],
      },
      { requireGM: true, timeoutMs: runtimeTimeoutOf(opts, 30000) }
    );
    await finishFoundryWrite(opts, "conditionsSet", receipt, {});
  });
};

const IMAGE_APPLY_KEYS = new Set(["sourcePath", "dataPath", "targetUuid", "syncPlacedTokens"]);

function imageApplyInput(args: Record<string, unknown>): Record<string, unknown> {
  const unknown = Object.keys(args).filter(key => !IMAGE_APPLY_KEYS.has(key));
  if (unknown.length > 0) {
    throw new CliError("INPUT_INVALID", "image-apply has unsupported fields", {
      fields: unknown,
    });
  }
  if (args.targetUuid !== undefined) {
    if (
      typeof args.targetUuid !== "string" ||
      !args.targetUuid ||
      args.targetUuid.length > 256 ||
      args.targetUuid.startsWith("Compendium.")
    ) {
      throw new CliError("INPUT_INVALID", "targetUuid must be an exact world document UUID");
    }
  }
  if (args.syncPlacedTokens !== undefined && typeof args.syncPlacedTokens !== "boolean") {
    throw new CliError("INPUT_INVALID", "syncPlacedTokens must be boolean");
  }
  const image: Record<string, unknown> = {};
  if (args.sourcePath !== undefined) image.sourcePath = args.sourcePath;
  if (args.dataPath !== undefined) image.dataPath = args.dataPath;
  if (args.syncPlacedTokens !== undefined) image.syncPlacedTokens = args.syncPlacedTokens;
  if (Object.keys(image).length === 0) {
    throw new CliError("INPUT_INVALID", "image-apply requires sourcePath or dataPath");
  }
  return image;
}

export const imageApplyFoundryHandler: FoundryCommandHandler = async (command, ctx) => {
  const opts = options(command);
  requireYes(opts);
  rejectNoGmOnWrite(opts);
  const args = await readJsonArgs(opts);
  const imageInput = imageApplyInput(args);
  const requestId = defaultRequestId(opts, args);
  const targetUuid = typeof args.targetUuid === "string" ? args.targetUuid : undefined;
  const syncPlacedTokens =
    typeof args.syncPlacedTokens === "boolean" ? args.syncPlacedTokens : undefined;
  await runFoundry(command, ctx, 60000, async client => {
    const adapted = await adaptFoundryImage(imageInput, opts);
    const world = await client.world();
    const receipt = await runWriteWithReadRefSync(
      client.runtime(),
      {
        ...targetUuidReadRefIdentity(targetUuid),
        world,
        requireFields: true,
      },
      () =>
        client.call<Record<string, any>>(
          "imageApply",
          {
            image: adapted.image,
            ...(targetUuid !== undefined ? { targetUuid } : {}),
            ...(syncPlacedTokens !== undefined ? { syncPlacedTokens } : {}),
            world,
            requestId,
          },
          { requireGM: true, timeoutMs: runtimeTimeoutOf(opts, 60000) }
        )
    );
    const target = targetUuid ? { uuid: targetUuid, kind: imageTargetKind(targetUuid) } : null;
    await finishFoundryWrite(opts, "imageApply", receipt, {}, {
      target,
      image: adapted.summary,
    });
  });
};

function contextArgs(opts: Record<string, any>): {
  tokenUuid?: string;
  actionQuery?: string;
  offset: number;
  limit: number;
} {
  const args: {
    tokenUuid?: string;
    actionQuery?: string;
    offset: number;
    limit: number;
  } = {
    offset: parseIntegerOption(opts.offset, "--offset", 0, 0, Number.MAX_SAFE_INTEGER),
    limit: parseIntegerOption(opts.limit, "--limit", 50, 1, 100),
  };
  if (typeof opts.tokenUuid === "string" && opts.tokenUuid) args.tokenUuid = opts.tokenUuid;
  if (typeof opts.actionQuery === "string" && opts.actionQuery) {
    args.actionQuery = opts.actionQuery;
  }
  return args;
}

async function readContexts(client: FoundryPageClient): Promise<{
  staticContext: Record<string, any>;
  playContext: Record<string, any>;
}> {
  const staticContext = await client.call<Record<string, any>>("staticContext", {}, {
    requireGM: false,
  });
  const playContext = await client.call<Record<string, any>>("playContext", {}, {
    requireGM: false,
  });
  return { staticContext, playContext };
}

export const staticContextFoundryHandler: FoundryCommandHandler = async (command, ctx) => {
  const opts = options(command);
  await runFoundry(command, ctx, 30000, async client => {
    const { staticContext, playContext } = await readContexts(client);
    const projection = projectContext("static", staticContext, playContext, contextArgs(opts));
    const artifact = await readArtifactOut(opts, staticContext);
    if (artifact) projection.artifact = artifact.artifact;
    emitFoundry(projection, "staticContext");
  });
};

export const playContextFoundryHandler: FoundryCommandHandler = async (command, ctx) => {
  const opts = options(command);
  const view = opts.view ?? "current";
  if (view !== "current" && view !== "turn") {
    throw new CliError(
      "INPUT_INVALID",
      "--view must be current or turn; operation views are not available"
    );
  }
  await runFoundry(command, ctx, 30000, async client => {
    const { staticContext, playContext } = await readContexts(client);
    const projection = projectContext("play", staticContext, playContext, contextArgs(opts));
    const artifact = await readArtifactOut(opts, playContext);
    if (artifact) projection.artifact = artifact.artifact;
    emitFoundry(projection, "playContext");
  });
};

function actionSpecs(value: unknown): Array<Record<string, any>> {
  const list = Array.isArray(value)
    ? value
    : value && typeof value === "object" && Array.isArray((value as any).actions)
      ? (value as any).actions
      : null;
  if (!list || list.length === 0 || list.length > 20) {
    throw new CliError("INPUT_INVALID", "--actions must contain 1..20 action objects");
  }
  return list.map((entry: unknown) => {
    if (!entry || typeof entry !== "object" || Array.isArray(entry)) {
      throw new CliError("INPUT_INVALID", "Each action must be a JSON object");
    }
    const spec = entry as Record<string, any>;
    if (typeof spec.actionRef !== "string" || !spec.actionRef) {
      throw new CliError("INPUT_INVALID", "Each action requires actionRef");
    }
    if (
      spec.targetTokenUuids !== undefined &&
      (!Array.isArray(spec.targetTokenUuids) ||
        spec.targetTokenUuids.some((value: unknown) => typeof value !== "string"))
    ) {
      throw new CliError("INPUT_INVALID", "targetTokenUuids must be an array of UUIDs");
    }
    if (
      spec.input !== undefined &&
      (!spec.input || typeof spec.input !== "object" || Array.isArray(spec.input))
    ) {
      throw new CliError("INPUT_INVALID", "input must be a JSON object");
    }
    return spec;
  });
}

function findAction(
  staticContext: Record<string, any>,
  actionRef: string
): { token: Record<string, any>; action: Record<string, any> } | null {
  const combatants = Array.isArray(staticContext?.combatants)
    ? staticContext.combatants
    : [];
  for (const token of combatants) {
    const actions = Array.isArray(token?.actions) ? token.actions : [];
    for (const action of actions) {
      if (action?.actionRef === actionRef) return { token, action };
    }
  }
  return null;
}

export const executeActionFoundryHandler: FoundryCommandHandler = async (command, ctx) => {
  const opts = options(command);
  requireYes(opts);
  rejectNoGmOnWrite(opts);
  const resolution = opts.resolution ?? "auto";
  if (resolution !== "auto" && resolution !== "narrative") {
    throw new CliError("INPUT_INVALID", "--resolution must be auto or narrative");
  }
  if (Boolean(opts.actions) === Boolean(opts.actionRef)) {
    throw new CliError("INPUT_INVALID", "Specify exactly one of --action-ref or --actions");
  }

  let specs: Array<Record<string, any>>;
  if (typeof opts.actionRef === "string" && opts.actionRef) {
    const spec: Record<string, any> = { actionRef: opts.actionRef };
    const targetTokenUuids = Array.isArray(opts.targetTokenUuid)
      ? opts.targetTokenUuid.map(String)
      : [];
    if (targetTokenUuids.length > 0) spec.targetTokenUuids = targetTokenUuids;
    const inputRaw =
      opts.input ?? opts.json ?? (opts.inputFile ? `@${opts.inputFile}` : undefined) ?? (opts.jsonFile ? `@${opts.jsonFile}` : undefined);
    if (inputRaw !== undefined) {
      const input = await parseJsonInput(String(inputRaw));
      if (!input || typeof input !== "object" || Array.isArray(input)) {
        throw new CliError("INPUT_INVALID", "--input must be a JSON object");
      }
      spec.input = input;
    }
    specs = [spec];
  } else {
    const actionsRaw = opts.actions ?? (opts.actionsFile ? `@${opts.actionsFile}` : undefined);
    specs = actionSpecs(await parseJsonInput(String(actionsRaw)));
  }

  await runFoundry(command, ctx, 120000, async client => {
    const staticContext = await client.call<Record<string, any>>("staticContext", {}, {
      requireGM: false,
    });
    const playContext = await client.call<Record<string, any>>("playContext", {}, {
      requireGM: false,
    });
    if (staticContext?.contextRef !== playContext?.contextRef) {
      throw new CliError(
        "STATIC_CONTEXT_STALE",
        "Static and current play context do not match; read them again"
      );
    }

    const resolvedActions = specs.map(spec => {
      const match = findAction(staticContext, spec.actionRef);
      if (!match) {
        throw new CliError(
          "ACTION_REFERENCE_UNKNOWN",
          `actionRef is not in the current static context: ${spec.actionRef}`,
          { actionRef: spec.actionRef }
        );
      }
      const { token, action } = match;
      return {
        actionRef: action.actionRef,
        actionId: action.id,
        sourceTokenUuid: token.tokenUuid,
        actorUuid: token.actorUuid,
        itemId: action.itemId,
        activityId: action.activityId,
        ...(spec.targetTokenUuids !== undefined ? { targetTokenUuids: spec.targetTokenUuids } : {}),
        ...(spec.input !== undefined ? { input: spec.input } : {}),
      };
    });

    const receipt = await client.call<Record<string, any>>(
      "executeAction",
      {
        world: staticContext?.scope?.world ?? (await client.world()),
        contextRef: staticContext?.contextRef ?? null,
        turn: playContext?.turn ?? null,
        resolvedActions,
        resolution,
        advance: opts.advance === true,
      },
      { requireGM: true, timeoutMs: runtimeTimeoutOf(opts, 120000) }
    );
    await finishFoundryWrite(opts, "executeAction", receipt, {});
  });
};

export const pageEvalFoundryHandler: FoundryCommandHandler = async (command, ctx) => {
  const opts = options(command);
  requireYes(opts);
  rejectNoGmOnWrite(opts);
  const scriptInput = resolveScriptArg(opts);
  const script =
    typeof scriptInput === "string" && !scriptInput.startsWith("@")
      ? scriptInput
      : await readPageEvalScript(scriptInput);
  const timeoutMs = runtimeTimeoutOf(opts, 30000);
  const runtime = new FoundryRuntimeClient(ctx.target);
  await withRuntimeConnection(runtime, async () => {
    let raw: unknown;
    try {
      raw = await runtime.debugEval<unknown>(script, {}, { timeoutMs });
    } catch (error) {
      if (error instanceof CliError) {
        const details = error.details as
          | { exceptionDetails?: { exception?: { description?: unknown } } }
          | undefined;
        const parsed = parseRuntimeErrorDescription(details?.exceptionDetails?.exception?.description);
        if (error.code === "ERR_FOUNDRY_RUNTIME_EXCEPTION" && parsed) {
          throw new CliError(parsed.code, redactLocalPaths(parsed.message), {
            runtime: { action: "pageEval" },
          });
        }
        if (isTransportInterruption(error)) {
          throw new CliError(
            "JOB_INDETERMINATE",
            "pageEval was interrupted after CDP dispatch; inspect fresh state before any further action.",
            { status: "indeterminate", action: "pageEval", runtimeStatus: runtimeStatusOf(error) },
            { retry: false }
          );
        }
      }
      throw error;
    }
    const value = redactCredentials(raw ?? null);
    const receipt = { status: "completed", value, touched: [], missing: [] };
    if (typeof opts.out === "string" && opts.out) {
      const artifact = await writeArtifact(opts.out, receipt);
      emitFoundry({ status: "completed", touched: [], missing: [], artifact }, "pageEval");
      return;
    }
    emitFoundry({ status: "completed", value, touched: [], missing: [] }, "pageEval");
  });
};

export const FOUNDRY_PLAY_HANDLERS: Record<string, FoundryCommandHandler> = {
  "content-search": contentSearchFoundryHandler,
  "actor-read": actorReadFoundryHandler,
  "scene-read": sceneReadFoundryHandler,
  "actor-create": actorCreateFoundryHandler,
  "actor-edit": actorEditFoundryHandler,
  "actor-grant-items": actorGrantItemsFoundryHandler,
  "actor-advance": actorAdvanceFoundryHandler,
  "scene-apply": sceneApplyFoundryHandler,
  "conditions-set": conditionsSetFoundryHandler,
  "image-apply": imageApplyFoundryHandler,
  "static-context": staticContextFoundryHandler,
  "play-context": playContextFoundryHandler,
  "execute-action": executeActionFoundryHandler,
  "page-eval": pageEvalFoundryHandler,
  "builder-source-attach": builderSourceAttachFoundryHandler,
  "monster-import": monsterImportFoundryHandler,
  "pack-build": packBuildFoundryHandler,
};
