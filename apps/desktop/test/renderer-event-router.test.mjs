import assert from "node:assert/strict";
import test from "node:test";

import { RendererEventRouter } from "../src/main/renderer-event-router.js";

function harness({ bound = "s1" } = {}) {
  const main = [];
  const pet = [];
  const observed = [];
  const order = [];
  const timers = new Map();
  let nextId = 1;
  const setTimeoutFake = (fn, ms) => {
    const timer = { id: nextId++, ms, fn, unref() {} };
    timers.set(timer.id, timer);
    return timer;
  };
  const clearTimeoutFake = (timer) => { timers.delete(timer.id); };
  const router = new RendererEventRouter({
    boundSessionId: bound,
    emitMain: (event) => { main.push(event); order.push(`main:${event.type}`); },
    emitPet: (event) => { pet.push(event); order.push(`pet:${event.type}`); },
    activityCenter: { observe: (event) => { observed.push(event); order.push(`observe:${event.type}`); } },
    deltaMs: 100,
    setTimeout: setTimeoutFake,
    clearTimeout: clearTimeoutFake,
  });
  const runTimers = () => {
    const entries = [...timers.values()];
    timers.clear();
    for (const timer of entries) timer.fn();
  };
  return { router, main, pet, observed, order, timers, runTimers };
}

const base = { sessionId: "s1", runtimeEpoch: "boot", seq: 1, mode: "prep" };

test("routes all events to main and only whitelisted bound-session events to pet", () => {
  const h = harness({ bound: "s1" });
  h.router.route({ ...base, type: "panel_status", open: true });
  h.router.route({ ...base, type: "model_info", label: "provider/model" });
  h.router.route({ ...base, sessionId: "s2", seq: 2, type: "message", role: "assistant", text: "other" });
  h.router.route({ ...base, seq: 3, type: "message", role: "assistant", text: "mine" });
  h.router.route({ ...base, seq: 4, type: "task_state", task: { id: "t1", state: "running" } });
  h.router.route({ ...base, seq: 5, type: "world_info", data: {} });

  assert.equal(h.main.length, 6);
  assert.deepEqual(h.pet.map((event) => event.type), ["message", "task_state"]);
  for (const event of h.pet) {
    assert.equal(event.sessionId, "s1");
    assert.equal(typeof event.type, "string");
  }
  assert.equal(h.observed.length, 6);
});

test("coalesces pet message_delta by (sessionId, messageKey) on the 100ms timer", () => {
  const h = harness({ bound: "s1" });
  h.router.route({ ...base, seq: 1, type: "message_delta", key: "m1", text: "he" });
  h.router.route({ ...base, seq: 2, type: "message_delta", key: "m1", text: "hello" });
  h.router.route({ ...base, seq: 3, type: "message_delta", key: "m2", text: "other" });
  assert.equal(h.main.length, 3);
  assert.equal(h.pet.length, 0);
  assert.equal(h.observed.length, 3);
  assert.equal(h.router.pendingDeltaCount(), 2);
  const [timer] = h.timers.values();
  assert.equal(timer.ms, 100);

  h.runTimers();
  assert.equal(h.pet.length, 2);
  assert.deepEqual(h.pet[0], {
    sessionId: "s1",
    type: "message_delta",
    key: "m1",
    text: "hello",
    thinking: "",
    mode: "prep",
  });
  assert.equal(h.pet[1].key, "m2");
  assert.equal(h.router.pendingDeltaCount(), 0);
});

test("any non-delta event flushes pending pet deltas first", () => {
  const h = harness({ bound: "s1" });
  h.router.route({ ...base, seq: 1, type: "message_delta", key: "m1", text: "partial" });
  h.router.route({ ...base, seq: 2, type: "attention", attention: { id: "a1", state: "pending" } });
  assert.deepEqual(h.pet.map((event) => event.type), ["message_delta", "attention"]);
  assert.equal(h.pet[0].text, "partial");
  assert.equal(h.router.pendingDeltaCount(), 0);
  assert.equal(h.timers.size, 0);

  h.router.route({ ...base, seq: 3, type: "message_delta", key: "m1", text: "late" });
  h.router.route({ type: "fullscreen", on: true });
  assert.deepEqual(h.pet.map((event) => event.type), ["message_delta", "attention", "message_delta"]);
});

test("content is emitted to main before ActivityCenter observes, and derived updates publish once", () => {
  const h = harness({ bound: "s1" });
  h.router.route({ ...base, seq: 1, type: "message", role: "assistant", text: "hi" });
  assert.deepEqual(h.order.slice(0, 3), ["main:message", "pet:message", "observe:message"]);

  h.router.publishActivity({ type: "activity_update", sessionId: "s1", summary: {} });
  assert.equal(h.main.at(-1).type, "activity_update");
  assert.equal(h.observed.length, 1);
  assert.equal(h.pet.length, 1);

  h.router.route({ type: "activity_removed", sessionId: "s1" });
  assert.equal(h.main.at(-1).type, "activity_removed");
  assert.equal(h.observed.length, 1);
});

test("changing the bound session drops stale pending pet deltas", () => {
  const h = harness({ bound: "s1" });
  h.router.route({ ...base, sessionId: "s1", seq: 1, type: "message_delta", key: "m1", text: "old" });
  assert.equal(h.router.setBoundSession("s2"), "s2");
  h.runTimers();
  assert.equal(h.pet.length, 0);

  h.router.route({ ...base, sessionId: "s2", seq: 2, type: "message_delta", key: "m2", text: "new" });
  h.runTimers();
  assert.equal(h.pet.length, 1);
  assert.equal(h.pet[0].sessionId, "s2");
  assert.equal(h.pet[0].text, "new");
});

test("delta for a non-bound session is not queued for pet", () => {
  const h = harness({ bound: "s1" });
  h.router.route({ ...base, sessionId: "s2", seq: 1, type: "message_delta", key: "m1", text: "other" });
  assert.equal(h.router.pendingDeltaCount(), 0);
  assert.equal(h.main.length, 1);
  assert.equal(h.observed.length, 1);
  assert.equal(h.pet.length, 0);
});

test("dispose clears pending deltas and timers without emitting", () => {
  const h = harness({ bound: "s1" });
  h.router.route({ ...base, seq: 1, type: "message_delta", key: "m1", text: "x" });
  h.router.dispose();
  assert.equal(h.router.pendingDeltaCount(), 0);
  assert.equal(h.timers.size, 0);
  assert.equal(h.pet.length, 0);
});
