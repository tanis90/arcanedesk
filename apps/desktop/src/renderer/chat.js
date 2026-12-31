// Chat renderer — agent loop UI: dialog stream, streaming deltas, tool receipt
// cards, status indicators, opt-in approval cards. The input is never locked:
// messages sent while the agent is busy are steered into the running turn.
"use strict";

const messages = document.getElementById("messages");
const syncIndicator = document.getElementById("conversation-sync");
const taskIndicator = document.getElementById("conversation-task-status");
const pendingModelIndicator = document.getElementById("conversation-model-pending");
const attentionCards = new Map();
const attentionDrafts = new Map();
const attentionAttempts = new Map();
let displayedTask = null;
let navigationView = null;
let selectedArchived = false;
let displayedRetry = null;
function showRetry(retry) {
  displayedRetry = retry;
  const indicator = document.getElementById("conversation-retry");
  indicator.hidden = !Number.isInteger(retry?.attempt) || retry.attempt < 1 || !Number.isInteger(retry?.maxAttempts);
  indicator.textContent = indicator.hidden ? "" : t("chat.retrying", retry);
}
const stopRequests = new Map();
let lastContactAt = Date.now();
function showSyncStatus(key, id = selectedSessionId) {
  if (id !== selectedSessionId) return;
  syncIndicator.textContent = t(key);
  syncIndicator.dataset.status = key;
  syncIndicator.hidden = false;
}
async function fetchSessionSnapshot(id, query = {}) {
  let timer;
  try {
    return await Promise.race([window.arcane.sessionSnapshot(id, query), new Promise((_, reject) => {
      timer = setTimeout(() => reject(new Error("Snapshot timed out")), 10000);
    })]);
  } finally { clearTimeout(timer); }
}
const activeTaskStates = new Set(["running", "queued", "waiting_user", "stopping"]);
function reconcileStopRequest(id, task) {
  const request = stopRequests.get(id);
  if (request && (request.taskId !== task?.id || !activeTaskStates.has(task?.state))) stopRequests.delete(id);
}
function composerStopping() {
  return displayedTask?.state === "stopping" ||
    (stopRequests.get(selectedSessionId)?.taskId === selectedTaskId && stopRequests.get(selectedSessionId)?.state === "pending");
}
function updateComposerAction() {
  const stopping = composerStopping();
  const key = stopping ? "composer.stopping" : activeTaskStates.has(displayedTask?.state) ? "composer.supplement" : "composer.newTask";
  const label = t(key);
  send.title = label; send.setAttribute("aria-label", label);
  send.toggleAttribute("disabled", stopping || !selectedSessionId || selectedArchived);
  stop.toggleAttribute("disabled", stopping);
  const feedback = document.getElementById("composer-stop-feedback");
  feedback.hidden = stopRequests.get(selectedSessionId)?.state !== "failed";
  feedback.textContent = feedback.hidden ? "" : t("composer.stopFailed");
}
function showPendingModel(model) {
  pendingModelIndicator.hidden = !model;
  pendingModelIndicator.textContent = model ? t("chat.modelDeferred", { model: model.providerId + "/" + model.modelId }) : "";
}
function showTaskState(task) {
  if (task?.id !== displayedTask?.id || !activeTaskStates.has(task?.state)) showRetry(null);
  displayedTask = task;
  reconcileStopRequest(selectedSessionId, task);
  const labels = { running: "chat.task.running", waiting_user: "chat.task.waitingUser", stopping: "chat.task.stopping",
    queued: "activity.capacityQueue", cancelled: "activity.cancelled",
    completed: "chat.task.completed", failed: "chat.task.failed", stopped: "chat.task.stopped", interrupted: "chat.task.interrupted" };
  taskIndicator.hidden = !task || ["running", "completed"].includes(task.state);
  taskIndicator.textContent = task ? t(labels[task.state] ?? "chat.task.running") : "";
  if (task?.state === "failed") {
    taskIndicator.textContent = "";
    taskIndicator.appendChild(errorDetail(task.error));
  } else if (["stopped", "cancelled"].includes(task?.state) && task.error && !/^(?:AbortError:\s*)?This operation was aborted\.?$/i.test(task.error.trim())) {
    taskIndicator.appendChild(errorDetail(task.error));
  }
  updateComposerAction();
}

function removeAttentionCard(id) {
  attentionCards.get(id)?.remove();
  attentionCards.delete(id);
}
function renderAttention(attention) {
  const existing = attentionCards.get(attention.id);
  if (existing) {
    const draft = existing.querySelector("textarea");
    if (draft) attentionDrafts.set(attention.id, draft.value);
    removeAttentionCard(attention.id);
  }
  // 终态(answered/cancelled/interrupted)不渲染:卡片使命结束即消失,
  // 问答留痕在 request_user_input 的工具结果(会话 jsonl)与历史工具卡里。
  if (attention.state !== "pending") return;
  dismissWelcome();
  const card = el("div", "card attention open");
  card.dataset.itemKey = "attention:" + attention.id;
  card.dataset.attentionId = attention.id;
  card.appendChild(el("div", "head", attention.question));
  const body = el("div", "body");
  {
    const target = { sessionId: selectedSessionId, taskId: attention.taskId, attentionId: attention.id };
    const answer = /** @type {HTMLTextAreaElement} */ (el("textarea"));
    answer.placeholder = t("chat.attention.placeholder");
    answer.setAttribute("aria-label", t("chat.attention.placeholder"));
    answer.value = attentionDrafts.get(attention.id) ?? "";
    answer.addEventListener("input", () => { attentionDrafts.set(attention.id, answer.value); scheduleWorkspaceSave(); });
    const actions = el("div", "actions");
    const submitAnswer = el("button", "primary", t("chat.attention.submit"));
    const feedback = el("div", "status-line");
    let sending = false;
    let attempt = attentionAttempts.get(attention.id) ?? null;
    async function respond() {
      if (sending || !answer.value.trim()) return;
      attempt = attentionAttempts.get(attention.id) ?? attempt;
      if (!attempt || attempt.response !== answer.value.trim()) attempt = { ...target, commandId: crypto.randomUUID(), response: answer.value.trim() };
      attentionAttempts.set(attention.id, attempt);
      saveWorkspace();
      sending = true; submitAnswer.disabled = true;
      feedback.textContent = t("chat.input.sending");
      let result;
      try { result = await window.arcane.respondToTask(attempt); }
      catch { result = { ok: false }; }
      sending = false; submitAnswer.disabled = false;
      if (result.ok) {
        attentionDrafts.delete(attention.id); attentionAttempts.delete(attention.id); removeAttentionCard(attention.id); saveWorkspace();
        dismissWaitingToastsFor({ sessionId: selectedSessionId, attentionId: attention.id });
      }
      else feedback.textContent = t(result.code === "STALE_ATTENTION" ? "chat.attention.stale" : "chat.attention.retry");
    }
    for (const option of attention.options ?? []) {
      const button = el("button", null, option);
      button.addEventListener("click", () => { answer.value = option; void respond(); });
      actions.appendChild(button);
    }
    submitAnswer.addEventListener("click", () => { void respond(); });
    actions.appendChild(submitAnswer);
    body.append(answer, actions, feedback);
  }
  card.appendChild(body);
  messages.appendChild(card);
  attentionCards.set(attention.id, card);
  scrollToEnd();
}
const input = /** @type {HTMLTextAreaElement} */ (document.getElementById("chat-input"));
const send = document.getElementById("send");
const stop = document.getElementById("stop");
const composerWrap = document.getElementById("composer-wrap");
const panelDot = document.getElementById("panel-dot");
const surfaceCtl = document.getElementById("surface-ctl");
const surfacePill = document.getElementById("surface-pill");
const surfaceButtons = [...document.querySelectorAll("#surface-pill button")];
const surfaceCompactBtn = document.getElementById("surface-compact-btn");
const surfaceCompactCur = document.getElementById("surface-compact-cur");
const petToggleBtn = document.getElementById("pet-toggle");
const appBody = document.getElementById("app-body");
const toastStack = document.getElementById("toast-stack");
const dirChip = document.getElementById("dir-chip");
const dirPopup = document.getElementById("dir-popup");
const dirContext = document.getElementById("composer-context");
// 线性图标(kimi web 式):描边取 currentColor,随 chip 常态/hover/虚线请柬态一起变色
const DIR_ICON_SVG = '<svg width="15" height="15" viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="1.8" stroke-linecap="round" stroke-linejoin="round"><path d="M22 19a2 2 0 0 1-2 2H4a2 2 0 0 1-2-2V5a2 2 0 0 1 2-2h5l2 3h9a2 2 0 0 1 2 2z"/></svg>';
const CHEVRON_SVG = '<svg width="13" height="13" viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="2.2" stroke-linecap="round" stroke-linejoin="round"><polyline points="6 9 12 15 18 9"/></svg>';
const queueList = document.getElementById("queue-list");
const scrollBottomBtn = document.getElementById("scroll-bottom");
const togglePanelBtn = document.getElementById("toggle-panel");
const welcome = document.getElementById("welcome");
const permissionCenter = document.getElementById("permission-center");
const displayPickerBackdrop = document.getElementById("display-picker-backdrop");
const ARCANE_SPARK_PROVIDER_ID = "arcane-spark";
// i18n:t/fmtIpc 来自 head 里的 i18n.js(先于本文件加载);纯函数无 this,解构安全。
const { t, fmtIpc } = window.ArcaneI18n;

const toolCards = new Map(); // toolCallId -> { card, startAt, summary }
const streamBubbles = new Map(); // message key -> bubble element
const thinkBlocks = new Map(); // message key -> { block, label, body, startAt }
let busy = false;
let panelOpen = false;
let modelSetupCard = null;
const permissionRequests = new Map();
const permissionQueue = [];
const displaySourceRequests = new Map();
const displaySourceQueue = [];
let displaySourceRequest = null;
const backgroundRequestNotices = new Map();

// ---------- 统一会话上下文:mode 仅保留协议兼容值,不再驱动 UI 路由 ----------

/** @type {"prep" | "combat"} */
let currentMode = "prep";
let currentModeGeneration = 0;
let selectedSessionId = null;
let selectedTaskId = null;
/** @type {Map<string, { open: boolean, surface: "foundry" | "reader", generation: number | null }>} */
const sessionPanelStates = new Map();
const { SnapshotEvents, WorkspaceStore } = /** @type {any} */ (globalThis).ArcaneConversationState;
const eventInbox = new SnapshotEvents();
async function withSnapshotEvents(operation) {
  const captured = eventInbox.begin();
  try { return await operation(captured); }
  finally { eventInbox.end(captured); }
}
const workspaceStore = new WorkspaceStore();
let viewSeq = 0;
let viewEpoch = null;
let snapshotRequest = 0;
let restoringView = false;
let followLatest = true;
let draftRevision = 0;
let navigationRequest = 0;
const workspaceReady = new Set();
const syncingSessions = new Map();
const deletedSessions = new Set();
function forgetSession(id) {
  if (!id) return;
  stopRequests.delete(id);
  deletedSessions.add(id);
  sessionPanelStates.delete(id);
  dismissSessionToasts(id);
  workspaceReady.delete(id); syncingSessions.delete(id); outboxBySession.delete(id);
  const cleanup = workspaceStore.remove(id).catch(() => {});
  dismissBackgroundNoticesForSession(id);
  if (selectedSessionId === id) {
    snapshotRequest++; selectedSessionId = null; selectedTaskId = null;
    resetRequestState();
    historyPage = null; historyRetry = null; historyPageRequest++;
    resetConversation(); input.value = ""; pendingImages = []; draftRevision++; renderAttachStrip();
    attentionDrafts.clear(); attentionAttempts.clear(); showTaskState(null); showPendingModel(null);
    // 丢的是当前会话时留一句空态说明:只清空的话 body.home 布局下既没有欢迎页也没有任何
    // 文字(星芒/标题已被 resetConversation 摘出文档),回车也没有会话可发,看着像界面卡死。
    messages.append(el("p", "nav-empty-selection", t("navigation.emptySelection")));
  }
  return cleanup;
}
async function reconcileWorkspaces() {
  // 先定格"渲染层此刻认识哪些会话",再去问磁盘。sessionIdentities 在会话多时要跑上两秒,
  // 期间新认识的会话(如选完项目目录后 main 起的新会话)晚于 main 的答案——拿旧答案判它,
  // 活会话就被当成已删除丢掉:当前会话被清空,回车发送被静默吞掉。
  const known = new Set([...(await workspaceStore.keys()), ...outboxBySession.keys()]);
  if (selectedSessionId) known.add(selectedSessionId);
  const result = await window.arcane.sessionIdentities?.();
  if (!result?.ok) return;
  const existing = new Set(result.sessionIds);
  await Promise.all([...known].filter(id => !existing.has(id)).map(forgetSession));
}
let workspaceSaveTimer;
let activityView = null;
let activityReady = false;
let historyPage = null;
let historyPageRequest = 0;
let historyRetry = null;

async function showHistoryPage(query = {}, intent = "latest") {
  return withSnapshotEvents(async captured => {
    const id = selectedSessionId, request = ++historyPageRequest, navigation = navigationRequest;
    if (!id) return;
    saveWorkspace();
    document.querySelectorAll(".history-page-button").forEach(button => { if (button instanceof HTMLButtonElement) button.disabled = true; });
    try {
      const payload = await fetchSessionSnapshot(id, query);
      if (id !== selectedSessionId || request !== historyPageRequest || navigation !== navigationRequest) return;
      if (!payload.ok) throw new Error(payload.code);
      await installSnapshot(payload, intent, captured);
    } catch {
      if (id === selectedSessionId && request === historyPageRequest && navigation === navigationRequest) {
        historyRetry = { id, query, intent };
        showSyncStatus("chat.historyFailed", id);
      }
    } finally {
      if (id === selectedSessionId && request === historyPageRequest) document.querySelectorAll(".history-page-button").forEach(button => { if (button instanceof HTMLButtonElement) button.disabled = false; });
    }
  });
}

function renderHistoryNavigation() {
  if (!historyPage) return;
  const button = (label, query, intent) => {
    const node = el("button", "history-page-button", t(label));
    node.type = "button";
    node.addEventListener("click", () => { void showHistoryPage(query, intent); });
    return node;
  };
  if (historyPage.hasOlder && historyPage.firstKey != null) messages.prepend(button("chat.historyOlder", { before: historyPage.firstKey }, "older"));
  if (historyPage.hasNewer && historyPage.lastKey != null) messages.append(button("chat.historyNewer", { after: historyPage.lastKey }, "newer"));
}

function scheduleWorkspaceSave() {
  clearTimeout(workspaceSaveTimer);
  workspaceSaveTimer = setTimeout(saveWorkspace, 150);
}

function saveWorkspace() {
  if (restoringView || !selectedSessionId || !workspaceReady.has(selectedSessionId)) return;
  workspaceStore.save(selectedSessionId, { draft: input.value, images: pendingImages,
    attentionDrafts: Object.fromEntries([...attentionCards.keys()].map(id => [id, attentionDrafts.get(id) ?? ""])),
    attentionAttempts: Object.fromEntries([...attentionCards.keys()].filter(id => attentionAttempts.has(id)).map(id => [id, attentionAttempts.get(id)])),
    outbox: [...outboxFor(selectedSessionId).values()].map(item => ({ ...item, sending: false })) }).catch(() => { input.title = t("chat.draftSaveFailed"); });
}

async function installSnapshot(payload, pageIntent = "latest", requestEvents = []) {
  return withSnapshotEvents(async captured => {
    const id = payload.session?.id;
    if (!id || deletedSessions.has(id)) return;
    if (!acceptModeSnapshot(payload)) return;
    const token = ++snapshotRequest;
    const changed = selectedSessionId !== id;
    const keepReading = !changed && pageIntent === "refresh" && !followLatest;
    const previousSeq = viewSeq, previousEpoch = viewEpoch;
    historyRetry = null;
    activityReady = false;
    saveWorkspace();
    restoringView = true;
    syncIndicator.hidden = true;
    selectedSessionId = id;
    selectedArchived = (navigationView?.rows.get(id)?.archivedAt ?? payload.session?.archivedAt) != null;
    updateArchivedView();
    lastContactAt = Date.now();

    selectedTaskId = payload.task?.id ?? null;
    showTaskState(payload.task);
    showRetry(payload.inFlight?.retry);
    showPendingModel(payload.pendingModel);
    viewSeq = payload.inFlight?.seq ?? 0;
    viewEpoch = payload.inFlight?.runtimeEpoch ?? null;
    const navRow = navigationView?.rows.get(id);
    applySessionUi(navRow?.internal ? undefined : payload.cwd);
    applySessionPanelState(id);
    applySnapshotRequestState(id, payload, changed);
    if (changed) { input.value = ""; pendingImages = []; attentionDrafts.clear(); attentionAttempts.clear(); draftRevision++; renderAttachStrip(); }
    const revision = draftRevision;
    setTimeout(() => {
      if (token === snapshotRequest && restoringView) showSyncStatus("chat.syncing", id);
    }, 1000);
    let saved;
    try { saved = await workspaceStore.load(id); } catch { saved = {}; }
    if (token !== snapshotRequest || selectedSessionId !== id) return;
    if (!keepReading) historyPage = payload.historyPage ?? null;
    // keepReading 是"翻旧页不要被拽走",不是无中生有:只有之前已经 hasNewer 才保留,
    // 否则按 payload 的实际值——无差别置 true 会造出点进去是空页的「查看后续消息」
    else if (historyPage) historyPage = { ...historyPage, hasNewer: historyPage.hasNewer || Boolean(payload.historyPage?.hasNewer) };
    selectedTaskId = payload.task?.id ?? null;
    showTaskState(payload.task); showPendingModel(payload.pendingModel);
    viewSeq = payload.inFlight?.seq ?? 0; viewEpoch = payload.inFlight?.runtimeEpoch ?? null;
    if (keepReading && viewEpoch === previousEpoch) viewSeq = Math.max(viewSeq, previousSeq);
    if (!keepReading) renderHistory(payload.history ?? [], payload.inFlight, Boolean(payload.busy), historyPage);
    else { setBusy(Boolean(payload.busy)); messages.querySelectorAll(".history-page-button").forEach(node => node.remove()); }
    renderHistoryNavigation();
    if (payload.modelLabel) updateModelLabels(payload.modelLabel);
    if (typeof payload.supportsImages === "boolean") modelSupportsImages = payload.supportsImages;
    for (const attention of payload.attentions ?? []) renderAttention(attention);
    for (const approval of payload.approvals ?? []) addApprovalCard(approval);
    if (payload.recoveryWarning) addStatus(payload.recoveryWarning);
    resetInputStates();
    for (const item of payload.inputs ?? []) {
      noteInputState(item.commandId, item.state, { inputId: item.id, text: item.text, images: item.images }, true);
      if (item.state === "interrupted") {
        renderRecoveredInput(item);
        continue;
      }
      if (item.state === "queued") {
        // 统一助手:排队消息只在队列列表展示。
        continue;
      }
      const historyNode = item.messageKey ? messageNode(item.messageKey) : null;
      if (historyNode instanceof HTMLElement) {
        historyNode.dataset.commandId = item.commandId;
        updateInputReceipt(item.commandId, item.state);
        continue;
      }
      if (["accepted", "dispatching", "context"].includes(item.state)) {
        if (ensureInputBubble(item.commandId)) updateInputReceipt(item.commandId, item.state);
      }
    }
    const replay = eventInbox.after([...requestEvents, ...captured], id, viewEpoch, viewSeq);
    restoringView = false;
    if (replay === null) { setTimeout(() => { void resyncSelected(); }, 0); return; }
    for (const event of replay) receiveEvent(event, true);
    if (token !== snapshotRequest || selectedSessionId !== id) return;
    for (const [attentionId, draft] of Object.entries(saved.attentionDrafts ?? {})) if (!attentionDrafts.has(attentionId)) attentionDrafts.set(attentionId, draft);
    for (const [attentionId, attempt] of Object.entries(saved.attentionAttempts ?? {})) if (!attentionAttempts.has(attentionId)) attentionAttempts.set(attentionId, attempt);
    for (const [attentionId, card] of attentionCards) {
      const answer = card.querySelector("textarea");
      if (answer && !answer.value) answer.value = attentionDrafts.get(attentionId) ?? "";
    }
    workspaceReady.add(id);
    if (!outboxBySession.has(id)) outboxBySession.set(id, new Map((saved.outbox ?? []).map(item => [item.context.commandId, { ...item, recovered: true, sending: false }])));
    const acceptedCommands = new Set([...(payload.acceptedCommandIds ?? []), ...(payload.inputs ?? []).map(item => item.commandId)]);
    for (const [commandId, submission] of outboxFor(id)) {
      if (acceptedCommands.has(commandId)) { outboxFor(id).delete(commandId); continue; }
      if (submission.recovered) { renderRecoveredInput({ ...submission, commandId }, submission); continue; }
      const node = submissionNode(submission);
      updateInputReceipt(commandId, "uncertain");
      const retry = el("button", "retry-input", t("chat.input.retry"));
      retry.addEventListener("click", () => { void sendSubmission(submission); });
      mountRetryInput(node, retry);
    }
    if (revision === draftRevision) {
      input.value = saved.draft ?? "";
      pendingImages = saved.images ?? [];
      renderAttachStrip(); autosize();
    }
    followLatest = !keepReading && !["older", "newer"].includes(pageIntent) && !historyPage?.hasNewer;
    if (followLatest) scrollToEnd(true);
    else if (!keepReading) messages.scrollTo({ top: pageIntent === "older" ? messages.scrollHeight : 0, behavior: "instant" });
    updateScrollButton();
    activityReady = true;
    dismissSessionToasts(id);
    if (changed || pageIntent === "latest") void activityView?.opened(id);
    if (pendingNotificationDrain) { pendingNotificationDrain = false; void openNotificationTarget(); }
    syncIndicator.hidden = true;

    if (revision !== draftRevision) saveWorkspace();
    activityView?.render();
    pruneOutboxes();
    if (changed) refreshSessions();
  });
}

async function resyncSelected() {
  return withSnapshotEvents(async captured => {
    const id = selectedSessionId;
    const token = snapshotRequest;
    const navigation = navigationRequest;
    if (!id) return;
    const previous = syncingSessions.get(id);
    if (previous?.navigation === navigation) return;
    const request = { token, navigation };
    syncingSessions.set(id, request);
    lastContactAt = Date.now();
    const stillCurrent = () => selectedSessionId === id && snapshotRequest === token && navigationRequest === navigation;
    const indicatorTimer = setTimeout(() => {
      if (stillCurrent()) showSyncStatus("chat.syncing", id);
    }, 1000);
    try {
      saveWorkspace();
      const payload = await fetchSessionSnapshot(id);
      if (!stillCurrent()) return;
      if (!payload.ok) throw new Error(payload.code);
      await installSnapshot(payload, "refresh", captured);
    } catch {
      if (stillCurrent()) showSyncStatus("chat.syncFailed", id);
    } finally {
      clearTimeout(indicatorTimer);
      if (syncingSessions.get(id) === request) syncingSessions.delete(id);
      activityView?.updateReading();
    }
  });
}

function receiveEvent(event, replay = false) {
  if (event.type === "navigation_changed") {
    if (navigationView?.rows.has(event.sessionId)) {
      const row = navigationView.rows.get(event.sessionId);
      delete row.archivedAt; delete row.pinnedOrder; delete row.customTitle;
      Object.assign(row, event.metadata);
      updateArchivedView();
    }
    void refreshSessions(); return;
  }
  if (event.type === "panel_pointer") { navigationView?.searchDialog?.close(); setDrawer(false); return; }
  if (event.type === "panel_status") { handlePanelStatus(event); return; }
  if (event.type === "pet_mode") { handlePetModeEvent(event); return; }
  if (event.type === "task_toast") { handleTaskToastEvent(event); return; }
  if (event.type === "activity_removed") forgetSession(event.sessionId);
  else if (event.sessionId && deletedSessions.has(event.sessionId)) return;
  if (event.type === "background_permission_request") {
    if (event.sessionId && event.sessionId === selectedSessionId) receivePermissionRequest(event);
    else showBackgroundRequestNotice(event, "permission");
    return;
  }
  if (event.type === "background_display_request") {
    if (event.sessionId && event.sessionId === selectedSessionId) receiveDisplaySourceRequest(event);
    else showBackgroundRequestNotice(event, "display");
    return;
  }
  if (event.type === "permission_resolved" || event.type === "display_source_resolved") dismissBackgroundNoticeForRequest(event.requestId);
  if (event.type === "notification_target") {
    if (event.notice) pendingDirectNotification = event;
    if (activityReady) void openNotificationTarget();
    else pendingNotificationDrain = true;
    return;
  }
  if (activityView?.receive(event)) return;
  if (!replay) eventInbox.record(event);
  if (!replay && (["message", "agent_end"].includes(event.type) || (event.type === "input_state" && event.state === "consumed"))) scheduleSessionMetadata();
  if (event.type === "task_state" && event.sessionId &&
    (stopRequests.get(event.sessionId)?.taskId === event.task.id || ["running", "queued"].includes(event.task.state))) {
    reconcileStopRequest(event.sessionId, event.task);
  }
  if (event.sessionId && event.sessionId === selectedSessionId && Number.isInteger(event.seq)) {
    if (restoringView) return;
    if (event.runtimeEpoch !== viewEpoch || event.seq > viewSeq + 1) { void resyncSelected(); return; }
    if (event.seq <= viewSeq) return;
    viewSeq = event.seq;
    if (!replay) lastContactAt = Date.now();
    if (historyPage?.hasNewer && ["message", "message_delta", "tool_start", "tool_end", "agent_settled", "compaction_start", "compaction_end"].includes(event.type)
      && !toolCards.has(event.toolCallId) && !streamBubbles.has(event.key) && !thinkBlocks.has(event.key)) {
      updateScrollButton(); activityView?.updateReading(); return;
    }
  }
  onEvent(event);
  if (event.sessionId === selectedSessionId && event.type === "agent_end" && historyPage && messages.children.length > 220) void resyncSelected();
  activityView?.updateReading();
}
let lastPrepCwd = null;

/** @returns {ArcaneModeContext} */
function modeContext() {
  return { mode: "prep", generation: currentModeGeneration,
    sessionId: selectedSessionId, taskId: selectedTaskId };
}

function sameModeContext(context) {
  return context.mode === "prep" && context.generation === currentModeGeneration
    && context.sessionId === selectedSessionId;
}

/** 拒绝比当前 UI 更旧的 main 快照，避免迟到响应把界面切回去。 */
function acceptModeSnapshot(payload) {
  const generation = Number(payload?.generation);
  if (Number.isInteger(generation)) {
    if (generation < currentModeGeneration) return false;
    currentModeGeneration = generation;
  }
  return true;
}

// 空会话(welcome 显示中)或历史会话尚未绑定真实项目目录时显示目录 chip;
// 对齐 kimi web:选文件夹 = 在它的工作区开新会话。
let conversationEmpty = true;

function syncDirChip() {
  const show = conversationEmpty || !lastPrepCwd;
  dirChip.style.display = show ? "" : "none";
  dirContext.hidden = !show;
  if (!show) closeDirPopup();
}

// 队列列表(spec §3⑤):排队消息不进对话流,在 composer 上方成行(立即/编辑/删除)。
// 按 commandId 跟踪 input_state 迁移;恢复快照时整体重建;事件只在查看该会话时到达。
const inputMetaByCommand = new Map(); // commandId -> { inputId, text, images }
const inputStateByCommand = new Map(); // commandId -> 非终态 state
const inputTerminalStates = ["consumed", "handled", "cancelled", "failed", "interrupted"];

function inputBubbleNode(commandId) {
  return /** @type {HTMLElement} */ (messages.querySelector('[data-command-id="' + CSS.escape(commandId) + '"]'));
}
function ensureInputBubble(commandId) {
  const existing = inputBubbleNode(commandId);
  if (existing) return existing;
  const meta = inputMetaByCommand.get(commandId);
  if (!meta || typeof meta.text !== "string") return null;
  const node = addMessage("user", meta.text, meta.images, "input:" + commandId);
  node.dataset.commandId = commandId;
  return node;
}

function syncQueueList() {
  const queued = [...inputStateByCommand.entries()].filter(([, state]) => state === "queued");
  const show = queued.length > 0;
  queueList.style.display = show ? "" : "none";
  input.placeholder = show ? t("chat.input.queuePlaceholder") : t("composer.placeholder");
  if (!show) return;
  queueList.textContent = "";
  let ord = 0;
  for (const [commandId] of queued) {
    ord += 1;
    const meta = inputMetaByCommand.get(commandId);
    const row = el("div", "queue-row");
    row.appendChild(el("span", "queue-ord", `${ord}.`));
    row.appendChild(el("span", "queue-text", meta?.text ?? ""));
    for (const [action, label, titleKey] of /** @type {const} */ ([
      ["steer", "↑", "chat.input.queueNow"],
      ["edit", "✎", "chat.input.queueEdit"],
      ["cancel", "×", "chat.input.queueRemove"],
    ])) {
      const button = el("button", "", label);
      button.title = t(titleKey);
      button.addEventListener("click", () => void queueAction(commandId, action));
      row.appendChild(button);
    }
    queueList.appendChild(row);
  }
}

function noteInputState(commandId, state, meta = null, fromSnapshot = false) {
  if (meta) inputMetaByCommand.set(commandId, { ...inputMetaByCommand.get(commandId), ...meta });
  const previous = inputStateByCommand.get(commandId);
  if (previous === state) return;
  if (inputTerminalStates.includes(state)) inputStateByCommand.delete(commandId);
  else inputStateByCommand.set(commandId, state);
  // 气泡迁移(实时事件):queued 移出对话流;投递/失败离开队列后在底部重建。
  // cancelled 不重建、已有的也移除——排队中取消 = 从没发出去,不该在对话流里留痕
  // (✎ 编辑的文本已回填 composer,更不会丢)。
  // 快照恢复不走这里——installSnapshot 的 inputs 循环自己负责落位(给历史节点打
  // data-command-id / 补回显),抢跑会在去重标记打好之前往底部重复建气泡。
  if (!fromSnapshot) {
    if (state === "queued" || state === "cancelled") inputBubbleNode(commandId)?.remove();
    else ensureInputBubble(commandId);
  }
  syncQueueList();
}

function resetInputStates() {
  inputMetaByCommand.clear();
  inputStateByCommand.clear();
  syncQueueList();
}

async function queueAction(commandId, action) {
  const meta = inputMetaByCommand.get(commandId);
  if (!meta?.inputId) return;
  if (action === "edit") {
    // 取消 + 文本回填 composer(图片不还原,与 Kimi 召回一致);cancelled 不落气泡——没发出去过。
    const result = await window.arcane.updateQueuedInput(modeContext(), meta.inputId, "cancel");
    if (result?.ok && typeof meta.text === "string") {
      input.value = meta.text;
      autosize();
      input.focus();
    }
    return;
  }
  const result = await window.arcane.updateQueuedInput(modeContext(), meta.inputId, action);
  // 改道后立即离开用户队列;投递时 context 事件把气泡放回对话流。
  if (result?.ok && action === "steer") {
    inputStateByCommand.set(commandId, "dispatching");
    syncQueueList();
  }
}

function applySessionUi(cwd) {
  syncDirChip();
  syncQueueList();
  lastPrepCwd = cwd || null;
  const dirIcon = document.createElement("span");
  dirIcon.className = "dir-icon";
  dirIcon.setAttribute("aria-hidden", "true");
  dirIcon.innerHTML = DIR_ICON_SVG;
  const dirLabel = document.createElement("span");
  dirLabel.className = "dir-label";
  const dirCaret = document.createElement("span");
  dirCaret.className = "caret";
  dirCaret.setAttribute("aria-hidden", "true");
  dirCaret.innerHTML = CHEVRON_SVG;
  if (cwd) {
    dirLabel.textContent = cwd.split(/[\\/]/).filter(Boolean).pop() ?? cwd;
    dirChip.title = t("header.dir.titleWith", { path: cwd });
  } else {
    dirLabel.textContent = t("header.dir.chooseLabel");
    dirChip.title = t("header.dir.chooseTitle");
  }
  dirChip.replaceChildren(dirIcon, dirLabel, dirCaret);
  // 未选目录 = 主页第一动作:虚线请柬样式(见 .chip.dir.empty)
  dirChip.classList.toggle("empty", !cwd);
}

// 工作区下拉(kimi web 式):点 chip 列"最近的文件夹"(当前项 ✓),底部"选择文件夹…"走系统对话框。
// 来源 = 当前目录 + 侧边栏导航里的真实项目(内部兜底/历史 combat 内部工作区由 main 标 internal,跳过)。
function recentPrepDirs() {
  const seen = new Set();
  const out = [];
  const push = cwd => {
    if (!cwd || typeof cwd !== "string") return;
    const key = cwd.toLowerCase();
    if (seen.has(key)) return;
    seen.add(key);
    out.push(cwd);
  };
  push(lastPrepCwd);
  if (navigationView?.rows) {
    for (const row of navigationView.rows.values()) {
      if (out.length >= 8) break;
      if (row && !row.internal) push(row.cwd);
    }
  }
  return out;
}

function closeDirPopup() {
  dirPopup.hidden = true;
  dirChip.classList.remove("open");
}

// choose-dir(系统对话框)与下拉点选共用同一段收尾:换目录 = main 已起新空会话
async function applyPrepDirResult(context, result) {
  if (!result?.ok) {
    if (!result?.canceled) {
      addStatus(t("chat.status.prepDirFailed", {
        error: result?.error ? fmtIpc(result.error) : t("common.unknown"),
      }));
    }
    return;
  }
  if (!sameModeContext(context)) return;
  acceptModeSnapshot(result);
  applySessionUi(result.cwd);
  invalidateSlashItems(); // cwd 变了,项目级 skills/模板可能不同
  // 换目录 = main 侧已开新 session,session_switched 事件会带历史来
  refreshSessions();
}

async function pickPrepDir(dirPath) {
  closeDirPopup();
  // 点当前已选目录 = 无事发生,不要为它重启会话
  if (dirPath != null && lastPrepCwd && dirPath.toLowerCase() === lastPrepCwd.toLowerCase()) return;
  const context = modeContext();
  const result = dirPath == null
    ? await window.arcane.prepChooseDir(context)
    : await window.arcane.prepSetDir(context, dirPath);
  await applyPrepDirResult(context, result);
}

function openDirPopup() {
  const dirs = recentPrepDirs();
  dirPopup.replaceChildren();
  if (dirs.length) {
    const head = document.createElement("div");
    head.className = "dir-popup-head";
    head.textContent = t("dirPopup.recent");
    dirPopup.append(head);
    for (const cwd of dirs) {
      const item = document.createElement("button");
      item.type = "button";
      item.className = "dir-item";
      item.title = cwd;
      const icon = document.createElement("span");
      icon.className = "dir-icon";
      icon.setAttribute("aria-hidden", "true");
      icon.innerHTML = DIR_ICON_SVG;
      const text = document.createElement("span");
      text.className = "dir-text";
      const name = document.createElement("span");
      name.className = "dir-name";
      name.textContent = cwd.split(/[\\/]/).filter(Boolean).pop() ?? cwd;
      const pathEl = document.createElement("span");
      pathEl.className = "dir-path";
      pathEl.textContent = cwd;
      text.append(name, pathEl);
      item.append(icon, text);
      if (lastPrepCwd && cwd.toLowerCase() === lastPrepCwd.toLowerCase()) {
        const check = document.createElement("span");
        check.className = "dir-check";
        check.textContent = "✓";
        item.append(check);
      }
      item.addEventListener("click", () => { void pickPrepDir(cwd); });
      dirPopup.append(item);
    }
  }
  const choose = document.createElement("button");
  choose.type = "button";
  choose.className = "dir-item dir-choose";
  choose.textContent = t("dirPopup.choose");
  choose.addEventListener("click", () => { void pickPrepDir(null); });
  dirPopup.append(choose);
  dirPopup.hidden = false;
  dirChip.classList.add("open");
}

dirChip.addEventListener("click", () => {
  if (dirPopup.hidden) openDirPopup(); else closeDirPopup();
});
document.addEventListener("mousedown", (e) => {
  if (!dirPopup.hidden && e.target instanceof Node && !dirPopup.contains(e.target) && !dirChip.contains(e.target)) closeDirPopup();
});
document.addEventListener("keydown", (e) => {
  if (e.key === "Escape" && !dirPopup.hidden) closeDirPopup();
});

// ---------- scrolling ----------

function nearBottom() {
  return messages.scrollHeight - messages.scrollTop - messages.clientHeight < 80;
}

function scrollToEnd(force = false) {
  if (restoringView) return;
  if (force && historyPage?.hasNewer) { void showHistoryPage({}, "latest"); return; }
  if (force || followLatest) {
    if (force) followLatest = true;
    // Smooth programmatic scrolling emits intermediate positions which look
    // like a user leaving the live tail and turn off following new output.
    messages.scrollTo({ top: messages.scrollHeight, behavior: "instant" });
  }
  updateScrollButton();
}

function updateScrollButton() {
  scrollBottomBtn.style.bottom = `${Math.max(12, innerHeight - messages.getBoundingClientRect().bottom + 8)}px`;
  scrollBottomBtn.classList.toggle("show", Boolean(historyPage?.hasNewer) || (!nearBottom() && messages.scrollHeight > messages.clientHeight));
}

messages.addEventListener("scroll", () => {
  if (!restoringView) followLatest = !historyPage?.hasNewer && nearBottom();
  updateScrollButton();
});
scrollBottomBtn.addEventListener("click", () => scrollToEnd(true));

// ---------- helpers ----------

// 空会话 = 主页布局:composer 浮到视觉中心(ZCode 式),建议 chips 横排在卡片下方;
// 有消息后回落底部。纯 CSS(body.home)切换,composer 节点不挪窝——resetConversation
// 的 innerHTML="" 会清空 messages,把 composer 挪进去会被连根销毁。
function syncHomeLayout() {
  document.body.classList.toggle("home", conversationEmpty);
}

// 欢迎页用显示/隐藏而不是移除:切换到空的全新会话时要能再展示回来。
function dismissWelcome() {
  welcome.style.display = "none";
  conversationEmpty = false;
  syncDirChip();
  syncHomeLayout();
}

function showWelcome() {
  if (!welcome.isConnected) messages.appendChild(welcome);
  welcome.style.display = "";
  // resetConversation 的 innerHTML="" 会把 welcome 摘出文档,语言热切换的
  // 全量回填扫不到脱节的它;重新上树时补翻一次(连带 chip 的 data-prompt)。
  window.ArcaneI18n?.apply(welcome);
  conversationEmpty = true;
  syncDirChip();
  syncHomeLayout();
}

// markdown 渲染管线(marked + KaTeX + hljs + mermaid)在 markdown.js。
// tsc 把 renderer 各 classic script 当模块(全局函数互不可见),故入口走 window 钩子。

function el(tag, className, text) {
  const node = document.createElement(tag);
  if (className) node.className = className;
  if (text != null) node.textContent = text;
  return node;
}

/** 渲染 markdown 到容器;实现在 markdown.js(挂 window.arcaneMd),缺失时兜底纯文本。 */
function renderMarkdown(container, text) {
  const md = /** @type {any} */ (window).arcaneMd;
  if (md?.render) {
    md.render(container, text);
  } else {
    container.textContent = text;
  }
}

// ---------- ② 消息体里的 .md 路径 → 右屏阅读器(md-reader-spec §4.2/§8) ----------

// 委托挂在消息列表上而不是每个锚点:历史回显、流式定稿、翻页都会重建消息体,
// 逐个绑定既漏又贵。锚点没有 href(file:// 下会把整个页面导航走),所以键盘激活也在这里。
messages.addEventListener("click", event => {
  if (event.button !== 0) return; // 中键/右键不打开阅读器,留给浏览器默认行为
  const anchor = /** @type {Element | null} */ (event.target)?.closest("a.md-path");
  if (anchor) openNote(/** @type {HTMLElement} */ (anchor));
});
messages.addEventListener("keydown", event => {
  if (event.key !== "Enter" && event.key !== " ") return;
  const anchor = /** @type {Element | null} */ (event.target)?.closest("a.md-path");
  if (!anchor) return;
  event.preventDefault();
  openNote(/** @type {HTMLElement} */ (anchor));
});

/** 把锚点上的原始路径交给 main:规范化、resolve、围栏、读取都在那边一次做完(§7)。
    结果不消费:读链失败也在阅读器里出错误页,chat 侧不弹任何东西(design-rules R5)。 */
function openNote(anchor) {
  const path = anchor.dataset.mdPath;
  if (!path) return;
  window.arcane.openMdReader(path, panelActionContext()).catch(() => { /* main 不可用时聊天本身也已经不可用 */ });
}

// ---------- messages ----------

// /skill:xxx 被 pi 展开成 <skill>...</skill> 全文存进历史;回显时折成小卡
const SKILL_BLOCK_RE = /^<skill name="([^"]+)" location="[^"]*">\n[\s\S]*?\n<\/skill>(?:\n\n([\s\S]+))?$/;
// 发送当时的本地回显还是 /skill: 原文(pi 的展开结果只存在于历史),同样折成小卡
const SKILL_CMD_RE = /^\/skill:(\S+)(?:\s+([\s\S]+))?$/;
// 附图落盘:main 追加的 inbox 路径注解读起来很吵,历史回显时折成一行小字
const INBOX_NOTE_RE = /\n\n\[附带图片已存为本地文件:([^\]]+)\]$/;

/** skill 回显小卡;bodyText 为 null 时(发送当时的本地回显)只渲染头,全文要等历史恢复。 */
function buildSkillEchoCard(name, bodyText) {
  const card = el("div", "skill-echo");
  const head = el("div", "skill-echo-head");
  head.append(document.createTextNode(`📖 skill: ${name}`));
  if (bodyText == null) {
    card.appendChild(head);
    return card;
  }
  head.appendChild(el("span", "chevron", "▸"));
  const body = el("div", "skill-echo-body");
  body.textContent = bodyText;
  head.addEventListener("click", () => card.classList.toggle("open"));
  card.append(head, body);
  return card;
}

function renderUserText(node, text) {
  const skill = text.match(SKILL_BLOCK_RE);
  if (skill) {
    const [, name, args] = skill;
    // 全文从 history 取,展开才可见;去掉首行 References 说明噪音
    const bodyText = text.replace(/^<skill[^>]*>\nReferences are relative to[^\n]*\n+/, "").replace(/\n<\/skill>[\s\S]*$/, "").trim();
    node.appendChild(buildSkillEchoCard(name, bodyText));
    if (args?.trim()) node.appendChild(el("div", "skill-echo-args", args.trim()));
    return;
  }
  const cmd = text.match(SKILL_CMD_RE);
  if (cmd) {
    const [, name, args] = cmd;
    node.appendChild(buildSkillEchoCard(name, null));
    if (args?.trim()) node.appendChild(el("div", "skill-echo-args", args.trim()));
    return;
  }
  const inbox = text.match(INBOX_NOTE_RE);
  const display = inbox ? text.slice(0, text.length - inbox[0].length) : text;
  node.textContent = display;
  if (inbox) {
    const count = inbox[1].split(";").length;
    node.appendChild(el("div", "inbox-note", t("chat.inboxNote", { count })));
  }
}

function errorDetail(raw) {
  const text = String(raw || "");
  const key = /(?:\b401\b|invalid.api.key|invalid_authentication|expired.*key)/i.test(text) ? "chat.error.auth"
    : /(?:\b403\b|AccessDenied|access.*denied|permission.*denied)/i.test(text) ? "chat.error.access"
    : /(?:\b429\b|rate.limit|too many requests)/i.test(text) ? "chat.error.rate"
    : /(?:timeout|timed out)/i.test(text) ? "chat.error.timeout"
    : /(?:ECONN|ENOTFOUND|fetch failed|network error|ERR_CONNECTION)/i.test(text) ? "chat.error.connection" : "chat.error.generic";
  const container = el("div", "error-message");
  container.append(el("div", "error-summary", t(key)));
  if (text) {
    const details = el("details", "error-detail");
    details.append(el("summary", "", t("chat.error.details")), el("pre", "", text));
    container.append(details);
  }
  return container;
}

function addErrorMessage(raw, key) {
  closeWorkBlock(); dismissWelcome();
  const node = el("div", "msg assistant");
  if (key) node.dataset.itemKey = key;
  node.append(errorDetail(raw)); messages.append(node); scrollToEnd();
  return node;
}

function addMessage(role, text, images, key = null) {
  closeWorkBlock(); // 最终回答/新 user 消息落在块外
  dismissWelcome();
  const node = el("div", `msg ${role}`);
  if (key) node.dataset.itemKey = key;
  if (role === "assistant") {
    const body = el("div", "body");
    renderMarkdown(body, text);
    node.appendChild(body);
  } else {
    renderUserText(node, text);
  }
  if (images?.length) {
    const wrap = el("div", "msg-images");
    for (const item of images) {
      const img = document.createElement("img");
      img.src = item.previewUrl ?? `data:${item.mimeType ?? "image/png"};base64,${item.data}`;
      img.alt = t("chat.attach.alt");
      wrap.appendChild(img);
    }
    node.appendChild(wrap);
  }
  messages.appendChild(node);
  scrollToEnd();
  return node;
}

function addStatus(text) {
  closeWorkBlock();
  const node = el("div", "status-line", text);
  messages.appendChild(node);
  scrollToEnd();
  return node;
}

function streamBubble(key) {
  let bubble = streamBubbles.get(key);
  if (bubble) return bubble;
  closeWorkBlock(); // assistant 文本(含轮间插叙)不属于工作过程块
  dismissWelcome();
  bubble = el("div", "msg assistant streaming");
  bubble.dataset.itemKey = key;
  const body = el("div", "body");
  bubble.appendChild(body);
  messages.appendChild(bubble);
  streamBubbles.set(key, bubble);
  return bubble;
}

// ---------- thinking(思考过程一行折叠,参考 kimi code web 的 turn-fold) ----------

// ---- 工作过程折叠块:一轮里的 thinking + 工具卡片收进一个 <details>;
// 默认折叠,摘要行显示实时活动,turn 结束写入耗时。统一助手对所有会话启用。
let workBlock = null; // { root, summary, body, steps, firstAt, lastAt, activeTools, thinkingActive }

/** thinking / 工具卡片的挂载点 = 工作过程块。 */
function workTarget() {
  if (!workBlock) {
    const root = el("details", "work-process");
    root.open = false; // 默认折叠,摘要行实时显示步骤与当前活动
    const summary = el("summary", null, t("chat.workProcess"));
    const body = el("div", "wp-body");
    root.append(summary, body);
    messages.appendChild(root);
    workBlock = {
      root,
      summary,
      body,
      steps: 0,
      firstAt: Date.now(),
      lastAt: Date.now(),
      activeTools: new Map(),
      thinkingActive: false,
    };
  }
  return workBlock.body;
}

/** 刷新工作过程摘要行:步数 + 最近活动工具/思考提示,并同步活动态 class。 */
function updateWorkSummary() {
  if (!workBlock) return;
  const stepPart = workBlock.steps > 0 ? t("chat.workSteps", { count: workBlock.steps }) : "";
  let livePart = "";
  if (workBlock.activeTools.size > 0) {
    const active = [...workBlock.activeTools.values()];
    livePart = ` · ${active[active.length - 1]}`;
  } else if (workBlock.thinkingActive) {
    livePart = ` · ${t("chat.thinking")}`;
  }
  workBlock.summary.textContent = `${t("chat.workProcess")}${stepPart}${livePart}`;
  workBlock.root.classList.toggle("is-active", workBlock.activeTools.size > 0 || workBlock.thinkingActive);
}

/** 收尾并折叠当前工作过程块(新消息/turn 结束/历史分组时调用)。 */
function closeWorkBlock(timed = true) {
  if (!workBlock) return;
  workBlock.root.classList.remove("is-active");
  const secs = Math.max(0.1, (workBlock.lastAt - workBlock.firstAt) / 1000).toFixed(1);
  const stepPart = workBlock.steps > 0 ? t("chat.workSteps", { count: workBlock.steps }) : "";
  workBlock.summary.textContent = `${t("chat.workProcess")}${stepPart}${timed ? ` · ${secs}s` : ""}`;
  workBlock.root.open = false;
  workBlock = null;
}

function thinkBlock(key) {
  let entry = thinkBlocks.get(key);
  if (entry) return entry;
  dismissWelcome();
  const block = el("div", "think");
  block.dataset.itemKey = "think:" + key;
  const head = el("button", "think-head");
  const label = el("span", "think-label", t("chat.thinking"));
  const chev = el("span", "chev", "▸");
  head.append(label, chev);
  const body = el("div", "think-body");
  block.append(head, body);
  head.addEventListener("click", () => block.classList.toggle("open"));
  workTarget().appendChild(block);
  if (workBlock) {
    workBlock.root.dataset.itemKey ||= "work:" + key;
    if (workBlock.body.contains(block)) workBlock.lastAt = Date.now();
    workBlock.thinkingActive = true;
    updateWorkSummary();
  }
  entry = { block, label, body, startAt: Date.now() };
  thinkBlocks.set(key, entry);
  return entry;
}

function settleThinkBlock(key, thinking) {
  const entry = thinkBlocks.get(key);
  if (!entry) return;
  if (thinking) entry.body.textContent = thinking; // 终稿为准,丢掉流式累积
  const secs = ((Date.now() - entry.startAt) / 1000).toFixed(1);
  entry.label.textContent = t("chat.thinkingDone", { secs });
  entry.block.classList.add("settled");
  if (workBlock) {
    workBlock.thinkingActive = false;
    updateWorkSummary();
  }
}

/** 历史回放用:无计时的已定稿思考块。 */
function renderThinkingHistory(key, thinking) {
  const entry = thinkBlock(key);
  entry.body.textContent = thinking;
  entry.label.textContent = t("chat.thinkingSettled");
  entry.block.classList.add("settled");
  if (workBlock) {
    workBlock.thinkingActive = false;
    updateWorkSummary();
  }
}

// ---------- tool cards ----------

const PRIMARY_ARG_KEYS = [
  "path", "file_path", "filePath", "command", "cmd", "script",
  "pattern", "query", "url", "uri", "scene", "actor", "target",
  "name", "title", "description", "prompt", "id",
];

function compactLine(value, limit = 80) {
  const clean = String(value ?? "").split(/\r?\n/)[0].replace(/\s+/g, " ").trim();
  if (!clean) return "";
  return clean.length > limit ? `${clean.slice(0, limit - 1)}…` : clean;
}

function summarizePrimaryParam(rawArgs, limit = 80) {
  if (rawArgs == null) return "";
  let input = rawArgs;
  if (typeof input === "string") {
    const trimmed = input.trim();
    if (!trimmed || trimmed === "{}" || trimmed === '""') return "";
    if (trimmed.startsWith("{") && trimmed.endsWith("}")) {
      try { input = JSON.parse(trimmed); }
      catch { return compactLine(trimmed, limit); }
    } else {
      return compactLine(trimmed, limit);
    }
  }
  if (typeof input !== "object" || Array.isArray(input)) {
    return typeof input === "number" || typeof input === "boolean" ? String(input) : "";
  }
  const record = /** @type {Record<string, any>} */ (input);
  const entries = Object.entries(record).filter(([, v]) => v != null && v !== "");
  if (entries.length === 0) return "";

  const filePath = record.path ?? record.file_path ?? record.filePath;
  if (typeof filePath === "string" && filePath.trim()) {
    const pattern = typeof record.pattern === "string" && record.pattern.trim() ? record.pattern.trim() : "";
    if (pattern) return compactLine(`${pattern} · ${filePath.trim()}`, limit);
    const start = Number.isFinite(Number(record.offset ?? record.start_line ?? record.line_start))
      ? Number(record.offset ?? record.start_line ?? record.line_start)
      : null;
    const len = Number.isFinite(Number(record.limit ?? record.length))
      ? Number(record.limit ?? record.length)
      : null;
    const end = Number.isFinite(Number(record.end_line ?? record.line_end))
      ? Number(record.end_line ?? record.line_end)
      : (start != null && len != null && len > 0 ? start + len - 1 : null);
    const suffix = start != null && end != null ? `:${start}-${end}` : start != null ? `:${start}` : "";
    return compactLine(`${filePath.trim()}${suffix}`, limit);
  }

  for (const key of PRIMARY_ARG_KEYS) {
    const val = record[key];
    if (typeof val === "string" && val.trim()) return compactLine(val, limit);
    if (typeof val === "number" && Number.isFinite(val)) return String(val);
  }
  const firstString = entries.find(([, v]) => typeof v === "string" && v.trim().length > 0);
  if (firstString) return compactLine(firstString[1], limit);
  const firstPrimitive = entries.find(([, v]) => typeof v === "number" || typeof v === "boolean");
  if (firstPrimitive) return compactLine(`${firstPrimitive[0]}=${firstPrimitive[1]}`, limit);
  return "";
}

function summarizeArgs(toolName, args) {
  if (!args) return "";
  try {
    switch (toolName) {
      case "foundry_open":
        return args.url ?? t("chat.card.defaultUrl");
      case "browser_evaluate":
      case "map_page_eval": {
        const first = String(args.code ?? "").split("\n")[0].trim();
        return first.length > 90 ? first.slice(0, 90) + "…" : first;
      }
      case "combat_execute_turn": {
        if (Array.isArray(args.actions) && args.actions.length > 0) {
          return args.actions.map((a) => a?.actionId ?? "?").join("; ") + (args.advance ? " [advance]" : "");
        }
        return (args.actionId ?? "(no action)") + (args.advance ? " [advance]" : "");
      }
      case "foundry_execute_action":
        return t("chat.card.actionCount", { count: args.actions?.length ?? 1 });
      case "foundry_conditions_set":
        return (args.conditions ?? []).map(condition => `${condition.key}: ${condition.active ? "+" : "−"}`).join(", ");
      case "web_search": {
        const q = String(args.query ?? "").trim();
        return q.length > 80 ? `“${q.slice(0, 80)}…”` : `“${q}”`;
      }
      case "web_fetch": {
        const url = String(args.url ?? "").trim();
        return url.length > 100 ? `${url.slice(0, 100)}…` : url;
      }
      default:
        return summarizePrimaryParam(args);
    }
  } catch {
    return "";
  }
}

function resultText(result) {
  if (result == null) return "";
  if (typeof result === "string") return result;
  if (Array.isArray(result?.content)) {
    return result.content
      .filter((part) => part?.type === "text")
      .map((part) => part.text)
      .join("\n");
  }
  try {
    return JSON.stringify(result, null, 2);
  } catch {
    return String(result);
  }
}

/** 后台会话的隐藏视图回执（hidden:true）是执行事实，渲染为不可变标记。 */
function hiddenReceipt(event, text) {
  if (event?.hidden === true) return true;
  if (typeof text !== "string" || !text.trim()) return false;
  try {
    const parsed = JSON.parse(text);
    return parsed?.hidden === true || parsed?.data?.hidden === true || parsed?.meta?.hidden === true;
  } catch {
    return false;
  }
}

/** Try to pull a Turn Protocol four-state receipt status out of a tool result. */
function receiptStatus(text) {
  try {
    const parsed = JSON.parse(text);
    const status = parsed?.status ?? parsed?.data?.status;
    if (["completed", "rejected", "partial", "indeterminate"].includes(status)) return status;
  } catch {
    /* not JSON — no receipt */
  }
  return null;
}

function shorten(text, limit = 4000) {
  if (text.length <= limit) return text;
  return `${text.slice(0, limit)}\n… (${text.length - limit} more chars)`;
}

function formatArgs(args) {
  if (args == null) return "";
  try {
    const text = typeof args === "string" ? args : JSON.stringify(args, null, 2);
    return !text || text === "{}" ? "" : shorten(text);
  } catch {
    return String(args);
  }
}

function ensureToolCard(toolCallId, toolName, args) {
  let entry = toolCards.get(toolCallId);
  if (entry) return entry;
  dismissWelcome();

  const card = el("div", "card tool running");
  card.dataset.itemKey = "tool:" + toolCallId;
  const head = el("div", "head");
  const dot = el("span", "dot");
  const name = el("span", "tool-name", toolName);
  const summary = el("span", "arg-summary", summarizeArgs(toolName, args));
  const chev = el("span", "chev", "▸");
  head.append(dot, name, summary, chev);
  card.appendChild(head);
  head.addEventListener("click", () => card.classList.toggle("open"));

  // body 建卡时就带上元信息与入参:运行中也能核对 agent 到底提交了什么
  const body = el("div", "body");
  const metaNote = el("div", "tool-meta-note");
  const duration = el("span", "duration");
  const receiptNote = el("span", "receipt-note");
  metaNote.append(duration, receiptNote);
  body.appendChild(metaNote);
  const argsText = formatArgs(args);
  if (argsText) {
    const row = el("div", "io-row");
    row.append(el("span", "io-arrow", "→"), el("pre", null, argsText));
    body.appendChild(row);
  }
  card.appendChild(body);

  const target = workTarget();
  target.appendChild(card);
  if (workBlock) workBlock.root.dataset.itemKey ||= "work:tool:" + toolCallId;
  if (workBlock && target === workBlock.body) {
    workBlock.steps += 1;
    workBlock.lastAt = Date.now();
    workBlock.activeTools.set(toolCallId, toolName);
    updateWorkSummary();
  }
  scrollToEnd();
  entry = { card, startAt: Date.now(), receiptNote };
  toolCards.set(toolCallId, entry);
  return entry;
}

function finishToolCard(toolCallId, toolName, event) {
  const entry = ensureToolCard(toolCallId, toolName);
  if (Number.isFinite(event.startedAt)) entry.startAt = event.startedAt;
  const { card, startAt, receiptNote } = entry;
  card.classList.remove("running");
  card.classList.add(event.isError ? "err" : "ok");
  const secs = (((Number.isFinite(event.finishedAt) ? event.finishedAt : Date.now()) - startAt) / 1000).toFixed(1);
  const duration = card.querySelector(".duration");
  if (duration) duration.textContent = `${secs}s`;

  const text = resultText(event.result);
  const hidden = hiddenReceipt(event, text);
  const receipt = event.isError ? null : receiptStatus(text);
  if (hidden) card.dataset.hiddenReceipt = "true";
  if (receipt) card.dataset.receipt = receipt;
  if (receiptNote) {
    receiptNote.textContent = [hidden ? t("chat.card.hiddenView") : null, receipt].filter(Boolean).join(" · ");
  }

  let body = card.querySelector(".body");
  if (!body) {
    body = el("div", "body");
    card.appendChild(body);
  }
  const outRow = el("div", "io-row");
  outRow.appendChild(el("span", "io-arrow", "←"));
  const out = el("div", "io-out");
  if (toolName === "web_search" && !event.isError) {
    // 搜索结果以链接列表呈现(publishedAt 悬浮提示);解析失败回落 pre。
    try {
      const parsed = JSON.parse(text);
      const list = el("div", "ss-results");
      for (const item of (parsed.results ?? [])) {
        const link = el("a", "ss-result", item.title ?? item.url);
        link.href = item.url; link.target = "_blank"; link.rel = "noopener noreferrer";
        if (item.publishedAt) link.title = item.publishedAt;
        list.appendChild(link);
      }
      if (parsed.meta?.backend) {
        const note = [parsed.results.length, parsed.meta.cached ? "· cached" : null].filter(Boolean).join(" ");
        out.appendChild(el("div", "ss-results-note", `${parsed.meta.backend} · ${note}`));
      }
      out.appendChild(list);
    } catch {
      out.appendChild(el("pre", null, shorten(text)));
    }
  } else if (toolName === "web_fetch" && !event.isError) {
    // 抓取结果：标题链接 + 正文（卡片本身默认收起，避免 64KB 正文撑爆时间线）。
    try {
      const parsed = JSON.parse(text);
      const titleRow = el("div", "ss-results");
      const link = el("a", "ss-result", parsed.title || parsed.url);
      link.href = parsed.url; link.target = "_blank"; link.rel = "noopener noreferrer";
      titleRow.appendChild(link);
      const note = [parsed.meta?.backend, parsed.meta?.truncated ? "· truncated" : null].filter(Boolean).join(" ");
      if (note) out.appendChild(el("div", "ss-results-note", note));
      out.appendChild(titleRow);
      out.appendChild(el("pre", null, shorten(parsed.content ?? "")));
    } catch {
      out.appendChild(el("pre", null, shorten(text)));
    }
  } else {
    out.appendChild(el("pre", null, shorten(text)));
  }
  outRow.appendChild(out);
  body.appendChild(outRow);
  if (workBlock) {
    workBlock.activeTools.delete(toolCallId);
    updateWorkSummary();
  }
  scrollToEnd();
}

// ---------- approval ----------

function addApprovalCard(event) {
  dismissWelcome();
  const card = el("div", "card approval");
  card.dataset.approvalId = event.approvalId;
  const head = el("div", "head");
  const dot = el("span", "dot");
  dot.style.background = "var(--warn)";
  const name = el("span", "tool-name", t("chat.approval.title", { tool: event.tool }));
  const state = el("span", "state-chip running", t("chat.approval.waiting"));
  const meta = el("span", "meta");
  meta.append(state);
  head.append(dot, name, meta);
  const body = el("div", "approval-body", event.summary ?? "");
  const actions = el("div", "actions");
  const allow = el("button", "allow", t("chat.approval.allow"));
  const deny = el("button", "deny", t("chat.approval.deny"));
  actions.append(allow, deny);
  card.append(head, body, actions);
  messages.appendChild(card);
  scrollToEnd();

  const finish = (approved) => {
    allow.disabled = true;
    deny.disabled = true;
    state.textContent = approved ? t("chat.approval.allowed") : t("chat.approval.denied");
    state.className = `state-chip ${approved ? "ok" : "err"}`;
  };
  allow.addEventListener("click", () => {
    window.arcane.respondApproval(event.approvalId, true, modeContext());
    finish(true);
    dismissWaitingToastsFor({ sessionId: selectedSessionId, approvalId: event.approvalId });
  });
  deny.addEventListener("click", () => {
    window.arcane.respondApproval(event.approvalId, false, modeContext());
    finish(false);
    dismissWaitingToastsFor({ sessionId: selectedSessionId, approvalId: event.approvalId });
  });
}

// ---------- website permissions (global, survives mode/session switches) ----------

function permissionLabel(permission, mediaTypes = []) {
  if (permission === "media") {
    const audio = mediaTypes.includes("audio");
    const video = mediaTypes.includes("video");
    if (audio && video) return t("permission.media.audioVideo");
    if (audio) return t("permission.media.audio");
    if (video) return t("permission.media.video");
    return t("permission.media.generic");
  }
  return ({
    notifications: t("permission.notifications"),
    "speaker-selection": t("permission.speakerSelection"),
    "clipboard-read": t("permission.clipboardRead"),
    pointerLock: t("permission.pointerLock"),
  })[permission] ?? permission;
}

function requestMatchesSelectedSession(event) {
  return !event?.sessionId || event.sessionId === selectedSessionId;
}

function normalizePermissionRequest(event, sessionId = null) {
  if (!event || typeof event !== "object" || !event.requestId) return null;
  return {
    ...event,
    requestId: String(event.requestId),
    type: "permission_request",
    sessionId: event.sessionId ?? sessionId ?? null,
    background: event.background === true,
  };
}

function normalizeDisplayRequest(event, sessionId = null) {
  if (!event || typeof event !== "object" || !event.requestId) return null;
  return {
    ...event,
    requestId: String(event.requestId),
    type: "display_source_request",
    sessionId: event.sessionId ?? sessionId ?? null,
    background: event.background === true,
  };
}

function receivePermissionRequest(event) {
  const normalized = normalizePermissionRequest(event, selectedSessionId);
  if (!normalized || !requestMatchesSelectedSession(normalized)) return false;
  if (!permissionRequests.has(normalized.requestId)) permissionQueue.push(normalized.requestId);
  permissionRequests.set(normalized.requestId, normalized);
  renderPermissionRequest();
  return true;
}

function resolvePermissionRequest(requestId) {
  const id = String(requestId ?? "");
  permissionRequests.delete(id);
  const index = permissionQueue.indexOf(id);
  if (index >= 0) permissionQueue.splice(index, 1);
  renderPermissionRequest();
}

function renderPermissionRequest() {
  permissionCenter.textContent = "";
  while (permissionQueue.length > 0 && !permissionRequests.has(permissionQueue[0])) permissionQueue.shift();
  const event = permissionRequests.get(permissionQueue[0]);
  if (!event) return;

  const card = el("div", "permission-card");
  card.dataset.requestId = event.requestId;
  if (event.sessionId) card.dataset.sessionId = event.sessionId;
  const label = permissionLabel(event.permission, event.mediaTypes ?? []);
  card.appendChild(el("div", "permission-title", t("permission.request.title", { label })));
  const origin = el("div", "permission-origin", event.origin);
  origin.title = event.origin;
  card.appendChild(origin);
  card.appendChild(el("div", "permission-explain", t("permission.request.explain")));

  const actions = el("div", "permission-actions");
  const allowSession = el("button", "primary", t("permission.allowSession"));
  actions.appendChild(allowSession);
  const allowPersist = event.canPersist ? el("button", null, t("permission.allowPersist")) : null;
  if (allowPersist) actions.appendChild(allowPersist);
  const deny = el("button", "deny", t("permission.deny"));
  actions.appendChild(deny);

  const respond = async (decision) => {
    [...actions.querySelectorAll("button")].forEach((button) => { button.disabled = true; });
    try {
      const result = await window.arcane.respondPermission(event.requestId, decision);
      if (!result?.ok) resolvePermissionRequest(event.requestId);
    } catch {
      resolvePermissionRequest(event.requestId);
    }
  };
  allowSession.addEventListener("click", () => respond("allow-session"));
  allowPersist?.addEventListener("click", () => respond("allow-persist"));
  deny.addEventListener("click", () => respond("deny"));
  card.appendChild(actions);
  permissionCenter.appendChild(card);
}

function applyPermissionSnapshot(sessionId, descriptors) {
  permissionRequests.clear();
  permissionQueue.length = 0;
  for (const descriptor of descriptors ?? []) {
    const event = normalizePermissionRequest(descriptor, sessionId);
    if (!event || (event.sessionId && event.sessionId !== sessionId)) continue;
    if (permissionRequests.has(event.requestId)) continue;
    permissionRequests.set(event.requestId, event);
    permissionQueue.push(event.requestId);
  }
  renderPermissionRequest();
}

function receiveDisplaySourceRequest(event) {
  const normalized = normalizeDisplayRequest(event, selectedSessionId);
  if (!normalized || !requestMatchesSelectedSession(normalized)) return false;
  const sameVisible = displaySourceRequest?.requestId === normalized.requestId && !displayPickerBackdrop.hidden;
  if (!displaySourceRequests.has(normalized.requestId)) displaySourceQueue.push(normalized.requestId);
  displaySourceRequests.set(normalized.requestId, normalized);
  if (sameVisible) {
    displaySourceRequest = normalized;
    return true;
  }
  if (!displaySourceRequest) showNextDisplayRequest();
  return true;
}

function resolveDisplaySourceRequest(requestId) {
  const id = String(requestId ?? "");
  displaySourceRequests.delete(id);
  const index = displaySourceQueue.indexOf(id);
  if (index >= 0) displaySourceQueue.splice(index, 1);
  if (displaySourceRequest?.requestId === id) {
    displaySourceRequest = null;
    showNextDisplayRequest();
  }
}

function showNextDisplayRequest() {
  while (displaySourceQueue.length && !displaySourceRequests.has(displaySourceQueue[0])) displaySourceQueue.shift();
  while (displaySourceQueue.length) {
    const id = displaySourceQueue[0];
    const next = displaySourceRequests.get(id);
    if (next && (!next.sessionId || next.sessionId === selectedSessionId)) {
      displaySourceRequest = next;
      showDisplaySourcePicker(next);
      return;
    }
    displaySourceQueue.shift();
    displaySourceRequests.delete(id);
  }
  hideDisplaySourcePicker();
}

function applyDisplaySnapshot(sessionId, descriptors) {
  displaySourceRequests.clear();
  displaySourceQueue.length = 0;
  displaySourceRequest = null;
  for (const descriptor of descriptors ?? []) {
    const event = normalizeDisplayRequest(descriptor, sessionId);
    if (!event || (event.sessionId && event.sessionId !== sessionId)) continue;
    if (displaySourceRequests.has(event.requestId)) continue;
    displaySourceRequests.set(event.requestId, event);
    displaySourceQueue.push(event.requestId);
  }
  showNextDisplayRequest();
}

function applySnapshotRequestState(sessionId, payload, changed) {
  if (!sessionId) return;
  const panel = payload?.panel && typeof payload.panel === "object" ? payload.panel : null;
  const browser = !panel && payload?.browser && typeof payload.browser === "object" ? payload.browser : null;
  const source = panel ?? browser;
  const hasPermissions = Array.isArray(source?.pendingPermissionRequests);
  const hasDisplays = Array.isArray(source?.pendingDisplayRequests);
  if (hasPermissions) applyPermissionSnapshot(sessionId, source.pendingPermissionRequests);
  else if (changed) applyPermissionSnapshot(sessionId, []);
  if (hasDisplays) applyDisplaySnapshot(sessionId, source.pendingDisplayRequests);
  else if (changed) applyDisplaySnapshot(sessionId, []);
  dismissBackgroundNoticesForSession(sessionId);
}

function resetRequestState() {
  permissionRequests.clear();
  permissionQueue.length = 0;
  permissionCenter.textContent = "";
  displaySourceRequests.clear();
  displaySourceQueue.length = 0;
  displaySourceRequest = null;
  displayPickerBackdrop.textContent = "";
  displayPickerBackdrop.hidden = true;
}

function hideDisplaySourcePicker(requestId) {
  if (requestId && displaySourceRequest?.requestId !== requestId) return;
  displaySourceRequest = null;
  displayPickerBackdrop.textContent = "";
  displayPickerBackdrop.hidden = true;
}

function showDisplaySourcePicker(event) {
  displaySourceRequest = event;
  displayPickerBackdrop.textContent = "";
  displayPickerBackdrop.hidden = false;

  const picker = el("div", "display-picker");
  picker.dataset.requestId = event.requestId;
  if (event.sessionId) picker.dataset.sessionId = event.sessionId;
  const head = el("div", "display-picker-head");
  head.appendChild(el("div", "display-picker-title", t("displayPicker.title")));
  head.appendChild(el("div", "display-picker-origin", event.origin));
  const grid = el("div", "display-source-grid");
  let selectedId = null;
  let selectedButton = null;

  const foot = el("div", "display-picker-foot");
  let audio = null;
  if (event.audioAvailable) {
    const audioLabel = el("label", "display-audio");
    audio = /** @type {HTMLInputElement} */ (document.createElement("input"));
    audio.type = "checkbox";
    audio.checked = false;
    audioLabel.append(audio, document.createTextNode(t("displayPicker.includeAudio")));
    foot.appendChild(audioLabel);
  } else {
    foot.appendChild(el("span", "display-audio", ""));
  }
  const cancel = el("button", "btn", t("displayPicker.cancel"));
  const share = /** @type {HTMLButtonElement} */ (el("button", "btn primary", t("displayPicker.share")));
  share.disabled = true;
  foot.append(cancel, share);

  for (const source of event.sources ?? []) {
    const button = el("button", "display-source");
    button.type = "button";
    const preview = /** @type {HTMLImageElement} */ (document.createElement("img"));
    preview.className = "preview";
    preview.alt = "";
    if (source.thumbnail) preview.src = source.thumbnail;
    const name = el("div", "display-source-name");
    if (source.appIcon) {
      const icon = /** @type {HTMLImageElement} */ (document.createElement("img"));
      icon.alt = "";
      icon.src = source.appIcon;
      name.appendChild(icon);
    }
    name.appendChild(el("span", null, source.name));
    button.append(preview, name, el("div", "display-source-kind", t(source.kind === "screen" ? "displayPicker.screen" : "displayPicker.window")));
    button.title = source.name;
    button.addEventListener("click", () => {
      selectedButton?.classList.remove("selected");
      selectedButton = button;
      selectedButton.classList.add("selected");
      selectedId = source.id;
      share.disabled = false;
    });
    grid.appendChild(button);
  }

  const respond = async (sourceId) => {
    cancel.disabled = true;
    share.disabled = true;
    try {
      const result = await window.arcane.respondDisplaySource(event.requestId, sourceId, Boolean(audio?.checked));
      if (!result?.ok) resolveDisplaySourceRequest(event.requestId);
    } catch {
      resolveDisplaySourceRequest(event.requestId);
    }
  };
  cancel.addEventListener("click", () => respond(null));
  share.addEventListener("click", () => respond(selectedId));
  picker.append(head, grid, foot);
  displayPickerBackdrop.appendChild(picker);
}

document.addEventListener("keydown", (event) => {
  if (event.key !== "Escape" || displayPickerBackdrop.hidden || !displaySourceRequest) return;
  event.preventDefault();
  window.arcane.respondDisplaySource(displaySourceRequest.requestId, null, false).catch(() => {
    resolveDisplaySourceRequest(displaySourceRequest?.requestId);
  });
});

function addModelSetupCard(info = {}) {
  if (modelSetupCard?.isConnected) {
    modelSetupCard.scrollIntoView({ block: "nearest", behavior: "smooth" });
    return modelSetupCard;
  }
  closeWorkBlock();
  dismissWelcome();
  const providerName = info.providerName || t("setup.currentProvider");
  const card = el("div", "card model-setup");
  const head = el("div", "head");
  const dot = el("span", "dot");
  dot.style.background = "var(--accent)";
  head.append(dot, el("span", "setup-title", t("setup.title", { name: providerName })));
  const body = el("div", "setup-body", t("setup.body", { name: providerName }));
  const actions = el("div", "actions");
  const configure = el("button", "primary", t("setup.configure"));
  configure.addEventListener("click", () => openProviderSettings(info.providerId));
  actions.appendChild(configure);
  card.append(head, body, actions);
  if (info.arcaneSpark) {
    const foot = el("div", "setup-foot");
    foot.appendChild(document.createTextNode(t("setup.noKey")));
    const apply = el("button", "setup-link", t("setup.getTrialKey"));
    apply.addEventListener("click", () => window.arcane.openArcaneWebsite());
    foot.appendChild(apply);
    card.appendChild(foot);
  }
  messages.appendChild(card);
  modelSetupCard = card;
  scrollToEnd(true);
  return card;
}

function clearModelSetupCard() {
  modelSetupCard?.remove();
  modelSetupCard = null;
}

// ---------- busy state ----------

function setBusy(next) {
  busy = next;
  composerWrap.classList.toggle("busy", busy);
  updateComposerAction();
}

// ---------- events ----------

function onEvent(event) {
  // 统一助手:事件只按 sessionId / taskId 过滤；旧来源 mode 仅作遥测维度。
  if (event.type !== "session_switched" && event.sessionId && event.sessionId !== selectedSessionId) return;
  if (event.taskId && selectedTaskId && event.taskId !== selectedTaskId
    && event.type !== "session_switched"
    && !(event.type === "task_state" && ["running", "queued"].includes(event.task.state))) return;
  switch (event.type) {
    case "auto_retry_start":
      showRetry({ attempt: event.attempt, maxAttempts: event.maxAttempts });
      break;
    case "auto_retry_end":
      showRetry(null);
      break;
    case "attention":
      renderAttention(event.attention);
      if (event.attention?.state !== "pending") dismissWaitingToastsFor({ sessionId: selectedSessionId, attentionId: event.attention?.id });
      break;
    case "model_pending":
      showPendingModel(event.model);
      break;
    case "input_state":
      noteInputState(event.commandId, event.state, { inputId: event.inputId });
      updateInputReceipt(event.commandId, event.state);
      break;
    case "task_state":
      selectedTaskId = event.task.id;
      setBusy(["running", "stopping", "waiting_user", "queued"].includes(event.task.state));
      showTaskState(event.task);
      break;
    case "message": {
      // 终稿:替换对应流式草稿气泡(同 key),否则新建消息。
      // textI18n:主进程结构化文案(如模型调用失败),显示前本地化。
      if (event.textI18n?.key === "agent.modelCallFailed") {
        streamBubbles.get(event.key)?.remove(); streamBubbles.delete(event.key);
        addErrorMessage(event.textI18n.params?.error, event.key);
        if (event.key) settleThinkBlock(event.key, event.thinking);
        break;
      }
      const finalText = event.textI18n ? t(event.textI18n.key, event.textI18n.params) : event.text;
      const bubble = event.key ? streamBubbles.get(event.key) : null;
      if (bubble) {
        streamBubbles.delete(event.key);
        bubble.classList.remove("streaming");
        const body = bubble.querySelector(".body");
        body.textContent = "";
        if (finalText) renderMarkdown(body, finalText);
        scrollToEnd();
      } else if (finalText) {
        addMessage(event.role, finalText, undefined, event.key);
      }
      if (event.key) settleThinkBlock(event.key, event.thinking);
      break;
    }
    case "message_delta": {
      if (event.thinking) {
        const think = thinkBlock(event.key);
        think.body.textContent = event.thinking;
        scrollToEnd();
      }
      if (event.text) {
        const bubble = streamBubble(event.key);
        const body = bubble.querySelector(".body");
        body.textContent = event.text;
        scrollToEnd();
      }
      break;
    }
    case "tool_start": {
      const tool = ensureToolCard(event.toolCallId, event.toolName, event.args);
      if (Number.isFinite(event.startedAt)) tool.startAt = event.startedAt;
      break;
    }
    case "tool_end":
      finishToolCard(event.toolCallId, event.toolName, event);
      break;
    case "panel_status":
      handlePanelStatus(event);
      break;
    case "panel_layout":
      if (event.sessionId && event.sessionId !== selectedSessionId) break;
      if (event.sessionId && Number.isInteger(event.generation)) {
        const current = sessionPanelStates.get(event.sessionId);
        sessionPanelStates.set(event.sessionId, {
          open: current?.open ?? Boolean(event.open),
          surface: current?.surface ?? "foundry",
          generation: event.generation,
        });
      }
      panelLayout.open = Boolean(event.open);
      if (typeof event.chatWidth === "number") panelLayout.chatWidth = event.chatWidth;
      if (typeof event.gutter === "number") panelLayout.gutter = event.gutter;
      applyPanelLayout();
      break;
    case "fullscreen":
      // 真全屏(F11):main 告知状态,CSS 收起标题栏带、分隔条上沿回窗口顶
      document.body.classList.toggle("is-fullscreen", Boolean(event.on));
      break;
    case "model_info":
      updateModelLabels(event.label ?? "default");
      if (typeof event.supportsImages === "boolean") modelSupportsImages = event.supportsImages;
      break;
    case "permission_request":
      receivePermissionRequest(event);
      break;
    case "permission_resolved":
      resolvePermissionRequest(event.requestId);
      break;
    case "display_source_request":
      receiveDisplaySourceRequest(event);
      break;
    case "display_source_resolved":
      resolveDisplaySourceRequest(event.requestId);
      break;
    case "approval_request":
      addApprovalCard(event);
      break;
    case "approval_resolved": {
      const card = messages.querySelector('[data-approval-id="' + CSS.escape(event.approvalId) + '"]');
      if (card) {
        for (const button of card.querySelectorAll("button")) button.disabled = true;
        card.querySelector(".state-chip").textContent = t(event.approved ? "chat.approval.allowed" : "chat.approval.denied");
      }
      dismissWaitingToastsFor({ sessionId: selectedSessionId, approvalId: event.approvalId });
      break;
    }
    case "session_switched":
      // 切换/新建会话:整体重置后按历史重渲染(含工具卡片四态)
      void installSnapshot(event);
      if (event.modelLabel) updateModelLabels(event.modelLabel);
      if (typeof event.supportsImages === "boolean") modelSupportsImages = event.supportsImages;
      refreshSessions();
      break;
    case "agent_ready":
      // agent 在 renderer 之后就绪:补拉当前会话历史
      pullCurrentSession();
      break;
    case "agent_settled":
      closeWorkBlock();
      if (!selectedTaskId) setBusy(false);
      break;
    case "search_usage": {
      const chip = document.getElementById("search-usage");
      if (chip) {
        chip.hidden = false;
        chip.textContent = t("ss.usage.line", {
          count: event.data?.used ?? 0,
          backend: t(`ss.backend.${event.data?.backend ?? "custom"}`),
        });
      }
      break;
    }
    case "agent_end":
      { const chip = document.getElementById("search-usage"); if (chip) chip.hidden = true; }
      closeWorkBlock();
      if (!selectedTaskId) setBusy(false);
      // Metadata is patched in place by receiveEvent, including background tasks.
      break;
    case "compaction_start":
      // pi 自动压缩(threshold/overflow)或手动 /compact(manual)
      addStatus(event.reason === "manual" ? t("chat.status.compactManual") : t("chat.status.compactAuto"));
      break;
    case "compaction_end":
      addStatus(event.errorMessage ? t("chat.status.compactFailed", { error: event.errorMessage }) : t("chat.status.compacted"));
      break;
    default:
      break;
  }
}

// ---------- slash 候选弹窗 ----------
// 候选 = app 命令(/compact,main 侧拦截)+ 当前会话 skills + prompt 模板。
// /skill:name 与 /模板名 由 pi session.prompt 原生展开,renderer 只做列举与补全。
const slashPopup = document.getElementById("slash-popup");
let slashItems = null; // null = 未拉取;目录/会话切换后置空重拉
let slashFetching = false;
let slashRequest = 0;
let slashMatches = [];
let slashActive = -1;

// 候选来源徽标按当前语言显示(热切换后 renderSlash 会重走这里)
const slashSrcLabel = (src) =>
  t(src === "command" ? "slash.src.command" : src === "template" ? "slash.src.template" : "slash.src.skill");

async function ensureSlashItems() {
  if (slashItems || slashFetching) return;
  const requestId = ++slashRequest;
  const context = modeContext();
  slashFetching = true;
  try {
    const data = await window.arcane.listSlash(context);
    if (requestId !== slashRequest || !sameModeContext(context) || data?.ok === false) return;
    slashItems = [
      ...(data?.commands ?? []).map((c) => ({
        typed: c.name,
        desc: c.descriptionKey ? t(c.descriptionKey) : c.description ?? "",
        hint: c.argumentHintKey ? t(c.argumentHintKey) : c.argumentHint ?? "",
        src: "command",
      })),
      ...(data?.skills ?? []).map((s) => ({
        typed: `skill:${s.name}`, desc: s.description ?? "", hint: "", src: "skill",
      })),
      ...(data?.templates ?? []).map((t) => ({
        typed: t.name, desc: t.description ?? "", hint: t.argumentHint ?? "", src: "template",
      })),
    ];
  } catch {
    if (requestId !== slashRequest || !sameModeContext(context)) return;
    slashItems = [];
  } finally {
    if (requestId === slashRequest) slashFetching = false;
  }
  if (requestId !== slashRequest || !sameModeContext(context)) return;
  // 拉取期间输入可能已变,重走一遍过滤
  renderSlash();
}

function invalidateSlashItems() {
  slashRequest += 1;
  slashFetching = false;
  slashItems = null;
  closeSlash();
}

/** 只有整段输入是 "/xxx"(无空格无换行)时才弹候选;开始输参数就收起。 */
function slashToken() {
  const match = input.value.match(/^\/(\S*)$/);
  return match ? match[1].toLowerCase() : null;
}

function closeSlash() {
  slashPopup.classList.remove("open");
  slashMatches = [];
  slashActive = -1;
}

function renderSlash() {
  const token = slashToken();
  if (token === null) {
    closeSlash();
    return;
  }
  if (!slashItems) {
    ensureSlashItems(); // 拉取中不弹,完成后 ensureSlashItems 里重渲
    return;
  }
  slashMatches = slashItems.filter((item) => !token || item.typed.toLowerCase().includes(token));
  slashActive = slashMatches.length > 0 ? 0 : -1;
  slashPopup.textContent = "";
  if (slashMatches.length === 0) {
    const empty = document.createElement("div");
    empty.className = "slash-empty";
    empty.textContent = t("slash.empty");
    slashPopup.appendChild(empty);
  } else {
    slashMatches.forEach((item, index) => {
      const row = document.createElement("div");
      row.className = "slash-item";
      const name = document.createElement("span");
      name.className = "slash-name";
      name.textContent = `/${item.typed}`;
      if (item.hint) {
        const hint = document.createElement("span");
        hint.className = "slash-hint";
        hint.textContent = ` ${item.hint}`;
        name.appendChild(hint);
      }
      const desc = document.createElement("span");
      desc.className = "slash-desc";
      desc.textContent = item.desc;
      const src = document.createElement("span");
      src.className = "slash-src";
      src.textContent = slashSrcLabel(item.src);
      row.append(name, desc, src);
      // mousedown 抢在 textarea blur 前;preventDefault 保持焦点不丢
      row.addEventListener("mousedown", (event) => {
        event.preventDefault();
        pickSlash(item);
      });
      slashPopup.appendChild(row);
    });
  }
  paintSlashActive();
  slashPopup.classList.add("open");
}

function paintSlashActive() {
  slashPopup.querySelectorAll(".slash-item").forEach((row, index) => {
    const on = index === slashActive;
    row.classList.toggle("active", on);
    if (on) row.scrollIntoView({ block: "nearest" });
  });
}

function moveSlash(delta) {
  if (slashMatches.length === 0) return;
  slashActive = (slashActive + delta + slashMatches.length) % slashMatches.length;
  paintSlashActive();
}

function pickSlash(item) {
  input.value = `/${item.typed} `;
  closeSlash();
  autosize();
  input.focus();
}

// ---------- + 功能菜单(输入行左侧;目前收图片入口,以后往菜单里加项即可) ----------
const plusBtn = document.getElementById("plus");
const plusMenu = document.getElementById("plus-menu");

plusBtn.addEventListener("click", () => {
  plusMenu.hidden = !plusMenu.hidden;
});
// 菜单项各自的处理由各自监听器完成(attach → attachInput.click()),这里只管点完后收起菜单
plusMenu.addEventListener("click", (event) => {
  if (/** @type {Element | null} */ (event.target)?.closest(".plus-item")) plusMenu.hidden = true;
});
document.addEventListener("mousedown", (event) => {
  const target = /** @type {Node} */ (event.target);
  if (!plusMenu.hidden && !plusMenu.contains(target) && !plusBtn.contains(target)) plusMenu.hidden = true;
});
document.addEventListener("keydown", (event) => {
  if (event.key === "Escape" && !plusMenu.hidden) plusMenu.hidden = true;
});

// ---------- 图片附件(粘贴 Ctrl+V / 拖入 / + 菜单选择;随消息发出,main 侧另存文件) ----------
const attachBtn = document.getElementById("attach");
const attachInput = /** @type {HTMLInputElement} */ (document.getElementById("attach-input"));
const attachStrip = document.getElementById("attach-strip");
const MAX_ATTACH = 6;
const MAX_IMAGE_DIM = 1568; // 长边超限才重编码(对齐主流视觉模型推荐上限)
const MAX_IMAGE_B64 = 2 * 1024 * 1024; // 单图 base64 ≤2MB；6 图请求可控制在 16MB 网关合同内
let pendingImages = []; // { data: base64, mimeType, previewUrl }
let modelSupportsImages = true;

async function fileToAttachment(file) {
  const dataUrl = await new Promise((resolve, reject) => {
    const reader = new FileReader();
    reader.onload = () => resolve(reader.result);
    reader.onerror = () => reject(new Error("read failed"));
    reader.readAsDataURL(file);
  });
  const img = await new Promise((resolve, reject) => {
    const node = new Image();
    node.onload = () => resolve(node);
    node.onerror = () => reject(new Error("decode failed"));
    node.src = dataUrl;
  });
  let finalUrl = dataUrl;
  let finalMime = file.type || "image/png";
  const maxDim = Math.max(img.naturalWidth, img.naturalHeight);
  const originalB64 = String(dataUrl).split(",")[1] ?? "";
  if (maxDim > MAX_IMAGE_DIM || originalB64.length > MAX_IMAGE_B64) {
    const initialScale = Math.min(1, MAX_IMAGE_DIM / maxDim);
    const canvas = document.createElement("canvas");
    const context = canvas.getContext("2d");
    if (!context) throw new Error("canvas unavailable");
    let accepted = false;
    // 先降 JPEG 质量，再逐级缩小尺寸；避免小尺寸高熵 PNG/GIF 穿透 4~10MB。
    for (let shrink = 0; shrink < 4 && !accepted; shrink += 1) {
      const scale = initialScale * (0.82 ** shrink);
      canvas.width = Math.max(1, Math.round(img.naturalWidth * scale));
      canvas.height = Math.max(1, Math.round(img.naturalHeight * scale));
      context.fillStyle = "#fff"; // JPEG 无透明通道，给透明 PNG 一个稳定背景
      context.fillRect(0, 0, canvas.width, canvas.height);
      context.drawImage(img, 0, 0, canvas.width, canvas.height);
      for (const quality of [0.87, 0.76, 0.64]) {
        finalUrl = canvas.toDataURL("image/jpeg", quality);
        if ((finalUrl.split(",")[1] ?? "").length <= MAX_IMAGE_B64) {
          accepted = true;
          break;
        }
      }
    }
    if (!accepted) throw new Error("image too large");
    finalMime = "image/jpeg";
  }
  const finalB64 = finalUrl.split(",")[1] ?? "";
  if (!finalB64 || finalB64.length > MAX_IMAGE_B64) throw new Error("image too large");
  return { data: finalB64, mimeType: finalMime, previewUrl: finalUrl };
}

async function addImageFiles(files) {
  const targetSessionId = selectedSessionId;
  const images = [...(files ?? [])].filter((f) => f?.type?.startsWith("image/"));
  if (images.length === 0) return;
  if (!modelSupportsImages) addStatus(t("chat.status.imageNoVision"));
  for (const file of images) {
    if (pendingImages.length >= MAX_ATTACH) {
      addStatus(t("chat.status.imageLimit", { count: MAX_ATTACH }));
      break;
    }
    try {
      const attachment = await fileToAttachment(file);
      if (selectedSessionId === targetSessionId) {
        pendingImages.push(attachment);
        draftRevision++;
        workspaceReady.add(targetSessionId);
        saveWorkspace();
      } else {
        const saved = await workspaceStore.load(targetSessionId);
        saved.images = [...(saved.images ?? []), attachment].slice(0, MAX_ATTACH);
        await workspaceStore.save(targetSessionId, saved);
      }
    } catch {
      addStatus(t("chat.status.imageReadFailed", { name: file.name ?? "clipboard" }));
    }
  }
  renderAttachStrip();
}

function renderAttachStrip() {
  attachStrip.textContent = "";
  attachStrip.classList.toggle("has-items", pendingImages.length > 0);
  pendingImages.forEach((item, index) => {
    const thumb = el("div", "attach-thumb");
    const img = document.createElement("img");
    img.src = item.previewUrl;
    img.alt = t("chat.attach.altN", { n: index + 1 });
    const remove = el("button", "attach-remove", "×");
    remove.title = t("chat.attach.remove");
    remove.addEventListener("click", () => {
      pendingImages.splice(index, 1);
      draftRevision++;
      workspaceReady.add(selectedSessionId);
      saveWorkspace();
      renderAttachStrip();
    });
    thumb.append(img, remove);
    attachStrip.appendChild(thumb);
  });
}

attachBtn.addEventListener("click", () => attachInput.click());
attachInput.addEventListener("change", () => {
  addImageFiles(attachInput.files);
  attachInput.value = ""; // 允许连续选同一文件
});
input.addEventListener("paste", (event) => {
  const items = [...(event.clipboardData?.items ?? [])];
  const files = items.filter((i) => i.kind === "file" && i.type.startsWith("image/")).map((i) => i.getAsFile()).filter(Boolean);
  if (files.length === 0) return; // 纯文本粘贴走默认
  event.preventDefault(); // 有图时整个吃掉,避免文件名文本混进输入框
  addImageFiles(files);
});
composerWrap.addEventListener("dragover", (event) => {
  if (![...(event.dataTransfer?.types ?? [])].includes("Files")) return;
  event.preventDefault();
  composerWrap.classList.add("drag-over");
});
composerWrap.addEventListener("dragleave", () => composerWrap.classList.remove("drag-over"));
composerWrap.addEventListener("drop", (event) => {
  event.preventDefault();
  composerWrap.classList.remove("drag-over");
  addImageFiles(event.dataTransfer?.files);
});

// ---------- composer ----------

function autosize() {
  input.style.height = "auto";
  input.style.height = `${Math.min(input.scrollHeight, 160)}px`;
}

const outboxBySession = new Map();
function pruneOutboxes() {
  for (const [id, box] of outboxBySession) {
    if (outboxBySession.size <= 16) break;
    if (id !== selectedSessionId && !box.size) outboxBySession.delete(id);
  }
}
const inputStateKeys = {
  failed: "chat.input.failed", send_failed: "chat.input.sendFailed",
  interrupted: "chat.input.interrupted", uncertain: "chat.input.uncertain",
};
function outboxFor(id) {
  if (deletedSessions.has(id)) return new Map();
  if (!outboxBySession.has(id)) outboxBySession.set(id, new Map());
  return outboxBySession.get(id);
}
function updateInputReceipt(commandId, state) {
  const node = /** @type {HTMLElement} */ (messages.querySelector('[data-command-id="' + CSS.escape(commandId) + '"]'));
  if (!node) return;
  node.dataset.inputState = state;
  if (!["failed", "send_failed", "uncertain"].includes(state)) node.querySelector(".retry-input")?.remove();
  // cancelled 不渲染回执:它只能来自用户自己的动作(队列 ×、✎ 编辑、⏹ 停止后的清扫),
  // 系统故障走的是 failed——自己点掉的再来一行"已取消"只是噪音。
  if (!["failed", "send_failed", "interrupted", "uncertain"].includes(state)) {
    node.querySelector(".input-state")?.remove();
    return;
  }
  let receipt = node.querySelector(".input-state");
  if (!receipt) { receipt = el("div", "input-state status-line"); node.appendChild(receipt); }
  receipt.textContent = t(inputStateKeys[state] ?? inputStateKeys.uncertain);
}
/** 重试按钮挂进回执行(有回执时),与状态文字同一行;没有回执则落气泡末尾。 */
function mountRetryInput(card, retry) {
  (card.querySelector(".input-state") ?? card).appendChild(retry);
}
function submissionNode(submission) {
  let node = /** @type {HTMLElement} */ (messages.querySelector('[data-command-id="' + CSS.escape(submission.context.commandId) + '"]'));
  if (!node) {
    node = addMessage("user", submission.text, submission.images, "input:" + submission.context.commandId);
    node.dataset.commandId = submission.context.commandId;
  }
  return node;
}
function renderRecoveredInput(item, oldSubmission = null) {
  const node = item.messageKey ? messageNode(item.messageKey) : null;
  const card = node ?? addMessage("user", item.text, item.images, "input:" + item.commandId);
  card.dataset.commandId = item.commandId;
  updateInputReceipt(item.commandId, "interrupted");
  card.querySelector(".retry-input")?.remove();
  const retry = el("button", "retry-input", t("chat.input.retry"));
  retry.addEventListener("click", () => {
    if (composerStopping() || selectedArchived) return;
    const submission = { context: { ...modeContext(), commandId: crypto.randomUUID(), replacesInputId: item.id },
      text: item.text, images: item.images ?? [], sending: false };
    if (oldSubmission) outboxFor(selectedSessionId).delete(oldSubmission.context.commandId);
    outboxFor(selectedSessionId).set(submission.context.commandId, submission);
    retry.remove(); saveWorkspace();
    void sendSubmission(submission);
  });
  mountRetryInput(card, retry);
}

async function sendSubmission(submission) {
  const id = submission.context.sessionId;
  if ((selectedSessionId === id && composerStopping()) || stopRequests.get(id)?.state === "pending") return;
  if (submission.sending) return;
  submission.sending = true;
  // 队列列表的行数据源:inputId 由后续 input_state 事件合并进来(spec §3⑤)。
  inputMetaByCommand.set(submission.context.commandId, {
    ...inputMetaByCommand.get(submission.context.commandId),
    text: submission.text, images: submission.images,
  });
  if (selectedSessionId === id) {
    submissionNode(submission).querySelector(".retry-input")?.remove();
    updateInputReceipt(submission.context.commandId, "sending");
  }
  let result;
  try { result = await window.arcane.prompt(submission.text, submission.images, submission.context); }
  catch { result = { ok: false, uncertain: true }; }
  submission.sending = false;
  if (result?.ok) {
    outboxFor(id).delete(submission.context.commandId);
    if (selectedSessionId === id) {
      // queued 事件先于本 ack 到达,气泡已移入队列列表;只更新现存气泡,不得重建回对话流。
      const node = inputBubbleNode(submission.context.commandId);
      if (node && !["consumed", "handled", "cancelled", "failed", "interrupted"].includes(node.dataset.inputState)) {
        updateInputReceipt(submission.context.commandId, result.compacted ? "handled" : "accepted");
      }
      if (result.compacted) setBusy(false);
    }
  } else if (selectedSessionId === id) {
    const node = submissionNode(submission);
    updateInputReceipt(submission.context.commandId, result?.uncertain ? "uncertain" : "send_failed");
    const retry = el("button", "retry-input", t("chat.input.retry"));
    retry.addEventListener("click", () => { void sendSubmission(submission); });
    mountRetryInput(node, retry);
    if (result?.code === "MODEL_PROVIDER_KEY_REQUIRED") addModelSetupCard(result);
  }
  if (selectedSessionId === id) saveWorkspace();
  else {
    try {
      const saved = await workspaceStore.load(id);
      saved.outbox = [...outboxFor(id).values()].map(item => ({ ...item, sending: false }));
      await workspaceStore.save(id, saved);
    } catch { /* The in-memory outbox still owns the retry command. */ }
  }
  pruneOutboxes();
}

/** 新消息发出时清掉仍悬停的失败卡片：重发只是卡片上的一个按钮，用户发了别的消息，旧卡片即过期。 */
function dismissStaleFailedInputs(sessionId) {
  if (selectedSessionId !== sessionId) return;
  for (const element of messages.querySelectorAll('[data-input-state="failed"], [data-input-state="send_failed"], [data-input-state="uncertain"]')) {
    const node = /** @type {HTMLElement} */ (element);
    if (node.dataset.commandId) outboxFor(sessionId).delete(node.dataset.commandId);
    node.remove();
  }
}

async function submit() {
  if (composerStopping() || selectedArchived) return;
  const text = input.value.trim();
  const images = pendingImages.map(({ data, mimeType }) => ({ data, mimeType }));
  if ((!text && images.length === 0) || !selectedSessionId) return;
  dismissStaleFailedInputs(selectedSessionId);
  const context = { ...modeContext(), commandId: crypto.randomUUID() };
  const submission = { context, text: text || t("chat.imagePlaceholder"), images, sending: false };
  // Capture the target before any await; a preflight response cannot steal B's draft.
  outboxFor(context.sessionId).set(context.commandId, submission);
  closeSlash(); input.value = ""; pendingImages = []; draftRevision++;
  workspaceReady.add(selectedSessionId); autosize(); renderAttachStrip(); saveWorkspace();
  submissionNode(submission);
  await sendSubmission(submission);
}

send.addEventListener("click", submit);
stop.addEventListener("click", async () => {
  if (!selectedSessionId || !selectedTaskId || composerStopping()) return;
  const context = modeContext();
  const request = { taskId: context.taskId, state: "pending" };
  stopRequests.set(context.sessionId, request);
  updateComposerAction();
  try {
    const result = await window.arcane.abort(context);
    if (stopRequests.get(context.sessionId) !== request) return;
    if (result?.ok) stopRequests.delete(context.sessionId);
    else request.state = "failed";
  } catch {
    if (stopRequests.get(context.sessionId) === request) request.state = "failed";
  } finally {
    if (selectedSessionId === context.sessionId && selectedTaskId === context.taskId) {
      updateComposerAction(); void resyncSelected();
    }
  }
});
togglePanelBtn.addEventListener("click", async () => {
  if (petModeActive) { await togglePetMode(); return; }
  const context = panelActionContext();
  const result = await (panelOpen ? window.arcane.closePanel?.(context) : window.arcane.openPanel?.(context));
  if (result?.ok === false && result.error) addStatus(fmtIpc(result.error));
});

input.addEventListener("input", () => {
  autosize();
  renderSlash();
});
input.addEventListener("keydown", (event) => {
  // IME 组合中(中/日/韩输入法选字)的按键不进入 app 逻辑——
  // 确认词组的回车、选字的方向键都不是发给输入框的指令;
  // keyCode 229 是个别 IME 不上报 isComposing 的兜底
  if (event.isComposing || event.keyCode === 229) return;
  if (slashPopup.classList.contains("open")) {
    if (event.key === "ArrowDown") {
      event.preventDefault();
      moveSlash(1);
      return;
    }
    if (event.key === "ArrowUp") {
      event.preventDefault();
      moveSlash(-1);
      return;
    }
    if (event.key === "Escape") {
      event.preventDefault();
      closeSlash();
      return;
    }
    if (event.key === "Tab") {
      event.preventDefault();
      if (slashActive >= 0) pickSlash(slashMatches[slashActive]);
      return;
    }
    if (event.key === "Enter" && !event.shiftKey) {
      const active = slashActive >= 0 ? slashMatches[slashActive] : null;
      // 已完整敲出高亮命令(如 /compact)→ 放行直接执行;否则 Enter = 补全
      if (active && active.typed.toLowerCase() !== slashToken()) {
        event.preventDefault();
        pickSlash(active);
        return;
      }
      closeSlash();
    }
  }
  if (event.key === "Enter" && !event.shiftKey) {
    event.preventDefault();
    submit();
  }
});

document.querySelectorAll(".example-chip").forEach((chip) => {
  chip.addEventListener("click", () => {
    input.value = /** @type {HTMLElement} */ (chip).dataset.prompt ?? chip.textContent;
    autosize();
    input.focus();
  });
});

// ---------- panel layout:全宽 36px 顶栏;下方左栏让出右屏 Foundry/阅读器 ----------
const splitter = document.getElementById("splitter");
const panelLayout = { open: false, chatWidth: 0, gutter: 6 };
let petModeActive = false;
/** @type {HTMLElement | null} */
let petModePreviousFocus = null;

function setSurfaceUi(surface) {
  const next = surface === "reader" ? "reader" : "foundry";
  if (surfacePill) surfacePill.dataset.surface = next;
  for (const button of surfaceButtons) {
    const active = /** @type {HTMLElement} */ (button).dataset.surface === next;
    button.setAttribute("aria-pressed", String(active));
  }
  if (surfaceCompactCur) surfaceCompactCur.textContent = t(next === "reader" ? "header.surface.reader" : "header.surface.foundry");
  if (surfaceCompactBtn) surfaceCompactBtn.title = t(next === "reader" ? "header.surface.compactTitleReader" : "header.surface.compactTitleFoundry");
}

function currentSessionPanelState() {
  return sessionPanelStates.get(selectedSessionId) ?? { open: false, surface: "foundry", generation: null };
}

/** @returns {{ sessionId: string | null, generation: number | null }} */
function panelActionContext(sessionId = selectedSessionId) {
  const state = sessionPanelStates.get(sessionId);
  return { sessionId, generation: Number.isInteger(state?.generation) ? state.generation : null };
}

function refreshPanelControls() {
  const state = currentSessionPanelState();
  panelOpen = Boolean(state.open);
  panelDot.classList.toggle("on", panelOpen);
  togglePanelBtn.classList.toggle("open", panelOpen);
  togglePanelBtn.setAttribute("aria-pressed", String(panelOpen));
  setSurfaceUi(state.surface);
  if (surfaceCtl) surfaceCtl.hidden = petModeActive || !panelOpen;
  petToggleBtn.classList.toggle("active", petModeActive);
  petToggleBtn.setAttribute("aria-pressed", String(petModeActive));
  petToggleBtn.setAttribute("aria-disabled", String(!petModeActive && !panelOpen));
}

function handlePanelStatus(event) {
  const id = event.sessionId ?? selectedSessionId;
  if (!id) return;
  const existing = sessionPanelStates.get(id);
  /** @type {{ open: boolean, surface: "foundry" | "reader", generation: number | null }} */
  const next = {
    open: Boolean(event.open),
    surface: event.surface === "reader" ? "reader" : "foundry",
    generation: Number.isInteger(event.generation) ? event.generation : (existing?.generation ?? null),
  };
  sessionPanelStates.set(id, next);
  if (id !== selectedSessionId && event.sessionId) return;
  refreshPanelControls();
  if (next.open && panelLayout.chatWidth <= 0) return;
  panelLayout.open = next.open;
  applyPanelLayout();
}

function applySessionPanelState(id) {
  const state = sessionPanelStates.get(id);
  panelLayout.open = Boolean(state?.open) && panelLayout.chatWidth > 0;
  refreshPanelControls();
  applyPanelLayout();
}

function applyPanelLayout() {
  const narrow = window.innerWidth < 820;
  document.body.classList.toggle("header-tight", narrow);
  document.body.classList.toggle("sidebar-pinned", (panelLayout.open ? panelLayout.chatWidth : window.innerWidth) >= 1000);
  if (!panelLayout.open) {
    document.body.classList.remove("with-panel");
    document.body.style.removeProperty("--panel-w");
    return;
  }
  document.body.classList.add("with-panel");
  const panelWidth = Math.max(0, window.innerWidth - panelLayout.chatWidth - panelLayout.gutter);
  // 左栏 app-body 通过 --panel-w 让出右屏原生视图;顶栏保持全宽。
  document.body.style.setProperty("--panel-w", `${panelWidth}px`);
  splitter.style.left = `${panelLayout.chatWidth}px`;
}
window.addEventListener("resize", applyPanelLayout);

async function switchPanelSurface(target) {
  if (!selectedSessionId || petModeActive) return;
  const sessionId = selectedSessionId;
  const context = panelActionContext(sessionId);
  let result;
  try { result = await window.arcane.switchPanelSurface?.(target, context); }
  catch { result = { ok: false }; }
  if (selectedSessionId !== sessionId) return;
  if (result?.ok === false) {
    if (result.error) addStatus(fmtIpc(result.error));
    else if (result.code === "STALE_GENERATION" || result.code === "SESSION_MISMATCH") { /* 等待新的 panel_status 快照 */ }
    return;
  }
  const current = currentSessionPanelState();
  sessionPanelStates.set(sessionId, {
    open: current.open,
    surface: target === "reader" ? "reader" : "foundry",
    generation: Number.isInteger(result?.generation) ? result.generation : current.generation,
  });
  refreshPanelControls();
}

function renderPanelToggles() {
  for (const button of surfaceButtons) {
    button.addEventListener("click", () => void switchPanelSurface(/** @type {HTMLElement} */ (button).dataset.surface === "reader" ? "reader" : "foundry"));
  }
  surfaceCompactBtn?.addEventListener("click", () => {
    void switchPanelSurface(currentSessionPanelState().surface === "reader" ? "foundry" : "reader");
  });
}

function setPetModeUi(active) {
  const next = Boolean(active);
  if (next === petModeActive) { refreshPanelControls(); return; }
  petModeActive = next;
  document.body.classList.toggle("pet-mode", petModeActive);
  if (petModeActive) {
    setDrawer(false);
    if (settingsBackdrop?.classList.contains("open")) void setSettingsOpen(false);
    petModePreviousFocus = document.activeElement instanceof HTMLElement ? document.activeElement : null;
    petModePreviousFocus?.blur?.();
    if (appBody) { appBody.inert = true; appBody.setAttribute("aria-hidden", "true"); }
  } else {
    if (appBody) { appBody.inert = false; appBody.removeAttribute("aria-hidden"); }
    const focusTarget = petModePreviousFocus;
    petModePreviousFocus = null;
    if (focusTarget?.isConnected && !focusTarget.closest("[inert]")) focusTarget.focus?.();
    else input?.focus?.();
  }
  refreshPanelControls();
  applyPanelLayout();
}

function handlePetModeEvent(event) {
  const active = typeof event.active === "boolean" ? event.active : event.mode === "PET_COLLAPSED" || event.mode === "PET_EXPANDED";
  if (active && event.sessionId && event.sessionId !== selectedSessionId) return;
  setPetModeUi(active);
}

async function togglePetMode() {
  if (!petModeActive && !currentSessionPanelState().open) {
    showNoticeToast(t("chat.status.petNeedsPanel"));
    return false;
  }
  if (typeof window.arcane.togglePetMode !== "function") { showNoticeToast(t("chat.status.petUnavailable")); return false; }
  const context = modeContext();
  let result;
  try { result = await window.arcane.togglePetMode(context); }
  catch { showNoticeToast(t("chat.status.petUnavailable")); return false; }
  if (!sameModeContext(context)) return false;
  if (!result?.ok) {
    if (result?.code === "NO_ACTIVE_FOUNDRY" || result?.code === "PANEL_CLOSED" || result?.code === "NO_ACTIVE_FOUNDRY_VIEW") showNoticeToast(t("chat.status.petNeedsPanel"));
    else showNoticeToast(t("chat.status.petUnavailable"));
    return false;
  }
  const active = typeof result.active === "boolean" ? result.active : result.mode !== "normal" && result.mode !== "NORMAL";
  setPetModeUi(active);
  return active;
}

// 拖拽:本地立即重排(体感零延迟),~60ms 节流同步给 main 调整 Foundry view。
// pointerdown 时通知 main 让 Foundry view 鼠标事件穿透,指针划过右屏也不断流。
let dragging = false;
let lastSentWidth = 0;
let lastSendAt = 0;

splitter.addEventListener("pointerdown", (event) => {
  if (!panelLayout.open) return;
  dragging = true;
  splitter.classList.add("dragging");
  splitter.setPointerCapture(event.pointerId);
  window.arcane.panelDragStart();
  event.preventDefault();
});

splitter.addEventListener("pointermove", (event) => {
  if (!dragging) return;
  const minChat = 280;
  const maxChat = Math.round(window.innerWidth * 0.65);
  const newChatWidth = Math.min(Math.max(minChat, event.clientX - panelLayout.gutter / 2), maxChat);
  panelLayout.chatWidth = newChatWidth;
  applyPanelLayout();
  const now = Date.now();
  if (newChatWidth !== lastSentWidth && now - lastSendAt > 60) {
    lastSentWidth = newChatWidth;
    lastSendAt = now;
    window.arcane.setChatWidth(newChatWidth);
  }
});

function endDrag() {
  if (!dragging) return;
  dragging = false;
  splitter.classList.remove("dragging");
  window.arcane.setChatWidth(panelLayout.chatWidth);
  window.arcane.panelDragEnd();
}
splitter.addEventListener("pointerup", endDrag);
splitter.addEventListener("pointercancel", endDrag);

// ---------- theme:月之暗面 <-> 月之亮面 ----------
const themeToggle = document.getElementById("theme-toggle");

function currentTheme() {
  return document.documentElement.dataset.theme === "light" ? "light" : "dark";
}

function reflectThemeGlyph() {
  const dark = currentTheme() === "dark";
  themeToggle.textContent = dark ? "☀" : "☾";
  themeToggle.title = dark ? t("header.theme.toLight") : t("header.theme.toDark");
}

function applyTheme(theme, event) {
  const swap = () => {
    document.documentElement.dataset.theme = theme;
    reflectThemeGlyph();
  };
  // 圆形扩散过渡(Chromium View Transition);不支持则直接切换
  if (document.startViewTransition && event) {
    const x = event.clientX ?? window.innerWidth / 2;
    const y = event.clientY ?? 0;
    const radius = Math.hypot(Math.max(x, window.innerWidth - x), Math.max(y, window.innerHeight - y));
    const transition = document.startViewTransition(swap);
    transition.ready
      .then(() => {
        document.documentElement.animate(
          { clipPath: [`circle(0px at ${x}px ${y}px)`, `circle(${radius}px at ${x}px ${y}px)`] },
          { duration: 450, easing: "ease-in-out", pseudoElement: "::view-transition-new(root)" }
        );
      })
      .catch(() => {});
  } else {
    swap();
  }
  try {
    localStorage.setItem("arcane-theme", theme);
  } catch {
    /* ignore */
  }
  window.arcane.setTheme?.(theme);
}

themeToggle.addEventListener("click", (event) => {
  applyTheme(currentTheme() === "dark" ? "light" : "dark", event);
});
reflectThemeGlyph();

// ---------- sessions:历史渲染 + 会话抽屉 ----------

function resetConversation() {
  showRetry(null);
  clearLocatedHighlights();
  messages.innerHTML = "";
  attentionCards.clear();
  toolCards.clear();
  streamBubbles.clear();
  thinkBlocks.clear();
  workBlock = null;
  setBusy(false);
}

function messageNode(key) {
  const escaped = CSS.escape(key);
  return messages.querySelector('[data-item-key="' + escaped + '"]')
    ?? messages.querySelector('[data-legacy-key="' + escaped + '"]');
}

function renderHistory(entries, inFlight = {}, running = false, page = null) {
  resetConversation();
  showRetry(inFlight.retry);
  const liveTools = new Map((inFlight.tools ?? []).map(tool => [tool.toolCallId, tool]));
  function restoreTool(call) {
    const live = liveTools.get(call.id);
    const card = ensureToolCard(call.id, call.name, call.args);
    if (live?.startedAt != null) card.startAt = live.startedAt;
    if (live?.state === "running") return;
    if (live?.state === "succeeded" || live?.state === "failed" || call.hasResult) {
      finishToolCard(call.id, call.name, {
        isError: live ? live.state === "failed" : Boolean(call.isError),
        hidden: Boolean(call.hidden),
        result: live?.result ?? { content: call.resultText ? [{ type: "text", text: call.resultText }] : [] },
      });
      if (live?.finishedAt != null && live?.startedAt != null) {
        card.card.querySelector(".duration").textContent = ((live.finishedAt - live.startedAt) / 1000).toFixed(1) + "s";
      }
    } else {
      card.card.classList.remove("running");
      card.card.dataset.receipt = "indeterminate";
      if (workBlock) {
        workBlock.activeTools.delete(call.id);
        updateWorkSummary();
      }
    }
  }
  for (const entry of entries ?? []) {
    const key = entry.key ?? entry.role + ":" + entry.ts;
    if (entry.role === "user") {
      addMessage("user", entry.text, entry.images, key);
    } else if (entry.role === "assistant") {
      if (entry.thinking) renderThinkingHistory(key, entry.thinking);
      for (const call of entry.toolCalls ?? []) restoreTool(call);
      const hasLiveTools = (entry.toolCalls ?? []).some(call => liveTools.get(call.id)?.state === "running");
      if (!hasLiveTools) closeWorkBlock(false);
      if (entry.error) addErrorMessage(entry.error, key);
      else if (entry.text) addMessage("assistant", entry.text, undefined, key);
    }
  }
  for (const tool of inFlight.tools ?? []) {
    if (!page?.hasNewer && (!page || tool.state === "running") && !toolCards.has(tool.toolCallId)) restoreTool({ id: tool.toolCallId, name: tool.toolName, args: tool.args });
  }
  for (const draft of page?.hasNewer ? [] : inFlight.streaming ?? []) {
    if (draft.thinking) thinkBlock(draft.key).body.textContent = draft.thinking;
    if (draft.text) streamBubble(draft.key).querySelector(".body").textContent = draft.text;
  }
  const legacyKeys = new Map((entries ?? []).filter(entry => entry.key && entry.legacyKey).map(entry => [entry.key, entry.legacyKey]));
  for (const node of messages.querySelectorAll("[data-item-key]")) {
    if (!(node instanceof HTMLElement)) continue;
    const key = node.dataset.itemKey;
    const prefix = key.startsWith("think:") ? "think:" : key.startsWith("work:") ? "work:" : "";
    const legacy = legacyKeys.get(key.slice(prefix.length));
    if (legacy) node.dataset.legacyKey = prefix + legacy;
  }
  if (!(entries?.length || inFlight.streaming?.length || inFlight.tools?.length)) showWelcome();
  setBusy(running);
}

let currentSessionRequest = 0;

async function pullCurrentSession() {
  return withSnapshotEvents(async captured => {
    const requestId = ++currentSessionRequest;
    const navigation = navigationRequest;
    const payload = await window.arcane.currentSession();
    if (requestId !== currentSessionRequest || navigation !== navigationRequest || !acceptModeSnapshot(payload)) return;
    await installSnapshot(payload, "latest", captured);
  });
}

const drawer = document.getElementById("session-drawer");
const drawerBackdrop = document.getElementById("drawer-backdrop");
const sessionList = document.getElementById("session-list");
let sessionRefreshRequest = 0;
let sessionMetadataTimer = null;
let sessionMetadataBusy = false;
let sessionMetadataDirty = false;
function scheduleSessionMetadata() {
  if (sessionMetadataTimer) return;
  sessionMetadataTimer = setTimeout(() => { sessionMetadataTimer = null; void refreshSessions(); }, 100);
}
function updateArchivedView() {
  const row = navigationView?.rows.get(selectedSessionId);
  if (row) selectedArchived = row.archivedAt != null;
  document.getElementById("archive-readonly").hidden = !selectedArchived;
  document.body.classList.toggle("archived-session", selectedArchived);
  updateComposerAction();
}
function showEmptyConversation() {
  saveWorkspace(); snapshotRequest++; navigationRequest++;
  selectedSessionId = null; selectedTaskId = null; selectedArchived = false;
  historyPage = null;
  resetRequestState();
  resetConversation(); input.value = ""; pendingImages = []; renderAttachStrip();
  showTaskState(null); showPendingModel(null); updateArchivedView();
  messages.append(el("p", "nav-empty-selection", t("navigation.emptySelection")));
}
async function createProjectSession(cwd = undefined) {
  return withSnapshotEvents(async captured => {
    setDrawer(false); navigationView?.showArchives(false);
    const context = modeContext(), navigation = ++navigationRequest;
    const result = await window.arcane.newSession({ ...context, cwd });
    if (navigation !== navigationRequest) return;
    if (result?.ok) { await installSnapshot(result, "latest", captured); await refreshSessions(); navigationView?.reveal(result.session.id); }
    else addStatus(result?.code === "PROJECT_UNAVAILABLE" ? t("navigation.missingProject") : t("sessions.newFailed", { error: result?.error ? fmtIpc(result.error) : t("common.unknown") }));
    input.focus();
  });
}

function setDrawer(open) {
  drawer.classList.toggle("open", open);
  document.body.classList.toggle("drawer-open", open);
  document.getElementById("sessions-toggle").setAttribute("aria-expanded", String(open || document.body.classList.contains("sidebar-pinned")));
  drawer.inert = !open && !document.body.classList.contains("sidebar-pinned");
  if (open) refreshSessions();
}

async function refreshSessions() { await navigationView?.load(); }
function updateSessionActivity() {
  navigationView?.updateActivities(activityView?.rows ?? new Map());
  reconcileToastsWithActivity();
}

async function openActivity(row, notice = null) {
  return withSnapshotEvents(async captured => {
    if (!row) return false;
    const id = row.sessionId ?? row.id ?? row.session?.id;
    if (!id) return false;
    if (deletedSessions.has(id)) { navigationView?.notify(t("navigation.deleted")); return false; }
    navigationView?.showArchives(false); navigationView?.reveal(id);
    setDrawer(false);
    const navigation = ++navigationRequest;
    // row.mode 仅用于兼容历史来源路由；统一主进程按 sessionId/path 打开，不再 setMode。
    const context = {
      ...modeContext(),
      sessionId: id,
      taskId: undefined,
      mode: /** @type {"prep" | "combat"} */ (row.mode === "combat" ? "combat" : "prep"),
    };
    try {
      const result = await window.arcane.openSession(row.path, context);
      if (navigation !== navigationRequest) return false;
      if (!result?.ok) {
        navigationView?.notify(t("sessions.openFailed", { error: result?.error ? fmtIpc(result.error) : t("common.unknown") }));
        return false;
      }
      if (result.stale || !acceptModeSnapshot(result)) return false;
      await installSnapshot(result, "latest", captured);
      if (navigation !== navigationRequest) return false;
      invalidateSlashItems();
      void refreshSessions();
      if (notice) focusActivityTarget(row, notice);
      return true;
    } catch (error) {
      if (navigation === navigationRequest) addStatus(t("sessions.openFailed", { error: error.message }));
      return false;
    }
  });
}

// ---------- 深链定位与高亮 ----------
let locatedTimer = null;

function clearLocatedHighlights() {
  clearTimeout(locatedTimer);
  locatedTimer = null;
  for (const node of messages.querySelectorAll(".located")) node.classList.remove("located");
}

function highlightLocated(node) {
  if (!(node instanceof HTMLElement)) return false;
  clearLocatedHighlights();
  followLatest = false;
  const parentWork = node.closest("details.work-process");
  if (parentWork instanceof HTMLDetailsElement) parentWork.open = true;
  if (node.classList.contains("tool")) node.classList.add("open");
  node.classList.add("located");
  const reduced = window.matchMedia?.("(prefers-reduced-motion: reduce)")?.matches;
  node.scrollIntoView({ block: "center", behavior: reduced ? "auto" : "smooth" });
  locatedTimer = setTimeout(() => node.classList.remove("located"), 2600);
  return true;
}

function noticeFallbackNode(kind = null) {
  if (kind === "failed") {
    const error = messages.querySelector(".msg .error-message");
    if (error instanceof Element) return error.closest(".msg");
    if (!taskIndicator.hidden && taskIndicator.textContent) return taskIndicator;
  }
  const assistants = messages.querySelectorAll(".msg.assistant:not(.streaming)");
  if (assistants.length) return /** @type {HTMLElement} */ (assistants[assistants.length - 1]);
  const error = messages.querySelector(".msg .error-message");
  if (error instanceof Element) return error.closest(".msg");
  if (!taskIndicator.hidden && taskIndicator.textContent) return taskIndicator;
  return null;
}

function focusActivityTarget(row, notice = null) {
  const kind = notice?.kind;
  if (kind === "waiting_user" || notice?.attentionId || notice?.approvalId) {
    const attentionId = notice?.attentionId ?? row?.attentionIds?.find(id => id.startsWith("question:"))?.slice(9);
    const approvalId = notice?.approvalId ?? row?.attentionIds?.find(id => id.startsWith("approval:"))?.slice(9);
    const card = attentionId ? attentionCards.get(attentionId) : approvalId ? messages.querySelector('[data-approval-id="' + CSS.escape(approvalId) + '"]') : null;
    if (!card) { navigationView?.notify(t("chat.notice.targetInvalid")); return false; }
    return highlightLocated(card);
  }
  if (notice?.toolCallId) {
    const card = toolCards.get(notice.toolCallId)?.card ?? messageNode(`tool:${notice.toolCallId}`);
    if (card) return highlightLocated(card);
  }
  if (notice?.messageId) {
    const node = messageNode(notice.messageId);
    if (node) return highlightLocated(node);
  }
  if (notice?.targetId) {
    const node = attentionCards.get(notice.targetId) ?? messageNode(notice.targetId) ?? messageNode(`tool:${notice.targetId}`);
    if (node) return highlightLocated(node);
  }
  if (notice?.replyKey) {
    const node = messageNode(notice.replyKey);
    if (node) return highlightLocated(node);
  }
  const fallback = noticeFallbackNode(kind);
  if (fallback) return highlightLocated(fallback);
  if (kind || notice?.attentionId || notice?.toolCallId || notice?.messageId || notice?.targetId) navigationView?.notify(t("chat.notice.targetInvalid"));
  return false;
}

// ---------- 跨会话任务 toast ----------
const taskToasts = new Map(); // id -> entry (newest last; DOM prepends)
let toastSeq = 0;
let notificationsEnabled = true;
let notificationsSupported = true;
let notificationsDeliveryFailed = false;
const TOAST_TIMEOUT_MS = 12000;
const TOAST_NOTE_TIMEOUT_MS = 5000;
const TOAST_MAX = 4;

function taskNoticeKey(notice) {
  return notice?.key ? `${notice.sessionId}:${notice.key}` : `${notice.sessionId}:${notice.taskId ?? ""}:${notice.kind ?? ""}`;
}

function taskNoticeLabel(kind) {
  return t(kind === "waiting_user" ? "toast.kind.waiting" : kind === "failed" ? "toast.kind.failed" : "toast.kind.completed");
}

function taskToastAllowed(notice, state) {
  if (!notice?.sessionId || !notice.kind) return false;
  if (!state.enabled) return false;
  if (state.deleted) return false;
  if (state.hidden) return false;
  if (notice.sessionId === state.selectedSessionId && state.hasFocus) return false;
  return true;
}

function shouldShowTaskToast(notice) {
  return taskToastAllowed(notice, {
    enabled: notificationsEnabled,
    selectedSessionId,
    hasFocus: typeof document.hasFocus === "function" ? document.hasFocus() : true,
    hidden: Boolean(document.hidden),
    deleted: Boolean(notice?.sessionId && deletedSessions.has(notice.sessionId)),
  });
}

function clearToastTimer(entry) {
  if (entry.timer) { clearTimeout(entry.timer); entry.timer = null; }
}

function scheduleToastTimeout(entry, ms = TOAST_TIMEOUT_MS) {
  clearToastTimer(entry);
  if (!ms || ms <= 0) return;
  if (!entry.stale && entry.scope === "permission") return;
  entry.timer = setTimeout(() => dismissToast(entry.id, true), ms);
}

function dismissToast(id, notifyMain = false) {
  const entry = taskToasts.get(id);
  if (!entry) return;
  clearToastTimer(entry);
  entry.node?.remove();
  if (entry.permissionNotice) {
    const requestKey = `${entry.permissionNotice.sessionId ?? ""}:${entry.permissionNotice.requestId}`;
    if (backgroundRequestNotices.get(requestKey) === entry.id) backgroundRequestNotices.delete(requestKey);
  }
  taskToasts.delete(id);
  if (toastStack) toastStack.hidden = taskToasts.size === 0;
  if (notifyMain && entry.mainId) {
    try { window.arcane.dismissToast?.(entry.mainId)?.catch?.(() => {}); } catch { /* main may already have dropped it */ }
  }
}

function clearTaskToasts() {
  for (const entry of [...taskToasts.values()]) {
    if (entry.scope === "task") dismissToast(entry.id, false);
  }
}

function handleTaskToastEvent(event) {
  if (event.action === "clear") { clearTaskToasts(); return; }
  if (event.action === "remove") {
    const id = event.key ?? event.id;
    if (id != null) dismissToast(String(id), false);
    return;
  }
  const toast = event.toast ?? event.notice ?? event;
  showTaskToast(toast);
}

function showBackgroundRequestNotice(event, kind = "permission") {
  if (!event || !event.requestId) return false;
  const sessionId = event.sessionId ?? null;
  if (sessionId && deletedSessions.has(sessionId)) return false;
  if (sessionId && sessionId === selectedSessionId) return false;
  const requestId = String(event.requestId);
  const requestKey = `${sessionId ?? ""}:${requestId}`;
  if (backgroundRequestNotices.has(requestKey)) return false;
  const entry = {
    id: `bg-${++toastSeq}`,
    mainId: null,
    key: requestKey,
    notice: null,
    noteText: null,
    scope: "permission",
    permissionNotice: {
      kind: kind === "display" ? "display" : "permission",
      sessionId,
      requestId,
      permission: event.permission,
      mediaTypes: event.mediaTypes,
      origin: event.origin,
    },
    node: null,
    timer: null,
    stale: false,
    claiming: false,
  };
  backgroundRequestNotices.set(requestKey, entry.id);
  addToastEntry(entry, 0);
  return true;
}

function dismissBackgroundNoticesForSession(sessionId) {
  if (!sessionId) return;
  for (const entry of [...taskToasts.values()]) {
    if (entry.permissionNotice?.sessionId === sessionId) dismissToast(entry.id, false);
  }
}

function dismissBackgroundNoticeForRequest(requestId) {
  const id = String(requestId ?? "");
  if (!id) return;
  for (const [key, toastId] of [...backgroundRequestNotices]) {
    if (key.endsWith(`:${id}`)) dismissToast(toastId, false);
  }
}

async function activateBackgroundRequestNotice(id) {
  const entry = taskToasts.get(id);
  if (!entry?.permissionNotice || entry.stale || entry.claiming) return;
  const sessionId = entry.permissionNotice.sessionId;
  if (!sessionId) { markToastStale(entry); return; }
  entry.claiming = true;
  let row = navigationView?.rows.get(sessionId);
  if (!row) { await refreshSessions(); row = navigationView?.rows.get(sessionId); }
  entry.claiming = false;
  if (!row) {
    markToastStale(entry);
    if (deletedSessions.has(sessionId)) navigationView?.notify(t("navigation.deleted"));
    else navigationView?.notify(t("chat.notice.targetInvalid"));
    return;
  }
  const opened = await openActivity(row);
  if (opened && taskToasts.has(id)) dismissToast(id, false);
}

function dismissSessionToasts(sessionId) {
  if (!sessionId) return;
  for (const entry of [...taskToasts.values()]) {
    if (!entry.noteText && entry.notice?.sessionId === sessionId) dismissToast(entry.id);
  }
}

/** @param {{ sessionId?: string | null, attentionId?: string | null, approvalId?: string | null }} target */
function dismissWaitingToastsFor({ sessionId, attentionId, approvalId }) {
  for (const entry of [...taskToasts.values()]) {
    if (entry.noteText || entry.notice?.kind !== "waiting_user") continue;
    if (sessionId && entry.notice.sessionId !== sessionId) continue;
    if (attentionId && entry.notice.attentionId === attentionId) dismissToast(entry.id);
    else if (approvalId && entry.notice.approvalId === approvalId) dismissToast(entry.id);
  }
}

function buildToastNode(entry) {
  const node = el("div", "toast");
  if (entry.noteText) {
    node.dataset.kind = "note";
    const ico = el("span", "t-ico", "✦");
    ico.setAttribute("aria-hidden", "true");
    const main = el("button", "t-main");
    main.type = "button";
    const head = el("div", "t-head");
    head.append(el("span", "t-session", t("toast.kind.note")));
    main.append(head, el("div", "t-title", entry.noteText));
    main.addEventListener("click", () => dismissToast(entry.id, false));
    const close = el("button", "t-x", "✕");
    close.type = "button"; close.title = t("toast.close"); close.setAttribute("aria-label", close.title);
    close.addEventListener("click", () => dismissToast(entry.id, false));
    node.append(ico, main, close);
    return node;
  }
  if (entry.permissionNotice) {
    const info = entry.permissionNotice;
    node.dataset.kind = "waiting_user";
    const ico = el("span", "t-ico", "!");
    ico.setAttribute("aria-hidden", "true");
    const main = el("button", "t-main");
    main.type = "button";
    const head = el("div", "t-head");
    const row = info.sessionId ? navigationView?.rows.get(info.sessionId) : null;
    const sessionName = row?.customTitle || row?.name || t("sessions.untitled");
    head.append(el("span", "t-session", sessionName));
    head.append(el("span", "state-chip t-kind waiting", t("chat.approval.waiting")));
    const title = info.kind === "display"
      ? t("displayPicker.title")
      : t("permission.request.title", { label: permissionLabel(info.permission, info.mediaTypes ?? []) });
    main.append(head, el("div", "t-title", title));
    main.addEventListener("click", () => void activateBackgroundRequestNotice(entry.id));
    const go = el("span", "t-go", t("toast.view"));
    const close = el("button", "t-x", "✕");
    close.type = "button"; close.title = t("toast.close"); close.setAttribute("aria-label", close.title);
    close.addEventListener("click", () => dismissToast(entry.id, false));
    node.append(ico, main, go, close);
    return node;
  }
  const notice = entry.notice;
  node.dataset.kind = notice.kind;
  const ico = el("span", "t-ico", notice.kind === "completed" ? "✓" : notice.kind === "failed" ? "!" : "?");
  ico.setAttribute("aria-hidden", "true");
  const main = el("button", "t-main");
  main.type = "button";
  const head = el("div", "t-head");
  const row = navigationView?.rows.get(notice.sessionId);
  const sessionName = notice.name || row?.customTitle || row?.name || t("sessions.untitled");
  head.append(el("span", "t-session", sessionName));
  const chip = el("span", "state-chip t-kind " + (notice.kind === "completed" ? "ok" : notice.kind === "failed" ? "err" : "waiting"), taskNoticeLabel(notice.kind));
  head.append(chip);
  main.append(head, el("div", "t-title", t("toast.hint")));
  main.addEventListener("click", () => void activateTaskToast(entry.id));
  const go = el("span", "t-go", t("toast.view"));
  const close = el("button", "t-x", "✕");
  close.type = "button"; close.title = t("toast.close"); close.setAttribute("aria-label", close.title);
  close.addEventListener("click", () => dismissToast(entry.id, true));
  node.append(ico, main, go, close);
  node.addEventListener("mouseenter", () => clearToastTimer(entry));
  node.addEventListener("mouseleave", () => { if (taskToasts.has(entry.id)) scheduleToastTimeout(entry, 3000); });
  node.addEventListener("focusin", () => clearToastTimer(entry));
  node.addEventListener("focusout", () => { if (taskToasts.has(entry.id)) scheduleToastTimeout(entry, 3000); });
  return node;
}

function addToastEntry(entry, timeoutMs) {
  if (!toastStack) return;
  entry.node = buildToastNode(entry);
  taskToasts.set(entry.id, entry);
  toastStack.prepend(entry.node);
  toastStack.hidden = false;
  while (taskToasts.size > TOAST_MAX) {
    const victim = [...taskToasts.values()].find((item) => item.scope !== "permission");
    if (!victim) break;
    dismissToast(victim.id);
  }
  scheduleToastTimeout(entry, timeoutMs);
}

function showTaskToast(payload) {
  if (!notificationsEnabled) return false;
  const rawNotice = payload?.notice ?? payload ?? {};
  const notice = { ...rawNotice, ...(payload?.target ?? {}) };
  if (!notice.sessionId || !notice.kind) return false;
  if (deletedSessions.has(notice.sessionId)) return false;
  const mainId = typeof payload?.id === "string" && payload.id ? payload.id : null;
  const id = mainId ?? `toast-${++toastSeq}`;
  if (taskToasts.has(id)) return false;
  for (const entry of taskToasts.values()) {
    if (!entry.noteText && entry.notice && taskNoticeKey(entry.notice) === taskNoticeKey(notice) && !mainId) return false;
  }
  const entry = { id, mainId, key: taskNoticeKey(notice), notice, noteText: null, scope: "task", permissionNotice: null, node: null, timer: null, stale: false, claiming: false };
  addToastEntry(entry, TOAST_TIMEOUT_MS);
  return true;
}

function showNoticeToast(text) {
  const entry = { id: `toast-${++toastSeq}`, mainId: null, key: `note:${toastSeq}`, notice: null, noteText: text, scope: "note", permissionNotice: null, node: null, timer: null, stale: false, claiming: false };
  addToastEntry(entry, TOAST_NOTE_TIMEOUT_MS);
}

function markToastStale(entry) {
  if (!entry || entry.stale) return;
  entry.stale = true;
  entry.node?.classList.add("stale");
  const chip = entry.node?.querySelector(".t-kind");
  if (chip) chip.textContent = entry.permissionNotice
    ? `${t("chat.approval.waiting")} · ${t("toast.stale")}`
    : `${taskNoticeLabel(entry.notice.kind)} · ${t("toast.stale")}`;
  const main = entry.node?.querySelector(".t-main");
  if (main instanceof HTMLButtonElement) main.disabled = true;
  scheduleToastTimeout(entry, 3000);
}

async function activateTaskToast(id) {
  const entry = taskToasts.get(id);
  if (!entry || entry.stale || entry.noteText || entry.claiming) return;
  const clickId = entry.mainId ?? entry.id;
  if (typeof window.arcane.clickToast !== "function") { markToastStale(entry); return; }
  entry.claiming = true;
  let result;
  try { result = await window.arcane.clickToast(clickId); }
  catch { result = { ok: false, code: "VALIDATION_FAILED" }; }
  entry.claiming = false;
  if (!result?.ok) {
    if (taskToasts.has(id)) markToastStale(entry);
    else navigationView?.notify(t("chat.notice.targetInvalid"));
    return;
  }
  // main 校验成功后 emit notification_target；由 openNotificationTarget 统一 take 并 openSession。
  dismissToast(id, false);
}

function reconcileToastsWithActivity() {
  if (!activityView?.rows) return;
  for (const entry of [...taskToasts.values()]) {
    if (entry.noteText || entry.stale || entry.permissionNotice) continue;
    const notice = entry.notice;
    const row = activityView.rows.get(notice.sessionId);
    if (!row) { dismissToast(entry.id); continue; }
    if (notice.kind === "waiting_user") {
      const key = notice.attentionId ? `question:${notice.attentionId}` : notice.approvalId ? `approval:${notice.approvalId}` : null;
      if (key && !row.attentionIds?.includes(key)) dismissToast(entry.id);
    } else if (row.unread === false) {
      dismissToast(entry.id);
    }
  }
}

function refreshTaskToastTexts() {
  for (const entry of taskToasts.values()) {
    if (!entry.node) continue;
    const replacement = buildToastNode(entry);
    entry.node.replaceWith(replacement);
    entry.node = replacement;
  }
}

let openingNotification = false;
let pendingNotificationDrain = false;
let pendingDirectNotification = null;
async function openDirectNotificationTarget(event) {
  const notice = { ...(event?.notice ?? {}), ...(event?.target ?? {}) };
  const sessionId = notice.sessionId ?? event?.sessionId;
  const row = sessionId ? navigationView?.rows.get(sessionId) : null;
  return row ? openActivity(row, notice) : false;
}
async function openNotificationTarget() {
  if (openingNotification) return;
  openingNotification = true;
  let handled = false;
  try {
    while (true) {
      const navigation = navigationRequest;
      const target = await window.arcane.takeNotificationTarget();
      if (navigation !== navigationRequest) {
        if (target) await window.arcane.requeueNotificationTarget?.(target);
        continue;
      }
      if (target?.deleted) { navigationView?.notify(t("navigation.deleted")); continue; }
      if (!target?.row) break;
      const notice = { ...(target.notice ?? {}), ...(target.target ?? {}) };
      const opened = await openActivity(target.row, notice);
      if (!opened) {
        await window.arcane.requeueNotificationTarget?.(target);
        break;
      }
      handled = true;
    }
    if (handled) pendingDirectNotification = null;
    else if (pendingDirectNotification) {
      const direct = pendingDirectNotification;
      pendingDirectNotification = null;
      await openDirectNotificationTarget(direct);
    }
  } catch { /* Activity navigation remains available if a window is being rebuilt. */ }
  finally { openingNotification = false; }
}

document.getElementById("sessions-toggle").addEventListener("click", async () => {
  if (petModeActive) { const active = await togglePetMode(); if (active) return; }
  setDrawer(!drawer.classList.contains("open"));
});
drawerBackdrop.addEventListener("click", () => setDrawer(false));
document.addEventListener("pointerdown", event => {
  if (event.target instanceof Element && drawer.classList.contains("open") && !drawer.contains(event.target) && !event.target.closest("#sessions-toggle, dialog, .session-menu")) setDrawer(false);
});
document.addEventListener("keydown", event => { if (event.key === "Escape" && !document.querySelector("dialog[open]")) setDrawer(false); });
petToggleBtn.addEventListener("click", () => { void togglePetMode(); });
document.getElementById("session-search").addEventListener("click", () => navigationView?.search());
document.getElementById("session-new").addEventListener("click", () => {
  const row = navigationView?.rows.get(selectedSessionId);
  void createProjectSession(row?.cwd ?? undefined);
});

// ---------- settings:provider 管理 + 默认模型 ----------
const settingsBackdrop = document.getElementById("settings-backdrop");
const webPermissionList = document.getElementById("web-permission-list");
const appVersion = document.getElementById("app-version");
const telemetryConsentCard = document.getElementById("telemetry-consent-card");
const telemetryConsentAccept = /** @type {HTMLButtonElement} */ (document.getElementById("telemetry-consent-accept"));
const telemetryConsentDecline = /** @type {HTMLButtonElement} */ (document.getElementById("telemetry-consent-decline"));
const telemetrySettingSwitch = /** @type {HTMLButtonElement} */ (document.getElementById("telemetry-setting-switch"));
const telemetrySettingStatus = document.getElementById("telemetry-setting-status");
const notificationsSwitch = /** @type {HTMLButtonElement} */ (document.getElementById("notifications-switch"));
const notificationsStatus = document.getElementById("notifications-status");
const notificationsSystemStatus = document.getElementById("notifications-system-status");
function showNotificationSettings(status) {
  const known = typeof status?.enabled === "boolean";
  notificationsEnabled = status?.enabled !== false;
  notificationsSupported = Boolean(status?.supported);
  notificationsDeliveryFailed = Boolean(status?.deliveryFailed);
  notificationsSwitch.setAttribute("aria-checked", String(notificationsEnabled));
  notificationsSwitch.classList.toggle("on", notificationsEnabled);
  notificationsSwitch.disabled = !known;
  notificationsStatus.textContent = t(
    status?.ok === false ? "notifications.saveFailed"
      : status?.storageError ? "notifications.storageError"
        : notificationsEnabled ? "notifications.enabled" : "notifications.disabled");
  notificationsSystemStatus.textContent = t(
    typeof status?.supported !== "boolean" ? "notifications.system.unknown"
      : !notificationsSupported ? "notifications.system.unsupported"
        : notificationsDeliveryFailed ? "notifications.system.deliveryFailed"
          : "notifications.system.available");
  if (!notificationsEnabled) clearTaskToasts();
}
async function refreshNotificationSettings() {
  try { showNotificationSettings(await window.arcane.getDesktopNotifications()); }
  catch { showNotificationSettings({ ok: false }); }
}
notificationsSwitch.addEventListener("click", async () => {
  const enabled = notificationsSwitch.getAttribute("aria-checked") !== "true";
  notificationsSwitch.disabled = true;
  try { showNotificationSettings(await window.arcane.setDesktopNotifications(enabled)); }
  catch { await refreshNotificationSettings(); notificationsStatus.textContent = t("notifications.saveFailed"); }
});
const providerList = document.getElementById("provider-list");
const providerFormWrap = document.getElementById("provider-form-wrap");
const defaultModelSelect = /** @type {HTMLSelectElement} */ (document.getElementById("default-model-select"));
const pfId = /** @type {HTMLInputElement} */ (document.getElementById("pf-id"));
const pfName = /** @type {HTMLInputElement} */ (document.getElementById("pf-name"));
const pfApi = /** @type {HTMLSelectElement} */ (document.getElementById("pf-api"));
const pfBaseUrl = /** @type {HTMLInputElement} */ (document.getElementById("pf-baseurl"));
const pfApiKey = /** @type {HTMLInputElement} */ (document.getElementById("pf-apikey"));
const pfModels = /** @type {HTMLTextAreaElement} */ (document.getElementById("pf-models"));
const pfError = document.getElementById("pf-error");
const pfPreset = /** @type {HTMLInputElement} */ (document.getElementById("pf-preset"));
const pfPresetList = document.getElementById("pf-preset-list");
const pfFetchModels = /** @type {HTMLButtonElement} */ (document.getElementById("pf-fetch-models"));
const pfUseModelRow = document.getElementById("pf-use-model-row");
const pfUseModelList = document.getElementById("pf-use-model-list");
const pfSave = /** @type {HTMLButtonElement} */ (document.getElementById("pf-save"));
const pfSaveUse = /** @type {HTMLButtonElement} */ (document.getElementById("pf-save-use"));

/** @type {ArcaneTelemetryConsentStatus | null} */
let telemetryConsentState = null;
let telemetryConsentBusy = false;
let telemetryConsentSaveFailed = false;

function renderTelemetryConsent() {
  const state = telemetryConsentState;
  const showPrompt = Boolean(state?.userControllable && !state.decided);
  telemetryConsentCard.hidden = !showPrompt;
  telemetryConsentCard.setAttribute("aria-busy", String(telemetryConsentBusy));
  telemetryConsentAccept.disabled = telemetryConsentBusy;
  telemetryConsentDecline.disabled = telemetryConsentBusy;

  const enabled = Boolean(state?.enabled);
  telemetrySettingSwitch.hidden = !state?.userControllable;
  telemetrySettingSwitch.disabled = telemetryConsentBusy || !state?.userControllable;
  telemetrySettingSwitch.classList.toggle("on", enabled);
  telemetrySettingSwitch.setAttribute("aria-checked", String(enabled));

  if (telemetryConsentBusy) {
    telemetrySettingStatus.textContent = t("settings.telemetry.saving");
  } else if (telemetryConsentSaveFailed) {
    telemetrySettingStatus.textContent = t("settings.telemetry.failed");
  } else if (state?.mode === "development") {
    telemetrySettingStatus.textContent = t("settings.telemetry.dev");
  } else if (!state?.available || state?.mode === "disabled" || state?.mode === "unavailable") {
    telemetrySettingStatus.textContent = t("settings.telemetry.unavailable");
  } else {
    telemetrySettingStatus.textContent = t(enabled ? "settings.telemetry.on" : "settings.telemetry.off");
  }
}

async function refreshTelemetryConsent() {
  try {
    telemetryConsentState = await window.arcane.getTelemetryConsent();
    telemetryConsentSaveFailed = false;
  } catch {
    telemetryConsentState = {
      available: false,
      userControllable: false,
      enabled: false,
      decided: false,
      recording: false,
      mode: "unavailable",
    };
  }
  renderTelemetryConsent();
  return telemetryConsentState;
}

async function setTelemetryConsent(enabled) {
  if (!telemetryConsentState?.userControllable || telemetryConsentBusy) return;
  telemetryConsentBusy = true;
  telemetryConsentSaveFailed = false;
  renderTelemetryConsent();
  try {
    const result = await window.arcane.setTelemetryConsent(enabled);
    if (result?.status) telemetryConsentState = result.status;
    telemetryConsentSaveFailed = !result?.ok;
  } catch {
    telemetryConsentSaveFailed = true;
  } finally {
    telemetryConsentBusy = false;
    renderTelemetryConsent();
  }
}

telemetryConsentAccept.addEventListener("click", () => setTelemetryConsent(true));
telemetryConsentDecline.addEventListener("click", () => setTelemetryConsent(false));
telemetrySettingSwitch.addEventListener("click", () => setTelemetryConsent(!telemetryConsentState?.enabled));

// 内置 provider 预设目录(主进程 provider-catalog):选模板自动带出端点与模型,已知模型预勾 (vision)。
// 预设较多,模板框是可输入筛选的 combobox:输入按名称/id/端点子串过滤,↑↓ 移动、Enter 选中、Esc 关闭。
let providerPresets = null;
async function ensureProviderPresets() {
  if (providerPresets) return providerPresets;
  try {
    providerPresets = (await window.arcane.getProviderCatalog()) ?? [];
  } catch {
    providerPresets = [];
  }
  return providerPresets;
}

const visionSuffix = (m) => `${m.id}${m.vision ? " (vision)" : ""}`;
// 已保存的模型回填进文本框:(vision) 与手写的 (context:N) 都还原出来,原样保存不会丢后缀。
const savedModelLine = (m) =>
  `${m.id}${m.vision ? " (vision)" : ""}${Number.isInteger(m.contextWindow) && m.contextWindow > 0 ? ` (context:${m.contextWindow})` : ""}`;

/**
 * 模型行的括号后缀:(vision) 开图片输入,(context:1000000) 手动指定上下文窗口,顺序不限。
 * 不认识的后缀原样留在模型 id 里(历史行为);写成 (context:…) 但数字不合法的记为 NaN,
 * 保存前由 saveProviderForm 报错,不让它变成模型 id 的一部分。
 */
function parseModelLine(line) {
  const model = { id: line, vision: false };
  for (let suffix; (suffix = /\(([^()]*)\)\s*$/.exec(model.id));) {
    const token = suffix[1].trim();
    if (/^vision$/i.test(token)) model.vision = true;
    else if (/^context\b/i.test(token)) {
      const digits = /^context\s*[:=]?\s*(\d+)$/i.exec(token);
      const value = digits ? Number(digits[1]) : NaN;
      model.contextWindow = Number.isSafeInteger(value) && value > 0 ? value : NaN;
    } else break;
    model.id = model.id.slice(0, suffix.index).trim();
  }
  return model;
}

function providerFormModels() {
  return pfModels.value
    .split("\n")
    .map((line) => line.trim())
    .filter(Boolean)
    .map(parseModelLine)
    .filter((m) => m.id);
}

let pfUseModelId = "";

function renderProviderUseModels(preferredModelId = pfUseModelId) {
  const models = providerFormModels();
  const ids = new Set(models.map((model) => model.id));
  pfUseModelId = ids.has(preferredModelId) ? preferredModelId : (models[0]?.id ?? "");
  pfUseModelList.textContent = "";
  pfUseModelRow.hidden = models.length === 0;
  pfSaveUse.disabled = models.length === 0;
  for (const model of models) {
    const option = el("label", "pf-use-model-option");
    const radio = /** @type {HTMLInputElement} */ (document.createElement("input"));
    radio.type = "radio";
    radio.name = "pf-use-model";
    radio.value = model.id;
    radio.checked = model.id === pfUseModelId;
    radio.addEventListener("change", () => {
      if (radio.checked) pfUseModelId = model.id;
    });
    option.append(radio, el("code", null, model.id));
    pfUseModelList.appendChild(option);
  }
}

// 预设显示名按语言取:en 用 nameEn(缺失回退 name),zh 用 name。
const presetDisplayName = (p) =>
  window.ArcaneI18n.getLocale() === "en-US" ? (p.nameEn ?? p.name) : p.name;

let presetItems = []; // 当前渲染的可见预设(键盘导航用)
let presetActiveIdx = -1;

function applyPreset(preset) {
  pfPresetList.hidden = true;
  pfPreset.value = preset ? presetDisplayName(preset) : "";
  if (!preset) return; // 自定义(空白):不动已填内容
  if (!pfId.disabled) pfId.value = preset.id; // 编辑已有 provider 时 id 锁定,不覆盖
  pfName.value = presetDisplayName(preset);
  pfApi.value = preset.api;
  pfBaseUrl.value = preset.baseUrl;
  if (preset.models.length > 0) {
    pfModels.value = preset.models.map(visionSuffix).join("\n");
    renderProviderUseModels();
  }
}

function renderPresetList() {
  const q = pfPreset.value.trim().toLowerCase();
  presetItems = (providerPresets ?? []).filter((p) =>
    !q || p.name.toLowerCase().includes(q) || (p.nameEn ?? "").toLowerCase().includes(q) || p.id.toLowerCase().includes(q) || (p.baseUrl ?? "").toLowerCase().includes(q));
  presetActiveIdx = presetItems.length > 0 ? 0 : -1;
  pfPresetList.textContent = "";
  if (!q) {
    const custom = el("div", "combo-item", t("sm.form.presetCustom"));
    custom.addEventListener("mousedown", (e) => { e.preventDefault(); applyPreset(null); });
    pfPresetList.appendChild(custom);
  }
  if (presetItems.length === 0) {
    pfPresetList.appendChild(el("div", "combo-item disabled", t("sm.form.presetNoMatch")));
  }
  for (const p of presetItems) {
    const item = el("div", "combo-item");
    item.appendChild(el("span", null, presetDisplayName(p)));
    item.appendChild(el("span", "cid", p.id));
    item.addEventListener("mousedown", (e) => { e.preventDefault(); applyPreset(p); }); // mousedown 抢在 blur 前
    pfPresetList.appendChild(item);
  }
  markPresetActive();
}

function markPresetActive() {
  [...pfPresetList.children].forEach((node, i) => {
    // 空筛选时第 0 项是"自定义(空白)",预设项索引要 +1
    const presetIdx = pfPreset.value.trim() ? i : i - 1;
    node.classList.toggle("active", presetIdx === presetActiveIdx && presetIdx >= 0);
  });
  pfPresetList.querySelector(".combo-item.active")?.scrollIntoView({ block: "nearest" });
}

pfPreset.addEventListener("focus", () => { renderPresetList(); pfPresetList.hidden = false; });
pfPreset.addEventListener("input", () => { renderPresetList(); pfPresetList.hidden = false; });
pfPreset.addEventListener("blur", () => { pfPresetList.hidden = true; });
pfPreset.addEventListener("keydown", (e) => {
  if (pfPresetList.hidden && (e.key === "ArrowDown" || e.key === "ArrowUp")) {
    renderPresetList();
    pfPresetList.hidden = false;
    e.preventDefault();
    return;
  }
  if (e.key === "ArrowDown" || e.key === "ArrowUp") {
    if (presetItems.length === 0) return;
    const delta = e.key === "ArrowDown" ? 1 : -1;
    presetActiveIdx = (presetActiveIdx + delta + presetItems.length) % presetItems.length;
    markPresetActive();
    e.preventDefault();
  } else if (e.key === "Enter") {
    if (!pfPresetList.hidden && presetActiveIdx >= 0) {
      applyPreset(presetItems[presetActiveIdx]);
      e.preventDefault();
    }
  } else if (e.key === "Escape") {
    pfPresetList.hidden = true;
  }
});

function resetPresetCombo() {
  pfPreset.value = "";
  presetActiveIdx = -1;
  pfPresetList.hidden = true;
}

pfFetchModels.addEventListener("click", async () => {
  pfError.textContent = "";
  pfFetchModels.disabled = true;
  pfFetchModels.textContent = t("sm.form.fetching");
  try {
    const result = await window.arcane.fetchProviderModels({
      providerId: pfId.value.trim() || undefined,
      api: pfApi.value,
      baseUrl: pfBaseUrl.value.trim(),
      apiKey: pfApiKey.value,
    });
    if (!result?.ok) {
      pfError.textContent = result?.error ? fmtIpc(result.error) : t("sm.form.fetchFailed");
      return;
    }
    pfModels.value = result.models.map(visionSuffix).join("\n");
    renderProviderUseModels();
  } finally {
    pfFetchModels.disabled = false;
    pfFetchModels.textContent = t("sm.form.fetchModels");
  }
});

async function setSettingsOpen(open) {
  settingsBackdrop.classList.toggle("open", open);
  return open ? refreshSettings() : null;
}

async function refreshSettings() {
  void refreshNotificationSettings();
  const settings = await window.arcane.getSettings();
  refreshVoiceSettings(); // 语音分区与 provider 同页,一并刷新
  void refreshSearchSettings(); // 探知珠状态依赖 spark 凭据,打开设置时回刷
  refreshWebPermissions();
  refreshLocaleSetting();
  refreshTelemetryConsent();
  // 通用页版本号:每次打开设置顺手刷新一次,代价可忽略
  if (appVersion) {
    window.arcane.getAppVersion?.().then((v) => {
      appVersion.textContent = v || "";
    }).catch(() => {});
  }
  const providers = settings.providers ?? [];
  const providerById = Object.fromEntries(providers.map((p) => [p.id, p]));
  // 默认模型下拉:label = provider/modelId(model id 本身可能带 /,按第一个切)
  defaultModelSelect.innerHTML = "";
  const currentLabel = settings.defaultModel ? `${settings.defaultModel.providerId}/${settings.defaultModel.modelId}` : "";
  const placeholder = el("option", null, t("sm.defaultModelPlaceholder"));
  placeholder.value = "";
  if (!currentLabel) placeholder.selected = true;
  defaultModelSelect.appendChild(placeholder);
  for (const m of settings.models ?? []) {
    const provider = providerById[m.providerId];
    const label = provider?.managed
      ? (provider.hasKey ? provider.name : t("sm.providerUnconfigured", { name: provider.name }))
      : m.label;
    const opt = el("option", null, label);
    opt.value = m.label;
    if (m.label === currentLabel) opt.selected = true;
    defaultModelSelect.appendChild(opt);
  }
  // provider 列表
  providerList.innerHTML = "";
  if (providers.length === 0) {
    providerList.appendChild(el("div", "drawer-empty", t("sm.noProviders")));
  }
  for (const p of providers) {
    const item = el("div", "provider-item");
    const body = el("div", "p-body");
    const name = el("div", "p-name", p.managed ? p.name : `${p.name} (${p.id})`);
    body.appendChild(name);
    if (p.managed) {
      const keyState = p.hasKey ? t("sm.keyConfigured", { key: p.apiKey }) : t("sm.keyMissing");
      body.appendChild(el("div", "p-meta", t("sm.provider.managedMeta", { state: keyState })));
    } else {
      const modelsText = p.models.map((m) => `${m.id}${m.vision ? " 👁" : ""}`).join(", ") || t("sm.provider.noModels");
      body.appendChild(el("div", "p-meta", `${p.api} · ${p.baseUrl || t("sm.provider.defaultEndpoint")} · ${modelsText}${p.apiKey ? ` · ${p.apiKey}` : ""}`));
    }
    const actions = el("div", "p-actions");
    const edit = el("button", null, p.managed && !p.hasKey ? t("sm.provider.configure") : t("sm.provider.edit"));
    edit.addEventListener("click", () => fillProviderForm(p));
    actions.appendChild(edit);
    if (!p.managed) {
      const del = el("button", "danger", t("sm.provider.delete"));
      del.addEventListener("click", async () => {
        if (!confirm(t("sm.provider.deleteConfirm", { name: p.name }))) return;
        await window.arcane.deleteProvider(p.id);
        refreshSettings();
      });
      actions.appendChild(del);
    }
    item.append(body, actions);
    providerList.appendChild(item);
  }
  return settings;
}

async function refreshWebPermissions() {
  let origins = [];
  try {
    origins = (await window.arcane.listWebPermissions()) ?? [];
  } catch {
    origins = [];
  }
  webPermissionList.textContent = "";
  if (origins.length === 0) {
    webPermissionList.appendChild(el("div", "drawer-empty", t("permission.saved.empty")));
    return;
  }
  for (const site of origins) {
    const group = el("div", "web-permission-origin");
    const head = el("div", "web-permission-origin-head");
    const origin = document.createElement("code");
    origin.textContent = site.origin;
    origin.title = site.origin;
    const clear = el("button", null, t("permission.saved.clearAll"));
    clear.addEventListener("click", async () => {
      await window.arcane.clearWebPermissions(site.origin);
      refreshWebPermissions();
    });
    head.append(origin, clear);
    group.appendChild(head);
    for (const permission of site.permissions ?? []) {
      const row = el("div", "web-permission-row");
      const [rawPermission, subtype] = permission.key.split(":");
      const label = permissionLabel(rawPermission, subtype ? [subtype] : []);
      row.appendChild(el("span", "label", label));
      row.appendChild(el("span", "decision", t(permission.decision === "allow" ? "permission.saved.alwaysAllow" : "permission.saved.alwaysDeny")));
      const revoke = el("button", null, t("permission.saved.revoke"));
      revoke.addEventListener("click", async () => {
        await window.arcane.revokeWebPermission(site.origin, permission.key);
        refreshWebPermissions();
      });
      row.appendChild(revoke);
      group.appendChild(row);
    }
    webPermissionList.appendChild(group);
  }
}

function setProviderFormManaged(managed) {
  pfPreset.disabled = managed;
  pfName.disabled = managed;
  pfApi.disabled = managed;
  pfBaseUrl.disabled = managed;
  pfModels.disabled = managed;
  pfFetchModels.hidden = managed;
}

function fillProviderForm(p) {
  document.getElementById("provider-form-title").textContent = p.managed
    ? t("sm.form.configureTitle")
    : t("sm.form.editTitle", { name: p.name });
  pfId.value = p.id;
  pfId.disabled = true; // id 不可变
  pfName.value = p.name;
  pfApi.value = p.api;
  pfBaseUrl.value = p.baseUrl;
  pfApiKey.value = ""; // 留空 = 保持原值
  pfModels.value = p.models.map(savedModelLine).join("\n");
  const selectedModelId = currentModelLabel?.startsWith(`${p.id}/`)
    ? currentModelLabel.slice(p.id.length + 1)
    : "";
  renderProviderUseModels(selectedModelId);
  pfApiKey.placeholder = p.hasKey
    ? t("sm.form.apikeyKeep", { key: p.apiKey })
    : p.managed ? t("sm.form.apikeyPlaceholderSpark") : t("sm.form.apikeyPlaceholder");
  pfError.textContent = "";
  resetPresetCombo();
  setProviderFormManaged(Boolean(p.managed));
  ensureProviderPresets();
  providerFormWrap.hidden = false;
}

function activateSettingsPane(paneId) {
  document.querySelectorAll(".settings-tabs .tab").forEach((tab) => {
    const node = /** @type {HTMLElement} */ (tab);
    node.classList.toggle("active", node.dataset.pane === paneId);
  });
  document.querySelectorAll(".settings-pane").forEach((pane) => {
    const node = /** @type {HTMLElement} */ (pane);
    node.hidden = node.id !== paneId;
  });
}

async function openProviderSettings(providerId) {
  activateSettingsPane("pane-model");
  const settings = await setSettingsOpen(true);
  const provider = settings?.providers?.find((p) => p.id === providerId);
  if (provider) fillProviderForm(provider);
  const target = provider ? pfApiKey : defaultModelSelect;
  target.focus();
  target.scrollIntoView({ block: "nearest" });
}

document.getElementById("settings-toggle").addEventListener("click", async () => {
  if (petModeActive) { const active = await togglePetMode(); if (active) return; }
  await setSettingsOpen(true);
});
document.getElementById("settings-close").addEventListener("click", () => setSettingsOpen(false));
settingsBackdrop.addEventListener("click", (event) => {
  if (event.target === settingsBackdrop) setSettingsOpen(false);
});

// ---------- composer 模型选择器(kimi web 风格:hint 行右侧芯片,弹出可筛选列表) ----------
const modelPicker = document.getElementById("model-picker");
const modelPickerLabel = document.getElementById("model-picker-label");
const modelPopup = document.getElementById("model-popup");
const modelFilter = /** @type {HTMLInputElement} */ (document.getElementById("model-filter"));
const modelList = document.getElementById("model-list");
let currentModelLabel = null;
let modelPickerModels = []; // 全量候选 { providerId, modelId, label, name }
let providerNames = {};     // providerId -> 显示名(自管 provider 有 name,pi 配置的退回 id)
let modelItemEls = [];      // 与可见行平行的 DOM 项(键盘导航)
let modelVisible = [];      // 当前可见行 { type: "provider"|"model"|"back", ... }
let modelActiveIdx = -1;
let modelMenuProvider = null; // 两级菜单:非 null = 二级(该供应商的模型);筛选词非空时绕过层级平铺

function providerDisplayName(pid) {
  return providerNames[pid] ?? pid;
}

// 顶栏不再放模型 chip(与 composer 底行的选择器重复),标签只更新 modelPicker;短标签 = 去掉 provider 前缀
function updateModelLabels(label) {
  if (!label) return;
  currentModelLabel = label;
  const arcaneSpark = label.startsWith(`${ARCANE_SPARK_PROVIDER_ID}/`);
  const display = arcaneSpark ? "Arcane Spark" : label;
  const slash = label.indexOf("/");
  modelPickerLabel.textContent = arcaneSpark ? "Arcane Spark" : slash > 0 ? label.slice(slash + 1) : label;
  modelPicker.title = t("modelPicker.titleCurrent", { model: display });
}

async function selectChatModel(providerId, modelId) {
  // 会话内切换:只作用于当前模式的当前会话(model_change 落该会话 JSONL),
  // 不再走全局默认通道,避免 A 会话换模型把 B 也带走。
  const context = modeContext();
  const result = await window.arcane.setChatModel(context, providerId, modelId);
  if (!sameModeContext(context)) return result;
  if (!result?.ok) {
    addStatus(t("sm.form.useFailed", {
      error: result?.error ? fmtIpc(result.error) : t("common.unknownError"),
    }));
    return result;
  }
  const model = result.model ?? { providerId, modelId };
  if (result.deferred) { showPendingModel(model); return result; }
  updateModelLabels(`${model.providerId}/${model.modelId}`);
  const access = await window.arcane.getModelAccess(context);
  if (sameModeContext(context) && !access?.missingKey) clearModelSetupCard();
  return result;
}

function renderModelList() {
  const q = modelFilter.value.trim().toLowerCase();
  modelItemEls = [];
  modelList.textContent = "";
  const addRow = (entry, build) => {
    const item = el("div", "model-item");
    build(item);
    // mousedown 抢在 blur/外部关闭前;stopPropagation 必须加——activate 会重渲染列表,
    // 本元素随之从 DOM 摘除,事件冒泡到 document 时 contains(target) 变 false,会被外部点击守卫误关
    item.addEventListener("mousedown", (e) => { e.preventDefault(); e.stopPropagation(); activateModelRow(entry); });
    modelList.appendChild(item);
    modelItemEls.push(item);
    modelVisible.push(entry);
  };
  modelVisible = [];
  if (q) {
    // 有筛选词:跨供应商平铺搜索结果(逃生口,绕过两级导航)
    const matches = modelPickerModels.filter((m) =>
      m.modelId.toLowerCase().includes(q) || m.providerId.toLowerCase().includes(q) || (m.name ?? "").toLowerCase().includes(q));
    for (const m of matches) {
      addRow({ type: "model", model: m }, (item) => {
        item.appendChild(el("span", "mid", `${m.name ?? m.modelId}  ·  ${providerDisplayName(m.providerId)}`));
        if (m.label === currentModelLabel) item.classList.add("current");
      });
    }
  } else if (modelMenuProvider) {
    // 二级:该供应商的模型,首行返回
    addRow({ type: "back" }, (item) => {
      item.classList.add("model-back");
      item.appendChild(el("span", "mid", `‹ ${providerDisplayName(modelMenuProvider)}`));
    });
    for (const m of modelPickerModels.filter((x) => x.providerId === modelMenuProvider)) {
      addRow({ type: "model", model: m }, (item) => {
        item.appendChild(el("span", "mid", m.name ?? m.modelId));
        if (m.label === currentModelLabel) item.classList.add("current");
      });
    }
  } else {
    // 一级:供应商列表(点击才展开)
    for (const pid of [...new Set(modelPickerModels.map((m) => m.providerId))]) {
      const count = modelPickerModels.filter((m) => m.providerId === pid).length;
      addRow({ type: "provider", providerId: pid }, (item) => {
        item.appendChild(el("span", "mid", providerDisplayName(pid)));
        item.appendChild(el("span", "chev", `${count} ›`));
        if (currentModelLabel?.startsWith(`${pid}/`)) item.classList.add("current");
      });
    }
  }
  modelActiveIdx = modelVisible.length > 0 ? 0 : -1;
  if (modelVisible.length === 0) modelList.appendChild(el("div", "combo-item disabled", q ? t("modelPicker.noMatch") : t("modelPicker.none")));
  markModelActive();
}

function activateModelRow(entry) {
  if (entry.type === "provider") {
    modelMenuProvider = entry.providerId;
    renderModelList();
  } else if (entry.type === "back") {
    modelMenuProvider = null;
    renderModelList();
  } else {
    pickModel(entry.model);
  }
}

function markModelActive() {
  modelItemEls.forEach((node, i) => node.classList.toggle("active", i === modelActiveIdx));
  modelItemEls[modelActiveIdx]?.scrollIntoView({ block: "nearest" });
}

async function pickModel(m) {
  modelPopup.hidden = true;
  await selectChatModel(m.providerId, m.modelId);
}

modelPicker.addEventListener("click", async () => {
  if (!modelPopup.hidden) {
    modelPopup.hidden = true;
    return;
  }
  try {
    const settings = await window.arcane.getSettings();
    modelPickerModels = settings?.models ?? [];
    providerNames = Object.fromEntries((settings?.providers ?? []).map((p) => [p.id, p.name ?? p.id]));
  } catch {
    modelPickerModels = [];
    providerNames = {};
  }
  modelMenuProvider = null;
  modelFilter.value = "";
  renderModelList();
  modelPopup.hidden = false;
  modelFilter.focus();
});
document.addEventListener("mousedown", (e) => {
  if (!modelPopup.hidden && !modelPopup.contains(/** @type {Node} */ (e.target)) && !modelPicker.contains(/** @type {Node} */ (e.target))) modelPopup.hidden = true;
});
modelFilter.addEventListener("input", renderModelList);
modelFilter.addEventListener("keydown", (e) => {
  if (e.key === "ArrowDown" || e.key === "ArrowUp") {
    if (modelItemEls.length === 0) return;
    const delta = e.key === "ArrowDown" ? 1 : -1;
    modelActiveIdx = (modelActiveIdx + delta + modelItemEls.length) % modelItemEls.length;
    markModelActive();
    e.preventDefault();
  } else if (e.key === "Enter") {
    if (modelActiveIdx >= 0 && modelVisible[modelActiveIdx]) {
      activateModelRow(modelVisible[modelActiveIdx]);
      e.preventDefault();
    }
  } else if (e.key === "Escape") {
    if (modelMenuProvider && !modelFilter.value.trim()) {
      modelMenuProvider = null; // 二级先返回一级,再 Esc 才关
      renderModelList();
    } else {
      modelPopup.hidden = true;
      modelPicker.focus();
    }
  }
});

// 设置页 tab 切换(模型 / 语音 / 通用)
document.querySelectorAll(".settings-tabs .tab").forEach((tab) => {
  tab.addEventListener("click", () => {
    activateSettingsPane(/** @type {HTMLElement} */ (tab).dataset.pane);
  });
});

document.getElementById("provider-add").addEventListener("click", () => {
  document.getElementById("provider-form-title").textContent = t("sm.form.addTitle");
  pfId.value = "";
  pfId.disabled = false;
  pfName.value = "";
  pfApi.value = "openai-completions";
  pfBaseUrl.value = "";
  pfApiKey.value = "";
  pfApiKey.placeholder = t("sm.form.apikeyPlaceholder");
  pfModels.value = "";
  renderProviderUseModels("");
  pfError.textContent = "";
  resetPresetCombo();
  setProviderFormManaged(false);
  ensureProviderPresets();
  providerFormWrap.hidden = false;
});
document.getElementById("pf-cancel").addEventListener("click", () => {
  providerFormWrap.hidden = true;
});
pfModels.addEventListener("input", () => renderProviderUseModels());

async function saveProviderForm(useAfterSave) {
  const models = providerFormModels();
  const badLine = pfModels.value.split("\n").findIndex((line) => {
    const parsed = parseModelLine(line.trim());
    return parsed.id && Number.isNaN(parsed.contextWindow);
  });
  if (badLine >= 0) {
    pfError.textContent = t("sm.form.contextInvalid", { line: badLine + 1 });
    return;
  }
  if (useAfterSave && !pfUseModelId) {
    pfError.textContent = t("sm.form.noModelToUse");
    return;
  }
  pfError.textContent = "";
  pfSave.disabled = true;
  pfSaveUse.disabled = true;
  const providerId = pfId.value.trim();
  const result = await window.arcane.saveProvider({
    id: providerId,
    name: pfName.value.trim(),
    api: pfApi.value,
    baseUrl: pfBaseUrl.value.trim(),
    apiKey: pfApiKey.value,
    // 没写 (context:N) 的模型不带字段:登记时继续按目录表解析,表更新后自动跟上。
    models: models.map(({ id, vision, contextWindow }) => ({ id, vision, ...(Number.isSafeInteger(contextWindow) ? { contextWindow } : {}) })),
  });
  if (!result?.ok) {
    pfError.textContent = result?.error ? fmtIpc(result.error) : t("sm.form.saveFailed");
    pfSave.disabled = false;
    pfSaveUse.disabled = models.length === 0;
    return;
  }
  if (useAfterSave) {
    // 保存并使用 = 在当前会话立即启用,走会话内切换;不影响其他会话
    const selected = await window.arcane.setChatModel(modeContext(), providerId, pfUseModelId);
    if (!selected?.ok) {
      pfError.textContent = t("sm.form.useFailed", {
        error: selected?.error ? fmtIpc(selected.error) : t("common.unknownError"),
      });
      pfSave.disabled = false;
      pfSaveUse.disabled = false;
      return;
    }
    const model = selected.model ?? { providerId, modelId: pfUseModelId };
    updateModelLabels(`${model.providerId}/${model.modelId}`);
  }
  providerFormWrap.hidden = true;
  await refreshSettings();
  const access = await window.arcane.getModelAccess(modeContext());
  if (!access?.missingKey) clearModelSetupCard();
  pfSave.disabled = false;
  pfSaveUse.disabled = models.length === 0;
}

pfSave.addEventListener("click", () => saveProviderForm(false));
pfSaveUse.addEventListener("click", () => saveProviderForm(true));
defaultModelSelect.addEventListener("change", async () => {
  // 设置页默认模型 = 新会话的初始模型(全局持久化);当前会话不受影响,
  // 是否换 label 由 host 发出的 model_info 事件决定(空会话会被接管)。
  const value = defaultModelSelect.value;
  const slash = value.indexOf("/");
  const providerId = slash >= 0 ? value.slice(0, slash) : "";
  const modelId = slash >= 0 ? value.slice(slash + 1) : "";
  const result = await window.arcane.setDefaultModel(providerId, modelId);
  if (!result?.ok) {
    addStatus(t("sm.form.useFailed", {
      error: result?.error ? fmtIpc(result.error) : t("common.unknownError"),
    }));
  }
  refreshSettings();
});

// ---------- settings:语音识别(Arcane Spark / 自有智谱 API / 关闭) ----------
const vsMode = /** @type {HTMLSelectElement} */ (document.getElementById("vs-mode"));
const vsApikeyRow = document.getElementById("vs-apikey-row");
const vsApikey = /** @type {HTMLInputElement} */ (document.getElementById("vs-apikey"));
const vsAccessState = document.getElementById("vs-access-state");
const vsAccessStatus = document.getElementById("vs-access-status");
const vsAccessAction = /** @type {HTMLButtonElement} */ (document.getElementById("vs-access-action"));
const vsPrompt = /** @type {HTMLTextAreaElement} */ (document.getElementById("vs-prompt"));
const vsHotwords = /** @type {HTMLTextAreaElement} */ (document.getElementById("vs-hotwords"));
const vsStatus = document.getElementById("vs-status");

// 最近一次加载的配置:切换接入方式时刷新 placeholder(跟随/覆盖语义)
let lastVoiceCfg = null;

function voiceKeyPlaceholder() {
  const cfg = lastVoiceCfg;
  if (cfg?.hasOwnKey) {
    return t("sv.apikeyKeepCurrent", { key: cfg.ownApiKey });
  }
  return t("sv.apikeyPlaceholderZhipu");
}

function renderVoiceModeUi() {
  const mode = vsMode.value;
  const ownKeyReady = Boolean(lastVoiceCfg?.hasOwnKey);
  const sparkReady = Boolean(lastVoiceCfg?.sparkHasKey || (
    lastVoiceCfg?.provider === "arcane-relay" && lastVoiceCfg?.hasOwnKey
  ));
  vsApikeyRow.hidden = mode !== "zhipu";
  vsApikey.placeholder = voiceKeyPlaceholder();
  vsAccessAction.hidden = true;
  if (mode === "off") {
    vsAccessState.dataset.state = "off";
    vsAccessStatus.textContent = t("sv.state.off");
  } else if (mode === "zhipu") {
    vsAccessState.dataset.state = ownKeyReady ? "ready" : "needs-key";
    vsAccessStatus.textContent = t(ownKeyReady ? "sv.state.zhipuReady" : "sv.state.zhipuMissing");
  } else {
    vsAccessState.dataset.state = sparkReady ? "ready" : "needs-key";
    vsAccessStatus.textContent = t(sparkReady ? "sv.state.sparkReady" : "sv.state.sparkMissing");
    vsAccessAction.hidden = sparkReady;
  }
}

// 键位捕获控件只改待存值,点"保存"才落盘
let pendingHoldKey = "F9";
let pendingToggleKey = "";
const capHold = window.ArcaneKeyCapture.attach(document.getElementById("vs-holdkey"), {
  get: () => pendingHoldKey,
  set: (value) => { pendingHoldKey = value; },
});
const capToggle = window.ArcaneKeyCapture.attach(document.getElementById("vs-togglekey"), {
  get: () => pendingToggleKey,
  set: (value) => { pendingToggleKey = value; },
});

async function refreshVoiceSettings() {
  const cfg = await window.arcane.getVoiceConfig();
  if (!cfg) return;
  lastVoiceCfg = cfg;
  vsMode.value = cfg.enabled
    ? (cfg.provider === "arcane-relay" ? "arcane-relay" : "zhipu")
    : "off";
  vsApikey.value = ""; // 打码/留空语义同 provider:留空 = 保持原值或继续跟随
  renderVoiceModeUi();
  pendingHoldKey = cfg.holdKey ?? "F9";
  pendingToggleKey = cfg.toggleKey ?? "";
  capHold.render();
  capToggle.render();
  vsPrompt.value = cfg.prompt ?? "";
  vsHotwords.value = (cfg.hotwords ?? []).join("\n");
}

vsMode.addEventListener("change", renderVoiceModeUi);
vsAccessAction.addEventListener("click", () => openProviderSettings("arcane-spark"));

async function openVoiceSettings(focus = "mode") {
  activateSettingsPane("pane-voice");
  await setSettingsOpen(true);
  const target = focus === "apikey" ? vsApikey : vsMode;
  target.focus();
  target.scrollIntoView({ block: "nearest" });
}

window.__arcaneOpenVoiceSettings = openVoiceSettings;
window.__arcaneOpenProviderSettings = openProviderSettings;

document.getElementById("vs-save").addEventListener("click", async () => {
  const selectedMode = vsMode.value;
  const result = await window.arcane.saveVoiceConfig({
    enabled: selectedMode !== "off",
    // 关闭只改 enabled,保留上一次选择,下次开启时仍由用户显式选择接入方式。
    provider: selectedMode === "off" ? (lastVoiceCfg?.provider ?? "arcane-relay") : selectedMode,
    apiKey: vsApikey.value,
    // 旧版本允许覆盖中转地址;新界面不再暴露该实现细节,但保存时仍保留旧值。
    baseUrl: lastVoiceCfg?.baseUrl ?? "",
    holdKey: pendingHoldKey,
    toggleKey: pendingToggleKey,
    prompt: vsPrompt.value,
    hotwords: vsHotwords.value
      .split("\n")
      .map((line) => line.trim())
      .filter(Boolean),
  });
  vsStatus.textContent = result?.ok
    ? t("sv.saved")
    : t("sv.saveFailed", { error: result?.error ? fmtIpc(result.error) : t("common.unknownError") });
  if (result?.ok) {
    window.__arcaneRefreshVoice?.(); // 让麦克风按钮立刻反映最新启用态与快捷键
    refreshVoiceSettings(); // 刷新 key 打码回显
  }
});

// ---------- 设置:联网搜索(prep web search) ----------
// 探知珠 + 模式卡:选卡即保存;自带 Key 的模式才有「保存凭据」。
const ssStateEl = document.getElementById("ss-state");
const ssStateText = document.getElementById("ss-state-text");
const ssStateAction = /** @type {HTMLButtonElement} */ (document.getElementById("ss-state-action"));
const ssModesEl = document.getElementById("ss-modes");
const ssCards = /** @type {HTMLElement[]} */ ([...ssModesEl.querySelectorAll(".ss-mode-card")]);
const ssDetail = document.getElementById("ss-detail");
const ssBackendRow = document.getElementById("ss-backend-row");
const ssBackend = /** @type {HTMLSelectElement} */ (document.getElementById("ss-backend"));
const ssEndpointRow = document.getElementById("ss-endpoint-row");
const ssEndpoint = /** @type {HTMLInputElement} */ (document.getElementById("ss-endpoint"));
const ssApikeyLabel = document.getElementById("ss-apikey-label");
const ssApikey = /** @type {HTMLInputElement} */ (document.getElementById("ss-apikey"));
const ssSave = /** @type {HTMLButtonElement} */ (document.getElementById("ss-save"));
const ssStatus = document.getElementById("ss-status");
let lastSearchCfg = null;

function renderSearchUi() {
  const cfg = lastSearchCfg;
  if (!cfg) return;
  const mode = cfg.mode ?? "spark";
  // 模式卡选中态
  for (const card of ssCards) {
    const active = card.dataset.mode === mode;
    card.classList.toggle("active", active);
    card.setAttribute("aria-checked", String(active));
  }
  // 凭据细节区:只有自带 Key 的两种模式展开
  const ownKey = mode === "byok" || mode === "custom";
  ssDetail.hidden = !ownKey;
  ssBackendRow.hidden = mode !== "byok";
  ssEndpointRow.hidden = mode !== "custom";
  ssApikeyLabel.textContent = t(mode === "custom" ? "ss.custom.key" : "ss.apikey");
  // byok/deepseek 且搜索页未存 key 时:占位提示缺省复用模型页的聊天 key。
  ssApikey.placeholder = t(
    mode === "byok" && cfg.byokBackend === "deepseek" && !cfg.hasStoredKey && cfg.deepseekHasKey
      ? "ss.apikeyPlaceholderDeepseekChat"
      : "ss.apikeyPlaceholder");
  // 探知珠状态行
  let state = "off";
  let text = t("ss.state.off");
  if (mode === "spark") {
    // 优先级:用户自己的 DeepSeek key > Arcane Spark(v1 search PRD §5.2)
    if (cfg.deepseekHasKey) {
      state = "ready";
      text = t("ss.state.ready.deepseek");
    } else {
      state = cfg.sparkHasKey ? "ready" : "needs-key";
      text = t(cfg.sparkHasKey ? "ss.state.ready.spark" : "ss.state.needsKey.sparkOrDeepseek");
    }
  } else if (ownKey) {
    if (cfg.hasKey) {
      state = "ready";
      // keySource=deepseek-chat:缺省复用模型页 key,不是搜索页另配的。
      text = cfg.keySource === "deepseek-chat"
        ? t("ss.state.ready.deepseek")
        : mode === "byok"
          ? t("ss.state.ready.byok", { provider: t(`ss.backend.${cfg.byokBackend ?? "zai"}`) })
          : t("ss.state.ready.custom");
    } else {
      state = "needs-key";
      text = t("ss.state.needsKey.own");
    }
  }
  ssStateEl.dataset.state = state;
  ssStateText.textContent = text;
  // 有 DeepSeek key 时无需引导;两者都缺才指向模型页。
  ssStateAction.hidden = !(mode === "spark" && !cfg.sparkHasKey && !cfg.deepseekHasKey);
}

async function refreshSearchSettings() {
  const cfg = await window.arcane.getSearchConfig();
  if (!cfg) return;
  lastSearchCfg = cfg;
  ssBackend.value = cfg.byokBackend ?? "zai";
  ssEndpoint.value = cfg.customBaseUrl ?? "";
  ssApikey.value = ""; // 留空/掩码语义同 provider:留空 = 保持已保存的 Key
  renderSearchUi();
}

/** 保存并回刷;失败时把结构化错误写到状态行。 */
async function persistSearchConfig(payload) {
  const result = await window.arcane.saveSearchConfig(payload);
  if (!result?.ok) {
    ssStatus.textContent = result?.error ? fmtIpc(result.error) : t("common.unknownError");
    return false;
  }
  await refreshSearchSettings();
  ssStatus.textContent = t("ss.status.saved");
  return true;
}

// 选卡即保存:模式选择没有「保存」按钮,和无障碍 radiogroup 语义对齐。
ssModesEl.addEventListener("click", (event) => {
  const origin = event.target instanceof Element ? event.target : null;
  const card = /** @type {HTMLElement | null} */ (origin?.closest(".ss-mode-card"));
  if (!card || !ssModesEl.contains(card)) return;
  const mode = card.dataset.mode;
  if (!mode || mode === lastSearchCfg?.mode) return;
  ssStatus.textContent = "";
  void persistSearchConfig({ mode });
});

// 凭据保存:自带 Key 的两种模式共用(掩码回显、换接收方要求重填)。
ssSave.addEventListener("click", () => {
  const mode = lastSearchCfg?.mode;
  ssStatus.textContent = "";
  void persistSearchConfig({
    mode,
    byokBackend: ssBackend.value,
    apiKey: ssApikey.value,
    customBaseUrl: mode === "custom" ? ssEndpoint.value.trim() : "",
  });
});

ssStateAction.addEventListener("click", () => openProviderSettings("arcane-spark"));

refreshSearchSettings();

// ---------- 设置:通用(界面语言) ----------
const localeSelect = /** @type {HTMLSelectElement} */ (document.getElementById("locale-select"));

async function refreshLocaleSetting() {
  try {
    const pref = await window.arcane.getLocalePref();
    localeSelect.value = pref?.pref ?? "auto";
  } catch {
    localeSelect.value = "auto";
  }
}

localeSelect.addEventListener("change", async () => {
  const pref = localeSelect.value;
  try {
    await window.arcane.setLocale(pref); // 持久化到 ui.json(下次启动即显式选择)
  } catch {
    /* 持久化失败不阻塞本次切换 */
  }
  window.ArcaneI18n.setLocaleForPref(pref); // 本页立即热切换
});

// ---------- 全局快捷键(shortcuts.js 注册表;PTT 在 voice.js 里注册) ----------

// F5 刷新右侧 Foundry 面板:玩家自救入口,面板没开时 main 侧 no-op。
window.ArcaneShortcuts?.register("panel.reload", {
  chords: ["F5"],
  onTap: async () => {
    const result = await window.arcane.reloadPanel?.(panelActionContext());
    if (result?.ok === false && result.error) addStatus(fmtIpc(result.error));
  },
});

// 语言热切换:静态文案由 i18n.js 的 applyI18n 回填,状态派生标签在这里重跑。
// 已渲染的聊天记录/会话标题是用户与 LLM 的数据,刻意不回翻。
window.ArcaneI18n.onLocaleChange(() => {
  showTaskState(displayedTask);
  showRetry(displayedRetry);
  if (!syncIndicator.hidden && syncIndicator.dataset.status) showSyncStatus(syncIndicator.dataset.status);
  applySessionUi(lastPrepCwd);
  refreshPanelControls();
  refreshTaskToastTexts();
  reflectThemeGlyph();
  if (currentModelLabel) updateModelLabels(currentModelLabel);
  window.__arcaneRefreshVoice?.();
  renderPermissionRequest();
  renderSearchUi(); // 探知珠状态行是动态文案,跟着新语言重渲染
  if (displaySourceRequest) showDisplaySourcePicker(displaySourceRequest);
  if (settingsBackdrop.classList.contains("open")) refreshSettings();
  activityView?.render();
});

// 首帧就用当前语言落一次目录 chip 与顶栏 surface/桌宠控件(applyI18n 对 dynamic 节点是跳过的)
applySessionUi(lastPrepCwd);
refreshPanelControls();
renderPanelToggles();
syncHomeLayout();
refreshTelemetryConsent();
void refreshNotificationSettings();

input.focus();
window.arcane.onEvent(receiveEvent);
input.addEventListener("input", () => { draftRevision++; workspaceReady.add(selectedSessionId); saveWorkspace(); });
window.addEventListener("pagehide", saveWorkspace);
window.addEventListener("focus", () => { void resyncSelected(); });
// Silence may be a legitimate long tool, or a missed event. Ask the execution
// side for a read-only snapshot; never infer completion or issue a new prompt.
setInterval(() => {
  const id = selectedSessionId;
  if (!id || restoringView || !activeTaskStates.has(displayedTask?.state)) return;
  if (Date.now() - lastContactAt >= 15000) void resyncSelected();
}, 5000);
syncIndicator.addEventListener("click", () => {
  if (historyRetry?.id === selectedSessionId) void showHistoryPage(historyRetry.query, historyRetry.intent);
  else void resyncSelected();
});
setInterval(() => {
  for (const entry of toolCards.values()) {
    if (entry.card.classList.contains("running")) {
      entry.card.querySelector(".duration").textContent = ((Date.now() - entry.startAt) / 1000).toFixed(1) + "s";
    }
  }
}, 1000);
navigationView = new (/** @type {any} */ (globalThis).ArcaneNavigationView)({ api: window.arcane, t,
  selected: () => selectedSessionId, open: openActivity, create: createProjectSession,
  changed: updateArchivedView, removed: forgetSession, empty: showEmptyConversation });
activityView = new (/** @type {any} */ (globalThis).ArcaneActivityView)({ api: window.arcane, t,
  getView: () => ({ sessionId: selectedSessionId,
    atBottom: !historyPage?.hasNewer && messages.scrollHeight - messages.scrollTop - messages.clientHeight < 8 }),
  changed: updateSessionActivity });
applyPanelLayout();
setDrawer(false);
new ResizeObserver(() => {
  updateScrollButton();
  drawer.inert = !drawer.classList.contains("open") && !document.body.classList.contains("sidebar-pinned");
  activityView.updateReading();
}).observe(messages);
messages.addEventListener("scroll", () => activityView.updateReading());
document.addEventListener("visibilitychange", () => { if (!document.hidden) { void activityView.load(); activityView.updateReading(); } });
window.addEventListener("focus", () => { void reconcileWorkspaces().catch(() => {}); void activityView.load(); if (activityReady) void activityView.opened(selectedSessionId); });
void activityView.load();
reconcileWorkspaces().catch(() => {}).finally(() => {
  refreshSessions();
  pullCurrentSession().then(() => openNotificationTarget());
});
