import { copyFile, mkdir, mkdtemp, readFile, readdir, rm, stat, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { fileURLToPath } from "node:url";
import { afterEach, describe, expect, it, vi } from "vitest";
import { sha256Buffer } from "./bundle.js";
import {
  HUB_INSTALL_MANIFEST_NAME,
  installHubSkills,
  type HubSkillSlug,
} from "./hub-install.js";
import { runCli } from "../testing/run-cli.js";

const renameFault = vi.hoisted(() => ({ target: undefined as string | undefined }));

vi.mock("node:fs/promises", async importOriginal => {
  const actual = await importOriginal<typeof import("node:fs/promises")>();
  return {
    ...actual,
    rename: async (from: string, to: string) => {
      if (renameFault.target !== undefined && from.includes(".tmp") && to.includes(renameFault.target)) {
        renameFault.target = undefined;
        const error = new Error("injected rename failure") as NodeJS.ErrnoException;
        error.code = "EIO";
        throw error;
      }
      return actual.rename(from, to);
    },
  };
});

const packageDirectory = fileURLToPath(new URL("../..", import.meta.url));
const packageJson = JSON.parse(
  await readFile(join(packageDirectory, "package.json"), "utf8")
) as { version: string };

const temporaryDirectories: string[] = [];

async function temporaryDirectory(prefix = "fvtt-cli-hub-install-"): Promise<string> {
  const directory = await mkdtemp(join(tmpdir(), prefix));
  temporaryDirectories.push(directory);
  return directory;
}

afterEach(async () => {
  await Promise.all(
    temporaryDirectories.splice(0).map(directory => rm(directory, { recursive: true, force: true }))
  );
});

async function sourceBytes(slug: HubSkillSlug): Promise<Buffer> {
  return readFile(join(packageDirectory, "skill-hub", slug, "SKILL.md"));
}

function windowsModes(): { directory: number; file: number } {
  // Windows has no POSIX permission bits: Node reports 0666 for 0600/0700 entries.
  return process.platform === "win32"
    ? { directory: 0o666, file: 0o666 }
    : { directory: 0o700, file: 0o600 };
}

async function readManifest(directory: string): Promise<any> {
  return JSON.parse(await readFile(join(directory, HUB_INSTALL_MANIFEST_NAME), "utf8"));
}

async function expectError(
  promise: Promise<unknown>,
  code: string
): Promise<any> {
  try {
    await promise;
  } catch (error) {
    const cliError = error as { code?: string; details?: unknown };
    expect(cliError.code).toBe(code);
    return cliError;
  }
  throw new Error(`expected ${code} but the call succeeded`);
}

async function assertNoStaging(out: string): Promise<void> {
  const entries = await readdir(out);
  expect(entries.filter(name => name.startsWith(".arcane-fvtt-install-"))).toEqual([]);
}

describe("installHubSkills", () => {
  it("validates both bundled skills before writing anything", async () => {
    expect((await sourceBytes("arcane-fvtt-setup")).length).toBeGreaterThan(0);
    expect((await sourceBytes("arcane-fvtt-router")).length).toBeGreaterThan(0);
  });

  it("produces a dry-run plan without creating the output directory", async () => {
    const root = await temporaryDirectory();
    const out = join(root, "agent-skills");

    const data = await installHubSkills({ out, dryRun: true, cliVersion: "0.2.0" });

    expect(data).toMatchObject({
      source: "@arcanedesk-cli/cli/skill-hub",
      sourceVersion: "0.2.0",
      out,
      dryRun: true,
      changed: true,
      requiresConfirmation: true,
    });
    expect(data.skills.map(skill => skill.status)).toEqual(["would-install", "would-install"]);
    expect(data.skills.map(skill => skill.slug)).toEqual([
      "arcane-fvtt-setup",
      "arcane-fvtt-router",
    ]);
    await expect(stat(out)).rejects.toMatchObject({ code: "ENOENT" });
  });

  it("installs both skills with manifests, hashes and private modes", async () => {
    const root = await temporaryDirectory();
    const out = join(root, "agent-skills");

    const data = await installHubSkills({ out, yes: true, cliVersion: "0.2.0" });

    expect(data.dryRun).toBe(false);
    expect(data.changed).toBe(true);
    expect(data.requiresConfirmation).toBe(false);
    expect(data.skills.map(skill => skill.status)).toEqual(["installed", "installed"]);

    const modes = windowsModes();
    expect((await stat(out)).mode & 0o777).toBe(modes.directory);
    expect((await readdir(out)).sort()).toEqual(["arcane-fvtt-router", "arcane-fvtt-setup"]);

    for (const slug of ["arcane-fvtt-setup", "arcane-fvtt-router"] as const) {
      const directory = join(out, slug);
      expect((await stat(directory)).mode & 0o777).toBe(modes.directory);
      const skillPath = join(directory, "SKILL.md");
      const bytes = await readFile(skillPath);
      expect(bytes).toEqual(await sourceBytes(slug));
      expect((await stat(skillPath)).mode & 0o777).toBe(modes.file);
      expect((await stat(join(directory, HUB_INSTALL_MANIFEST_NAME))).mode & 0o777).toBe(
        modes.file
      );

      const manifest = await readManifest(directory);
      expect(manifest).toEqual({
        schemaVersion: 1,
        slug,
        source: "@arcanedesk-cli/cli/skill-hub",
        sourceVersion: "0.2.0",
        skillVersion: expect.stringMatching(/^\d+\.\d+\.\d+$/),
        sha256: sha256Buffer(bytes),
      });
      const skill = data.skills.find(entry => entry.slug === slug)!;
      expect(skill.sha256).toBe(sha256Buffer(bytes));
      expect(skill.skillVersion).toBe(manifest.skillVersion);
      expect(skill.path).toBe(join(out, slug));
    }
  });

  it("is idempotent when the CLI version and content are unchanged", async () => {
    const root = await temporaryDirectory();
    const out = join(root, "agent-skills");
    await installHubSkills({ out, yes: true, cliVersion: "0.2.0" });
    const before = await Promise.all(
      (["arcane-fvtt-setup", "arcane-fvtt-router"] as const).map(slug =>
        stat(join(out, slug, "SKILL.md")).then(info => info.mtimeMs)
      )
    );

    const second = await installHubSkills({ out, yes: true, cliVersion: "0.2.0" });

    expect(second.changed).toBe(false);
    expect(second.dryRun).toBe(false);
    expect(second.skills.map(skill => skill.status)).toEqual(["unchanged", "unchanged"]);
    const after = await Promise.all(
      (["arcane-fvtt-setup", "arcane-fvtt-router"] as const).map(slug =>
        stat(join(out, slug, "SKILL.md")).then(info => info.mtimeMs)
      )
    );
    expect(after).toEqual(before);
  });

  it("does not write when changes are pending and --yes is absent", async () => {
    const root = await temporaryDirectory();
    const out = join(root, "agent-skills");

    const data = await installHubSkills({ out, cliVersion: "0.2.0" });

    expect(data).toMatchObject({ dryRun: true, changed: true, requiresConfirmation: true });
    expect(data.skills.map(skill => skill.status)).toEqual(["would-install", "would-install"]);
    await expect(stat(out)).rejects.toMatchObject({ code: "ENOENT" });
  });

  it("requires an explicit --update after the CLI version changes", async () => {
    const root = await temporaryDirectory();
    const out = join(root, "agent-skills");
    await installHubSkills({ out, yes: true, cliVersion: "0.1.0" });

    const error = await expectError(
      installHubSkills({ out, yes: true, cliVersion: "0.2.0" }),
      "INPUT_INVALID"
    );
    expect(error.details).toMatchObject({
      slug: "arcane-fvtt-setup",
      installedSourceVersion: "0.1.0",
      sourceVersion: "0.2.0",
    });

    const updated = await installHubSkills({ out, yes: true, update: true, cliVersion: "0.2.0" });
    expect(updated.changed).toBe(true);
    expect(updated.skills.map(skill => skill.status)).toEqual(["updated", "updated"]);
    expect((await readManifest(join(out, "arcane-fvtt-setup"))).sourceVersion).toBe("0.2.0");
    expect((await readManifest(join(out, "arcane-fvtt-router"))).sourceVersion).toBe("0.2.0");
  });

  it("rejects --update when nothing is installed", async () => {
    const root = await temporaryDirectory();
    const out = join(root, "agent-skills");

    const error = await expectError(
      installHubSkills({ out, update: true, yes: true, cliVersion: "0.2.0" }),
      "INPUT_INVALID"
    );
    expect(error.message).toContain("--update");
    await expect(stat(out)).rejects.toMatchObject({ code: "ENOENT" });
  });

  it("refuses to overwrite an existing directory without a manifest", async () => {
    const root = await temporaryDirectory();
    const out = join(root, "agent-skills");
    await mkdir(join(out, "arcane-fvtt-setup"), { recursive: true });
    await writeFile(join(out, "arcane-fvtt-setup", "keep.txt"), "keep");

    const error = await expectError(
      installHubSkills({ out, yes: true, cliVersion: "0.2.0" }),
      "OUTPUT_FILE_EXISTS"
    );
    expect(error.details).toMatchObject({ slug: "arcane-fvtt-setup" });
    expect(await readFile(join(out, "arcane-fvtt-setup", "keep.txt"), "utf8")).toBe("keep");
    expect(await readdir(out)).toEqual(["arcane-fvtt-setup"]);
    await assertNoStaging(out);
  });

  it("refuses to update a skill whose SKILL.md was modified", async () => {
    const root = await temporaryDirectory();
    const out = join(root, "agent-skills");
    await installHubSkills({ out, yes: true, cliVersion: "0.1.0" });
    const skillPath = join(out, "arcane-fvtt-setup", "SKILL.md");
    await writeFile(skillPath, `${await readFile(skillPath, "utf8")}\nuser edit\n`);

    const error = await expectError(
      installHubSkills({ out, yes: true, update: true, cliVersion: "0.2.0" }),
      "INPUT_INVALID"
    );
    expect(error.message).toContain("modified");
    expect(await readFile(skillPath, "utf8")).toContain("user edit");
    await assertNoStaging(out);
  });

  it("refuses an extra file inside a managed skill directory", async () => {
    const root = await temporaryDirectory();
    const out = join(root, "agent-skills");
    await installHubSkills({ out, yes: true, cliVersion: "0.1.0" });
    await writeFile(join(out, "arcane-fvtt-router", "notes.md"), "extra");

    const error = await expectError(
      installHubSkills({ out, yes: true, update: true, cliVersion: "0.2.0" }),
      "INPUT_INVALID"
    );
    expect(error.details).toMatchObject({ slug: "arcane-fvtt-router", path: "notes.md" });
    expect(await readFile(join(out, "arcane-fvtt-router", "notes.md"), "utf8")).toBe("extra");
  });

  it("refuses a managed skill directory that lost its SKILL.md", async () => {
    const root = await temporaryDirectory();
    const out = join(root, "agent-skills");
    await installHubSkills({ out, yes: true, cliVersion: "0.1.0" });
    await rm(join(out, "arcane-fvtt-setup", "SKILL.md"));

    const error = await expectError(
      installHubSkills({ out, yes: true, update: true, cliVersion: "0.2.0" }),
      "INPUT_INVALID"
    );
    expect(error.details).toMatchObject({ slug: "arcane-fvtt-setup", path: "SKILL.md" });
  });

  it("refuses an invalid install manifest", async () => {
    const root = await temporaryDirectory();
    const out = join(root, "agent-skills");
    await installHubSkills({ out, yes: true, cliVersion: "0.1.0" });
    await writeFile(join(out, "arcane-fvtt-setup", HUB_INSTALL_MANIFEST_NAME), "{not json");

    const error = await expectError(
      installHubSkills({ out, yes: true, update: true, cliVersion: "0.2.0" }),
      "INPUT_INVALID"
    );
    expect(error.details).toMatchObject({ slug: "arcane-fvtt-setup" });
  });

  it("leaves no staging or backup directories after a failed install", async () => {
    const root = await temporaryDirectory();
    const fakePackage = join(root, "fake-cli-package");
    const sourceDirectory = join(fakePackage, "skill-hub", "arcane-fvtt-setup");
    await mkdir(sourceDirectory, { recursive: true });
    await copyFile(
      join(packageDirectory, "skill-hub", "arcane-fvtt-setup", "SKILL.md"),
      join(sourceDirectory, "SKILL.md")
    );
    const out = join(root, "agent-skills");

    await expectError(
      installHubSkills({ out, yes: true, cliPackageRoot: fakePackage, cliVersion: "0.2.0" }),
      "SKILL_HUB_INVALID"
    );
    await expect(stat(out)).rejects.toMatchObject({ code: "ENOENT" });
  });

  it("rolls back both directories when a replace fails midway", async () => {
    const root = await temporaryDirectory();
    const out = join(root, "agent-skills");
    await installHubSkills({ out, yes: true, cliVersion: "0.1.0" });
    renameFault.target = join(out, "arcane-fvtt-router");
    try {
      await expect(
        installHubSkills({ out, yes: true, update: true, cliVersion: "0.2.0" })
      ).rejects.toMatchObject({ code: "EIO" });
    } finally {
      renameFault.target = undefined;
    }

    expect((await readdir(out)).sort()).toEqual(["arcane-fvtt-router", "arcane-fvtt-setup"]);
    await assertNoStaging(out);
    for (const slug of ["arcane-fvtt-setup", "arcane-fvtt-router"] as const) {
      expect((await readManifest(join(out, slug))).sourceVersion).toBe("0.1.0");
      expect(await readFile(join(out, slug, "SKILL.md"))).toEqual(await sourceBytes(slug));
    }
  });

  it("removes a newly created output directory when the first replace fails", async () => {
    const root = await temporaryDirectory();
    const out = join(root, "agent-skills");
    renameFault.target = join(out, "arcane-fvtt-setup");
    try {
      await expect(
        installHubSkills({ out, yes: true, cliVersion: "0.2.0" })
      ).rejects.toMatchObject({ code: "EIO" });
    } finally {
      renameFault.target = undefined;
    }
    await expect(stat(out)).rejects.toMatchObject({ code: "ENOENT" });
  });

  it("preserves other agent skills when updating", async () => {
    const root = await temporaryDirectory();
    const out = join(root, "agent-skills");
    await installHubSkills({ out, yes: true, cliVersion: "0.1.0" });
    await mkdir(join(out, "other-agent-skill"), { recursive: true });
    await writeFile(join(out, "other-agent-skill", "SKILL.md"), "other");

    await installHubSkills({ out, yes: true, update: true, cliVersion: "0.2.0" });

    expect(await readFile(join(out, "other-agent-skill", "SKILL.md"), "utf8")).toBe("other");
    expect((await readdir(out)).sort()).toEqual([
      "arcane-fvtt-router",
      "arcane-fvtt-setup",
      "other-agent-skill",
    ]);
    await assertNoStaging(out);
  });

  it("supports output paths containing spaces", async () => {
    const root = await temporaryDirectory("fvtt cli hub install ");
    const out = join(root, "agent skills");
    const data = await installHubSkills({ out, yes: true, cliVersion: "0.2.0" });

    expect(data.changed).toBe(true);
    expect(await readFile(join(out, "arcane-fvtt-setup", "SKILL.md"))).toEqual(
      await sourceBytes("arcane-fvtt-setup")
    );
  });

  it("rejects an empty output path", async () => {
    await expectError(
      installHubSkills({ out: "   ", yes: true, cliVersion: "0.2.0" }),
      "INPUT_INVALID"
    );
  });

  it("refuses an output path that is a file", async () => {
    const root = await temporaryDirectory();
    const out = join(root, "agent-skills");
    await writeFile(out, "not a directory");

    const error = await expectError(
      installHubSkills({ out, yes: true, cliVersion: "0.2.0" }),
      "OUTPUT_FILE_EXISTS"
    );
    expect(error.details).toMatchObject({ out });
    expect(await readFile(out, "utf8")).toBe("not a directory");
  });

  it("refuses a target path that is a file", async () => {
    const root = await temporaryDirectory();
    const out = join(root, "agent-skills");
    await mkdir(out);
    await writeFile(join(out, "arcane-fvtt-router"), "not a directory");

    const error = await expectError(
      installHubSkills({ out, yes: true, cliVersion: "0.2.0" }),
      "OUTPUT_FILE_EXISTS"
    );
    expect(error.details).toMatchObject({ slug: "arcane-fvtt-router" });
    expect(await readFile(join(out, "arcane-fvtt-router"), "utf8")).toBe("not a directory");
  });

  it("fills an empty existing output directory", async () => {
    const root = await temporaryDirectory();
    const out = join(root, "agent-skills");
    await mkdir(out, { mode: 0o700 });

    const data = await installHubSkills({ out, yes: true, cliVersion: "0.2.0" });
    expect(data.skills.map(skill => skill.status)).toEqual(["installed", "installed"]);
    expect((await readdir(out)).sort()).toEqual(["arcane-fvtt-router", "arcane-fvtt-setup"]);
  });
});

describe("install command", () => {
  it("installs both skills through the CLI and reports unchanged on a repeat", async () => {
    const cwd = await temporaryDirectory();

    const first = await runCli(["install", "--out", "agent-skills", "--yes"], {
      port: 1,
      cwd,
    });
    expect(first.code).toBe(0);
    expect(first.json.ok).toBe(true);
    expect(first.json.data).toMatchObject({
      source: "@arcanedesk-cli/cli/skill-hub",
      sourceVersion: packageJson.version,
      out: "agent-skills",
      dryRun: false,
      changed: true,
    });
    expect(first.json.data.skills.map((skill: any) => skill.status)).toEqual([
      "installed",
      "installed",
    ]);
    for (const slug of ["arcane-fvtt-setup", "arcane-fvtt-router"]) {
      expect(await readFile(join(cwd, "agent-skills", slug, "SKILL.md"))).toEqual(
        await sourceBytes(slug as HubSkillSlug)
      );
      expect(
        JSON.parse(
          await readFile(join(cwd, "agent-skills", slug, HUB_INSTALL_MANIFEST_NAME), "utf8")
        ).sourceVersion
      ).toBe(packageJson.version);
    }

    const second = await runCli(["install", "--out", "agent-skills", "--yes"], {
      port: 1,
      cwd,
    });
    expect(second.code).toBe(0);
    expect(second.json.data.changed).toBe(false);
    expect(second.json.data.skills.map((skill: any) => skill.status)).toEqual([
      "unchanged",
      "unchanged",
    ]);
  });

  it("prints a plan and writes nothing without --yes", async () => {
    const cwd = await temporaryDirectory();

    const result = await runCli(["install", "--out", "agent-skills"], { port: 1, cwd });

    expect(result.code).toBe(0);
    expect(result.json.data).toMatchObject({
      dryRun: true,
      changed: true,
      requiresConfirmation: true,
    });
    expect(result.json.data.skills.map((skill: any) => skill.status)).toEqual([
      "would-install",
      "would-install",
    ]);
    await expect(stat(join(cwd, "agent-skills"))).rejects.toMatchObject({ code: "ENOENT" });
  });

  it("does not create the output directory for --dry-run", async () => {
    const cwd = await temporaryDirectory();

    const result = await runCli(
      ["install", "--out", "agent-skills", "--dry-run"],
      { port: 1, cwd }
    );

    expect(result.code).toBe(0);
    expect(result.json.data.dryRun).toBe(true);
    await expect(stat(join(cwd, "agent-skills"))).rejects.toMatchObject({ code: "ENOENT" });
  });

  it("rejects --update on an uninstalled directory with structured details", async () => {
    const cwd = await temporaryDirectory();

    const result = await runCli(
      ["install", "--out", "agent-skills", "--update", "--yes"],
      { port: 1, cwd }
    );

    expect(result.code).toBe(1);
    expect(result.json.error.code).toBe("INPUT_INVALID");
    expect(result.json.error.message).toContain("--update");
    expect(result.json.error.details).toMatchObject({ out: "agent-skills" });
  });

  it("requires --out", async () => {
    const cwd = await temporaryDirectory();
    const result = await runCli(["install", "--yes"], { port: 1, cwd });

    expect(result.code).toBe(2);
    expect(result.stderr).toContain("--out");
  });
});