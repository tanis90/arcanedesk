import { mkdtemp, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { basename, join } from "node:path";
import { afterEach, describe, expect, it } from "vitest";
import { CdpSession } from "../cdp-client.js";
import { fakePlayPage } from "./fixtures/fake-play-page.js";
import { FakeCdpServer } from "./fake-cdp-server.js";

const servers: FakeCdpServer[] = [];
const sessions: CdpSession[] = [];
const temporaryDirectories: string[] = [];

async function startServerWithPlayPage(): Promise<FakeCdpServer> {
  const url = "https://arcanemap.com/user-files/compat/play.html?campaign=c1";
  const page = fakePlayPage({ url });
  const server = await FakeCdpServer.start([
    { id: "play-1", url, title: "Arcane Play", page },
  ]);
  servers.push(server);
  return server;
}

async function connect(server: FakeCdpServer): Promise<CdpSession> {
  const target = server.targets[0]!;
  const session = new CdpSession(target.webSocketDebuggerUrl!);
  sessions.push(session);
  await session.connect();
  return session;
}

afterEach(async () => {
  for (const session of sessions.splice(0)) {
    try {
      session.close();
    } catch {
      // Closing an already closed session is fine in tests.
    }
  }
  await Promise.all(servers.splice(0).map(server => server.close()));
  await Promise.all(
    temporaryDirectories.splice(0).map(directory => rm(directory, { recursive: true, force: true }))
  );
});

describe("FakeCdpServer endpoints", () => {
  it("serves /json/list and /json/version", async () => {
    const server = await startServerWithPlayPage();

    const targets = (await (await fetch(`${server.origin}/json/list`)).json()) as any[];
    expect(targets).toHaveLength(1);
    expect(targets[0]).toMatchObject({
      id: "play-1",
      type: "page",
      title: "Arcane Play",
      url: "https://arcanemap.com/user-files/compat/play.html?campaign=c1",
      webSocketDebuggerUrl: `ws://127.0.0.1:${server.port}/devtools/page/play-1`,
    });

    const version = (await (await fetch(`${server.origin}/json/version`)).json()) as any;
    expect(version).toEqual({ Browser: "FakeChrome/1", "Protocol-Version": "1.3" });
  });

  it("runs the real page runtime through Runtime.callFunctionOn", async () => {
    const server = await startServerWithPlayPage();
    const session = await connect(server);
    await session.call("Runtime.enable");

    const response = await session.call<any>("Runtime.callFunctionOn", {
      functionDeclaration:
        "(action, args, options) => globalThis.__MT_AGENT_RUNTIME__(action, args, options)",
      arguments: [
        { value: "worldInfo" },
        { value: {} },
        { value: { requireGM: false } },
      ],
      awaitPromise: true,
      returnByValue: true,
    });

    expect(response.result.value.runtime.name).toBe("mt-agent-runtime");
    expect(response.result.value.runtime.protocolVersion).toBeGreaterThanOrEqual(2);
    expect(response.result.value.world.id).toBe("fake-world");
    expect(response.result.value.ready).toBe(true);
  });

  it("returns Chrome-like exceptionDetails for thrown errors", async () => {
    const server = await startServerWithPlayPage();
    const session = await connect(server);
    await session.call("Runtime.enable");

    const response = await session.call<any>("Runtime.callFunctionOn", {
      functionDeclaration: "() => { throw new Error('TEST_CODE: boom'); }",
      arguments: [],
      awaitPromise: true,
      returnByValue: true,
    });

    expect(response.exceptionDetails.text).toBe("Uncaught (in promise)");
    expect(response.exceptionDetails.exception).toMatchObject({
      type: "object",
      className: "Error",
      description: "Error: TEST_CODE: boom\n    at <fake-page>",
    });
    expect(response.exceptionDetails.lineNumber).toBe(0);
    expect(response.exceptionDetails.columnNumber).toBe(0);
  });

  it("allocates an objectId from Runtime.evaluate and binds files through DOM.setFileInputFiles", async () => {
    const server = await startServerWithPlayPage();
    const session = await connect(server);
    const page = server.targets[0]!.page;

    const evaluated = await session.call<any>("Runtime.evaluate", {
      expression: "document.createElement('input')",
      returnByValue: false,
    });
    expect(typeof evaluated.result.objectId).toBe("string");

    const directory = await mkdtemp(join(tmpdir(), "fvtt-cli-fake-"));
    temporaryDirectories.push(directory);
    const filePath = join(directory, "module.zip");
    await writeFile(filePath, "zip-bytes", "utf8");

    await session.call("DOM.setFileInputFiles", {
      files: [filePath],
      objectId: evaluated.result.objectId,
    });

    expect(page.files).toHaveLength(1);
    expect(page.files[0]).toMatchObject({
      name: basename(filePath),
      size: Buffer.byteLength("zip-bytes"),
    });
    expect(page.files[0]!.lastModified).toBeGreaterThan(0);
    expect(page.nodes.get(evaluated.result.objectId)!.files).toBe(page.files);
  });

  it("emits navigation and execution-context events", async () => {
    const server = await startServerWithPlayPage();
    const session = await connect(server);
    const page = server.targets[0]!.page;
    const events: Array<{ method: string; params: any }> = [];
    let resolveEvents: () => void = () => {};
    const allEvents = new Promise<void>(resolve => {
      resolveEvents = resolve;
    });

    for (const method of [
      "Page.frameNavigated",
      "Runtime.executionContextDestroyed",
      "Runtime.executionContextsCleared",
      "Runtime.executionContextCreated",
    ]) {
      session.on(method, params => {
        events.push({ method, params });
        if (events.length === 4) resolveEvents();
      });
    }

    await session.call("Page.enable");
    const nextUrl = "https://arcanemap.com/auth/realms/arcane";
    server.navigate("play-1", nextUrl);
    await allEvents;

    expect(page.globals.location.href).toBe(nextUrl);
    expect(server.targets[0]!.url).toBe(nextUrl);
    expect(events[0]).toMatchObject({
      method: "Page.frameNavigated",
      params: { frame: { id: "frame-play-1", url: nextUrl } },
    });
    expect(events[3]).toMatchObject({
      method: "Runtime.executionContextCreated",
      params: {
        context: {
          origin: "https://arcanemap.com",
          auxData: { frameId: "frame-play-1", isDefault: true, type: "default" },
        },
      },
    });
  });

  it("drops the websocket without responding after the next dispatch", async () => {
    const server = await startServerWithPlayPage();
    const session = await connect(server);
    await session.call("Runtime.enable");
    server.dropAfterNextDispatch("play-1");

    await expect(
      session.call("Runtime.callFunctionOn", {
        functionDeclaration: "() => 1",
        arguments: [],
        returnByValue: true,
      })
    ).rejects.toMatchObject({ code: "ERR_CDP_DISCONNECTED" });
  });

  it("returns -32601 for unknown methods", async () => {
    const server = await startServerWithPlayPage();
    const session = await connect(server);

    await expect(session.call("Fake.unknownMethod")).rejects.toMatchObject({
      code: "ERR_CDP_COMMAND",
      details: { code: -32601 },
    });
  });

  it("supports addTarget, removeTarget and crash", async () => {
    const server = await startServerWithPlayPage();
    const extraUrl = "https://arcanemap.com/user-files/compat/lobby.html";
    const extra = server.addTarget({
      id: "lobby-1",
      url: extraUrl,
      page: fakePlayPage({ url: extraUrl, runtime: "none" }),
    });
    expect(server.targets.map(target => target.id)).toEqual(["play-1", "lobby-1"]);

    server.crash("lobby-1");
    expect(server.targets.map(target => target.id)).toEqual(["play-1"]);

    const removed = server.addTarget({
      id: "tmp",
      url: extraUrl,
      page: fakePlayPage({ url: extraUrl, runtime: "none" }),
    });
    expect(removed.id).toBe("tmp");
    server.removeTarget("tmp");
    expect(server.targets.map(target => target.id)).toEqual(["play-1"]);
  });
});