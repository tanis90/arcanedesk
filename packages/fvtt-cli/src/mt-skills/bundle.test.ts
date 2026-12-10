import { gzipSync } from "node:zlib";
import { describe, expect, it } from "vitest";
import { CliError } from "../errors.js";
import {
  MAX_BUNDLE_BYTES,
  MAX_MANIFEST_BYTES,
  parseSkillManifest,
  parseSkillPointer,
  sha256Buffer,
  verifySkillsBundle,
  type SkillBundleManifest,
} from "./bundle.js";
import { createTar, type TarFile } from "./tar.js";

function makeBundle(
  files: TarFile[],
  overrides: { revision?: number; minCliVersion?: string } = {}
): { manifest: SkillBundleManifest; bundle: Buffer } {
  const revision = overrides.revision ?? 1;
  const minCliVersion = overrides.minCliVersion ?? "0.1.0";
  const bundle = gzipSync(createTar(files));
  const manifest: SkillBundleManifest = {
    schemaVersion: 1,
    revision,
    minCliVersion,
    bundle: {
      path: "bundle.tar.gz",
      sha256: sha256Buffer(bundle),
      size: bundle.length,
    },
    files: files
      .map(file => ({ path: file.path, sha256: sha256Buffer(file.data) }))
      .sort((left, right) => (left.path < right.path ? -1 : left.path > right.path ? 1 : 0)),
  };
  return { manifest, bundle };
}

function errorCode(fn: () => unknown): string {
  try {
    fn();
  } catch (error) {
    if (error instanceof CliError) return error.code;
    throw error;
  }
  throw new Error("expected the call to throw");
}

const sampleFiles: TarFile[] = [
  { path: "arc/SKILL.md", data: Buffer.from("---\nname: sample\n---\n") },
  { path: "bundle.json", data: Buffer.from('{"schemaVersion":1,"revision":1}') },
];

describe("skill pointer and manifest parsing", () => {
  it("parses a pointer", () => {
    expect(parseSkillPointer('{"schemaVersion":1,"revision":3}')).toEqual({
      schemaVersion: 1,
      revision: 3,
    });
  });

  it("rejects malformed pointers", () => {
    expect(errorCode(() => parseSkillPointer("not json"))).toBe("SKILL_BUNDLE_INVALID");
    expect(errorCode(() => parseSkillPointer('{"schemaVersion":2,"revision":3}'))).toBe(
      "SKILL_BUNDLE_INVALID"
    );
    expect(errorCode(() => parseSkillPointer('{"schemaVersion":1,"revision":0}'))).toBe(
      "SKILL_BUNDLE_INVALID"
    );
  });

  it("parses a manifest and rejects unsafe paths and oversized bodies", () => {
    const { manifest } = makeBundle(sampleFiles);
    expect(parseSkillManifest(JSON.stringify(manifest))).toEqual(manifest);

    const unsafe = { ...manifest, files: [{ path: "../x", sha256: "a".repeat(64) }] };
    expect(errorCode(() => parseSkillManifest(JSON.stringify(unsafe)))).toBe("SKILL_BUNDLE_INVALID");

    expect(errorCode(() => parseSkillManifest("x".repeat(MAX_MANIFEST_BYTES + 1)))).toBe(
      "SKILL_BUNDLE_INVALID"
    );
  });

  it("rejects a bundle path that is not bundle.tar.gz", () => {
    const { manifest } = makeBundle(sampleFiles);
    const mutated = { ...manifest, bundle: { ...manifest.bundle, path: "../../bundle.tar.gz" } };
    expect(errorCode(() => parseSkillManifest(JSON.stringify(mutated)))).toBe(
      "SKILL_BUNDLE_INVALID"
    );
  });
});

describe("verifySkillsBundle", () => {
  it("verifies hashes and returns sorted file metadata", () => {
    const { manifest, bundle } = makeBundle(sampleFiles);
    const verified = verifySkillsBundle(manifest, bundle, { cliVersion: "0.1.0" });
    expect(verified.manifest.revision).toBe(1);
    expect(verified.files.map(file => file.path)).toEqual(["arc/SKILL.md", "bundle.json"]);
    expect(verified.totalBytes).toBe(
      sampleFiles.reduce((total, file) => total + file.data.length, 0)
    );
  });

  it("rejects a bundle whose sha256 does not match the manifest", () => {
    const { manifest, bundle } = makeBundle(sampleFiles);
    const corrupted = Buffer.from(bundle);
    corrupted[0] = corrupted[0]! ^ 0xff;
    expect(errorCode(() => verifySkillsBundle(manifest, corrupted))).toBe("SKILL_BUNDLE_INVALID");
  });

  it("rejects a manifest revision that does not match the request", () => {
    const { manifest, bundle } = makeBundle(sampleFiles, { revision: 2 });
    expect(errorCode(() => verifySkillsBundle(manifest, bundle, { expectedRevision: 1 }))).toBe(
      "REVISION_MISMATCH"
    );
  });

  it("rejects a minCliVersion newer than the running CLI", () => {
    const { manifest, bundle } = makeBundle(sampleFiles, { minCliVersion: "9.0.0" });
    expect(errorCode(() => verifySkillsBundle(manifest, bundle, { cliVersion: "0.1.0" }))).toBe(
      "CAPABILITY_UNAVAILABLE"
    );
  });

  it("rejects a bundle over the gzip size limit", () => {
    const { manifest } = makeBundle(sampleFiles);
    const oversized = Buffer.alloc(MAX_BUNDLE_BYTES + 1);
    expect(errorCode(() => verifySkillsBundle(manifest, oversized))).toBe("SKILL_BUNDLE_INVALID");
  });

  it("rejects a bundle with an entry missing from the manifest", () => {
    const { manifest } = makeBundle(sampleFiles);
    const extra = makeBundle([
      ...sampleFiles,
      { path: "extra.txt", data: Buffer.from("extra") },
    ]);
    const mutated = { ...manifest, files: extra.manifest.files.filter(file => file.path !== "extra.txt") };
    expect(errorCode(() => verifySkillsBundle(mutated, extra.bundle))).toBe("SKILL_BUNDLE_INVALID");
  });

  it("rejects a file whose sha256 does not match the manifest", () => {
    const { manifest, bundle } = makeBundle(sampleFiles);
    const mutated: SkillBundleManifest = {
      ...manifest,
      files: manifest.files.map(file =>
        file.path === "arc/SKILL.md" ? { ...file, sha256: "0".repeat(64) } : file
      ),
    };
    expect(errorCode(() => verifySkillsBundle(mutated, bundle))).toBe("SKILL_BUNDLE_INVALID");
  });
});