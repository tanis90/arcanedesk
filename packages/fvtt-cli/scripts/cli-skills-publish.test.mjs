import assert from "node:assert/strict";
import crypto from "node:crypto";
import { mkdtemp, readFile, rm, writeFile } from "node:fs/promises";
import os from "node:os";
import path from "node:path";
import { loadSkillsConfig } from "./cli-skills-lib.mjs";
import { uploadAndVerify, parsePublishArgs } from "./publish-cli-skills.mjs";

const runner = process.env.VITEST === "true"
  ? await import("vitest")
  : await import("node:test");
const { describe, it } = runner;

const root = "desktop/arcane-desk/cli-skills";
const baseUrl = "https://example.test";
const bundle = Buffer.from("bundle-bytes");
const manifestBytes = Buffer.from('{"schemaVersion":1,"revision":2}\n');
const latestBody = '{"schemaVersion":1,"revision":2}\n';
const bundleKey = `${root}/2/bundle.tar.gz`;
const manifestKey = `${root}/2/manifest.json`;
const latestKey = `${root}/latest.json`;

function sha256Hex(buffer) {
  return crypto.createHash("sha256").update(buffer).digest("hex");
}

function plan() {
  return {
    revision: 2,
    root,
    immutable: [
      {
        key: bundleKey,
        bytes: bundle.length,
        sha256: sha256Hex(bundle),
        cache: "public, max-age=31536000, immutable",
        contentType: "application/gzip",
        immutable: true,
      },
      {
        key: manifestKey,
        bytes: manifestBytes.length,
        sha256: sha256Hex(manifestBytes),
        cache: "public, max-age=31536000, immutable",
        contentType: "application/json; charset=utf-8",
        immutable: true,
      },
    ],
    latest: {
      key: latestKey,
      bytes: Buffer.byteLength(latestBody),
      body: latestBody,
      cache: "no-cache",
      contentType: "application/json; charset=utf-8",
    },
  };
}

function fakeClient() {
  const objects = new Map();
  const puts = [];
  return {
    kind: "oss",
    objects,
    puts,
    async head(key) {
      if (objects.has(key)) return {};
      const error = new Error(`not found: ${key}`);
      error.status = 404;
      throw error;
    },
    async put(key, body) {
      puts.push({ key, body });
      let bytes;
      if (Buffer.isBuffer(body)) bytes = Buffer.from(body);
      else if (typeof body === "string") bytes = await readFile(body).catch(() => Buffer.from(body, "utf8"));
      else bytes = Buffer.from(body);
      objects.set(key, bytes);
      return {};
    },
  };
}

function seed(client, key, body) {
  client.objects.set(key, Buffer.from(body));
}

function fetchFrom(client) {
  const calls = [];
  const fetchImpl = async (url, init = {}) => {
    calls.push({ url, init });
    const prefix = `${baseUrl}/`;
    if (!url.startsWith(prefix)) return new Response("not found", { status: 404 });
    const key = url.slice(prefix.length);
    if (!client.objects.has(key)) return new Response("not found", { status: 404 });
    return new Response(client.objects.get(key), { status: 200 });
  };
  return { fetchImpl, calls };
}

function verifyRecorder(result = true) {
  const calls = [];
  const verify = async (...args) => {
    calls.push(args);
    return result;
  };
  return { verify, calls };
}

async function publish(client, { skipLatest = false, verify, fetchImpl } = {}) {
  return await uploadAndVerify({
    client,
    plan: plan(),
    bundle,
    manifestBytes,
    baseUrl,
    skipLatest,
    verify,
    fetchImpl,
  });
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
    const { fetchImpl, calls: fetches } = fetchFrom(client);
    const { verify, calls } = verifyRecorder();

    const outcome = await publish(client, { skipLatest: true, verify, fetchImpl });

    assert.equal(outcome.latestUpdated, false);
    assert.deepEqual(outcome.uploaded, [bundleKey, manifestKey]);
    assert.deepEqual(outcome.reused, []);
    assert.deepEqual(client.puts.map(entry => entry.key), outcome.uploaded);
    assert.equal(fetches.length, 0);
    assert.deepEqual(calls.map(call => call[0]), [
      `${baseUrl}/${bundleKey}`,
      `${baseUrl}/${manifestKey}`,
    ]);
  });

  it("moves latest only after every immutable object verifies", async () => {
    const client = fakeClient();
    const { fetchImpl } = fetchFrom(client);
    const { verify, calls } = verifyRecorder();

    const outcome = await publish(client, { skipLatest: false, verify, fetchImpl });

    assert.equal(outcome.latestUpdated, true);
    assert.deepEqual(client.puts.map(entry => entry.key), [
      bundleKey,
      manifestKey,
      latestKey,
    ]);
    assert.equal(calls.length, 3);
    assert.equal(calls[2][0], `${baseUrl}/${latestKey}`);
  });

  it("never writes latest when an immutable object fails verification", async () => {
    const client = fakeClient();
    const { fetchImpl } = fetchFrom(client);
    const { verify } = verifyRecorder(false);

    await assert.rejects(
      publish(client, { skipLatest: false, verify, fetchImpl }),
      /failed verification; latest remains unchanged/
    );
    assert.ok(!client.puts.map(entry => entry.key).includes(latestKey));
  });

  it("reuses identical immutable objects after a full GET hash check, then switches latest", async () => {
    const client = fakeClient();
    seed(client, bundleKey, bundle);
    seed(client, manifestKey, manifestBytes);
    const { fetchImpl, calls: fetches } = fetchFrom(client);
    const { verify, calls } = verifyRecorder();

    const outcome = await publish(client, { skipLatest: false, verify, fetchImpl });

    assert.equal(outcome.latestUpdated, true);
    assert.deepEqual(outcome.reused, [bundleKey, manifestKey]);
    assert.deepEqual(outcome.uploaded, [bundleKey, manifestKey, latestKey]);
    assert.deepEqual(client.puts.map(entry => entry.key), [latestKey]);
    assert.deepEqual(fetches.map(call => call.url), [
      `${baseUrl}/${bundleKey}`,
      `${baseUrl}/${manifestKey}`,
    ]);
    for (const { init } of fetches) {
      assert.equal(init.method, undefined);
      assert.equal(init.cache, "no-store");
      assert.equal(init.redirect, "error");
      assert.deepEqual(init.headers, { "accept-encoding": "identity" });
      assert.ok(init.signal instanceof AbortSignal);
    }
    assert.deepEqual(calls.map(call => call[0]), [
      `${baseUrl}/${bundleKey}`,
      `${baseUrl}/${manifestKey}`,
      `${baseUrl}/${latestKey}`,
    ]);
  });

  it("rejects an existing immutable object with different content and never writes latest", async () => {
    const client = fakeClient();
    seed(client, bundleKey, Buffer.from("tampered-bundle"));
    seed(client, manifestKey, manifestBytes);
    const { fetchImpl } = fetchFrom(client);
    const { verify, calls } = verifyRecorder();

    await assert.rejects(
      publish(client, { skipLatest: false, verify, fetchImpl }),
      /immutable object already exists: .*bundle\.tar\.gz with different content/,
    );
    assert.deepEqual(client.puts, []);
    assert.equal(calls.length, 0);
    assert.ok(!client.objects.has(latestKey));
  });

  it("is idempotent across consecutive publishes", async () => {
    const client = fakeClient();
    const { fetchImpl } = fetchFrom(client);
    const { verify } = verifyRecorder();

    const first = await publish(client, { skipLatest: false, verify, fetchImpl });
    assert.equal(first.latestUpdated, true);
    assert.deepEqual(first.reused, []);
    assert.deepEqual(client.puts.map(entry => entry.key), [
      bundleKey,
      manifestKey,
      latestKey,
    ]);

    const second = await publish(client, { skipLatest: false, verify, fetchImpl });
    assert.equal(second.latestUpdated, true);
    assert.deepEqual(second.reused, [bundleKey, manifestKey]);
    assert.deepEqual(second.uploaded, [bundleKey, manifestKey, latestKey]);
    assert.deepEqual(client.puts.slice(3).map(entry => entry.key), [latestKey]);
  });

  it("reuses existing immutable objects with --skip-latest without touching latest", async () => {
    const client = fakeClient();
    seed(client, bundleKey, bundle);
    seed(client, manifestKey, manifestBytes);
    const { fetchImpl } = fetchFrom(client);
    const { verify, calls } = verifyRecorder();

    const outcome = await publish(client, { skipLatest: true, verify, fetchImpl });

    assert.equal(outcome.latestUpdated, false);
    assert.deepEqual(outcome.reused, [bundleKey, manifestKey]);
    assert.deepEqual(outcome.uploaded, [bundleKey, manifestKey]);
    assert.deepEqual(client.puts, []);
    assert.equal(calls.length, 2);
  });

  it("fails when an existing immutable object cannot be read over HTTP", async () => {
    const client = fakeClient();
    seed(client, bundleKey, bundle);
    const fetchImpl = async () => new Response("forbidden", { status: 403 });

    await assert.rejects(
      publish(client, { skipLatest: false, verify: verifyRecorder().verify, fetchImpl }),
      /immutable object already exists: .*bundle\.tar\.gz .*HTTP 403/,
    );
    assert.deepEqual(client.puts, []);
  });
});