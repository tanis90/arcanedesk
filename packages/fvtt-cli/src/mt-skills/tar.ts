import { CliError } from "../errors.js";

export const MAX_TAR_ENTRIES = 2000;
export const MAX_TAR_TOTAL_BYTES = 64 * 1024 * 1024;

export interface TarFile {
  path: string;
  data: Buffer;
}

const BLOCK_SIZE = 512;
const ZERO_BLOCK = Buffer.alloc(BLOCK_SIZE);
const NAME_OFFSET = 0;
const NAME_LENGTH = 100;
const MODE_OFFSET = 100;
const MODE_LENGTH = 8;
const UID_OFFSET = 108;
const UID_LENGTH = 8;
const GID_OFFSET = 116;
const GID_LENGTH = 8;
const SIZE_OFFSET = 124;
const SIZE_LENGTH = 12;
const MTIME_OFFSET = 136;
const MTIME_LENGTH = 12;
const CHECKSUM_OFFSET = 148;
const CHECKSUM_LENGTH = 8;
const TYPEFLAG_OFFSET = 156;
const LINKNAME_OFFSET = 157;
const LINKNAME_LENGTH = 100;
const MAGIC_OFFSET = 257;
const MAGIC_LENGTH = 6;
const VERSION_OFFSET = 263;
const VERSION_LENGTH = 2;
const PREFIX_OFFSET = 345;
const PREFIX_LENGTH = 155;

function invalid(message: string, details?: unknown): CliError {
  return new CliError("SKILL_BUNDLE_INVALID", message, details);
}

export function assertSafeTarPath(path: string): void {
  if (path.length === 0) throw invalid("tar entry has an empty path");
  if (path.includes("\0")) throw invalid("tar entry path contains a NUL byte", { path });
  if (path.startsWith("/") || path.startsWith("\\")) {
    throw invalid("tar entry path must be relative", { path });
  }
  if (path.includes("\\")) throw invalid("tar entry path must use forward slashes", { path });
  if (/^[A-Za-z]:/.test(path)) throw invalid("tar entry path must not be a drive path", { path });
  const segments = path.split("/");
  if (segments.some(segment => segment === "" || segment === "." || segment === "..")) {
    throw invalid("tar entry path must not be empty, '.', or '..'", { path });
  }
}

function writeString(buffer: Buffer, offset: number, length: number, value: string): void {
  const encoded = Buffer.from(value, "utf8");
  if (encoded.length > length) {
    throw invalid(`tar header field is too long: ${value}`);
  }
  encoded.copy(buffer, offset);
}

function writeOctal(buffer: Buffer, offset: number, length: number, value: number): void {
  const text = value.toString(8);
  if (text.length > length - 1) {
    throw invalid(`tar header value is out of range: ${value}`);
  }
  buffer.write(text.padStart(length - 1, "0"), offset, length - 1, "ascii");
  buffer[offset + length - 1] = 0;
}

function readOctal(block: Buffer, offset: number, length: number, field: string): number {
  const text = block
    .toString("ascii", offset, offset + length)
    .replace(/\0.*$/, "")
    .trim();
  if (text.length === 0) return 0;
  if (!/^[0-7]+$/.test(text)) throw invalid(`tar header ${field} is not octal`);
  const value = Number.parseInt(text, 8);
  if (!Number.isSafeInteger(value) || value < 0) {
    throw invalid(`tar header ${field} is out of range`);
  }
  return value;
}

function readString(block: Buffer, offset: number, length: number): string {
  const slice = block.subarray(offset, offset + length);
  const end = slice.indexOf(0);
  return slice.subarray(0, end === -1 ? slice.length : end).toString("utf8");
}

function splitUstarPath(path: string): { name: string; prefix: string } {
  if (Buffer.byteLength(path, "utf8") <= NAME_LENGTH) return { name: path, prefix: "" };
  for (let index = path.length - 1; index > 0; index -= 1) {
    if (path[index] !== "/") continue;
    const prefix = path.slice(0, index);
    const name = path.slice(index + 1);
    if (
      name.length > 0 &&
      Buffer.byteLength(prefix, "utf8") <= PREFIX_LENGTH &&
      Buffer.byteLength(name, "utf8") <= NAME_LENGTH
    ) {
      return { name, prefix };
    }
  }
  throw invalid(`tar entry path is too long: ${path}`);
}

function buildHeader(path: string, size: number): Buffer {
  const { name, prefix } = splitUstarPath(path);
  const header = Buffer.alloc(BLOCK_SIZE);
  writeString(header, NAME_OFFSET, NAME_LENGTH, name);
  writeOctal(header, MODE_OFFSET, MODE_LENGTH, 0o644);
  writeOctal(header, UID_OFFSET, UID_LENGTH, 0);
  writeOctal(header, GID_OFFSET, GID_LENGTH, 0);
  writeOctal(header, SIZE_OFFSET, SIZE_LENGTH, size);
  writeOctal(header, MTIME_OFFSET, MTIME_LENGTH, 0);
  header.fill(0x20, CHECKSUM_OFFSET, CHECKSUM_OFFSET + CHECKSUM_LENGTH);
  header[TYPEFLAG_OFFSET] = "0".charCodeAt(0);
  writeString(header, MAGIC_OFFSET, MAGIC_LENGTH, "ustar");
  header[MAGIC_OFFSET + 5] = 0;
  writeString(header, VERSION_OFFSET, VERSION_LENGTH, "00");
  writeString(header, PREFIX_OFFSET, PREFIX_LENGTH, prefix);

  let checksum = 0;
  for (const byte of header) checksum += byte;
  const checksumText = checksum.toString(8).padStart(6, "0");
  header.write(checksumText, CHECKSUM_OFFSET, 6, "ascii");
  header[CHECKSUM_OFFSET + 6] = 0;
  header[CHECKSUM_OFFSET + 7] = 0x20;
  return header;
}

function paddingFor(size: number): number {
  const remainder = size % BLOCK_SIZE;
  return remainder === 0 ? 0 : BLOCK_SIZE - remainder;
}

export function createTar(files: TarFile[]): Buffer {
  if (files.length > MAX_TAR_ENTRIES) {
    throw invalid(`tar has too many entries: ${files.length} > ${MAX_TAR_ENTRIES}`);
  }
  const sorted = [...files].sort((left, right) => (left.path < right.path ? -1 : left.path > right.path ? 1 : 0));
  const seen = new Set<string>();
  let totalBytes = 0;
  for (const file of sorted) {
    assertSafeTarPath(file.path);
    if (seen.has(file.path)) throw invalid(`duplicate tar entry: ${file.path}`);
    seen.add(file.path);
    totalBytes += file.data.length;
  }
  if (totalBytes > MAX_TAR_TOTAL_BYTES) {
    throw invalid(`tar payload is too large: ${totalBytes} > ${MAX_TAR_TOTAL_BYTES}`);
  }

  const blocks: Buffer[] = [];
  for (const file of sorted) {
    blocks.push(buildHeader(file.path, file.data.length));
    blocks.push(file.data);
    const padding = paddingFor(file.data.length);
    if (padding > 0) blocks.push(Buffer.alloc(padding));
  }
  blocks.push(Buffer.alloc(BLOCK_SIZE * 2));
  return Buffer.concat(blocks);
}

function verifyChecksum(block: Buffer): void {
  const expected = readOctal(block, CHECKSUM_OFFSET, CHECKSUM_LENGTH, "checksum");
  let actual = 0;
  for (let index = 0; index < BLOCK_SIZE; index += 1) {
    const inChecksumField = index >= CHECKSUM_OFFSET && index < CHECKSUM_OFFSET + CHECKSUM_LENGTH;
    actual += inChecksumField ? 0x20 : block[index]!;
  }
  if (actual !== expected) {
    throw invalid("tar header checksum mismatch", { expected, actual });
  }
}

function typeflagName(typeflag: number): string {
  switch (typeflag) {
    case 0x31:
      return "hardlink";
    case 0x32:
      return "symlink";
    case 0x33:
      return "character device";
    case 0x34:
      return "block device";
    case 0x35:
      return "directory";
    case 0x36:
      return "fifo";
    default:
      return `typeflag ${JSON.stringify(String.fromCharCode(typeflag))}`;
  }
}

export function readTar(archive: Buffer): TarFile[] {
  if (archive.length % BLOCK_SIZE !== 0) {
    throw invalid("tar archive is truncated");
  }
  const entries: TarFile[] = [];
  const seen = new Set<string>();
  let totalBytes = 0;
  let offset = 0;

  while (offset < archive.length) {
    const header = archive.subarray(offset, offset + BLOCK_SIZE);
    if (header.equals(ZERO_BLOCK)) break;
    if (header.length < BLOCK_SIZE) throw invalid("tar archive is truncated");
    if (readString(header, MAGIC_OFFSET, MAGIC_LENGTH) !== "ustar") {
      throw invalid("tar header magic is not ustar");
    }
    verifyChecksum(header);

    const typeflag = header[TYPEFLAG_OFFSET]!;
    if (typeflag !== 0x30 && typeflag !== 0) {
      throw invalid(`tar entry is not a regular file: ${typeflagName(typeflag)}`);
    }
    if (readString(header, LINKNAME_OFFSET, LINKNAME_LENGTH).length > 0) {
      throw invalid("tar regular file entry must not carry a link name");
    }

    const size = readOctal(header, SIZE_OFFSET, SIZE_LENGTH, "size");
    const name = readString(header, NAME_OFFSET, NAME_LENGTH);
    const prefix = readString(header, PREFIX_OFFSET, PREFIX_LENGTH);
    const path = prefix.length > 0 ? `${prefix}/${name}` : name;
    assertSafeTarPath(path);
    if (seen.has(path)) throw invalid(`duplicate tar entry: ${path}`);

    const dataStart = offset + BLOCK_SIZE;
    const dataEnd = dataStart + size;
    const blockEnd = dataEnd + paddingFor(size);
    if (dataEnd > archive.length || blockEnd > archive.length) {
      throw invalid("tar entry payload is truncated", { path, size });
    }

    if (entries.length >= MAX_TAR_ENTRIES) {
      throw invalid(`tar has too many entries: more than ${MAX_TAR_ENTRIES}`);
    }
    totalBytes += size;
    if (totalBytes > MAX_TAR_TOTAL_BYTES) {
      throw invalid(`tar payload is too large: more than ${MAX_TAR_TOTAL_BYTES} bytes`);
    }

    seen.add(path);
    entries.push({ path, data: Buffer.from(archive.subarray(dataStart, dataEnd)) });
    offset = blockEnd;
  }

  return entries;
}