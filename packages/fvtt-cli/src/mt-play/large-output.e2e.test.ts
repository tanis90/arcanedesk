import { createHash } from "node:crypto";
import type { Dirent } from "node:fs";
import { mkdtemp, readFile, readdir, rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { fileURLToPath } from "node:url";
import { afterEach, describe, expect, it, vi } from "vitest";
import type { FakeCdpServer } from "../testing/fake-cdp-server.js";
import type { FakePage } from "../testing/fake-page.js";
import {
  fakeActorWithItems,
  fakeGameStub,
  fakePlayPage,
  fakeSceneWithTokens,
  type FakePlayPageOptions,
} from "../testing/fixtures/fake-play-page.js";
import { runCli, withFakeCdp } from "../testing/run-cli.js";

const packageDirectory = fileURLToPath(new URL("../..", import.meta.url));
const directories: string[] = [];

vi.setConfig({ testTimeout: 20000 });

async function tempDirectory(): Promise<string> {
  const directory = await mkdtemp(join(tmpdir(), "arcane-mtcompat-m4a-"));
  directories.push(directory);
  return directory;
}

async function listFiles(root: string, prefix = ""): Promise<string[]> {
  let entries: Dirent[];
  try {
    entries = await readdir(root, { withFileTypes: true });
  } catch {
    return [];
  }
  const files: string[] = [];
  for (const entry of entries) {
    const relative = prefix ? `${prefix}/${entry.name}` : entry.name;
    if (entry.isDirectory()) {
      files.push(...(await listFiles(join(root, entry.name), relative)));
    } else {
      files.push(relative);
    }
  }
  return files.sort();
}

afterEach(async () => {
  for (const directory of directories.splice(0)) {
    await rm(directory, { recursive: true, force: true });
  }
});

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
  options: { cwd?: string } = {}
) {
  return runCli(args, { port: server.port, cwd: options.cwd ?? packageDirectory });
}

describe("mtcompat large actor output", () => {
  it("hands off a complete 2000-item readState without leaking it to stdout", async () => {
    await withFakeCdp([], async server => {
      const actor = fakeActorWithItems(2000, { id: "actor-1", name: "Hoarder" });
      addPlay(server, { game: fakeGameStub({ actors: [actor] }).game });
      const directory = await tempDirectory();
      const statePath = join(directory, "actor-state.json");
      const read = await run(server, [
        "actor-read",
        "--actor-uuid",
        "Actor.actor-1",
        "--include",
        "items",
        "--state-out",
        statePath,
      ]);
      expect(read.code).toBe(0);
      expect(read.json.data.readState).toBeUndefined();
      expect(read.stdout).not.toContain("readState");
      expect(Buffer.byteLength(read.stdout, "utf8")).toBeLessThanOrEqual(32 * 1024);
      expect(read.json.data.items).toHaveLength(30);
      expect(read.json.data.nextCursor).toBeTypeOf("string");

      const artifact = read.json.data.artifact;
      expect(artifact.path).toBe(statePath);
      const text = await readFile(statePath, "utf8");
      expect(artifact.bytes).toBe(Buffer.byteLength(text, "utf8"));
      expect(artifact.sha256).toBe(
        createHash("sha256").update(text, "utf8").digest("hex")
      );
      const state = JSON.parse(text);
      expect(state.items).toHaveLength(2000);

      const limited = await run(server, [
        "actor-read",
        "--actor-uuid",
        "Actor.actor-1",
        "--include",
        "items",
        "--limit",
        "100",
      ]);
      expect(limited.code, limited.stdout + limited.stderr).toBe(0);
      expect(limited.json.data.items).toHaveLength(100);

      const invalid = await run(server, [
        "actor-read",
        "--actor-uuid",
        "Actor.actor-1",
        "--include",
        "items",
        "--limit",
        "101",
      ]);
      expect(invalid.code).toBe(1);
      expect(invalid.json.error.code).toBe("INPUT_INVALID");

      const again = await run(server, [
        "actor-read",
        "--actor-uuid",
        "Actor.actor-1",
        "--include",
        "items",
        "--state-out",
        statePath,
      ]);
      expect(again.code).toBe(1);
      expect(again.json.error.code).toBe("OUTPUT_FILE_EXISTS");
    });
  });

  it("edits through a 2000-item readState and rejects concurrent field drift", async () => {
    await withFakeCdp([], async server => {
      const actor = fakeActorWithItems(2000, { id: "actor-1", name: "Hoarder" });
      addPlay(server, { game: fakeGameStub({ actors: [actor] }).game });
      const directory = await tempDirectory();
      const statePath = join(directory, "actor-state.json");
      await run(server, [
        "actor-read",
        "--actor-uuid",
        "Actor.actor-1",
        "--include",
        "items",
        "--state-out",
        statePath,
      ]);

      const edit = await run(server, [
        "actor-edit",
        "--actor-uuid",
        "Actor.actor-1",
        "--json",
        JSON.stringify({ changes: { name: "Renamed" } }),
        "--read-state",
        statePath,
        "--request-id",
        "edit2000-ab",
        "--yes",
      ]);
      expect(edit.code, edit.stdout + edit.stderr).toBe(0);
      expect(edit.json.data.status).toBe("completed");
      expect(actor.name).toBe("Renamed");

      const freshPath = join(directory, "actor-state-fresh.json");
      await run(server, [
        "actor-read",
        "--actor-uuid",
        "Actor.actor-1",
        "--include",
        "items",
        "--state-out",
        freshPath,
      ]);
      actor.name = "Changed Elsewhere";
      const stale = await run(server, [
        "actor-edit",
        "--actor-uuid",
        "Actor.actor-1",
        "--json",
        JSON.stringify({ changes: { name: "Renamed Again" } }),
        "--read-state",
        freshPath,
        "--request-id",
        "edit2000-cd",
        "--yes",
      ]);
      expect(stale.code).toBe(1);
      expect(stale.json.error.code).toBe("READ_REF_STALE");
      expect(actor.name).toBe("Changed Elsewhere");
    });
  });
});

function largeSceneGame(): Record<string, any> {
  const built = fakeSceneWithTokens(30, { actionsPerToken: 20 });
  return fakeGameStub({
    actors: built.actors,
    scenes: [built.scene],
    scene: built.scene,
    targets: built.tokens,
  }).game;
}

interface LargeCatalog {
  staticContext: Record<string, any>;
  playContext: Record<string, any>;
}

function largeCatalog(origin: string): LargeCatalog {
  const tokenCount = 30;
  const perToken = 20;
  const combatants: Array<Record<string, any>> = [];
  const lightCombatants: Array<Record<string, any>> = [];
  for (let token = 1; token <= tokenCount; token += 1) {
    const actions: Array<Record<string, any>> = [];
    const availableActionIds: string[] = [];
    for (let position = 1; position <= perToken; position += 1) {
      const sequence = (token - 1) * perToken + position;
      const slug = sequence.toString(36);
      const id = slug;
      actions.push({
        actionRef: slug,
        id,
        name: "A",
        itemId: `${sequence}`,
        activityId: "c",
        resolution: "auto",
      });
      availableActionIds.push(id);
    }
    const identity = {
      tokenUuid: `t${token}`,
      tokenId: `${token}`,
      actorUuid: `a${token}`,
      name: "T",
      side: "p",
    };
    combatants.push({ ...identity, actions });
    lightCombatants.push({ ...identity, availableActionIds });
  }
  const scope = {
    world: { origin, id: "fake-world" },
    sceneUuid: "Scene.scene-1",
    combatId: null,
  };
  const contextRef = "context:test:600";
  return {
    staticContext: {
      schema: "arcane.play.v1",
      contextRef,
      scope,
      turn: null,
      degraded: [],
      combatants,
    },
    playContext: {
      schema: "arcane.play.v1",
      contextRef,
      scope,
      turn: null,
      degraded: [],
      combatants: lightCombatants,
    },
  };
}

function installLargeCatalog(page: FakePage, catalog: LargeCatalog): void {
  const original = page.globals.__MT_AGENT_RUNTIME__;
  page.globals.__MT_AGENT_RUNTIME__ = async (
    action: string,
    args: unknown,
    options: unknown
  ) => {
    if (action === "staticContext") return catalog.staticContext;
    if (action === "playContext") return catalog.playContext;
    return original(action, args, options);
  };
}

describe("mtcompat large action catalog", () => {
  it("paginates and filters 600 actions and writes the raw context", async () => {
    await withFakeCdp([], async server => {
      const added = addPlay(server, { game: largeSceneGame() });
      installLargeCatalog(added.page, largeCatalog(server.origin));

      const defaults = await run(server, ["static-context"]);
      expect(defaults.code, defaults.stdout + defaults.stderr).toBe(0);
      expect(defaults.json.data.total).toBe(600);
      expect(defaults.json.data.actions).toHaveLength(50);
      expect(defaults.json.data.nextOffset).toBe(50);
      expect(defaults.json.data.combatants).toHaveLength(30);
      expect(Buffer.byteLength(defaults.stdout, "utf8")).toBeLessThanOrEqual(32 * 1024);

      const tail = await run(server, ["static-context", "--offset", "550"]);
      expect(tail.json.data.offset).toBe(550);
      expect(tail.json.data.actions).toHaveLength(50);
      expect(tail.json.data.nextOffset).toBeNull();

      const hundred = await run(server, ["static-context", "--limit", "100"]);
      expect(hundred.code, hundred.stdout + hundred.stderr).toBe(0);
      expect(hundred.json.data.limit).toBe(100);
      expect(hundred.json.data.actions).toHaveLength(100);
      expect(hundred.json.data.nextOffset).toBe(100);
      expect(Buffer.byteLength(hundred.stdout, "utf8")).toBeLessThanOrEqual(32 * 1024);

      const invalid = await run(server, ["static-context", "--limit", "101"]);
      expect(invalid.code).toBe(1);
      expect(invalid.json.error.code).toBe("INPUT_INVALID");

      const query = await run(server, ["static-context", "--action-query", "501"]);
      expect(query.json.data.total).toBe(1);
      expect(query.json.data.actions[0]).toMatchObject({
        tokenUuid: "t26",
        itemId: "501",
      });

      const tokenOnly = await run(server, ["static-context", "--token-uuid", "t7"]);
      expect(tokenOnly.json.data.total).toBe(20);
      expect(tokenOnly.json.data.combatants).toHaveLength(1);

      const directory = await tempDirectory();
      const out = join(directory, "static.json");
      const withOut = await run(server, ["static-context", "--out", out]);
      expect(withOut.code).toBe(0);
      expect(Buffer.byteLength(withOut.stdout, "utf8")).toBeLessThanOrEqual(32 * 1024);
      expect(withOut.json.data.artifact.path).toBe(out);
      const saved = JSON.parse(await readFile(out, "utf8"));
      expect(saved.combatants).toHaveLength(30);
      expect(
        saved.combatants.reduce(
          (sum: number, combatant: any) => sum + combatant.actions.length,
          0
        )
      ).toBe(600);

      const play = await run(server, ["play-context"]);
      expect(play.code).toBe(0);
      expect(play.json.data.staticContextValid).toBe(true);
      expect(play.json.data.total).toBe(600);
      expect(play.json.data.actions).toHaveLength(50);
      expect(play.json.data.nextOffset).toBe(50);

      const playTail = await run(server, ["play-context", "--offset", "550"]);
      expect(playTail.json.data.actions).toHaveLength(50);
      expect(playTail.json.data.nextOffset).toBeNull();
    });
  });

  it("dispatches an actionRef taken from page offset 500 without an artifact", async () => {
    await withFakeCdp([], async server => {
      const added = addPlay(server, { game: largeSceneGame() });
      const page = added.page;
      installLargeCatalog(page, largeCatalog(server.origin));
      const catalogRuntime = page.globals.__MT_AGENT_RUNTIME__;

      const pageOne = await run(server, [
        "static-context",
        "--offset",
        "500",
        "--limit",
        "1",
      ]);
      expect(pageOne.code).toBe(0);
      expect(pageOne.json.data.actions).toHaveLength(1);
      const actionRef = pageOne.json.data.actions[0].actionRef;

      page.globals.__MT_AGENT_RUNTIME__ = async (
        action: string,
        args: unknown,
        options: unknown
      ) => {
        if (action === "executeAction") {
          page.globals.__LAST_EXECUTE_ACTION__ = args;
          return {
            status: "completed",
            steps: [{ step: "execute", state: "completed" }],
            verification: [],
            warnings: [],
          };
        }
        return catalogRuntime(action, args, options);
      };

      const result = await run(server, [
        "execute-action",
        "--action-ref",
        actionRef,
        "--yes",
      ]);
      expect(result.code, result.stdout + result.stderr).toBe(0);
      expect(result.json.data.status).toBe("completed");
      const injected = page.globals.__LAST_EXECUTE_ACTION__;
      expect(injected.resolvedActions).toHaveLength(1);
      expect(injected.resolvedActions[0]).toMatchObject({
        actionRef,
        sourceTokenUuid: "t26",
        actorUuid: "a26",
        itemId: "501",
        activityId: "c",
      });
    });
  });
});

describe("mtcompat stdout cap", () => {
  it("reports OUTPUT_TOO_LARGE without --out and writes the result with --out", async () => {
    await withFakeCdp([], async server => {
      const added = addPlay(server);
      const page = added.page;
      const rows = Array.from({ length: 100 }, (_value, index) => ({
        id: `entry-${index}`,
        name: `entry-${index}`,
        body: "x".repeat(600),
      }));
      const original = page.globals.__MT_AGENT_RUNTIME__;
      page.globals.__MT_AGENT_RUNTIME__ = async (
        action: string,
        args: unknown,
        options: unknown
      ) => {
        if (action === "contentSearch") return { entries: rows };
        return original(action, args, options);
      };

      const directory = await tempDirectory();
      const before = await listFiles(directory);
      const large = await run(
        server,
        ["content-search", "--json", JSON.stringify({ query: "x" })],
        { cwd: directory }
      );
      expect(large.code).toBe(1);
      expect(large.json.ok).toBe(false);
      expect(large.json.error.code).toBe("OUTPUT_TOO_LARGE");
      expect(large.stdout.trim().startsWith("{")).toBe(true);
      expect(large.stdout.trim().endsWith("}")).toBe(true);
      expect(large.stdout).not.toContain("xxxxxxxxxx");
      expect(large.stdout.length).toBeLessThan(4096);
      expect(await listFiles(directory)).toEqual(before);

      const out = join(directory, "result.json");
      const saved = await run(
        server,
        ["content-search", "--json", JSON.stringify({ query: "x" }), "--out", out],
        { cwd: directory }
      );
      expect(saved.code).toBe(0);
      expect(saved.json.data.artifact.path).toBe(out);
      expect(saved.json.data.counts.entries).toBe(100);
      const raw = JSON.parse(await readFile(out, "utf8"));
      expect(raw.entries).toHaveLength(100);
      expect(raw.entries[99].body).toHaveLength(600);
    });
  });
});