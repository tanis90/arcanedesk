import { describe, expect, it } from "vitest";
import {
  projectTurnReceipt,
  projectWriteReceipt,
  withWriteReceiptDurability,
} from "./receipts.js";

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
    expect(projected.durability).toEqual({
      status: "not-verified",
      verificationScope: "current-runtime",
    });
    expect(projected.huge).toBeUndefined();
  });

  it("keeps an explicit durability verdict and omits the field on rejection", () => {
    const explicit = { status: "persisted", verificationScope: "new-session" };
    expect(projectWriteReceipt({ status: "completed", durability: explicit }).durability).toEqual(explicit);
    expect(projectWriteReceipt({ status: "rejected", code: "SOURCE_MISMATCH" }).durability).toBeUndefined();
  });

  it("decorates the raw receipt without touching runtime fields or an explicit verdict", () => {
    const verification = [{ ok: true }];
    const original = { status: "completed", verification };
    const decorated = withWriteReceiptDurability(original);
    expect(decorated).not.toBe(original);
    expect(decorated.verification).toBe(verification);
    expect(decorated.durability).toEqual({
      status: "not-verified",
      verificationScope: "current-runtime",
    });
    expect(original).not.toHaveProperty("durability");

    const explicit = {
      status: "completed",
      durability: { status: "persisted", verificationScope: "new-session" },
    };
    expect(withWriteReceiptDurability(explicit)).toBe(explicit);
    expect(withWriteReceiptDurability({ status: "rejected" })).toEqual({
      status: "rejected",
    });
  });

  it("falls back to the command identity", () => {
    expect(projectWriteReceipt({ status: "partial" }, { sceneUuid: "Scene.s" })).toEqual({
      status: "partial",
      sceneUuid: "Scene.s",
      durability: { status: "not-verified", verificationScope: "current-runtime" },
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