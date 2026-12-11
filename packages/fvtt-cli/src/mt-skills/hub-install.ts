import { randomBytes } from "node:crypto";
import { lstat, mkdir, open, readFile, readdir, rename, rm, rmdir } from "node:fs/promises";
import { join, resolve } from "node:path";
import { CliError } from "../errors.js";
import { CLI_PACKAGE_ROOT, readCliVersion } from "./baseline.js";
import { sha256Buffer } from "./bundle.js";
import { listRelativeFiles } from "./installed.js";

export const HUB_INSTALL_SOURCE = "@arcanedesk-cli/cli/skill-hub";
export const HUB_INSTALL_MANIFEST_NAME = ".arcane-fvtt-install.json";
export const HUB_SKILL_SLUGS = ["arcane-fvtt-setup", "arcane-fvtt-router"] as const;

export type HubSkillSlug = (typeof HUB_SKILL_SLUGS)[number];
export type HubSkillStatus =
  | "installed"
  | "updated"
  | "unchanged"
  | "would-install"
  | "would-update";

const MAX_SKILL_BYTES = 256 * 1024;
const MAX_INSTALL_MANIFEST_BYTES = 16 * 1024;
const VERSION_PATTERN = /^\d+\.\d+\.\d+$/;
const SHA256_PATTERN = /^[a-f0-9]{64}$/;

export interface InstallHubSkillsOptions {
  out: string;
  dryRun?: boolean;
  yes?: boolean;
  update?: boolean;
  cliVersion?: string;
  cliPackageRoot?: string;
}

export interface InstalledHubSkill {
  slug: HubSkillSlug;
  path: string;
  status: HubSkillStatus;
  skillVersion: string;
  sourceVersion: string;
  sha256: string;
}

export interface InstallHubSkillsData {
  source: typeof HUB_INSTALL_SOURCE;
  sourceVersion: string;
  out: string;
  dryRun: boolean;
  changed: boolean;
  requiresConfirmation: boolean;
  skills: InstalledHubSkill[];
}

interface HubInstallManifest {
  schemaVersion: 1;
  slug: HubSkillSlug;
  source: typeof HUB_INSTALL_SOURCE;
  sourceVersion: string;
  skillVersion: string;
  sha256: string;
}

interface LoadedHubSkill {
  slug: HubSkillSlug;
  sourceVersion: string;
  bytes: Buffer;
  sha256: string;
  skillVersion: string;
}

type TargetState =
  | { kind: "absent" }
  | { kind: "empty" }
  | { kind: "managed"; manifest: HubInstallManifest };

interface PlannedSkill {
  source: LoadedHubSkill;
  targetPath: string;
  previous: TargetState;
  action: "install" | "update" | "none";
}

function invalid(message: string, details?: unknown): CliError {
  return new CliError("INPUT_INVALID", message, details);
}

function conflict(message: string, details?: unknown): CliError {
  return new CliError("OUTPUT_FILE_EXISTS", message, details);
}

function sourceInvalid(message: string, details?: unknown): CliError {
  return new CliError("SKILL_HUB_INVALID", message, details);
}

function parseFrontmatter(text: string, slug: HubSkillSlug): { name: string; version: string } {
  const normalized = text.replace(/^\uFEFF/, "");
  const match = /^---\r?\n([\s\S]*?)\r?\n---(?:\r?\n|$)/.exec(normalized);
  if (!match) {
    throw sourceInvalid(`${slug}/SKILL.md has no YAML frontmatter`);
  }

  const fields = new Map<string, string>();
  for (const line of match[1]!.split(/\r?\n/)) {
    if (line.length === 0 || /^\s/.test(line) || line.startsWith("#")) continue;
    const pair = /^([A-Za-z0-9_-]+)\s*:\s*(.*?)\s*$/.exec(line);
    if (!pair) continue;
    const value = pair[2]!;
    const unquoted =
      value.length >= 2 &&
      ((value.startsWith('"') && value.endsWith('"')) ||
        (value.startsWith("'") && value.endsWith("'")));
    fields.set(pair[1]!, unquoted ? value.slice(1, -1) : value);
  }

  const name = fields.get("name");
  const declaredSlug = fields.get("slug");
  const version = fields.get("version");
  if (name !== slug) {
    throw sourceInvalid(`${slug}/SKILL.md frontmatter name must be "${slug}"`, { name });
  }
  if (declaredSlug !== slug) {
    throw sourceInvalid(`${slug}/SKILL.md frontmatter slug must be "${slug}"`, {
      slug: declaredSlug,
    });
  }
  if (typeof version !== "string" || !VERSION_PATTERN.test(version)) {
    throw sourceInvalid(`${slug}/SKILL.md frontmatter version must be a three-part version`, {
      version,
    });
  }
  return { name, version };
}

async function loadHubSkill(
  root: string,
  slug: HubSkillSlug,
  sourceVersion: string
): Promise<LoadedHubSkill> {
  const filePath = join(root, "skill-hub", slug, "SKILL.md");
  let info;
  try {
    info = await lstat(filePath);
  } catch (error) {
    if ((error as NodeJS.ErrnoException).code === "ENOENT") {
      throw sourceInvalid(`The CLI package is missing skill-hub/${slug}/SKILL.md`, {
        path: `skill-hub/${slug}/SKILL.md`,
      });
    }
    throw error;
  }
  if (!info.isFile() || info.isSymbolicLink()) {
    throw sourceInvalid(`skill-hub/${slug}/SKILL.md is not a regular file`);
  }
  if (info.size > MAX_SKILL_BYTES) {
    throw sourceInvalid(`skill-hub/${slug}/SKILL.md exceeds ${MAX_SKILL_BYTES} bytes`);
  }

  const bytes = await readFile(filePath);
  if (bytes.length > MAX_SKILL_BYTES) {
    throw sourceInvalid(`skill-hub/${slug}/SKILL.md exceeds ${MAX_SKILL_BYTES} bytes`);
  }
  const { version } = parseFrontmatter(bytes.toString("utf8"), slug);
  return { slug, sourceVersion, bytes, sha256: sha256Buffer(bytes), skillVersion: version };
}

function parseInstallManifest(text: string, slug: HubSkillSlug): HubInstallManifest {
  if (Buffer.byteLength(text, "utf8") > MAX_INSTALL_MANIFEST_BYTES) {
    throw invalid(`${HUB_INSTALL_MANIFEST_NAME} exceeds ${MAX_INSTALL_MANIFEST_BYTES} bytes`);
  }
  let parsed: unknown;
  try {
    parsed = JSON.parse(text);
  } catch {
    throw invalid(`${HUB_INSTALL_MANIFEST_NAME} is not valid JSON`, { slug });
  }
  if (!parsed || typeof parsed !== "object" || Array.isArray(parsed)) {
    throw invalid(`${HUB_INSTALL_MANIFEST_NAME} must be a JSON object`, { slug });
  }
  const record = parsed as Record<string, unknown>;
  if (record.schemaVersion !== 1) {
    throw invalid(`${HUB_INSTALL_MANIFEST_NAME} schemaVersion must be 1`, { slug });
  }
  if (record.slug !== slug) {
    throw invalid(`${HUB_INSTALL_MANIFEST_NAME} slug does not match its directory`, {
      slug,
      installedSlug: record.slug,
    });
  }
  if (record.source !== HUB_INSTALL_SOURCE) {
    throw invalid(`${HUB_INSTALL_MANIFEST_NAME} source is not ${HUB_INSTALL_SOURCE}`, { slug });
  }
  if (typeof record.sourceVersion !== "string" || !VERSION_PATTERN.test(record.sourceVersion)) {
    throw invalid(`${HUB_INSTALL_MANIFEST_NAME} sourceVersion must be a three-part version`, {
      slug,
    });
  }
  if (typeof record.skillVersion !== "string" || !VERSION_PATTERN.test(record.skillVersion)) {
    throw invalid(`${HUB_INSTALL_MANIFEST_NAME} skillVersion must be a three-part version`, {
      slug,
    });
  }
  if (typeof record.sha256 !== "string" || !SHA256_PATTERN.test(record.sha256)) {
    throw invalid(`${HUB_INSTALL_MANIFEST_NAME} sha256 must be a lowercase SHA-256 digest`, {
      slug,
    });
  }

  return {
    schemaVersion: 1,
    slug,
    source: HUB_INSTALL_SOURCE,
    sourceVersion: record.sourceVersion,
    skillVersion: record.skillVersion,
    sha256: record.sha256,
  };
}

async function inspectTarget(targetPath: string, slug: HubSkillSlug): Promise<TargetState> {
  let info;
  try {
    info = await lstat(targetPath);
  } catch (error) {
    if ((error as NodeJS.ErrnoException).code === "ENOENT") return { kind: "absent" };
    throw error;
  }

  if (!info.isDirectory() || info.isSymbolicLink()) {
    throw conflict("Install target already exists and is not a directory", { slug });
  }
  const entries = await readdir(targetPath);
  if (entries.length === 0) return { kind: "empty" };

  const manifestPath = join(targetPath, HUB_INSTALL_MANIFEST_NAME);
  let manifestInfo;
  try {
    manifestInfo = await lstat(manifestPath);
  } catch (error) {
    if ((error as NodeJS.ErrnoException).code === "ENOENT") {
      throw conflict(
        "Install target already contains files but has no Arcane install manifest",
        { slug, manifest: HUB_INSTALL_MANIFEST_NAME }
      );
    }
    throw error;
  }
  if (!manifestInfo.isFile() || manifestInfo.isSymbolicLink()) {
    throw invalid(`${HUB_INSTALL_MANIFEST_NAME} is not a regular file`, { slug });
  }
  if (manifestInfo.size > MAX_INSTALL_MANIFEST_BYTES) {
    throw invalid(`${HUB_INSTALL_MANIFEST_NAME} exceeds ${MAX_INSTALL_MANIFEST_BYTES} bytes`, {
      slug,
    });
  }

  const manifest = parseInstallManifest(await readFile(manifestPath, "utf8"), slug);
  const present = await listRelativeFiles(targetPath);
  const presentSet = new Set(present);
  const expected = new Set(["SKILL.md", HUB_INSTALL_MANIFEST_NAME]);
  for (const file of present) {
    if (!expected.has(file)) {
      throw invalid("Installed skill directory contains a file not managed by the installer", {
        slug,
        path: file,
      });
    }
  }
  for (const file of expected) {
    if (!presentSet.has(file)) {
      throw invalid("Installed skill directory is missing a managed file", { slug, path: file });
    }
  }

  const skillPath = join(targetPath, "SKILL.md");
  const skillInfo = await lstat(skillPath);
  if (!skillInfo.isFile() || skillInfo.isSymbolicLink()) {
    throw invalid("Installed SKILL.md is not a regular file", { slug });
  }
  const actualSha256 = sha256Buffer(await readFile(skillPath));
  if (actualSha256 !== manifest.sha256) {
    throw invalid("Installed SKILL.md was modified after installation; refusing to replace it", {
      slug,
      expected: manifest.sha256,
      actual: actualSha256,
    });
  }
  let version: string;
  try {
    version = parseFrontmatter((await readFile(skillPath)).toString("utf8"), slug).version;
  } catch (error) {
    throw invalid("Installed SKILL.md frontmatter is not valid", {
      slug,
      message: error instanceof Error ? error.message : String(error),
    });
  }
  if (version !== manifest.skillVersion) {
    throw invalid("Installed SKILL.md version does not match its manifest", {
      slug,
      expected: manifest.skillVersion,
      actual: version,
    });
  }

  return { kind: "managed", manifest };
}

async function inspectOutRoot(outPath: string, label: string): Promise<{ exists: boolean }> {
  let info;
  try {
    info = await lstat(outPath);
  } catch (error) {
    if ((error as NodeJS.ErrnoException).code === "ENOENT") return { exists: false };
    throw error;
  }
  if (!info.isDirectory() || info.isSymbolicLink()) {
    throw conflict("Skill install output path exists and is not a directory", { out: label });
  }
  return { exists: true };
}

function planSkills(
  sources: LoadedHubSkill[],
  states: Map<HubSkillSlug, TargetState>,
  outPath: string,
  options: { update: boolean; out: string }
): PlannedSkill[] {
  const planned: PlannedSkill[] = [];
  let managedCount = 0;

  for (const source of sources) {
    const previous = states.get(source.slug)!;
    const targetPath = join(outPath, source.slug);
    if (previous.kind === "managed") {
      managedCount += 1;
      const same =
        previous.manifest.sourceVersion === source.sourceVersion &&
        previous.manifest.sha256 === source.sha256;
      if (same) {
        planned.push({ source, targetPath, previous, action: "none" });
        continue;
      }
      if (!options.update) {
        throw invalid(
          `${source.slug} is already installed at CLI ${previous.manifest.sourceVersion}; `
            + "rerun with --update to replace it",
          {
            slug: source.slug,
            installedSourceVersion: previous.manifest.sourceVersion,
            sourceVersion: source.sourceVersion,
            installedSha256: previous.manifest.sha256,
            sha256: source.sha256,
          }
        );
      }
      planned.push({ source, targetPath, previous, action: "update" });
      continue;
    }

    planned.push({ source, targetPath, previous, action: "install" });
  }

  if (options.update && managedCount === 0) {
    throw invalid("--update requires an existing managed install created by this command", {
      out: options.out,
    });
  }
  return planned;
}

function statusFor(action: PlannedSkill["action"], planOnly: boolean): HubSkillStatus {
  if (action === "none") return "unchanged";
  if (planOnly) return action === "update" ? "would-update" : "would-install";
  return action === "update" ? "updated" : "installed";
}

async function writeStagedSkill(stagingRoot: string, source: LoadedHubSkill): Promise<void> {
  const directory = join(stagingRoot, source.slug);
  await mkdir(directory, { mode: 0o700 });
  const skillHandle = await open(join(directory, "SKILL.md"), "wx", 0o600);
  try {
    await skillHandle.writeFile(source.bytes);
    await skillHandle.sync();
  } finally {
    await skillHandle.close();
  }
  const manifest: HubInstallManifest = {
    schemaVersion: 1,
    slug: source.slug,
    source: HUB_INSTALL_SOURCE,
    sourceVersion: source.sourceVersion,
    skillVersion: source.skillVersion,
    sha256: source.sha256,
  };
  const manifestHandle = await open(join(directory, HUB_INSTALL_MANIFEST_NAME), "wx", 0o600);
  try {
    await manifestHandle.writeFile(`${JSON.stringify(manifest, null, 2)}\n`, "utf8");
    await manifestHandle.sync();
  } finally {
    await manifestHandle.close();
  }
}

async function commitChanges(
  outPath: string,
  changes: PlannedSkill[],
  stagingRoot: string
): Promise<void> {
  const suffix = `${process.pid}-${randomBytes(8).toString("hex")}`;
  const backupRoot = join(outPath, `.arcane-fvtt-install-${suffix}.bak`);
  const backups = new Map<HubSkillSlug, string>();
  const placed: HubSkillSlug[] = [];
  let backupCreated = false;

  const rollback = async (): Promise<boolean> => {
    let restored = true;
    for (const slug of [...placed].reverse()) {
      try {
        await rm(join(outPath, slug), { recursive: true, force: true });
      } catch {
        restored = false;
      }
    }
    for (const [slug, backupPath] of [...backups.entries()].reverse()) {
      try {
        await rename(backupPath, join(outPath, slug));
      } catch {
        restored = false;
      }
    }
    return restored;
  };

  try {
    for (const change of changes) {
      if (change.previous.kind === "absent") continue;
      if (!backupCreated) {
        await mkdir(backupRoot, { mode: 0o700 });
        backupCreated = true;
      }
      const backupPath = join(backupRoot, change.source.slug);
      await rename(change.targetPath, backupPath);
      backups.set(change.source.slug, backupPath);
    }

    for (const change of changes) {
      await rename(join(stagingRoot, change.source.slug), change.targetPath);
      placed.push(change.source.slug);
    }
  } catch (error) {
    const restored = await rollback();
    if (!restored) {
      await rm(stagingRoot, { recursive: true, force: true }).catch(() => {});
      throw new CliError(
        "INPUT_INVALID",
        "Skill installation failed and the previous installs could not be fully restored",
        {
          backup: backupRoot,
          cause: error instanceof Error ? error.message : String(error),
        }
      );
    }
    if (backupCreated) {
      await rm(backupRoot, { recursive: true, force: true }).catch(() => {});
    }
    throw error;
  }

  if (backupCreated) {
    await rm(backupRoot, { recursive: true, force: true }).catch(() => {});
  }
  await rm(stagingRoot, { recursive: true, force: true }).catch(() => {});
}

export async function installHubSkills(
  options: InstallHubSkillsOptions
): Promise<InstallHubSkillsData> {
  const cliVersion = options.cliVersion ?? readCliVersion();
  if (!VERSION_PATTERN.test(cliVersion)) {
    throw sourceInvalid("CLI version is not a three-part version", { version: cliVersion });
  }
  if (options.out.trim().length === 0) {
    throw invalid("--out must be a non-empty directory path");
  }
  const cliPackageRoot = options.cliPackageRoot ?? CLI_PACKAGE_ROOT;
  const outPath = resolve(options.out);
  const update = options.update === true;
  const explicitDryRun = options.dryRun === true;

  const sources = await Promise.all(
    HUB_SKILL_SLUGS.map(slug => loadHubSkill(cliPackageRoot, slug, cliVersion))
  );

  const out = await inspectOutRoot(outPath, options.out);
  const states = new Map<HubSkillSlug, TargetState>();
  for (const slug of HUB_SKILL_SLUGS) {
    states.set(slug, out.exists ? await inspectTarget(join(outPath, slug), slug) : { kind: "absent" });
  }

  const planned = planSkills(sources, states, outPath, { update, out: options.out });
  const changed = planned.some(skill => skill.action !== "none");
  const requiresConfirmation = changed && options.yes !== true;

  const planOnly = explicitDryRun || requiresConfirmation;

  if (!planOnly && changed) {
    await mkdir(outPath, { recursive: true, mode: 0o700 });
    const stagingRoot = join(
      outPath,
      `.arcane-fvtt-install-${process.pid}-${randomBytes(8).toString("hex")}.tmp`
    );
    const changes = planned.filter(skill => skill.action !== "none");
    try {
      await mkdir(stagingRoot, { mode: 0o700 });
      for (const change of changes) {
        await writeStagedSkill(stagingRoot, change.source);
      }
      await commitChanges(outPath, changes, stagingRoot);
    } catch (error) {
      await rm(stagingRoot, { recursive: true, force: true }).catch(() => {});
      if (!out.exists) await rmdir(outPath).catch(() => {});
      throw error;
    }
  }

  const skills: InstalledHubSkill[] = planned.map(skill => {
    const status = statusFor(skill.action, planOnly);
    return {
      slug: skill.source.slug,
      path: join(options.out, skill.source.slug),
      status,
      skillVersion: skill.source.skillVersion,
      sourceVersion: skill.source.sourceVersion,
      sha256: skill.source.sha256,
    };
  });

  return {
    source: HUB_INSTALL_SOURCE,
    sourceVersion: cliVersion,
    out: options.out,
    dryRun: planOnly,
    changed,
    requiresConfirmation,
    skills,
  };
}
