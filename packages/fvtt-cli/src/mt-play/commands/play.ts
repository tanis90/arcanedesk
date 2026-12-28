import { CliError } from "../../errors.js";
import { parseJsonInput } from "../../json.js";
import { writeArtifact } from "../../output.js";
import { projectContext } from "../context.js";
import { readPageEvalScript, redactCredentials } from "../page-eval.js";
import {
  compactArtifactResult,
  projectTurnReceipt,
} from "../receipts.js";
import {
  emitMt,
  expandContentSearchScopes,
  finishWrite,
  normalizeCompendiumBrowseArgs,
  normalizeContentSearchArgs,
  options,
  parseIntegerOption,
  readJsonObjectOpts,
  rejectNoGmOnWrite,
  requireYes,
  resolveJsonArg,
  resolveScriptArg,
  runtimeTimeout,
  withAdopted,
  writeOut,
} from "../shared.js";
import type { MtHandler } from "../types.js";

function expectedPage(ctx: Parameters<MtHandler>[1]): void {
  if (ctx.page !== "play") {
    throw new CliError(
      "CAPABILITY_UNAVAILABLE",
      "This command is available on mtcompat play pages only",
      { page: ctx.page }
    );
  }
}

function modulesCount(value: unknown): number {
  return value && typeof value === "object" ? Object.keys(value).length : 0;
}

export const worldInfoHandler: MtHandler = async (command, ctx) => {
  expectedPage(ctx);
  const opts = options(command);
  const info = await withAdopted(ctx, client => client.worldInfo());
  const data: Record<string, any> = {
    runtime: info.runtime ?? null,
    world: info.world ?? null,
    system: info.system ?? null,
    user: info.user ?? null,
    ready: info.ready === true,
    capabilities: info.capabilities ?? null,
    page: info.page ?? null,
    modules: modulesCount(info.modules),
  };
  const artifact = await writeOut(opts, info);
  if (artifact) data.artifact = artifact;
  emitMt(data, ctx, "worldInfo");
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
  if (typeof opts.tokenUuid === "string" && opts.tokenUuid) {
    args.tokenUuid = opts.tokenUuid;
  }
  if (typeof opts.actionQuery === "string" && opts.actionQuery) {
    args.actionQuery = opts.actionQuery;
  }
  return args;
}

async function readContexts(
  command: Parameters<MtHandler>[0],
  ctx: Parameters<MtHandler>[1]
): Promise<{
  staticContext: Record<string, any>;
  playContext: Record<string, any>;
  opts: Record<string, any>;
}> {
  const opts = options(command);
  const contexts = await withAdopted(ctx, async client => {
    const staticContext = await client.call<Record<string, any>>(
      "staticContext",
      {},
      { requireGM: false, timeoutMs: runtimeTimeout(opts), page: "play" }
    );
    const playContext = await client.call<Record<string, any>>(
      "playContext",
      {},
      { requireGM: false, timeoutMs: runtimeTimeout(opts), page: "play" }
    );
    return { staticContext, playContext };
  });
  return { ...contexts, opts };
}

export const staticContextHandler: MtHandler = async (command, ctx) => {
  expectedPage(ctx);
  const { staticContext, playContext, opts } = await readContexts(command, ctx);
  const projection = projectContext("static", staticContext, playContext, contextArgs(opts));
  const artifact = await writeOut(opts, staticContext);
  if (artifact) projection.artifact = artifact;
  emitMt(projection, ctx, "staticContext");
};

export const playContextHandler: MtHandler = async (command, ctx) => {
  expectedPage(ctx);
  const opts = options(command);
  const view = opts.view ?? "current";
  if (view !== "current" && view !== "turn") {
    throw new CliError(
      "INPUT_INVALID",
      "--view must be current or turn; operation views are not available"
    );
  }
  const { staticContext, playContext } = await readContexts(command, ctx);
  const projection = projectContext("play", staticContext, playContext, contextArgs(opts));
  const artifact = await writeOut(opts, playContext);
  if (artifact) projection.artifact = artifact;
  emitMt(projection, ctx, "playContext");
};

function actionSpecs(value: unknown): Array<Record<string, any>> {
  const list =
    Array.isArray(value)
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
        spec.targetTokenUuids.some(value => typeof value !== "string"))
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

export const executeActionHandler: MtHandler = async (command, ctx) => {
  expectedPage(ctx);
  const opts = options(command);
  requireYes(opts);
  rejectNoGmOnWrite(opts);

  const resolution = opts.resolution ?? "auto";
  if (resolution !== "auto" && resolution !== "narrative") {
    throw new CliError("INPUT_INVALID", "--resolution must be auto or narrative");
  }

  if (Boolean(opts.actions) === Boolean(opts.actionRef)) {
    throw new CliError(
      "INPUT_INVALID",
      "Specify exactly one of --action-ref or --actions"
    );
  }

  let specs: Array<Record<string, any>>;
  if (typeof opts.actionRef === "string" && opts.actionRef) {
    const spec: Record<string, any> = { actionRef: opts.actionRef };
    const targetTokenUuids = Array.isArray(opts.targetTokenUuid)
      ? opts.targetTokenUuid.map(String)
      : [];
    if (targetTokenUuids.length > 0) spec.targetTokenUuids = targetTokenUuids;
    const inputRaw =
      opts.input ??
      (opts.inputFile ? `@${opts.inputFile}` : undefined) ??
      resolveJsonArg(opts);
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

  await withAdopted(ctx, async client => {
    const staticContext = await client.call<Record<string, any>>(
      "staticContext",
      {},
      { requireGM: false, timeoutMs: runtimeTimeout(opts), page: "play" }
    );
    const playContext = await client.call<Record<string, any>>(
      "playContext",
      {},
      { requireGM: false, timeoutMs: runtimeTimeout(opts), page: "play" }
    );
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
        ...(spec.targetTokenUuids !== undefined
          ? { targetTokenUuids: spec.targetTokenUuids }
          : {}),
        ...(spec.input !== undefined ? { input: spec.input } : {}),
      };
    });

    const receipt = await client.call<Record<string, any>>(
      "executeAction",
      {
        world: staticContext?.scope?.world ?? null,
        contextRef: staticContext?.contextRef ?? null,
        turn: playContext?.turn ?? null,
        resolvedActions,
        resolution,
        advance: opts.advance === true,
      },
      { requireGM: true, timeoutMs: runtimeTimeout(opts, 120000), page: "play" }
    );
    await finishWrite(ctx, "executeAction", receipt, opts, {});
  });
};

export const pageEvalHandler: MtHandler = async (command, ctx) => {
  expectedPage(ctx);
  const opts = options(command);
  requireYes(opts);
  rejectNoGmOnWrite(opts);
  const script = await readPageEvalScript(resolveScriptArg(opts));

  const raw = await withAdopted(ctx, client =>
    client.call<Record<string, any>>(
      "pageEval",
      { code: script },
      { requireGM: true, timeoutMs: runtimeTimeout(opts), page: "play" }
    )
  );
  const receipt = redactCredentials(raw) as Record<string, any>;
  const touched = Array.isArray(receipt.touched) ? receipt.touched : [];
  const missing = Array.isArray(receipt.missing) ? receipt.missing : [];

  if (typeof opts.out === "string" && opts.out) {
    const artifact = await writeArtifact(opts.out, receipt);
    emitMt(
      { status: receipt.status ?? "completed", touched, missing, artifact },
      ctx,
      "pageEval"
    );
    return;
  }

  emitMt(
    {
      status: receipt.status ?? "completed",
      ...(receipt.value !== undefined ? { value: receipt.value } : {}),
      touched,
      missing,
    },
    ctx,
    "pageEval"
  );
};

export const executeTurnHandler: MtHandler = async (command, ctx) => {
  expectedPage(ctx);
  const opts = options(command);
  requireYes(opts);
  rejectNoGmOnWrite(opts);
  const args = await readJsonObjectOpts(opts);
  if (opts.advance === true) args.advance = true;
  const receipt = await withAdopted(ctx, client =>
    client.call<Record<string, any>>(
      "executeTurn",
      args,
      { requireGM: true, timeoutMs: runtimeTimeout(opts, 120000), page: "play" }
    )
  );
  emitMt(projectTurnReceipt(receipt), ctx, "executeTurn");
};

export const battleContextHandler: MtHandler = async (command, ctx) => {
  expectedPage(ctx);
  const opts = options(command);
  const data = await withAdopted(ctx, client =>
    client.call<Record<string, any>>(
      "battleContext",
      {},
      { requireGM: false, timeoutMs: runtimeTimeout(opts), page: "play" }
    )
  );
  const artifact = await writeOut(opts, data);
  emitMt(artifact ? compactArtifactResult(data, artifact) : data, ctx, "battleContext");
};

export const turnContextHandler: MtHandler = async (command, ctx) => {
  expectedPage(ctx);
  const opts = options(command);
  const data = await withAdopted(ctx, client =>
    client.call<Record<string, any>>(
      "turnContext",
      {},
      { requireGM: false, timeoutMs: runtimeTimeout(opts), page: "play" }
    )
  );
  const artifact = await writeOut(opts, data);
  emitMt(artifact ? compactArtifactResult(data, artifact) : data, ctx, "turnContext");
};

function passthroughHandler(
  action: string,
  normalize?: (args: Record<string, any>) => Record<string, any>
): MtHandler {
  return async (command, ctx) => {
    expectedPage(ctx);
    const opts = options(command);
    const rawArgs = await readJsonObjectOpts(opts);
    const args = normalize ? normalize(rawArgs) : rawArgs;
    const data = await withAdopted(ctx, client =>
      client.call<Record<string, any>>(
        action,
        args,
        { requireGM: false, timeoutMs: runtimeTimeout(opts), page: "play" }
      )
    );
    const artifact = await writeOut(opts, data);
    emitMt(artifact ? compactArtifactResult(data, artifact) : data, ctx, action);
  };
}

export const contentSearchHandler: MtHandler = async (command, ctx) => {
  expectedPage(ctx);
  const opts = options(command);
  const rawArgs = normalizeContentSearchArgs(await readJsonObjectOpts(opts));
  const scopes = expandContentSearchScopes(rawArgs);
  const data = await withAdopted(ctx, async client => {
    if (scopes.length === 1) {
      return client.call<Record<string, any>>(
        "contentSearch",
        { ...rawArgs, scope: scopes[0] },
        { requireGM: false, timeoutMs: runtimeTimeout(opts), page: "play" }
      );
    }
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
        { requireGM: false, timeoutMs: runtimeTimeout(opts), page: "play" }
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
    return {
      status: "completed",
      scope: "all",
      documentType: rawArgs.documentType,
      query: rawArgs.query,
      entries,
      total: total > 0 ? Math.max(total, entries.length) : countedDistinct,
      nextCursor: null,
    };
  });
  const artifact = await writeOut(opts, data);
  emitMt(artifact ? compactArtifactResult(data, artifact) : data, ctx, "contentSearch");
};
export const compendiumBrowseHandler = passthroughHandler(
  "compendiumBrowse",
  normalizeCompendiumBrowseArgs
);
export const advancementPlanHandler = passthroughHandler("advancementPlan");
