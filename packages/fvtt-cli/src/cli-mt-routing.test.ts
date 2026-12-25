import { mkdtemp, readFile, rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { fileURLToPath } from "node:url";
import { describe, expect, it } from "vitest";
import { createFakePage } from "./testing/fake-page.js";
import { fakeFoundryPage } from "./testing/fixtures/fake-foundry-page.js";
import { FakeCdpServer } from "./testing/fake-cdp-server.js";
import { fakeLobbyPage } from "./testing/fixtures/fake-lobby-page.js";
import { fakePlayPage } from "./testing/fixtures/fake-play-page.js";
import { runCli, withFakeCdp } from "./testing/run-cli.js";

const packageDirectory = fileURLToPath(new URL("..", import.meta.url));
const screenshotBytes = Buffer.from("mtcompat-screenshot-bytes");
const screenshotData = screenshotBytes.toString("base64");

function screenshotSpec(data: string | undefined): { screenshot?: { data: string } } {
  return data ? { screenshot: { data } } : {};
}

function addPlayTarget(server: FakeCdpServer, id = "play", data?: string): string {
  const url = `${server.origin}/user-files/compat/play.html?campaign=c1`;
  server.addTarget({
    id,
    url,
    title: "Arcane Play",
    page: fakePlayPage({ url }),
    ...screenshotSpec(data),
  });
  return url;
}

function addLobbyTarget(
  server: FakeCdpServer,
  id = "lobby",
  data?: string,
  directory = "compat"
): string {
  const url = `${server.origin}/user-files/${directory}/lobby.html`;
  server.addTarget({
    id,
    url,
    title: "Arcane Lobby",
    page: fakeLobbyPage({ url }),
    ...screenshotSpec(data),
  });
  return url;
}

function addAuthTarget(server: FakeCdpServer, id = "auth", data?: string): string {
  const url = `${server.origin}/auth/realms/arcanevtt/protocol/openid-connect/auth?client_id=arcanevtt`;
  server.addTarget({
    id,
    url,
    title: "Sign in",
    page: createFakePage({ kind: "auth", url }),
    ...screenshotSpec(data),
  });
  return url;
}

function addFoundryTarget(server: FakeCdpServer, id = "game", data?: string): string {
  const url = `http://localhost:${server.port}/game`;
  server.addTarget({
    id,
    url,
    title: "Foundry",
    page: createFakePage({ kind: "other", url }),
    ...screenshotSpec(data),
  });
  return url;
}

function addFoundryWorldTarget(server: FakeCdpServer, id = "game"): string {
  const url = `http://localhost:${server.port}/game`;
  const world = fakeFoundryPage({
    url,
    actors: [{ id: "a1", name: "Goblin Scout", type: "npc" }],
    scenes: [{ _id: "s1", name: "Tavern", active: true, tokens: [] }],
  });
  server.addTarget({ id, url, title: "Foundry", page: world.page });
  return url;
}

async function withTempDir(fn: (directory: string) => Promise<void>): Promise<void> {
  const directory = await mkdtemp(join(tmpdir(), "arcanedesk-screenshot-"));
  try {
    await fn(directory);
  } finally {
    await rm(directory, { recursive: true, force: true });
  }
}

describe("cli mtcompat routing", () => {
  it("lists mtcompat play/lobby and foundry targets with profile, page and trusted fields", async () => {
    await withFakeCdp([], async server => {
      addPlayTarget(server);
      addLobbyTarget(server);
      addFoundryTarget(server);

      const result = await runCli(["tabs"], { port: server.port, cwd: packageDirectory });

      expect(result.code).toBe(0);
      const tabs = result.json.data as any[];
      expect(tabs.find(tab => tab.id === "play")).toMatchObject({
        profile: "mtcompat",
        page: "play",
        trusted: true,
        foundryCandidate: false,
        debuggable: true,
      });
      expect(tabs.find(tab => tab.id === "lobby")).toMatchObject({
        profile: "mtcompat",
        page: "lobby",
        trusted: true,
      });
      expect(tabs.find(tab => tab.id === "game")).toMatchObject({
        profile: "foundry",
        page: "game",
        trusted: false,
        foundryCandidate: true,
      });
    });
  });

  it("accepts --profile before and after the subcommand", async () => {
    await withFakeCdp([], async server => {
      addPlayTarget(server);

      const before = await runCli(["--profile", "mtcompat", "tabs"], {
        port: server.port,
        cwd: packageDirectory,
      });
      expect(before.code).toBe(0);

      const after = await runCli(["tabs", "--profile", "mtcompat"], {
        port: server.port,
        cwd: packageDirectory,
      });
      expect(after.code).toBe(0);
    });
  });

  it("exits 2 on an invalid --profile", async () => {
    await withFakeCdp([], async server => {
      addPlayTarget(server);

      const before = await runCli(["--profile", "bogus", "tabs"], {
        port: server.port,
        cwd: packageDirectory,
      });
      expect(before.code).toBe(2);
      expect(before.stderr).toContain("invalid");

      const after = await runCli(["tabs", "--profile", "bogus"], {
        port: server.port,
        cwd: packageDirectory,
      });
      expect(after.code).toBe(2);
      expect(after.stderr).toContain("invalid");
    });
  });

  it("removes deprecated v1 Foundry-only commands from the CLI surface", async () => {
    await withFakeCdp([], async server => {
      addPlayTarget(server);

      for (const removed of ["start-combat", "actor-search", "actor-get", "scene-snapshot", "debug-eval", "page-reload"]) {
        const result = await runCli([removed], {
          port: server.port,
          cwd: packageDirectory,
        });
        expect(result.code).toBe(2);
        expect(result.stderr).toContain(`unknown command '${removed}'`);
      }
    });
  });

  it("still reaches the foundry path for a foundry /game target", async () => {
    await withFakeCdp([], async server => {
      addFoundryTarget(server);

      const result = await runCli(["world-info"], {
        port: server.port,
        cwd: packageDirectory,
        env: { ARCANE_FVTT_PROFILE_OVERRIDES: "{}" },
      });

      expect(result.code).toBe(1);
      expect(result.json.error.code).not.toBe("CAPABILITY_UNAVAILABLE");
    });
  });

  it("lists multiple lobby tabs without disambiguating", async () => {
    await withFakeCdp([], async server => {
      addLobbyTarget(server, "lobby-1");
      addLobbyTarget(server, "lobby-2");

      const result = await runCli(["tabs"], { port: server.port, cwd: packageDirectory });

      expect(result.code).toBe(0);
      expect(result.json.data).toHaveLength(2);
    });
  });

  it("keeps the foundry ambiguity error for multiple /game tabs", async () => {
    await withFakeCdp([], async server => {
      addFoundryTarget(server, "game-1");
      addFoundryTarget(server, "game-2");

      const result = await runCli(["world-info"], {
        port: server.port,
        cwd: packageDirectory,
        env: { ARCANE_FVTT_PROFILE_OVERRIDES: "{}" },
      });

      expect(result.code).toBe(1);
      expect(result.json.error.code).toBe("ERR_AMBIGUOUS_FOUNDRY_TAB");
    });
  });

  it("redacts local paths from error messages", async () => {
    await withFakeCdp([], async server => {
      addPlayTarget(server);
      const missing = join(tmpdir(), `arcane-fvtt-missing-${process.pid}.json`);

      const result = await runCli(["actor-read", "--json", `@${missing}`], {
        port: server.port,
        cwd: packageDirectory,
      });

      expect(result.code).toBe(1);
      expect(result.json.error.message).toContain("[path]");
      expect(result.json.error.message).not.toContain(missing);
      expect(result.stdout).not.toContain(missing);
    });
  });

  it("reports LOGIN_REQUIRED when the requested play page sits on the Keycloak auth flow", async () => {
    await withFakeCdp([], async server => {
      const playUrl = `${server.origin}/user-files/compat/play.html?campaign=c1`;
      const authUrl = `${server.origin}/auth/realms/arcanevtt/protocol/openid-connect/auth?client_id=arcanevtt`;
      server.addTarget({ id: "auth", url: authUrl, title: "Sign in", page: createFakePage({ kind: "auth", url: authUrl }) });

      const doctor = await runCli(["doctor", "--target-url", playUrl], { port: server.port, cwd: packageDirectory });

      expect(doctor.code).toBe(1);
      expect(doctor.json.error.code).toBe("LOGIN_REQUIRED");
      expect(doctor.json.error.details.authUrl).toBe(authUrl);

      const info = await runCli(["world-info", "--target-url", playUrl], {
        port: server.port,
        cwd: packageDirectory,
      });
      expect(info.json.error.code).not.toBe("LOGIN_REQUIRED");
    });
  });

  it.each([
    { page: "lobby", addTarget: addLobbyTarget },
    { page: "play", addTarget: addPlayTarget },
    { page: "auth", addTarget: addAuthTarget },
  ])("captures an mtcompat $page page to --out without the Foundry runtime", async ({ page, addTarget }) => {
    await withFakeCdp([], async server => {
      addTarget(server, page, screenshotData);
      await withTempDir(async directory => {
        const out = join(directory, "shot.png");

        const result = await runCli(["screenshot", "--out", out], {
          port: server.port,
          cwd: packageDirectory,
        });

        expect(result.code).toBe(0);
        expect(result.json).toMatchObject({ ok: true, data: { path: out, format: "png" } });
        expect(await readFile(out)).toEqual(screenshotBytes);
        expect(server.targets.find(target => target.id === page)?.screenshotCalls).toEqual([
          { format: "png", captureBeyondViewport: false },
        ]);
      });
    });
  });

  it("captures a Foundry /game page with --full-page and --format", async () => {
    await withFakeCdp([], async server => {
      addFoundryTarget(server, "game", screenshotData);
      await withTempDir(async directory => {
        const out = join(directory, "shot.jpeg");

        const result = await runCli(
          ["screenshot", "--out", out, "--full-page", "--format", "jpeg"],
          { port: server.port, cwd: packageDirectory, env: { ARCANE_FVTT_PROFILE_OVERRIDES: "{}" } }
        );

        expect(result.code).toBe(0);
        expect(result.json).toMatchObject({ ok: true, data: { path: out, format: "jpeg" } });
        expect(await readFile(out)).toEqual(screenshotBytes);
        expect(server.targets.find(target => target.id === "game")?.screenshotCalls).toEqual([
          { format: "jpeg", captureBeyondViewport: true },
        ]);
      });
    });
  });

  it("keeps mtcompat disambiguation and honors --target-id or --target-url", async () => {
    await withFakeCdp([], async server => {
      const firstUrl = addLobbyTarget(server, "lobby-1", screenshotData, "compat-a");
      const secondBytes = Buffer.from("second-lobby-screenshot-bytes");
      addLobbyTarget(server, "lobby-2", secondBytes.toString("base64"), "compat-b");

      await withTempDir(async directory => {
        const ambiguous = await runCli(["screenshot", "--out", join(directory, "x.png")], {
          port: server.port,
          cwd: packageDirectory,
        });
        expect(ambiguous.code).toBe(1);
        expect(ambiguous.json.error.code).toBe("TARGET_UNAVAILABLE");
        expect(ambiguous.json.error.details.candidates).toHaveLength(2);

        const byId = await runCli(
          ["screenshot", "--target-id", "lobby-2", "--out", join(directory, "by-id.png")],
          { port: server.port, cwd: packageDirectory }
        );
        expect(byId.code).toBe(0);
        expect(await readFile(join(directory, "by-id.png"))).toEqual(secondBytes);

        const byUrl = await runCli(
          ["screenshot", "--target-url", firstUrl, "--out", join(directory, "by-url.png")],
          { port: server.port, cwd: packageDirectory }
        );
        expect(byUrl.code).toBe(0);
        expect(await readFile(join(directory, "by-url.png"))).toEqual(screenshotBytes);
      });
    });
  });

  it("routes shared typed commands to the standard Foundry runtime on a /game page", async () => {
    await withFakeCdp([], async server => {
      addFoundryWorldTarget(server);
      const env = { ARCANE_FVTT_PROFILE_OVERRIDES: "{}" };

      const search = await runCli(
        [
          "content-search",
          "--json",
          JSON.stringify({ scope: "world", documentType: "Actor", query: "goblin" }),
        ],
        { port: server.port, cwd: packageDirectory, env }
      );
      expect(search.code).toBe(0);
      expect(search.json.ok).toBe(true);
      expect(search.json.meta.action).toBe("contentSearch");

      const sceneRead = await runCli(
        ["scene-read", "--scene-uuid", "Scene.s1", "--include", "tokens"],
        { port: server.port, cwd: packageDirectory, env }
      );
      expect(sceneRead.code).toBe(0);
      expect(sceneRead.json.meta.action).toBe("sceneRead");

      const playContext = await runCli(["play-context"], {
        port: server.port,
        cwd: packageDirectory,
        env,
      });
      expect(playContext.code).toBe(0);
      expect(playContext.json.meta.action).toBe("playContext");
    });
  });

  it("keeps mtcompat-only commands unavailable on standard Foundry", async () => {
    await withFakeCdp([], async server => {
      addFoundryWorldTarget(server);
      const env = { ARCANE_FVTT_PROFILE_OVERRIDES: "{}" };

      const sceneImport = await runCli(
        [
          "scene-import",
          "--json",
          JSON.stringify({ operation: "create", sourcePath: "a.png" }),
          "--yes",
        ],
        { port: server.port, cwd: packageDirectory, env }
      );
      expect(sceneImport.code).toBe(1);
      expect(sceneImport.json.error.code).toBe("CAPABILITY_UNAVAILABLE");

      const navigate = await runCli(
        ["navigate", "--url", "https://arcanemap.com/user-files/compat/play.html", "--yes"],
        { port: server.port, cwd: packageDirectory, env }
      );
      expect(navigate.code).toBe(1);
      expect(navigate.json.error.code).toBe("CAPABILITY_UNAVAILABLE");
    });
  });
});
