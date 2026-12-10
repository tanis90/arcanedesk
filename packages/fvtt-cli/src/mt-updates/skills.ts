import { lstat, readFile, readdir } from "node:fs/promises";
import { join, resolve } from "node:path";
import { CliError } from "../errors.js";
import { readCliVersion } from "../mt-skills/baseline.js";
import {
  MAX_BUNDLE_BYTES,
  MAX_MANIFEST_BYTES,
  MAX_POINTER_BYTES,
  parseSkillManifest,
  parseSkillPointer,
  verifySkillsBundle,
} from "../mt-skills/bundle.js";
import { fetchBytes, fetchText } from "../mt-skills/fetch.js";
import { resolveSkillsDirectory } from "../mt-skills/paths.js";
import { INSTALLED_MANIFEST_NAME, pullSkills } from "../mt-skills/pull.js";
import { resolveSkillsBaseUrl } from "../mt-skills/region.js";

export interface SkillsDestination {
  out: string;
  exists: boolean;
  empty: boolean;
  managedRevision: number | null;
}

export interface SkillsUpdatePlan {
  out: string;
  source: "remote" | "baseline";
  revision: number;
  previousRevision: number | null;
  managed: boolean;
  update: boolean;
  minCliVersion: string;
  bundle: { sha256: string; size: number };
  files: number;
  baseUrl: string;
}

export interface SkillsUpdateReport {
  dryRun: boolean;
  out: string;
  source: "remote" | "baseline";
  revision: number;
  previousRevision: number | null;
  managed: boolean;
  update: boolean;
  updated: boolean;
  minCliVersion: string;
  bundle: { sha256: string; size: number };
  files: number;
}

export interface SkillsUpdateOptions {
  out?: string;
  revision?: number;
  dryRun?: boolean;
  env?: Record<string, string | undefined>;
  cliVersion?: string;
}

function invalid(message: string, details?: unknown): CliError {
  return new CliError("INPUT_INVALID", message, details);
}

export function defaultSkillsDirectory(
  env: Record<string, string | undefined> = process.env
): string {
  return resolveSkillsDirectory(env);
}

export function resolveSkillsOut(
  out: string | undefined,
  env: Record<string, string | undefined> = process.env
): string {
  return resolve(out ?? defaultSkillsDirectory(env));
}

export async function readInstalledSkillsRevision(out: string): Promise<number | null> {
  let text: string;
  try {
    text = await readFile(join(out, INSTALLED_MANIFEST_NAME), "utf8");
  } catch (error) {
    if ((error as NodeJS.ErrnoException).code === "ENOENT") return null;
    throw error;
  }
  let parsed: unknown;
  try {
    parsed = JSON.parse(text);
  } catch {
    throw invalid(`Skill output directory is not managed by skill pull: ${out}`, { out });
  }
  if (!parsed || typeof parsed !== "object" || Array.isArray(parsed)) {
    throw invalid(`Skill output directory is not managed by skill pull: ${out}`, { out });
  }
  const record = parsed as Record<string, unknown>;
  if (
    record.schemaVersion !== 1 ||
    !Number.isSafeInteger(record.revision) ||
    (record.revision as number) < 1
  ) {
    throw invalid(`Skill output directory is not managed by skill pull: ${out}`, { out });
  }
  return record.revision as number;
}

export async function inspectSkillsDestination(out: string): Promise<SkillsDestination> {
  let info;
  try {
    info = await lstat(out);
  } catch (error) {
    if ((error as NodeJS.ErrnoException).code !== "ENOENT") throw error;
    return { out, exists: false, empty: false, managedRevision: null };
  }

  if (!info.isDirectory()) {
    throw new CliError("OUTPUT_FILE_EXISTS", "Skill output path already exists and is not a directory", {
      out,
    });
  }
  const entries = await readdir(out);
  if (entries.length === 0) {
    return { out, exists: true, empty: true, managedRevision: null };
  }
  const managedRevision = await readInstalledSkillsRevision(out);
  if (managedRevision === null) {
    throw new CliError(
      "OUTPUT_FILE_EXISTS",
      "Skill output directory is not empty and is not managed by skill pull",
      { out }
    );
  }
  return { out, exists: true, empty: false, managedRevision };
}

interface LoadedPlanBundle {
  source: "remote" | "baseline";
  revision: number;
  minCliVersion: string;
  bundleSha256: string;
  bundleSize: number;
  files: number;
}

async function loadRemotePlan(
  baseUrl: string,
  requestedRevision: number | undefined,
  cliVersion: string
): Promise<LoadedPlanBundle> {
  let revision = requestedRevision;
  if (revision === undefined) {
    const pointer = parseSkillPointer(
      await fetchText(`${baseUrl}/latest.json`, MAX_POINTER_BYTES)
    );
    revision = pointer.revision;
  }
  const manifest = parseSkillManifest(
    (await fetchBytes(`${baseUrl}/${revision}/manifest.json`, MAX_MANIFEST_BYTES)).toString("utf8")
  );
  if (manifest.revision !== revision) {
    throw new CliError(
      "REVISION_MISMATCH",
      `Skills manifest revision ${manifest.revision} does not match requested revision ${revision}`,
      { expected: revision, actual: manifest.revision }
    );
  }
  const bundle = await fetchBytes(`${baseUrl}/${revision}/bundle.tar.gz`, MAX_BUNDLE_BYTES);
  const verified = verifySkillsBundle(manifest, bundle, {
    cliVersion,
    expectedRevision: revision,
  });
  return {
    source: "remote",
    revision: verified.manifest.revision,
    minCliVersion: verified.manifest.minCliVersion,
    bundleSha256: verified.manifest.bundle.sha256,
    bundleSize: verified.manifest.bundle.size,
    files: verified.files.length,
  };
}

export async function planSkillsUpdate(
  options: SkillsUpdateOptions = {}
): Promise<SkillsUpdatePlan> {
  const env = options.env ?? process.env;
  const out = resolveSkillsOut(options.out, env);
  const cliVersion = options.cliVersion ?? readCliVersion();
  const destination = await inspectSkillsDestination(out);
  const update = destination.exists && !destination.empty;
  if (destination.managedRevision !== null && options.revision !== undefined) {
    if (options.revision < destination.managedRevision) {
      throw new CliError(
        "REVISION_MISMATCH",
        `Refusing to downgrade skills from revision ${destination.managedRevision} to ${options.revision}`,
        { installed: destination.managedRevision, requested: options.revision }
      );
    }
  }

  const { baseUrl } = resolveSkillsBaseUrl({ env });
  const loaded = await loadRemotePlan(baseUrl, options.revision, cliVersion);
  if (destination.managedRevision !== null && loaded.revision < destination.managedRevision) {
    throw new CliError(
      "REVISION_MISMATCH",
      `Refusing to downgrade skills from revision ${destination.managedRevision} to ${loaded.revision}`,
      { installed: destination.managedRevision, requested: loaded.revision }
    );
  }

  return {
    out,
    source: loaded.source,
    revision: loaded.revision,
    previousRevision: destination.managedRevision,
    managed: destination.managedRevision !== null,
    update,
    minCliVersion: loaded.minCliVersion,
    bundle: { sha256: loaded.bundleSha256, size: loaded.bundleSize },
    files: loaded.files,
    baseUrl,
  };
}

export async function applySkillsUpdate(
  options: SkillsUpdateOptions = {}
): Promise<SkillsUpdateReport> {
  const env = options.env ?? process.env;
  const out = resolveSkillsOut(options.out, env);
  const destination = await inspectSkillsDestination(out);
  const update = destination.exists && !destination.empty;

  const data = await pullSkills({
    out,
    ...(options.revision !== undefined ? { revision: options.revision } : {}),
    update,
    env,
  });

  const previousRevision = destination.managedRevision;
  return {
    dryRun: false,
    out,
    source: data.source,
    revision: data.revision,
    previousRevision,
    managed: previousRevision !== null,
    update,
    updated: previousRevision === null || data.revision > previousRevision,
    minCliVersion: data.minCliVersion,
    bundle: data.bundle,
    files: data.files.length,
  };
}