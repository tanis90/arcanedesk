import { createHash } from "node:crypto";
import { gunzipSync } from "node:zlib";
import { CliError } from "../errors.js";
import {
  assertSafeTarPath,
  MAX_TAR_ENTRIES,
  MAX_TAR_TOTAL_BYTES,
  readTar,
  type TarFile,
} from "./tar.js";

export const MAX_POINTER_BYTES = 64 * 1024;
export const MAX_MANIFEST_BYTES = 1024 * 1024;
export const MAX_BUNDLE_BYTES = 16 * 1024 * 1024;

export interface SkillPointer {
  schemaVersion: 1;
  revision: number;
}

export interface SkillManifestFile {
  path: string;
  sha256: string;
}

export interface SkillBundleManifest {
  schemaVersion: 1;
  revision: number;
  minCliVersion: string;
  bundle: {
    path: "bundle.tar.gz";
    sha256: string;
    size: number;
  };
  files: SkillManifestFile[];
}

export interface VerifiedSkillsBundle {
  manifest: SkillBundleManifest;
  entries: Map<string, TarFile>;
  files: Array<{ path: string; sha256: string; bytes: number }>;
  totalBytes: number;
}

export interface VerifySkillsBundleOptions {
  cliVersion?: string;
  expectedRevision?: number;
}

function invalid(message: string, details?: unknown): CliError {
  return new CliError("SKILL_BUNDLE_INVALID", message, details);
}

export function sha256Buffer(buffer: Buffer): string {
  return createHash("sha256").update(buffer).digest("hex");
}

export function compareSemver(a: string, b: string): number {
  const parse = (value: string): [number, number, number] => {
    const match = /^(\d+)\.(\d+)\.(\d+)$/.exec(value);
    if (!match) throw invalid(`not a three-part version: ${value}`);
    return [Number(match[1]), Number(match[2]), Number(match[3])];
  };
  const left = parse(a);
  const right = parse(b);
  for (let index = 0; index < 3; index += 1) {
    if (left[index] !== right[index]) return left[index]! - right[index]!;
  }
  return 0;
}

function parseJsonObject(text: string, label: string): Record<string, unknown> {
  let parsed: unknown;
  try {
    parsed = JSON.parse(text);
  } catch (error) {
    throw invalid(`${label} is not valid JSON`, {
      message: error instanceof Error ? error.message : String(error),
    });
  }
  if (!parsed || typeof parsed !== "object" || Array.isArray(parsed)) {
    throw invalid(`${label} must be a JSON object`);
  }
  return parsed as Record<string, unknown>;
}

function assertRevision(value: unknown, label: string): number {
  if (!Number.isSafeInteger(value) || (value as number) < 1) {
    throw invalid(`${label} must be a positive integer revision`);
  }
  return value as number;
}

function assertSha256(value: unknown, label: string): string {
  if (typeof value !== "string" || !/^[a-f0-9]{64}$/.test(value)) {
    throw invalid(`${label} must be a lowercase SHA-256 hex digest`);
  }
  return value;
}

export function parseSkillPointer(text: string): SkillPointer {
  if (Buffer.byteLength(text, "utf8") > MAX_POINTER_BYTES) {
    throw invalid(`pointer exceeds ${MAX_POINTER_BYTES} bytes`);
  }
  const parsed = parseJsonObject(text, "skills pointer");
  if (parsed.schemaVersion !== 1) {
    throw invalid("skills pointer schemaVersion must be 1");
  }
  return {
    schemaVersion: 1,
    revision: assertRevision(parsed.revision, "skills pointer"),
  };
}

export function parseSkillManifest(text: string): SkillBundleManifest {
  if (Buffer.byteLength(text, "utf8") > MAX_MANIFEST_BYTES) {
    throw invalid(`manifest exceeds ${MAX_MANIFEST_BYTES} bytes`);
  }
  const parsed = parseJsonObject(text, "skills manifest");
  if (parsed.schemaVersion !== 1) {
    throw invalid("skills manifest schemaVersion must be 1");
  }
  const revision = assertRevision(parsed.revision, "skills manifest");
  if (typeof parsed.minCliVersion !== "string" || !/^\d+\.\d+\.\d+$/.test(parsed.minCliVersion)) {
    throw invalid("skills manifest minCliVersion must be a three-part version");
  }
  if (!parsed.bundle || typeof parsed.bundle !== "object" || Array.isArray(parsed.bundle)) {
    throw invalid("skills manifest bundle must be an object");
  }
  const bundle = parsed.bundle as Record<string, unknown>;
  if (bundle.path !== "bundle.tar.gz") {
    throw invalid('skills manifest bundle.path must be "bundle.tar.gz"');
  }
  const bundleSha256 = assertSha256(bundle.sha256, "skills manifest bundle.sha256");
  if (!Number.isSafeInteger(bundle.size) || (bundle.size as number) < 0) {
    throw invalid("skills manifest bundle.size must be a non-negative integer");
  }
  if ((bundle.size as number) > MAX_BUNDLE_BYTES) {
    throw invalid(`skills manifest bundle.size exceeds ${MAX_BUNDLE_BYTES} bytes`);
  }
  if (!Array.isArray(parsed.files)) {
    throw invalid("skills manifest files must be an array");
  }
  if (parsed.files.length > MAX_TAR_ENTRIES) {
    throw invalid(`skills manifest has more than ${MAX_TAR_ENTRIES} files`);
  }

  const files: SkillManifestFile[] = [];
  const seen = new Set<string>();
  for (const entry of parsed.files) {
    if (!entry || typeof entry !== "object" || Array.isArray(entry)) {
      throw invalid("skills manifest file entries must be objects");
    }
    const record = entry as Record<string, unknown>;
    if (typeof record.path !== "string") {
      throw invalid("skills manifest file path must be a string");
    }
    assertSafeTarPath(record.path);
    if (seen.has(record.path)) {
      throw invalid(`skills manifest contains a duplicate path: ${record.path}`);
    }
    seen.add(record.path);
    files.push({
      path: record.path,
      sha256: assertSha256(record.sha256, `skills manifest sha256 for ${record.path}`),
    });
  }

  return {
    schemaVersion: 1,
    revision,
    minCliVersion: parsed.minCliVersion,
    bundle: {
      path: "bundle.tar.gz",
      sha256: bundleSha256,
      size: bundle.size as number,
    },
    files,
  };
}

export function decodeBundleGzip(bundle: Buffer): Buffer {
  if (bundle.length > MAX_BUNDLE_BYTES) {
    throw invalid(`skills bundle exceeds ${MAX_BUNDLE_BYTES} bytes`, {
      bytes: bundle.length,
      limit: MAX_BUNDLE_BYTES,
    });
  }
  try {
    return gunzipSync(bundle, { maxOutputLength: MAX_TAR_TOTAL_BYTES });
  } catch (error) {
    if (error instanceof CliError) throw error;
    throw invalid("skills bundle is not valid gzip or exceeds the uncompressed limit", {
      message: error instanceof Error ? error.message : String(error),
    });
  }
}

export function verifySkillsBundle(
  manifest: SkillBundleManifest,
  bundle: Buffer,
  options: VerifySkillsBundleOptions = {}
): VerifiedSkillsBundle {
  if (options.expectedRevision !== undefined && manifest.revision !== options.expectedRevision) {
    throw new CliError(
      "REVISION_MISMATCH",
      `Skills manifest revision ${manifest.revision} does not match requested revision ${options.expectedRevision}`,
      { expected: options.expectedRevision, actual: manifest.revision }
    );
  }
  if (bundle.length > MAX_BUNDLE_BYTES) {
    throw invalid(`skills bundle exceeds ${MAX_BUNDLE_BYTES} bytes`, {
      bytes: bundle.length,
      limit: MAX_BUNDLE_BYTES,
    });
  }
  if (bundle.length !== manifest.bundle.size) {
    throw invalid("skills bundle size does not match the manifest", {
      expected: manifest.bundle.size,
      actual: bundle.length,
    });
  }
  const actualSha256 = sha256Buffer(bundle);
  if (actualSha256 !== manifest.bundle.sha256) {
    throw invalid("skills bundle SHA-256 does not match the manifest", {
      expected: manifest.bundle.sha256,
      actual: actualSha256,
    });
  }

  const tarEntries = readTar(decodeBundleGzip(bundle));
  if (tarEntries.length !== manifest.files.length) {
    throw invalid("skills bundle entry count does not match the manifest", {
      expected: manifest.files.length,
      actual: tarEntries.length,
    });
  }

  const expected = new Map(manifest.files.map(file => [file.path, file.sha256]));
  const entries = new Map<string, TarFile>();
  const files: Array<{ path: string; sha256: string; bytes: number }> = [];
  let totalBytes = 0;

  for (const entry of tarEntries) {
    const expectedSha256 = expected.get(entry.path);
    if (expectedSha256 === undefined) {
      throw invalid(`skills bundle contains an unexpected entry: ${entry.path}`);
    }
    const actual = sha256Buffer(entry.data);
    if (actual !== expectedSha256) {
      throw invalid(`skills bundle entry SHA-256 does not match the manifest: ${entry.path}`, {
        path: entry.path,
        expected: expectedSha256,
        actual,
      });
    }
    entries.set(entry.path, entry);
    files.push({ path: entry.path, sha256: actual, bytes: entry.data.length });
    totalBytes += entry.data.length;
  }

  for (const file of manifest.files) {
    if (!entries.has(file.path)) {
      throw invalid(`skills bundle is missing a manifest entry: ${file.path}`);
    }
  }

  if (options.cliVersion !== undefined && compareSemver(options.cliVersion, manifest.minCliVersion) < 0) {
    throw new CliError(
      "CAPABILITY_UNAVAILABLE",
      `Skills bundle requires arcanedesk-cli >= ${manifest.minCliVersion}; this CLI is ${options.cliVersion}`,
      { required: manifest.minCliVersion, actual: options.cliVersion }
    );
  }

  files.sort((left, right) => (left.path < right.path ? -1 : left.path > right.path ? 1 : 0));
  return { manifest, entries, files, totalBytes };
}