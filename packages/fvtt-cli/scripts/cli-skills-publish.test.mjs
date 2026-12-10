import assert from "node:assert/strict";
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