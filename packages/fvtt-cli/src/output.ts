import { createHash, randomBytes } from "node:crypto";
import { link, lstat, open, stat, unlink } from "node:fs/promises";
import { basename, dirname, join } from "node:path";
import { CliError } from "./errors.js";

export const MAX_STDOUT_BYTES = 32 * 1024;

export interface Artifact {
  path: string;
  bytes: number;
  sha256: string;
}

export function sha256Hex(text: string): string {
  return createHash("sha256").update(text, "utf8").digest("hex");
}

function encodeCanonical(value: unknown): string | undefined {
  if (value === null) return "null";
  switch (typeof value) {
    case "undefined":
      return undefined;
    case "string":
      return JSON.stringify(value);
    case "number":
      return JSON.stringify(value);
    case "boolean":
      return value ? "true" : "false";
    case "bigint":
      return JSON.stringify(value.toString());
    case "object": {
      if (Array.isArray(value)) {
        return `[${value.map(item => encodeCanonical(item) ?? "null").join(",")}]`;
      }
      const record = value as Record<string, unknown>;
      const fields: string[] = [];
      for (const key of Object.keys(record).sort()) {
        const encoded = encodeCanonical(record[key]);
        if (encoded === undefined) continue;
        fields.push(`${JSON.stringify(key)}:${encoded}`);
      }
      return `{${fields.join(",")}}`;
    }
    default:
      return undefined;
  }
}

export function canonicalJson(value: unknown): string {
  return encodeCanonical(value) ?? "null";
}

const URL_PATTERN = /https?:\/\/[^\s]+/g;
const POSIX_PATH_PATTERN =
  /(^|[\s"'(=:,\[])\/(?:home|Users|tmp|var|opt|private)\/[^\s"'`<>)\],;]*/g;
const WINDOWS_PATH_PATTERN =
  /(^|[\s"'(=:,\[])[A-Za-z]:\\[^\s"'`<>)\],;]*/g;
const UNC_PATH_PATTERN = /(^|[\s"'(=:,\[])\\\\[^\s"'`<>)\],;]*/g;

export function redactLocalPaths(text: string): string {
  const urls: string[] = [];
  const protectedText = String(text).replace(URL_PATTERN, match => {
    urls.push(match);
    return `\u0000URL${urls.length - 1}\u0000`;
  });

  const redacted = protectedText
    .replace(WINDOWS_PATH_PATTERN, (_match, prefix: string) => `${prefix}[path]`)
    .replace(UNC_PATH_PATTERN, (_match, prefix: string) => `${prefix}[path]`)
    .replace(POSIX_PATH_PATTERN, (_match, prefix: string) => `${prefix}[path]`);

  return redacted.replace(/\u0000URL(\d+)\u0000/g, (_match, index: string) => urls[Number(index)] ?? "");
}

export function emitSuccess(value: {
  data: unknown;
  meta?: Record<string, unknown>;
}): void {
  const envelope = {
    ok: true,
    data: value.data,
    ...(value.meta !== undefined ? { meta: value.meta } : {}),
  };
  const text = `${JSON.stringify(envelope, null, 2)}\n`;
  const bytes = Buffer.byteLength(text, "utf8");
  if (bytes > MAX_STDOUT_BYTES) {
    throw new CliError(
      "OUTPUT_TOO_LARGE",
      `Output is ${bytes} bytes; the maximum stdout envelope is ${MAX_STDOUT_BYTES} bytes`,
      { bytes, limit: MAX_STDOUT_BYTES }
    );
  }
  process.stdout.write(text);
}

async function assertArtifactDirectory(directory: string): Promise<void> {
  try {
    const info = await stat(directory);
    if (!info.isDirectory()) {
      throw new CliError("INPUT_INVALID", `Artifact directory is not a directory: ${directory}`);
    }
  } catch (error) {
    if (error instanceof CliError) throw error;
    if ((error as NodeJS.ErrnoException).code === "ENOENT") {
      throw new CliError("INPUT_INVALID", `Artifact directory does not exist: ${directory}`);
    }
    throw error;
  }
}

async function assertArtifactTargetMissing(filePath: string): Promise<void> {
  try {
    await lstat(filePath);
  } catch (error) {
    if ((error as NodeJS.ErrnoException).code === "ENOENT") return;
    throw error;
  }
  throw new CliError("OUTPUT_FILE_EXISTS", `Artifact already exists: ${filePath}`, { path: filePath });
}

function artifactTempPath(filePath: string): string {
  const directory = dirname(filePath);
  const name = basename(filePath);
  return join(
    directory,
    `.${name}.${process.pid}.${randomBytes(8).toString("hex")}.tmp`
  );
}

export async function writeArtifact(filePath: string, value: unknown): Promise<Artifact> {
  const directory = dirname(filePath);
  await assertArtifactDirectory(directory);
  await assertArtifactTargetMissing(filePath);

  const content = `${JSON.stringify(value, null, 2)}\n`;
  const bytes = Buffer.byteLength(content, "utf8");
  const sha256 = sha256Hex(content);
  const tempPath = artifactTempPath(filePath);
  let handle: Awaited<ReturnType<typeof open>> | undefined;

  try {
    handle = await open(tempPath, "wx", 0o600);
    await handle.writeFile(content, "utf8");
    await handle.sync();
    await handle.close();
    handle = undefined;

    try {
      await link(tempPath, filePath);
    } catch (error) {
      if ((error as NodeJS.ErrnoException).code === "EEXIST") {
        throw new CliError("OUTPUT_FILE_EXISTS", `Artifact already exists: ${filePath}`, {
          path: filePath,
        });
      }
      throw error;
    }

    await unlink(tempPath);
    return { path: filePath, bytes, sha256 };
  } catch (error) {
    if (handle) {
      await handle.close().catch(() => {});
    }
    await unlink(tempPath).catch(() => {});
    throw error;
  }
}