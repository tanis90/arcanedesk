#!/usr/bin/env node
/**
 * Deterministic compiler for the Single-Source Orthogonal Skill Architecture.
 *
 * Sources live in `skills-src/`:
 *   skills-src/domains/<domain>/SKILL.md            — 85% host-agnostic core (pitfalls, data
 *                                                      templates, recipes)
 *   skills-src/domains/<domain>/references/**       — shared reference docs
 *   skills-src/domains/<domain>/assets/**           — copied verbatim into every target
 *   skills-src/targets/desktop/<skill>/adapters.md  — Desktop-only operational layer
 *   skills-src/targets/cli/<skill>/adapters.md      — CLI-only operational layer
 *   skills-src/targets/<target>/manifest.json       — skill → domain composition
 *
 * Compilation:
 *   Each target skill is `<frontmatter from domain SKILL.md, name/description overridden>`
 *   followed by the domain core (frontmatter stripped) and then the adapter body.
 *   Shared `references/` are copied from every domain the skill includes; adapter-local
 *   `references/` files are copied on top (allowing target-specific overrides).
 *
 * Usage:
 *   node scripts/build-unified-skills.mjs [--target <desktop|cli>]           # write compiled targets
 *   node scripts/build-unified-skills.mjs --check [--target <desktop|cli>]   # verify targets are in sync (exit 1 on drift)
 */
import fs from "node:fs";
import path from "node:path";
import { fileURLToPath } from "node:url";

const repoRoot = path.resolve(path.dirname(fileURLToPath(import.meta.url)), "..");
const SRC_ROOT = path.join(repoRoot, "skills-src");
const TARGETS_ROOT = path.join(SRC_ROOT, "targets");
const DOMAINS_ROOT = path.join(SRC_ROOT, "domains");

/** Target output directories keyed by target id. */
const TARGET_OUTPUTS = {
  desktop: path.join(repoRoot, "apps", "desktop", "skills", "prep"),
  cli: path.join(repoRoot, "packages", "fvtt-cli", "skills"),
};

/**
 * Skill directories that keep large vendored trees (`references/**`, `scripts/**`,
 * `templates/**`, `node_modules/**`) in place under the target output root. For these
 * the compiler owns ONLY the generated `SKILL.md` (and any `references/` files explicitly
 * declared in the manifest), never the whole directory.
 */
const SKILL_MD_ONLY = new Set([
  "apps/desktop/skills/prep/arcane-module-reader",
  "apps/desktop/skills/prep/arcane-module-style-marking",
  "apps/desktop/skills/prep/arcane-module-to-fvtt",
  "apps/desktop/skills/prep/arcane-fvtt-mods",
  "apps/desktop/skills/prep/arcane-fvtt-setup",
]);

function toPosix(value) {
  return value.split(path.sep).join("/");
}

function readText(file) {
  return fs.readFileSync(file, "utf8").replace(/^\uFEFF/, "").replace(/\r\n/g, "\n");
}

function splitFrontmatter(text) {
  const match = /^---\n([\s\S]*?)\n---(?:\n|$)/.exec(text);
  if (!match) return { data: new Map(), body: text };
  const data = new Map();
  for (const line of match[1].split("\n")) {
    if (!line.trim() || /^\s/.test(line) || line.startsWith("#")) continue;
    const pair = /^([A-Za-z0-9_-]+)\s*:\s*(.*?)\s*$/.exec(line);
    if (!pair) continue;
    let value = pair[2];
    if (
      value.length >= 2 &&
      ((value.startsWith('"') && value.endsWith('"')) || (value.startsWith("'") && value.endsWith("'")))
    ) {
      value = value.slice(1, -1);
    }
    data.set(pair[1], value);
  }
  return { data, body: text.slice(match[0].length) };
}

function yamlValue(value) {
  const str = String(value ?? "");
  if (str.length === 0) return '""';
  // Quote only when needed to keep YAML unambiguous (plain hyphenated names stay bare).
  if (
    /:(?:\s|$)/.test(str) ||
    /^\s|\s$/.test(str) ||
    /^[#>{}[\]&*!|>'"%@`-]/.test(str)
  ) {
    return `"${str.replace(/\\/g, "\\\\").replace(/"/g, '\\"')}"`;
  }
  return str;
}

function buildFrontmatter(fields) {
  const lines = ["---"];
  for (const [key, value] of fields) {
    lines.push(`${key}: ${yamlValue(value)}`);
  }
  lines.push("---", "");
  return lines.join("\n");
}

function listFilesRecursive(root) {
  const out = [];
  if (!fs.existsSync(root)) return out;
  const visit = (dir) => {
    for (const entry of fs.readdirSync(dir, { withFileTypes: true }).sort((a, b) => a.name.localeCompare(b.name))) {
      const abs = path.join(dir, entry.name);
      if (entry.isDirectory()) visit(abs);
      else if (entry.isFile()) out.push(abs);
    }
  };
  visit(root);
  return out;
}

function loadDomain(domainId) {
  const dir = path.join(DOMAINS_ROOT, domainId);
  if (!fs.existsSync(dir)) {
    throw new Error(`skills-src/domains/${domainId} does not exist`);
  }
  const skillFile = path.join(dir, "SKILL.md");
  const raw = readText(skillFile);
  const { data, body } = splitFrontmatter(raw);
  return {
    id: domainId,
    dir,
    frontmatter: data,
    body: body.replace(/^\n+/, "").replace(/\n+$/, "\n"),
    referencesDir: path.join(dir, "references"),
    assetsDir: path.join(dir, "assets"),
  };
}

function loadTargetManifest(targetId) {
  const manifestPath = path.join(TARGETS_ROOT, targetId, "manifest.json");
  if (!fs.existsSync(manifestPath)) {
    throw new Error(`skills-src/targets/${targetId}/manifest.json is missing`);
  }
  return JSON.parse(readText(manifestPath));
}

function normaliseBlock(text) {
  return text.replace(/\r\n/g, "\n").replace(/^\n+/, "").replace(/\n+$/, "");
}

const CLI_LOCAL_FS_ONLY_SKILLS = new Set(["arcane-cli-fvtt-ops"]);
const CLI_COMMAND_TOP_LINE_BUDGET = 60;
const CLI_FILE_FLAG_TOP_LINE_BUDGET = 120;

function assertCliSkillStructure(name, domains, compiledText) {
  if (domains.length > 1 && !String(domains[0]).startsWith("cli-")) {
    throw new Error(
      `[build-unified-skills] CLI skill "${name}" must place its "cli-*" command domain first in manifest.json (got domains[0]="${domains[0]}")`
    );
  }
  if (CLI_LOCAL_FS_ONLY_SKILLS.has(name)) return;

  const lines = compiledText.split("\n");
  const topCmdWindow = lines.slice(0, CLI_COMMAND_TOP_LINE_BUDGET).join("\n");
  if (!/\barcanedesk-cli\s+[a-z0-9-]+/.test(topCmdWindow)) {
    throw new Error(
      `[build-unified-skills] CLI skill "${name}" must show concrete "arcanedesk-cli <subcommand>" syntax within the first ${CLI_COMMAND_TOP_LINE_BUDGET} lines`
    );
  }
  const topPayloadWindow = lines.slice(0, CLI_FILE_FLAG_TOP_LINE_BUDGET).join("\n");
  if (!/--(?:json-file|script-file)\b/.test(topPayloadWindow)) {
    throw new Error(
      `[build-unified-skills] CLI skill "${name}" must show "--json-file" or "--script-file" invocation syntax within the first ${CLI_FILE_FLAG_TOP_LINE_BUDGET} lines`
    );
  }
}

/**
 * Compute the full desired file map for one target: `relativePath -> Buffer`.
 * Relative paths are POSIX and relative to the target output root.
 */
export function compileTarget(targetId, manifest) {
  const files = new Map();
  const managedSkills = [];
  const seen = new Set();

  for (const entry of manifest.skills) {
    const name = entry.name;
    if (!name || !/^[a-z0-9][a-z0-9-]*$/.test(name)) {
      throw new Error(`invalid skill name in ${targetId} manifest: ${String(name)}`);
    }
    if (seen.has(name)) throw new Error(`duplicate skill in ${targetId} manifest: ${name}`);
    seen.add(name);
    managedSkills.push(name);

    const domains = Array.isArray(entry.domains) ? entry.domains : [entry.domain ?? entry.domains];
    const resolved = domains.map(loadDomain);
    const primary = resolved[0];

    const frontmatter = new Map();
    const nameField = entry.targetName ?? (targetId === "cli" ? name : name);
    frontmatter.set("name", nameField);
    const description = entry.description ?? primary.frontmatter.get("description") ?? "";
    if (description) frontmatter.set("description", description);
    for (const key of ["requires-cli", "license", "homepage", "version"]) {
      const value = entry[key] ?? primary.frontmatter.get(key);
      if (value) frontmatter.set(key, value);
    }

    const adapterFile = path.join(TARGETS_ROOT, targetId, name, "adapters.md");
    if (!fs.existsSync(adapterFile)) {
      throw new Error(`missing adapter: skills-src/targets/${targetId}/${name}/adapters.md`);
    }
    const adapterText = normaliseBlock(readText(adapterFile));

    const coreParts = resolved
      .map((domain) => normaliseBlock(domain.body))
      .filter((part) => part.length > 0);

    const bodyParts = [...coreParts];
    if (adapterText.length > 0) {
      bodyParts.push(
        `<!-- target adapter: ${targetId} -->\n\n${adapterText}`
      );
    }
    const compiled = `${buildFrontmatter(frontmatter)}\n${bodyParts.join("\n\n---\n\n")}\n`;
    if (targetId === "cli") {
      assertCliSkillStructure(name, domains, compiled);
    }
    files.set(`${name}/SKILL.md`, Buffer.from(compiled, "utf8"));

    const skillMdOnly = SKILL_MD_ONLY.has(toPosix(path.join("apps", "desktop", "skills", "prep", name)))
      || SKILL_MD_ONLY.has(toPosix(path.join("packages", "fvtt-cli", "skills", name)));

    // Shared references + assets from each domain, then explicit `assetDomains`
    // (copies domain `assets/**` without merging domain `SKILL.md`), then
    // adapter-local `references/` overrides.
    // For skill-md-only trees (large vendored references/scripts), the compiler
    // only owns SKILL.md plus explicitly declared `assetDomains` and adapter `references`.
    if (!skillMdOnly) {
      for (const domain of resolved) {
        for (const abs of listFilesRecursive(domain.referencesDir)) {
          const rel = toPosix(path.relative(domain.referencesDir, abs));
          files.set(`${name}/references/${rel}`, fs.readFileSync(abs));
        }
        for (const abs of listFilesRecursive(domain.assetsDir)) {
          const rel = toPosix(path.relative(domain.assetsDir, abs));
          files.set(`${name}/${rel}`, fs.readFileSync(abs));
        }
      }
    }
    const rawAssetDomains = entry.assetDomains ?? entry.assetsFrom ?? [];
    const assetDomains = Array.isArray(rawAssetDomains) ? rawAssetDomains : [rawAssetDomains];
    for (const assetDomainId of assetDomains) {
      const assetDomain = loadDomain(assetDomainId);
      for (const abs of listFilesRecursive(assetDomain.assetsDir)) {
        const rel = toPosix(path.relative(assetDomain.assetsDir, abs));
        files.set(`${name}/${rel}`, fs.readFileSync(abs));
      }
    }
    const adapterReferences = path.join(TARGETS_ROOT, targetId, name, "references");
    for (const abs of listFilesRecursive(adapterReferences)) {
      const rel = toPosix(path.relative(adapterReferences, abs));
      files.set(`${name}/references/${rel}`, fs.readFileSync(abs));
    }
  }

  return { files, managedSkills };
}

export function readManagedFiles(outputRoot, managedSkills, desiredFiles) {
  const existing = new Map();
  for (const skill of managedSkills) {
    const dir = path.join(outputRoot, skill);
    for (const abs of listFilesRecursive(dir)) {
      const rel = toPosix(path.relative(outputRoot, abs));
      const skillName = rel.split("/")[0];
      const skillMdOnly = SKILL_MD_ONLY.has(
        toPosix(path.join("apps", "desktop", "skills", "prep", skillName))
      ) || SKILL_MD_ONLY.has(toPosix(path.join("packages", "fvtt-cli", "skills", skillName)));
      // For skill-md-only trees only the generated SKILL.md (plus any explicit
      // adapter-owned reference files) is checked for drift; the vendored trees
      // under them are not owned by the compiler.
      if (skillMdOnly && rel !== `${skillName}/SKILL.md` && !desiredFiles?.has(rel)) continue;
      existing.set(rel, fs.readFileSync(abs));
    }
  }
  return existing;
}

export function diffTarget(targetId, manifest, outputRootOverride = null) {
  const outputRoot = outputRootOverride ?? TARGET_OUTPUTS[targetId];
  const { files, managedSkills } = compileTarget(targetId, manifest);
  const existing = readManagedFiles(outputRoot, managedSkills, files);
  const added = [];
  const changed = [];
  const removed = [];
  for (const [rel, buf] of files) {
    if (!existing.has(rel)) added.push(rel);
    else if (!existing.get(rel).equals(buf)) changed.push(rel);
  }
  for (const rel of existing.keys()) {
    if (!files.has(rel)) removed.push(rel);
  }
  added.sort();
  changed.sort();
  removed.sort();
  return { outputRoot, files, managedSkills, added, changed, removed };
}

function writeTarget(targetId, manifest) {
  const outputRoot = TARGET_OUTPUTS[targetId];
  const { files, managedSkills, added, changed, removed } = diffTarget(targetId, manifest);
  for (const rel of removed) {
    const abs = path.join(outputRoot, ...rel.split("/"));
    if (fs.existsSync(abs)) fs.rmSync(abs, { force: true });
  }
  // Remove empty directories left behind in managed skill dirs.
  for (const skill of managedSkills) {
    const dir = path.join(outputRoot, skill);
    pruneEmptyDirs(dir);
  }
  for (const [rel, buf] of files) {
    const abs = path.join(outputRoot, ...rel.split("/"));
    fs.mkdirSync(path.dirname(abs), { recursive: true });
    fs.writeFileSync(abs, buf);
  }
  return { targetId, outputRoot, managedSkills, added, changed, removed, total: files.size };
}

function pruneEmptyDirs(dir) {
  if (!fs.existsSync(dir)) return;
  for (const entry of fs.readdirSync(dir, { withFileTypes: true })) {
    if (entry.isDirectory()) pruneEmptyDirs(path.join(dir, entry.name));
  }
  if (fs.readdirSync(dir).length === 0) fs.rmdirSync(dir);
}

function diffAll() {
  const results = [];
  for (const [targetId, outputRoot] of Object.entries(TARGET_OUTPUTS)) {
    const manifest = loadTargetManifest(targetId);
    const diff = diffTarget(targetId, manifest);
    results.push({ targetId, outputRoot, ...diff });
  }
  return results;
}

export { loadTargetManifest, TARGET_OUTPUTS };

function parseCliArgs(args) {
  let checkOnly = false;
  const targets = [];
  const unknown = [];
  for (let i = 0; i < args.length; i += 1) {
    const arg = args[i];
    if (arg === "--check") {
      checkOnly = true;
    } else if (arg === "--target") {
      const value = args[++i];
      if (!value || value.startsWith("--")) {
        console.error("--target requires a target name (desktop or cli)");
        process.exit(2);
      }
      targets.push(value);
    } else if (arg.startsWith("--target=")) {
      targets.push(arg.slice("--target=".length));
    } else {
      unknown.push(arg);
    }
  }
  if (unknown.length > 0) {
    console.error(`unknown option: ${unknown.join(", ")}`);
    process.exit(2);
  }
  for (const targetId of targets) {
    if (!Object.hasOwn(TARGET_OUTPUTS, targetId)) {
      console.error(`unknown --target "${targetId}" (expected one of: ${Object.keys(TARGET_OUTPUTS).join(", ")})`);
      process.exit(2);
    }
  }
  const selectedTargets = targets.length > 0 ? [...new Set(targets)] : Object.keys(TARGET_OUTPUTS);
  return { checkOnly, selectedTargets };
}

function main() {
  const { checkOnly, selectedTargets } = parseCliArgs(process.argv.slice(2));

  let drift = 0;
  for (const targetId of selectedTargets) {
    const manifest = loadTargetManifest(targetId);
    if (checkOnly) {
      const diff = diffTarget(targetId, manifest);
      const dirty =
        diff.added.length + diff.changed.length + diff.removed.length > 0;
      const relOut = toPosix(path.relative(repoRoot, diff.outputRoot));
      if (dirty) {
        drift += 1;
        console.error(`[build-unified-skills] DRIFT ${targetId} (${relOut}):`);
        for (const rel of diff.added) console.error(`  + ${rel}`);
        for (const rel of diff.changed) console.error(`  ~ ${rel}`);
        for (const rel of diff.removed) console.error(`  - ${rel}`);
      } else {
        console.log(
          `[build-unified-skills] OK ${targetId}: ${diff.managedSkills.length} skills, ${diff.files.size} files in sync`
        );
      }
    } else {
      const result = writeTarget(targetId, manifest);
      const relOut = toPosix(path.relative(repoRoot, result.outputRoot));
      console.log(
        `[build-unified-skills] built ${targetId} (${relOut}): ${result.managedSkills.length} skills, `
          + `${result.total} files (+${result.added.length} ~${result.changed.length} -${result.removed.length})`
      );
    }
  }

  if (checkOnly && drift > 0) {
    console.error(
      `[build-unified-skills] ${drift} target(s) out of sync; run: node scripts/build-unified-skills.mjs`
    );
    process.exit(1);
  }
}

if (process.argv[1] && path.resolve(process.argv[1]) === fileURLToPath(import.meta.url)) {
  main();
}
