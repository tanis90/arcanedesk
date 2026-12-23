// Real production main/preload/renderer for the unified agent experience:
// no prep/combat switch, per-session browser spaces, notifications, and Pet.
// Only the model endpoint, dialog decisions and fixture pages are controlled.
const { app, BrowserWindow, Notification, dialog } = require("electron");
const { mkdtempSync, mkdirSync, writeFileSync, readFileSync, existsSync } = require("node:fs");
const { tmpdir } = require("node:os");
const { pathToFileURL } = require("node:url");
const http = require("node:http");
const path = require("node:path");
const assert = require("node:assert/strict");

const argValue = (name) => {
  const prefix = `--${name}=`;
  const hit = process.argv.find((arg) => arg.startsWith(prefix));
  return hit ? hit.slice(prefix.length) : undefined;
};
const scratch = argValue("smoke-root") ?? mkdtempSync(path.join(tmpdir(), "arcane-agent-experience-userdata-"));
const reportDir = argValue("report-dir") ?? mkdtempSync(path.join(tmpdir(), "arcane-agent-experience-report-"));
const shotsDir = path.join(reportDir, "screenshots");
mkdirSync(scratch, { recursive: true });
mkdirSync(reportDir, { recursive: true });
mkdirSync(shotsDir, { recursive: true });

app.setPath("userData", scratch);
app.disableHardwareAcceleration();
for (const key of Object.keys(process.env)) {
  if (/API_KEY|TOKEN|SECRET|PASSWORD/.test(key)) delete process.env[key];
}
function findNodeOnPath() {
  const names = process.platform === "win32" ? ["node.exe", "node.cmd", "node"] : ["node"];
  for (const dir of String(process.env.PATH ?? "").split(path.delimiter)) {
    if (!dir) continue;
    for (const name of names) {
      const candidate = path.join(dir, name);
      if (existsSync(candidate)) return candidate;
    }
  }
  return null;
}
const bundledNodeManifest = path.resolve(__dirname, "../../generated/bundled-node/manifest.json");
if (!process.env.ARCANE_FVTT_NODE && !existsSync(bundledNodeManifest)) {
  const systemNode = findNodeOnPath();
  if (systemNode) process.env.ARCANE_FVTT_NODE = systemNode;
}
Object.assign(process.env, {
  PI_CODING_AGENT_DIR: path.join(scratch, "agent"),
  LOCALAPPDATA: path.join(scratch, "local"),
  APPDATA: path.join(scratch, "roaming"),
  USERPROFILE: scratch,
  ARCANE_SPARK_API_KEY: "smoke-only",
  ARCANE_SPARK_FORCE_DEFAULT: "1",
  ARCANE_SPARK_ENABLED: "1",
  ARCANE_SKILLS_UPDATE_BASE_URL: "http://127.0.0.1:1",
  ARCANE_TELEMETRY_DISABLED: "1",
});

const report = {
  startedAt: new Date().toISOString(),
  scope: "production main/preload/renderer + real Electron BrowserWindow/WebContentsView + local SSE model stub and isolated fixture pages",
  scratch,
  reportDir,
  checks: [],
  screenshots: [],
  osNotification: { attempted: false, autoClicked: false },
  limitations: [
    "Model endpoint is a local deterministic SSE stub; no real Foundry world write is executed.",
    "Foundry pages are local fixture HTTP pages served during this run, not the isolated test001 world.",
  ],
};
const reportFile = path.join(reportDir, "agent-experience-report.json");
function writeReport() {
  try { writeFileSync(reportFile, `${JSON.stringify(report, null, 2)}\n`); } catch { /* best effort */ }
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

// Observe real OS notifications without faking their presentation or clicks.
const nativeNotifications = [];
const nativeEvents = { shown: 0, failed: 0, clicked: 0 };
const originalNotificationShow = Notification.prototype.show;
Notification.prototype.show = function showObserved() {
  nativeNotifications.push(this);
  this.once("show", () => { nativeEvents.shown += 1; console.log("OS_NOTIFICATION shown"); });
  this.once("failed", (_event, error) => { nativeEvents.failed += 1; console.log(`OS_NOTIFICATION failed: ${error}`); });
  this.once("click", () => { nativeEvents.clicked += 1; console.log("OS_NOTIFICATION clicked"); });
  try { return originalNotificationShow.call(this); } catch (error) { nativeEvents.failed += 1; throw error; }
};

dialog.showOpenDialog = async () => ({ canceled: true, filePaths: [] });
dialog.showMessageBox = async () => ({ response: 0 });

let mainWin = null;
const createdWindows = [];
app.on("browser-window-created", (_event, win) => {
  createdWindows.push(win);
  if (!mainWin) {
    mainWin = win;
    win.webContents.on("console-message", (_consoleEvent, level, message) => {
      if (level >= 2) console.log(`[renderer:${level}] ${message}`);
    });
    win.webContents.on("did-fail-load", (_loadEvent, code, description, url) => {
      console.log(`[renderer] did-fail-load ${code} ${description} ${url}`);
    });
  }
  win.webContents.setBackgroundThrottling(false);
});

const sleep = (ms) => new Promise((resolve) => setTimeout(resolve, ms));
async function until(check, label, timeout = 45000) {
  const deadline = Date.now() + timeout;
  let lastError = null;
  while (Date.now() < deadline) {
    try {
      if (await check()) return;
    } catch (error) { lastError = error; }
    await sleep(40);
  }
  throw new Error(`Timed out: ${label}${lastError ? ` (last error: ${lastError.message})` : ""}`);
}
const evaluate = async (code) => {
  let timer;
  try {
    return await Promise.race([
      mainWin.webContents.executeJavaScript(code),
      new Promise((_, reject) => {
        timer = setTimeout(() => reject(new Error("Renderer evaluation timed out after 60s")), 60000);
      }),
    ]);
  } catch (error) { throw new Error(`${code}\n${error.message}`); }
  finally { clearTimeout(timer); }
};
const ui = (code, timeout) => until(async () => {
  try { return await evaluate(code); } catch { return false; }
}, code, timeout);

// ---------- controlled model SSE + local fixture pages ----------
const streams = new Map();
const requests = [];
const sse = http.createServer(async (req, res) => {
  if (req.method === "GET") {
    res.setHeader("content-type", "application/json");
    res.end(JSON.stringify({ data: [{ id: "arcane-spark" }] }));
    return;
  }
  let body = "";
  for await (const chunk of req) body += chunk;
  let data;
  try { data = JSON.parse(body); } catch { res.writeHead(400); res.end("bad json"); return; }
  const users = (data.messages ?? []).filter((row) => row?.role === "user");
  const last = users[users.length - 1];
  const text = typeof last?.content === "string" ? last.content : JSON.stringify(last?.content ?? "");
  const tag = text.match(/agent-exp-([A-Za-z0-9_-]+)/)?.[1];
  if (!tag) { res.writeHead(400); res.end("Unknown fixture input"); return; }
  requests.push(tag);
  res.writeHead(200, { "content-type": "text/event-stream", "cache-control": "no-cache", "connection": "keep-alive" });
  const write = (delta, finishReason = null) => res.write(`data: ${JSON.stringify({
    id: `smoke-${tag}`, object: "chat.completion.chunk", created: 1, model: data.model ?? "arcane-spark",
    choices: [{ index: 0, delta, finish_reason: finishReason }],
  })}\n\n`);
  const entry = {
    tag, finished: false, closed: false,
    finish() {
      if (entry.finished || entry.closed) return;
      entry.finished = true;
      write({ content: ` AGENT_EXPERIENCE_FINAL_${tag}` });
      write({}, "stop");
      res.end("data: [DONE]\n\n");
    },
  };
  res.on("close", () => { entry.closed = true; });
  streams.set(tag, entry);
  write({ role: "assistant", content: `PARTIAL_${tag}` });
});

let targetA = null;
let targetB = null;
const pages = http.createServer((req, res) => {
  const pathname = new URL(req.url, "http://127.0.0.1").pathname;
  const slot = pathname.endsWith("/a") ? "A" : pathname.endsWith("/b") ? "B" : "X";
  res.setHeader("content-type", "text/html; charset=utf-8");
  res.end(`<!doctype html><html><head><title>Foundry Virtual Tabletop</title></head><body>
<h1>Isolated Foundry fixture ${slot}</h1>
<script>
window.game = { ready: true, user: { isGM: true }, world: { id: "test001", title: "Isolated test001" } };
window.__fixtureSlot = ${JSON.stringify(slot)};
</script></body></html>`);
});

// ---------- helpers ----------
const views = () => mainWin.contentView.children.filter((view) => view?.webContents && !view.webContents.isDestroyed());
const dumpViews = () => views().map((view) => ({
  id: view.webContents.id, url: view.webContents.getURL(), visible: view.getVisible?.(), bounds: view.getBounds?.(),
}));
const petWindows = () => BrowserWindow.getAllWindows().filter((win) => {
  if (win === mainWin || win.isDestroyed()) return false;
  const url = win.webContents.getURL();
  return url.includes("pet.html");
});
const petWin = (surface) => petWindows().find((win) => win.webContents.getURL().includes(`surface=${surface}`)) ?? null;
async function capture(win, name) {
  await sleep(160);
  const image = await Promise.race([
    win.webContents.capturePage(),
    sleep(5000).then(() => null),
  ]);
  if (!image || image.isEmpty?.()) return null;
  const file = path.join(shotsDir, name);
  writeFileSync(file, image.toPNG());
  report.screenshots.push(path.relative(reportDir, file));
  return file;
}
async function domCenter(win, selector) {
  return win.webContents.executeJavaScript(`(() => {
    const node = document.querySelector(${JSON.stringify(selector)});
    if (!node) throw new Error("missing " + ${JSON.stringify(selector)});
    const rect = node.getBoundingClientRect();
    return { x: Math.round(rect.left + rect.width / 2), y: Math.round(rect.top + rect.height / 2), width: rect.width, height: rect.height };
  })()`);
}
async function sendClick(win, selector) {
  const { x, y } = await domCenter(win, selector);
  const contents = win.webContents;
  contents.sendInputEvent({ type: "mouseMove", x, y });
  contents.sendInputEvent({ type: "mouseDown", x, y, button: "left", clickCount: 1 });
  contents.sendInputEvent({ type: "mouseUp", x, y, button: "left", clickCount: 1 });
}
async function sendDoubleClick(win, selector) {
  const { x, y } = await domCenter(win, selector);
  const contents = win.webContents;
  contents.sendInputEvent({ type: "mouseMove", x, y });
  for (let index = 0; index < 2; index += 1) {
    contents.sendInputEvent({ type: "mouseDown", x, y, button: "left", clickCount: 1 });
    contents.sendInputEvent({ type: "mouseUp", x, y, button: "left", clickCount: 1 });
    if (index === 0) await sleep(50);
  }
}
async function sendDrag(win, selector, dx, dy) {
  const { x, y } = await domCenter(win, selector);
  const contents = win.webContents;
  contents.sendInputEvent({ type: "mouseMove", x, y });
  contents.sendInputEvent({ type: "mouseDown", x, y, button: "left", clickCount: 1 });
  await sleep(30);
  for (const factor of [0.5, 1]) {
    contents.sendInputEvent({ type: "mouseMove", x: Math.round(x + dx * factor), y: Math.round(y + dy * factor), button: "left" });
    await sleep(28);
  }
  contents.sendInputEvent({ type: "mouseUp", x: Math.round(x + dx), y: Math.round(y + dy), button: "left", clickCount: 1 });
}
const openHost = (host) => {
  const current = host.describeCurrent();
  return evaluate(`(async () => {
    const result = await window.arcane.openSession(${JSON.stringify(current.path)}, {
      ...modeContext(),
      sessionId: ${JSON.stringify(current.id)},
      taskId: undefined,
    });
    if (!result.ok) throw new Error(result.error ?? "openSession failed");
    await installSnapshot(result);
    return result.session.id;
  })()`);
};
async function createChat(label) {
  const previous = await evaluate("selectedSessionId");
  await evaluate('document.getElementById("session-new").click()');
  await until(async () => {
    const id = await evaluate("selectedSessionId");
    if (!id || id === previous) return false;
    return evaluate(`workspaceReady.has(${JSON.stringify(id)}) && !restoringView`);
  }, `${label} created through real IPC`, 120000);
  return globalThis.__arcaneHosts.prep.activeHost;
}
async function ensureMainFocused() {
  mainWin.show();
  mainWin.focus();
  try { app.focus?.({ steal: true }); } catch { /* platform-specific */ }
  await until(() => mainWin.isFocused(), "main window focused", 15000);
}
async function waitMainVisible() {
  mainWin.show();
  await until(() => mainWin.isVisible(), "main window visible again", 15000);
}
async function sendChatPrompt(text) {
  await evaluate(`(() => {
    if (!window.__arcaneSmokePromptWrapped) {
      const original = window.arcane.prompt;
      window.arcane.prompt = async (...args) => {
        try {
          const result = await original(...args);
          window.__arcaneSmokeLastPromptResult = result;
          return result;
        } catch (error) {
          window.__arcaneSmokeLastPromptResult = { ok: false, rejected: true, error: error?.message ?? String(error) };
          throw error;
        }
      };
      window.__arcaneSmokePromptWrapped = true;
    }
    window.__arcaneSmokeLastPromptResult = null;
    input.value = ${JSON.stringify(text)};
    submit();
    void 0;
  })()`);
}
async function waitPetLoaded(icon, bubble) {
  await until(async () => {
    try {
      return await icon.webContents.executeJavaScript('document.readyState === "complete" && !!document.getElementById("pet-button")');
    } catch { return false; }
  }, "pet icon page loaded", 30000);
  await until(async () => {
    try {
      return await bubble.webContents.executeJavaScript('document.readyState === "complete" && !!document.getElementById("b-input")');
    } catch { return false; }
  }, "pet bubble page loaded", 30000);
}

// ---------- main ----------
let finished = false;
async function finish(code, failure = null) {
  if (finished) return;
  finished = true;
  try { report.finishedAt = new Date().toISOString(); report.ok = code === 0; } catch { /* ignore */ }
  if (failure) report.failure = { step: currentStep, message: failure.message, stack: failure.stack };
  report.osNotification = {
    ...report.osNotification,
    supported: (() => { try { return Notification.isSupported(); } catch { return false; } })(),
    requested: nativeNotifications.length,
    shown: nativeEvents.shown,
    failed: nativeEvents.failed,
    clicked: nativeEvents.clicked,
    autoClicked: false,
    note: nativeEvents.clicked > 0
      ? "An actual OS notification click occurred."
      : "OS native notifications are observed for real, but their desktop toast click cannot be automated here and was not simulated; in-app toast click is covered separately.",
  };
  try { writeReport(); } catch (error) { console.error("report write failed", error); }
  for (const native of nativeNotifications) { try { native.close(); } catch { /* already closed */ } }
  for (const win of BrowserWindow.getAllWindows()) {
    if (win !== mainWin && !win.isDestroyed()) { try { win.destroy(); } catch { /* ignore */ } }
  }
  try { sse.close(); } catch { /* ignore */ }
  try { pages.close(); } catch { /* ignore */ }
  console.log(`REPORT ${reportFile}`);
  if (code === 0) console.log("PASS agent experience: shell, isolated browser spaces, notifications and Pet light chat verified");
  await sleep(80);
  app.exit(code);
}

void (async () => {
  try {
    await new Promise((resolve) => sse.listen(0, "127.0.0.1", resolve));
    await new Promise((resolve) => pages.listen(0, "127.0.0.1", resolve));
    process.env.ARCANE_SPARK_BASE_URL = `http://127.0.0.1:${sse.address().port}/v1`;
    const pagePort = pages.address().port;
    targetA = `http://127.0.0.1:${pagePort}/game/a`;
    targetB = `http://127.0.0.1:${pagePort}/game/b`;

    report.startup = { importStartedAt: new Date().toISOString() };
    writeReport();
    await import(pathToFileURL(path.resolve(__dirname, "../../src/main/main.js")).href);
    report.startup.importCompletedAt = new Date().toISOString();
    writeReport();
    await until(() => mainWin && !mainWin.isDestroyed() && mainWin.webContents.getURL().includes("index.html"), "main window loads index.html", 120000);
    report.startup.mainWindowUrl = mainWin.webContents.getURL();
    writeReport();
    await ui('typeof selectedSessionId !== "undefined" && !!selectedSessionId && workspaceReady.has(selectedSessionId)', 240000);
    report.startup.workspaceReadyAt = new Date().toISOString();
    writeReport();
    mainWin.show();
    try { app.focus?.({ steal: true }); } catch { /* best effort */ }
    mainWin.focus();

    // 1) Unified shell: full-width header, no mode switch, real Foundry/reader + Pet entries, no fabricated URL.
    await step("unified shell: no prep/combat switch, full-width header, real surface and pet controls, no fabricated URL", async () => {
      const shell = await evaluate(`(() => {
        const header = document.querySelector(".chat-header");
        const rect = header.getBoundingClientRect();
        const surfaceButtons = [...document.querySelectorAll("#surface-pill button")].map((node) => node.textContent.trim());
        const headerText = header.innerText;
        const visibleText = document.body.innerText;
        return {
          innerWidth: window.innerWidth,
          headerWidth: rect.width,
          headerTop: rect.top,
          headerHeight: rect.height,
          headerText,
          visibleText,
          surfaceButtons,
          surfaceCtlHidden: document.getElementById("surface-ctl")?.hidden,
          petLabel: document.getElementById("pet-toggle")?.textContent.trim(),
          petExists: Boolean(document.getElementById("pet-toggle")),
          panelToggleExists: Boolean(document.getElementById("toggle-panel")),
          settingsExists: Boolean(document.getElementById("settings-toggle")),
          sessionsToggleExists: Boolean(document.getElementById("sessions-toggle")),
          modeSwitchCount: document.querySelectorAll("#mode-switch, .mode-switch, [data-mode-switch]").length,
          modeButtons: [...header.querySelectorAll("button")].filter((node) => /备团|跑团|combat|prep/i.test(node.textContent)).map((node) => node.textContent.trim()),
        };
      })()`);
      const expectedFoundry = await evaluate('t("header.surface.foundry")');
      const expectedReader = await evaluate('t("header.surface.reader")');
      const expectedPet = await evaluate('t("header.pet.label")');
      assert.ok(Math.abs(shell.headerWidth - shell.innerWidth) <= 1, `header must span full width: ${shell.headerWidth}/${shell.innerWidth}`);
      assert.ok(shell.headerTop === 0 && shell.headerHeight >= 30, `header geometry ${JSON.stringify({ top: shell.headerTop, height: shell.headerHeight })}`);
      assert.equal(shell.modeSwitchCount, 0, "index.html must not contain a mode switch");
      assert.equal(shell.modeButtons.length, 0, `header mode buttons: ${JSON.stringify(shell.modeButtons)}`);
      assert.ok(!/备团|跑团|combat/i.test(shell.headerText), `header still shows mode vocabulary: ${shell.headerText}`);
      assert.equal(shell.surfaceCtlHidden, true, "surface pill starts hidden while the panel is closed");
      assert.deepEqual(shell.surfaceButtons, [expectedFoundry, expectedReader], "Foundry + reader controls exist in the header");
      assert.equal(shell.petExists, true, "pet entry exists");
      assert.equal(shell.petLabel, expectedPet, "pet entry carries its real label");
      assert.equal(shell.panelToggleExists, true);
      assert.equal(shell.settingsExists, true);
      assert.equal(shell.sessionsToggleExists, true);
      assert.ok(!/https?:\/\/|127\.0\.0\.1|localhost|view#|:30000/i.test(shell.headerText), `header displays a fabricated URL: ${shell.headerText}`);
      assert.ok(!/127\.0\.0\.1|localhost|view#|:30000/i.test(shell.visibleText), `visible UI displays a fabricated URL: ${shell.visibleText}`);
      await capture(mainWin, "01-unified-shell.png");
      return { headerWidth: shell.headerWidth, surfaceButtons: shell.surfaceButtons };
    });

    // 2) Two chats + per-session browser spaces.
    let hostA;
    let hostB;
    let idA;
    let idB;
    let pathA;
    let pathB;
    let viewA;
    let viewB;
    await step("create chat A and chat B through real IPC", async () => {
      hostA = await createChat("chat A");
      idA = hostA.describeCurrent().id;
      pathA = hostA.describeCurrent().path;
      hostB = await createChat("chat B");
      idB = hostB.describeCurrent().id;
      pathB = hostB.describeCurrent().path;
      assert.ok(idA && idB && idA !== idB, "two distinct chats exist");
      assert.notEqual(hostA, hostB, "each chat owns its own AgentHost");
      assert.equal(await evaluate("selectedSessionId"), idB, "newest chat is selected");
      return { idA, idB };
    });

    await step("A panel via real IPC + A host web use creates A's view", async () => {
      await openHost(hostA);
      await ui(`selectedSessionId === ${JSON.stringify(idA)} && !restoringView && workspaceReady.has(${JSON.stringify(idA)})`);
      assert.equal(await evaluate("panelOpen"), false, "A panel starts closed");
      await evaluate('document.getElementById("toggle-panel").click()');
      await ui("panelOpen === true");
      await until(() => Boolean(hostA.getFoundryView()), "A view created by panel:open IPC");
      const opened = await hostA.openFoundry(targetA);
      assert.equal(opened.ok, true, `A openFoundry failed: ${opened.error ?? opened.summary}`);
      viewA = hostA.getFoundryView();
      assert.ok(viewA, "A owns a WebContentsView");
      await until(() => viewA.webContents.getURL() === targetA, "A view navigates to targetA");
      await viewA.webContents.executeJavaScript('window.__arcaneFixtureIdentity = "A"; true');
      assert.equal(viewA.getVisible(), true, `A view is visible for the active A chat (mainVisible=${mainWin.isVisible()}, panelOpen=${await evaluate("panelOpen")}, views=${JSON.stringify(dumpViews())})`);
      assert.ok(views().includes(viewA), "A view is attached to the main window");
      assert.equal(await evaluate('document.getElementById("surface-ctl").hidden'), false, "surface pill shows when the panel is open");
      assert.equal(await viewA.webContents.executeJavaScript("window.__fixtureSlot"), "A");
      return { wcId: viewA.webContents.id };
    });

    await step("switching to B hides A without destroying or navigating it", async () => {
      await openHost(hostB);
      await ui(`selectedSessionId === ${JSON.stringify(idB)} && !restoringView && workspaceReady.has(${JSON.stringify(idB)})`);
      await ui("panelOpen === false");
      await until(() => viewA.getVisible() === false, "A view hidden when B is active");
      assert.equal(hostA.getFoundryView(), viewA, "A keeps the same view object");
      assert.equal(viewA.webContents.isDestroyed(), false);
      assert.equal(viewA.webContents.getURL(), targetA);
      assert.equal(await viewA.webContents.executeJavaScript('window.__arcaneFixtureIdentity'), "A");
      assert.equal(hostB.getFoundryView(), null, "B has not lazily created a view yet");
      assert.equal(await evaluate('document.getElementById("surface-ctl").hidden'), true, "surface pill hides for a closed B panel");
      return null;
    });

    await step("background B web use creates B's independent view/runtime without opening or navigating A", async () => {
      await openHost(hostA);
      await ui(`selectedSessionId === ${JSON.stringify(idA)} && !restoringView`);
      await until(() => viewA.getVisible() === true, "A view visible again");
      await evaluate(`window.__fixturePanelEvents = [];
        window.arcane.onEvent((event) => {
          if (["panel_status", "panel_layout", "panel_profile"].includes(event.type)) {
            window.__fixturePanelEvents.push({ type: event.type, sessionId: event.sessionId, open: event.open, surface: event.surface });
          }
        }); void 0`);
      const childCountBefore = views().length;
      const viewAIdBefore = viewA.webContents.id;
      const opened = await hostB.openFoundry(targetB);
      assert.equal(opened.ok, true, `background B openFoundry failed: ${opened.error ?? opened.summary}`);
      viewB = hostB.getFoundryView();
      assert.ok(viewB, "B owns a WebContentsView");
      assert.notEqual(viewB, viewA, "A and B views are distinct WebContentsView instances");
      assert.notEqual(viewB.webContents.id, viewA.webContents.id, "A and B use distinct WebContents");
      assert.notEqual(hostA.foundryRuntime, hostB.foundryRuntime, "each host exposes its own session runtime binding");
      await until(() => viewB.webContents.getURL() === targetB, "B view navigates to targetB");
      await viewB.webContents.executeJavaScript('window.__arcaneFixtureIdentity = "B"; true');
      assert.equal(await viewB.webContents.executeJavaScript("window.__fixtureSlot"), "B");
      assert.equal(views().length, childCountBefore + 1, "exactly one new view was created for B");
      assert.ok(views().includes(viewB), "B view is attached but hidden");
      assert.equal(viewB.getVisible(), false, "background B view stays hidden");
      assert.equal(hostA.getFoundryView(), viewA, "A view identity is unchanged");
      assert.equal(viewA.webContents.id, viewAIdBefore, "A WebContents identity is unchanged");
      assert.equal(viewA.webContents.getURL(), targetA, "A view is not navigated by B's web use");
      assert.equal(viewA.getVisible(), true, "A view remains visible");
      assert.equal(await viewA.webContents.executeJavaScript('window.__arcaneFixtureIdentity'), "A");
      assert.equal(await evaluate("selectedSessionId"), idA, "active chat remains A");
      assert.equal(await evaluate("panelOpen"), true, "A panel remains open");
      assert.equal(await evaluate("panelLayout.open"), true);
      const panelEvents = await evaluate("window.__fixturePanelEvents");
      assert.ok(panelEvents.every((event) => event.sessionId === idA), `background B web use emitted panel events: ${JSON.stringify(panelEvents)}`);
      return { viewA: viewA.webContents.id, viewB: viewB.webContents.id, panelEvents: panelEvents.length };
    });

    await step("model opens B's closed panel: view identity preserved, A stays hidden", async () => {
      await openHost(hostB);
      await ui(`selectedSessionId === ${JSON.stringify(idB)} && !restoringView`);
      await ui("panelOpen === false");
      await until(() => viewA.getVisible() === false && viewB.getVisible() === false, "both views hidden while B panel is closed");
      const opened = await hostB.buildTools().find(tool => tool.name === "foundry_open").execute("smoke-open-B", { url: targetB });
      assert.equal(opened.details.hidden, false, "model open also projects the active chat's panel");
      await ui("panelOpen === true");
      await until(() => viewB.getVisible() === true, "B view becomes visible");
      assert.equal(hostB.getFoundryView(), viewB, "B reuses the same view created by background web use");
      assert.equal(viewB.webContents.getURL(), targetB, "opening B's panel does not navigate/reload B");
      assert.equal(await viewB.webContents.executeJavaScript('window.__arcaneFixtureIdentity'), "B");
      assert.equal(viewB.getVisible(), true);
      assert.equal(viewA.getVisible(), false, "A view hidden while B is projected");
      assert.equal(await evaluate('document.getElementById("surface-ctl").hidden'), false);
      await capture(mainWin, "02-browser-isolation-chat.png");
      try { writeFileSync(path.join(shotsDir, "02-browser-isolation-view.png"), (await viewB.webContents.capturePage()).toPNG()); report.screenshots.push("screenshots/02-browser-isolation-view.png"); } catch { /* offscreen view capture is optional */ }
      return { wcId: viewB.webContents.id };
    });

    await step("closing the panel hides but does not destroy the session context", async () => {
      await evaluate('document.getElementById("toggle-panel").click()');
      await ui("panelOpen === false");
      await until(() => viewB.getVisible() === false, "B view hidden by panel close");
      assert.equal(viewB.webContents.isDestroyed(), false, "close must not destroy B view");
      assert.ok(views().includes(viewB), "B view remains attached after close");
      assert.equal(hostB.getFoundryView(), viewB);
      assert.equal(await viewB.webContents.executeJavaScript('window.__arcaneFixtureIdentity'), "B", "B page document survives close");
      await evaluate('document.getElementById("toggle-panel").click()');
      await ui("panelOpen === true");
      await until(() => viewB.getVisible() === true, "B view visible after reopen");
      assert.equal(hostB.getFoundryView(), viewB, "reopen reuses the same view");
      assert.equal(await viewB.webContents.executeJavaScript('window.__arcaneFixtureIdentity'), "B");
      return null;
    });

    // 3) Notifications: foreground cross-session toast, reply locate, settings disable, real OS path distinction.
    await step("background A completion while viewing B shows an in-app toast, keeps B draft and locates the reply", async () => {
      const status = await evaluate("window.arcane.getDesktopNotifications()");
      assert.equal(status.enabled, true, "notifications are enabled by default");
      await openHost(hostA);
      await ui(`selectedSessionId === ${JSON.stringify(idA)} && !restoringView && workspaceReady.has(${JSON.stringify(idA)})`);
      await sendChatPrompt("agent-exp-notifyA");
      await until(async () => {
        if (requests.includes("notifyA")) return true;
        const result = await evaluate("window.__arcaneSmokeLastPromptResult ?? null");
        if (result && !result.ok) throw new Error(`Prompt failed: ${JSON.stringify(result)}`);
        return false;
      }, "A model request sent", 300000);
      await ui('busy && messages.textContent.includes("PARTIAL_notifyA")');
      await openHost(hostB);
      await ui(`selectedSessionId === ${JSON.stringify(idB)} && !restoringView`);
      await ensureMainFocused();
      await evaluate('input.value = "B draft preserved"; input.dispatchEvent(new Event("input")); void 0');
      streams.get("notifyA").finish();
      await until(() => hostA.tasks.task?.state === "completed", "A completes in background");
      await ui(`activityView.rows.get(${JSON.stringify(idA)})?.unread === true`, 30000);
      const toast = await evaluate(`(() => {
        const node = document.querySelector('#toast-stack .toast[data-kind="completed"]');
        return node ? { text: node.innerText, count: document.querySelectorAll('#toast-stack .toast').length } : null;
      })()`);
      assert.ok(toast, "cross-session completion toast is visible");
      assert.ok(toast.count >= 1);
      assert.equal(await evaluate("selectedSessionId"), idB, "toast does not steal the selected chat");
      assert.equal(await evaluate("input.value"), "B draft preserved", "toast preserves B's draft");
      const mainActivity = await evaluate("window.arcane.activitySnapshot()");
      const rowA = mainActivity.rows.find((row) => row.sessionId === idA);
      assert.ok(rowA, "main activity center knows A");
      assert.equal(rowA.unread, true, "A retains its unread activity marker");
      assert.equal(rowA.state, "completed");
      assert.ok(rowA.terminalNotice?.target?.replyKey, "completed activity carries a reply anchor");
      await capture(mainWin, "03-cross-session-toast.png");
      await evaluate('document.querySelector("#toast-stack .toast[data-kind=\\"completed\\"] .t-main").click()');
      await ui(`selectedSessionId === ${JSON.stringify(idA)} && workspaceReady.has(${JSON.stringify(idA)}) && messages.textContent.includes("AGENT_EXPERIENCE_FINAL_notifyA")`, 15000);
      let located = false;
      await until(async () => {
        located = await evaluate(`(() => {
          const node = document.querySelector(".msg.located");
          return Boolean(node && node.textContent.includes("AGENT_EXPERIENCE_FINAL_notifyA"));
        })()`);
        return located;
      }, "assistant reply is highlighted as the located target", 3000).catch(() => {});
      assert.equal(located, true, "toast click must locate and highlight the assistant reply");
      const afterOpen = await evaluate("window.arcane.activitySnapshot()");
      assert.equal(afterOpen.rows.find((row) => row.sessionId === idA)?.unread, false, "opening A clears A's unread marker");
      assert.equal(await evaluate('document.querySelectorAll("#toast-stack .toast").length'), 0, "claimed toast is removed");
      await capture(mainWin, "04-reply-located.png");
      return { replyKey: rowA.terminalNotice.target.replyKey };
    });

    await step("notification settings close both toasts and OS notifications while keeping activity markers", async () => {
      await evaluate('document.getElementById("settings-toggle").click()');
      await until(async () => evaluate('document.getElementById("settings-backdrop").classList.contains("open")'), "settings opens");
      await evaluate('document.querySelector(\'.settings-tabs .tab[data-pane="pane-general"]\').click()');
      await until(async () => evaluate('!document.getElementById("pane-general").hidden'), "general settings pane active");
      await ui('notificationsSwitch.getAttribute("aria-checked") === "true"');
      await evaluate("notificationsSwitch.click()");
      await ui('notificationsSwitch.getAttribute("aria-checked") === "false"');
      const status = await evaluate("window.arcane.getDesktopNotifications()");
      assert.equal(status.enabled, false, "desktop notifications report disabled");
      const notificationsFile = path.join(scratch, "config", "notifications.json");
      await until(() => existsSync(notificationsFile), "notifications.json written");
      assert.equal(JSON.parse(readFileSync(notificationsFile, "utf8")).enabled, false, "disabled preference persists");
      assert.equal(await evaluate('document.getElementById("notifications-status").textContent'), await evaluate('t("notifications.disabled")'));
      await evaluate('document.getElementById("settings-close").click()');
      await until(async () => evaluate('!document.getElementById("settings-backdrop").classList.contains("open")'), "settings closes");
      const nativeBefore = nativeNotifications.length;
      await openHost(hostB);
      await ui(`selectedSessionId === ${JSON.stringify(idB)} && !restoringView && workspaceReady.has(${JSON.stringify(idB)})`);
      await sendChatPrompt("agent-exp-notifyB");
      await until(() => requests.includes("notifyB"), "B model request sent");
      await ui('busy && messages.textContent.includes("PARTIAL_notifyB")');
      await openHost(hostA);
      await ui(`selectedSessionId === ${JSON.stringify(idA)} && !restoringView`);
      await ensureMainFocused();
      streams.get("notifyB").finish();
      await until(() => hostB.tasks.task?.state === "completed", "B completes while notifications are disabled");
      await until(async () => {
        const snap = await evaluate("window.arcane.activitySnapshot()");
        return snap.rows.find((row) => row.sessionId === idB)?.unread === true;
      }, "disabled notifications still keep B's activity marker", 30000);
      await sleep(350);
      assert.equal(await evaluate('document.querySelectorAll("#toast-stack .toast").length'), 0, "disabled notifications show no cross-session toast");
      assert.equal(nativeNotifications.length, nativeBefore, "disabled notifications create no OS notification");
      // Re-enable through the same setting for the OS notification check.
      await evaluate('document.getElementById("settings-toggle").click()');
      await until(async () => evaluate('document.getElementById("settings-backdrop").classList.contains("open")'));
      await evaluate("notificationsSwitch.click()");
      await ui('notificationsSwitch.getAttribute("aria-checked") === "true"');
      assert.equal(await evaluate("window.arcane.getDesktopNotifications()").then((value) => value.enabled), true);
      await evaluate('document.getElementById("settings-close").click()');
      return { nativeBefore };
    });

    await step("background completion with the app hidden requests a real OS notification (not auto-clicked)", async () => {
      const supported = Notification.isSupported();
      report.osNotification.attempted = true;
      report.osNotification.supported = supported;
      await openHost(hostB);
      await ui(`selectedSessionId === ${JSON.stringify(idB)} && !restoringView`);
      await sendChatPrompt("agent-exp-nativeB");
      await until(() => requests.includes("nativeB"), "native-path model request sent");
      await ui('busy && messages.textContent.includes("PARTIAL_nativeB")');
      await openHost(hostA);
      await ui(`selectedSessionId === ${JSON.stringify(idA)} && !restoringView`);
      await ensureMainFocused();
      mainWin.hide();
      await until(() => !mainWin.isVisible(), "main window hidden");
      const before = nativeNotifications.length;
      streams.get("nativeB").finish();
      await until(() => hostB.tasks.task?.state === "completed", "B completes while app hidden");
      if (supported) {
        await until(() => nativeNotifications.length > before, "a real OS Notification is requested", 15000);
        await sleep(200);
        assert.ok(nativeNotifications.length > before, "OS notification requested when supported");
      } else {
        await sleep(300);
        assert.equal(nativeNotifications.length, before, "no OS notification when unsupported");
      }
      console.log(`OS_NOTIFICATION_DISTINCTION supported=${supported} requested=${nativeNotifications.length - before} shown=${nativeEvents.shown} failed=${nativeEvents.failed} clicked=${nativeEvents.clicked} autoClicked=false`);
      await waitMainVisible();
      await ensureMainFocused();
      return { supported, requested: nativeNotifications.length - before, shown: nativeEvents.shown, failed: nativeEvents.failed, clicked: nativeEvents.clicked };
    });

    // 4) Delete only destroys the deleted chat's browser context.
    await step("deleting chat B destroys only B's context; A's view survives", async () => {
      await openHost(hostA);
      await ui(`selectedSessionId === ${JSON.stringify(idA)} && !restoringView`);
      await until(() => viewA.getVisible() === true, "A view visible before B deletion");
      const deleted = await evaluate(`window.arcane.deleteSession(${JSON.stringify(pathB)}, { ...modeContext(), sessionId: ${JSON.stringify(idB)}, taskId: undefined })`);
      assert.equal(deleted.ok, true, `deleteSession(B) failed: ${deleted.error ?? JSON.stringify(deleted)}`);
      await until(() => !views().includes(viewB) || viewB.webContents.isDestroyed(), "B view destroyed on session delete", 30000);
      assert.equal(globalThis.__arcaneHosts.prep.get(idB), undefined, "B host removed");
      assert.equal(hostA.getFoundryView(), viewA, "A keeps its view object");
      assert.equal(viewA.webContents.isDestroyed(), false, "A view is not destroyed by B deletion");
      assert.equal(viewA.webContents.getURL(), targetA);
      assert.equal(viewA.getVisible(), true, "A remains projected");
      assert.equal(await viewA.webContents.executeJavaScript('window.__arcaneFixtureIdentity'), "A");
      assert.equal(await evaluate("selectedSessionId"), idA);
      return { remainingViews: dumpViews().length };
    });

    await step("Ctrl+Shift+D from Foundry enters Pet exactly once", async () => {
      await openHost(hostA);
      await ui(`selectedSessionId === ${JSON.stringify(idA)} && !restoringView && panelOpen === true`);
      await ensureMainFocused();
      viewA.webContents.focus();
      await until(() => viewA.webContents.isFocused(), "Foundry webContents focused", 5000);
      const inputs = [];
      const listener = (_event, input) => inputs.push({ type: input.type, key: input.key, code: input.code,
        control: input.control, shift: input.shift, alt: input.alt, meta: input.meta });
      viewA.webContents.on("before-input-event", listener);
      report.hotkeyListenersBefore = viewA.webContents.listenerCount("before-input-event");
      viewA.webContents.sendInputEvent({ type: "keyDown", keyCode: "D", modifiers: ["control", "shift"] });
      viewA.webContents.sendInputEvent({ type: "keyUp", keyCode: "D", modifiers: ["control", "shift"] });
      await sleep(100);
      viewA.webContents.removeListener("before-input-event", listener);
      report.hotkeyInputs = inputs;
      report.hotkeyFocus = { main: mainWin.isFocused(), view: viewA.webContents.isFocused() };
      console.log("HOTKEY_DEBUG", JSON.stringify({ listeners: report.hotkeyListenersBefore, inputs, focus: report.hotkeyFocus }));
      writeReport();
      await until(() => petWindows().length === 2, "one icon and one light-chat window after one hotkey", 20000);
      await sleep(250);
      assert.equal(petWindows().length, 2, "one hotkey does not enter and immediately exit Pet");
      await evaluate('document.getElementById("pet-toggle").click()');
      await until(() => petWindows().length === 0, "explicit toggle exits after hotkey entry", 20000);
      await ui("panelOpen === true");
      assert.equal(hostA.getFoundryView(), viewA);
      assert.equal(viewA.getVisible(), true);
    });

    // 5) Pet mode: two independent BrowserWindows, light chat through the same host, drag, restore.
    let iconWin;
    let bubbleWin;
    await step("enter Pet from an open Foundry panel: icon and light-chat are two independent BrowserWindows", async () => {
      await openHost(hostA);
      await ui(`selectedSessionId === ${JSON.stringify(idA)} && !restoringView && panelOpen === true`, 30000);
      await until(() => viewA.getVisible() === true, "A Foundry view visible before Pet");
      assert.equal(await evaluate('typeof window.arcane.togglePetMode'), "function", "preload exposes togglePetMode");
      await evaluate('document.getElementById("pet-toggle").click()');
      try {
        await until(() => petWindows().length >= 2, "pet windows created", 20000);
      } catch {
        const toast = await evaluate('document.getElementById("toast-stack")?.innerText ?? ""').catch(() => "");
        const windows = BrowserWindow.getAllWindows().map((win) => ({
          title: win.getTitle(), url: win.webContents.getURL(), main: win === mainWin,
        }));
        throw new Error(`Pet entry did not create two BrowserWindows (pet:toggle IPC handler / main Pet integration missing?). toast=${JSON.stringify(toast)} windows=${JSON.stringify(windows)}`);
      }
      iconWin = petWin("icon");
      bubbleWin = petWin("bubble");
      assert.ok(iconWin && bubbleWin, "both pet icon and bubble windows exist");
      assert.notEqual(iconWin, bubbleWin, "icon and light chat are distinct BrowserWindow instances");
      assert.notEqual(iconWin.webContents.id, bubbleWin.webContents.id, "icon and light chat use distinct WebContents");
      assert.ok(iconWin.webContents.getURL().includes("surface=icon"), `icon URL ${iconWin.webContents.getURL()}`);
      assert.ok(bubbleWin.webContents.getURL().includes("surface=bubble"), `bubble URL ${bubbleWin.webContents.getURL()}`);
      await waitPetLoaded(iconWin, bubbleWin);
      for (const [name, win] of [["icon", iconWin], ["bubble", bubbleWin]]) {
        assert.equal(await win.webContents.executeJavaScript("typeof window.arcanePet"), "object", `${name} preload bridge present`);
        assert.equal(await win.webContents.executeJavaScript("typeof window.arcane"), "undefined", `${name} must not receive the full chat bridge`);
      }
      assert.equal(iconWin.isAlwaysOnTop(), true, "icon window is always on top");
      assert.equal(iconWin.isResizable(), false, "icon window is not resizable");
      assert.equal(iconWin.isMovable(), false, "icon window movement is controller-owned");
      const iconBounds = iconWin.getBounds();
      assert.equal(iconBounds.width, 84, `icon width ${iconBounds.width}`);
      assert.equal(iconBounds.height, 72, `icon height ${iconBounds.height}`);
      await until(() => iconWin.isVisible(), "icon window visible");
      assert.equal(bubbleWin.isVisible(), false, "bubble window starts hidden");
      await ui('document.body.classList.contains("pet-mode") && document.getElementById("app-body").inert === true');
      assert.equal(await evaluate('document.getElementById("surface-ctl").hidden'), true, "surface switch hidden in Pet");
      const content = mainWin.getContentSize();
      await until(() => {
        const bounds = viewA.getBounds();
        return bounds.y === 36 && Math.abs(bounds.width - content[0]) <= 2;
      }, "Pet projects Foundry across the content area", 15000);
      console.log(`PET_WINDOWS icon=${iconWin.id} bubble=${bubbleWin.id} iconBounds=${JSON.stringify(iconBounds)}`);
      await capture(iconWin, "05-pet-icon.png");
      return { icon: iconWin.id, bubble: bubbleWin.id, iconBounds };
    });

    await step("Pet drag gesture does not open light chat; controller position moves the icon", async () => {
      const before = iconWin.getBounds();
      await sendDrag(iconWin, "#pet-button", 26, 18);
      await sleep(750);
      assert.equal(bubbleWin.isVisible(), false, "drag must not trigger a single-click light chat");
      assert.equal(await iconWin.webContents.executeJavaScript('document.getElementById("pet-button").classList.contains("dragging")'), false, "drag state clears");
      const uiFileForDrag = path.join(scratch, "config", "ui.json");
      await until(() => {
        try { return Boolean(JSON.parse(readFileSync(uiFileForDrag, "utf8"))?.pet); } catch { return false; }
      }, "real pointer drag reaches drag-end and persists pet position", 15000);
      const moved = await iconWin.webContents.executeJavaScript("window.arcanePet.moveBy(-22, -14)");
      assert.equal(moved?.ok, true, `moveBy failed: ${JSON.stringify(moved)}`);
      await sleep(120);
      const afterMove = iconWin.getBounds();
      assert.ok(afterMove.x !== before.x || afterMove.y !== before.y, `moveBy must move icon window: ${JSON.stringify({ before, afterMove })}`);
      const dragStart = await iconWin.webContents.executeJavaScript("window.arcanePet.dragStart()");
      assert.equal(dragStart?.ok, true, `controller dragStart failed: ${JSON.stringify(dragStart)}`);
      const dragEnd = await iconWin.webContents.executeJavaScript("window.arcanePet.dragEnd()");
      assert.equal(dragEnd?.ok, true, `controller dragEnd failed: ${JSON.stringify(dragEnd)}`);
      const uiFile = path.join(scratch, "config", "ui.json");
      await until(() => {
        try {
          const state = JSON.parse(readFileSync(uiFile, "utf8"));
          return Boolean(state?.pet);
        } catch { return false; }
      }, "drag-end persists pet position in ui.json", 12000);
      return { before, afterMove };
    });

    await step("single click opens light chat; prompt uses the same host, queues and stops cleanly", async () => {
      await sendClick(iconWin, "#pet-button");
      await until(() => bubbleWin.isVisible(), "single click opens the light-chat window", 12000);
      const snapIcon = await iconWin.webContents.executeJavaScript("window.arcanePet.snapshot()");
      assert.ok(snapIcon?.ok, `pet icon snapshot failed: ${JSON.stringify(snapIcon)}`);
      assert.equal(snapIcon.expanded === true || snapIcon.pet?.expanded === true, true, "controller reports PET_EXPANDED");
      await until(async () => {
        try { return await bubbleWin.webContents.executeJavaScript('document.getElementById("b-state")?.dataset.state === "idle" || !!document.getElementById("b-input")'); }
        catch { return false; }
      }, "bubble snapshot rendered");
      const hostSnapshot = globalThis.__arcaneHosts.prep;
      const hostCountBefore = hostSnapshot.allHosts().length;
      assert.equal(hostSnapshot.get(idA), hostA, "Pet binds to the same resident host A");
      await capture(bubbleWin, "06-pet-bubble.png");

      await bubbleWin.webContents.executeJavaScript(`(() => {
        const input = document.getElementById("b-input");
        input.value = "agent-exp-petlive";
        input.dispatchEvent(new Event("input", { bubbles: true }));
        return true;
      })()`);
      await until(async () => (await bubbleWin.webContents.executeJavaScript('document.getElementById("b-send").disabled')) === false, "Pet send enabled for the first prompt", 5000);
      await bubbleWin.webContents.executeJavaScript('document.getElementById("b-send").click(); true');
      await until(() => requests.includes("petlive"), "Pet prompt reaches the model through the same host");
      await until(() => hostA.tasks.task?.state === "running" || hostA.busy, "same host starts the Pet task");
      await until(() => streams.has("petlive"), "Pet prompt stream open");
      assert.equal(globalThis.__arcaneHosts.prep.get(idA), hostA, "no second host was created for Pet");
      assert.equal(globalThis.__arcaneHosts.prep.allHosts().length, hostCountBefore, "resident host count unchanged");
      assert.equal(await evaluate("selectedSessionId"), idA, "Pet stays bound to chat A");
      await until(async () => {
        return (await bubbleWin.webContents.executeJavaScript('document.getElementById("b-state").dataset.state')) === "running";
      }, "Pet UI shows running", 15000);
      assert.equal(await bubbleWin.webContents.executeJavaScript('document.getElementById("b-stop").hidden'), false, "Pet stop button visible while running");

      await bubbleWin.webContents.executeJavaScript(`(() => {
        const input = document.getElementById("b-input");
        input.value = "agent-exp-petqueued";
        input.dispatchEvent(new Event("input", { bubbles: true }));
        return true;
      })()`);
      await until(async () => (await bubbleWin.webContents.executeJavaScript('document.getElementById("b-send").disabled')) === false, "Pet send enabled for the queued prompt", 6000);
      await bubbleWin.webContents.executeJavaScript('document.getElementById("b-send").click(); true');
      await until(() => [...hostA.tasks.inputs.values()].some((input) => String(input.text).includes("agent-exp-petqueued")), "same host TaskCoordinator accepts the queued prompt", 6000);
      await until(async () => {
        const snap = await bubbleWin.webContents.executeJavaScript("window.arcanePet.snapshot()");
        return snap?.ok && Array.isArray(snap.queued) && snap.queued.some((item) => String(item.text).includes("agent-exp-petqueued"));
      }, "Pet snapshot exposes the queued prompt", 20000);
      await until(async () => {
        try { return await bubbleWin.webContents.executeJavaScript('document.querySelector(".b-queued")?.textContent.includes("agent-exp-petqueued") === true'); }
        catch { return false; }
      }, "Pet DOM renders the queued prompt", 15000);
      assert.ok(!requests.includes("petqueued"), "queued prompt is not sent while the first task is running");
      const queuedHost = [...hostA.tasks.inputs.values()].some((input) => input.state === "queued" && String(input.text).includes("agent-exp-petqueued"));
      assert.equal(queuedHost, true, "same host TaskCoordinator holds the queued input");

      const sdk = hostA.session;
      const originalAbort = sdk.abort.bind(sdk);
      let abortEntered = false;
      let releaseAbort = () => {};
      const abortGate = new Promise((resolve) => { releaseAbort = resolve; });
      sdk.abort = async (...args) => { abortEntered = true; await abortGate; return originalAbort(...args); };
      try {
        await sendClick(bubbleWin, "#b-stop");
        await until(() => abortEntered && hostA.tasks.task?.state === "stopping", "Pet stop enters the stopping state", 20000);
        assert.equal(hostA.tasks.task.state, "stopping", "same host enters stopping state");
        releaseAbort();
        await until(() => hostA.tasks.task?.state === "stopped" && !hostA.busy, "stop settles to stopped", 30000);
        await until(() => streams.get("petlive")?.closed === true, "aborted model stream closes", 15000);
        await until(async () => (await bubbleWin.webContents.executeJavaScript('document.getElementById("b-stop").hidden')) === true, "Pet stop button hides after stop", 15000);
        await until(async () => {
          const snap = await bubbleWin.webContents.executeJavaScript("window.arcanePet.snapshot()");
          return snap?.ok && (snap.queued?.length ?? 0) === 0;
        }, "stop cancels the queued prompt", 15000);
        const petState = await bubbleWin.webContents.executeJavaScript('document.getElementById("b-state").dataset.state');
        assert.ok(!["running", "queued", "thinking"].includes(petState), `Pet state after stop: ${petState}`);
        assert.ok(!requests.includes("petqueued"), "cancelled queue never reached the model");
      } finally {
        sdk.abort = originalAbort;
        releaseAbort();
      }
      return { requests: requests.filter((tag) => tag.startsWith("pet")).slice() };
    });

    await step("explicit Pet button restores full chat and keeps the Foundry view alive", async () => {
      await bubbleWin.webContents.executeJavaScript('document.getElementById("b-expand").click(); true');
      await until(() => petWindows().length === 0, "explicit restore destroys pet windows", 25000);
      await ui('!document.body.classList.contains("pet-mode") && document.getElementById("app-body").inert === false');
      assert.equal(mainWin.isVisible(), true, "main window restored");
      await until(() => mainWin.isFocused(), "main window focused after restore", 4000).catch(() => {});
      assert.equal(await evaluate("selectedSessionId"), idA);
      assert.equal(await evaluate('document.getElementById("surface-ctl").hidden'), false, "surface switch restored");
      assert.equal(hostA.getFoundryView(), viewA, "Foundry view survives Pet restore");
      assert.equal(viewA.webContents.isDestroyed(), false);
      assert.equal(viewA.getVisible(), true);
      assert.equal(viewA.webContents.getURL(), targetA);
      assert.equal(await viewA.webContents.executeJavaScript('window.__arcaneFixtureIdentity'), "A");
      await capture(mainWin, "07-restored-full-chat.png");
      return null;
    });

    await step("double-click on the Pet icon restores full chat with fresh pet windows", async () => {
      const oldIcon = iconWin;
      const oldBubble = bubbleWin;
      await evaluate('document.getElementById("pet-toggle").click()');
      await until(() => petWindows().length >= 2, "Pet windows recreated", 20000);
      const icon2 = petWin("icon");
      const bubble2 = petWin("bubble");
      assert.ok(icon2 && bubble2);
      assert.notEqual(icon2, oldIcon, "old icon window was destroyed");
      assert.notEqual(bubble2, oldBubble, "old bubble window was destroyed");
      assert.notEqual(icon2, bubble2);
      assert.equal(oldIcon.isDestroyed(), true);
      assert.equal(oldBubble.isDestroyed(), true);
      await waitPetLoaded(icon2, bubble2);
      await until(() => icon2.isVisible(), "recreated icon visible");
      assert.equal(bubble2.isVisible(), false);
      await sendDoubleClick(icon2, "#pet-button");
      await until(() => petWindows().length === 0, "double click restores full chat and destroys pet windows", 25000);
      await ui('!document.body.classList.contains("pet-mode")');
      assert.equal(await evaluate("selectedSessionId"), idA);
      assert.equal(mainWin.isVisible(), true);
      assert.equal(hostA.getFoundryView(), viewA);
      assert.equal(viewA.webContents.isDestroyed(), false);
      assert.equal(viewA.getVisible(), true);
      assert.equal(await viewA.webContents.executeJavaScript('window.__arcaneFixtureIdentity'), "A");
      assert.equal(globalThis.__arcaneHosts.prep.get(idA), hostA, "Pet did not replace the host");
      await capture(mainWin, "08-final.png");
      return null;
    });

    await finish(0);
  } catch (error) {
    try {
      console.error("FAILURE_STATE", JSON.stringify({
        views: mainWin && !mainWin.isDestroyed() ? dumpViews() : [],
        petWindows: petWindows().map((win) => ({ id: win.id, url: win.webContents.getURL() })),
        windows: BrowserWindow.getAllWindows().map((win) => ({ id: win.id, url: win.isDestroyed() ? "" : win.webContents.getURL() })),
      }));
    } catch { /* best effort */ }
    await finish(1, error);
  }
})();
