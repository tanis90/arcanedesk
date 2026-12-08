import { randomBytes } from "node:crypto";
import {
  lstat,
  mkdir,
  open,
  readdir,
  readFile,
  rename,
  rm,
  rmdir,
  stat,
} from "node:fs/promises";
import { basename, dirname, join, resolve } from "node:path";
import { CliError } from "../errors.js";
import { readBaselineBundle, readCliVersion } from "./baseline.js";
import {
  MAX_BUNDLE_BYTES,
  MAX_MANIFEST_BYTES,
  MAX_POINTER_BYTES,
  parseSkillManifest,
  parseSkillPointer,
  sha256Buffer,
  verifySkillsBundle,
  type SkillBundleManifest,
  type VerifiedSkillsBundle,
} from "./bundle.js";
import { fetchBytes, fetchText } from "./fetch.js";
import { resolveSkillsBaseUrl } from "./region.js";
import { assertSafeTarPath } from "./tar.js";

export const INSTALLED_MANIFEST_NAME = ".arcane-skill-manifest.json";

export interface PullSkillsOptions {
  out: string;
  revision?: number;
  offline?: boolean;
  update?: boolean;
  skillsBaseUrl?: string;
  env?: Record<string, string | undefined>;
  cliVersion?: string;
}

export interface PullSkillsData {
  source: "remote" | "baseline";
  revision: number;
  minCliVersion: string;
  out: string;
  bytes: number;
  bundle: {
    sha256: string;
    size: number;
  };
  manifestSha256: string;
  files: Array<{ path: string; sha256: string }>;
}

interface LoadedSkillsBundle {
  source: "remote" | "baseline";
  manifest: SkillBundleManifest;
  manifestBytes: Buffer;
  bundle: Buffer;
}

interface ExistingDestination {
  exists: boolean;
  empty: boolean;
  managedRevision: number;
}

interface InstalledManifest {
  revision: number;
  files: Set<string>;
}

function conflict(message: string, details?: unknown): CliError {
  return new CliError("OUTPUT_FILE_EXISTS", message, details);
}

function invalid(message: string, details?: unknown): CliError {
  return new CliError("INPUT_INVALID", message, details);
}

async function loadRemoteBundle(
  baseUrl: string,
  requestedRevision: number | undefined
): Promise<LoadedSkillsBundle> {
  let revision = requestedRevision;
  if (revision === undefined) {
    const pointerText = await fetchText(`${baseUrl}/latest.json`, MAX_POINTER_BYTES);
    revision = parseSkillPointer(pointerText).revision;
  }

  const manifestBytes = await fetchBytes(
    `${baseUrl}/${revision}/manifest.json`,
    MAX_MANIFEST_BYTES
  );
  const manifest = parseSkillManifest(manifestBytes.toString("utf8"));
  if (manifest.revision !== revision) {
    throw new CliError(
      "REVISION_MISMATCH",
      `Skills manifest revision ${manifest.revision} does not match requested revision ${revision}`,
      { expected: revision, actual: manifest.revision }
    );
  }

  const bundle = await fetchBytes(`${baseUrl}/${revision}/bundle.tar.gz`, MAX_BUNDLE_BYTES);
  return { source: "remote", manifest, manifestBytes, bundle };
}

async function loadBaselineBundle(requestedRevision: number | undefined): Promise<LoadedSkillsBundle> {
  const baseline = await readBaselineBundle();
  if (requestedRevision !== undefined && requestedRevision !== baseline.manifest.revision) {
    throw new CliError(
      "REVISION_MISMATCH",
      `Bundled skills revision is ${baseline.manifest.revision}, not ${requestedRevision}`,
      { expected: requestedRevision, actual: baseline.manifest.revision }
    );
  }
  return {
    source: "baseline",
    manifest: baseline.manifest,
    manifestBytes: baseline.manifestBytes,
    bundle: baseline.bundle,
  };
}

function parseInstalledManifest(text: string): InstalledManifest {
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
  const files = new Set<string>();
  for (const entry of record.files) {
    if (!entry || typeof entry !== "object" || Array.isArray(entry)) {
      throw invalid(`${INSTALLED_MANIFEST_NAME} file entries must be objects`);
    }
    const path = (entry as Record<string, unknown>).path;
    if (typeof path !== "string") {
      throw invalid(`${INSTALLED_MANIFEST_NAME} file path must be a string`);
    }
    assertSafeTarPath(path);
    files.add(path);
  }
  return { revision: record.revision as number, files };
}

async function listRelativeFiles(root: string): Promise<string[]> {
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

async function inspectDestination(outPath: string, update: boolean): Promise<ExistingDestination> {
  let info;
  try {
    info = await lstat(outPath);
  } catch (error) {
    if ((error as NodeJS.ErrnoException).code !== "ENOENT") throw error;
    if (update) {
      throw invalid("--update requires an existing directory created by skill pull", {
        out: outPath,
      });
    }
    return { exists: false, empty: false, managedRevision: 0 };
  }

  if (!info.isDirectory()) {
    throw conflict("Skill output path already exists and is not a directory");
  }
  const entries = await readdir(outPath);
  if (!update) {
    if (entries.length > 0) {
      throw conflict("Skill output directory is not empty");
    }
    return { exists: true, empty: true, managedRevision: 0 };
  }

  let manifestText: string;
  try {
    manifestText = await readFile(join(outPath, INSTALLED_MANIFEST_NAME), "utf8");
  } catch (error) {
    if ((error as NodeJS.ErrnoException).code === "ENOENT") {
      throw invalid(`--update requires ${INSTALLED_MANIFEST_NAME} in the target directory`);
    }
    throw error;
  }
  const installed = parseInstalledManifest(manifestText);

  const present = await listRelativeFiles(outPath);
  for (const file of present) {
    if (file === INSTALLED_MANIFEST_NAME) continue;
    if (!installed.files.has(file)) {
      throw conflict("Skill output directory contains files not listed in its manifest", {
        path: file,
      });
    }
  }
  for (const file of installed.files) {
    if (!present.includes(file)) {
      throw invalid("Skill output directory is missing a file listed in its manifest", {
        path: file,
      });
    }
  }

  return {
    exists: true,
    empty: false,
    managedRevision: installed.revision,
  };
}

async function writeStagingTree(
  staging: string,
  verified: VerifiedSkillsBundle,
  loaded: LoadedSkillsBundle
): Promise<void> {
  await mkdir(staging, { mode: 0o700 });
  const installedManifest = {
    schemaVersion: 1,
    revision: verified.manifest.revision,
    minCliVersion: verified.manifest.minCliVersion,
    source: loaded.source,
    bundle: {
      sha256: verified.manifest.bundle.sha256,
      size: verified.manifest.bundle.size,
    },
    files: verified.files.map(file => ({ path: file.path, sha256: file.sha256 })),
  };

  for (const file of verified.files) {
    if (file.path === INSTALLED_MANIFEST_NAME) {
      throw invalid(`skills bundle contains the reserved path ${INSTALLED_MANIFEST_NAME}`);
    }
  }

  for (const file of verified.files) {
    const entry = verified.entries.get(file.path);
    if (!entry) throw invalid(`skills bundle is missing ${file.path}`);
    const target = join(staging, ...file.path.split("/"));
    await mkdir(dirname(target), { recursive: true, mode: 0o700 });
    const handle = await open(target, "wx", 0o600);
    try {
      await handle.writeFile(entry.data);
      await handle.sync();
    } finally {
      await handle.close();
    }
  }

  const manifestHandle = await open(join(staging, INSTALLED_MANIFEST_NAME), "wx", 0o600);
  try {
    await manifestHandle.writeFile(`${JSON.stringify(installedManifest, null, 2)}\n`, "utf8");
    await manifestHandle.sync();
  } finally {
    await manifestHandle.close();
  }
}

async function swapStagingIntoPlace(
  staging: string,
  outPath: string,
  existing: ExistingDestination
): Promise<void> {
  if (!existing.exists) {
    await rename(staging, outPath);
    return;
  }

  if (existing.empty) {
    await rmdir(outPath);
    try {
      await rename(staging, outPath);
    } catch (error) {
      await mkdir(outPath, { mode: 0o700 }).catch(() => {});
      throw error;
    }
    return;
  }

  const backup = `${outPath}.old-${process.pid}-${randomBytes(8).toString("hex")}`;
  await rename(outPath, backup);
  try {
    await rename(staging, outPath);
  } catch (error) {
    await rename(backup, outPath).catch(() => {});
    throw error;
  }
  await rm(backup, { recursive: true, force: true }).catch(() => {});
}

export async function pullSkills(options: PullSkillsOptions): Promise<PullSkillsData> {
  const cliVersion = options.cliVersion ?? readCliVersion();
  const outPath = resolve(options.out);
  const update = options.update === true;

  let loaded: LoadedSkillsBundle;
  if (options.offline === true) {
    loaded = await loadBaselineBundle(options.revision);
  } else {
    const { baseUrl } = resolveSkillsBaseUrl({
      ...(options.skillsBaseUrl !== undefined ? { flag: options.skillsBaseUrl } : {}),
      ...(options.env !== undefined ? { env: options.env } : {}),
    });
    loaded = await loadRemoteBundle(baseUrl, options.revision);
  }

  const verified = verifySkillsBundle(loaded.manifest, loaded.bundle, {
    cliVersion,
    ...(options.revision !== undefined ? { expectedRevision: options.revision } : {}),
  });

  const existing = await inspectDestination(outPath, update);
  if (existing.exists && !existing.empty && verified.manifest.revision < existing.managedRevision) {
    throw new CliError(
      "REVISION_MISMATCH",
      `Refusing to downgrade skills from revision ${existing.managedRevision} to ${verified.manifest.revision}`,
      { installed: existing.managedRevision, requested: verified.manifest.revision }
    );
  }

  const parent = dirname(outPath);
  try {
    const parentInfo = await stat(parent);
    if (!parentInfo.isDirectory()) {
      throw invalid("Skill output parent is not a directory");
    }
  } catch (error) {
    if (error instanceof CliError) throw error;
    if ((error as NodeJS.ErrnoException).code === "ENOENT") {
      throw invalid("Skill output parent directory does not exist");
    }
    throw error;
  }

  const staging = join(
    parent,
    `.${basename(outPath)}.${process.pid}.${randomBytes(8).toString("hex")}.tmp`
  );
  try {
    await writeStagingTree(staging, verified, loaded);
    await swapStagingIntoPlace(staging, outPath, existing);
  } catch (error) {
    await rm(staging, { recursive: true, force: true }).catch(() => {});
    throw error;
  }

  return {
    source: loaded.source,
    revision: verified.manifest.revision,
    minCliVersion: verified.manifest.minCliVersion,
    out: options.out,
    bytes: verified.totalBytes,
    bundle: {
      sha256: verified.manifest.bundle.sha256,
      size: verified.manifest.bundle.size,
    },
    manifestSha256: sha256Buffer(loaded.manifestBytes),
    files: verified.files.map(file => ({ path: file.path, sha256: file.sha256 })),
  };
}