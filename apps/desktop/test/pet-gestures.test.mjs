import test from "node:test";
import assert from "node:assert/strict";
import { readFileSync } from "node:fs";
import vm from "node:vm";

const source = readFileSync(new URL("../src/renderer/pet-renderer-utils.js", import.meta.url), "utf8");
const context = vm.createContext({ setTimeout, clearTimeout, console });
vm.runInContext(source, context);
const U = context.ArcanePetUtils;

function harness(extra = {}) {
  let now = 0;
  let nextId = 1;
  let timers = [];
  let frames = [];
  const events = [];
  const gestures = U.createGestureController({
    now: () => now,
    setTimeoutFn: (fn, ms) => {
      const id = nextId++;
      timers.push({ id, at: now + ms, fn });
      return id;
    },
    clearTimeoutFn: (id) => {
      timers = timers.filter((timer) => timer.id !== id);
    },
    requestAnimationFrame: (fn) => {
      const id = nextId++;
      frames.push({ id, fn });
      return id;
    },
    cancelAnimationFrame: (id) => {
      frames = frames.filter((frame) => frame.id !== id);
    },
    onSingleClick: (info) => events.push(["single", info.time]),
    onDoubleClick: (info) => events.push(["double", info.time]),
    onDragStart: (info) => events.push(["dragstart", info]),
    onDragMove: (info) => events.push(["dragmove", info]),
    onDragEnd: (info) => events.push(["dragend", info]),
    onDragCancel: (info) => events.push(["dragcancel", info]),
    ...extra,
  });

  function advance(ms) {
    const target = now + ms;
    let guard = 0;
    while (guard++ < 1000) {
      const due = timers.filter((timer) => timer.at <= target).sort((a, b) => a.at - b.at)[0];
      if (!due || due.at > target) break;
      timers = timers.filter((timer) => timer !== due);
      now = due.at;
      due.fn();
    }
    now = target;
  }

  function runFrame() {
    const queued = frames.slice();
    frames = [];
    for (const frame of queued) frame.fn(now);
  }

  function tap(x = 10, y = 10, pointerId = 1) {
    gestures.pointerDown(pointerId, x, y, { button: 0 });
    return gestures.pointerUp(pointerId, x, y);
  }

  return { gestures, events, advance, runFrame, tap, now: () => now, frames: () => frames.length, timers: () => timers.length };
}

test("single click waits the full 260ms tap window before toggling", () => {
  const h = harness();
  h.tap();
  assert.equal(h.events.length, 0);
  h.advance(259);
  assert.equal(h.events.length, 0);
  h.advance(1);
  assert.deepEqual(h.events.map((e) => e[0]), ["single"]);
  h.advance(1000);
  assert.equal(h.events.length, 1);
});

test("double click inside 260ms cancels the single click and never flashes chat", () => {
  const h = harness();
  h.tap();
  h.advance(120);
  h.tap();
  assert.deepEqual(h.events.map((e) => e[0]), ["double"]);
  h.advance(500);
  assert.deepEqual(h.events.map((e) => e[0]), ["double"]);
});

test("two taps separated by more than 260ms produce two single clicks", () => {
  const h = harness();
  h.tap();
  h.advance(260);
  h.tap();
  h.advance(260);
  assert.deepEqual(h.events.map((e) => e[0]), ["single", "single"]);
});

test("movement under 4px keeps click semantics; exactly 4px enters drag", () => {
  const under = harness();
  under.gestures.pointerDown(1, 10, 10, { button: 0 });
  under.gestures.pointerMove(1, 12, 12);
  under.gestures.pointerUp(1, 12, 12);
  assert.equal(under.gestures.isDragging(), false);
  under.advance(260);
  assert.deepEqual(under.events.map((e) => e[0]), ["single"]);

  const exact = harness();
  exact.gestures.pointerDown(1, 10, 10, { button: 0 });
  exact.gestures.pointerMove(1, 14, 10);
  exact.gestures.pointerUp(1, 14, 10);
  assert.deepEqual(exact.events.map((e) => e[0]), ["dragstart", "dragmove", "dragend"]);
  assert.equal(exact.events[2][1].totalDx, 4);
});

test("drag enters once, preserves pointer offset, and frame heartbeat coalesces coalesced moves", () => {
  const h = harness();
  h.gestures.pointerDown(7, 40, 30, { button: 0, offsetX: 12, offsetY: 9 });
  assert.equal(h.gestures.pointerMove(7, 42, 32), false);
  assert.equal(h.events.length, 0);
  assert.equal(h.gestures.pointerMove(7, 50, 40), true);
  assert.equal(h.events.filter((e) => e[0] === "dragstart").length, 1);
  assert.equal(h.events[0][1].offsetX, 12);
  assert.equal(h.events[0][1].offsetY, 9);

  h.gestures.pointerMove(7, 60, 50);
  h.gestures.pointerMove(7, 70, 60);
  h.advance(16);
  h.runFrame();
  const moves = h.events.filter((e) => e[0] === "dragmove");
  assert.equal(moves.length, 1);
  assert.equal(moves[0][1].totalDx, 30);
  assert.equal(moves[0][1].totalDy, 30);
  assert.equal(moves[0][1].frameDx, 30);
  assert.equal(moves[0][1].frameDy, 30);

  h.gestures.pointerMove(7, 75, 65);
  h.advance(8);
  h.runFrame();
  assert.equal(h.events.filter((e) => e[0] === "dragmove").length, 1, "early rAF is deferred to 16ms cadence");
  h.advance(8);
  h.runFrame();
  const second = h.events.filter((e) => e[0] === "dragmove")[1][1];
  assert.equal(second.frameDx, 5);
  assert.equal(second.frameDy, 5);
  assert.equal(second.totalDx, 35);
  assert.equal(second.totalDy, 35);
});

test("drag end emits once with total displacement and suppresses clicks for 500ms", () => {
  const h = harness();
  h.gestures.pointerDown(1, 10, 10, { button: 0 });
  h.gestures.pointerMove(1, 20, 20);
  h.advance(16);
  h.runFrame();
  h.gestures.pointerMove(1, 30, 25);
  assert.equal(h.gestures.pointerUp(1, 30, 25), "drag");
  const ends = h.events.filter((e) => e[0] === "dragend");
  assert.equal(ends.length, 1);
  assert.equal(ends[0][1].totalDx, 20);
  assert.equal(ends[0][1].totalDy, 15);
  const moves = h.events.filter((e) => e[0] === "dragmove");
  assert.equal(moves.at(-1)[1].frameDx, 10);
  assert.equal(moves.at(-1)[1].frameDy, 5);

  assert.equal(h.tap(), "suppressed");
  h.advance(499);
  assert.equal(h.tap(), "suppressed");
  h.advance(1);
  assert.equal(h.tap(), "tap");
  h.advance(260);
  assert.equal(h.events.filter((e) => e[0] === "single").length, 1);
  assert.equal(h.events.filter((e) => e[0] === "double").length, 0);
});

test("drag cancels a pending first tap so releasing does not open quick chat", () => {
  const h = harness();
  h.tap();
  h.advance(80);
  h.gestures.pointerDown(2, 10, 10, { button: 0 });
  h.gestures.pointerMove(2, 20, 10);
  h.gestures.pointerUp(2, 20, 10);
  h.advance(1000);
  assert.deepEqual(h.events.map((e) => e[0]), ["dragstart", "dragmove", "dragend"]);
});

test("pointercancel cancels the drag without end/save and reports sent displacement for rollback", () => {
  const h = harness();
  h.gestures.pointerDown(1, 10, 10, { button: 0 });
  h.gestures.pointerMove(1, 20, 10);
  h.advance(16);
  h.runFrame();
  h.gestures.pointerMove(1, 40, 10);
  assert.equal(h.gestures.pointerCancel(1), "cancel");
  const cancels = h.events.filter((e) => e[0] === "dragcancel");
  assert.equal(cancels.length, 1);
  assert.equal(cancels[0][1].sentDx, 10);
  assert.equal(cancels[0][1].sentDy, 0);
  assert.equal(h.events.filter((e) => e[0] === "dragend").length, 0);
  assert.equal(h.gestures.isActive(), false);
  assert.equal(h.gestures.pointerUp(1, 40, 10), "ignored");
  h.advance(1000);
  assert.equal(h.events.filter((e) => e[0] === "single" || e[0] === "double").length, 0);
});

test("pointer cancel before threshold cancels the pending tap and does not click", () => {
  const h = harness();
  h.gestures.pointerDown(1, 10, 10, { button: 0 });
  assert.equal(h.gestures.pointerCancel(1), "cancel");
  assert.equal(h.gestures.pointerUp(1, 10, 10), "ignored");
  h.advance(400);
  assert.equal(h.events.length, 0);
});

test("only matching pointer id and primary button participate; second pointer is ignored", () => {
  const h = harness();
  assert.equal(h.gestures.pointerDown(1, 10, 10, { button: 2 }), false);
  assert.equal(h.gestures.pointerDown(1, 10, 10, { button: 0 }), true);
  assert.equal(h.gestures.pointerDown(2, 50, 50, { button: 0 }), false);
  assert.equal(h.gestures.pointerMove(2, 80, 80), false);
  assert.equal(h.gestures.pointerUp(2, 80, 80), "ignored");
  assert.equal(h.gestures.pointerUp(1, 10, 10), "tap");
  h.advance(260);
  assert.deepEqual(h.events.map((e) => e[0]), ["single"]);
});

test("destroy cancels pending timers and active drag frames", () => {
  const h = harness();
  h.tap();
  h.gestures.pointerDown(1, 10, 10, { button: 0 });
  h.gestures.destroy();
  h.advance(500);
  h.runFrame();
  assert.equal(h.events.length, 0);
});
