// Thin Electron shell for the two pet windows:
//   icon  = fixed ~84x72 transparent always-on-top BrowserWindow
//   bubble = independent borderless always-on-top window for light chat / notices
// The icon window never changes bounds when the bubble opens (no union resize).
// Electron primitives are injected so the shell can be exercised with fakes.

import path from "node:path";
import { fileURLToPath } from "node:url";
import { PET_BUBBLE_SIZE, PET_ICON_SIZE } from "./pet-position.js";

const __dirname = path.dirname(fileURLToPath(import.meta.url));
const DEFAULT_HTML_PATH = path.join(__dirname, "..", "renderer", "pet.html");
const DEFAULT_PRELOAD_PATH = path.join(__dirname, "preload-pet.cjs");

const DEFAULT_LABELS = {
  expand: "展开完整对话",
  dnd: "勿扰",
  exit: "退出小桌",
};

export class PetWindowManager {
  /**
   * @param {{
   *   BrowserWindow?: any,
   *   createWindow?: (options: any) => any,
   *   screen?: any,
   *   Menu?: any,
   *   petHtmlPath?: string,
   *   preloadPath?: string,
   *   platform?: string,
   *   isDev?: boolean,
   *   onEvent?: (event: any) => void,
   *   onWebContents?: (contents: any, target: string) => void,
   *   openExternal?: (url: string) => any,
   *   log?: (...args: any[]) => void,
   * }} deps
   */
  constructor(deps = {}) {
    this.deps = deps;
    this.petHtmlPath = deps.petHtmlPath ?? DEFAULT_HTML_PATH;
    this.preloadPath = deps.preloadPath ?? DEFAULT_PRELOAD_PATH;
    this.platform = deps.platform ?? process.platform;
    this.log = deps.log ?? (() => {});
    this.iconWindow = null;
    this.bubbleWindow = null;
    this.iconBounds = null;
    this.bubbleBounds = null;
    this.destroying = false;
    this.displayCleanup = null;
  }

  #emit(event) {
    try { this.deps.onEvent?.(event); }
    catch (error) { this.log("[pet-window] event handler failed:", error?.message ?? error); }
  }

  #makeWindow(options) {
    if (typeof this.deps.createWindow === "function") return this.deps.createWindow(options);
    if (typeof this.deps.BrowserWindow === "function") return new this.deps.BrowserWindow(options);
    throw new Error("BrowserWindow factory is unavailable");
  }

  #windowOptions({ surface, bounds, focusable = true, transparent = true }) {
    return {
      ...(bounds ?? {}),
      width: bounds?.width ?? PET_ICON_SIZE.width,
      height: bounds?.height ?? PET_ICON_SIZE.height,
      frame: false,
      transparent,
      backgroundColor: "#00000000",
      resizable: false,
      movable: false,
      minimizable: false,
      maximizable: false,
      fullscreenable: false,
      skipTaskbar: true,
      alwaysOnTop: true,
      show: false,
      hasShadow: false,
      roundedCorners: false,
      focusable,
      acceptFirstMouse: true,
      title: surface === "bubble" ? "ArcaneDesk Mini Desk Chat" : "ArcaneDesk Mini Desk",
      webPreferences: {
        preload: this.preloadPath,
        contextIsolation: true,
        nodeIntegration: false,
        sandbox: true,
        webSecurity: true,
        devTools: Boolean(this.deps.isDev),
      },
    };
  }

  #bindWindowEvents(target, win) {
    const contents = win?.webContents;
    if (!contents) return;
    if (typeof contents.setWindowOpenHandler === "function") {
      contents.setWindowOpenHandler((/** @type {any} */ details) => {
        try {
          const url = details?.url;
          if (typeof url === "string" && /^https?:\/\//i.test(url)) {
            const opened = this.deps.openExternal?.(url);
            if (opened && typeof opened.catch === "function") {
              opened.catch((error) => this.log("[pet-window] openExternal failed:", error?.message ?? error));
            }
          }
        } catch (error) {
          this.log("[pet-window] openExternal failed:", error?.message ?? error);
        }
        return { action: "deny" };
      });
    }
    contents.on?.("will-navigate", (event) => {
      event?.preventDefault?.();
    });
    contents.on?.("will-attach-webview", (event) => {
      event?.preventDefault?.();
    });
    contents.on?.("did-finish-load", () => {
      if (!this.destroying) this.#emit({ type: "pet_ready", target });
    });
    contents.on?.("render-process-gone", (_event, details) => {
      if (!this.destroying) {
        this.#emit({ type: "pet_renderer_gone", target, reason: details?.reason ?? "crashed", details });
      }
    });
    win.on?.("blur", () => {
      if (!this.destroying) this.#emit({ type: "pet_blur", target });
    });
    try { this.deps.onWebContents?.(contents, target); }
    catch (error) { this.log("[pet-window] onWebContents failed:", error?.message ?? error); }
    win.on?.("closed", () => {
      if (target === "icon") this.iconWindow = null;
      else this.bubbleWindow = null;
      if (!this.destroying) this.#emit({ type: "pet_window_closed", target });
    });
  }

  #applyPlatformOptions(win) {
    if (this.platform === "darwin") {
      win.setAlwaysOnTop?.(true, "screen-saver");
      win.setVisibleOnAllWorkspaces?.(true, { visibleOnFullScreen: true });
    } else {
      win.setAlwaysOnTop?.(true, "floating");
    }
  }

  #loadSurface(win, surface) {
    const loaded = win.loadFile(this.petHtmlPath, { query: { surface } });
    if (loaded && typeof loaded.catch === "function") {
      loaded.catch((error) => this.log(`[pet-window] load ${surface} failed:`, error?.message ?? error));
    }
  }

  /** @param {any} [options] */
  create(options = {}) {
    const { position, bubbleBounds = null } = options ?? {};
    if (!position) throw new Error("Pet icon position is required");
    this.destroyAll();
    const iconBounds = {
      x: Math.round(position.x),
      y: Math.round(position.y),
      width: PET_ICON_SIZE.width,
      height: PET_ICON_SIZE.height,
    };
    const icon = this.#makeWindow(this.#windowOptions({
      surface: "icon",
      bounds: iconBounds,
      focusable: true,
    }));
    this.iconWindow = icon;
    this.iconBounds = { ...iconBounds };
    this.#applyPlatformOptions(icon);
    this.#bindWindowEvents("icon", icon);
    this.#loadSurface(icon, "icon");

    const bubble = this.#makeWindow(this.#windowOptions({
      surface: "bubble",
      bounds: bubbleBounds ?? {
        x: iconBounds.x,
        y: iconBounds.y,
        width: PET_BUBBLE_SIZE.width,
        height: PET_BUBBLE_SIZE.height,
      },
      focusable: true,
    }));
    this.bubbleWindow = bubble;
    this.bubbleBounds = bubbleBounds ? { ...bubbleBounds } : null;
    this.#applyPlatformOptions(bubble);
    this.#bindWindowEvents("bubble", bubble);
    this.#loadSurface(bubble, "bubble");
    return { iconBounds: { ...iconBounds }, bubbleBounds: this.bubbleBounds ? { ...this.bubbleBounds } : null };
  }

  /** @param {string} target @param {any} [options] */
  recreate(target, options = {}) {
    const { position, bubbleBounds = null, visible = true } = options ?? {};
    if (target === "icon") {
      this.destroy("icon");
      if (!position) throw new Error("Pet icon position is required");
      const iconBounds = {
        x: Math.round(position.x),
        y: Math.round(position.y),
        width: PET_ICON_SIZE.width,
        height: PET_ICON_SIZE.height,
      };
      const icon = this.#makeWindow(this.#windowOptions({ surface: "icon", bounds: iconBounds }));
      this.iconWindow = icon;
      this.iconBounds = { ...iconBounds };
      this.#applyPlatformOptions(icon);
      this.#bindWindowEvents("icon", icon);
      this.#loadSurface(icon, "icon");
      if (visible) this.showIcon({ focus: false });
      return icon;
    }
    if (target === "bubble") {
      this.destroy("bubble");
      const bounds = bubbleBounds ?? this.bubbleBounds ?? {
        x: this.iconBounds?.x ?? 0,
        y: this.iconBounds?.y ?? 0,
        width: PET_BUBBLE_SIZE.width,
        height: PET_BUBBLE_SIZE.height,
      };
      const bubble = this.#makeWindow(this.#windowOptions({ surface: "bubble", bounds }));
      this.bubbleWindow = bubble;
      this.bubbleBounds = { ...bounds };
      this.#applyPlatformOptions(bubble);
      this.#bindWindowEvents("bubble", bubble);
      this.#loadSurface(bubble, "bubble");
      if (visible) this.showBubble({ bounds, focus: false });
      return bubble;
    }
    throw new Error(`Unknown pet window target: ${target}`);
  }

  #alive(win) {
    return Boolean(win && !win.isDestroyed?.());
  }

  showIcon({ focus = false } = {}) {
    if (!this.#alive(this.iconWindow)) return false;
    if (focus) this.iconWindow.show?.();
    else if (typeof this.iconWindow.showInactive === "function") this.iconWindow.showInactive();
    else this.iconWindow.show?.();
    return true;
  }

  hideIcon() {
    if (this.#alive(this.iconWindow)) this.iconWindow.hide?.();
  }

  /** @param {any} [options] */
  showBubble(options = {}) {
    const { bounds, focus = true } = options ?? {};
    if (!this.#alive(this.bubbleWindow)) return false;
    if (bounds) this.setBubbleBounds(bounds);
    if (focus) {
      this.bubbleWindow.show?.();
      this.bubbleWindow.focus?.();
    } else if (typeof this.bubbleWindow.showInactive === "function") {
      this.bubbleWindow.showInactive();
    } else {
      this.bubbleWindow.show?.();
    }
    return true;
  }

  hideBubble() {
    if (this.#alive(this.bubbleWindow)) this.bubbleWindow.hide?.();
  }

  setIconPosition(position) {
    if (!this.#alive(this.iconWindow) || !position) return null;
    const x = Math.round(position.x);
    const y = Math.round(position.y);
    const width = this.iconBounds?.width ?? PET_ICON_SIZE.width;
    const height = this.iconBounds?.height ?? PET_ICON_SIZE.height;
    this.iconBounds = { x, y, width, height };
    if (typeof this.iconWindow.setPosition === "function") this.iconWindow.setPosition(x, y, false);
    else this.iconWindow.setBounds?.({ x, y, width, height });
    return { ...this.iconBounds };
  }

  setBubbleBounds(bounds) {
    if (!bounds) return null;
    const next = {
      x: Math.round(bounds.x),
      y: Math.round(bounds.y),
      width: Math.round(bounds.width ?? PET_BUBBLE_SIZE.width),
      height: Math.round(bounds.height ?? PET_BUBBLE_SIZE.height),
    };
    this.bubbleBounds = next;
    if (this.#alive(this.bubbleWindow)) this.bubbleWindow.setBounds?.(next);
    return { ...next };
  }

  getIconBounds() {
    if (this.#alive(this.iconWindow) && typeof this.iconWindow.getBounds === "function") {
      const bounds = this.iconWindow.getBounds();
      if (bounds) {
        this.iconBounds = { ...bounds };
        return { ...bounds };
      }
    }
    return this.iconBounds ? { ...this.iconBounds } : null;
  }

  getBubbleBounds() {
    if (this.#alive(this.bubbleWindow) && typeof this.bubbleWindow.getBounds === "function") {
      const bounds = this.bubbleWindow.getBounds();
      if (bounds) {
        this.bubbleBounds = { ...bounds };
        return { ...bounds };
      }
    }
    return this.bubbleBounds ? { ...this.bubbleBounds } : null;
  }

  getWindow(target) {
    return target === "icon" ? this.iconWindow : target === "bubble" ? this.bubbleWindow : null;
  }

  getWebContents(target) {
    const win = this.getWindow(target);
    return win?.webContents ?? null;
  }

  allWebContents() {
    return [this.getWebContents("icon"), this.getWebContents("bubble")].filter(Boolean);
  }

  isFocused(target) {
    const win = this.getWindow(target);
    return Boolean(this.#alive(win) && win.isFocused?.());
  }

  anyWindowFocused() {
    return this.isFocused("icon") || this.isFocused("bubble");
  }

  isVisible(target) {
    const win = this.getWindow(target);
    return Boolean(this.#alive(win) && win.isVisible?.());
  }

  focusWindow(target) {
    const win = this.getWindow(target);
    if (this.#alive(win)) { win.show?.(); win.focus?.(); return true; }
    return false;
  }

  destroy(target) {
    const win = this.getWindow(target);
    if (target === "icon") this.iconWindow = null;
    else if (target === "bubble") this.bubbleWindow = null;
    if (!win) return;
    const previous = this.destroying;
    this.destroying = true;
    try {
      if (!win.isDestroyed?.()) {
        if (typeof win.destroy === "function") win.destroy();
        else win.close?.();
      }
    } finally {
      this.destroying = previous;
    }
  }

  destroyAll() {
    const previous = this.destroying;
    this.destroying = true;
    try {
      for (const target of ["bubble", "icon"]) {
        const win = this.getWindow(target);
        if (!win) continue;
        if (target === "icon") this.iconWindow = null;
        else this.bubbleWindow = null;
        if (!win.isDestroyed?.()) {
          if (typeof win.destroy === "function") win.destroy();
          else win.close?.();
        }
      }
    } finally {
      this.destroying = previous;
    }
  }

  /** @param {any} [options] */
  showContextMenu(options = {}) {
    const {
      dnd = false,
      labels = {},
      onAction = (/** @type {string} */ _action) => {},
    } = options ?? {};
    if (!this.deps.Menu || !this.#alive(this.iconWindow)) return false;
    const text = { ...DEFAULT_LABELS, ...labels };
    const template = [
      { label: text.expand, click: () => onAction("expand") },
      { label: text.dnd, type: "checkbox", checked: Boolean(dnd), click: () => onAction("dnd") },
      { type: "separator" },
      { label: text.exit, click: () => onAction("exit") },
    ];
    const menu = this.deps.Menu.buildFromTemplate(template);
    this.#emit({ type: "pet_menu", open: true });
    menu.popup({
      window: this.iconWindow,
      callback: () => this.#emit({ type: "pet_menu", open: false }),
    });
    return true;
  }

  getCursorScreenPoint() {
    return this.deps.screen?.getCursorScreenPoint?.() ?? null;
  }

  getDisplays() {
    return this.deps.screen?.getAllDisplays?.() ?? [];
  }

  getPrimaryDisplay() {
    return this.deps.screen?.getPrimaryDisplay?.() ?? this.getDisplays()[0] ?? null;
  }

  getDisplayNearestPoint(point) {
    return this.deps.screen?.getDisplayNearestPoint?.(point) ?? null;
  }

  attachDisplayListeners() {
    if (this.displayCleanup) return this.displayCleanup;
    const screen = this.deps.screen;
    if (!screen || typeof screen.on !== "function") return () => {};
    const changed = () => this.#emit({ type: "pet_displays_changed" });
    screen.on("display-added", changed);
    screen.on("display-removed", changed);
    screen.on("display-metrics-changed", changed);
    this.displayCleanup = () => {
      screen.removeListener?.("display-added", changed);
      screen.removeListener?.("display-removed", changed);
      screen.removeListener?.("display-metrics-changed", changed);
      this.displayCleanup = null;
    };
    return this.displayCleanup;
  }
}

export { DEFAULT_LABELS as PET_MENU_DEFAULT_LABELS };
