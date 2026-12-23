// Minimal preload for the Pet icon and light-chat windows.
// Only whitelisted Pet channels are exposed; no provider/model/credential,
// settings, permission or generic eval surface.
const { contextBridge, ipcRenderer } = require("electron");

const CHANNELS = {
  snapshot: "pet:snapshot",
  prompt: "pet:prompt",
  abort: "pet:abort",
  respond: "pet:respond",
  queuedInput: "pet:queued-input",
  pickImages: "pet:pick-images",
  switchSession: "pet:switch-session",
  activateNotification: "pet:activate-notification",
  dismissNotification: "pet:dismiss-notification",
  retry: "pet:retry",
  setExpanded: "pet:set-expanded",
  exit: "pet:exit",
  openFullChat: "pet:open-full-chat",
  moveBy: "pet:move-by",
  setPosition: "pet:set-position",
  dragStart: "pet:drag-start",
  dragMove: "pet:drag-move",
  dragEnd: "pet:drag-end",
  dragCancel: "pet:drag-cancel",
  setPinned: "pet:set-pinned",
  setMenuState: "pet:set-menu-state",
  setComposerState: "pet:set-composer-state",
  setDnd: "pet:set-dnd",
  showMenu: "pet:show-menu",
  ackOnboarding: "pet:onboarding-ack",
  navigationDone: "pet:navigation-done",
  event: "arcane:pet-event",
};

const cleanImages = (images) => {
  if (!Array.isArray(images)) return undefined;
  return images.map((image) => ({
    data: typeof image?.data === "string" ? image.data : "",
    mimeType: typeof image?.mimeType === "string" ? image.mimeType : "",
  }));
};

const normalizePosition = (positionOrX, y) => {
  if (typeof positionOrX === "object" && positionOrX) {
    return { x: Number(positionOrX.x), y: Number(positionOrX.y) };
  }
  return { x: Number(positionOrX), y: Number(y) };
};

const onEvent = (callback) => {
  if (typeof callback !== "function") return () => {};
  const listener = (_event, payload) => {
    if (payload && typeof payload === "object") callback(payload);
  };
  ipcRenderer.on(CHANNELS.event, listener);
  return () => ipcRenderer.removeListener(CHANNELS.event, listener);
};

contextBridge.exposeInMainWorld("arcanePet", {
  snapshot: (historyQuery) => ipcRenderer.invoke(CHANNELS.snapshot, { historyQuery }),
  prompt: (text, images, context) => ipcRenderer.invoke(CHANNELS.prompt, {
    text: typeof text === "string" ? text : String(text ?? ""),
    images: cleanImages(images),
    replacesInputId: context?.replacesInputId,
    commandId: context?.commandId,
    taskId: context?.taskId,
  }),
  abort: (context) => ipcRenderer.invoke(CHANNELS.abort, {
    taskId: context?.taskId,
  }),
  respond: (request) => ipcRenderer.invoke(CHANNELS.respond, {
    commandId: request?.commandId,
    taskId: request?.taskId,
    attentionId: request?.attentionId,
    response: typeof request?.response === "string" ? request.response : "",
  }),
  queuedInput: (context, inputId, action) => {
    if (inputId === undefined && context && typeof context === "object") {
      inputId = context.inputId;
      action = context.action;
    }
    return ipcRenderer.invoke(CHANNELS.queuedInput, { inputId, action });
  },
  pickImages: () => ipcRenderer.invoke(CHANNELS.pickImages),
  switchSession: (sessionId) => ipcRenderer.invoke(CHANNELS.switchSession, {
    sessionId: typeof sessionId === "string" ? sessionId : "",
  }),
  activateNotification: (notification) => ipcRenderer.invoke(CHANNELS.activateNotification, {
    id: notification?.id,
    key: notification?.key,
    sessionId: notification?.sessionId,
    sessionTitle: notification?.sessionTitle,
    kind: notification?.kind,
    title: notification?.title,
    summary: notification?.summary,
    targetId: notification?.targetId,
    taskId: notification?.taskId,
    attentionId: notification?.attentionId,
    approvalId: notification?.approvalId,
    replyKey: notification?.replyKey,
    target: notification?.target && typeof notification.target === "object" ? notification.target : undefined,
  }),
  dismissNotification: (id) => ipcRenderer.invoke(CHANNELS.dismissNotification, {
    id: typeof id === "string" ? id : String(id ?? ""),
  }),
  retry: (context) => ipcRenderer.invoke(CHANNELS.retry, {
    sessionId: context?.sessionId,
    taskId: context?.taskId,
    mode: context?.mode,
    generation: context?.generation,
  }),
  setExpanded: (expanded) => ipcRenderer.invoke(CHANNELS.setExpanded, { expanded: Boolean(expanded) }),
  exit: (reason) => ipcRenderer.invoke(CHANNELS.exit, { reason: typeof reason === "string" ? reason : "" }),
  openFullChat: (payload) => ipcRenderer.invoke(CHANNELS.openFullChat, {
    reason: payload?.reason,
    sessionId: payload?.sessionId,
    targetId: payload?.targetId,
    taskId: payload?.taskId,
    messageId: payload?.messageId,
    toolCallId: payload?.toolCallId,
    attentionId: payload?.attentionId,
    approvalId: payload?.approvalId,
    replyKey: payload?.replyKey,
    notificationId: payload?.notificationId,
    key: payload?.key,
    kind: payload?.kind,
    target: payload?.target && typeof payload.target === "object" ? {
      sessionId: payload.target.sessionId,
      taskId: payload.target.taskId,
      key: payload.target.key,
      kind: payload.target.kind,
      replyKey: payload.target.replyKey,
      attentionId: payload.target.attentionId,
      approvalId: payload.target.approvalId,
      messageId: payload.target.messageId,
      toolCallId: payload.target.toolCallId,
      targetId: payload.target.targetId,
      notificationId: payload.target.notificationId,
    } : undefined,
  }),
  moveBy: (dx, dy) => ipcRenderer.invoke(CHANNELS.moveBy, { dx, dy }),
  setPosition: (positionOrX, y) => ipcRenderer.invoke(CHANNELS.setPosition, normalizePosition(positionOrX, y)),
  dragStart: () => ipcRenderer.invoke(CHANNELS.dragStart),
  dragMove: () => ipcRenderer.invoke(CHANNELS.dragMove),
  dragEnd: () => ipcRenderer.invoke(CHANNELS.dragEnd),
  dragCancel: () => ipcRenderer.invoke(CHANNELS.dragCancel),
  setPinned: (pinned) => ipcRenderer.invoke(CHANNELS.setPinned, { pinned: Boolean(pinned) }),
  setMenuState: (state) => ipcRenderer.invoke(CHANNELS.setMenuState, {
    state: state && typeof state === "object" ? state : { menuOpen: Boolean(state) },
  }),
  setComposerState: (state) => ipcRenderer.invoke(CHANNELS.setComposerState, {
    hasDraft: Boolean(state?.hasDraft),
    hasAttachments: Boolean(state?.hasAttachments),
  }),
  setDnd: (dnd) => ipcRenderer.invoke(CHANNELS.setDnd, { dnd: Boolean(dnd) }),
  showMenu: () => ipcRenderer.invoke(CHANNELS.showMenu),
  ackOnboarding: () => ipcRenderer.invoke(CHANNELS.ackOnboarding),
  navigationDone: () => ipcRenderer.invoke(CHANNELS.navigationDone),
  onEvent,
  subscribe: onEvent,
});
