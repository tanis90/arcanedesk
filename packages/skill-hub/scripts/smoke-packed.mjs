#!/usr/bin/env node

import assert from "node:assert/strict";
import { execFileSync } from "node:child_process";
import { createHash } from "node:crypto";
import {
  existsSync,
  mkdirSync,
  mkdtempSync,
  readFileSync,
  readdirSync,
  rmSync,
  statSync,
  writeFileSync,
} from "node:fs";
import { tmpdir } from "node:os";
import { join, resolve, sep } from "node:path";

const packageDirectory = resolve(import.meta.dirname, "..");
const packageJson = JSON.parse(readFileSync(join(packageDirectory, "package.json"), "utf8"));
const temporaryRoot = resolve(tmpdir());
const npmCli = process.env.npm_execpath;

function runNpm(args, cwd, capture = false) {
  if (npmCli) {
    return execFileSync(process.execPath, [npmCli, ...args], {
      cwd,
      encoding: capture ? "utf8" : undefined,
      stdio: capture ? ["ignore", "pipe", "inherit"] : "inherit",
      windowsHide: true,
    });
  }
  return execFileSync("npm", args, {
    cwd,
    encoding: capture ? "utf8" : undefined,
    stdio: capture ? ["ignore", "pipe", "inherit"] : "inherit",
    windowsHide: true,
  });
}

function writeConsumerPackage(directory, name) {
  mkdirSync(directory);
  writeFileSync(
    join(directory, "package.json"),
    `${JSON.stringify({ name, version: "0.0.0", private: true, type: "module" }, null, 2)}\n`
  );
}

const scratch = mkdtempSync(join(temporaryRoot, "arcane-skill-hub-smoke-"));
if (!scratch.startsWith(`${temporaryRoot}${sep}`)) {
  throw new Error(`Refusing to use a scratch directory outside the OS temp root: ${scratch}`);
}

try {
  const packDirectory = join(scratch, "pack");
  mkdirSync(packDirectory);
  const packOutput = runNpm(
    ["pack", "--ignore-scripts", "--json", "--pack-destination", packDirectory],
    packageDirectory,
    true
  );
  const packed = JSON.parse(packOutput)[0];
  assert.ok(packed, "npm pack must report one tarball");
  assert.equal(packed.name, packageJson.name);
  assert.equal(packed.version, packageJson.version);

  const packedFiles = packed.files.map(entry => entry.path);
  for (const required of [
    "package.json",
    "src/cli.js",
    "src/install.js",
    "skills/arcane-fvtt-setup/SKILL.md",
    "skills/arcane-fvtt-router/SKILL.md",
    "README.md",
    "LICENSE",
    "NOTICE",
  ]) {
    assert.ok(packedFiles.includes(required), `tarball must include ${required}`);
  }
  assert.ok(
    !packedFiles.some(file => file.startsWith("test/") || file.startsWith("scripts/")),
    "tarball must not include tests or release scripts"
  );
  assert.ok(
    !packedFiles.some(file => file.includes("node_modules")),
    "tarball must not include node_modules"
  );

  const tarball = join(packDirectory, packed.filename);
  assert.ok(statSync(tarball).size > 0);

  const consumer = join(scratch, "consumer");
  writeConsumerPackage(consumer, "arcane-skill-hub-smoke-consumer");
  const out = join(scratch, "agent skills");
  const installCommand = `arcane-skill-hub install --out "${out}" --yes`;

  const first = JSON.parse(
    runNpm(["exec", "--yes", "--package", tarball, "-c", installCommand], consumer, true)
  );
  assert.equal(first.ok, true, "packed install must succeed");
  assert.equal(first.data.source, "@arcanedesk-cli/skill-hub");
  assert.equal(first.data.sourceVersion, packageJson.version);
  assert.equal(first.data.changed, true);
  assert.deepEqual(
    first.data.skills.map(skill => skill.status),
    ["installed", "installed"]
  );

  for (const slug of ["arcane-fvtt-setup", "arcane-fvtt-router"]) {
    const sourceSkill = join(packageDirectory, "skills", slug, "SKILL.md");
    const installedSkill = join(out, slug, "SKILL.md");
    const sourceBytes = readFileSync(sourceSkill);
    assert.deepEqual(
      readFileSync(installedSkill),
      sourceBytes,
      `packed install must copy ${slug}/SKILL.md byte-for-byte`
    );
    const manifest = JSON.parse(
      readFileSync(join(out, slug, ".arcane-fvtt-install.json"), "utf8")
    );
    assert.deepEqual(manifest, {
      schemaVersion: 1,
      slug,
      source: "@arcanedesk-cli/skill-hub",
      sourceVersion: packageJson.version,
      skillVersion: "1.2.0",
      sha256: createHash("sha256").update(sourceBytes).digest("hex"),
    });
  }

  const second = JSON.parse(
    runNpm(["exec", "--yes", "--package", tarball, "-c", installCommand], consumer, true)
  );
  assert.equal(second.data.changed, false, "repeated packed install must be idempotent");
  assert.deepEqual(
    second.data.skills.map(skill => skill.status),
    ["unchanged", "unchanged"]
  );
  assert.ok(existsSync(join(out, "arcane-fvtt-setup", "SKILL.md")));
  assert.deepEqual(readdirSync(out).sort(), ["arcane-fvtt-router", "arcane-fvtt-setup"]);

  process.stdout.write(
    `${JSON.stringify({
      ok: true,
      package: { name: packed.name, version: packed.version, file: packed.filename, bytes: statSync(tarball).size },
      installed: second.data.skills.map(skill => skill.slug),
    }, null, 2)}\n`
  );
} finally {
  rmSync(scratch, { recursive: true, force: true });
}