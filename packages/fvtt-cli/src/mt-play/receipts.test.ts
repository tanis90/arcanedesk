import { describe, expect, it } from "vitest";
import { projectTurnReceipt, projectWriteReceipt } from "./receipts.js";

describe("write receipt projection", () => {
  it("keeps the documented fields and bounds warnings", () => {
    const projected = projectWriteReceipt(
      {
        status: "completed",
        code: "OK",
        actorUuid: "Actor.a",
        sceneUuid: "Scene.s",
        revision: 3,
        steps: [{ step: "name", state: "completed" }],
        warnings: Array.from({ length: 60 }, () => "x".repeat(600)),
        verification: [{ ok: true }],
        recovered: true,
        huge: "discard me",
      },
      { actorUuid: "Actor.ignored" }
    );

    expect(projected.status).toBe("completed");
    expect(projected.actorUuid).toBe("Actor.a");
    expect(projected.sceneUuid).toBe("Scene.s");
    expect(projected.revision).toBe(3);
    expect(projected.steps).toHaveLength(1);
    expect(projected.warnings).toHaveLength(50);
    expect(projected.warnings?.[0]).toHaveLength(500);
    expect(projected.verification).toEqual([{ ok: true }]);
    expect(projected.recovered).toBe(true);
    expect(projected.huge).toBeUndefined();
  });

  it("falls back to the command identity", () => {
    expect(projectWriteReceipt({ status: "partial" }, { sceneUuid: "Scene.s" })).toEqual({
      status: "partial",
      sceneUuid: "Scene.s",
    });
  });
});

describe("turn receipt projection", () => {
  it("drops the raw receipt details from the action list", () => {
    const projected = projectTurnReceipt({
      status: "completed",
      completed: 1,
      requested: 1,
      advance: "not-requested",
      actions: [
        {
          actionId: "a2_x",
          started: true,
          completed: true,
          error: null,
          receipt: { rolls: [1, 2, 3] },
        },
      ],
      receipt: { rolls: [1, 2, 3] },
      warnings: ["w"],
    });
    expect(projected.actions).toEqual([
      { actionId: "a2_x", started: true, completed: true, error: null },
    ]);
    expect(projected.receipt).toEqual({ rolls: [1, 2, 3] });
    expect(projected.warnings).toEqual(["w"]);
  });
});