import path from "node:path";
import { CliError } from "../errors.js";
import { FoundryRuntimeClient } from "../foundry-runtime.js";
import type { MtPageClient } from "../page-runtime.js";
import type { PageTarget } from "../page-target.js";
import { readSourceFile } from "./file-fence.js";

export const MAX_IMAGE_UPLOAD_BYTES = 32 * 1024 * 1024;
export const MAX_IMAGE_DIMENSION = 16384;

export type ImageExtension = "png" | "jpg" | "webp";
export type SceneSourceFormat = "foundry-json" | "uvtt" | "image";

export interface ImageFormat {
  extension: ImageExtension;
  mimeType: string;
}

export interface LocalImageSource {
  filename: string;
  size: number;
  sha256: string;
  extension: ImageExtension;
  mimeType: string;
  bytes: Buffer;
}

export interface ImageDimensions {
  width: number;
  height: number;
}

export interface ImageSummary extends ImageDimensions {
  filename: string;
  size: number;
  sha256: string;
  mimeType: string;
  extension: ImageExtension;
}

export interface RuntimeImageUpload {
  base64: string;
  hash: string;
  mimeType: string;
  extension: ImageExtension;
}

export interface RuntimeImage {
  dataPath: string;
  syncPlacedTokens?: boolean;
  upload?: RuntimeImageUpload;
}

export interface AssembledImage {
  image: RuntimeImage;
  summary: ImageSummary;
}

export interface ImageAdapterContext {
  target: PageTarget;
  uploadAvailable: boolean;
  cwd: string;
  allowRoots: string[];
}

export interface AdaptedImage {
  image: RuntimeImage;
  summary: ImageSummary | null;
}

export const IMAGE_DECODE_FUNCTION = `async function (dataUrl) {
  const response = await fetch(dataUrl);
  const blob = await response.blob();
  const bitmap = await createImageBitmap(blob);
  try { return { width: bitmap.width, height: bitmap.height }; }
  finally { bitmap.close(); }
}`;

export function imageFormat(bytes: Buffer): ImageFormat {
  if (
    bytes.length >= 24
    && bytes.subarray(0, 8).equals(Buffer.from([137, 80, 78, 71, 13, 10, 26, 10]))
    && bytes.toString("ascii", 12, 16) === "IHDR"
  ) {
    return { extension: "png", mimeType: "image/png" };
  }
  if (bytes.length >= 4 && bytes[0] === 255 && bytes[1] === 216 && bytes[2] === 255) {
    return { extension: "jpg", mimeType: "image/jpeg" };
  }
  if (
    bytes.length >= 20
    && bytes.toString("ascii", 0, 4) === "RIFF"
    && bytes.toString("ascii", 8, 12) === "WEBP"
    && bytes.readUInt32LE(4) + 8 === bytes.length
  ) {
    return { extension: "webp", mimeType: "image/webp" };
  }
  throw new CliError("INPUT_INVALID", "The source is not a PNG, JPEG or WebP image", {
    reason: "IMAGE_FORMAT_INVALID",
  });
}

export function validateDataImagePath(value: unknown): string {
  const invalid = (): never => {
    throw new CliError(
      "INPUT_INVALID",
      "image.dataPath must be a PNG/JPEG/WebP Data-relative path or bare HTTPS URL"
    );
  };
  if (typeof value !== "string") invalid();
  const text = value as string;
  if (!text || text.length > 4096) invalid();
  if (/^https?:\/\//i.test(text)) {
    let url: URL;
    try {
      url = new URL(text);
    } catch {
      return invalid();
    }
    if (
      url.protocol !== "https:"
      || url.username
      || url.password
      || url.search
      || url.hash
      || /[\\\x00-\x1f\x7f]/.test(text)
      || !/\.(png|jpe?g|webp)$/i.test(url.pathname)
    ) {
      invalid();
    }
    return text;
  }
  if (
    /[\\\x00-\x1f\x7f:?#%]/.test(text)
    || text.startsWith("/")
    || text.split("/").some(part => !part || part === "." || part === "..")
    || !/\.(png|jpe?g|webp)$/i.test(text)
  ) {
    invalid();
  }
  return text;
}

export function sceneSourceFormat(sourcePath: unknown): SceneSourceFormat {
  const extension = path.extname(String(sourcePath ?? "")).toLowerCase();
  if (extension === ".json") return "foundry-json";
  if ([".dd2vtt", ".uvtt", ".df2vtt"].includes(extension)) return "uvtt";
  if ([".png", ".jpg", ".jpeg", ".webp"].includes(extension)) return "image";
  throw new CliError(
    "INPUT_INVALID",
    "sourcePath must be .json, .dd2vtt, .uvtt, .df2vtt, .png, .jpg, .jpeg or .webp",
    { reason: "SCENE_FORMAT_UNSUPPORTED" }
  );
}

export function buildImageDataUrl(bytes: Buffer, mimeType: string): string {
  return `data:${mimeType};base64,${bytes.toString("base64")}`;
}

export function validateImageDimensions(value: unknown): ImageDimensions {
  if (!value || typeof value !== "object" || Array.isArray(value)) {
    throw new CliError("IMAGE_DECODE_FAILED", "The image could not be decoded in the page");
  }
  const record = value as Record<string, unknown>;
  const width = record.width;
  const height = record.height;
  if (
    typeof width !== "number"
    || typeof height !== "number"
    || !Number.isInteger(width)
    || !Number.isInteger(height)
    || width <= 0
    || height <= 0
  ) {
    throw new CliError("IMAGE_DECODE_FAILED", "The image could not be decoded in the page");
  }
  if (width > MAX_IMAGE_DIMENSION || height > MAX_IMAGE_DIMENSION) {
    throw new CliError("INPUT_INVALID", "The image dimensions exceed the supported limit", {
      reason: "IMAGE_DIMENSIONS_INVALID",
      width,
      height,
      limit: MAX_IMAGE_DIMENSION,
    });
  }
  return { width, height };
}

export async function decodeImageInPage(
  target: PageTarget,
  dataUrl: string,
  timeoutMs = 10000
): Promise<ImageDimensions> {
  const client = new FoundryRuntimeClient(target);
  try {
    await client.connect(timeoutMs);
    let raw: unknown;
    try {
      raw = await client.callRuntime(IMAGE_DECODE_FUNCTION, [{ value: dataUrl }], timeoutMs);
    } catch (error) {
      if (error instanceof CliError && error.code.includes("TIMEOUT")) {
        throw new CliError("TARGET_TIMEOUT", "The page did not decode the image in time", {
          action: "decodeImage",
        });
      }
      if (error instanceof CliError && error.code.startsWith("ERR_CDP_")) {
        throw new CliError("TARGET_CHANGED", "The page changed while decoding the image", {
          action: "decodeImage",
          cause: error.code,
        });
      }
      throw new CliError("IMAGE_DECODE_FAILED", "The image could not be decoded in the page", {
        cause: error instanceof CliError ? error.code : null,
      });
    }
    return validateImageDimensions(raw);
  } finally {
    client.close();
  }
}

export async function readLocalImage(
  sourcePath: string,
  options: { cwd: string; allowRoots?: string[]; signal?: AbortSignal }
): Promise<LocalImageSource> {
  const file = await readSourceFile(sourcePath, {
    cwd: options.cwd,
    ...(options.allowRoots !== undefined ? { allowRoots: options.allowRoots } : {}),
    ...(options.signal !== undefined ? { signal: options.signal } : {}),
    maxBytes: MAX_IMAGE_UPLOAD_BYTES,
  });
  const format = imageFormat(file.bytes);
  return {
    filename: file.filename,
    size: file.size,
    sha256: file.sha256,
    extension: format.extension,
    mimeType: format.mimeType,
    bytes: file.bytes,
  };
}

export function imageSummary(
  source: LocalImageSource,
  dimensions: ImageDimensions
): ImageSummary {
  return {
    filename: source.filename,
    size: source.size,
    sha256: source.sha256,
    mimeType: source.mimeType,
    extension: source.extension,
    width: dimensions.width,
    height: dimensions.height,
  };
}

export function assembleRuntimeImage(
  source: LocalImageSource,
  dimensions: ImageDimensions,
  syncPlacedTokens?: boolean
): AssembledImage {
  const dataPath = `arcanedesk/assets/${source.sha256}.${source.extension}`;
  const image: RuntimeImage = {
    dataPath,
    ...(syncPlacedTokens !== undefined ? { syncPlacedTokens } : {}),
    upload: {
      base64: source.bytes.toString("base64"),
      hash: source.sha256,
      mimeType: source.mimeType,
      extension: source.extension,
    },
  };
  return { image, summary: imageSummary(source, dimensions) };
}

export function hasImageSourcePath(value: unknown): boolean {
  return (
    !!value
    && typeof value === "object"
    && !Array.isArray(value)
    && Object.prototype.hasOwnProperty.call(value, "sourcePath")
  );
}

export function imageTargetKind(
  uuid: string | undefined
): "Actor" | "Item" | "JournalEntryPage" | null {
  if (typeof uuid !== "string" || !uuid) return null;
  const parts = uuid.split(".");
  if (parts[0] === "Actor" && parts.length === 2) return "Actor";
  if (parts[0] === "JournalEntry" && parts.length === 4 && parts[2] === "JournalEntryPage") {
    return "JournalEntryPage";
  }
  if (
    (parts[0] === "Item" && parts.length === 2)
    || (parts.length === 4 && parts[2] === "Item")
  ) {
    return "Item";
  }
  return null;
}

export async function assertImageUploadChannel(client: MtPageClient): Promise<void> {
  const info = await client.worldInfo();
  const capabilities = info.capabilities;
  if (
    !capabilities
    || typeof capabilities !== "object"
    || (capabilities as Record<string, unknown>).imageUploadEntryAvailable !== true
  ) {
    throw new CliError(
      "CAPABILITY_UNAVAILABLE",
      "The image upload channel is not available on this play page; use dataPath instead"
    );
  }
}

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
  if (
    record.syncPlacedTokens !== undefined
    && typeof record.syncPlacedTokens !== "boolean"
  ) {
    throw new CliError("INPUT_INVALID", "image.syncPlacedTokens must be boolean");
  }
  return record;
}

export async function adaptImageObject(
  value: unknown,
  ctx: ImageAdapterContext
): Promise<AdaptedImage> {
  const record = validateImageObject(value);
  const syncPlacedTokens =
    typeof record.syncPlacedTokens === "boolean" ? record.syncPlacedTokens : undefined;

  if (record.sourcePath !== undefined) {
    if (typeof record.sourcePath !== "string" || !record.sourcePath.trim()) {
      throw new CliError("INPUT_INVALID", "image.sourcePath must be a non-empty string");
    }
    if (!ctx.uploadAvailable) {
      throw new CliError(
        "CAPABILITY_UNAVAILABLE",
        "The image upload channel is not available on this play page; use dataPath instead"
      );
    }
    const source = await readLocalImage(record.sourcePath, {
      cwd: ctx.cwd,
      allowRoots: ctx.allowRoots,
    });
    const dimensions = await decodeImageInPage(
      ctx.target,
      buildImageDataUrl(source.bytes, source.mimeType)
    );
    return assembleRuntimeImage(source, dimensions, syncPlacedTokens);
  }

  if (record.dataPath !== undefined) {
    const dataPath = validateDataImagePath(record.dataPath);
    return {
      image: {
        dataPath,
        ...(syncPlacedTokens !== undefined ? { syncPlacedTokens } : {}),
      },
      summary: null,
    };
  }

  throw new CliError("INPUT_INVALID", "image requires sourcePath or dataPath");
}