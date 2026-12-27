import { createHash, randomUUID } from "node:crypto";
import type { Dirent } from "node:fs";
import { mkdir, readdir, readFile, rename, rm, stat, writeFile } from "node:fs/promises";
import path from "node:path";
import { inflateRawSync } from "node:zlib";
import type { Command } from "commander";
import { CliError } from "../errors.js";
import { requireYes } from "../mt-play/shared.js";
import { emitSuccess } from "../output.js";
import { COMMAND_SCHEMA_HELP } from "./schema-help.js";

const ID_PATTERN = /^[A-Za-z0-9][A-Za-z0-9._-]{0,127}$/;
const SHA256_PATTERN = /^[a-f0-9]{64}$/;
const BUILTIN_ARCANE_PREFIX = "arcane-";
const MAX_ZIP_ENTRIES = 50_000;
const MAX_ZIP_TOTAL_BYTES = 512 * 1024 * 1024;
const MAX_MANIFEST_BYTES = 2 * 1024 * 1024;
const MAX_DOWNLOAD_BYTES = 512 * 1024 * 1024;
const REQUEST_TIMEOUT_MS = 30_000;

export interface CompatibilityRange {
  minimum?: string;
  verified?: string;
  maximum?: string;
}

export interface RelationshipEntry {
  id: string;
  type?: string;
  manifest?: string;
  compatibility?: CompatibilityRange;
}

export interface ModuleRelationships {
  systems?: RelationshipEntry[];
  requires?: RelationshipEntry[];
  conflicts?: RelationshipEntry[];
  recommends?: RelationshipEntry[];
  optional?: RelationshipEntry[];
}

export interface InstalledSystemInfo {
  id: string;
  title: string;
  version: string | null;
  dirName: string;
  compatibility: CompatibilityRange | null;
  manifestPath: string;
}

export interface SystemCompatibilityResult {
  compatible: boolean;
  checkedSystems: Array<{
    id: string;
    installedVersion: string | null;
    required: CompatibilityRange | null;
    ok: boolean;
    reason?: string;
  }>;
  issues: string[];
  missingDependencies: string[];
}

export type ModuleIssue =
  | "nested_directory"
  | "missing_manifest"
  | "invalid_manifest"
  | "dir_name_mismatch";

export interface InstalledModuleInfo {
  id: string | null;
  title: string | null;
  version: string | null;
  dirName: string;
  dirMatchesId: boolean;
  isBuiltinArcane: boolean;
  status: "ok" | "warning" | "issue";
  issue?: ModuleIssue;
  expectedDir?: string;
  nestedSubDir?: string;
  detectedManifestPath?: string;
  detectedId?: string;
  manifestPath?: string;
  description?: string;
  compatibility: CompatibilityRange | null;
  relationships: ModuleRelationships | null;
  compatibilityCheck?: SystemCompatibilityResult;
  error?: string;
}

export interface ResolvedFoundryPaths {
  inputPath: string;
  rootPath: string | null;
  dataPath: string;
  modulesDir: string;
  systemsDir: string;
  optionsPath: string | null;
}

export interface ModsListResult {
  dataPath: string;
  modulesDir: string;
  systemsDir: string;
  systems: InstalledSystemInfo[];
  modules: InstalledModuleInfo[];
  summary: {
    totalSystems: number;
    totalModules: number;
    healthyModules: number;
    builtinArcaneModules: number;
    nestedDirectories: number;
    missingManifests: number;
    issuesCount: number;
  };
}

export interface RepairedModuleEntry {
  id: string;
  title: string;
  version: string | null;
  previousDir: string;
  previousManifestPath: string;
  installedDir: string;
  manifestPath: string;
  compatibilityCheck: SystemCompatibilityResult;
}

export interface RepairNestedResult {
  action: "repair-nested";
  dataPath: string;
  repaired: RepairedModuleEntry[];
  skipped: Array<{ dirName: string; reason: string }>;
  systems: InstalledSystemInfo[];
  nextSteps: string[];
}

export interface InstalledArchiveResult {
  action: "install-zip" | "install-manifest" | "install-mirror";
  dataPath: string;
  source: string;
  downloadUrl?: string;
  overwritten: boolean;
  unwrappedDirectory: string | null;
  module: {
    id: string;
    title: string;
    version: string | null;
    isBuiltinArcane: boolean;
    installedDir: string;
    manifestPath: string;
    compatibility: CompatibilityRange | null;
    relationships: ModuleRelationships | null;
    compatibilityCheck: SystemCompatibilityResult;
  };
  systems: InstalledSystemInfo[];
  nextSteps: string[];
}

export interface MirrorStatusResult {
  action: "install-mirror";
  dataPath: string;
  moduleId: string;
  status: "preparing" | "candidates" | "incompatible" | "blocked" | "not_found";
  message: string;
  details?: Record<string, unknown>;
  nextSteps: string[];
}

interface RawManifest {
  id?: unknown;
  name?: unknown;
  title?: unknown;
  version?: unknown;
  description?: unknown;
  download?: unknown;
  manifest?: unknown;
  compatibility?: unknown;
  minimumCoreVersion?: unknown;
  compatibleCoreVersion?: unknown;
  relationships?: unknown;
}

function isRecord(value: unknown): value is Record<string, unknown> {
  return typeof value === "object" && value !== null && !Array.isArray(value);
}

function nonEmptyString(value: unknown): string | undefined {
  if (typeof value === "string") {
    const trimmed = value.trim();
    return trimmed.length > 0 ? trimmed : undefined;
  }
  if (typeof value === "number" && Number.isFinite(value)) {
    return String(value);
  }
  return undefined;
}

async function pathExists(target: string): Promise<boolean> {
  try {
    await stat(target);
    return true;
  } catch {
    return false;
  }
}

async function isDirectory(target: string): Promise<boolean> {
  try {
    return (await stat(target)).isDirectory();
  } catch {
    return false;
  }
}

async function isFile(target: string): Promise<boolean> {
  try {
    return (await stat(target)).isFile();
  } catch {
    return false;
  }
}

function parseCompatibility(raw: unknown, fallbackMin?: unknown, fallbackMax?: unknown): CompatibilityRange | null {
  const result: CompatibilityRange = {};
  if (isRecord(raw)) {
    const min = nonEmptyString(raw.minimum);
    const verified = nonEmptyString(raw.verified);
    const max = nonEmptyString(raw.maximum);
    if (min !== undefined) result.minimum = min;
    if (verified !== undefined) result.verified = verified;
    if (max !== undefined) result.maximum = max;
  }
  if (result.minimum === undefined) {
    const min = nonEmptyString(fallbackMin);
    if (min !== undefined) result.minimum = min;
  }
  if (result.verified === undefined) {
    const verified = nonEmptyString(fallbackMax);
    if (verified !== undefined) result.verified = verified;
  }
  return Object.keys(result).length > 0 ? result : null;
}

function parseRelationshipList(raw: unknown): RelationshipEntry[] | undefined {
  if (!Array.isArray(raw)) return undefined;
  const entries: RelationshipEntry[] = [];
  for (const item of raw) {
    if (!isRecord(item)) continue;
    const id = nonEmptyString(item.id);
    if (!id) continue;
    const entry: RelationshipEntry = { id };
    const type = nonEmptyString(item.type);
    if (type !== undefined) entry.type = type;
    const manifest = nonEmptyString(item.manifest);
    if (manifest !== undefined) entry.manifest = manifest;
    const compatibility = parseCompatibility(item.compatibility);
    if (compatibility !== null) entry.compatibility = compatibility;
    entries.push(entry);
  }
  return entries.length > 0 ? entries : undefined;
}

function parseRelationships(raw: unknown): ModuleRelationships | null {
  if (!isRecord(raw)) return null;
  const out: ModuleRelationships = {};
  const systems = parseRelationshipList(raw.systems);
  const requires = parseRelationshipList(raw.requires);
  const conflicts = parseRelationshipList(raw.conflicts);
  const recommends = parseRelationshipList(raw.recommends);
  const optional = parseRelationshipList(raw.optional);
  if (systems !== undefined) out.systems = systems;
  if (requires !== undefined) out.requires = requires;
  if (conflicts !== undefined) out.conflicts = conflicts;
  if (recommends !== undefined) out.recommends = recommends;
  if (optional !== undefined) out.optional = optional;
  return Object.keys(out).length > 0 ? out : null;
}

function parseVersionParts(version: string): number[] | null {
  const cleaned = version.trim().replace(/^v/i, "").split(/[-+]/)[0] ?? "";
  if (!cleaned || !/^\d+(\.\d+)*$/.test(cleaned)) return null;
  return cleaned.split(".").map(part => Number.parseInt(part, 10));
}

export function compareVersions(left: string, right: string): number | null {
  const a = parseVersionParts(left);
  const b = parseVersionParts(right);
  if (!a || !b) return null;
  const len = Math.max(a.length, b.length);
  for (let i = 0; i < len; i += 1) {
    const av = a[i] ?? 0;
    const bv = b[i] ?? 0;
    if (av !== bv) return av < bv ? -1 : 1;
  }
  return 0;
}

function satisfiesRange(installed: string, range: CompatibilityRange): { ok: boolean; reason?: string } {
  if (range.minimum !== undefined) {
    const cmp = compareVersions(installed, range.minimum);
    if (cmp !== null && cmp < 0) {
      return { ok: false, reason: `installed version ${installed} is below minimum ${range.minimum}` };
    }
  }
  if (range.maximum !== undefined) {
    const cmp = compareVersions(installed, range.maximum);
    if (cmp !== null && cmp > 0) {
      return { ok: false, reason: `installed version ${installed} exceeds maximum ${range.maximum}` };
    }
  }
  return { ok: true };
}

export function checkSystemCompatibility(
  relationships: ModuleRelationships | null,
  systems: InstalledSystemInfo[],
  installedModuleIds?: ReadonlySet<string>
): SystemCompatibilityResult {
  const systemById = new Map(systems.map(sys => [sys.id, sys]));
  const checkedSystems: SystemCompatibilityResult["checkedSystems"] = [];
  const issues: string[] = [];
  const missingDependencies: string[] = [];

  if (relationships?.systems) {
    for (const reqSys of relationships.systems) {
      const installed = systemById.get(reqSys.id);
      if (!installed) {
        const reason = `required system "${reqSys.id}" is not installed`;
        checkedSystems.push({
          id: reqSys.id,
          installedVersion: null,
          required: reqSys.compatibility ?? null,
          ok: false,
          reason,
        });
        issues.push(reason);
        continue;
      }
      if (installed.version && reqSys.compatibility) {
        const check = satisfiesRange(installed.version, reqSys.compatibility);
        checkedSystems.push({
          id: reqSys.id,
          installedVersion: installed.version,
          required: reqSys.compatibility,
          ok: check.ok,
          ...(check.reason !== undefined ? { reason: check.reason } : {}),
        });
        if (!check.ok && check.reason) {
          issues.push(`system "${reqSys.id}": ${check.reason}`);
        }
      } else {
        checkedSystems.push({
          id: reqSys.id,
          installedVersion: installed.version,
          required: reqSys.compatibility ?? null,
          ok: true,
        });
      }
    }
  }

  if (relationships?.requires && installedModuleIds) {
    for (const req of relationships.requires) {
      if (req.type === "system") {
        if (!systemById.has(req.id)) {
          missingDependencies.push(req.id);
        }
      } else if (!installedModuleIds.has(req.id)) {
        missingDependencies.push(req.id);
      }
    }
  }

  return {
    compatible: issues.length === 0,
    checkedSystems,
    issues,
    missingDependencies,
  };
}

/**
 * Resolve a Foundry Data directory from either:
 * - A Foundry root containing `Config/options.json` (with `dataPath`)
 * - A Foundry root containing a `Data/` subdirectory
 * - A direct Foundry `Data/` directory containing `modules/`, `systems/`, or `worlds/`
 */
export async function resolveFoundryDataPath(inputPath: string): Promise<ResolvedFoundryPaths> {
  if (!inputPath || !inputPath.trim()) {
    throw new CliError("INPUT_INVALID", "--data-path must be a non-empty directory path");
  }
  const resolved = path.resolve(inputPath);
  if (!(await isDirectory(resolved))) {
    throw new CliError("INPUT_INVALID", `Foundry path does not exist or is not a directory: ${resolved}`, {
      path: resolved,
    });
  }

  // 1. Check Config/options.json for configured dataPath
  const optionsPath = path.join(resolved, "Config", "options.json");
  if (await isFile(optionsPath)) {
    try {
      const raw = JSON.parse(await readFile(optionsPath, "utf8")) as Record<string, unknown>;
      const configured = nonEmptyString(raw.dataPath);
      if (configured) {
        const candidate = path.isAbsolute(configured)
          ? path.resolve(configured)
          : path.resolve(resolved, configured);
        if (await isDirectory(candidate)) {
          return {
            inputPath: resolved,
            rootPath: resolved,
            dataPath: candidate,
            modulesDir: path.join(candidate, "modules"),
            systemsDir: path.join(candidate, "systems"),
            optionsPath,
          };
        }
      }
    } catch {
      // Fall through to standard directory probing
    }
  }

  // 2. Check for a Data/ subdirectory under a Foundry root
  const nestedData = path.join(resolved, "Data");
  if (await isDirectory(nestedData)) {
    return {
      inputPath: resolved,
      rootPath: resolved,
      dataPath: nestedData,
      modulesDir: path.join(nestedData, "modules"),
      systemsDir: path.join(nestedData, "systems"),
      optionsPath: (await isFile(optionsPath)) ? optionsPath : null,
    };
  }

  // 3. Direct Data/ directory
  const hasModules = await isDirectory(path.join(resolved, "modules"));
  const hasSystems = await isDirectory(path.join(resolved, "systems"));
  const hasWorlds = await isDirectory(path.join(resolved, "worlds"));
  if (hasModules || hasSystems || hasWorlds || path.basename(resolved).toLowerCase() === "data") {
    return {
      inputPath: resolved,
      rootPath: null,
      dataPath: resolved,
      modulesDir: path.join(resolved, "modules"),
      systemsDir: path.join(resolved, "systems"),
      optionsPath: null,
    };
  }

  throw new CliError(
    "INPUT_INVALID",
    `Could not locate a Foundry Data directory under ${resolved} (expected Config/options.json, Data/, or modules/systems subdirectories)`,
    { path: resolved }
  );
}

async function readManifestJson(filePath: string): Promise<RawManifest> {
  const raw = await readFile(filePath, "utf8");
  const parsed: unknown = JSON.parse(raw.replace(/^\uFEFF/, ""));
  if (!isRecord(parsed)) {
    throw new Error("manifest JSON must be an object");
  }
  return parsed as RawManifest;
}

function extractManifestId(manifest: RawManifest): string | null {
  return nonEmptyString(manifest.id) ?? nonEmptyString(manifest.name) ?? null;
}

async function readSubdirectories(parentDir: string): Promise<Dirent[]> {
  if (!(await isDirectory(parentDir))) return [];
  const entries = await readdir(parentDir, { withFileTypes: true });
  return entries
    .filter(entry => entry.isDirectory() && !entry.name.startsWith("."))
    .sort((a, b) => a.name.localeCompare(b.name));
}

export async function scanInstalledSystems(systemsDir: string): Promise<InstalledSystemInfo[]> {
  const dirs = await readSubdirectories(systemsDir);
  const systems: InstalledSystemInfo[] = [];

  for (const dir of dirs) {
    const manifestPath = path.join(systemsDir, dir.name, "system.json");
    if (!(await isFile(manifestPath))) continue;
    try {
      const manifest = await readManifestJson(manifestPath);
      const id = extractManifestId(manifest) ?? dir.name;
      const title = nonEmptyString(manifest.title) ?? id;
      const version = nonEmptyString(manifest.version) ?? null;
      const compatibility = parseCompatibility(
        manifest.compatibility,
        manifest.minimumCoreVersion,
        manifest.compatibleCoreVersion
      );
      systems.push({
        id,
        title,
        version,
        dirName: dir.name,
        compatibility,
        manifestPath,
      });
    } catch {
      // Skip unreadable/corrupt system manifests while still reporting valid ones
    }
  }

  return systems;
}

async function findNestedModuleManifest(
  wrapperDir: string
): Promise<{ subDir: string; manifestPath: string } | null> {
  const subDirs = await readSubdirectories(wrapperDir);
  for (const sub of subDirs) {
    if (sub.name === "__MACOSX") continue;
    const candidate = path.join(wrapperDir, sub.name, "module.json");
    if (await isFile(candidate)) {
      return { subDir: sub.name, manifestPath: candidate };
    }
  }
  return null;
}

export async function listFoundryMods(inputPath: string): Promise<ModsListResult> {
  const resolved = await resolveFoundryDataPath(inputPath);
  const systems = await scanInstalledSystems(resolved.systemsDir);
  const moduleDirs = await readSubdirectories(resolved.modulesDir);

  const modules: InstalledModuleInfo[] = [];
  const healthyModuleIds = new Set<string>();

  for (const dir of moduleDirs) {
    const dirPath = path.join(resolved.modulesDir, dir.name);
    const directManifestPath = path.join(dirPath, "module.json");

    if (await isFile(directManifestPath)) {
      try {
        const manifest = await readManifestJson(directManifestPath);
        const id = extractManifestId(manifest);
        if (!id) {
          modules.push({
            id: null,
            title: nonEmptyString(manifest.title) ?? null,
            version: nonEmptyString(manifest.version) ?? null,
            dirName: dir.name,
            dirMatchesId: false,
            isBuiltinArcane: false,
            status: "issue",
            issue: "invalid_manifest",
            manifestPath: directManifestPath,
            compatibility: null,
            relationships: null,
            error: "module.json is missing a valid id field",
          });
          continue;
        }
        const title = nonEmptyString(manifest.title) ?? id;
        const version = nonEmptyString(manifest.version) ?? null;
        const dirMatchesId = dir.name === id;
        const isBuiltinArcane = id.startsWith(BUILTIN_ARCANE_PREFIX);
        const compatibility = parseCompatibility(
          manifest.compatibility,
          manifest.minimumCoreVersion,
          manifest.compatibleCoreVersion
        );
        const relationships = parseRelationships(manifest.relationships);
        const description = nonEmptyString(manifest.description);

        healthyModuleIds.add(id);
        modules.push({
          id,
          title,
          version,
          dirName: dir.name,
          dirMatchesId,
          isBuiltinArcane,
          status: dirMatchesId ? "ok" : "warning",
          ...(dirMatchesId ? {} : { issue: "dir_name_mismatch" as const, expectedDir: id }),
          manifestPath: directManifestPath,
          ...(description !== undefined ? { description } : {}),
          compatibility,
          relationships,
        });
      } catch (error) {
        modules.push({
          id: null,
          title: null,
          version: null,
          dirName: dir.name,
          dirMatchesId: false,
          isBuiltinArcane: false,
          status: "issue",
          issue: "invalid_manifest",
          manifestPath: directManifestPath,
          compatibility: null,
          relationships: null,
          error: error instanceof Error ? error.message : String(error),
        });
      }
      continue;
    }

    // Check 1 level deep for nested extracted wrapper directory
    const nested = await findNestedModuleManifest(dirPath);
    if (nested) {
      try {
        const manifest = await readManifestJson(nested.manifestPath);
        const detectedId = extractManifestId(manifest);
        const title = nonEmptyString(manifest.title) ?? detectedId;
        const version = nonEmptyString(manifest.version) ?? null;
        const compatibility = parseCompatibility(
          manifest.compatibility,
          manifest.minimumCoreVersion,
          manifest.compatibleCoreVersion
        );
        const relationships = parseRelationships(manifest.relationships);
        const description = nonEmptyString(manifest.description);

        modules.push({
          id: detectedId,
          title,
          version,
          dirName: dir.name,
          dirMatchesId: false,
          isBuiltinArcane: detectedId !== null && detectedId.startsWith(BUILTIN_ARCANE_PREFIX),
          status: "issue",
          issue: "nested_directory",
          nestedSubDir: nested.subDir,
          detectedManifestPath: nested.manifestPath,
          ...(detectedId !== null ? { detectedId, expectedDir: detectedId } : {}),
          ...(description !== undefined ? { description } : {}),
          compatibility,
          relationships,
        });
      } catch (error) {
        modules.push({
          id: null,
          title: null,
          version: null,
          dirName: dir.name,
          dirMatchesId: false,
          isBuiltinArcane: false,
          status: "issue",
          issue: "invalid_manifest",
          detectedManifestPath: nested.manifestPath,
          compatibility: null,
          relationships: null,
          error: error instanceof Error ? error.message : String(error),
        });
      }
      continue;
    }

    modules.push({
      id: null,
      title: null,
      version: null,
      dirName: dir.name,
      dirMatchesId: false,
      isBuiltinArcane: false,
      status: "issue",
      issue: "missing_manifest",
      compatibility: null,
      relationships: null,
    });
  }

  // Attach system & dependency compatibility checks
  for (const mod of modules) {
    if (mod.relationships !== null) {
      mod.compatibilityCheck = checkSystemCompatibility(mod.relationships, systems, healthyModuleIds);
    }
  }

  const healthyModules = modules.filter(m => m.status === "ok").length;
  const builtinArcaneModules = modules.filter(m => m.isBuiltinArcane).length;
  const nestedDirectories = modules.filter(m => m.issue === "nested_directory").length;
  const missingManifests = modules.filter(m => m.issue === "missing_manifest").length;
  const issuesCount = modules.filter(m => m.status === "issue").length;

  return {
    dataPath: resolved.dataPath,
    modulesDir: resolved.modulesDir,
    systemsDir: resolved.systemsDir,
    systems,
    modules,
    summary: {
      totalSystems: systems.length,
      totalModules: modules.length,
      healthyModules,
      builtinArcaneModules,
      nestedDirectories,
      missingManifests,
      issuesCount,
    },
  };
}

function assertSafeModuleId(id: string): void {
  if (!ID_PATTERN.test(id)) {
    throw new CliError("INPUT_INVALID", `Module id is unsafe or invalid: ${id}`, { id });
  }
}

export function safeArchivePath(original: string): string {
  const entry = String(original);
  if (
    !entry ||
    entry.includes("\0") ||
    entry.includes("\\") ||
    entry.startsWith("/") ||
    entry.startsWith("//") ||
    /^[A-Za-z]:/.test(entry)
  ) {
    throw new CliError("INVALID_MODULE_ARCHIVE", `Archive contains an unsafe path: ${original}`, {
      entry: original,
    });
  }
  const normalized = path.posix.normalize(entry.replace(/^\.\//, "")).replace(/\/$/, "");
  const parts = normalized.split("/").filter(Boolean);
  if (!normalized || normalized === "." || parts.includes("..") || parts.some(p => p.includes(":"))) {
    throw new CliError("INVALID_MODULE_ARCHIVE", `Archive contains an unsafe path: ${original}`, {
      entry: original,
    });
  }
  return normalized;
}

const EOCD_SIGNATURE = 0x06054b50;
const CD_SIGNATURE = 0x02014b50;
const LFH_SIGNATURE = 0x04034b50;

function findEocdOffset(buffer: Buffer): number {
  const minOffset = Math.max(0, buffer.length - 22 - 65535);
  for (let offset = buffer.length - 22; offset >= minOffset; offset -= 1) {
    if (buffer.readUInt32LE(offset) === EOCD_SIGNATURE) {
      const commentLength = buffer.readUInt16LE(offset + 20);
      if (offset + 22 + commentLength === buffer.length) {
        return offset;
      }
    }
  }
  throw new CliError("INVALID_MODULE_ARCHIVE", "ZIP archive is missing End of Central Directory record");
}

/**
 * Pure-Node safe ZIP extraction (STORE & DEFLATE) with zip-slip, symlink,
 * encryption, and decompression-bomb guards. Zero external dependencies.
 */
export async function extractZipSafe(zipPath: string, destinationDir: string): Promise<string[]> {
  const archive = await readFile(zipPath);
  if (archive.length < 22) {
    throw new CliError("INVALID_MODULE_ARCHIVE", "ZIP archive is truncated or invalid", { zipPath });
  }

  const eocdOffset = findEocdOffset(archive);
  const totalEntries = archive.readUInt16LE(eocdOffset + 10);
  const centralDirSize = archive.readUInt32LE(eocdOffset + 12);
  const centralDirOffset = archive.readUInt32LE(eocdOffset + 16);

  if (totalEntries > MAX_ZIP_ENTRIES) {
    throw new CliError("INVALID_MODULE_ARCHIVE", `ZIP archive exceeds maximum entry count (${MAX_ZIP_ENTRIES})`);
  }
  if (centralDirOffset + centralDirSize > eocdOffset) {
    throw new CliError("INVALID_MODULE_ARCHIVE", "ZIP central directory bounds are invalid");
  }

  await mkdir(destinationDir, { recursive: true });
  const extractedPaths: string[] = [];
  const seen = new Set<string>();
  let totalUncompressed = 0;
  let offset = centralDirOffset;

  for (let index = 0; index < totalEntries; index += 1) {
    if (offset + 46 > centralDirOffset + centralDirSize) {
      throw new CliError("INVALID_MODULE_ARCHIVE", "ZIP central directory entry is truncated");
    }
    const sig = archive.readUInt32LE(offset);
    if (sig !== CD_SIGNATURE) {
      throw new CliError("INVALID_MODULE_ARCHIVE", "Invalid ZIP central directory header signature");
    }

    const generalPurposeFlag = archive.readUInt16LE(offset + 8);
    const compressionMethod = archive.readUInt16LE(offset + 10);
    const compressedSize = archive.readUInt32LE(offset + 20);
    const uncompressedSize = archive.readUInt32LE(offset + 24);
    const fileNameLength = archive.readUInt16LE(offset + 28);
    const extraFieldLength = archive.readUInt16LE(offset + 30);
    const commentLength = archive.readUInt16LE(offset + 32);
    const externalFileAttributes = archive.readUInt32LE(offset + 38);
    const localHeaderOffset = archive.readUInt32LE(offset + 42);

    const rawName = archive
      .subarray(offset + 46, offset + 46 + fileNameLength)
      .toString("utf8");
    offset += 46 + fileNameLength + extraFieldLength + commentLength;

    if ((generalPurposeFlag & 1) !== 0) {
      throw new CliError("INVALID_MODULE_ARCHIVE", `Encrypted ZIP entries are not supported: ${rawName}`);
    }

    const mode = (externalFileAttributes >>> 16) & 0xffff;
    if ((mode & 0o170000) === 0o120000) {
      throw new CliError("INVALID_MODULE_ARCHIVE", `ZIP symbolic links are not supported: ${rawName}`);
    }

    const isDir = rawName.endsWith("/") || (mode & 0o170000) === 0o040000;
    const safeName = safeArchivePath(rawName);
    if (seen.has(safeName)) {
      throw new CliError("INVALID_MODULE_ARCHIVE", `Duplicate ZIP entry: ${safeName}`);
    }
    seen.add(safeName);

    totalUncompressed += uncompressedSize;
    if (totalUncompressed > MAX_ZIP_TOTAL_BYTES) {
      throw new CliError("INVALID_MODULE_ARCHIVE", "ZIP archive exceeds maximum uncompressed size limit");
    }

    const outputPath = path.join(destinationDir, ...safeName.split("/"));
    if (isDir) {
      await mkdir(outputPath, { recursive: true });
      extractedPaths.push(safeName);
      continue;
    }

    if (localHeaderOffset + 30 > archive.length) {
      throw new CliError("INVALID_MODULE_ARCHIVE", `ZIP local header out of bounds: ${safeName}`);
    }
    if (archive.readUInt32LE(localHeaderOffset) !== LFH_SIGNATURE) {
      throw new CliError("INVALID_MODULE_ARCHIVE", `Invalid ZIP local header signature: ${safeName}`);
    }
    const localNameLen = archive.readUInt16LE(localHeaderOffset + 26);
    const localExtraLen = archive.readUInt16LE(localHeaderOffset + 28);
    const dataStart = localHeaderOffset + 30 + localNameLen + localExtraLen;
    const dataEnd = dataStart + compressedSize;
    if (dataEnd > archive.length) {
      throw new CliError("INVALID_MODULE_ARCHIVE", `ZIP entry payload is truncated: ${safeName}`);
    }

    const compressedData = archive.subarray(dataStart, dataEnd);
    let content: Buffer;
    if (compressionMethod === 0) {
      content = compressedData;
    } else if (compressionMethod === 8) {
      content = inflateRawSync(compressedData, {
        maxOutputLength: Math.max(uncompressedSize, MAX_ZIP_TOTAL_BYTES - (totalUncompressed - uncompressedSize)),
      });
    } else {
      throw new CliError(
        "INVALID_MODULE_ARCHIVE",
        `Unsupported ZIP compression method ${compressionMethod} for entry ${safeName}`
      );
    }

    if (content.length !== uncompressedSize) {
      throw new CliError(
        "INVALID_MODULE_ARCHIVE",
        `ZIP entry size mismatch for ${safeName}: expected ${uncompressedSize}, got ${content.length}`
      );
    }

    await mkdir(path.dirname(outputPath), { recursive: true });
    await writeFile(outputPath, content);
    extractedPaths.push(safeName);
  }

  return extractedPaths;
}

async function replaceDirectoryAtomically(sourceDir: string, targetDir: string): Promise<boolean> {
  const parentDir = path.dirname(targetDir);
  const baseName = path.basename(targetDir);
  const token = randomUUID();
  const backupDir = path.join(parentDir, `.${baseName}.arcane-backup-${token}`);
  const hadExisting = await pathExists(targetDir);

  try {
    if (hadExisting) {
      await rename(targetDir, backupDir);
    }
    await rename(sourceDir, targetDir);
  } catch (error) {
    if (hadExisting && !(await pathExists(targetDir)) && (await pathExists(backupDir))) {
      await rename(backupDir, targetDir).catch(() => {});
    }
    throw error;
  }

  if (hadExisting) {
    await rm(backupDir, { recursive: true, force: true }).catch(() => {});
  }
  return hadExisting;
}

export async function repairNestedModules(
  inputPath: string,
  targetDirName?: string
): Promise<RepairNestedResult> {
  const listing = await listFoundryMods(inputPath);
  const nestedEntries = listing.modules.filter(m => m.issue === "nested_directory");

  let toRepair: InstalledModuleInfo[];
  if (targetDirName !== undefined && targetDirName.trim().length > 0) {
    const exact = nestedEntries.find(m => m.dirName === targetDirName);
    if (!exact) {
      throw new CliError(
        "INPUT_INVALID",
        `No nested module directory named "${targetDirName}" was found in ${listing.modulesDir}`,
        { dirName: targetDirName, modulesDir: listing.modulesDir }
      );
    }
    toRepair = [exact];
  } else {
    toRepair = nestedEntries;
  }

  const repaired: RepairedModuleEntry[] = [];
  const skipped: Array<{ dirName: string; reason: string }> = [];

  for (const entry of toRepair) {
    if (!entry.detectedId || !entry.nestedSubDir || !entry.detectedManifestPath) {
      skipped.push({ dirName: entry.dirName, reason: "nested module.json is missing a valid id" });
      continue;
    }

    assertSafeModuleId(entry.detectedId);
    const wrapperDir = path.join(listing.modulesDir, entry.dirName);
    const innerDir = path.join(wrapperDir, entry.nestedSubDir);
    const targetDir = path.join(listing.modulesDir, entry.detectedId);

    const sameAsWrapper = path.resolve(wrapperDir) === path.resolve(targetDir);
    if (!sameAsWrapper && (await pathExists(targetDir))) {
      throw new CliError(
        "MODULE_TARGET_EXISTS",
        `Cannot promote nested module "${entry.dirName}/${entry.nestedSubDir}" because target directory "${entry.detectedId}" already exists`,
        { dirName: entry.dirName, targetId: entry.detectedId, targetDir }
      );
    }

    const stagingDir = path.join(listing.modulesDir, `.arcane-repair-${randomUUID()}`);
    try {
      await rename(innerDir, stagingDir);
      await rm(wrapperDir, { recursive: true, force: true });
      await rename(stagingDir, targetDir);
    } catch (error) {
      // Best-effort rollback if staging still exists and target wasn't created
      if ((await pathExists(stagingDir)) && !(await pathExists(targetDir))) {
        await mkdir(wrapperDir, { recursive: true }).catch(() => {});
        await rename(stagingDir, innerDir).catch(() => {});
      }
      throw new CliError(
        "MODULE_REPAIR_FAILED",
        `Failed to repair nested module "${entry.dirName}": ${error instanceof Error ? error.message : String(error)}`,
        { dirName: entry.dirName, targetId: entry.detectedId }
      );
    }

    const finalManifestPath = path.join(targetDir, "module.json");
    if (!(await isFile(finalManifestPath))) {
      throw new CliError(
        "MODULE_REPAIR_FAILED",
        `Promoted directory "${entry.detectedId}" does not contain module.json after repair`
      );
    }

    const compatibilityCheck = checkSystemCompatibility(entry.relationships, listing.systems);
    repaired.push({
      id: entry.detectedId,
      title: entry.title ?? entry.detectedId,
      version: entry.version,
      previousDir: wrapperDir,
      previousManifestPath: entry.detectedManifestPath,
      installedDir: targetDir,
      manifestPath: finalManifestPath,
      compatibilityCheck,
    });
  }

  return {
    action: "repair-nested",
    dataPath: listing.dataPath,
    repaired,
    skipped,
    systems: listing.systems,
    nextSteps: [
      "Restart Foundry VTT (or return to Setup) so the newly positioned module manifests are indexed.",
      "Enable the repaired modules in your world's Manage Modules settings.",
    ],
  };
}

async function locateExtractedModuleRoot(
  stagingDir: string
): Promise<{ moduleRoot: string; unwrappedDirectory: string | null }> {
  if (await isFile(path.join(stagingDir, "module.json"))) {
    return { moduleRoot: stagingDir, unwrappedDirectory: null };
  }

  const entries = (await readdir(stagingDir, { withFileTypes: true })).filter(
    e => e.name !== "__MACOSX" && !e.name.startsWith(".")
  );
  const dirs = entries.filter(e => e.isDirectory());
  if (dirs.length === 1 && entries.length === 1) {
    const singleDir = dirs[0]!;
    const candidateRoot = path.join(stagingDir, singleDir.name);
    if (await isFile(path.join(candidateRoot, "module.json"))) {
      return { moduleRoot: candidateRoot, unwrappedDirectory: singleDir.name };
    }
  }

  throw new CliError(
    "INVALID_MODULE_ARCHIVE",
    "Archive does not contain module.json at root or inside a single top-level wrapper directory"
  );
}

export async function installModuleFromZip(
  inputPath: string,
  zipPath: string,
  options: {
    action?: "install-zip" | "install-manifest" | "install-mirror";
    sourceLabel?: string;
    downloadUrl?: string;
    expectedId?: string;
  } = {}
): Promise<InstalledArchiveResult> {
  const resolved = await resolveFoundryDataPath(inputPath);
  const resolvedZip = path.resolve(zipPath);
  if (!(await isFile(resolvedZip))) {
    throw new CliError("INPUT_INVALID", `Module archive does not exist: ${resolvedZip}`, {
      zipPath: resolvedZip,
    });
  }

  await mkdir(resolved.modulesDir, { recursive: true });
  const systems = await scanInstalledSystems(resolved.systemsDir);
  const stagingDir = path.join(resolved.modulesDir, `.arcane-stage-${randomUUID()}`);

  try {
    await extractZipSafe(resolvedZip, stagingDir);
    const { moduleRoot, unwrappedDirectory } = await locateExtractedModuleRoot(stagingDir);
    const manifest = await readManifestJson(path.join(moduleRoot, "module.json"));
    const id = extractManifestId(manifest);
    if (!id) {
      throw new CliError("INVALID_MODULE_ARCHIVE", "Extracted module.json is missing a valid id");
    }
    assertSafeModuleId(id);

    if (options.expectedId && id !== options.expectedId) {
      throw new CliError(
        "INVALID_MODULE_ARCHIVE",
        `Extracted module id "${id}" does not match expected id "${options.expectedId}"`,
        { expectedId: options.expectedId, actualId: id }
      );
    }

    const title = nonEmptyString(manifest.title) ?? id;
    const version = nonEmptyString(manifest.version) ?? null;
    const compatibility = parseCompatibility(
      manifest.compatibility,
      manifest.minimumCoreVersion,
      manifest.compatibleCoreVersion
    );
    const relationships = parseRelationships(manifest.relationships);
    const compatibilityCheck = checkSystemCompatibility(relationships, systems);

    if (!compatibilityCheck.compatible) {
      throw new CliError(
        "INCOMPATIBLE_MODULE",
        `Module "${id}" is not compatible with installed systems: ${compatibilityCheck.issues.join("; ")}`,
        { id, version, compatibilityCheck }
      );
    }

    const targetDir = path.join(resolved.modulesDir, id);
    const overwritten = await replaceDirectoryAtomically(moduleRoot, targetDir);

    return {
      action: options.action ?? "install-zip",
      dataPath: resolved.dataPath,
      source: options.sourceLabel ?? resolvedZip,
      ...(options.downloadUrl !== undefined ? { downloadUrl: options.downloadUrl } : {}),
      overwritten,
      unwrappedDirectory,
      module: {
        id,
        title,
        version,
        isBuiltinArcane: id.startsWith(BUILTIN_ARCANE_PREFIX),
        installedDir: targetDir,
        manifestPath: path.join(targetDir, "module.json"),
        compatibility,
        relationships,
        compatibilityCheck,
      },
      systems,
      nextSteps: [
        "Restart Foundry VTT (or return to Setup) to load the newly installed module.",
        `Enable "${title}" (${id}) in your world's Manage Modules settings.`,
      ],
    };
  } finally {
    await rm(stagingDir, { recursive: true, force: true }).catch(() => {});
  }
}

function isLoopbackHost(hostname: string): boolean {
  return (
    hostname === "localhost" ||
    hostname === "127.0.0.1" ||
    hostname === "[::1]" ||
    hostname === "::1"
  );
}

function validateRemoteUrl(rawUrl: string, label: string): string {
  let parsed: URL;
  try {
    parsed = new URL(rawUrl.trim());
  } catch {
    throw new CliError("INPUT_INVALID", `${label} must be a valid URL`, { url: rawUrl });
  }
  const allowedProtocol =
    parsed.protocol === "https:" ||
    (parsed.protocol === "http:" && isLoopbackHost(parsed.hostname));
  if (!allowedProtocol) {
    throw new CliError(
      "INPUT_INVALID",
      `${label} must use HTTPS (HTTP is only allowed for loopback hosts)`,
      { url: rawUrl }
    );
  }
  if (parsed.username || parsed.password) {
    throw new CliError("INPUT_INVALID", `${label} must not contain embedded credentials`);
  }
  return parsed.href;
}

async function fetchBufferWithLimit(
  url: string,
  maxBytes: number,
  label: string,
  fetchImpl: typeof fetch
): Promise<Buffer> {
  const response = await fetchImpl(url, {
    method: "GET",
    redirect: "follow",
    signal: AbortSignal.timeout(REQUEST_TIMEOUT_MS),
  });
  if (!response.ok) {
    throw new CliError("REMOTE_FETCH_FAILED", `${label} request failed with HTTP ${response.status}`, {
      url,
      status: response.status,
    });
  }
  const declaredLen = Number(response.headers.get("content-length"));
  if (Number.isFinite(declaredLen) && declaredLen > maxBytes) {
    throw new CliError("REMOTE_FETCH_FAILED", `${label} exceeds size limit (${maxBytes} bytes)`, {
      url,
      bytes: declaredLen,
      limit: maxBytes,
    });
  }
  const arrayBuffer = await response.arrayBuffer();
  if (arrayBuffer.byteLength > maxBytes) {
    throw new CliError("REMOTE_FETCH_FAILED", `${label} exceeds size limit (${maxBytes} bytes)`, {
      url,
      bytes: arrayBuffer.byteLength,
      limit: maxBytes,
    });
  }
  return Buffer.from(arrayBuffer);
}

export async function installModuleFromManifestUrl(
  inputPath: string,
  manifestUrl: string,
  fetchImpl: typeof fetch = fetch
): Promise<InstalledArchiveResult> {
  const validManifestUrl = validateRemoteUrl(manifestUrl, "manifest URL");
  const resolved = await resolveFoundryDataPath(inputPath);
  const systems = await scanInstalledSystems(resolved.systemsDir);

  const manifestBuf = await fetchBufferWithLimit(
    validManifestUrl,
    MAX_MANIFEST_BYTES,
    "module manifest",
    fetchImpl
  );
  let manifest: RawManifest;
  try {
    const parsed: unknown = JSON.parse(manifestBuf.toString("utf8").replace(/^\uFEFF/, ""));
    if (!isRecord(parsed)) throw new Error("manifest JSON must be an object");
    manifest = parsed as RawManifest;
  } catch (error) {
    throw new CliError(
      "INVALID_MODULE_MANIFEST",
      `Failed to parse module manifest JSON from ${validManifestUrl}: ${error instanceof Error ? error.message : String(error)}`
    );
  }

  const id = extractManifestId(manifest);
  if (!id) {
    throw new CliError("INVALID_MODULE_MANIFEST", "Remote module.json is missing a valid id");
  }
  assertSafeModuleId(id);

  const downloadRaw = nonEmptyString(manifest.download);
  if (!downloadRaw) {
    throw new CliError("INVALID_MODULE_MANIFEST", `Module "${id}" manifest is missing a download URL`);
  }
  const downloadUrl = validateRemoteUrl(downloadRaw, "module download URL");

  const relationships = parseRelationships(manifest.relationships);
  const preCheck = checkSystemCompatibility(relationships, systems);
  if (!preCheck.compatible) {
    throw new CliError(
      "INCOMPATIBLE_MODULE",
      `Module "${id}" is not compatible with installed systems: ${preCheck.issues.join("; ")}`,
      { id, compatibilityCheck: preCheck }
    );
  }

  await mkdir(resolved.modulesDir, { recursive: true });
  const tempZip = path.join(resolved.modulesDir, `.arcane-download-${randomUUID()}.zip`);
  try {
    const zipBytes = await fetchBufferWithLimit(downloadUrl, MAX_DOWNLOAD_BYTES, "module archive", fetchImpl);
    await writeFile(tempZip, zipBytes);
    return await installModuleFromZip(inputPath, tempZip, {
      action: "install-manifest",
      sourceLabel: validManifestUrl,
      downloadUrl,
      expectedId: id,
    });
  } finally {
    await rm(tempZip, { force: true }).catch(() => {});
  }
}

export async function installModuleById(
  inputPath: string,
  moduleId: string,
  options: {
    mirrorUrl?: string;
    fetchImpl?: typeof fetch;
  } = {}
): Promise<InstalledArchiveResult | MirrorStatusResult> {
  assertSafeModuleId(moduleId);
  const fetchImpl = options.fetchImpl ?? fetch;
  const resolved = await resolveFoundryDataPath(inputPath);
  const configuredMirror =
    options.mirrorUrl?.trim() ||
    process.env.ARCANEDESK_MOD_MIRROR_URL?.trim() ||
    process.env.ARCANE_MOD_INDEX_URL?.trim() ||
    "";

  if (configuredMirror) {
    const validMirror = validateRemoteUrl(configuredMirror, "mod mirror URL");
    const indexBuf = await fetchBufferWithLimit(validMirror, MAX_MANIFEST_BYTES, "mod mirror", fetchImpl);
    let payload: unknown;
    try {
      payload = JSON.parse(indexBuf.toString("utf8").replace(/^\uFEFF/, ""));
    } catch {
      throw new CliError("REMOTE_FETCH_FAILED", `Mirror returned invalid JSON from ${validMirror}`);
    }

    if (isRecord(payload)) {
      // Support mirror index catalog shape: { packages: [{ id, zipUrl, manifestUrl, sha256, ... }] }
      if (Array.isArray(payload.packages)) {
        const entry = payload.packages.find(
          (item): item is Record<string, unknown> => isRecord(item) && item.id === moduleId
        );
        if (!entry) {
          return {
            action: "install-mirror",
            dataPath: resolved.dataPath,
            moduleId,
            status: "not_found",
            message: `Module "${moduleId}" was not found in the configured mirror catalog (${validMirror}).`,
            nextSteps: [
              `Provide a direct manifest URL with --manifest-url <url> or local archive with --zip <path>.`,
            ],
          };
        }

        const zipUrlRaw = nonEmptyString(entry.zipUrl) ?? nonEmptyString(entry.download_url);
        const manifestUrlRaw = nonEmptyString(entry.manifestUrl);
        const expectedSha256 = nonEmptyString(entry.sha256)?.toLowerCase();

        if (zipUrlRaw) {
          const zipUrl = validateRemoteUrl(zipUrlRaw, "mirror package zip URL");
          await mkdir(resolved.modulesDir, { recursive: true });
          const tempZip = path.join(resolved.modulesDir, `.arcane-mirror-${randomUUID()}.zip`);
          try {
            const zipBytes = await fetchBufferWithLimit(zipUrl, MAX_DOWNLOAD_BYTES, "mirror package archive", fetchImpl);
            if (expectedSha256 && SHA256_PATTERN.test(expectedSha256)) {
              const actualSha256 = createHash("sha256").update(zipBytes).digest("hex");
              if (actualSha256 !== expectedSha256) {
                throw new CliError(
                  "CHECKSUM_MISMATCH",
                  `Mirror archive SHA-256 mismatch for "${moduleId}": expected ${expectedSha256}, got ${actualSha256}`
                );
              }
            }
            await writeFile(tempZip, zipBytes);
            return await installModuleFromZip(inputPath, tempZip, {
              action: "install-mirror",
              sourceLabel: validMirror,
              downloadUrl: zipUrl,
              expectedId: moduleId,
            });
          } finally {
            await rm(tempZip, { force: true }).catch(() => {});
          }
        }

        if (manifestUrlRaw) {
          return await installModuleFromManifestUrl(inputPath, manifestUrlRaw, fetchImpl);
        }
      }

      // Support single-job mirror status shape (ready / preparing / candidates / incompatible / blocked)
      const status = nonEmptyString(payload.status);
      if (status === "ready") {
        const downloadRaw = nonEmptyString(payload.download_url);
        if (downloadRaw) {
          const downloadUrl = validateRemoteUrl(downloadRaw, "mirror download URL");
          const expectedSha256 = nonEmptyString(payload.sha256)?.toLowerCase();
          await mkdir(resolved.modulesDir, { recursive: true });
          const tempZip = path.join(resolved.modulesDir, `.arcane-mirror-${randomUUID()}.zip`);
          try {
            const zipBytes = await fetchBufferWithLimit(downloadUrl, MAX_DOWNLOAD_BYTES, "mirror archive", fetchImpl);
            if (expectedSha256 && SHA256_PATTERN.test(expectedSha256)) {
              const actualSha256 = createHash("sha256").update(zipBytes).digest("hex");
              if (actualSha256 !== expectedSha256) {
                throw new CliError(
                  "CHECKSUM_MISMATCH",
                  `Mirror archive SHA-256 mismatch for "${moduleId}": expected ${expectedSha256}, got ${actualSha256}`
                );
              }
            }
            await writeFile(tempZip, zipBytes);
            return await installModuleFromZip(inputPath, tempZip, {
              action: "install-mirror",
              sourceLabel: validMirror,
              downloadUrl,
              expectedId: moduleId,
            });
          } finally {
            await rm(tempZip, { force: true }).catch(() => {});
          }
        }
      }
      if (
        status === "preparing" ||
        status === "candidates" ||
        status === "incompatible" ||
        status === "blocked"
      ) {
        return {
          action: "install-mirror",
          dataPath: resolved.dataPath,
          moduleId,
          status,
          message:
            nonEmptyString(payload.user_message) ??
            `Mirror returned status "${status}" for module "${moduleId}".`,
          details: payload,
          nextSteps: [
            "Retry once ready, or install directly via --manifest-url <url> or --zip <path>.",
          ],
        };
      }
    }
  }

  // Fallback: query official Foundry VTT package metadata endpoint
  const officialPackageUrl = `https://foundryvtt.com/api/packages/${encodeURIComponent(moduleId)}`;
  try {
    const pkgBuf = await fetchBufferWithLimit(
      officialPackageUrl,
      MAX_MANIFEST_BYTES,
      "Foundry package catalog",
      fetchImpl
    );
    const parsed: unknown = JSON.parse(pkgBuf.toString("utf8").replace(/^\uFEFF/, ""));
    if (isRecord(parsed)) {
      const manifestUrl =
        nonEmptyString(parsed.manifest) ??
        (isRecord(parsed.latest) ? nonEmptyString(parsed.latest.manifest) : undefined);
      if (manifestUrl) {
        return await installModuleFromManifestUrl(inputPath, manifestUrl, fetchImpl);
      }
    }
  } catch {
    // Fall through to actionable offline/not-found status
  }

  return {
    action: "install-mirror",
    dataPath: resolved.dataPath,
    moduleId,
    status: "not_found",
    message:
      `Could not resolve module "${moduleId}" automatically (no mirror configured via ARCANEDESK_MOD_MIRROR_URL and official Foundry package catalog was unreachable or did not return a manifest URL).`,
    nextSteps: [
      "Set ARCANEDESK_MOD_MIRROR_URL to a Foundry module mirror index URL and retry.",
      "Or install directly with --manifest-url <https://.../module.json> or --zip <local-archive.zip>.",
    ],
  };
}

interface ModsListCommandOptions {
  dataPath: string;
  json?: boolean;
}

interface ModsInstallCommandOptions {
  dataPath: string;
  repairNested?: boolean | string;
  zip?: string;
  manifestUrl?: string;
  moduleId?: string;
  yes?: boolean;
  json?: boolean;
}

export function registerModsCommands(program: Command): void {
  const listCmd = program
    .command("mods-list")
    .description("Inspect Foundry Data/systems and Data/modules, detecting builtin Arcane modules and nested wrapper directories")
    .requiredOption("--data-path <path>", "Foundry root directory or direct Data/ directory")
    .option("--json", "Output JSON (default)")
    .action(async (opts: ModsListCommandOptions) => {
      const data = await listFoundryMods(opts.dataPath);
      emitSuccess({ data, meta: { action: "mods-list" } });
    });
  if (COMMAND_SCHEMA_HELP["mods-list"]) {
    listCmd.addHelpText("after", `\n${COMMAND_SCHEMA_HELP["mods-list"].join("\n")}\n`);
  }

  const installCmd = program
    .command("mods-install")
    .description("Repair nested Foundry module directories or install a module from a local zip, manifest URL, or module ID")
    .requiredOption("--data-path <path>", "Foundry root directory or direct Data/ directory")
    .option("--repair-nested [dirName]", "Promote nested module wrapper directory (or all nested directories) to Data/modules/<id>/")
    .option("--zip <path>", "Install a module from a local .zip archive")
    .option("--manifest-url <url>", "Fetch a remote module.json, validate compatibility, and install its zip archive")
    .option("--module-id <id>", "Resolve and install a module by ID via ARCANEDESK_MOD_MIRROR_URL or official Foundry catalog")
    .option("--yes", "Confirm filesystem writes")
    .option("--json", "Output JSON (default)")
    .action(async (opts: ModsInstallCommandOptions) => {
      requireYes(opts);

      const modes = [
        opts.repairNested !== undefined ? "repair-nested" : null,
        opts.zip !== undefined ? "zip" : null,
        opts.manifestUrl !== undefined ? "manifest-url" : null,
        opts.moduleId !== undefined ? "module-id" : null,
      ].filter((m): m is string => m !== null);

      if (modes.length === 0) {
        throw new CliError(
          "INPUT_INVALID",
          "mods-install requires one action: --repair-nested [dirName], --zip <path>, --manifest-url <url>, or --module-id <id>"
        );
      }
      if (modes.length > 1) {
        throw new CliError(
          "INPUT_INVALID",
          `Specify only one install mode at a time; received: ${modes.join(", ")}`,
          { modes }
        );
      }

      if (opts.repairNested !== undefined) {
        const dirName = typeof opts.repairNested === "string" ? opts.repairNested : undefined;
        const data = await repairNestedModules(opts.dataPath, dirName);
        emitSuccess({ data, meta: { action: "mods-install", mode: "repair-nested", write: true } });
        return;
      }

      if (opts.zip !== undefined) {
        const data = await installModuleFromZip(opts.dataPath, opts.zip);
        emitSuccess({ data, meta: { action: "mods-install", mode: "zip", write: true } });
        return;
      }

      if (opts.manifestUrl !== undefined) {
        const data = await installModuleFromManifestUrl(opts.dataPath, opts.manifestUrl);
        emitSuccess({ data, meta: { action: "mods-install", mode: "manifest-url", write: true } });
        return;
      }

      const data = await installModuleById(opts.dataPath, opts.moduleId!);
      emitSuccess({ data, meta: { action: "mods-install", mode: "module-id", write: true } });
    });
  if (COMMAND_SCHEMA_HELP["mods-install"]) {
    installCmd.addHelpText("after", `\n${COMMAND_SCHEMA_HELP["mods-install"].join("\n")}\n`);
  }
}
