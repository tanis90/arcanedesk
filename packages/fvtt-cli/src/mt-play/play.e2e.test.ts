import { mkdtemp, readFile, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { fileURLToPath } from "node:url";
import { afterEach, describe, expect, it, vi } from "vitest";
import { createFakePage, type FakePage } from "../testing/fake-page.js";
import { fakeLobbyPage } from "../testing/fixtures/fake-lobby-page.js";
import {
  fakePlayPage,
  type FakePlayPageOptions,
} from "../testing/fixtures/fake-play-page.js";
import { runCli, withFakeCdp } from "../testing/run-cli.js";
import type { FakeCdpServer } from "../testing/fake-cdp-server.js";

const packageDirectory = fileURLToPath(new URL("../..", import.meta.url));
const directories: string[] = [];

vi.setConfig({ testTimeout: 20000 });

function sleep(ms: number): Promise<void> {
  return new Promise(resolve => setTimeout(resolve, ms));
}

async function tempDirectory(): Promise<string> {
  const directory = await mkdtemp(join(tmpdir(), "arcane-mtcompat-m1b-"));
  directories.push(directory);
  return directory;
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

function addLobby(server: FakeCdpServer, auth = true): void {
  const url = `${server.origin}/user-files/compat/lobby.html`;
  server.addTarget({ id: "lobby", url, title: "Arcane Lobby", page: fakeLobbyPage({ url, auth }) });
}

function addAuth(server: FakeCdpServer): void {
  const url = `${server.origin}/auth/login`;
  server.addTarget({
    id: "auth",
    url,
    title: "Arcane Auth",
    page: createFakePage({ kind: "auth", url }),
  });
}

async function run(
  server: FakeCdpServer,
  args: string[],
  options: { cwd?: string; env?: Record<string, string>; stdin?: string; timeoutMs?: number } = {}
) {
  return runCli(args, {
    port: server.port,
    cwd: options.cwd ?? packageDirectory,
    ...(options.env ? { env: options.env } : {}),
    ...(options.stdin !== undefined ? { stdin: options.stdin } : {}),
    ...(options.timeoutMs !== undefined ? { timeoutMs: options.timeoutMs } : {}),
  });
}

async function waitFor(
  predicate: () => boolean,
  timeoutMs = 5000
): Promise<void> {
  const deadline = Date.now() + timeoutMs;
  while (Date.now() < deadline) {
    if (predicate()) return;
    await sleep(10);
  }
  throw new Error("timed out waiting for test condition");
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
  await waitFor(() => page.globals.__TEST_HANDSHAKE_PAUSED__ === true);
  server.dropAfterNextDispatch(targetId);
  page.globals.__TEST_RELEASE__ = true;
}

describe("mtcompat doctor and wait-ready", () => {
  it("reports play diagnostics with mtcompat metadata", async () => {
    await withFakeCdp([], async server => {
      addPlay(server);
      const result = await run(server, ["doctor"]);
      expect(result.code).toBe(0);
      expect(result.json.ok).toBe(true);
      expect(result.json.meta).toMatchObject({ profile: "mtcompat", page: "play" });
      expect(result.json.data).toMatchObject({
        runtime: { name: "mt-agent-runtime" },
        world: { id: "fake-world" },
        user: { id: "user-gm", isGM: true },
        ready: true,
      });
      expect(result.json.data.capabilities).toBeTypeOf("object");
      expect(result.json.data.page).toMatchObject({ path: "/user-files/compat/play.html" });
    });
  });

  it("keeps ok true for a non-GM play page", async () => {
    await withFakeCdp([], async server => {
      const play = addPlay(server);
      play.page.globals.game.user.isGM = false;
      const result = await run(server, ["doctor"]);
      expect(result.code).toBe(0);
      expect(result.json.ok).toBe(true);
      expect(result.json.data.user.isGM).toBe(false);
    });
  });

  it("fails fast with the boot error code", async () => {
    await withFakeCdp([], async server => {
      addPlay(server, { bootFatal: "RULESET_REQUIRED" });
      const started = Date.now();
      const result = await run(server, ["doctor"], { timeoutMs: 20000 });
      expect(Date.now() - started).toBeLessThan(5000);
      expect(result.code).toBe(1);
      expect(result.json.ok).toBe(false);
      expect(result.json.error.code).toBe("RULESET_REQUIRED");
      expect(result.json.error.details.bootErrorCode).toBe("RULESET_REQUIRED");
    });
  });

  it("reports CAPABILITY_UNAVAILABLE when the runtime is missing or broken", async () => {
    await withFakeCdp([], async server => {
      addPlay(server, { runtime: "none" }, "none");
      const none = await run(server, ["doctor", "--target-id", "none"]);
      expect(none.json.error.code).toBe("CAPABILITY_UNAVAILABLE");
    });
    await withFakeCdp([], async server => {
      addPlay(server, { runtime: "broken" }, "broken");
      const broken = await run(server, ["doctor", "--target-id", "broken"]);
      expect(broken.json.error.code).toBe("CAPABILITY_UNAVAILABLE");
    });
  });

  it("diagnoses lobby pages and rejects auth pages", async () => {
    await withFakeCdp([], async server => {
      addLobby(server);
      const result = await run(server, ["doctor"]);
      expect(result.code).toBe(0);
      expect(result.json.data).toMatchObject({
        auth: true,
        service: true,
        page: "lobby",
        fileInput: true,
      });
      expect(result.json.data.protocolVersion).toBe(6);
    });
    await withFakeCdp([], async server => {
      addAuth(server);
      const result = await run(server, ["doctor"]);
      expect(result.code).toBe(1);
      expect(result.json.error.code).toBe("LOGIN_REQUIRED");
    });
  });

  it("waits for play, tolerates non-GM and fails fast on boot errors", async () => {
    await withFakeCdp([], async server => {
      const play = addPlay(server);
      play.page.globals.game.user.isGM = false;
      const result = await run(server, ["wait-ready", "--interval", "50"]);
      expect(result.code).toBe(0);
      expect(result.json.ok).toBe(true);
    });
    await withFakeCdp([], async server => {
      addPlay(server, { bootFatal: "BOOT_ERROR" });
      const result = await run(
        server,
        ["wait-ready", "--timeout", "30", "--interval", "50"],
        { timeoutMs: 20000 }
      );
      expect(result.json.error.code).toBe("BOOT_ERROR");
    });
  });

  it("waits for lobby auth and service", async () => {
    await withFakeCdp([], async server => {
      addLobby(server);
      const result = await run(server, ["wait-ready", "--interval", "50"]);
      expect(result.code).toBe(0);
      expect(result.json.data).toMatchObject({ auth: true, service: true, page: "lobby" });
    });
    await withFakeCdp([], async server => {
      addLobby(server, false);
      const result = await run(server, ["wait-ready", "--interval", "50"]);
      expect(result.json.error.code).toBe("LOGIN_REQUIRED");
    });
  });

  it("keeps polling while the page is still booting instead of failing fast", async () => {
    await withFakeCdp([], async server => {
      const play = addPlay(server);
      play.page.globals.game.ready = false;
      setTimeout(() => { play.page.globals.game.ready = true; }, 600);
      const result = await run(server, ["wait-ready", "--timeout", "30", "--interval", "50"]);
      expect(result.code).toBe(0);
      expect(result.json.ok).toBe(true);
    });
    await withFakeCdp([], async server => {
      const play = addPlay(server, { runtime: "none" });
      const donor = fakePlayPage({ url: play.url });
      setTimeout(() => {
        play.page.globals.__MT_AGENT_RUNTIME__ = donor.globals.__MT_AGENT_RUNTIME__;
        play.page.globals.__MT_AGENT_RUNTIME_SOURCE__ = donor.globals.__MT_AGENT_RUNTIME_SOURCE__;
      }, 600);
      const result = await run(server, ["wait-ready", "--timeout", "30", "--interval", "50"]);
      expect(result.code).toBe(0);
      expect(result.json.ok).toBe(true);
      expect(result.json.data.runtime.name).toBe("mt-agent-runtime");
    });
    await withFakeCdp([], async server => {
      const play = addPlay(server);
      play.page.globals.game.ready = false;
      const result = await run(server, ["wait-ready", "--timeout", "1", "--interval", "50"]);
      expect(result.json.error.code).toBe("TARGET_TIMEOUT");
    });
  });
});

describe("mtcompat world info", () => {
  it("prints a compact projection and writes the full object", async () => {
    await withFakeCdp([], async server => {
      addPlay(server);
      const compact = await run(server, ["world-info"]);
      expect(compact.code).toBe(0);
      expect(compact.json.data.runtime.name).toBe("mt-agent-runtime");
      expect(compact.json.data.world.id).toBe("fake-world");
      expect(compact.json.data.modules).toBe(1);

      const directory = await tempDirectory();
      const out = join(directory, "world.json");
      const full = await run(server, ["world-info", "--out", out]);
      expect(full.code).toBe(0);
      expect(full.json.data.artifact.path).toBe(out);
      const saved = JSON.parse(await readFile(out, "utf8"));
      expect(saved.world.id).toBe("fake-world");
      expect(Array.isArray(saved.moduleList)).toBe(true);
    });
  });
});

describe("mtcompat actor read and edit", () => {
  it("hands off a complete readState and refuses to overwrite it", async () => {
    await withFakeCdp([], async server => {
      const play = addPlay(server);
      const directory = await tempDirectory();
      const path = join(directory, "actor-state.json");
      const read = await run(server, [
        "actor-read",
        "--actor-uuid",
        "Actor.actor-1",
        "--include",
        "items",
        "--state-out",
        path,
      ]);
      expect(read.code).toBe(0);
      expect(read.json.data.readState).toBeUndefined();
      expect(read.json.data.artifact).toMatchObject({
        path,
        bytes: expect.any(Number),
        sha256: expect.any(String),
      });
      const state = JSON.parse(await readFile(path, "utf8"));
      expect(state.actorUuid).toBe("Actor.actor-1");
      expect(state.items).toHaveLength(play.page.globals.game.actors[0].items.length);

      const again = await run(server, [
        "actor-read",
        "--actor-uuid",
        "Actor.actor-1",
        "--include",
        "items",
        "--state-out",
        path,
      ]);
      expect(again.json.error.code).toBe("OUTPUT_FILE_EXISTS");
    });
  });

  it("edits an actor through the real runtime", async () => {
    await withFakeCdp([], async server => {
      const play = addPlay(server);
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
        "abc12345-ab",
        "--yes",
      ]);
      expect(edit.code).toBe(0);
      expect(edit.json.data.status).toBe("completed");
      expect(play.page.globals.game.actors[0].name).toBe("Renamed");
      expect(edit.stdout).not.toContain("readState");
    });
  });

  it("adds current-runtime durability to stdout and the full receipt without changing verification", async () => {
    await withFakeCdp([], async server => {
      addPlay(server);
      const directory = await tempDirectory();
      const statePath = join(directory, "actor-state.json");
      const outPath = join(directory, "edit-receipt.json");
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
        JSON.stringify({ changes: { name: "Durable" } }),
        "--read-state",
        statePath,
        "--request-id",
        "durable-1",
        "--yes",
        "--out",
        outPath,
      ]);
      expect(edit.code, edit.stdout + edit.stderr).toBe(0);
      const expected = {
        status: "not-verified",
        verificationScope: "current-runtime",
      };
      expect(edit.json.data.durability).toEqual(expected);
      const saved = JSON.parse(await readFile(outPath, "utf8"));
      expect(saved.durability).toEqual(expected);
      expect(saved.verification).toEqual(edit.json.data.verification);
      expect(saved.steps).toEqual(saved.verification);
      expect(saved.verification).toContainEqual(
        expect.objectContaining({ step: "name", state: "completed" })
      );
    });
  });

  it("keeps a durability verdict supplied by the page runtime", async () => {
    await withFakeCdp([], async server => {
      const play = addPlay(server);
      const original = play.page.globals.__MT_AGENT_RUNTIME__;
      play.page.globals.__MT_AGENT_RUNTIME__ = async (
        action: string,
        args: unknown,
        options: unknown
      ) => {
        const receipt = await original(action, args, options);
        return action === "actorEdit"
          ? {
              ...receipt,
              durability: { status: "persisted", verificationScope: "new-session" },
            }
          : receipt;
      };
      const directory = await tempDirectory();
      const statePath = join(directory, "actor-state.json");
      const outPath = join(directory, "edit-receipt.json");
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
        JSON.stringify({ changes: { name: "Persisted" } }),
        "--read-state",
        statePath,
        "--request-id",
        "durable-2",
        "--yes",
        "--out",
        outPath,
      ]);
      expect(edit.code, edit.stdout + edit.stderr).toBe(0);
      const expected = { status: "persisted", verificationScope: "new-session" };
      expect(edit.json.data.durability).toEqual(expected);
      const saved = JSON.parse(await readFile(outPath, "utf8"));
      expect(saved.durability).toEqual(expected);
    });
  });

  it("validates --yes, identity, world and GM", async () => {
    await withFakeCdp([], async server => {
      const play = addPlay(server);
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
      const base = [
        "actor-edit",
        "--json",
        JSON.stringify({ changes: { name: "Renamed" } }),
        "--read-state",
        statePath,
        "--request-id",
        "abc12345-ab",
      ];

      const missingYes = await run(server, [...base, "--actor-uuid", "Actor.actor-1"]);
      expect(missingYes.json.error.code).toBe("INPUT_INVALID");

      const noGm = await run(server, [
        ...base,
        "--actor-uuid",
        "Actor.actor-1",
        "--yes",
        "--no-gm",
      ]);
      expect(noGm.json.error.code).toBe("INPUT_INVALID");

      const mismatch = await run(server, [
        ...base,
        "--actor-uuid",
        "Actor.other",
        "--yes",
      ]);
      expect(mismatch.json.error.code).toBe("READ_REF_INVALID");

      const tampered = JSON.parse(await readFile(statePath, "utf8"));
      tampered.world.id = "other-world";
      const tamperedPath = join(directory, "tampered.json");
      await writeFile(tamperedPath, JSON.stringify(tampered), "utf8");
      const worldChanged = await run(server, [
        "actor-edit",
        "--actor-uuid",
        "Actor.actor-1",
        "--json",
        JSON.stringify({ changes: { name: "Renamed" } }),
        "--read-state",
        tamperedPath,
        "--request-id",
        "abc12345-ab",
        "--yes",
      ]);
      expect(worldChanged.json.error.code).toBe("WORLD_CHANGED");

      play.page.globals.game.user.isGM = false;
      const forbidden = await run(server, [
        ...base,
        "--actor-uuid",
        "Actor.actor-1",
        "--yes",
      ]);
      expect(forbidden.json.error.code).toBe("ACTION_FORBIDDEN");
    });
  });

  it("reports JOB_INDETERMINATE with retry false when a write is dropped after dispatch", async () => {
    await withFakeCdp([], async server => {
      const play = addPlay(server);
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

      armDropAfterHandshake(play.page);
      const pending = run(server, [
        "actor-edit",
        "--actor-uuid",
        "Actor.actor-1",
        "--json",
        JSON.stringify({ changes: { name: "Dropped" } }),
        "--read-state",
        statePath,
        "--request-id",
        "abc12345-ab",
        "--yes",
      ]);
      await releaseDrop(play.page, server, "play");
      const result = await pending;
      expect(result.code).toBe(1);
      expect(result.json.ok).toBe(false);
      expect(result.json.error.code).toBe("JOB_INDETERMINATE");
      expect(result.json.error.retry).toBe(false);
    });
  });
});

describe("mtcompat prep writes", () => {
  it("rejects image-apply and invalid actor-create payloads on mtcompat", async () => {
    await withFakeCdp([], async server => {
      addPlay(server);
      const image = await run(server, ["image-apply", "--json", "{}", "--yes"]);
      expect(image.json.error.code).toBe("INPUT_INVALID");

      const create = await run(server, [
        "actor-create",
        "--json",
        "{}",
        "--request-id",
        "create1234-ab",
        "--yes",
      ]);
      expect(create.json.error.code).toBe("INPUT_INVALID");
    });
  });

  it("rejects actor-grant-items without grantable items via the real runtime", async () => {
    await withFakeCdp([], async server => {
      addPlay(server);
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
      const grant = await run(server, [
        "actor-grant-items",
        "--actor-uuid",
        "Actor.actor-1",
        "--json",
        JSON.stringify({ items: [] }),
        "--read-state",
        statePath,
        "--request-id",
        "grant1234-ab",
        "--yes",
      ]);
      expect(grant.json.error.code).toBe("READ_REF_INVALID");
    });
  });
});

describe("mtcompat protocol de-friction", () => {
  it("accepts --json-file for content-search, compendium-browse and advancement-plan", async () => {
    await withFakeCdp([], async server => {
      const play = addPlay(server);
      const directory = await tempDirectory();
      const dispatched: Record<string, Record<string, any>> = {};
      const original = play.page.globals.__MT_AGENT_RUNTIME__;
      play.page.globals.__MT_AGENT_RUNTIME__ = async (
        action: string,
        args: Record<string, any>,
        options: unknown
      ) => {
        if (action === "contentSearch") {
          dispatched.contentSearch = args;
          return { entries: [], total: 0, nextCursor: null };
        }
        if (action === "compendiumBrowse") {
          dispatched.compendiumBrowse = args;
          return { entries: [], total: 0 };
        }
        if (action === "advancementPlan") {
          dispatched.advancementPlan = args;
          return { steps: [], choices: [], actorAdvanceArgs: {} };
        }
        return original(action, args, options);
      };

      const searchFile = join(directory, "search.json");
      await writeFile(
        searchFile,
        JSON.stringify({ query: "Goblin", documentType: "Actor", scope: "world" }),
        "utf8"
      );
      const search = await run(server, ["content-search", "--json-file", searchFile]);
      expect(search.code, search.stdout + search.stderr).toBe(0);
      expect(search.json.data.total).toBe(0);
      expect(dispatched.contentSearch).toMatchObject({
        query: "Goblin",
        documentType: "Actor",
        scope: "world",
      });

      const browseFile = join(directory, "browse.json");
      await writeFile(
        browseFile,
        JSON.stringify({ type: "class", names: ["Wizard"] }),
        "utf8"
      );
      const browse = await run(server, ["compendium-browse", "--json-file", browseFile]);
      expect(browse.code, browse.stdout + browse.stderr).toBe(0);
      expect(dispatched.compendiumBrowse).toEqual({ scope: "compendium", type: "class", names: ["Wizard"] });

      const planFile = join(directory, "plan.json");
      await writeFile(
        planFile,
        JSON.stringify({ actorUuid: "Actor.actor-1", classUuid: "Compendium.dnd5e.classes.Item.x", characterLevel: 2 }),
        "utf8"
      );
      const plan = await run(server, ["advancement-plan", "--json-file", planFile]);
      expect(plan.code, plan.stdout + plan.stderr).toBe(0);
      expect(dispatched.advancementPlan).toMatchObject({
        actorUuid: "Actor.actor-1",
        characterLevel: 2,
      });

      const executeTurnFile = join(directory, "turn.json");
      await writeFile(executeTurnFile, JSON.stringify({ actionId: "a1" }), "utf8");
      const executeTurn = await run(server, [
        "execute-turn",
        "--json-file",
        executeTurnFile,
        "--yes",
      ]);
      expect(executeTurn.json.error?.code).not.toBe("INPUT_INVALID");
    });
  });

  it("accepts the compendium-browse type alias on content-search and normalizes it to documentType", async () => {
    await withFakeCdp([], async server => {
      const play = addPlay(server);
      const dispatched: Array<Record<string, any>> = [];
      const original = play.page.globals.__MT_AGENT_RUNTIME__;
      play.page.globals.__MT_AGENT_RUNTIME__ = async (
        action: string,
        args: Record<string, any>,
        options: unknown
      ) => {
        if (action === "contentSearch") {
          dispatched.push(args);
          return { entries: [], total: 0, nextCursor: null };
        }
        return original(action, args, options);
      };

      for (const type of ["Actor", "item", "scene", "journal", "JournalEntry", "table", "RollTable", "Monster"]) {
        const result = await run(server, [
          "content-search",
          "--json",
          JSON.stringify({ query: "x", scope: "world", type }),
        ]);
        expect(result.code, result.stdout + result.stderr).toBe(0);
      }
      expect(dispatched.map(args => args.documentType)).toEqual([
        "Actor",
        "Item",
        "Scene",
        "JournalEntry",
        "JournalEntry",
        "RollTable",
        "RollTable",
        "Monster",
      ]);
      for (const args of dispatched) expect(args).not.toHaveProperty("type");

      // An explicit documentType wins and is forwarded unchanged.
      const explicit = await run(server, [
        "content-search",
        "--json",
        JSON.stringify({ query: "x", scope: "world", documentType: "Scene", type: "Actor" }),
      ]);
      expect(explicit.code).toBe(0);
      expect(dispatched[dispatched.length - 1]).toMatchObject({
        documentType: "Scene",
        type: "Actor",
      });
    });
  });

  it("accepts --script-file on page-eval", async () => {
    await withFakeCdp([], async server => {
      addPlay(server);
      const directory = await tempDirectory();
      const script = join(directory, "probe.js");
      await writeFile(script, `return { value: 7 };\n`, "utf8");

      const result = await run(server, ["page-eval", "--script-file", script, "--yes"]);
      expect(result.code, result.stdout + result.stderr).toBe(0);
      expect(result.json.data).toMatchObject({ status: "completed", value: { value: 7 } });

      const missing = await run(server, ["page-eval", "--yes"]);
      expect(missing.json.error.code).toBe("INPUT_INVALID");
    });
  });

  it("auto-generates --request-id on mtcompat writes", async () => {
    await withFakeCdp([], async server => {
      const play = addPlay(server);
      const seen: string[] = [];
      const original = play.page.globals.__MT_AGENT_RUNTIME__;
      play.page.globals.__MT_AGENT_RUNTIME__ = async (
        action: string,
        args: Record<string, any>,
        options: unknown
      ) => {
        if (action === "actorEdit") {
          seen.push(String(args.requestId));
          return { status: "completed", steps: [], verification: [], warnings: [] };
        }
        return original(action, args, options);
      };
      await run(server, ["actor-read", "--actor-uuid", "Actor.actor-1", "--include", "items"]);

      const readRef = (
        await run(server, ["actor-read", "--actor-uuid", "Actor.actor-1"])
      ).json.data.readRef;
      const edit = await run(server, [
        "actor-edit",
        "--actor-uuid",
        "Actor.actor-1",
        "--json",
        JSON.stringify({ changes: { name: "Auto" } }),
        "--read-ref",
        readRef,
        "--yes",
      ]);
      expect(edit.code, edit.stdout + edit.stderr).toBe(0);
      expect(seen[0]).toMatch(/^cli-[0-9a-f-]{36}$/);

      const invalid = await run(server, [
        "actor-edit",
        "--actor-uuid",
        "Actor.actor-1",
        "--json",
        JSON.stringify({ changes: { name: "Auto" } }),
        "--read-ref",
        readRef,
        "--request-id",
        "short",
        "--yes",
      ]);
      expect(invalid.json.error.code).toBe("INPUT_INVALID");
    });
  });

  it("hands off readState through the in-page readRef cache without --state-out", async () => {
    await withFakeCdp([], async server => {
      const play = addPlay(server);

      const read = await run(server, [
        "actor-read",
        "--actor-uuid",
        "Actor.actor-1",
        "--include",
        "items",
      ]);
      expect(read.code, read.stdout + read.stderr).toBe(0);
      expect(read.json.data.readState).toBeUndefined();
      expect(read.stdout).not.toContain("readState");
      const readRef = read.json.data.readRef;
      expect(readRef).toMatch(/^rr-[0-9a-f]{12}$/);
      expect(Array.isArray(play.page.globals.__ARCANE_CLI_READ_REFS__)).toBe(true);
      expect(play.page.globals.__ARCANE_CLI_READ_REFS__[0].readRef).toBe(readRef);

      // Explicit --read-ref.
      const withRef = await run(server, [
        "actor-edit",
        "--actor-uuid",
        "Actor.actor-1",
        "--json",
        JSON.stringify({ changes: { name: "Via Ref" } }),
        "--read-ref",
        readRef,
        "--yes",
      ]);
      expect(withRef.code, withRef.stdout + withRef.stderr).toBe(0);
      expect(withRef.json.data.status).toBe("completed");
      expect(play.page.globals.game.actors[0].name).toBe("Via Ref");

      // Post-write: the consumed readRef and Actor.actor-1's stale cache entry are evicted.
      const staleReuse = await run(server, [
        "actor-edit",
        "--actor-uuid",
        "Actor.actor-1",
        "--json",
        JSON.stringify({ changes: { name: "Stale Reuse" } }),
        "--read-ref",
        readRef,
        "--yes",
      ]);
      expect(staleReuse.json.error.code).toBe("READ_REF_INVALID");

      const staleImplicit = await run(server, [
        "actor-edit",
        "--actor-uuid",
        "Actor.actor-1",
        "--json",
        JSON.stringify({ changes: { name: "Stale Implicit" } }),
        "--yes",
      ]);
      expect(staleImplicit.json.error.code).toBe("INPUT_INVALID");

      // A fresh read refreshes the page cache; then no flag reuses the most
      // recent matching entry from the page cache.
      const secondRead = await run(server, ["actor-read", "--actor-uuid", "Actor.actor-1"]);
      expect(secondRead.code, secondRead.stdout + secondRead.stderr).toBe(0);
      expect(secondRead.json.data.readRef).toMatch(/^rr-[0-9a-f]{12}$/);
      const implicit = await run(server, [
        "actor-edit",
        "--actor-uuid",
        "Actor.actor-1",
        "--json",
        JSON.stringify({ changes: { name: "Via Page Cache" } }),
        "--yes",
      ]);
      expect(implicit.code, implicit.stdout + implicit.stderr).toBe(0);
      expect(play.page.globals.game.actors[0].name).toBe("Via Page Cache");

      // Unknown ref -> READ_REF_INVALID; wrong actor -> READ_REF_INVALID (without evicting!); cold page -> INPUT_INVALID.
      const unknownRef = await run(server, [
        "actor-edit",
        "--actor-uuid",
        "Actor.actor-1",
        "--json",
        JSON.stringify({ changes: { name: "No" } }),
        "--read-ref",
        "rr-000000000000",
        "--yes",
      ]);
      expect(unknownRef.json.error.code).toBe("READ_REF_INVALID");

      const thirdRead = await run(server, ["actor-read", "--actor-uuid", "Actor.actor-1"]);
      const thirdRef = thirdRead.json.data.readRef;
      const wrongActor = await run(server, [
        "actor-edit",
        "--actor-uuid",
        "Actor.other-1",
        "--json",
        JSON.stringify({ changes: { name: "No" } }),
        "--read-ref",
        thirdRef,
        "--yes",
      ]);
      expect(wrongActor.json.error.code).toBe("READ_REF_INVALID");

      // Pre-dispatch validation failure did NOT evict thirdRef.
      const stillValid = await run(server, [
        "actor-edit",
        "--actor-uuid",
        "Actor.actor-1",
        "--json",
        JSON.stringify({ changes: { name: "Still Valid" } }),
        "--read-ref",
        thirdRef,
        "--yes",
      ]);
      expect(stillValid.code, stillValid.stdout + stillValid.stderr).toBe(0);
      expect(play.page.globals.game.actors[0].name).toBe("Still Valid");

      // Cold page (already evicted after stillValid) rejects implicit write with INPUT_INVALID.
      const cold = await run(server, [
        "actor-edit",
        "--actor-uuid",
        "Actor.actor-1",
        "--json",
        JSON.stringify({ changes: { name: "Cold" } }),
        "--yes",
      ]);
      expect(cold.json.error.code).toBe("INPUT_INVALID");
    });
  });

  it("omits readRef without opening a second connection when stashing fails on mtcompat", async () => {
    await withFakeCdp([], async server => {
      const play = addPlay(server);
      Object.defineProperty(play.page.globals, "__ARCANE_CLI_READ_REFS__", {
        configurable: true,
        get() {
          return [];
        },
        set() {
          throw new Error("cache blocked");
        },
      });
      play.page.globals.__ARCANE_CLI_RPC__ = 0;

      const read = await run(server, ["actor-read", "--actor-uuid", "Actor.actor-1"]);
      expect(read.code, read.stdout + read.stderr).toBe(0);
      expect(read.json.ok).toBe(true);
      expect(read.json.data).not.toHaveProperty("readRef");
      // adoptRuntime increments __ARCANE_CLI_RPC__ once per withAdopted session.
      expect(play.page.globals.__ARCANE_CLI_RPC__).toBe(1);
    });
  });

  it("hands off scene readState through the in-page readRef cache for scene-apply and scene-import", async () => {
    await withFakeCdp([], async server => {
      const directory = await tempDirectory();
      await writeFile(join(directory, "scene.json"), JSON.stringify({ name: "Imported" }), "utf8");
      const play = addPlay(server);
      const original = play.page.globals.__MT_AGENT_RUNTIME__;
      play.page.globals.__MT_AGENT_RUNTIME__ = async (
        action: string,
        args: Record<string, any>,
        options: unknown
      ) => {
        if (action === "sceneImport") {
          play.page.globals.__LAST_SCENE_IMPORT__ = args;
          return {
            status: "completed",
            sceneUuid: args.operation === "create" ? "Scene.imported-1" : args.sceneUuid,
            format: args.sourceFormat,
            dataPath: args.background?.dataPath ?? null,
            steps: [{ step: "import-scene-json", state: "completed" }],
            verification: [{ name: "Imported" }],
            warnings: [],
          };
        }
        return original(action, args, options);
      };

      const read = await run(server, ["scene-read", "--scene-uuid", "Scene.scene-1", "--include", "tokens"]);
      expect(read.code, read.stdout + read.stderr).toBe(0);
      expect(read.stdout).not.toContain("readState");
      const readRef = read.json.data.readRef;
      expect(readRef).toMatch(/^rr-[0-9a-f]{12}$/);

      const apply = await run(server, [
        "scene-apply",
        "--json",
        JSON.stringify({
          operation: "update",
          sceneUuid: "Scene.scene-1",
          scene: { name: "Renamed Via Ref" },
        }),
        "--read-ref",
        readRef,
        "--yes",
      ]);
      expect(apply.code, apply.stdout + apply.stderr).toBe(0);
      expect(play.page.globals.game.scenes[0].name).toBe("Renamed Via Ref");

      // Reusing the pre-apply readRef is rejected because scene-apply invalidated Scene.scene-1's cache.
      const staleImport = await run(
        server,
        [
          "scene-import",
          "--json",
          JSON.stringify({ operation: "update", sourcePath: "scene.json", sceneUuid: "Scene.scene-1" }),
          "--read-ref",
          readRef,
          "--yes",
        ],
        { cwd: directory }
      );
      expect(staleImport.json.error.code).toBe("READ_REF_INVALID");

      const reread = await run(server, ["scene-read", "--scene-uuid", "Scene.scene-1", "--include", "tokens"]);
      expect(reread.code, reread.stdout + reread.stderr).toBe(0);
      const freshRef = reread.json.data.readRef;

      const imported = await run(
        server,
        [
          "scene-import",
          "--json",
          JSON.stringify({ operation: "update", sourcePath: "scene.json", sceneUuid: "Scene.scene-1" }),
          "--read-ref",
          freshRef,
          "--yes",
        ],
        { cwd: directory }
      );
      expect(imported.code, imported.stdout + imported.stderr).toBe(0);
      expect(imported.json.data.status).toBe("completed");
      expect(play.page.globals.__LAST_SCENE_IMPORT__.readState).toMatchObject({
        sceneUuid: "Scene.scene-1",
      });
      expect(play.page.globals.__ARCANE_CLI_READ_REFS__).toHaveLength(0);
    });
  });

  it("scopes in-page readRefs by world and evicts them on partial write errors after dispatch", async () => {
    await withFakeCdp([], async server => {
      const play = addPlay(server);

      // Foreign-world entry in page cache must not satisfy implicit lookup or explicit --read-ref.
      play.page.globals.__ARCANE_CLI_READ_REFS__ = [
        {
          readRef: "rr-otherworld01",
          actorUuid: "Actor.actor-1",
          sceneUuid: null,
          world: { origin: server.origin, id: "other-world" },
          readState: {
            actorUuid: "Actor.actor-1",
            world: { origin: server.origin, id: "other-world" },
            fields: { name: "Fake Actor" },
            include: [],
          },
          savedAt: Date.now(),
        },
      ];

      const implicitForeign = await run(server, [
        "actor-edit",
        "--actor-uuid",
        "Actor.actor-1",
        "--json",
        JSON.stringify({ changes: { name: "Blocked" } }),
        "--yes",
      ]);
      expect(implicitForeign.json.error.code).toBe("INPUT_INVALID");

      const explicitForeign = await run(server, [
        "actor-edit",
        "--actor-uuid",
        "Actor.actor-1",
        "--json",
        JSON.stringify({ changes: { name: "Blocked" } }),
        "--read-ref",
        "rr-otherworld01",
        "--yes",
      ]);
      expect(explicitForeign.json.error.code).toBe("WORLD_CHANGED");

      // Partial runtime write error after dispatch evicts the active world's cached readRef.
      const read = await run(server, ["actor-read", "--actor-uuid", "Actor.actor-1"]);
      const activeRef = read.json.data.readRef;
      expect(activeRef).toMatch(/^rr-[0-9a-f]{12}$/);

      const original = play.page.globals.__MT_AGENT_RUNTIME__;
      play.page.globals.__MT_AGENT_RUNTIME__ = async (
        action: string,
        args: Record<string, any>,
        options: unknown
      ) => {
        if (action === "actorEdit") {
          return {
            status: "partial",
            code: "PARTIAL_WRITE",
            message: "Actor partially mutated",
          };
        }
        return original(action, args, options);
      };

      const partial = await run(server, [
        "actor-edit",
        "--actor-uuid",
        "Actor.actor-1",
        "--json",
        JSON.stringify({ changes: { name: "Partial" } }),
        "--read-ref",
        activeRef,
        "--yes",
      ]);
      expect(partial.code).toBe(1);
      expect(partial.json.error.code).toBe("PARTIAL_WRITE");
      expect(partial.json.error.retry).toBe(false);
      expect(
        play.page.globals.__ARCANE_CLI_READ_REFS__.some((entry: any) => entry.readRef === activeRef)
      ).toBe(false);
    });
  });
});

describe("mtcompat builder-source-attach", () => {
  const plan = {
    campaignId: "camp-1",
    packIds: ["user.homebrew.module.items"],
    packCount: 1,
    dump: {
      kind: "module",
      moduleId: "homebrew-starforged",
      title: "铸星武士",
      version: "1.0.0",
      files: { "module.json": "{}" },
    },
  };
  const baseJson = JSON.stringify({
    sourceUuids: ["Item.starforged-1"],
    title: "铸星武士",
    moduleId: "homebrew-starforged",
  });

  it("plans on play, imports via the lobby, attaches packs and returns to play", async () => {
    await withFakeCdp([], async server => {
      const play = addPlay(server);
      const lobbyUrl = `${server.origin}/user-files/compat/lobby.html`;
      const lobbyPage = fakeLobbyPage({ url: lobbyUrl });
      const lobbyPageState = lobbyPage.globals;
      const lobbyService = lobbyPageState.__MT_LOBBY_SERVICE__;
      const realLobbyService = lobbyService;
      lobbyService.lobbyImportStatus = async (args: Record<string, any>) => ({
        jobId: String(args?.jobId ?? "job-77"),
        preparationId: "prep-1",
        kind: "module",
        phase: "succeeded",
        status: "succeeded",
        terminal: true,
        plan: null,
        progress: { done: 1, total: 1, currentName: null },
        currentItem: null,
        failureCount: 0,
        failures: [],
        warnings: [],
        error: null,
        cleanup: null,
        report: { kind: "module", succeeded: 1, failed: 0, packIds: ["user.homebrew.module.items"] },
        startedAt: Date.now() - 10,
        endedAt: Date.now(),
        elapsedMs: 10,
      });
      lobbyService.builderSourceImportStart = async (args: Record<string, any>) => {
        lobbyService.__calls.push({ action: "builderSourceImportStart", args });
        lobbyService.__builderDump = args.dump;
        return {
          jobId: "job-77",
          packIds: ["user.homebrew.module.items"],
          campaignId: "camp-1",
        };
      };
      void realLobbyService;

      play.page.globals.__MT_AUTH__ = { access_token: "x" };
      play.page.globals.__MT_LOBBY_SERVICE__ = { version: 6, protocolVersion: 6, dispatch: () => undefined };
      const originalRuntime = play.page.globals.__MT_AGENT_RUNTIME__;
      play.page.globals.__MT_AGENT_RUNTIME__ = async (
        action: string,
        args: unknown,
        options: unknown
      ) => {
        if (action === "builderSourcePlan") {
          play.page.globals.__LAST_BUILDER_PLAN_ARGS__ = args;
          return { status: "completed", plan };
        }
        return originalRuntime(action, args, options);
      };
      play.page.globals.__MT_PLAY_EXIT__ = {
        version: 1,
        async navigateToLobby() {
          // Simulate the real page swap: the target's page becomes the lobby page.
          const target = server.targets.find(entry => entry.id === "play")!;
          target.page = lobbyPage;
          server.navigate("play", lobbyUrl);
          return {
            status: "completed",
            from: { path: "/user-files/compat/play.html", campaignId: "c1" },
            to: { path: "/user-files/compat/lobby.html" },
            returnPlayUrl: play.url,
          };
        },
      };

      // Restore the play page when the CLI navigates back at the end.
      let playPageRestored = false;
      const lobbySetUrl = lobbyPage.setUrl.bind(lobbyPage);
      lobbyPage.setUrl = (url: string): void => {
        lobbySetUrl(url);
        const target = server.targets.find(entry => entry.id === "play")!;
        if (url === play.url && target.page !== play.page) {
          target.page = play.page;
          playPageRestored = true;
        }
      };

      const result = await run(
        server,
        ["builder-source-attach", "--json", baseJson, "--yes"],
        { timeoutMs: 30000 }
      );
      expect(result.code, result.stdout + result.stderr).toBe(0);
      expect(result.json.data).toMatchObject({
        status: "completed",
        profile: "mtcompat",
        jobId: "job-77",
        packIds: ["user.homebrew.module.items"],
      });
      expect(result.json.data.plan).toMatchObject({ campaignId: "camp-1" });
      expect(result.stdout).not.toContain("dump");
      expect(play.page.globals.__LAST_BUILDER_PLAN_ARGS__).toEqual({
        sourceUuids: ["Item.starforged-1"],
        moduleId: "homebrew-starforged",
        title: "铸星武士",
      });
      expect(lobbyService.__getCalls("builderSourceImportStart")).toHaveLength(1);
      expect(lobbyService.__getCalls("lobbyCampaignPacksUpdate")).toHaveLength(1);
      expect(lobbyService.__builderDump).toMatchObject({
        kind: "module",
        moduleId: "homebrew-starforged",
        title: "铸星武士",
      });
      const updateArgs = lobbyService.__getCalls("lobbyCampaignPacksUpdate")[0].args as Record<string, any>;
      expect(updateArgs).toMatchObject({
        campaignId: "camp-1",
        add: ["user.homebrew.module.items"],
        remove: [],
      });
      const target = server.targets.find(entry => entry.id === "play")!;
      expect(target.page).toBe(play.page);
      expect(playPageRestored).toBe(true);
      expect(target.url).toBe(play.url);
    });
  });

  it("dry-run prints only the plan and never navigates", async () => {
    await withFakeCdp([], async server => {
      const play = addPlay(server);
      const originalRuntime = play.page.globals.__MT_AGENT_RUNTIME__;
      play.page.globals.__MT_AGENT_RUNTIME__ = async (
        action: string,
        args: unknown,
        options: unknown
      ) => {
        if (action === "builderSourcePlan") {
          return { status: "completed", plan };
        }
        return originalRuntime(action, args, options);
      };
      let navigated = false;
      play.page.globals.__MT_PLAY_EXIT__ = {
        version: 1,
        async navigateToLobby() {
          navigated = true;
          return { status: "completed" };
        },
      };

      const result = await run(server, ["builder-source-attach", "--json", baseJson, "--dry-run"]);
      expect(result.code, result.stdout + result.stderr).toBe(0);
      expect(result.json.data).toEqual({
        status: "completed",
        dryRun: true,
        profile: "mtcompat",
        plan: {
          campaignId: "camp-1",
          packIds: ["user.homebrew.module.items"],
          packCount: 1,
        },
      });
      expect(result.stdout).not.toContain("dump");
      expect(navigated).toBe(false);
      expect(server.targets.find(entry => entry.id === "play")?.url).toBe(play.url);
    });
  });

  it("validates input and write guards", async () => {
    await withFakeCdp([], async server => {
      addPlay(server);
      const invalid = await run(server, [
        "builder-source-attach",
        "--json",
        JSON.stringify({ sourceUuids: ["Actor.nope"] }),
        "--dry-run",
      ]);
      expect(invalid.json.error.code).toBe("INPUT_INVALID");

      const tooMany = await run(server, [
        "builder-source-attach",
        "--json",
        JSON.stringify({ sourceUuids: Array.from({ length: 21 }, (_, i) => `Item.item-${i}`) }),
        "--dry-run",
      ]);
      expect(tooMany.json.error.code).toBe("INPUT_INVALID");

      const noYes = await run(server, ["builder-source-attach", "--json", baseJson]);
      expect(noYes.json.error.code).toBe("INPUT_INVALID");

      const noGm = await run(server, [
        "builder-source-attach",
        "--json",
        baseJson,
        "--yes",
        "--no-gm",
      ]);
      expect(noGm.json.error.code).toBe("INPUT_INVALID");

      const both = await run(server, [
        "builder-source-attach",
        "--json",
        baseJson,
        "--yes",
        "--dry-run",
      ]);
      expect(both.json.error.code).toBe("INPUT_INVALID");
    });
  });

  it("rejects a planner rejection with its code", async () => {
    await withFakeCdp([], async server => {
      const play = addPlay(server);
      const originalRuntime = play.page.globals.__MT_AGENT_RUNTIME__;
      play.page.globals.__MT_AGENT_RUNTIME__ = async (
        action: string,
        args: unknown,
        options: unknown
      ) => {
        if (action === "builderSourcePlan") {
          return { status: "rejected", code: "ITEM_NOT_FOUND", message: "Item missing" };
        }
        return originalRuntime(action, args, options);
      };
      const result = await run(server, ["builder-source-attach", "--json", baseJson, "--yes"]);
      expect(result.code).toBe(1);
      expect(result.json.error.code).toBe("ITEM_NOT_FOUND");
    });
  });
});

describe("schema --help footers", () => {
  for (const [name, expected] of [
    ["content-search", '"documentType"'],
    ["compendium-browse", '"type"'],
    ["advancement-plan", '"characterLevel"'],
    ["actor-create", '"source"'],
    ["actor-read", '"actorUuid"'],
    ["actor-edit", '"changes"'],
    ["actor-grant-items", '"items"'],
    ["actor-advance", '"choices"'],
    ["scene-read", '"sceneUuid"'],
    ["scene-apply", '"operation"'],
    ["conditions-set", '"conditions"'],
    ["image-apply", '"sourcePath"'],
    ["scene-import", '"sourcePath"'],
    ["page-eval", "--script-file"],
    ["builder-source-attach", '"sourceUuids"'],
  ] as const) {
    it(`${name} --help prints JSON schema examples and a PowerShell-safe --json-file line`, async () => {
      await withFakeCdp([], async server => {
        const result = await run(server, [name, "--help"]);
        expect(result.code).toBe(0);
        expect(result.stdout).toContain(expected);
        expect(result.stdout).toContain("--json-file payload.json");
      });
    });
  }
});

describe("mtcompat scene read and apply", () => {
  it("updates a scene through the real runtime with a readState guard", async () => {
    await withFakeCdp([], async server => {
      const play = addPlay(server);
      const directory = await tempDirectory();
      const statePath = join(directory, "scene-state.json");
      const read = await run(server, [
        "scene-read",
        "--scene-uuid",
        "Scene.scene-1",
        "--include",
        "tokens",
        "--state-out",
        statePath,
      ]);
      expect(read.code).toBe(0);
      expect(read.json.data.readState).toBeUndefined();
      const state = JSON.parse(await readFile(statePath, "utf8"));
      expect(state.sceneUuid).toBe("Scene.scene-1");
      expect(state.tokens).toHaveLength(1);

      const apply = await run(server, [
        "scene-apply",
        "--json",
        JSON.stringify({
          operation: "update",
          sceneUuid: "Scene.scene-1",
          scene: { name: "Renamed Scene" },
        }),
        "--read-state",
        statePath,
        "--request-id",
        "scene12345-ab",
        "--yes",
      ]);
      expect(apply.code).toBe(0);
      expect(apply.json.data.status).toBe("completed");
      expect(play.page.globals.game.scenes[0].name).toBe("Renamed Scene");
    });
  });
});

describe("mtcompat contexts", () => {
  it("projects static and play contexts with actions and pagination", async () => {
    await withFakeCdp([], async server => {
      addPlay(server);
      const staticResult = await run(server, ["static-context", "--limit", "1"]);
      expect(staticResult.code).toBe(0);
      expect(staticResult.json.meta.action).toBe("staticContext");
      expect(staticResult.json.data.schema).toBe("arcane.play.v1");
      expect(staticResult.json.data.total).toBeGreaterThanOrEqual(1);
      expect(staticResult.json.data.limit).toBe(1);
      expect(staticResult.json.data.actions[0]).toMatchObject({
        tokenUuid: "Scene.scene-1.Token.token-1",
        id: expect.any(String),
        actionRef: expect.any(String),
        resolution: "auto",
        available: true,
      });
      expect(staticResult.json.data.nextOffset).toBeNull();

      const filtered = await run(server, [
        "static-context",
        "--token-uuid",
        "Scene.scene-1.Token.token-1",
        "--action-query",
        "strike",
      ]);
      expect(filtered.json.data.total).toBe(1);
      expect(filtered.json.data.actions[0].name).toContain("Strike");

      const none = await run(server, [
        "static-context",
        "--token-uuid",
        "Scene.scene-1.Token.other",
      ]);
      expect(none.json.data.total).toBe(0);
      expect(none.json.data.actions).toEqual([]);

      const offset = await run(server, ["static-context", "--offset", "1"]);
      expect(offset.json.data.offset).toBe(1);
      expect(offset.json.data.actions).toEqual([]);
      expect(offset.json.data.nextOffset).toBeNull();

      const playResult = await run(server, ["play-context"]);
      expect(playResult.code).toBe(0);
      expect(playResult.json.data.staticContextValid).toBe(true);
      expect(playResult.json.meta.action).toBe("playContext");

      const operation = await run(server, ["play-context", "--view", "operation"]);
      expect(operation.json.error.code).toBe("INPUT_INVALID");
    });
  });

  it("writes the complete raw context to --out", async () => {
    await withFakeCdp([], async server => {
      addPlay(server);
      const directory = await tempDirectory();
      const out = join(directory, "static.json");
      const result = await run(server, ["static-context", "--out", out]);
      expect(result.code).toBe(0);
      expect(result.json.data.artifact.path).toBe(out);
      const saved = JSON.parse(await readFile(out, "utf8"));
      expect(saved.contextRef).toBeTypeOf("string");
      expect(saved.combatants[0].static).toBeDefined();
    });
  });
});

describe("mtcompat execute-action", () => {
  it("resolves through static and play context and dispatches executeAction", async () => {
    await withFakeCdp([], async server => {
      const play = addPlay(server);
      const staticResult = await run(server, ["static-context"]);
      const actionRef = staticResult.json.data.actions[0].actionRef;

      const original = play.page.globals.__MT_AGENT_RUNTIME__;
      play.page.globals.__MT_AGENT_RUNTIME__ = async (
        action: string,
        args: unknown,
        options: unknown
      ) => {
        if (action === "executeAction") {
          play.page.globals.__LAST_EXECUTE_ACTION__ = args;
          return {
            status: "completed",
            steps: [{ step: "execute", state: "completed" }],
            verification: [],
            warnings: [],
          };
        }
        return original(action, args, options);
      };

      const result = await run(server, [
        "execute-action",
        "--action-ref",
        actionRef,
        "--yes",
      ]);
      expect(result.code).toBe(0);
      expect(result.json.data.status).toBe("completed");
      const injected = play.page.globals.__LAST_EXECUTE_ACTION__;
      expect(injected.world).toEqual({
        origin: server.origin,
        id: "fake-world",
      });
      expect(injected.contextRef).toBeTypeOf("string");
      expect(injected.turn).toBeNull();
      expect(injected.resolvedActions).toHaveLength(1);
      expect(injected.resolvedActions[0]).toMatchObject({
        actionRef,
        actionId: expect.any(String),
        sourceTokenUuid: "Scene.scene-1.Token.token-1",
        actorUuid: "Actor.actor-1",
        itemId: "item-1",
        activityId: "activity-1",
      });
    });
  });

  it("rejects unknown references and missing --yes", async () => {
    await withFakeCdp([], async server => {
      addPlay(server);
      const unknown = await run(server, [
        "execute-action",
        "--action-ref",
        "play:v1:missing",
        "--yes",
      ]);
      expect(unknown.json.error.code).toBe("ACTION_REFERENCE_UNKNOWN");

      const staticResult = await run(server, ["static-context"]);
      const actionRef = staticResult.json.data.actions[0].actionRef;
      const noYes = await run(server, ["execute-action", "--action-ref", actionRef]);
      expect(noYes.json.error.code).toBe("INPUT_INVALID");
    });
  });
});

describe("mtcompat conditions-set", () => {
  it("dispatches explicit selectors with an empty selection snapshot", async () => {
    await withFakeCdp([], async server => {
      const play = addPlay(server);
      const original = play.page.globals.__MT_AGENT_RUNTIME__;
      play.page.globals.__MT_AGENT_RUNTIME__ = async (
        action: string,
        args: unknown,
        options: unknown
      ) => {
        if (action === "conditionsSet") {
          play.page.globals.__LAST_CONDITIONS_SET__ = args;
          return {
            status: "completed",
            steps: [{ step: "condition", state: "completed" }],
            verification: [],
            warnings: [],
          };
        }
        return original(action, args, options);
      };

      const result = await run(server, [
        "conditions-set",
        "--mode",
        "prep",
        "--json",
        JSON.stringify({
          targets: [{ kind: "actor", actorUuid: "Actor.actor-1" }],
          conditions: [{ key: "prone", active: true }],
        }),
        "--yes",
      ]);
      expect(result.code).toBe(0);
      const injected = play.page.globals.__LAST_CONDITIONS_SET__;
      expect(injected.mode).toBe("prep");
      expect(injected.selectedTokenUuids).toEqual([]);
      expect(injected.world.id).toBe("fake-world");
    });
  });

  it("rejects selected targets, missing mode and unsupported conditions", async () => {
    await withFakeCdp([], async server => {
      addPlay(server);
      const selected = await run(server, [
        "conditions-set",
        "--mode",
        "prep",
        "--json",
        JSON.stringify({
          targets: [{ kind: "selected" }],
          conditions: [{ key: "prone", active: true }],
        }),
        "--yes",
      ]);
      expect(selected.json.error.code).toBe("INPUT_INVALID");

      const noMode = await run(server, [
        "conditions-set",
        "--json",
        JSON.stringify({
          targets: [{ kind: "actor", actorUuid: "Actor.actor-1" }],
          conditions: [{ key: "prone", active: true }],
        }),
        "--yes",
      ]);
      expect(noMode.json.error.code).toBe("INPUT_INVALID");

      const unsupported = await run(server, [
        "conditions-set",
        "--mode",
        "prep",
        "--json",
        JSON.stringify({
          targets: [{ kind: "actor", actorUuid: "Actor.actor-1" }],
          conditions: [{ key: "not-a-condition", active: true }],
        }),
        "--yes",
      ]);
      expect(unsupported.json.error.code).toBe("CONDITION_UNSUPPORTED");
    });
  });
});

describe("mtcompat page-eval", () => {
  it("completes with redacted values", async () => {
    await withFakeCdp([], async server => {
      addPlay(server);
      const directory = await tempDirectory();
      const marker = "SECRET_SCRIPT_MARKER_9f3c";
      const script = join(directory, "script.js");
      await writeFile(
        script,
        `const marker = "${marker}";\nreturn { value: 42, nested: { accessToken: "x" } };\n`,
        "utf8"
      );
      const result = await run(server, ["page-eval", "--script", `@${script}`, "--yes"]);
      expect(result.code).toBe(0);
      expect(result.json.data.status).toBe("completed");
      expect(result.json.data.touched).toEqual([]);
      expect(result.json.data.missing).toEqual([]);
      expect(result.json.data.value).toEqual({
        value: 42,
        nested: { accessToken: "[REDACTED]" },
      });
      expect(result.stdout).not.toContain(marker);
      expect(result.stderr).not.toContain(marker);
    });
  });

  it("maps rejected scripts to their runtime error code", async () => {
    await withFakeCdp([], async server => {
      addPlay(server);
      const directory = await tempDirectory();
      const script = join(directory, "throw.js");
      await writeFile(script, `throw new Error("INPUT_INVALID: boom");\n`, "utf8");
      const result = await run(server, ["page-eval", "--script", `@${script}`, "--yes"]);
      expect(result.code).toBe(1);
      expect(result.json.ok).toBe(false);
      expect(result.json.error.code).toBe("INPUT_INVALID");
    });
  });

  it("rejects large results without --out and writes them with --out", async () => {
    await withFakeCdp([], async server => {
      addPlay(server);
      const directory = await tempDirectory();
      const script = join(directory, "large.js");
      await writeFile(script, `return "x".repeat(40000);\n`, "utf8");

      const large = await run(server, ["page-eval", "--script", `@${script}`, "--yes"]);
      expect(large.code).toBe(1);
      expect(large.json.error.code).toBe("OUTPUT_TOO_LARGE");

      const out = join(directory, "result.json");
      const saved = await run(server, [
        "page-eval",
        "--script",
        `@${script}`,
        "--yes",
        "--out",
        out,
      ]);
      expect(saved.code).toBe(0);
      expect(saved.json.data.artifact.path).toBe(out);
      const receipt = JSON.parse(await readFile(out, "utf8"));
      expect(receipt.value).toHaveLength(40000);
    });
  });

  it("reports JOB_INDETERMINATE when the dispatch is dropped", async () => {
    await withFakeCdp([], async server => {
      const play = addPlay(server);
      const directory = await tempDirectory();
      const script = join(directory, "script.js");
      await writeFile(script, `return 1;\n`, "utf8");

      armDropAfterHandshake(play.page);
      const pending = run(server, ["page-eval", "--script", `@${script}`, "--yes"]);
      await releaseDrop(play.page, server, "play");
      const result = await pending;
      expect(result.json.error.code).toBe("JOB_INDETERMINATE");
      expect(result.json.error.retry).toBe(false);
    });
  });

  it("enforces --yes, GM and @file scripts", async () => {
    await withFakeCdp([], async server => {
      const play = addPlay(server);
      const directory = await tempDirectory();
      const script = join(directory, "script.js");
      await writeFile(script, `return 1;\n`, "utf8");

      const noYes = await run(server, ["page-eval", "--script", `@${script}`]);
      expect(noYes.json.error.code).toBe("INPUT_INVALID");

      play.page.globals.game.user.isGM = false;
      const forbidden = await run(server, ["page-eval", "--script", `@${script}`, "--yes"]);
      expect(forbidden.json.error.code).toBe("ACTION_FORBIDDEN");

      play.page.globals.game.user.isGM = true;
      const inline = await run(server, ["page-eval", "--script", "return 1;", "--yes"]);
      expect(inline.json.error.code).toBe("INPUT_INVALID");
    });
  });
});

describe("mtcompat command routing", () => {
  it("rejects execute-turn without --yes and login on mtcompat", async () => {
    await withFakeCdp([], async server => {
      addPlay(server);
      const executeTurn = await run(server, ["execute-turn"]);
      expect(executeTurn.json.error.code).toBe("INPUT_INVALID");

      const login = await run(server, ["login"]);
      expect(login.json.error.code).toBe("LOGIN_REQUIRED");
    });
  });

  it("navigates to trusted URLs and rejects untrusted ones", async () => {
    await withFakeCdp([], async server => {
      addPlay(server);
      const url = `${server.origin}/user-files/compat/play.html?campaign=c2`;
      const result = await run(server, ["navigate", "--url", url, "--yes"]);
      expect(result.code).toBe(0);
      expect(result.json.data).toMatchObject({ status: "navigated", page: "play" });
      expect(server.targets[0]!.url).toBe(url);

      const untrusted = await run(server, [
        "navigate",
        "--url",
        "https://evil.example/user-files/compat/play.html",
        "--yes",
      ]);
      expect(untrusted.json.error.code).toBe("PROFILE_MISMATCH");

      const noYes = await run(server, ["navigate", "--url", url]);
      expect(noYes.json.error.code).toBe("INPUT_INVALID");
    });
  });
});

describe("foundry regression", () => {
  it("keeps doctor on the Foundry path for a Foundry /game page", async () => {
    await withFakeCdp([], async server => {
      const url = `http://127.0.0.1:${server.port}/game`;
      server.addTarget({
        id: "game",
        url,
        title: "Foundry",
        page: createFakePage({ kind: "other", url }),
      });
      const result = await run(server, ["doctor"], {
        env: { ARCANE_FVTT_PROFILE_OVERRIDES: "{}" },
      });
      expect(result.json.error?.code).not.toBe("CAPABILITY_UNAVAILABLE");
      expect(result.json.meta?.profile).toBeUndefined();
    });
  });
});