const allowedFields = ["sessionId", "taskId", "key", "kind", "name", "mode", "replyKey", "attentionId", "approvalId"];
const terminalKinds = new Set(["completed", "failed"]);

/** Pure routing policy shared by the main window and the future Pet window.
 * @param {{enabled?: boolean, appInForeground?: boolean, currentSession?: any, osSupported?: boolean, sessionId?: string}} [options] */
export function routeNotification({ enabled, appInForeground, currentSession, osSupported, sessionId } = {}) {
  if (!enabled) return { channel: "none", reason: "disabled" };
  if (appInForeground) {
    if (currentSession != null && sessionId != null && currentSession === sessionId) {
      return { channel: "none", reason: "current_session" };
    }
    return { channel: "toast", reason: "other_session" };
  }
  if (!osSupported) return { channel: "none", reason: "os_unsupported" };
  return { channel: "native", reason: "background" };
}

/** @param {any} notice */
export function noticeKey(notice) {
  if (typeof notice?.key === "string" && notice.key) return notice.key;
  if (notice?.attentionId) return `question:${notice.attentionId}`;
  if (notice?.approvalId) return `approval:${notice.approvalId}`;
  if (notice?.taskId && notice?.kind) return `task:${notice.taskId}:${notice.kind}`;
  return typeof notice?.kind === "string" ? notice.kind : "";
}

/** @param {any} notice */
export function noticeIdentity(notice) {
  const sessionId = typeof notice?.sessionId === "string" ? notice.sessionId : "";
  return `${sessionId}:${noticeKey(notice)}`;
}

/** Keep only notification metadata: never conversation text, tool args or question bodies.
 * @param {any} notice
 * @returns {Record<string, any> | null} */
export function sanitizeNotice(notice) {
  if (!notice || typeof notice !== "object") return null;
  /** @type {Record<string, any>} */
  const clean = {};
  for (const field of allowedFields) {
    if (notice[field] !== undefined) clean[field] = notice[field];
  }
  clean.key = noticeKey(clean);
  return clean;
}

/** @param {any} notice
 * @returns {Record<string, any>} */
export function buildNoticeTarget(notice) {
  const target = { sessionId: notice.sessionId };
  if (notice.taskId !== undefined && notice.taskId !== null) target.taskId = notice.taskId;
  if (notice.key) target.key = notice.key;
  if (notice.kind) target.kind = notice.kind;
  if (terminalKinds.has(notice.kind)) target.replyKey = typeof notice.replyKey === "string" && notice.replyKey ? notice.replyKey : null;
  else if (typeof notice.replyKey === "string" && notice.replyKey) target.replyKey = notice.replyKey;
  if (notice.attentionId) target.attentionId = notice.attentionId;
  if (notice.approvalId) target.approvalId = notice.approvalId;
  return target;
}

/** Live assistant message key and historical pagination (key or legacyKey) share one anchor. */
/** @param {any} event */
export function replyAnchorFromEvent(event) {
  if (event?.type !== "message" || event.role !== "assistant") return null;
  return typeof event.key === "string" && event.key ? event.key : null;
}

/** @param {string} replyKey
 * @param {any} entry */
export function matchesReplyAnchor(replyKey, entry) {
  if (typeof replyKey !== "string" || !replyKey || !entry) return false;
  return entry.key === replyKey || entry.legacyKey === replyKey;
}

/** @param {any} entries
 * @param {string} replyKey */
export function findReplyAnchor(entries, replyKey) {
  if (!Array.isArray(entries)) return null;
  return entries.find(entry => matchesReplyAnchor(replyKey, entry)) ?? null;
}
