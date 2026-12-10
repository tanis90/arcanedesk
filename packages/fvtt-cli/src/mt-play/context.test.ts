import { describe, expect, it } from "vitest";
import { projectContext } from "./context.js";

function staticContext(contextRef = "context:v1:test") {
  return {
    schema: "arcane.play.v1",
    contextRef,
    scope: { world: { origin: "https://arcanemap.com", id: "world-1" }, sceneUuid: "Scene.s", combatId: null },
    turn: null,
    degraded: [],
    combatants: [
      {
        tokenUuid: "Scene.s.Token.t1",
        tokenId: "t1",
        actorUuid: "Actor.a1",
        actorId: "a1",
        name: "Alpha",
        side: "party",
        actions: [
          {
            id: "a2_strike",
            actionRef: "play:v1:strike",
            name: "Sword (Strike)",
            itemId: "item-1",
            activityId: "activity-1",
            resolution: "auto",
          },
          {
            id: "narrative:item-2",
            actionRef: "play:v1:fireball",
            name: "Fireball",
            itemId: "item-2",
            activityId: null,
            resolution: "narrative",
            resource: { kind: "spellSlot", key: "spell1" },
          },
        ],
      },
      {
        tokenUuid: "Scene.s.Token.t2",
        tokenId: "t2",
        actorUuid: "Actor.a2",
        actorId: "a2",
        name: "Beta",
        side: "hostile",
        actions: [
          {
            id: "a2_bite",
            actionRef: "play:v1:bite",
            name: "Bite",
            itemId: "item-3",
            activityId: "activity-3",
            resolution: "auto",
          },
        ],
      },
    ],
  };
}

function playContext(contextRef = "context:v1:test") {
  return {
    schema: "arcane.play.v1",
    contextRef,
    scope: { world: { origin: "https://arcanemap.com", id: "world-1" }, sceneUuid: "Scene.s", combatId: null },
    turn: null,
    degraded: [],
    combatants: [
      {
        tokenUuid: "Scene.s.Token.t1",
        tokenId: "t1",
        actorUuid: "Actor.a1",
        name: "Alpha",
        side: "party",
        availableActionIds: ["a2_strike"],
        resources: { spell1: 0 },
      },
      {
        tokenUuid: "Scene.s.Token.t2",
        tokenId: "t2",
        actorUuid: "Actor.a2",
        name: "Beta",
        side: "hostile",
        availableActionIds: ["a2_bite"],
        resources: {},
      },
    ],
  };
}

describe("context projection", () => {
  it("projects static context actions with availability and pagination", () => {
    const projection = projectContext("static", staticContext(), playContext(), {
      offset: 0,
      limit: 1,
    });

    expect(projection.schema).toBe("arcane.play.v1");
    expect(projection.staticContextValid).toBeUndefined();
    expect(projection.total).toBe(3);
    expect(projection.offset).toBe(0);
    expect(projection.limit).toBe(1);
    expect(projection.nextOffset).toBe(1);
    expect(projection.combatants).toEqual([
      {
        tokenUuid: "Scene.s.Token.t1",
        tokenId: "t1",
        actorUuid: "Actor.a1",
        name: "Alpha",
        side: "party",
        actionCount: 2,
      },
      {
        tokenUuid: "Scene.s.Token.t2",
        tokenId: "t2",
        actorUuid: "Actor.a2",
        name: "Beta",
        side: "hostile",
        actionCount: 1,
      },
    ]);
    expect(projection.actions).toEqual([
      {
        tokenUuid: "Scene.s.Token.t1",
        tokenId: "t1",
        tokenName: "Alpha",
        actionRef: "play:v1:strike",
        id: "a2_strike",
        name: "Sword (Strike)",
        itemId: "item-1",
        activityId: "activity-1",
        resolution: "auto",
        available: true,
      },
    ]);
  });

  it("marks play context validity and narrative availability from resources", () => {
    const valid = projectContext("play", staticContext(), playContext(), { limit: 50 });
    expect(valid.staticContextValid).toBe(true);
    const fireball = valid.actions.find(
      (action: any) => action.actionRef === "play:v1:fireball"
    );
    expect(fireball.available).toBe(false);

    const invalid = projectContext("play", staticContext("other"), playContext(), {
      limit: 50,
    });
    expect(invalid.staticContextValid).toBe(false);
  });

  it("filters by token and action query before pagination", () => {
    const byToken = projectContext("static", staticContext(), playContext(), {
      tokenUuid: "Scene.s.Token.t2",
      limit: 50,
    });
    expect(byToken.total).toBe(1);
    expect(byToken.combatants).toHaveLength(1);
    expect(byToken.actions[0].actionRef).toBe("play:v1:bite");

    const byQuery = projectContext("static", staticContext(), playContext(), {
      actionQuery: "FIRE",
      limit: 50,
    });
    expect(byQuery.total).toBe(1);
    expect(byQuery.actions[0].actionRef).toBe("play:v1:fireball");

    const byOffset = projectContext("static", staticContext(), playContext(), {
      offset: 2,
      limit: 50,
    });
    expect(byOffset.total).toBe(3);
    expect(byOffset.nextOffset).toBeNull();
    expect(byOffset.actions.map((action: any) => action.actionRef)).toEqual([
      "play:v1:bite",
    ]);
  });

  it("clamps the page size to 100", () => {
    const projection = projectContext("static", staticContext(), playContext(), {
      limit: 500,
    });
    expect(projection.limit).toBe(100);
  });
});