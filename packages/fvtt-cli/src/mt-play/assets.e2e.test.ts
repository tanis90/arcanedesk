import { createHash } from "node:crypto";
import { mkdir, mkdtemp, rm, truncate, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterEach, describe, expect, it } from "vitest";
import type { FakeCdpServer } from "../testing/fake-cdp-server.js";
import {
  fakePlayPage,
  type FakePlayPageOptions,
} from "../testing/fixtures/fake-play-page.js";
import { runCli, withFakeCdp } from "../testing/run-cli.js";
import type { FakePage } from "../testing/fake-page.js";

const directories: string[] = [];

afterEach(async () => {
  for (const directory of directories.splice(0)) {
    await rm(directory, { recursive: true, force: true });
  }
});

async function tempDirectory(): Promise<string> {
  const directory = await mkdtemp(join(tmpdir(), "arcane-mt-assets-"));
  directories.push(directory);
  return directory;
}

function sha256(bytes: Buffer): string {
  return createHash("sha256").update(bytes).digest("hex");
}

function pngBytes(): Buffer {
  const signature = Buffer.from([137, 80, 78, 71, 13, 10, 26, 10]);
  const ihdr = Buffer.alloc(13);
  ihdr.writeUInt32BE(1, 0);
  ihdr.writeUInt32BE(1, 4);
  ihdr[8] = 8;
  ihdr[9] = 6;
  return Buffer.concat([
    signature,
    Buffer.from([0, 0, 0, 13]),
    Buffer.from("IHDR"),
    ihdr,
    Buffer.from([0, 0, 0, 0]),
    Buffer.from("IEND"),
  ]);
}

function jpegBytes(): Buffer {
  return Buffer.from([255, 216, 255, 224, 0, 16, 74, 70, 73, 70, 0, 1, 255, 217]);
}

function webpBytes(): Buffer {
  const body = Buffer.alloc(12);
  body.write("VP8 ", 0);
  const file = Buffer.concat([
    Buffer.from("RIFF"),
    Buffer.from([0, 0, 0, 0]),
    Buffer.from("WEBP"),
    body,
  ]);
  file.writeUInt32LE(file.length - 8, 4);
  return file;
}

function decodeMap(bytes: Buffer, width = 8, height = 8): Map<string, { width: number; height: number }> {
  return new Map([[sha256(bytes), { width, height }]]);
}

interface PlayTarget {
  url: string;
  page: FakePage;
}

function addPlay(
  server: FakeCdpServer,
  options: FakePlayPageOptions = {},
  id = "play"
): PlayTarget {
  const url = `${server.origin}/user-files/compat/play.html?campaign=c1`;
  const page = fakePlayPage({ url, ...options });
  server.addTarget({ id, url, title: "Arcane Play", page });
  return { url, page };
}

async function run(
  server: FakeCdpServer,
  args: string[],
  cwd: string
) {
  return runCli(args, { port: server.port, cwd });
}

function armDropAfterHandshake(page: FakePage): void {
  const original = page.globals.__MT_AGENT_RUNTIME__;
  let armed = false;
  page.globals.__MT_AGENT_RUNTIME__ = async (
    action: string,
    args: unknown,
    options: unknown
  ) => {
    if (!armed && action === "worldInfo") {
      armed = true;
      page.globals.__TEST_HANDSHAKE_PAUSED__ = true;
      while (!page.globals.__TEST_RELEASE__) {
        await new Promise(resolve => setTimeout(resolve, 5));
      }
    }
    return original(action, args, options);
  };
}

async function releaseDrop(
  page: FakePage,
  server: FakeCdpServer,
  targetId: string
): Promise<void> {
  const deadline = Date.now() + 5000;
  while (Date.now() < deadline && page.globals.__TEST_HANDSHAKE_PAUSED__ !== true) {
    await new Promise(resolve => setTimeout(resolve, 10));
  }
  server.dropAfterNextDispatch(targetId);
  page.globals.__TEST_RELEASE__ = true;
}

function recordSceneImport(
  page: FakePage,
  respond: (args: Record<string, any>) => Record<string, any>
): void {
  const original = page.globals.__MT_AGENT_RUNTIME__;
  page.globals.__MT_AGENT_RUNTIME__ = async (
    action: string,
    args: Record<string, any>,
    options: unknown
  ) => {
    if (action === "sceneImport") {
      page.globals.__LAST_SCENE_IMPORT__ = args;
      return respond(args);
    }
    return original(action, args, options);
  };
}

function completedSceneImport(args: Record<string, any>): Record<string, any> {
  return {
    status: "completed",
    sceneUuid: args.operation === "create" ? "Scene.imported-1" : args.sceneUuid,
    format: args.sourceFormat,
    dataPath: args.background?.dataPath ?? null,
    steps: [{ step: "import-scene-json", state: "completed" }],
    verification: [{ name: args.name ?? "Imported Scene" }],
    warnings: [],
  };
}

async function writeReadState(
  directory: string,
  name: string,
  state: Record<string, unknown>
): Promise<string> {
  const file = join(directory, name);
  await writeFile(file, JSON.stringify(state), "utf8");
  return file;
}

describe("image-apply uploads and targets", () => {
  it("uploads a local PNG and never prints the bytes", async () => {
    await withFakeCdp([], async server => {
      const directory = await tempDirectory();
      const bytes = pngBytes();
      const hash = sha256(bytes);
      await writeFile(join(directory, "icon.png"), bytes);
      const play = addPlay(server, {
        imageUpload: true,
        imageDecode: decodeMap(bytes),
      });

      const result = await run(
        server,
        [
          "image-apply",
          "--json",
          JSON.stringify({ sourcePath: "icon.png" }),
          "--request-id",
          "img12345-ab",
          "--yes",
        ],
        directory
      );

      expect(result.code).toBe(0);
      expect(result.json.data).toMatchObject({
        status: "completed",
        target: null,
        dataPath: `https://files.example/${hash}.png`,
        image: {
          filename: "icon.png",
          size: bytes.length,
          sha256: hash,
          mimeType: "image/png",
          extension: "png",
          width: 8,
          height: 8,
        },
      });
      expect(play.page.globals.__IMAGE_UPLOADS__).toHaveLength(1);
      expect(play.page.globals.__IMAGE_UPLOADS__[0]).toMatchObject({
        dirPath: "arcanedesk/assets",
        name: `${hash}.png`,
        type: "image/png",
        size: bytes.length,
      });
      expect(result.stdout).not.toContain("data:image");
      expect(result.stdout).not.toContain(bytes.toString("base64"));
    });
  });

  it("applies an upload to an Actor with and without placed token sync", async () => {
    await withFakeCdp([], async server => {
      const directory = await tempDirectory();
      const bytes = pngBytes();
      const hash = sha256(bytes);
      await writeFile(join(directory, "icon.png"), bytes);
      const play = addPlay(server, {
        imageUpload: true,
        imageDecode: decodeMap(bytes),
      });
      const url = `https://files.example/${hash}.png`;

      const plain = await run(
        server,
        [
          "image-apply",
          "--json",
          JSON.stringify({
            sourcePath: "icon.png",
            targetUuid: "Actor.actor-1",
            syncPlacedTokens: false,
          }),
          "--request-id",
          "imgactor-01",
          "--yes",
        ],
        directory
      );
      expect(plain.code).toBe(0);
      expect(plain.json.data.status).toBe("completed");
      expect(plain.json.data.target).toEqual({ uuid: "Actor.actor-1", kind: "Actor" });
      expect(plain.json.data.image.width).toBe(8);
      expect(play.page.globals.game.actors[0].img).toBe(url);

      const synced = await run(
        server,
        [
          "image-apply",
          "--json",
          JSON.stringify({
            sourcePath: "icon.png",
            targetUuid: "Actor.actor-1",
            syncPlacedTokens: true,
          }),
          "--request-id",
          "imgactor-02",
          "--yes",
        ],
        directory
      );
      expect(synced.code).toBe(0);
      expect(synced.json.data.status).toBe("completed");
      expect(play.page.globals.game.scenes[0].tokens[0].texture.src).toBe(url);
      expect(
        synced.json.data.steps.some(
          (step: Record<string, unknown>) =>
            step.step === "upload-image" && step.state === "completed"
        )
      ).toBe(true);
    });
  });

  it("validates Item and JournalEntryPage targets through the real runtime", async () => {
    await withFakeCdp([], async server => {
      const directory = await tempDirectory();
      const play = addPlay(server);

      const item = await run(
        server,
        [
          "image-apply",
          "--json",
          JSON.stringify({
            dataPath: "arcanedesk/assets/item.png",
            targetUuid: "Item.item-1",
          }),
          "--request-id",
          "imgitem-001",
          "--yes",
        ],
        directory
      );
      expect(item.code).toBe(0);
      expect(item.json.data.status).toBe("completed");
      expect(item.json.data.target).toEqual({ uuid: "Item.item-1", kind: "Item" });
      expect(play.page.globals.game.actors[0].items[0].img).toBe(
        "arcanedesk/assets/item.png"
      );

      const page = await run(
        server,
        [
          "image-apply",
          "--json",
          JSON.stringify({
            dataPath: "arcanedesk/assets/page.png",
            targetUuid: "JournalEntry.journal-1.JournalEntryPage.page-image-1",
          }),
          "--request-id",
          "imgpage-001",
          "--yes",
        ],
        directory
      );
      expect(page.code).toBe(0);
      expect(page.json.data.status).toBe("completed");
      expect(page.json.data.target.kind).toBe("JournalEntryPage");
      expect(play.page.globals.game.journal[0].pages[0].src).toBe(
        "arcanedesk/assets/page.png"
      );

      const textPage = await run(
        server,
        [
          "image-apply",
          "--json",
          JSON.stringify({
            dataPath: "arcanedesk/assets/page.png",
            targetUuid: "JournalEntry.journal-1.JournalEntryPage.page-text-1",
          }),
          "--request-id",
          "imgpage-002",
          "--yes",
        ],
        directory
      );
      expect(textPage.json.error.code).toBe("IMAGE_TARGET_UNSUPPORTED");
    });
  });

  it("rejects non-image bytes before any upload", async () => {
    await withFakeCdp([], async server => {
      const directory = await tempDirectory();
      await writeFile(join(directory, "notes.png"), "not an image");
      const play = addPlay(server, { imageUpload: true });

      const result = await run(
        server,
        [
          "image-apply",
          "--json",
          JSON.stringify({ sourcePath: "notes.png" }),
          "--request-id",
          "imgtext-001",
          "--yes",
        ],
        directory
      );
      expect(result.json.error.code).toBe("INPUT_INVALID");
      expect(result.json.error.details).toMatchObject({
        reason: "IMAGE_FORMAT_INVALID",
      });
      expect(play.page.globals.__IMAGE_UPLOADS__).toHaveLength(0);
    });
  });

  it("reports IMAGE_DECODE_FAILED for a truncated image with zero uploads", async () => {
    await withFakeCdp([], async server => {
      const directory = await tempDirectory();
      const bytes = pngBytes();
      await writeFile(join(directory, "truncated.png"), bytes);
      const play = addPlay(server, { imageUpload: true });
      play.page.globals.__IMAGE_DECODE_MAP__ = new Map();

      const result = await run(
        server,
        [
          "image-apply",
          "--json",
          JSON.stringify({ sourcePath: "truncated.png" }),
          "--request-id",
          "imgtrunc-01",
          "--yes",
        ],
        directory
      );
      expect(result.json.error.code).toBe("IMAGE_DECODE_FAILED");
      expect(play.page.globals.__IMAGE_UPLOADS__).toHaveLength(0);
    });
  });
});

describe("image-apply file fence and channel order", () => {
  it("reports FILE_* for empty, missing, directory and outside sources", async () => {
    await withFakeCdp([], async server => {
      const directory = await tempDirectory();
      const outside = await tempDirectory();
      const outsideBytes = pngBytes();
      const play = addPlay(server, {
        imageUpload: true,
        imageDecode: decodeMap(outsideBytes),
      });
      await writeFile(join(directory, "empty.png"), "");
      await mkdir(join(directory, "folder.png"));
      await writeFile(join(outside, "outside.png"), outsideBytes);

      const base = (sourcePath: string): string[] => [
        "image-apply",
        "--json",
        JSON.stringify({ sourcePath }),
        "--request-id",
        "imgfile-001",
        "--yes",
      ];

      expect((await run(server, base("empty.png"), directory)).json.error.code).toBe(
        "FILE_EMPTY"
      );
      expect((await run(server, base("missing.png"), directory)).json.error.code).toBe(
        "FILE_NOT_FOUND"
      );
      expect((await run(server, base("folder.png"), directory)).json.error.code).toBe(
        "FILE_NOT_REGULAR"
      );
      const outsideResult = await run(server, base(join(outside, "outside.png")), directory);
      expect(outsideResult.json.error.code).toBe("FILE_OUTSIDE_FENCE");

      const allowed = await run(
        server,
        [
          ...base(join(outside, "outside.png")),
          "--allow-root",
          outside,
        ],
        directory
      );
      expect(allowed.code).toBe(0);
      expect(play.page.globals.__IMAGE_UPLOADS__).toHaveLength(1);
    });
  });

  it("rejects files above 32 MiB before reading", async () => {
    await withFakeCdp([], async server => {
      const directory = await tempDirectory();
      const file = join(directory, "huge.png");
      await writeFile(file, pngBytes());
      await truncate(file, 32 * 1024 * 1024 + 1);
      addPlay(server, { imageUpload: true });

      const result = await run(
        server,
        [
          "image-apply",
          "--json",
          JSON.stringify({ sourcePath: "huge.png" }),
          "--request-id",
          "imghuge-001",
          "--yes",
        ],
        directory
      );
      expect(result.json.error.code).toBe("INPUT_INVALID");
      expect(result.json.error.details).toMatchObject({
        maxBytes: 32 * 1024 * 1024,
      });
    });
  });

  it("checks the upload channel before touching the file", async () => {
    await withFakeCdp([], async server => {
      const directory = await tempDirectory();
      const play = addPlay(server);

      const result = await run(
        server,
        [
          "image-apply",
          "--json",
          JSON.stringify({ sourcePath: "does-not-exist.png" }),
          "--request-id",
          "imgchan-001",
          "--yes",
        ],
        directory
      );
      expect(result.json.error.code).toBe("CAPABILITY_UNAVAILABLE");
      expect(play.page.globals.__IMAGE_UPLOADS__).toBeUndefined();
    });
  });
});

describe("image-apply dataPath and guards", () => {
  it("dispatches Data paths and bare HTTPS URLs without uploading", async () => {
    await withFakeCdp([], async server => {
      const directory = await tempDirectory();
      const play = addPlay(server);

      for (const dataPath of [
        "arcanedesk/assets/relative.png",
        "https://cdn.example/maps/hero.webp",
      ]) {
        const result = await run(
          server,
          [
            "image-apply",
            "--json",
            JSON.stringify({ dataPath }),
            "--request-id",
            "imgdata-001",
            "--yes",
          ],
          directory
        );
        expect(result.code).toBe(0);
        expect(result.json.data).toMatchObject({
          status: "completed",
          dataPath,
          target: null,
          image: null,
        });
      }
      expect(play.page.globals.__IMAGE_UPLOADS__).toBeUndefined();
    });
  });

  it("rejects Data paths with a query or credentials", async () => {
    await withFakeCdp([], async server => {
      const directory = await tempDirectory();
      addPlay(server);
      for (const dataPath of [
        "https://cdn.example/hero.png?token=1",
        "https://user:pass@cdn.example/hero.png",
      ]) {
        const result = await run(
          server,
          [
            "image-apply",
            "--json",
            JSON.stringify({ dataPath }),
            "--request-id",
            "imgdata-002",
            "--yes",
          ],
          directory
        );
        expect(result.json.error.code).toBe("INPUT_INVALID");
      }
    });
  });

  it("requires --yes, validates --request-id and auto-generates an omitted one", async () => {
    await withFakeCdp([], async server => {
      const directory = await tempDirectory();
      const play = addPlay(server);
      const json = JSON.stringify({ dataPath: "arcanedesk/assets/a.png" });

      const noYes = await run(
        server,
        ["image-apply", "--json", json, "--request-id", "imgguard-01"],
        directory
      );
      expect(noYes.json.error.code).toBe("INPUT_INVALID");

      const invalidRequest = await run(
        server,
        ["image-apply", "--json", json, "--request-id", "short", "--yes"],
        directory
      );
      expect(invalidRequest.json.error.code).toBe("INPUT_INVALID");

      const original = play.page.globals.__MT_AGENT_RUNTIME__;
      let dispatchedRequestId: unknown;
      play.page.globals.__MT_AGENT_RUNTIME__ = async (
        action: string,
        args: Record<string, any>,
        options: unknown
      ) => {
        if (action === "imageApply") dispatchedRequestId = args.requestId;
        return original(action, args, options);
      };

      const noRequest = await run(
        server,
        ["image-apply", "--json", json, "--yes"],
        directory
      );
      expect(noRequest.code, noRequest.stdout + noRequest.stderr).toBe(0);
      expect(noRequest.json.data.status).toBe("completed");
      expect(String(dispatchedRequestId)).toMatch(/^cli-[0-9a-f-]{36}$/);
      expect(String(dispatchedRequestId)).toMatch(/^[A-Za-z0-9._-]{8,128}$/);
    });
  });

  it("forbids non-GM writes", async () => {
    await withFakeCdp([], async server => {
      const directory = await tempDirectory();
      const play = addPlay(server, { imageUpload: true });
      play.page.globals.game.user.isGM = false;

      const result = await run(
        server,
        [
          "image-apply",
          "--json",
          JSON.stringify({ dataPath: "arcanedesk/assets/a.png" }),
          "--request-id",
          "imggm-0001",
          "--yes",
        ],
        directory
      );
      expect(result.json.error.code).toBe("ACTION_FORBIDDEN");
    });
  });

  it("reports JOB_INDETERMINATE with retry false when dispatch is dropped", async () => {
    await withFakeCdp([], async server => {
      const directory = await tempDirectory();
      const play = addPlay(server);
      armDropAfterHandshake(play.page);

      const pending = run(
        server,
        [
          "image-apply",
          "--json",
          JSON.stringify({ dataPath: "arcanedesk/assets/a.png" }),
          "--request-id",
          "imgdrop-001",
          "--yes",
        ],
        directory
      );
      await releaseDrop(play.page, server, "play");
      const result = await pending;
      expect(result.json.error.code).toBe("JOB_INDETERMINATE");
      expect(result.json.error.retry).toBe(false);
    });
  });

  it("evicts cached Actor readRefs after image-apply mutates the Actor, but keeps them on pre-dispatch file errors", async () => {
    await withFakeCdp([], async server => {
      const directory = await tempDirectory();
      const play = addPlay(server, { imageUpload: true });

      const actorRead = await run(server, ["actor-read", "--actor-uuid", "Actor.actor-1"], directory);
      const sceneRead = await run(server, ["scene-read", "--scene-uuid", "Scene.scene-1"], directory);
      const actorRef = actorRead.json.data.readRef;
      const sceneRef = sceneRead.json.data.readRef;
      expect(actorRef).toMatch(/^rr-[0-9a-f]{12}$/);
      expect(sceneRef).toMatch(/^rr-[0-9a-f]{12}$/);

      // Pre-dispatch file-not-found does NOT evict actorRef.
      const missingFile = await run(
        server,
        [
          "image-apply",
          "--json",
          JSON.stringify({ sourcePath: "missing.png", targetUuid: "Actor.actor-1" }),
          "--yes",
        ],
        directory
      );
      expect(missingFile.json.error.code).toBe("FILE_NOT_FOUND");
      expect(
        play.page.globals.__ARCANE_CLI_READ_REFS__.some((entry: any) => entry.readRef === actorRef)
      ).toBe(true);

      // Completed image-apply on Actor.actor-1 evicts actorRef while preserving sceneRef.
      const applied = await run(
        server,
        [
          "image-apply",
          "--json",
          JSON.stringify({ dataPath: "arcanedesk/assets/new.png", targetUuid: "Actor.actor-1" }),
          "--yes",
        ],
        directory
      );
      expect(applied.code, applied.stdout + applied.stderr).toBe(0);
      expect(
        play.page.globals.__ARCANE_CLI_READ_REFS__.some((entry: any) => entry.readRef === actorRef)
      ).toBe(false);
      expect(
        play.page.globals.__ARCANE_CLI_READ_REFS__.some((entry: any) => entry.readRef === sceneRef)
      ).toBe(true);
    });
  });
});

describe("sourcePath adapter for prep writes", () => {
  it("routes actor-edit image sourcePath through the adapter", async () => {
    await withFakeCdp([], async server => {
      const directory = await tempDirectory();
      const bytes = pngBytes();
      const hash = sha256(bytes);
      await writeFile(join(directory, "icon.png"), bytes);
      const play = addPlay(server, {
        imageUpload: true,
        imageDecode: decodeMap(bytes),
      });
      const state = join(directory, "actor-state.json");
      await run(
        server,
        [
          "actor-read",
          "--actor-uuid",
          "Actor.actor-1",
          "--include",
          "prototypeToken",
          "--state-out",
          state,
        ],
        directory
      );

      const result = await run(
        server,
        [
          "actor-edit",
          "--actor-uuid",
          "Actor.actor-1",
          "--json",
          JSON.stringify({ changes: { image: { sourcePath: "icon.png" } } }),
          "--read-state",
          state,
          "--request-id",
          "editimg-001",
          "--yes",
        ],
        directory
      );
      expect(result.code).toBe(0);
      expect(result.json.data.status).toBe("completed");
      expect(result.json.data.image.sha256).toBe(hash);
      expect(play.page.globals.game.actors[0].img).toBe(
        `https://files.example/${hash}.png`
      );
    });
  });

  it("routes actor-create image sourcePath through the adapter", async () => {
    await withFakeCdp([], async server => {
      const directory = await tempDirectory();
      const bytes = jpegBytes();
      const hash = sha256(bytes);
      await writeFile(join(directory, "portrait.jpg"), bytes);
      const play = addPlay(server, {
        imageUpload: true,
        imageDecode: decodeMap(bytes, 4, 5),
      });
      const original = play.page.globals.__MT_AGENT_RUNTIME__;
      play.page.globals.__MT_AGENT_RUNTIME__ = async (
        action: string,
        args: Record<string, any>,
        options: unknown
      ) => {
        if (action === "actorCreate") {
          play.page.globals.__LAST_ACTOR_CREATE__ = args;
          return {
            status: "completed",
            steps: [],
            verification: [{ actorUuid: "Actor.created-1" }],
            warnings: [],
          };
        }
        return original(action, args, options);
      };

      const result = await run(
        server,
        [
          "actor-create",
          "--json",
          JSON.stringify({
            name: "Hero",
            source: { kind: "blank", actorType: "npc" },
            image: { sourcePath: "portrait.jpg" },
          }),
          "--request-id",
          "createimg-01",
          "--yes",
        ],
        directory
      );
      expect(result.code).toBe(0);
      expect(result.json.data.image.sha256).toBe(hash);
      const dispatched = play.page.globals.__LAST_ACTOR_CREATE__;
      expect(dispatched.image).toMatchObject({
        dataPath: `arcanedesk/assets/${hash}.jpg`,
        upload: {
          hash,
          mimeType: "image/jpeg",
          extension: "jpg",
        },
      });
      expect(dispatched).not.toHaveProperty("imageHash");
    });
  });

  it("routes scene-apply background sourcePath through the adapter", async () => {
    await withFakeCdp([], async server => {
      const directory = await tempDirectory();
      const bytes = webpBytes();
      const hash = sha256(bytes);
      await writeFile(join(directory, "map.webp"), bytes);
      const play = addPlay(server, {
        imageUpload: true,
        imageDecode: decodeMap(bytes, 10, 6),
      });
      const state = join(directory, "scene-state.json");
      await run(
        server,
        [
          "scene-read",
          "--scene-uuid",
          "Scene.scene-1",
          "--include",
          "tokens",
          "--state-out",
          state,
        ],
        directory
      );

      const result = await run(
        server,
        [
          "scene-apply",
          "--json",
          JSON.stringify({
            operation: "update",
            sceneUuid: "Scene.scene-1",
            scene: { background: { sourcePath: "map.webp" } },
          }),
          "--read-state",
          state,
          "--request-id",
          "sceneimg-01",
          "--yes",
        ],
        directory
      );
      expect(result.code).toBe(0);
      expect(result.json.data.status).toBe("completed");
      expect(result.json.data.image).toMatchObject({
        sha256: hash,
        extension: "webp",
        width: 10,
        height: 6,
      });
      expect(play.page.globals.game.scenes[0].background.src).toBe(
        `https://files.example/${hash}.webp`
      );
    });
  });
});

describe("scene-import create dispatch args", () => {
  it("sends Foundry scene JSON as text without an upload", async () => {
    await withFakeCdp([], async server => {
      const directory = await tempDirectory();
      const json = JSON.stringify({ name: "Imported", width: 100, height: 100 });
      await writeFile(join(directory, "scene.json"), json);
      const play = addPlay(server);
      recordSceneImport(play.page, completedSceneImport);

      const result = await run(
        server,
        [
          "scene-import",
          "--json",
          JSON.stringify({ operation: "create", sourcePath: "scene.json" }),
          "--request-id",
          "scenejson-1",
          "--yes",
        ],
        directory
      );
      expect(result.code).toBe(0);
      expect(result.json.data).toMatchObject({
        status: "completed",
        operation: "create",
        format: "foundry-json",
        sceneUuid: "Scene.imported-1",
        sceneName: "Imported Scene",
        image: null,
      });
      const dispatched = play.page.globals.__LAST_SCENE_IMPORT__;
      expect(dispatched).toMatchObject({
        operation: "create",
        sourceFormat: "foundry-json",
        sourceName: "scene.json",
        sceneJson: json,
      });
      expect(dispatched).not.toHaveProperty("backgroundHash");
    });
  });

  it("sends UVTT text and requires the upload channel", async () => {
    await withFakeCdp([], async server => {
      const directory = await tempDirectory();
      const text = JSON.stringify({ format: 0.3, image: "AAAA" });
      await writeFile(join(directory, "map.dd2vtt"), text);
      const play = addPlay(server, { imageUpload: true });
      recordSceneImport(play.page, completedSceneImport);

      const result = await run(
        server,
        [
          "scene-import",
          "--json",
          JSON.stringify({
            operation: "create",
            sourcePath: "map.dd2vtt",
            name: "Cave",
          }),
          "--request-id",
          "sceneuvtt-1",
          "--yes",
        ],
        directory
      );
      expect(result.code).toBe(0);
      expect(result.json.data.format).toBe("uvtt");
      const dispatched = play.page.globals.__LAST_SCENE_IMPORT__;
      expect(dispatched).toMatchObject({
        sourceFormat: "uvtt",
        sourceName: "map.dd2vtt",
        sceneJson: text,
        name: "Cave",
      });
      expect(dispatched).not.toHaveProperty("backgroundHash");
    });
  });

  it("sends decoded dimensions and a background upload for a pure image", async () => {
    await withFakeCdp([], async server => {
      const directory = await tempDirectory();
      const bytes = pngBytes();
      const hash = sha256(bytes);
      await writeFile(join(directory, "map.png"), bytes);
      const play = addPlay(server, {
        imageUpload: true,
        imageDecode: decodeMap(bytes, 64, 48),
      });
      recordSceneImport(play.page, completedSceneImport);

      const result = await run(
        server,
        [
          "scene-import",
          "--json",
          JSON.stringify({
            operation: "create",
            sourcePath: "map.png",
            name: "Cave",
            grid: { type: 1, size: 100, distance: 5, units: "ft" },
          }),
          "--request-id",
          "sceneimage-1",
          "--yes",
        ],
        directory
      );
      expect(result.code).toBe(0);
      expect(result.json.data.image).toMatchObject({
        sha256: hash,
        width: 64,
        height: 48,
      });
      const dispatched = play.page.globals.__LAST_SCENE_IMPORT__;
      expect(dispatched).toMatchObject({
        sourceFormat: "image",
        dimensions: { width: 64, height: 48 },
        name: "Cave",
        grid: { type: 1, size: 100, distance: 5, units: "ft" },
        background: {
          dataPath: `arcanedesk/assets/${hash}.png`,
          syncPlacedTokens: false,
          upload: {
            hash,
            mimeType: "image/png",
            extension: "png",
          },
        },
      });
      expect(dispatched).not.toHaveProperty("backgroundHash");
      expect(dispatched).not.toHaveProperty("sceneJson");
    });
  });

  it("uploads a background for Foundry scene JSON", async () => {
    await withFakeCdp([], async server => {
      const directory = await tempDirectory();
      const sceneJson = JSON.stringify({ name: "Imported" });
      const bytes = jpegBytes();
      const hash = sha256(bytes);
      await writeFile(join(directory, "scene.json"), sceneJson);
      await writeFile(join(directory, "background.jpg"), bytes);
      const play = addPlay(server, {
        imageUpload: true,
        imageDecode: decodeMap(bytes),
      });
      recordSceneImport(play.page, completedSceneImport);

      const result = await run(
        server,
        [
          "scene-import",
          "--json",
          JSON.stringify({
            operation: "create",
            sourcePath: "scene.json",
            backgroundSourcePath: "background.jpg",
          }),
          "--request-id",
          "scenebg-001",
          "--yes",
        ],
        directory
      );
      expect(result.code).toBe(0);
      const dispatched = play.page.globals.__LAST_SCENE_IMPORT__;
      expect(dispatched.background).toMatchObject({
        dataPath: `arcanedesk/assets/${hash}.jpg`,
        upload: { hash, mimeType: "image/jpeg", extension: "jpg" },
      });
      expect(dispatched).not.toHaveProperty("backgroundHash");
    });
  });
});

describe("scene-import update and error guards", () => {
  it("requires readState and validates scene identity and world", async () => {
    await withFakeCdp([], async server => {
      const directory = await tempDirectory();
      await writeFile(join(directory, "scene.json"), JSON.stringify({ name: "S" }));
      const play = addPlay(server);
      recordSceneImport(play.page, completedSceneImport);
      const base = {
        operation: "update",
        sourcePath: "scene.json",
      };

      const missing = await run(
        server,
        [
          "scene-import",
          "--json",
          JSON.stringify({ ...base, sceneUuid: "Scene.scene-1" }),
          "--request-id",
          "sceneupd-01",
          "--yes",
        ],
        directory
      );
      expect(missing.json.error.code).toBe("INPUT_INVALID");

      const mismatch = await writeReadState(directory, "mismatch.json", {
        sceneUuid: "Scene.other",
        world: { origin: server.origin, id: "fake-world" },
      });
      const wrongScene = await run(
        server,
        [
          "scene-import",
          "--json",
          JSON.stringify({ ...base, sceneUuid: "Scene.scene-1" }),
          "--read-state",
          mismatch,
          "--request-id",
          "sceneupd-02",
          "--yes",
        ],
        directory
      );
      expect(wrongScene.json.error.code).toBe("READ_REF_INVALID");

      const changedWorld = await writeReadState(directory, "world.json", {
        sceneUuid: "Scene.scene-1",
        world: { origin: server.origin, id: "other-world" },
      });
      const worldChanged = await run(
        server,
        [
          "scene-import",
          "--json",
          JSON.stringify({ ...base, sceneUuid: "Scene.scene-1" }),
          "--read-state",
          changedWorld,
          "--request-id",
          "sceneupd-03",
          "--yes",
        ],
        directory
      );
      expect(worldChanged.json.error.code).toBe("WORLD_CHANGED");
    });
  });

  it("rejects a stale readState fingerprint and passthrough codes", async () => {
    await withFakeCdp([], async server => {
      const directory = await tempDirectory();
      await writeFile(join(directory, "scene.json"), JSON.stringify({ name: "S" }));
      const play = addPlay(server);
      recordSceneImport(play.page, args =>
        args.readState?.documentFingerprint === "stale"
          ? { status: "rejected", code: "READ_REF_STALE", message: "Scene changed" }
          : completedSceneImport(args)
      );
      const state = await writeReadState(directory, "scene-state.json", {
        sceneUuid: "Scene.scene-1",
        world: { origin: server.origin, id: "fake-world" },
        documentFingerprint: "stale",
      });

      const result = await run(
        server,
        [
          "scene-import",
          "--json",
          JSON.stringify({
            operation: "update",
            sourcePath: "scene.json",
            sceneUuid: "Scene.scene-1",
          }),
          "--read-state",
          state,
          "--request-id",
          "sceneupd-04",
          "--yes",
        ],
        directory
      );
      expect(result.json.error.code).toBe("READ_REF_STALE");
    });
  });

  it("rejects oversized scene JSON and unknown extensions", async () => {
    await withFakeCdp([], async server => {
      const directory = await tempDirectory();
      const huge = join(directory, "huge.json");
      await writeFile(huge, "{}");
      await truncate(huge, 10 * 1024 * 1024 + 1);
      await writeFile(join(directory, "map.txt"), "{}");
      addPlay(server);

      const oversized = await run(
        server,
        [
          "scene-import",
          "--json",
          JSON.stringify({ operation: "create", sourcePath: "huge.json" }),
          "--request-id",
          "scenehuge-1",
          "--yes",
        ],
        directory
      );
      expect(oversized.json.error.code).toBe("INPUT_INVALID");
      expect(oversized.json.error.details).toMatchObject({
        maxBytes: 10 * 1024 * 1024,
      });

      const unknown = await run(
        server,
        [
          "scene-import",
          "--json",
          JSON.stringify({ operation: "create", sourcePath: "map.txt" }),
          "--request-id",
          "scenetxt-01",
          "--yes",
        ],
        directory
      );
      expect(unknown.json.error.code).toBe("INPUT_INVALID");
    });
  });

  it("passes through CAPABILITY_UNAVAILABLE when native landing is absent", async () => {
    await withFakeCdp([], async server => {
      const directory = await tempDirectory();
      const bytes = pngBytes();
      await writeFile(join(directory, "map.png"), bytes);
      addPlay(server, {
        imageUpload: true,
        imageDecode: decodeMap(bytes),
      });

      const result = await run(
        server,
        [
          "scene-import",
          "--json",
          JSON.stringify({
            operation: "create",
            sourcePath: "map.png",
            name: "Cave",
          }),
          "--request-id",
          "scenenative-1",
          "--yes",
        ],
        directory
      );
      expect(result.json.error.code).toBe("CAPABILITY_UNAVAILABLE");
    });
  });

  it("reports JOB_INDETERMINATE when dispatch is dropped", async () => {
    await withFakeCdp([], async server => {
      const directory = await tempDirectory();
      await writeFile(join(directory, "scene.json"), JSON.stringify({ name: "S" }));
      const play = addPlay(server);
      recordSceneImport(play.page, completedSceneImport);
      armDropAfterHandshake(play.page);

      const pending = run(
        server,
        [
          "scene-import",
          "--json",
          JSON.stringify({ operation: "create", sourcePath: "scene.json" }),
          "--request-id",
          "scenedrop-1",
          "--yes",
        ],
        directory
      );
      await releaseDrop(play.page, server, "play");
      const result = await pending;
      expect(result.json.error.code).toBe("JOB_INDETERMINATE");
      expect(result.json.error.retry).toBe(false);
    });
  });

  it("evicts cached Scene readRefs after scene-import update completes", async () => {
    await withFakeCdp([], async server => {
      const directory = await tempDirectory();
      await writeFile(join(directory, "scene.json"), JSON.stringify({ name: "Imported" }));
      const play = addPlay(server);
      recordSceneImport(play.page, completedSceneImport);

      const actorRead = await run(server, ["actor-read", "--actor-uuid", "Actor.actor-1"], directory);
      const sceneRead = await run(server, ["scene-read", "--scene-uuid", "Scene.scene-1"], directory);
      const actorRef = actorRead.json.data.readRef;
      const sceneRef = sceneRead.json.data.readRef;

      const updated = await run(
        server,
        [
          "scene-import",
          "--json",
          JSON.stringify({
            operation: "update",
            sourcePath: "scene.json",
            sceneUuid: "Scene.scene-1",
          }),
          "--yes",
        ],
        directory
      );
      expect(updated.code, updated.stdout + updated.stderr).toBe(0);
      expect(
        play.page.globals.__ARCANE_CLI_READ_REFS__.some((entry: any) => entry.readRef === sceneRef)
      ).toBe(false);
      expect(
        play.page.globals.__ARCANE_CLI_READ_REFS__.some((entry: any) => entry.readRef === actorRef)
      ).toBe(true);
    });
  });
});