import { mkdir, mkdtemp, rm, symlink, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterEach, describe, expect, it } from "vitest";
import { CliError } from "../errors.js";
import { createTestZip } from "../testing/fixtures/zip.js";
import { isPathInsideOrEqual, prepareLobbySourceFile } from "./file-fence.js";

const directories: string[] = [];

async function tempDirectory(): Promise<string> {
  const directory = await mkdtemp(join(tmpdir(), "arcane-lobby-fence-"));
  directories.push(directory);
  return directory;
}

afterEach(async () => {
  for (const directory of directories.splice(0)) {
    await rm(directory, { recursive: true, force: true });
  }
});

async function errorCode(promise: Promise<unknown>): Promise<string> {
  try {
    await promise;
    throw new Error("expected the promise to reject");
  } catch (error) {
    expect(error).toBeInstanceOf(CliError);
    return (error as CliError).code;
  }
}

describe("prepareLobbySourceFile", () => {
  it("hashes a regular .zip inside the cwd without exposing the real path in JSON", async () => {
    const directory = await tempDirectory();
    const zip = await createTestZip(directory, "world.zip", 128);
    const prepared = await prepareLobbySourceFile("./world.zip", { cwd: directory });
    expect(prepared).toMatchObject({
      filename: "world.zip",
      size: 128,
      sha256: zip.sha256,
    });
    expect(prepared.realPath).toBe(zip.path);
    expect(Object.keys(prepared)).not.toContain("realPath");
  });

  it("rejects files outside the fence but accepts an explicit allow root", async () => {
    const directory = await tempDirectory();
    const outside = await tempDirectory();
    const zip = await createTestZip(outside, "world.zip", 16);

    expect(await errorCode(prepareLobbySourceFile(zip.path, { cwd: directory }))).toBe(
      "FILE_OUTSIDE_FENCE"
    );

    const prepared = await prepareLobbySourceFile(zip.path, {
      cwd: directory,
      allowRoots: [outside],
    });
    expect(prepared.filename).toBe("world.zip");
  });

  it("rejects a symlink that escapes the fence", async () => {
    const directory = await tempDirectory();
    const outside = await tempDirectory();
    const zip = await createTestZip(outside, "world.zip", 16);
    let link = join(directory, "link.zip");
    try {
      await symlink(zip.path, link);
    } catch (error) {
      if (process.platform !== "win32" || (error as NodeJS.ErrnoException)?.code !== "EPERM") {
        throw error;
      }
      const junctionDir = join(directory, "outside-link");
      await symlink(outside, junctionDir, "junction");
      link = join(junctionDir, "world.zip");
    }
    expect(await errorCode(prepareLobbySourceFile(link, { cwd: directory }))).toBe(
      "FILE_OUTSIDE_FENCE"
    );
  });

  it("rejects non-zip, empty, and directory sources", async () => {
    const directory = await tempDirectory();
    await writeFile(join(directory, "notes.txt"), "hello");
    expect(await errorCode(prepareLobbySourceFile("notes.txt", { cwd: directory }))).toBe(
      "INPUT_INVALID"
    );

    await writeFile(join(directory, "empty.zip"), "");
    expect(await errorCode(prepareLobbySourceFile("empty.zip", { cwd: directory }))).toBe(
      "FILE_EMPTY"
    );

    await mkdir(join(directory, "folder.zip"));
    expect(await errorCode(prepareLobbySourceFile("folder.zip", { cwd: directory }))).toBe(
      "FILE_NOT_REGULAR"
    );
  });

  it("reports FILE_NOT_FOUND for a missing source", async () => {
    const directory = await tempDirectory();
    expect(await errorCode(prepareLobbySourceFile("missing.zip", { cwd: directory }))).toBe(
      "FILE_NOT_FOUND"
    );
  });

  it("reports FILE_CHANGED when the file changes while hashing", async () => {
    const directory = await tempDirectory();
    const filePath = join(directory, "changing.zip");
    await writeFile(filePath, Buffer.from("abc"));
    const streamFactory = ((file: string) =>
      (async function* () {
        yield Buffer.from("abc");
        await writeFile(file, Buffer.from("abcd"));
      })()) as unknown as typeof import("node:fs").createReadStream;

    expect(
      await errorCode(
        prepareLobbySourceFile("changing.zip", { cwd: directory, streamFactory })
      )
    ).toBe("FILE_CHANGED");
  });

  it("compares path containment deterministically", () => {
    expect(isPathInsideOrEqual("/a/b", "/a/b")).toBe(true);
    expect(isPathInsideOrEqual("/a/b", "/a/b/c")).toBe(true);
    expect(isPathInsideOrEqual("/a/b", "/a/bc")).toBe(false);
    expect(isPathInsideOrEqual("/a/b", "/a")).toBe(false);
  });
});