import path from "node:path";
import { CliError } from "../../errors.js";
import { redactLocalPaths, writeArtifact } from "../../output.js";
import {
  adaptImageObject,
  assembleRuntimeImage,
  assertImageUploadChannel,
  buildImageDataUrl,
  decodeImageInPage,
  hasImageSourcePath,
  imageTargetKind,
  MAX_IMAGE_UPLOAD_BYTES,
  readLocalImage,
  sceneSourceFormat,
  type ImageDimensions,
  type ImageSummary,
  type RuntimeImage,
} from "../image.js";
import { readSourceFile } from "../file-fence.js";
import {
  projectWriteReceipt,
  withWriteReceiptDurability,
  type WriteReceiptIdentity,
} from "../receipts.js";
import {
  resolveInPageReadRef,
  runWriteWithReadRefSync,
  targetUuidReadRefIdentity,
} from "../read-ref-cache.js";
import { readReadStateFile, resolveRequestId } from "../state.js";
import {
  emitMt,
  options,
  readJsonObjectOpts,
  rejectNoGmOnWrite,
  requireYes,
  runtimeTimeout,
  withAdopted,
} from "../shared.js";
import type { MtHandler, MtHandlerContext } from "../types.js";

export const MAX_SCENE_JSON_BYTES = 10 * 1024 * 1024;

const IMAGE_APPLY_KEYS = new Set(["sourcePath", "dataPath", "targetUuid", "syncPlacedTokens"]);
const GRID_KEYS = new Set(["type", "size", "distance", "units"]);

function cwd(): string {
  return process.cwd();
}

function allowRoots(opts: Record<string, any>): string[] {
  if (!Array.isArray(opts.allowRoot)) return [];
  return opts.allowRoot.filter(
    (root: unknown): root is string => typeof root === "string" && root.trim() !== ""
  );
}

function isPlainObject(value: unknown): value is Record<string, unknown> {
  return !!value && typeof value === "object" && !Array.isArray(value);
}

export function assetSourcePolicy(opts: Record<string, any>): {
  cwd: string;
  allowRoots: string[];
} {
  return { cwd: cwd(), allowRoots: allowRoots(opts) };
}

function validateGrid(value: unknown): Record<string, unknown> {
  if (!isPlainObject(value)) {
    throw new CliError("INPUT_INVALID", "grid must be a JSON object");
  }
  const unknown = Object.keys(value).filter(key => !GRID_KEYS.has(key));
  if (unknown.length > 0) {
    throw new CliError("INPUT_INVALID", "grid has unsupported fields", { fields: unknown });
  }
  const grid: Record<string, unknown> = {};
  for (const [key, entry] of Object.entries(value)) {
    if (key === "units") {
      if (typeof entry !== "string" || !entry.trim() || entry.length > 256) {
        throw new CliError("INPUT_INVALID", "grid.units must be a non-empty string");
      }
    } else if (typeof entry !== "number" || !Number.isFinite(entry) || entry <= 0) {
      throw new CliError("INPUT_INVALID", `grid.${key} must be a positive number`);
    }
    grid[key] = entry;
  }
  return grid;
}

export async function finishAssetWrite(
  ctx: MtHandlerContext,
  action: string,
  receipt: Record<string, any>,
  opts: Record<string, any>,
  identity: WriteReceiptIdentity,
  extras: Record<string, unknown>
): Promise<void> {
  const stored = withWriteReceiptDurability(receipt);
  const data = projectWriteReceipt(stored, identity);
  for (const [key, value] of Object.entries(extras)) {
    if (value !== undefined) data[key] = value;
  }
  if (typeof opts.out === "string" && opts.out) {
    try {
      data.artifact = await writeArtifact(opts.out, stored);
    } catch (error) {
      if (!(error instanceof CliError)) throw error;
      data.artifactError = {
        code: error.code,
        message: redactLocalPaths(error.message),
      };
      emitMt(data, ctx, action);
      process.exitCode = 1;
      return;
    }
  }
  emitMt(data, ctx, action);
}

function imageApplyInput(args: Record<string, unknown>): Record<string, unknown> {
  const unknown = Object.keys(args).filter(key => !IMAGE_APPLY_KEYS.has(key));
  if (unknown.length > 0) {
    throw new CliError("INPUT_INVALID", "image-apply has unsupported fields", {
      fields: unknown,
    });
  }
  if (args.targetUuid !== undefined) {
    if (
      typeof args.targetUuid !== "string"
      || !args.targetUuid
      || args.targetUuid.length > 256
      || args.targetUuid.startsWith("Compendium.")
    ) {
      throw new CliError("INPUT_INVALID", "targetUuid must be an exact world document UUID");
    }
  }
  if (
    args.syncPlacedTokens !== undefined
    && typeof args.syncPlacedTokens !== "boolean"
  ) {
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

export const imageApplyHandler: MtHandler = async (command, ctx) => {
  const opts = options(command);
  requireYes(opts);
  rejectNoGmOnWrite(opts);
  const args = await readJsonObjectOpts(opts);
  const imageInput = imageApplyInput(args);
  const requestId = resolveRequestId(opts.requestId);
  const targetUuid = typeof args.targetUuid === "string" ? args.targetUuid : undefined;
  const syncPlacedTokens =
    typeof args.syncPlacedTokens === "boolean" ? args.syncPlacedTokens : undefined;
  const needsUpload = hasImageSourcePath(imageInput);

  await withAdopted(ctx, async client => {
    if (needsUpload) await assertImageUploadChannel(client);
    const adapted = await adaptImageObject(imageInput, {
      target: client.target,
      uploadAvailable: true,
      cwd: cwd(),
      allowRoots: allowRoots(opts),
    });
    const world = client.currentWorld();
    const runtimeArgs: Record<string, unknown> = {
      image: adapted.image,
      ...(targetUuid !== undefined ? { targetUuid } : {}),
      ...(syncPlacedTokens !== undefined ? { syncPlacedTokens } : {}),
      world,
      requestId,
    };
    const receipt = await runWriteWithReadRefSync(
      client,
      {
        ...targetUuidReadRefIdentity(targetUuid),
        world,
      },
      () =>
        client.call<Record<string, any>>("imageApply", runtimeArgs, {
          requireGM: true,
          timeoutMs: runtimeTimeout(opts, 60000),
          page: "play",
        })
    );
    const target = targetUuid
      ? { uuid: targetUuid, kind: imageTargetKind(targetUuid) }
      : null;
    await finishAssetWrite(ctx, "imageApply", receipt, opts, {}, {
      target,
      image: adapted.summary,
    });
  });
};

interface SceneImportRequest {
  operation: "create" | "update";
  sourcePath: string;
  sourceFormat: ReturnType<typeof sceneSourceFormat>;
  sceneUuid?: string;
  readState?: Record<string, any>;
  name?: string;
  grid?: Record<string, unknown>;
  backgroundSourcePath?: string;
}

function sceneImportRequest(args: Record<string, unknown>): SceneImportRequest {
  if (args.operation !== "create" && args.operation !== "update") {
    throw new CliError("INPUT_INVALID", "operation must be create or update");
  }
  if (typeof args.sourcePath !== "string" || !args.sourcePath.trim()) {
    throw new CliError("INPUT_INVALID", "sourcePath must be a non-empty string");
  }
  const sourcePath = args.sourcePath;
  const sourceFormat = sceneSourceFormat(sourcePath);
  const operation = args.operation;

  if (args.name !== undefined) {
    if (typeof args.name !== "string" || !args.name.trim() || args.name.length > 256) {
      throw new CliError("INPUT_INVALID", "name must be a non-empty string");
    }
    if (operation !== "create" || sourceFormat === "foundry-json") {
      throw new CliError(
        "INPUT_INVALID",
        "name is only supported when creating a Scene from a uvtt or image source"
      );
    }
  }
  if (args.grid !== undefined && sourceFormat !== "image") {
    throw new CliError("INPUT_INVALID", "grid is only supported with a pure image source");
  }
  if (
    args.backgroundSourcePath !== undefined
    && sourceFormat !== "foundry-json"
  ) {
    throw new CliError(
      "INPUT_INVALID",
      "backgroundSourcePath is only supported with a Foundry scene JSON"
    );
  }
  if (
    args.backgroundSourcePath !== undefined
    && (typeof args.backgroundSourcePath !== "string" || !args.backgroundSourcePath.trim())
  ) {
    throw new CliError("INPUT_INVALID", "backgroundSourcePath must be a non-empty string");
  }
  const requestedSceneUuid =
    args.sceneUuid === undefined
      ? undefined
      : typeof args.sceneUuid === "string" && args.sceneUuid
        ? args.sceneUuid
        : (() => {
            throw new CliError("INPUT_INVALID", "sceneUuid must be a non-empty string");
          })();

  return {
    operation,
    sourcePath,
    sourceFormat,
    ...(requestedSceneUuid !== undefined ? { sceneUuid: requestedSceneUuid } : {}),
    ...(args.name !== undefined ? { name: args.name as string } : {}),
    ...(args.grid !== undefined ? { grid: validateGrid(args.grid) } : {}),
    ...(args.backgroundSourcePath !== undefined
      ? { backgroundSourcePath: args.backgroundSourcePath as string }
      : {}),
  };
}

export const sceneImportHandler: MtHandler = async (command, ctx) => {
  const opts = options(command);
  requireYes(opts);
  rejectNoGmOnWrite(opts);
  const requestId = resolveRequestId(opts.requestId);
  const args = await readJsonObjectOpts(opts);
  const request = sceneImportRequest(args);
  const operation = request.operation;
  const readRef =
    typeof opts.readRef === "string" && opts.readRef.trim()
      ? opts.readRef.trim()
      : typeof args.readRef === "string" && args.readRef.trim()
        ? args.readRef.trim()
        : undefined;

  let readState: Record<string, any> | null = null;
  let sceneUuid = request.sceneUuid;
  if (operation === "update") {
    if (typeof opts.readState === "string" && opts.readState) {
      readState = await readReadStateFile(opts.readState, {
        ...(sceneUuid !== undefined ? { sceneUuid } : {}),
      });
    }
  } else {
    if (opts.readState !== undefined || opts.readRef !== undefined) {
      throw new CliError("INPUT_INVALID", "scene-import create does not accept --read-state or --read-ref");
    }
    if (request.sceneUuid !== undefined) {
      throw new CliError("INPUT_INVALID", "scene-import create does not accept sceneUuid");
    }
  }

  const uploadRequired =
    request.sourceFormat === "image"
    || request.sourceFormat === "uvtt"
    || request.backgroundSourcePath !== undefined;

  await withAdopted(ctx, async client => {
    const world = client.currentWorld();
    if (operation === "update" && !readState) {
      readState = await resolveInPageReadRef(client, readRef, {
        ...(sceneUuid !== undefined ? { sceneUuid } : {}),
        world,
      });
      sceneUuid = sceneUuid ?? (typeof readState.sceneUuid === "string" ? readState.sceneUuid : "");
      if (!sceneUuid) {
        throw new CliError("READ_REF_INVALID", "The --read-state file has no bound Scene");
      }
      if (readState.sceneUuid !== sceneUuid) {
        throw new CliError("READ_REF_INVALID", "The --read-state file belongs to a different Scene");
      }
    } else if (operation === "update" && readState) {
      sceneUuid = sceneUuid ?? (typeof readState.sceneUuid === "string" ? readState.sceneUuid : "");
      if (!sceneUuid) {
        throw new CliError("READ_REF_INVALID", "The --read-state file has no bound Scene");
      }
      if (readState.sceneUuid !== sceneUuid) {
        throw new CliError("READ_REF_INVALID", "The --read-state file belongs to a different Scene");
      }
    }
    if (uploadRequired) await assertImageUploadChannel(client);
    if (readState) await client.assertWorld(readState.world);

    let sceneJson: string | undefined;
    let dimensions: ImageDimensions | undefined;
    let background: RuntimeImage | undefined;
    let summary: ImageSummary | null = null;

    if (request.sourceFormat === "image") {
      const source = await readLocalImage(request.sourcePath, {
        cwd: cwd(),
        allowRoots: allowRoots(opts),
      });
      dimensions = await decodeImageInPage(
        client.target,
        buildImageDataUrl(source.bytes, source.mimeType)
      );
      const assembled = assembleRuntimeImage(source, dimensions, false);
      background = assembled.image;
      summary = assembled.summary;
    } else {
      const file = await readSourceFile(request.sourcePath, {
        cwd: cwd(),
        allowRoots: allowRoots(opts),
        maxBytes:
          request.sourceFormat === "foundry-json"
            ? MAX_SCENE_JSON_BYTES
            : MAX_IMAGE_UPLOAD_BYTES,
      });
      sceneJson = file.bytes.toString("utf8");
      if (request.backgroundSourcePath !== undefined) {
        const source = await readLocalImage(request.backgroundSourcePath, {
          cwd: cwd(),
          allowRoots: allowRoots(opts),
        });
        const sourceDimensions = await decodeImageInPage(
          client.target,
          buildImageDataUrl(source.bytes, source.mimeType)
        );
        const assembled = assembleRuntimeImage(source, sourceDimensions, false);
        background = assembled.image;
        summary = assembled.summary;
      }
    }

    const runtimeArgs: Record<string, unknown> = {
      operation,
      ...(operation === "update"
        ? { sceneUuid, readState }
        : {}),
      sourceFormat: request.sourceFormat,
      sourceName: path.basename(request.sourcePath),
      ...(request.name !== undefined ? { name: request.name } : {}),
      ...(request.grid !== undefined ? { grid: request.grid } : {}),
      ...(request.sourceFormat === "image" ? { dimensions } : { sceneJson }),
      ...(background !== undefined ? { background } : {}),
      world,
      requestId,
    };

    const receipt = await runWriteWithReadRefSync(
      client,
      {
        ...(operation === "update" && readRef ? { readRef } : {}),
        ...(sceneUuid ? { sceneUuid } : {}),
        world,
      },
      () =>
        client.call<Record<string, any>>("sceneImport", runtimeArgs, {
          requireGM: true,
          timeoutMs: runtimeTimeout(opts, 120000),
          page: "play",
        })
    );
    const notification = receipt.verification?.[0];
    await finishAssetWrite(ctx, "sceneImport", receipt, opts, {}, {
      operation,
      format: receipt.format ?? request.sourceFormat,
      sceneUuid:
        typeof receipt.sceneUuid === "string"
          ? receipt.sceneUuid
          : operation === "update"
            ? sceneUuid
            : null,
      sceneName:
        typeof receipt.sceneName === "string"
          ? receipt.sceneName
          : typeof notification?.name === "string"
            ? notification.name
            : null,
      image: summary,
    });
  });
};
