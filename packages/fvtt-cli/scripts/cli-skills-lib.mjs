// Shared pure helpers for the CLI skills baseline/publish scripts.
// Runtime code (src/mt-skills) never imports this file; the tar format here is
// the same minimal USTAR subset used by the runtime reader.

import crypto from "node:crypto";
import fsp from "node:fs/promises";
import path from "node:path";
import zlib from "node:zlib";

export const IMMUTABLE_CACHE = "public, max-age=31536000, immutable";
export const LATEST_CACHE = "no-cache";
export const JSON_CONTENT_TYPE = "application/json; charset=utf-8";
export const GZIP_CONTENT_TYPE = "application/gzip";
export const MAX_TAR_ENTRIES = 2000;
export const MAX_TAR_TOTAL_BYTES = 64 * 1024 * 1024;

const BLOCK_SIZE = 512;

export function sha256Hex(buffer) {
  return crypto.createHash("sha256").update(buffer).digest("hex");
}

function invalid(message) {
  throw new Error(`skills bundle is invalid: ${message}`);
}

function assertSafePath(relativePath) {
  if (!relativePath || relativePath.includes("\0")) invalid("empty or NUL path");
  if (relativePath.startsWith("/") || relativePath.startsWith("\\")) invalid(`absolute path ${relativePath}`);
  if (relativePath.includes("\\")) invalid(`backslash path ${relativePath}`);
  if (/^[A-Za-z]:/.test(relativePath)) invalid(`drive path ${relativePath}`);
  const segments = relativePath.split("/");
  if (segments.some((segment) => segment === "" || segment === "." || segment === "..")) {
    invalid(`unsafe path ${relativePath}`);
  }
}

/** Recursively collect regular files under skillsDir as sorted POSIX relative paths. */
export async function collectSkillFiles(skillsDir) {
  const files = [];
  const walk = async (directory, prefix) => {
    for (const entry of await fsp.readdir(directory, { withFileTypes: true })) {
      const relative = prefix ? `${prefix}/${entry.name}` : entry.name;
      const absolute = path.join(directory, entry.name);
      if (entry.isSymbolicLink()) throw new Error(`skills directory contains a symbolic link: ${absolute}`);
      if (entry.isDirectory()) await walk(absolute, relative);
      else if (entry.isFile()) files.push(relative);
      else throw new Error(`skills directory contains a non-regular entry: ${absolute}`);
    }
  };
  await walk(skillsDir, "");
  files.sort();
  if (files.length === 0) throw new Error(`skills directory is empty: ${skillsDir}`);
  if (!files.includes("bundle.json")) throw new Error("skills directory is missing bundle.json");
  const skillFiles = files.filter((name) => name.endsWith("/SKILL.md"));
  if (skillFiles.length === 0) throw new Error("skills directory has no SKILL.md files");
  if (files.length > MAX_TAR_ENTRIES) invalid(`too many files (${files.length})`);
  return files;
}

function writeString(buffer, offset, length, value) {
  const encoded = Buffer.from(value, "utf8");
  if (encoded.length > length) invalid(`header field too long: ${value}`);
  encoded.copy(buffer, offset);
}

function writeOctal(buffer, offset, length, value) {
  const text = value.toString(8);
  if (text.length > length - 1) invalid(`header value out of range: ${value}`);
  buffer.write(text.padStart(length - 1, "0"), offset, length - 1, "ascii");
  buffer[offset + length - 1] = 0;
}

function splitPath(relativePath) {
  if (Buffer.byteLength(relativePath, "utf8") <= 100) return { name: relativePath, prefix: "" };
  for (let index = relativePath.length - 1; index > 0; index -= 1) {
    if (relativePath[index] !== "/") continue;
    const prefix = relativePath.slice(0, index);
    const name = relativePath.slice(index + 1);
    if (name && Buffer.byteLength(prefix, "utf8") <= 155 && Buffer.byteLength(name, "utf8") <= 100) {
      return { name, prefix };
    }
  }
  invalid(`path too long: ${relativePath}`);
}

function buildHeader(relativePath, size) {
  const { name, prefix } = splitPath(relativePath);
  const header = Buffer.alloc(BLOCK_SIZE);
  writeString(header, 0, 100, name);
  writeOctal(header, 100, 8, 0o644);
  writeOctal(header, 108, 8, 0);
  writeOctal(header, 116, 8, 0);
  writeOctal(header, 124, 12, size);
  writeOctal(header, 136, 12, 0);
  header.fill(0x20, 148, 156);
  header[156] = "0".charCodeAt(0);
  writeString(header, 257, 6, "ustar");
  header[262] = 0;
  writeString(header, 263, 2, "00");
  writeString(header, 345, 155, prefix);

  let checksum = 0;
  for (const byte of header) checksum += byte;
  header.write(checksum.toString(8).padStart(6, "0"), 148, 6, "ascii");
  header[154] = 0;
  header[155] = 0x20;
  return header;
}

/** Minimal USTAR writer: regular files only, mode 0644, mtime 0. */
export function createTar(files) {
  if (files.length > MAX_TAR_ENTRIES) invalid(`too many entries (${files.length})`);
  const sorted = [...files].sort((left, right) => (left.path < right.path ? -1 : left.path > right.path ? 1 : 0));
  const seen = new Set();
  let total = 0;
  for (const file of sorted) {
    assertSafePath(file.path);
    if (seen.has(file.path)) invalid(`duplicate path ${file.path}`);
    seen.add(file.path);
    total += file.data.length;
  }
  if (total > MAX_TAR_TOTAL_BYTES) invalid(`payload too large (${total} bytes)`);

  const blocks = [];
  for (const file of sorted) {
    blocks.push(buildHeader(file.path, file.data.length));
    blocks.push(file.data);
    const remainder = file.data.length % BLOCK_SIZE;
    if (remainder !== 0) blocks.push(Buffer.alloc(BLOCK_SIZE - remainder));
  }
  blocks.push(Buffer.alloc(BLOCK_SIZE * 2));
  return Buffer.concat(blocks);
}

export function gzipTar(tar) {
  return zlib.gzipSync(tar, { level: 9 });
}

const THREE_PART_VERSION = /^(\d+)\.(\d+)\.(\d+)$/;

function parseThreePartVersion(value, label) {
  const match = typeof value === "string" ? THREE_PART_VERSION.exec(value) : null;
  if (!match) throw new Error(`${label} must be a three-part version; got ${JSON.stringify(value)}`);
  return match.slice(1).map(Number);
}

function compareThreePartVersions(left, right) {
  for (let index = 0; index < 3; index += 1) {
    if (left[index] !== right[index]) return left[index] < right[index] ? -1 : 1;
  }
  return 0;
}

export async function loadSkillsConfig(skillsDir, expectedCliVersion) {
  const meta = JSON.parse(await fsp.readFile(path.join(skillsDir, "bundle.json"), "utf8"));
  if (meta?.schemaVersion !== 1) throw new Error("skills/bundle.json schemaVersion must be 1");
  if (!Number.isSafeInteger(meta?.revision) || meta.revision < 1) {
    throw new Error("skills/bundle.json revision must be a positive integer");
  }
  const minParts = parseThreePartVersion(meta?.minCliVersion, "skills/bundle.json minCliVersion");
  if (expectedCliVersion !== undefined) {
    const cliParts = parseThreePartVersion(expectedCliVersion, "expected CLI version");
    if (compareThreePartVersions(minParts, cliParts) > 0) {
      throw new Error(
        `skills/bundle.json minCliVersion ${meta.minCliVersion} is newer than the current CLI ${expectedCliVersion}`,
      );
    }
  }
  return { revision: meta.revision, minCliVersion: meta.minCliVersion };
}

/** Build the immutable bundle + manifest from the whole skills tree. */
export async function buildSkillsPackage({ skillsDir, revision, minCliVersion }) {
  const paths = await collectSkillFiles(skillsDir);
  const files = [];
  for (const relative of paths) {
    files.push({ path: relative, data: await fsp.readFile(path.join(skillsDir, ...relative.split("/"))) });
  }
  const tar = createTar(files);
  const bundle = gzipTar(tar);
  const manifest = {
    schemaVersion: 1,
    revision,
    minCliVersion,
    bundle: {
      path: "bundle.tar.gz",
      sha256: sha256Hex(bundle),
      size: bundle.length,
    },
    files: files
      .map((file) => ({ path: file.path, sha256: sha256Hex(file.data) }))
      .sort((left, right) => (left.path < right.path ? -1 : left.path > right.path ? 1 : 0)),
  };
  const manifestBytes = Buffer.from(`${JSON.stringify(manifest, null, 2)}\n`, "utf8");
  return { files, bundle, manifest, manifestBytes };
}

export function latestPointerBytes(revision) {
  return Buffer.from(`${JSON.stringify({ schemaVersion: 1, revision }, null, 2)}\n`, "utf8");
}

export function parseRemoteRevision(text) {
  let parsed;
  try {
    parsed = JSON.parse(text);
  } catch {
    throw new Error("remote skills latest.json is not valid JSON");
  }
  if (parsed?.schemaVersion !== 1 || !Number.isSafeInteger(parsed?.revision) || parsed.revision < 1) {
    throw new Error("remote skills latest.json is malformed");
  }
  return parsed.revision;
}

/** Monotonic publish check. remote === null means unknown (dry-run network failure). */
export function assertRevisionFresh(localRevision, remoteRevision) {
  if (remoteRevision != null && localRevision <= remoteRevision) {
    throw new Error(
      `skills revision ${localRevision} is not newer than the published r${remoteRevision}; bump skills/bundle.json`,
    );
  }
}

/** Pure upload plan: immutable objects first, mutable latest pointer last. */
export function buildPublishPlan({ skillsRoot, revision, manifestBytes, bundleBytes }) {
  if (!Number.isSafeInteger(revision) || revision < 1) throw new Error("revision must be a positive integer");
  const latestBytes = latestPointerBytes(revision);
  return {
    revision,
    root: skillsRoot,
    immutable: [
      {
        key: `${skillsRoot}/${revision}/bundle.tar.gz`,
        bytes: bundleBytes.length,
        sha256: sha256Hex(bundleBytes),
        cache: IMMUTABLE_CACHE,
        contentType: GZIP_CONTENT_TYPE,
        immutable: true,
      },
      {
        key: `${skillsRoot}/${revision}/manifest.json`,
        bytes: manifestBytes.length,
        sha256: sha256Hex(manifestBytes),
        cache: IMMUTABLE_CACHE,
        contentType: JSON_CONTENT_TYPE,
        immutable: true,
      },
    ],
    latest: {
      key: `${skillsRoot}/latest.json`,
      bytes: latestBytes.length,
      body: latestBytes.toString("utf8"),
      cache: LATEST_CACHE,
      contentType: JSON_CONTENT_TYPE,
    },
  };
}