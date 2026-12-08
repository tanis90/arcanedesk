import { mkdtemp, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterEach, describe, expect, it } from "vitest";
import { CliError } from "../errors.js";
import { readReadStateFile, requireRequestId } from "./state.js";

const directories: string[] = [];

async function stateFile(value: unknown): Promise<string> {
  const directory = await mkdtemp(join(tmpdir(), "arcane-read-state-"));
  directories.push(directory);
  const path = join(directory, "state.json");
  await writeFile(
    path,
    typeof value === "string" ? value : JSON.stringify(value),
    "utf8"
  );
  return path;
}

afterEach(async () => {
  for (const directory of directories.splice(0)) {
    await rm(directory, { recursive: true, force: true });
  }
});

async function expectCode(promise: Promise<unknown>, code: string): Promise<void> {
  try {
    await promise;
    throw new Error(`expected ${code}`);
  } catch (error) {
    expect(error).toBeInstanceOf(CliError);
    expect((error as CliError).code).toBe(code);
  }
}

describe("request ids", () => {
  it("accepts the documented pattern and rejects others", () => {
    expect(requireRequestId("abc12345-ab")).toBe("abc12345-ab");
    expect(requireRequestId("A".repeat(128))).toBe("A".repeat(128));
    for (const invalid of ["short", "has space 123", "x".repeat(129), undefined]) {
      try {
        requireRequestId(invalid);
        throw new Error("expected INPUT_INVALID");
      } catch (error) {
        expect((error as CliError).code).toBe("INPUT_INVALID");
      }
    }
  });
});

describe("readState validation", () => {
  const valid = {
    actorUuid: "Actor.actor-1",
    world: { origin: "http://127.0.0.1:1234", id: "fake-world" },
    fields: { name: "Fake Actor" },
    include: ["items"],
    items: [],
  };

  it("loads a matching readState unchanged", async () => {
    const path = await stateFile(valid);
    expect(await readReadStateFile(path, { actorUuid: "Actor.actor-1" })).toEqual(valid);
  });

  it("rejects a non-object document", async () => {
    const path = await stateFile("[]");
    await expectCode(readReadStateFile(path), "READ_REF_INVALID");
  });

  it("rejects invalid JSON", async () => {
    const path = await stateFile("{not json");
    await expectCode(readReadStateFile(path), "READ_REF_INVALID");
  });

  it("rejects a missing world", async () => {
    const path = await stateFile({ actorUuid: "Actor.actor-1", fields: {} });
    await expectCode(readReadStateFile(path), "READ_REF_INVALID");
  });

  it("rejects a mismatched Actor identity", async () => {
    const path = await stateFile(valid);
    await expectCode(
      readReadStateFile(path, { actorUuid: "Actor.other" }),
      "READ_REF_INVALID"
    );
  });

  it("rejects a mismatched Scene identity", async () => {
    const path = await stateFile({
      sceneUuid: "Scene.one",
      world: { origin: "http://127.0.0.1:1234", id: "fake-world" },
      fields: {},
    });
    await expectCode(
      readReadStateFile(path, { sceneUuid: "Scene.two" }),
      "READ_REF_INVALID"
    );
  });

  it("requires a readState path", async () => {
    await expectCode(readReadStateFile(undefined), "INPUT_INVALID");
  });
});