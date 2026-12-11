#!/usr/bin/env node

import { createHash, randomBytes } from "node:crypto";
import { join, resolve } from "node:path";
import { fileURLToPath } from "node:url";
import { SkillHubError } from "./errors.js";
import { operations } from "./operations.js";

export const SKILL_HUB_SOURCE = "@arcanedesk-cli/skill-hub";
export const LEGACY_SKILL_HUB_SOURCE = "@arcanedesk-cli/cli/skill-hub";
export const SKILL_HUB_MANIFEST_NAME = ".arcane-fvtt-install.json";
export const SKILL_HUB_SLUGS = ["arcane-fvtt-setup", "arcane-fvtt-router"];

const PACKAGE_ROOT = fileURLToPath(new URL("..", import.meta.url));
const MAX_SKILL_BYTES = 256 * 1024;
const MAX_MANIFEST_BYTES = 16 * 1024;
const VERSION_PATTERN = /^\d+\.\d+\.\d+$/;
const SHA256_PATTERN = /^[a-f0-9]{64}$/;

function invalid(message, details) {
  return new SkillHubError("INPUT_INVALID", message, details);
}

function conflict(message, details) {
  return new SkillHubError("OUTPUT_FILE_EXISTS", message, details);
}

function sourceInvalid(message, details) {
  return new SkillHubError("SKILL_HUB_INVALID", message, details);
}

export function sha256Buffer(bytes) {
  return createHash("sha256").update(bytes).digest("hex");
}

function parseFrontmatter(text, slug) {
  const normalized = text.replace(/^\uFEFF/, "");
  const match = /^---\r?\n([\s\S]*?)\r?\n---(?:\r?\n|$)/.exec(normalized);
  if (!match) {
    throw sourceInvalid(`${slug}/SKILL.md has no YAML frontmatter`);
  }

  const fields = new Map();
  for (const line of match[1].split(/\r?\n/)) {
    if (line.length === 0 || /^\s/.test(line) || line.startsWith("#")) continue;
    const pair = /^([A-Za-z0-9_-]+)\s*:\s*(.*?)\s*$/.exec(line);
    if (!pair) continue;
    const value = pair[2];
    const unquoted =
      value.length >= 2 &&
      ((value.startsWith('"') && value.endsWith('"')) ||
        (value.startsWith("'") && value.endsWith("'")));
    fields.set(pair[1], unquoted ? value.slice(1, -1) : value);
  }

  const name = fields.get("name");
  const declaredSlug = fields.get("slug");
  const displayName = fields.get("displayName");
  const description = fields.get("description");
  const version = fields.get("version");
  if (name !== slug) {
    throw sourceInvalid(`${slug}/SKILL.md frontmatter name must be "${slug}"`, { name });
  }
  if (declaredSlug !== slug) {
    throw sourceInvalid(`${slug}/SKILL.md frontmatter slug must be "${slug}"`, {
      slug: declaredSlug,
    });
  }
  if (typeof displayName !== "string" || displayName.trim().length === 0) {
    throw sourceInvalid(`${slug}/SKILL.md frontmatter displayName is required`);
  }
  if (typeof description !== "string" || description.trim().length === 0) {
    throw sourceInvalid(`${slug}/SKILL.md frontmatter description is required`);
  }
  if (typeof version !== "string" || !VERSION_PATTERN.test(version)) {
    throw sourceInvalid(`${slug}/SKILL.md frontmatter version must be a three-part version`, {
      version,
    });
  }
  return { name, version };
}

async function readPackageVersion(packageRoot) {
  const packagePath = join(packageRoot, "package.json");
  let bytes;
  try {
    bytes = await operations.readFile(packagePath);
  } catch (error) {
    if (error?.code === "ENOENT") {
      throw sourceInvalid("The skill-hub package is missing package.json", {
        path: "package.json",
      });
    }
    throw error;
  }
  let parsed;
  try {
    parsed = JSON.parse(bytes.toString("utf8"));
  } catch {
    throw sourceInvalid("The skill-hub package.json is not valid JSON");
  }
  if (
    !parsed ||
    typeof parsed !== "object" ||
    parsed.name !== SKILL_HUB_SOURCE ||
    typeof parsed.version !== "string" ||
    !VERSION_PATTERN.test(parsed.version)
  ) {
    throw sourceInvalid("The skill-hub package.json has an invalid name or version", {
      name: parsed?.name,
      version: parsed?.version,
    });
  }
  return parsed.version;
}

async function loadSkill(packageRoot, slug, sourceVersion) {
  const relative = `skills/${slug}/SKILL.md`;
  const filePath = join(packageRoot, "skills", slug, "SKILL.md");
  let info;
  try {
    info = await operations.lstat(filePath);
  } catch (error) {
    if (error?.code === "ENOENT") {
      throw sourceInvalid(`The skill-hub package is missing ${relative}`, { path: relative });
    }
    throw error;
  }
  if (!info.isFile() || info.isSymbolicLink()) {
    throw sourceInvalid(`${relative} is not a regular file`);
  }
  if (info.size > MAX_SKILL_BYTES) {
    throw sourceInvalid(`${relative} exceeds ${MAX_SKILL_BYTES} bytes`);
  }

  const bytes = await operations.readFile(filePath);
  if (bytes.length > MAX_SKILL_BYTES) {
    throw sourceInvalid(`${relative} exceeds ${MAX_SKILL_BYTES} bytes`);
  }
  const { version } = parseFrontmatter(bytes.toString("utf8"), slug);
  return { slug, sourceVersion, bytes, sha256: sha256Buffer(bytes), skillVersion: version };
}

function parseInstallManifest(text, slug) {
  if (Buffer.byteLength(text, "utf8") > MAX_MANIFEST_BYTES) {
    throw invalid(`${SKILL_HUB_MANIFEST_NAME} exceeds ${MAX_MANIFEST_BYTES} bytes`);
  }
  let parsed;
  try {
    parsed = JSON.parse(text);
  } catch {
    throw invalid(`${SKILL_HUB_MANIFEST_NAME} is not valid JSON`, { slug });
  }
  if (!parsed || typeof parsed !== "object" || Array.isArray(parsed)) {
    throw invalid(`${SKILL_HUB_MANIFEST_NAME} must be a JSON object`, { slug });
  }
  if (parsed.schemaVersion !== 1) {
    throw invalid(`${SKILL_HUB_MANIFEST_NAME} schemaVersion must be 1`, { slug });
  }
  if (parsed.slug !== slug) {
    throw invalid(`${SKILL_HUB_MANIFEST_NAME} slug does not match its directory`, {
      slug,
      installedSlug: parsed.slug,
    });
  }
  if (parsed.source !== SKILL_HUB_SOURCE && parsed.source !== LEGACY_SKILL_HUB_SOURCE) {
    throw invalid(`${SKILL_HUB_MANIFEST_NAME} source is not recognized`, {
      slug,
      source: parsed.source,
    });
  }
  if (typeof parsed.sourceVersion !== "string" || !VERSION_PATTERN.test(parsed.sourceVersion)) {
    throw invalid(`${SKILL_HUB_MANIFEST_NAME} sourceVersion must be a three-part version`, {
      slug,
    });
  }
  if (typeof parsed.skillVersion !== "string" || !VERSION_PATTERN.test(parsed.skillVersion)) {
    throw invalid(`${SKILL_HUB_MANIFEST_NAME} skillVersion must be a three-part version`, {
      slug,
    });
  }
  if (typeof parsed.sha256 !== "string" || !SHA256_PATTERN.test(parsed.sha256)) {
    throw invalid(`${SKILL_HUB_MANIFEST_NAME} sha256 must be a lowercase SHA-256 digest`, {
      slug,
    });
  }

  return {
    schemaVersion: 1,
    slug,
    source: parsed.source,
    sourceVersion: parsed.sourceVersion,
    skillVersion: parsed.skillVersion,
    sha256: parsed.sha256,
  };
}

async function listRelativeFiles(root) {
  const files = [];
  const walk = async (directory, prefix) => {
    for (const entry of await operations.readdir(directory, { withFileTypes: true })) {
      const relative = prefix.length > 0 ? `${prefix}/${entry.name}` : entry.name;
      const absolute = join(directory, entry.name);
      if (entry.isSymbolicLink()) {
        throw invalid("Skill directory contains a symbolic link", { path: relative });
      }
      if (entry.isDirectory()) {
        await walk(absolute, relative);
      } else if (entry.isFile()) {
        files.push(relative);
      } else {
        throw invalid("Skill directory contains a non-regular entry", { path: relative });
      }
    }
  };
  await walk(root, "");
  files.sort();
  return files;
}

async function inspectTarget(targetPath, slug) {
  let info;
  try {
    info = await operations.lstat(targetPath);
  } catch (error) {
    if (error?.code === "ENOENT") return { kind: "absent" };
    throw error;
  }

  if (!info.isDirectory() || info.isSymbolicLink()) {
    throw conflict("Install target already exists and is not a directory", { slug });
  }
  const entries = await operations.readdir(targetPath);
  if (entries.length === 0) return { kind: "empty" };

  const manifestPath = join(targetPath, SKILL_HUB_MANIFEST_NAME);
  let manifestInfo;
  try {
    manifestInfo = await operations.lstat(manifestPath);
  } catch (error) {
    if (error?.code === "ENOENT") {
      throw conflict("Install target already contains files but has no Arcane install manifest", {
        slug,
        manifest: SKILL_HUB_MANIFEST_NAME,
      });
    }
    throw error;
  }
  if (!manifestInfo.isFile() || manifestInfo.isSymbolicLink()) {
    throw invalid(`${SKILL_HUB_MANIFEST_NAME} is not a regular file`, { slug });
  }
  if (manifestInfo.size > MAX_MANIFEST_BYTES) {
    throw invalid(`${SKILL_HUB_MANIFEST_NAME} exceeds ${MAX_MANIFEST_BYTES} bytes`, { slug });
  }

  const manifest = parseInstallManifest(
    await operations.readFile(manifestPath, "utf8"),
    slug
  );
  const present = await listRelativeFiles(targetPath);
  const presentSet = new Set(present);
  const expected = new Set(["SKILL.md", SKILL_HUB_MANIFEST_NAME]);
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
  const skillInfo = await operations.lstat(skillPath);
  if (!skillInfo.isFile() || skillInfo.isSymbolicLink()) {
    throw invalid("Installed SKILL.md is not a regular file", { slug });
  }
  const actualSha256 = sha256Buffer(await operations.readFile(skillPath));
  if (actualSha256 !== manifest.sha256) {
    throw invalid("Installed SKILL.md was modified after installation; refusing to replace it", {
      slug,
      expected: manifest.sha256,
      actual: actualSha256,
    });
  }
  let version;
  try {
    version = parseFrontmatter(
      (await operations.readFile(skillPath)).toString("utf8"),
      slug
    ).version;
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

async function inspectOutRoot(outPath, label) {
  let info;
  try {
    info = await operations.lstat(outPath);
  } catch (error) {
    if (error?.code === "ENOENT") return { exists: false };
    throw error;
  }
  if (!info.isDirectory() || info.isSymbolicLink()) {
    throw conflict("Skill install output path exists and is not a directory", { out: label });
  }
  return { exists: true };
}

function planSkills(sources, states, outPath, options) {
  const planned = [];
  let managedCount = 0;

  for (const source of sources) {
    const previous = states.get(source.slug);
    const targetPath = join(outPath, source.slug);
    if (previous.kind === "managed") {
      managedCount += 1;
      const manifest = previous.manifest;
      const legacy = manifest.source === LEGACY_SKILL_HUB_SOURCE;
      if (legacy) {
        if (!options.update) {
          throw invalid(
            `${source.slug} was installed by the legacy CLI skill hub; `
              + "rerun with --update to migrate it to @arcanedesk-cli/skill-hub",
            {
              slug: source.slug,
              installedSource: manifest.source,
              installedSourceVersion: manifest.sourceVersion,
              sourceVersion: source.sourceVersion,
            }
          );
        }
        planned.push({ source, targetPath, previous, action: "update" });
        continue;
      }
      const same =
        manifest.sourceVersion === source.sourceVersion &&
        manifest.sha256 === source.sha256;
      if (same) {
        planned.push({ source, targetPath, previous, action: "none" });
        continue;
      }
      if (!options.update) {
        throw invalid(
          `${source.slug} is already installed at skill-hub ${manifest.sourceVersion}; `
            + "rerun with --update to replace it",
          {
            slug: source.slug,
            installedSourceVersion: manifest.sourceVersion,
            sourceVersion: source.sourceVersion,
            installedSha256: manifest.sha256,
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

function statusFor(action, planOnly) {
  if (action === "none") return "unchanged";
  if (planOnly) return action === "update" ? "would-update" : "would-install";
  return action === "update" ? "updated" : "installed";
}

async function writeStagedSkill(stagingRoot, source) {
  const directory = join(stagingRoot, source.slug);
  await operations.mkdir(directory, { mode: 0o700 });
  const skillHandle = await operations.open(join(directory, "SKILL.md"), "wx", 0o600);
  try {
    await skillHandle.writeFile(source.bytes);
    await skillHandle.sync();
  } finally {
    await skillHandle.close();
  }
  const manifest = {
    schemaVersion: 1,
    slug: source.slug,
    source: SKILL_HUB_SOURCE,
    sourceVersion: source.sourceVersion,
    skillVersion: source.skillVersion,
    sha256: source.sha256,
  };
  const manifestHandle = await operations.open(
    join(directory, SKILL_HUB_MANIFEST_NAME),
    "wx",
    0o600
  );
  try {
    await manifestHandle.writeFile(`${JSON.stringify(manifest, null, 2)}\n`, "utf8");
    await manifestHandle.sync();
  } finally {
    await manifestHandle.close();
  }
}

async function commitChanges(outPath, changes, stagingRoot) {
  const suffix = `${process.pid}-${randomBytes(8).toString("hex")}`;
  const backupRoot = join(outPath, `.arcane-fvtt-install-${suffix}.bak`);
  const backups = new Map();
  const placed = [];
  let backupCreated = false;

  const rollback = async () => {
    let restored = true;
    for (const slug of [...placed].reverse()) {
      try {
        await operations.rm(join(outPath, slug), { recursive: true, force: true });
      } catch {
        restored = false;
      }
    }
    for (const [slug, backupPath] of [...backups.entries()].reverse()) {
      try {
        await operations.rename(backupPath, join(outPath, slug));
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
        await operations.mkdir(backupRoot, { mode: 0o700 });
        backupCreated = true;
      }
      const backupPath = join(backupRoot, change.source.slug);
      await operations.rename(change.targetPath, backupPath);
      backups.set(change.source.slug, backupPath);
    }

    for (const change of changes) {
      await operations.rename(join(stagingRoot, change.source.slug), change.targetPath);
      placed.push(change.source.slug);
    }
  } catch (error) {
    const restored = await rollback();
    if (!restored) {
      await operations.rm(stagingRoot, { recursive: true, force: true }).catch(() => {});
      throw new SkillHubError(
        "INPUT_INVALID",
        "Skill installation failed and the previous installs could not be fully restored",
        {
          backup: backupRoot,
          cause: error instanceof Error ? error.message : String(error),
        }
      );
    }
    if (backupCreated) {
      await operations.rm(backupRoot, { recursive: true, force: true }).catch(() => {});
    }
    throw error;
  }

  if (backupCreated) {
    await operations.rm(backupRoot, { recursive: true, force: true }).catch(() => {});
  }
  await operations.rm(stagingRoot, { recursive: true, force: true }).catch(() => {});
}

export async function installSkills(options) {
  const packageRoot = options.packageRoot ?? PACKAGE_ROOT;
  const sourceVersion = options.sourceVersion ?? (await readPackageVersion(packageRoot));
  if (!VERSION_PATTERN.test(sourceVersion)) {
    throw sourceInvalid("skill-hub version is not a three-part version", {
      version: sourceVersion,
    });
  }
  if (typeof options.out !== "string" || options.out.trim().length === 0) {
    throw invalid("--out must be a non-empty directory path");
  }

  const outPath = resolve(options.out);
  const update = options.update === true;
  const explicitDryRun = options.dryRun === true;

  const sources = [];
  for (const slug of SKILL_HUB_SLUGS) {
    sources.push(await loadSkill(packageRoot, slug, sourceVersion));
  }

  const out = await inspectOutRoot(outPath, options.out);
  const states = new Map();
  for (const slug of SKILL_HUB_SLUGS) {
    states.set(
      slug,
      out.exists ? await inspectTarget(join(outPath, slug), slug) : { kind: "absent" }
    );
  }

  const planned = planSkills(sources, states, outPath, { update, out: options.out });
  const changed = planned.some(skill => skill.action !== "none");
  const requiresConfirmation = changed && options.yes !== true;
  const planOnly = explicitDryRun || requiresConfirmation;

  if (!planOnly && changed) {
    await operations.mkdir(outPath, { recursive: true, mode: 0o700 });
    const stagingRoot = join(
      outPath,
      `.arcane-fvtt-install-${process.pid}-${randomBytes(8).toString("hex")}.tmp`
    );
    const changes = planned.filter(skill => skill.action !== "none");
    try {
      await operations.mkdir(stagingRoot, { mode: 0o700 });
      for (const change of changes) {
        await writeStagedSkill(stagingRoot, change.source);
      }
      await commitChanges(outPath, changes, stagingRoot);
    } catch (error) {
      await operations.rm(stagingRoot, { recursive: true, force: true }).catch(() => {});
      if (!out.exists) await operations.rmdir(outPath).catch(() => {});
      throw error;
    }
  }

  const skills = planned.map(skill => ({
    slug: skill.source.slug,
    path: join(options.out, skill.source.slug),
    status: statusFor(skill.action, planOnly),
    skillVersion: skill.source.skillVersion,
    sourceVersion: skill.source.sourceVersion,
    sha256: skill.source.sha256,
  }));

  return {
    source: SKILL_HUB_SOURCE,
    sourceVersion,
    out: options.out,
    dryRun: planOnly,
    changed,
    requiresConfirmation,
    skills,
  };
}