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
import { join, resolve, sep } from "node:path";
import { tmpdir } from "node:os";

const repositoryRoot = resolve(import.meta.dirname, "..");
const canonicalRuntimeSource = readFileSync(
  join(repositoryRoot, "packages/foundry-sdk/src/runtime-source.ts"),
  "utf8"
);
const canonicalRuntimeFunction = JSON.parse(
  canonicalRuntimeSource.match(/export const runtimeFunction: string = (.*);/)[1]
);
const expectedRuntimeHash = createHash("sha256").update(canonicalRuntimeFunction).digest("hex");
const sdkPackage = JSON.parse(
  readFileSync(join(repositoryRoot, "packages/foundry-sdk/package.json"), "utf8")
);
const cliPackage = JSON.parse(
  readFileSync(join(repositoryRoot, "packages/fvtt-cli/package.json"), "utf8")
);
const cliSkillsBundle = JSON.parse(
  readFileSync(join(repositoryRoot, "packages/fvtt-cli/skills/bundle.json"), "utf8")
);
const temporaryRoot = resolve(tmpdir());
const npmCli = process.env.npm_execpath;

if (!npmCli) {
  throw new Error("Run this gate through npm so npm_execpath identifies the active locked npm CLI.");
}

const scratch = mkdtempSync(join(temporaryRoot, "arcane-desk-pack-smoke-"));

if (!scratch.startsWith(`${temporaryRoot}${sep}`)) {
  throw new Error(`Refusing to use a scratch directory outside the OS temp root: ${scratch}`);
}

function run(command, args, cwd, capture = false) {
  return execFileSync(command, args, {
    cwd,
    encoding: capture ? "utf8" : undefined,
    stdio: capture ? ["ignore", "pipe", "inherit"] : "inherit",
    windowsHide: true,
  });
}

function runNpm(args, cwd, capture = false) {
  try {
    return run(process.execPath, [npmCli, ...args], cwd, capture);
  } catch (error) {
    // npm 11 libnpmexec's 5s touchLock timer on Windows can self-abort with
    // ECOMPROMISED when Defender scans native .node prebuilds inside _npx.
    if (process.platform === "win32" && args[0] === "exec" && args.includes("--package")) {
      return run(process.execPath, [npmCli, ...args], cwd, capture);
    }
    throw error;
  }
}

function sha256(file) {
  return createHash("sha256").update(readFileSync(file)).digest("hex");
}

function packedTarball(directory, label) {
  const tarballs = readdirSync(directory).filter((file) => file.endsWith(".tgz"));
  assert.equal(tarballs.length, 1, `exactly one ${label} tarball must be produced`);
  return join(directory, tarballs[0]);
}

function writeConsumerPackage(directory, name) {
  mkdirSync(directory);
  writeFileSync(
    join(directory, "package.json"),
    `${JSON.stringify({
      name,
      version: "0.0.0",
      private: true,
      type: "module",
    }, null, 2)}\n`,
  );
}

try {
  const packageDirectory = join(scratch, "packages");
  mkdirSync(packageDirectory);
  const sdkPackDirectory = join(packageDirectory, "sdk");
  const cliPackDirectory = join(packageDirectory, "cli");
  mkdirSync(sdkPackDirectory);
  mkdirSync(cliPackDirectory);

  runNpm(
    ["pack", "--silent", "--ignore-scripts", "--workspace", sdkPackage.name, "--pack-destination", sdkPackDirectory],
    repositoryRoot,
  );
  runNpm(
    ["pack", "--silent", "--ignore-scripts", "--workspace", cliPackage.name, "--pack-destination", cliPackDirectory],
    repositoryRoot,
  );

  const sdkTarball = packedTarball(sdkPackDirectory, "SDK");
  const cliTarball = packedTarball(cliPackDirectory, "CLI");

  const sdkConsumer = join(scratch, "sdk-consumer");
  writeConsumerPackage(sdkConsumer, "arcane-desk-sdk-consumer-smoke");
  runNpm(["install", "--prefer-offline", "--no-audit", "--no-fund", sdkTarball], sdkConsumer);

  writeFileSync(
    join(sdkConsumer, "smoke.mjs"),
    `import assert from "node:assert/strict";
import { createHash } from "node:crypto";

const root = await import("@arcanedesk/foundry-sdk");
const client = await import("@arcanedesk/foundry-sdk/client");
const contracts = await import("@arcanedesk/foundry-sdk/contracts");
const runtime = await import("@arcanedesk/foundry-sdk/runtime");
const helpers = await import("@arcanedesk/foundry-sdk/runtime-helpers");
const sdkPackage = await import("@arcanedesk/foundry-sdk/package.json", { with: { type: "json" } });

assert.equal(typeof root.FoundryRuntimeClient, "function");
assert.equal(typeof client.FoundryRuntimeClient, "function");
assert.equal(contracts.ALL_DIRECT_ACTIONS.length, 43);
assert.equal(contracts.READ_DIRECT_ACTIONS.length, 18);
assert.equal(contracts.WRITE_DIRECT_ACTIONS.length, 25);
assert.deepEqual(contracts.SAFE_DIRECT_ACTIONS, ["worldInfo", "battleContext", "turnContext", "executeTurn"]);
assert.equal(runtime.runtimeHash, ${JSON.stringify(expectedRuntimeHash)});
assert.equal(createHash("sha256").update(runtime.runtimeFunction).digest("hex"), runtime.runtimeHash);
assert.equal(typeof helpers.serializeTurnResponseV2, "function");
assert.equal(sdkPackage.default.name, "@arcanedesk/foundry-sdk");
`,
  );
  run(process.execPath, [join(sdkConsumer, "smoke.mjs")], sdkConsumer);

  const cliConsumer = join(scratch, "cli-consumer");
  writeConsumerPackage(cliConsumer, "arcane-desk-cli-consumer-smoke");
  runNpm(["install", "--prefer-offline", "--no-audit", "--no-fund", cliTarball], cliConsumer);

  assert.ok(
    !existsSync(join(cliConsumer, "node_modules", "@arcanedesk", "foundry-sdk")),
    "installing only the CLI tarball must not install @arcanedesk/foundry-sdk",
  );

  writeFileSync(
    join(cliConsumer, "smoke.mjs"),
    `import assert from "node:assert/strict";
import { existsSync, readFileSync } from "node:fs";
import { createRequire } from "node:module";
import { dirname, join } from "node:path";
import { pathToFileURL } from "node:url";

const require = createRequire(import.meta.url);
const packagePath = require.resolve("@arcanedesk-cli/cli/package.json");
const packageRoot = dirname(packagePath);
const cliPackage = JSON.parse(readFileSync(packagePath, "utf8"));

assert.equal(cliPackage.name, "@arcanedesk-cli/cli");
assert.equal(cliPackage.version, ${JSON.stringify(cliPackage.version)});
assert.equal(cliPackage.bin["arcanedesk-cli"], "dist/cli.js");
assert.equal(cliPackage.bin["arcane-fvtt"], "dist/cli.js");
assert.equal(cliPackage.dependencies?.["@arcanedesk/foundry-sdk"], undefined);
assert.equal(
  cliPackage.devDependencies?.["@arcanedesk/foundry-sdk"],
  ${JSON.stringify(sdkPackage.version)},
);
assert.ok(!existsSync(join(packageRoot, "node_modules")), "CLI tarball must not contain node_modules");
assert.ok(
  !existsSync(join(process.cwd(), "node_modules", "@arcanedesk", "foundry-sdk")),
  "CLI consumer must not install the internal SDK",
);

for (const specifier of [
  "@arcanedesk-cli/cli",
  "@arcanedesk-cli/cli/dist/foundry-runtime.js",
]) {
  await assert.rejects(import(specifier), (error) => error?.code === "ERR_PACKAGE_PATH_NOT_EXPORTED");
}

const baseline = await import(
  pathToFileURL(join(packageRoot, "dist", "mt-skills", "baseline.js")).href
);
assert.equal(baseline.readCliVersion(), cliPackage.version);
assert.equal((await baseline.readBaselineManifest()).revision, ${JSON.stringify(cliSkillsBundle.revision)});
`,
  );
  run(process.execPath, [join(cliConsumer, "smoke.mjs")], cliConsumer);

  const version = runNpm(["exec", "--yes", "-c", "arcanedesk-cli --version"], cliConsumer, true).trim();
  assert.equal(version, cliPackage.version, "installed CLI must report the packaged version");

  const help = runNpm(["exec", "--yes", "-c", "arcanedesk-cli --help"], cliConsumer, true);
  assert.match(help, /Usage: arcanedesk-cli/, "installed CLI must present arcanedesk-cli as its primary command");
  assert.match(help, /--target-id <id>/, "installed CLI help must expose exact target selection");
  assert.match(help, /skill/, "installed CLI help must expose skill commands");

  const aliasVersion = runNpm(["exec", "--yes", "-c", "arcane-fvtt --version"], cliConsumer, true).trim();
  assert.equal(aliasVersion, cliPackage.version, "the arcane-fvtt alias must still report the packaged version");

  const skillsOut = join(cliConsumer, "pulled-skills");
  const pullOutput = runNpm(
    ["exec", "--yes", "-c", `arcanedesk-cli skill pull --offline --out "${skillsOut}"`],
    cliConsumer,
    true,
  );
  const pull = JSON.parse(pullOutput);
  assert.equal(pull.ok, true, "offline skill pull must succeed");
  assert.equal(pull.data.source, "baseline");
  assert.ok(
    existsSync(join(skillsOut, ".arcane-skill-manifest.json")),
    "offline skill pull must write the installed manifest",
  );

  const smokeDslSource = [
    "export default cleanRoomFeature({",
    '  id: "smoke-second-wind",',
    '  contract: featureContract({ ruleset: "2024", uses: { max: 2, recovery: [{ period: "sr" }] }, primaryActionId: "use" }),',
    "  fragments: [",
    "    graphFragment({",
    '      id: "smoke-second-wind-graph",',
    '      actions: [publicAction("use", "Smoke Second Wind", { activationType: "bonus" })],',
    "      rules: [",
    "        rule({",
    '          id: "use-smoke-second-wind",',
    '          on: trigger("action-used", { actionId: "use" }),',
    '          targets: [self("target:self")],',
    '          do: [consumeUses(1), operation("healing", { id: "use:heal", target: "target:self", formula: add(dice(1, 10), classLevel("fighter")), healingTypes: ["healing"] })],',
    "        }),",
    "      ],",
    "    }),",
    "  ],",
    "});",
  ].join("\n");

  const dslCompileInputPath = join(cliConsumer, "dsl-compile-input.json");
  writeFileSync(
    dslCompileInputPath,
    `${JSON.stringify({
      items: [
        {
          identifier: "smoke-second-wind",
          kind: "feat",
          name: "Smoke Second Wind",
          ruleset: "2024",
          dslSource: smokeDslSource,
        },
      ],
    }, null, 2)}\n`,
  );
  const dslCompileOutput = runNpm(
    ["exec", "--yes", "-c", `arcanedesk-cli dsl-compile --json-file "${dslCompileInputPath}"`],
    cliConsumer,
    true,
  );
  const dslCompile = JSON.parse(dslCompileOutput);
  assert.equal(dslCompile.ok, true, "offline dsl-compile must succeed");
  assert.equal(dslCompile.data.ok, true, "offline dsl-compile batch must pass");
  assert.equal(dslCompile.data.passedCount, 1, "offline dsl-compile must report 1 passed item");

  const packBuildInputPath = join(cliConsumer, "pack-build-input.json");
  writeFileSync(
    packBuildInputPath,
    `${JSON.stringify({
      targetMode: "module_zip",
      moduleId: "smoke-pack",
      title: "Smoke Pack",
      ruleset: "2024",
      outDir: cliConsumer,
      dslOverrides: [
        {
          identifier: "smoke-second-wind",
          kind: "feat",
          name: "Smoke Second Wind",
          dslSource: smokeDslSource,
        },
      ],
    }, null, 2)}\n`,
  );
  const packBuildOutput = runNpm(
    ["exec", "--yes", "-c", `arcanedesk-cli pack-build --json-file "${packBuildInputPath}"`],
    cliConsumer,
    true,
  );
  const packBuild = JSON.parse(packBuildOutput);
  const smokeZipPath = join(cliConsumer, "smoke-pack.zip");
  assert.equal(packBuild.ok, true, "offline pack-build must succeed");
  assert.equal(packBuild.data.status, "completed", "offline pack-build must report completed status");
  assert.equal(packBuild.data.targetMode, "module_zip", "offline pack-build must target module_zip");
  assert.equal(existsSync(smokeZipPath), true, "offline pack-build must produce smoke-pack.zip");
  assert.ok(statSync(smokeZipPath).size > 0, "offline pack-build smoke-pack.zip must be non-empty");
  assert.equal(
    packBuild.data.verification?.format,
    "foundry-v13-leveldb",
    "offline pack-build must report foundry-v13-leveldb verification receipt",
  );
  assert.equal(
    packBuild.data.verification?.allIdsValid16CharAlnum,
    true,
    "offline pack-build must report valid 16-char alphanumeric Foundry IDs",
  );
  assert.equal(
    packBuild.data.verification?.automatedFeatures?.length,
    1,
    "offline pack-build must include the compiled automated feature in verification receipt",
  );

  const npxConsumer = join(scratch, "npx-consumer");
  writeConsumerPackage(npxConsumer, "arcane-desk-cli-npx-consumer-smoke");
  const npxSkillsOut = join(scratch, "npx-installed-skills");
  const npxInstallCommand = `arcane-fvtt install --out "${npxSkillsOut}" --yes`;
  // The npm 11 CLI used by verify rejects positional `exec` arguments, so use -c.
  const npxInstallArgs = [
    "exec",
    "--yes",
    "--prefer-offline",
    "--no-audit",
    "--no-fund",
    "--package",
    cliTarball,
    "-c",
    npxInstallCommand,
  ];
  const firstInstall = JSON.parse(runNpm(npxInstallArgs, npxConsumer, true));
  assert.equal(firstInstall.ok, true, "npx install must succeed");
  assert.equal(firstInstall.data.changed, true, "first npx install must change files");
  assert.deepEqual(
    firstInstall.data.skills.map((skill) => skill.status),
    ["installed", "installed"],
    "npx install must install both thin skills",
  );
  for (const slug of ["arcane-fvtt-setup", "arcane-fvtt-router"]) {
    const installedSkill = join(npxSkillsOut, slug, "SKILL.md");
    const sourceSkill = join(repositoryRoot, "packages/fvtt-cli/skill-hub", slug, "SKILL.md");
    assert.deepEqual(
      readFileSync(installedSkill),
      readFileSync(sourceSkill),
      `npx install must copy ${slug}/SKILL.md byte-for-byte`,
    );
    const manifest = JSON.parse(
      readFileSync(join(npxSkillsOut, slug, ".arcane-fvtt-install.json"), "utf8"),
    );
    assert.equal(manifest.slug, slug);
    assert.equal(manifest.source, "@arcanedesk-cli/cli/skill-hub");
    assert.equal(manifest.sourceVersion, cliPackage.version);
  }
  const secondInstall = JSON.parse(runNpm(npxInstallArgs, npxConsumer, true));
  assert.equal(secondInstall.data.changed, false, "repeated npx install must be idempotent");
  assert.deepEqual(
    secondInstall.data.skills.map((skill) => skill.status),
    ["unchanged", "unchanged"],
    "repeated npx install must report unchanged",
  );

  const result = [sdkTarball, cliTarball].map((absolute) => ({
    file: absolute.slice(packageDirectory.length + 1),
    bytes: statSync(absolute).size,
    sha256: sha256(absolute),
  }));
  process.stdout.write(`${JSON.stringify({ ok: true, packages: result }, null, 2)}\n`);
} finally {
  rmSync(scratch, { recursive: true, force: true });
}
