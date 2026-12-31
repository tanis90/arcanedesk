import assert from "node:assert/strict";
import { EventEmitter } from "node:events";
import test from "node:test";

import { PetWindowManager } from "../src/main/pet-window.js";

let frameSeq = 0;

class FakeWebContents extends EventEmitter {
  constructor() {
    super();
    this.mainFrame = { frameTreeNodeId: ++frameSeq };
    this.windowOpenHandler = null;
  }
  setWindowOpenHandler(handler) { this.windowOpenHandler = handler; }
  isDestroyed() { return false; }
}

class FakeWindow extends EventEmitter {
  constructor(options) {
    super();
    this.options = options;
    this.bounds = { x: options.x, y: options.y, width: options.width, height: options.height };
    this.webContents = new FakeWebContents();
    this.visible = false;
    this.focused = false;
    this.destroyed = false;
    this.loaded = null;
    this.alwaysOnTop = null;
    this.visibleOnAllWorkspaces = null;
  }
  loadFile(file, options) {
    this.loaded = { file, options };
    return Promise.resolve();
  }
  setAlwaysOnTop(value, level) { this.alwaysOnTop = { value, level }; }
  setVisibleOnAllWorkspaces(value, options) { this.visibleOnAllWorkspaces = { value, options }; }
  show() { this.visible = true; this.focused = true; }
  showInactive() { this.visible = true; }
  hide() { this.visible = false; this.focused = false; }
  focus() { this.focused = true; }
  isFocused() { return this.focused; }
  isVisible() { return this.visible; }
  isDestroyed() { return this.destroyed; }
  destroy() { this.destroyed = true; this.emit("closed"); }
  close() { this.destroy(); }
  setPosition(x, y) { this.bounds.x = x; this.bounds.y = y; }
  setBounds(bounds) { this.bounds = { ...bounds }; }
  getBounds() { return { ...this.bounds }; }
}

class FakeScreen extends EventEmitter {
  constructor() {
    super();
    this.cursor = { x: 100, y: 100 };
  }
  getCursorScreenPoint() { return this.cursor; }
  getAllDisplays() { return [{ id: 1, bounds: { x: 0, y: 0, width: 1920, height: 1080 } }]; }
  getPrimaryDisplay() { return this.getAllDisplays()[0]; }
  getDisplayNearestPoint() { return this.getAllDisplays()[0]; }
}

function harness({ platform = "win32", openExternal, log } = {}) {
  const created = [];
  const events = [];
  const menus = [];
  const screen = new FakeScreen();
  const Menu = {
    buildFromTemplate(template) {
      const menu = {
        template,
        popupOptions: null,
        popup(options) { this.popupOptions = options; },
      };
      menus.push(menu);
      return menu;
    },
  };
  const manager = new PetWindowManager({
    createWindow: (options) => {
      const win = new FakeWindow(options);
      created.push(win);
      return win;
    },
    screen,
    Menu,
    platform,
    petHtmlPath: "/fake/pet.html",
    preloadPath: "/fake/preload-pet.cjs",
    onEvent: (event) => events.push(event),
    openExternal,
    log,
  });
  return { manager, created, events, menus, screen };
}

test("creates fixed transparent icon and independent borderless bubble windows", () => {
  const h = harness();
  const result = h.manager.create({ position: { x: 300, y: 200 } });
  assert.equal(h.created.length, 2);
  const [icon, bubble] = h.created;
  assert.equal(icon.options.width, 84);
  assert.equal(icon.options.height, 72);
  assert.equal(icon.options.x, 300);
  assert.equal(icon.options.y, 200);
  assert.equal(bubble.options.width, 364);
  assert.equal(bubble.options.height, 516);
  for (const win of [icon, bubble]) {
    assert.equal(win.options.transparent, true);
    assert.equal(win.options.frame, false);
    assert.equal(win.options.resizable, false);
    assert.equal(win.options.skipTaskbar, true);
    assert.equal(win.options.alwaysOnTop, true);
    assert.equal(win.options.show, false);
    assert.equal(win.options.webPreferences.preload, "/fake/preload-pet.cjs");
    assert.equal(win.options.webPreferences.contextIsolation, true);
    assert.equal(win.options.webPreferences.nodeIntegration, false);
    assert.equal(win.options.webPreferences.sandbox, true);
    assert.equal(win.loaded.file, "/fake/pet.html");
  }
  assert.deepEqual(icon.loaded.options, { query: { surface: "icon" } });
  assert.deepEqual(bubble.loaded.options, { query: { surface: "bubble" } });
  assert.deepEqual(result.iconBounds, { x: 300, y: 200, width: 84, height: 72 });
  assert.equal(icon.alwaysOnTop.level, "floating");
});

test("showing the bubble never resizes or moves the icon window", () => {
  const h = harness();
  h.manager.create({ position: { x: 300, y: 200 } });
  const [icon, bubble] = h.created;
  h.manager.showIcon({ focus: false });
  assert.equal(icon.visible, true);
  h.manager.showBubble({ bounds: { x: 100, y: 50, width: 364, height: 516 }, focus: true });
  assert.equal(bubble.visible, true);
  assert.deepEqual(bubble.bounds, { x: 100, y: 50, width: 364, height: 516 });
  assert.deepEqual(icon.bounds, { x: 300, y: 200, width: 84, height: 72 });
  h.manager.setIconPosition({ x: 400, y: 250 });
  assert.deepEqual(icon.bounds, { x: 400, y: 250, width: 84, height: 72 });
});

test("macOS uses all-workspaces visible-on-full-screen and a high top level", () => {
  const h = harness({ platform: "darwin" });
  h.manager.create({ position: { x: 10, y: 20 } });
  const [icon] = h.created;
  assert.deepEqual(icon.alwaysOnTop, { value: true, level: "screen-saver" });
  assert.deepEqual(icon.visibleOnAllWorkspaces, { value: true, options: { visibleOnFullScreen: true } });
});

test("denies navigation, new windows and webviews, and forwards lifecycle events", () => {
  const h = harness();
  h.manager.create({ position: { x: 10, y: 20 } });
  const [icon] = h.created;
  const contents = icon.webContents;
  assert.deepEqual(contents.windowOpenHandler({ url: "https://example.com" }), { action: "deny" });
  let prevented = 0;
  contents.emit("will-navigate", { preventDefault: () => { prevented += 1; } });
  contents.emit("will-attach-webview", { preventDefault: () => { prevented += 1; } });
  assert.equal(prevented, 2);
  contents.emit("did-finish-load");
  icon.emit("blur");
  contents.emit("render-process-gone", {}, { reason: "crashed" });
  assert.deepEqual(h.events.map((event) => event.type), [
    "pet_ready", "pet_blur", "pet_renderer_gone",
  ]);
  assert.equal(h.events[0].target, "icon");
  assert.equal(h.events[2].reason, "crashed");
});

test("bubble window-open handler opens only HTTP(S) URLs externally and always denies", () => {
  const opened = [];
  const h = harness({ openExternal: (url) => opened.push(url) });
  h.manager.create({ position: { x: 10, y: 20 } });
  const handler = h.created[1].webContents.windowOpenHandler;
  for (const url of ["https://example.com", "http://example.com", "file:///etc/passwd", "javascript:alert(1)"]) {
    assert.deepEqual(handler({ url }), { action: "deny" });
  }
  assert.deepEqual(opened, ["https://example.com", "http://example.com"]);
});

test("bubble window-open failures are logged without unhandled rejections", async () => {
  const logs = [];
  const h = harness({
    openExternal: (url) => {
      if (url.endsWith("/sync")) throw new Error("sync failed");
      return Promise.reject(new Error("async failed"));
    },
    log: (...args) => logs.push(args),
  });
  h.manager.create({ position: { x: 10, y: 20 } });
  const handler = h.created[1].webContents.windowOpenHandler;
  assert.deepEqual(handler({ url: "https://example.com/sync" }), { action: "deny" });
  assert.deepEqual(handler({ url: "https://example.com/async" }), { action: "deny" });
  await new Promise((resolve) => setImmediate(resolve));
  assert.deepEqual(logs, [
    ["[pet-window] openExternal failed:", "sync failed"],
    ["[pet-window] openExternal failed:", "async failed"],
  ]);
});

test("context menu has three actions and a separator and uses default cursor anchor", () => {
  const h = harness();
  const actions = [];
  h.manager.create({ position: { x: 10, y: 20 } });
  const [icon] = h.created;
  assert.equal(h.manager.showContextMenu({ dnd: true, labels: { expand: "Open full chat" }, onAction: (action) => actions.push(action) }), true);
  assert.equal(h.menus.length, 1);
  const menu = h.menus[0];
  assert.equal(menu.popupOptions.window, icon);
  assert.equal("x" in menu.popupOptions, false);
  assert.equal("y" in menu.popupOptions, false);
  assert.equal(menu.template[0].label, "Open full chat");
  assert.equal(menu.template[1].type, "checkbox");
  assert.equal(menu.template[1].checked, true);
  assert.equal(menu.template[2].type, "separator");
  const actionable = menu.template.filter((entry) => typeof entry.click === "function");
  assert.equal(menu.template.length, 4);
  assert.equal(actionable.length, 3);
  assert.equal(menu.template.filter((entry) => entry.type === "separator").length, 1);
  for (const item of actionable) item.click();
  assert.deepEqual(actions, ["expand", "dnd", "exit"]);
  assert.deepEqual(h.events.filter((event) => event.type === "pet_menu"), [{ type: "pet_menu", open: true }]);
  menu.popupOptions.callback();
  assert.deepEqual(h.events.filter((event) => event.type === "pet_menu").at(-1), { type: "pet_menu", open: false });
});

test("destroyAll suppresses closed callbacks and recreate rebuilds only the requested window", () => {
  const h = harness();
  h.manager.create({ position: { x: 10, y: 20 } });
  const [icon, bubble] = h.created;
  h.events.length = 0;
  h.manager.destroyAll();
  assert.equal(icon.destroyed, true);
  assert.equal(bubble.destroyed, true);
  assert.equal(h.events.length, 0);

  h.manager.recreate("icon", { position: { x: 50, y: 60 }, visible: true });
  assert.equal(h.created.length, 3);
  const rebuilt = h.created[2];
  assert.deepEqual(rebuilt.bounds, { x: 50, y: 60, width: 84, height: 72 });
  assert.equal(rebuilt.visible, true);
  assert.equal(h.manager.getWebContents("icon"), rebuilt.webContents);
});

test("notifies onWebContents for hotkey binding on both Pet surfaces", () => {
  const seen = [];
  const created = [];
  const manager = new PetWindowManager({
    createWindow: (options) => { const win = new FakeWindow(options); created.push(win); return win; },
    platform: "win32",
    petHtmlPath: "/fake/pet.html",
    preloadPath: "/fake/preload-pet.cjs",
    onWebContents: (contents, target) => seen.push({ contents, target }),
  });
  manager.create({ position: { x: 10, y: 20 } });
  assert.deepEqual(seen.map((item) => item.target), ["icon", "bubble"]);
  assert.equal(seen[0].contents, created[0].webContents);
  assert.equal(seen[1].contents, created[1].webContents);
});

test("display changes are forwarded and listeners clean up", () => {
  const h = harness();
  const cleanup = h.manager.attachDisplayListeners();
  h.screen.emit("display-added");
  h.screen.emit("display-removed");
  h.screen.emit("display-metrics-changed");
  assert.equal(h.events.filter((event) => event.type === "pet_displays_changed").length, 3);
  cleanup();
  h.screen.emit("display-added");
  assert.equal(h.events.filter((event) => event.type === "pet_displays_changed").length, 3);
});
