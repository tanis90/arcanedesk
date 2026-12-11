import assert from "node:assert/strict";
import { spawnSync } from "node:child_process";
import { mkdtemp, readFile, rm, stat } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { fileURLToPath } from "node:url";
import { afterEach, describe, it } from "node:test";

const cliPath = fileURLToPath(new URL("../src/cli.js", import.meta.url));
const packageJson = JSON.parse(
  await readFile(new URL("../package.json", import.meta.url), "utf8")
);

const temporaryDirectories = [];

async function temporaryDirectory(prefix = "skill-hub-cli-") {
  const directory = await mkdtemp(join(tmpdir(), prefix));
  temporaryDirectories.push(directory);
  return directory;
}

afterEach(async () => {
  await Promise.all(
    temporaryDirectories.splice(0).map(directory => rm(directory, { recursive: true, force: true }))
  );
});

function runCli(args, cwd) {
  return spawnSync(process.execPath, [cliPath, ...args], {
    cwd,
    encoding: "utf8",
    windowsHide: true,
  });
}

describe("arcane-skill-hub CLI", () => {
  it("prints the packaged version", async () => {
    const cwd = await temporaryDirectory();
    const result = runCli(["--version"], cwd);
    assert.equal(result.status, 0);
    assert.equal(result.stdout.trim(), packageJson.version);
  });

  it("installs through the CLI and reports unchanged on a repeat", async () => {
    const cwd = await temporaryDirectory();

    const first = runCli(["install", "--out", "agent-skills", "--yes"], cwd);
    assert.equal(first.status, 0, first.stderr);
    const firstJson = JSON.parse(first.stdout);
    assert.equal(firstJson.ok, true);
    assert.equal(firstJson.data.source, "@arcanedesk-cli/skill-hub");
    assert.equal(firstJson.data.sourceVersion, packageJson.version);
    assert.equal(firstJson.data.out, "agent-skills");
    assert.equal(firstJson.data.dryRun, false);
    assert.equal(firstJson.data.changed, true);
    assert.deepEqual(
      firstJson.data.skills.map(skill => skill.status),
      ["installed", "installed"]
    );
    assert.deepEqual(
      await readFile(join(cwd, "agent-skills", "arcane-fvtt-router", "SKILL.md")),
      await readFile(
        new URL("../skills/arcane-fvtt-router/SKILL.md", import.meta.url)
      )
    );

    const second = runCli(["install", "--out", "agent-skills", "--yes"], cwd);
    assert.equal(second.status, 0, second.stderr);
    const secondJson = JSON.parse(second.stdout);
    assert.equal(secondJson.data.changed, false);
    assert.deepEqual(
      secondJson.data.skills.map(skill => skill.status),
      ["unchanged", "unchanged"]
    );
  });

  it("prints a plan and writes nothing without --yes", async () => {
    const cwd = await temporaryDirectory();

    const result = runCli(["install", "--out", "agent-skills"], cwd);

    assert.equal(result.status, 0, result.stderr);
    const json = JSON.parse(result.stdout);
    assert.deepEqual(
      {
        dryRun: json.data.dryRun,
        changed: json.data.changed,
        requiresConfirmation: json.data.requiresConfirmation,
      },
      { dryRun: true, changed: true, requiresConfirmation: true }
    );
    assert.deepEqual(
      json.data.skills.map(skill => skill.status),
      ["would-install", "would-install"]
    );
    await assert.rejects(stat(join(cwd, "agent-skills")), { code: "ENOENT" });
  });

  it("rejects --update on an uninstalled directory with structured details", async () => {
    const cwd = await temporaryDirectory();

    const result = runCli(["install", "--out", "agent-skills", "--update", "--yes"], cwd);

    assert.equal(result.status, 1);
    const json = JSON.parse(result.stdout);
    assert.equal(json.ok, false);
    assert.equal(json.error.code, "INPUT_INVALID");
    assert.match(json.error.message, /--update/);
    assert.equal(json.error.details.out, "agent-skills");
  });

  it("requires --out and rejects unknown commands", async () => {
    const cwd = await temporaryDirectory();

    const missingOut = runCli(["install", "--yes"], cwd);
    assert.equal(missingOut.status, 2);
    assert.match(missingOut.stderr, /--out/);

    const unknown = runCli(["publish"], cwd);
    assert.equal(unknown.status, 2);
    assert.match(unknown.stderr, /unknown command/);
  });

  it("supports --out=value syntax", async () => {
    const cwd = await temporaryDirectory();

    const result = runCli(["install", "--out=agent-skills", "--dry-run"], cwd);

    assert.equal(result.status, 0, result.stderr);
    assert.equal(JSON.parse(result.stdout).data.out, "agent-skills");
    await assert.rejects(stat(join(cwd, "agent-skills")), { code: "ENOENT" });
  });
});