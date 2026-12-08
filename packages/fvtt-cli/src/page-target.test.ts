import { afterEach, describe, expect, it, vi } from "vitest";
import { createFakePage } from "./testing/fake-page.js";
import { FakeCdpServer } from "./testing/fake-cdp-server.js";
import { listPageTargets, selectPageTarget } from "./page-target.js";
import { PROFILE_OVERRIDES_ENV } from "./page-profile.js";

const servers: FakeCdpServer[] = [];

async function startServer(): Promise<FakeCdpServer> {
  const server = await FakeCdpServer.start([]);
  servers.push(server);
  return server;
}

afterEach(async () => {
  vi.unstubAllEnvs();
  await Promise.all(servers.splice(0).map(server => server.close()));
});

describe("listPageTargets", () => {
  it("attaches a classification to every target", async () => {
    const server = await startServer();
    const url = "https://arcanemap.com/user-files/compat/play.html";
    server.addTarget({ id: "play", url, page: createFakePage({ kind: "play", url }) });

    const targets = await listPageTargets({ host: "127.0.0.1", port: server.port });

    expect(targets).toHaveLength(1);
    expect(targets[0]!.classified.profile).toBe("mtcompat");
    expect(targets[0]!.classified.page).toBe("play");
  });
});

describe("selectPageTarget", () => {
  it("fails with TARGET_UNAVAILABLE and empty candidates when no page matches", async () => {
    const server = await startServer();
    const url = "https://foundry.example/game";
    server.addTarget({ id: "game", url, page: createFakePage({ kind: "other", url }) });

    await expect(
      selectPageTarget({
        endpoint: { host: "127.0.0.1", port: server.port },
        profile: "auto",
        pageKinds: ["play"],
      })
    ).rejects.toMatchObject({
      code: "TARGET_UNAVAILABLE",
      details: { candidates: [] },
    });
  });

  it("selects a single foundry game page", async () => {
    const server = await startServer();
    const url = "https://foundry.example/game";
    server.addTarget({ id: "game", url, page: createFakePage({ kind: "other", url }) });

    const selected = await selectPageTarget({
      endpoint: { host: "127.0.0.1", port: server.port },
      profile: "auto",
      pageKinds: ["game"],
    });

    expect(selected.profile).toBe("foundry");
    expect(selected.page).toBe("game");
    expect(selected.target.id).toBe("game");
  });

  it("fails with TARGET_UNAVAILABLE and lists every candidate when ambiguous", async () => {
    const server = await startServer();
    for (const id of ["p1", "p2"]) {
      const url = `https://arcanemap.com/user-files/compat/play.html?campaign=${id}`;
      server.addTarget({ id, url, page: createFakePage({ kind: "play", url }) });
    }

    await expect(
      selectPageTarget({
        endpoint: { host: "127.0.0.1", port: server.port },
        profile: "auto",
        pageKinds: ["play"],
      })
    ).rejects.toMatchObject({
      code: "TARGET_UNAVAILABLE",
      details: {
        candidates: [
          { id: "p1", page: "play" },
          { id: "p2", page: "play" },
        ],
      },
    });
  });

  it("fails with PROFILE_MISMATCH when the expected profile does not match", async () => {
    const server = await startServer();
    const url = "https://foundry.example/game";
    server.addTarget({ id: "game", url, page: createFakePage({ kind: "other", url }) });

    await expect(
      selectPageTarget({
        endpoint: { host: "127.0.0.1", port: server.port },
        profile: "mtcompat",
        pageKinds: ["game"],
      })
    ).rejects.toMatchObject({ code: "PROFILE_MISMATCH" });
  });

  it("matches --target-url by origin when the requested path is root", async () => {
    const server = await startServer();
    const play = "https://arcanemap.com/user-files/compat/play.html?campaign=a";
    const lobby = "https://arcanemap.com/user-files/compat/lobby.html";
    server.addTarget({ id: "play", url: play, page: createFakePage({ kind: "play", url: play }) });
    server.addTarget({ id: "lobby", url: lobby, page: createFakePage({ kind: "lobby", url: lobby }) });

    await expect(
      selectPageTarget({
        endpoint: { host: "127.0.0.1", port: server.port },
        targetUrl: "https://arcanemap.com",
        profile: "auto",
        pageKinds: ["play", "lobby"],
      })
    ).rejects.toMatchObject({ code: "TARGET_UNAVAILABLE", details: { candidates: [{ id: "play" }, { id: "lobby" }] } });
  });

  it("matches --target-url by origin and pathname and ignores the query", async () => {
    const server = await startServer();
    const play = "https://arcanemap.com/user-files/compat/play.html?campaign=a";
    const lobby = "https://arcanemap.com/user-files/compat/lobby.html";
    server.addTarget({ id: "play", url: play, page: createFakePage({ kind: "play", url: play }) });
    server.addTarget({ id: "lobby", url: lobby, page: createFakePage({ kind: "lobby", url: lobby }) });

    const selected = await selectPageTarget({
      endpoint: { host: "127.0.0.1", port: server.port },
      targetUrl: "https://arcanemap.com/user-files/compat/play.html?other=1",
      profile: "auto",
      pageKinds: ["play", "lobby"],
    });

    expect(selected.target.id).toBe("play");
  });

  it("filters exactly by --target-id", async () => {
    const server = await startServer();
    for (const [id, page] of [["p1", "play"], ["p2", "play"]] as const) {
      const url = `https://arcanemap.com/user-files/compat/${page}.html?campaign=${id}`;
      server.addTarget({ id, url, page: createFakePage({ kind: page, url }) });
    }

    const selected = await selectPageTarget({
      endpoint: { host: "127.0.0.1", port: server.port },
      targetId: "p2",
      profile: "auto",
      pageKinds: ["play"],
    });

    expect(selected.target.id).toBe("p2");
  });

  it("honors profile overrides from the environment", async () => {
    const server = await startServer();
    vi.stubEnv(
      PROFILE_OVERRIDES_ENV,
      JSON.stringify({ [`http://127.0.0.1:${server.port}/`]: "mtcompat" })
    );
    const url = `http://127.0.0.1:${server.port}/user-files/compat/play.html`;
    server.addTarget({ id: "play", url, page: createFakePage({ kind: "play", url }) });

    const selected = await selectPageTarget({
      endpoint: { host: "127.0.0.1", port: server.port },
      profile: "mtcompat",
      pageKinds: ["play"],
    });

    expect(selected.profile).toBe("mtcompat");
  });
});