import { lstat, readFile, readdir } from "node:fs/promises";
import { join } from "node:path";
import { CliError } from "../errors.js";
import { MAX_MANIFEST_BYTES, sha256Buffer } from "./bundle.js";
import { assertSafeTarPath, MAX_TAR_ENTRIES } from "./tar.js";

export const INSTALLED_MANIFEST_NAME = ".arcane-skill-manifest.json";

export interface InstalledManifestFile {
  path: string;
  sha256?: string;
}

export interface InstalledManifest {
  revision: number;
  files: InstalledManifestFile[];
}

export interface InstalledSkillsStatus {
  installedRevision: number;
  installedValid: boolean;
  installedReason?: string;
}

function invalid(message: string, details?: unknown): CliError {
  return new CliError("INPUT_INVALID", message, details);
}

function parseSha256(value: unknown, label: string): string {
  if (typeof value !== "string" || !/^[a-f0-9]{64}$/.test(value)) {
    throw invalid(`${label} must be a lowercase SHA-256 hex digest`);
  }
  return value;
}

export function parseInstalledManifest(text: string): InstalledManifest {
  if (Buffer.byteLength(text, "utf8") > MAX_MANIFEST_BYTES) {
    throw invalid(`${INSTALLED_MANIFEST_NAME} exceeds ${MAX_MANIFEST_BYTES} bytes`);
  }
  let parsed: unknown;
  try {
    parsed = JSON.parse(text);
  } catch {
    throw invalid(`${INSTALLED_MANIFEST_NAME} is not valid JSON`);
  }
  if (!parsed || typeof parsed !== "object" || Array.isArray(parsed)) {
    throw invalid(`${INSTALLED_MANIFEST_NAME} must be a JSON object`);
  }
  const record = parsed as Record<string, unknown>;
  if (record.schemaVersion !== 1) {
    throw invalid(`${INSTALLED_MANIFEST_NAME} schemaVersion must be 1`);
  }
  if (!Number.isSafeInteger(record.revision) || (record.revision as number) < 1) {
    throw invalid(`${INSTALLED_MANIFEST_NAME} revision must be a positive integer`);
  }
  if (!Array.isArray(record.files)) {
    throw invalid(`${INSTALLED_MANIFEST_NAME} files must be an array`);
  }
  if (record.files.length > MAX_TAR_ENTRIES) {
    throw invalid(`${INSTALLED_MANIFEST_NAME} lists more than ${MAX_TAR_ENTRIES} files`);
  }

  const files: InstalledManifestFile[] = [];
  const seen = new Set<string>();
  for (const entry of record.files) {
    if (!entry || typeof entry !== "object" || Array.isArray(entry)) {
      throw invalid(`${INSTALLED_MANIFEST_NAME} file entries must be objects`);
    }
    const entryRecord = entry as Record<string, unknown>;
    const path = entryRecord.path;
    if (typeof path !== "string") {
      throw invalid(`${INSTALLED_MANIFEST_NAME} file path must be a string`);
    }
    assertSafeTarPath(path);
    if (seen.has(path)) {
      throw invalid(`${INSTALLED_MANIFEST_NAME} contains a duplicate path: ${path}`);
    }
    seen.add(path);
    const sha256 =
      entryRecord.sha256 === undefined
        ? undefined
        : parseSha256(entryRecord.sha256, `${INSTALLED_MANIFEST_NAME} sha256 for ${path}`);
    files.push(sha256 === undefined ? { path } : { path, sha256 });
  }

  return { revision: record.revision as number, files };
}

export async function listRelativeFiles(root: string): Promise<string[]> {
  const files: string[] = [];
  const walk = async (directory: string, prefix: string): Promise<void> => {
    for (const entry of await readdir(directory, { withFileTypes: true })) {
      const relative = prefix.length > 0 ? `${prefix}/${entry.name}` : entry.name;
      const absolute = join(directory, entry.name);
      if (entry.isSymbolicLink()) {
        throw invalid("skill directory contains a symbolic link", { path: relative });
      }
      if (entry.isDirectory()) {
        await walk(absolute, relative);
      } else if (entry.isFile()) {
        files.push(relative);
      } else {
        throw invalid("skill directory contains a non-regular entry", { path: relative });
      }
    }
  };
  await walk(root, "");
  files.sort();
  return files;
}

async function inspectManagedDirectory(directory: string): Promise<InstalledSkillsStatus> {
  let info;
  try {
    info = await lstat(directory);
  } catch (error) {
    if ((error as NodeJS.ErrnoException).code === "ENOENT") {
      return { installedRevision: 0, installedValid: true };
    }
    throw error;
  }

  if (!info.isDirectory() || info.isSymbolicLink()) {
    throw invalid("Installed skills path is not a directory", { directory });
  }

  const entries = await readdir(directory);
  if (entries.length === 0) {
    return { installedRevision: 0, installedValid: true };
  }

  const manifestPath = join(directory, INSTALLED_MANIFEST_NAME);
  let manifestInfo;
  try {
    manifestInfo = await lstat(manifestPath);
  } catch (error) {
    if ((error as NodeJS.ErrnoException).code === "ENOENT") {
      throw invalid(`Installed skills directory has files but no ${INSTALLED_MANIFEST_NAME}`);
    }
    throw error;
  }
  if (!manifestInfo.isFile() || manifestInfo.isSymbolicLink()) {
    throw invalid(`${INSTALLED_MANIFEST_NAME} is not a regular file`);
  }
  if (manifestInfo.size > MAX_MANIFEST_BYTES) {
    throw invalid(`${INSTALLED_MANIFEST_NAME} exceeds ${MAX_MANIFEST_BYTES} bytes`);
  }

  const manifest = parseInstalledManifest(await readFile(manifestPath, "utf8"));
  if (manifest.files.length === 0) {
    throw invalid(`${INSTALLED_MANIFEST_NAME} lists no files`);
  }

  const present = await listRelativeFiles(directory);
  const presentSet = new Set(present);
  const expected = new Map<string, string>();
  for (const file of manifest.files) {
    if (file.sha256 === undefined) {
      throw invalid(`${INSTALLED_MANIFEST_NAME} has no sha256 for ${file.path}`, {
        path: file.path,
      });
    }
    expected.set(file.path, file.sha256);
  }

  for (const file of present) {
    if (file === INSTALLED_MANIFEST_NAME) continue;
    if (!expected.has(file)) {
      throw invalid(`Installed skills directory contains a file not listed in its manifest`, {
        path: file,
      });
    }
  }

  for (const [file, expectedSha256] of expected) {
    if (!presentSet.has(file)) {
      throw invalid(`Installed skills directory is missing a file listed in its manifest`, {
        path: file,
      });
    }
    const actualSha256 = sha256Buffer(await readFile(join(directory, ...file.split("/"))));
    if (actualSha256 !== expectedSha256) {
      throw invalid(`Installed skill file SHA-256 does not match its manifest`, {
        path: file,
        expected: expectedSha256,
        actual: actualSha256,
      });
    }
  }

  return { installedRevision: manifest.revision, installedValid: true };
}

export async function readInstalledSkills(directory: string): Promise<InstalledSkillsStatus> {
  try {
    return await inspectManagedDirectory(directory);
  } catch (error) {
    return {
      installedRevision: 0,
      installedValid: false,
      installedReason: error instanceof Error ? error.message : String(error),
    };
  }
}