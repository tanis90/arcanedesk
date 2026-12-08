import { createHash } from "node:crypto";
import { createReadStream } from "node:fs";
import { open, realpath, stat } from "node:fs/promises";
import path from "node:path";
import { CliError } from "../errors.js";

export interface PreparedLobbyFile {
  filename: string;
  size: number;
  mtimeMs: number;
  sha256: string;
  realPath: string;
}

export interface PrepareLobbyFileOptions {
  cwd: string;
  allowRoots?: string[];
  signal?: AbortSignal;
  streamFactory?: typeof createReadStream;
}

export interface ReadSourceFileOptions {
  cwd: string;
  allowRoots?: string[];
  signal?: AbortSignal;
  maxBytes?: number;
}

export interface PreparedSourceFile {
  filename: string;
  size: number;
  mtimeMs: number;
  sha256: string;
  bytes: Buffer;
}

interface ResolvedSourceFile {
  filename: string;
  size: number;
  mtimeMs: number;
  realPath: string;
}

function pathKey(value: string): string {
  const resolved = path.resolve(value);
  return process.platform === "win32" ? resolved.toLowerCase() : resolved;
}

export function isPathInsideOrEqual(root: string, target: string): boolean {
  const relative = path.relative(pathKey(root), pathKey(target));
  return relative === "" || (!relative.startsWith("..") && !path.isAbsolute(relative));
}

function fileError(error: unknown, fallbackCode: string, fallbackMessage: string): CliError {
  if (error instanceof CliError) return error;
  const code = (error as NodeJS.ErrnoException | undefined)?.code;
  if (code === "ENOENT") {
    return new CliError("FILE_NOT_FOUND", "The source file does not exist");
  }
  if (code === "EACCES" || code === "EPERM") {
    return new CliError("FILE_NOT_READABLE", "The source file is not readable");
  }
  return new CliError(fallbackCode, fallbackMessage);
}

async function resolveSourceFile(
  sourcePath: string,
  options: PrepareLobbyFileOptions
): Promise<ResolvedSourceFile> {
  if (typeof sourcePath !== "string" || sourcePath.trim() === "") {
    throw new CliError("INPUT_INVALID", "sourcePath must be a non-empty string");
  }
  if (options.signal?.aborted) {
    throw new CliError("ABORTED", "Cancelled before reading the source file");
  }

  const requested = sourcePath.trim();
  const candidate = path.isAbsolute(requested)
    ? path.resolve(requested)
    : path.resolve(options.cwd, requested);

  let realFile: string;
  try {
    realFile = await realpath(candidate);
  } catch (error) {
    throw fileError(error, "FILE_NOT_FOUND", "The source file could not be resolved");
  }

  const roots = [options.cwd, ...(options.allowRoots ?? [])].filter(
    root => typeof root === "string" && root.trim() !== ""
  );
  const realRoots: string[] = [];
  for (const root of roots) {
    try {
      realRoots.push(await realpath(root));
    } catch {
      // An unresolvable root fails closed: it never widens the fence to an unresolved path.
    }
  }
  if (realRoots.length === 0) {
    throw new CliError(
      "FILE_OUTSIDE_FENCE",
      "No allowed source directory could be resolved for this import"
    );
  }
  if (!realRoots.some(root => isPathInsideOrEqual(root, realFile))) {
    throw new CliError(
      "FILE_OUTSIDE_FENCE",
      "The source file is outside the current directory and the allowed roots",
      { filename: path.basename(realFile) }
    );
  }

  let before;
  try {
    before = await stat(realFile);
  } catch (error) {
    throw fileError(error, "FILE_NOT_FOUND", "The source file could not be inspected");
  }
  if (!before.isFile()) {
    throw new CliError("FILE_NOT_REGULAR", "The source file must be a regular file");
  }

  return {
    filename: path.basename(realFile),
    size: before.size,
    mtimeMs: before.mtimeMs,
    realPath: realFile,
  };
}

function hideRealPath<T extends { realPath: string }>(value: T): T {
  Object.defineProperty(value, "realPath", {
    enumerable: false,
    configurable: false,
    writable: false,
  });
  return value;
}

export async function prepareLobbySourceFile(
  sourcePath: string,
  options: PrepareLobbyFileOptions
): Promise<PreparedLobbyFile> {
  if (typeof sourcePath !== "string" || sourcePath.trim() === "") {
    throw new CliError("INPUT_INVALID", "sourcePath must be a non-empty string");
  }
  if (options.signal?.aborted) {
    throw new CliError("ABORTED", "Cancelled before reading the source file");
  }
  const requested = sourcePath.trim();
  if (path.extname(requested).toLowerCase() !== ".zip") {
    throw new CliError("INPUT_INVALID", "The import source must be a .zip file", {
      filename: path.basename(requested),
    });
  }

  const resolved = await resolveSourceFile(requested, options);
  if (!Number.isFinite(resolved.size) || resolved.size <= 0) {
    throw new CliError("FILE_EMPTY", "The source file is empty");
  }

  const digest = createHash("sha256");
  let bytes = 0;
  const streamFactory = options.streamFactory ?? createReadStream;
  try {
    for await (const chunk of streamFactory(resolved.realPath)) {
      if (options.signal?.aborted) {
        throw new CliError("ABORTED", "Cancelled while hashing the source file");
      }
      const buffer = Buffer.isBuffer(chunk) ? chunk : Buffer.from(chunk);
      bytes += buffer.length;
      digest.update(buffer);
    }
  } catch (error) {
    throw fileError(error, "FILE_READ_FAILED", "The source file could not be read");
  }

  let after;
  try {
    after = await stat(resolved.realPath);
  } catch (error) {
    throw fileError(error, "FILE_CHANGED", "The source file changed while it was being read");
  }
  if (
    !after.isFile()
    || after.size !== resolved.size
    || after.mtimeMs !== resolved.mtimeMs
    || bytes !== resolved.size
  ) {
    throw new CliError("FILE_CHANGED", "The source file changed while it was being read");
  }

  const prepared: PreparedLobbyFile = {
    filename: resolved.filename,
    size: resolved.size,
    mtimeMs: resolved.mtimeMs,
    sha256: digest.digest("hex"),
    realPath: resolved.realPath,
  };
  return hideRealPath(prepared);
}

export async function readSourceFile(
  sourcePath: string,
  options: ReadSourceFileOptions
): Promise<PreparedSourceFile> {
  if (
    typeof sourcePath !== "string"
    || sourcePath.trim() === ""
    || sourcePath.length > 4096
    || sourcePath.includes("\0")
  ) {
    throw new CliError("INPUT_INVALID", "sourcePath must be a non-empty file path");
  }
  if (options.signal?.aborted) {
    throw new CliError("ABORTED", "Cancelled before reading the source file");
  }

  const resolved = await resolveSourceFile(sourcePath, options);
  if (!Number.isFinite(resolved.size) || resolved.size <= 0) {
    throw new CliError("FILE_EMPTY", "The source file is empty");
  }
  if (
    options.maxBytes !== undefined
    && Number.isFinite(options.maxBytes)
    && resolved.size > options.maxBytes
  ) {
    throw new CliError("INPUT_INVALID", "The source file exceeds the size limit", {
      size: resolved.size,
      maxBytes: options.maxBytes,
    });
  }

  let handle;
  let bytes: Buffer;
  try {
    handle = await open(resolved.realPath, "r");
    const before = await handle.stat();
    if (!before.isFile()) {
      throw new CliError("FILE_NOT_REGULAR", "The source file must be a regular file");
    }
    if (
      before.size !== resolved.size
      || before.mtimeMs !== resolved.mtimeMs
      || before.size <= 0
    ) {
      throw new CliError("FILE_CHANGED", "The source file changed while it was being read");
    }
    bytes = Buffer.alloc(before.size + 1);
    let offset = 0;
    while (offset < bytes.length) {
      const result = await handle.read(bytes, offset, bytes.length - offset, offset);
      if (!result.bytesRead) break;
      offset += result.bytesRead;
    }
    const after = await handle.stat();
    let reread: string | null = null;
    try {
      reread = await realpath(path.resolve(options.cwd, sourcePath.trim()));
    } catch {
      // A vanished file is handled by the comparison below.
    }
    if (
      offset !== resolved.size
      || after.size !== resolved.size
      || after.mtimeMs !== resolved.mtimeMs
      || reread !== resolved.realPath
    ) {
      throw new CliError("FILE_CHANGED", "The source file changed while it was being read");
    }
    bytes = bytes.subarray(0, offset);
  } catch (error) {
    throw fileError(error, "FILE_READ_FAILED", "The source file could not be read");
  } finally {
    await handle?.close().catch(() => {});
  }

  const prepared: PreparedSourceFile = {
    filename: resolved.filename,
    size: resolved.size,
    mtimeMs: resolved.mtimeMs,
    sha256: createHash("sha256").update(bytes).digest("hex"),
    bytes,
  };
  return prepared;
}