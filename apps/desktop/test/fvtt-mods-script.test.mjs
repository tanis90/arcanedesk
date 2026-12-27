import assert from "node:assert/strict";
import { execFile, spawn } from "node:child_process";
import { createHash } from "node:crypto";
import { mkdtemp, mkdir, readdir, readFile, rm, stat, writeFile } from "node:fs/promises";
import os from "node:os";
import path from "node:path";
import test from "node:test";
import { fileURLToPath } from "node:url";
import { promisify } from "node:util";
import { deflateRawSync } from "node:zlib";

import {
  ScriptError,
  discoverFoundryDataPaths,
  installModuleById,
  installModuleFromManifestUrl,
  installModuleFromZip,
  installWorldFromZip,
  listFoundryMods,
  repairNestedModules,
  resolveFoundryDataPath,
  runCli,
} from "../skills/prep/arcane-fvtt-mods/scripts/fvtt-mods.mjs";

const execFileAsync = promisify(execFile);
const desktopRoot = path.resolve(path.dirname(fileURLToPath(import.meta.url)), "..");
const repoRoot = path.resolve(desktopRoot, "..", "..");

const srcScriptPath = path.join(
  repoRoot,
  "skills-src",
  "domains",
  "cli-fvtt-ops",
  "assets",
  "scripts",
  "fvtt-mods.mjs"
);
const desktopScriptPath = path.join(
  desktopRoot,
  "skills",
  "prep",
  "arcane-fvtt-mods",
  "scripts",
  "fvtt-mods.mjs"
);
const cliScriptPath = path.join(
  repoRoot,
  "packages",
  "fvtt-cli",
  "skills",
  "arcane-cli-fvtt-ops",
  "scripts",
  "fvtt-mods.mjs"
);

function sha256Hex(buf) {
  return createHash("sha256").update(buf).digest("hex");
}

function crc32(buffer) {
  let crc = 0xffffffff;
  for (let i = 0; i < buffer.length; i += 1) {
    crc ^= buffer[i];
    for (let bit = 0; bit < 8; bit += 1) {
      crc = (crc >>> 1) ^ (crc & 1 ? 0xedb88320 : 0);
    }
  }
  return (crc ^ 0xffffffff) >>> 0;
}

/**
 * Pure-Node ZIP builder supporting STORE (method=0) and DEFLATE (method=8)
 * plus custom external attributes (e.g. symlink mode testing).
 */
function buildZipBuffer(entries) {
  const localParts = [];
  const centralParts = [];
  let localOffset = 0;

  for (const item of entries) {
    const nameBuf = Buffer.from(item.name, "utf8");
    const rawData = item.data !== undefined
      ? (Buffer.isBuffer(item.data) ? item.data : Buffer.from(String(item.data), "utf8"))
      : Buffer.alloc(0);
    const isDir = item.name.endsWith("/");
    const method = isDir ? 0 : (item.method ?? 8);
    const compressed = method === 8 ? deflateRawSync(rawData) : rawData;
    const checksum = crc32(rawData);
    const mode = item.mode ?? (isDir ? 0o040755 : 0o100644);
    const extAttr = (mode & 0xffff) << 16;

    const lfh = Buffer.alloc(30);
    lfh.writeUInt32LE(0x04034b50, 0);
    lfh.writeUInt16LE(20, 4);
    lfh.writeUInt16LE(0, 6);
    lfh.writeUInt16LE(method, 8);
    lfh.writeUInt16LE(0, 10);
    lfh.writeUInt16LE(0, 12);
    lfh.writeUInt32LE(checksum, 14);
    lfh.writeUInt32LE(compressed.length, 18);
    lfh.writeUInt32LE(rawData.length, 22);
    lfh.writeUInt16LE(nameBuf.length, 26);
    lfh.writeUInt16LE(0, 28);

    localParts.push(lfh, nameBuf, compressed);

    const cdh = Buffer.alloc(46);
    cdh.writeUInt32LE(0x02014b50, 0);
    cdh.writeUInt16LE(0x0314, 4);
    cdh.writeUInt16LE(20, 6);
    cdh.writeUInt16LE(0, 8);
    cdh.writeUInt16LE(method, 10);
    cdh.writeUInt16LE(0, 12);
    cdh.writeUInt16LE(0, 14);
    cdh.writeUInt32LE(checksum, 16);
    cdh.writeUInt32LE(compressed.length, 20);
    cdh.writeUInt32LE(rawData.length, 24);
    cdh.writeUInt16LE(nameBuf.length, 28);
    cdh.writeUInt16LE(0, 30);
    cdh.writeUInt16LE(0, 32);
    cdh.writeUInt16LE(0, 34);
    cdh.writeUInt16LE(0, 36);
    cdh.writeUInt32LE(extAttr >>> 0, 38);
    cdh.writeUInt32LE(localOffset, 42);

    centralParts.push(cdh, nameBuf);
    localOffset += lfh.length + nameBuf.length + compressed.length;
  }

  const centralDir = Buffer.concat(centralParts);
  const eocd = Buffer.alloc(22);
  eocd.writeUInt32LE(0x06054b50, 0);
  eocd.writeUInt16LE(0, 4);
  eocd.writeUInt16LE(0, 6);
  eocd.writeUInt16LE(entries.length, 8);
  eocd.writeUInt16LE(entries.length, 10);
  eocd.writeUInt32LE(centralDir.length, 12);
  eocd.writeUInt32LE(localOffset, 16);
  eocd.writeUInt16LE(0, 20);

  return Buffer.concat([...localParts, centralDir, eocd]);
}

function jsonResponse(payload, status = 200) {
  const body = JSON.stringify(payload);
  return new Response(body, {
    status,
    headers: {
      "content-type": "application/json",
      "content-length": String(Buffer.byteLength(body)),
    },
  });
}

function binaryResponse(buf, status = 200) {
  return new Response(buf, {
    status,
    headers: {
      "content-type": "application/zip",
      "content-length": String(buf.byteLength),
    },
  });
}

async function withTempDir(fn) {
  const tmp = await mkdtemp(path.join(os.tmpdir(), "fvtt-mods-test-"));
  try {
    return await fn(tmp);
  } finally {
    await rm(tmp, { recursive: true, force: true });
  }
}

async function writeJsonFile(filePath, value) {
  await mkdir(path.dirname(filePath), { recursive: true });
  await writeFile(filePath, JSON.stringify(value, null, 2), "utf8");
}

test("fvtt-mods.mjs is byte-for-byte identical across skills-src, desktop, and compiled CLI skills and uses only node:* imports", async () => {
  const [srcBuf, desktopBuf, cliBuf] = await Promise.all([
    readFile(srcScriptPath),
    readFile(desktopScriptPath),
    readFile(cliScriptPath),
  ]);
  assert.ok(srcBuf.equals(desktopBuf), "desktop fvtt-mods.mjs drifted from skills-src asset");
  assert.ok(srcBuf.equals(cliBuf), "compiled CLI fvtt-mods.mjs drifted from skills-src asset");

  const text = srcBuf.toString("utf8");
  const imports = [...text.matchAll(/^\s*import\s+[\s\S]*?\s+from\s+["']([^"']+)["']/gm)].map((m) => m[1]);
  assert.ok(imports.length >= 5, "expected ES module imports");
  for (const spec of imports) {
    assert.ok(spec.startsWith("node:"), `non-builtin import forbidden in standalone script: ${spec}`);
  }
});

test("resolveFoundryDataPath resolves Config/options.json (self, redirected root, direct), Data/ subdir, and direct Data dir", async () => {
  await withTempDir(async (tmp) => {
    // 1. Standard Foundry root where Config/options.json points dataPath to self AND Data/ exists
    const selfRoot = path.join(tmp, "fvtt-self");
    await mkdir(path.join(selfRoot, "Data", "modules"), { recursive: true });
    await writeJsonFile(path.join(selfRoot, "Config", "options.json"), {
      port: 30000,
      dataPath: selfRoot,
    });
    const resSelf = await resolveFoundryDataPath(selfRoot);
    assert.equal(resSelf.dataPath, path.join(selfRoot, "Data"));
    assert.equal(resSelf.modulesDir, path.join(selfRoot, "Data", "modules"));

    // 2. Config/options.json redirecting dataPath to an external directory with Data/
    const appRoot = path.join(tmp, "fvtt-cfg");
    const extRoot = path.join(tmp, "fvtt-external");
    await mkdir(path.join(extRoot, "Data", "systems"), { recursive: true });
    await writeJsonFile(path.join(appRoot, "Config", "options.json"), {
      dataPath: extRoot,
    });
    const resRedirectRoot = await resolveFoundryDataPath(appRoot);
    assert.equal(resRedirectRoot.dataPath, path.join(extRoot, "Data"));
    assert.equal(resRedirectRoot.rootPath, extRoot);

    // 3. Config/options.json redirecting dataPath to a direct content directory (without Data/ wrapper)
    const appDirect = path.join(tmp, "fvtt-cfg-direct");
    const directContent = path.join(tmp, "custom-content");
    await mkdir(path.join(directContent, "modules"), { recursive: true });
    await writeJsonFile(path.join(appDirect, "Config", "options.json"), {
      dataPath: directContent,
    });
    const resRedirectDirect = await resolveFoundryDataPath(appDirect);
    assert.equal(resRedirectDirect.dataPath, directContent);

    // 4. Stale Config/options.json falls back cleanly to local Data/ subdir
    const staleRoot = path.join(tmp, "fvtt-stale");
    await mkdir(path.join(staleRoot, "Data", "modules"), { recursive: true });
    await writeJsonFile(path.join(staleRoot, "Config", "options.json"), {
      dataPath: path.join(tmp, "non-existent-old-machine-path"),
    });
    const resStale = await resolveFoundryDataPath(staleRoot);
    assert.equal(resStale.dataPath, path.join(staleRoot, "Data"));

    // 5. Direct Data/ directory passed straight in
    const directData = path.join(tmp, "raw-data-dir");
    await mkdir(path.join(directData, "worlds"), { recursive: true });
    const resDirect = await resolveFoundryDataPath(directData);
    assert.equal(resDirect.dataPath, directData);
    assert.equal(resDirect.rootPath, null);
  });
});

test("discoverFoundryDataPaths probes /proc cmdline, Docker volume mounts, and auto-resolves single candidate", async () => {
  await withTempDir(async (tmp) => {
    const serverRoot = path.join(tmp, "arcane-server");
    await mkdir(path.join(serverRoot, "Data", "modules"), { recursive: true });
    await writeJsonFile(path.join(serverRoot, "Data", "systems", "dnd5e", "system.json"), {
      id: "dnd5e",
      title: "D&D 5e",
      version: "5.2.0",
    });

    // Simulate Linux /proc/4242/cmdline
    const fakeProc = path.join(tmp, "proc");
    await mkdir(path.join(fakeProc, "4242"), { recursive: true });
    const cmdline = ["node", "/opt/foundryvtt/resources/app/main.js", `--dataPath=${serverRoot}`, "--port=30000"].join("\0") + "\0";
    await writeFile(path.join(fakeProc, "4242", "cmdline"), cmdline, "utf8");

    // Simulate Docker container mounting the same root (should deduplicate!) plus a second container when testing ambiguity
    const dockerMountRoot = path.join(tmp, "docker-fvtt");
    await mkdir(path.join(dockerMountRoot, "Data", "modules"), { recursive: true });

    const singleDiscovery = await discoverFoundryDataPaths({
      platform: "linux",
      procRoot: fakeProc,
      probePs: false,
      probeDocker: false,
      includeStandardPaths: false,
      env: {},
    });
    assert.equal(singleDiscovery.candidates.length, 1);
    assert.equal(singleDiscovery.candidates[0].dataPath, path.join(serverRoot, "Data"));
    assert.equal(singleDiscovery.candidates[0].source, "process:/proc");

    // Omitting inputPath in listFoundryMods auto-uses the single discovered candidate
    const autoListed = await listFoundryMods(undefined, {
      discoverOptions: {
        platform: "linux",
        procRoot: fakeProc,
        probePs: false,
        probeDocker: false,
        includeStandardPaths: false,
        env: {},
      },
    });
    assert.equal(autoListed.dataPath, path.join(serverRoot, "Data"));
    assert.equal(autoListed.discoveredVia, "process:/proc");
    assert.equal(autoListed.summary.totalSystems, 1);

    // Simulate Docker discovery + multi-candidate ambiguity error
    const fakeExec = (cmd, args) => {
      if (cmd === "docker" && args[0] === "ps") {
        return "abc123def\tfelddy/foundryvtt:13\tarcane-fvtt\t0.0.0.0:30000->30000/tcp\n";
      }
      if (cmd === "docker" && args[0] === "inspect") {
        return JSON.stringify([
          {
            Name: "/arcane-fvtt",
            Mounts: [{ Source: dockerMountRoot, Destination: "/data" }],
          },
        ]);
      }
      return "";
    };

    const multiDiscovery = await discoverFoundryDataPaths({
      platform: "linux",
      procRoot: fakeProc,
      probePs: false,
      execFileSyncImpl: fakeExec,
      includeStandardPaths: false,
      env: {},
    });
    assert.equal(multiDiscovery.candidates.length, 2);
    assert.equal(multiDiscovery.candidates[1].source, "docker:arcane-fvtt");

    await assert.rejects(
      () =>
        listFoundryMods(undefined, {
          discoverOptions: {
            platform: "linux",
            procRoot: fakeProc,
            probePs: false,
            execFileSyncImpl: fakeExec,
            includeStandardPaths: false,
            env: {},
          },
        }),
      (err) => err instanceof ScriptError && err.code === "DATA_PATH_AMBIGUOUS"
    );
  });
});

test("listFoundryMods detects healthy modules, builtin arcane-*, nested_directory, and system compatibility", async () => {
  await withTempDir(async (tmp) => {
    const root = path.join(tmp, "foundry-root");
    await writeJsonFile(path.join(root, "Data", "systems", "dnd5e", "system.json"), {
      id: "dnd5e",
      title: "DnD5e",
      version: "4.1.2",
    });

    // Builtin Arcane module
    await writeJsonFile(
      path.join(root, "Data", "modules", "arcane-dnd5e-2014-automation", "module.json"),
      {
        id: "arcane-dnd5e-2014-automation",
        title: "Arcane Automation",
        version: "1.4.0",
        relationships: {
          systems: [{ id: "dnd5e", compatibility: { minimum: "4.0.0", maximum: "5.9.9" } }],
        },
      }
    );

    // Healthy module with a missing required dependency and incompatible system maximum
    await writeJsonFile(path.join(root, "Data", "modules", "legacy-hud", "module.json"), {
      id: "legacy-hud",
      title: "Legacy HUD",
      version: "0.9.0",
      relationships: {
        systems: [{ id: "dnd5e", compatibility: { minimum: "3.0.0", maximum: "3.9.9" } }],
        requires: [{ id: "socketlib", type: "module" }],
      },
    });

    // Nested wrapper module
    await writeJsonFile(
      path.join(root, "Data", "modules", "dice-so-nice-4.6.10-master", "dice-so-nice", "module.json"),
      {
        id: "dice-so-nice",
        title: "Dice So Nice!",
        version: "4.6.10",
      }
    );

    const report = await listFoundryMods(root);
    assert.equal(report.summary.totalSystems, 1);
    assert.equal(report.summary.totalModules, 3);
    assert.equal(report.summary.healthyModules, 2);
    assert.equal(report.summary.builtinArcaneModules, 1);
    assert.equal(report.summary.nestedDirectories, 1);
    assert.equal(report.summary.issuesCount, 1);

    const builtin = report.modules.find((m) => m.id === "arcane-dnd5e-2014-automation");
    assert.ok(builtin);
    assert.equal(builtin.isBuiltinArcane, true);
    assert.equal(builtin.status, "ok");
    assert.equal(builtin.compatibilityCheck.compatible, true);

    const legacy = report.modules.find((m) => m.id === "legacy-hud");
    assert.ok(legacy);
    assert.equal(legacy.compatibilityCheck.compatible, false);
    assert.deepEqual(legacy.compatibilityCheck.missingDependencies, ["socketlib"]);

    const nested = report.modules.find((m) => m.dirName === "dice-so-nice-4.6.10-master");
    assert.ok(nested);
    assert.equal(nested.status, "issue");
    assert.equal(nested.issue, "nested_directory");
    assert.equal(nested.detectedId, "dice-so-nice");
    assert.equal(nested.nestedSubDir, "dice-so-nice");
  });
});

test("repairNestedModules promotes nested modules (including self-named foo/foo), moves outer remnants to .arcane-mod-backups/modules, and preserves arcane-*", async () => {
  await withTempDir(async (tmp) => {
    const root = path.join(tmp, "fvtt-repair");
    const modulesDir = path.join(root, "Data", "modules");

    // 1. Builtin module that must remain completely untouched
    await writeJsonFile(path.join(modulesDir, "arcane-dnd5e-2014-automation", "module.json"), {
      id: "arcane-dnd5e-2014-automation",
      title: "Arcane Automation",
      version: "1.0.0",
    });

    // 2. Classic GitHub -master wrapper with stray outer README
    await writeJsonFile(
      path.join(modulesDir, "dice-so-nice-4.6.10-master", "dice-so-nice", "module.json"),
      {
        id: "dice-so-nice",
        title: "Dice So Nice!",
        version: "4.6.10",
      }
    );
    await writeFile(
      path.join(modulesDir, "dice-so-nice-4.6.10-master", "WRAPPER_NOTE.txt"),
      "outer wrapper remnant",
      "utf8"
    );
    await writeFile(
      path.join(modulesDir, "dice-so-nice-4.6.10-master", "dice-so-nice", "main.mjs"),
      "export default true;\n",
      "utf8"
    );

    // 3. Self-named wrapper foo/foo/module.json
    await writeJsonFile(path.join(modulesDir, "foo", "foo", "module.json"), {
      id: "foo",
      title: "Foo Module",
      version: "2.1.0",
    });
    await writeFile(path.join(modulesDir, "foo", "OUTER.txt"), "self-named wrapper shell", "utf8");

    const result = await repairNestedModules(root);
    assert.equal(result.repaired.length, 2);

    // Verify promoted modules exist and are clean
    const dsnManifest = JSON.parse(
      await readFile(path.join(modulesDir, "dice-so-nice", "module.json"), "utf8")
    );
    assert.equal(dsnManifest.id, "dice-so-nice");

    const fooManifest = JSON.parse(
      await readFile(path.join(modulesDir, "foo", "module.json"), "utf8")
    );
    assert.equal(fooManifest.id, "foo");

    // Builtin arcane-* preserved
    const builtinManifest = JSON.parse(
      await readFile(path.join(modulesDir, "arcane-dnd5e-2014-automation", "module.json"), "utf8")
    );
    assert.equal(builtinManifest.id, "arcane-dnd5e-2014-automation");

    // Outer wrapper dice-so-nice-4.6.10-master is completely gone from Data/modules/
    const remainingModuleDirs = (await readdir(modulesDir)).sort();
    assert.deepEqual(remainingModuleDirs, ["arcane-dnd5e-2014-automation", "dice-so-nice", "foo"]);

    // Outer remnants were backed up into Data/.arcane-mod-backups/modules/
    const backupRoot = path.join(root, "Data", ".arcane-mod-backups", "modules");
    const backups = await readdir(backupRoot);
    assert.equal(backups.length, 2);
    assert.ok(backups.some((name) => name.startsWith("dice-so-nice-4.6.10-master-")));
    assert.ok(backups.some((name) => name.startsWith("foo-")));

    for (const item of result.repaired) {
      assert.ok(item.backupDir && item.backupDir.startsWith(backupRoot));
      assert.ok((await stat(item.backupDir)).isDirectory());
    }

    // Re-listing reports 0 issues
    const afterList = await listFoundryMods(root);
    assert.equal(afterList.summary.issuesCount, 0);
    assert.equal(afterList.summary.healthyModules, 3);
  });
});

test("installModuleFromZip unwraps DEFLATE archive, backs up previous version to .arcane-mod-backups/modules, and rejects zip-slip", async () => {
  await withTempDir(async (tmp) => {
    const root = path.join(tmp, "fvtt-zip");
    await writeJsonFile(path.join(root, "Data", "systems", "dnd5e", "system.json"), {
      id: "dnd5e",
      title: "DnD5e",
      version: "5.2.0",
    });

    // Install v1.0.0 from wrapped DEFLATE zip
    const zipV1 = path.join(tmp, "cool-pack-1.0.0.zip");
    await writeFile(
      zipV1,
      buildZipBuffer([
        {
          name: "cool-pack-release/module.json",
          data: JSON.stringify({
            id: "cool-pack",
            title: "Cool Pack",
            version: "1.0.0",
            relationships: {
              systems: [{ id: "dnd5e", compatibility: { minimum: "5.0.0" } }],
            },
          }),
        },
        {
          name: "cool-pack-release/scripts/init.js",
          data: "console.log('v1');\n",
        },
      ])
    );

    const res1 = await installModuleFromZip(root, zipV1);
    assert.equal(res1.overwritten, false);
    assert.equal(res1.backupDir, null);
    assert.equal(res1.unwrappedDirectory, "cool-pack-release");
    assert.equal(res1.module.version, "1.0.0");

    // Upgrade to v2.0.0 and verify v1.0.0 is backed up in Data/.arcane-mod-backups/modules/
    const zipV2 = path.join(tmp, "cool-pack-2.0.0.zip");
    await writeFile(
      zipV2,
      buildZipBuffer([
        {
          name: "module.json",
          data: JSON.stringify({
            id: "cool-pack",
            title: "Cool Pack",
            version: "2.0.0",
          }),
        },
        {
          name: "scripts/init.js",
          data: "console.log('v2');\n",
        },
      ])
    );

    const res2 = await installModuleFromZip(root, zipV2);
    assert.equal(res2.overwritten, true);
    assert.ok(
      res2.backupDir &&
        res2.backupDir.startsWith(path.join(root, "Data", ".arcane-mod-backups", "modules", "cool-pack-"))
    );
    const backedUpManifest = JSON.parse(
      await readFile(path.join(res2.backupDir, "module.json"), "utf8")
    );
    assert.equal(backedUpManifest.version, "1.0.0");

    const liveManifest = JSON.parse(
      await readFile(path.join(root, "Data", "modules", "cool-pack", "module.json"), "utf8")
    );
    assert.equal(liveManifest.version, "2.0.0");

    // Reject zip-slip traversal archive
    const evilZip = path.join(tmp, "evil.zip");
    await writeFile(
      evilZip,
      buildZipBuffer([
        { name: "../escaped.txt", data: "pwned" },
        { name: "module.json", data: JSON.stringify({ id: "evil", version: "1.0.0" }) },
      ])
    );
    await assert.rejects(
      () => installModuleFromZip(root, evilZip),
      (err) => err instanceof ScriptError && err.code === "INVALID_MODULE_ARCHIVE"
    );
    assert.equal(
      await stat(path.join(root, "Data", "escaped.txt")).then(() => true, () => false),
      false
    );

    // Reject symlink entry in ZIP
    const symlinkZip = path.join(tmp, "symlink.zip");
    await writeFile(
      symlinkZip,
      buildZipBuffer([
        { name: "module.json", data: JSON.stringify({ id: "sym", version: "1.0.0" }) },
        { name: "link", data: "/etc/passwd", mode: 0o120777, method: 0 },
      ])
    );
    await assert.rejects(
      () => installModuleFromZip(root, symlinkZip),
      (err) => err instanceof ScriptError && err.code === "INVALID_MODULE_ARCHIVE"
    );
  });
});

test("installModuleById verifies mirror SHA-256 & bytes, rejects tampering, and recursively auto-installs mirror dependencies", async () => {
  await withTempDir(async (tmp) => {
    const root = path.join(tmp, "fvtt-mirror");
    await writeJsonFile(path.join(root, "Data", "systems", "dnd5e", "system.json"), {
      id: "dnd5e",
      title: "DnD5e",
      version: "5.2.0",
    });

    const mirrorIndexUrl = "https://mirror.example.test/index.json";

    const socketlibZip = buildZipBuffer([
      {
        name: "socketlib/module.json",
        data: JSON.stringify({
          id: "socketlib",
          title: "socketlib",
          version: "1.1.0",
        }),
      },
    ]);

    const coreHudZip = buildZipBuffer([
      {
        name: "token-action-hud-core/module.json",
        data: JSON.stringify({
          id: "token-action-hud-core",
          title: "Token Action HUD Core",
          version: "2.0.4",
          relationships: {
            requires: [{ id: "socketlib", type: "module" }],
          },
        }),
      },
    ]);

    const dndHudZip = buildZipBuffer([
      {
        name: "token-action-hud-dnd5e/module.json",
        data: JSON.stringify({
          id: "token-action-hud-dnd5e",
          title: "Token Action HUD D&D 5e",
          version: "2.0.1",
          relationships: {
            systems: [{ id: "dnd5e", compatibility: { minimum: "5.0.0" } }],
            requires: [
              { id: "token-action-hud-core", type: "module" },
              { id: "unmirrored-optional-helper", type: "module" },
            ],
          },
        }),
      },
    ]);

    const tamperedZip = buildZipBuffer([
      {
        name: "tampered/module.json",
        data: JSON.stringify({ id: "tampered", title: "Tampered", version: "1.0.0" }),
      },
    ]);

    const catalogPayload = {
      packages: [
        {
          id: "dnd5e",
          group: "system",
          version: "5.2.0",
          zipUrl: "https://mirror.example.test/pkgs/dnd5e.zip",
        },
        {
          id: "socketlib",
          group: "dependency",
          version: "1.1.0",
          zipUrl: "https://mirror.example.test/pkgs/socketlib.zip",
          sha256: sha256Hex(socketlibZip),
          bytes: socketlibZip.byteLength,
        },
        {
          id: "token-action-hud-core",
          group: "dependency",
          version: "2.0.4",
          zipUrl: "https://mirror.example.test/pkgs/tah-core.zip",
          sha256: sha256Hex(coreHudZip),
          bytes: coreHudZip.byteLength,
        },
        {
          id: "token-action-hud-dnd5e",
          group: "recommended",
          version: "2.0.1",
          zipUrl: "https://mirror.example.test/pkgs/tah-dnd5e.zip",
          sha256: sha256Hex(dndHudZip),
          bytes: dndHudZip.byteLength,
        },
        {
          id: "tampered",
          group: "recommended",
          version: "1.0.0",
          zipUrl: "https://mirror.example.test/pkgs/tampered.zip",
          sha256: "0".repeat(64),
          bytes: tamperedZip.byteLength,
        },
      ],
    };

    const mockFetch = async (url) => {
      switch (String(url)) {
        case mirrorIndexUrl:
          return jsonResponse(catalogPayload);
        case "https://mirror.example.test/pkgs/socketlib.zip":
          return binaryResponse(socketlibZip);
        case "https://mirror.example.test/pkgs/tah-core.zip":
          return binaryResponse(coreHudZip);
        case "https://mirror.example.test/pkgs/tah-dnd5e.zip":
          return binaryResponse(dndHudZip);
        case "https://mirror.example.test/pkgs/tampered.zip":
          return binaryResponse(tamperedZip);
        default:
          return new Response("Not Found", { status: 404 });
      }
    };

    // 1. Recursive mirror install (tah-dnd5e -> tah-core -> socketlib)
    const installed = await installModuleById(root, "token-action-hud-dnd5e", {
      indexUrl: mirrorIndexUrl,
      fetchImpl: mockFetch,
    });
    assert.equal(installed.action, "install-mirror");
    assert.equal(installed.module.id, "token-action-hud-dnd5e");
    assert.deepEqual(
      installed.installedDependencies.map((d) => d.id),
      ["token-action-hud-core", "socketlib"]
    );
    // Mirrored deps are satisfied; unmirrored dep is reported without crashing
    assert.deepEqual(installed.module.compatibilityCheck.missingDependencies, [
      "unmirrored-optional-helper",
    ]);

    // System entries (group === "system") are excluded from module install
    const sysAttempt = await installModuleById(root, "dnd5e", {
      indexUrl: mirrorIndexUrl,
      fetchImpl: mockFetch,
    });
    assert.equal(sysAttempt.status, "not_found");

    // 2. SHA-256 mismatch is rejected immediately
    await assert.rejects(
      () =>
        installModuleById(root, "tampered", {
          indexUrl: mirrorIndexUrl,
          fetchImpl: mockFetch,
        }),
      (err) => err instanceof ScriptError && err.code === "CHECKSUM_MISMATCH"
    );
  });
});

test("installModuleFromManifestUrl fetches remote module.json and installs download zip", async () => {
  await withTempDir(async (tmp) => {
    const root = path.join(tmp, "fvtt-manifest-url");
    await mkdir(path.join(root, "Data", "modules"), { recursive: true });

    const archive = buildZipBuffer([
      {
        name: "quick-ping/module.json",
        data: JSON.stringify({ id: "quick-ping", title: "Quick Ping", version: "1.2.3" }),
      },
    ]);

    const mockFetch = async (url) => {
      if (String(url) === "https://example.test/quick-ping/module.json") {
        return jsonResponse({
          id: "quick-ping",
          title: "Quick Ping",
          version: "1.2.3",
          download: "https://example.test/quick-ping/quick-ping.zip",
        });
      }
      if (String(url) === "https://example.test/quick-ping/quick-ping.zip") {
        return binaryResponse(archive);
      }
      return new Response("Not Found", { status: 404 });
    };

    const res = await installModuleFromManifestUrl(
      root,
      "https://example.test/quick-ping/module.json",
      mockFetch
    );
    assert.equal(res.action, "install-manifest");
    assert.equal(res.module.id, "quick-ping");
    assert.equal(res.module.version, "1.2.3");
  });
});

test("installWorldFromZip extracts wrapped world.json archive to Data/worlds/<id>/ and backs up pre-existing world to Data/.arcane-world-backups/", async () => {
  await withTempDir(async (tmp) => {
    const root = path.join(tmp, "fvtt-worlds");
    await writeJsonFile(path.join(root, "Data", "systems", "dnd5e", "system.json"), {
      id: "dnd5e",
      title: "DnD5e",
      version: "5.2.0",
    });

    const worldZipV1 = path.join(tmp, "harbor-adventure-v1.zip");
    await writeFile(
      worldZipV1,
      buildZipBuffer([
        {
          name: "harbor-adventure/world.json",
          data: JSON.stringify({
            id: "harbor-adventure",
            title: "Harbor Adventure",
            system: "dnd5e",
            version: "1.0.0",
            coreVersion: "13.351",
          }),
        },
        {
          name: "harbor-adventure/data/actors/000001.ldb",
          data: Buffer.from([0x01, 0x02, 0x03, 0x04]),
        },
      ])
    );

    const first = await installWorldFromZip(root, worldZipV1);
    assert.equal(first.action, "install-world-zip");
    assert.equal(first.overwritten, false);
    assert.equal(first.backupDir, null);
    assert.equal(first.world.id, "harbor-adventure");
    assert.equal(first.world.system, "dnd5e");
    assert.equal(first.world.systemInstalled, true);
    assert.equal(first.world.fileCount, 2);

    // Re-importing same world ID backs up existing world to Data/.arcane-world-backups/<id>-<timestamp>
    const worldZipV2 = path.join(tmp, "harbor-adventure-v2.zip");
    await writeFile(
      worldZipV2,
      buildZipBuffer([
        {
          name: "world.json",
          data: JSON.stringify({
            id: "harbor-adventure",
            title: "Harbor Adventure Revised",
            system: "dnd5e",
            version: "2.0.0",
          }),
        },
      ])
    );

    const second = await installWorldFromZip(root, worldZipV2);
    assert.equal(second.overwritten, true);
    assert.ok(
      second.backupDir &&
        second.backupDir.startsWith(
          path.join(root, "Data", ".arcane-world-backups", "harbor-adventure-")
        )
    );
    const oldWorldManifest = JSON.parse(
      await readFile(path.join(second.backupDir, "world.json"), "utf8")
    );
    assert.equal(oldWorldManifest.version, "1.0.0");
    // Raw .ldb file inside backup is untouched
    const rawLdb = await readFile(path.join(second.backupDir, "data", "actors", "000001.ldb"));
    assert.deepEqual([...rawLdb], [1, 2, 3, 4]);

    const liveWorldManifest = JSON.parse(
      await readFile(path.join(root, "Data", "worlds", "harbor-adventure", "world.json"), "utf8")
    );
    assert.equal(liveWorldManifest.version, "2.0.0");
  });
});

test("CLI subprocess executes list, repair-nested (without --yes), and stdin-piped 'node - list' cleanly", async () => {
  await withTempDir(async (tmp) => {
    const root = path.join(tmp, "fvtt-cli-subproc");
    const modulesDir = path.join(root, "Data", "modules");
    await writeJsonFile(path.join(modulesDir, "arcane-dnd5e-2014-automation", "module.json"), {
      id: "arcane-dnd5e-2014-automation",
      title: "Arcane Automation",
      version: "1.0.0",
    });
    await writeJsonFile(
      path.join(modulesDir, "sample-mod-main", "sample-mod", "module.json"),
      {
        id: "sample-mod",
        title: "Sample Mod",
        version: "1.2.0",
      }
    );

    // 1. Direct CLI subprocess: list
    const listRun = await execFileAsync(process.execPath, [
      cliScriptPath,
      "list",
      "--data-path",
      root,
    ]);
    const listPayload = JSON.parse(listRun.stdout);
    assert.equal(listPayload.ok, true);
    assert.equal(listPayload.data.summary.nestedDirectories, 1);

    // 2. Direct CLI subprocess: repair-nested WITHOUT --yes
    const repairRun = await execFileAsync(process.execPath, [
      cliScriptPath,
      "repair-nested",
      "--data-path",
      root,
    ]);
    const repairPayload = JSON.parse(repairRun.stdout);
    assert.equal(repairPayload.ok, true);
    assert.equal(repairPayload.data.repaired.length, 1);
    assert.equal(repairPayload.data.repaired[0].id, "sample-mod");

    // 3. Stdin-piped execution (`node - list --data-path <root> < fvtt-mods.mjs`) as used over SSH
    const scriptContent = await readFile(cliScriptPath);
    const pipedOutput = await new Promise((resolve, reject) => {
      const child = spawn(process.execPath, ["-", "list", "--data-path", root], {
        stdio: ["pipe", "pipe", "pipe"],
      });
      const chunks = [];
      const errChunks = [];
      child.stdout.on("data", (d) => chunks.push(d));
      child.stderr.on("data", (d) => errChunks.push(d));
      child.on("error", reject);
      child.on("close", (code) => {
        if (code !== 0) {
          reject(new Error(`piped node exited ${code}: ${Buffer.concat(errChunks).toString("utf8")}`));
        } else {
          resolve(Buffer.concat(chunks).toString("utf8"));
        }
      });
      child.stdin.end(scriptContent);
    });

    const pipedPayload = JSON.parse(pipedOutput);
    assert.equal(pipedPayload.ok, true);
    assert.equal(pipedPayload.data.summary.healthyModules, 2);
    assert.equal(pipedPayload.data.summary.nestedDirectories, 0);

    // 4. In-process runCli error formatting check
    let captured = "";
    const exitCode = await runCli(["unknown-subcmd"], {
      stdout: { write: (str) => { captured += str; } },
    });
    assert.equal(exitCode, 1);
    const errPayload = JSON.parse(captured);
    assert.equal(errPayload.ok, false);
    assert.equal(errPayload.error.code, "INPUT_INVALID");
  });
});
