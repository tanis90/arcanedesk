#!/usr/bin/env node
/**
 * Standalone zero-dependency Foundry VTT module & world archive manager.
 *
 * Uses 100% Node.js 20+ built-in modules only so it can run directly on local
 * Windows/macOS/Linux workstations, inside Docker hosts, or on remote servers
 * via `scp fvtt-mods.mjs user@host:/tmp/fvtt-mods.mjs` or `ssh user@host "node - list" < fvtt-mods.mjs`.
 */
import { execFileSync } from "node:child_process";
import { createHash, randomUUID } from "node:crypto";
import { realpathSync } from "node:fs";
import { cp, mkdir, readdir, readFile, readlink, rename, rm, stat, writeFile } from "node:fs/promises";
import os from "node:os";
import path from "node:path";
import { fileURLToPath } from "node:url";
import { inflateRawSync } from "node:zlib";

export const DEFAULT_MIRROR_INDEX_URL = "https://arcane-package.oss-cn-beijing.aliyuncs.com/index.json";

const ID_PATTERN = /^[A-Za-z0-9][A-Za-z0-9._-]{0,127}$/;
const SHA256_PATTERN = /^[a-f0-9]{64}$/;
const BUILTIN_ARCANE_PREFIX = "arcane-";
const MAX_ZIP_ENTRIES = 50_000;
const MAX_ZIP_TOTAL_BYTES = 512 * 1024 * 1024;
const MAX_MANIFEST_BYTES = 8 * 1024 * 1024;
const MAX_DOWNLOAD_BYTES = 512 * 1024 * 1024;
const REQUEST_TIMEOUT_MS = 30_000;

const EOCD_SIGNATURE = 0x06054b50;
const CD_SIGNATURE = 0x02014b50;
const LFH_SIGNATURE = 0x04034b50;

export class ScriptError extends Error {
  constructor(code, message, details) {
    super(message);
    this.name = "ScriptError";
    this.code = code;
    if (details !== undefined) {
      this.details = details;
    }
  }
}

function isRecord(value) {
  return typeof value === "object" && value !== null && !Array.isArray(value);
}

function nonEmptyString(value) {
  if (typeof value === "string") {
    const trimmed = value.trim();
    return trimmed.length > 0 ? trimmed : undefined;
  }
  if (typeof value === "number" && Number.isFinite(value)) {
    return String(value);
  }
  return undefined;
}

async function pathExists(target) {
  try {
    await stat(target);
    return true;
  } catch {
    return false;
  }
}

async function isDirectory(target) {
  try {
    return (await stat(target)).isDirectory();
  } catch {
    return false;
  }
}

async function isFile(target) {
  try {
    return (await stat(target)).isFile();
  } catch {
    return false;
  }
}

async function moveDirectory(sourceDir, targetDir) {
  try {
    await rename(sourceDir, targetDir);
  } catch (error) {
    if (error && typeof error === "object" && error.code === "EXDEV") {
      await cp(sourceDir, targetDir, { recursive: true });
      await rm(sourceDir, { recursive: true, force: true });
      return;
    }
    throw error;
  }
}

function formatBackupTimestamp() {
  return new Date().toISOString().replace(/[:.]/g, "-");
}

async function backupDirectoryTo(sourceDir, backupRootDir, labelName) {
  await mkdir(backupRootDir, { recursive: true });
  const safeLabel = String(labelName).replace(/[^A-Za-z0-9._-]/g, "_") || "item";
  const stamp = formatBackupTimestamp();
  let destination = path.join(backupRootDir, `${safeLabel}-${stamp}`);
  if (await pathExists(destination)) {
    destination = `${destination}-${randomUUID().slice(0, 8)}`;
  }
  await moveDirectory(sourceDir, destination);
  return destination;
}

async function installStagedDirectoryWithBackup(sourceDir, targetDir, backupRootDir, backupLabel) {
  const hadExisting = await pathExists(targetDir);
  let backupDir = null;
  if (hadExisting) {
    backupDir = await backupDirectoryTo(targetDir, backupRootDir, backupLabel);
  }
  try {
    await moveDirectory(sourceDir, targetDir);
  } catch (error) {
    if (hadExisting && backupDir && !(await pathExists(targetDir)) && (await pathExists(backupDir))) {
      await moveDirectory(backupDir, targetDir).catch(() => {});
    }
    throw error;
  }
  return { overwritten: hadExisting, backupDir };
}

function parseCompatibility(raw, fallbackMin, fallbackMax) {
  const result = {};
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

function parseRelationshipList(raw) {
  if (!Array.isArray(raw)) return undefined;
  const entries = [];
  for (const item of raw) {
    if (!isRecord(item)) continue;
    const id = nonEmptyString(item.id);
    if (!id) continue;
    const entry = { id };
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

function parseRelationships(raw) {
  if (!isRecord(raw)) return null;
  const out = {};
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

function parseVersionParts(version) {
  const cleaned = String(version).trim().replace(/^v/i, "").split(/[-+]/)[0] ?? "";
  if (!cleaned || !/^\d+(\.\d+)*$/.test(cleaned)) return null;
  return cleaned.split(".").map((part) => Number.parseInt(part, 10));
}

export function compareVersions(left, right) {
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

function satisfiesRange(installed, range) {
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

export function checkSystemCompatibility(relationships, systems, installedModuleIds) {
  const systemById = new Map(systems.map((sys) => [sys.id, sys]));
  const checkedSystems = [];
  const issues = [];
  const missingDependencies = [];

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

async function hasFoundryContentDirs(dirPath) {
  return (
    (await isDirectory(path.join(dirPath, "modules"))) ||
    (await isDirectory(path.join(dirPath, "systems"))) ||
    (await isDirectory(path.join(dirPath, "worlds")))
  );
}

function buildResolvedPaths({ inputPath, rootPath, dataPath, optionsPath }) {
  return {
    inputPath,
    rootPath,
    dataPath,
    modulesDir: path.join(dataPath, "modules"),
    systemsDir: path.join(dataPath, "systems"),
    worldsDir: path.join(dataPath, "worlds"),
    optionsPath,
  };
}

/**
 * Resolve a Foundry `Data` content directory from:
 * 1. `Config/options.json` (`dataPath` pointing either to a Foundry root with `Data/` or directly to a content dir)
 * 2. A Foundry user-data root containing a `Data/` subdirectory
 * 3. A direct `Data/` directory containing `modules/`, `systems/`, or `worlds/`
 */
export async function resolveFoundryDataPath(inputPath, options = {}) {
  if (typeof inputPath !== "string" || !inputPath.trim()) {
    throw new ScriptError("INPUT_INVALID", "--data-path must be a non-empty directory path");
  }
  const strictContentCheck = Boolean(options.strictContentCheck);
  const resolved = path.resolve(inputPath.trim());
  if (!(await isDirectory(resolved))) {
    throw new ScriptError("INPUT_INVALID", `Foundry path does not exist or is not a directory: ${resolved}`, {
      path: resolved,
    });
  }

  // 1. Check Config/options.json for configured dataPath
  const optionsPath = path.join(resolved, "Config", "options.json");
  if (await isFile(optionsPath)) {
    try {
      const raw = JSON.parse((await readFile(optionsPath, "utf8")).replace(/^\uFEFF/, ""));
      if (isRecord(raw)) {
        const configured = nonEmptyString(raw.dataPath);
        if (configured) {
          const candidate = path.isAbsolute(configured)
            ? path.resolve(configured)
            : path.resolve(resolved, configured);
          if (await isDirectory(candidate)) {
            const candidateNestedData = path.join(candidate, "Data");
            if (await isDirectory(candidateNestedData)) {
              return buildResolvedPaths({
                inputPath: resolved,
                rootPath: candidate,
                dataPath: candidateNestedData,
                optionsPath,
              });
            }
            if ((await hasFoundryContentDirs(candidate)) || (candidate !== resolved && !strictContentCheck)) {
              return buildResolvedPaths({
                inputPath: resolved,
                rootPath: resolved,
                dataPath: candidate,
                optionsPath,
              });
            }
          }
        }
      }
    } catch {
      // Fall through to directory probing when options.json is unreadable or has a stale path
    }
  }

  // 2. Check for a Data/ subdirectory under a Foundry user-data root
  const nestedData = path.join(resolved, "Data");
  if (await isDirectory(nestedData)) {
    return buildResolvedPaths({
      inputPath: resolved,
      rootPath: resolved,
      dataPath: nestedData,
      optionsPath: (await isFile(optionsPath)) ? optionsPath : null,
    });
  }

  // 3. Direct Data/ directory
  const hasContent = await hasFoundryContentDirs(resolved);
  if (hasContent || (!strictContentCheck && path.basename(resolved).toLowerCase() === "data")) {
    return buildResolvedPaths({
      inputPath: resolved,
      rootPath: null,
      dataPath: resolved,
      optionsPath: null,
    });
  }

  throw new ScriptError(
    "INPUT_INVALID",
    `Could not locate a Foundry Data directory under ${resolved} (expected Config/options.json, Data/, or modules/systems/worlds subdirectories)`,
    { path: resolved }
  );
}

function unquoteArg(raw) {
  const trimmed = String(raw).trim();
  if (
    trimmed.length >= 2 &&
    ((trimmed.startsWith('"') && trimmed.endsWith('"')) ||
      (trimmed.startsWith("'") && trimmed.endsWith("'")))
  ) {
    return trimmed.slice(1, -1).trim();
  }
  return trimmed;
}

function looksLikeFoundryProcessTokens(tokens) {
  return tokens.some((token) => /(?:^|[\\/])main\.js$/i.test(token) || /foundryvtt|foundry/i.test(token));
}

function extractDataPathsFromArgv(tokens) {
  if (!looksLikeFoundryProcessTokens(tokens)) return [];
  const found = [];
  for (let i = 0; i < tokens.length; i += 1) {
    const token = tokens[i];
    if (typeof token !== "string") continue;
    if (token.startsWith("--dataPath=")) {
      const value = unquoteArg(token.slice("--dataPath=".length));
      if (value) found.push(value);
    } else if (token === "--dataPath" && i + 1 < tokens.length) {
      const value = unquoteArg(tokens[i + 1]);
      if (value && !value.startsWith("-")) {
        found.push(value);
        i += 1;
      }
    }
  }
  return found;
}

function extractDataPathsFromCommandLine(line) {
  if (typeof line !== "string" || !/(?:main\.js|foundryvtt|foundry)/i.test(line)) {
    return [];
  }
  const found = [];
  const pattern = /--dataPath(?:=|\s+)(?:"([^"]+)"|'([^']+)'|(\S+))/g;
  let match;
  while ((match = pattern.exec(line)) !== null) {
    const value = (match[1] ?? match[2] ?? match[3] ?? "").trim();
    if (value) found.push(value);
  }
  return found;
}

/**
 * Probe the current host (read-only) for Foundry VTT Data directories across:
 * 1. Running Foundry processes (`/proc/<pid>/cmdline`, `ps`, or Windows CIM)
 * 2. Running Docker containers exposing port 30000 or matching arcane/foundry/fvtt/felddy
 * 3. Environment variable `FOUNDRY_VTT_DATA_PATH` and standard OS locations
 */
export async function discoverFoundryDataPaths(options = {}) {
  const platform = options.platform ?? os.platform();
  const env = options.env ?? process.env;
  const homedir = options.homedir ?? os.homedir();
  const execImpl = options.execFileSyncImpl ?? execFileSync;
  const procRoot = options.procRoot !== undefined ? options.procRoot : platform === "linux" ? "/proc" : null;

  const rawCandidates = [];

  // 1a. Linux /proc/<pid>/cmdline scan
  if (procRoot && (await isDirectory(procRoot))) {
    try {
      const entries = await readdir(procRoot, { withFileTypes: true });
      for (const entry of entries) {
        if (!entry.isDirectory() || !/^\d+$/.test(entry.name)) continue;
        try {
          const cmdBuf = await readFile(path.join(procRoot, entry.name, "cmdline"));
          if (cmdBuf.length === 0) continue;
          const tokens = cmdBuf
            .toString("utf8")
            .split("\0")
            .filter((part) => part.length > 0);
          const dataPaths = extractDataPathsFromArgv(tokens);
          for (const extracted of dataPaths) {
            let candidatePath = extracted;
            if (!path.isAbsolute(candidatePath)) {
              try {
                const procCwd = await readlink(path.join(procRoot, entry.name, "cwd"));
                candidatePath = path.resolve(procCwd, candidatePath);
              } catch {
                candidatePath = path.resolve(candidatePath);
              }
            }
            rawCandidates.push({ rawPath: candidatePath, source: "process:/proc", strict: false });
          }
        } catch {
          // Ignore permission errors or exited PIDs
        }
      }
    } catch {
      // Ignore unreadable /proc
    }
  }

  // 1b. macOS / Linux ps fallback
  if ((platform === "darwin" || platform === "linux") && options.probePs !== false) {
    try {
      const psOut = execImpl("ps", ["-eo", "args"], {
        encoding: "utf8",
        timeout: 2500,
        stdio: ["ignore", "pipe", "ignore"],
      });
      for (const line of String(psOut).split(/\r?\n/)) {
        for (const extracted of extractDataPathsFromCommandLine(line)) {
          rawCandidates.push({ rawPath: extracted, source: "process:ps", strict: false });
        }
      }
    } catch {
      // Ignore when ps is unavailable
    }
  }

  // 1c. Windows CIM process scan (best-effort, fast timeout)
  if (platform === "win32" && options.probeWindowsProcesses !== false) {
    try {
      const cimOut = execImpl(
        "powershell.exe",
        [
          "-NoProfile",
          "-NonInteractive",
          "-Command",
          "Get-CimInstance Win32_Process -Filter \"Name = 'node.exe' OR Name LIKE '%Foundry%'\" | Select-Object -ExpandProperty CommandLine",
        ],
        {
          encoding: "utf8",
          timeout: 3000,
          stdio: ["ignore", "pipe", "ignore"],
        }
      );
      for (const line of String(cimOut).split(/\r?\n/)) {
        for (const extracted of extractDataPathsFromCommandLine(line)) {
          rawCandidates.push({ rawPath: extracted, source: "process:cim", strict: false });
        }
      }
    } catch {
      // Skip gracefully if PowerShell/CIM is slow or unavailable
    }
  }

  // 2. Docker containers exposing 30000 or matching arcane|foundry|fvtt|felddy
  if (options.probeDocker !== false) {
    try {
      const dockerPs = execImpl("docker", ["ps", "--format", "{{.ID}}\t{{.Image}}\t{{.Names}}\t{{.Ports}}"], {
        encoding: "utf8",
        timeout: 3000,
        stdio: ["ignore", "pipe", "ignore"],
      });
      const matchedIds = [];
      for (const line of String(dockerPs).split(/\r?\n/)) {
        if (!line.trim()) continue;
        const [id, image = "", names = "", ports = ""] = line.split("\t");
        if (!id) continue;
        if (
          ports.includes("30000") ||
          /arcane|foundry|fvtt|felddy/i.test(image) ||
          /arcane|foundry|fvtt|felddy/i.test(names)
        ) {
          matchedIds.push(id.trim());
        }
      }
      if (matchedIds.length > 0) {
        const inspectOut = execImpl("docker", ["inspect", ...matchedIds], {
          encoding: "utf8",
          timeout: 3000,
          stdio: ["ignore", "pipe", "ignore"],
        });
        const inspected = JSON.parse(String(inspectOut));
        if (Array.isArray(inspected)) {
          for (const container of inspected) {
            if (!isRecord(container) || !Array.isArray(container.Mounts)) continue;
            const containerLabel = nonEmptyString(container.Name)?.replace(/^\//, "") ?? "container";
            for (const mount of container.Mounts) {
              if (!isRecord(mount)) continue;
              const dest = String(mount.Destination ?? "")
                .replace(/\\/g, "/")
                .replace(/\/+$/, "");
              const src = nonEmptyString(mount.Source);
              if (src && /(?:^|\/)data$/i.test(dest)) {
                rawCandidates.push({
                  rawPath: src,
                  source: `docker:${containerLabel}`,
                  strict: false,
                });
              }
            }
          }
        }
      }
    } catch {
      // Ignore if docker CLI is absent or daemon is not running
    }
  }

  // 3. Explicit environment variable & standard filesystem paths
  if (nonEmptyString(env.FOUNDRY_VTT_DATA_PATH)) {
    rawCandidates.push({
      rawPath: env.FOUNDRY_VTT_DATA_PATH.trim(),
      source: "env:FOUNDRY_VTT_DATA_PATH",
      strict: false,
    });
  }

  if (options.includeStandardPaths !== false) {
    if (platform === "win32") {
      const localAppData = nonEmptyString(env.LOCALAPPDATA) ?? path.join(homedir, "AppData", "Local");
      rawCandidates.push({
        rawPath: path.join(localAppData, "FoundryVTT"),
        source: "standard:win32-localappdata",
        strict: true,
      });
    } else if (platform === "darwin") {
      rawCandidates.push({
        rawPath: path.join(homedir, "Library", "Application Support", "FoundryVTT"),
        source: "standard:darwin-appsupport",
        strict: true,
      });
    } else {
      const linuxPaths = [
        "/var/lib/arcane/data",
        "/arcane/data",
        "/data",
        path.join(homedir, ".local", "share", "FoundryVTT"),
        "/opt/foundrydata",
        "/srv/foundrydata",
      ];
      for (const linuxPath of linuxPaths) {
        rawCandidates.push({
          rawPath: linuxPath,
          source: `standard:linux:${linuxPath}`,
          strict: true,
        });
      }
    }
  }

  const candidates = [];
  const seenDataPaths = new Set();

  for (const item of rawCandidates) {
    try {
      const resolved = await resolveFoundryDataPath(item.rawPath, {
        strictContentCheck: item.strict,
      });
      const dedupeKey = platform === "win32" ? resolved.dataPath.toLowerCase() : resolved.dataPath;
      if (seenDataPaths.has(dedupeKey)) continue;
      seenDataPaths.add(dedupeKey);
      candidates.push({
        dataPath: resolved.dataPath,
        rootPath: resolved.rootPath,
        modulesDir: resolved.modulesDir,
        systemsDir: resolved.systemsDir,
        worldsDir: resolved.worldsDir,
        source: item.source,
      });
    } catch {
      // Candidate directory does not exist or is not a Foundry Data directory
    }
  }

  return { candidates };
}

async function resolveOrDiscoverDataPath(inputPath, discoverOptions) {
  if (typeof inputPath === "string" && inputPath.trim().length > 0) {
    const resolved = await resolveFoundryDataPath(inputPath);
    return { ...resolved, discoveredVia: null };
  }
  const { candidates } = await discoverFoundryDataPaths(discoverOptions);
  if (candidates.length === 1) {
    const match = candidates[0];
    const resolved = await resolveFoundryDataPath(match.dataPath);
    return {
      ...resolved,
      rootPath: resolved.rootPath ?? match.rootPath,
      discoveredVia: match.source,
    };
  }
  if (candidates.length === 0) {
    throw new ScriptError(
      "DATA_PATH_NOT_FOUND",
      "No Foundry Data directory was auto-discovered on this machine. Pass --data-path <dir> explicitly.",
      { candidates: [] }
    );
  }
  throw new ScriptError(
    "DATA_PATH_AMBIGUOUS",
    `Multiple Foundry Data directories were discovered (${candidates.length}); pass --data-path <dir> to choose one.`,
    { candidates }
  );
}

async function readManifestJson(filePath) {
  const raw = await readFile(filePath, "utf8");
  const parsed = JSON.parse(raw.replace(/^\uFEFF/, ""));
  if (!isRecord(parsed)) {
    throw new Error("manifest JSON must be an object");
  }
  return parsed;
}

function extractManifestId(manifest) {
  return nonEmptyString(manifest.id) ?? nonEmptyString(manifest.name) ?? null;
}

async function readSubdirectories(parentDir) {
  if (!(await isDirectory(parentDir))) return [];
  const entries = await readdir(parentDir, { withFileTypes: true });
  return entries
    .filter((entry) => entry.isDirectory() && !entry.name.startsWith("."))
    .sort((a, b) => a.name.localeCompare(b.name));
}

export async function scanInstalledSystems(systemsDir) {
  const dirs = await readSubdirectories(systemsDir);
  const systems = [];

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
      // Skip unreadable system manifests while still reporting valid ones
    }
  }

  return systems;
}

async function scanHealthyModuleIds(modulesDir) {
  const dirs = await readSubdirectories(modulesDir);
  const ids = new Set();
  for (const dir of dirs) {
    const manifestPath = path.join(modulesDir, dir.name, "module.json");
    if (!(await isFile(manifestPath))) continue;
    try {
      const manifest = await readManifestJson(manifestPath);
      const id = extractManifestId(manifest);
      if (id) ids.add(id);
    } catch {
      // Ignore invalid module manifests
    }
  }
  return ids;
}

async function findNestedModuleManifest(wrapperDir) {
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

export async function listFoundryMods(inputPath, options = {}) {
  const resolved = await resolveOrDiscoverDataPath(inputPath, options.discoverOptions);
  const systems = await scanInstalledSystems(resolved.systemsDir);
  const moduleDirs = await readSubdirectories(resolved.modulesDir);

  const modules = [];
  const healthyModuleIds = new Set();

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
          ...(dirMatchesId ? {} : { issue: "dir_name_mismatch", expectedDir: id }),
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

  for (const mod of modules) {
    if (mod.relationships !== null) {
      mod.compatibilityCheck = checkSystemCompatibility(mod.relationships, systems, healthyModuleIds);
    }
  }

  let mirror = undefined;
  if (nonEmptyString(options.indexUrl)) {
    const fetchImpl = options.fetchImpl ?? fetch;
    const validIndexUrl = validateRemoteUrl(options.indexUrl, "mirror index URL");
    const indexBuf = await fetchBufferWithLimit(validIndexUrl, MAX_MANIFEST_BYTES, "mirror index", fetchImpl);
    let parsed;
    try {
      parsed = JSON.parse(indexBuf.toString("utf8").replace(/^\uFEFF/, ""));
    } catch {
      throw new ScriptError("REMOTE_FETCH_FAILED", `Mirror returned invalid JSON from ${validIndexUrl}`);
    }
    if (isRecord(parsed) && Array.isArray(parsed.packages)) {
      const mirrorById = new Map();
      for (const pkg of parsed.packages) {
        if (isRecord(pkg) && pkg.group !== "system" && nonEmptyString(pkg.id)) {
          mirrorById.set(String(pkg.id), pkg);
        }
      }
      let updatesAvailable = 0;
      for (const mod of modules) {
        if (!mod.id) continue;
        const mirrorEntry = mirrorById.get(mod.id);
        if (!mirrorEntry) continue;
        const mirrorVersion = nonEmptyString(mirrorEntry.version) ?? null;
        const cmp = mod.version && mirrorVersion ? compareVersions(mod.version, mirrorVersion) : null;
        const updateAvailable = cmp !== null && cmp < 0;
        if (updateAvailable) updatesAvailable += 1;
        mod.mirror = {
          version: mirrorVersion,
          updateAvailable,
        };
      }
      mirror = {
        indexUrl: validIndexUrl,
        catalogCount: mirrorById.size,
        updatesAvailable,
      };
    }
  }

  const healthyModules = modules.filter((m) => m.status === "ok").length;
  const builtinArcaneModules = modules.filter((m) => m.isBuiltinArcane).length;
  const nestedDirectories = modules.filter((m) => m.issue === "nested_directory").length;
  const missingManifests = modules.filter((m) => m.issue === "missing_manifest").length;
  const issuesCount = modules.filter((m) => m.status === "issue").length;

  return {
    dataPath: resolved.dataPath,
    ...(resolved.discoveredVia ? { discoveredVia: resolved.discoveredVia } : {}),
    modulesDir: resolved.modulesDir,
    systemsDir: resolved.systemsDir,
    systems,
    modules,
    ...(mirror !== undefined ? { mirror } : {}),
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

function assertSafeId(id, kindLabel = "Module") {
  if (!ID_PATTERN.test(id)) {
    throw new ScriptError("INPUT_INVALID", `${kindLabel} id is unsafe or invalid: ${id}`, { id });
  }
}

export function safeArchivePath(original, errorCode = "INVALID_MODULE_ARCHIVE") {
  const entry = String(original);
  if (
    !entry ||
    entry.includes("\0") ||
    entry.includes("\\") ||
    entry.startsWith("/") ||
    entry.startsWith("//") ||
    /^[A-Za-z]:/.test(entry)
  ) {
    throw new ScriptError(errorCode, `Archive contains an unsafe path: ${original}`, {
      entry: original,
    });
  }
  const normalized = path.posix.normalize(entry.replace(/^\.\//, "")).replace(/\/$/, "");
  const parts = normalized.split("/").filter(Boolean);
  if (!normalized || normalized === "." || parts.includes("..") || parts.some((p) => p.includes(":"))) {
    throw new ScriptError(errorCode, `Archive contains an unsafe path: ${original}`, {
      entry: original,
    });
  }
  return normalized;
}

function findEocdOffset(buffer, errorCode) {
  const minOffset = Math.max(0, buffer.length - 22 - 65535);
  for (let offset = buffer.length - 22; offset >= minOffset; offset -= 1) {
    if (buffer.readUInt32LE(offset) === EOCD_SIGNATURE) {
      const commentLength = buffer.readUInt16LE(offset + 20);
      if (offset + 22 + commentLength === buffer.length) {
        return offset;
      }
    }
  }
  throw new ScriptError(errorCode, "ZIP archive is missing End of Central Directory record");
}

/**
 * Pure-Node safe ZIP extraction (STORE & DEFLATE) with zip-slip, symlink,
 * encryption, and decompression-bomb guards. Zero external dependencies.
 */
export async function extractZipSafe(zipPath, destinationDir, options = {}) {
  const errorCode = options.errorCode ?? "INVALID_MODULE_ARCHIVE";
  const archive = await readFile(zipPath);
  if (archive.length < 22) {
    throw new ScriptError(errorCode, "ZIP archive is truncated or invalid", { zipPath });
  }

  const eocdOffset = findEocdOffset(archive, errorCode);
  const totalEntries = archive.readUInt16LE(eocdOffset + 10);
  const centralDirSize = archive.readUInt32LE(eocdOffset + 12);
  const centralDirOffset = archive.readUInt32LE(eocdOffset + 16);

  if (totalEntries > MAX_ZIP_ENTRIES) {
    throw new ScriptError(errorCode, `ZIP archive exceeds maximum entry count (${MAX_ZIP_ENTRIES})`);
  }
  if (centralDirOffset + centralDirSize > eocdOffset) {
    throw new ScriptError(errorCode, "ZIP central directory bounds are invalid");
  }

  await mkdir(destinationDir, { recursive: true });
  const extractedPaths = [];
  const seen = new Set();
  let totalUncompressed = 0;
  let offset = centralDirOffset;

  for (let index = 0; index < totalEntries; index += 1) {
    if (offset + 46 > centralDirOffset + centralDirSize) {
      throw new ScriptError(errorCode, "ZIP central directory entry is truncated");
    }
    const sig = archive.readUInt32LE(offset);
    if (sig !== CD_SIGNATURE) {
      throw new ScriptError(errorCode, "Invalid ZIP central directory header signature");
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
      throw new ScriptError(errorCode, `Encrypted ZIP entries are not supported: ${rawName}`);
    }

    const mode = (externalFileAttributes >>> 16) & 0xffff;
    if ((mode & 0o170000) === 0o120000) {
      throw new ScriptError(errorCode, `ZIP symbolic links are not supported: ${rawName}`);
    }

    const isDir = rawName.endsWith("/") || (mode & 0o170000) === 0o040000;
    const safeName = safeArchivePath(rawName, errorCode);
    if (seen.has(safeName)) {
      throw new ScriptError(errorCode, `Duplicate ZIP entry: ${safeName}`);
    }
    seen.add(safeName);

    totalUncompressed += uncompressedSize;
    if (totalUncompressed > MAX_ZIP_TOTAL_BYTES) {
      throw new ScriptError(errorCode, "ZIP archive exceeds maximum uncompressed size limit");
    }

    // Skip macOS Finder metadata wrapper entries after validating path safety
    if (safeName === "__MACOSX" || safeName.startsWith("__MACOSX/")) {
      continue;
    }

    const outputPath = path.join(destinationDir, ...safeName.split("/"));
    if (isDir) {
      await mkdir(outputPath, { recursive: true });
      extractedPaths.push(safeName);
      continue;
    }

    if (localHeaderOffset + 30 > archive.length) {
      throw new ScriptError(errorCode, `ZIP local header out of bounds: ${safeName}`);
    }
    if (archive.readUInt32LE(localHeaderOffset) !== LFH_SIGNATURE) {
      throw new ScriptError(errorCode, `Invalid ZIP local header signature: ${safeName}`);
    }
    const localNameLen = archive.readUInt16LE(localHeaderOffset + 26);
    const localExtraLen = archive.readUInt16LE(localHeaderOffset + 28);
    const dataStart = localHeaderOffset + 30 + localNameLen + localExtraLen;
    const dataEnd = dataStart + compressedSize;
    if (dataEnd > archive.length) {
      throw new ScriptError(errorCode, `ZIP entry payload is truncated: ${safeName}`);
    }

    const compressedData = archive.subarray(dataStart, dataEnd);
    let content;
    if (compressionMethod === 0) {
      content = compressedData;
    } else if (compressionMethod === 8) {
      content = inflateRawSync(compressedData, {
        maxOutputLength: Math.max(uncompressedSize, MAX_ZIP_TOTAL_BYTES - (totalUncompressed - uncompressedSize)),
      });
    } else {
      throw new ScriptError(
        errorCode,
        `Unsupported ZIP compression method ${compressionMethod} for entry ${safeName}`
      );
    }

    if (content.length !== uncompressedSize) {
      throw new ScriptError(
        errorCode,
        `ZIP entry size mismatch for ${safeName}: expected ${uncompressedSize}, got ${content.length}`
      );
    }

    await mkdir(path.dirname(outputPath), { recursive: true });
    await writeFile(outputPath, content);
    extractedPaths.push(safeName);
  }

  return extractedPaths;
}

export async function repairNestedModules(inputPath, targetDirName, options = {}) {
  const listing = await listFoundryMods(inputPath, options);
  const nestedEntries = listing.modules.filter((m) => m.issue === "nested_directory");

  let toRepair;
  if (targetDirName !== undefined && String(targetDirName).trim().length > 0) {
    const trimmed = String(targetDirName).trim();
    const exact = nestedEntries.find((m) => m.dirName === trimmed);
    if (!exact) {
      throw new ScriptError(
        "INPUT_INVALID",
        `No nested module directory named "${trimmed}" was found in ${listing.modulesDir}`,
        { dirName: trimmed, modulesDir: listing.modulesDir }
      );
    }
    toRepair = [exact];
  } else {
    toRepair = nestedEntries;
  }

  const backupRoot = path.join(listing.dataPath, ".arcane-mod-backups", "modules");
  const repaired = [];
  const skipped = [];

  for (const entry of toRepair) {
    if (!entry.detectedId || !entry.nestedSubDir || !entry.detectedManifestPath) {
      skipped.push({ dirName: entry.dirName, reason: "nested module.json is missing a valid id" });
      continue;
    }

    assertSafeId(entry.detectedId, "Module");
    const wrapperDir = path.join(listing.modulesDir, entry.dirName);
    const innerDir = path.join(wrapperDir, entry.nestedSubDir);
    const targetDir = path.join(listing.modulesDir, entry.detectedId);

    const sameAsWrapper = path.resolve(wrapperDir) === path.resolve(targetDir);
    if (!sameAsWrapper && (await pathExists(targetDir))) {
      throw new ScriptError(
        "MODULE_TARGET_EXISTS",
        `Cannot promote nested module "${entry.dirName}/${entry.nestedSubDir}" because target directory "${entry.detectedId}" already exists`,
        { dirName: entry.dirName, targetId: entry.detectedId, targetDir }
      );
    }

    const stagingDir = path.join(listing.modulesDir, `.arcane-repair-${randomUUID()}`);
    let backupDir = null;
    try {
      await moveDirectory(innerDir, stagingDir);
      backupDir = await backupDirectoryTo(wrapperDir, backupRoot, entry.dirName);
      await moveDirectory(stagingDir, targetDir);
    } catch (error) {
      if ((await pathExists(stagingDir)) && !(await pathExists(targetDir))) {
        if (backupDir && (await pathExists(backupDir)) && !(await pathExists(wrapperDir))) {
          await moveDirectory(backupDir, wrapperDir).catch(() => {});
        } else {
          await mkdir(wrapperDir, { recursive: true }).catch(() => {});
        }
        await moveDirectory(stagingDir, innerDir).catch(() => {});
      }
      throw new ScriptError(
        "MODULE_REPAIR_FAILED",
        `Failed to repair nested module "${entry.dirName}": ${error instanceof Error ? error.message : String(error)}`,
        { dirName: entry.dirName, targetId: entry.detectedId }
      );
    }

    const finalManifestPath = path.join(targetDir, "module.json");
    if (!(await isFile(finalManifestPath))) {
      throw new ScriptError(
        "MODULE_REPAIR_FAILED",
        `Promoted directory "${entry.detectedId}" does not contain module.json after repair`
      );
    }

    const healthyIds = await scanHealthyModuleIds(listing.modulesDir);
    const compatibilityCheck = checkSystemCompatibility(entry.relationships, listing.systems, healthyIds);
    repaired.push({
      id: entry.detectedId,
      title: entry.title ?? entry.detectedId,
      version: entry.version,
      previousDir: wrapperDir,
      previousManifestPath: entry.detectedManifestPath,
      backupDir,
      installedDir: targetDir,
      manifestPath: finalManifestPath,
      compatibilityCheck,
    });
  }

  return {
    action: "repair-nested",
    dataPath: listing.dataPath,
    ...(listing.discoveredVia ? { discoveredVia: listing.discoveredVia } : {}),
    backupRoot,
    repaired,
    skipped,
    systems: listing.systems,
    nextSteps: [
      "Restart Foundry VTT (or return to Setup) so the newly positioned module manifests are indexed.",
      "Enable the repaired modules in your world's Manage Modules settings.",
    ],
  };
}

async function findNestedWorldPayloadRoot(baseDir, prefixLabel = "") {
  for (const relContainer of [path.join("data", "worlds"), "worlds"]) {
    const containerDir = path.join(baseDir, relContainer);
    if (!(await isDirectory(containerDir))) continue;
    const worldDirs = await readSubdirectories(containerDir);
    const matching = [];
    for (const sub of worldDirs) {
      if (sub.name === "__MACOSX") continue;
      const candidate = path.join(containerDir, sub.name);
      if (await isFile(path.join(candidate, "world.json"))) {
        matching.push({ dir: candidate, rel: path.posix.join(prefixLabel, relContainer.replace(/\\/g, "/"), sub.name).replace(/^\/+/, "") });
      }
    }
    if (matching.length === 1) {
      return { extractedRoot: matching[0].dir, unwrappedDirectory: matching[0].rel };
    }
  }
  return null;
}

async function locateExtractedRoot(stagingDir, manifestFileName, errorCode) {
  if (manifestFileName === "world.json") {
    const nestedWorld = await findNestedWorldPayloadRoot(stagingDir);
    if (nestedWorld) return nestedWorld;
  }

  if (await isFile(path.join(stagingDir, manifestFileName))) {
    return { extractedRoot: stagingDir, unwrappedDirectory: null };
  }

  const entries = (await readdir(stagingDir, { withFileTypes: true })).filter(
    (e) => e.name !== "__MACOSX" && !e.name.startsWith(".")
  );
  const dirs = entries.filter((e) => e.isDirectory());
  if (dirs.length === 1 && entries.length === 1) {
    const singleDir = dirs[0];
    const candidateRoot = path.join(stagingDir, singleDir.name);
    if (manifestFileName === "world.json") {
      const nestedWorld = await findNestedWorldPayloadRoot(candidateRoot, singleDir.name);
      if (nestedWorld) return nestedWorld;
    }
    if (await isFile(path.join(candidateRoot, manifestFileName))) {
      return { extractedRoot: candidateRoot, unwrappedDirectory: singleDir.name };
    }
  }

  throw new ScriptError(
    errorCode,
    `Archive does not contain ${manifestFileName} at root or inside a single top-level wrapper directory`
  );
}

async function countFilesRecursive(dirPath) {
  let count = 0;
  const entries = await readdir(dirPath, { withFileTypes: true });
  for (const entry of entries) {
    const childPath = path.join(dirPath, entry.name);
    if (entry.isDirectory()) {
      count += await countFilesRecursive(childPath);
    } else if (entry.isFile()) {
      count += 1;
    }
  }
  return count;
}

export async function installModuleFromZip(inputPath, zipPath, options = {}) {
  const resolved = await resolveOrDiscoverDataPath(inputPath, options.discoverOptions);
  if (typeof zipPath !== "string" || !zipPath.trim()) {
    throw new ScriptError("INPUT_INVALID", "--zip must be a non-empty archive path");
  }
  const resolvedZip = path.resolve(zipPath.trim());
  if (!(await isFile(resolvedZip))) {
    throw new ScriptError("INPUT_INVALID", `Module archive does not exist: ${resolvedZip}`, {
      zipPath: resolvedZip,
    });
  }

  const archiveBuf = await readFile(resolvedZip);
  const archiveSha256 = createHash("sha256").update(archiveBuf).digest("hex");
  const archiveBytes = archiveBuf.byteLength;

  await mkdir(resolved.modulesDir, { recursive: true });
  const systems = await scanInstalledSystems(resolved.systemsDir);
  const stagingDir = path.join(resolved.modulesDir, `.arcane-stage-${randomUUID()}`);

  try {
    await extractZipSafe(resolvedZip, stagingDir, { errorCode: "INVALID_MODULE_ARCHIVE" });
    const { extractedRoot: moduleRoot, unwrappedDirectory } = await locateExtractedRoot(
      stagingDir,
      "module.json",
      "INVALID_MODULE_ARCHIVE"
    );
    const manifest = await readManifestJson(path.join(moduleRoot, "module.json"));
    const id = extractManifestId(manifest);
    if (!id) {
      throw new ScriptError("INVALID_MODULE_ARCHIVE", "Extracted module.json is missing a valid id");
    }
    assertSafeId(id, "Module");

    if (options.expectedId && id !== options.expectedId) {
      throw new ScriptError(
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
    const preCheck = checkSystemCompatibility(relationships, systems);

    if (!preCheck.compatible) {
      throw new ScriptError(
        "INCOMPATIBLE_MODULE",
        `Module "${id}" is not compatible with installed systems: ${preCheck.issues.join("; ")}`,
        { id, version, compatibilityCheck: preCheck }
      );
    }

    const targetDir = path.join(resolved.modulesDir, id);
    const backupRoot = path.join(resolved.dataPath, ".arcane-mod-backups", "modules");
    const { overwritten, backupDir } = await installStagedDirectoryWithBackup(
      moduleRoot,
      targetDir,
      backupRoot,
      id
    );

    const healthyIds = await scanHealthyModuleIds(resolved.modulesDir);
    healthyIds.add(id);
    const compatibilityCheck = checkSystemCompatibility(relationships, systems, healthyIds);

    return {
      action: options.action ?? "install-zip",
      dataPath: resolved.dataPath,
      ...(resolved.discoveredVia ? { discoveredVia: resolved.discoveredVia } : {}),
      source: options.sourceLabel ?? resolvedZip,
      ...(options.downloadUrl !== undefined ? { downloadUrl: options.downloadUrl } : {}),
      sha256: archiveSha256,
      bytes: archiveBytes,
      overwritten,
      backupDir,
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

export async function installWorldFromZip(inputPath, zipPath, options = {}) {
  const resolved = await resolveOrDiscoverDataPath(inputPath, options.discoverOptions);
  if (typeof zipPath !== "string" || !zipPath.trim()) {
    throw new ScriptError("INPUT_INVALID", "--zip must be a non-empty world archive path");
  }
  const resolvedZip = path.resolve(zipPath.trim());
  if (!(await isFile(resolvedZip))) {
    throw new ScriptError("INPUT_INVALID", `World archive does not exist: ${resolvedZip}`, {
      zipPath: resolvedZip,
    });
  }

  const archiveBuf = await readFile(resolvedZip);
  const archiveSha256 = createHash("sha256").update(archiveBuf).digest("hex");
  const archiveBytes = archiveBuf.byteLength;

  await mkdir(resolved.worldsDir, { recursive: true });
  const systems = await scanInstalledSystems(resolved.systemsDir);
  const stagingDir = path.join(resolved.worldsDir, `.arcane-world-stage-${randomUUID()}`);

  try {
    await extractZipSafe(resolvedZip, stagingDir, { errorCode: "INVALID_WORLD_ARCHIVE" });
    const { extractedRoot: worldRoot, unwrappedDirectory } = await locateExtractedRoot(
      stagingDir,
      "world.json",
      "INVALID_WORLD_ARCHIVE"
    );
    const manifest = await readManifestJson(path.join(worldRoot, "world.json"));
    const id = extractManifestId(manifest);
    if (!id) {
      throw new ScriptError("INVALID_WORLD_ARCHIVE", "Extracted world.json is missing a valid id");
    }
    assertSafeId(id, "World");

    const system = nonEmptyString(manifest.system);
    if (!system) {
      throw new ScriptError("INVALID_WORLD_ARCHIVE", `World "${id}" world.json is missing a valid system field`);
    }

    const title = nonEmptyString(manifest.title) ?? id;
    const version = nonEmptyString(manifest.version) ?? null;
    const coreVersion = nonEmptyString(manifest.coreVersion) ?? null;
    const systemVersion = nonEmptyString(manifest.systemVersion) ?? null;
    const compatibility = parseCompatibility(
      manifest.compatibility,
      manifest.minimumCoreVersion,
      manifest.compatibleCoreVersion
    );
    const fileCount = await countFilesRecursive(worldRoot);

    const targetDir = path.join(resolved.worldsDir, id);
    const backupRoot = path.join(resolved.dataPath, ".arcane-world-backups");
    const { overwritten, backupDir } = await installStagedDirectoryWithBackup(
      worldRoot,
      targetDir,
      backupRoot,
      id
    );

    const finalManifestPath = path.join(targetDir, "world.json");
    if (!(await isFile(finalManifestPath))) {
      throw new ScriptError("WORLD_INSTALL_FAILED", `Installed world "${id}" is missing world.json`);
    }

    const systemInstalled = systems.some((sys) => sys.id === system);

    return {
      action: "install-world-zip",
      dataPath: resolved.dataPath,
      ...(resolved.discoveredVia ? { discoveredVia: resolved.discoveredVia } : {}),
      source: resolvedZip,
      sha256: archiveSha256,
      bytes: archiveBytes,
      overwritten,
      backupDir,
      unwrappedDirectory,
      world: {
        id,
        title,
        version,
        system,
        systemVersion,
        coreVersion,
        compatibility,
        systemInstalled,
        installedDir: targetDir,
        manifestPath: finalManifestPath,
        fileCount,
      },
      nextSteps: [
        "Restart Foundry VTT or refresh the Setup Worlds screen to load the newly imported world.",
      ],
    };
  } finally {
    await rm(stagingDir, { recursive: true, force: true }).catch(() => {});
  }
}

function isLoopbackHost(hostname) {
  return (
    hostname === "localhost" ||
    hostname === "127.0.0.1" ||
    hostname === "[::1]" ||
    hostname === "::1"
  );
}

function validateRemoteUrl(rawUrl, label) {
  let parsed;
  try {
    parsed = new URL(String(rawUrl).trim());
  } catch {
    throw new ScriptError("INPUT_INVALID", `${label} must be a valid URL`, { url: rawUrl });
  }
  const allowedProtocol =
    parsed.protocol === "https:" ||
    (parsed.protocol === "http:" && isLoopbackHost(parsed.hostname));
  if (!allowedProtocol) {
    throw new ScriptError(
      "INPUT_INVALID",
      `${label} must use HTTPS (HTTP is only allowed for loopback hosts)`,
      { url: rawUrl }
    );
  }
  if (parsed.username || parsed.password) {
    throw new ScriptError("INPUT_INVALID", `${label} must not contain embedded credentials`);
  }
  return parsed.href;
}

async function fetchBufferWithLimit(url, maxBytes, label, fetchImpl) {
  const response = await fetchImpl(url, {
    method: "GET",
    redirect: "follow",
    signal: AbortSignal.timeout(REQUEST_TIMEOUT_MS),
  });
  if (!response.ok) {
    throw new ScriptError("REMOTE_FETCH_FAILED", `${label} request failed with HTTP ${response.status}`, {
      url,
      status: response.status,
    });
  }
  const declaredLen = Number(response.headers.get("content-length"));
  if (Number.isFinite(declaredLen) && declaredLen > maxBytes) {
    throw new ScriptError("REMOTE_FETCH_FAILED", `${label} exceeds size limit (${maxBytes} bytes)`, {
      url,
      bytes: declaredLen,
      limit: maxBytes,
    });
  }
  const arrayBuffer = await response.arrayBuffer();
  if (arrayBuffer.byteLength > maxBytes) {
    throw new ScriptError("REMOTE_FETCH_FAILED", `${label} exceeds size limit (${maxBytes} bytes)`, {
      url,
      bytes: arrayBuffer.byteLength,
      limit: maxBytes,
    });
  }
  return Buffer.from(arrayBuffer);
}

export async function installModuleFromManifestUrl(inputPath, manifestUrl, fetchOrOptions = fetch) {
  const options =
    typeof fetchOrOptions === "function"
      ? { fetchImpl: fetchOrOptions }
      : isRecord(fetchOrOptions)
        ? fetchOrOptions
        : {};
  const fetchImpl = options.fetchImpl ?? fetch;

  const validManifestUrl = validateRemoteUrl(manifestUrl, "manifest URL");
  const resolved = await resolveOrDiscoverDataPath(inputPath, options.discoverOptions);
  const systems = await scanInstalledSystems(resolved.systemsDir);

  const manifestBuf = await fetchBufferWithLimit(
    validManifestUrl,
    MAX_MANIFEST_BYTES,
    "module manifest",
    fetchImpl
  );
  let manifest;
  try {
    const parsed = JSON.parse(manifestBuf.toString("utf8").replace(/^\uFEFF/, ""));
    if (!isRecord(parsed)) throw new Error("manifest JSON must be an object");
    manifest = parsed;
  } catch (error) {
    throw new ScriptError(
      "INVALID_MODULE_MANIFEST",
      `Failed to parse module manifest JSON from ${validManifestUrl}: ${error instanceof Error ? error.message : String(error)}`
    );
  }

  const id = extractManifestId(manifest);
  if (!id) {
    throw new ScriptError("INVALID_MODULE_MANIFEST", "Remote module.json is missing a valid id");
  }
  assertSafeId(id, "Module");

  const downloadRaw = nonEmptyString(manifest.download);
  if (!downloadRaw) {
    throw new ScriptError("INVALID_MODULE_MANIFEST", `Module "${id}" manifest is missing a download URL`);
  }
  const downloadUrl = validateRemoteUrl(downloadRaw, "module download URL");

  const relationships = parseRelationships(manifest.relationships);
  const preCheck = checkSystemCompatibility(relationships, systems);
  if (!preCheck.compatible) {
    throw new ScriptError(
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
    const result = await installModuleFromZip(resolved.dataPath, tempZip, {
      action: options.action ?? "install-manifest",
      sourceLabel: options.sourceLabel ?? validManifestUrl,
      downloadUrl,
      expectedId: id,
    });
    return {
      ...result,
      ...(resolved.discoveredVia ? { discoveredVia: resolved.discoveredVia } : {}),
    };
  } finally {
    await rm(tempZip, { force: true }).catch(() => {});
  }
}

function resolveConfiguredMirrorUrl(options = {}) {
  const env = options.env ?? process.env;
  const candidate =
    nonEmptyString(options.indexUrl) ??
    nonEmptyString(options.mirrorUrl) ??
    nonEmptyString(env.ARCANE_MOD_INDEX_URL) ??
    nonEmptyString(env.ARCANEDESK_MOD_MIRROR_URL) ??
    DEFAULT_MIRROR_INDEX_URL;
  return validateRemoteUrl(candidate, "mod mirror index URL");
}

function verifyDownloadedMirrorBytes(moduleId, zipBytes, entry) {
  const expectedBytes =
    typeof entry.bytes === "number" && Number.isFinite(entry.bytes) ? entry.bytes : undefined;
  if (expectedBytes !== undefined && zipBytes.byteLength !== expectedBytes) {
    throw new ScriptError(
      "CHECKSUM_MISMATCH",
      `Mirror archive byte length mismatch for "${moduleId}": expected ${expectedBytes}, got ${zipBytes.byteLength}`,
      { moduleId, expectedBytes, actualBytes: zipBytes.byteLength }
    );
  }

  const expectedSha256Raw = nonEmptyString(entry.sha256);
  if (expectedSha256Raw !== undefined) {
    const expectedSha256 = expectedSha256Raw.toLowerCase();
    if (!SHA256_PATTERN.test(expectedSha256)) {
      throw new ScriptError(
        "CHECKSUM_MISMATCH",
        `Mirror catalog declared an invalid SHA-256 digest for "${moduleId}": ${expectedSha256Raw}`,
        { moduleId, expectedSha256: expectedSha256Raw }
      );
    }
    const actualSha256 = createHash("sha256").update(zipBytes).digest("hex");
    if (actualSha256 !== expectedSha256) {
      throw new ScriptError(
        "CHECKSUM_MISMATCH",
        `Mirror archive SHA-256 mismatch for "${moduleId}": expected ${expectedSha256}, got ${actualSha256}`,
        { moduleId, expectedSha256, actualSha256 }
      );
    }
  }
}

async function installSingleMirrorCatalogEntry(resolved, moduleId, entry, validMirror, fetchImpl) {
  const zipUrlRaw = nonEmptyString(entry.zipUrl) ?? nonEmptyString(entry.download_url);
  const manifestUrlRaw = nonEmptyString(entry.manifestUrl);

  if (zipUrlRaw) {
    const zipUrl = validateRemoteUrl(zipUrlRaw, "mirror package zip URL");
    await mkdir(resolved.modulesDir, { recursive: true });
    const tempZip = path.join(resolved.modulesDir, `.arcane-mirror-${randomUUID()}.zip`);
    try {
      const zipBytes = await fetchBufferWithLimit(zipUrl, MAX_DOWNLOAD_BYTES, "mirror package archive", fetchImpl);
      verifyDownloadedMirrorBytes(moduleId, zipBytes, entry);
      await writeFile(tempZip, zipBytes);
      return await installModuleFromZip(resolved.dataPath, tempZip, {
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
    return await installModuleFromManifestUrl(resolved.dataPath, manifestUrlRaw, {
      fetchImpl,
      action: "install-mirror",
      sourceLabel: validMirror,
    });
  }

  throw new ScriptError(
    "INVALID_MODULE_MANIFEST",
    `Mirror catalog entry for "${moduleId}" is missing both zipUrl and manifestUrl`
  );
}

export async function installModuleById(inputPath, moduleId, options = {}) {
  assertSafeId(moduleId, "Module");
  const fetchImpl = options.fetchImpl ?? fetch;
  const withDeps = options.withDeps !== false;
  const resolved = await resolveOrDiscoverDataPath(inputPath, options.discoverOptions);
  const validMirror = resolveConfiguredMirrorUrl(options);

  let mirrorPayload = options._cachedMirrorPayload ?? null;
  let mirrorFetchError = null;
  if (!mirrorPayload) {
    try {
      const indexBuf = await fetchBufferWithLimit(validMirror, MAX_MANIFEST_BYTES, "mod mirror", fetchImpl);
      try {
        mirrorPayload = JSON.parse(indexBuf.toString("utf8").replace(/^\uFEFF/, ""));
      } catch {
        throw new ScriptError("REMOTE_FETCH_FAILED", `Mirror returned invalid JSON from ${validMirror}`);
      }
    } catch (error) {
      if (error instanceof ScriptError && error.message.includes("Mirror returned invalid JSON")) {
        throw error;
      }
      mirrorFetchError = error;
    }
  }

  if (isRecord(mirrorPayload)) {
    if (Array.isArray(mirrorPayload.packages)) {
      const mirrorPackages = mirrorPayload.packages.filter(
        (item) => isRecord(item) && item.group !== "system" && nonEmptyString(item.id)
      );
      const packageById = new Map(mirrorPackages.map((pkg) => [String(pkg.id), pkg]));
      const entry = packageById.get(moduleId);

      if (entry) {
        const mainResult = await installSingleMirrorCatalogEntry(
          resolved,
          moduleId,
          entry,
          validMirror,
          fetchImpl
        );

        const installedDependencies = [];
        const installedIds = await scanHealthyModuleIds(resolved.modulesDir);
        installedIds.add(mainResult.module.id);

        if (withDeps) {
          const visited = new Set([mainResult.module.id]);
          const queue = [...(mainResult.module.relationships?.requires ?? [])];

          while (queue.length > 0) {
            const req = queue.shift();
            if (!req || req.type === "system") continue;
            if (!ID_PATTERN.test(req.id) || visited.has(req.id) || installedIds.has(req.id)) {
              continue;
            }
            visited.add(req.id);

            const depEntry = packageById.get(req.id);
            if (!depEntry) {
              // Dependency is not in mirror; leave for compatibilityCheck.missingDependencies
              continue;
            }

            const depResult = await installSingleMirrorCatalogEntry(
              resolved,
              req.id,
              depEntry,
              validMirror,
              fetchImpl
            );
            installedIds.add(depResult.module.id);
            installedDependencies.push({
              id: depResult.module.id,
              title: depResult.module.title,
              version: depResult.module.version,
              installedDir: depResult.module.installedDir,
              manifestPath: depResult.module.manifestPath,
              overwritten: depResult.overwritten,
              backupDir: depResult.backupDir,
              downloadUrl: depResult.downloadUrl,
              sha256: depResult.sha256,
              bytes: depResult.bytes,
            });

            for (const subReq of depResult.module.relationships?.requires ?? []) {
              if (!visited.has(subReq.id)) {
                queue.push(subReq);
              }
            }
          }
        }

        const finalCompatibility = checkSystemCompatibility(
          mainResult.module.relationships,
          mainResult.systems,
          installedIds
        );

        return {
          ...mainResult,
          ...(resolved.discoveredVia ? { discoveredVia: resolved.discoveredVia } : {}),
          module: {
            ...mainResult.module,
            compatibilityCheck: finalCompatibility,
          },
          installedDependencies,
        };
      }
    } else {
      // Single-job mirror status shape (ready / preparing / candidates / incompatible / blocked)
      const status = nonEmptyString(mirrorPayload.status);
      if (status === "ready") {
        const downloadRaw = nonEmptyString(mirrorPayload.download_url);
        if (downloadRaw) {
          const downloadUrl = validateRemoteUrl(downloadRaw, "mirror download URL");
          await mkdir(resolved.modulesDir, { recursive: true });
          const tempZip = path.join(resolved.modulesDir, `.arcane-mirror-${randomUUID()}.zip`);
          try {
            const zipBytes = await fetchBufferWithLimit(downloadUrl, MAX_DOWNLOAD_BYTES, "mirror archive", fetchImpl);
            verifyDownloadedMirrorBytes(moduleId, zipBytes, mirrorPayload);
            await writeFile(tempZip, zipBytes);
            const installed = await installModuleFromZip(resolved.dataPath, tempZip, {
              action: "install-mirror",
              sourceLabel: validMirror,
              downloadUrl,
              expectedId: moduleId,
            });
            return {
              ...installed,
              ...(resolved.discoveredVia ? { discoveredVia: resolved.discoveredVia } : {}),
              installedDependencies: [],
            };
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
          ...(resolved.discoveredVia ? { discoveredVia: resolved.discoveredVia } : {}),
          moduleId,
          status,
          message:
            nonEmptyString(mirrorPayload.user_message) ??
            `Mirror returned status "${status}" for module "${moduleId}".`,
          details: mirrorPayload,
          nextSteps: [
            "Retry once ready, or install directly via --manifest-url <url> or --zip <path>.",
          ],
        };
      }
    }
  }

  // Fallback: query official Foundry VTT package metadata endpoint
  if (options.allowOfficialFallback !== false) {
    const officialPackageUrl = `https://foundryvtt.com/api/packages/${encodeURIComponent(moduleId)}`;
    try {
      const pkgBuf = await fetchBufferWithLimit(
        officialPackageUrl,
        MAX_MANIFEST_BYTES,
        "Foundry package catalog",
        fetchImpl
      );
      const parsed = JSON.parse(pkgBuf.toString("utf8").replace(/^\uFEFF/, ""));
      if (isRecord(parsed)) {
        const manifestUrl =
          nonEmptyString(parsed.manifest) ??
          (isRecord(parsed.latest) ? nonEmptyString(parsed.latest.manifest) : undefined);
        if (manifestUrl) {
          const installed = await installModuleFromManifestUrl(resolved.dataPath, manifestUrl, {
            fetchImpl,
          });
          return {
            ...installed,
            ...(resolved.discoveredVia ? { discoveredVia: resolved.discoveredVia } : {}),
            installedDependencies: [],
          };
        }
      }
    } catch {
      // Fall through to clean not_found response
    }
  }

  const mirrorNote = mirrorFetchError
    ? `mirror ${validMirror} was unreachable (${mirrorFetchError instanceof Error ? mirrorFetchError.message : String(mirrorFetchError)})`
    : `module "${moduleId}" is not listed in mirror catalog (${validMirror})`;

  return {
    action: "install-mirror",
    dataPath: resolved.dataPath,
    ...(resolved.discoveredVia ? { discoveredVia: resolved.discoveredVia } : {}),
    moduleId,
    status: "not_found",
    message: `Could not resolve module "${moduleId}" automatically: ${mirrorNote}, and official Foundry package catalog did not return a manifest URL.`,
    nextSteps: [
      "Provide a direct manifest URL with --manifest-url <https://.../module.json> or a local archive with --zip <path-to-module.zip>.",
      "Or check --index-url / ARCANE_MOD_INDEX_URL if using a custom mirror catalog.",
    ],
  };
}

function buildUsageText() {
  return [
    "fvtt-mods.mjs — Standalone zero-dependency Foundry VTT module & world manager",
    "",
    "Usage:",
    "  node fvtt-mods.mjs discover",
    "  node fvtt-mods.mjs list [--data-path <dir>] [--index-url <url>]",
    "  node fvtt-mods.mjs repair-nested [--data-path <dir>] [--dir <wrapperDirName>]",
    "  node fvtt-mods.mjs install [--data-path <dir>] --module-id <id[,id2...]> [--index-url <url>] [--no-deps]",
    "  node fvtt-mods.mjs install [--data-path <dir>] --manifest-url <url>",
    "  node fvtt-mods.mjs install [--data-path <dir>] --zip <path-to-module.zip>",
    "  node fvtt-mods.mjs install [--data-path <dir>] --repair-nested [wrapperDirName]",
    "  node fvtt-mods.mjs install-world [--data-path <dir>] --zip <path-to-world.zip>",
  ].join("\n");
}

function parseCliArgs(argv) {
  const args = [...argv];
  let subcommand = null;
  const opts = {
    dataPath: undefined,
    indexUrl: undefined,
    dir: undefined,
    moduleIds: [],
    manifestUrl: undefined,
    zip: undefined,
    repairNested: undefined,
    withDeps: true,
    help: false,
  };
  const positionals = [];

  const takeValue = (flag, inlineValue, index) => {
    if (inlineValue !== undefined) return { value: inlineValue, nextIndex: index };
    if (index + 1 >= args.length) {
      throw new ScriptError("INPUT_INVALID", `Option ${flag} requires a value`);
    }
    return { value: args[index + 1], nextIndex: index + 1 };
  };

  for (let i = 0; i < args.length; i += 1) {
    const raw = args[i];
    if (raw === "--help" || raw === "-h") {
      opts.help = true;
      continue;
    }
    if (raw === "--yes" || raw === "-y" || raw === "--json") {
      continue;
    }
    if (!raw.startsWith("-")) {
      if (subcommand === null) {
        subcommand = raw;
      } else {
        positionals.push(raw);
      }
      continue;
    }

    const eqIdx = raw.indexOf("=");
    const flag = eqIdx >= 0 ? raw.slice(0, eqIdx) : raw;
    const inlineVal = eqIdx >= 0 ? raw.slice(eqIdx + 1) : undefined;

    switch (flag) {
      case "--data-path":
      case "--data-dir": {
        const { value, nextIndex } = takeValue(flag, inlineVal, i);
        opts.dataPath = value;
        i = nextIndex;
        break;
      }
      case "--index-url":
      case "--mirror-url": {
        const { value, nextIndex } = takeValue(flag, inlineVal, i);
        opts.indexUrl = value;
        i = nextIndex;
        break;
      }
      case "--dir": {
        const { value, nextIndex } = takeValue(flag, inlineVal, i);
        opts.dir = value;
        i = nextIndex;
        break;
      }
      case "--module-id":
      case "--id": {
        const { value, nextIndex } = takeValue(flag, inlineVal, i);
        for (const part of String(value).split(",")) {
          const trimmed = part.trim();
          if (trimmed) opts.moduleIds.push(trimmed);
        }
        i = nextIndex;
        break;
      }
      case "--manifest-url":
      case "--manifest": {
        const { value, nextIndex } = takeValue(flag, inlineVal, i);
        opts.manifestUrl = value;
        i = nextIndex;
        break;
      }
      case "--zip":
      case "--archive": {
        const { value, nextIndex } = takeValue(flag, inlineVal, i);
        opts.zip = value;
        i = nextIndex;
        break;
      }
      case "--repair-nested": {
        if (inlineVal !== undefined) {
          opts.repairNested = inlineVal.trim() || true;
        } else if (i + 1 < args.length && !args[i + 1].startsWith("-")) {
          opts.repairNested = args[i + 1];
          i += 1;
        } else {
          opts.repairNested = true;
        }
        break;
      }
      case "--with-deps": {
        opts.withDeps = inlineVal === undefined ? true : inlineVal !== "false" && inlineVal !== "0";
        break;
      }
      case "--no-deps": {
        opts.withDeps = false;
        break;
      }
      default:
        throw new ScriptError("INPUT_INVALID", `Unknown option: ${flag}`);
    }
  }

  return { subcommand, opts, positionals };
}

export async function runCli(argv = process.argv.slice(2), io = {}) {
  const stdout = io.stdout ?? process.stdout;
  const env = io.env ?? process.env;
  const fetchImpl = io.fetchImpl ?? fetch;
  const discoverOptions = io.discoverOptions ?? { env };

  const writeJson = (payload) => {
    stdout.write(`${JSON.stringify(payload, null, 2)}\n`);
  };

  try {
    const { subcommand, opts, positionals } = parseCliArgs(argv);

    if (opts.help || subcommand === "help" || subcommand === null) {
      writeJson({
        ok: true,
        data: { usage: buildUsageText() },
        meta: { action: "help" },
      });
      return 0;
    }

    if (subcommand === "discover") {
      const data = await discoverFoundryDataPaths(discoverOptions);
      writeJson({
        ok: true,
        data,
        meta: { action: "discover" },
      });
      return 0;
    }

    if (subcommand === "list" || subcommand === "mods-list") {
      const data = await listFoundryMods(opts.dataPath, {
        indexUrl: opts.indexUrl,
        fetchImpl,
        discoverOptions,
      });
      writeJson({
        ok: true,
        data,
        meta: {
          action: "list",
          ...(data.discoveredVia ? { discoveredVia: data.discoveredVia } : {}),
        },
      });
      return 0;
    }

    if (subcommand === "repair-nested") {
      const targetDir = opts.dir ?? positionals[0];
      const data = await repairNestedModules(opts.dataPath, targetDir, { discoverOptions });
      writeJson({
        ok: true,
        data,
        meta: {
          action: "repair-nested",
          write: true,
          ...(data.discoveredVia ? { discoveredVia: data.discoveredVia } : {}),
        },
      });
      return 0;
    }

    if (subcommand === "install" || subcommand === "mods-install") {
      const modes = [
        opts.repairNested !== undefined ? "repair-nested" : null,
        opts.zip !== undefined ? "zip" : null,
        opts.manifestUrl !== undefined ? "manifest-url" : null,
        opts.moduleIds.length > 0 ? "module-id" : null,
      ].filter(Boolean);

      if (modes.length === 0) {
        throw new ScriptError(
          "INPUT_INVALID",
          "install requires one mode: --module-id <id>, --manifest-url <url>, --zip <path>, or --repair-nested [dirName]"
        );
      }
      if (modes.length > 1) {
        throw new ScriptError(
          "INPUT_INVALID",
          `Specify only one install mode at a time; received: ${modes.join(", ")}`,
          { modes }
        );
      }

      if (opts.repairNested !== undefined) {
        const dirName =
          typeof opts.repairNested === "string" ? opts.repairNested : opts.dir ?? positionals[0];
        const data = await repairNestedModules(opts.dataPath, dirName, { discoverOptions });
        writeJson({
          ok: true,
          data,
          meta: {
            action: "install",
            mode: "repair-nested",
            write: true,
            ...(data.discoveredVia ? { discoveredVia: data.discoveredVia } : {}),
          },
        });
        return 0;
      }

      if (opts.zip !== undefined) {
        const data = await installModuleFromZip(opts.dataPath, opts.zip, { discoverOptions });
        writeJson({
          ok: true,
          data,
          meta: {
            action: "install",
            mode: "zip",
            write: true,
            ...(data.discoveredVia ? { discoveredVia: data.discoveredVia } : {}),
          },
        });
        return 0;
      }

      if (opts.manifestUrl !== undefined) {
        const data = await installModuleFromManifestUrl(opts.dataPath, opts.manifestUrl, {
          fetchImpl,
          discoverOptions,
        });
        writeJson({
          ok: true,
          data,
          meta: {
            action: "install",
            mode: "manifest-url",
            write: true,
            ...(data.discoveredVia ? { discoveredVia: data.discoveredVia } : {}),
          },
        });
        return 0;
      }

      if (opts.moduleIds.length === 1) {
        const data = await installModuleById(opts.dataPath, opts.moduleIds[0], {
          indexUrl: opts.indexUrl,
          withDeps: opts.withDeps,
          env,
          fetchImpl,
          discoverOptions,
        });
        writeJson({
          ok: true,
          data,
          meta: {
            action: "install",
            mode: "module-id",
            write: data.status === undefined,
            ...(data.discoveredVia ? { discoveredVia: data.discoveredVia } : {}),
          },
        });
        return 0;
      }

      // Multiple --module-id entries
      const results = [];
      let discoveredVia = null;
      let resolvedDataPath = opts.dataPath;
      for (const id of opts.moduleIds) {
        const itemResult = await installModuleById(resolvedDataPath, id, {
          indexUrl: opts.indexUrl,
          withDeps: opts.withDeps,
          env,
          fetchImpl,
          discoverOptions,
        });
        if (!discoveredVia && itemResult.discoveredVia) {
          discoveredVia = itemResult.discoveredVia;
        }
        resolvedDataPath = itemResult.dataPath;
        results.push(itemResult);
      }
      writeJson({
        ok: true,
        data: {
          action: "install-mirror-batch",
          dataPath: resolvedDataPath,
          ...(discoveredVia ? { discoveredVia } : {}),
          results,
        },
        meta: {
          action: "install",
          mode: "module-id",
          write: true,
          ...(discoveredVia ? { discoveredVia } : {}),
        },
      });
      return 0;
    }

    if (subcommand === "install-world") {
      if (!opts.zip) {
        throw new ScriptError("INPUT_INVALID", "install-world requires --zip <path-to-world.zip>");
      }
      const data = await installWorldFromZip(opts.dataPath, opts.zip, { discoverOptions });
      writeJson({
        ok: true,
        data,
        meta: {
          action: "install-world",
          mode: "zip",
          write: true,
          ...(data.discoveredVia ? { discoveredVia: data.discoveredVia } : {}),
        },
      });
      return 0;
    }

    throw new ScriptError(
      "INPUT_INVALID",
      `Unknown subcommand "${subcommand}". Expected one of: discover, list, repair-nested, install, install-world`
    );
  } catch (error) {
    const code = error instanceof ScriptError ? error.code : "INTERNAL_ERROR";
    const message = error instanceof Error ? error.message : String(error);
    const details = error instanceof ScriptError ? error.details : undefined;
    writeJson({
      ok: false,
      error: {
        code,
        message,
        ...(details !== undefined ? { details } : {}),
      },
    });
    return 1;
  }
}

function isExecutedAsMain() {
  const argv1 = process.argv[1];
  if (!argv1) return false;
  if (argv1 === "-") return true;
  if (!import.meta.url || !import.meta.url.startsWith("file:")) return false;
  const selfPath = fileURLToPath(import.meta.url);
  try {
    return realpathSync(argv1) === realpathSync(selfPath);
  } catch {
    return path.resolve(argv1) === path.resolve(selfPath);
  }
}

if (isExecutedAsMain()) {
  runCli(process.argv.slice(2)).then((exitCode) => {
    process.exitCode = exitCode;
  });
}
