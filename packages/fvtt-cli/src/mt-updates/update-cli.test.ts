import { createServer, type IncomingMessage, type ServerResponse } from "node:http";
import { chmod, mkdir, mkdtemp, readFile, rm, stat, writeFile } from "node:fs/promises";
import { existsSync } from "node:fs";
import { tmpdir } from "node:os";
import { delimiter, join } from "node:path";
import { fileURLToPath } from "node:url";
import { afterEach, describe, expect, it } from "vitest";
import { runCli, type RunCliResult } from "../testing/run-cli.js";

const packageDirectory = fileURLToPath(new URL("../..", import.meta.url));
const baselineDirectory = join(packageDirectory, "dist", "skills-baseline");
const cliPackage = JSON.parse(
  await readFile(join(packageDirectory, "package.json"), "utf8")
) as { version: string; bin: Record<string, string> };
const currentCliVersion = cliPackage.version;

function bumpPatch(version: string): string {
  const match = /^(\d+)\.(\d+)\.(\d+)$/.exec(version);
  if (!match) throw new Error(`unexpected CLI version: ${version}`);
  return `${match[1]}.${match[2]}.${Number(match[3]) + 1}`;
}

const newerCliVersion = bumpPatch(currentCliVersion);

interface TestServer {
  url: string;
  close: () => Promise<void>;
}

const temporaryDirectories: string[] = [];
const servers: TestServer[] = [];

afterEach(async () => {
  await Promise.all(servers.splice(0).map(server => server.close()));
  await Promise.all(
    temporaryDirectories.splice(0).map(directory => rm(directory, { recursive: true, force: true }))
  );
});

async function temporaryDirectory(): Promise<string> {
  const directory = await mkdtemp(join(tmpdir(), "fvtt-cli-update-"));
  temporaryDirectories.push(directory);
  return directory;
}

async function startServer(
  handler: (request: IncomingMessage, response: ServerResponse) => void
): Promise<TestServer> {
  const server = createServer(handler);
  await new Promise<void>(resolve => server.listen(0, "127.0.0.1", resolve));
  const address = server.address();
  if (!address || typeof address === "string") throw new Error("server did not bind to a port");
  const testServer: TestServer = {
    url: `http://127.0.0.1:${address.port}`,
    close: () =>
      new Promise((resolve, reject) => {
        server.close(error => (error ? reject(error) : resolve()));
      }),
  };
  servers.push(testServer);
  return testServer;
}

async function startRegistry(version: string | null): Promise<TestServer> {
  return startServer((_request, response) => {
    if (version === null) {
      response.statusCode = 404;
      response.end("not found");
      return;
    }
    const body = Buffer.from(JSON.stringify({ name: "@arcanedesk-cli/cli", version }));
    response.setHeader("content-type", "application/json");
    response.setHeader("content-length", String(body.length));
    response.end(body);
  });
}

interface SkillsServerOptions {
  revision?: number;
  omitBundle?: boolean;
}

async function startSkillsServer(options: SkillsServerOptions = {}): Promise<TestServer> {
  const revision = options.revision ?? 2;
  const manifestText = (await readFile(join(baselineDirectory, "manifest.json"), "utf8")).replace(
    /"revision":\s*\d+/,
    `"revision": ${revision}`
  );
  const bundle = await readFile(join(baselineDirectory, "bundle.tar.gz"));
  const routes = new Map<string, Buffer>();
  routes.set("/latest.json", Buffer.from(JSON.stringify({ schemaVersion: 1, revision })));
  routes.set(`/${revision}/manifest.json`, Buffer.from(manifestText));
  if (options.omitBundle !== true) routes.set(`/${revision}/bundle.tar.gz`, bundle);

  return startServer((request, response) => {
    const body = routes.get(request.url ?? "");
    if (!body) {
      response.statusCode = 404;
      response.end("not found");
      return;
    }
    response.setHeader("content-length", String(body.length));
    response.end(body);
  });
}

interface FakeBin {
  directory: string;
  npmLog: string;
  installState: string;
}

const isWindows = process.platform === "win32";

async function writeExecutable(
  directory: string,
  name: string,
  source: string
): Promise<void> {
  if (isWindows) {
    const script = join(directory, `${name}.js`);
    await writeFile(script, source);
    await writeFile(
      join(directory, `${name}.cmd`),
      `@echo off\r\nnode "%~dp0${name}.js" %*\r\n`
    );
    return;
  }
  const file = join(directory, name);
  await writeFile(file, source, { mode: 0o755 });
  await chmod(file, 0o755);
}

async function createFakeBin(): Promise<FakeBin> {
  const directory = await temporaryDirectory();
  const bin = join(directory, "bin");
  await mkdir(bin);
  const npmLog = join(directory, "npm-args.json");
  const installState = join(directory, "installed-version.txt");

  await writeExecutable(
    bin,
    "npm",
    [
      "#!/usr/bin/env node",
      'const { writeFileSync } = require("node:fs");',
      "const args = process.argv.slice(2);",
      "writeFileSync(process.env.FAKE_NPM_LOG, JSON.stringify(args));",
      "const spec = args[args.length - 1] ?? \"\";",
      "writeFileSync(process.env.FAKE_INSTALL_STATE, spec.slice(spec.lastIndexOf(\"@\") + 1));",
      "",
    ].join("\n")
  );

  const versionScript = [
    "#!/usr/bin/env node",
    'const { readFileSync } = require("node:fs");',
    "const fixed = process.env.FAKE_CLI_VERSION;",
    "const state = process.env.FAKE_INSTALL_STATE;",
    "if (fixed) {",
    "  process.stdout.write(`${fixed}\\n`);",
    "} else if (state) {",
    "  process.stdout.write(`${readFileSync(state, \"utf8\").trim()}\\n`);",
    "} else {",
    `  process.stdout.write("${currentCliVersion}\\n");`,
    "}",
    "",
  ].join("\n");

  await writeExecutable(bin, "arcanedesk-cli", versionScript);
  await writeExecutable(bin, "arcane-fvtt", versionScript);

  return { directory, npmLog, installState };
}

interface RunUpdateOptions {
  registry?: TestServer;
  skills?: TestServer;
  fakeBin?: FakeBin;
  skillHome?: string;
  extraEnv?: Record<string, string>;
  port?: number;
}

async function runUpdate(args: string[], options: RunUpdateOptions = {}): Promise<RunCliResult> {
  const env: Record<string, string> = {};
  if (options.registry) env.ARCANE_FVTT_NPM_REGISTRY = options.registry.url;
  if (options.skills) env.ARCANE_CLI_SKILLS_BASE_URL = options.skills.url;
  if (options.skillHome) env.ARCANE_FVTT_SKILL_HOME = options.skillHome;
  if (options.fakeBin) {
    const pathKey = Object.keys(process.env).find(key => key.toUpperCase() === "PATH") ?? "PATH";
    env[pathKey] = `${join(options.fakeBin.directory, "bin")}${delimiter}${process.env[pathKey] ?? ""}`;
    env.FAKE_NPM_LOG = options.fakeBin.npmLog;
    env.FAKE_INSTALL_STATE = options.fakeBin.installState;
  }
  Object.assign(env, options.extraEnv ?? {});
  return runCli(args, { port: options.port ?? 1, env });
}

const missingUrl = "http://127.0.0.1:1";

describe("arcanedesk-cli update --check", () => {
  it("reports npm and skills status separately and keeps skills state on npm 404", async () => {
    const skills = await startSkillsServer();
    const skillHome = join(await temporaryDirectory(), "home", "skills");
    await mkdir(join(skillHome, ".."), { recursive: true });
    const registry = await startRegistry(null);

    const result = await runUpdate(["update", "--check"], {
      registry,
      skills,
      skillHome,
    });

    expect(result.code).toBe(0);
    expect(result.json.ok).toBe(true);
    expect(result.json.data.cli).toMatchObject({
      version: currentCliVersion,
      latestVersion: null,
      updateAvailable: false,
      source: "npm",
    });
    expect(result.json.data.cli.reason).toContain("not published");
    expect(result.json.data.skills).toMatchObject({
      directory: skillHome,
      latestRevision: 2,
      installedRevision: 0,
      pullAllowed: true,
      updateAvailable: true,
    });
    expect(result.json.data.skills.reason).toBeUndefined();
    expect(result.json.data.next.cli).toContain("update cli");
    expect(result.json.data.next.skills).toContain("update skills");
    expect(result.json.data.next.update).toContain("update");
  });

  it("keeps CLI status when the skills source is unreachable", async () => {
    const registry = await startRegistry(newerCliVersion);
    const skillHome = join(await temporaryDirectory(), "skills");
    await mkdir(join(skillHome, ".."), { recursive: true });

    const result = await runUpdate(["update", "--check"], {
      registry,
      skillHome,
      extraEnv: { ARCANE_CLI_SKILLS_BASE_URL: missingUrl },
    });

    expect(result.code).toBe(0);
    expect(result.json.data.cli).toMatchObject({
      latestVersion: newerCliVersion,
      updateAvailable: true,
    });
    expect(result.json.data.cli.reason).toBeUndefined();
    expect(result.json.data.skills.latestRevision).toBeNull();
    expect(result.json.data.skills.pullAllowed).toBe(false);
    expect(typeof result.json.data.skills.reason).toBe("string");
    expect(result.json.data.skills.updateAvailable).toBe(false);
  });
});

describe("arcanedesk-cli update cli", () => {
  it("prints the CLI version", async () => {
    const result = await runUpdate(["--version"]);

    expect(result.code).toBe(0);
    expect(result.stdout.trim()).toBe(currentCliVersion);
  });

  it("uses arcanedesk-cli as the primary command and keeps arcane-fvtt as an alias", async () => {
    expect(cliPackage.bin["arcanedesk-cli"]).toBe("dist/cli.js");
    expect(cliPackage.bin["arcane-fvtt"]).toBe("dist/cli.js");

    const result = await runUpdate(["--help"]);

    expect(result.code).toBe(0);
    expect(result.stdout).toContain("Usage: arcanedesk-cli");
  });

  it("installs the exact requested version with npm install -g and verifies it", async () => {
    const fakeBin = await createFakeBin();

    const result = await runUpdate(["update", "cli", "--version", newerCliVersion, "--json"], {
      fakeBin,
    });

    expect(result.code).toBe(0);
    expect(result.json.data).toMatchObject({
      dryRun: false,
      source: "flag",
      from: currentCliVersion,
      to: newerCliVersion,
      updateAvailable: true,
      updated: true,
      verifiedVersion: newerCliVersion,
    });
    expect(JSON.parse(await readFile(fakeBin.npmLog, "utf8"))).toEqual([
      "install",
      "-g",
      `@arcanedesk-cli/cli@${newerCliVersion}`,
    ]);
    expect((await readFile(fakeBin.installState, "utf8")).trim()).toBe(newerCliVersion);
  });

  it("uses npm latest by default and does not install in dry-run", async () => {
    const fakeBin = await createFakeBin();
    const registry = await startRegistry(newerCliVersion);

    const result = await runUpdate(["update", "cli", "--dry-run", "--json"], {
      registry,
      fakeBin,
    });

    expect(result.code).toBe(0);
    expect(result.json.data).toMatchObject({
      dryRun: true,
      source: "npm",
      from: currentCliVersion,
      to: newerCliVersion,
      updateAvailable: true,
      updated: false,
      install: `npm install -g @arcanedesk-cli/cli@${newerCliVersion}`,
    });
    expect(existsSync(fakeBin.npmLog)).toBe(false);
  });

  it("reports CAPABILITY_UNAVAILABLE before npm 404 instead of installing", async () => {
    const fakeBin = await createFakeBin();
    const registry = await startRegistry(null);

    const result = await runUpdate(["update", "cli", "--json"], { registry, fakeBin });

    expect(result.code).toBe(1);
    expect(result.json.ok).toBe(false);
    expect(result.json.error.code).toBe("CAPABILITY_UNAVAILABLE");
    expect(result.json.error.message).toContain("not published");
    expect(existsSync(fakeBin.npmLog)).toBe(false);
  });

  it("fails verification when arcanedesk-cli --version reports another version", async () => {
    const fakeBin = await createFakeBin();
    const registry = await startRegistry(newerCliVersion);

    const result = await runUpdate(["update", "cli", "--json"], {
      registry,
      fakeBin,
      extraEnv: { FAKE_CLI_VERSION: currentCliVersion },
    });

    expect(result.code).toBe(1);
    expect(result.json.error.code).toBe("VERSION_MISMATCH");
    expect(existsSync(fakeBin.npmLog)).toBe(true);
  });

  it("refuses to downgrade an explicit older version", async () => {
    const fakeBin = await createFakeBin();

    const result = await runUpdate(["update", "cli", "--version", "0.0.9", "--json"], {
      fakeBin,
    });

    expect(result.code).toBe(1);
    expect(result.json.error.code).toBe("INPUT_INVALID");
    expect(existsSync(fakeBin.npmLog)).toBe(false);
  });
});

describe("arcanedesk-cli update skills", () => {
  it("pulls a first bundle into an empty destination without --update", async () => {
    const skills = await startSkillsServer();
    const root = await temporaryDirectory();
    const out = join(root, "skills");

    const result = await runUpdate(["update", "skills", "--out", out, "--json"], { skills });

    expect(result.code).toBe(0);
    expect(result.json.data).toMatchObject({
      dryRun: false,
      out,
      source: "remote",
      revision: 2,
      previousRevision: null,
      managed: false,
      update: false,
      updated: true,
      files: 18,
    });
    const installed = JSON.parse(await readFile(join(out, ".arcane-skill-manifest.json"), "utf8"));
    expect(installed.revision).toBe(2);
  });

  it("re-verifies a managed destination with update:true", async () => {
    const skills = await startSkillsServer();
    const root = await temporaryDirectory();
    const out = join(root, "skills");
    const first = await runUpdate(["update", "skills", "--out", out, "--json"], { skills });
    expect(first.code).toBe(0);

    const second = await runUpdate(["update", "skills", "--out", out, "--json"], { skills });

    expect(second.code).toBe(0);
    expect(second.json.data).toMatchObject({
      revision: 2,
      previousRevision: 2,
      managed: true,
      update: true,
      updated: false,
    });
  });

  it("plans without writing in dry-run", async () => {
    const skills = await startSkillsServer();
    const root = await temporaryDirectory();
    const out = join(root, "skills");

    const result = await runUpdate(["update", "skills", "--out", out, "--dry-run", "--json"], {
      skills,
    });

    expect(result.code).toBe(0);
    expect(result.json.data).toMatchObject({
      dryRun: true,
      revision: 2,
      previousRevision: null,
      managed: false,
      updated: true,
    });
    await expect(stat(out)).rejects.toMatchObject({ code: "ENOENT" });
  });

  it("refuses an unmanaged non-empty directory", async () => {
    const skills = await startSkillsServer();
    const root = await temporaryDirectory();
    const out = join(root, "skills");
    await mkdir(out);
    await writeFile(join(out, "notes.txt"), "keep me\n");

    const result = await runUpdate(["update", "skills", "--out", out, "--json"], { skills });

    expect(result.code).toBe(1);
    expect(result.json.error.code).toBe("OUTPUT_FILE_EXISTS");
    expect(await readFile(join(out, "notes.txt"), "utf8")).toBe("keep me\n");
  });

  it("refuses a downgrade and keeps the installed skills", async () => {
    const latest = await startSkillsServer({ revision: 2 });
    const root = await temporaryDirectory();
    const out = join(root, "skills");
    const first = await runUpdate(["update", "skills", "--out", out, "--json"], { skills: latest });
    expect(first.code).toBe(0);

    const older = await startSkillsServer({ revision: 1 });
    const result = await runUpdate(["update", "skills", "--out", out], { skills: older });

    expect(result.code).toBe(1);
    expect(result.json.error.code).toBe("REVISION_MISMATCH");
    const installed = JSON.parse(await readFile(join(out, ".arcane-skill-manifest.json"), "utf8"));
    expect(installed.revision).toBe(2);
  });
});

describe("arcanedesk-cli update", () => {
  it("updates CLI first, then runs update skills in a fresh process", async () => {
    const fakeBin = await createFakeBin();
    const registry = await startRegistry(newerCliVersion);
    const skills = await startSkillsServer();
    const root = await temporaryDirectory();
    const out = join(root, "skills");

    const result = await runUpdate(["update", "--out", out, "--json"], {
      registry,
      skills,
      fakeBin,
    });

    expect(result.code).toBe(0);
    expect(result.json.data.stages.cli).toMatchObject({
      status: "updated",
      from: currentCliVersion,
      to: newerCliVersion,
      verifiedVersion: newerCliVersion,
    });
    expect(result.json.data.stages.skills).toMatchObject({
      status: "updated",
      revision: 2,
      previousRevision: null,
      out,
    });
    const installed = JSON.parse(await readFile(join(out, ".arcane-skill-manifest.json"), "utf8"));
    expect(installed.revision).toBe(2);
  });

  it("updates only skills in-process when the CLI is current", async () => {
    const fakeBin = await createFakeBin();
    const registry = await startRegistry(currentCliVersion);
    const skills = await startSkillsServer();
    const root = await temporaryDirectory();
    const out = join(root, "skills");

    const result = await runUpdate(["update", "--out", out, "--json"], {
      registry,
      skills,
      fakeBin,
    });

    expect(result.code).toBe(0);
    expect(result.json.data.stages.cli).toMatchObject({
      status: "up-to-date",
      from: currentCliVersion,
      to: currentCliVersion,
    });
    expect(result.json.data.stages.skills).toMatchObject({ status: "updated", revision: 2 });
    expect(existsSync(fakeBin.npmLog)).toBe(false);
  });

  it("plans both stages in dry-run without installing or writing", async () => {
    const fakeBin = await createFakeBin();
    const registry = await startRegistry(newerCliVersion);
    const skills = await startSkillsServer();
    const root = await temporaryDirectory();
    const out = join(root, "skills");

    const result = await runUpdate(["update", "--out", out, "--dry-run", "--json"], {
      registry,
      skills,
      fakeBin,
    });

    expect(result.code).toBe(0);
    expect(result.json.data.dryRun).toBe(true);
    expect(result.json.data.stages.cli.status).toBe("dry-run");
    expect(result.json.data.stages.skills).toMatchObject({
      status: "dry-run",
      revision: 2,
    });
    expect(existsSync(fakeBin.npmLog)).toBe(false);
    await expect(stat(out)).rejects.toMatchObject({ code: "ENOENT" });
  });

  it("reports completed stages and leaves old skills untouched when the skills stage fails", async () => {
    const fakeBin = await createFakeBin();
    const registry = await startRegistry(newerCliVersion);
    const healthy = await startSkillsServer();
    const root = await temporaryDirectory();
    const out = join(root, "skills");
    const first = await runUpdate(["update", "skills", "--out", out, "--json"], {
      skills: healthy,
    });
    expect(first.code).toBe(0);

    const broken = await startSkillsServer({ omitBundle: true });
    const result = await runUpdate(["update", "--out", out, "--json"], {
      registry,
      skills: broken,
      fakeBin,
    });

    expect(result.code).toBe(1);
    expect(result.json.error.details.stages.cli).toMatchObject({ status: "updated" });
    expect(result.json.error.details.stages.skills).toMatchObject({ status: "failed" });
    const installed = JSON.parse(await readFile(join(out, ".arcane-skill-manifest.json"), "utf8"));
    expect(installed.revision).toBe(2);
  });
});