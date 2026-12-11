import assert from "node:assert/strict";
import {
  appendFile,
  copyFile,
  mkdir,
  mkdtemp,
  readFile,
  readdir,
  rm,
  stat,
  writeFile,
} from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { fileURLToPath } from "node:url";
import { afterEach, describe, it } from "node:test";
import { operations } from "../src/operations.js";
import {
  installSkills,
  LEGACY_SKILL_HUB_SOURCE,
  SKILL_HUB_MANIFEST_NAME,
  SKILL_HUB_SOURCE,
  SKILL_HUB_SLUGS,
  sha256Buffer,
} from "../src/install.js";

const packageDirectory = fileURLToPath(new URL("..", import.meta.url));
const packageJson = JSON.parse(
  await readFile(join(packageDirectory, "package.json"), "utf8")
);

const temporaryDirectories = [];

async function temporaryDirectory(prefix = "skill-hub-install-") {
  const directory = await mkdtemp(join(tmpdir(), prefix));
  temporaryDirectories.push(directory);
  return directory;
}

afterEach(async () => {
  await Promise.all(
    temporaryDirectories.splice(0).map(directory => rm(directory, { recursive: true, force: true }))
  );
});

async function sourceBytes(slug) {
  return readFile(join(packageDirectory, "skills", slug, "SKILL.md"));
}

function windowsModes() {
  return process.platform === "win32"
    ? { directory: 0o666, file: 0o666 }
    : { directory: 0o700, file: 0o600 };
}

async function readManifest(directory) {
  return JSON.parse(await readFile(join(directory, SKILL_HUB_MANIFEST_NAME), "utf8"));
}

async function expectError(promise, code) {
  try {
    await promise;
  } catch (error) {
    assert.equal(error.code, code);
    return error;
  }
  throw new Error(`expected ${code} but the call succeeded`);
}

async function assertNoStaging(out) {
  const entries = await readdir(out);
  assert.deepEqual(
    entries.filter(name => name.startsWith(".arcane-fvtt-install-")),
    []
  );
}

function legacySkillText(slug) {
  return `---\nname: ${slug}\nslug: ${slug}\ndisplayName: Legacy ${slug}\nversion: 1.1.0\ndescription: Legacy fixture for migration.\nrequires-cli: ">=0.2.0"\n---\n\n# Legacy ${slug}\n`;
}

async function writeLegacyInstall(out, slug) {
  const directory = join(out, slug);
  await mkdir(directory, { recursive: true });
  const bytes = Buffer.from(legacySkillText(slug), "utf8");
  await writeFile(join(directory, "SKILL.md"), bytes);
  await writeFile(
    join(directory, SKILL_HUB_MANIFEST_NAME),
    `${JSON.stringify({
      schemaVersion: 1,
      slug,
      source: LEGACY_SKILL_HUB_SOURCE,
      sourceVersion: "0.2.0",
      skillVersion: "1.1.0",
      sha256: sha256Buffer(bytes),
    }, null, 2)}\n`
  );
}

async function rewriteSourceVersion(out, slug, sourceVersion) {
  const manifest = await readManifest(join(out, slug));
  manifest.sourceVersion = sourceVersion;
  await writeFile(
    join(out, slug, SKILL_HUB_MANIFEST_NAME),
    `${JSON.stringify(manifest, null, 2)}\n`
  );
}

describe("installSkills", () => {
  it("produces a dry-run plan without creating the output directory", async () => {
    const root = await temporaryDirectory();
    const out = join(root, "agent-skills");

    const data = await installSkills({ out, dryRun: true });

    assert.deepEqual(
      {
        source: data.source,
        sourceVersion: data.sourceVersion,
        out: data.out,
        dryRun: data.dryRun,
        changed: data.changed,
        requiresConfirmation: data.requiresConfirmation,
      },
      {
        source: SKILL_HUB_SOURCE,
        sourceVersion: packageJson.version,
        out,
        dryRun: true,
        changed: true,
        requiresConfirmation: true,
      }
    );
    assert.deepEqual(
      data.skills.map(skill => skill.status),
      ["would-install", "would-install"]
    );
    assert.deepEqual(
      data.skills.map(skill => skill.slug),
      SKILL_HUB_SLUGS
    );
    await assert.rejects(stat(out), { code: "ENOENT" });
  });

  it("installs both skills with manifests, hashes and private modes", async () => {
    const root = await temporaryDirectory();
    const out = join(root, "agent-skills");

    const data = await installSkills({ out, yes: true });

    assert.equal(data.dryRun, false);
    assert.equal(data.changed, true);
    assert.equal(data.requiresConfirmation, false);
    assert.deepEqual(
      data.skills.map(skill => skill.status),
      ["installed", "installed"]
    );

    const modes = windowsModes();
    assert.equal((await stat(out)).mode & 0o777, modes.directory);
    assert.deepEqual((await readdir(out)).sort(), [...SKILL_HUB_SLUGS].sort());

    for (const slug of SKILL_HUB_SLUGS) {
      const directory = join(out, slug);
      assert.equal((await stat(directory)).mode & 0o777, modes.directory);
      const skillPath = join(directory, "SKILL.md");
      const bytes = await readFile(skillPath);
      assert.deepEqual(bytes, await sourceBytes(slug));
      assert.equal((await stat(skillPath)).mode & 0o777, modes.file);
      assert.equal(
        (await stat(join(directory, SKILL_HUB_MANIFEST_NAME))).mode & 0o777,
        modes.file
      );

      const manifest = await readManifest(directory);
      assert.deepEqual(manifest, {
        schemaVersion: 1,
        slug,
        source: SKILL_HUB_SOURCE,
        sourceVersion: packageJson.version,
        skillVersion: "1.2.0",
        sha256: sha256Buffer(bytes),
      });
      const skill = data.skills.find(entry => entry.slug === slug);
      assert.equal(skill.sha256, sha256Buffer(bytes));
      assert.equal(skill.skillVersion, "1.2.0");
      assert.equal(skill.path, join(out, slug));
    }
  });

  it("is idempotent when source version and content are unchanged", async () => {
    const root = await temporaryDirectory();
    const out = join(root, "agent-skills");
    await installSkills({ out, yes: true });

    const second = await installSkills({ out, yes: true });

    assert.equal(second.changed, false);
    assert.equal(second.dryRun, false);
    assert.deepEqual(
      second.skills.map(skill => skill.status),
      ["unchanged", "unchanged"]
    );
  });

  it("does not write when changes are pending and --yes is absent", async () => {
    const root = await temporaryDirectory();
    const out = join(root, "agent-skills");

    const data = await installSkills({ out });

    assert.deepEqual(
      {
        dryRun: data.dryRun,
        changed: data.changed,
        requiresConfirmation: data.requiresConfirmation,
      },
      { dryRun: true, changed: true, requiresConfirmation: true }
    );
    assert.deepEqual(
      data.skills.map(skill => skill.status),
      ["would-install", "would-install"]
    );
    await assert.rejects(stat(out), { code: "ENOENT" });
  });

  it("requires an explicit --update when the installed source version differs", async () => {
    const root = await temporaryDirectory();
    const out = join(root, "agent-skills");
    await installSkills({ out, yes: true });
    await rewriteSourceVersion(out, "arcane-fvtt-setup", "0.0.1");

    const error = await expectError(installSkills({ out, yes: true }), "INPUT_INVALID");
    assert.equal(error.details.slug, "arcane-fvtt-setup");
    assert.equal((await readManifest(join(out, "arcane-fvtt-setup"))).sourceVersion, "0.0.1");

    const updated = await installSkills({ out, yes: true, update: true });
    assert.equal(updated.changed, true);
    assert.deepEqual(
      updated.skills.map(skill => skill.status),
      ["updated", "unchanged"]
    );
    assert.equal(
      (await readManifest(join(out, "arcane-fvtt-setup"))).sourceVersion,
      packageJson.version
    );
  });

  it("migrates an unmodified legacy CLI skill-hub install on explicit --update", async () => {
    const root = await temporaryDirectory();
    const out = join(root, "agent-skills");
    await writeLegacyInstall(out, "arcane-fvtt-setup");
    await writeLegacyInstall(out, "arcane-fvtt-router");

    const error = await expectError(installSkills({ out, yes: true }), "INPUT_INVALID");
    assert.match(error.message, /legacy CLI skill hub/);
    assert.equal((await readManifest(join(out, "arcane-fvtt-setup"))).source, LEGACY_SKILL_HUB_SOURCE);

    const migrated = await installSkills({ out, yes: true, update: true });
    assert.equal(migrated.changed, true);
    assert.deepEqual(
      migrated.skills.map(skill => skill.status),
      ["updated", "updated"]
    );
    for (const slug of SKILL_HUB_SLUGS) {
      assert.deepEqual(await readFile(join(out, slug, "SKILL.md")), await sourceBytes(slug));
      const manifest = await readManifest(join(out, slug));
      assert.equal(manifest.source, SKILL_HUB_SOURCE);
      assert.equal(manifest.sourceVersion, packageJson.version);
      assert.equal(manifest.skillVersion, "1.2.0");
    }

    const repeated = await installSkills({ out, yes: true, update: true });
    assert.equal(repeated.changed, false);
    assert.deepEqual(
      repeated.skills.map(skill => skill.status),
      ["unchanged", "unchanged"]
    );
  });

  it("refuses to migrate a legacy install whose SKILL.md was modified", async () => {
    const root = await temporaryDirectory();
    const out = join(root, "agent-skills");
    await writeLegacyInstall(out, "arcane-fvtt-setup");
    await writeLegacyInstall(out, "arcane-fvtt-router");
    await appendFile(join(out, "arcane-fvtt-setup", "SKILL.md"), "\nuser edit\n");

    const error = await expectError(
      installSkills({ out, yes: true, update: true }),
      "INPUT_INVALID"
    );
    assert.match(error.message, /modified/);
    assert.match(
      await readFile(join(out, "arcane-fvtt-setup", "SKILL.md"), "utf8"),
      /user edit/
    );
    await assertNoStaging(out);
  });

  it("refuses --update when nothing is installed", async () => {
    const root = await temporaryDirectory();
    const out = join(root, "agent-skills");

    const error = await expectError(
      installSkills({ out, update: true, yes: true }),
      "INPUT_INVALID"
    );
    assert.match(error.message, /--update/);
    await assert.rejects(stat(out), { code: "ENOENT" });
  });

  it("refuses to overwrite an existing directory without a manifest", async () => {
    const root = await temporaryDirectory();
    const out = join(root, "agent-skills");
    await mkdir(join(out, "arcane-fvtt-setup"), { recursive: true });
    await writeFile(join(out, "arcane-fvtt-setup", "keep.txt"), "keep");

    const error = await expectError(installSkills({ out, yes: true }), "OUTPUT_FILE_EXISTS");
    assert.equal(error.details.slug, "arcane-fvtt-setup");
    assert.equal(await readFile(join(out, "arcane-fvtt-setup", "keep.txt"), "utf8"), "keep");
    assert.deepEqual(await readdir(out), ["arcane-fvtt-setup"]);
    await assertNoStaging(out);
  });

  it("refuses to update a skill whose SKILL.md was modified", async () => {
    const root = await temporaryDirectory();
    const out = join(root, "agent-skills");
    await installSkills({ out, yes: true });
    await rewriteSourceVersion(out, "arcane-fvtt-router", "0.0.1");
    const skillPath = join(out, "arcane-fvtt-setup", "SKILL.md");
    await appendFile(skillPath, "\nuser edit\n");

    const error = await expectError(
      installSkills({ out, yes: true, update: true }),
      "INPUT_INVALID"
    );
    assert.match(error.message, /modified/);
    assert.match(await readFile(skillPath, "utf8"), /user edit/);
    await assertNoStaging(out);
  });

  it("refuses an extra file inside a managed skill directory", async () => {
    const root = await temporaryDirectory();
    const out = join(root, "agent-skills");
    await installSkills({ out, yes: true });
    await rewriteSourceVersion(out, "arcane-fvtt-router", "0.0.1");
    await writeFile(join(out, "arcane-fvtt-router", "notes.md"), "extra");

    const error = await expectError(
      installSkills({ out, yes: true, update: true }),
      "INPUT_INVALID"
    );
    assert.deepEqual(error.details, { slug: "arcane-fvtt-router", path: "notes.md" });
    assert.equal(await readFile(join(out, "arcane-fvtt-router", "notes.md"), "utf8"), "extra");
  });

  it("refuses a managed skill directory that lost its SKILL.md", async () => {
    const root = await temporaryDirectory();
    const out = join(root, "agent-skills");
    await installSkills({ out, yes: true });
    await rewriteSourceVersion(out, "arcane-fvtt-router", "0.0.1");
    await rm(join(out, "arcane-fvtt-setup", "SKILL.md"));

    const error = await expectError(
      installSkills({ out, yes: true, update: true }),
      "INPUT_INVALID"
    );
    assert.deepEqual(error.details, { slug: "arcane-fvtt-setup", path: "SKILL.md" });
  });

  it("refuses an invalid install manifest", async () => {
    const root = await temporaryDirectory();
    const out = join(root, "agent-skills");
    await installSkills({ out, yes: true });
    await writeFile(join(out, "arcane-fvtt-setup", SKILL_HUB_MANIFEST_NAME), "{not json");

    const error = await expectError(
      installSkills({ out, yes: true, update: true }),
      "INPUT_INVALID"
    );
    assert.equal(error.details.slug, "arcane-fvtt-setup");
  });

  it("validates both source skills before writing anything", async () => {
    const root = await temporaryDirectory();
    const fakePackage = join(root, "fake-package");
    await mkdir(join(fakePackage, "skills", "arcane-fvtt-setup"), { recursive: true });
    await copyFile(
      join(packageDirectory, "skills", "arcane-fvtt-setup", "SKILL.md"),
      join(fakePackage, "skills", "arcane-fvtt-setup", "SKILL.md")
    );
    await writeFile(
      join(fakePackage, "package.json"),
      `${JSON.stringify({
        name: SKILL_HUB_SOURCE,
        version: packageJson.version,
      })}\n`
    );
    const out = join(root, "agent-skills");

    await expectError(
      installSkills({ out, yes: true, packageRoot: fakePackage }),
      "SKILL_HUB_INVALID"
    );
    await assert.rejects(stat(out), { code: "ENOENT" });
  });

  it("rolls back both directories when a replace fails midway", async () => {
    const root = await temporaryDirectory();
    const out = join(root, "agent-skills");
    await installSkills({ out, yes: true });
    await rewriteSourceVersion(out, "arcane-fvtt-setup", "0.0.1");
    await rewriteSourceVersion(out, "arcane-fvtt-router", "0.0.1");

    const originalRename = operations.rename;
    let injected = false;
    operations.rename = async (from, to) => {
      if (!injected && from.includes(".tmp") && to === join(out, "arcane-fvtt-router")) {
        injected = true;
        const error = new Error("injected rename failure");
        error.code = "EIO";
        throw error;
      }
      return originalRename(from, to);
    };
    try {
      await expectError(installSkills({ out, yes: true, update: true }), "EIO");
    } finally {
      operations.rename = originalRename;
    }

    assert.equal(injected, true);
    assert.deepEqual((await readdir(out)).sort(), [...SKILL_HUB_SLUGS].sort());
    await assertNoStaging(out);
    for (const slug of SKILL_HUB_SLUGS) {
      assert.equal((await readManifest(join(out, slug))).sourceVersion, "0.0.1");
      assert.deepEqual(await readFile(join(out, slug, "SKILL.md")), await sourceBytes(slug));
    }
  });

  it("removes a newly created output directory when the first replace fails", async () => {
    const root = await temporaryDirectory();
    const out = join(root, "agent-skills");

    const originalRename = operations.rename;
    let injected = false;
    operations.rename = async (from, to) => {
      if (!injected && from.includes(".tmp") && to === join(out, "arcane-fvtt-setup")) {
        injected = true;
        const error = new Error("injected rename failure");
        error.code = "EIO";
        throw error;
      }
      return originalRename(from, to);
    };
    try {
      await expectError(installSkills({ out, yes: true }), "EIO");
    } finally {
      operations.rename = originalRename;
    }

    assert.equal(injected, true);
    await assert.rejects(stat(out), { code: "ENOENT" });
  });

  it("preserves other agent skills when updating", async () => {
    const root = await temporaryDirectory();
    const out = join(root, "agent-skills");
    await installSkills({ out, yes: true });
    await mkdir(join(out, "other-agent-skill"), { recursive: true });
    await writeFile(join(out, "other-agent-skill", "SKILL.md"), "other");
    await rewriteSourceVersion(out, "arcane-fvtt-setup", "0.0.1");

    await installSkills({ out, yes: true, update: true });

    assert.equal(await readFile(join(out, "other-agent-skill", "SKILL.md"), "utf8"), "other");
    assert.deepEqual((await readdir(out)).sort(), [
      "arcane-fvtt-router",
      "arcane-fvtt-setup",
      "other-agent-skill",
    ]);
    await assertNoStaging(out);
  });

  it("supports output paths containing spaces", async () => {
    const root = await temporaryDirectory("skill hub install ");
    const out = join(root, "agent skills");

    const data = await installSkills({ out, yes: true });

    assert.equal(data.changed, true);
    assert.deepEqual(
      await readFile(join(out, "arcane-fvtt-setup", "SKILL.md")),
      await sourceBytes("arcane-fvtt-setup")
    );
  });

  it("rejects an empty output path", async () => {
    await expectError(installSkills({ out: "   ", yes: true }), "INPUT_INVALID");
    await expectError(installSkills({ yes: true }), "INPUT_INVALID");
  });

  it("refuses an output path that is a file", async () => {
    const root = await temporaryDirectory();
    const out = join(root, "agent-skills");
    await writeFile(out, "not a directory");

    const error = await expectError(installSkills({ out, yes: true }), "OUTPUT_FILE_EXISTS");
    assert.equal(error.details.out, out);
    assert.equal(await readFile(out, "utf8"), "not a directory");
  });

  it("refuses a target path that is a file", async () => {
    const root = await temporaryDirectory();
    const out = join(root, "agent-skills");
    await mkdir(out);
    await writeFile(join(out, "arcane-fvtt-router"), "not a directory");

    const error = await expectError(installSkills({ out, yes: true }), "OUTPUT_FILE_EXISTS");
    assert.equal(error.details.slug, "arcane-fvtt-router");
    assert.equal(await readFile(join(out, "arcane-fvtt-router"), "utf8"), "not a directory");
  });

  it("fills an empty existing output directory", async () => {
    const root = await temporaryDirectory();
    const out = join(root, "agent-skills");
    await mkdir(out, { mode: 0o700 });

    const data = await installSkills({ out, yes: true });

    assert.deepEqual(
      data.skills.map(skill => skill.status),
      ["installed", "installed"]
    );
    assert.deepEqual((await readdir(out)).sort(), [...SKILL_HUB_SLUGS].sort());
  });
});