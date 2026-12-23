// 渲染进程全局类型:preload.cjs 暴露的 window.arcane IPC 桥 + keycapture.js 的 window.ArcaneKeyCapture。
// 与 preload.cjs 保持同步 —— 改了桥接 API 就要改这里,typecheck 闸门靠它对齐两边。
// preload-reader.cjs 暴露的 window.arcaneReader 与 markdown.js 挂的 window.arcaneMd 同样在此声明。

interface ArcaneBridge {
  /** Send a user message to the agent session. images: [{ data: base64, mimeType }]. */
  prompt(text: string, images?: { data: string; mimeType: string }[], context?: ArcaneModeContext): Promise<any>;
  /** Slash 候选:app 命令 + 当前会话的 skills / prompt 模板。 */
  listSlash(context?: ArcaneModeContext): Promise<any>;
  /** Abort the currently running agent turn. */
  abort(context?: ArcaneModeContext): Promise<any>;
  /** 排队输入操作:action = "cancel"(删除/编辑召回) | "steer"(立即发送)。 */
  updateQueuedInput(context: ArcaneModeContext, inputId: string, action: "cancel" | "steer"): Promise<any>;
  /** Manually open/close the Foundry panel for the selected session. */
  openPanel(context?: { sessionId?: string | null; generation?: number | null }): Promise<any>;
  closePanel(context?: { sessionId?: string | null; generation?: number | null }): Promise<any>;
  /** 当前面板档位快照:{ type, profileId, url, displayName };后续变化经 onEvent 的 panel_profile 推送。 */
  panelProfile(): Promise<any>;
  /** F5: reload the current right-pane surface (Foundry page, or re-read the open note). */
  reloadPanel(context?: { sessionId?: string | null; generation?: number | null }): Promise<any>;
  /** Switch the right pane between Foundry and the reader for the selected session. */
  switchPanelSurface(target: "foundry" | "reader", context?: { sessionId?: string | null; generation?: number | null }): Promise<{ ok: boolean; empty?: string; error?: string; state?: string }>;
  /** ② 打开右屏 Markdown 阅读器(md-reader-spec §7 信任边界 ①)。
      失败也在阅读器里出错误页,chat 侧不弹任何东西,所以返回值仅供调用方忽略。 */
  openMdReader(path: string, context?: { sessionId?: string | null; generation?: number | null }): Promise<{ ok: boolean; error?: string }>;
  sessionIdentities(): Promise<any>;
  /** Sync the chat column width during splitter drags (throttled by renderer). */
  setChatWidth(px: number): Promise<any>;
  /** While dragging the splitter, let mouse events pass through the Foundry view. */
  panelDragStart(): Promise<any>;
  panelDragEnd(): Promise<any>;
  /** Persist the UI theme (月之暗面 dark / 月之亮面 light) for the next launch. */
  setTheme(theme: string): Promise<any>;
  /** 界面语言:pref = "auto" | "zh-CN" | "en-US";auto = 每次启动跟随系统。 */
  setLocale(pref: string): Promise<any>;
  getLocalePref(): Promise<{ pref: string; resolved: string }>;
  /** Compatibility snapshot; M0 unified assistant keeps mode fixed and mode:set is a no-op. */
  getMode(): Promise<any>;
  setMode(mode: string): Promise<any>;
  /** Prep mode working directory (cwd anchor: tools, skills scan, session bucket). */
  prepGetDir(): Promise<any>;
  /** Pick a prep directory via OS dialog; switching dir starts a NEW prep session. */
  prepChooseDir(context?: ArcaneModeContext): Promise<any>;
  /** Switch prep directory to a known absolute path (recent-folders popup); same semantics as prepChooseDir. */
  prepSetDir(context: ArcaneModeContext, path: string): Promise<any>;
  /** Session management (Pi SessionManager JSONL sessions). */
  sessionNavigation(): Promise<any>;
  setSessionPinned(sessionId: string, pinned: boolean): Promise<any>;
  renameSession(sessionId: string, title: string): Promise<any>;
  archiveSession(sessionId: string): Promise<any>;
  restoreSession(sessionId: string): Promise<any>;
  deleteArchivedSession(sessionId: string): Promise<any>;
  listSessions(context?: ArcaneModeContext): Promise<any>;
  currentSession(): Promise<any>;
  sessionSnapshot(sessionId: string, historyQuery?: { before?: string; after?: string; around?: string; limit?: number }): Promise<any>;
  activitySnapshot(): Promise<any>;
  getDesktopNotifications(): Promise<any>;
  setDesktopNotifications(enabled: boolean): Promise<any>;
  takeNotificationTarget(): Promise<any>;
  /** Validate and claim an in-app toast in main before the deep link is emitted. */
  clickToast(id: string): Promise<{ ok: boolean; code?: string }>;
  dismissToast(id: string): Promise<{ ok: boolean; code?: string }>;
  requeueNotificationTarget(target: any): Promise<{ ok: boolean }>;
  activityOpened(sessionId: string): Promise<any>;
  respondToTask(request: { sessionId: string; taskId: string; attentionId: string; commandId: string; response: string }): Promise<any>;
  newSession(context?: ArcaneModeContext & { cwd?: string }): Promise<any>;
  openSession(path: string, context?: ArcaneModeContext): Promise<any>;
  deleteSession(path: string, context?: ArcaneModeContext): Promise<any>;
  /** Settings: provider management + default model. */
  getSettings(): Promise<any>;
  getModelAccess(context?: ArcaneModeContext): Promise<any>;
  saveProvider(provider: any): Promise<any>;
  deleteProvider(id: string): Promise<any>;
  setDefaultModel(providerId: string, modelId: string): Promise<any>;
  /** Switch the model of the current session only (composer picker). */
  setChatModel(context: ArcaneModeContext, providerId: string, modelId: string): Promise<any>;
  /** Privacy: inspect and explicitly change packaged-build telemetry consent. */
  getTelemetryConsent(): Promise<ArcaneTelemetryConsentStatus>;
  setTelemetryConsent(enabled: boolean): Promise<{
    ok: boolean;
    reason?: string;
    status: ArcaneTelemetryConsentStatus;
  }>;
  /** Foundry website permission prompts and persisted exact-origin decisions. */
  respondPermission(requestId: string, decision: "allow-session" | "allow-persist" | "deny" | "deny-persist"): Promise<any>;
  listWebPermissions(): Promise<Array<{
    origin: string;
    permissions: Array<{ key: string; decision: "allow" | "deny" }>;
  }>>;
  revokeWebPermission(origin: string, key: string): Promise<any>;
  clearWebPermissions(origin: string): Promise<any>;
  /** Complete or cancel an explicit getDisplayMedia source chooser. */
  respondDisplaySource(requestId: string, sourceId: string | null, includeAudio?: boolean): Promise<any>;
  /** Provider 预设目录(内置供应商+模型视觉表)。 */
  getProviderCatalog(): Promise<any>;
  /** 用 baseUrl+apiKey 拉端点的 GET /models;key 留空/打码时用已保存的同 id provider 的 key。 */
  fetchProviderModels(input: any): Promise<any>;
  /** Open the Arcane Desk website in the user's default browser. */
  openArcaneWebsite(): Promise<any>;
  /** 应用内更新（auto-update-design §5.3）：药丸/浮层的动作与状态订阅。 */
  checkUpdates(): Promise<any>;
  downloadUpdate(): Promise<any>;
  installUpdate(): Promise<any>;
  updateState(): Promise<any>;
  onUpdateState(callback: (state: any) => void): () => void;
  /** Packaged app version shown in Settings → General. */
  getAppVersion(): Promise<string>;
  /** Voice input: ASR config + transcription (智谱 GLM-ASR-2512). */
  getVoiceConfig(): Promise<any>;
  getSearchConfig(): Promise<any>;
  saveSearchConfig(cfg: any): Promise<any>;
  confirmSearchConsent(target: string): Promise<any>;
  saveVoiceConfig(cfg: any): Promise<any>;
  /** wav: ArrayBuffer(16kHz mono PCM WAV)→ { ok, text?, latency?, error? } */
  transcribeAudio(wav: ArrayBuffer): Promise<any>;
  /** macOS 首次录音前申请麦克风系统权限;其他平台恒 { ok: true }。 */
  ensureMicAccess(): Promise<any>;
  /** Respond to a pending write-approval card. */
  respondApproval(approvalId: string, approved: boolean, context?: { sessionId?: string; generation?: number }): Promise<any>;
  /** Reserved Pet mode toggle; main owns window/projection and reports state via pet_mode events. */
  togglePetMode(context?: ArcaneModeContext): Promise<{ ok: boolean; active?: boolean; mode?: string; sessionId?: string; code?: string; error?: string }>;
  /** Subscribe to agent/bridge events; returns an unsubscribe fn. */
  onEvent(callback: (payload: any) => void): () => void;
}

interface ArcaneModeContext {
  commandId?: string;
  sessionId?: string;
  taskId?: string;
  /** Compatibility constant: M0 commands use "prep"; historical rows may still carry "combat". */
  mode: "combat" | "prep";
  generation: number;
}

interface ArcaneTaskNotice {
  key?: string;
  sessionId: string;
  taskId?: string | null;
  kind: "completed" | "failed" | "waiting_user";
  name?: string;
  mode?: string;
  replyKey?: string | null;
  attentionId?: string | null;
  approvalId?: string | null;
  target?: any;
  clickable?: boolean;
}

interface ArcaneNotificationClaim {
  ok: boolean;
  target?: { row?: any; notice?: ArcaneTaskNotice };
  deleted?: boolean;
  code?: string;
  error?: string;
}


interface ArcaneTelemetryConsentStatus {
  available: boolean;
  userControllable: boolean;
  enabled: boolean;
  decided: boolean;
  recording: boolean;
  mode: "production" | "development" | "disabled" | "unavailable";
}

interface ArcaneKeyCaptureHandle {
  /** 重绘按钮(chip / 录入态 / 空态);get/set 外部值变化后调用。 */
  render(): void;
}

interface ArcaneKeyCaptureApi {
  /** 键位捕获控件:get() 读当前 chord 串,set(chord) 写入(空串 = 清除绑定)。 */
  attach(
    button: HTMLElement,
    opts: { get: () => string; set: (chord: string) => void },
  ): ArcaneKeyCaptureHandle;
  /** chord 串转显示文本:"Ctrl+Meta+MetaLeft" -> "左 Win + Ctrl"。 */
  display(chord: string): string;
}

/** shortcuts.js 的动作规格:tap = keydown 触发一次;hold = keydown 开始 / keyup 结束。 */
interface ArcaneShortcutSpec {
  chords: string[];
  onTap?: () => void;
  onPress?: () => void;
  onRelease?: () => void;
}

interface ArcaneShortcutsApi {
  /** 幂等:同 id 重注册 = 换绑。 */
  register(id: string, spec: ArcaneShortcutSpec): void;
  unregister(id: string): void;
}

interface ArcaneI18nApi {
  /** 查字典;params 做 {name} 插值,缺失 key 返回 key 本身(开发期暴露遗漏)。 */
  t(key: string, params?: Record<string, string | number>): string;
  /** 主进程 IPC 错误的统一出口:结构化 {key, params} → 本地化;其余按字符串透传。 */
  fmtIpc(error: any): string;
  /** 全量回填静态 data-i18n* 文案。 */
  apply(root?: ParentNode): void;
  /** 立即切换(已解析的 locale);回填静态文案并触发 onLocaleChange 回调。 */
  setLocale(locale: string): string;
  /** 设置页语言下拉的落点:auto 用 navigator 检测,显式值写 localStorage。 */
  setLocaleForPref(pref: string): string;
  getLocale(): string;
  onLocaleChange(fn: (locale: string) => void): void;
}

/** markdown.js 挂在 window 上的渲染管线出口;chat 气泡与右屏阅读器共用。 */
interface ArcaneMdApi {
  /** Markdown → DOM(手工建节点,无 innerHTML)。容器只追加不清空,换内容前调用方自行清空。 */
  render(container: HTMLElement, text: string): void;
  /** 文本里的笔记路径形态判据(md-reader-spec §4.2);单测按 §9 跑全形态。 */
  findNotePaths(text: string): Array<{ start: number; end: number; path: string }>;
}

/** 阅读器页收到的一份内容:{ name, text, truncated } 或 { error }(§5.5 文案键)或
    { empty: true }(空态兜底:从未打开过文档时切换丸切过来的落点)。
    path 让页面分辨"同一份被唤回"与"换了一份"(§2)。 */
type ArcaneReaderPayload = {
  path?: string | null;
} & ({ name: string; text: string; truncated: boolean; error?: undefined; empty?: undefined } | { error: string; name?: undefined; text?: undefined; truncated?: undefined; empty?: undefined } | { empty: boolean; name?: undefined; text?: undefined; truncated?: undefined; error?: undefined });

/** preload-reader.cjs 暴露给 md-reader.html 的方法桥:全是单向订阅,页面拿不到任何文件系统能力。 */
interface ArcaneReaderApi {
  /** 订阅笔记内容。换笔记与 F5 重读走同一条推送(§3.5 不变量 5)。 @returns 退订函数 */
  onContent(callback: (payload: ArcaneReaderPayload) => void): () => void;
  /** 订阅主题广播:切主题不重读文件,所以与内容分开发。 @returns 退订函数 */
  onTheme(callback: (theme: string) => void): () => void;
  /** 订阅语言广播:与主题同路,热切换不重读文件。 @returns 退订函数 */
  onLocale(callback: (locale: string) => void): () => void;
}

interface ArcanePetBridge {
  snapshot(historyQuery?: any): Promise<any>;
  prompt(text: string, images?: Array<{ data: string; mimeType: string }>, context?: any): Promise<any>;
  abort(context?: { taskId?: string }): Promise<any>;
  respond(request: { commandId: string; taskId?: string; attentionId: string; response: string }): Promise<any>;
  queuedInput(context: any, inputId?: string, action?: "cancel" | "steer"): Promise<any>;
  pickImages(): Promise<any>;
  setExpanded(expanded: boolean): Promise<any>;
  exit(reason?: string): Promise<any>;
  openFullChat(payload?: any): Promise<any>;
  moveBy(dx: number, dy: number): Promise<any>;
  setPosition(position: { x: number; y: number } | number, y?: number): Promise<any>;
  dragStart(): Promise<any>;
  dragMove(): Promise<any>;
  dragEnd(): Promise<any>;
  dragCancel(): Promise<any>;
  setPinned(pinned: boolean): Promise<any>;
  setMenuState(state: any): Promise<any>;
  setComposerState(state: { hasDraft?: boolean; hasAttachments?: boolean }): Promise<any>;
  setDnd(dnd: boolean): Promise<any>;
  showMenu(): Promise<any>;
  ackOnboarding(): Promise<any>;
  navigationDone(): Promise<any>;
  switchSession(sessionId: string): Promise<any>;
  activateNotification(notice: any): Promise<any>;
  dismissNotification(id: string): Promise<any>;
  retry(context?: any): Promise<any>;
  onEvent(callback: (payload: any) => void): () => void;
  subscribe(callback: (payload: any) => void): () => void;
}

interface Window {
  arcane: ArcaneBridge;
  arcanePet?: ArcanePetBridge;
  /** 只在 readerView 里存在(preload-reader.cjs);chat 页取不到。 */
  arcaneReader?: ArcaneReaderApi;
  /** 只在加载了 markdown.js 的页面存在(index.html 与 md-reader.html)。 */
  arcaneMd?: ArcaneMdApi;
  ArcaneI18n: ArcaneI18nApi;
  ArcaneKeyCapture: ArcaneKeyCaptureApi;
  ArcaneShortcuts?: ArcaneShortcutsApi;
  /** keycapture 录入态标记:为 true 时 shortcuts.js 的全局动作不响应。 */
  __arcaneKeyCapture?: boolean;
  /** voice.js 暴露的语音配置刷新:设置页保存后调用让麦克风按钮立刻生效。 */
  __arcaneRefreshVoice?: () => void;
  /** 缺少语音配置时打开语音设置,并聚焦接入方式或自有 API Key。 */
  __arcaneOpenVoiceSettings?: (focus?: "mode" | "apikey") => Promise<void>;
  /** 缺少 Arcane Spark Key 时直接打开对应模型服务配置。 */
  __arcaneOpenProviderSettings?: (providerId: string) => Promise<void>;
}

interface Navigator {
  /** Chromium UA-CH;Electron 渲染进程可用,TS DOM lib 未收录故在此补充。 */
  readonly userAgentData?: { readonly platform?: string };
}
