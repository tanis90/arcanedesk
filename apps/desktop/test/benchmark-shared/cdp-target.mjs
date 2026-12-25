// Shared CDP page-target client for external Chrome / Foundry / ArcaneMap
// endpoints. Used by BOTH the Desk App Headless Runner and the CLI
// External-Agent Runner, so both tracks talk to the same page through the same
// guards, profile classification and Electron-compatible WebContents shim.
//
// Design constraints (mirrors apps/desktop/test/fixtures/prep-play-model-benchmark.cjs):
//  - Never re-parenthesise an expression: `WebContents.executeJavaScript`
//    semantics include trailing semicolons and multi-statement scripts, and
//    wrapping them in `(...)` changes valid JavaScript.
//  - Any `sk-...` secret that leaks through an error message is redacted.
//  - Profile classification is delegated to apps/desktop/src/main/page-profiles.js
//    so the benchmark never drifts from the production truth source.
import { EventEmitter } from "node:events";
import { resolvePageProfile, matchPageProfile, createPanelProfileOverrides } from "../../src/main/page-profiles.js";

const DEFAULT_HOST = "127.0.0.1";
const DEFAULT_EVALUATE_TIMEOUT_MS = 60_000;
const DEFAULT_SCREENSHOT_TIMEOUT_MS = 30_000;
const REDACT_SK = /sk-[A-Za-z0-9_-]+/g;
const MIME_BY_FORMAT = Object.freeze({ png: "image/png", jpeg: "image/jpeg", jpg: "image/jpeg", webp: "image/webp" });

/** Redact provider-style API keys from any string. */
export function redactSecrets(value) {
  return String(value ?? "").replace(REDACT_SK, "[redacted]");
}

/**
 * Classify a page URL into a benchmark target profile. Uses page-profiles.js
 * (URL patterns + trusted origin allow-list); anything HTTP(S) that is not a
 * trusted mtcompat page is the open Foundry default.
 * @param {string} url
 * @returns {"foundry" | "mtcompat" | null}
 */
export function classifyTargetProfile(url) {
  const overrideRaw = process.env.ARCANEDESK_PANEL_PROFILE_OVERRIDES || process.env.ARCANE_FVTT_PROFILE_OVERRIDES;
  if (overrideRaw) {
    const overridden = createPanelProfileOverrides(overrideRaw).resolve(url);
    if (overridden) return overridden.id;
  }
  const profile = resolvePageProfile(url);
  return profile ? profile.id : null;
}

/**
 * Fetch `GET /json/list` from a CDP endpoint and return raw page targets.
 * @param {number} port
 * @param {string} [host]
 */
export async function listCdpTargets(port, host = DEFAULT_HOST) {
  const response = await fetch(`http://${host}:${port}/json/list`);
  if (!response.ok) throw new Error(`CDP /json/list failed on ${host}:${port}: HTTP ${response.status}`);
  const targets = await response.json();
  return Array.isArray(targets) ? targets.filter((target) => target.type === "page") : [];
}

/**
 * Normalise the pathname without query/hash to compare game-like URLs.
 * Trailing slashes and a missing `.html` extension are treated as equal so a
 * Foundry server rooted at `/game` matches `http://host/game` and mtcompat
 * play pages match `.../play.html` or `.../play`.
 */
function comparablePath(url) {
  try {
    const pathname = new URL(String(url)).pathname;
    return pathname.replace(/\/+$/, "").replace(/\.html$/i, "").toLowerCase();
  } catch {
    return "";
  }
}

/**
 * Pick the single page target that matches the requested `targetUrl` (or
 * `targetId`). Matching prefers exact URL, then (origin + comparable path),
 * then comparable path alone. Multiple matches are an error: the runner must
 * never guess which page an agent is allowed to mutate.
 * @param {Array<any>} targets
 * @param {{ targetUrl?: string | null, targetId?: string | null }} [options]
 */
export function selectCdpTarget(targets, { targetUrl = null, targetId = null } = {}) {
  const pages = (targets ?? []).filter((target) => target?.type === "page" && target.webSocketDebuggerUrl);
  if (targetId) {
    const byId = pages.find((target) => target.id === targetId);
    if (!byId) throw new Error(`CDP page target ${targetId} not found`);
    return byId;
  }
  if (!targetUrl) {
    if (pages.length === 1) return pages[0];
    throw new Error(`CDP endpoint has ${pages.length} page targets; pass targetUrl or targetId`);
  }
  const wanted = new URL(targetUrl);
  const exact = pages.filter((target) => target.url === targetUrl);
  if (exact.length === 1) return exact[0];
  const wantedPath = comparablePath(targetUrl);
  const samePath = pages.filter((target) => {
    try {
      const candidate = new URL(target.url);
      return candidate.origin === wanted.origin && comparablePath(target.url) === wantedPath;
    } catch {
      return false;
    }
  });
  if (samePath.length === 1) return samePath[0];
  const pathOnly = pages.filter((target) => comparablePath(target?.url) === wantedPath);
  if (pathOnly.length === 1) return pathOnly[0];
  if (pathOnly.length > 1) {
    throw new Error(`CDP endpoint has ${pathOnly.length} page targets matching ${wantedPath}; pass targetId`);
  }
  const available = pages.map((target) => target.url).join(", ") || "(none)";
  throw new Error(`No CDP page target matches ${targetUrl}; available: ${available}`);
}

/**
 * Connect to an external CDP endpoint and expose a small page-target client.
 *
 * @param {{
 *   port?: number,
 *   host?: string,
 *   targetUrl?: string | null,
 *   targetId?: string | null,
 *   evaluateTimeoutMs?: number,
 *   screenshotTimeoutMs?: number,
 *   connectTimeoutMs?: number,
 * }} [options]
 */
export async function openCdpTarget({
  port,
  host = DEFAULT_HOST,
  targetUrl = null,
  targetId = null,
  evaluateTimeoutMs = DEFAULT_EVALUATE_TIMEOUT_MS,
  screenshotTimeoutMs = DEFAULT_SCREENSHOT_TIMEOUT_MS,
  connectTimeoutMs = 10_000,
} = {}) {
  if (!Number.isInteger(port) || port <= 0 || port > 65535) throw new Error(`Invalid CDP port: ${port}`);
  const targets = await listCdpTargets(port, host);
  const target = selectCdpTarget(targets, { targetUrl, targetId });
  const pageUrl = target.url ?? targetUrl ?? null;
  const profile = classifyTargetProfile(pageUrl) ?? (matchPageProfile(pageUrl)?.id ?? "foundry");

  const socket = new WebSocket(target.webSocketDebuggerUrl);
  await new Promise((resolve, reject) => {
    const timer = setTimeout(() => reject(new Error(`CDP WebSocket connect timed out after ${connectTimeoutMs}ms`)), connectTimeoutMs);
    socket.addEventListener("open", () => { clearTimeout(timer); resolve(); }, { once: true });
    socket.addEventListener("error", () => { clearTimeout(timer); reject(new Error("CDP WebSocket connection failed")); }, { once: true });
  });

  const pending = new Map();
  const activeShims = new Set();
  let sequence = 0;
  let closed = false;
  let closeReason = null;

  const rejectAll = (message) => {
    for (const [id, entry] of pending) {
      clearTimeout(entry.timer);
      entry.reject(new Error(message));
      pending.delete(id);
    }
  };

  socket.addEventListener("message", (event) => {
    let message;
    try { message = JSON.parse(typeof event.data === "string" ? event.data : Buffer.from(event.data).toString("utf8")); }
    catch { return; }
    if (message.id == null && typeof message.method === "string") {
      if (message.method === "Page.frameNavigated" && !message.params?.frame?.parentId && typeof message.params?.frame?.url === "string") {
        currentUrl = message.params.frame.url;
        for (const s of activeShims) {
          try { s.emit("did-navigate", {}, currentUrl); } catch { /* ignore */ }
        }
      } else if (message.method === "Page.navigatedWithinDocument" && typeof message.params?.url === "string") {
        currentUrl = message.params.url;
        for (const s of activeShims) {
          try { s.emit("did-navigate-in-page", {}, currentUrl, true); } catch { /* ignore */ }
        }
      } else if (message.method === "Page.loadEventFired") {
        for (const s of activeShims) {
          try { s.emit("did-finish-load"); } catch { /* ignore */ }
        }
      }
      return;
    }
    const entry = pending.get(message.id);
    if (!entry) return;
    pending.delete(message.id);
    clearTimeout(entry.timer);
    if (message.error) {
      entry.reject(new Error(redactSecrets(message.error.message ?? "CDP error")));
    } else {
      entry.resolve(message.result ?? {});
    }
  });
  socket.addEventListener("close", () => {
    closed = true;
    closeReason = "CDP WebSocket closed";
    rejectAll(closeReason);
  });
  socket.addEventListener("error", () => {
    if (!closed) { closeReason = "CDP WebSocket error"; rejectAll(closeReason); }
  });

  /** Low-level CDP send. */
  function send(method, params = {}, timeoutMs = 15_000) {
    if (closed) return Promise.reject(new Error(closeReason ?? "CDP WebSocket is closed"));
    const id = ++sequence;
    return new Promise((resolve, reject) => {
      const timer = setTimeout(() => {
        pending.delete(id);
        reject(new Error(`CDP ${method} timed out after ${timeoutMs}ms`));
      }, timeoutMs);
      pending.set(id, { resolve, reject, timer });
      socket.send(JSON.stringify({ id, method, params }));
    });
  }

  /**
   * Evaluate an expression in the page. `guard` (when supplied) is emitted as a
   * separate leading statement so it cannot be affected by the expression's
   * completion value. The expression itself is NEVER parenthesised: trailing
   * semicolons and multi-statement scripts keep their exact JS semantics.
   * @param {string} expression
   * @param {{ timeoutMs?: number, guard?: string | null, throwOnException?: boolean }} [options]
   */
  async function evaluate(expression, { timeoutMs = evaluateTimeoutMs, guard = null, throwOnException = true } = {}) {
    const script = guard ? `{${guard}}\n${expression}` : expression;
    let result;
    try {
      result = await send("Runtime.evaluate", { expression: script, returnByValue: true, awaitPromise: true }, timeoutMs);
    } catch (error) {
      throw new Error(redactSecrets(error.message));
    }
    if (result.exceptionDetails) {
      const details = result.exceptionDetails;
      const description = details.exception?.description ?? details.exception?.value ?? details.text ?? "page evaluation failed";
      throw new Error(redactSecrets(description));
    }
    return result.result?.value;
  }

  /** Capture the visible viewport through CDP `Page.captureScreenshot`. */
  async function captureScreenshot({ format = "png", quality, timeoutMs = screenshotTimeoutMs } = {}) {
    const normalizedFormat = String(format).toLowerCase();
    const params = { format: normalizedFormat, captureBeyondViewport: false };
    if (Number.isFinite(quality) && (normalizedFormat === "jpeg" || normalizedFormat === "webp")) params.quality = quality;
    const result = await send("Page.captureScreenshot", params, timeoutMs);
    if (typeof result?.data !== "string" || !result.data.length) throw new Error("CDP Page.captureScreenshot returned no data");
    const base64 = result.data;
    const buffer = Buffer.from(base64, "base64");
    return { buffer, base64, mimeType: MIME_BY_FORMAT[normalizedFormat] ?? `image/${normalizedFormat}` };
  }

  /** Best-effort foregrounding so background timers are not throttled. */
  async function bringToFront() {
    const outcomes = {};
    for (const [label, call] of [
      ["bringToFront", () => send("Page.bringToFront", {}, 5_000)],
      ["focus", () => send("Emulation.setFocusEmulationEnabled", { enabled: true }, 5_000)],
    ]) {
      try { await call(); outcomes[label] = true; }
      catch (error) { outcomes[label] = redactSecrets(error.message); }
    }
    return outcomes;
  }

  /**
   * Wrap the CDP connection in an EventEmitter-based Electron WebContents
   * compatible object so production AgentHost/tool factories can drive the
   * external page. When `nativeImage` is supplied, `capturePage()` returns a
   * real nativeImage so `foundry_screenshot` works over external CDP.
   */
  let currentUrl = pageUrl;
  send("Page.enable", {}, 5_000).catch(() => {});

  async function navigate(nextUrl, { timeoutMs = 30_000 } = {}) {
    if (!nextUrl) return currentUrl;
    try { await send("Page.enable", {}, 5_000); } catch { /* best effort */ }
    await send("Page.navigate", { url: String(nextUrl) }, Math.min(15_000, timeoutMs));
    currentUrl = String(nextUrl);
    const deadline = Date.now() + timeoutMs;
    while (Date.now() < deadline) {
      try {
        const probe = await evaluate(`({ href: location.href, readyState: document.readyState })`, { timeoutMs: 5_000 });
        if (probe?.href) currentUrl = probe.href;
        if (probe?.readyState === "complete") break;
      } catch { /* navigation in flight */ }
      await new Promise((r) => setTimeout(r, 300));
    }
    return currentUrl;
  }

  function createElectronWebContentsShim({ nativeImage, url = pageUrl } = {}) {
    const shim = new EventEmitter();
    let destroyed = false;
    if (url) currentUrl = url;
    activeShims.add(shim);
    shim.id = target.id ?? null;
    shim.isDestroyed = () => destroyed || closed;
    shim.isCrashed = () => false;
    shim.isLoadingMainFrame = () => false;
    shim.getURL = () => currentUrl ?? "";
    shim.loadURL = async (nextUrl) => {
      const landed = await navigate(nextUrl);
      shim.emit("did-navigate", {}, landed);
      shim.emit("did-finish-load");
      return landed;
    };
    shim.getTitle = () => "";
    shim.executeJavaScript = (code, _userGesture = false) => evaluate(code);
    shim.capturePage = async (_rect, _options) => {
      const screenshot = await captureScreenshot({ format: "png" });
      if (!nativeImage) return { buffer: screenshot.buffer, mimeType: screenshot.mimeType };
      const image = nativeImage.createFromBuffer(screenshot.buffer);
      if (image && typeof image.isEmpty === "function" && image.isEmpty()) {
        throw new Error("CDP screenshot produced an empty image");
      }
      return image;
    };
    shim.getWebContentsId = () => shim.id;
    shim.setBackgroundThrottling = () => {};
    shim.debugger = {
      isAttached: () => !destroyed && !closed,
      attach: () => {},
      detach: () => {},
      sendCommand: (method, params = {}) => send(method, params),
    };
    shim.close = () => { destroyed = true; activeShims.delete(shim); shim.emit("destroyed"); };
    shim._cdp = { evaluate, captureScreenshot, bringToFront };
    return shim;
  }

  /** Electron `WebContentsView` compatible object for `getFoundryView()`. */
  function createElectronViewShim(options = {}) {
    const webContents = createElectronWebContentsShim(options);
    return {
      webContents,
      setBounds: () => {},
      setVisible: () => {},
      getVisible: () => false,
      _cdp: webContents._cdp,
    };
  }

  /** Page identity + readiness probe (read-only). */
  async function describePage() {
    const value = await evaluate(`(() => {
      const g = globalThis.game;
      return {
        url: globalThis.location?.href ?? "",
        path: globalThis.location?.pathname ?? "",
        title: globalThis.document?.title ?? "",
        ready: Boolean(g?.ready),
        isGM: Boolean(g?.user?.isGM),
        worldId: g?.world?.id ?? null,
        systemId: g?.system?.id ?? null,
      };
    })()`);
    return { ...value, profile: classifyTargetProfile(value?.url || pageUrl) ?? profile, targetId: target.id ?? null };
  }

  /** Close the WebSocket cleanly. Idempotent. */
  function close() {
    if (closed) return;
    closed = true;
    closeReason = "CDP connection closed";
    rejectAll(closeReason);
    try { socket.close(); } catch { /* best effort */ }
  }

  return {
    host,
    port,
    targetId: target.id ?? null,
    url: pageUrl,
    profile,
    send,
    evaluate,
    navigate,
    captureScreenshot,
    bringToFront,
    describePage,
    createElectronWebContentsShim,
    createElectronViewShim,
    isClosed: () => closed,
    close,
  };
}
