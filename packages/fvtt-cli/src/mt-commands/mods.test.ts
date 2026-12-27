import { createHash } from "node:crypto";
import { createServer } from "node:http";
import { mkdir, mkdtemp, readFile, rm, stat, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import path from "node:path";
import { deflateRawSync } from "node:zlib";
import { Command } from "commander";
import { afterEach, describe, expect, it, vi } from "vitest";
import { CliError } from "../errors.js";
import {
  installModuleById,
  installModuleFromManifestUrl,
  installModuleFromZip,
  listFoundryMods,
  registerModsCommands,
  repairNestedModules,
  resolveFoundryDataPath,
} from "./mods.js";

const tempDirs: string[] = [];
const closeCallbacks: Array<() => Promise<void>> = [];

async function makeTempDir(prefix = "fvtt-mods-test-"): Promise<string> {
  const dir = await mkdtemp(path.join(tmpdir(), prefix));
  tempDirs.push(dir);
  return dir;
}

async function exists(target: string): Promise<boolean> {
  try {
    await stat(target);
    return true;
  } catch {
    return false;
  }
}

async function writeJsonFile(filePath: string, value: unknown): Promise<void> {
  await mkdir(path.dirname(filePath), { recursive: true });
  await writeFile(filePath, `${JSON.stringify(value, null, 2)}\n`, "utf8");
}

function crc32(buffer: Buffer): number {
  let crc = 0xffffffff;
  for (let i = 0; i < buffer.length; i += 1) {
    crc ^= buffer[i]!;
    for (let bit = 0; bit < 8; bit += 1) {
      crc = (crc >>> 1) ^ (0xedb88320 & -(crc & 1));
    }
  }
  return (crc ^ 0xffffffff) >>> 0;
}

/**
 * Pure-Node ZIP builder for deterministic, zero-dependency test archives.
 */
function buildZipBuffer(
  entries: Array<{ name: string; content: string | Buffer; deflate?: boolean }>
): Buffer {
  const localParts: Buffer[] = [];
  const centralParts: Buffer[] = [];
  let offset = 0;

  for (const entry of entries) {
    const nameBuf = Buffer.from(entry.name, "utf8");
    const rawBuf = Buffer.isBuffer(entry.content) ? entry.content : Buffer.from(entry.content, "utf8");
    const useDeflate = entry.deflate === true;
    const method = useDeflate ? 8 : 0;
    const dataBuf = useDeflate ? deflateRawSync(rawBuf) : rawBuf;
    const crc = crc32(rawBuf);

    const localHeader = Buffer.alloc(30);
    localHeader.writeUInt32LE(0x04034b50, 0);
    localHeader.writeUInt16LE(20, 4);
    localHeader.writeUInt16LE(0x0800, 6); // UTF-8
    localHeader.writeUInt16LE(method, 8);
    localHeader.writeUInt16LE(0, 10);
    localHeader.writeUInt16LE(0, 12);
    localHeader.writeUInt32LE(crc, 14);
    localHeader.writeUInt32LE(dataBuf.length, 18);
    localHeader.writeUInt32LE(rawBuf.length, 22);
    localHeader.writeUInt16LE(nameBuf.length, 26);
    localHeader.writeUInt16LE(0, 28);

    localParts.push(localHeader, nameBuf, dataBuf);

    const centralHeader = Buffer.alloc(46);
    centralHeader.writeUInt32LE(0x02014b50, 0);
    centralHeader.writeUInt16LE(20, 4);
    centralHeader.writeUInt16LE(20, 6);
    centralHeader.writeUInt16LE(0x0800, 8);
    centralHeader.writeUInt16LE(method, 10);
    centralHeader.writeUInt16LE(0, 12);
    centralHeader.writeUInt16LE(0, 14);
    centralHeader.writeUInt32LE(crc, 16);
    centralHeader.writeUInt32LE(dataBuf.length, 20);
    centralHeader.writeUInt32LE(rawBuf.length, 24);
    centralHeader.writeUInt16LE(nameBuf.length, 28);
    centralHeader.writeUInt16LE(0, 30);
    centralHeader.writeUInt16LE(0, 32);
    centralHeader.writeUInt16LE(0, 34);
    centralHeader.writeUInt16LE(0, 36);
    centralHeader.writeUInt32LE(0, 38);
    centralHeader.writeUInt32LE(offset, 42);

    centralParts.push(centralHeader, nameBuf);
    offset += localHeader.length + nameBuf.length + dataBuf.length;
  }

  const centralDir = Buffer.concat(centralParts);
  const eocd = Buffer.alloc(22);
  eocd.writeUInt32LE(0x06054b50, 0);
  eocd.writeUInt16LE(0, 4);
  eocd.writeUInt16LE(0, 6);
  eocd.writeUInt16LE(entries.length, 8);
  eocd.writeUInt16LE(entries.length, 10);
  eocd.writeUInt32LE(centralDir.length, 12);
  eocd.writeUInt32LE(offset, 16);
  eocd.writeUInt16LE(0, 20);

  return Buffer.concat([...localParts, centralDir, eocd]);
}

async function runRegisteredCommand(args: string[]): Promise<{ stdout: string; json: any }> {
  const program = new Command();
  program.exitOverride();
  registerModsCommands(program);

  const chunks: string[] = [];
  const writeSpy = vi.spyOn(process.stdout, "write").mockImplementation(((chunk: unknown) => {
    chunks.push(typeof chunk === "string" ? chunk : Buffer.from(chunk as Uint8Array).toString("utf8"));
    return true;
  }) as typeof process.stdout.write);

  try {
    await program.parseAsync(["node", "arcanedesk-cli", ...args]);
  } finally {
    writeSpy.mockRestore();
  }

  const stdout = chunks.join("");
  return { stdout, json: stdout.trim() ? JSON.parse(stdout) : null };
}

async function createSampleSandbox(): Promise<{ rootDir: string; dataDir: string }> {
  const rootDir = await makeTempDir("fvtt-sandbox-");
  const dataDir = path.join(rootDir, "Data");

  await writeJsonFile(path.join(rootDir, "Config", "options.json"), {
    dataPath: "Data",
    port: 30000,
  });

  // System: dnd5e 5.3.3
  await writeJsonFile(path.join(dataDir, "systems", "dnd5e", "system.json"), {
    id: "dnd5e",
    title: "Dungeons & Dragons Fifth Edition",
    version: "5.3.3",
    compatibility: { minimum: "12", verified: "13" },
  });

  // Builtin Arcane module
  await writeJsonFile(
    path.join(dataDir, "modules", "arcane-combat-helper", "module.json"),
    {
      id: "arcane-combat-helper",
      title: "Arcane Combat Helper (Built-in)",
      version: "2.4.0",
      compatibility: { minimum: "12", verified: "13", maximum: "13" },
      relationships: {
        systems: [{ id: "dnd5e", type: "system", compatibility: { minimum: "4.0.0" } }],
      },
    }
  );
  await writeFile(
    path.join(dataDir, "modules", "arcane-combat-helper", "main.js"),
    "// builtin\n",
    "utf8"
  );

  // Normal third-party module
  await writeJsonFile(path.join(dataDir, "modules", "socketlib", "module.json"), {
    id: "socketlib",
    title: "socketlib",
    version: "1.1.2",
    compatibility: { minimum: "11", verified: "13" },
  });

  // Nested extracted wrapper directory
  await writeJsonFile(
    path.join(dataDir, "modules", "visual-dice-4.6.10-master", "visual-dice", "module.json"),
    {
      id: "visual-dice",
      title: "Visual Dice",
      version: "4.6.10",
      compatibility: { minimum: "11", verified: "13", maximum: "13" },
      relationships: { requires: [] },
    }
  );
  await mkdir(
    path.join(dataDir, "modules", "visual-dice-4.6.10-master", "visual-dice", "scripts"),
    { recursive: true }
  );
  await writeFile(
    path.join(dataDir, "modules", "visual-dice-4.6.10-master", "visual-dice", "scripts", "main.js"),
    "// visual-dice\n",
    "utf8"
  );

  // Empty broken directory without manifest
  await mkdir(path.join(dataDir, "modules", "broken-empty-mod"), { recursive: true });

  return { rootDir, dataDir };
}

afterEach(async () => {
  await Promise.all(closeCallbacks.splice(0).map(fn => fn()));
  await Promise.all(tempDirs.splice(0).map(dir => rm(dir, { recursive: true, force: true })));
  delete process.env.ARCANEDESK_MOD_MIRROR_URL;
});

describe("resolveFoundryDataPath", () => {
  it("resolves Foundry root via Config/options.json and direct Data/ directory", async () => {
    const { rootDir, dataDir } = await createSampleSandbox();

    const fromRoot = await resolveFoundryDataPath(rootDir);
    expect(fromRoot.dataPath).toBe(dataDir);
    expect(fromRoot.optionsPath).toBe(path.join(rootDir, "Config", "options.json"));

    const fromDirect = await resolveFoundryDataPath(dataDir);
    expect(fromDirect.dataPath).toBe(dataDir);
  });

  it("throws CliError on non-existent path", async () => {
    await expect(resolveFoundryDataPath(path.join(tmpdir(), "does-not-exist-fvtt-xyz"))).rejects.toThrow(
      CliError
    );
  });
});

describe("mods-list", () => {
  it("reports systems, normal modules, builtin arcane-* modules, nested wrappers, and missing manifests", async () => {
    const { rootDir, dataDir } = await createSampleSandbox();

    const { json } = await runRegisteredCommand(["mods-list", "--data-path", rootDir, "--json"]);
    expect(json.ok).toBe(true);
    expect(json.meta).toEqual({ action: "mods-list" });

    const data = json.data;
    expect(data.dataPath).toBe(dataDir);
    expect(data.systems).toHaveLength(1);
    expect(data.systems[0]).toMatchObject({
      id: "dnd5e",
      version: "5.3.3",
      dirName: "dnd5e",
    });

    const byDir = new Map<string, any>(data.modules.map((m: any) => [m.dirName, m]));

    const builtin = byDir.get("arcane-combat-helper");
    expect(builtin).toMatchObject({
      id: "arcane-combat-helper",
      version: "2.4.0",
      dirMatchesId: true,
      isBuiltinArcane: true,
      status: "ok",
    });
    expect(builtin.compatibilityCheck.compatible).toBe(true);

    const normal = byDir.get("socketlib");
    expect(normal).toMatchObject({
      id: "socketlib",
      version: "1.1.2",
      dirMatchesId: true,
      isBuiltinArcane: false,
      status: "ok",
    });

    const nested = byDir.get("visual-dice-4.6.10-master");
    expect(nested).toMatchObject({
      dirName: "visual-dice-4.6.10-master",
      issue: "nested_directory",
      detectedId: "visual-dice",
      expectedDir: "visual-dice",
      nestedSubDir: "visual-dice",
      status: "issue",
    });
    expect(nested.detectedManifestPath).toBe(
      path.join(dataDir, "modules", "visual-dice-4.6.10-master", "visual-dice", "module.json")
    );

    const broken = byDir.get("broken-empty-mod");
    expect(broken).toMatchObject({
      dirName: "broken-empty-mod",
      issue: "missing_manifest",
      status: "issue",
    });

    expect(data.summary).toMatchObject({
      totalSystems: 1,
      totalModules: 4,
      healthyModules: 2,
      builtinArcaneModules: 1,
      nestedDirectories: 1,
      missingManifests: 1,
      issuesCount: 2,
    });
  });
});

describe("mods-install write guard (--yes)", () => {
  it("rejects mutating writes when --yes is omitted and leaves filesystem untouched", async () => {
    const { rootDir, dataDir } = await createSampleSandbox();

    await expect(
      runRegisteredCommand(["mods-install", "--data-path", rootDir, "--repair-nested"])
    ).rejects.toMatchObject({
      code: "INPUT_INVALID",
    });

    // Nested directory must remain untouched
    expect(
      await exists(
        path.join(dataDir, "modules", "visual-dice-4.6.10-master", "visual-dice", "module.json")
      )
    ).toBe(true);
    expect(await exists(path.join(dataDir, "modules", "visual-dice"))).toBe(false);
  });

  it("rejects invoking mods-install with zero or multiple modes", async () => {
    const { rootDir } = await createSampleSandbox();

    await expect(
      runRegisteredCommand(["mods-install", "--data-path", rootDir, "--yes"])
    ).rejects.toMatchObject({ code: "INPUT_INVALID" });

    await expect(
      runRegisteredCommand([
        "mods-install",
        "--data-path",
        rootDir,
        "--repair-nested",
        "--module-id",
        "foo",
        "--yes",
      ])
    ).rejects.toMatchObject({ code: "INPUT_INVALID" });
  });
});

describe("mods-install --repair-nested", () => {
  it("promotes nested wrapper dir cleanly without disturbing sibling modules", async () => {
    const { rootDir, dataDir } = await createSampleSandbox();

    const { json } = await runRegisteredCommand([
      "mods-install",
      "--data-path",
      rootDir,
      "--repair-nested",
      "--yes",
      "--json",
    ]);

    expect(json.ok).toBe(true);
    expect(json.meta).toMatchObject({ action: "mods-install", mode: "repair-nested", write: true });
    expect(json.data.repaired).toHaveLength(1);
    expect(json.data.repaired[0]).toMatchObject({
      id: "visual-dice",
      version: "4.6.10",
      installedDir: path.join(dataDir, "modules", "visual-dice"),
      manifestPath: path.join(dataDir, "modules", "visual-dice", "module.json"),
    });

    // Promoted files exist at Data/modules/<id>/
    expect(await exists(path.join(dataDir, "modules", "visual-dice", "module.json"))).toBe(true);
    expect(await exists(path.join(dataDir, "modules", "visual-dice", "scripts", "main.js"))).toBe(
      true
    );
    // Leftover wrapper directory is gone
    expect(await exists(path.join(dataDir, "modules", "visual-dice-4.6.10-master"))).toBe(false);

    // Sibling modules remain untouched
    expect(
      await readFile(path.join(dataDir, "modules", "arcane-combat-helper", "main.js"), "utf8")
    ).toBe("// builtin\n");
    expect(await exists(path.join(dataDir, "modules", "socketlib", "module.json"))).toBe(true);
  });

  it("handles self-named nested wrapper (Data/modules/foo/foo/module.json)", async () => {
    const { rootDir, dataDir } = await createSampleSandbox();
    await writeJsonFile(path.join(dataDir, "modules", "same-name", "same-name", "module.json"), {
      id: "same-name",
      title: "Same Name",
      version: "1.0.0",
    });

    const result = await repairNestedModules(rootDir, "same-name");
    expect(result.repaired).toHaveLength(1);
    expect(await exists(path.join(dataDir, "modules", "same-name", "module.json"))).toBe(true);
    expect(await exists(path.join(dataDir, "modules", "same-name", "same-name"))).toBe(false);
  });

  it("refuses to clobber an existing sibling module with the same target id", async () => {
    const { rootDir, dataDir } = await createSampleSandbox();
    await writeJsonFile(path.join(dataDir, "modules", "visual-dice", "module.json"), {
      id: "visual-dice",
      title: "Existing Visual Dice",
      version: "4.5.0",
    });

    await expect(repairNestedModules(rootDir, "visual-dice-4.6.10-master")).rejects.toMatchObject({
      code: "MODULE_TARGET_EXISTS",
    });

    const existing = JSON.parse(
      await readFile(path.join(dataDir, "modules", "visual-dice", "module.json"), "utf8")
    );
    expect(existing.version).toBe("4.5.0");
  });
});

describe("mods-install --zip", () => {
  it("extracts a wrapped DEFLATE zip into Data/modules/<id>/ and unwraps the top-level folder", async () => {
    const { rootDir, dataDir } = await createSampleSandbox();
    const archiveDir = await makeTempDir("fvtt-zip-");
    const zipPath = path.join(archiveDir, "action-bar-release.zip");

    const zipBytes = buildZipBuffer([
      {
        name: "action-bar-2.0.0/module.json",
        content: JSON.stringify({
          id: "action-bar-dnd5e",
          title: "Action Bar 5e",
          version: "2.0.0",
          compatibility: { minimum: "12", verified: "13" },
          relationships: {
            systems: [{ id: "dnd5e", type: "system", compatibility: { minimum: "5.0.0" } }],
          },
        }),
        deflate: true,
      },
      {
        name: "action-bar-2.0.0/scripts/hud.js",
        content: "console.log('action bar');\n",
        deflate: true,
      },
    ]);
    await writeFile(zipPath, zipBytes);

    const { json } = await runRegisteredCommand([
      "mods-install",
      "--data-path",
      rootDir,
      "--zip",
      zipPath,
      "--yes",
      "--json",
    ]);

    expect(json.ok).toBe(true);
    expect(json.data.unwrappedDirectory).toBe("action-bar-2.0.0");
    expect(json.data.module).toMatchObject({
      id: "action-bar-dnd5e",
      version: "2.0.0",
      installedDir: path.join(dataDir, "modules", "action-bar-dnd5e"),
    });
    expect(await exists(path.join(dataDir, "modules", "action-bar-dnd5e", "module.json"))).toBe(
      true
    );
    expect(
      await readFile(path.join(dataDir, "modules", "action-bar-dnd5e", "scripts", "hud.js"), "utf8")
    ).toBe("console.log('action bar');\n");

    // Verify mods-list sees it as healthy
    const listing = await listFoundryMods(rootDir);
    const installed = listing.modules.find(m => m.id === "action-bar-dnd5e");
    expect(installed?.status).toBe("ok");
  });

  it("rejects archives incompatible with installed system version", async () => {
    const { rootDir, dataDir } = await createSampleSandbox();
    const archiveDir = await makeTempDir("fvtt-zip-incompat-");
    const zipPath = path.join(archiveDir, "future-mod.zip");

    const zipBytes = buildZipBuffer([
      {
        name: "module.json",
        content: JSON.stringify({
          id: "future-5e-mod",
          title: "Future 5e Mod",
          version: "9.0.0",
          relationships: {
            systems: [{ id: "dnd5e", type: "system", compatibility: { minimum: "6.0.0" } }],
          },
        }),
      },
    ]);
    await writeFile(zipPath, zipBytes);

    await expect(installModuleFromZip(rootDir, zipPath)).rejects.toMatchObject({
      code: "INCOMPATIBLE_MODULE",
    });
    expect(await exists(path.join(dataDir, "modules", "future-5e-mod"))).toBe(false);
  });

  it("rejects archives containing zip-slip traversal paths", async () => {
    const { rootDir } = await createSampleSandbox();
    const archiveDir = await makeTempDir("fvtt-zip-slip-");
    const zipPath = path.join(archiveDir, "evil.zip");

    const zipBytes = buildZipBuffer([
      { name: "../escaped.txt", content: "bad" },
      { name: "module.json", content: JSON.stringify({ id: "evil", version: "1.0.0" }) },
    ]);
    await writeFile(zipPath, zipBytes);

    await expect(installModuleFromZip(rootDir, zipPath)).rejects.toMatchObject({
      code: "INVALID_MODULE_ARCHIVE",
    });
  });
});

describe("mods-install --manifest-url and --module-id", () => {
  it("fetches manifest JSON, validates system compatibility, downloads zip, and installs", async () => {
    const { rootDir, dataDir } = await createSampleSandbox();

    const zipBytes = buildZipBuffer([
      {
        name: "remote-hud/module.json",
        content: JSON.stringify({
          id: "remote-hud",
          title: "Remote HUD",
          version: "1.2.3",
          relationships: {
            systems: [{ id: "dnd5e", type: "system", compatibility: { minimum: "4.0.0" } }],
          },
        }),
        deflate: true,
      },
      { name: "remote-hud/index.js", content: "// hud\n", deflate: true },
    ]);

    let baseUrl = "";
    const server = createServer((req, res) => {
      if (req.url === "/module.json") {
        res.setHeader("content-type", "application/json");
        res.end(
          JSON.stringify({
            id: "remote-hud",
            title: "Remote HUD",
            version: "1.2.3",
            download: `${baseUrl}/remote-hud.zip`,
            relationships: {
              systems: [{ id: "dnd5e", type: "system", compatibility: { minimum: "4.0.0" } }],
            },
          })
        );
        return;
      }
      if (req.url === "/remote-hud.zip") {
        res.setHeader("content-type", "application/zip");
        res.end(zipBytes);
        return;
      }
      res.statusCode = 404;
      res.end("not found");
    });
    await new Promise<void>(resolve => server.listen(0, "127.0.0.1", resolve));
    const addr = server.address();
    if (!addr || typeof addr === "string") throw new Error("failed to bind");
    baseUrl = `http://127.0.0.1:${addr.port}`;
    closeCallbacks.push(
      () => new Promise<void>((resolve, reject) => server.close(err => (err ? reject(err) : resolve())))
    );

    const result = await installModuleFromManifestUrl(rootDir, `${baseUrl}/module.json`);
    expect(result.action).toBe("install-manifest");
    expect(result.module.id).toBe("remote-hud");
    expect(await exists(path.join(dataDir, "modules", "remote-hud", "index.js"))).toBe(true);
  });

  it("installs a module by ID via ARCANEDESK_MOD_MIRROR_URL with SHA-256 verification", async () => {
    const { rootDir, dataDir } = await createSampleSandbox();

    const zipBytes = buildZipBuffer([
      {
        name: "mirror-mod/module.json",
        content: JSON.stringify({
          id: "mirror-mod",
          title: "Mirror Mod",
          version: "3.1.0",
        }),
      },
      { name: "mirror-mod/main.js", content: "// from mirror\n" },
    ]);
    const sha256 = createHash("sha256").update(zipBytes).digest("hex");

    let baseUrl = "";
    const server = createServer((req, res) => {
      if (req.url === "/index.json") {
        res.setHeader("content-type", "application/json");
        res.end(
          JSON.stringify({
            packages: [
              {
                id: "mirror-mod",
                version: "3.1.0",
                zipUrl: `${baseUrl}/mirror-mod.zip`,
                sha256,
              },
            ],
          })
        );
        return;
      }
      if (req.url === "/mirror-mod.zip") {
        res.setHeader("content-type", "application/zip");
        res.end(zipBytes);
        return;
      }
      res.statusCode = 404;
      res.end("not found");
    });
    await new Promise<void>(resolve => server.listen(0, "127.0.0.1", resolve));
    const addr = server.address();
    if (!addr || typeof addr === "string") throw new Error("failed to bind");
    baseUrl = `http://127.0.0.1:${addr.port}`;
    closeCallbacks.push(
      () => new Promise<void>((resolve, reject) => server.close(err => (err ? reject(err) : resolve())))
    );

    process.env.ARCANEDESK_MOD_MIRROR_URL = `${baseUrl}/index.json`;
    const { json } = await runRegisteredCommand([
      "mods-install",
      "--data-path",
      rootDir,
      "--module-id",
      "mirror-mod",
      "--yes",
      "--json",
    ]);

    expect(json.ok).toBe(true);
    expect(json.data.module.id).toBe("mirror-mod");
    expect(await exists(path.join(dataDir, "modules", "mirror-mod", "main.js"))).toBe(true);

    // Unknown module returns actionable not_found status
    const missing = await installModuleById(rootDir, "nonexistent-module", {
      mirrorUrl: `${baseUrl}/index.json`,
    });
    expect("status" in missing && missing.status).toBe("not_found");
  });
});
