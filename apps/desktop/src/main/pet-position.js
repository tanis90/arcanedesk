// Pure DIP geometry for the desktop pet. No Electron imports: main snapshots
// display records and passes them in, so the whole model is unit-testable.

export const PET_ICON_SIZE = Object.freeze({ width: 84, height: 72 });
export const PET_BUBBLE_SIZE = Object.freeze({ width: 364, height: 516 });
export const PET_MAX_OUTSIDE_RATIO = 0.25;
export const PET_DEFAULT_ANCHOR = Object.freeze({ corner: "rb", nx: 0.07, ny: 0.12 });

const finite = (value) => typeof value === "number" && Number.isFinite(value);
const validRect = (rect) => Boolean(rect) && finite(rect.x) && finite(rect.y)
  && finite(rect.width) && rect.width > 0 && finite(rect.height) && rect.height > 0;
const clamp = (value, min, max) => Math.min(max, Math.max(min, value));
const round = (value) => Math.round(value);
const round4 = (value) => Math.round(value * 10_000) / 10_000;

export function validatePetPosition(value) {
  if (value == null) return { ok: true, value: null };
  if (typeof value !== "object" || Array.isArray(value)) {
    return { ok: false, code: "INVALID_PET_POSITION", error: "Pet position must be an object" };
  }
  const idOk = value.displayId == null || finite(value.displayId);
  if (!idOk) return { ok: false, code: "INVALID_PET_POSITION", error: "Invalid displayId" };
  if (value.mode === "inside") {
    if (typeof value.corner !== "string" || !/^[lr][tb]$/.test(value.corner)
      || !finite(value.nx) || value.nx < 0 || value.nx > 1
      || !finite(value.ny) || value.ny < 0 || value.ny > 1) {
      return { ok: false, code: "INVALID_PET_POSITION", error: "Invalid inside anchor" };
    }
    return {
      ok: true,
      value: {
        mode: "inside",
        displayId: value.displayId ?? null,
        corner: value.corner,
        nx: round4(value.nx),
        ny: round4(value.ny),
      },
    };
  }
  if (value.mode === "absolute") {
    if (!finite(value.x) || !finite(value.y)) {
      return { ok: false, code: "INVALID_PET_POSITION", error: "Invalid absolute coordinates" };
    }
    return {
      ok: true,
      value: {
        mode: "absolute",
        displayId: value.displayId ?? null,
        x: round(value.x),
        y: round(value.y),
      },
    };
  }
  return { ok: false, code: "INVALID_PET_POSITION", error: "Unknown pet position mode" };
}

export function defaultPetPosition(displayId = null) {
  return {
    mode: "inside",
    displayId: displayId ?? null,
    corner: PET_DEFAULT_ANCHOR.corner,
    nx: PET_DEFAULT_ANCHOR.nx,
    ny: PET_DEFAULT_ANCHOR.ny,
  };
}

export function workAreaOf(display) {
  if (!display) return null;
  const area = validRect(display.workArea) ? display.workArea : display.bounds;
  return validRect(area) ? { x: area.x, y: area.y, width: area.width, height: area.height } : null;
}

export function normalizeDisplays(displays) {
  if (!Array.isArray(displays)) return [];
  return displays.filter((display) => display && validRect(display.bounds ?? display.workArea));
}

export function displayById(displays, id) {
  if (id == null) return null;
  return normalizeDisplays(displays).find((display) => display.id === id) ?? null;
}

export function primaryDisplay(displays) {
  const list = normalizeDisplays(displays);
  return list.find((display) => display.primary) ?? list[0] ?? null;
}

export function pointInRect(point, rect) {
  return Boolean(point && validRect(rect)
    && point.x >= rect.x && point.x <= rect.x + rect.width
    && point.y >= rect.y && point.y <= rect.y + rect.height);
}

export function displayForPoint(displays, point) {
  const list = normalizeDisplays(displays);
  if (!list.length || !point) return null;
  const exact = list.find((display) => pointInRect(point, workAreaOf(display)))
    ?? list.find((display) => pointInRect(point, display.bounds));
  if (exact) return exact;
  let best = null;
  let bestDistance = Infinity;
  for (const display of list) {
    const area = workAreaOf(display);
    if (!area) continue;
    const cx = area.x + area.width / 2;
    const cy = area.y + area.height / 2;
    const distance = Math.hypot(point.x - cx, point.y - cy);
    if (distance < bestDistance) {
      best = display;
      bestDistance = distance;
    }
  }
  return best ?? primaryDisplay(list);
}

export function displayForRect(displays, rect) {
  if (!validRect(rect)) return primaryDisplay(displays);
  return displayForPoint(displays, {
    x: rect.x + rect.width / 2,
    y: rect.y + rect.height / 2,
  });
}

export function workAreaForPoint(displays, point) {
  const display = displayForPoint(displays, point);
  return display ? workAreaOf(display) : null;
}

/** Anchor -> top-left window coordinates (DIP). Inside anchors follow the current Foundry content rect. */
export function positionFromAnchor(anchor, contentRect, size = PET_ICON_SIZE) {
  if (!anchor) return null;
  if (anchor.mode === "absolute") {
    return finite(anchor.x) && finite(anchor.y) ? { x: round(anchor.x), y: round(anchor.y) } : null;
  }
  if (anchor.mode !== "inside" || !validRect(contentRect)) return null;
  const normalized = validatePetPosition(anchor);
  if (!normalized.ok) return null;
  const value = normalized.value;
  const cx = value.corner[0] === "r"
    ? contentRect.x + contentRect.width - value.nx * contentRect.width
    : contentRect.x + value.nx * contentRect.width;
  const cy = value.corner[1] === "b"
    ? contentRect.y + contentRect.height - value.ny * contentRect.height
    : contentRect.y + value.ny * contentRect.height;
  return {
    x: round(cx - size.width / 2),
    y: round(cy - size.height / 2),
  };
}

/**
 * Top-left window coordinates -> inside anchor (nearest corner) or absolute when outside the content rect.
 * @param {any} position
 * @param {any} [options]
 */
export function anchorFromPosition(position, options = {}) {
  const { contentRect, displayId = null, size = PET_ICON_SIZE } = options ?? {};
  if (!position || !finite(position.x) || !finite(position.y)) return null;
  const x = round(position.x);
  const y = round(position.y);
  if (!validRect(contentRect)) {
    return { mode: "absolute", displayId: displayId ?? null, x, y };
  }
  const cx = x + size.width / 2;
  const cy = y + size.height / 2;
  const inside = cx >= contentRect.x && cx <= contentRect.x + contentRect.width
    && cy >= contentRect.y && cy <= contentRect.y + contentRect.height;
  if (!inside) return { mode: "absolute", displayId: displayId ?? null, x, y };
  const corner = `${cx > contentRect.x + contentRect.width / 2 ? "r" : "l"}${cy > contentRect.y + contentRect.height / 2 ? "b" : "t"}`;
  const nx = corner[0] === "r"
    ? (contentRect.x + contentRect.width - cx) / contentRect.width
    : (cx - contentRect.x) / contentRect.width;
  const ny = corner[1] === "b"
    ? (contentRect.y + contentRect.height - cy) / contentRect.height
    : (cy - contentRect.y) / contentRect.height;
  return {
    mode: "inside",
    displayId: displayId ?? null,
    corner,
    nx: round4(clamp(nx, 0, 1)),
    ny: round4(clamp(ny, 0, 1)),
  };
}

/**
 * Keep at least 75% of the icon inside the work area (no more than 25% outside).
 * Returns {x, y, nudged}. Coordinates are DIP top-left window coordinates.
 */
export function clampToWorkArea(position, workArea, size = PET_ICON_SIZE, maxOutside = PET_MAX_OUTSIDE_RATIO) {
  const x = finite(position?.x) ? position.x : 0;
  const y = finite(position?.y) ? position.y : 0;
  if (!validRect(workArea)) return { x: round(x), y: round(y), nudged: false };
  const ratio = clamp(maxOutside, 0, 1);
  const minX = workArea.x - size.width * ratio;
  const maxX = workArea.x + workArea.width - size.width * (1 - ratio);
  const minY = workArea.y - size.height * ratio;
  const maxY = workArea.y + workArea.height - size.height * (1 - ratio);
  const nx = clamp(x, minX, Math.max(minX, maxX));
  const ny = clamp(y, minY, Math.max(minY, maxY));
  return { x: round(nx), y: round(ny), nudged: nx !== x || ny !== y };
}

function clampToDisplay(position, displays, size) {
  const display = displayForPoint(displays, {
    x: position.x + size.width / 2,
    y: position.y + size.height / 2,
  });
  const workArea = workAreaOf(display);
  const clamped = clampToWorkArea(position, workArea, size);
  return { ...clamped, displayId: display?.id ?? null };
}

/**
 * Resolve the persisted pet anchor against current displays and the current
 * Foundry content rect. Missing displays or invalid coordinates fall back to
 * the default bottom-right anchor of the current content rect.
 * @param {any} saved
 * @param {any} [options]
 */
export function resolvePetPosition(saved, options = {}) {
  const { contentRect, displays = [], size = PET_ICON_SIZE } = options ?? {};
  const list = normalizeDisplays(displays);
  const validated = validatePetPosition(saved);
  let anchor = validated.ok ? validated.value : null;
  let fallback = false;
  const contentDisplay = validRect(contentRect)
    ? displayForRect(list, contentRect)
    : primaryDisplay(list);
  const contentDisplayId = contentDisplay?.id ?? null;

  if (!anchor) {
    if (saved != null) fallback = true;
    anchor = defaultPetPosition(contentDisplayId);
  } else if (anchor.displayId != null && !displayById(list, anchor.displayId)) {
    anchor = defaultPetPosition(contentDisplayId);
    fallback = true;
  } else if (anchor.displayId == null) {
    anchor = { ...anchor, displayId: contentDisplayId };
  }

  let position = positionFromAnchor(anchor, contentRect, size);
  if (!position) {
    anchor = defaultPetPosition(contentDisplayId);
    position = positionFromAnchor(anchor, contentRect, size) ?? { x: 0, y: 0 };
    fallback = true;
  }

  if (anchor.mode === "inside") {
    const targetDisplay = contentDisplay ?? displayById(list, anchor.displayId) ?? primaryDisplay(list);
    const clamped = clampToWorkArea(position, workAreaOf(targetDisplay), size);
    position = { x: clamped.x, y: clamped.y };
    return { anchor, position, displayId: targetDisplay?.id ?? null, fallback, nudged: clamped.nudged };
  }

  let targetDisplay = displayById(list, anchor.displayId) ?? displayForPoint(list, position);
  const workArea = workAreaOf(targetDisplay);
  if (!workArea || !pointInRect({
    x: position.x + size.width / 2,
    y: position.y + size.height / 2,
  }, targetDisplay.bounds ?? workArea) && list.length) {
    const nearest = displayForPoint(list, {
      x: position.x + size.width / 2,
      y: position.y + size.height / 2,
    });
    targetDisplay = nearest ?? targetDisplay;
  }
  const clamped = clampToWorkArea(position, workAreaOf(targetDisplay), size);
  position = { x: clamped.x, y: clamped.y };
  return { anchor, position, displayId: targetDisplay?.id ?? anchor.displayId ?? null, fallback, nudged: clamped.nudged };
}

/** @param {any} [options] */
export function beginDrag(options = {}) {
  const { windowPosition, cursor, size = PET_ICON_SIZE } = options ?? {};
  if (!windowPosition || !cursor || !finite(cursor.x) || !finite(cursor.y)) return null;
  return {
    startPosition: { x: round(windowPosition.x), y: round(windowPosition.y) },
    grabOffset: {
      x: cursor.x - windowPosition.x,
      y: cursor.y - windowPosition.y,
    },
    size: { width: size.width, height: size.height },
  };
}

/** Compute the next icon position from the current cursor point (screen DIP). */
/** @param {any} drag @param {any} cursor @param {any} [options] */
export function dragPosition(drag, cursor, options = {}) {
  const { displays = [], size = PET_ICON_SIZE, maxOutside = PET_MAX_OUTSIDE_RATIO } = options ?? {};
  if (!drag || !cursor || !finite(cursor.x) || !finite(cursor.y)) return null;
  const raw = {
    x: cursor.x - drag.grabOffset.x,
    y: cursor.y - drag.grabOffset.y,
  };
  const list = normalizeDisplays(displays);
  const display = displayForPoint(list, cursor) ?? displayForPoint(list, {
    x: raw.x + size.width / 2,
    y: raw.y + size.height / 2,
  });
  const clamped = clampToWorkArea(raw, workAreaOf(display), size, maxOutside);
  return {
    x: clamped.x,
    y: clamped.y,
    nudged: clamped.nudged,
    displayId: display?.id ?? null,
  };
}

/** Prefer above the icon; fall back below, then left/right, always clamped to the work area. */
/** @param {any} [options] */
export function computeBubbleBounds(options = {}) {
  const {
    iconBounds,
    bubbleSize = PET_BUBBLE_SIZE,
    workArea,
    padding = 8,
  } = options ?? {};
  const gap = Number.isFinite(options?.gap) ? options.gap : 6;
  if (!validRect(iconBounds) || !validRect(workArea)) return null;
  const width = Math.max(180, Math.min(bubbleSize.width, workArea.width - padding * 2));
  const height = Math.max(160, Math.min(bubbleSize.height, workArea.height - padding * 2));
  const iconCx = iconBounds.x + iconBounds.width / 2;
  const iconCy = iconBounds.y + iconBounds.height / 2;
  const minX = workArea.x + padding;
  const minY = workArea.y + padding;
  const maxX = Math.max(minX, workArea.x + workArea.width - width - padding);
  const maxY = Math.max(minY, workArea.y + workArea.height - height - padding);
  let placement = "above";
  let x = iconCx - width / 2;
  let y = iconBounds.y - gap - height;

  if (y < minY) {
    placement = "below";
    y = iconBounds.y + iconBounds.height + gap;
    if (y > maxY) {
      const left = iconBounds.x - gap - width;
      const right = iconBounds.x + iconBounds.width + gap;
      if (left >= minX) {
        placement = "left";
        x = left;
        y = iconCy - height / 2;
      } else if (right + width <= workArea.x + workArea.width - padding) {
        placement = "right";
        x = right;
        y = iconCy - height / 2;
      } else {
        placement = "below";
        y = maxY;
      }
    }
  }
  return {
    x: round(clamp(x, minX, maxX)),
    y: round(clamp(y, minY, maxY)),
    width,
    height,
    placement,
  };
}

export function nudgeToDisplays(position, { displays = [], size = PET_ICON_SIZE } = {}) {
  const list = normalizeDisplays(displays);
  if (!position || !list.length) return { ...position, nudged: false, displayId: list[0]?.id ?? null };
  return clampToDisplay({ x: position.x, y: position.y }, list, size);
}
