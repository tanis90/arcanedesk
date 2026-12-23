import { app, BrowserWindow, desktopCapturer, dialog, Menu, Notification, Tray, WebContentsView, ipcMain, safeStorage, screen, session, shell, systemPreferences } from "electron";
import { readFileSync, writeFileSync, mkdirSync, statSync } from "node:fs";
import path from "node:path";
import { fileURLToPath } from "node:url";
import { resolveMtAgentRuntimeSource } from "./direct-foundry-runtime.js";
import { TelemetryClient } from "./telemetry/telemetry-client.js";
import { PANEL_PROFILE_OVERRIDE_ENV, createPanelProfileOverrides } from "./page-profiles.js";
import { AgentHost } from "./agent-host.js";
import { findMirrorStageRoots } from "./lobby-mirror-cache.js";
import { DEFAULT_NEW_API_BASE_URL, ProviderStore } from "./providers.js";
import { listPresets, fetchModels } from "./provider-catalog.js";
import { PrepStore } from "./prep-store.js";
import { UnifiedHostController } from "./unified-host-controller.js";
import { SessionNavigation, projectKey } from "./conversations/session-navigation.js";
import { SessionRegistry } from "./conversations/session-registry.js";
import { listUnifiedStoredSessions } from "./conversations/session-catalog.js";
import { createPetIntegration } from "./pet-integration.js";
import { getAgentDir } from "@earendil-works/pi-coding-agent";
import { ActivityCenter } from "./conversations/activity-center.js";
import { DesktopNotifications } from "./conversations/desktop-notifications.js";
import { ExecutionScheduler } from "./scheduling/execution-scheduler.js";
import { StartupReconciler } from "./conversations/startup-reconciler.js";
import "../shared/i18n/messages.js";
import { configDir, configPath, migrateLegacyConfig } from "./config-dir.js";
import { VoiceStore } from "./voice/voice-store.js";
import { DEEPSEEK_SEARCH_HOST, SearchStore } from "./search/store.js";
import { transcribe } from "./voice/asr.js";
import { WebPermissionStore } from "./permissions/web-permission-store.js";
import { WebPermissionPolicy } from "./permissions/web-permission-policy.js";
import { DisplayMediaController, installDevicePermissionDenials } from "./permissions/display-media.js";
import { err, errorToIpc } from "./i18n-error.mjs";
import { bootstrapFvttOpsRuntime, bootstrapFvttOpsRuntimeOrEnvOverride } from "./fvtt-ops-runtime.mjs";
import { SkillsUpdater, bundleRevision } from "./skills-updater.mjs";
import { AppUpdater, buildFeedUrl, readReleaseChannel } from "./app-updater.mjs";
import { applyArcaneSubprocessEnvironment } from "./subprocess-env.mjs";
import { SecretStorage } from "./secret-storage.js";
import { BrowserCookieMemory } from "./browser-session-store.js";
import { createMainBrowserAdapter } from "./main-browser-adapter.js";
import { loadNotePayload, reloadNotePayload } from "./md-reader-note.js";
import { regionConfig } from "./region.mjs";

// Pi shell tools and other Arcane-owned child processes inherit process.env.
// Establish the Windows UTF-8 contract before creating any of them.
applyArcaneSubprocessEnvironment();

// Region 默认值表（D1）：环境变量 > region 默认值。intl 构建默认值即指向 .app 域名。
const REGION = regionConfig();
// M3 接线点：mod-manager 以子进程方式运行，经环境变量接收索引地址；
// 运维/联调可用 ARCANE_MOD_INDEX_URL 显式覆盖。
if (!String(process.env.ARCANE_MOD_INDEX_URL ?? "").trim()) {
  process.env.ARCANE_MOD_INDEX_URL = REGION.modIndexUrl;
}
// 服务器部署轨道（server-deploy-plan.md §5）：arcane-fvtt-setup（server 轨道）经
// ARCANE_SERVER_RELEASE_BASE 拿镜像通道根前缀（latest.json → <revision>/…）。
// 与 modIndexUrl 同一接线模式；运维联调可显式覆盖。
if (!String(process.env.ARCANE_SERVER_RELEASE_BASE ?? "").trim()) {
  process.env.ARCANE_SERVER_RELEASE_BASE = REGION.serverDeployBaseUrl;
}

const __dirname = path.dirname(fileURLToPath(import.meta.url));
const ARCANE_APP_ID = "cn.bitterbebop.arcanedesk";
const ARCANE_APP_ICON = path.join(
  __dirname,
  "..",
  "renderer",
  process.platform === "win32" ? "logo-icon.ico" : "logo-icon.png",
);

// --dev:detach 打开两侧 DevTools(chat renderer + Foundry view)
const isDev = process.argv.includes("--dev");

// Foundry 连接目标是"对话状态"而不是设置项(server-deploy-plan §7):foundry_open 带
// url 时用之;不带则用上一次打开的地址(跨重启持久化到 userData/panel-target.json);
// 两者都没有时不回落任何隐式默认——工具返回错误,面板保持空态。
const ARCANE_WEBSITE_URL = REGION.websiteUrl;
const CHAT_WIDTH_RATIO = 0.3;
const CHAT_MIN_WIDTH = 320;
const CHAT_MAX_RATIO = 0.65;
const FOUNDRY_MIN_WIDTH = 640;
const SPLITTER_GUTTER = 6; // 分隔条占用的 chat 侧像素(归 chat 页面,接收拖拽事件)
// Win frameless 的天头高度:与 renderer .chat-header 同高。面板打开时 Foundry 视图
// 整体下移这么多,顶部让出一条贯穿全窗的标题栏带,系统 overlay 三键落在带上,
// 不再压 Foundry 右上 UI。index.html 的 #panel-titlebar 高度改动要同步这里。
const TITLEBAR_HEIGHT = 36;

// 应用身份:userData 目录由 app 名决定(~/Library/Application Support/<name>)。
// 打包版用 productName "ArcaneDesk";dev(npm start)保持 "arcane-desktop",
// 继续用既有 userData,两份配置互不干扰。dev 联调可用 ARCANE_USER_DATA_DIR 显式
// 指向另一份 userData(如安装版),与其共享会话/项目/provider 配置——此时单实例锁
// 也与该份数据互斥,目标安装版必须先退出。
const devUserDataOverride = app.isPackaged
  ? ""
  : String(process.env.ARCANE_USER_DATA_DIR ?? "").trim();
if (!app.isPackaged) {
  if (devUserDataOverride) app.setPath("userData", devUserDataOverride);
  else app.setName("arcane-desktop");
}
// Windows 任务栏按 Application User Model ID 识别和分组应用。开发版实际
// 运行的是 electron.exe；不给独立 ID 时，Shell 会继续显示 Electron 图标。
// dev 使用独立后缀，避免与已安装的正式版合并成同一个任务栏分组。
if (process.platform === "win32") {
  app.setAppUserModelId(app.isPackaged ? ARCANE_APP_ID : `${ARCANE_APP_ID}.development`);
}
// 单实例:重复打开(开始菜单/任务栏/快捷方式)不养第二个进程——拿不到锁就当场退,
// 第一实例(可能正收在托盘里)经 second-instance 把窗口叫回前台。
// 位置跟在 setName 之后:锁按 app 身份(userData)划界,dev 与已装正式版互不挡;
// app.exit 不走 before-quit 拦截——第二实例从未启动,没有可收拾的现场。
if (!app.requestSingleInstanceLock()) {
  app.exit(0);
} else {
  app.on("second-instance", () => {
    if (petIntegration) void petIntegration.handleSecondInstance();
    else restoreMainWindow();
  });
}
// 打包版的 pi agent 目录收进 app 私有 userData,不与本机 pi CLI 共享 ~/.pi/agent——
// 否则 pi CLI 的 settings.json 默认模型(如 kimi-coding/k3)与同 cwd 会话会漏进 app。
// (SDK 的环境变量名见 dist/config.js:ENV_AGENT_DIR = PI_CODING_AGENT_DIR;
//  getAgentDir() 每次调用时现读,这里设置即可覆盖全部内部路径)。
// ARCANE_USER_DATA_DIR 指到安装版时同样收进该份 userData——模型/键位等 agent
// 配置才跟着安装版走,而不是落回 ~/.pi/agent。
if (app.isPackaged || devUserDataOverride) {
  const agentDir = path.join(app.getPath("userData"), "agent");
  mkdirSync(agentDir, { recursive: true });
  process.env.PI_CODING_AGENT_DIR = agentDir;
}

let mainWindow = null;
// Per-session browser spaces + the single active projection. Constructed in
// whenReady once the window/permission hooks are available.
let browserAdapter = null;
let petIntegration = null;
let petLayoutSessionId = null;
// 档位变化时刷新该会话 host 的 active tools；registry 创建后赋值（启动早期是 no-op）。
/** @type {(sessionId: string, profileId?: string | null) => void} */
let refreshSessionLoadout = () => {};

// 隐藏 per-URL 档位覆盖(PRD A1 运维逃生舱,不做 UI):环境变量 JSON
// { "<URL 或前缀>": "<profileId>" }。配错不影响打开流程(静态忽略 + 警告日志);
// 命中先于 URL 契约判定 —— 页面 URL 契约失灵时的最后手段。
const panelProfileOverrides = createPanelProfileOverrides(
  process.env[PANEL_PROFILE_OVERRIDE_ENV],
  message => console.warn(message),
);
if (panelProfileOverrides.entries.length > 0) {
  console.log(
    `[panel-profile] ${panelProfileOverrides.entries.length} URL override(s) from ${PANEL_PROFILE_OVERRIDE_ENV}: `
    + panelProfileOverrides.entries.map(entry => `${entry.prefix} -> ${entry.profileId}`).join(", "),
  );
}

// Legacy global panel target. New sessions use SessionNavigation.lastPanelUrl;
// this file is only read for explicit migration or an opted-in legacy fallback.
function panelTargetFile() {
  return path.join(app.getPath("userData"), "panel-target.json");
}
function readRememberedFoundryTarget() {
  try {
    const parsed = JSON.parse(readFileSync(panelTargetFile(), "utf8"));
    return typeof parsed?.url === "string" && /^https?:\/\//i.test(parsed.url) ? parsed.url : null;
  } catch {
    return null;
  }
}
let telemetry = null; // 遥测总入口;授权默认关闭,开发版本地记录(§3.1)
let chatWidthPx = null; // 用户可拖;null = 按比例初始化
let webPermissionPolicy = null;
let displayMediaController = null;
let activityCenter = null;
let prepareExit = null, backgroundTray = null, quitAllowed = false, exitRequested = false;
// macOS Squirrel 的 quitAndInstall 先关全部窗口再退出（Electron 文档明确该序列）：
// 关窗被托盘拦截(收进托盘)时 before-quit 永远不会触发，ShipIt 等不到进程退出，
// 以 "App Still Running Error" 取消安装。用户点「重启并更新」即显式退出意图，
// 由 update:install 置位，关窗拦截对此放行；退出清理仍走 requestExit 既有路径。
let updateInstallRequested = false;
function restoreMainWindow() {
  if (exitRequested) return;
  if (!mainWindow || mainWindow.isDestroyed()) createWindow();
  if (mainWindow.isMinimized()) mainWindow.restore();
  mainWindow.show(); mainWindow.focus();
}
function enableBackgroundEntry() {
  if (backgroundTray) return true;
  try {
    backgroundTray = new Tray(ARCANE_APP_ICON);
    backgroundTray.setToolTip("ArcaneDesk");
    const text = key => globalThis.ARCANE_MESSAGES[resolveLocale()][key];
    backgroundTray.setContextMenu(Menu.buildFromTemplate([
      { label: text("header.pet.label"), click: () => { void petIntegration?.toggle("tray"); } },
      { label: text("lifecycle.open"), click: restoreMainWindow },
      { label: text("lifecycle.quit"), click: () => app.quit() },
    ]));
    backgroundTray.on("click", restoreMainWindow);
    return true;
  } catch (error) { console.error("[tray] enableBackgroundEntry failed:", error); backgroundTray?.destroy(); backgroundTray = null; return false; }
}
function requestExit() {
  if (exitRequested) return;
  exitRequested = true;
  // The deadline also covers pending loads, stop requests and Electron unload hooks.
  setTimeout(() => app.exit(0), 2000);
  void Promise.resolve().then(() => prepareExit?.()).catch(error => {
    console.error("[quit] best-effort cleanup failed", error);
  }).finally(() => { quitAllowed = true; app.quit(); });
}
let desktopNotifications = null;
let resolveMainReady;
const mainReady = new Promise(resolve => { resolveMainReady = resolve; });

function sendChatEvent(event) {
  if (mainWindow && !mainWindow.isDestroyed()) mainWindow.webContents.send("arcane:event", event);
}

function sendLegacyEvent(event) {
  sendChatEvent(event);
  if (event.runtimeEpoch) {
    try { activityCenter?.observe(event); }
    catch (error) { console.error("[activity] event projection failed", error.message); }
  }
  if (event.type === "activity_update") desktopNotifications?.reconcile(event.summary?.sessionId);
  if (event.type === "activity_removed") desktopNotifications?.reconcile(event.sessionId);
}

let rendererEventSink = sendLegacyEvent;
function sendToRenderer(event) {
  rendererEventSink(event);
}

function isTrustedChatIpc(event) {
  const chat = mainWindow?.webContents;
  if (!chat || event?.sender !== chat) return false;
  const senderFrameId = event.senderFrame?.frameTreeNodeId;
  return senderFrameId != null && senderFrameId === chat.mainFrame?.frameTreeNodeId;
}

function effectiveChatWidth(winWidth) {
  if (chatWidthPx == null) chatWidthPx = Math.round(winWidth * CHAT_WIDTH_RATIO);
  const max = Math.min(Math.round(winWidth * CHAT_MAX_RATIO), winWidth - FOUNDRY_MIN_WIDTH - SPLITTER_GUTTER);
  chatWidthPx = Math.min(Math.max(CHAT_MIN_WIDTH, chatWidthPx), Math.max(CHAT_MIN_WIDTH, max));
  return chatWidthPx;
}

/** Current projected Foundry view (never the reader). Legacy callers use this;
     per-session consumers go through browserAdapter.manager. */
const foundryView = () => browserAdapter?.activeFoundryView() ?? null;

/** 右屏区域几何:chat 居左,面板从右侧弹出。全平台统一让出 36px 顶栏带,
    面板从带下沿开始,不被标题栏压;真全屏(F11)时三键与带子都消失。 */
function computePanelLayout() {
  if (!mainWindow || mainWindow.isDestroyed()) return null;
  const [width, height] = mainWindow.getContentSize();
  const chatWidth = petLayoutSessionId ? 0 : effectiveChatWidth(width);
  const topOffset = TITLEBAR_HEIGHT;
  return {
    bounds: {
      x: petLayoutSessionId ? 0 : chatWidth + SPLITTER_GUTTER,
      y: topOffset,
      width: Math.max(0, width - (petLayoutSessionId ? 0 : chatWidth + SPLITTER_GUTTER)),
      height: Math.max(0, height - topOffset),
    },
    chatWidth,
    gutter: petLayoutSessionId ? 0 : SPLITTER_GUTTER,
  };
}

/** 重排当前投影:只给活动会话的 Foundry/reader view 设置 bounds 并发一次
    panel_layout;后台会话的 view 保持 hidden。 */
function layoutViews() {
  browserAdapter?.layout();
}

/** 从主窗口摘下并关闭一个 view（reader 或已销毁会话的 Foundry view）。 */
function detachAndCloseView(view) {
  try {
    mainWindow?.contentView.removeChildView(view);
  } catch {
    /* view already detached */
  }
  try {
    if (view.webContents && !view.webContents.isDestroyed()) view.webContents.close();
  } catch {
    /* view gone */
  }
}

/** 建 readerView：本地 md-reader.html + 专用小 preload。单实例跨会话复用，
    内容只由 ActivePanelProjector 按会话快照推送，切会话不 reload 不重读。 */
function createReaderView() {
  const view = new WebContentsView({
    webPreferences: {
      preload: path.join(__dirname, "preload-reader.cjs"),
      contextIsolation: true,
      nodeIntegration: false,
      backgroundThrottling: false,
    },
  });
  mainWindow?.contentView.addChildView(view);
  const contents = view.webContents;
  contents.on("before-mouse-event", (_event, mouse) => {
    if (mouse.type === "mouseDown") browserAdapter?.projector?.noteActivePointer();
  });
  if (process.platform === "win32") bindFullScreenHotkey(contents);
  petIntegration?.attachToggleHotkey(contents);
  bindReaderReloadHotkey(contents);
  denyWindowOpenToSystemBrowser(contents);
  contents.on("render-process-gone", (_event, details) => {
    console.error("[reader] renderer process gone:", details?.reason ?? "unknown");
  });
  contents.on("did-finish-load", () => {
    if (contents.isDestroyed()) return;
    browserAdapter?.onReaderReady();
  });
  if (isDev) contents.openDevTools({ mode: "detach" });
  void contents.loadFile(path.join(__dirname, "..", "renderer", "md-reader.html"), {
    query: { theme: resolveTheme(), lang: resolveLocale() },
  }).catch(error => console.error("[reader] page load failed", error?.message ?? error));
  return view;
}

function readUiState() {
  if (petIntegration) return petIntegration.readUi();
  try {
    return JSON.parse(readFileSync(configPath("ui.json"), "utf8"));
  } catch {
    return {};
  }
}

/** 显式保存的暗色优先;新用户或无效值默认浅色。 */
function resolveTheme() {
  return readUiState().theme === "dark" ? "dark" : "light";
}

const UI_LOCALES = ["zh-CN", "en-US"];

/**
 * 解析本次启动的界面语言:ui.json 的显式选择优先;auto(默认/缺省)跟随系统首选
 * 语言,每次启动重新对齐(用户改系统语言后 app 跟上,等价于"安装即自动检测")。
 * 经 loadFile 的 ?lang= query 传给 i18n-init.js,与 theme 同链路。
 */
function resolveLocale() {
  const saved = readUiState().locale;
  if (UI_LOCALES.includes(saved)) return saved;
  const langs = app.getPreferredSystemLanguages?.() ?? [];
  const primary = String(langs[0] ?? app.getLocale?.() ?? "");
  return /^zh/i.test(primary) ? "zh-CN" : "en-US";
}

/** Win 隐藏标题栏的 overlay 三键配色:随主题,底色 = 天头/标题栏带的 --bg-soft。
    面板打开时 Foundry 视图已下移出天头区(layoutViews 的 topOffset),三键落在
    渲染层的标题栏带上,不再压 FVTT 右上 UI,故配色无需再随面板状态切换。
    height 是 overlay 唯一能调尺寸的旋钮(width 由 Windows 画死、按钮钉在窗口顶边,
    挪不下来):恒 TITLEBAR_HEIGHT,与天头/标题栏带垂直对齐。 */
function titleBarOverlayFor(theme) {
  return theme === "light"
    ? { color: "#e2dbc6", symbolColor: "#16130f", height: TITLEBAR_HEIGHT }
    : { color: "#1c1915", symbolColor: "#f2ede1", height: TITLEBAR_HEIGHT };
}

/** 主题切换后重刷 overlay 配色。 */
function syncTitleBarOverlay() {
  if (process.platform !== "win32" || !mainWindow || mainWindow.isDestroyed()) return;
  mainWindow.setTitleBarOverlay(titleBarOverlayFor(resolveTheme()));
}

/** F11 切换真全屏(浏览器式沉浸)。before-input-event 抢在页面前面拿到按键,
    焦点在 chat 或 Foundry 视图里都生效;只绑 Win,mac 的 F11 是系统"显示桌面"。 */
function bindFullScreenHotkey(webContents) {
  webContents.on("before-input-event", (event, input) => {
    if (input.type !== "keyDown" || input.key !== "F11") return;
    event.preventDefault();
    if (mainWindow && !mainWindow.isDestroyed()) mainWindow.setFullScreen(!mainWindow.isFullScreen());
  });
  petIntegration?.attachToggleHotkey(webContents);
}

/** 阅读器里的 F5:surface 感知重载(spec §4.3),走控制器重读当前笔记,而不是整页 reload。
    不带修饰键才接管:Ctrl+R 等组合留给 devtools,整页重载由 onReaderReady 重读兜底(N8)。 */
function bindReaderReloadHotkey(webContents) {
  webContents.on("before-input-event", (event, input) => {
    if (input.type !== "keyDown" || input.key !== "F5") return;
    if (input.control || input.alt || input.shift || input.meta) return;
    event.preventDefault();
    void browserAdapter?.topbarAction({ action: "reload" });
  });
}

/** target="_blank" / window.open 不在应用内开裸 Chromium 窗口:http(s) 交给系统浏览器,
    其余一律拒绝(N14)。foundryView 故意不挂——Foundry 是真实 web 应用,弹窗行为归它自己。 */
function denyWindowOpenToSystemBrowser(contents) {
  contents.setWindowOpenHandler(({ url }) => {
    if (/^https?:/.test(url)) void shell.openExternal(url);
    return { action: "deny" };
  });
}

function createWindow() {
  // mac 不能摘菜单:macOS 的 Cmd+C/V/A/Z 靠菜单 role 承载,null 菜单 = 输入框
  // 复制粘贴全废。darwin 装最小骨架(应用菜单带 Cmd+Q + 预置 Edit 菜单);
  // Windows/Linux 的编辑快捷键由 Chromium 控件原生实现,菜单照旧摘干净。
  if (process.platform === "darwin") {
    Menu.setApplicationMenu(Menu.buildFromTemplate([
      { label: app.name, submenu: [{ role: "quit" }] },
      { role: "editMenu" },
    ]));
  } else {
    Menu.setApplicationMenu(null);
  }
  const theme = resolveTheme();
  mainWindow = new BrowserWindow({
    // 默认宽度保证右屏 Foundry ≥1024px(Foundry 的最小可用宽度),
    // 否则左栏 30% chat 会把它压到 885px,触发尺寸警告横幅。
    width: 1520,
    height: 920,
    minWidth: 1080,
    minHeight: 640,
    title: "ArcaneDesk",
    icon: ARCANE_APP_ICON,
    backgroundColor: theme === "light" ? "#eae3d0" : "#16130f",
    // Win 下摘原生标题栏:天头即标题栏,右上三键用系统 overlay(随主题换色);
    // 面板打开时 Foundry 视图下移 TITLEBAR_HEIGHT,三键落在标题栏带上(见 layoutViews)。
    // renderer 靠 query.frameless 切可拖拽形态;mac 保留原生红绿灯,不动。
    ...(process.platform === "win32"
      ? { titleBarStyle: "hidden", titleBarOverlay: titleBarOverlayFor(theme) }
      : process.platform === "darwin" ? { titleBarStyle: "hiddenInset", trafficLightPosition: { x: 12, y: 10 } } : {}),
    webPreferences: {
      preload: path.join(__dirname, "..", "..", "preload.cjs"),
      contextIsolation: true,
      nodeIntegration: false,
    },
  });
  // Win Shell 对 electron.exe 的默认图标有缓存；构造后显式重设一次真实 ICO，
  // 保证窗口的 HICON 与任务栏分组都不回落到 Electron。
  if (process.platform === "win32") mainWindow.setIcon(ARCANE_APP_ICON);

  // App 本体 = chat(agent loop);Foundry 面板按需打开。theme/lang 经 query 传给
  // theme-init.js / i18n-init.js,首屏即按持久化主题/语言渲染,避免闪帧。
  mainWindow.loadFile(path.join(__dirname, "..", "renderer", "index.html"), {
    query: { theme, frameless: process.platform === "win32" ? "1" : "0", lang: resolveLocale() },
  });
  if (isDev) mainWindow.webContents.openDevTools({ mode: "detach" });
  if (process.platform === "win32") bindFullScreenHotkey(mainWindow.webContents);
  // chat 气泡里的 target="_blank" 链接(markdown.js 渲染)交系统浏览器打开(N14)
  denyWindowOpenToSystemBrowser(mainWindow.webContents);

  const relayout = () => {
    layoutViews();
    petIntegration?.handleWindowGeometryChanged();
  };
  mainWindow.on("resize", relayout);
  mainWindow.on("maximize", relayout);
  mainWindow.on("unmaximize", relayout);
  // Visibility/minimize/hide controls projection: hidden windows keep spaces
  // alive but never paint or leave a projected view visible.
  const syncWindowVisible = () => {
    if (!mainWindow || mainWindow.isDestroyed()) return;
    const visible = Boolean(mainWindow.isVisible() && !mainWindow.isMinimized());
    browserAdapter?.setWindowVisible(visible);
    petIntegration?.handleVisibilityChanged(visible);
  };
  mainWindow.on("show", () => { syncWindowVisible(); relayout(); });
  mainWindow.on("hide", syncWindowVisible);
  mainWindow.on("minimize", syncWindowVisible);
  mainWindow.on("restore", () => { syncWindowVisible(); relayout(); });
  let moveFrame = null;
  mainWindow.on("move", () => {
    if (moveFrame) return;
    moveFrame = setTimeout(() => {
      moveFrame = null;
      petIntegration?.handleWindowGeometryChanged();
    }, 16);
  });
  // 全屏进出:重排 Foundry 视图并同步 renderer 的标题栏状态。顶栏高度在全平台保持一致。
  const syncFullScreen = () => {
    relayout();
    sendToRenderer({ type: "fullscreen", on: mainWindow.isFullScreen() });
  };
  mainWindow.on("enter-full-screen", syncFullScreen);
  mainWindow.on("leave-full-screen", syncFullScreen);

  mainWindow.on("closed", () => {
    mainWindow = null;
    browserAdapter?.handleWindowClosed();
  });
  mainWindow.on("close", event => {
    if (quitAllowed || updateInstallRequested) return;
    event.preventDefault();
    if (enableBackgroundEntry()) mainWindow.hide();
    else requestExit();
  });
}

app.whenReady().then(async () => {
  ipcMain.handle("app:ready", () => mainReady);

  // 原型期一次性配置迁移:userData 根目录的 arcane-*.json → config/(稳定后可删)。
  // 必须最先跑:createWindow 会读 ui.json,ProviderStore 会读 providers.json。
  migrateLegacyConfig(["ui.json", "providers.json", "foundry-sessions.json", "web-permissions.json"]);

  const cookieMemory = new BrowserCookieMemory(/** @type {any} */ ({
    load: () => {
      try { return JSON.parse(readFileSync(configPath("foundry-sessions.json"), "utf8")); }
      catch { return null; }
    },
    save: data => {
      try { writeFileSync(configPath("foundry-sessions.json"), JSON.stringify(data, null, 2)); }
      catch (error) { console.log("[panel] persist sessions failed:", error?.message ?? error); }
    },
    log: message => console.log(message),
  }));
  const navigation = new SessionNavigation({ file: configPath("session-navigation.json"), emit: sendToRenderer });
  let liveRegistry = null;
  function taskStateForSession(sessionId) {
    const host = liveRegistry?.allHosts?.().find(candidate => candidate.describeCurrent?.()?.id === sessionId);
    if (!host) return null;
    return { busy: Boolean(host.busy), task: host.task ?? null, operations: host.operations ?? null };
  }
  function noteBaseDir(sessionId) {
    try {
      const host = sessionId ? liveRegistry?.get?.(sessionId) : liveRegistry?.activeHost;
      const cwd = host?.cwd?.();
      if (cwd) return cwd;
    } catch { /* host not started */ }
    try {
      const cwd = modeController.snapshot().host?.cwd();
      if (cwd) return cwd;
    } catch { /* host not started */ }
    return prepUiCwd();
  }
  function isForegroundSession(sessionId) {
    const id = String(sessionId ?? "");
    if (!id || !mainWindow || mainWindow.isDestroyed() || !mainWindow.isVisible() || mainWindow.isMinimized()) return false;
    return browserAdapter?.activeSessionId?.() === id;
  }
  // 遥测先于窗口内的 Agent/Foundry 初始化失败也要能安全关闭(§16.1)
  try {
    telemetry = new TelemetryClient({
      userDataDir: app.getPath("userData"),
      appVersion: app.getVersion(),
      packaged: app.isPackaged,
    });
    telemetry.start();
  } catch (error) {
    telemetry = null;
    console.log("[telemetry] initialization failed; continuing without telemetry:", error?.message ?? error);
  }
  const mtRuntimeUserFile = configPath("mt-agent-runtime.js");
  const mtRuntimeBundledFile = path.join(__dirname, "..", "..", "runtime", "mt-agent-runtime.js");
  const mtRuntimeSource = resolveMtAgentRuntimeSource({
    userFile: mtRuntimeUserFile,
    bundledFile: mtRuntimeBundledFile,
    log: message => console.log(message),
  });
  if (mtRuntimeSource) {
    console.log(`[mt-runtime] using ${mtRuntimeSource.origin} runtime source: ${mtRuntimeSource.file}`);
  }
  const mtUnavailableMessage =
    `The mt-compat page runtime is not installed: neither ${mtRuntimeUserFile} nor the bundled `
    + `${mtRuntimeBundledFile} is present. Foundry pages keep working; mt-compat actions are unavailable until the runtime file is delivered.`;

  // Web permission P0:Chat 只拿 audio;Foundry 只信各会话自己的 view + exact origin +
  // main frame。ASK_* 走左栏非阻塞权限卡,未知能力 fail closed。
  const webPermissionStore = new WebPermissionStore(configPath("web-permissions.json"));
  webPermissionPolicy = new WebPermissionPolicy({
    store: webPermissionStore,
    getChatWebContents: () => mainWindow?.webContents ?? null,
    getFoundryWebContents: () => foundryView()?.webContents ?? null,
    getFoundryOrigin: () => null,
    resolveSession: (webContents) => browserAdapter?.resolvePermissionSession?.(webContents) ?? null,
    isSessionForeground: (sessionId) => browserAdapter?.isSessionForeground?.(sessionId) ?? false,
    onBackgroundRequest: (event) => browserAdapter?.handleBackgroundRequest?.(event),
    sendToRenderer,
  });
  displayMediaController = new DisplayMediaController({
    desktopCapturer,
    getFoundryWebContents: () => foundryView()?.webContents ?? null,
    getFoundryOrigin: () => null,
    resolveRequestSession: (request) => browserAdapter?.resolveDisplayRequestSession?.(request) ?? null,
    listSessions: () => browserAdapter?.listPermissionSessions?.() ?? [],
    isSessionForeground: (sessionId) => browserAdapter?.isSessionForeground?.(sessionId) ?? false,
    onBackgroundRequest: (event) => browserAdapter?.handleBackgroundRequest?.(event),
    sendToRenderer,
  });
  const webSession = session.defaultSession;
  webSession.setPermissionCheckHandler((webContents, permission, requestingOrigin, details) => {
    return webPermissionPolicy.check(webContents, permission, requestingOrigin, details);
  });
  webSession.setPermissionRequestHandler((webContents, permission, callback, details) => {
    webPermissionPolicy.request(webContents, permission, callback, details);
  });
  webSession.setDisplayMediaRequestHandler((request, callback) => {
    void displayMediaController.handle(request, callback);
  }, { useSystemPicker: process.platform === "darwin" });
  installDevicePermissionDenials(webSession);

  // Per-session browser spaces + single active-panel projection.
  browserAdapter = createMainBrowserAdapter({
    getWindow: () => mainWindow,
    computeLayout: computePanelLayout,
    emit: sendToRenderer,
    createWebContentsView: webPreferences => {
      const view = new WebContentsView({ webPreferences });
      petIntegration?.attachToggleHotkey(view.webContents);
      return view;
    },
    detachView: detachAndCloseView,
    cookies: cookieMemory,
    navigation,
    panelProfileOverrides,
    getPermissions: () => ({ policy: webPermissionPolicy, display: displayMediaController }),
    readNote: (sessionId, rawPath) => loadNotePayload(rawPath, noteBaseDir(sessionId)),
    rereadNote: (_sessionId, absolute, baseDir) => reloadNotePayload(absolute, baseDir),
    createReaderView: () => createReaderView(),
    destroyReaderView: detachAndCloseView,
    getTheme: resolveTheme,
    getLocale: resolveLocale,
    getTaskState: taskStateForSession,
    isPetBound: sessionId => petIntegration?.controller.sessionId === sessionId,
    isSessionAlive: sessionId => Boolean(liveRegistry?.get?.(sessionId)),
    isSessionForeground: isForegroundSession,
    onPanelProfile: event => sendToRenderer(event),
    onBackgroundRequest: event => sendToRenderer(event),
    onProfileChange: (sessionId, profileId) => refreshSessionLoadout(sessionId, profileId),
    getTelemetry: () => telemetry,
    mtRuntimeSource,
    mtUnavailableMessage,
    legacyPanelTarget: () => readRememberedFoundryTarget(),
    bindFullScreenHotkey,
    openDevTools: isDev,
    platform: process.platform,
    log: (...args) => console.log(...args),
  });
  createWindow();
  // 托盘从启动就注册:关窗 = 收进托盘(见 close 处理),图标不该到第一次关窗才出现。
  // 注册失败不留图标也无所谓——close 时会重试,仍不行才走 requestExit。
  enableBackgroundEntry();
  browserAdapter.startReclaimer();

  const secretStorage = new SecretStorage(safeStorage);
  const providerStore = new ProviderStore(configPath("providers.json"), console.log, process.env, secretStorage);
  const voiceStore = new VoiceStore(
    configPath("voice.json"),
    console.log,
    secretStorage,
    providerStore.baseUrlForProvider("arcane-spark") ?? DEFAULT_NEW_API_BASE_URL,
    // prompt/热词预设跟随界面语言(resolveLocale 同为 ui.json + 系统语言,热切换后
    // 立即反映到下一次识别与设置页回显,无需重启)
    () => resolveLocale(),
  );
  const prepStore = new PrepStore(configPath("prep.json"));
  // 联网搜索（PRD prep-web-search）：凭据存储同 voice；智谱 BYOK 默认端点按
  // region flavor（cn=bigmodel / intl=z.ai，src/main/region.mjs 登记表）。
  const searchStore = new SearchStore(
    configPath("search.json"),
    console.log,
    secretStorage,
    { zaiBaseUrl: REGION.searchZaiBaseUrl, zaiSearchEngine: REGION.searchZaiEngine },
  );
  // Large, replaceable runtimes stay outside the signed/read-only app bundle.
  // Windows uses LocalAppData rather than roaming AppData; macOS/Linux use the
  // normal app userData directory.
  const runtimeRoot = process.platform === "win32" && process.env.LOCALAPPDATA
    ? path.join(process.env.LOCALAPPDATA, app.getName(), "runtime")
    : path.join(app.getPath("userData"), "runtime");
  mkdirSync(runtimeRoot, { recursive: true });
  const distributionFile = path.join(__dirname, "..", "..", "distribution", "community-distribution.json");
  // Agent shell scripts read the packaged policy directly with the bundled
  // Node. This is process-local and never changes the user's environment.
  process.env.ARCANE_FVTT_DISTRIBUTION_FILE = distributionFile;
  // 内置 skills 是系统的一部分,但文本可走独立下发通道:userData 里经完整性
  // 校验的激活副本优先于包内基线(见 skills-updater.mjs)。解析发生在每次
  // session 创建时,所以启动后刷新成功即对后续新 session 生效,无需重启。
  const skillsUpdater = new SkillsUpdater({
    bundledSkillsDir: path.join(__dirname, "..", "..", REGION.bundledSkillsDir),
    stateDir: path.join(app.getPath("userData"), "skills"),
    appVersion: app.getVersion(),
    // 运维联调可用 ARCANE_SKILLS_UPDATE_BASE_URL 指向本地源(仅 HTTPS 或精确 loopback);
    // 缺省走 region 默认值(D1,见 src/main/region.mjs)。
    baseUrl: process.env.ARCANE_SKILLS_UPDATE_BASE_URL || REGION.skillsUpdateBaseUrl,
    onActivated: (dir) => applyModManagerEnv(dir),
    // 通道自身的运维遥测:各 revision 分布/失败率/minAppVersion 拦截全靠这条。
    onRefreshResult: (report) => telemetry?.skillsUpdateCompleted(report),
  });
  function applyModManagerEnv(skillsDir) {
    process.env.ARCANE_FVTT_MOD_MANAGER = path.join(
      skillsDir,
      "arcane-fvtt-mods",
      "scripts",
      "mod-manager.mjs",
    );
  }
  applyModManagerEnv(skillsUpdater.resolveSkillsDir());
  // skill.loaded 的归因上下文:生效目录 + bundle revision,事件发生时现取,
  // refresh 激活新 bundle 后自动跟随;telemetry 为 null 时整条 skill 遥测静默关闭。
  telemetry?.setSkillsContext(() => {
    const dir = skillsUpdater.resolveSkillsDir();
    return { rootDir: dir, revision: bundleRevision(dir) };
  });
  // 启动后后台刷新一次;失败静默保留现状,绝不阻塞启动。
  skillsUpdater.refresh().catch((error) => console.error("[skills] unexpected refresh failure:", error));
  // 应用内自动更新通道（auto-update-design §5）：仅打包实例启用；显式
  // ARCANE_ENABLE_UPDATE_CHECK=1 可在 dev/E2E 强制打开，ARCANE_DISABLE_UPDATE_CHECK=1 可静默关闭。
  // feed URL 只来自 region 默认值 / ARCANE_UPDATE_FEED_BASE_URL；channel 构建期烘进
  // generated/desktop-release.json。状态经 arcane:event 总线单向推给渲染层，不落盘。
  const appUpdater = (app.isPackaged || process.env.ARCANE_ENABLE_UPDATE_CHECK === "1")
    && process.env.ARCANE_DISABLE_UPDATE_CHECK !== "1"
    ? new AppUpdater({
      feedUrl: buildFeedUrl(REGION.updateFeedBaseUrl, readReleaseChannel()),
      currentVersion: app.getVersion(),
      onState: (state) => sendToRenderer({ type: "update_state", state }),
    }).start()
    : null;
  if (!appUpdater) console.log("[app-update] updater disabled (unpackaged or disabled by env)");
  const bundledNodeRoot = app.isPackaged
    ? path.join(process.resourcesPath, "runtime", "node")
    : path.join(__dirname, "..", "..", "generated", "bundled-node");
  const fvttOpsRuntimeReady = bootstrapFvttOpsRuntimeOrEnvOverride({
    runtimeRoot,
    distributionFile,
    bundledNodeRoot,
  }).then((runtime) => {
    if (!runtime) {
      console.error(`[fvtt-ops] packaged Node bootstrap unavailable; falling back to ARCANE_FVTT_NODE=${process.env.ARCANE_FVTT_NODE}`);
      return null;
    }
    console.log(`[fvtt-ops] Node ${runtime.version} ready at ${runtime.nodeBinary} (${runtime.reused ? "reused" : runtime.source})`);
    return runtime;
  });
  // Keep startup usable for settings/recovery, but retain the rejected promise
  // as the Agent gate. AgentHost awaits the same promise and therefore never
  // falls back to a system Node when the packaged bootstrap failed — unless the
  // operator pinned ARCANE_FVTT_NODE, in which case the promise resolves null
  // and AgentHost uses that binary (see bootstrapFvttOpsRuntimeOrEnvOverride).
  fvttOpsRuntimeReady.catch((error) => {
    console.error("[fvtt-ops] packaged Node bootstrap failed; Agent sessions are disabled", error);
  });
  // Pi header 的 cwd 参与会话筛选，不能使用会随启动方式变化的 process.cwd()。
  // 历史内部工作区仅作兼容；新会话优先使用用户明确绑定的真实项目目录。
  const workspaceRoot = path.join(app.getPath("userData"), "workspaces");
  const combatWorkspace = path.join(workspaceRoot, "combat");
  const prepFallbackWorkspace = path.join(workspaceRoot, "prep");
  mkdirSync(combatWorkspace, { recursive: true });
  mkdirSync(prepFallbackWorkspace, { recursive: true });
  // UI 只展示用户明确选择过的项目目录。prepFallbackWorkspace 只是让 Pi 在
  // 尚未选目录时也有稳定 cwd 的内部实现细节，不能冒充用户的备团项目。
  const prepUiCwd = () => prepStore.data.lastCwd ?? undefined;
  // 下发给渲染层展示用的 cwd:host 真实工作目录,但内部 fallback 不下发
  // (未选目录 → undefined → 目录 chip 出"选择目录"虚线请柬态)。
  const prepFallbackResolved = path.resolve(prepFallbackWorkspace);
  const combatWorkspaceResolved = path.resolve(combatWorkspace);
  const prepDisplayCwd = host => {
    const cwd = host.cwd();
    return [prepFallbackResolved, combatWorkspaceResolved].includes(path.resolve(cwd)) ? undefined : cwd;
  };

  const configuredCapacity = Number(process.env.ARCANE_TASK_CONCURRENCY ?? 2);
  const scheduler = new ExecutionScheduler({ capacity: Number.isInteger(configuredCapacity) && configuredCapacity >= 1 && configuredCapacity <= 16 ? configuredCapacity : 2 });
  const sessionDescriptions = new Map();
  const listDiskSessions = async () => {
    const result = await listUnifiedStoredSessions(getAgentDir());
    for (const row of result.sessions) sessionDescriptions.set(row.id, row);
    return result;
  };
  const reconciler = new StartupReconciler({ directory: configDir(), listSessions: listDiskSessions,
    navigation, activity: () => activityCenter });
  const registry = new SessionRegistry({
    cleanup: id => reconciler.cleanup(id),
    navigation,
    listStored: listDiskSessions,
    activate: async host => {
      const id = host?.describeCurrent?.()?.id;
      if (!id) return;
      modeController.activate(host);
      scheduler.setActiveSession(id);
      await browserAdapter.activateSession(id);
    },
    createHost: directory => {
      const cwd = directory ?? prepStore.data.lastCwd ?? prepFallbackWorkspace;
      let hostRef = null;
      const hostSessionId = () => hostRef?.describeCurrent?.()?.id ?? null;
      const runtimeUnavailable = () => new Error(
        "Foundry page runtime is unavailable. Open the Foundry panel and wait for the world to finish loading.",
      );
      // Legacy options stay wired per host as well: each host resolves its own
      // session space through the manager until AgentHost consumes browserSessions directly.
      const hostRuntime = {
        get lastWorldInfo() { return browserAdapter.worldInfoFor(hostSessionId()); },
        call(action, args, callOptions) {
          const runtime = browserAdapter.runtimeForSession(hostSessionId());
          if (!runtime?.call) throw runtimeUnavailable();
          return runtime.call(action, args, callOptions);
        },
        callForSession(telemetryArg, mode, action, args, callOptions) {
          const runtime = browserAdapter.runtimeForSession(hostSessionId());
          if (!runtime) throw runtimeUnavailable();
          return typeof runtime.callForSession === "function"
            ? runtime.callForSession(telemetryArg, mode, action, args, callOptions)
            : runtime.call(action, args, callOptions);
        },
        invalidate() {
          try { browserAdapter.runtimeForSession(hostSessionId())?.invalidate?.(); } catch { /* best effort */ }
        },
      };
      const hostLobbyClient = new Proxy({}, {
        get(_target, prop) {
          if (typeof prop === "symbol" || prop === "then") return undefined;
          if (prop === "dispose") return () => {};
          const client = browserAdapter.lobbyClientForSession(hostSessionId());
          if (client) {
            const value = client[prop];
            return typeof value === "function" ? value.bind(client) : value;
          }
          return () => { throw Object.assign(new Error("Lobby target unavailable"), { code: "TARGET_UNAVAILABLE" }); };
        },
      });
      const host = new AgentHost(/** @type {any} */ ({
        foundryRuntime: hostRuntime,
        getFoundryView: () => {
          const id = hostSessionId();
          return id ? browserAdapter.foundryViewForSession(id) : browserAdapter.activeFoundryView();
        },
        openFoundry: url => {
          const id = hostSessionId();
          return id ? browserAdapter.openFoundry(id, url) : browserAdapter.openFoundryForActive(url);
        },
        showFoundryPanel: () => browserAdapter.projector.showFoundry(),
        openMdReader: rawPath => {
          const id = hostSessionId();
          if (!id) return browserAdapter.showReaderForActive(rawPath);
          if (browserAdapter.activeSessionId() !== id) {
            return { ok: false, code: "SESSION_NOT_FOREGROUND", error: "The document reader only opens for the active session" };
          }
          return browserAdapter.showReader(id, rawPath);
        },
        browserSessions: browserAdapter.manager,
        getBrowserGeneration: sessionId => browserAdapter.manager.currentGeneration(sessionId),
        sendToRenderer,
        providerStore,
        telemetry: telemetry?.forSession(), scheduler,
        runtimeReady: fvttOpsRuntimeReady,
        taskStorageDir: configPath("tasks"),
        operationStorageDir: configPath("foundry-operations"),
        getLocale: resolveLocale,
        getPanelProfileId: () => {
          const id = hostSessionId();
          return (id ? browserAdapter.profileIdForSession(id) : browserAdapter.activeProfileId()) ?? "foundry";
        },
        lobbyClient: hostLobbyClient,
        getLobbyMirrorRoots: () => findMirrorStageRoots(),
        profile: {
          mode: "prep",
          getCwd: () => cwd,
          builtinTools: true,
          systemPrompt: "append",
          getSkillPaths: () => [skillsUpdater.resolveSkillsDir()],
          fence: true,
          streamingInput: "followUp",
        },
        search: {
          store: searchStore,
          spark: () => providerStore.credentialForProvider("arcane-spark"),
          ownChatKeys: () => ({
            deepseek: providerStore.credentialForHost(DEEPSEEK_SEARCH_HOST),
          }),
        },
      }));
      hostRef = host;
      return host;
    },
  });
  liveRegistry = registry;
  const modeController = new UnifiedHostController({ registry });
  const allSessionHosts = () => registry.allHosts();
  // Per-session panel profile changes refresh only that session's host loadout.
  refreshSessionLoadout = (sessionId, profileId) => {
    const targetId = String(sessionId ?? "");
    if (!targetId) return;
    for (const host of allSessionHosts()) {
      if (!host.session) continue;
      if (host.describeCurrent?.()?.id !== targetId) continue;
      Promise.resolve(host.refreshToolLoadout(profileId)).catch((error) => {
        console.warn(`[agent] tool loadout refresh failed for ${targetId}:`, error?.message ?? error);
      });
    }
  };
  activityCenter = new ActivityCenter({
    file: configPath("activity.json"),
    foreground: id => Boolean(mainWindow?.isFocused() && mainWindow?.isVisible()
      && modeController.snapshot().host?.describeCurrent()?.id === id),
    describe: id => {
      const host = allSessionHosts().find(candidate => candidate.describeCurrent()?.id === id);
      if (host) return { ...host.describeCurrent(), mode: "prep" };
      const stored = sessionDescriptions.get(id);
      return stored ? { ...stored, mode: "prep", sourceMode: stored.sourceMode ?? stored.mode } : null;
    },
    emit: event => {
      sendToRenderer(event);
      if (event.type === "activity_update") desktopNotifications?.reconcile(event.summary?.sessionId);
      if (event.type === "activity_removed") desktopNotifications?.reconcile(event.sessionId);
    },
    notify: notice => {
      sendToRenderer({ type: "activity_notice", notice });
      desktopNotifications?.deliver(notice);
    },
    log: console.error,
  });
  try { await reconciler.run(); } catch (error) { console.error("[startup] conversation reconciliation failed", error.message); }
  desktopNotifications = new DesktopNotifications({ file: configPath("notifications.json"),
    supported: () => Notification.isSupported(),
    foreground: () => Boolean(mainWindow && !mainWindow.isDestroyed() && mainWindow.isFocused() && mainWindow.isVisible() && !mainWindow.isMinimized()),
    currentSession: () => registry.activeHost?.describeCurrent()?.id ?? null,
    emit: sendToRenderer,
    create: options => new Notification({ ...options, icon: ARCANE_APP_ICON }),
    lookup: id => activityCenter.get(id),
    text: kind => {
      const key = { completed: "chat.task.completed", failed: "chat.task.failed", waiting_user: "chat.task.waitingUser" }[kind];
      return globalThis.ARCANE_MESSAGES[resolveLocale()][key];
    },
    activate: () => restoreMainWindow(),
    log: console.error,
  });
  async function bindSessionForPet(sessionId) {
    const { row, host } = await navigationTarget(sessionId);
    if (host.deleting || host.retired) return { ok: false, code: "SESSION_DELETING" };
    const selection = ++registry.selection;
    const selected = await registry.select(row.path, false, selection);
    if (selection !== registry.selection || selected !== host) return { ok: false, code: "STALE_MODE_CONTEXT" };
    modeController.activate(selected);
    scheduler.setActiveSession(sessionId);
    await browserAdapter.activateSession(sessionId);
    selected.emit({ type: "session_switched", ...activityHostPayload(selected), cwd: prepDisplayCwd(selected), ...modeController.publicSnapshot() });
    return { ok: true, sessionId };
  }

  petIntegration = createPetIntegration({
    electron: { BrowserWindow, screen, Menu, dialog },
    ipcMain,
    uiFile: configPath("ui.json"),
    petHtmlPath: path.join(__dirname, "..", "renderer", "pet.html"),
    preloadPath: path.join(__dirname, "preload-pet.cjs"),
    isDev,
    rawEmitMain: sendChatEvent,
    getMainWindow: () => mainWindow,
    restoreMainWindow,
    captureMainWindow: () => ({
      normalBounds: mainWindow?.getNormalBounds?.() ?? null,
      maximized: mainWindow?.isMaximized?.() ?? false,
      fullScreen: mainWindow?.isFullScreen?.() ?? false,
      chatWidthPx,
    }),
    restoreMainWindowScene: scene => {
      if (!mainWindow || mainWindow.isDestroyed()) return;
      if (Number.isFinite(scene?.chatWidthPx)) chatWidthPx = scene.chatWidthPx;
      if (scene?.maximized && !mainWindow.isMaximized()) mainWindow.maximize();
      if (!scene?.maximized && mainWindow.isMaximized()) mainWindow.unmaximize();
      if (!scene?.maximized && scene?.normalBounds) mainWindow.setBounds(scene.normalBounds);
      if (Boolean(scene?.fullScreen) !== mainWindow.isFullScreen()) mainWindow.setFullScreen(Boolean(scene?.fullScreen));
      layoutViews();
    },
    setChatWidthPx: px => { if (Number.isFinite(px)) chatWidthPx = px; layoutViews(); },
    registry,
    unifiedController: modeController,
    scheduler,
    findHost: async sessionId => (await navigationTarget(sessionId)).host,
    getExpectedGeneration: host => modeController.snapshot().host === host ? modeController.snapshot().generation : null,
    bindSession: bindSessionForPet,
    locateInMainChat: async (sessionId, notice) => {
      const bound = await bindSessionForPet(sessionId);
      if (!bound.ok) return bound;
      restoreMainWindow();
      sendToRenderer({ type: "notification_target", sessionId, notice, target: notice?.target ?? null });
      return { ok: true, sessionId };
    },
    browserSessions: browserAdapter.manager,
    projector: browserAdapter.projector,
    activityCenter,
    desktopNotifications,
    setPetLayoutMode: ({ active, sessionId }) => {
      petLayoutSessionId = active ? sessionId : null;
      layoutViews();
    },
    resolveLocale,
    errorText: key => err(key),
    getMenuLabels: () => {
      const dict = globalThis.ARCANE_MESSAGES[resolveLocale()];
      return { expand: dict["pet.menu.expand"], bubble: dict["pet.menu.bubble"], dnd: dict["pet.menu.dnd"], exit: dict["pet.menu.exit"] };
    },
    applyTheme: theme => {
      if (mainWindow && !mainWindow.isDestroyed()) {
        mainWindow.setBackgroundColor(theme === "light" ? "#eae3d0" : "#16130f");
        syncTitleBarOverlay();
      }
      browserAdapter?.setTheme(theme);
    },
    applyLocale: resolved => browserAdapter?.setLocale(resolved),
  });
  rendererEventSink = petIntegration.routeEvent;
  petIntegration.attachToggleHotkey(mainWindow.webContents);
  ipcMain.handle("pet:toggle", event => isTrustedChatIpc(event)
    ? petIntegration.toggle("topbar") : { ok: false, code: "UNTRUSTED_CALLER" });

  ipcMain.handle("notifications:get", event => isTrustedChatIpc(event) ? { ok: true, ...desktopNotifications.status() } : { ok: false });
  ipcMain.handle("notifications:set", (event, enabled) => isTrustedChatIpc(event) ? desktopNotifications.setEnabled(enabled) : { ok: false });
  ipcMain.handle("notifications:take-target", event => isTrustedChatIpc(event) ? desktopNotifications.takeTarget() : null);
  ipcMain.handle("notifications:click-toast", (event, id) => isTrustedChatIpc(event)
    ? desktopNotifications.clickToast(id) : { ok: false, code: "UNTRUSTED_CALLER" });
  ipcMain.handle("notifications:dismiss-toast", (event, id) => {
    if (!isTrustedChatIpc(event)) return { ok: false, code: "UNTRUSTED_CALLER" };
    desktopNotifications.dismissToast(id);
    return { ok: true };
  });
  ipcMain.handle("notifications:requeue-target", (event, target) => isTrustedChatIpc(event)
    ? { ok: desktopNotifications.requeueTarget(target) } : { ok: false, code: "UNTRUSTED_CALLER" });
  // 应用内更新（auto-update-design §5.2）：check/download/install 全显式，渲染层刷新后
  // 用 update:state 拉快照，不依赖事件时序。未启用（dev/禁用环境变量）时一律空响应。
  const updateUnavailable = { ok: false, code: "UPDATER_DISABLED" };
  ipcMain.handle("update:check", async (event) => {
    if (!isTrustedChatIpc(event)) return { ok: false };
    if (!appUpdater) return updateUnavailable;
    return { ok: true, state: await appUpdater.check() };
  });
  ipcMain.handle("update:download", async (event) => {
    if (!isTrustedChatIpc(event)) return { ok: false };
    if (!appUpdater) return updateUnavailable;
    return { ok: true, state: await appUpdater.download() };
  });
  ipcMain.handle("update:install", (event) => {
    if (!isTrustedChatIpc(event)) return { ok: false };
    if (!appUpdater) return updateUnavailable;
    // 仅在真正进入安装前置位（install 内部有 ready 守卫）：避免误置位后
    // 普通关窗不再收进托盘。置位后无法撤回——quitAndInstall 没有取消语义。
    if (appUpdater.snapshot().status === "ready") updateInstallRequested = true;
    return { ok: true, state: appUpdater.install() };
  });
  ipcMain.handle("update:state", event => isTrustedChatIpc(event)
    ? (appUpdater ? { ok: true, state: appUpdater.snapshot() } : { ok: true, state: { status: "disabled", currentVersion: app.getVersion() } })
    : { ok: false });
  // Region 派生的对外链接（官网/社区支持）：renderer 不持有任何硬编码域名。
  ipcMain.handle("app:links", event => isTrustedChatIpc(event)
    ? { ok: true, region: REGION.region, websiteUrl: REGION.websiteUrl, supportLinks: REGION.supportLinks }
    : { ok: false });
  ipcMain.handle("activity:snapshot", event => {
    if (!isTrustedChatIpc(event)) return { ok: false, code: "UNTRUSTED_CALLER" };
    return { ok: true, ...activityCenter.snapshot() };
  });
  ipcMain.handle("activity:opened", (event, sessionId) => {
    if (!isTrustedChatIpc(event)) return { ok: false, code: "UNTRUSTED_CALLER" };
    if (typeof sessionId !== "string") return { ok: false, code: "INVALID_REQUEST" };
    return activityCenter.opened(sessionId);
  });

  function staleModeResponse() {
    const context = modeController.snapshot();
    return {
      ok: false,
      code: "STALE_MODE_CONTEXT",
      error: err("err.mode.staleContext"),
      ...modeController.publicSnapshot(context),
    };
  }

  async function validateModeRequest(request) {
    try {
      await modeController.ensureStarted();
      const validation = /** @type {any} */ (modeController.validateRequest(request));
      if (!validation.ok) {
        const key = validation.code === "INVALID_MODE_CONTEXT" ? "err.mode.invalidContext" : "err.mode.staleContext";
        return { ...validation, error: err(key) };
      }
      if (!request?.sessionId) return validation;
      const { host } = await navigationTarget(request.sessionId);
      if (host.deleting) return { ok: false, code: "SESSION_DELETING", error: "Session is being deleted" };
      if (host.retired) return { ok: false, code: "SESSION_RETIRED", error: "Session is no longer available" };
      return { ok: true, context: { mode: "prep", generation: modeController.snapshot().generation, host } };
    } catch (error) {
      return { ok: false, code: error.code ?? "SESSION_LOAD_FAILED", error: error.message };
    }
  }

  function activityHostPayload(host, historyQuery = undefined) {
    const payload = host.currentPayload(historyQuery);
    activityCenter.reconcile(payload, host.profile.mode);
    return payload;
  }

  async function currentModePayload() {
    const context = await modeController.readySnapshot();
    return {
      ...activityHostPayload(context.host),
      ...modeController.publicSnapshot(context),
      busy: context.host.busy,
      // UI 只展示真实项目目录;未选时给 undefined,渲染层出"选择目录"虚线 CTA
      cwd: context.mode === "prep" ? prepDisplayCwd(context.host) : undefined,
      worldInfo: browserAdapter.worldInfoFor(context.host?.describeCurrent?.()?.id ?? null),
      panel: browserAdapter.projector.snapshotFor(context.host.describeCurrent().id),
      browser: browserAdapter.manager.snapshot(context.host.describeCurrent().id),
    };
  }

  Object.defineProperty(globalThis, "__arcaneAgentHost", { get: () => registry.activeHost });
  globalThis.__arcaneHosts = { prep: registry };

  ipcMain.handle("mode:get", event => isTrustedChatIpc(event)
    ? modeController.publicSnapshot() : { ok: false, code: "UNTRUSTED_CALLER" });
  ipcMain.handle("mode:set", async event => {
    if (!isTrustedChatIpc(event)) return { ok: false, code: "UNTRUSTED_CALLER" };
    try {
      return { ok: true, ...await currentModePayload(), requestedMode: "prep", stale: false };
    } catch (error) {
      return { ok: false, error: errorToIpc(error), ...modeController.publicSnapshot() };
    }
  });

  // ---- 备团:工作目录 ----
  ipcMain.handle("prep:get-dir", event => isTrustedChatIpc(event)
    ? { cwd: prepUiCwd() } : { ok: false, code: "UNTRUSTED_CALLER" });
  ipcMain.handle("prep:choose-dir", async (event, request) => {
    if (!isTrustedChatIpc(event)) return { ok: false, code: "UNTRUSTED_CALLER" };
    const validated = await validateModeRequest(request);
    if (!validated.ok || validated.context.mode !== "prep") return staleModeResponse();
    const context = validated.context;
    if (!modeController.matches(context)) return staleModeResponse();
    const picked = await dialog.showOpenDialog(mainWindow, { properties: ["openDirectory"] });
    if (picked.canceled || picked.filePaths.length === 0) return { ok: false, canceled: true };
    if (!modeController.matches(context)) return staleModeResponse();
    let cwd;
    try {
      cwd = prepStore.setCwd(picked.filePaths[0]);
    } catch (error) {
      return { ok: false, error: errorToIpc(error), ...modeController.publicSnapshot(context) };
    }
    const selection = ++registry.selection;
    const nextHost = await registry.select(null, true, selection);
    if (selection !== registry.selection || !nextHost) return staleModeResponse();
    modeController.activate(nextHost);
    // 事件必须带 cwd:渲染层 installSnapshot 会按事件重置 chip,不带就被清成"选择备团目录"
    nextHost.emit({ type: "session_switched", ...activityHostPayload(nextHost), cwd: prepDisplayCwd(nextHost), ...modeController.publicSnapshot() });
    return { ok: true, cwd, ...modeController.publicSnapshot(context) };
  });
  // 工作区下拉(kimi web 式"最近的文件夹"):不换系统对话框,直接切到传入目录;
  // 与 choose-dir 同一语义——setCwd 持久化 + 起新空会话。内部 fallback 目录拒绝冒充用户项目。
  ipcMain.handle("prep:set-dir", async (event, request) => {
    if (!isTrustedChatIpc(event)) return { ok: false, code: "UNTRUSTED_CALLER" };
    const validated = await validateModeRequest(request);
    if (!validated.ok || validated.context.mode !== "prep") return staleModeResponse();
    const context = validated.context;
    if (!modeController.matches(context)) return staleModeResponse();
    const dir = String(request?.path ?? "").trim();
    try {
      if (!path.isAbsolute(dir) || !statSync(dir).isDirectory()) throw new Error("Project directory is unavailable");
    } catch (error) {
      return { ok: false, code: "PROJECT_UNAVAILABLE", error: error.message };
    }
    if (path.resolve(dir) === prepFallbackResolved) {
      return { ok: false, code: "PREP_FALLBACK_DIR", error: "Internal workspace is not a project directory" };
    }
    let cwd;
    try {
      cwd = prepStore.setCwd(dir);
    } catch (error) {
      return { ok: false, error: errorToIpc(error), ...modeController.publicSnapshot(context) };
    }
    const selection = ++registry.selection;
    const nextHost = await registry.select(null, true, selection);
    if (selection !== registry.selection || !nextHost) return staleModeResponse();
    modeController.activate(nextHost);
    nextHost.emit({ type: "session_switched", ...activityHostPayload(nextHost), cwd: prepDisplayCwd(nextHost), ...modeController.publicSnapshot() });
    return { ok: true, cwd, ...modeController.publicSnapshot(context) };
  });

  // Navigation spans modes; commands resolve an owned session rather than the selected view.
  async function navigationRows() {
    const internalWorkspaces = new Set([prepFallbackResolved, path.resolve(combatWorkspace)]);
    return (await registry.listSessions()).map(row => ({
      ...row,
      mode: "prep",
      sourceMode: row.sourceMode ?? row.mode,
      projectKey: projectKey(row.cwd),
      internal: typeof row.cwd === "string" && internalWorkspaces.has(path.resolve(row.cwd)),
      activity: activityCenter.get(row.id),
    }));
  }
  async function navigationTarget(id) {
    const row = (await navigationRows()).find(row => row.id === id);
    if (!row) throw Object.assign(new Error("Session not found"), { code: "SESSION_NOT_FOUND" });
    if (!registry.get(id)) await registry.select(row.path, false, -1);
    const host = registry.get(id);
    if (!host) throw Object.assign(new Error("Session not found"), { code: "SESSION_NOT_FOUND" });
    return { row, registry, host };
  }
  ipcMain.handle("sessions:navigation", async event => {
    if (!isTrustedChatIpc(event)) return { ok: false, code: "UNTRUSTED_CALLER" };
    try { return { ok: true, sessions: await navigationRows(), warning: navigation.error, storageErrors: registry.storageErrors?.() ?? [] }; }
    catch (error) { return { ok: false, code: error.code, error: error.message }; }
  });
  for (const [channel, action] of [["setPinned", "pin"], ["rename", "rename"], ["archive", "archive"], ["restore", "restore"]]) {
    ipcMain.handle("sessions:" + channel, async (event, request) => {
      if (!isTrustedChatIpc(event)) return { ok: false, code: "UNTRUSTED_CALLER" };
      try {
        const { row, host } = await navigationTarget(request?.sessionId);
        const metadata = navigation.mutate(row.id, action, action === "pin" ? request.pinned : request.title, host);
        return { ok: true, sessionId: row.id, metadata };
      } catch (error) { return { ok: false, code: error.code ?? "NAVIGATION_FAILED", error: error.message }; }
    });
  }
  ipcMain.handle("sessions:deleteArchived", async (event, request) => {
    if (!isTrustedChatIpc(event)) return { ok: false, code: "UNTRUSTED_CALLER" };
    try {
      const { row, registry } = await navigationTarget(request?.sessionId);
      if (navigation.get(row.id).archivedAt == null) {
        return { ok: false, code: "SESSION_NOT_ARCHIVED", error: err("navigation.archiveBeforeDelete") };
      }
      const result = await registry.deleteSession(row.path);
      if (result?.ok) {
        await browserAdapter.deleteSession(row.id, "deleted");
        await petIntegration?.handleSessionDeleted(row.id);
      }
      return result;
    } catch (error) { return { ok: false, code: error.code ?? "SESSION_DELETE_FAILED", error: error.message }; }
  });
  ipcMain.handle("sessions:fork", async (event, request) => {
    if (!isTrustedChatIpc(event)) return { ok: false, code: "UNTRUSTED_CALLER" };
    try {
      const title = typeof request?.title === "string" ? request.title.trim() : "";
      if (title.length > 200) throw Object.assign(new Error("Use a title between 1 and 200 characters"), { code: "INVALID_TITLE" });
      const { row, host } = await navigationTarget(request?.sessionId);
      if (row.archivedAt != null) throw Object.assign(new Error("Restore the session before forking it"), { code: "SESSION_ARCHIVED" });
      const forked = await host.fork();
      const metadata = { ...(title ? { customTitle: title } : {}), ...(row.selectedModel ? { selectedModel: row.selectedModel } : {}) };
      if (Object.keys(metadata).length) navigation.patch(forked.id, metadata);
      return { ok: true, sessionId: forked.id, path: forked.path };
    } catch (error) { return { ok: false, code: error.code ?? "SESSION_FORK_FAILED", error: error.message }; }
  });

  // ---- 会话管理（统一 registry；历史来源仅用于读取和存储校验） ----
  ipcMain.handle("sessions:list", async (event, request) => {
    if (!isTrustedChatIpc(event)) return { ok: false, code: "UNTRUSTED_CALLER" };
    const validated = await validateModeRequest(request);
    if (!validated.ok) return validated;
    const context = validated.context;
    const list = await registry.listSessions();
    return {
      ok: true,
      ...modeController.publicSnapshot(context),
      sessions: list.map(row => ({ ...row, activity: activityCenter.get(row.id) })),
    };
  });
  ipcMain.handle("sessions:current", async event => {
    if (!isTrustedChatIpc(event)) return { ok: false, code: "UNTRUSTED_CALLER" };
    return currentModePayload();
  });
  ipcMain.handle("sessions:snapshot", async (event, sessionId, historyQuery) => {
    if (!isTrustedChatIpc(event)) return { ok: false, code: "UNTRUSTED_CALLER" };
    try {
      const { host } = await navigationTarget(sessionId);
      if (host.deleting || host.retired) return { ok: false, code: "SESSION_DELETING" };
      return { ok: true, ...activityHostPayload(host, historyQuery), mode: "prep", cwd: prepDisplayCwd(host),
        panel: browserAdapter.projector.snapshotFor(sessionId), browser: browserAdapter.manager.snapshot(sessionId) };
    } catch (error) { return { ok: false, code: error.code ?? "HISTORY_LOAD_FAILED", error: error.message }; }
  });
  ipcMain.handle("sessions:identities", async event => {
    if (!isTrustedChatIpc(event)) return { ok: false };
    try { return { ok: true, sessionIds: (await listDiskSessions()).sessions.map(row => row.id) }; }
    catch (error) { return { ok: false, error: error.message }; }
  });
  ipcMain.handle("sessions:new", async (event, request) => {
    if (!isTrustedChatIpc(event)) return { ok: false, code: "UNTRUSTED_CALLER" };
    const validated = await validateModeRequest(request);
    if (!validated.ok) return validated;
    const selection = ++registry.selection;
    let directory;
    if (request?.cwd != null) {
      directory = String(request.cwd);
      try { if (!path.isAbsolute(directory) || !statSync(directory).isDirectory()) throw new Error("Project directory is unavailable"); }
      catch (error) { return { ok: false, code: "PROJECT_UNAVAILABLE", error: error.message }; }
    }
    let nextHost;
    try {
      nextHost = await registry.select(null, true, selection, directory);
      if (selection !== registry.selection) return staleModeResponse();
      return { ok: true, ...activityHostPayload(nextHost), cwd: prepDisplayCwd(nextHost), ...modeController.publicSnapshot(),
        panel: browserAdapter.projector.snapshotFor(nextHost.describeCurrent().id), browser: browserAdapter.manager.snapshot(nextHost.describeCurrent().id) };
    } catch (error) {
      return { ok: false, code: error.code ?? "SESSION_CREATE_FAILED", error: error.message };
    }
  });
  ipcMain.handle("sessions:open", async (event, request) => {
    if (!isTrustedChatIpc(event)) return { ok: false, code: "UNTRUSTED_CALLER" };
    const validated = await validateModeRequest(request);
    if (!validated.ok) return validated;
    const selection = ++registry.selection;

    try {
      const { row } = await navigationTarget(request?.sessionId);
      if (path.resolve(row.path) !== path.resolve(String(request?.path ?? ""))) {
        return { ok: false, code: "SESSION_PATH_MISMATCH", error: "Session path does not belong to this conversation" };
      }
      const nextHost = await registry.select(row.path, false, selection);
      if (selection !== registry.selection) return staleModeResponse();
      return { ok: true, ...activityHostPayload(nextHost), cwd: prepDisplayCwd(nextHost), ...modeController.publicSnapshot(),
        panel: browserAdapter.projector.snapshotFor(nextHost.describeCurrent().id), browser: browserAdapter.manager.snapshot(nextHost.describeCurrent().id) };
    } catch (error) { return { ok: false, code: error.code ?? "SESSION_OPEN_FAILED", error: error.message }; }
  });
  ipcMain.handle("sessions:delete", async (event, request) => {
    if (!isTrustedChatIpc(event)) return { ok: false, code: "UNTRUSTED_CALLER" };
    const validated = await validateModeRequest(request);
    if (!validated.ok) return validated;
    try {
      const { row, host } = await navigationTarget(request?.sessionId);
      if (path.resolve(row.path) !== path.resolve(String(request?.path ?? ""))) {
        return { ok: false, code: "SESSION_PATH_MISMATCH", error: "Session path does not belong to this conversation" };
      }
      if (navigation.get(row.id).archivedAt == null && (host.busy || host.operations)) {
        return { ok: false, code: "SESSION_NOT_ARCHIVED", error: err("navigation.archiveBeforeDelete") };
      }
      const result = await registry.deleteSession(row.path);
      if (result?.ok) {
        await browserAdapter.deleteSession(row.id, "deleted");
        await petIntegration?.handleSessionDeleted(row.id);
      }
      return result;
    } catch (error) { return { ok: false, code: error.code ?? "SESSION_DELETE_FAILED", error: error.message }; }
  });

  // ---- 设置:LLM provider 管理 + 默认模型(默认只影响新会话;会话内切换走 chat:set-model) ----
  ipcMain.handle("settings:get", async (event) => {
    if (!isTrustedChatIpc(event)) return { providers: [], defaultModel: null, models: [] };
    const settings = providerStore.toPublic();
    const { host } = await modeController.readySnapshot();
    const models = await host.listModels();
    const known = new Set(models.map((model) => model.label));
    // Pi only reports models with usable auth. Settings must still show an unconfigured
    // Arcane Spark so a first-run user can select it and reach its Key field.
    for (const provider of settings.providers) {
      for (const model of provider.models) {
        const label = `${provider.id}/${model.id}`;
        if (known.has(label)) continue;
        models.push({ providerId: provider.id, modelId: model.id, label, name: model.name ?? model.id });
        known.add(label);
      }
    }
    return { ...settings, models };
  });
  ipcMain.handle("settings:model-access", async (event, request) => {
    if (!isTrustedChatIpc(event)) return { missingKey: null };
    const validated = await validateModeRequest(request);
    if (!validated.ok) return { ...validated, missingKey: null };
    const model = validated.context.host.currentModelRef();
    return { model, missingKey: validated.context.host.missingApiKeyForCurrentModel() };
  });

  // Saving credentials can activate a model already selected by a session;
  // it cannot assign the global default to an existing empty conversation.
  async function activateSelectedModels(providerId) {
    const results = await Promise.all(
      allSessionHosts().map(async (host) => {
        const selected = host.currentModelRef();
        if (host.busy || selected?.providerId !== providerId) return { ok: true, skipped: true };
        return host.setCurrentModel(selected.providerId, selected.modelId);
      }),
    );
    return results.find((result) => !result?.ok) ?? { ok: true };
  }

  /** 删除 provider 后的定向回退:只切"正在用被删 provider"或"尚无模型"的会话。 */
  async function fallbackSessionsOffProvider(providerId) {
    const fallback = providerStore.effectiveModel();
    if (!fallback) return { ok: true };
    const results = await Promise.all(
      allSessionHosts().map(async (host) => {
        const sessionModel = host.session?.model;
        if (sessionModel && host.currentModelRef()?.providerId !== providerId) {
          return { ok: true, skipped: true };
        }
        return host.setCurrentModel(fallback.providerId, fallback.modelId);
      }),
    );
    return results.find((result) => !result?.ok) ?? { ok: true };
  }

  ipcMain.handle("settings:save-provider", async (event, input) => {
    if (!isTrustedChatIpc(event)) return { ok: false, error: err("err.provider.untrustedRequest") };
    const result = providerStore.upsertProvider(input ?? {});
    if (result.ok) {
      for (const host of allSessionHosts()) {
        if (host.modelRuntime) providerStore.applyToRuntime(host.modelRuntime);
      }
      const providerId = String(input?.id ?? "").trim();
      const activated = await activateSelectedModels(providerId);
      if (!activated.ok) return { ...activated, saved: true };
    }
    return result;
  });
  ipcMain.handle("settings:delete-provider", async (event, id) => {
    if (!isTrustedChatIpc(event)) return { ok: false, error: err("err.provider.untrustedRequest") };
    const providerId = String(id ?? "");
    const result = providerStore.removeProvider(providerId);
    if (result.ok) {
      const switched = await fallbackSessionsOffProvider(providerId);
      if (!switched.ok) return { ...switched, deleted: true };
    }
    return result;
  });
  ipcMain.handle("settings:default-model", async (event, pref) => {
    if (!isTrustedChatIpc(event)) return { ok: false, error: err("err.provider.untrustedRequest") };
    const pid = String(pref?.providerId ?? "");
    const mid = String(pref?.modelId ?? "");
    const selection = pid && mid ? { providerId: pid, modelId: mid } : null;
    const target = providerStore.modelForSelection(selection);
    if (!target) return { ok: false, error: "no default model available" };
    providerStore.setDefaultModel(pid, mid);
    return { ok: true, model: target };
  });

  // 会话内模型切换(输入框旁的选择器):只作用于当前模式的当前会话,
  // model_change 落进该会话自己的 JSONL;不影响其他会话,也不改全局默认。
  ipcMain.handle("chat:set-model", async (event, request) => {
    if (!isTrustedChatIpc(event)) return { ok: false, error: err("err.provider.untrustedRequest") };
    const validated = await validateModeRequest(request);
    if (!validated.ok) return validated;
    const providerId = String(request?.providerId ?? "");
    const modelId = String(request?.modelId ?? "");
    if (!providerId || !modelId) return { ok: false, error: "invalid model selection" };
    const result = await validated.context.host.setCurrentModel(providerId, modelId);
    if (!result?.ok) return { ...result, ...modeController.publicSnapshot(validated.context) };
    return { ...result, model: { providerId, modelId }, ...modeController.publicSnapshot(validated.context) };
  });
  // ---- 隐私:正式版首次明确选择 + 设置页随时撤回 ----
  const unavailableTelemetryStatus = () => ({
    available: false,
    userControllable: false,
    enabled: false,
    decided: false,
    recording: false,
    mode: "unavailable",
  });
  ipcMain.handle("telemetry:consent-get", (event) => {
    if (!isTrustedChatIpc(event)) return unavailableTelemetryStatus();
    try {
      return telemetry?.consentStatus() ?? unavailableTelemetryStatus();
    } catch {
      return unavailableTelemetryStatus();
    }
  });
  ipcMain.handle("telemetry:consent-set", async (event, enabled) => {
    if (!isTrustedChatIpc(event)) {
      return { ok: false, reason: "untrusted", status: unavailableTelemetryStatus() };
    }
    try {
      const before = telemetry?.consentStatus() ?? unavailableTelemetryStatus();
      if (!telemetry || !before.userControllable) {
        return { ok: false, reason: "not-controllable", status: before };
      }
      if (enabled === true) await telemetry.consentEnabled();
      else if (enabled === false) await telemetry.consentDisabled();
      else return { ok: false, reason: "invalid-choice", status: before };
      return { ok: true, status: telemetry.consentStatus() };
    } catch (error) {
      console.log("[telemetry] consent change failed:", error?.message ?? error);
      let status = unavailableTelemetryStatus();
      try {
        status = telemetry?.consentStatus() ?? status;
      } catch {
        /* status fallback stays privacy-safe */
      }
      return { ok: false, reason: "persist-failed", status };
    }
  });
  // ---- 网站权限:只接受本地 Chat 主 frame 的响应与设置操作 ----
  ipcMain.handle("permissions:respond", async (event, payload) => {
    if (!isTrustedChatIpc(event)) return { ok: false, error: "untrusted permission response" };
    const decision = payload?.decision;
    const pending = webPermissionPolicy.pendingInfo(payload?.requestId);
    if (process.platform === "darwin" && pending?.permission === "media" &&
        (decision === "allow-session" || decision === "allow-persist")) {
      for (const mediaType of pending.mediaTypes) {
        const systemType = mediaType === "video" ? "camera" : "microphone";
        try {
          const status = systemPreferences.getMediaAccessStatus(systemType);
          if (status !== "granted" && !(await systemPreferences.askForMediaAccess(systemType))) {
            webPermissionPolicy.respond(payload?.requestId, "deny");
            return { ok: false, error: err("err.permission.systemDenied", { media: mediaType }) };
          }
        } catch (error) {
          webPermissionPolicy.respond(payload?.requestId, "deny");
          return { ok: false, error: error.message };
        }
      }
    }
    return webPermissionPolicy.respond(payload?.requestId, decision);
  });
  ipcMain.handle("permissions:list", (event) => {
    if (!isTrustedChatIpc(event)) return [];
    return webPermissionPolicy.listPersisted();
  });
  ipcMain.handle("permissions:revoke", (event, payload) => {
    if (!isTrustedChatIpc(event)) return { ok: false, error: "untrusted permission change" };
    return webPermissionPolicy.revoke(payload?.origin, payload?.key);
  });
  ipcMain.handle("permissions:clear", (event, origin) => {
    if (!isTrustedChatIpc(event)) return { ok: false, error: "untrusted permission change" };
    return webPermissionPolicy.clearOrigin(origin);
  });
  ipcMain.handle("display-source:respond", (event, payload) => {
    if (!isTrustedChatIpc(event)) return { ok: false, error: "untrusted display response" };
    return displayMediaController.respond(payload?.requestId, payload?.sourceId, payload?.includeAudio);
  });
  // provider 预设目录(设置页"模板"下拉)与 GET /models 拉取。
  // 拉取时 apiKey 留空或打码值("••••xxxx")= 仅在 credential target 不变时复用已保存 key。
  ipcMain.handle("providers:catalog", (event) => isTrustedChatIpc(event) ? listPresets() : []);
  ipcMain.handle("providers:fetch-models", (event, input) => {
    if (!isTrustedChatIpc(event)) return { ok: false, error: err("err.provider.untrustedRequest") };
    const api = String(input?.api ?? "openai-completions");
    if (api !== "openai-completions") {
      return { ok: false, error: err("err.fetch.apiUnsupported") };
    }
    const credential = providerStore.resolveCredentialForRequest(input);
    if (!credential.ok || !("apiKey" in credential)) return credential;
    return fetchModels({ baseUrl: credential.baseUrl, apiKey: credential.apiKey });
  });
  ipcMain.handle("app:open-arcane-website", async () => {
    await shell.openExternal(ARCANE_WEBSITE_URL);
    return { ok: true };
  });
  ipcMain.handle("app:get-version", () => app.getVersion());

  // ---- 联网搜索(PRD prep-web-search):配置保存;无 consent 流程——启用即知情 ----
  // spark 模式与语音同源:复用内置 arcane-spark provider 的凭据。
  const arcaneSparkForSearch = () => providerStore.credentialForProvider("arcane-spark");
  // 用户自己的 DeepSeek 聊天 key(模型页配置):与 tools/search 同 origin,自动复用。
  const ownChatKeysForSearch = () => ({
    deepseek: providerStore.credentialForHost(DEEPSEEK_SEARCH_HOST),
  });
  ipcMain.handle("search:get-config", (event) => {
    if (!isTrustedChatIpc(event)) return null;
    return searchStore.toPublic(arcaneSparkForSearch(), ownChatKeysForSearch());
  });
  ipcMain.handle("search:save-config", (event, input) => {
    if (!isTrustedChatIpc(event)) return { ok: false, error: err("err.provider.untrustedRequest") };
    return searchStore.update(input ?? {}, arcaneSparkForSearch());
  });

  // ---- 语音输入:ASR 配置 + 识别(智谱直连 / Arcane 中转,上游都是 GLM-ASR-2512) ----
  // 单 Key:relay 模式默认复用内置 arcane-spark provider 的 Key/地址(方案文档第 9 节)
  const arcaneSparkForVoice = () => {
    return providerStore.credentialForProvider("arcane-spark");
  };
  ipcMain.handle("voice:get-config", (event) => {
    if (!isTrustedChatIpc(event)) return null;
    return voiceStore.toPublic(arcaneSparkForVoice());
  });
  ipcMain.handle("voice:save-config", (event, input) => {
    if (!isTrustedChatIpc(event)) return { ok: false, error: err("err.provider.untrustedRequest") };
    return voiceStore.update(input ?? {}, arcaneSparkForVoice());
  });
  // macOS 麦克风要系统级授权:首次录音前调用,未授权则向系统申请;
  // 被拒时返回 false,renderer 提示用户去系统设置开。Windows/Linux 恒 true。
  ipcMain.handle("voice:ensure-mic", async (event) => {
    if (!isTrustedChatIpc(event)) return { ok: false, error: err("err.provider.untrustedRequest") };
    if (process.platform !== "darwin") return { ok: true };
    if (systemPreferences.getMediaAccessStatus("microphone") === "granted") return { ok: true };
    const granted = await systemPreferences.askForMediaAccess("microphone");
    return granted
      ? { ok: true }
      : { ok: false, error: err("err.voice.micDenied") };
  });
  ipcMain.handle("voice:transcribe", async (event, wav) => {
    if (!isTrustedChatIpc(event)) return { ok: false, error: err("err.provider.untrustedRequest") };
    const spark = arcaneSparkForVoice();
    if (!voiceStore.usable(spark)) {
      return { ok: false, error: err("err.voice.notUsable") };
    }
    const buffer = Buffer.isBuffer(wav) ? wav : Buffer.from(wav ?? new ArrayBuffer(0));
    if (buffer.length < 1000) return { ok: false, error: err("err.voice.tooShort") };
    if (buffer.length > 25 * 1024 * 1024) return { ok: false, error: err("err.voice.tooLarge") };
    const credentials = voiceStore.credentialForUse(spark);
    const effective = voiceStore.effective();
    try {
      const result = await transcribe({
        provider: voiceStore.data.provider,
        apiKey: credentials.apiKey,
        baseUrl: credentials.baseUrl,
        wavBuffer: buffer,
        prompt: effective.prompt,
        hotwords: effective.hotwords,
      });
      return { ok: true, text: result.text, latency: result.latency };
    } catch (error) {
      return { ok: false, error: errorToIpc(error) };
    }
  });

  // slash 命令:pi 原生展开 /skill:name 与 prompt 模板(session.prompt 内建),
  // 这里补两件 pi SDK 不管的事——列举候选(给输入框弹窗)与 app 级命令(/compact)。
  // TUI 的 BUILTIN_SLASH_COMMANDS 是终端 UI 命令,SDK 模式不生效,不往这里搬。
  const APP_SLASH_COMMANDS = [
    // 描述/提示是 UI 文案:传字典 key,渲染层按当前语言解析
    { name: "compact", descriptionKey: "slashCmd.compact.desc", argumentHintKey: "slashCmd.compact.hint" },
  ];
  ipcMain.handle("slash:list", async (event, request) => {
    if (!isTrustedChatIpc(event)) return { ok: false, code: "UNTRUSTED_CALLER" };
    const validated = await validateModeRequest(request);
    if (!validated.ok) return validated;
    const context = validated.context;
    const { skills, templates } = context.host.listSlashCommands();
    return {
      ok: true,
      ...modeController.publicSnapshot(context),
      commands: APP_SLASH_COMMANDS,
      skills,
      templates,
    };
  });

  // 图片附件:数量/类型/大小白名单(base64 字符数 ≈ 字节数 * 4/3)
  const IMAGE_MIME_EXT = { "image/png": "png", "image/jpeg": "jpg", "image/webp": "webp", "image/gif": "gif" };
  const MAX_IMAGES = 6;
  const MAX_IMAGE_B64 = 2 * 1024 * 1024; // 与 renderer 单图上限一致；总请求适配 16MB 网关合同
  function sanitizeImages(raw) {
    if (!Array.isArray(raw)) return [];
    const out = [];
    for (const item of raw.slice(0, MAX_IMAGES)) {
      const mime = String(item?.mimeType ?? "");
      const data = String(item?.data ?? "");
      if (!IMAGE_MIME_EXT[mime] || !data || data.length > MAX_IMAGE_B64) continue;
      out.push({ type: "image", data, mimeType: mime });
    }
    return out;
  }

  // 收到图片时除视觉输入外，也落盘到 cwd/.arcane/inbox/ 并把路径写进 prompt——
  // agent 有 bash/read/write,拿到文件路径才能做"换头像"这类文件操作(模型无法输出二进制)。
  function savePrepInboxImages(host, images, commandId) {
    const dir = path.join(host.cwd(), ".arcane", "inbox");
    mkdirSync(dir, { recursive: true });
    const stamp = /^[a-zA-Z0-9-]{1,80}$/.test(commandId ?? "") ? commandId : new Date().toISOString().replace(/[:.]/g, "-");
    return images.map((img, i) => {
      const file = path.join(dir, `${stamp}-${i + 1}.${IMAGE_MIME_EXT[img.mimeType]}`);
      writeFileSync(file, Buffer.from(img.data, "base64"));
      return file;
    });
  }

  ipcMain.handle("chat:prompt", async (_event, payload) => {
    if (!isTrustedChatIpc(_event)) return { ok: false, code: "UNTRUSTED_CALLER" };
    // 兼容旧形参:历史调用是 prompt(text),现在是 { text, images }
    let message = typeof payload === "string" ? payload : String(payload?.text ?? "");
    // 只按用户原始输入计算 bucket；prep 后续追加的本地 inbox 路径不能污染遥测。
    const telemetryInputText = message;
    const images = sanitizeImages(typeof payload === "string" ? null : payload?.images);
    if (!message && images.length === 0) return { ok: false, error: "empty message" };
    const validated = await validateModeRequest(typeof payload === "string" ? null : payload);
    if (!validated.ok) return validated;
    const context = validated.context;
    const { mode, host } = context;
    try {
      try { if (!statSync(host.cwd()).isDirectory()) throw new Error("Missing directory"); }
      catch { return { ok: false, code: "PROJECT_UNAVAILABLE", error: err("navigation.missingProject") }; }
      const missingKey = host.missingApiKeyForCurrentModel();
      if (missingKey) {
        return {
          ok: false,
          code: "MODEL_PROVIDER_KEY_REQUIRED",
          error: err("err.chat.modelNotConfigured"),
          ...missingKey,
        };
      }
      // app 级命令:/compact [instructions] → pi 手动压缩;compaction 期间禁止并发 prompt
      if (message === "/compact" || message.startsWith("/compact ")) {
        if (host.busy) return { ok: false, error: err("err.chat.busyCompact"), compacted: true };
        const instructions = message.slice("/compact".length).trim();
        try {
          const result = await host.compact(instructions);
          return { ...result, compacted: true, ...modeController.publicSnapshot(context) };
        } catch (error) {
          // compacted 标记让 renderer 不再重复报错(compaction_end 事件已透出)
          return { ok: false, error: error.message, compacted: true };
        }
      }
      const prepare = (text) => {
        if (images.length > 0 && mode === "prep") {
          try {
            const files = savePrepInboxImages(host, images, payload?.commandId);
            text += `\n\n[附带图片已存为本地文件:${files.join("; ")}]`;
          } catch (error) {
            console.log("[agent] save inbox images failed:", error.message);
          }
        }
        return text;
      };
      const result = host.submitInput(message, images, payload?.commandId, prepare, payload?.replacesInputId);
      if (result.ok && !result.duplicate) {
        if (result.disposition !== "new_task") {
          // delivery="followUp" 是排队(备团);null/"steer" 维持原 turnSteered 口径(见 spec §3④)。
          if (result.delivery === "followUp") host.telemetry?.turnQueued(mode);
          else host.telemetry?.turnSteered(mode);
        }
        host.telemetry?.inputSubmitted(mode, telemetryInputText, images.length, typeof payload === "object" ? payload?.submitMethod : undefined);
      }
      return { ...result, ...modeController.publicSnapshot(context) };
    } catch (error) {
      const message = String(error?.message ?? error);
      if (/No API key found/i.test(message)) {
        const missingKey = host.missingApiKeyForCurrentModel();
        return {
          ok: false,
          code: "MODEL_PROVIDER_KEY_REQUIRED",
          error: err("err.chat.modelNotConfigured"),
          ...(missingKey ?? {}),
        };
      }
      return { ok: false, error: message, ...(error?.code ? { code: error.code } : {}) };
    }
  });

  ipcMain.handle("approval:respond", async (event, payload) => {
    if (!isTrustedChatIpc(event)) return { ok: false, code: "UNTRUSTED_CALLER" };
    const validated = await validateModeRequest({ ...payload,
      sessionId: payload?.sessionId ?? registry.activeHost?.describeCurrent()?.id });
    if (!validated.ok) return validated;
    validated.context.host.respondApproval(payload?.approvalId, payload?.approved);
    return { ok: true };
  });

  ipcMain.handle("chat:abort", async (_event, request) => {
    if (!isTrustedChatIpc(_event)) return { ok: false, code: "UNTRUSTED_CALLER" };
    const validated = await validateModeRequest(request);
    if (!validated.ok) return validated;
    const result = await validated.context.host.abort(request?.taskId);
    return { ...result, ...modeController.publicSnapshot(validated.context) };
  });
  ipcMain.handle("tasks:respond", async (event, request) => {
    if (!isTrustedChatIpc(event)) return { ok: false, code: "UNTRUSTED_CALLER" };
    const validated = await validateModeRequest(request);
    if (!validated.ok) return validated;
    return validated.context.host.taskCoordinator().respond(request);
  });
  ipcMain.handle("chat:queued-input", async (event, request) => {
    if (!isTrustedChatIpc(event)) return { ok: false, code: "UNTRUSTED_CALLER" };
    const validated = await validateModeRequest(request);
    if (!validated.ok) return validated;
    const { host, mode } = validated.context;
    const inputId = typeof request?.inputId === "string" ? request.inputId : null;
    const action = request?.action;
    if (!inputId || !["cancel", "steer"].includes(action)) return { ok: false, code: "INVALID_REQUEST" };
    const coordinator = host.taskCoordinator();
    const result = action === "cancel" ? coordinator.cancelQueuedInput(inputId) : coordinator.steerQueuedInput(inputId);
    // 排队已记 turnQueued;改道立即发送与取消排队成双,记 turnSteered。
    if (result.ok && action === "steer") host.telemetry?.turnSteered(mode);
    return { ...result, ...modeController.publicSnapshot(validated.context) };
  });

  // 主题持久化:renderer 切换主题时写 userData/config/ui.json,
  // 下次启动 createWindow 用它决定 backgroundColor + 首屏 query。
  ipcMain.handle("ui:theme", async (event, theme) => {
    if (!isTrustedChatIpc(event)) return { ok: false, code: "UNTRUSTED_CALLER" };
    return petIntegration.setTheme(theme === "light" ? "light" : "dark");
  });

  // 界面语言持久化(设置页「通用」tab):auto = 每次启动跟随系统,显式值 = 锁定。
  // 渲染层热切换已自行完成,这里只落盘;下次启动 resolveLocale() 消费。
  ipcMain.handle("ui:locale", async (event, pref) => {
    if (!isTrustedChatIpc(event)) return { ok: false, code: "UNTRUSTED_CALLER" };
    const next = UI_LOCALES.includes(pref) ? pref : "auto";
    return { ...await petIntegration.setLocale(next), pref: next };
  });
  ipcMain.handle("ui:get-locale", event => {
    if (!isTrustedChatIpc(event)) return { ok: false, code: "UNTRUSTED_CALLER" };
    const saved = readUiState().locale;
    return { pref: UI_LOCALES.includes(saved) ? saved : "auto", resolved: resolveLocale(), ...petIntegration.status() };
  });

  function parsePanelContext(value, maybeGeneration) {
    if (value && typeof value === "object") {
      return { sessionId: value.sessionId ?? null, generation: value.generation ?? null };
    }
    if (value == null || value === "") return { sessionId: null, generation: maybeGeneration ?? null };
    return { sessionId: String(value), generation: maybeGeneration ?? null };
  }

  // 顶栏"面板"开关:所有动作按主 chat 当前 session/generation 走 projector.topbarAction,
  // stale session/generation 一律拒绝；关闭只隐藏投影，不销毁 Foundry view。
  for (const action of ["open", "close", "reload"]) {
    ipcMain.handle(`panel:${action}`, async (event, arg, maybeGeneration) => {
      if (!isTrustedChatIpc(event)) return { ok: false };
      const context = parsePanelContext(arg, maybeGeneration);
      try {
        return await browserAdapter.topbarAction({
          action,
          sessionId: context.sessionId,
          generation: context.generation,
        });
      } catch (error) { return { ok: false, error: error.message }; }
    });
  }
  // 面板档位快照:返回当前活动会话的档位；新会话无面板时为 null 档。
  ipcMain.handle("panel:get-profile", event => {
    if (!isTrustedChatIpc(event)) return { ok: false, code: "UNTRUSTED_CALLER" };
    return browserAdapter.currentPanelProfile();
  });
  // 顶栏 FVTT/文档切换:只切已存在的内容。foundry 从未打开时返回 empty
  // (提示在切换丸上闪烁);reader 从未打开时落阅读器空态兜底页。
  ipcMain.handle("panel:switch", async (event, target, arg, maybeGeneration) => {
    if (!isTrustedChatIpc(event)) return { ok: false };
    const context = parsePanelContext(arg, maybeGeneration);
    try {
      return await browserAdapter.topbarAction({
        action: "switch",
        target,
        sessionId: context.sessionId,
        generation: context.generation,
      });
    } catch (error) { return { ok: false, error: error.message }; }
  });

  // ---- Markdown 阅读器(spec §7) ----
  // ② chat 里点 md 路径。信任边界 ①:只认 chat 主 frame;路径规范化与围栏在
  // md-reader-note.js 里一次做完,这里不重复校验(design-rules R1)。
  // 读链失败也照样进阅读器——错误页渲染在阅读器里,不在 chat 弹任何东西(R5)。
  ipcMain.handle("md-reader:open", async (event, rawPath, arg, maybeGeneration) => {
    if (!isTrustedChatIpc(event)) return { ok: false, code: "UNTRUSTED_CALLER" };
    if (typeof rawPath !== "string" || !rawPath.trim()) return { ok: false, code: "INVALID_REQUEST" };
    if (!mainWindow || mainWindow.isDestroyed()) return { ok: false, code: "NO_WINDOW" };
    const context = parsePanelContext(arg, maybeGeneration);
    try { return await browserAdapter.handleMdReader(rawPath, context); }
    catch (error) { return { ok: false, error: error.message }; }
  });

  // 分栏拖拽:renderer 本地先动(体感零延迟),节流同步到 main 调整右屏 view 宽度。
  ipcMain.handle("panel:set-chat-width", (event, px) => {
    if (!isTrustedChatIpc(event)) return { ok: false, code: "UNTRUSTED_CALLER" };
    const n = Number(px);
    if (!Number.isFinite(n)) return { ok: false };
    chatWidthPx = Math.round(n);
    layoutViews();
    return { ok: true };
  });
  // 拖拽期间让当前可见 view 的鼠标事件穿透到下层 chat 页面:指针划过左屏时
  // chat 仍能收到 pointermove/pointerup,拖拽不会在分栏边界"断流"。
  // 作用于 activeView():只绑 foundryView 的话,拖拽划过阅读器会在边界断流(spec §8)。
  ipcMain.handle("panel:drag-start", event => {
    if (!isTrustedChatIpc(event)) return { ok: false, code: "UNTRUSTED_CALLER" };
    browserAdapter?.setPointerPassthrough(true);
    return { ok: true };
  });
  ipcMain.handle("panel:drag-end", event => {
    if (!isTrustedChatIpc(event)) return { ok: false, code: "UNTRUSTED_CALLER" };
    browserAdapter?.setPointerPassthrough(false);
    layoutViews();
    return { ok: true };
  });

  resolveMainReady({ ok: true });

  prepareExit = async () => {
    const registries = [registry];
    for (const registry of registries) {
      registry.closing = true;
      for (const host of registry.allHosts()) host.closing = true;
    }
    const stopHosts = allSessionHosts().map(async host => {
      try {
        host.session?.abortCompaction?.();
        await host.abort(host.task?.id);
        await host.waitForOperations();
        host.dispose();
      } catch (error) { console.error("[quit] host cleanup failed", error); }
    });
    await Promise.allSettled([...stopHosts,
      ...registries.flatMap(registry => [...registry.pending.values(), ...registry.deleting.values()]),
      petIntegration?.dispose(),
      browserAdapter?.disposeAll("app-exit"),
      telemetry?.close()]);
  };
  // Host LRU eviction is independent from browser-space reclamation
  // (BrowserSessionManager owns its own 4 / 30min reclaimer).
  const reclaimTimer = setInterval(() => { registry.prune(); }, 60_000);
  reclaimTimer.unref();

  // agent session 的首次启动(拉起子进程,慢则秒级)必须放在所有 ipcMain.handle
  // 注册之后:await 会挂起 whenReady 回调,若注册被它截断,已加载的 renderer 的
  // invoke(如 telemetry:consent-get)会撞上 "No handler registered"。
  // handler 内部各自懒调 ensureStarted(共享同一 Promise),不会因顺序变化重复启动。
  try {
    await modeController.ensureStarted();
    // renderer 可能在 agent 就绪前就加载完(或之后):双方都拉一次 sessions:current,
    // 这个推送让早加载的 renderer 知道可以拉历史了。
    sendToRenderer({ type: "agent_ready" });
  } catch (error) {
    console.log("[agent] start failed:", error.message);
  }

  app.on("activate", () => {
    restoreMainWindow();
  });
}).catch(error => {
  resolveMainReady({ ok: false, error: error?.message ?? String(error) });
  console.error("[startup] initialization failed:", error);
});

app.on("window-all-closed", () => {
  if (process.platform !== "darwin") app.quit();
});

app.on("before-quit", event => {
  if (!quitAllowed) { event.preventDefault(); requestExit(); return; }
  backgroundTray?.destroy(); backgroundTray = null;
  activityCenter?.flush();
  browserAdapter?.clearPermissionState("app-quit");
});
