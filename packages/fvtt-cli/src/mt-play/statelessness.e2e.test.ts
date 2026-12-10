import { mkdir, mkdtemp, readdir, rm, writeFile } from "node:fs/promises";
import type { Dirent } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { fileURLToPath } from "node:url";
import { afterEach, describe, expect, it, vi } from "vitest";
import type { FakeCdpServer } from "../testing/fake-cdp-server.js";
import {
  fakePlayPage,
  type FakePlayPageOptions,
} from "../testing/fixtures/fake-play-page.js";
import { runCli, withFakeCdp } from "../testing/run-cli.js";

const packageDirectory = fileURLToPath(new URL("../..", import.meta.url));
const directories: string[] = [];

vi.setConfig({ testTimeout: 20000 });

function sleep(ms: number): Promise<void> {
  return new Promise(resolve => setTimeout(resolve, ms));
}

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

afterEach(async () => {
  for (const directory of directories.splice(0)) {
    await rm(directory, { recursive: true, force: true });
  }
});

function addPlay(
  server: FakeCdpServer,
  options: FakePlayPageOptions = {},
  id = "play"
) {
  const url = `${server.origin}/user-files/compat/play.html?campaign=c1`;
  const page = fakePlayPage({ url, ...options });
  server.addTarget({ id, url, title: "Arcane Play", page });
  return { url, page };
}

async function run(
  server: FakeCdpServer,
  args: string[],
  options: { cwd?: string; env?: Record<string, string> } = {}
) {
  return runCli(args, {
    port: server.port,
    cwd: options.cwd ?? packageDirectory,
    ...(options.env ? { env: options.env } : {}),
  });
}

describe("mtcompat statelessness", () => {
  it("leaves no files outside explicit artifacts across fresh processes", async () => {
    const cwd = await tempDirectory();
    const home = await tempDirectory();
    const config = await tempDirectory();
    const data = await tempDirectory();
    const cache = await tempDirectory();
    const temporary = await tempDirectory();
    await writeFile(join(cwd, "s.js"), "return 1;\n", "utf8");
    await mkdir(join(cwd, "out"));

    const env = {
      HOME: home,
      XDG_CONFIG_HOME: config,
      XDG_DATA_HOME: data,
      XDG_CACHE_HOME: cache,
      TMPDIR: temporary,
    };
    const before = {
      cwd: await listFiles(cwd),
      home: await listFiles(home),
      config: await listFiles(config),
      data: await listFiles(data),
      cache: await listFiles(cache),
      temporary: await listFiles(temporary),
    };

    await withFakeCdp([], async server => {
      const added = addPlay(server);
      const options = { cwd, env };
      expect((await run(server, ["tabs"], options)).code).toBe(0);
      expect((await run(server, ["doctor"], options)).code).toBe(0);
      expect((await run(server, ["wait-ready", "--interval", "50"], options)).code).toBe(0);
      expect((await run(server, ["world-info"], options)).code).toBe(0);
      expect((await run(server, ["static-context"], options)).code).toBe(0);

      const read = await run(
        server,
        [
          "actor-read",
          "--actor-uuid",
          "Actor.actor-1",
          "--include",
          "items",
          "--state-out",
          "out/rs.json",
        ],
        options
      );
      expect(read.code).toBe(0);
      expect(read.stdout).not.toContain("readState");
      expect(read.json.data.artifact.path).toBe("out/rs.json");
      expect(Buffer.byteLength(read.stdout, "utf8")).toBeLessThanOrEqual(32 * 1024);

      const edit = await run(
        server,
        [
          "actor-edit",
          "--actor-uuid",
          "Actor.actor-1",
          "--json",
          JSON.stringify({ changes: { name: "Stateless One" } }),
          "--read-state",
          "out/rs.json",
          "--request-id",
          "stateless-1",
          "--yes",
        ],
        options
      );
      expect(edit.code).toBe(0);
      expect(edit.json.data.status).toBe("completed");

      const second = await run(
        server,
        [
          "actor-edit",
          "--actor-uuid",
          "Actor.actor-1",
          "--json",
          JSON.stringify({ changes: { dnd5e: { hp: { value: 5 } } } }),
          "--read-state",
          "out/rs.json",
          "--request-id",
          "stateless-2",
          "--yes",
        ],
        options
      );
      expect(second.code).toBe(0);
      expect(second.json.data.status).toBe("completed");
      expect(added.page.globals.game.actors[0].name).toBe("Stateless One");
      expect(added.page.globals.game.actors[0].system.attributes.hp.value).toBe(5);

      const evaluated = await run(
        server,
        ["page-eval", "--script", "@s.js", "--yes"],
        options
      );
      expect(evaluated.code).toBe(0);
      expect(evaluated.json.data.status).toBe("completed");
    });

    const after = {
      cwd: await listFiles(cwd),
      home: await listFiles(home),
      config: await listFiles(config),
      data: await listFiles(data),
      cache: await listFiles(cache),
      temporary: await listFiles(temporary),
    };
    expect(after.cwd.filter(file => !before.cwd.includes(file))).toEqual([
      "out/rs.json",
    ]);
    expect(after.home).toEqual(before.home);
    expect(after.config).toEqual(before.config);
    expect(after.data).toEqual(before.data);
    expect(after.cache).toEqual(before.cache);
    expect(after.temporary).toEqual(before.temporary);
  });
});

describe("mtcompat readiness", () => {
  it("waits for a delayed boot and times out a page that never becomes ready", async () => {
    await withFakeCdp([], async server => {
      const added = addPlay(server, { bootDelayMs: 1500 });
      const started = Date.now();
      const ready = await run(server, ["wait-ready", "--interval", "200"]);
      expect(ready.code).toBe(0);
      expect(ready.json.ok).toBe(true);
      expect(Date.now() - started).toBeGreaterThanOrEqual(1000);
      expect(added.page.globals.game.ready).toBe(true);
    });

    await withFakeCdp([], async server => {
      addPlay(server, { bootDelayMs: 10000 });
      const timedOut = await run(server, [
        "wait-ready",
        "--timeout",
        "1",
        "--interval",
        "100",
      ]);
      expect(timedOut.code).toBe(1);
      expect(timedOut.json.error.code).toBe("TARGET_TIMEOUT");
    });

    await withFakeCdp([], async server => {
      addPlay(server, { bootDelayMs: 10000, bootFatal: "RULESET_REQUIRED" });
      const fatal = await run(server, [
        "wait-ready",
        "--timeout",
        "5",
        "--interval",
        "100",
      ]);
      expect(fatal.code).toBe(1);
      expect(fatal.json.error.code).toBe("RULESET_REQUIRED");
      expect(fatal.json.error.details.bootErrorCode).toBe("RULESET_REQUIRED");
    });
  });

  it("allows non-GM reads and rejects writes", async () => {
    await withFakeCdp([], async server => {
      const added = addPlay(server);
      added.page.globals.game.user.isGM = false;
      const directory = await tempDirectory();
      const statePath = join(directory, "actor-state.json");

      expect((await run(server, ["doctor"])).code).toBe(0);
      expect((await run(server, ["static-context"])).code).toBe(0);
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

      const edit = await run(server, [
        "actor-edit",
        "--actor-uuid",
        "Actor.actor-1",
        "--json",
        JSON.stringify({ changes: { name: "Not Allowed" } }),
        "--read-state",
        statePath,
        "--request-id",
        "nongm-abcd",
        "--yes",
      ]);
      expect(edit.code).toBe(1);
      expect(edit.json.error.code).toBe("ACTION_FORBIDDEN");
    });
  });
});

describe("mtcompat navigation", () => {
  it("rejects untrusted navigation targets", async () => {
    await withFakeCdp([], async server => {
      addPlay(server, { auth: true });
      const result = await run(server, [
        "navigate",
        "--url",
        `${server.origin}/not-a-page`,
        "--yes",
      ]);
      expect(result.code).toBe(1);
      expect(result.json.error.code).toBe("PROFILE_MISMATCH");
    });
  });

  it("requires login when a trusted lobby page has no auth", async () => {
    await withFakeCdp([], async server => {
      const added = addPlay(server);
      const actions: string[] = [];
      const original = added.page.globals.__MT_AGENT_RUNTIME__;
      added.page.globals.__MT_AGENT_RUNTIME__ = async (
        action: string,
        args: unknown,
        options: unknown
      ) => {
        actions.push(action);
        return original(action, args, options);
      };

      const result = await run(server, [
        "navigate",
        "--url",
        `${server.origin}/user-files/compat/lobby.html`,
        "--yes",
        "--timeout",
        "5",
      ]);
      expect(result.code).toBe(1);
      expect(result.json.error.code).toBe("LOGIN_REQUIRED");
      expect(actions).toEqual([]);
    });
  });

  it(
    "reports CAPABILITY_UNAVAILABLE at the deadline when the lobby service never appears",
    async () => {
      await withFakeCdp([], async server => {
        const added = addPlay(server, { auth: true });
        const actions: string[] = [];
        const original = added.page.globals.__MT_AGENT_RUNTIME__;
        added.page.globals.__MT_AGENT_RUNTIME__ = async (
          action: string,
          args: unknown,
          options: unknown
        ) => {
          actions.push(action);
          return original(action, args, options);
        };

        const result = await run(server, [
          "navigate",
          "--url",
          `${server.origin}/user-files/compat/lobby.html`,
          "--yes",
          "--timeout",
          "1",
        ]);
        expect(result.code).toBe(1);
        expect(result.json.error.code).toBe("CAPABILITY_UNAVAILABLE");
        expect(actions).toEqual([]);
      });
    }
  );
});

describe("mtcompat indeterminate dispatches", () => {
  it("reports JOB_INDETERMINATE with retry false when execute-action is dropped", async () => {
    await withFakeCdp([], async server => {
      const added = addPlay(server);
      const contexts = await run(server, ["static-context"]);
      const actionRef = contexts.json.data.actions[0].actionRef;

      const page = added.page;
      const original = page.globals.__MT_AGENT_RUNTIME__;
      let paused = false;
      page.globals.__MT_AGENT_RUNTIME__ = async (
        action: string,
        args: unknown,
        options: unknown
      ) => {
        if (action === "executeAction") {
          return {
            status: "completed",
            steps: [{ step: "execute", state: "completed" }],
            verification: [],
            warnings: [],
          };
        }
        if (action === "playContext" && !paused) {
          paused = true;
          page.globals.__TEST_PLAY_CONTEXT_PAUSED__ = true;
          while (!page.globals.__TEST_PLAY_CONTEXT_RELEASE__) {
            await new Promise(resolve => setTimeout(resolve, 5));
          }
        }
        return original(action, args, options);
      };

      const pending = run(server, [
        "execute-action",
        "--action-ref",
        actionRef,
        "--yes",
      ]);
      await waitFor(() => page.globals.__TEST_PLAY_CONTEXT_PAUSED__ === true);
      server.dropAfterNextDispatch("play");
      page.globals.__TEST_PLAY_CONTEXT_RELEASE__ = true;
      const result = await pending;
      expect(result.code).toBe(1);
      expect(result.json.error.code).toBe("JOB_INDETERMINATE");
      expect(result.json.error.retry).toBe(false);
    });
  });
});