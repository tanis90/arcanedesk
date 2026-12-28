import { CliError } from "../../errors.js";
import { writeArtifact } from "../../output.js";
import {
  adaptImageObject,
  assertImageUploadChannel,
  hasImageSourcePath,
} from "../image.js";
import {
  resolveInPageReadRef,
  runWriteWithReadRefSync,
  stashReadRef,
} from "../read-ref-cache.js";
import { readReadStateFile, resolveRequestId } from "../state.js";
import { assetSourcePolicy, finishAssetWrite } from "./assets.js";
import {
  emitMt,
  finishWrite,
  normalizeConditionsSetArgs,
  normalizeSceneApplyArgs,
  options,
  parseInclude,
  parseIntegerOption,
  readJsonObjectOpts,
  rejectNoGmOnWrite,
  requireYes,
  resolveJsonArg,
  runtimeTimeout,
  withAdopted,
} from "../shared.js";
import type { MtHandler } from "../types.js";

function includeArg(value: unknown): string[] {
  const include = parseInclude(value);
  return include;
}

async function readProjection(
  ctx: Parameters<MtHandler>[1],
  command: Parameters<MtHandler>[0],
  action: "actorRead" | "sceneRead",
  args: Record<string, unknown>,
  stateOut: unknown
): Promise<void> {
  const opts = options(command);
  let readRef: string | undefined;
  let stashAttempted = false;
  const result = await withAdopted(ctx, async client => {
    const value = await client.call<Record<string, any>>(action, args, {
      requireGM: false,
      timeoutMs: runtimeTimeout(opts),
      page: "play",
    });
    const state = value?.readState;
    if (state && typeof state === "object" && !Array.isArray(state)) {
      stashAttempted = true;
      readRef = await stashReadRef(client, state as Record<string, any>);
    }
    return value;
  });
  const { readState, ...data } = result;
  if (!readState || typeof readState !== "object" || Array.isArray(readState)) {
    throw new CliError(
      "ERR_FOUNDRY_RUNTIME_EXCEPTION",
      `${action} did not return a usable readState`
    );
  }
  const resolvedRef =
    readRef ??
    (stashAttempted
      ? undefined
      : await withAdopted(ctx, client => stashReadRef(client, readState)));
  if (typeof resolvedRef === "string") {
    data.readRef = resolvedRef;
  }
  if (typeof stateOut === "string" && stateOut) {
    data.artifact = await writeArtifact(stateOut, readState);
  }
  if (typeof opts.out === "string" && opts.out) {
    const outArt = await writeArtifact(opts.out, data);
    if (data.artifact) data.projectionArtifact = outArt;
    else data.artifact = outArt;
  }
  emitMt(data, ctx, action);
}

async function resolveReadState(
  client: Parameters<Parameters<typeof withAdopted>[1]>[0],
  opts: Record<string, any>,
  readRef: string | undefined,
  identity: { actorUuid?: string; sceneUuid?: string }
): Promise<{ readState: Record<string, any>; consumedReadRef?: string }> {
  if (typeof opts.readState === "string" && opts.readState) {
    return { readState: await readReadStateFile(opts.readState, identity) };
  }
  const ref =
    typeof opts.readRef === "string" && opts.readRef.trim()
      ? opts.readRef.trim()
      : typeof readRef === "string" && readRef.trim()
        ? readRef.trim()
        : undefined;
  const readState = await resolveInPageReadRef(client, ref, {
    ...identity,
    world: client.currentWorld(),
  });
  return {
    readState,
    ...(ref !== undefined ? { consumedReadRef: ref } : {}),
  };
}

export const actorReadHandler: MtHandler = async (command, ctx) => {
  const opts = options(command);
  const jsonArgs =
    resolveJsonArg(opts) !== undefined
      ? await readJsonObjectOpts(opts)
      : {};
  const actorUuid = opts.actorUuid ?? jsonArgs.actorUuid;
  if (typeof actorUuid !== "string" || !actorUuid) {
    throw new CliError("INPUT_INVALID", "actor-read requires --actor-uuid");
  }
  const args: Record<string, unknown> = {
    actorUuid,
    include:
      opts.include !== undefined
        ? includeArg(opts.include)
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
  await readProjection(ctx, command, "actorRead", args, opts.stateOut);
};

export const sceneReadHandler: MtHandler = async (command, ctx) => {
  const opts = options(command);
  const jsonArgs =
    resolveJsonArg(opts) !== undefined
      ? await readJsonObjectOpts(opts)
      : {};
  const sceneUuid = opts.sceneUuid ?? jsonArgs.sceneUuid;
  const args: Record<string, unknown> = {
    sceneUuid,
    include:
      opts.include !== undefined
        ? includeArg(opts.include)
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
  await readProjection(ctx, command, "sceneRead", args, opts.stateOut);
};

export const actorCreateHandler: MtHandler = async (command, ctx) => {
  const opts = options(command);
  requireYes(opts);
  rejectNoGmOnWrite(opts);
  const requestId = resolveRequestId(opts.requestId);
  const args = await readJsonObjectOpts(opts);
  const needsChannel = hasImageSourcePath(args.image);
  await withAdopted(ctx, async client => {
    if (needsChannel) await assertImageUploadChannel(client);
    const adapted = args.image !== undefined
      ? await adaptImageObject(args.image, {
          target: client.target,
          uploadAvailable: true,
          ...assetSourcePolicy(opts),
        })
      : null;
    const world = client.currentWorld();
    const receipt = await runWriteWithReadRefSync(
      client,
      { world },
      () =>
        client.call<Record<string, any>>(
          "actorCreate",
          { ...args, ...(adapted ? { image: adapted.image } : {}), world, requestId },
          { requireGM: true, timeoutMs: runtimeTimeout(opts, 60000), page: "play" }
        )
    );
    await finishAssetWrite(ctx, "actorCreate", receipt, opts, {}, {
      image: adapted?.summary ?? undefined,
    });
  });
};

export const actorEditHandler: MtHandler = async (command, ctx) => {
  const opts = options(command);
  requireYes(opts);
  rejectNoGmOnWrite(opts);
  const actorUuid = String(opts.actorUuid ?? "");
  const requestId = resolveRequestId(opts.requestId);
  const json = await readJsonObjectOpts(opts);
  const inlineReadRef = typeof json.readRef === "string" ? json.readRef : undefined;
  let changes: Record<string, unknown>;
  if (json.changes && typeof json.changes === "object" && !Array.isArray(json.changes)) {
    changes = json.changes as Record<string, unknown>;
  } else {
    const { readRef: _readRef, ...flatChanges } = json;
    changes = flatChanges;
  }
  const needsChannel = hasImageSourcePath(changes.image);
  await withAdopted(ctx, async client => {
    const { readState, consumedReadRef } = await resolveReadState(
      client,
      opts,
      inlineReadRef,
      { actorUuid }
    );
    if (needsChannel) await assertImageUploadChannel(client);
    await client.assertWorld(readState.world);
    const adapted = changes.image !== undefined
      ? await adaptImageObject(changes.image, {
          target: client.target,
          uploadAvailable: true,
          ...assetSourcePolicy(opts),
        })
      : null;
    const world = client.currentWorld();
    const receipt = await runWriteWithReadRefSync(
      client,
      {
        ...(consumedReadRef ? { readRef: consumedReadRef } : {}),
        actorUuid,
        world,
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
          { requireGM: true, timeoutMs: runtimeTimeout(opts), page: "play" }
        )
    );
    await finishAssetWrite(ctx, "actorEdit", receipt, opts, { actorUuid }, {
      image: adapted?.summary ?? undefined,
    });
  });
};

export const actorGrantItemsHandler: MtHandler = async (command, ctx) => {
  const opts = options(command);
  requireYes(opts);
  rejectNoGmOnWrite(opts);
  const actorUuid = String(opts.actorUuid ?? "");
  const requestId = resolveRequestId(opts.requestId);
  const args = await readJsonObjectOpts(opts);
  const inlineReadRef = typeof args.readRef === "string" ? args.readRef : undefined;
  const { readRef: _readRef, ...forwardArgs } = args;
  await withAdopted(ctx, async client => {
    const { readState, consumedReadRef } = await resolveReadState(
      client,
      opts,
      inlineReadRef,
      { actorUuid }
    );
    await client.assertWorld(readState.world);
    const world = client.currentWorld();
    const receipt = await runWriteWithReadRefSync(
      client,
      {
        ...(consumedReadRef ? { readRef: consumedReadRef } : {}),
        actorUuid,
        world,
      },
      () =>
        client.call<Record<string, any>>(
          "actorGrantItems",
          {
            ...forwardArgs,
            actorUuid,
            readState,
            world,
            requestId,
          },
          { requireGM: true, timeoutMs: runtimeTimeout(opts, 60000), page: "play" }
        )
    );
    await finishWrite(ctx, "actorGrantItems", receipt, opts, { actorUuid });
  });
};

export const actorAdvanceHandler: MtHandler = async (command, ctx) => {
  const opts = options(command);
  requireYes(opts);
  rejectNoGmOnWrite(opts);
  const actorUuid = String(opts.actorUuid ?? "");
  const requestId = resolveRequestId(opts.requestId);
  const args = await readJsonObjectOpts(opts);
  const inlineReadRef = typeof args.readRef === "string" ? args.readRef : undefined;
  const { readRef: _readRef, ...forwardArgs } = args;
  await withAdopted(ctx, async client => {
    const { readState, consumedReadRef } = await resolveReadState(
      client,
      opts,
      inlineReadRef,
      { actorUuid }
    );
    await client.assertWorld(readState.world);
    const world = client.currentWorld();
    const receipt = await runWriteWithReadRefSync(
      client,
      {
        ...(consumedReadRef ? { readRef: consumedReadRef } : {}),
        actorUuid,
        world,
      },
      () =>
        client.call<Record<string, any>>(
          "actorAdvance",
          {
            ...forwardArgs,
            actorUuid,
            readState,
            world,
            requestId,
          },
          { requireGM: true, timeoutMs: runtimeTimeout(opts, 60000), page: "play" }
        )
    );
    await finishWrite(ctx, "actorAdvance", receipt, opts, { actorUuid });
  });
};

function sceneBackgroundInput(args: Record<string, unknown>): unknown {
  const scene = args.scene;
  if (!scene || typeof scene !== "object" || Array.isArray(scene)) return undefined;
  return (scene as Record<string, unknown>).background;
}

export const sceneApplyHandler: MtHandler = async (command, ctx) => {
  const opts = options(command);
  requireYes(opts);
  rejectNoGmOnWrite(opts);
  const requestId = resolveRequestId(opts.requestId);
  const rawArgs = await readJsonObjectOpts(opts);
  const inlineReadRef = typeof rawArgs.readRef === "string" ? rawArgs.readRef : undefined;
  const args = normalizeSceneApplyArgs(rawArgs);
  const operation = args.operation;
  const backgroundInput = sceneBackgroundInput(args);
  const needsChannel = hasImageSourcePath(backgroundInput);

  if (operation === "update") {
    const sceneUuid = typeof args.sceneUuid === "string" ? args.sceneUuid : "";
    if (!sceneUuid) {
      throw new CliError("INPUT_INVALID", "scene-apply update requires sceneUuid in --json");
    }
    await withAdopted(ctx, async client => {
      const { readState, consumedReadRef } = await resolveReadState(
        client,
        opts,
        inlineReadRef,
        { sceneUuid }
      );
      if (needsChannel) await assertImageUploadChannel(client);
      await client.assertWorld(readState.world);
      const adapted = backgroundInput !== undefined
        ? await adaptImageObject(backgroundInput, {
            target: client.target,
            uploadAvailable: true,
            ...assetSourcePolicy(opts),
          })
        : null;
      const scene = adapted
        ? { ...(args.scene as Record<string, unknown>), background: adapted.image }
        : args.scene;
      const world = client.currentWorld();
      const receipt = await runWriteWithReadRefSync(
        client,
        {
          ...(consumedReadRef ? { readRef: consumedReadRef } : {}),
          sceneUuid,
          world,
        },
        () =>
          client.call<Record<string, any>>(
            "sceneApply",
            {
              ...args,
              ...(scene !== undefined ? { scene } : {}),
              readState,
              world,
              requestId,
            },
            { requireGM: true, timeoutMs: runtimeTimeout(opts, 60000), page: "play" }
          )
      );
      await finishAssetWrite(ctx, "sceneApply", receipt, opts, { sceneUuid }, {
        image: adapted?.summary ?? undefined,
      });
    });
    return;
  }

  if (operation === "create") {
    if (opts.readState !== undefined || opts.readRef !== undefined) {
      throw new CliError(
        "INPUT_INVALID",
        "scene-apply create does not accept --read-state or --read-ref"
      );
    }
    await withAdopted(ctx, async client => {
      if (needsChannel) await assertImageUploadChannel(client);
      const adapted = backgroundInput !== undefined
        ? await adaptImageObject(backgroundInput, {
            target: client.target,
            uploadAvailable: true,
            ...assetSourcePolicy(opts),
          })
        : null;
      const scene = adapted
        ? { ...(args.scene as Record<string, unknown>), background: adapted.image }
        : args.scene;
      const world = client.currentWorld();
      const receipt = await runWriteWithReadRefSync(
        client,
        { world },
        () =>
          client.call<Record<string, any>>(
            "sceneApply",
            {
              ...args,
              ...(scene !== undefined ? { scene } : {}),
              world,
              requestId,
            },
            { requireGM: true, timeoutMs: runtimeTimeout(opts, 60000), page: "play" }
          )
      );
      await finishAssetWrite(ctx, "sceneApply", receipt, opts, {}, {
        image: adapted?.summary ?? undefined,
      });
    });
    return;
  }

  throw new CliError("INPUT_INVALID", "scene-apply requires operation=create or update");
};

export const conditionsSetHandler: MtHandler = async (command, ctx) => {
  const opts = options(command);
  requireYes(opts);
  rejectNoGmOnWrite(opts);
  const mode = opts.mode;
  if (mode !== "prep" && mode !== "combat") {
    throw new CliError("INPUT_INVALID", "--mode prep|combat is required");
  }
  const json = normalizeConditionsSetArgs(await readJsonObjectOpts(opts));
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

  await withAdopted(ctx, async client => {
    const receipt = await client.call<Record<string, any>>(
      "conditionsSet",
      {
        targets,
        conditions,
        mode,
        world: client.currentWorld(),
        selectedTokenUuids: [],
      },
      { requireGM: true, timeoutMs: runtimeTimeout(opts), page: "play" }
    );
    await finishWrite(ctx, "conditionsSet", receipt, opts, {});
  });
};

export { imageApplyHandler } from "./assets.js";
