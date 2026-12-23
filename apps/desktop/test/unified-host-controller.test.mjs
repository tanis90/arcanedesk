import test from "node:test";
import assert from "node:assert/strict";
import { UnifiedHostController } from "../src/main/unified-host-controller.js";

function fixture() {
  const first = { id: "a" };
  const registry = { activeHost: null, start: async () => registry.activeHost ??= first };
  const controller = new UnifiedHostController({ registry });
  return { first, registry, controller };
}

test("unified controller starts one registry and keeps the prep compatibility key", async () => {
  const { first, registry, controller } = fixture();
  let starts = 0;
  registry.start = async () => { starts += 1; return registry.activeHost ??= first; };
  await Promise.all([controller.ensureStarted(), controller.ensureStarted("combat")]);
  assert.equal(starts, 1);
  assert.equal(controller.snapshot().host, first);
  assert.equal(controller.publicSnapshot().mode, "prep");
});

test("mode switching is a compatibility no-op", async () => {
  const { first, controller } = fixture();
  const result = await controller.switchTo("combat");
  assert.equal(result.host, first);
  assert.equal(result.mode, "prep");
  assert.equal(result.requestedMode, "prep");
  assert.equal(result.stale, false);
});

test("session activation advances stale-request generation without changing capabilities", async () => {
  const { first, registry, controller } = fixture();
  await controller.ensureStarted();
  const old = controller.snapshot();
  registry.activeHost = { id: "b" };
  controller.activate(registry.activeHost);
  assert.notEqual(old.host, controller.snapshot().host);
  assert.equal(registry.activeHost.generation, controller.snapshot().generation);
  assert.equal(controller.matches(old), false);
  assert.equal(controller.publicSnapshot(old).generation, controller.snapshot().generation);
  assert.equal(controller.validateRequest({ mode: "combat", generation: old.generation }).code, "STALE_MODE_CONTEXT");
  assert.equal(controller.validateRequest({ mode: "combat", generation: controller.snapshot().generation }).ok, true);
});

test("readiness notices a host selected outside the controller", async () => {
  const { first, registry, controller } = fixture();
  await controller.ensureStarted();
  const previous = controller.publicSnapshot().generation;
  registry.activeHost = { id: "external" };
  await controller.ensureStarted();
  assert.notEqual(first, registry.activeHost);
  assert.ok(controller.publicSnapshot().generation > previous);
  assert.equal(controller.snapshot().host, registry.activeHost);
});

test("invalid contexts fail closed without constructing another host", () => {
  const { controller } = fixture();
  assert.equal(controller.validateRequest({ mode: "other" }).code, "INVALID_MODE_CONTEXT");
  assert.equal(controller.validateRequest({ generation: 1.5 }).ok, true);
});
