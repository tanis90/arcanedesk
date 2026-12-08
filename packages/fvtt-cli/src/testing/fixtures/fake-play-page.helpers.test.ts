import { describe, expect, it } from "vitest";
import {
  fakeActorWithItems,
  fakeGameStub,
  fakePlayPage,
  fakeSceneWithTokens,
} from "./fake-play-page.js";

describe("fake play page helpers", () => {
  it("builds an actor with a bounded large item list", () => {
    const actor = fakeActorWithItems(2000, { id: "actor-hoard", name: "Hoard" });
    expect(actor.items).toHaveLength(2000);
    expect(actor.items[0]).toMatchObject({ id: "actor-hoard-item-1" });
    expect(actor.items[1999]).toMatchObject({ id: "actor-hoard-item-2000" });
    expect(new Set(actor.items.map((item: any) => item.id)).size).toBe(2000);
  });

  it("builds a scene whose tokens expose an action catalog", () => {
    const built = fakeSceneWithTokens(30, { actionsPerToken: 20 });
    expect(built.tokens).toHaveLength(30);
    expect(built.actors).toHaveLength(30);
    expect(built.scene.tokens).toHaveLength(30);
    expect(built.tokens[0]!.uuid).toBe("Scene.scene-1.Token.token-1");
    expect(built.tokens[29]!.uuid).toBe("Scene.scene-1.Token.token-30");
    const counts = built.actors.map(actor =>
      actor.items.reduce(
        (sum: number, item: any) => sum + item.system.activities.length,
        0
      )
    );
    expect(counts.every(count => count === 20)).toBe(true);
  });

  it("wires a custom scene into a game stub with every token targeted", () => {
    const built = fakeSceneWithTokens(4, { actionsPerToken: 2 });
    const stub = fakeGameStub({
      actors: built.actors,
      scenes: [built.scene],
      scene: built.scene,
      targets: built.tokens,
    });
    expect(stub.game.actors).toHaveLength(4);
    expect(stub.game.canvas.tokens.placeables).toHaveLength(4);
    expect(stub.game.user.targets).toHaveLength(4);
  });

  it("delays readiness until the boot delay elapses", async () => {
    const page = fakePlayPage({ bootDelayMs: 30 });
    try {
      expect(page.globals.game.ready).toBe(false);
      expect(page.globals.__MT_READY__).toBe(false);
      await new Promise(resolve => setTimeout(resolve, 100));
      expect(page.globals.game.ready).toBe(true);
      expect(page.globals.__MT_READY__).toBe(true);
    } finally {
      page.dispose();
    }
  });
});