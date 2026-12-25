#!/usr/bin/env node
// Build the npm-bundled skills baseline: dist/skills-baseline/{manifest.json,bundle.tar.gz}.
// The manifest is the offline reference used by `arcanedesk-cli skill pull --offline`
// and `skill list`; it must stay in sync with skills/bundle.json and package.json.

import { execFileSync } from "node:child_process";
import fs from "node:fs";
import fsp from "node:fs/promises";
import path from "node:path";
import { fileURLToPath } from "node:url";
import {
  buildSkillsPackage,
  loadSkillsConfig,
  sha256Hex,
} from "./cli-skills-lib.mjs";

const packageDir = path.resolve(path.dirname(fileURLToPath(import.meta.url)), "..");
const repoSkillCompiler = path.resolve(packageDir, "..", "..", "scripts", "build-unified-skills.mjs");
const skillsDir = path.join(packageDir, "skills");
const outputDir = path.join(packageDir, "dist", "skills-baseline");

async function main() {
  if (fs.existsSync(repoSkillCompiler)) {
    execFileSync(process.execPath, [repoSkillCompiler, "--check"], { stdio: "inherit" });
  }
  const packageJson = JSON.parse(await fsp.readFile(path.join(packageDir, "package.json"), "utf8"));
  if (typeof packageJson.version !== "string" || !/^\d+\.\d+\.\d+$/.test(packageJson.version)) {
    throw new Error("packages/fvtt-cli/package.json has no valid version");
  }
  const { revision, minCliVersion } = await loadSkillsConfig(skillsDir, packageJson.version);
  const { manifest, manifestBytes, bundle, files } = await buildSkillsPackage({
    skillsDir,
    revision,
    minCliVersion,
  });

  await fsp.rm(outputDir, { recursive: true, force: true });
  await fsp.mkdir(outputDir, { recursive: true, mode: 0o755 });
  await fsp.writeFile(path.join(outputDir, "bundle.tar.gz"), bundle, { mode: 0o644 });
  await fsp.writeFile(path.join(outputDir, "manifest.json"), manifestBytes, { mode: 0o644 });

  console.log(
    `cli skills baseline r${revision} (minCli ${minCliVersion}): ${files.length} files, `
    + `${bundle.length} bytes, sha256 ${sha256Hex(bundle).slice(0, 12)}… -> ${path.relative(packageDir, outputDir)}`,
  );
  if (manifest.bundle.sha256 !== sha256Hex(bundle)) {
    throw new Error("baseline manifest bundle hash does not match the written bundle");
  }
}

main().catch((error) => {
  console.error(error?.stack ?? error);
  process.exit(1);
});