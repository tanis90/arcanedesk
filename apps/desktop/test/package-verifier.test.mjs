import assert from "node:assert/strict";
import { createHash } from "node:crypto";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import test from "node:test";
import { fileURLToPath } from "node:url";
import {
  bundledNodePlatformKey,
  minimumOsForElectron,
  validateRuntimeMetadata,
} from "../scripts/desktop-release-metadata.mjs";
import { exactDirectories, packagedLayout, requiredFiles, verifyPackagedApp } from "../scripts/verify-package.mjs";
import { runDistWithRetry } from "../scripts/dist.mjs";

const desktopRoot = path.resolve(path.dirname(fileURLToPath(import.meta.url)), "..");
const artifact = (file) => ({ file, sha256: "a".repeat(64) });

function fixture() {
  const nodeArtifacts = {
    "win-x64": artifact("node-win.zip"),
    "win-arm64": artifact("node-win-arm64.zip"),
    "darwin-x64": artifact("node-mac-x64.tar.gz"),
    "darwin-arm64": artifact("node-mac-arm64.tar.gz"),
  };
  return {
    appPackage: {
      version: "0.1.0",
      license: "Apache-2.0",
      dependencies: {
        "@arcanedesk/automation-compiler": "0.1.0",
        "@arcanedesk/content-5etools": "0.1.0",
        "@arcanedesk/foundry-sdk": "0.1.0",
        "@arcanedesk/monster-5etools": "0.1.0",
        "@earendil-works/pi-coding-agent": "0.84.3",
      },
    },
    releaseManifest: {
      schemaVersion: 2,
      releaseId: "0.1.0-deadbeef",
      product: { version: "0.1.0" },
      source: { commit: "a".repeat(40) },
      runtime: {
        electron: "44.0.0",
        node: "24.18.1",
        chromium: "152.0.0.0",
        pi: "0.84.3",
        foundryNode: "22.23.2",
        foundryNodeBundled: true,
        foundryNodeArtifacts: nodeArtifacts,
      },
      compatibility: { minimumOs: { windows: "10.0.17763", macos: "13.0" } },
      rollback: { previousReleaseId: "0.1.0-previous" },
      dataSchemaVersion: 1,
    },
    distribution: { core: { node: "22.23.2", nodeArtifacts } },
    electronRuntime: { electron: "44.0.0", node: "24.18.1", chromium: "152.0.0.0" },
    directPackages: [
      { name: "@arcanedesk/automation-compiler", package: { version: "0.1.0", license: "Apache-2.0" } },
      { name: "@arcanedesk/content-5etools", package: { version: "0.1.0", license: "Apache-2.0" } },
      { name: "@arcanedesk/foundry-sdk", package: { version: "0.1.0", license: "Apache-2.0" } },
      { name: "@arcanedesk/monster-5etools", package: { version: "0.1.0", license: "Apache-2.0" } },
      { name: "@earendil-works/pi-coding-agent", package: { version: "0.84.3", license: "MIT" } },
    ],
  };
}

test("release metadata pins the supported OS floor per Electron line", () => {
  assert.deepEqual(minimumOsForElectron("37.10.3"), { windows: "10.0.17763", macos: "10.15" });
  assert.deepEqual(minimumOsForElectron("43.4.1"), { windows: "10.0.17763", macos: "12.0" });
  assert.deepEqual(minimumOsForElectron("44.0.0"), { windows: "10.0.17763", macos: "13.0" });
});

test("bundled Node target uses an explicit cross-build override", () => {
  assert.equal(bundledNodePlatformKey("win32", "x64"), "win-x64");
  assert.equal(bundledNodePlatformKey("win32", "x64", "win-arm64"), "win-arm64");
  assert.equal(bundledNodePlatformKey("darwin", "arm64"), "darwin-arm64");
  assert.throws(
    () => bundledNodePlatformKey("win32", "x64", "linux-x64"),
    /unsupported bundled Node target override/,
  );
});

test("packaged runtime metadata accepts a fully exact matrix", () => {
  assert.deepEqual(validateRuntimeMetadata(fixture()), []);
});

test("packaged app must carry project and third-party legal notices", () => {
  assert.deepEqual(
    ["LICENSE", "NOTICE", "THIRD_PARTY_NOTICES.md"].filter((file) => requiredFiles.includes(file)),
    ["LICENSE", "NOTICE", "THIRD_PARTY_NOTICES.md"],
  );
});

test("packaged app verifier requires the mod-management skill, fvtt-mods CLI, and 5etools/LevelDB runtime modules", () => {
  assert.equal(requiredFiles.includes("skills/prep/arcane-fvtt-mods/SKILL.md"), true);
  assert.equal(requiredFiles.includes("skills/prep/arcane-fvtt-mods/scripts/fvtt-mods.mjs"), true);
  assert.equal(requiredFiles.includes("skills/prep/arcane-fvtt-mods/scripts/mod-manager.mjs"), true);
  assert.deepEqual(
    exactDirectories.get("skills/prep/arcane-fvtt-mods/scripts"),
    ["archive-zip.mjs", "fvtt-mods.mjs", "mod-manager.mjs", "node_modules"],
  );
  assert.equal(exactDirectories.get("skills/prep").includes("arcane-fvtt-mods"), true);
  for (const runtimePkg of [
    "node_modules/@arcanedesk/automation-compiler/package.json",
    "node_modules/@arcanedesk/content-5etools/package.json",
    "node_modules/@arcanedesk/monster-5etools/package.json",
    "node_modules/classic-level/package.json",
    "node_modules/fflate/package.json",
  ]) {
    assert.equal(requiredFiles.includes(runtimePkg), true, `missing required runtime package: ${runtimePkg}`);
  }
});

test("packaged app verifier exactDirectories and requiredFiles match the real apps/desktop source tree", () => {
  for (const rel of ["system-prompts", "skills/prep", "skills/prep/arcane-fvtt-mods/scripts"]) {
    const actual = fs.readdirSync(path.join(desktopRoot, ...rel.split("/"))).sort();
    const expected = [...(exactDirectories.get(rel) ?? [])].sort();
    assert.deepEqual(actual, expected, `exactDirectories drift against apps/desktop/${rel}`);
  }

  for (const rel of ["distribution", "scripts"]) {
    const actualEntries = new Set(fs.readdirSync(path.join(desktopRoot, rel)));
    for (const expectedName of exactDirectories.get(rel) ?? []) {
      assert.equal(
        actualEntries.has(expectedName),
        true,
        `exactDirectories("${rel}") expects "${expectedName}", which is missing from apps/desktop/${rel}`,
      );
    }
  }

  const sourcePrefixes = ["src/", "skills/", "system-prompts/", "scripts/", "distribution/"];
  const missingSourceFiles = [];
  for (const rel of requiredFiles) {
    if (!sourcePrefixes.some((prefix) => rel.startsWith(prefix))) continue;
    const target = path.join(desktopRoot, ...rel.split("/"));
    if (!fs.existsSync(target) || !fs.statSync(target).isFile()) {
      missingSourceFiles.push(rel);
    }
  }
  assert.deepEqual(
    missingSourceFiles,
    [],
    `requiredFiles missing from apps/desktop source tree:\n${missingSourceFiles.join("\n")}`,
  );
});

test("packaged app verifier requires the lobby pack and world-import skills", () => {
  assert.equal(requiredFiles.includes("skills/prep/arcane-mt-packs/SKILL.md"), true);
  assert.equal(requiredFiles.includes("skills/prep/arcane-mt-campaigns/SKILL.md"), true);
  assert.equal(exactDirectories.get("skills/prep").includes("arcane-mt-packs"), true);
  assert.equal(exactDirectories.get("skills/prep").includes("arcane-mt-campaigns"), true);
});

test("packaged app verifier requires the builder source attach and compendium discovery skills", () => {
  assert.equal(requiredFiles.includes("skills/prep/arcane-builder-source-attach/SKILL.md"), true);
  assert.equal(requiredFiles.includes("skills/prep/arcane-builder-source-attach/references/userpack-data-spec.md"), true);
  assert.equal(requiredFiles.includes("skills/prep/arcane-compendium-discovery/SKILL.md"), true);
  assert.equal(exactDirectories.get("skills/prep").includes("arcane-builder-source-attach"), true);
  assert.equal(exactDirectories.get("skills/prep").includes("arcane-compendium-discovery"), true);
});

test("packaged app verifier requires Pet runtime files", () => {
  const files = [
    "src/main/preload-pet.cjs",
    "src/main/pet-integration.js",
    "src/main/pet-mode-controller.js",
    "src/main/pet-window.js",
    "src/renderer/pet.html",
    "src/renderer/pet.js",
    "src/renderer/pet.css",
    "src/renderer/pet-renderer-utils.js",
  ];
  for (const file of files) {
    assert.equal(packagedLayout("cn").required.includes(file), true, file);
    assert.equal(packagedLayout("intl").required.includes(file), true, file);
  }
});

test("verifyPackagedApp rejects a package missing the Pet preload", (t) => {
  const { appRoot, data } = stagePackagedApp(t, "cn");
  fs.rmSync(path.join(appRoot, "src", "main", "preload-pet.cjs"));
  const result = verifyPackagedApp(appRoot, { electronRuntime: data.electronRuntime });
  assert.match(result.errors.join("\n"), /missing required file: src\/main\/preload-pet\.cjs/);
});

test("old Pi content fails even when all expected files exist", () => {
  const input = fixture();
  input.directPackages.find(({ name }) => name === "@earendil-works/pi-coding-agent").package.version = "0.84.1";
  assert.match(validateRuntimeMetadata(input).join("\n"), /Pi package version: expected 0\.84\.3; got 0\.84\.1/);
});

test("runtime drift and malformed Node hashes are rejected", () => {
  const input = fixture();
  input.electronRuntime.node = "22.21.1";
  input.distribution.core.nodeArtifacts["win-x64"].sha256 = "bad";
  const errors = validateRuntimeMetadata(input).join("\n");
  assert.match(errors, /Electron Node version/);
  assert.match(errors, /Foundry Node artifact SHA256 is invalid: win-x64/);
});

// ---- 评审 P1 回归：packaged layout 必须随 region flavor 走 --------------------

// 在临时目录搭一个能通过 verifyPackagedApp 全部检查的最小合成包。
// region.json 是包的自声明；skipIntlBaselines 用于模拟「intl 构建没带上基线」。
function stagePackagedApp(t, region, { skipIntlBaselines = false } = {}) {
  const root = fs.mkdtempSync(path.join(os.tmpdir(), "arcane-verify-"));
  t.after(() => fs.rmSync(root, { recursive: true, force: true }));
  // appRoot 嵌在 resources/ 下：win32 宿主的 Electron 许可证强制检查与
  // bundled Node 都相对 resources 解析，全部留在临时目录内。
  const appRoot = path.join(root, "resources", "app");
  const data = fixture();

  const write = (rel, body) => {
    const target = path.join(appRoot, ...rel.split("/"));
    fs.mkdirSync(path.dirname(target), { recursive: true });
    fs.writeFileSync(target, body);
  };
  // 先按布局铺占位文件，再覆盖需要真实内容的 JSON。
  const stagedLayout = packagedLayout(skipIntlBaselines ? "cn" : region);
  for (const rel of stagedLayout.required) write(rel, "placeholder");
  write("package.json", JSON.stringify(data.appPackage));
  write("generated/desktop-release.json", JSON.stringify(data.releaseManifest));
  write("generated/region.json", JSON.stringify({ region }));
  // 直连依赖会被 directDependencyPackages 真实读取并参与元数据校验。
  for (const pkg of [
    { name: "@arcanedesk/automation-compiler", version: "0.1.0", license: "Apache-2.0" },
    { name: "@arcanedesk/content-5etools", version: "0.1.0", license: "Apache-2.0" },
    { name: "@arcanedesk/foundry-sdk", version: "0.1.0", license: "Apache-2.0" },
    { name: "@arcanedesk/monster-5etools", version: "0.1.0", license: "Apache-2.0" },
    { name: "@earendil-works/pi-coding-agent", version: "0.84.3", license: "MIT" },
    { name: "classic-level", version: "3.0.0", license: "MIT" },
    { name: "fflate", version: "0.8.3", license: "MIT" },
  ]) {
    write(`node_modules/${pkg.name}/package.json`, JSON.stringify(pkg));
  }

  // bundled Node：manifest 与 dummy 压缩包的真实 sha256 要对齐 distribution。
  const archiveBody = Buffer.from("dummy node archive");
  const archiveSha256 = createHash("sha256").update(archiveBody).digest("hex");
  const nodeArtifacts = {
    ...data.distribution.core.nodeArtifacts,
    "win-x64": { file: "node-win.zip", sha256: archiveSha256 },
  };
  const distribution = { core: { node: "22.23.2", nodeArtifacts } };
  write("distribution/community-distribution.json", JSON.stringify(distribution));
  const releaseManifest = structuredClone(data.releaseManifest);
  releaseManifest.runtime.foundryNodeArtifacts = nodeArtifacts;
  write("generated/desktop-release.json", JSON.stringify(releaseManifest));
  const bundledRoot = path.join(root, "resources", "runtime", "node");
  fs.mkdirSync(bundledRoot, { recursive: true });
  fs.writeFileSync(path.join(bundledRoot, "node-win.zip"), archiveBody);
  fs.writeFileSync(path.join(bundledRoot, "manifest.json"), JSON.stringify({
    platform: "win-x64",
    version: "22.23.2",
    file: "node-win.zip",
    sha256: archiveSha256,
    source: "https://nodejs.org/dist/v22.23.2/node-win.zip",
    license: "https://raw.githubusercontent.com/nodejs/node/v22.23.2/LICENSE",
  }));

  // extraResources 的 app-update.yml 落在 resources/ 根（appRoot 的兄弟，与
  // runtime/node 同级），不在应用目录内。
  fs.writeFileSync(
    path.join(root, "resources", "app-update.yml"),
    "provider: generic\nurl: https://127.0.0.1/\nupdaterCacheDirName: Arcane Desk\n",
  );

  // win32 宿主强制 Electron 许可证文件（位于 resources 上一级），其余平台仅警告。
  for (const file of ["LICENSE.electron.txt", "LICENSES.chromium.html"]) {
    fs.writeFileSync(path.join(root, file), "placeholder");
  }
  return { appRoot, data };
}

test("intl packaged layout requires the english system prompts baseline", () => {
  const layout = packagedLayout("intl");
  assert.deepEqual(
    [...layout.exact.get("generated")].sort(),
    ["desktop-release.json", "mtcompat-surface.json", "region.json", "renderer-assets", "system-prompts-intl"],
  );
  assert.equal(layout.exact.has("generated/skills-intl"), false);
  assert.deepEqual(layout.exact.get("generated/system-prompts-intl"), ["combat.md", "prep.md", "unified.md"]);
  for (const rel of [
    "generated/system-prompts-intl/combat.md",
    "generated/system-prompts-intl/prep.md",
    "generated/system-prompts-intl/unified.md",
  ]) {
    assert.equal(layout.required.includes(rel), true, rel);
  }
  assert.equal(layout.required.includes("generated/app-update.yml"), false);
});

test("cn packaged layout keeps the base generated contract", () => {
  const layout = packagedLayout("cn");
  assert.deepEqual(layout.exact.get("generated"), ["desktop-release.json", "mtcompat-surface.json", "region.json", "renderer-assets"]);
  assert.equal(layout.exact.has("generated/system-prompts-intl"), false);
  assert.equal(layout.required.includes("generated/system-prompts-intl/combat.md"), false);
  assert.equal(layout.required.includes("generated/app-update.yml"), false);
  assert.equal(layout.required.includes("node_modules/electron-updater/out/main.js"), true);
});

test("cn and intl packaged layouts both require the unified system prompt", () => {
  assert.equal(requiredFiles.includes("system-prompts/unified.md"), true);
  assert.deepEqual(exactDirectories.get("system-prompts"), ["combat.md", "prep.md", "unified.md"]);
  const cn = packagedLayout("cn");
  assert.equal(cn.required.includes("system-prompts/unified.md"), true);
  assert.equal(cn.required.includes("generated/system-prompts-intl/unified.md"), false);
  const intl = packagedLayout("intl");
  assert.equal(intl.required.includes("system-prompts/unified.md"), true);
  assert.equal(intl.required.includes("generated/system-prompts-intl/unified.md"), true);
  assert.equal(intl.exact.get("generated/system-prompts-intl").includes("unified.md"), true);
});

test("verifyPackagedApp accepts a fully staged intl package (P1 regression)", (t) => {
  const { appRoot, data } = stagePackagedApp(t, "intl");
  const result = verifyPackagedApp(appRoot, { electronRuntime: data.electronRuntime });
  assert.deepEqual(result.errors, []);
});

test("verifyPackagedApp accepts a fully staged cn package", (t) => {
  const { appRoot, data } = stagePackagedApp(t, "cn");
  const result = verifyPackagedApp(appRoot, { electronRuntime: data.electronRuntime });
  assert.deepEqual(result.errors, []);
});

test("verifyPackagedApp rejects an intl package missing the composed baselines (P1)", (t) => {
  const { appRoot, data } = stagePackagedApp(t, "intl", { skipIntlBaselines: true });
  const result = verifyPackagedApp(appRoot, { electronRuntime: data.electronRuntime });
  const text = result.errors.join("\n");
  assert.match(text, /generated contents differ/);
  assert.match(text, /missing required file: generated\/system-prompts-intl\/combat\.md/);
});

test("verifyPackagedApp rejects stale intl baselines leaking into a cn package (P1)", (t) => {
  const { appRoot, data } = stagePackagedApp(t, "cn");
  const stray = path.join(appRoot, "generated", "system-prompts-intl");
  fs.mkdirSync(stray, { recursive: true });
  fs.writeFileSync(path.join(stray, "combat.md"), "placeholder");
  const result = verifyPackagedApp(appRoot, { electronRuntime: data.electronRuntime });
  assert.match(result.errors.join("\n"), /generated contents differ/);
});

test("verifyPackagedApp rejects a packaged region that mismatches --expected-region", (t) => {
  const { appRoot, data } = stagePackagedApp(t, "intl");
  const result = verifyPackagedApp(appRoot, { electronRuntime: data.electronRuntime, expectedRegion: "cn" });
  assert.match(result.errors.join("\n"), /packaged region: expected cn; got intl/);
});

test("verifyPackagedApp rejects a package missing resources root app-update.yml", (t) => {
  const { appRoot, data } = stagePackagedApp(t, "cn");
  fs.rmSync(path.join(path.dirname(appRoot), "app-update.yml"));
  const result = verifyPackagedApp(appRoot, { electronRuntime: data.electronRuntime });
  assert.match(result.errors.join("\n"), /missing required file: app-update\.yml \(resources root\)/);
});

test("dist retry recovers from a transient filesystem error and cleans only the generated output", () => {
  let calls = 0, cleanups = 0;
  const delays = [];
  const result = runDistWithRetry({
    args: ["--dir"],
    spawn: () => ({ status: ++calls === 1 ? 1 : 0, stderr: calls === 1 ? "EPERM: operation not permitted" : "" }),
    clean: () => { cleanups += 1; },
    wait: ms => delays.push(ms),
  });
  assert.equal(result.status, 0);
  assert.equal(calls, 2);
  assert.equal(cleanups, 1);
  assert.deepEqual(delays, [2000]);
});

test("dist retry stops on a real build error and respects the attempt limit", () => {
  let fatalCalls = 0;
  const fatal = runDistWithRetry({
    args: ["--dir"],
    spawn: () => { fatalCalls += 1; return { status: 1, stderr: "Error: missing module" }; },
    wait: () => { throw new Error("must not wait for a real build error"); },
  });
  assert.equal(fatal.status, 1);
  assert.equal(fatalCalls, 1);

  let transientCalls = 0;
  const result = runDistWithRetry({
    args: ["--dir"],
    spawn: () => ({ status: 1, stderr: ++transientCalls === 1 ? "UNKNOWN: unknown error, open 'ArcaneDesk.exe'" : "EPERM" }),
    wait: () => {},
  });
  assert.equal(result.status, 1);
  assert.equal(transientCalls, 3);
});
