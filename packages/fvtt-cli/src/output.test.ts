import { mkdtemp, readFile, readdir, rm, stat, symlink, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterEach, describe, expect, it, vi } from "vitest";
import { CliError } from "./errors.js";
import {
  canonicalJson,
  emitSuccess,
  MAX_STDOUT_BYTES,
  redactLocalPaths,
  sha256Hex,
  writeArtifact,
} from "./output.js";

const temporaryDirectories: string[] = [];

async function temporaryDirectory(): Promise<string> {
  const directory = await mkdtemp(join(tmpdir(), "fvtt-cli-output-"));
  temporaryDirectories.push(directory);
  return directory;
}

afterEach(async () => {
  vi.restoreAllMocks();
  await Promise.all(
    temporaryDirectories.splice(0).map(directory => rm(directory, { recursive: true, force: true }))
  );
});

describe("sha256Hex", () => {
  it("hashes utf8 text", () => {
    expect(sha256Hex("abc")).toBe(
      "ba7816bf8f01cfea414140de5dae2223b00361a396177a9cb410ff61f20015ad"
    );
  });
});

describe("canonicalJson", () => {
  it("sorts object keys recursively and preserves array order", () => {
    expect(canonicalJson({ b: 1, a: { d: 2, c: [3, 1] } })).toBe(
      '{"a":{"c":[3,1],"d":2},"b":1}'
    );
  });

  it("omits undefined object fields", () => {
    expect(canonicalJson({ b: 1, a: undefined })).toBe('{"b":1}');
  });

  it("sorts numeric-looking keys by code unit rather than numeric value", () => {
    expect(canonicalJson({ "2": 2, "10": 10, a: 1 })).toBe('{"10":10,"2":2,"a":1}');
  });
});

describe("redactLocalPaths", () => {
  it("replaces unix home, temp, var, opt and private paths", () => {
    expect(redactLocalPaths("cannot read /home/ubuntu/secret.json")).toBe(
      "cannot read [path]"
    );
    expect(redactLocalPaths("/Users/me/file.txt")).toBe("[path]");
    expect(redactLocalPaths("at /tmp/a/b.json")).toBe("at [path]");
    expect(redactLocalPaths("/var/log/arcane.log")).toBe("[path]");
    expect(redactLocalPaths("/opt/arcane/bin")).toBe("[path]");
    expect(redactLocalPaths("/private/var/folders/x")).toBe("[path]");
  });

  it("replaces windows drive and UNC paths", () => {
    expect(redactLocalPaths("C:\\Users\\me\\file.txt")).toBe("[path]");
    expect(redactLocalPaths("\\\\server\\share\\file.txt")).toBe("[path]");
  });

  it("keeps http(s) URLs intact", () => {
    const url = "https://arcanemap.com/user-files/compat/play.html?next=/tmp/x";
    expect(redactLocalPaths(`see ${url}`)).toBe(`see ${url}`);
    expect(redactLocalPaths("http://127.0.0.1:9222/json/list")).toBe(
      "http://127.0.0.1:9222/json/list"
    );
  });

  it("redacts a quoted path without swallowing the quote", () => {
    expect(redactLocalPaths("open '/tmp/secret.json'")).toBe("open '[path]'");
  });
});

describe("emitSuccess", () => {
  it("writes a pretty envelope with a trailing newline", () => {
    const written: string[] = [];
    vi.spyOn(process.stdout, "write").mockImplementation(((chunk: unknown) => {
      written.push(String(chunk));
      return true;
    }) as typeof process.stdout.write);

    emitSuccess({ data: { value: 1 }, meta: { profile: "mtcompat", page: "play" } });

    expect(written).toHaveLength(1);
    expect(written[0]).toBe(
      `${JSON.stringify({
        ok: true,
        data: { value: 1 },
        meta: { profile: "mtcompat", page: "play" },
      }, null, 2)}\n`
    );
  });

  it("throws OUTPUT_TOO_LARGE before writing any byte", () => {
    const written: string[] = [];
    vi.spyOn(process.stdout, "write").mockImplementation(((chunk: unknown) => {
      written.push(String(chunk));
      return true;
    }) as typeof process.stdout.write);

    expect(() => emitSuccess({ data: { text: "x".repeat(MAX_STDOUT_BYTES) } }))
      .toThrowError(CliError);
    expect(written).toHaveLength(0);
  });
});

describe("writeArtifact", () => {
  it("writes exact content with owner-only mode and returns the passed path", async () => {
    const directory = await temporaryDirectory();
    const filePath = join(directory, "artifact.json");
    const value = { b: 2, a: [1, "x"] };

    const artifact = await writeArtifact(filePath, value);

    const content = `${JSON.stringify(value, null, 2)}\n`;
    expect(artifact).toEqual({
      path: filePath,
      bytes: Buffer.byteLength(content, "utf8"),
      sha256: sha256Hex(content),
    });
    expect(await readFile(filePath, "utf8")).toBe(content);
    // Windows has no POSIX permission bits: Node reports 0666 for a file opened with 0600.
    const expectedMode = process.platform === "win32" ? 0o666 : 0o600;
    expect((await stat(filePath)).mode & 0o777).toBe(expectedMode);
    expect(await readdir(directory)).toEqual(["artifact.json"]);
  });

  it("does not resolve symlinked parent directories", async () => {
    const directory = await temporaryDirectory();
    const linkPath = join(directory, "link");
    await symlink(directory, linkPath, process.platform === "win32" ? "junction" : "dir");
    const passedPath = join(linkPath, "artifact.json");

    const artifact = await writeArtifact(passedPath, { ok: true });

    expect(artifact.path).toBe(passedPath);
    expect(await readdir(directory)).toContain("artifact.json");
  });

  it("refuses to overwrite an existing file", async () => {
    const directory = await temporaryDirectory();
    const filePath = join(directory, "artifact.json");
    await writeFile(filePath, "original", "utf8");

    await expect(writeArtifact(filePath, { ok: true })).rejects.toMatchObject({
      code: "OUTPUT_FILE_EXISTS",
    });
    expect(await readFile(filePath, "utf8")).toBe("original");
    expect(await readdir(directory)).toEqual(["artifact.json"]);
  });

  it("refuses when the parent directory is missing", async () => {
    const directory = await temporaryDirectory();
    const filePath = join(directory, "missing", "artifact.json");

    await expect(writeArtifact(filePath, { ok: true })).rejects.toMatchObject({
      code: "INPUT_INVALID",
    });
    expect(await readdir(directory)).toEqual([]);
  });
});