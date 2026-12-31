import assert from "node:assert/strict";
import test from "node:test";

import {
  PET_BUBBLE_SIZE,
  PET_ICON_SIZE,
  anchorFromPosition,
  beginDrag,
  clampToWorkArea,
  computeBubbleBounds,
  defaultPetPosition,
  dragPosition,
  positionFromAnchor,
  resolvePetPosition,
  validatePetPosition,
} from "../src/main/pet-position.js";

const DISPLAY_A = {
  id: 1,
  primary: true,
  bounds: { x: 0, y: 0, width: 1920, height: 1080 },
  workArea: { x: 0, y: 0, width: 1920, height: 1040 },
};
const DISPLAY_B = {
  id: 2,
  primary: false,
  bounds: { x: 1920, y: 0, width: 1920, height: 1080 },
  workArea: { x: 1920, y: 0, width: 1920, height: 1040 },
};

test("validates inside and absolute anchors and rejects malformed data", () => {
  assert.deepEqual(validatePetPosition(null), { ok: true, value: null });
  assert.equal(validatePetPosition({ mode: "inside", displayId: 1, corner: "rb", nx: 0.1, ny: 0.2 }).ok, true);
  assert.equal(validatePetPosition({ mode: "inside", displayId: 1, corner: "xx", nx: 0.1, ny: 0.2 }).ok, false);
  assert.equal(validatePetPosition({ mode: "inside", displayId: 1, corner: "lt", nx: 1.2, ny: 0.2 }).ok, false);
  assert.equal(validatePetPosition({ mode: "absolute", displayId: 2, x: 10, y: 20 }).ok, true);
  assert.equal(validatePetPosition({ mode: "absolute", displayId: 2, x: Number.NaN, y: 20 }).ok, false);
  assert.equal(validatePetPosition({ mode: "floating" }).ok, false);
});

test("inside anchors resolve against the current Foundry content rect", () => {
  const anchor = defaultPetPosition(1);
  const rect = { x: 100, y: 36, width: 1000, height: 800 };
  const pos = positionFromAnchor(anchor, rect, PET_ICON_SIZE);
  // center = (100 + 1000 - 0.07*1000, 36 + 800 - 0.12*800)
  assert.deepEqual(pos, { x: 988, y: 704 });

  const moved = positionFromAnchor(anchor, { ...rect, width: 800, height: 600 });
  assert.ok(moved.x < pos.x && moved.y < pos.y);
});

test("anchorFromPosition stores inside anchors near the content rect and absolute outside", () => {
  const contentRect = { x: 100, y: 36, width: 1000, height: 800 };
  const inside = anchorFromPosition({ x: 988, y: 704 }, { contentRect, displayId: 1 });
  assert.equal(inside.mode, "inside");
  assert.equal(inside.corner, "rb");
  assert.equal(inside.displayId, 1);
  assert.ok(inside.nx > 0.05 && inside.nx < 0.1);
  assert.ok(inside.ny > 0.1 && inside.ny < 0.15);

  const outside = anchorFromPosition({ x: 1800, y: 100 }, { contentRect, displayId: 1 });
  assert.deepEqual(outside, { mode: "absolute", displayId: 1, x: 1800, y: 100 });
});

test("clampToWorkArea keeps at least 75% of the icon visible", () => {
  const workArea = { x: 0, y: 0, width: 1000, height: 800 };
  const left = clampToWorkArea({ x: -50, y: 100 }, workArea, PET_ICON_SIZE);
  assert.equal(left.x, -Math.round(PET_ICON_SIZE.width * 0.25));
  assert.equal(left.nudged, true);

  const right = clampToWorkArea({ x: 990, y: 100 }, workArea, PET_ICON_SIZE);
  assert.equal(right.x, 1000 - Math.round(PET_ICON_SIZE.width * 0.75));
  assert.equal(right.nudged, true);

  const slight = clampToWorkArea({ x: -10, y: 10 }, workArea, PET_ICON_SIZE);
  assert.equal(slight.nudged, false);
  assert.deepEqual(slight, { x: -10, y: 10, nudged: false });
});

test("missing display or invalid saved anchor falls back to the current Foundry bottom-right", () => {
  const contentRect = { x: 100, y: 36, width: 1000, height: 800 };
  const missing = resolvePetPosition(
    { mode: "absolute", displayId: 99, x: 3000, y: 3000 },
    { contentRect, displays: [DISPLAY_A], size: PET_ICON_SIZE },
  );
  assert.equal(missing.fallback, true);
  assert.equal(missing.displayId, 1);
  assert.equal(missing.anchor.mode, "inside");
  assert.equal(missing.anchor.corner, "rb");

  const invalid = resolvePetPosition({ mode: "absolute", displayId: 1, x: "nope", y: 1 }, {
    contentRect,
    displays: [DISPLAY_A],
    size: PET_ICON_SIZE,
  });
  assert.equal(invalid.fallback, true);
  assert.equal(invalid.anchor.mode, "inside");

  const validAbsolute = resolvePetPosition(
    { mode: "absolute", displayId: 1, x: 1700, y: 700 },
    { contentRect, displays: [DISPLAY_A], size: PET_ICON_SIZE },
  );
  assert.equal(validAbsolute.fallback, false);
  assert.equal(validAbsolute.anchor.mode, "absolute");
  assert.deepEqual(validAbsolute.position, { x: 1700, y: 700 });
});

test("inside anchor follows main-window content changes without rewriting the anchor", () => {
  const anchor = { mode: "inside", displayId: 1, corner: "lb", nx: 0.2, ny: 0.25 };
  const first = resolvePetPosition(anchor, {
    contentRect: { x: 100, y: 36, width: 1000, height: 800 },
    displays: [DISPLAY_A],
  });
  const second = resolvePetPosition(anchor, {
    contentRect: { x: 100, y: 36, width: 1400, height: 900 },
    displays: [DISPLAY_A],
  });
  assert.notDeepEqual(first.position, second.position);
  assert.equal(first.anchor.corner, "lb");
  assert.equal(second.anchor.corner, "lb");
});

test("dragging uses screen cursor DIP and supports moving to another display", () => {
  const drag = beginDrag({ windowPosition: { x: 1000, y: 500 }, cursor: { x: 1010, y: 510 } });
  assert.deepEqual(drag.grabOffset, { x: 10, y: 10 });

  const moved = dragPosition(drag, { x: 2500, y: 300 }, {
    displays: [DISPLAY_A, DISPLAY_B],
    size: PET_ICON_SIZE,
  });
  assert.equal(moved.displayId, 2);
  assert.equal(moved.x, 2490);
  assert.equal(moved.y, 290);
  assert.equal(moved.nudged, false);

  const clamped = dragPosition(drag, { x: 3835, y: 300 }, {
    displays: [DISPLAY_A, DISPLAY_B],
    size: PET_ICON_SIZE,
  });
  assert.equal(clamped.displayId, 2);
  assert.equal(clamped.nudged, true);
  assert.equal(clamped.x, 1920 + 1920 - Math.round(PET_ICON_SIZE.width * 0.75));
});

test("bubble placement prefers above, falls back below, then side, and clamps to work area", () => {
  assert.equal(PET_BUBBLE_SIZE.width, 364);
  assert.equal(PET_BUBBLE_SIZE.height, 516);

  const workArea = { x: 0, y: 0, width: 1920, height: 1040 };
  const above = computeBubbleBounds({
    iconBounds: { x: 1800, y: 900, width: 84, height: 72 },
    bubbleSize: PET_BUBBLE_SIZE,
    workArea,
  });
  assert.equal(above.placement, "above");
  assert.equal(above.x, 1920 - 364 - 8);
  assert.equal(above.y, 900 - 6 - 516);
  assert.equal(above.width, 364);
  assert.equal(above.height, 516);

  const below = computeBubbleBounds({
    iconBounds: { x: 800, y: 20, width: 84, height: 72 },
    bubbleSize: PET_BUBBLE_SIZE,
    workArea,
  });
  assert.equal(below.placement, "below");
  assert.equal(below.x, 800 + 84 / 2 - 364 / 2);
  assert.equal(below.y, 20 + 72 + 6);
  assert.equal(below.width, 364);
  assert.equal(below.height, 516);

  const sideWorkArea = { x: 0, y: 0, width: 800, height: 600 };
  const side = computeBubbleBounds({
    iconBounds: { x: 700, y: 300, width: 84, height: 72 },
    bubbleSize: PET_BUBBLE_SIZE,
    workArea: sideWorkArea,
  });
  assert.equal(side.placement, "left");
  assert.ok(side.x + side.width <= 700);
  assert.ok(side.y >= 8 && side.y + side.height <= 600 - 8);

  const tiny = computeBubbleBounds({
    iconBounds: { x: 20, y: 20, width: 84, height: 72 },
    bubbleSize: PET_BUBBLE_SIZE,
    workArea: { x: 0, y: 0, width: 320, height: 400 },
  });
  assert.ok(tiny.width <= 320 - 16);
  assert.ok(tiny.height <= 400 - 16);
});

test("bubble gap accepts finite overrides and defaults non-finite values to 6", () => {
  const options = {
    iconBounds: { x: 800, y: 900, width: 84, height: 72 },
    workArea: { x: 0, y: 0, width: 1920, height: 1040 },
  };

  assert.equal(computeBubbleBounds({ ...options, gap: 20 }).y, 900 - 20 - 516);
  assert.equal(computeBubbleBounds({ ...options, gap: 0 }).y, 900 - 516);
  assert.equal(computeBubbleBounds({ ...options, gap: Number.NaN }).y, 900 - 6 - 516);
  assert.equal(computeBubbleBounds({ ...options, gap: Number.POSITIVE_INFINITY }).y, 900 - 6 - 516);
});
