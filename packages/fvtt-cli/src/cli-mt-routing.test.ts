import { tmpdir } from "node:os";
import { join } from "node:path";
import { fileURLToPath } from "node:url";
import { describe, expect, it } from "vitest";
import { createFakePage } from "./testing/fake-page.js";
import { FakeCdpServer } from "./testing/fake-cdp-server.js";
import { fakeLobbyPage } from "./testing/fixtures/fake-lobby-page.js";
import { fakePlayPage } from "./testing/fixtures/fake-play-page.js";
import { runCli, withFakeCdp } from "./testing/run-cli.js";

const packageDirectory = fileURLToPath(new URL("..", import.meta.url));

function addPlayTarget(server: FakeCdpServer, id = "play"): string {
  const url = `${server.origin}/user-files/compat/play.html?campaign=c1`;
  server.addTarget({ id, url, title: "Arcane Play", page: fakePlayPage({ url }) });
  return url;
}

function addLobbyTarget(server: FakeCdpServer, id = "lobby"): string {
  const url = `${server.origin}/user-files/compat/lobby.html`;
  server.addTarget({ id, url, title: "Arcane Lobby", page: fakeLobbyPage({ url }) });
  return url;
}

function addFoundryTarget(server: FakeCdpServer, id = "game"): string {
  const url = `http://localhost:${server.port}/game`;
  server.addTarget({ id, url, title: "Foundry", page: createFakePage({ kind: "other", url }) });
  return url;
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

  it("rejects foundry-only commands on mtcompat with alternatives", async () => {
    await withFakeCdp([], async server => {
      addPlayTarget(server);

      const result = await runCli(["actor-search", "--query", "x"], {
        port: server.port,
        cwd: packageDirectory,
      });

      expect(result.code).toBe(1);
      expect(result.json.ok).toBe(false);
      expect(result.json.error.code).toBe("UNSUPPORTED_ON_MTCOMPAT");
      expect(result.json.error.alternatives).toContain("content-search");
    });
  });

  it("still reaches the foundry path for a foundry /game target", async () => {
    await withFakeCdp([], async server => {
      addFoundryTarget(server);

      const result = await runCli(["actor-search", "--query", "x"], {
        port: server.port,
        cwd: packageDirectory,
        env: { ARCANE_FVTT_PROFILE_OVERRIDES: "{}" },
      });

      expect(result.code).toBe(1);
      expect(result.json.error.code).not.toBe("UNSUPPORTED_ON_MTCOMPAT");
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

      const result = await runCli(["actor-search", "--query", "x"], {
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

  it("routes debug-eval to UNSUPPORTED_ON_MTCOMPAT before the env gate", async () => {
    await withFakeCdp([], async server => {
      addPlayTarget(server);

      const result = await runCli(["debug-eval", "--script", "return 1"], {
        port: server.port,
        cwd: packageDirectory,
        env: { ARCANE_FVTT_DEBUG_EVAL: "0" },
      });

      expect(result.code).toBe(1);
      expect(result.json.error.code).toBe("UNSUPPORTED_ON_MTCOMPAT");
      expect(result.json.error.alternatives).toEqual(["page-eval"]);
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

      const search = await runCli(["actor-search", "--target-url", playUrl, "--query", "x"], {
        port: server.port,
        cwd: packageDirectory,
      });
      expect(search.json.error.code).not.toBe("LOGIN_REQUIRED");
    });
  });
});