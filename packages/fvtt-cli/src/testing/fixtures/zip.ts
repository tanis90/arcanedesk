import { createHash } from "node:crypto";
import { mkdir, stat, writeFile } from "node:fs/promises";
import path from "node:path";

export interface TestZipFile {
  path: string;
  name: string;
  size: number;
  sha256: string;
  mtimeMs: number;
}

export async function createTestZip(
  directory: string,
  name: string,
  size = 1024
): Promise<TestZipFile> {
  await mkdir(directory, { recursive: true });
  const filePath = path.join(directory, name);
  const bytes = Buffer.alloc(size, 0x41);
  await writeFile(filePath, bytes);
  const info = await stat(filePath);
  return {
    path: filePath,
    name,
    size: info.size,
    sha256: createHash("sha256").update(bytes).digest("hex"),
    mtimeMs: info.mtimeMs,
  };
}