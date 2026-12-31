// Real Electron 44 acceptance for the Pet integration: real createPetIntegration,
// real PetWindowManager/BrowserWindow, local pet.html + preload-pet.cjs.
// Only the session host/model and browser projection are faked; Pet windows and
// renderer code are never mocked.
const { app, BrowserWindow, screen, Menu, dialog, ipcMain } = require("electron");
const { mkdtempSync, mkdirSync, writeFileSync, existsSync, readFileSync } = require("node:fs");
const { tmpdir } = require("node:os");
const { pathToFileURL } = require("node:url");
const path = require("node:path");

const argValue = (name) => {
  const prefix = `--${name}=`;
  const hit = process.argv.find((arg) => arg.startsWith(prefix));
  return hit ? hit.slice(prefix.length) : undefined;
};
const scratch = argValue("smoke-root") ?? mkdtempSync(path.join(tmpdir(), "arcane-pet-electron-userdata-"));
const reportDir = argValue("report-dir") ?? mkdtempSync(path.join(tmpdir(), "arcane-pet-electron-report-"));
const shotsDir = path.join(reportDir, "screenshots");
const projectDir = path.join(scratch, "project");
mkdirSync(projectDir, { recursive: true });
mkdirSync(reportDir, { recursive: true });
mkdirSync(shotsDir, { recursive: true });

app.setPath("userData", scratch);
app.disableHardwareAcceleration();
for (const key of Object.keys(process.env)) {
  if (/API_KEY|TOKEN|SECRET|PASSWORD/.test(key)) delete process.env[key];
}
Object.assign(process.env, {
  ARCANE_TELEMETRY_DISABLED: "1",
  ARCANE_SKILLS_UPDATE_BASE_URL: "http://127.0.0.1:1",
  LOCALAPPDATA: path.join(scratch, "local"),
  APPDATA: path.join(scratch, "roaming"),
  USERPROFILE: scratch,
});

const report = {
  startedAt: new Date().toISOString(),
  scope: "real createPetIntegration + PetWindowManager + local pet.html/preload-pet.cjs + Electron BrowserWindow; fake session host/model and browser projection only",
  electron: String(process.versions.electron ?? ""),
  platform: process.platform,
  scratch,
  reportDir,
  checks: [],
  screenshots: [],
  screenshotsSkipped: [],
  limitations: [
    "Session host/model is a deterministic local fake; no Pi SDK, no API keys and no real Foundry world are used.",
    "Browser projection is a fake ActivePanelProjector/BrowserSessionManager surface; Pet windows and renderer are real.",
    "Pointer input is delivered through real webContents.sendInputEvent (Chromium input pipeline), not a physical OS mouse.",
  ],
};
const reportFile = path.join(reportDir, "pet-electron-report.json");
function writeReport() {
  try { writeFileSync(reportFile, `${JSON.stringify(report, null, 2)}\n`); }
  catch { /* best effort */ }
}
writeReport();
let currentStep = null;
async function step(name, fn) {
  currentStep = name;
  const started = Date.now();
  try {
    const detail = await fn();
    report.checks.push({ name, ok: true, elapsedMs: Date.now() - started, ...(detail !== undefined ? { detail } : {}) });
    console.log(`OK   ${name}`);
    writeReport();
    return detail;
  } catch (error) {
    report.checks.push({ name, ok: false, elapsedMs: Date.now() - started, error: error?.message ?? String(error) });
    console.error(`FAIL ${name}: ${error?.stack ?? error}`);
    writeReport();
    throw error;
  }
}

const sleep = (ms) => new Promise((resolve) => setTimeout(resolve, ms));
async function until(check, label, timeout = 20000) {
  const deadline = Date.now() + timeout;
  let lastError = null;
  while (Date.now() < deadline) {
    try {
      if (await check()) return;
    } catch (error) {
      lastError = error;
    }
    await sleep(40);
  }
  throw new Error(`Timed out: ${label}${lastError ? ` (last error: ${lastError.message})` : ""}`);
}

// ---------- fake session host/model (the only fake alongside browser projection) ----------

function createFakeHost(sessionId, cwd) {
  const commands = new Map();
  const inputs = new Map();
  const submits = [];
  const aborts = [];
  const history = [];
  let task = null;
  let timer = null;
  let eventSeq = 0;
  const eventSink = { route: null };
  function emit(event) {
    if (typeof eventSink.route !== "function") return;
    try {
      eventSink.route({ ...event, sessionId, mode: "prep", runtimeEpoch: "smoke", seq: ++eventSeq, taskId: task?.id ?? null });
    } catch { /* event routing is best-effort */ }
  }
  function active() {
    return Boolean(task && ["running", "queued", "waiting_user", "stopping"].includes(task.state));
  }
  function clearTimer() {
    if (timer) {
      clearTimeout(timer);
      timer = null;
    }
  }
  function finishTask(finalState) {
    clearTimer();
    if (!task) return;
    task = { ...task, state: finalState, endedAt: Date.now() };
    for (const input of inputs.values()) {
      if (input.state === "queued") input.state = "cancelled";
    }
    if (finalState === "completed") {
      const lastUser = [...history].reverse().find((row) => row.role === "user");
      if (lastUser) {
        history.push({ key: `a-${history.length + 1}`, role: "assistant", ts: Date.now(), text: `reply:${lastUser.text}` });
      }
      emit({ type: "message", role: "assistant", text: `reply:${lastUser?.text ?? ""}` });
    }
    emit({ type: "task_state", task: { ...task } });
  }
  const host = {
    profile: { mode: "prep" },
    deleting: false,
    retired: false,
    closing: false,
    submits,
    aborts,
    inputs,
    commands,
    eventSink,
    get task() { return task; },
    get busy() { return active(); },
    scheduler: {
      calls: [],
      activeSession: null,
      setActiveSession(id) { this.activeSession = id ?? null; this.calls.push(this.activeSession); return this.snapshot(); },
      snapshot() { return { activeSession: this.activeSession }; },
    },
    telemetry: { turnQueued() {}, turnSteered() {}, inputSubmitted() {} },
    cwd() { return cwd; },
    describeCurrent() { return { id: sessionId, name: "Pet Smoke Session", path: `/virtual/${sessionId}.jsonl` }; },
    missingApiKeyForCurrentModel() { return null; },
    submitInput(text, images, commandId, prepare, replacesInputId) {
      const id = typeof commandId === "string" && commandId ? commandId : `cmd-${submits.length + 1}`;
      const existing = commands.get(id);
      if (existing) {
        if (existing.text !== text) return { ok: false, code: "COMMAND_CONFLICT", error: "Command content changed" };
        return { ...existing.ack, duplicate: true };
      }
      const prepared = typeof prepare === "function" ? prepare(text, images) : text;
      submits.push({ text, images, commandId: id, replacesInputId, prepared });
      const inputId = `input-${submits.length}`;
      const wasActive = active();
      if (!wasActive) {
        task = { id: `task-${sessionId}-${submits.length}`, state: "running", startedAt: Date.now(), endedAt: null, error: null };
        inputs.set(inputId, { id: inputId, commandId: id, taskId: task.id, state: "consumed", text, images, messageKey: null });
        history.push({ key: `u-${history.length + 1}`, role: "user", ts: Date.now(), text });
        emit({ type: "task_state", task: { ...task } });
        timer = setTimeout(() => finishTask("completed"), 4000);
      } else {
        inputs.set(inputId, { id: inputId, commandId: id, taskId: task.id, state: "queued", text, images, messageKey: null });
        emit({ type: "input_state", inputId, commandId: id, taskId: task.id, state: "queued" });
      }
      const ack = {
        ok: true,
        status: "accepted",
        commandId: id,
        inputId,
        sessionId,
        taskId: task.id,
        disposition: wasActive ? "supplement" : "new_task",
        delivery: null,
      };
      commands.set(id, { text, ack });
      return ack;
    },
    async abort(taskId = null) {
      aborts.push(taskId);
      clearTimer();
      if (task) {
        task = { ...task, state: "stopped", endedAt: Date.now() };
        for (const input of inputs.values()) {
          if (input.state === "queued") input.state = "cancelled";
        }
        emit({ type: "task_state", task: { ...task } });
      }
      return { ok: true };
    },
    async compact() { return { ok: true, tokensBefore: 0 }; },
    taskCoordinator() {
      return {
        respond() { return { ok: false, code: "STALE_ATTENTION" }; },
        cancelQueuedInput() { return { ok: false, code: "STALE_INPUT" }; },
        steerQueuedInput() { return { ok: false, code: "STALE_INPUT" }; },
      };
    },
    currentPayload() {
      return {
        session: { id: sessionId, name: "Pet Smoke Session", path: `/virtual/${sessionId}.jsonl` },
        busy: host.busy,
        task: task ? { ...task } : null,
        attentions: [],
        approvals: [],
        inputs: [...inputs.values()].map((input) => ({
          id: input.id,
          commandId: input.commandId,
          taskId: input.taskId,
          state: input.state,
          text: input.text,
          images: input.images,
          messageKey: input.messageKey,
        })),
        history: structuredClone(history),
        historyPage: {
          total: history.length,
          lastKey: history.at(-1)?.key ?? null,
          hasOlder: false,
          hasNewer: false,
        },
        modelLabel: "smoke/fake-model",
        pendingModel: null,
        supportsImages: true,
        recoveryWarning: null,
        inFlight: { runtimeEpoch: "smoke", seq: eventSeq },
      };
    },
    finishTaskForTest() {
      finishTask("completed");
    },
    seedHistoryForTest(rows) {
      history.splice(0, history.length, ...structuredClone(rows));
      emit({ type: "message", role: "assistant", text: rows.at(-1)?.text ?? "" });
    },
    resetForTest() {
      clearTimer();
      task = null;
      inputs.clear();
      commands.clear();
      submits.length = 0;
      aborts.length = 0;
      history.length = 0;
      eventSeq = 0;
    },
    dispose() {
      clearTimer();
    },
  };
  return host;
}

function createFakeBrowserProjection(sessionId) {
  const panels = new Map([[
    sessionId,
    { sessionId, panelOpen: false, preferredSurface: "foundry", readerSnapshot: null, lastUrl: null },
  ]]);
  let contextAlive = true;
  const fakeView = { webContents: { isDestroyed: () => !contextAlive, isCrashed: () => false } };
  const calls = { setPetSession: [], setProjected: [], setWindowVisible: [] };
  const browserSessions = {
    petSessionId: null,
    projectedSessionId: null,
    calls,
    panelState(id) { return panels.get(id) ?? null; },
    snapshot(id) {
      return {
        sessionId: id,
        live: id === sessionId && contextAlive,
        generation: 1,
        panel: panels.get(id) ?? null,
        crash: null,
        needsManualRetry: false,
        pendingPermissionRequests: [],
        pendingDisplayRequests: [],
      };
    },
    hasContext(id) { return id === sessionId && contextAlive; },
    getViewForSession(id) { return id === sessionId && contextAlive ? fakeView : null; },
    isTombstoned() { return false; },
    listSessionEntries() { return idList().map((id) => ({ sessionId: id, generation: 1, webContents: fakeView.webContents })); },
    setPetSession(id) { this.petSessionId = id ?? null; calls.setPetSession.push(this.petSessionId); return { ok: true }; },
    setProjected(id) { this.projectedSessionId = id ?? null; calls.setProjected.push(this.projectedSessionId); return { ok: true }; },
    setWindowVisible(visible) { calls.setWindowVisible.push(Boolean(visible)); return { ok: true }; },
    setPanelOpen(open) {
      const panel = panels.get(sessionId);
      if (panel) panel.panelOpen = Boolean(open);
    },
    setContextAlive(alive) { contextAlive = Boolean(alive); },
  };
  function idList() {
    return contextAlive ? [sessionId] : [];
  }
  const projector = {
    activeSessionId: null,
    calls: [],
    async activate(id) {
      this.calls.push({ method: "activate", sessionId: id });
      this.activeSessionId = id;
      return { ok: true, sessionId: id, generation: 1 };
    },
    async showFoundry() {
      this.calls.push({ method: "showFoundry" });
      if (!this.activeSessionId) return { ok: false, code: "NO_ACTIVE_SESSION" };
      const panel = panels.get(this.activeSessionId);
      if (panel) {
        panel.panelOpen = true;
        panel.preferredSurface = "foundry";
      }
      return { ok: true, state: "FOUNDRY", sessionId: this.activeSessionId };
    },
    switchSurface(target) {
      this.calls.push({ method: "switchSurface", target });
      const panel = panels.get(this.activeSessionId);
      if (panel) {
        panel.panelOpen = true;
        panel.preferredSurface = target;
      }
      return { ok: true };
    },
    closePanel() {
      this.calls.push({ method: "closePanel" });
      const panel = panels.get(this.activeSessionId);
      if (panel) panel.panelOpen = false;
      return { ok: true };
    },
    layout() { this.calls.push({ method: "layout" }); },
    handleSessionDeleted(id) {
      this.calls.push({ method: "handleSessionDeleted", sessionId: id });
      if (this.activeSessionId === id) this.activeSessionId = null;
    },
  };
  return { browserSessions, projector, panels, calls, setPanelOpen: (open) => browserSessions.setPanelOpen(open), setContextAlive: (alive) => browserSessions.setContextAlive(alive) };
}

// ---------- helpers ----------

let mainWindow = null;
let integration = null;
let host = null;
let projection = null;
const rawMainEvents = [];
const uiFile = path.join(scratch, "config", "ui.json");
const mainCalls = { restoreHook: 0, restore: 0, show: 0, focus: 0 };
const sceneRestores = [];
const layoutModes = [];

function petWindows() {
  return BrowserWindow.getAllWindows().filter((win) => {
    if (win === mainWindow || win.isDestroyed()) return false;
    try { return win.webContents.getURL().includes("pet.html"); }
    catch { return false; }
  });
}
function petWindowBySurface(surface) {
  return petWindows().find((win) => {
    try { return win.webContents.getURL().includes(`surface=${surface}`); }
    catch { return false; }
  }) ?? null;
}
async function waitPetWindows(count = 2) {
  await until(() => petWindows().length === count, `${count} Pet windows present`, 20000);
  if (count === 0) return { icon: null, bubble: null };
  const icon = petWindowBySurface("icon");
  const bubble = petWindowBySurface("bubble");
  if (!icon || !bubble) throw new Error("Pet icon/bubble windows are not distinguishable by surface query");
  await until(async () => {
    try { return await icon.webContents.executeJavaScript('document.readyState === "complete" && !!document.getElementById("pet-button")'); }
    catch { return false; }
  }, "Pet icon page ready", 20000);
  await until(async () => {
    try { return await bubble.webContents.executeJavaScript('document.readyState === "complete" && !!document.getElementById("b-input")'); }
    catch { return false; }
  }, "Pet bubble page ready", 20000);
  return { icon, bubble };
}
async function domCenter(win, selector) {
  return win.webContents.executeJavaScript(`(() => {
    const node = document.querySelector(${JSON.stringify(selector)});
    if (!node) throw new Error("missing " + ${JSON.stringify(selector)});
    const rect = node.getBoundingClientRect();
    return { x: Math.round(rect.left + rect.width / 2), y: Math.round(rect.top + rect.height / 2), width: rect.width, height: rect.height };
  })()`);
}
function sendMouseClick(win, x, y) {
  const contents = win.webContents;
  contents.sendInputEvent({ type: "mouseMove", x, y });
  contents.sendInputEvent({ type: "mouseDown", x, y, button: "left", clickCount: 1 });
  contents.sendInputEvent({ type: "mouseUp", x, y, button: "left", clickCount: 1 });
}
async function sendDoubleClick(win, selector) {
  const { x, y } = await domCenter(win, selector);
  sendMouseClick(win, x, y);
  await sleep(90);
  sendMouseClick(win, x, y);
}
async function capture(win, name) {
  try {
    await win.webContents.executeJavaScript("new Promise((r) => requestAnimationFrame(() => requestAnimationFrame(r)))").catch(() => {});
    await sleep(160);
    const image = await Promise.race([win.webContents.capturePage(), sleep(4000).then(() => null)]);
    if (!image || image.isEmpty?.()) {
      report.screenshotsSkipped.push({ name, reason: "empty capture" });
      return null;
    }
    const file = path.join(shotsDir, name);
    writeFileSync(file, image.toPNG());
    report.screenshots.push(path.relative(reportDir, file));
    return file;
  } catch (error) {
    report.screenshotsSkipped.push({ name, reason: error?.message ?? String(error) });
    return null;
  }
}

// ---------- main ----------

let finished = false;
async function finish(code, failure = null) {
  if (finished) return;
  finished = true;
  report.finishedAt = new Date().toISOString();
  report.ok = code === 0;
  if (failure) report.failure = { step: currentStep, message: failure?.message ?? String(failure), stack: failure?.stack ?? null };
  try { host?.dispose?.(); } catch { /* ignore */ }
  try { await integration?.dispose?.(); } catch { /* ignore */ }
  try {
    for (const win of BrowserWindow.getAllWindows()) {
      if (!win.isDestroyed()) { try { win.destroy(); } catch { /* ignore */ } }
    }
  } catch { /* ignore */ }
  writeReport();
  console.log(`REPORT ${reportFile}`);
  if (code === 0) console.log("PASS pet electron: real Electron Pet windows, IPC, prompt, drag persistence and restore verified");
  await sleep(80);
  app.exit(code);
}

void app.whenReady().then(async () => {
  try {
    const { createPetIntegration } = await import(pathToFileURL(path.resolve(__dirname, "../../src/main/pet-integration.js")).href);
    const { ActivityCenter } = await import(pathToFileURL(path.resolve(__dirname, "../../src/main/conversations/activity-center.js")).href);
    const { DesktopNotifications } = await import(pathToFileURL(path.resolve(__dirname, "../../src/main/conversations/desktop-notifications.js")).href);

    mainWindow = new BrowserWindow({
      width: 1100,
      height: 760,
      show: false,
      title: "Pet Electron Smoke Main",
      webPreferences: { contextIsolation: true, nodeIntegration: false },
    });
    await mainWindow.loadURL("data:text/html,<title>Pet Smoke Main</title><body>main</body>");

    const SESSION_ID = "pet-smoke-session";
    host = createFakeHost(SESSION_ID, projectDir);
    const registry = {
      hosts: new Map([[SESSION_ID, host]]),
      activeHost: host,
      selection: 0,
      allHosts() { return [...this.hosts.values()]; },
      get(id) { return this.hosts.get(id) ?? null; },
      async getOrLoad(id) { return this.hosts.get(id) ?? null; },
      async select(sessionPath) {
        const hit = [...this.hosts.values()].find((item) => item.describeCurrent().path === sessionPath);
        if (!hit) return null;
        this.activeHost = hit;
        this.selection += 1;
        return hit;
      },
    };
    let unifiedGeneration = 3;
    const unifiedController = {
      snapshot() { return { mode: "prep", generation: unifiedGeneration, host: registry.activeHost }; },
      activate(next) {
        if (next && next !== registry.activeHost) {
          registry.activeHost = next;
          unifiedGeneration += 1;
        }
        return this.snapshot();
      },
    };
    projection = createFakeBrowserProjection(SESSION_ID);
    const activityCenter = new ActivityCenter({
      describe: (id) => (id === SESSION_ID ? { mode: "prep", name: "Pet Smoke Session", path: host.describeCurrent().path } : null),
      emit: () => {},
      notify: () => {},
      foreground: () => false,
      log: (...args) => console.error("[activity]", ...args),
    });
    const desktopNotifications = new DesktopNotifications({
      file: path.join(scratch, "config", "notifications.json"),
      supported: () => true,
      foreground: () => false,
      currentSession: () => null,
      create: () => { throw new Error("native notification must not be delivered in this smoke"); },
      lookup: (id) => activityCenter.get(id),
      activate: null,
      text: (kind) => kind,
      emit: () => {},
      log: (...args) => console.error("[notifications]", ...args),
    });
    const restoreMainWindow = () => {
      mainCalls.restoreHook += 1;
      mainCalls.restore += 1;
      mainWindow.restore();
      mainCalls.show += 1;
      mainWindow.show();
      mainCalls.focus += 1;
      mainWindow.focus();
    };
    const getFoundryContentRect = () => {
      const bounds = mainWindow.getContentBounds();
      return { x: bounds.x, y: bounds.y + 36, width: bounds.width, height: Math.max(0, bounds.height - 36) };
    };

    integration = createPetIntegration({
      electron: { BrowserWindow, screen, Menu, dialog },
      ipcMain,
      uiFile,
      petHtmlPath: path.resolve(__dirname, "../../src/renderer/pet.html"),
      preloadPath: path.resolve(__dirname, "../../src/main/preload-pet.cjs"),
      isDev: false,
      rawEmitMain: (event) => {
        rawMainEvents.push(event);
        try { if (mainWindow && !mainWindow.isDestroyed()) mainWindow.webContents.send("arcane:event", event); }
        catch { /* main renderer is only an event sink */ }
      },
      getMainWindow: () => mainWindow,
      restoreMainWindow,
      captureMainWindow: () => ({
        normalBounds: mainWindow.getNormalBounds(),
        maximized: mainWindow.isMaximized(),
        fullScreen: mainWindow.isFullScreen(),
        chatWidthPx: 420,
      }),
      restoreMainWindowScene: (scene) => { sceneRestores.push(scene); },
      getFoundryContentRect,
      getChatWidthPx: () => 420,
      setChatWidthPx: () => {},
      registry,
      unifiedController,
      browserSessions: projection.browserSessions,
      projector: projection.projector,
      activityCenter,
      desktopNotifications,
      resolveLocale: () => "zh-CN",
      errorText: (key) => key,
      getMenuLabels: () => ({ expand: "展开完整对话", dnd: "勿扰", exit: "退出小桌" }),
      applyTheme: () => {},
      applyLocale: () => {},
      setPetLayoutMode: (payload) => layoutModes.push(payload),
      log: (...args) => console.error("[pet-integration]", ...args),
    });
    host.eventSink.route = (event) => integration.routeEvent(event);

    // 1) Entry requires both panelOpen and a usable Foundry context.
    await step("entry requires an open panel and a usable Foundry context", async () => {
      const before = petWindows().length;
      projection.setPanelOpen(false);
      projection.setContextAlive(true);
      const refusePanel = await integration.toggle("smoke");
      if (refusePanel.ok || refusePanel.code !== "NO_ACTIVE_FOUNDRY") {
        throw new Error(`expected NO_ACTIVE_FOUNDRY for closed panel, got ${JSON.stringify(refusePanel)}`);
      }
      projection.setPanelOpen(true);
      projection.setContextAlive(false);
      const refuseView = await integration.toggle("smoke");
      if (refuseView.ok || refuseView.code !== "NO_ACTIVE_FOUNDRY") {
        throw new Error(`expected NO_ACTIVE_FOUNDRY without Foundry view, got ${JSON.stringify(refuseView)}`);
      }
      if (petWindows().length !== before) throw new Error("refused entry must not create Pet windows");
      projection.setPanelOpen(true);
      projection.setContextAlive(true);
      const entered = await integration.toggle("smoke");
      if (!entered.ok || entered.state !== "PET_COLLAPSED") {
        throw new Error(`Pet entry failed: ${JSON.stringify(entered)}`);
      }
      const { icon, bubble } = await waitPetWindows(2);
      const iconBounds = icon.getBounds();
      const bubbleBounds = bubble.getBounds();
      if (iconBounds.width !== 84 || iconBounds.height !== 72) {
        throw new Error(`icon must be fixed 84x72, got ${JSON.stringify(iconBounds)}`);
      }
      if (bubbleBounds.width !== 364 || bubbleBounds.height !== 516) {
        throw new Error(`bubble must be 364x516, got ${JSON.stringify(bubbleBounds)}`);
      }
      if (icon.isAlwaysOnTop() !== true) throw new Error("icon must be always-on-top");
      if (icon.isResizable() !== false) throw new Error("icon must not be resizable");
      if (bubble.isVisible()) throw new Error("bubble starts hidden");
      const bridge = {
        iconBridge: await icon.webContents.executeJavaScript("typeof window.arcanePet"),
        iconFullBridge: await icon.webContents.executeJavaScript("typeof window.arcane"),
        bubbleBridge: await bubble.webContents.executeJavaScript("typeof window.arcanePet"),
        bubbleFullBridge: await bubble.webContents.executeJavaScript("typeof window.arcane"),
      };
      if (bridge.iconBridge !== "object" || bridge.bubbleBridge !== "object") {
        throw new Error(`Pet preload bridge missing: ${JSON.stringify(bridge)}`);
      }
      if (bridge.iconFullBridge !== "undefined" || bridge.bubbleFullBridge !== "undefined") {
        throw new Error(`Pet windows must not receive full chat bridge: ${JSON.stringify(bridge)}`);
      }
      await until(() => icon.isVisible(), "icon window visible", 10000);
      return { iconBounds, bubbleBounds, URLs: [icon.webContents.getURL(), bubble.webContents.getURL()], bridge };
    });

    // 2) Real pointer drag through the renderer gesture and main-process screen sampling.
    let iconWin = petWindowBySurface("icon");
    let bubbleWin = petWindowBySurface("bubble");
    await step("real pointer drag reaches dragEnd and persists position once", async () => {
      const icon = iconWin;
      const bubble = bubbleWin;
      const before = icon.getBounds();
      if (existsSync(uiFile)) throw new Error("ui.json must not exist before drag-end");
      const originalSetPet = integration.uiStore.setPet.bind(integration.uiStore);
      let setPetCalls = 0;
      integration.uiStore.setPet = async (value) => {
        setPetCalls += 1;
        return originalSetPet(value);
      };
      const originalCursorMethod = screen.getCursorScreenPoint;
      let injected = false;
      const fakeCursor = { x: 0, y: 0 };
      try {
        screen.getCursorScreenPoint = () => ({ x: fakeCursor.x, y: fakeCursor.y });
        const probe = screen.getCursorScreenPoint();
        injected = Boolean(probe && probe.x === fakeCursor.x && probe.y === fakeCursor.y);
      } catch {
        injected = false;
      }
      if (!injected) {
        try { screen.getCursorScreenPoint = originalCursorMethod; } catch { /* ignore */ }
      }
      try {
        const center = await domCenter(icon, "#pet-button");
        if (injected) {
          fakeCursor.x = before.x + center.x;
          fakeCursor.y = before.y + center.y;
        }
        const contents = icon.webContents;
        contents.sendInputEvent({ type: "mouseMove", x: center.x, y: center.y });
        contents.sendInputEvent({ type: "mouseDown", x: center.x, y: center.y, button: "left", clickCount: 1 });
        await sleep(45);
        const dx = 36;
        const dy = 24;
        for (const factor of [0.4, 0.8, 1]) {
          if (injected) {
            fakeCursor.x = before.x + center.x + Math.round(dx * factor);
            fakeCursor.y = before.y + center.y + Math.round(dy * factor);
          }
          contents.sendInputEvent({
            type: "mouseMove",
            x: center.x + Math.round(dx * factor),
            y: center.y + Math.round(dy * factor),
            button: "left",
          });
          await sleep(45);
        }
        await sleep(60);
        const beforeUp = { setPetCalls, fileExists: existsSync(uiFile) };
        contents.sendInputEvent({
          type: "mouseUp",
          x: center.x + dx,
          y: center.y + dy,
          button: "left",
          clickCount: 1,
        });
        await until(() => setPetCalls >= 1 && existsSync(uiFile), "drag-end persists ui.json", 12000);
        await sleep(260);
        const after = icon.getBounds();
        const saved = JSON.parse(readFileSync(uiFile, "utf8"));
        if (setPetCalls !== 1) throw new Error(`drag-end must persist once, got ${setPetCalls} writes`);
        if (beforeUp.setPetCalls !== 0 || beforeUp.fileExists) {
          throw new Error(`drag must not persist before drag-end: ${JSON.stringify(beforeUp)}`);
        }
        if (!saved.pet || typeof saved.pet.mode !== "string") {
          throw new Error(`ui.json missing pet anchor: ${JSON.stringify(saved)}`);
        }
        if (bubble.isVisible()) throw new Error("dragging must not open light chat");
        const moved = after.x !== before.x || after.y !== before.y;
        let apiFallback = null;
        if (injected) {
          if (!moved) throw new Error(`injected cursor drag did not move icon window: before=${JSON.stringify(before)} after=${JSON.stringify(after)}`);
        } else {
          // Native OS cursor cannot be moved by sendInputEvent; record that honestly and
          // verify the controller position API separately instead of claiming native movement.
          const movedByApi = await icon.webContents.executeJavaScript("window.arcanePet.moveBy(18, -12)");
          if (!movedByApi?.ok) throw new Error(`moveBy API failed: ${JSON.stringify(movedByApi)}`);
          await sleep(120);
          const afterApi = icon.getBounds();
          if (afterApi.x === after.x && afterApi.y === after.y) {
            throw new Error(`controller moveBy API did not move icon: ${JSON.stringify({ after, afterApi })}`);
          }
          apiFallback = { movedByApi: true, afterApi };
        }
        report.drag = {
          delivery: "webContents.sendInputEvent",
          cursorInjection: injected,
          nativeOsCursorMoved: false,
          windowMoved: moved,
          setPetCalls,
          persistedAnchor: saved.pet,
          before,
          after,
          apiFallback,
        };
        return report.drag;
      } finally {
        try { screen.getCursorScreenPoint = originalCursorMethod; } catch { /* ignore */ }
        integration.uiStore.setPet = originalSetPet;
      }
    });

    // 3) Single click opens light chat; icon bounds stay fixed; real bridge snapshot/prompt uses the same host.
    await step("single click opens light chat; icon bounds stay fixed; real snapshot/prompt uses the same host", async () => {
      const icon = iconWin;
      const bubble = bubbleWin;
      const iconBefore = icon.getBounds();
      // PET-022 suppresses normal clicks for 500ms after drag-end.
      await sleep(600);
      const center = await domCenter(icon, "#pet-button");
      sendMouseClick(icon, center.x, center.y);
      await until(() => bubble.isVisible(), "single click opens bubble window", 12000);
      await sleep(180);
      const iconAfter = icon.getBounds();
      if (iconAfter.x !== iconBefore.x || iconAfter.y !== iconBefore.y
        || iconAfter.width !== 84 || iconAfter.height !== 72) {
        throw new Error(`icon bounds changed when bubble opened: before=${JSON.stringify(iconBefore)} after=${JSON.stringify(iconAfter)}`);
      }
      const bubbleBounds = bubble.getBounds();
      if (bubbleBounds.width !== 364 || bubbleBounds.height !== 516) {
        throw new Error(`bubble bounds changed: ${JSON.stringify(bubbleBounds)}`);
      }
      const snapBefore = await bubble.webContents.executeJavaScript("window.arcanePet.snapshot()");
      if (!snapBefore?.ok || snapBefore.sessionId !== "pet-smoke-session") {
        throw new Error(`bridge snapshot failed: ${JSON.stringify(snapBefore)}`);
      }
      if (snapBefore.expanded !== true && snapBefore.pet?.expanded !== true) {
        throw new Error(`snapshot does not report expanded: ${JSON.stringify(snapBefore)}`);
      }
      const imageBase64 = "iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAQAAAC1HAwCAAAAC0lEQVR42mP8/x8AAusB9Y9Z0z8AAAAASUVORK5CYII=";
      const prompt1 = await bubble.webContents.executeJavaScript(`window.arcanePet.prompt(${JSON.stringify("smoke first prompt")}, ${JSON.stringify([{ data: imageBase64, mimeType: "image/png" }])}, ${JSON.stringify({ commandId: "smoke-cmd-1" })})`);
      if (!prompt1?.ok) throw new Error(`bridge prompt failed: ${JSON.stringify(prompt1)}`);
      if (host.submits.length !== 1) throw new Error(`prompt did not reach the fake host: ${JSON.stringify(host.submits)}`);
      if (host.submits[0].text !== "smoke first prompt") throw new Error(`host received wrong text: ${host.submits[0].text}`);
      if (host.submits[0].images.length !== 1) throw new Error("host did not receive the image attachment");
      const preparedText = String(host.submits[0].prepared ?? "");
      if (!preparedText.includes("附带图片已存为本地文件")) throw new Error(`default host-path inbox preparation missing: ${preparedText}`);
      const inboxMatch = preparedText.match(/\[附带图片已存为本地文件:(.+)\]/);
      const inboxFile = inboxMatch?.[1]?.split(";")[0]?.trim();
      if (!inboxFile || !existsSync(inboxFile)) throw new Error(`prepared inbox image missing: ${inboxFile}`);
      if (host.task?.state !== "running") throw new Error(`host task did not start: ${JSON.stringify(host.task)}`);

      const prompt2 = await bubble.webContents.executeJavaScript(`window.arcanePet.prompt(${JSON.stringify("smoke queued prompt")}, [], ${JSON.stringify({ commandId: "smoke-cmd-2" })})`);
      if (!prompt2?.ok) throw new Error(`queued bridge prompt failed: ${JSON.stringify(prompt2)}`);
      if (host.submits.length !== 2) throw new Error("queued prompt did not reach same host");
      const snapQueued = await bubble.webContents.executeJavaScript("window.arcanePet.snapshot()");
      const queuedTexts = (snapQueued.queued ?? []).map((item) => item.text);
      if (!queuedTexts.some((text) => text.includes("smoke queued prompt"))) {
        throw new Error(`queued prompt missing from snapshot: ${JSON.stringify(snapQueued.queued)}`);
      }
      const taskId = host.task?.id;
      const aborted = await bubble.webContents.executeJavaScript(`window.arcanePet.abort(${JSON.stringify({ taskId })})`);
      if (!aborted?.ok) throw new Error(`bridge abort failed: ${JSON.stringify(aborted)}`);
      if (host.aborts.length !== 1) throw new Error("host abort not called");
      const snapStopped = await bubble.webContents.executeJavaScript("window.arcanePet.snapshot()");
      if (snapStopped.task?.state === "running" || (snapStopped.queued?.length ?? 0) !== 0) {
        throw new Error(`stop did not settle task/queue: ${JSON.stringify({ task: snapStopped.task, queued: snapStopped.queued })}`);
      }
      await capture(icon, "01-pet-icon.png");
      await capture(bubble, "02-pet-bubble.png");
      return {
        iconBefore,
        iconAfter,
        bubbleBounds,
        snapshotSessionId: snapBefore.sessionId,
        prompt1: { commandId: prompt1.commandId, taskId: prompt1.taskId },
        prompt2: { commandId: prompt2.commandId, taskId: prompt2.taskId },
        queued: queuedTexts,
        stoppedTaskState: snapStopped.task?.state ?? null,
        hostTaskState: host.task?.state ?? null,
      };
    });

    // 3b) Real Chromium CSP + Markdown (**ok**) + collapsed tool group + single-row 40px header + dual-skin capture.
    await step("mini desk renders markdown, collapsed tool footnotes, single-row 40px header and dual-skin matte palette under sandbox CSP", async () => {
      const bubble = bubbleWin;
      const cspOrPageErrors = [];
      const onConsole = (_event, level, message) => {
        if (level >= 3 || /Content Security Policy|Refused to/i.test(String(message ?? ""))) {
          cspOrPageErrors.push(String(message));
        }
      };
      bubble.webContents.on("console-message", onConsole);
      try {
        host.seedHistoryForTest([
          { key: "u-md-1", role: "user", ts: Date.now() - 3000, text: "检查鸦巢酒馆状态并回复确认" },
          {
            key: "a-tools-1",
            role: "assistant",
            ts: Date.now() - 2000,
            text: "",
            toolCalls: [
              { id: "tc-1", name: "foundry_scene_get", hasResult: true, isError: false, args: { scene: "鸦巢酒馆" }, resultText: "{\n  \"tokens\": 4,\n  \"lighting\": \"dim\"\n}" },
              { id: "tc-2", name: "foundry_actor_get", hasResult: true, isError: false, args: { actor: "守门人" }, resultText: "HP 24 / AC 16" },
              { id: "tc-3", name: "foundry_world_info", hasResult: true, isError: false, args: {}, resultText: "Curse of Strahd" },
            ],
          },
          {
            key: "a-md-1",
            role: "assistant",
            ts: Date.now() - 1000,
            text: "**ok**，鸦巢酒馆已就绪：\n\n- 守门人状态：`HP 24 / AC 16`\n- 场景手册：[规则摘要](https://example.com/rules)\n\n```json\n{\n  \"scene\": \"鸦巢酒馆\",\n  \"ready\": true\n}\n```",
          },
        ]);
        await until(async () => {
          return bubble.webContents.executeJavaScript(`(() => {
            const strong = document.querySelector(".b-body .msg strong");
            const group = document.querySelector("details.tool-group");
            return Boolean(strong && strong.textContent === "ok" && group);
          })()`);
        }, "markdown bold ok and grouped tool footnote rendered", 10000);

        const metrics = await bubble.webContents.executeJavaScript(`(() => {
          const head = document.querySelector(".b-head");
          const buttons = Array.from(document.querySelectorAll(".b-head .b-ibtn")).map((b) => Math.round(b.getBoundingClientRect().top));
          const strong = document.querySelector(".b-body .msg strong");
          const group = document.querySelector("details.tool-group");
          const link = document.querySelector(".b-body .msg a");
          return {
            hasArcaneMd: typeof window.arcaneMd?.render === "function",
            headHeight: Math.round(head.getBoundingClientRect().height),
            buttonTops: buttons,
            singleRowHeader: new Set(buttons).size === 1,
            strongText: strong?.textContent ?? null,
            strongWeight: strong ? Number.parseInt(getComputedStyle(strong).fontWeight, 10) : 0,
            groupDefaultOpen: Boolean(group?.open),
            toolNotesCount: document.querySelectorAll(".tool-note").length,
            hasLegacyMenu: Boolean(document.getElementById("pet-menu") || document.getElementById("b-menu") || document.getElementById("b-state")),
            linkHref: link?.getAttribute("href") ?? null,
          };
        })()`);
        if (!metrics.hasArcaneMd) throw new Error("window.arcaneMd missing under sandbox CSP");
        if (metrics.headHeight !== 40 || !metrics.singleRowHeader) {
          throw new Error(`header must be 40px single-row, got ${JSON.stringify(metrics)}`);
        }
        if (metrics.strongText !== "ok" || !(metrics.strongWeight >= 600)) {
          throw new Error(`markdown **ok** did not render bold: ${JSON.stringify(metrics)}`);
        }
        if (metrics.groupDefaultOpen !== false || metrics.toolNotesCount !== 3) {
          throw new Error(`tool group must default collapsed with 3 notes: ${JSON.stringify(metrics)}`);
        }
        if (metrics.hasLegacyMenu) throw new Error("legacy duplicate menu/state DOM still present");
        if (cspOrPageErrors.length > 0) throw new Error(`CSP/console errors: ${cspOrPageErrors.join("; ")}`);

        await bubble.webContents.executeJavaScript('document.documentElement.dataset.theme = "dark"; true');
        await capture(bubble, "03-pet-bubble-dark-markdown.png");

        // Expand tool group & first tool detail for visual & DOM verification
        await bubble.webContents.executeJavaScript(`(() => {
          const summary = document.querySelector("details.tool-group > summary");
          if (summary) summary.click();
          const firstHead = document.querySelector(".tool-note-head");
          if (firstHead) firstHead.click();
          return true;
        })()`);
        await until(async () => bubble.webContents.executeJavaScript('Boolean(document.querySelector("details.tool-group")?.open && document.querySelector(".tool-note-body pre"))'), "tool group and L2 detail expanded", 5000);
        await capture(bubble, "04-pet-bubble-dark-tools-open.png");

        // Switch to light skin ("月之亮面") and collapse tool group to capture clean light palette
        await bubble.webContents.executeJavaScript(`(() => {
          const firstHead = document.querySelector(".tool-note-head");
          if (firstHead) firstHead.click();
          const summary = document.querySelector("details.tool-group > summary");
          if (summary) summary.click();
          document.documentElement.dataset.theme = "light";
          return true;
        })()`);
        await until(async () => bubble.webContents.executeJavaScript('document.documentElement.dataset.theme === "light" && !document.querySelector("details.tool-group")?.open'), "light theme applied", 5000);
        await capture(bubble, "05-pet-bubble-light-markdown.png");
        return metrics;
      } finally {
        bubble.webContents.removeListener("console-message", onConsole);
      }
    });

    // 4) Double-click restores full chat and restores/shows/focuses a hidden main window.
    await step("double-click restores full chat from hidden main window (restore/show/focus)", async () => {
      const icon = iconWin;
      await icon.webContents.executeJavaScript("window.arcanePet.setExpanded(false)").catch(() => {});
      await until(() => !bubbleWin.isVisible(), "bubble collapsed before double-click", 8000).catch(() => {});
      mainWindow.hide();
      await until(() => !mainWindow.isVisible(), "main window hidden", 5000);
      const before = { ...mainCalls };
      await sendDoubleClick(icon, "#pet-button");
      await until(() => petWindows().length === 0, "double-click destroys Pet windows", 15000);
      await until(() => mainWindow.isVisible(), "main window restored visible", 8000);
      if (integration.controller.state !== "NORMAL") {
        throw new Error(`double-click did not return to NORMAL: ${integration.controller.state}`);
      }
      if (!(mainCalls.restoreHook > before.restoreHook && mainCalls.show > before.show && mainCalls.focus > before.focus)) {
        throw new Error(`restore/show/focus not invoked: before=${JSON.stringify(before)} after=${JSON.stringify(mainCalls)}`);
      }
      if (sceneRestores.length < 1) throw new Error("restoreMainWindowScene was not called");
      return { mainCalls: { ...mainCalls }, sceneRestores: sceneRestores.length, state: integration.controller.state };
    });

    // 5) openFullChat restores full chat again from a hidden main window.
    await step("openFullChat restores full chat from hidden main window", async () => {
      projection.setPanelOpen(true);
      projection.setContextAlive(true);
      const entered = await integration.toggle("smoke");
      if (!entered.ok) throw new Error(`Pet re-entry failed: ${JSON.stringify(entered)}`);
      const { icon } = await waitPetWindows(2);
      mainWindow.hide();
      await until(() => !mainWindow.isVisible(), "main window hidden before openFullChat", 5000);
      const before = { ...mainCalls };
      // The bridge destroys the calling Pet window as part of restore, so fire it
      // without awaiting an IPC reply that can no longer be delivered.
      const triggered = await icon.webContents.executeJavaScript(`(() => { void window.arcanePet.openFullChat(${JSON.stringify({ reason: "smoke-open-full-chat", sessionId: "pet-smoke-session" })}); return true; })()`);
      if (!triggered) throw new Error("openFullChat bridge call was not triggered");
      await until(() => petWindows().length === 0, "openFullChat destroys Pet windows", 15000);
      await until(() => mainWindow.isVisible(), "main window visible after openFullChat", 8000);
      if (integration.controller.state !== "NORMAL") throw new Error(`openFullChat left state ${integration.controller.state}`);
      if (!(mainCalls.restoreHook > before.restoreHook && mainCalls.show > before.show && mainCalls.focus > before.focus)) {
        throw new Error(`openFullChat did not restore/show/focus: before=${JSON.stringify(before)} after=${JSON.stringify(mainCalls)}`);
      }
      return { mainCalls: { ...mainCalls }, state: integration.controller.state };
    });

    await finish(0);
  } catch (error) {
    await finish(1, error);
  }
}).catch((error) => finish(1, error));
