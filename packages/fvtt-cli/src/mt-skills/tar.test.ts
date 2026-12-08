import { describe, expect, it } from "vitest";
import { CliError } from "../errors.js";
import {
  createTar,
  MAX_TAR_ENTRIES,
  readTar,
  type TarFile,
} from "./tar.js";

function writeString(buffer: Buffer, offset: number, length: number, value: string): void {
  Buffer.from(value, "utf8").copy(buffer, offset, 0, length);
}

function writeOctal(buffer: Buffer, offset: number, length: number, value: number): void {
  buffer.write(value.toString(8).padStart(length - 1, "0"), offset, length - 1, "ascii");
  buffer[offset + length - 1] = 0;
}

function rawHeader(
  path: string,
  size: number,
  options: { typeflag?: string; linkname?: string } = {}
): Buffer {
  const header = Buffer.alloc(512);
  writeString(header, 0, 100, path);
  writeOctal(header, 100, 8, 0o644);
  writeOctal(header, 108, 8, 0);
  writeOctal(header, 116, 8, 0);
  writeOctal(header, 124, 12, size);
  writeOctal(header, 136, 12, 0);
  header.fill(0x20, 148, 156);
  header[156] = (options.typeflag ?? "0").charCodeAt(0);
  writeString(header, 157, 100, options.linkname ?? "");
  writeString(header, 257, 6, "ustar");
  header[262] = 0;
  writeString(header, 263, 2, "00");
  let checksum = 0;
  for (const byte of header) checksum += byte;
  header.write(checksum.toString(8).padStart(6, "0"), 148, 6, "ascii");
  header[154] = 0;
  header[155] = 0x20;
  return header;
}

function rawTar(entries: Array<{ path: string; data?: Buffer; typeflag?: string; linkname?: string }>): Buffer {
  const blocks: Buffer[] = [];
  for (const entry of entries) {
    const data = entry.data ?? Buffer.alloc(0);
    blocks.push(rawHeader(entry.path, data.length, entry));
    blocks.push(data);
    const remainder = data.length % 512;
    if (remainder !== 0) blocks.push(Buffer.alloc(512 - remainder));
  }
  blocks.push(Buffer.alloc(1024));
  return Buffer.concat(blocks);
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

describe("tar writer/reader", () => {
  it("round-trips regular files and sorts entries by path", () => {
    const files: TarFile[] = [
      { path: "b/second.txt", data: Buffer.from("two") },
      { path: "a/first.txt", data: Buffer.from("one") },
      { path: "a/empty", data: Buffer.alloc(0) },
    ];
    const archive = createTar(files);
    const read = readTar(archive);
    expect(read.map(entry => entry.path)).toEqual(["a/empty", "a/first.txt", "b/second.txt"]);
    expect(read[1]!.data.toString("utf8")).toBe("one");
    expect(read[2]!.data.toString("utf8")).toBe("two");
  });

  it("rejects path traversal and absolute paths when writing", () => {
    expect(errorCode(() => createTar([{ path: "../x", data: Buffer.from("x") }]))).toBe(
      "SKILL_BUNDLE_INVALID"
    );
    expect(errorCode(() => createTar([{ path: "/abs", data: Buffer.from("x") }]))).toBe(
      "SKILL_BUNDLE_INVALID"
    );
    expect(errorCode(() => createTar([{ path: "a\\b", data: Buffer.from("x") }]))).toBe(
      "SKILL_BUNDLE_INVALID"
    );
    expect(errorCode(() => createTar([{ path: "a/./b", data: Buffer.from("x") }]))).toBe(
      "SKILL_BUNDLE_INVALID"
    );
  });

  it("rejects traversal in a hand-built archive", () => {
    const archive = rawTar([{ path: "../x", data: Buffer.from("x") }]);
    expect(errorCode(() => readTar(archive))).toBe("SKILL_BUNDLE_INVALID");
  });

  it("rejects symlink and hardlink entries", () => {
    const symlink = rawTar([{ path: "link", typeflag: "2", linkname: "target" }]);
    expect(errorCode(() => readTar(symlink))).toBe("SKILL_BUNDLE_INVALID");
    const hardlink = rawTar([{ path: "hard", typeflag: "1", linkname: "target" }]);
    expect(errorCode(() => readTar(hardlink))).toBe("SKILL_BUNDLE_INVALID");
  });

  it("rejects duplicate paths in an archive", () => {
    const archive = rawTar([
      { path: "same", data: Buffer.from("a") },
      { path: "same", data: Buffer.from("b") },
    ]);
    expect(errorCode(() => readTar(archive))).toBe("SKILL_BUNDLE_INVALID");
  });

  it("rejects more than the entry limit when reading", () => {
    const entries = Array.from({ length: MAX_TAR_ENTRIES + 1 }, (_value, index) => ({
      path: `f${index}`,
      data: Buffer.alloc(0),
    }));
    expect(errorCode(() => readTar(rawTar(entries)))).toBe("SKILL_BUNDLE_INVALID");
  });

  it("rejects more than the entry limit when writing", () => {
    const files = Array.from({ length: MAX_TAR_ENTRIES + 1 }, (_value, index) => ({
      path: `f${index}`,
      data: Buffer.alloc(0),
    }));
    expect(errorCode(() => createTar(files))).toBe("SKILL_BUNDLE_INVALID");
  });

  it("rejects a truncated archive", () => {
    const archive = createTar([{ path: "a.txt", data: Buffer.from("hello") }]);
    expect(errorCode(() => readTar(archive.subarray(0, archive.length - 100)))).toBe(
      "SKILL_BUNDLE_INVALID"
    );
  });

  it("rejects a payload shorter than the declared size", () => {
    const archive = rawHeader("a.txt", 10);
    expect(errorCode(() => readTar(archive))).toBe("SKILL_BUNDLE_INVALID");
  });

  it("rejects an invalid header checksum", () => {
    const archive = createTar([{ path: "a.txt", data: Buffer.from("hello") }]);
    archive[0] = (archive[0]! + 1) % 256;
    expect(errorCode(() => readTar(archive))).toBe("SKILL_BUNDLE_INVALID");
  });
});