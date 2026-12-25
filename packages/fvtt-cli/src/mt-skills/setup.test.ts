import { createServer } from "node:http";
import {
  mkdir,
  mkdtemp,
  readFile,
  readdir,
  rm,
  stat,
  writeFile,
} from "node:fs/promises";
import { homedir, tmpdir } from "node:os";
import { dirname, join, resolve } from "node:path";
import { afterEach, describe, expect, it } from "vitest";
import { sha256Buffer } from "./bundle.js";
import { SKILLS_HOME_ENV, resolveSkillsDirectory } from "./paths.js";
import { runCli } from "../testing/run-cli.js";

interface TestServer {
  url: string;
  close: () => Promise<void>;
}

interface TreeEntry {
  path: string;
  sha256: string;
  mtimeMs: number;
}

const temporaryDirectories: string[] = [];
const servers: TestServer[] = [];

const defaultFiles: Record<string, string> = {
  "arcane-cli-shared/SKILL.md": "# shared\n",
  "arcane-cli-mt-campaigns/SKILL.md": "# campaigns\n",
};

async function temporaryDirectory(): Promise<string> {
  const directory = await mkdtemp(join(tmpdir(), "fvtt-cli-setup-"));
  temporaryDirectories.push(directory);
  return directory;
}

afterEach(async () => {
  await Promise.all(servers.splice(0).map(server => server.close()));
  await Promise.all(
    temporaryDirectories.splice(0).map(directory => rm(directory, { recursive: true, force: true }))
  );
});

async function startServer(routes: Map<string, Buffer>): Promise<TestServer> {
  const server = createServer((request, response) => {
    const body = routes.get(request.url ?? "");
    if (!body) {
      response.statusCode = 404;
      response.end("not found");
      return;
    }
    response.setHeader("content-length", String(body.length));
    response.setHeader("content-type", "application/octet-stream");
    response.end(body);
  });
  await new Promise<void>(resolve => server.listen(0, "127.0.0.1", resolve));
  const address = server.address();
  if (!address || typeof address === "string") throw new Error("server did not bind to a port");
  const testServer: TestServer = {
    url: `http://127.0.0.1:${address.port}`,
    close: () =>
      new Promise<void>((resolve, reject) => {
        server.close(error => (error ? reject(error) : resolve()));
      }),
  };
  servers.push(testServer);
  return testServer;
}

function remoteRoutes(revision: number, minCliVersion = "0.1.0"): Map<string, Buffer> {
  const manifest = {
    schemaVersion: 1,
    revision,
    minCliVersion,
    bundle: { path: "bundle.tar.gz", sha256: "a".repeat(64), size: 0 },
    files: [],
  };
  const routes = new Map<string, Buffer>();
  routes.set("/latest.json", Buffer.from(JSON.stringify({ schemaVersion: 1, revision })));
  routes.set(`/${revision}/manifest.json`, Buffer.from(JSON.stringify(manifest)));
  return routes;
}

function missingBaseUrl(): string {
  return "http://127.0.0.1:1";
}

async function installSkills(
  directory: string,
  revision: number,
  options: { files?: Record<string, string>; omitSha?: boolean } = {}
): Promise<void> {
  const files = options.files ?? defaultFiles;
  await mkdir(directory, { recursive: true });
  for (const [relative, content] of Object.entries(files)) {
    const target = join(directory, ...relative.split("/"));
    await mkdir(dirname(target), { recursive: true });
    await writeFile(target, content);
  }
  const manifest = {
    schemaVersion: 1,
    revision,
    minCliVersion: "0.1.0",
    source: "baseline",
    bundle: { sha256: "0".repeat(64), size: 0 },
    files: Object.entries(files).map(([path, content]) => {
      const entry: Record<string, unknown> = { path };
      if (options.omitSha !== true) entry.sha256 = sha256Buffer(Buffer.from(content));
      return entry;
    }),
  };
  await writeFile(
    join(directory, ".arcane-skill-manifest.json"),
    `${JSON.stringify(manifest, null, 2)}\n`
  );
}

async function snapshotTree(directory: string): Promise<TreeEntry[]> {
  const entries: TreeEntry[] = [];
  const walk = async (current: string, prefix: string): Promise<void> => {
    const listing = await readdir(current, { withFileTypes: true });
    listing.sort((left, right) => (left.name < right.name ? -1 : 1));
    for (const entry of listing) {
      const relative = prefix.length > 0 ? `${prefix}/${entry.name}` : entry.name;
      const absolute = join(current, entry.name);
      if (entry.isDirectory()) {
        await walk(absolute, relative);
        continue;
      }
      entries.push({
        path: relative,
        sha256: sha256Buffer(await readFile(absolute)),
        mtimeMs: (await stat(absolute)).mtimeMs,
      });
    }
  };
  await walk(directory, "");
  return entries;
}

function setupEnv(skillsDirectory: string, baseUrl: string): Record<string, string> {
  return {
    [SKILLS_HOME_ENV]: skillsDirectory,
    ARCANE_CLI_SKILLS_BASE_URL: baseUrl,
    ARCANE_REGION: "cn",
  };
}

describe("resolveSkillsDirectory", () => {
  it("uses the environment override and falls back to the home directory", () => {
    expect(resolveSkillsDirectory({ [SKILLS_HOME_ENV]: "/tmp/arcane-skills" })).toBe(
      resolve("/tmp/arcane-skills")
    );
    expect(resolveSkillsDirectory({ [SKILLS_HOME_ENV]: "   " })).toBe(
      join(homedir(), ".arcane-fvtt", "skills")
    );
  });
});

describe("setup skills read model", () => {
  it("reports an uninstalled directory and a newer remote revision", async () => {
    const cwd = await temporaryDirectory();
    const skillsDirectory = join(cwd, "skills");
    const server = await startServer(remoteRoutes(4));

    const result = await runCli(["setup", "--json"], {
      port: 1,
      env: setupEnv(skillsDirectory, server.url),
    });

    expect(result.code).toBe(0);
    const skills = result.json.data.skills;
    expect(skills.directory).toBe(skillsDirectory);
    expect(skills.installedRevision).toBe(0);
    expect(skills.installedValid).toBe(true);
    expect(skills).not.toHaveProperty("installedReason");
    expect(skills.latestRevision).toBe(4);
    expect(skills.bundledRevision).toBe(4);
    expect(skills.minCliVersion).toBe("0.1.0");
    expect(skills.updateAvailable).toBe(true);
    expect(skills.pullAllowed).toBe(true);
    expect(skills).not.toHaveProperty("reason");
    expect(result.json.data.next).toMatchObject({
      update: expect.stringContaining("arcanedesk-cli update"),
      updateCli: expect.stringContaining("update cli"),
      updateSkills: expect.stringContaining("update skills"),
      doctor: expect.stringContaining("doctor"),
    });
  });

  it("reports a verified installed revision and the available update", async () => {
    const cwd = await temporaryDirectory();
    const skillsDirectory = join(cwd, "skills");
    await installSkills(skillsDirectory, 2);
    const server = await startServer(remoteRoutes(4));

    const result = await runCli(["setup", "--json"], {
      port: 1,
      env: setupEnv(skillsDirectory, server.url),
    });

    expect(result.code).toBe(0);
    expect(result.json.data.skills).toMatchObject({
      directory: skillsDirectory,
      installedRevision: 2,
      installedValid: true,
      latestRevision: 4,
      bundledRevision: 4,
      minCliVersion: "0.1.0",
      updateAvailable: true,
      pullAllowed: true,
    });
    expect(result.json.data.skills).not.toHaveProperty("reason");
  });

  it("marks the same revision as up to date", async () => {
    const cwd = await temporaryDirectory();
    const skillsDirectory = join(cwd, "skills");
    await installSkills(skillsDirectory, 2);
    const server = await startServer(remoteRoutes(2));

    const result = await runCli(["setup", "--json"], {
      port: 1,
      env: setupEnv(skillsDirectory, server.url),
    });

    expect(result.code).toBe(0);
    expect(result.json.data.skills).toMatchObject({
      installedRevision: 2,
      latestRevision: 2,
      updateAvailable: false,
      pullAllowed: true,
    });
    expect(result.json.data.skills.reason).toContain("up to date");
  });

  it("refuses to downgrade below the installed revision", async () => {
    const cwd = await temporaryDirectory();
    const skillsDirectory = join(cwd, "skills");
    await installSkills(skillsDirectory, 3);
    const server = await startServer(remoteRoutes(2));

    const result = await runCli(["setup", "--json"], {
      port: 1,
      env: setupEnv(skillsDirectory, server.url),
    });

    expect(result.code).toBe(0);
    expect(result.json.data.skills).toMatchObject({
      installedRevision: 3,
      latestRevision: 2,
      updateAvailable: false,
    });
    expect(result.json.data.skills.reason).toContain("downgrade");
  });

  it("blocks a bundle that requires a newer CLI", async () => {
    const cwd = await temporaryDirectory();
    const skillsDirectory = join(cwd, "skills");
    await installSkills(skillsDirectory, 2);
    const server = await startServer(remoteRoutes(4, "9.0.0"));

    const result = await runCli(["setup", "--json"], {
      port: 1,
      env: setupEnv(skillsDirectory, server.url),
    });

    expect(result.code).toBe(0);
    expect(result.json.data.skills).toMatchObject({
      installedRevision: 2,
      latestRevision: 4,
      minCliVersion: "9.0.0",
      updateAvailable: false,
      pullAllowed: false,
    });
    expect(result.json.data.skills.reason).toContain(">= 9.0.0");
    expect(result.json.data.next.updateCli).toContain("update cli");
  });

  it("keeps the installed revision when the network is unavailable", async () => {
    const cwd = await temporaryDirectory();
    const skillsDirectory = join(cwd, "skills");
    await installSkills(skillsDirectory, 2);

    const result = await runCli(["setup", "--json"], {
      port: 1,
      env: setupEnv(skillsDirectory, missingBaseUrl()),
    });

    expect(result.code).toBe(0);
    expect(result.json.data.skills).toMatchObject({
      installedRevision: 2,
      installedValid: true,
      latestRevision: null,
      bundledRevision: 4,
      minCliVersion: "0.3.1",
      updateAvailable: false,
      pullAllowed: false,
    });
    expect(typeof result.json.data.skills.reason).toBe("string");
    expect(result.json.data.skills.reason.length).toBeGreaterThan(0);
  });

  it("marks an unparseable manifest as untrusted", async () => {
    const cwd = await temporaryDirectory();
    const skillsDirectory = join(cwd, "skills");
    await mkdir(skillsDirectory);
    await writeFile(join(skillsDirectory, ".arcane-skill-manifest.json"), "{not json");
    const server = await startServer(remoteRoutes(4));

    const result = await runCli(["setup", "--json"], {
      port: 1,
      env: setupEnv(skillsDirectory, server.url),
    });

    expect(result.code).toBe(0);
    expect(result.json.data.skills).toMatchObject({
      installedRevision: 0,
      installedValid: false,
      updateAvailable: true,
    });
    expect(result.json.data.skills.installedReason).toContain("not valid JSON");
    expect(result.json.data.skills.reason).toContain("not usable");
  });

  it("marks a managed directory with a mismatched file hash as untrusted", async () => {
    const cwd = await temporaryDirectory();
    const skillsDirectory = join(cwd, "skills");
    await installSkills(skillsDirectory, 2);
    await writeFile(join(skillsDirectory, "arcane-cli-shared", "SKILL.md"), "# tampered\n");
    const server = await startServer(remoteRoutes(4));

    const result = await runCli(["setup", "--json"], {
      port: 1,
      env: setupEnv(skillsDirectory, server.url),
    });

    expect(result.code).toBe(0);
    expect(result.json.data.skills.installedValid).toBe(false);
    expect(result.json.data.skills.installedRevision).toBe(0);
    expect(result.json.data.skills.installedReason).toContain("SHA-256");
    expect(result.json.data.skills.updateAvailable).toBe(true);
  });

  it("marks a manifest with an unsafe path as untrusted", async () => {
    const cwd = await temporaryDirectory();
    const skillsDirectory = join(cwd, "skills");
    await mkdir(skillsDirectory);
    await writeFile(
      join(skillsDirectory, ".arcane-skill-manifest.json"),
      JSON.stringify({
        schemaVersion: 1,
        revision: 9,
        minCliVersion: "0.1.0",
        bundle: { sha256: "0".repeat(64), size: 0 },
        files: [{ path: "../escape", sha256: "a".repeat(64) }],
      })
    );
    const server = await startServer(remoteRoutes(4));

    const result = await runCli(["setup", "--json"], {
      port: 1,
      env: setupEnv(skillsDirectory, server.url),
    });

    expect(result.code).toBe(0);
    expect(result.json.data.skills.installedValid).toBe(false);
    expect(result.json.data.skills.installedReason).toContain("'..'");
  });

  it("does not trust a non-empty directory without a managed manifest", async () => {
    const cwd = await temporaryDirectory();
    const skillsDirectory = join(cwd, "skills");
    await mkdir(skillsDirectory);
    await writeFile(join(skillsDirectory, "keep.txt"), "keep");
    const server = await startServer(remoteRoutes(4));

    const result = await runCli(["setup", "--json"], {
      port: 1,
      env: setupEnv(skillsDirectory, server.url),
    });

    expect(result.code).toBe(0);
    expect(result.json.data.skills.installedValid).toBe(false);
    expect(result.json.data.skills.installedReason).toContain(".arcane-skill-manifest.json");
    expect(result.json.data.skills.updateAvailable).toBe(true);
  });

  it("does not modify the installed directory", async () => {
    const cwd = await temporaryDirectory();
    const skillsDirectory = join(cwd, "skills");
    await installSkills(skillsDirectory, 2);
    const before = await snapshotTree(skillsDirectory);
    const server = await startServer(remoteRoutes(4));

    const result = await runCli(["setup", "--json"], {
      port: 1,
      env: setupEnv(skillsDirectory, server.url),
    });

    expect(result.code).toBe(0);
    expect(result.json.data.skills.installedRevision).toBe(2);
    expect(await snapshotTree(skillsDirectory)).toEqual(before);
  });
});