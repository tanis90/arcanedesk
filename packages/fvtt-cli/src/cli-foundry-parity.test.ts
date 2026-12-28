import { createHash } from "node:crypto";
import { mkdtemp, readFile, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { fileURLToPath } from "node:url";
import { afterEach, describe, expect, it, vi } from "vitest";
import { fakeFoundryPage } from "./testing/fixtures/fake-foundry-page.js";
import type { FakeCdpServer } from "./testing/fake-cdp-server.js";
import { runCli, withFakeCdp } from "./testing/run-cli.js";

const packageDirectory = fileURLToPath(new URL("..", import.meta.url));
const directories: string[] = [];

vi.setConfig({ testTimeout: 30000 });

async function tempDirectory(): Promise<string> {
  const directory = await mkdtemp(join(tmpdir(), "arcane-foundry-parity-"));
  directories.push(directory);
  return directory;
}

afterEach(async () => {
  for (const directory of directories.splice(0)) {
    await rm(directory, { recursive: true, force: true });
  }
});

function pngBytes(): Buffer {
  const signature = Buffer.from([137, 80, 78, 71, 13, 10, 26, 10]);
  const ihdr = Buffer.alloc(13);
  ihdr.writeUInt32BE(1, 0);
  ihdr.writeUInt32BE(1, 4);
  ihdr[8] = 8;
  ihdr[9] = 6;
  return Buffer.concat([signature, Buffer.from([0, 0, 0, 13]), Buffer.from("IHDR"), ihdr]);
}

function jpegBytes(): Buffer {
  return Buffer.from([255, 216, 255, 224, 0, 16, 74, 73, 70, 0, 1, 255, 217]);
}

function addFoundryPage(server: FakeCdpServer, worldOptions: Record<string, any> = {}) {
  const url = `http://localhost:${server.port}/game`;
  const world = fakeFoundryPage({ url, ...worldOptions });
  server.addTarget({ id: "game", url, title: "Foundry", page: world.page });
  return { url, world };
}

async function run(
  server: FakeCdpServer,
  args: string[],
  options: { cwd?: string; env?: Record<string, string>; stdin?: string } = {}
) {
  return runCli(args, {
    port: server.port,
    cwd: options.cwd ?? packageDirectory,
    env: { ARCANE_FVTT_PROFILE_OVERRIDES: "{}", ...(options.env ?? {}) },
    ...(options.stdin !== undefined ? { stdin: options.stdin } : {}),
  });
}

describe("standard Foundry command parity (profile=foundry)", () => {
  it("content-search works on a standard Foundry /game page with --json, --json-file and --out", async () => {
    await withFakeCdp([], async server => {
      addFoundryPage(server, {
        actors: [
          { id: "a1", name: "Goblin Scout", type: "npc" },
          { id: "a2", name: "Town Guard", type: "npc" },
        ],
      });
      const directory = await tempDirectory();
      const queryFile = join(directory, "query.json");
      await writeFile(
        queryFile,
        JSON.stringify({ scope: "world", documentType: "Actor", query: "goblin" })
      );

      const inline = await run(server, [
        "content-search",
        "--json",
        JSON.stringify({ scope: "world", documentType: "Actor", query: "goblin" }),
      ]);
      expect(inline.code).toBe(0);
      expect(inline.json.ok).toBe(true);
      expect(inline.json.data.total).toBe(1);
      expect(inline.json.data.entries[0]).toMatchObject({ name: "Goblin Scout", uuid: "Actor.a1" });

      const byFile = await run(server, ["content-search", "--json-file", queryFile]);
      expect(byFile.code).toBe(0);
      expect(byFile.json.data.total).toBe(1);

      const out = join(directory, "search.json");
      const withOut = await run(server, ["content-search", "--json-file", queryFile, "--out", out]);
      expect(withOut.code).toBe(0);
      expect(withOut.json.data.artifact).toMatchObject({ path: out });
      expect(JSON.parse(await readFile(out, "utf8")).total).toBe(1);
    });
  });

  it("actor-read --state-out + actor-edit --read-state round-trip on standard Foundry", async () => {
    await withFakeCdp([], async server => {
      const { world } = addFoundryPage(server, {
        actors: [{ id: "a1", name: "Hero", type: "character" }],
      });
      const directory = await tempDirectory();
      const stateOut = join(directory, "actor-state.json");

      const read = await run(server, [
        "actor-read",
        "--actor-uuid",
        "Actor.a1",
        "--include",
        "items,prototypeToken",
        "--state-out",
        stateOut,
      ]);
      expect(read.code).toBe(0);
      expect(read.json.ok).toBe(true);
      expect(read.json.data).not.toHaveProperty("readState");
      expect(read.json.data.artifact).toMatchObject({ path: stateOut });
      const savedState = JSON.parse(await readFile(stateOut, "utf8"));
      expect(savedState.actorUuid).toBe("Actor.a1");

      const edit = await run(server, [
        "actor-edit",
        "--actor-uuid",
        "Actor.a1",
        "--json",
        JSON.stringify({ changes: { dnd5e: { hp: { value: 12 } } } }),
        "--read-state",
        stateOut,
        "--request-id",
        "req-edit-0001",
        "--yes",
      ]);
      expect(edit.code).toBe(0);
      expect(edit.json.data.status).toBe("completed");
      expect(edit.json.data.actorUuid).toBe("Actor.a1");
      expect(world.findActor("a1")?.system.attributes.hp.value).toBe(12);
    });
  });

  it("actor-read still accepts inline --json and returns raw readState when --state-out is omitted", async () => {
    await withFakeCdp([], async server => {
      addFoundryPage(server, { actors: [{ id: "a1", name: "Hero", type: "character" }] });
      const result = await run(server, [
        "actor-read",
        "--json",
        JSON.stringify({ actorUuid: "Actor.a1" }),
      ]);
      expect(result.code).toBe(0);
      expect(result.json.data.readState).toMatchObject({ actorUuid: "Actor.a1" });

      const directory = await tempDirectory();
      const argsFile = join(directory, "actor-read.json");
      await writeFile(argsFile, JSON.stringify({ actorUuid: "Actor.a1", include: ["items"] }));
      const byFile = await run(server, ["actor-read", "--json-file", argsFile]);
      expect(byFile.code).toBe(0);
      expect(byFile.json.data.readState).toMatchObject({ actorUuid: "Actor.a1", include: ["items"] });
    });
  });

  it("actor-create generates a requestId on standard Foundry when --request-id is omitted", async () => {
    await withFakeCdp([], async server => {
      const { world } = addFoundryPage(server, { actors: [{ id: "a1", name: "Hero", type: "character" }] });
      const directory = await tempDirectory();
      const argsFile = join(directory, "actor-create.json");
      await writeFile(
        argsFile,
        JSON.stringify({
          source: { kind: "blank", actorType: "npc" },
          name: "New Guard",
        })
      );
      const result = await run(server, ["actor-create", "--json-file", argsFile, "--yes"]);
      expect(result.code).toBe(0);
      expect(result.json.data.status).toBe("completed");
      const created = [...world.actors.values()].find(actor => actor.name === "New Guard");
      expect(created).toBeDefined();
      expect(String(created?.flags.arcanedesk?.requestId)).toMatch(/^[A-Za-z0-9._-]{8,128}$/);
    });
  });

  it("scene-read --state-out + scene-apply --read-state round-trip on standard Foundry", async () => {
    await withFakeCdp([], async server => {
      const { world } = addFoundryPage(server, {
        actors: [{ id: "a1", name: "Hero", type: "character" }],
        scenes: [{ _id: "s1", name: "Tavern", active: true, tokens: [] }],
      });
      const directory = await tempDirectory();
      const stateOut = join(directory, "scene-state.json");

      const read = await run(server, [
        "scene-read",
        "--scene-uuid",
        "Scene.s1",
        "--include",
        "tokens",
        "--state-out",
        stateOut,
      ]);
      expect(read.code).toBe(0);
      expect(read.json.data.sceneUuid).toBe("Scene.s1");
      expect(read.json.data).not.toHaveProperty("readState");
      expect(read.json.data.artifact).toMatchObject({ path: stateOut });

      const apply = await run(server, [
        "scene-apply",
        "--json",
        JSON.stringify({
          operation: "update",
          sceneUuid: "Scene.s1",
          scene: { name: "Tavern Night" },
          tokens: { create: [{ actorUuid: "Actor.a1", name: "Hero", x: 100, y: 100 }] },
        }),
        "--read-state",
        stateOut,
        "--request-id",
        "req-scene-0001",
        "--yes",
      ]);
      expect(apply.code).toBe(0);
      expect(apply.json.data.status).toBe("completed");
      expect(world.scenes.get("s1").name).toBe("Tavern Night");
      expect(world.scenes.get("s1").tokens.size).toBe(1);
    });
  });

  it("conditions-set defaults to prep mode on standard Foundry", async () => {
    await withFakeCdp([], async server => {
      const { world } = addFoundryPage(server, {
        actors: [{ id: "a1", name: "Hero", type: "character" }],
      });
      const result = await run(server, [
        "conditions-set",
        "--json",
        JSON.stringify({
          targets: [{ kind: "actor", actorUuid: "Actor.a1" }],
          conditions: [{ key: "prone", active: true }],
        }),
        "--yes",
      ]);
      expect(result.code).toBe(0);
      expect(result.json.data.status).toBe("completed");
      const actor = world.findActor("a1")!;
      const effects = [...actor.effects.values()];
      expect(effects).toHaveLength(1);
      expect([...effects[0].statuses]).toEqual(["prone"]);
    });
  });

  it("image-apply uploads a local PNG and JPEG through the standard Foundry upload channel", async () => {
    await withFakeCdp([], async server => {
      const { world } = addFoundryPage(server, {
        actors: [{ id: "a1", name: "Hero", type: "character" }],
      });
      const directory = await tempDirectory();
      const png = pngBytes();
      await writeFile(join(directory, "hero.png"), png);
      const hash = createHash("sha256").update(png).digest("hex");

      const pngApply = await run(
        server,
        [
          "image-apply",
          "--json",
          JSON.stringify({ sourcePath: "hero.png", targetUuid: "Actor.a1" }),
          "--request-id",
          "req-image-0001",
          "--yes",
        ],
        { cwd: directory }
      );
      expect(pngApply.code).toBe(0);
      expect(pngApply.json.data.status).toBe("completed");
      expect(pngApply.json.data.image).toMatchObject({
        filename: "hero.png",
        sha256: hash,
        mimeType: "image/png",
        extension: "png",
      });
      expect(world.findActor("a1")?.img).toBe(`arcanedesk/assets/${hash}.png`);

      const jpeg = jpegBytes();
      await writeFile(join(directory, "map.jpg"), jpeg);
      const jpegApply = await run(
        server,
        [
          "image-apply",
          "--json",
          JSON.stringify({ sourcePath: "map.jpg" }),
          "--request-id",
          "req-image-0002",
          "--yes",
        ],
        { cwd: directory }
      );
      expect(jpegApply.code).toBe(0);
      expect(jpegApply.json.data.status).toBe("completed");
      expect(jpegApply.json.data.image.mimeType).toBe("image/jpeg");
    });
  });

  it("image-apply rejects sources outside the file fence unless --allow-root is provided", async () => {
    await withFakeCdp([], async server => {
      addFoundryPage(server, { actors: [{ id: "a1", name: "Hero", type: "character" }] });
      const directory = await tempDirectory();
      const outside = await tempDirectory();
      await writeFile(join(outside, "hero.png"), pngBytes());
      const cwd = join(directory, "work");
      await (await import("node:fs/promises")).mkdir(cwd, { recursive: true });

      const denied = await run(
        server,
        [
          "image-apply",
          "--json",
          JSON.stringify({ sourcePath: join(outside, "hero.png") }),
          "--request-id",
          "req-image-0003",
          "--yes",
        ],
        { cwd }
      );
      expect(denied.code).toBe(1);
      expect(denied.json.error.code).toBe("FILE_OUTSIDE_FENCE");

      const allowed = await run(
        server,
        [
          "image-apply",
          "--json",
          JSON.stringify({ sourcePath: join(outside, "hero.png") }),
          "--request-id",
          "req-image-0004",
          "--allow-root",
          outside,
          "--yes",
        ],
        { cwd }
      );
      expect(allowed.code).toBe(0);
      expect(allowed.json.data.status).toBe("completed");
    });
  });

  it("static-context, play-context and execute-action work on standard Foundry", async () => {
    await withFakeCdp([], async server => {
      const { world } = addFoundryPage(server, {
        actors: [
          {
            id: "a1",
            name: "Hero",
            type: "character",
            items: {
              sword: {
                id: "sword",
                uuid: "Actor.a1.Item.sword",
                name: "Longsword",
                type: "weapon",
                system: { identifier: "longsword", quantity: 1, equipped: true },
                activities: [],
              },
              prestidigitation: {
                id: "s1",
                uuid: "Actor.a1.Item.s1",
                documentName: "Item",
                name: "Prestidigitation",
                type: "spell",
                system: {
                  identifier: "prestidigitation",
                  method: "spell",
                  level: 0,
                  activation: { type: "action" },
                  activities: {},
                  uses: {},
                  quantity: 1,
                  equipped: true,
                },
                flags: {},
              },
            },
          },
        ],
        scenes: [
          {
            _id: "s1",
            name: "Arena",
            active: true,
            tokens: [{ _id: "t1", name: "Hero Token", actorId: "a1", x: 100, y: 100, disposition: 1 }],
          },
        ],
      });

      const staticContext = await run(server, ["static-context"]);
      expect(staticContext.code).toBe(0);
      expect(staticContext.json.data).toMatchObject({
        schema: "arcane.play.v1",
        total: expect.any(Number),
      });
      expect(staticContext.json.data.combatants).toHaveLength(1);
      const actionRef = staticContext.json.data.actions[0]?.actionRef;
      expect(typeof actionRef).toBe("string");

      const playContext = await run(server, ["play-context", "--view", "current"]);
      expect(playContext.code).toBe(0);
      expect(playContext.json.data.staticContextValid).toBe(true);
      expect(playContext.json.data.combatants).toHaveLength(1);

      const missingRef = await run(server, [
        "execute-action",
        "--action-ref",
        "not-a-ref",
        "--yes",
      ]);
      expect(missingRef.code).toBe(1);
      expect(missingRef.json.error.code).toBe("ACTION_REFERENCE_UNKNOWN");

      // Resolved actionRef reaches the runtime's executeAction path (the
      // minimal fake world cannot complete a real spell use, so a rejection
      // from the runtime proves the payload was wired rather than a CLI error).
      const execute = await run(server, [
        "execute-action",
        "--action-ref",
        String(actionRef),
        "--yes",
      ]);
      expect(execute.code).toBe(1);
      expect(execute.json.error.code).not.toBe("ACTION_REFERENCE_UNKNOWN");
      expect(execute.json.error.code).not.toBe("INPUT_INVALID");
    });
  });

  it("page-eval runs through debugEval on standard Foundry without ARCANE_FVTT_DEBUG_EVAL", async () => {
    await withFakeCdp([], async server => {
      addFoundryPage(server);
      const directory = await tempDirectory();
      const scriptPath = join(directory, "probe.js");
      await writeFile(scriptPath, "return { ready: game.ready, world: game.world.id };\n", "utf8");

      const result = await run(server, ["page-eval", "--script", `@${scriptPath}`, "--yes"], {
        env: { ARCANE_FVTT_DEBUG_EVAL: "0" },
      });
      expect(result.code).toBe(0);
      expect(result.json.ok).toBe(true);
      expect(result.json.data).toMatchObject({
        status: "completed",
        value: { ready: true, world: "fake-world" },
        touched: [],
        missing: [],
      });
      expect(result.json.meta).toMatchObject({ action: "pageEval", directCdp: true });
    });
  });

  it("page-eval still requires --yes and accepts inline scripts on standard Foundry", async () => {
    await withFakeCdp([], async server => {
      addFoundryPage(server);
      const noYes = await run(server, ["page-eval", "--script", "return 1;"]);
      expect(noYes.code).toBe(1);
      expect(noYes.json.error.code).toBe("INPUT_INVALID");

      const inline = await run(server, ["page-eval", "--script", "return { value: 42 };", "--yes"]);
      expect(inline.code).toBe(0);
      expect(inline.json.data.value).toEqual({ value: 42 });
    });
  });

  it("keeps mtcompat-only commands unavailable on standard Foundry", async () => {
    await withFakeCdp([], async server => {
      addFoundryPage(server);
      const sceneImport = await run(server, [
        "scene-import",
        "--json",
        JSON.stringify({ operation: "create", sourcePath: "a.png" }),
        "--yes",
      ]);
      expect(sceneImport.code).toBe(1);
      expect(sceneImport.json.error.code).toBe("CAPABILITY_UNAVAILABLE");

      const navigate = await run(server, ["navigate", "--url", "https://arcanemap.com/x", "--yes"]);
      expect(navigate.code).toBe(1);
      expect(navigate.json.error.code).toBe("CAPABILITY_UNAVAILABLE");
    });
  });

  it("content-search accepts the compendium-browse type alias and scope=all fan-out", async () => {
    await withFakeCdp([], async server => {
      addFoundryPage(server, {
        actors: [{ id: "a1", name: "Goblin Scout", type: "npc" }],
      });
      const result = await run(server, [
        "content-search",
        "--json",
        JSON.stringify({ scope: "world", type: "actor", query: "goblin" }),
      ]);
      expect(result.code, result.stdout + result.stderr).toBe(0);
      expect(result.json.data.total).toBe(1);
      expect(result.json.data.entries[0]).toMatchObject({ name: "Goblin Scout", uuid: "Actor.a1" });

      const fanOut = await run(server, [
        "content-search",
        "--json",
        JSON.stringify({ scope: "all", documentType: "Actor", query: "goblin" }),
      ]);
      expect(fanOut.code, fanOut.stdout + fanOut.stderr).toBe(0);
      expect(fanOut.json.data.total).toBeGreaterThanOrEqual(1);
      expect(fanOut.json.data.entries[0]).toMatchObject({ name: "Goblin Scout", uuid: "Actor.a1" });
    });
  });

  it("compendium-browse auto-defaults scope=compendium when omitted", async () => {
    await withFakeCdp([], async server => {
      addFoundryPage(server);
      const result = await run(server, [
        "compendium-browse",
        "--json",
        JSON.stringify({ type: "class" }),
      ]);
      expect(result.code, result.stdout + result.stderr).toBe(0);
      expect(result.json.ok).toBe(true);
    });
  });

  it("scene-apply strips scene.padding and normalizes flat tokens.update + tokens.delete", async () => {
    await withFakeCdp([], async server => {
      const { world } = addFoundryPage(server, {
        actors: [{ id: "a1", name: "Hero", type: "character" }],
      scenes: [{ _id: "existing-scene", name: "Tavern", active: false, tokens: [{ _id: "t1", name: "Hero", actorId: "a1", x: 100, y: 100, hidden: false }] }],
      });
      const created = await run(server, [
        "scene-apply",
        "--json",
        JSON.stringify({
          operation: "create",
          scene: { name: "Belltower Crypt", width: 1400, height: 1000, padding: 0, active: false },
        }),
        "--yes",
      ]);
      expect(created.code, created.stdout + created.stderr).toBe(0);
      expect(created.json.data.status).toBe("completed");
      expect([...world.scenes.keys()]).toContain("existing-scene");

      const read = await run(server, ["scene-read", "--scene-uuid", "Scene.existing-scene", "--include", "tokens"]);
      expect(read.code, read.stdout + read.stderr).toBe(0);
      const tokenId =
        read.json.data.placeables?.tokens?.[0]?.id ??
        "t1";
      const updated = await run(server, [
        "scene-apply",
        "--json",
        JSON.stringify({
          operation: "update",
          sceneUuid: "Scene.existing-scene",
          tokens: {
            update: [{ tokenId, hidden: true }],
            delete: [],
          },
        }),
        "--yes",
      ]);
      expect(updated.code, updated.stdout + updated.stderr).toBe(0);
      expect(world.scenes.get("existing-scene").tokens.get(tokenId).hidden).toBe(true);
    });
  });

  it("conditions-set accepts targets[].uuid and conditions.{add,remove} shorthand", async () => {
    await withFakeCdp([], async server => {
      const { world } = addFoundryPage(server, {
        actors: [{ id: "a1", name: "Hero", type: "character" }],
      });
      const result = await run(server, [
        "conditions-set",
        "--json",
        JSON.stringify({
          targets: [{ kind: "actor", uuid: "Actor.a1" }],
          conditions: { add: ["prone"], remove: [] },
        }),
        "--yes",
      ]);
      expect(result.code, result.stdout + result.stderr).toBe(0);
      expect(result.json.data.status).toBe("completed");
      const effects = [...world.findActor("a1")!.effects.values()];
      expect(effects).toHaveLength(1);
      expect([...effects[0].statuses]).toEqual(["prone"]);
    });
  });

  it("page-eval accepts --script-file on standard Foundry", async () => {
    await withFakeCdp([], async server => {
      addFoundryPage(server);
      const directory = await tempDirectory();
      const scriptPath = join(directory, "probe.js");
      await writeFile(scriptPath, "return { ready: game.ready };\n", "utf8");
      const result = await run(server, ["page-eval", "--script-file", scriptPath, "--yes"]);
      expect(result.code, result.stdout + result.stderr).toBe(0);
      expect(result.json.data.value).toEqual({ ready: true });
    });
  });

  it("actor-read readRef hands off to actor-edit, actor-grant-items and actor-advance without --state-out", async () => {
    await withFakeCdp([], async server => {
      const { world } = addFoundryPage(server, {
        actors: [{ id: "a1", name: "Hero", type: "character" }],
      });
      const read = await run(server, [
        "actor-read",
        "--actor-uuid",
        "Actor.a1",
        "--include",
        "items,prototypeToken",
      ]);
      expect(read.code, read.stdout + read.stderr).toBe(0);
      const readRef = read.json.data.readRef;
      expect(readRef).toMatch(/^rr-[0-9a-f]{12}$/);

      const edit = await run(server, [
        "actor-edit",
        "--actor-uuid",
        "Actor.a1",
        "--json",
        JSON.stringify({ changes: { dnd5e: { hp: { value: 9 } } } }),
        "--read-ref",
        readRef,
        "--yes",
      ]);
      expect(edit.code, edit.json.error?.message + " / details=" + JSON.stringify(edit.json.error?.details)).toBe(0);
      expect(edit.json.data.status).toBe("completed");
      expect(world.findActor("a1")?.system.attributes.hp.value).toBe(9);

      // The cached state is now stale for HP; a fresh actor-read refreshes it
      // and the omitted --read-state/--read-ref reuses that latest entry.
      const reread = await run(server, ["actor-read", "--actor-uuid", "Actor.a1"]);
      expect(reread.code, reread.stdout + reread.stderr).toBe(0);
      const implicit = await run(server, [
        "actor-edit",
        "--actor-uuid",
        "Actor.a1",
        "--json",
        JSON.stringify({ changes: { dnd5e: { hp: { value: 11 } } } }),
        "--yes",
      ]);
      expect(implicit.code, implicit.stdout + implicit.stderr).toBe(0);
      expect(world.findActor("a1")?.system.attributes.hp.value).toBe(11);

      // Unknown --read-ref is rejected.
      const unknown = await run(server, [
        "actor-edit",
        "--actor-uuid",
        "Actor.a1",
        "--json",
        JSON.stringify({ changes: { name: "No" } }),
        "--read-ref",
        "rr-ffffffffffff",
        "--yes",
      ]);
      expect(unknown.json.error.code).toBe("READ_REF_INVALID");

      // Cold page (no cached read) rejects an update without a readState source.
      world.page.globals.__ARCANE_CLI_READ_REFS__ = [];
      const cold = await run(server, [
        "actor-edit",
        "--actor-uuid",
        "Actor.a1",
        "--json",
        JSON.stringify({ changes: { name: "Cold" } }),
        "--yes",
      ]);
      expect(cold.json.error.code).toBe("INPUT_INVALID");
    });
  });

  it("scene-read readRef hands off to scene-apply update on standard Foundry", async () => {
    await withFakeCdp([], async server => {
      const { world } = addFoundryPage(server, {
        actors: [{ id: "a1", name: "Hero", type: "character" }],
        scenes: [{ _id: "s1", name: "Tavern", active: true, tokens: [] }],
      });
      const read = await run(server, ["scene-read", "--scene-uuid", "Scene.s1", "--include", "tokens"]);
      expect(read.code, read.stdout + read.stderr).toBe(0);
      const readRef = read.json.data.readRef;
      expect(readRef).toMatch(/^rr-[0-9a-f]{12}$/);

      const apply = await run(server, [
        "scene-apply",
        "--json",
        JSON.stringify({ operation: "update", sceneUuid: "Scene.s1", scene: { name: "Tavern Night" } }),
        "--read-ref",
        readRef,
        "--yes",
      ]);
      expect(apply.code, apply.json.error?.message + " / details=" + JSON.stringify(apply.json.error?.details)).toBe(0);
      expect(world.scenes.get("s1").name).toBe("Tavern Night");
    });
  });

  it("builder-source-attach publishes world Items into a compendium pack with transitive advancement deps", async () => {
    await withFakeCdp([], async server => {
      const directory = await tempDirectory();
      const items = worldItems();
      const { world } = addFoundryPage(server, { items });
      const sourceItem = world.page.globals.game.items.get("Item.starforged");
      expect(sourceItem?.system?.advancement).toBeDefined();

      const dryRun = await run(server, [
        "builder-source-attach",
        "--json",
        JSON.stringify({ sourceUuids: ["Item.starforged"], title: "铸星武士", moduleId: "homebrew-starforged" }),
        "--dry-run",
      ]);
      expect(dryRun.code, dryRun.stdout + dryRun.stderr).toBe(0);
      expect(dryRun.json.data).toMatchObject({
        status: "completed",
        dryRun: true,
        profile: "foundry",
        packId: "world.homebrew-starforged",
      });
      expect(dryRun.json.data.items.map((entry: any) => entry.uuid)).toEqual([
        "Item.starforged",
        "Item.dep-feature",
      ]);
      expect(world.page.globals.foundry.documents.collections.CompendiumCollection.created).toHaveLength(0);

      const jsonFile = join(directory, "attach.json");
      await writeFile(
        jsonFile,
        JSON.stringify({ sourceUuids: ["Item.starforged"], title: "铸星武士", moduleId: "homebrew-starforged" }),
        "utf8"
      );
      const applied = await run(server, ["builder-source-attach", "--json-file", jsonFile, "--yes"]);
      expect(applied.code, applied.stdout + applied.stderr).toBe(0);
      expect(applied.json.data).toMatchObject({
        status: "completed",
        profile: "foundry",
        packId: "world.homebrew-starforged",
        publishedCount: 2,
      });
      const pack = world.packs.get("world.homebrew-starforged");
      expect(pack, applied.stdout + applied.stderr).not.toBeNull();
      if (!pack) throw new Error("pack missing");
      expect(pack.locked).toBe(false);
      expect(pack.ownership).toEqual({ PLAYER: "OBSERVER", ASSISTANT: "OWNER" });
      expect(pack.documents.has("starforged")).toBe(true);
      expect(pack.documents.has("dep-feature")).toBe(true);
      const imported = pack.documents.get("starforged");
      expect(JSON.stringify(imported.system.advancement)).toContain(
        "Compendium.world.homebrew-starforged.Item.dep-feature"
      );
      expect(pack.indexQueries[0]).toEqual({
        fields: ["system.identifier", "system.classIdentifier"],
      });
    });
  });

  it("builder-source-attach rejects missing Items and non-GM targets on standard Foundry", async () => {
    await withFakeCdp([], async server => {
      const { world } = addFoundryPage(server, { items: worldItems() });
      const missing = await run(server, [
        "builder-source-attach",
        "--json",
        JSON.stringify({ sourceUuids: ["Item.nope"] }),
        "--dry-run",
      ]);
      expect(missing.code).toBe(1);
      expect(missing.json.error.code).toBe("ITEM_NOT_FOUND");

      world.page.globals.game.user.isGM = false;
      const forbidden = await run(server, [
        "builder-source-attach",
        "--json",
        JSON.stringify({ sourceUuids: ["Item.starforged"] }),
        "--dry-run",
      ]);
      expect(forbidden.json.error.code).toBe("ACTION_FORBIDDEN");
    });
  });

  it("omits readRef when in-page stashing fails instead of returning an unusable rr-xxxx token", async () => {
    await withFakeCdp([], async server => {
      const { world } = addFoundryPage(server, {
        actors: [{ id: "a1", name: "Hero", type: "character" }],
      });
      Object.defineProperty(world.page.globals, "__ARCANE_CLI_READ_REFS__", {
        configurable: true,
        get() {
          return [];
        },
        set() {
          throw new Error("cache storage blocked");
        },
      });

      const read = await run(server, ["actor-read", "--actor-uuid", "Actor.a1"]);
      expect(read.code, read.stdout + read.stderr).toBe(0);
      expect(read.json.ok).toBe(true);
      expect(read.json.data).not.toHaveProperty("readRef");
      expect(read.json.data.readState).toMatchObject({ actorUuid: "Actor.a1" });
    });
  });

  it("evicts stale in-page readRefs after Foundry writes while preserving cache on pre-dispatch errors", async () => {
    await withFakeCdp([], async server => {
      const { world } = addFoundryPage(server, {
        actors: [
          { id: "a1", name: "Hero", type: "character" },
          { id: "a2", name: "Sidekick", type: "character" },
        ],
      });
      const read1 = await run(server, [
        "actor-read",
        "--actor-uuid",
        "Actor.a1",
        "--include",
        "items",
      ]);
      const read2 = await run(server, ["actor-read", "--actor-uuid", "Actor.a2"]);
      const ref1 = read1.json.data.readRef;
      const ref2 = read2.json.data.readRef;
      expect(ref1).toMatch(/^rr-[0-9a-f]{12}$/);
      expect(ref2).toMatch(/^rr-[0-9a-f]{12}$/);

      // Pre-dispatch CLI validation failure (wrong Actor UUID for --read-ref) must NOT evict ref1.
      const preDispatchFail = await run(server, [
        "actor-edit",
        "--actor-uuid",
        "Actor.a2",
        "--json",
        JSON.stringify({ changes: { name: "Wrong Target" } }),
        "--read-ref",
        ref1,
        "--yes",
      ]);
      expect(preDispatchFail.json.error.code).toBe("READ_REF_INVALID");

      // ref1 is still valid and completes the first edit on Actor.a1.
      const firstEdit = await run(server, [
        "actor-edit",
        "--actor-uuid",
        "Actor.a1",
        "--json",
        JSON.stringify({ changes: { dnd5e: { hp: { value: 14 } } } }),
        "--read-ref",
        ref1,
        "--yes",
      ]);
      expect(firstEdit.code, firstEdit.stdout + firstEdit.stderr).toBe(0);
      expect(world.findActor("a1")?.system.attributes.hp.value).toBe(14);

      // Post-write: ref1 and any implicit cache entry for Actor.a1 were evicted!
      const staleExplicit = await run(server, [
        "actor-edit",
        "--actor-uuid",
        "Actor.a1",
        "--json",
        JSON.stringify({ changes: { name: "Stale Explicit" } }),
        "--read-ref",
        ref1,
        "--yes",
      ]);
      expect(staleExplicit.json.error.code).toBe("READ_REF_INVALID");

      const staleImplicit = await run(server, [
        "actor-edit",
        "--actor-uuid",
        "Actor.a1",
        "--json",
        JSON.stringify({ changes: { name: "Stale Implicit" } }),
        "--yes",
      ]);
      expect(staleImplicit.json.error.code).toBe("INPUT_INVALID");

      // Unrelated Actor.a2's cached readRef is untouched until image-apply mutates Actor.a2.
      const imgApply = await run(server, [
        "image-apply",
        "--json",
        JSON.stringify({ dataPath: "arcanedesk/assets/portrait.png", targetUuid: "Actor.a2" }),
        "--yes",
      ]);
      expect(imgApply.code, imgApply.stdout + imgApply.stderr).toBe(0);

      const afterImageApply = await run(server, [
        "actor-edit",
        "--actor-uuid",
        "Actor.a2",
        "--json",
        JSON.stringify({ changes: { name: "After Image" } }),
        "--read-ref",
        ref2,
        "--yes",
      ]);
      expect(afterImageApply.json.error.code).toBe("READ_REF_INVALID");
    });
  });

  it("scopes in-page readRefs to the active Foundry world and normalizes loopback origins", async () => {
    await withFakeCdp([], async server => {
      const { world } = addFoundryPage(server, {
        actors: [{ id: "a1", name: "Hero", type: "character" }],
      });
      // Inject a foreign-world entry into __ARCANE_CLI_READ_REFS__ for the same Actor UUID.
      world.page.globals.__ARCANE_CLI_READ_REFS__ = [
        {
          readRef: "rr-foreignworld1",
          actorUuid: "Actor.a1",
          sceneUuid: null,
          world: { origin: `http://127.0.0.1:${server.port}`, id: "other-world" },
          readState: {
            actorUuid: "Actor.a1",
            world: { origin: `http://127.0.0.1:${server.port}`, id: "other-world" },
            fields: { name: "Hero" },
            include: [],
          },
          savedAt: Date.now(),
        },
      ];

      // Implicit lookup must NOT pick the entry from other-world.
      const implicitForeign = await run(server, [
        "actor-edit",
        "--actor-uuid",
        "Actor.a1",
        "--json",
        JSON.stringify({ changes: { name: "Hijack" } }),
        "--yes",
      ]);
      expect(implicitForeign.json.error.code).toBe("INPUT_INVALID");

      // Explicit --read-ref to other-world fails with WORLD_CHANGED.
      const explicitForeign = await run(server, [
        "actor-edit",
        "--actor-uuid",
        "Actor.a1",
        "--json",
        JSON.stringify({ changes: { name: "Hijack" } }),
        "--read-ref",
        "rr-foreignworld1",
        "--yes",
      ]);
      expect(explicitForeign.json.error.code).toBe("WORLD_CHANGED");
    });
  });

  it("rejects readStates missing a valid Foundry fields map instead of bypassing concurrency guards", async () => {
    await withFakeCdp([], async server => {
      const { world } = addFoundryPage(server, {
        actors: [{ id: "a1", name: "Hero", type: "character" }],
      });
      const directory = await tempDirectory();
      const boundWorld = { origin: `http://localhost:${server.port}`, id: "fake-world" };

      // 1. Inline --json readState without fields -> READ_REF_INVALID (never silently fills fields: {}).
      const inlineMissingFields = await run(server, [
        "actor-edit",
        "--actor-uuid",
        "Actor.a1",
        "--json",
        JSON.stringify({
          changes: { name: "Bypassed" },
          readState: { actorUuid: "Actor.a1", world: boundWorld },
        }),
        "--yes",
      ]);
      expect(inlineMissingFields.code).toBe(1);
      expect(inlineMissingFields.json.error.code).toBe("READ_REF_INVALID");
      expect(inlineMissingFields.json.error.message).toContain("missing a valid Foundry fields map");
      expect(world.findActor("a1")?.name).toBe("Hero");

      // 2. --read-state file with foreign mtcompat-like stub (no fields) -> READ_REF_INVALID.
      const badStateFile = join(directory, "missing-fields.json");
      await writeFile(
        badStateFile,
        JSON.stringify({ actorUuid: "Actor.a1", world: boundWorld, revision: 3, items: [] }),
        "utf8"
      );
      const fileMissingFields = await run(server, [
        "actor-grant-items",
        "--actor-uuid",
        "Actor.a1",
        "--json",
        JSON.stringify({ items: [{ uuid: "Item.any" }] }),
        "--read-state",
        badStateFile,
        "--yes",
      ]);
      expect(fileMissingFields.code).toBe(1);
      expect(fileMissingFields.json.error.code).toBe("READ_REF_INVALID");
      expect(fileMissingFields.json.error.message).toContain("missing a valid Foundry fields map");

      // 3. Cached --read-ref entry with fields: [] -> READ_REF_INVALID.
      world.page.globals.__ARCANE_CLI_READ_REFS__ = [
        {
          readRef: "rr-nofields00001",
          actorUuid: "Actor.a1",
          sceneUuid: null,
          world: boundWorld,
          readState: { actorUuid: "Actor.a1", world: boundWorld, fields: [] },
          savedAt: Date.now(),
        },
      ];
      const cachedBadFields = await run(server, [
        "actor-edit",
        "--actor-uuid",
        "Actor.a1",
        "--json",
        JSON.stringify({ changes: { name: "Bypassed" } }),
        "--read-ref",
        "rr-nofields00001",
        "--yes",
      ]);
      expect(cachedBadFields.code).toBe(1);
      expect(cachedBadFields.json.error.code).toBe("READ_REF_INVALID");

      // 4. Genuine readState with fields detects concurrent drift with READ_REF_STALE.
      const validStateFile = join(directory, "valid-state.json");
      await run(server, [
        "actor-read",
        "--actor-uuid",
        "Actor.a1",
        "--state-out",
        validStateFile,
      ]);
      world.findActor("a1")!.name = "Concurrently Renamed";
      const drifted = await run(server, [
        "actor-edit",
        "--actor-uuid",
        "Actor.a1",
        "--json",
        JSON.stringify({ changes: { name: "Overwrite Drift" } }),
        "--read-state",
        validStateFile,
        "--yes",
      ]);
      expect(drifted.code).toBe(1);
      expect(drifted.json.error.code).toBe("READ_REF_STALE");
      expect(world.findActor("a1")?.name).toBe("Concurrently Renamed");
    });
  });
});

function worldItems(): Map<string, any> {
  const makeItem = (
    id: string,
    name: string,
    type: string,
    system: Record<string, any> = {}
  ): Record<string, any> => ({
    id,
    uuid: `Item.${id}`,
    documentName: "Item",
    name,
    type,
    img: null,
    system: {
      identifier: id,
      ...(type === "class" ? { classIdentifier: id } : {}),
      ...system,
    },
    flags: {},
    toObject() {
      return structuredClone({
        _id: this.id,
        name: this.name,
        type: this.type,
        img: this.img,
        system: this.system,
        flags: this.flags,
      });
    },
  });
  const items = new Map<string, any>();
  items.set(
    "dep-feature",
    makeItem("dep-feature", "Starforged Blade", "feat", {
      advancement: {},
    })
  );
  items.set(
    "starforged",
    makeItem("starforged", "铸星武士", "class", {
      advancement: [
        {
          _id: "adv-1",
          type: "ItemGrant",
          configuration: {
            items: ["Item.dep-feature"],
          },
        },
      ],
    })
  );
  return items;
}
