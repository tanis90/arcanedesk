import assert from "node:assert/strict";
import { mkdtemp, rm, writeFile } from "node:fs/promises";
import os from "node:os";
import path from "node:path";
import { loadSkillsConfig } from "./cli-skills-lib.mjs";
import { uploadAndVerify, parsePublishArgs } from "./publish-cli-skills.mjs";

const runner = process.env.VITEST === "true"
  ? await import("vitest")
  : await import("node:test");
const { describe, it } = runner;

const root = "desktop/arcane-desk/cli-skills";
const bundle = Buffer.from("bundle-bytes");
const manifestBytes = Buffer.from('{"schemaVersion":1,"revision":2}\n');

function plan() {
  return {
    revision: 2,
    root,
    immutable: [
      {
        key: `${root}/2/bundle.tar.gz`,
        bytes: bundle.length,
        sha256: "a".repeat(64),
        cache: "public, max-age=31536000, immutable",
        contentType: "application/gzip",
        immutable: true,
      },
      {
        key: `${root}/2/manifest.json`,
        bytes: manifestBytes.length,
        sha256: "b".repeat(64),
        cache: "public, max-age=31536000, immutable",
        contentType: "application/json; charset=utf-8",
        immutable: true,
      },
    ],
    latest: {
      key: `${root}/latest.json`,
      bytes: 34,
      body: '{"schemaVersion":1,"revision":2}\n',
      cache: "no-cache",
      contentType: "application/json; charset=utf-8",
    },
  };
}

function fakeClient({ existing = false } = {}) {
  const puts = [];
  return {
    kind: "oss",
    puts,
    async head(key) {
      if (existing) return {};
      const error = new Error(`not found: ${key}`);
      error.status = 404;
      throw error;
    },
    async put(key, body) {
      puts.push({ key, body });
      return {};
    },
  };
}

function verifyRecorder(result = true) {
  const calls = [];
  const verify = async (...args) => {
    calls.push(args);
    return result;
  };
  return { verify, calls };
}

async function withSkillsBundle(meta, run) {
  const skillsDir = await mkdtemp(path.join(os.tmpdir(), "cli-skills-config-"));
  try {
    await writeFile(path.join(skillsDir, "bundle.json"), JSON.stringify(meta));
    return await run(skillsDir);
  } finally {
    await rm(skillsDir, { recursive: true, force: true });
  }
}

function bundleMeta(overrides = {}) {
  return { schemaVersion: 1, revision: 2, minCliVersion: "0.1.0", ...overrides };
}

describe("loadSkillsConfig", () => {
  it("accepts a minimum CLI older than the current CLI", async () => {
    await withSkillsBundle(bundleMeta(), async (skillsDir) => {
      assert.deepEqual(await loadSkillsConfig(skillsDir, "0.2.0"), { revision: 2, minCliVersion: "0.1.0" });
    });
  });

  it("accepts a minimum CLI equal to the current CLI", async () => {
    await withSkillsBundle(bundleMeta({ minCliVersion: "0.2.0" }), async (skillsDir) => {
      assert.deepEqual(await loadSkillsConfig(skillsDir, "0.2.0"), { revision: 2, minCliVersion: "0.2.0" });
    });
  });

  it("accepts a valid bundle when no current CLI version is given", async () => {
    await withSkillsBundle(bundleMeta(), async (skillsDir) => {
      assert.deepEqual(await loadSkillsConfig(skillsDir), { revision: 2, minCliVersion: "0.1.0" });
    });
  });

  it("rejects a minimum CLI newer than the current CLI", async () => {
    await withSkillsBundle(bundleMeta({ minCliVersion: "0.3.0" }), async (skillsDir) => {
      await assert.rejects(
        loadSkillsConfig(skillsDir, "0.2.0"),
        /minCliVersion 0\.3\.0 is newer than the current CLI 0\.2\.0/,
      );
    });
  });

  it("rejects malformed minimum CLI versions", async () => {
    for (const minCliVersion of ["0.1", "v0.1.0", "0.1.0-beta.1", 0.1]) {
      await withSkillsBundle(bundleMeta({ minCliVersion }), async (skillsDir) => {
        await assert.rejects(
          loadSkillsConfig(skillsDir, "0.2.0"),
          /skills\/bundle\.json minCliVersion must be a three-part version/,
          `minCliVersion ${JSON.stringify(minCliVersion)} must be rejected`,
        );
      });
    }
  });

  it("rejects a malformed current CLI version instead of ignoring it", async () => {
    for (const cliVersion of ["0.2", "v0.2.0", "0.2.0-rc.1", null]) {
      await withSkillsBundle(bundleMeta(), async (skillsDir) => {
        await assert.rejects(
          loadSkillsConfig(skillsDir, cliVersion),
          /expected CLI version must be a three-part version/,
          `CLI version ${JSON.stringify(cliVersion)} must be rejected`,
        );
      });
    }
  });

  it("keeps validating the bundle revision", async () => {
    for (const revision of [0, 1.5, "2"]) {
      await withSkillsBundle(bundleMeta({ revision }), async (skillsDir) => {
        await assert.rejects(
          loadSkillsConfig(skillsDir, "0.2.0"),
          /skills\/bundle\.json revision must be a positive integer/,
        );
      });
    }
  });
});

describe("parsePublishArgs", () => {
  it("defaults to region cn, dry-run off and latest enabled", () => {
    assert.deepEqual(parsePublishArgs([]), { region: "cn", dryRun: false, skipLatest: false });
  });

  it("accepts --skip-latest with --dry-run and --region", () => {
    assert.deepEqual(parsePublishArgs(["--region", "intl", "--dry-run", "--skip-latest"]), {
      region: "intl",
      dryRun: true,
      skipLatest: true,
    });
  });

  it("rejects unknown options and invalid regions", () => {
    assert.throws(() => parsePublishArgs(["--nope"]), /unknown option: --nope/);
    assert.throws(() => parsePublishArgs(["--region", "moon"]), /--region must be one of cn\/intl/);
    assert.throws(() => parsePublishArgs(["--region"]), /--region requires a value/);
  });
});

describe("uploadAndVerify", () => {
  it("uploads and verifies immutable objects only when --skip-latest is set", async () => {
    const client = fakeClient();
    const { verify, calls } = verifyRecorder();

    const outcome = await uploadAndVerify({
      client,
      plan: plan(),
      bundle,
      manifestBytes,
      baseUrl: "https://example.test",
      skipLatest: true,
      verify,
    });

    assert.equal(outcome.latestUpdated, false);
    assert.deepEqual(outcome.uploaded, [
      `${root}/2/bundle.tar.gz`,
      `${root}/2/manifest.json`,
    ]);
    assert.deepEqual(client.puts.map(entry => entry.key), outcome.uploaded);
    assert.deepEqual(calls.map(call => call[0]), [
      `https://example.test/${root}/2/bundle.tar.gz`,
      `https://example.test/${root}/2/manifest.json`,
    ]);
  });

  it("moves latest only after every immutable object verifies", async () => {
    const client = fakeClient();
    const { verify, calls } = verifyRecorder();

    const outcome = await uploadAndVerify({
      client,
      plan: plan(),
      bundle,
      manifestBytes,
      baseUrl: "https://example.test",
      skipLatest: false,
      verify,
    });

    assert.equal(outcome.latestUpdated, true);
    assert.deepEqual(client.puts.map(entry => entry.key), [
      `${root}/2/bundle.tar.gz`,
      `${root}/2/manifest.json`,
      `${root}/latest.json`,
    ]);
    assert.equal(calls.length, 3);
    assert.equal(calls[2][0], `https://example.test/${root}/latest.json`);
  });

  it("never writes latest when an immutable object fails verification", async () => {
    const client = fakeClient();
    const { verify } = verifyRecorder(false);

    await assert.rejects(
      uploadAndVerify({
        client,
        plan: plan(),
        bundle,
        manifestBytes,
        baseUrl: "https://example.test",
        skipLatest: false,
        verify,
      }),
      /failed verification; latest remains unchanged/
    );
    assert.ok(!client.puts.map(entry => entry.key).includes(`${root}/latest.json`));
  });

  it("refuses to overwrite an existing immutable object even with --skip-latest", async () => {
    const client = fakeClient({ existing: true });
    const { verify, calls } = verifyRecorder();

    await assert.rejects(
      uploadAndVerify({
        client,
        plan: plan(),
        bundle,
        manifestBytes,
        baseUrl: "https://example.test",
        skipLatest: true,
        verify,
      }),
      /immutable object already exists/
    );
    assert.deepEqual(client.puts, []);
    assert.equal(calls.length, 0);
  });
});