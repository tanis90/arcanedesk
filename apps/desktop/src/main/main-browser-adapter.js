// Electron-facing wiring for the per-session browser spaces and the single
// active-panel projector. Everything Electron-specific is injected by main.js
// so the session/load/projection rules stay testable in node:test.

import path from "node:path";
import { fileURLToPath } from "node:url";
import { BrowserSessionManager } from "./browser-session-manager.js";
import { BrowserCookieMemory } from "./browser-session-store.js";
import { ActivePanelProjector } from "./active-panel-projector.js";
import {
  DirectFoundryRuntime,
  PageProfileRoutedRuntime,
  adoptMtcompatRuntimeFromPage,
  createMtcompatRuntimeClient,
} from "./direct-foundry-runtime.js";
import { readFoundryPageState, readPageAgentRuntimeSource } from "./foundry-web.js";
import { DESKTOP_FOUNDRY_ACTIONS } from "./foundry-tool-policy.js";
import {
  PAGE_PROFILES,
  createPanelProfileState,
  isMtCompatNavigationHold,
  normalizeMtCompatEntryUrl,
  resolvePageProfile,
} from "./page-profiles.js";
import { READER_CONTENT_CHANNEL } from "./panel-surface-controller.js";
import { MtLobbyClient } from "./mt-lobby-client.js";
import { err } from "./i18n-error.mjs";

const RENDERER_DIR = path.resolve(path.dirname(fileURLToPath(import.meta.url)), "..", "renderer");
const EMPTY_PANEL_PROFILE = Object.freeze({
  type: "panel_profile",
  profileId: null,
  url: null,
  displayName: null,
});

function exactHttpUrl(value) {
  if (typeof value !== "string" || !value.trim()) return null;
  try {
    const url = new URL(value.trim());
    if (url.protocol !== "http:" && url.protocol !== "https:") return null;
    url.username = "";
    url.password = "";
    url.hash = "";
    return url.href;
  } catch {
    return null;
  }
}

function originOfUrl(value) {
  try {
    const url = new URL(String(value ?? ""));
    return url.protocol === "http:" || url.protocol === "https:" ? url.origin : null;
  } catch {
    return null;
  }
}

function sameOrigin(a, b) {
  try {
    return Boolean(a) && Boolean(b) && new URL(a).origin === new URL(b).origin;
  } catch {
    return false;
  }
}

function viewUsable(view) {
  if (!view?.webContents) return false;
  try {
    if (typeof view.webContents.isDestroyed === "function" && view.webContents.isDestroyed()) return false;
    if (typeof view.webContents.isCrashed === "function" && view.webContents.isCrashed()) return false;
  } catch {
    return false;
  }
  return true;
}

function readerViewUsable(view) {
  if (!view?.webContents) return false;
  try {
    if (typeof view.webContents.isDestroyed === "function" && view.webContents.isDestroyed()) return false;
    if (typeof view.webContents.isCrashed === "function" && view.webContents.isCrashed()) return false;
  } catch {
    return false;
  }
  return true;
}

function delay(ms) {
  return new Promise((resolve) => {
    const timer = setTimeout(resolve, ms);
    timer?.unref?.();
  });
}

/** @param {Record<string, any>} [options] */
export function createMainBrowserAdapter(options = {}) {
  const {
    getWindow = () => null,
    computeLayout = () => null,
    emit = () => {},
    createWebContentsView = null,
    detachView = null,
    cookies = new BrowserCookieMemory(),
    navigation = null,
    panelProfileOverrides = { resolve: () => null },
    getPermissions = () => ({ policy: null, display: null }),
    readNote = async (_sessionId, rawPath) => ({ error: "missing", rawPath }),
    rereadNote = async (_sessionId, absolute, baseDir) => ({ error: "missing", absolute, baseDir }),
    createReaderView = () => null,
    destroyReaderView = () => {},
    getTheme = () => "light",
    getLocale = () => "en-US",
    getTaskState = () => null,
    isPetBound = () => false,
    isSessionAlive = () => true,
    isSessionForeground: isSessionForegroundHook = null,
    onBackgroundRequest = null,
    onPanelProfile = null,
    onProfileChange = null,
    getTelemetry = () => null,
    mtRuntimeSource = null,
    mtUnavailableMessage = "The mt-compat page runtime (mt-agent-runtime.js) is not installed; Foundry pages are unaffected",
    legacyPanelTarget = () => null,
    allowLegacyPanelTargetFallback = false,
    windowVisible = () => true,
    bindFullScreenHotkey = null,
    openDevTools = false,
    platform = process.platform,
    log = (...args) => console.log(...args),
    waterline,
    idleMs,
    crashRebuildCooldownMs,
  } = options;
  if (typeof createWebContentsView !== "function") {
    throw new TypeError("createWebContentsView is required");
  }

  let projector = null;
  const profileStates = new Map();
  const observedProfiles = new Map();
  const fallbackUrls = new Map();
  const viewLoadTokens = new WeakMap();
  let downloadSeq = 0;
  let activationSequence = 0;
  let legacyPanelTargetCache = null;
  let windowVisibleState = true;

  const resolveExplicitProfile = (url) =>
    panelProfileOverrides?.resolve?.(url) ?? resolvePageProfile(url) ?? PAGE_PROFILES.foundry;

  function logMessage(...args) {
    try { log(...args); } catch { /* logging must not fail the flow */ }
  }

  function localeMessages() {
    try {
      const locale = getLocale?.() ?? "en-US";
      return globalThis.ARCANE_MESSAGES?.[locale] ?? globalThis.ARCANE_MESSAGES?.["en-US"] ?? {};
    } catch {
      return {};
    }
  }

  function readLegacyPanelTarget() {
    if (legacyPanelTargetCache !== null) return legacyPanelTargetCache;
    try {
      const value = typeof legacyPanelTarget === "function" ? legacyPanelTarget() : null;
      legacyPanelTargetCache = exactHttpUrl(value);
    } catch {
      legacyPanelTargetCache = null;
    }
    return legacyPanelTargetCache;
  }

  function readPersistedPanelUrl(sessionId) {
    const id = String(sessionId ?? "");
    if (!id) return null;
    try {
      if (typeof navigation?.get === "function") {
        const row = navigation.get(id);
        const value = exactHttpUrl(row?.lastPanelUrl);
        if (value) return value;
      }
    } catch (error) {
      logMessage("[panel] read lastPanelUrl failed:", error?.message ?? error);
    }
    return fallbackUrls.get(id) ?? null;
  }

  function persistPanelUrl(sessionId, url) {
    const id = String(sessionId ?? "");
    const target = exactHttpUrl(url);
    if (!id || !target) return false;
    fallbackUrls.set(id, target);
    try {
      if (typeof navigation?.patch === "function") {
        navigation.patch(id, { lastPanelUrl: target });
      }
    } catch (error) {
      logMessage("[panel] persist lastPanelUrl failed:", error?.message ?? error);
    }
    return true;
  }

  function readFallbackUrlForSession(sessionId) {
    if (!allowLegacyPanelTargetFallback) return null;
    const id = String(sessionId ?? "");
    if (!id) return null;
    return readLegacyPanelTarget();
  }

  function sessionLastTarget(sessionId) {
    const direct = manager.lastUrlFor(sessionId);
    if (direct) return direct;
    const persisted = readPersistedPanelUrl(sessionId);
    if (persisted) return persisted;
    if (allowLegacyPanelTargetFallback) return readLegacyPanelTarget();
    return null;
  }

  function profileStateFor(sessionId) {
    const id = String(sessionId ?? "");
    let state = profileStates.get(id);
    if (!state) {
      state = createPanelProfileState();
      profileStates.set(id, state);
    }
    return state;
  }

  function refreshPanelProfile(sessionId) {
    const id = String(sessionId ?? "");
    if (!id) return null;
    const state = profileStateFor(id);
    const context = manager.getContext(id);
    const panel = manager.panelState(id);
    const open = Boolean(panel?.panelOpen && context);
    const profileId = open ? (context.profileId ?? PAGE_PROFILES.foundry.id) : null;
    const url = open ? (context.profileState?.url ?? context.lastUrl ?? panel?.lastUrl ?? null) : null;
    const payload = state.set(profileId, url);
    if (!payload) return null;
    const event = { ...payload, sessionId: id };
    try { onPanelProfile?.(event, id); } catch (error) {
      logMessage("[panel] panel_profile listener failed:", error?.message ?? error);
    }
    return event;
  }

  function currentPanelProfile() {
    const id = projector?.activeSessionId;
    if (!id) return EMPTY_PANEL_PROFILE;
    const state = profileStates.get(id);
    return state ? state.current() : EMPTY_PANEL_PROFILE;
  }

  function profileIdForSession(sessionId) {
    const id = String(sessionId ?? "");
    if (!id) return null;
    const context = manager.getContext(id);
    if (context?.profileId) return context.profileId;
    const last = readPersistedPanelUrl(id);
    return last ? resolveExplicitProfile(last)?.id ?? PAGE_PROFILES.foundry.id : PAGE_PROFILES.foundry.id;
  }

  function notifyProfileObserved(sessionId, profileId) {
    const id = String(sessionId ?? "");
    if (!id || !profileId) return;
    if (observedProfiles.get(id) === profileId) return;
    observedProfiles.set(id, profileId);
    try { onProfileChange?.(id, profileId); } catch (error) {
      logMessage("[panel] profile change listener failed:", error?.message ?? error);
    }
  }

  async function loadUnavailablePage(contents) {
    if (!contents || contents.isDestroyed?.() || contents.isCrashed?.()) return;
    const messages = localeMessages();
    await contents.loadFile(path.join(RENDERER_DIR, "foundry-unavailable.html"), {
      query: {
        message: messages["panel.connectionFailed"] ?? "Failed to connect",
        theme: getTheme?.() ?? "light",
      },
    }).catch(() => {});
  }

  async function loadEmptyPage(sessionId, generation, context) {
    const contents = context?.view?.webContents;
    if (!viewUsable(context?.view)) {
      return { ok: false, code: "VIEW_UNAVAILABLE", sessionId };
    }
    if (manager.getContext(sessionId) !== context || manager.isTombstoned(sessionId)) {
      return { ok: false, code: "STALE_SESSION", sessionId };
    }
    const messages = localeMessages();
    await contents.loadFile(path.join(RENDERER_DIR, "foundry-empty.html"), {
      query: {
        title: messages["panel.empty.title"] ?? "No Foundry address yet",
        body: messages["panel.empty.body"] ?? "Ask Arcane to open a Foundry server, or provide a URL in the chat.",
        theme: getTheme?.() ?? "light",
      },
    }).catch(() => {});
    return { ok: true, empty: true, generation };
  }

  async function rememberSessionCookie(sessionId, generation, context, origin, cookieName) {
    for (let i = 0; i < 20; i += 1) {
      if (manager.isTombstoned(sessionId) || manager.getContext(sessionId) !== context) return;
      if (!viewUsable(context.view)) return;
      const contents = context.view.webContents;
      let inGmGame = false;
      try {
        inGmGame = await contents.executeJavaScript(
          "Boolean(location.pathname === '/game' && window.game?.user?.isGM)",
          true,
        );
      } catch {
        return;
      }
      if (inGmGame) {
        try {
          const cookies = await contents.session?.cookies?.get?.({ url: origin, name: cookieName });
          const cookie = Array.isArray(cookies) ? cookies[0] : null;
          if (cookie) {
            await manager.captureSessionCookie(sessionId, origin, {
              name: cookie.name,
              value: cookie.value,
              expirationDate: cookie.expirationDate ?? Math.floor(Date.now() / 1000) + 30 * 24 * 3600,
            });
            logMessage("[panel] remembered Foundry session for", origin);
          }
        } catch (error) {
          logMessage("[panel] capture session cookie failed:", error?.message ?? error);
        }
        return;
      }
      await delay(3000);
    }
  }

  function createMountBoundMtRuntime(context) {
    const getWebContents = () => {
      if (!context || manager.getContext(context.sessionId) !== context || context.closing) return null;
      return viewUsable(context.view) ? context.view.webContents : null;
    };
    return (source) => createMtcompatRuntimeClient({
      runtimeSource: source,
      getWebContents,
      onCallResult: (record) => getTelemetry()?.foundryRuntimeResult?.(record),
      log: (level, message) => {
        if (level === "warn") console.warn(message);
        else logMessage(message);
      },
    });
  }

  async function maybeAdoptPageMtRuntimeSource(sessionId, generation, context, profile, state) {
    if (profile?.id !== PAGE_PROFILES.mtcompat.id) return;
    if (!state?.hasMtAgentRuntime) return;
    if (!context?.runtime) return;
    const currentSource = context.runtimeSourceState?.source ?? mtRuntimeSource?.source ?? null;
    const outcome = await adoptMtcompatRuntimeFromPage({
      routed: context.runtime,
      currentSource,
      readPageSource: () => readPageAgentRuntimeSource(context.view?.webContents, { timeoutMs: 3_000 }),
      createRuntime: createMountBoundMtRuntime(context),
      log: (level, message) => (level === "warn" ? console.warn(message) : logMessage(message)),
    });
    if (!outcome.adopted) return;
    const next = { ...(context.runtimeSourceState ?? {}), source: outcome.source, origin: "page" };
    context.runtimeSourceState = next;
    manager.setRuntimeSourceState(sessionId, next, generation);
  }

  async function shouldReusePage({ sessionId, generation, context, url, profileId }) {
    const view = context?.view;
    if (!viewUsable(view)) return false;
    if (manager.getContext(sessionId) !== context || context.generation !== generation) return false;
    const contents = view.webContents;
    const current = contents.getURL?.() ?? "";
    const profile = PAGE_PROFILES[profileId] ?? resolveExplicitProfile(url);
    if (profile.id === PAGE_PROFILES.mtcompat.id) {
      if (!sameOrigin(current, url)) return false;
      if (isMtCompatNavigationHold(current, url)) return true;
      try {
        if (new URL(current).pathname !== new URL(url).pathname) return false;
      } catch {
        return false;
      }
      const inspected = await readFoundryPageState(contents, { profileId: profile.id });
      return Boolean(inspected.ok && inspected.state?.detected);
    }
    if (!sameOrigin(current, url)) return false;
    const inspected = await readFoundryPageState(contents, { profileId: profile.id });
    return Boolean(inspected.ok && inspected.state?.detected);
  }

  async function loadPageImpl(input, { restoreCookies = true } = {}) {
    const { sessionId, generation, context, url, profileId: rawProfileId, reuse } = input;
    const view = context?.view;
    if (!viewUsable(view)) {
      return {
        ok: false,
        error: err("err.panel.viewGone", { url }),
        summary: `ERROR: ${url} not loaded: the panel view is gone`,
      };
    }
    if (manager.getContext(sessionId) !== context || context.generation !== generation) {
      return { ok: false, code: "STALE_GENERATION", sessionId };
    }
    const contents = view.webContents;
    const profile = PAGE_PROFILES[rawProfileId] ?? resolveExplicitProfile(url);
    const profileId = profile.id;
    if (reuse) {
      const inspected = await readFoundryPageState(contents, { profileId });
      if (!inspected.ok) {
        return {
          ok: false,
          error: err("err.panel.inspectFailed", { error: inspected.error ?? inspected.status }),
          summary: `ERROR: ${url} loaded but the page could not be inspected (${inspected.error ?? inspected.status})`,
        };
      }
      await maybeAdoptPageMtRuntimeSource(sessionId, generation, context, profile, inspected.state);
      if (inspected.state?.detected) {
        const origin = originOfUrl(contents.getURL?.()) ?? originOfUrl(url);
        if (origin) manager.setPermissionOrigin(sessionId, origin, generation);
      }
      manager.rememberPanelUrl(sessionId, url);
      manager.touch(sessionId, "load-reuse");
      const currentUrl = contents.getURL?.() ?? url;
      if (
        profileId === PAGE_PROFILES.mtcompat.id
        && !inspected.state?.detected
        && isMtCompatNavigationHold(currentUrl, url)
      ) {
        const login = loginInProgressResult(url, { ok: true, state: inspected.state });
        return {
          ok: true,
          page: inspected.state,
          summary: login.summary,
          status: login.status,
          profile: profileId,
        };
      }
      return {
        ok: true,
        page: inspected.state,
        summary: await describePanel(sessionId, url, inspected.state, profileId),
      };
    }

    let initialUrl = url;
    let restoredToken = null;
    if (profile.sessionCookie && restoreCookies) {
      const origin = originOfUrl(url);
      if (origin) {
        let restoreResult = null;
        try {
          restoreResult = await manager.restoreSessionCookie(sessionId, origin, {
            readJar: async (targetOrigin) => {
              try {
                const cookies = await contents.session?.cookies?.get?.({
                  url: targetOrigin,
                  name: profile.sessionCookie.name ?? "session",
                });
                return Array.isArray(cookies) ? cookies[0] ?? null : null;
              } catch {
                return null;
              }
            },
            writeJar: async (targetOrigin, entry) => {
              const payload = {
                url: targetOrigin,
                name: entry.name,
                value: entry.value,
                ...(Number.isFinite(entry.expirationDate) ? { expirationDate: entry.expirationDate } : {}),
              };
              await contents.session?.cookies?.set?.(payload);
            },
          });
        } catch (error) {
          logMessage("[panel] restore session cookie failed:", error?.message ?? error);
        }
        if (restoreResult?.restored) initialUrl = new URL(profile.landingPath, origin).href;
        restoredToken = restoreResult?.token ?? null;
      }
    }

    try {
      await contents.loadURL(initialUrl);
    } catch (error) {
      if (error?.code !== "ERR_ABORTED") await loadUnavailablePage(contents);
      return {
        ok: false,
        error: err("err.panel.loadFailed", { url: initialUrl, error: error?.message ?? String(error) }),
        summary: `ERROR: failed to load ${initialUrl}: ${error?.message ?? error}`,
      };
    }

    const inspected = await readFoundryPageState(contents, { profileId });
    if (!inspected.ok) {
      await loadUnavailablePage(contents);
      return {
        ok: false,
        error: err("err.panel.inspectFailed", { error: inspected.error ?? inspected.status }),
        summary: `ERROR: ${initialUrl} loaded but the page could not be inspected (${inspected.error ?? inspected.status})`,
      };
    }
    await maybeAdoptPageMtRuntimeSource(sessionId, generation, context, profile, inspected.state);
    if (!inspected.state?.detected) {
      if (!profile.sessionCookie) {
        return {
          ok: true,
          page: inspected.state,
          summary: await describePanel(sessionId, url, inspected.state, profileId),
        };
      }
      await loadUnavailablePage(contents);
      return {
        ok: false,
        error: err("err.panel.notFoundry", { url: initialUrl }),
        page: inspected.state,
        summary: `ERROR: ${initialUrl} responded, but it is not a Foundry Virtual Tabletop page`,
      };
    }
    const currentUrl = contents.getURL?.() ?? initialUrl;
    const origin = originOfUrl(currentUrl) ?? originOfUrl(initialUrl);
    if (origin) manager.setPermissionOrigin(sessionId, origin, generation);
    if (profile.sessionCookie && origin) {
      if (restoredToken && String(currentUrl).includes("/join")) {
        await manager.dropSessionCookie(sessionId, origin, restoredToken, {
          dropJar: async (targetOrigin, entry) => {
            try { await contents.session?.cookies?.remove?.(targetOrigin, entry.name); } catch { /* best effort */ }
          },
        }).catch(() => {});
      }
      void rememberSessionCookie(sessionId, generation, context, origin, profile.sessionCookie.name ?? "session");
    }
    manager.touch(sessionId, "load");
    return {
      ok: true,
      page: inspected.state,
      summary: await describePanel(sessionId, url, inspected.state, profileId),
    };
  }

  function releaseLoadToken(view) {
    const token = viewLoadTokens.get(view);
    if (!token) return;
    viewLoadTokens.delete(view);
    try { token.release(); } catch { /* best effort */ }
  }

  function attachFoundryViewListeners(view, sessionId, generation) {
    const contents = view.webContents;
    contents.on?.("before-mouse-event", (_event, mouse) => {
      if (mouse?.type === "mouseDown") projector?.notePointer(sessionId, generation);
    });
    if (platform === "win32") {
      if (typeof bindFullScreenHotkey === "function") bindFullScreenHotkey(contents);
      else {
        contents.on?.("before-input-event", (event, input) => {
          if (input?.type !== "keyDown" || input?.key !== "F11") return;
          event.preventDefault?.();
          const win = getWindow();
          if (win && !win.isDestroyed?.()) win.setFullScreen?.(!win.isFullScreen?.());
        });
      }
    }
    contents.on?.("did-start-navigation", (_event, url, isInPlace, isMainFrame) => {
      if (isMainFrame === false || isInPlace) return;
      if (!/^https?:/i.test(String(url ?? ""))) return;
      manager.noteNavigation(sessionId, { generation, url });
    });
    contents.on?.("render-process-gone", (_event, details) => {
      logMessage("[panel] Foundry renderer process gone:", details?.reason ?? "unknown");
      void manager.handleCrash(sessionId, { generation, reason: details?.reason ?? "render-process-gone" })
        .then((result) => {
          if (result?.rebuilt && projector?.activeSessionId === sessionId) {
            refreshPanelProfile(sessionId);
            projector?.layout();
          }
        })
        .catch((error) => logMessage("[panel] crash recovery failed:", error?.message ?? error));
    });
    contents.on?.("did-start-loading", () => {
      if (viewLoadTokens.has(view)) return;
      const token = manager.beginLoad(sessionId, generation);
      if (token) viewLoadTokens.set(view, token);
    });
    contents.on?.("did-stop-loading", () => {
      releaseLoadToken(view);
    });
    contents.on?.("will-download", (_event, item) => {
      downloadSeq += 1;
      const token = manager.beginDownload(sessionId, `download-${downloadSeq}`, generation);
      if (!token) return;
      const finish = () => { try { token.release(); } catch { /* best effort */ } };
      item?.once?.("done", finish);
      item?.once?.("updated", () => {
        if (item.getState?.() === "interrupted" || item.getState?.() === "cancelled") finish();
      });
    });
    contents.on?.("media-started-playing", () => {
      manager.setMediaPlaying(sessionId, true, generation);
    });
    contents.on?.("media-paused", () => {
      manager.setMediaPlaying(sessionId, false, generation);
    });
    contents.on?.("audio-state-changed", (_event, audible) => {
      manager.setMediaPlaying(sessionId, Boolean(audible), generation);
    });
    contents.once?.("destroyed", () => {
      releaseLoadToken(view);
    });
    if (openDevTools) contents.openDevTools?.({ mode: "detach" });
  }

  function detachAndClose(view) {
    if (!view) return;
    if (typeof detachView === "function") {
      try { detachView(view); return; } catch { /* fall through */ }
    }
    try { getWindow()?.contentView?.removeChildView?.(view); } catch { /* detached */ }
    try {
      if (view.webContents && !view.webContents.isDestroyed?.()) view.webContents.close?.();
    } catch { /* gone */ }
  }

  function resolveSessionTarget(contents) {
    const origin = originOfUrl(contents?.getURL?.());
    return origin;
  }

  async function describePanel(sessionId, url, knownState, profileIdHint = null) {
    let inspected;
    if (knownState) inspected = { ok: true, state: knownState };
    else inspected = await readFoundryPageState(manager.getViewForSession(sessionId)?.webContents);
    const pageState = inspected.ok ? JSON.stringify(inspected.state) : `(page not ready: ${inspected.error ?? inspected.status})`;
    const profileId = inspected.ok && inspected.state?.profile
      ? inspected.state.profile
      : profileIdHint ?? profileIdForSession(sessionId) ?? PAGE_PROFILES.foundry.id;
    const guidance = profileId === PAGE_PROFILES.mtcompat.id
      ? "profile mtcompat authenticates through Keycloak inside the panel: while detected is false a login/redirection is still in progress — never submit or inspect credentials through model tools. If a login form is showing, end the turn and let the user sign in directly; once they confirm, verify readiness with world_status (read-only) instead of re-navigating. After sign-in the page exchanges the authorization code and bootstraps the world (game.ready), which can take seconds; world_status may be used to wait read-only during that automatic bootstrap."
      : "runtimeReady is true only after a GM has entered a ready /game world. If path is /join, ask the user to select their GM account and enter any world password directly in the Foundry panel; never request or handle that password through a model tool.";
    return `panel at ${url}; page=${pageState}. ${guidance}`;
  }

  function loginInProgressResult(target, inspected) {
    const pageState = inspected?.ok ? JSON.stringify(inspected.state) : "(page state unavailable)";
    return {
      ok: true,
      status: "login-in-progress",
      profile: PAGE_PROFILES.mtcompat.id,
      page: inspected?.ok ? inspected.state : null,
      summary:
        `panel is already waiting on ${target} (profile mtcompat) and the Keycloak login/world bootstrap has not finished; `
        + `no navigation was forced. page=${pageState}. If a Keycloak login form is showing, ask the user to sign in directly `
        + `in the panel (never handle credentials through model tools) and end the turn to wait for them. Once the user `
        + `confirms they signed in, check the play page readiness with world_status (read-only); during automatic world `
        + `bootstrap world_status may be used to wait read-only. Do not poll with foundry_open and do not navigate away.`,
    };
  }

  function emitPanelStatus(sessionId) {
    if (!sessionId || !projector) return;
    const snapshot = projector.snapshotFor(sessionId);
    emit({
      type: "panel_status",
      sessionId,
      generation: snapshot.generation,
      open: snapshot.panelOpen,
      surface: snapshot.surface,
      preferredSurface: snapshot.preferredSurface,
      pendingPermissionRequests: snapshot.pendingPermissionRequests,
      pendingDisplayRequests: snapshot.pendingDisplayRequests,
    });
  }

  function markPanelOpenOnError(sessionId) {
    manager.updatePanelState(sessionId, { panelOpen: true, preferredSurface: "foundry" });
    manager.setFoundryVisible(sessionId, true);
    refreshPanelProfile(sessionId);
    emitPanelStatus(sessionId);
    projector?.layout();
  }

  const managerHooks = {
    cookies,
    createView: ({ sessionId, generation, profileId, defaultBounds }) => {
      const view = createWebContentsView({
        webPreferences: {
          contextIsolation: true,
          nodeIntegration: false,
          backgroundThrottling: false,
        },
      });
      try { getWindow()?.contentView?.addChildView?.(view); } catch { /* window gone */ }
      try { view.setBounds?.(defaultBounds); } catch { /* view may ignore */ }
      try { view.setVisible?.(false); } catch { /* view may ignore */ }
      attachFoundryViewListeners(view, sessionId, generation);
      logMessage(`[browser] created hidden view for ${sessionId} gen=${generation} profile=${profileId}`);
      return view;
    },
    destroyView: (view) => {
      releaseLoadToken(view);
      detachAndClose(view);
    },
    createRuntime: (input) => {
      const { sessionId, generation, context, getWebContents, getPanelProfileId } = input;
      const onCallResult = (record) => getTelemetry()?.foundryRuntimeResult?.(record);
      const initialSource = mtRuntimeSource?.source ?? null;
      const foundry = new DirectFoundryRuntime({
        allowedActions: DESKTOP_FOUNDRY_ACTIONS,
        getWebContents,
        onCallResult,
      });
      const mtcompat = initialSource
        ? createMtcompatRuntimeClient({
          runtimeSource: initialSource,
          getWebContents,
          onCallResult,
          log: (level, message) => (level === "warn" ? console.warn(message) : logMessage(message)),
        })
        : null;
      const routed = new PageProfileRoutedRuntime({
        foundry,
        mtcompat,
        getActiveProfileId: () => context?.profileId ?? getPanelProfileId?.() ?? PAGE_PROFILES.foundry.id,
        mtUnavailableMessage,
        log: (message) => logMessage(message),
      });
      if (context) {
        context.runtimeSourceState = {
          source: initialSource,
          origin: mtRuntimeSource?.origin ?? (initialSource ? "bundled" : null),
          sessionId,
          generation,
        };
      }
      return routed;
    },
    disposeRuntime: (runtime) => {
      try { runtime?.invalidate?.(); } catch { /* best effort */ }
    },
    createLobbyClient: ({ sessionId, generation, getWebContents }) => new MtLobbyClient({
      getWebContents,
      isTrustedLobbyUrl: (url) => resolveExplicitProfile(url)?.id === PAGE_PROFILES.mtcompat.id,
      log: (message) => logMessage(`[lobby:${sessionId}:${generation}] ${message}`),
    }),
    disposeLobbyClient: (client) => {
      try { client?.dispose?.(); } catch { /* best effort */ }
    },
    loadPage: (input) => loadPageImpl(input),
    shouldReusePage,
    normalizeUrl: (url) => normalizeMtCompatEntryUrl(url),
    resolveProfile: (url) => resolveExplicitProfile(url),
    onProfileEnter: (context, profileId) => {
      if (profileId !== PAGE_PROFILES.mtcompat.id) return undefined;
      return {
        runtimeSourceState: context.runtimeSourceState ?? {
          source: mtRuntimeSource?.source ?? null,
          origin: mtRuntimeSource?.origin ?? null,
        },
      };
    },
    computeDefaultBounds: () => computeLayout?.()?.bounds ?? null,
    getWindowVisible: () => (typeof windowVisible === "function" ? Boolean(windowVisible()) : windowVisibleState),
    emitEvent: (event) => emit(event),
    onProjectionChange: (_previous, next) => {
      if (next) refreshPanelProfile(next);
    },
    onSessionDestroyed: (info) => {
      const id = info?.sessionId;
      if (!id) return;
      clearSessionPermissions(id, info.reason ?? "session-destroyed");
      if (info.tombstone) {
        profileStates.delete(id);
        observedProfiles.delete(id);
        fallbackUrls.delete(id);
        projector?.handleSessionDeleted(id);
      } else if (projector?.activeSessionId === id) {
        refreshPanelProfile(id);
      }
    },
    onSessionNavigation: (context, info) => {
      const id = context?.sessionId;
      if (!id) return;
      const permissions = getPermissions() ?? {};
      const reason = info?.originChanged ? "foundry-origin-changed" : "foundry-navigation";
      if (info?.sameTrustedOrigin) {
        permissions.policy?.cancelPending?.(reason, { sessionId: id });
        permissions.display?.cancelSession?.(id, reason);
      } else {
        permissions.policy?.clearSessionGrants?.(reason, { sessionId: id });
        permissions.display?.cancelSession?.(id, reason);
      }
      if (context.profileId) notifyProfileObserved(id, context.profileId);
      refreshPanelProfile(id);
    },
    readFallbackUrl: (sessionId) => readFallbackUrlForSession(sessionId),
    readPersistedPanelUrl: (sessionId) => readPersistedPanelUrl(sessionId),
    persistPanelUrl: (sessionId, url) => { persistPanelUrl(sessionId, url); },
    getPendingPermissions: (sessionId) => snapshotPendingRequests(sessionId, getPermissions()?.policy?.pendingRequestsFor?.(sessionId)),
    getPendingDisplayRequests: (sessionId) => snapshotPendingRequests(sessionId, getPermissions()?.display?.pendingForSession?.(sessionId)),
    getTaskState: (sessionId) => getTaskState(sessionId),
    isPetBound: (sessionId) => Boolean(isPetBound(sessionId)),
    isSessionAlive: (sessionId) => Boolean(isSessionAlive(sessionId)),
    setAudioMuted: (view, muted) => {
      if (typeof view?.webContents?.setAudioMuted === "function") view.webContents.setAudioMuted(muted);
      else view?.setAudioMuted?.(muted);
    },
    setBackgroundThrottling: (view, throttling) => {
      view?.webContents?.setBackgroundThrottling?.(throttling);
    },
    log: (...args) => logMessage(...args),
  };
  if (Number.isFinite(waterline)) managerHooks.waterline = waterline;
  if (Number.isFinite(idleMs)) managerHooks.idleMs = idleMs;
  if (Number.isFinite(crashRebuildCooldownMs)) managerHooks.crashRebuildCooldownMs = crashRebuildCooldownMs;

  const manager = new BrowserSessionManager(managerHooks);

  async function readReaderScrollTop(view) {
    if (!readerViewUsable(view)) return null;
    const evaluate = view.webContents.executeJavaScript;
    if (typeof evaluate !== "function") return null;
    let timeout;
    try {
      const result = await Promise.race([
        evaluate.call(view.webContents, "(() => { const el = document.getElementById('reader-scroll'); return el ? el.scrollTop : 0; })()", true),
        new Promise((resolve) => {
          timeout = setTimeout(() => resolve(null), 500);
          timeout?.unref?.();
        }),
      ]);
      return Number.isFinite(result) && result >= 0 ? result : null;
    } catch {
      return null;
    } finally {
      if (timeout) clearTimeout(timeout);
    }
  }

  async function captureReaderScroll() {
    if (!projector) return null;
    const view = projector.readerView;
    if (!readerViewUsable(view)) return null;
    const sessionId = projector.readerSessionId ?? projector.activeSessionId;
    if (!sessionId || manager.isTombstoned(sessionId)) return null;
    const state = manager.panelState(sessionId);
    const snapshot = state?.readerSnapshot;
    if (!snapshot) return null;
    const top = await readReaderScrollTop(view);
    if (top == null) return null;
    if (manager.isTombstoned(sessionId)) return null;
    manager.updatePanelState(sessionId, {
      readerSnapshot: { ...snapshot, scrollTop: top },
    });
    return top;
  }

  projector = new ActivePanelProjector({
    manager,
    getWindow,
    computeLayout: () => computeLayout?.() ?? null,
    emit,
    showFoundry: (sessionId, showOptions) => showFoundry(sessionId, showOptions),
    reloadFoundry: (sessionId) => reloadFoundry(sessionId),
    readNote: (sessionId, rawPath) => readNote(sessionId, rawPath),
    rereadNote: (sessionId, absolute, baseDir) => rereadNote(sessionId, absolute, baseDir),
    createReaderView: (info) => createReaderView(info),
    destroyReaderView: (view) => destroyReaderView(view),
    resolveFallbackUrl: (sessionId) => readFallbackUrlForSession(sessionId) ?? sessionLastTarget(sessionId),
    applyReaderSnapshot: (view, snapshot, pagePayload) => {
      if (!readerViewUsable(view)) return;
      try { view.webContents.send(READER_CONTENT_CHANNEL, pagePayload); } catch { /* view closing */ }
      const top = Number(/** @type {any} */ (snapshot)?.scrollTop);
      if (Number.isFinite(top) && top > 0) {
        try {
          const result = view.webContents.executeJavaScript?.(
            `new Promise((resolve) => requestAnimationFrame(() => requestAnimationFrame(() => {`
            + `const el = document.getElementById("reader-scroll"); if (el) el.scrollTop = ${Math.floor(top)}; resolve(true); })))`,
            true,
          );
          if (result?.catch) result.catch(() => {});
        } catch { /* page not ready */ }
      }
    },
    getReaderScrollTop: (_view, sessionId) => {
      const snapshot = manager.panelState(sessionId)?.readerSnapshot;
      return Number.isFinite(snapshot?.scrollTop) && snapshot.scrollTop > 0 ? snapshot.scrollTop : 0;
    },
    getGeneration: (sessionId) => manager.generationFor(sessionId),
    touch: (sessionId, reason) => {
      const touched = manager.touch(sessionId, reason);
      if (typeof reason === "string" && reason.startsWith("panel-")) refreshPanelProfile(sessionId);
      return touched;
    },
    getPendingPermissions: (sessionId) => snapshotPendingRequests(sessionId, getPermissions()?.policy?.pendingRequestsFor?.(sessionId)),
    getPendingDisplayRequests: (sessionId) => snapshotPendingRequests(sessionId, getPermissions()?.display?.pendingForSession?.(sessionId)),
    onSessionActivated: (sessionId) => {
      if (!sessionId) return;
      const permissions = getPermissions() ?? {};
      try { permissions.policy?.emitPendingSnapshot?.(sessionId); } catch { /* best effort */ }
      try { permissions.display?.emitPendingSnapshot?.(sessionId); } catch { /* best effort */ }
      refreshPanelProfile(sessionId);
      notifyProfileObserved(sessionId, profileIdForSession(sessionId));
    },
  });

  function clearSessionPermissions(sessionId, reason) {
    const permissions = getPermissions() ?? {};
    try { permissions.policy?.clearSessionGrants?.(reason, { sessionId }); } catch { /* best effort */ }
    try { permissions.display?.cancelSession?.(sessionId, reason); } catch { /* best effort */ }
  }

  async function showFoundry(sessionId, { fallbackUrl = null } = {}) {
    if (!sessionId) return { ok: false, code: "INVALID_SESSION" };
    if (manager.isTombstoned(sessionId)) return { ok: false, code: "SESSION_DELETED", sessionId };
    const existingView = manager.getViewForSession(sessionId);
    if (existingView) {
      return { ok: true, reused: true, sessionId, generation: manager.generationFor(sessionId) };
    }
    const target = exactHttpUrl(fallbackUrl) ?? sessionLastTarget(sessionId);
    if (target) {
      const result = await manager.openFoundry(sessionId, { url: target, fallbackUrl: target });
      if (!result.ok) {
        if (manager.hasContext(sessionId)) markPanelOpenOnError(sessionId);
        return result;
      }
      const profileId = result.profile ?? resolveExplicitProfile(target)?.id ?? PAGE_PROFILES.foundry.id;
      notifyProfileObserved(sessionId, profileId);
      refreshPanelProfile(sessionId);
      return {
        ok: true,
        reused: Boolean(result.reused),
        profile: profileId,
        page: result.page,
        sessionId,
        generation: result.generation,
      };
    }
    const ensured = await manager.ensure(sessionId, { fallbackUrl: null });
    if (!ensured.ok) return ensured;
    const empty = await loadEmptyPage(sessionId, ensured.generation, ensured.context);
    refreshPanelProfile(sessionId);
    return {
      ok: empty.ok !== false,
      empty: true,
      reused: false,
      summary: "panel opened on the empty state: no Foundry address provided yet",
      sessionId,
      generation: ensured.generation,
    };
  }

  async function reloadFoundry(sessionId) {
    if (!sessionId) return { ok: false, code: "INVALID_SESSION" };
    if (manager.isTombstoned(sessionId)) return { ok: false, code: "SESSION_DELETED", sessionId };
    if (manager.snapshot(sessionId)?.needsManualRetry) {
      const retried = await manager.retryRebuild(sessionId);
      if (!retried.ok) return retried;
      const active = projector?.activeSessionId === sessionId;
      if (active && manager.projectedSessionId === sessionId) {
        const state = manager.panelState(sessionId);
        if (state?.panelOpen && state.preferredSurface !== "reader") {
          manager.setFoundryVisible(sessionId, true);
        }
        refreshPanelProfile(sessionId);
        emitPanelStatus(sessionId);
        projector?.layout();
      } else {
        refreshPanelProfile(sessionId);
      }
      notifyProfileObserved(sessionId, profileIdForSession(sessionId));
      return {
        ...retried,
        sessionId,
        generation: retried.generation ?? manager.generationFor(sessionId),
        needsManualRetry: false,
      };
    }
    const context = manager.getContext(sessionId);
    const view = manager.getViewForSession(sessionId);
    if (!context || !view) {
      const target = sessionLastTarget(sessionId);
      if (target) {
        const result = await manager.openFoundry(sessionId, { url: target, fallbackUrl: target });
        if (!result.ok) return result;
        refreshPanelProfile(sessionId);
        return result;
      }
      const ensured = await manager.ensure(sessionId, { fallbackUrl: null });
      if (!ensured.ok) return ensured;
      return loadEmptyPage(sessionId, ensured.generation, ensured.context);
    }
    const contents = view.webContents;
    const current = contents.getURL?.() ?? "";
    if (/^https?:/i.test(current)) {
      manager.noteNavigation(sessionId, { generation: context.generation, url: current, profileId: context.profileId });
      const loaded = await loadPageImpl({
        sessionId,
        generation: context.generation,
        context,
        url: current,
        profileId: context.profileId,
      }, { restoreCookies: false });
      notifyProfileObserved(sessionId, context.profileId);
      refreshPanelProfile(sessionId);
      return loaded;
    }
    const target = sessionLastTarget(sessionId);
    if (target) {
      const profile = resolveExplicitProfile(target);
      const normalized = normalizeMtCompatEntryUrl(target);
      const origin = originOfUrl(normalized);
      if (!origin) return { ok: false, error: err("err.panel.invalidUrl", { url: target }), summary: `ERROR: invalid URL: ${target}` };
      manager.noteNavigation(sessionId, { generation: context.generation, url: normalized, profileId: profile.id });
      const loaded = await loadPageImpl({
        sessionId,
        generation: context.generation,
        context,
        url: normalized,
        profileId: profile.id,
      }, { restoreCookies: true });
      notifyProfileObserved(sessionId, profile.id);
      refreshPanelProfile(sessionId);
      return loaded;
    }
    return loadEmptyPage(sessionId, context.generation, context);
  }

  async function openFoundry(sessionId, rawUrl, { project = true } = {}) {
    if (!sessionId) return { ok: false, code: "INVALID_SESSION" };
    if (manager.isTombstoned(sessionId)) return { ok: false, code: "SESSION_DELETED", sessionId };
    const explicit = typeof rawUrl === "string" && rawUrl.trim() ? rawUrl.trim() : null;
    if (explicit && !/^https?:\/\//i.test(explicit)) {
      return {
        ok: false,
        error: err("err.panel.invalidUrl", { url: rawUrl ?? "" }),
        summary: `ERROR: invalid URL: ${rawUrl}`,
      };
    }
    const requestedTarget = explicit ?? sessionLastTarget(sessionId);
    const target = requestedTarget ? normalizeMtCompatEntryUrl(requestedTarget) : null;
    if (!target) {
      return {
        ok: false,
        error: err("err.panel.noTarget"),
        summary:
          "ERROR: no Foundry address to open yet — pass a url to foundry_open "
          + "(e.g. http://localhost:30000 for the local server, the deployed server URL, "
          + "or the ArcaneDesk mt-compat page); the panel has no implicit default",
      };
    }
    let origin;
    try {
      origin = new URL(target).origin;
    } catch {
      return {
        ok: false,
        error: err("err.panel.invalidUrl", { url: rawUrl ?? "" }),
        summary: `ERROR: invalid URL: ${rawUrl}`,
      };
    }
    if (!origin) {
      return {
        ok: false,
        error: err("err.panel.invalidUrl", { url: rawUrl ?? "" }),
        summary: `ERROR: invalid URL: ${rawUrl}`,
      };
    }
    const profile = resolveExplicitProfile(target);
    const result = await manager.openFoundry(sessionId, { url: target, fallbackUrl: target });
    if (!result.ok) {
      if (project && projector.activeSessionId === sessionId && manager.hasContext(sessionId)) {
        try { await projector.showFoundry(); } catch { /* best effort */ }
      }
      return {
        ...result,
        error: result.error ?? err("err.panel.loadFailed", { url: target, error: "load failed" }),
        summary: result.summary ?? `ERROR: failed to load ${target}`,
      };
    }
    const profileId = result.profile ?? profile.id;
    notifyProfileObserved(sessionId, profileId);
    refreshPanelProfile(sessionId);
    if (profileId === PAGE_PROFILES.mtcompat.id && result.reused && result.page && !result.page.detected) {
      const current = manager.getViewForSession(sessionId)?.webContents?.getURL?.() ?? "";
      if (isMtCompatNavigationHold(current, target)) {
        return loginInProgressResult(target, { ok: true, state: result.page });
      }
    }
    const outcome = {
      ok: true,
      profile: profileId,
      page: result.page,
      summary: await describePanel(sessionId, target, result.page, profileId),
      sessionId,
      generation: result.generation ?? manager.generationFor(sessionId),
      ...(result.reused ? { reused: true } : {}),
    };
    // Projection is strictly active-session only: background tools load their
    // own hidden view and must never open or navigate another chat's panel.
    if (project && projector.activeSessionId === sessionId) {
      try { await projector.showFoundry(); } catch (error) {
        logMessage("[panel] projection after open failed:", error?.message ?? error);
      }
    }
    return outcome;
  }

  async function openFoundryForActive(rawUrl) {
    const id = projector.activeSessionId;
    if (!id) return { ok: false, code: "NO_ACTIVE_SESSION" };
    return openFoundry(id, rawUrl);
  }

  async function showReader(sessionId, rawPath) {
    if (!sessionId) return { ok: false, code: "NO_ACTIVE_SESSION" };
    if (projector.activeSessionId !== sessionId) {
      return { ok: false, code: "SESSION_MISMATCH", sessionId: projector.activeSessionId };
    }
    if (projector.readerSessionId === sessionId) await captureReaderScroll();
    return projector.showReader(rawPath);
  }

  async function showReaderForActive(rawPath) {
    const id = projector.activeSessionId;
    if (!id) return { ok: false, code: "NO_ACTIVE_SESSION" };
    return showReader(id, rawPath);
  }

  function validateSessionRequest({ sessionId = null, generation = null } = {}) {
    const id = projector.activeSessionId;
    if (!id) return { ok: false, code: "NO_ACTIVE_SESSION" };
    if (sessionId != null && String(sessionId) !== id) {
      return { ok: false, code: "SESSION_MISMATCH", sessionId: id, generation: manager.generationFor(id) };
    }
    if (generation != null && Number(generation) !== manager.generationFor(id)) {
      return { ok: false, code: "STALE_GENERATION", sessionId: id, generation: manager.generationFor(id) };
    }
    return { ok: true, sessionId: id };
  }

  async function handleMdReader(rawPath, context = {}) {
    const validated = validateSessionRequest(context);
    if (!validated.ok) return validated;
    return showReader(validated.sessionId, rawPath);
  }

  async function topbarAction(input = {}) {
    const action = input?.action;
    const active = projector.activeSessionId;
    const matches = input?.sessionId == null || String(input.sessionId) === active;
    if (action === "close" && active) {
      if (matches) await captureReaderScroll();
    } else if (action === "switch" && active && input?.target === "foundry" && projector.surface === "reader") {
      if (matches) await captureReaderScroll();
    }
    const result = await projector.topbarAction(input);
    if (result?.ok) refreshPanelProfile(projector.activeSessionId);
    return result;
  }

  async function activateSession(sessionId) {
    const next = sessionId == null ? null : String(sessionId);
    const sequence = ++activationSequence;
    if (next && manager.isTombstoned(next)) {
      return { ok: false, code: "SESSION_DELETED", sessionId: next };
    }
    if (next && projector.activeSessionId && projector.activeSessionId !== next) await captureReaderScroll();
    if (sequence !== activationSequence) {
      return { ok: false, code: "ACTIVATION_SUPERSEDED", sessionId: next };
    }
    if (next && manager.isTombstoned(next)) {
      return { ok: false, code: "SESSION_DELETED", sessionId: next };
    }
    const result = await projector.activate(next);
    if (sequence !== activationSequence) {
      return { ok: false, code: "ACTIVATION_SUPERSEDED", sessionId: next };
    }
    if (next) {
      refreshPanelProfile(next);
      notifyProfileObserved(next, profileIdForSession(next));
    }
    return result;
  }

  async function deleteSession(sessionId, reason = "deleted") {
    const id = String(sessionId ?? "");
    if (!id) return { ok: false, code: "INVALID_SESSION" };
    const result = await manager.deleteSession(id, reason);
    projector.handleSessionDeleted(id);
    clearSessionPermissions(id, reason);
    profileStates.delete(id);
    observedProfiles.delete(id);
    fallbackUrls.delete(id);
    return result;
  }

  function setWindowVisible(visible) {
    windowVisibleState = Boolean(visible);
    return manager.setWindowVisible(windowVisibleState);
  }

  function resolvePermissionSession(webContents) {
    const entry = manager.findSessionByWebContents(webContents);
    if (!entry) return null;
    return {
      sessionId: entry.sessionId,
      generation: entry.generation,
      origin: entry.origin ?? null,
    };
  }

  function resolveDisplayRequestSession(request) {
    const frame = request?.frame;
    if (!frame) return null;
    for (const entry of manager.listSessionEntries()) {
      const webContents = entry.webContents;
      const mainFrame = webContents?.mainFrame;
      if (!mainFrame) continue;
      if (mainFrame === frame || (mainFrame.frameTreeNodeId != null && mainFrame.frameTreeNodeId === frame.frameTreeNodeId)) {
        return {
          webContents,
          origin: entry.origin ?? null,
          sessionId: entry.sessionId,
          generation: entry.generation,
        };
      }
    }
    return null;
  }

  function listPermissionSessions() {
    return manager.listSessionEntries().map((entry) => ({
      webContents: entry.webContents,
      origin: entry.origin ?? null,
      sessionId: entry.sessionId,
      generation: entry.generation,
    }));
  }

  function isSessionForeground(sessionId) {
    if (typeof isSessionForegroundHook === "function") {
      try { return Boolean(isSessionForegroundHook(sessionId)); } catch { return false; }
    }
    return projector.activeSessionId != null && projector.activeSessionId === String(sessionId ?? "");
  }

  function snapshotPendingRequests(sessionId, items) {
    const fallbackId = String(sessionId ?? "");
    const fallbackGeneration = fallbackId ? manager.generationFor(fallbackId) : null;
    return (Array.isArray(items) ? items : []).map((item) => {
      if (!item || typeof item !== "object") return item;
      const itemSessionId = item.sessionId != null ? String(item.sessionId) : fallbackId;
      const generation = item.generation != null
        ? item.generation
        : (itemSessionId === fallbackId && fallbackId ? fallbackGeneration : manager.generationFor(itemSessionId));
      return {
        ...item,
        ...(itemSessionId ? { sessionId: itemSessionId } : {}),
        ...(generation != null ? { generation } : {}),
      };
    });
  }

  function handleBackgroundRequest(event) {
    if (!event || typeof event !== "object") return;
    const sessionId = event.sessionId != null ? String(event.sessionId) : null;
    const generation = event.generation != null
      ? event.generation
      : (sessionId ? manager.generationFor(sessionId) : null);
    const normalized = {
      ...event,
      ...(sessionId ? { sessionId } : {}),
      ...(generation != null ? { generation } : {}),
      background: true,
    };
    try { onBackgroundRequest?.(normalized); } catch (error) {
      logMessage("[permissions] background notice failed:", error?.message ?? error);
    }
    if (!sessionId) return;
    try {
      emit({
        ...normalized,
        type: event.type === "display_source_request" ? "background_display_request" : "background_permission_request",
        background: true,
      });
    } catch { /* renderer gone */ }
  }

  function activeFoundryView() {
    const id = projector.activeSessionId;
    return id ? manager.getViewForSession(id) : null;
  }

  function activeRuntime() {
    const id = projector.activeSessionId;
    return id ? manager.getContext(id)?.runtime ?? null : null;
  }

  function activeLobbyClient() {
    const id = projector.activeSessionId;
    return id ? manager.getContext(id)?.lobbyClient ?? null : null;
  }

  function worldInfoFor(sessionId) {
    const id = String(sessionId ?? "");
    if (!id) return null;
    return manager.getContext(id)?.runtime?.lastWorldInfo ?? null;
  }

  function runtimeForSession(sessionId) {
    const id = String(sessionId ?? "");
    return id ? manager.getContext(id)?.runtime ?? null : null;
  }

  function lobbyClientForSession(sessionId) {
    const id = String(sessionId ?? "");
    return id ? manager.getContext(id)?.lobbyClient ?? null : null;
  }

  let legacyRuntimeInstance = null;
  function legacyRuntime() {
    if (legacyRuntimeInstance) return legacyRuntimeInstance;
    const unavailable = () => new Error(
      "Foundry page runtime is unavailable. Open the Foundry panel and wait for the world to finish loading.",
    );
    legacyRuntimeInstance = {
      get lastWorldInfo() { return activeRuntime()?.lastWorldInfo ?? null; },
      call(action, args, callOptions) {
        const runtime = activeRuntime();
        if (!runtime?.call) throw unavailable();
        return runtime.call(action, args, callOptions);
      },
      callForSession(telemetry, mode, action, args, callOptions) {
        const runtime = activeRuntime();
        if (!runtime) throw unavailable();
        return typeof runtime.callForSession === "function"
          ? runtime.callForSession(telemetry, mode, action, args, callOptions)
          : runtime.call(action, args, callOptions);
      },
      invalidate() {
        try { activeRuntime()?.invalidate?.(); } catch { /* best effort */ }
      },
    };
    return legacyRuntimeInstance;
  }

  let legacyLobbyClientInstance = null;
  function legacyLobbyClient() {
    if (legacyLobbyClientInstance) return legacyLobbyClientInstance;
    const unavailable = () => {
      throw Object.assign(new Error("Lobby target unavailable"), { code: "TARGET_UNAVAILABLE" });
    };
    legacyLobbyClientInstance = new Proxy({}, {
      get(_target, prop) {
        if (typeof prop === "symbol" || prop === "then") return undefined;
        if (prop === "dispose") return () => {};
        const client = activeLobbyClient();
        if (client) {
          const value = client[prop];
          return typeof value === "function" ? value.bind(client) : value;
        }
        return unavailable;
      },
    });
    return legacyLobbyClientInstance;
  }

  async function disposeAll(reason = "dispose-all") {
    try { projector.dispose(); } catch { /* best effort */ }
    try { await manager.disposeAll(reason); } catch (error) {
      logMessage("[browser] disposeAll failed:", error?.message ?? error);
    }
    profileStates.clear();
    observedProfiles.clear();
    fallbackUrls.clear();
  }

  function handleWindowClosed() {
    try { projector.dispose(); } catch { /* best effort */ }
    try { manager.setWindowVisible(false); } catch { /* best effort */ }
    try { manager.setProjected(null); } catch { /* best effort */ }
  }

  function clearPermissionState(reason = "app-quit") {
    const permissions = getPermissions() ?? {};
    try { permissions.policy?.clearSessionGrants?.(reason); } catch { /* best effort */ }
    try { permissions.display?.cancelAll?.(reason); } catch { /* best effort */ }
  }

  function migrateLegacyPanelTarget(sessionId, reason = "legacy-migration") {
    const id = String(sessionId ?? "");
    const target = readLegacyPanelTarget();
    if (!id || !target) return false;
    persistPanelUrl(id, target);
    logMessage(`[panel] migrated legacy panel target for ${id} (${reason})`);
    return true;
  }

  return {
    manager,
    projector,
    resolveExplicitProfile,
    activateSession,
    deleteSession,
    showFoundry,
    reloadFoundry,
    openFoundry,
    openFoundryForActive,
    showReader,
    showReaderForActive,
    handleMdReader,
    topbarAction,
    currentPanelProfile,
    profileIdForSession,
    activeProfileId: () => {
      const id = projector.activeSessionId;
      return id ? manager.getContext(id)?.profileId ?? profileIdForSession(id) ?? null : null;
    },
    panelProfileFor: (sessionId) => (sessionId ? profileStateFor(sessionId).current() : EMPTY_PANEL_PROFILE),
    refreshPanelProfile,
    layout: () => projector.layout(),
    setTheme: (theme) => projector.setTheme(theme),
    setLocale: (locale) => projector.setLocale(locale),
    setPointerPassthrough: (ignore) => projector.setPointerPassthrough(ignore),
    onReaderReady: () => projector.onReaderReady(),
    captureReaderScroll,
    activeFoundryView,
    foundryViewForSession: (sessionId) => manager.getViewForSession(sessionId),
    activeRuntime,
    activeLobbyClient,
    worldInfoFor,
    runtimeForSession,
    lobbyClientForSession,
    legacyRuntime,
    legacyLobbyClient,
    setWindowVisible,
    startReclaimer: (reclaimerOptions) => manager.startReclaimer(reclaimerOptions),
    stopReclaimer: () => manager.stopReclaimer(),
    disposeAll,
    handleWindowClosed,
    clearPermissionState,
    migrateLegacyPanelTarget,
    resolvePermissionSession,
    resolveDisplayRequestSession,
    listPermissionSessions,
    isSessionForeground,
    handleBackgroundRequest,
    activeSessionId: () => projector.activeSessionId,
    generationFor: (sessionId) => manager.generationFor(sessionId),
  };
}
