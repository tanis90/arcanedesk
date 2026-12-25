import { createServer } from "node:http";
import { mkdtemp, mkdir, readFile, rm, stat, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { fileURLToPath } from "node:url";
import { afterEach, describe, expect, it } from "vitest";
import { sha256Buffer } from "./bundle.js";
import { runCli } from "../testing/run-cli.js";

const packageDirectory = fileURLToPath(new URL("../..", import.meta.url));
const baselineDirectory = join(packageDirectory, "dist", "skills-baseline");
const cliPackage = JSON.parse(
  await readFile(join(packageDirectory, "package.json"), "utf8")
) as { version: string };

interface TestServer {
  url: string;
  close: () => Promise<void>;
}

const temporaryDirectories: string[] = [];
const servers: TestServer[] = [];

async function temporaryDirectory(): Promise<string> {
  const directory = await mkdtemp(join(tmpdir(), "fvtt-cli-skills-"));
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

async function baselineRoutes(): Promise<{ routes: Map<string, Buffer>; bundle: Buffer }> {
  const manifest = await readFile(join(baselineDirectory, "manifest.json"));
  const bundle = await readFile(join(baselineDirectory, "bundle.tar.gz"));
  const routes = new Map<string, Buffer>();
  routes.set("/latest.json", Buffer.from('{"schemaVersion":1,"revision":5}'));
  routes.set("/5/manifest.json", manifest);
  routes.set("/5/bundle.tar.gz", bundle);
  return { routes, bundle };
}

function missingBaseUrl(): string {
  return "http://127.0.0.1:1";
}

describe("setup and skill list", () => {
  it("reports CLI, CDP and skills status without throwing on network failure", async () => {
    const result = await runCli(["setup", "--json"], {
      port: 1,
      env: { ARCANE_CLI_SKILLS_BASE_URL: missingBaseUrl(), ARCANE_REGION: "cn" },
    });

    expect(result.code).toBe(0);
    expect(result.json.ok).toBe(true);
    expect(result.json.data.cli.version).toBe(cliPackage.version);
    expect(result.json.data.cli.node).toMatch(/^\d+\.\d+\.\d+/);
    expect(result.json.data.cdp).toEqual({
      reachable: false,
      tabs: 0,
      foundry: 0,
      mtcompat: 0,
    });
    expect(result.json.data.skills).toMatchObject({
      source: missingBaseUrl(),
      latestRevision: null,
      bundledRevision: 5,
      minCliVersion: "0.3.1",
      pullAllowed: false,
    });
    expect(typeof result.json.data.skills.reason).toBe("string");
    expect(result.json.data.next.pull).toContain("skill pull");
    expect(result.json.data.next.doctor).toContain("doctor");
    expect(result.json.data).not.toHaveProperty("installedRevision");
  });

  it("lists all nine baseline skills", async () => {
    const result = await runCli(["skill", "list", "--json"], { port: 1 });

    expect(result.code).toBe(0);
    expect(result.json.data.revision).toBe(5);
    expect(result.json.data.skills).toHaveLength(9);
    const names = result.json.data.skills.map((skill: any) => skill.name).sort();
    expect(names).toEqual([
      "arcane-cli-actor",
      "arcane-cli-fvtt-ops",
      "arcane-cli-item-journal",
      "arcane-cli-live-play",
      "arcane-cli-mt-campaigns",
      "arcane-cli-mt-packs",
      "arcane-cli-scene-encounter",
      "arcane-cli-shared",
      "arcane-cli-troubleshooting",
    ]);
    for (const skill of result.json.data.skills) {
      expect(skill.revision).toBe(5);
      expect(skill.requiresCli).toBe(">=0.3.1");
      expect(skill.description.length).toBeGreaterThan(0);
    }
  });

  it("marks a compatible remote bundle as pullable", async () => {
    const skillHome = await temporaryDirectory();
    const { routes } = await baselineRoutes();
    const server = await startServer(routes);

    const result = await runCli(["setup", "--json"], {
      port: 1,
      env: {
        ARCANE_CLI_SKILLS_BASE_URL: server.url,
        ARCANE_REGION: "cn",
        ARCANE_FVTT_SKILL_HOME: skillHome,
      },
    });

    expect(result.code).toBe(0);
    expect(result.json.data.skills).toEqual({
      directory: skillHome,
      installedRevision: 0,
      installedValid: true,
      source: server.url,
      latestRevision: 5,
      bundledRevision: 5,
      minCliVersion: "0.3.1",
      updateAvailable: true,
      pullAllowed: true,
    });
  });
});

describe("skill pull", () => {
  it("installs the offline baseline with verified hashes and platform-appropriate modes", async () => {
    const cwd = await temporaryDirectory();
    const result = await runCli(["skill", "pull", "--out", "installed", "--offline"], {
      port: 1,
      cwd,
    });

    expect(result.code).toBe(0);
    expect(Buffer.byteLength(result.stdout)).toBeLessThanOrEqual(32 * 1024);
    expect(result.json.data).toMatchObject({
      source: "baseline",
      revision: 5,
      minCliVersion: "0.3.1",
      out: "installed",
    });
    expect(result.json.data.files).toHaveLength(16);

    const output = join(cwd, "installed");
    // Windows has no POSIX permission bits: Node reports 0666 for entries created with 0700/0600.
    const windows = process.platform === "win32";
    const expectedDirectoryMode = windows ? 0o666 : 0o700;
    const expectedFileMode = windows ? 0o666 : 0o600;
    expect((await stat(output)).mode & 0o777).toBe(expectedDirectoryMode);
    expect((await stat(join(output, "arcane-cli-shared"))).mode & 0o777).toBe(expectedDirectoryMode);
    const shared = join(output, "arcane-cli-shared", "SKILL.md");
    expect((await stat(shared)).mode & 0o777).toBe(expectedFileMode);
    expect((await stat(join(output, ".arcane-skill-manifest.json"))).mode & 0o777).toBe(expectedFileMode);

    const installedManifest = JSON.parse(
      await readFile(join(output, ".arcane-skill-manifest.json"), "utf8")
    );
    expect(installedManifest.revision).toBe(5);
    expect(installedManifest.files).toHaveLength(16);

    const files = new Map<string, string>(
      result.json.data.files.map((file: any) => [file.path, file.sha256])
    );
    for (const [relative, expected] of files) {
      const bytes = await readFile(join(output, ...relative.split("/")));
      expect(sha256Buffer(bytes)).toBe(expected);
    }
  });

  it("refuses a non-empty output directory", async () => {
    const cwd = await temporaryDirectory();
    await mkdir(join(cwd, "installed"));
    await writeFile(join(cwd, "installed", "keep.txt"), "keep");

    const result = await runCli(["skill", "pull", "--out", "installed", "--offline"], {
      port: 1,
      cwd,
    });

    expect(result.code).toBe(1);
    expect(result.json.error.code).toBe("OUTPUT_FILE_EXISTS");
    expect(await readFile(join(cwd, "installed", "keep.txt"), "utf8")).toBe("keep");
  });

  it("refuses --update on a directory without a valid manifest", async () => {
    const cwd = await temporaryDirectory();
    await mkdir(join(cwd, "installed"));

    const result = await runCli(["skill", "pull", "--out", "installed", "--offline", "--update"], {
      port: 1,
      cwd,
    });

    expect(result.code).toBe(1);
    expect(result.json.error.code).toBe("INPUT_INVALID");
  });

  it("rejects a revision that does not match the baseline", async () => {
    const cwd = await temporaryDirectory();
    const result = await runCli(
      ["skill", "pull", "--out", "installed", "--offline", "--revision", "999"],
      { port: 1, cwd }
    );

    expect(result.code).toBe(1);
    expect(result.json.error.code).toBe("REVISION_MISMATCH");
  });

  it("installs from a remote base URL", async () => {
    const cwd = await temporaryDirectory();
    const { routes } = await baselineRoutes();
    const server = await startServer(routes);

    const result = await runCli(
      ["skill", "pull", "--out", "remote", "--skills-base-url", server.url],
      { port: 1, cwd }
    );

    expect(result.code).toBe(0);
    expect(result.json.data.source).toBe("remote");
    expect(result.json.data.revision).toBe(5);
    expect((await stat(join(cwd, "remote", ".arcane-skill-manifest.json"))).isFile()).toBe(true);
  });

  it("prefers --skills-base-url over the environment", async () => {
    const cwd = await temporaryDirectory();
    const { routes } = await baselineRoutes();
    const server = await startServer(routes);

    const result = await runCli(
      ["skill", "pull", "--out", "remote", "--skills-base-url", server.url],
      { port: 1, cwd, env: { ARCANE_CLI_SKILLS_BASE_URL: missingBaseUrl() } }
    );

    expect(result.code).toBe(0);
    expect(result.json.data.source).toBe("remote");
  });

  it("replaces a managed directory with --update", async () => {
    const cwd = await temporaryDirectory();
    const first = await runCli(["skill", "pull", "--out", "installed", "--offline"], {
      port: 1,
      cwd,
    });
    expect(first.code).toBe(0);

    const { routes } = await baselineRoutes();
    const server = await startServer(routes);
    const second = await runCli(
      ["skill", "pull", "--out", "installed", "--update", "--skills-base-url", server.url],
      { port: 1, cwd }
    );

    expect(second.code).toBe(0);
    expect(second.json.data.source).toBe("remote");
    const manifest = JSON.parse(
      await readFile(join(cwd, "installed", ".arcane-skill-manifest.json"), "utf8")
    );
    expect(manifest.source).toBe("remote");
    expect(manifest.files).toHaveLength(16);
  });

  it("refuses an existing output path that is not a directory", async () => {
    const cwd = await temporaryDirectory();
    await writeFile(join(cwd, "installed"), "file");

    const result = await runCli(["skill", "pull", "--out", "installed", "--offline"], {
      port: 1,
      cwd,
    });

    expect(result.code).toBe(1);
    expect(result.json.error.code).toBe("OUTPUT_FILE_EXISTS");
  });

  it("fails closed on a corrupted bundle and keeps the old directory", async () => {
    const cwd = await temporaryDirectory();
    const installed = await runCli(["skill", "pull", "--out", "installed", "--offline"], {
      port: 1,
      cwd,
    });
    expect(installed.code).toBe(0);
    const sharedPath = join(cwd, "installed", "arcane-cli-shared", "SKILL.md");
    const before = await readFile(sharedPath);

    const { routes, bundle } = await baselineRoutes();
    const corrupted = Buffer.from(bundle);
    corrupted[0] = corrupted[0]! ^ 0xff;
    routes.set("/5/bundle.tar.gz", corrupted);
    const server = await startServer(routes);

    const result = await runCli(
      [
        "skill",
        "pull",
        "--out",
        "installed",
        "--update",
        "--skills-base-url",
        server.url,
      ],
      { port: 1, cwd }
    );

    expect(result.code).toBe(1);
    expect(result.json.error.code).toBe("SKILL_BUNDLE_INVALID");
    expect(await readFile(sharedPath)).toEqual(before);
    const kept = JSON.parse(await readFile(join(cwd, "installed", ".arcane-skill-manifest.json"), "utf8"));
    expect(kept.revision).toBe(5);
  });

  it("does not fall back when the network fails", async () => {
    const cwd = await temporaryDirectory();
    const result = await runCli(
      ["skill", "pull", "--out", "installed", "--skills-base-url", missingBaseUrl()],
      { port: 1, cwd }
    );

    expect(result.code).toBe(1);
    expect(result.json.error.code).toBe("SKILL_FETCH_FAILED");
    await expect(stat(join(cwd, "installed"))).rejects.toMatchObject({ code: "ENOENT" });
  });
});