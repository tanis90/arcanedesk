import { describe, expect, it } from "vitest";
import { CdpSession } from "../../cdp-client.js";
import { fakePlayPage } from "./fake-play-page.js";
import { FakeCdpServer } from "../fake-cdp-server.js";

describe("fake play page actions", () => {
  it("supports the documented actions", async () => {
    const url = "https://arcanemap.com/user-files/compat/play.html?campaign=c1";
    const page = fakePlayPage({ url });
    const server = await FakeCdpServer.start([{ id: "play", url, page }]);
    const session = new CdpSession(server.targets[0]!.webSocketDebuggerUrl!);
    try {
      await session.connect();
      await session.call("Runtime.enable");
      for (const [action, args] of [
        ["worldInfo", {}],
        ["doctor", {}],
        ["actorRead", { actorUuid: "Actor.actor-1", include: [] }],
        ["sceneRead", { sceneUuid: "Scene.scene-1", include: [] }],
        ["staticContext", {}],
        ["playContext", {}],
      ] as Array<[string, Record<string, unknown>]>) {
        const response = await session.call<any>("Runtime.callFunctionOn", {
          functionDeclaration:
            "(action, args, options) => globalThis.__MT_AGENT_RUNTIME__(action, args, options)",
          arguments: [
            { value: action },
            { value: args },
            { value: { requireGM: false } },
          ],
          awaitPromise: true,
          returnByValue: true,
        });
        expect(response.exceptionDetails, `${action}: ${JSON.stringify(response.exceptionDetails)}`).toBeUndefined();
        expect(response.result.value, action).toBeTruthy();
      }
    } finally {
      session.close();
      await server.close();
    }
  });
});