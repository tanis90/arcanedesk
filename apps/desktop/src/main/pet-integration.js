// One-call Pet installation for the main process. Everything Electron/Browser/
// notification/registry-specific is injected through deps; this module only
// adapts the existing Pet modules and keeps ownership in their controllers.

import { readFileSync } from "node:fs";
import path from "node:path";

import { PetModeController, PET_IPC_CHANNELS, PET_STATE, registerPetIpcHandlers } from "./pet-mode-controller.js";
import { PetWindowManager } from "./pet-window.js";
import { UiStore } from "./ui-store.js";
import {
  ConversationCommandService,
  MAX_IMAGE_B64,
  MAX_IMAGES,
} from "./conversation-command-service.js";
import { RendererEventRouter } from "./renderer-event-router.js";

const MIME_BY_EXT = {
  png: "image/png",
  jpg: "image/jpeg",
  jpeg: "image/jpeg",
  webp: "image/webp",
  gif: "image/gif",
};

const MIRRORED_PET_TYPES = new Set([
  "task_toast",
  "notification_nav",
  "notification-nav",
  "pet_tray_hint",
]);

const safe = (fn) => {
  try { return fn(); }
  catch { return undefined; }
};

/** @param {any} [deps] */
export function createPetIntegration(deps = {}) {
  if (!deps || typeof deps !== "object") throw new TypeError("deps object is required");
  const electron = deps.electron ?? {
    BrowserWindow: deps.BrowserWindow,
    screen: deps.screen,
    Menu: deps.Menu,
    dialog: deps.dialog,
    shell: deps.shell,
  };
  const { BrowserWindow, screen, Menu, dialog, shell } = electron ?? {};
  const openExternal = typeof deps.openExternal === "function"
    ? deps.openExternal
    : (typeof shell?.openExternal === "function" ? (url) => shell.openExternal(url) : undefined);
  const ipcMain = deps.ipcMain;
  if (!ipcMain || typeof ipcMain.handle !== "function") {
    throw new TypeError("deps.ipcMain with handle() is required");
  }
  if (typeof deps.rawEmitMain !== "function") {
    throw new TypeError("deps.rawEmitMain is required");
  }
  const uiFile = deps.uiFile ?? deps.uiStoreFile ?? (
    typeof deps.configPath === "function" ? deps.configPath("ui.json") : null
  ) ?? (deps.userDataDir ? path.join(deps.userDataDir, "config", "ui.json") : null);
  const uiStore = deps.uiStore ?? (uiFile ? new UiStore({ file: uiFile }) : null);
  if (!uiStore) throw new TypeError("deps.uiFile, deps.configPath or deps.uiStore is required");

  const log = typeof deps.log === "function" ? deps.log : () => {};
  const platform = deps.platform ?? process.platform;
  const rawEmitMain = deps.rawEmitMain;
  const browserSessions = deps.browserSessions ?? null;
  const projector = deps.projector ?? deps.activePanelProjector ?? null;
  const activityCenter = deps.activityCenter ?? null;
  const desktopNotifications = deps.desktopNotifications ?? null;
  const petHtmlPath = deps.petHtmlPath ?? deps.paths?.petHtmlPath;
  const preloadPath = deps.preloadPath ?? deps.paths?.preloadPath;
  const isDev = Boolean(deps.isDev ?? deps.paths?.isDev);

  const getMainWindow = typeof deps.getMainWindow === "function"
    ? deps.getMainWindow
    : () => (typeof deps.mainWindow === "function" ? deps.mainWindow() : deps.mainWindow ?? null);
  const registries = (() => {
    const out = [];
    const add = (value) => {
      if (!value) return;
      if (Array.isArray(value)) { for (const item of value) add(item); return; }
      if (!out.includes(value)) out.push(value);
    };
    add(deps.registries);
    if (deps.registries && !Array.isArray(deps.registries) && typeof deps.registries === "object") {
      for (const value of Object.values(deps.registries)) add(value);
    }
    add(deps.registry);
    return out;
  })();
  const unifiedController = deps.unifiedController ?? deps.modeController ?? null;

  const errorText = typeof deps.errorText === "function"
    ? deps.errorText
    : (key) => (typeof deps.translate === "function" ? deps.translate(key) : key);

  function resolveLocale() {
    if (typeof deps.resolveLocale === "function") {
      try {
        const value = deps.resolveLocale();
        if (value === "zh-CN" || value === "en-US") return value;
      } catch { /* fall through */ }
    }
    const pref = uiStore.getLocale();
    if (pref === "zh-CN" || pref === "en-US") return pref;
    return deps.systemLocale === "en-US" ? "en-US" : "zh-CN";
  }

  function applyTheme(theme) {
    if (typeof deps.applyTheme !== "function") return;
    try { deps.applyTheme(theme); }
    catch (error) { log("[pet-integration] applyTheme failed:", error?.message ?? error); }
  }

  function applyLocale(resolved, pref) {
    if (typeof deps.applyLocale !== "function") return;
    try { deps.applyLocale(resolved, pref); }
    catch (error) { log("[pet-integration] applyLocale failed:", error?.message ?? error); }
  }

  function readUi() {
    return { ...(uiStore.extras ?? {}), ...uiStore.snapshot() };
  }

  async function writeUi(patch) {
    const result = await uiStore.update(patch ?? {});
    if (result.ok) {
      if (patch && Object.prototype.hasOwnProperty.call(patch, "theme")) applyTheme(result.theme);
      if (patch && Object.prototype.hasOwnProperty.call(patch, "locale")) {
        const resolved = result.locale === "auto" ? resolveLocale() : result.locale;
        applyLocale(resolved, result.locale);
      }
    }
    return result;
  }

  async function setTheme(theme) {
    const result = await uiStore.setTheme(theme);
    if (result.ok) applyTheme(result.theme);
    return result;
  }

  async function setLocale(pref) {
    const result = await uiStore.setLocale(pref);
    if (result.ok) {
      const resolved = pref === "auto" ? resolveLocale() : pref;
      applyLocale(resolved, pref);
      return { ...result, resolved };
    }
    return result;
  }

  function status() {
    return { ok: true, ...uiStore.status() };
  }

  // ---------- session / host access ----------

  function lookupHost(sessionId) {
    if (!sessionId) return null;
    const unifiedSnap = safe(() => unifiedController?.snapshot?.());
    if (unifiedSnap?.host && safe(() => unifiedSnap.host.describeCurrent?.()?.id) === sessionId) {
      return unifiedSnap.host;
    }
    for (const registry of registries) {
      const active = registry?.activeHost;
      if (active && safe(() => active.describeCurrent?.()?.id) === sessionId) return active;
      const hosts = safe(() => registry?.allHosts?.()) ?? [];
      const match = hosts.find?.((host) => safe(() => host?.describeCurrent?.()?.id) === sessionId);
      if (match) return match;
    }
    return null;
  }

  async function findHost(sessionId) {
    if (typeof deps.findHost === "function") return deps.findHost(sessionId);
    const known = lookupHost(sessionId);
    if (known) return known;
    for (const registry of registries) {
      try {
        const found = await registry?.get?.(sessionId);
        if (found) return found;
      } catch { /* try getOrLoad below */ }
      try {
        const loaded = await registry?.getOrLoad?.(sessionId);
        if (loaded) return loaded;
      } catch { /* next registry */ }
    }
    return null;
  }

  function currentMainSessionId() {
    if (typeof deps.getCurrentSessionId === "function") {
      try { return deps.getCurrentSessionId() ?? null; }
      catch { /* fallback */ }
    }
    const unifiedSnap = safe(() => unifiedController?.snapshot?.());
    const unifiedId = safe(() => unifiedSnap?.host?.describeCurrent?.()?.id);
    if (unifiedId) return unifiedId;
    for (const registry of registries) {
      const id = safe(() => registry?.activeHost?.describeCurrent?.()?.id);
      if (id) return id;
    }
    return null;
  }

  function getGenerationFor(host) {
    if (typeof deps.getGeneration === "function") {
      try {
        const value = deps.getGeneration(host);
        if (Number.isInteger(value)) return value;
      } catch { /* fall through */ }
    }
    const unifiedSnap = safe(() => unifiedController?.snapshot?.());
    if (unifiedSnap && Number.isInteger(unifiedSnap.generation)) {
      if (unifiedSnap.host === host || !host || unifiedSnap.mode === host?.profile?.mode) {
        return unifiedSnap.generation;
      }
    }
    if (Number.isInteger(host?.generation)) return host.generation;
    return 0;
  }

  function expectedGenerationFor(host) {
    if (typeof deps.getExpectedGeneration === "function") {
      try { return deps.getExpectedGeneration(host); }
      catch { /* fall through */ }
    }
    const unifiedSnap = safe(() => unifiedController?.snapshot?.());
    if (unifiedSnap && Number.isInteger(unifiedSnap.generation)
      && (unifiedSnap.host === host || unifiedSnap.mode === host?.profile?.mode)) {
      return unifiedSnap.generation;
    }
    return Number.isInteger(host?.generation) ? host.generation : null;
  }

  function browserSnapshotFor(sessionId) {
    if (!browserSessions || !sessionId) return null;
    try { return browserSessions.snapshot?.(sessionId) ?? null; }
    catch { return null; }
  }

  function panelStateFor(sessionId, browserSnap = null) {
    const fromSnapshot = browserSnap?.panel ?? null;
    if (fromSnapshot) return fromSnapshot;
    try { return browserSessions?.panelState?.(sessionId) ?? null; }
    catch { return null; }
  }

  function foundryViewAvailable(sessionId) {
    if (browserSessions) {
      if (browserSessions.isTombstoned?.(sessionId)) return false;
      const view = safe(() => browserSessions.getViewForSession?.(sessionId));
      const hasContext = typeof browserSessions.hasContext === "function"
        ? safe(() => browserSessions.hasContext(sessionId))
        : Boolean(view || browserSnapshotFor(sessionId)?.live);
      if (!hasContext || !view) return false;
      return true;
    }
    return typeof deps.hasFoundryView === "function" ? Boolean(deps.hasFoundryView(sessionId)) : false;
  }

  function sessionContextFromHost(host, sessionId) {
    if (!host || !sessionId) return null;
    const browserSnap = browserSnapshotFor(sessionId);
    const panel = panelStateFor(sessionId, browserSnap);
    const panelOpen = Boolean(panel?.panelOpen);
    const foundryAvailable = foundryViewAvailable(sessionId) && !host.deleting && !host.retired;
    const surface = panel?.preferredSurface === "reader" ? "reader" : "foundry";
    const task = host.task ? { id: host.task.id ?? null, state: host.task.state ?? "idle" } : null;
    return {
      sessionId,
      mode: host.profile?.mode ?? unifiedController?.snapshot?.()?.mode ?? "prep",
      generation: getGenerationFor(host),
      panelOpen,
      foundryAvailable: Boolean(panelOpen && foundryAvailable),
      surface,
      task,
      taskState: host.task?.state ?? "idle",
      deleting: Boolean(host.deleting),
      retired: Boolean(host.retired),
    };
  }

  function currentSessionContext() {
    if (typeof deps.getSessionContext === "function") return deps.getSessionContext();
    const sessionId = currentMainSessionId();
    if (!sessionId) return null;
    const host = lookupHost(sessionId);
    return host ? sessionContextFromHost(host, sessionId) : null;
  }

  async function resolveSessionContext(sessionId) {
    if (typeof deps.resolveSessionContext === "function") return deps.resolveSessionContext(sessionId);
    if (typeof sessionId !== "string" || !sessionId) return null;
    let host = lookupHost(sessionId);
    if (!host) {
      try { host = await findHost(sessionId); }
      catch { host = null; }
    }
    return host ? sessionContextFromHost(host, sessionId) : null;
  }

  function sessionTitleFor(sessionId) {
    if (!sessionId) return "";
    if (typeof deps.sessionTitle === "function") {
      try {
        const value = deps.sessionTitle(sessionId);
        if (typeof value === "string" && value) return value;
      } catch { /* fall through */ }
    }
    if (typeof deps.getSessionTitle === "function") {
      try {
        const value = deps.getSessionTitle(sessionId);
        if (typeof value === "string" && value) return value;
      } catch { /* fall through */ }
    }
    try {
      const row = activityCenter?.get?.(sessionId);
      if (row?.name) return String(row.name);
    } catch { /* fall through */ }
    const host = lookupHost(sessionId);
    const name = safe(() => host?.describeCurrent?.()?.name);
    return typeof name === "string" && name ? name : sessionId;
  }

  function getFoundryContentRect() {
    if (typeof deps.getFoundryContentRect === "function") {
      try { return deps.getFoundryContentRect(); }
      catch { return null; }
    }
    const win = getMainWindow();
    if (!win || safe(() => win.isDestroyed?.())) return null;
    let bounds = safe(() => win.getContentBounds?.());
    if (!bounds) bounds = safe(() => win.getBounds?.());
    if (!bounds) return null;
    const topOffset = Number.isFinite(deps.topOffset) ? deps.topOffset : 36;
    return {
      x: bounds.x,
      y: bounds.y + topOffset,
      width: bounds.width,
      height: Math.max(0, bounds.height - topOffset),
    };
  }

  function captureMainWindow() {
    if (typeof deps.captureMainWindow === "function") return deps.captureMainWindow();
    const win = getMainWindow();
    if (!win || safe(() => win.isDestroyed?.())) {
      return { normalBounds: null, maximized: false, fullScreen: false, chatWidthPx: deps.getChatWidthPx?.() ?? null };
    }
    return {
      normalBounds: safe(() => win.getNormalBounds?.()) ?? safe(() => win.getBounds?.()) ?? null,
      maximized: Boolean(safe(() => win.isMaximized?.())),
      fullScreen: Boolean(safe(() => win.isFullScreen?.())),
      chatWidthPx: typeof deps.getChatWidthPx === "function" ? safe(() => deps.getChatWidthPx()) : null,
    };
  }

  function restoreMainWindowScene(scene) {
    if (!scene) return;
    if (typeof deps.restoreMainWindowScene === "function") {
      try { deps.restoreMainWindowScene(scene); }
      catch (error) { log("[pet-integration] restoreMainWindowScene failed:", error?.message ?? error); }
      return;
    }
    const win = getMainWindow();
    if (!win || safe(() => win.isDestroyed?.())) return;
    try {
      if (scene.fullScreen) {
        if (!win.isFullScreen?.()) win.setFullScreen?.(true);
        return;
      }
      if (win.isFullScreen?.()) win.setFullScreen?.(false);
      if (scene.maximized) {
        if (!win.isMaximized?.()) win.maximize?.();
      } else {
        if (win.isMaximized?.()) win.unmaximize?.();
        if (scene.normalBounds) win.setBounds?.(scene.normalBounds);
      }
      if (Number.isFinite(scene.chatWidthPx) && typeof deps.setChatWidthPx === "function") {
        deps.setChatWidthPx(scene.chatWidthPx);
      }
    } catch (error) {
      log("[pet-integration] restore main window fallback failed:", error?.message ?? error);
    }
  }

  function restoreMainWindow() {
    if (typeof deps.restoreMainWindow === "function") {
      try { deps.restoreMainWindow(); }
      catch (error) { log("[pet-integration] restoreMainWindow failed:", error?.message ?? error); }
      return;
    }
    const win = getMainWindow();
    if (!win || safe(() => win.isDestroyed?.())) return;
    try {
      if (win.isMinimized?.()) win.restore?.();
      win.show?.();
      win.focus?.();
    } catch (error) { log("[pet-integration] restore main window failed:", error?.message ?? error); }
  }

  function isMainWindowHiddenOrMinimized() {
    const win = getMainWindow();
    if (!win || safe(() => win.isDestroyed?.())) return true;
    return !safe(() => win.isVisible?.()) || Boolean(safe(() => win.isMinimized?.()));
  }

  function isWindowVisible(win) {
    return Boolean(win && !safe(() => win.isDestroyed?.()) && safe(() => win.isVisible?.()));
  }

  function isWindowFocused(win) {
    return Boolean(win && !safe(() => win.isDestroyed?.()) && safe(() => win.isFocused?.()));
  }

  let controller = null;
  let commandService = null;
  let eventRouter = null;
  let integrationRef = null;
  let lastNotificationTargetRoute = null;

  function isMainWindowForeground() {
    const win = getMainWindow();
    return isWindowVisible(win) && isWindowFocused(win) && !safe(() => win.isMinimized?.());
  }

  function isForeground() {
    if (controller?.isActive) {
      // §7.2/9.5: either the main window or a Pet surface counts as the app being foreground.
      if (isMainWindowForeground()) return true;
      const icon = petWindow.getWindow?.("icon");
      const bubble = petWindow.getWindow?.("bubble");
      return (isWindowVisible(icon) && isWindowFocused(icon))
        || (isWindowVisible(bubble) && isWindowFocused(bubble));
    }
    if (typeof deps.isMainForeground === "function") {
      try { return Boolean(deps.isMainForeground()); }
      catch { /* fall through */ }
    }
    return isMainWindowForeground();
  }

  function currentSession() {
    if (controller?.isActive) return controller.sessionId ?? null;
    return currentMainSessionId();
  }

  // ---------- Pet window / events ----------

  const hotkeyDetachments = new Set();
  const hotkeyDetachmentByContents = new WeakMap();
  function attachToggleHotkey(webContents) {
    if (!webContents || !controller) return () => {};
    const cacheable = typeof webContents === "object" || typeof webContents === "function";
    if (cacheable) {
      const existing = hotkeyDetachmentByContents.get(webContents);
      if (existing) return existing;
    }
    const detach = controller.attachToggleHotkey(webContents);
    const wrapped = () => {
      try { detach?.(); }
      finally {
        hotkeyDetachments.delete(wrapped);
        if (cacheable && hotkeyDetachmentByContents.get(webContents) === wrapped) {
          hotkeyDetachmentByContents.delete(webContents);
        }
      }
    };
    hotkeyDetachments.add(wrapped);
    if (cacheable) hotkeyDetachmentByContents.set(webContents, wrapped);
    return wrapped;
  }

  function sendToPet(event) {
    if (!event || typeof event !== "object") return 0;
    const payload = { ...event, sessionId: event.sessionId ?? controller?.sessionId ?? null };
    if (event.type === "notification_target") payload.notificationNav = true;
    let delivered = 0;
    for (const contents of petWindow.allWebContents()) {
      if (!contents || safe(() => contents.isDestroyed?.())) continue;
      try {
        contents.send?.(PET_IPC_CHANNELS.event, payload);
        delivered += 1;
      } catch { /* window closing */ }
    }
    return delivered;
  }

  function emitToMain(event) {
    try { rawEmitMain(event); }
    catch (error) { log("[pet-integration] rawEmitMain failed:", error?.message ?? error); }
  }

  const petWindow = new PetWindowManager({
    BrowserWindow,
    screen,
    Menu,
    openExternal,
    petHtmlPath,
    preloadPath,
    platform,
    isDev,
    log,
    onEvent: (event) => { controller?.handleWindowEvent(event); },
    onWebContents: (contents) => { attachToggleHotkey(contents); },
  });

  // ---------- projector adapters (ActivePanelProjector + BrowserSessionManager) ----------

  function applyPetLayout(active, sessionId = null) {
    const payload = { active: Boolean(active), sessionId };
    try {
      if (typeof deps.setPetLayoutMode === "function") return deps.setPetLayoutMode(payload);
      if (typeof deps.applyPetLayout === "function") return deps.applyPetLayout(payload);
    } catch (error) {
      log("[pet-integration] pet layout callback failed:", error?.message ?? error);
    }
    return undefined;
  }

  function projectorUnavailable() {
    return { ok: false, code: "PROJECTION_UNAVAILABLE", error: "ActivePanelProjector API unavailable" };
  }

  function projectorHasFoundryApi() {
    return Boolean(projector && typeof projector.activate === "function" && typeof projector.showFoundry === "function");
  }

  async function projectFoundry(sessionId) {
    const activated = await projector.activate(sessionId);
    if (activated === false || activated?.ok === false) {
      return {
        ok: false,
        code: activated?.code ?? "PROJECTION_FAILED",
        error: activated?.error ?? "Unable to activate session projection",
      };
    }
    const shown = await projector.showFoundry();
    if (shown === false || shown?.ok === false) {
      return {
        ok: false,
        code: shown?.code ?? "PROJECTION_FAILED",
        error: shown?.error ?? "Unable to project Foundry view",
      };
    }
    return { ok: true };
  }

  const petProjector = {
    async enterPet({ sessionId }) {
      const context = await resolveSessionContext(sessionId);
      if (!context || !context.panelOpen || !context.foundryAvailable) {
        return { ok: false, code: "NO_ACTIVE_FOUNDRY", error: "Session has no active Foundry view" };
      }
      if (!projectorHasFoundryApi()) return projectorUnavailable();
      let projected;
      try { projected = await projectFoundry(sessionId); }
      catch (error) { return { ok: false, code: error?.code ?? "PROJECTION_FAILED", error: error?.message ?? String(error) }; }
      if (!projected.ok) return projected;
      try { browserSessions?.setPetSession?.(sessionId); } catch { /* best effort */ }
      try { browserSessions?.setProjected?.(sessionId); } catch { /* best effort */ }
      applyPetLayout(true, sessionId);
      try { projector.layout?.(); } catch { /* main owns layout retries */ }
      return { ok: true };
    },

    async exitPet({ savedScene, sessionId, switched = false, restoreSessionScene = true, restoreSurface = null }) {
      if (!projector || typeof projector !== "object") return projectorUnavailable();
      try { browserSessions?.setPetSession?.(null); } catch { /* best effort */ }
      applyPetLayout(false, sessionId ?? savedScene?.sessionId ?? null);
      /** @type {any} */
      let restored = { ok: true };
      try {
        if (restoreSessionScene && !switched && restoreSurface) {
          if (restoreSurface.panelOpen === false) {
            restored = typeof projector.closePanel === "function"
              ? (projector.closePanel() ?? { ok: true })
              : { ok: false, code: "PROJECTION_UNAVAILABLE", error: "ActivePanelProjector.closePanel unavailable" };
          } else if (restoreSurface.surface === "reader") {
            restored = typeof projector.switchSurface === "function"
              ? (projector.switchSurface("reader") ?? { ok: true })
              : { ok: false, code: "PROJECTION_UNAVAILABLE", error: "ActivePanelProjector.switchSurface unavailable" };
          } else if (typeof projector.showFoundry === "function") {
            restored = (await projector.showFoundry()) ?? { ok: true };
          } else {
            restored = { ok: false, code: "PROJECTION_UNAVAILABLE", error: "ActivePanelProjector.showFoundry unavailable" };
          }
        } else if (sessionId && typeof projector.activate === "function" && projector.activeSessionId !== sessionId) {
          restored = (await projector.activate(sessionId)) ?? { ok: true };
        } else if (sessionId && typeof projector.activate === "function") {
          restored = (await projector.activate(sessionId)) ?? { ok: true };
        }
      } catch (error) {
        restored = { ok: false, code: error?.code ?? "PROJECTION_FAILED", error: error?.message ?? String(error) };
      }
      try { projector.layout?.(); } catch { /* best effort */ }
      if (restored === false) return { ok: false, code: "PROJECTION_FAILED", error: "Unable to restore projection" };
      return restored;
    },

    async switchPetSession({ sessionId }) {
      const context = await resolveSessionContext(sessionId);
      if (!context || !context.panelOpen || !context.foundryAvailable) {
        return { ok: false, code: "NO_ACTIVE_FOUNDRY", error: "Session has no active Foundry view" };
      }
      if (!projectorHasFoundryApi()) return projectorUnavailable();
      let projected;
      try { projected = await projectFoundry(sessionId); }
      catch (error) { return { ok: false, code: error?.code ?? "PROJECTION_FAILED", error: error?.message ?? String(error) }; }
      if (!projected.ok) return projected;
      try { browserSessions?.setPetSession?.(sessionId); } catch { /* best effort */ }
      try { browserSessions?.setProjected?.(sessionId); } catch { /* best effort */ }
      applyPetLayout(true, sessionId);
      try { projector.layout?.(); } catch { /* best effort */ }
      return { ok: true };
    },
  };

  // ---------- snapshot / notifications / sessions ----------

  function getFoundryStatus(sessionId) {
    if (typeof deps.getFoundryStatus === "function") {
      try { return deps.getFoundryStatus(sessionId); }
      catch { /* fall through */ }
    }
    if (!browserSessions || !sessionId) return "ok";
    const snap = browserSnapshotFor(sessionId);
    if (!snap) return "ok";
    if (snap.needsManualRetry || snap.crash?.needsManualRetry) return "recovering";
    if (controller?.isActive && snap.live === false) return "lost";
    return "ok";
  }

  function getFoundryError(sessionId) {
    if (typeof deps.getFoundryError === "function") {
      try { return deps.getFoundryError(sessionId) ?? null; }
      catch { /* fall through */ }
    }
    const snap = browserSnapshotFor(sessionId);
    const value = snap?.crash?.error ?? snap?.crash?.reason ?? null;
    return typeof value === "string" && value ? value : null;
  }

  function listFoundrySessions(currentId) {
    if (typeof deps.listFoundrySessions === "function") {
      const rows = deps.listFoundrySessions(currentId) ?? [];
      return (Array.isArray(rows) ? rows : []).map((row) => {
        const id = row?.sessionId ?? row?.id;
        return {
          id,
          sessionId: id,
          title: row?.title ?? row?.name ?? sessionTitleFor(id),
          name: row?.name ?? row?.title ?? sessionTitleFor(id),
          hasFoundry: Boolean(row?.hasFoundry ?? row?.foundryAvailable ?? true),
          active: Boolean(row?.active ?? (id === currentId)),
          state: row?.state ?? "idle",
        };
      }).filter((row) => row.id);
    }
    const out = [];
    const seen = new Set();
    const entries = safe(() => browserSessions?.listSessionEntries?.()) ?? [];
    for (const entry of entries) {
      const id = entry?.sessionId;
      if (!id || seen.has(id)) continue;
      if (browserSessions?.isTombstoned?.(id)) continue;
      const browserSnap = browserSnapshotFor(id);
      const panel = panelStateFor(id, browserSnap);
      if (!panel?.panelOpen) continue;
      const usable = foundryViewAvailable(id) || Boolean(
        entry?.webContents && !safe(() => entry.webContents.isDestroyed?.()) && !safe(() => entry.webContents.isCrashed?.()),
      );
      if (!usable) continue;
      const host = lookupHost(id);
      if (host?.deleting || host?.retired) continue;
      const idTitle = sessionTitleFor(id);
      out.push({
        id,
        sessionId: id,
        title: idTitle,
        name: idTitle,
        hasFoundry: true,
        active: id === currentId,
        state: safe(() => activityCenter?.get?.(id)?.state) ?? host?.task?.state ?? "idle",
      });
      seen.add(id);
    }
    if (currentId && !seen.has(currentId) && controller?.isActive && controller.sessionId === currentId) {
      const title = sessionTitleFor(currentId);
      out.unshift({
        id: currentId,
        sessionId: currentId,
        title,
        name: title,
        hasFoundry: true,
        active: true,
        state: safe(() => activityCenter?.get?.(currentId)?.state) ?? controller.taskState ?? "idle",
      });
    }
    return out;
  }

  function listNotifications(currentId) {
    if (typeof deps.listNotifications === "function") {
      try { return deps.listNotifications(currentId) ?? []; }
      catch { return []; }
    }
    const toasts = desktopNotifications?.toasts;
    if (!(toasts instanceof Map)) return [];
    const out = [];
    for (const [mapKey, entry] of toasts) {
      const notice = entry?.notice && typeof entry.notice === "object" ? entry.notice : null;
      const toast = entry?.toast && typeof entry.toast === "object" ? entry.toast : notice;
      if (!notice) continue;
      const sessionId = notice.sessionId ?? toast?.sessionId;
      if (typeof sessionId !== "string" || !sessionId) continue;
      const target = notice.target && typeof notice.target === "object"
        ? notice.target
        : (toast?.target && typeof toast.target === "object" ? toast.target : null);
      const targetId = target?.attentionId ?? target?.replyKey ?? target?.messageId ?? target?.toolCallId
        ?? target?.key ?? notice.attentionId ?? notice.replyKey ?? toast?.targetId ?? null;
      const row = safe(() => activityCenter?.get?.(sessionId)) ?? null;
      out.push({
        id: typeof toast?.id === "string" && toast.id ? toast.id : String(mapKey),
        key: notice.key ?? null,
        sessionId,
        sessionTitle: notice.name || sessionTitleFor(sessionId) || sessionId,
        kind: notice.kind ?? "completed",
        title: notice.title ?? notice.summary ?? "",
        summary: notice.summary ?? notice.sub ?? "",
        targetId,
        taskId: notice.taskId ?? toast?.taskId ?? null,
        ...(target ? { target: { ...target } } : {}),
        stale: row == null || row.available === false,
      });
    }
    return out;
  }

  function decoratePetSnapshot(snapshot, context = null) {
    const ui = uiStore.snapshot();
    const pet = controller.snapshot();
    const sessionId = snapshot?.sessionId ?? context?.sessionId ?? controller.sessionId;
    const locale = resolveLocale();
    const title = snapshot?.session?.name || sessionTitleFor(sessionId);
    const task = snapshot?.task ?? null;
    const expanded = controller.state === PET_STATE.PET_EXPANDED;
    const onboardingRequired = Boolean(pet.onboardingRequired);
    const onboardingSeenVersion = Number.isInteger(ui.onboardingVersion) ? ui.onboardingVersion : 0;
    const decoratedPet = {
      ...pet,
      expanded,
      locale,
      onboardingSeenVersion,
      onboardingSeen: !onboardingRequired,
      notificationNav: controller.notificationNav,
      restoring: controller.restoring,
      menuOpen: controller.menuOpen,
      fileDialogOpen: controller.fileDialogOpen,
    };
    return {
      ...snapshot,
      ok: true,
      sessionId,
      sessionTitle: title || sessionId,
      session: {
        ...(snapshot?.session && typeof snapshot.session === "object" ? snapshot.session : {}),
        id: sessionId,
        name: title || snapshot?.session?.name || "",
        title: title || sessionId,
      },
      taskId: task?.id ?? snapshot?.taskId ?? snapshot?.attentions?.find?.((item) => item?.state === "pending")?.taskId ?? "",
      taskTitle: task?.title ?? title ?? "",
      taskState: task?.state ?? pet.taskState ?? "idle",
      pinned: Boolean(pet.pinned),
      dnd: Boolean(pet.dnd),
      expanded,
      dragging: Boolean(pet.dragging),
      onboardingVersion: controller.onboardingVersion,
      onboardingSeenVersion,
      onboardingSeen: onboardingSeenVersion >= controller.onboardingVersion,
      onboardingRequired,
      locale,
      sessions: listFoundrySessions(sessionId),
      notifications: listNotifications(sessionId),
      foundryStatus: getFoundryStatus(sessionId),
      foundryError: getFoundryError(sessionId),
      position: petWindow.getIconBounds?.() ?? pet.position ?? null,
      menuOpen: Boolean(controller.menuOpen),
      filePickerOpen: Boolean(controller.fileDialogOpen),
      notificationNav: Boolean(controller.notificationNav),
      restoring: Boolean(controller.restoring),
      storageError: Boolean(ui.storageError),
      pet: decoratedPet,
    };
  }

  /** @param {any} sessionId @param {any} [options] */
  async function loadPetSnapshotInternal(sessionId, options = {}) {
    const { historyQuery = undefined, context = null } = options ?? {};
    const binding = context ?? controller.getCommandContext();
    if (!binding?.sessionId) return { ok: false, code: "NO_PET_SESSION", error: "Pet has no bound session" };
    const result = await commandService.snapshot({
      ...binding,
      sessionId: sessionId ?? binding.sessionId,
      caller: "pet",
      historyQuery,
    });
    if (!result?.ok) return result;
    return decoratePetSnapshot(result, binding);
  }

  function normalizeNotificationInput(input) {
    if (!input || typeof input !== "object") return null;
    const sourceNotice = input.notice && typeof input.notice === "object" ? input.notice : input;
    const sessionId = typeof sourceNotice.sessionId === "string" && sourceNotice.sessionId
      ? sourceNotice.sessionId
      : (typeof input.sessionId === "string" ? input.sessionId : null);
    if (!sessionId) return null;
    const inputId = typeof sourceNotice.id === "string" ? sourceNotice.id
      : (typeof input.id === "string" ? input.id : null);
    let entryNotice = null;
    const toasts = desktopNotifications?.toasts;
    if (toasts instanceof Map) {
      if (inputId && toasts.has(inputId)) entryNotice = toasts.get(inputId)?.notice ?? null;
      if (!entryNotice) {
        for (const entry of toasts.values()) {
          const notice = entry?.notice;
          if (!notice || notice.sessionId !== sessionId) continue;
          if (inputId && (entry?.toast?.id === inputId || notice.key === inputId)) {
            entryNotice = notice;
            break;
          }
          if (input.taskId && notice.taskId === input.taskId && (!input.kind || notice.kind === input.kind || notice.kind === "waiting_user")) {
            entryNotice = notice;
            break;
          }
        }
      }
    }
    const merged = entryNotice ? { ...entryNotice, ...sourceNotice, ...(input.notice ? input.notice : {}) } : { ...sourceNotice };
    const rawKind = merged.kind ?? input.kind ?? null;
    const kind = rawKind === "waiting" ? "waiting_user" : rawKind;
    let key = typeof merged.key === "string" && merged.key ? merged.key : (typeof input.key === "string" && input.key ? input.key : null);
    if (!key && inputId) {
      const prefix = `${sessionId}:`;
      key = inputId.startsWith(prefix) ? inputId.slice(prefix.length) : inputId;
    }
    const attentionId = merged.attentionId ?? input.attentionId ?? null;
    const approvalId = merged.approvalId ?? input.approvalId ?? null;
    const taskId = merged.taskId ?? input.taskId ?? null;
    if (!key) {
      if (kind === "waiting_user") {
        const fromTarget = attentionId ?? input.targetId ?? merged.target?.attentionId ?? null;
        if (fromTarget) key = `question:${fromTarget}`;
        else if (approvalId) key = `approval:${approvalId}`;
      } else if (taskId && kind) {
        key = `task:${taskId}:${kind}`;
      }
    }
    const target = merged.target && typeof merged.target === "object"
      ? { ...merged.target }
      : (input.target && typeof input.target === "object" ? { ...input.target } : undefined);
    return {
      sessionId,
      ...(key ? { key } : {}),
      ...(kind ? { kind } : {}),
      ...(taskId != null ? { taskId } : {}),
      ...(attentionId != null ? { attentionId } : {}),
      ...(approvalId != null ? { approvalId } : {}),
      ...(typeof merged.replyKey === "string" && merged.replyKey ? { replyKey: merged.replyKey } : {}),
      ...(typeof merged.name === "string" && merged.name ? { name: merged.name } : {}),
      ...(target ? { target } : {}),
    };
  }

  /** @param {any} input @param {any} [options] */
  async function activateNotification(input, options = {}) {
    if (!desktopNotifications || typeof desktopNotifications.clickToast !== "function") {
      return { ok: false, code: "NOTIFICATION_UNAVAILABLE", error: "Notification routing is unavailable" };
    }
    const inputId = typeof input?.id === "string" ? input.id
      : (typeof input?.toast?.id === "string" ? input.toast.id : null);
    let fallbackNotice = null;
    if (!inputId) {
      fallbackNotice = normalizeNotificationInput(input);
      if (!fallbackNotice) return { ok: false, code: "INVALID_NOTICE", error: "Invalid notification target" };
    }
    const caller = options?.caller === "main" ? "main" : "pet";
    lastNotificationTargetRoute = null;
    let clicked;
    try {
      // Reuse DesktopNotifications' two-phase validation + claimed dedupe; for toast
      // ids clickToast() reads the stored authoritative notice and never bypasses it.
      clicked = inputId
        ? await desktopNotifications.clickToast(inputId)
        : await desktopNotifications.clickToast(fallbackNotice);
    } catch (error) {
      return { ok: false, code: error?.code ?? "NOTIFICATION_FAILED", error: error?.message ?? String(error) };
    }
    if (!clicked?.ok) {
      return { ok: false, code: clicked?.code ?? "STALE_TARGET", error: "Notification is stale" };
    }
    const pendingRoute = lastNotificationTargetRoute;
    lastNotificationTargetRoute = null;
    const routed = pendingRoute ? await pendingRoute : null;
    if (routed?.ok === false) return routed;
    const result = {
      ok: true,
      action: routed?.action ?? "notification_target",
      sessionId: routed?.sessionId ?? fallbackNotice?.sessionId ?? input?.sessionId ?? null,
    };
    try { await deps.onNotificationActivated?.({ notice: fallbackNotice ?? input, result, caller }); }
    catch (error) { log("[pet-integration] onNotificationActivated failed:", error?.message ?? error); }
    return result;
  }

  function dismissNotification(input) {
    const id = typeof input === "string" ? input : (typeof input?.id === "string" ? input.id : null);
    if (!id) return { ok: false, code: "INVALID_REQUEST", error: "Invalid notification id" };
    try { desktopNotifications?.dismissToast?.(id); } catch { /* best effort */ }
    const toasts = desktopNotifications?.toasts;
    if (toasts instanceof Map) {
      for (const [key, entry] of [...toasts]) {
        if (key === id || entry?.toast?.id === id || entry?.notice?.key === id) {
          try { desktopNotifications.removeToast?.(key); } catch { /* best effort */ }
          try { desktopNotifications.dismissToast?.(key); } catch { /* best effort */ }
        }
      }
    }
    return { ok: true };
  }

  /** @param {any} [context] */
  async function retry(context = {}) {
    const binding = controller.getCommandContext();
    if (!binding) return { ok: false, code: "NOT_IN_PET", error: "Pet mode is not active" };
    const requested = context?.sessionId;
    if (requested && requested !== binding.sessionId) {
      return { ok: false, code: "SESSION_NOT_BOUND", error: "Session is not bound to the pet" };
    }
    const snapshot = await commandService.snapshot({ ...binding, caller: "pet", historyQuery: { limit: 20 } });
    if (!snapshot?.ok) return snapshot;
    const history = Array.isArray(snapshot.history) ? snapshot.history : [];
    const lastUser = [...history].reverse().find((row) => row?.role === "user" && String(row?.text ?? "").trim());
    if (!lastUser) return { ok: false, code: "NOTHING_TO_RETRY", error: "No previous user message to retry" };
    return commandService.submit(
      { ...binding, caller: "pet" },
      { text: String(lastUser.text), images: [], submitMethod: "retry" },
    );
  }

  /** @param {any} [options] */
  async function pickImages(options = {}) {
    const { window: parentWindow } = options ?? {};
    if (!dialog || typeof dialog.showOpenDialog !== "function") {
      return { ok: false, code: "IMAGE_PICKER_UNAVAILABLE", error: "Image picker is unavailable" };
    }
    const parent = parentWindow && !safe(() => parentWindow.isDestroyed?.()) ? parentWindow : getMainWindow();
    const dialogOptions = {
      properties: ["openFile", "multiSelections"],
      filters: [{ name: "Images", extensions: ["png", "jpg", "jpeg", "webp", "gif"] }],
    };
    let picked;
    try {
      picked = parent ? await dialog.showOpenDialog(parent, dialogOptions) : await dialog.showOpenDialog(dialogOptions);
    } catch (error) {
      return { ok: false, code: "IMAGE_PICKER_FAILED", error: error?.message ?? String(error) };
    }
    if (!picked || picked.canceled) return { ok: true, cancelled: true, images: [] };
    const filePaths = Array.isArray(picked.filePaths) ? picked.filePaths.slice(0, MAX_IMAGES) : [];
    const images = [];
    for (const file of filePaths) {
      const ext = path.extname(String(file)).slice(1).toLowerCase();
      const mimeType = MIME_BY_EXT[ext];
      if (!mimeType) {
        return { ok: false, code: "UNSUPPORTED_IMAGE", error: `Unsupported image type: ${ext || "unknown"}` };
      }
      let bytes;
      try { bytes = readFileSync(file); }
      catch (error) { return { ok: false, code: "IMAGE_READ_FAILED", error: error?.message ?? String(error) }; }
      const data = bytes.toString("base64");
      if (!data || data.length > MAX_IMAGE_B64) {
        return { ok: false, code: "IMAGE_TOO_LARGE", error: "Image exceeds the allowed size" };
      }
      images.push({ data, mimeType });
    }
    return { ok: true, images };
  }

  // ---------- session binding / lifecycle ----------

  function updateScheduler(sessionId, host = null) {
    try {
      if (typeof deps.setActiveSession === "function") {
        deps.setActiveSession(sessionId ?? null);
        return;
      }
      if (deps.scheduler?.setActiveSession) {
        deps.scheduler.setActiveSession(sessionId ?? null);
        return;
      }
      if (host?.scheduler?.setActiveSession) {
        host.scheduler.setActiveSession(sessionId ?? null);
        return;
      }
      for (const registry of registries) {
        const hosts = safe(() => registry?.allHosts?.()) ?? [];
        const found = hosts.find((item) => item?.scheduler?.setActiveSession);
        if (found) {
          found.scheduler.setActiveSession(sessionId ?? null);
          return;
        }
      }
    } catch (error) {
      log("[pet-integration] scheduler update failed:", error?.message ?? error);
    }
  }

  function syncBinding(sessionId) {
    try {
      if (browserSessions?.setPetSession) browserSessions.setPetSession(sessionId ?? null);
    } catch (error) { log("[pet-integration] setPetSession failed:", error?.message ?? error); }
    if (sessionId) {
      updateScheduler(sessionId);
      try { activityCenter?.opened?.(sessionId); } catch { /* best effort */ }
    } else {
      updateScheduler(currentMainSessionId());
    }
    try { deps.onBindingChanged?.(sessionId); }
    catch (error) { log("[pet-integration] onBindingChanged failed:", error?.message ?? error); }
  }

  async function bindSessionInternal(sessionId, meta = {}) {
    let host = lookupHost(sessionId);
    if (!host) {
      try { host = await findHost(sessionId); }
      catch (error) { return { ok: false, code: error?.code ?? "BIND_FAILED", error: error?.message ?? String(error) }; }
    }
    if (!host) return { ok: false, code: "SESSION_NOT_FOUND", error: "Session not found" };
    if (host.deleting || host.retired) return { ok: false, code: "SESSION_DELETING", error: "Session is not available" };
    let custom = null;
    if (typeof deps.bindSession === "function") {
      try { custom = await deps.bindSession(sessionId, { ...meta, host }); }
      catch (error) { return { ok: false, code: error?.code ?? "BIND_FAILED", error: error?.message ?? String(error) }; }
      if (custom === false || custom?.ok === false) {
        return { ok: false, code: custom?.code ?? "BIND_FAILED", error: custom?.error ?? "Unable to bind session" };
      }
    } else {
      for (const registry of registries) {
        const hosts = safe(() => registry?.allHosts?.()) ?? [];
        if (!hosts.includes(host)) continue;
        if (registry.activeHost === host) continue;
        const sessionPath = safe(() => host.describeCurrent?.()?.path);
        try {
          if (typeof registry.select === "function" && sessionPath) {
            await registry.select(sessionPath, false, (Number.isInteger(registry.selection) ? registry.selection : 0) + 1);
          } else if ("activeHost" in registry) {
            registry.activeHost = host;
          }
        } catch (error) {
          return { ok: false, code: error?.code ?? "BIND_FAILED", error: error?.message ?? String(error) };
        }
      }
      try { unifiedController?.activate?.(host); } catch { /* best effort */ }
    }
    try { browserSessions?.setProjected?.(sessionId); } catch { /* best effort */ }
    updateScheduler(sessionId, host);
    try { activityCenter?.opened?.(sessionId); } catch { /* best effort */ }
    if (typeof deps.onSessionBound === "function") {
      try { await deps.onSessionBound(sessionId, { host, source: meta?.source, custom }); }
      catch (error) { log("[pet-integration] onSessionBound failed:", error?.message ?? error); }
    } else if (typeof deps.bindSession !== "function") {
      try {
        const payload = typeof host.currentPayload === "function" ? host.currentPayload() : null;
        const mode = host.profile?.mode ?? "prep";
        const generation = getGenerationFor(host);
        if (payload && typeof payload === "object") {
          emitToMain({ type: "session_switched", ...payload, sessionId, mode, generation });
        } else {
          emitToMain({ type: "session_switched", sessionId, mode, generation });
        }
      } catch (error) { log("[pet-integration] session_switched emit failed:", error?.message ?? error); }
    }
    return { ok: true, sessionId, host };
  }

  function buildMainLocateNotice(sessionId, notice, meta = {}) {
    const source = notice && typeof notice === "object" ? notice : {};
    const metaNotice = meta?.notice && typeof meta.notice === "object" ? meta.notice : null;
    const merged = metaNotice ? { ...metaNotice, ...source } : { ...source };
    const target = merged.target && typeof merged.target === "object"
      ? { ...merged.target }
      : (meta?.target && typeof meta.target === "object" ? { ...meta.target } : {});
    const fullNotice = { ...merged, sessionId: merged.sessionId ?? sessionId ?? null };
    for (const field of [
      "reason", "targetId", "taskId", "messageId", "toolCallId", "attentionId",
      "approvalId", "replyKey", "notificationId", "key", "kind",
    ]) {
      if (fullNotice[field] == null && meta?.[field] != null) fullNotice[field] = meta[field];
    }
    for (const field of [
      "sessionId", "taskId", "key", "kind", "replyKey", "attentionId",
      "approvalId", "messageId", "toolCallId", "targetId", "notificationId",
    ]) {
      if (fullNotice[field] == null && target[field] != null) fullNotice[field] = target[field];
      if (target[field] == null && fullNotice[field] != null) target[field] = fullNotice[field];
    }
    if (fullNotice.sessionId != null && target.sessionId == null) target.sessionId = fullNotice.sessionId;
    fullNotice.target = target;
    return { notice: fullNotice, target };
  }

  async function locateInMainChatInternal(sessionId, notice = null, meta = {}) {
    const { notice: fullNotice, target } = buildMainLocateNotice(sessionId, notice, meta);
    const locateMeta = { ...(meta && typeof meta === "object" ? meta : {}), notice: fullNotice, target };
    if (typeof deps.locateInMainChat === "function") {
      try { return await deps.locateInMainChat(sessionId, fullNotice, locateMeta); }
      catch (error) { return { ok: false, code: error?.code ?? "LOCATE_FAILED", error: error?.message ?? String(error) }; }
    }
    if (sessionId) {
      try { await bindSessionInternal(sessionId, { source: meta?.exitedPet ? "notification" : "locate" }); }
      catch (error) { log("[pet-integration] locate bind failed:", error?.message ?? error); }
      try { await projector?.activate?.(sessionId); } catch { /* best effort */ }
      try { projector?.layout?.(); } catch { /* best effort */ }
      try { activityCenter?.opened?.(sessionId); } catch { /* best effort */ }
    }
    emitToMain({
      type: "notification_target",
      sessionId,
      notice: fullNotice,
      target,
      reason: meta?.reason ?? fullNotice.reason ?? null,
    });
    return { ok: true, sessionId, action: "main" };
  }

  async function findFallbackSessionInternal(deletedId) {
    if (typeof deps.findFallbackSession === "function") {
      try { return await deps.findFallbackSession(deletedId); }
      catch (error) { log("[pet-integration] findFallbackSession failed:", error?.message ?? error); return null; }
    }
    const entries = safe(() => browserSessions?.listSessionEntries?.()) ?? [];
    for (const entry of entries) {
      const id = entry?.sessionId;
      if (!id || id === deletedId) continue;
      if (browserSessions?.isTombstoned?.(id)) continue;
      const host = lookupHost(id);
      if (!host || host.deleting || host.retired) continue;
      const context = sessionContextFromHost(host, id);
      if (context?.panelOpen && context?.foundryAvailable) return context;
    }
    return null;
  }

  function syncToPetAfterState() {
    if (!controller?.isActive) return;
    if (controller.state === PET_STATE.PET_EXPANDED) {
      try { controller.handleMainWindowGeometryChanged(); } catch { /* best effort */ }
    }
  }

  const controllerHooks = {
    getSessionContext: () => currentSessionContext(),
    resolveSessionContext: (sessionId) => resolveSessionContext(sessionId),
    getFoundryContentRect: () => getFoundryContentRect(),
    getDisplays: () => safe(() => screen?.getAllDisplays?.()) ?? [],
    captureMainWindow: () => captureMainWindow(),
    restoreMainWindowScene: (scene) => restoreMainWindowScene(scene),
    isMainWindowHiddenOrMinimized: () => isMainWindowHiddenOrMinimized(),
    restoreMainWindow: () => restoreMainWindow(),
    bindSession: (sessionId, meta) => bindSessionInternal(sessionId, meta),
    locateInMainChat: (sessionId, notice, meta) => locateInMainChatInternal(sessionId, notice, meta),
    findFallbackSession: (deletedId) => findFallbackSessionInternal(deletedId),
    onNoFallbackSession: () => {
      try { deps.onNoFallbackSession?.(); }
      catch (error) { log("[pet-integration] onNoFallbackSession failed:", error?.message ?? error); }
    },
    loadPetSnapshot: (sessionId, meta = {}) => loadPetSnapshotInternal(sessionId, {
      historyQuery: meta?.historyQuery,
    }),
    emitToMain: (event) => emitToMain(event),
    emitToPet: (event) => sendToPet(event),
    onBindingChanged: (sessionId) => syncBinding(sessionId),
    onStateChanged: (info) => {
      syncToPetAfterState();
      try { deps.onPetStateChanged?.(info, controller?.snapshot?.()); }
      catch (error) { log("[pet-integration] onPetStateChanged failed:", error?.message ?? error); }
    },
    getMenuLabels: () => {
      if (typeof deps.getMenuLabels === "function") {
        try { return deps.getMenuLabels() ?? {}; }
        catch { return {}; }
      }
      return deps.menuLabels && typeof deps.menuLabels === "object" ? deps.menuLabels : {};
    },
    isToggleShortcut: typeof deps.isToggleShortcut === "function"
      ? deps.isToggleShortcut
      : (typeof deps.matchesToggleShortcut === "function" ? deps.matchesToggleShortcut : undefined),
    isFileDialogOpen: () => Boolean(deps.isFileDialogOpen?.()),
    isBlurSuppressed: (snapshot) => {
      if (typeof deps.isBlurSuppressed !== "function") return false;
      try { return Boolean(deps.isBlurSuppressed(snapshot)); }
      catch { return false; }
    },
    pickImages: (args) => pickImages(args),
    onNotificationTarget: async (args) => {
      try { await deps.onNotificationTarget?.(args); }
      catch (error) { log("[pet-integration] onNotificationTarget failed:", error?.message ?? error); }
      try { if (args?.notice?.sessionId) activityCenter?.opened?.(args.notice.sessionId); }
      catch { /* best effort */ }
    },
    onTrayHint: (args) => {
      try { deps.onTrayHint?.(args); }
      catch (error) { log("[pet-integration] onTrayHint failed:", error?.message ?? error); }
    },
  };

  controller = new PetModeController({
    uiStore,
    petWindow,
    projector: petProjector,
    hooks: controllerHooks,
    log,
  });

  commandService = new ConversationCommandService({
    findHost: (sessionId) => findHost(sessionId),
    getExpectedGeneration: (host) => expectedGenerationFor(host),
    getPublicContext: (host, context) => ({
      mode: context?.mode ?? host?.profile?.mode ?? "prep",
      generation: Number.isInteger(context?.generation) ? context.generation : getGenerationFor(host),
    }),
    getPetBoundSessionId: () => controller?.sessionId ?? null,
    errorText: (key) => errorText(key),
    onSubmitted: (args) => {
      try { deps.onSubmitted?.(args); }
      catch (error) { log("[pet-integration] onSubmitted failed:", error?.message ?? error); }
      try {
        const mode = args?.context?.mode ?? args?.host?.profile?.mode ?? "prep";
        const { result, host, inputText, imageCount, submitMethod } = args ?? {};
        if (result?.ok && !result.duplicate) {
          if (result.disposition !== "new_task") {
            if (result.delivery === "followUp") host?.telemetry?.turnQueued?.(mode);
            else host?.telemetry?.turnSteered?.(mode);
          }
          host?.telemetry?.inputSubmitted?.(mode, inputText, imageCount, submitMethod);
        }
      } catch (error) { log("[pet-integration] telemetry submit failed:", error?.message ?? error); }
    },
    onSteered: (args) => {
      try { deps.onSteered?.(args); }
      catch (error) { log("[pet-integration] onSteered failed:", error?.message ?? error); }
      try {
        const mode = args?.context?.mode ?? args?.host?.profile?.mode ?? "prep";
        args?.host?.telemetry?.turnSteered?.(mode);
      } catch { /* best effort */ }
    },
    onSnapshot: (payload, host, context, caller) => {
      try { activityCenter?.reconcile?.(payload, host?.profile?.mode ?? "prep"); }
      catch (error) { log("[pet-integration] activity reconcile failed:", error?.message ?? error); }
      try { deps.onSnapshot?.(payload, host, context, caller); }
      catch (error) { log("[pet-integration] onSnapshot failed:", error?.message ?? error); }
    },
    openNotificationTarget: (notice, ctx) => activateNotification(notice, { caller: ctx?.caller ?? "main" }),
    isQueuedInputAllowed: typeof deps.isQueuedInputAllowed === "function" ? deps.isQueuedInputAllowed : undefined,
    log,
  });

  eventRouter = new RendererEventRouter({
    boundSessionId: () => (controller?.isActive ? controller.sessionId : null),
    emitMain: (event) => emitToMain(event),
    emitPet: (event) => sendToPet(event),
    activityCenter,
    log,
  });

  function reconcileActivityNotifications(event) {
    try {
      if (event?.type === "activity_update") desktopNotifications?.reconcile?.(event.summary?.sessionId);
      if (event?.type === "activity_removed") desktopNotifications?.reconcile?.(event.sessionId);
    } catch (error) { log("[pet-integration] notification reconcile failed:", error?.message ?? error); }
  }

  function publishActivity(event) {
    if (!event || typeof event !== "object") return;
    reconcileActivityNotifications(event);
    eventRouter.publishActivity(event);
  }

  function handleNotificationTargetRoute(event) {
    const noticeSource = event?.notice && typeof event.notice === "object" ? event.notice : event;
    const target = event?.target && typeof event.target === "object"
      ? { ...event.target }
      : (noticeSource?.target && typeof noticeSource.target === "object" ? { ...noticeSource.target } : null);
    const notice = {
      ...(noticeSource && typeof noticeSource === "object" ? noticeSource : {}),
      ...(target ? { target } : {}),
    };
    const sessionId = event?.sessionId ?? notice.sessionId ?? null;
    if (!controller?.isActive) {
      emitToMain(event);
      return Promise.resolve({ ok: true, action: "main", sessionId });
    }
    let pending;
    try { pending = Promise.resolve(controller.handleNotificationTarget(notice, { target, caller: "pet" })); }
    catch (error) { pending = Promise.reject(error); }
    return pending.then((result) => {
      emitToMain(event);
      if (result?.ok && result.action === "pet-bound" && controller?.isActive) sendToPet(event);
      return result ?? { ok: true, action: "notification_target", sessionId };
    }).catch((error) => {
      log("[pet-integration] notification target route failed:", error?.message ?? error);
      emitToMain(event);
      return { ok: false, code: "NOTIFICATION_ROUTE_FAILED", error: error?.message ?? String(error), sessionId };
    });
  }

  function routeEvent(event) {
    if (!event || typeof event !== "object" || typeof event.type !== "string") return;
    if (event.type === "activity_update" || event.type === "activity_removed" || event.type === "activity_notice") {
      publishActivity(event);
      return;
    }
    if (event.type === "notification_target") {
      const routed = handleNotificationTargetRoute(event);
      lastNotificationTargetRoute = routed;
      return routed;
    }
    eventRouter.route(event);
    if (controller?.isActive && MIRRORED_PET_TYPES.has(event.type)) {
      sendToPet(event);
    }
  }

  const unregisterIpc = registerPetIpcHandlers({
    ipcMain,
    controller,
    commandService,
    getPetWebContents: () => petWindow.allWebContents(),
    snapshotProvider: (request, context) => loadPetSnapshotInternal(context.sessionId, {
      historyQuery: request?.historyQuery,
      context,
    }),
    extraHandlers: {
      activateNotification: (request) => activateNotification(request, { caller: "pet" }),
      dismissNotification: (request) => dismissNotification(request),
      retry: (request) => retry(request),
    },
    log,
  });

  // ---------- notification / activity integration ----------

  const originalActivityForeground = activityCenter?.foreground;
  const originalActivityEmit = activityCenter?.emit;
  if (activityCenter && typeof activityCenter.foreground === "function") {
    activityCenter.foreground = (id) => {
      try {
        if (controller?.isActive) return isForeground() && id === controller.sessionId;
        return typeof originalActivityForeground === "function" ? originalActivityForeground(id) : false;
      } catch { return false; }
    };
  }
  if (activityCenter && typeof activityCenter.emit === "function") {
    activityCenter.emit = (event) => {
      try { integrationRef?.publishActivity(event); }
      catch (error) { log("[pet-integration] activity emit failed:", error?.message ?? error); }
    };
  }

  const originalNotifForeground = desktopNotifications?.foreground;
  const originalNotifCurrent = desktopNotifications?.currentSession;
  const originalNotifActivate = desktopNotifications?.activate;
  const originalNotifEmit = desktopNotifications?.emit;
  const notifPatched = Boolean(desktopNotifications && typeof desktopNotifications === "object");
  if (notifPatched) {
    if (typeof originalNotifForeground === "function") {
      desktopNotifications.foreground = () => {
        try {
          if (controller?.isActive) return isForeground();
          return originalNotifForeground();
        } catch { return false; }
      };
    }
    desktopNotifications.currentSession = () => currentSession();
    desktopNotifications.activate = (notice, entry) => {
      // Pet active: the notification_target route below drives Pet binding/expansion.
      // Never focus/show the main window from here, and never emit a second target.
      if (controller?.isActive) return;
      if (typeof originalNotifActivate === "function") {
        try { return originalNotifActivate(notice, entry); }
        catch (error) { log("[pet-integration] original notification activate failed:", error?.message ?? error); }
      }
    };
    desktopNotifications.emit = (event) => {
      try { return integrationRef?.routeEvent(event); }
      catch (error) {
        log("[pet-integration] notification emit failed:", error?.message ?? error);
        return undefined;
      }
    };
  }

  // ---------- lifecycle wrappers ----------

  async function toggle(source = "toggle") {
    return controller.toggle(source);
  }

  async function handleSecondInstance() {
    return controller.handleSecondInstance();
  }

  async function handleSessionDeleted(sessionId) {
    try { projector?.handleSessionDeleted?.(sessionId); }
    catch (error) { log("[pet-integration] projector handleSessionDeleted failed:", error?.message ?? error); }
    return controller.handleSessionDeleted(sessionId);
  }

  function handleWindowGeometryChanged() {
    const position = controller.handleMainWindowGeometryChanged();
    if (controller.isActive) {
      try { projector?.layout?.(); } catch { /* best effort */ }
    }
    try { deps.onGeometryChanged?.(position); }
    catch (error) { log("[pet-integration] onGeometryChanged failed:", error?.message ?? error); }
    return position;
  }

  function handleVisibilityChanged(visible) {
    const win = getMainWindow();
    const isVisible = typeof visible === "boolean"
      ? visible
      : Boolean(win && !safe(() => win.isDestroyed?.()) && safe(() => win.isVisible?.()) && !safe(() => win.isMinimized?.()));
    try { browserSessions?.setWindowVisible?.(isVisible); } catch { /* best effort */ }
    if (!isVisible && controller.isActive) {
      try { controller.noteMainWindowHiddenInPet(); } catch { /* best effort */ }
    }
    try { deps.onVisibilityChanged?.(isVisible); }
    catch (error) { log("[pet-integration] onVisibilityChanged failed:", error?.message ?? error); }
    return { ok: true, visible: isVisible };
  }

  async function dispose() {
    for (const detach of [...hotkeyDetachments]) {
      try { detach(); } catch { /* ignore */ }
    }
    hotkeyDetachments.clear();
    try { unregisterIpc?.(); } catch { /* ignore */ }
    try {
      if (controller.isActive) await controller.exit({ reason: "dispose", restoreMain: false });
    } catch (error) { log("[pet-integration] exit during dispose failed:", error?.message ?? error); }
    try { petWindow.destroyAll?.(); } catch { /* ignore */ }
    try { eventRouter.dispose?.(); } catch { /* ignore */ }
    if (activityCenter && typeof originalActivityForeground === "function") {
      try { activityCenter.foreground = originalActivityForeground; } catch { /* ignore */ }
    }
    if (activityCenter && typeof originalActivityEmit === "function") {
      try { activityCenter.emit = originalActivityEmit; } catch { /* ignore */ }
    }
    if (notifPatched) {
      try { if (originalNotifForeground !== undefined) desktopNotifications.foreground = originalNotifForeground; } catch { /* ignore */ }
      try { desktopNotifications.currentSession = originalNotifCurrent; } catch { /* ignore */ }
      try { desktopNotifications.activate = originalNotifActivate; } catch { /* ignore */ }
      try { desktopNotifications.emit = originalNotifEmit; } catch { /* ignore */ }
    }
    try { await uiStore.queue; } catch { /* ignore */ }
    return { ok: true };
  }

  const api = {
    uiStore,
    petWindow,
    controller,
    commandService,
    eventRouter,
    routeEvent,
    publishActivity,
    toggle,
    handleSecondInstance,
    handleSessionDeleted,
    handleWindowGeometryChanged,
    handleVisibilityChanged,
    dispose,
    isForeground,
    currentSession,
    activateNotification,
    attachToggleHotkey,
    // main adapter methods (theme/locale/pet/onboarding share one atomic UiStore)
    readUi,
    writeUi,
    setTheme,
    setLocale,
    status,
    pickImages,
    dismissNotification,
    retry,
    resolveSessionContext,
    getSessionContext: currentSessionContext,
    isPetActive: () => controller.isActive,
    petState: () => controller.state,
  };
  integrationRef = api;
  return api;
}
