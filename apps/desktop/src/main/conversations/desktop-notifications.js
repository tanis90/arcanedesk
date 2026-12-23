import { readFileSync } from "node:fs";
import { replaceFile } from "../atomic-file.js";
import { parseNotificationSettings, serializeNotificationSettings } from "./notification-settings.js";
import { buildNoticeTarget, noticeIdentity, noticeKey, routeNotification, sanitizeNotice } from "./notification-routing.js";

const terminalKinds = new Set(["completed", "failed"]);
export const NOTIFICATION_LIMITS = Object.freeze({ targets: 8, toasts: 4, active: 32, claimed: 512, delivered: 1024 });

function remember(map, key, value, limit) {
  if (map.has(key)) return false;
  map.set(key, value);
  while (map.size > limit) map.delete(map.keys().next().value);
  return true;
}

/** Receives only newly consumed ActivityCenter notices. No history replay or task control. */
export class DesktopNotifications {
  /** @param {{file?: string, supported?: () => boolean, foreground?: () => boolean, currentSession?: () => any,
   * create?: (options: any) => any, lookup?: (id: string) => any, activate?: ((notice: any, entry?: any) => void) | null,
   * text?: (kind: string) => string, log?: (...args: any[]) => void,
   * deliverToast?: ((toast: any) => void) | null, removeToast?: ((id: string, toast?: any) => void) | null,
   * clearToasts?: (() => void) | null, emit?: ((event: any) => void) | null, now?: () => number,
   * maxTargets?: number}} [options] */
  constructor({ file, supported = () => false, foreground = () => false, currentSession = () => null,
    create, lookup = () => null, activate = null, text = kind => kind ?? "", log = (..._args) => {},
    deliverToast = null, removeToast = null, clearToasts = null, emit = null, now = Date.now,
    maxTargets = NOTIFICATION_LIMITS.targets } = {}) {
    this.file = file; this.supported = supported; this.foreground = foreground;
    this.currentSession = currentSession; this.create = create; this.lookup = lookup;
    this.activate = activate; this.text = text; this.log = log;
    this.deliverToastHook = deliverToast; this.removeToastHook = removeToast; this.clearToastsHook = clearToasts;
    this.emit = emit; this.now = now; this.maxTargets = Math.max(1, maxTargets);
    this.enabled = true; this.storageError = false; this.deliveryFailed = false; this.updatedAt = null;
    this.active = new Map(); this.targets = []; this.toasts = new Map();
    this.claimed = new Map(); this.delivered = new Map();
    this.load();
  }

  load() {
    if (typeof this.file !== "string" || !this.file) {
      this.enabled = true; this.storageError = false; this.updatedAt = null;
      return;
    }
    let text;
    try {
      text = readFileSync(this.file, "utf8");
    } catch (error) {
      if (error.code === "ENOENT") {
        const parsed = parseNotificationSettings(undefined);
        this.enabled = parsed.enabled; this.storageError = parsed.storageError; this.updatedAt = parsed.updatedAt;
        return;
      }
      this.enabled = true; this.storageError = true; this.updatedAt = null;
      return;
    }
    const parsed = parseNotificationSettings(text);
    this.enabled = parsed.enabled; this.storageError = parsed.storageError; this.updatedAt = parsed.updatedAt;
  }

  status() { return { enabled: this.enabled, supported: Boolean(this.supported()), storageError: this.storageError, deliveryFailed: this.deliveryFailed }; }

  setEnabled(enabled) {
    if (typeof enabled !== "boolean") return { ok: false, code: "INVALID_REQUEST", ...this.status() };
    const updatedAt = this.now();
    try {
      replaceFile(this.file, serializeNotificationSettings({ enabled, updatedAt }));
    } catch {
      this.storageError = true;
      return { ok: false, code: "SETTINGS_WRITE_FAILED", ...this.status() };
    }
    this.enabled = enabled;
    this.storageError = false;
    this.updatedAt = updatedAt;
    if (!enabled) {
      for (const key of [...this.active.keys()]) this.close(key);
      this.targets = [];
      this.claimed.clear();
      this.clearToastMap();
    }
    return { ok: true, ...this.status() };
  }

  route(notice) {
    let osSupported = false;
    try { osSupported = Boolean(this.supported?.()); }
    catch (error) { this.log("[notifications] support check failed", error.message); }
    let appInForeground = false;
    try { appInForeground = Boolean(this.foreground?.()); }
    catch (error) { this.log("[notifications] foreground check failed", error.message); }
    let currentSession = null;
    try { currentSession = this.currentSession?.() ?? null; }
    catch (error) { this.log("[notifications] current session check failed", error.message); }
    return routeNotification({ enabled: this.enabled, appInForeground, currentSession, osSupported, sessionId: notice.sessionId });
  }

  /** Click-time validity: still unread, still clickable, task/attention/target matches. */
  relevant(notice, row, phase = "click") {
    if (!notice || !row) return false;
    if (typeof notice.sessionId !== "string" || !notice.sessionId) return false;
    if (row.sessionId !== undefined && row.sessionId !== notice.sessionId) return false;
    if (phase === "click" && row.unread === false) return false;
    if (terminalKinds.has(notice.kind)) {
      if (Object.prototype.hasOwnProperty.call(row, "terminalNotice")) {
        const record = row.terminalNotice;
        if (!record || record.sessionId !== notice.sessionId || record.taskId !== notice.taskId
          || record.kind !== notice.kind || !record.target) return false;
        if (phase === "click" && !record.clickable) return false;
        return true;
      }
      if (row.taskId !== notice.taskId) return false;
      if (phase === "click") return row.state === notice.kind && row.unread === true;
      return row.state === notice.kind;
    }
    if (notice.kind === "waiting_user") {
      if (row.taskId != null && notice.taskId != null && row.taskId !== notice.taskId) return false;
      const key = notice.attentionId ? `question:${notice.attentionId}`
        : notice.approvalId ? `approval:${notice.approvalId}` : null;
      if (!key) return false;
      return Array.isArray(row.attentionIds) && row.attentionIds.includes(key);
    }
    return false;
  }

  deliver(rawNotice) {
    const notice = sanitizeNotice(rawNotice);
    if (!notice || !notice.sessionId || !notice.key) return;
    if (!this.enabled) return;
    const id = noticeIdentity(notice);
    if (this.delivered.has(id) || this.active.has(id) || this.toasts.has(id) || this.claimed.has(id)) return;
    remember(this.delivered, id, notice.sessionId, NOTIFICATION_LIMITS.delivered);
    const decision = this.route(notice);
    if (decision.channel === "none") return;
    const row = this.lookup(notice.sessionId);
    if (!this.relevant(notice, row, "click")) return;
    if (decision.channel === "toast") this.showToast(notice, row);
    else this.showNative(notice);
  }

  showNative(notice) {
    const id = noticeIdentity(notice);
    let native = null;
    try {
      native = this.create({ title: notice.name || "ArcaneDesk", body: this.text(notice.kind) });
      if (!native) throw new Error("Notification unavailable");
      this.active.set(id, { native, notice });
      native.once("click", () => {
        if (this.active.get(id)?.native !== native) return;
        this.handleClick(notice, "native");
      });
      native.on("close", () => {
        if (this.active.get(id)?.native === native) this.active.delete(id);
      });
      native.on("failed", () => {
        this.deliveryFailed = true;
        if (this.active.get(id)?.native === native) this.active.delete(id);
      });
      native.show();
      while (this.active.size > NOTIFICATION_LIMITS.active) this.close(this.active.keys().next().value);
    } catch (error) {
      this.close(id);
      this.deliveryFailed = true;
      this.log("[notifications] delivery failed", error.message);
    }
  }

  /** @param {any} rawNotice
   * @param {any} row
   * @returns {{notice: Record<string, any>, target: Record<string, any>}} */
  withTarget(rawNotice, row) {
    /** @type {Record<string, any>} */
    const notice = sanitizeNotice(rawNotice) ?? {};
    const record = row?.terminalNotice;
    /** @type {Record<string, any>} */
    const target = terminalKinds.has(notice.kind) && record?.target && record.taskId === notice.taskId && record.kind === notice.kind
      ? structuredClone(record.target)
      : notice.target ? structuredClone(notice.target) : buildNoticeTarget(notice);
    /** @type {Record<string, any>} */
    const enriched = { ...notice, target };
    if (target.replyKey !== undefined) enriched.replyKey = target.replyKey;
    if (target.taskId !== undefined) enriched.taskId = target.taskId;
    return { notice: enriched, target };
  }

  toastPayload(notice, target) {
    const normalized = { ...notice, target: structuredClone(target) };
    return structuredClone({ id: noticeIdentity(notice), ...normalized, notice: normalized });
  }

  showToast(notice, row) {
    const { notice: enriched, target } = this.withTarget(notice, row);
    const toast = this.toastPayload(enriched, target);
    if (this.toasts.has(toast.id)) return;
    this.toasts.set(toast.id, { toast, notice: enriched });
    while (this.toasts.size > NOTIFICATION_LIMITS.toasts) this.removeToast(this.toasts.keys().next().value);
    try { this.deliverToastHook?.(structuredClone(toast)); }
    catch (error) { this.log("[notifications] toast delivery failed", error.message); }
    this.emit?.({ type: "task_toast", toast: structuredClone(toast) });
  }

  removeToast(id) {
    const entry = this.toasts.get(id);
    if (!entry) return;
    this.toasts.delete(id);
    try { this.removeToastHook?.(id, structuredClone(entry.toast)); }
    catch (error) { this.log("[notifications] toast removal failed", error.message); }
    this.emit?.({ type: "task_toast", action: "remove", key: id, sessionId: entry.notice.sessionId, noticeKey: entry.notice.key });
  }

  clearToastMap() {
    const had = this.toasts.size > 0;
    this.toasts.clear();
    if (!had) return;
    try { this.clearToastsHook?.(); }
    catch (error) { this.log("[notifications] toast clear failed", error.message); }
    this.emit?.({ type: "task_toast", action: "clear" });
  }

  handleClick(rawNotice, source = "native") {
    const notice = sanitizeNotice(rawNotice);
    if (!notice || !notice.sessionId || !notice.key) return false;
    if (!this.enabled) return false;
    const id = noticeIdentity(notice);
    if (this.claimed.has(id)) return false;
    const row = this.lookup(notice.sessionId);
    if (!this.relevant(notice, row, "click")) {
      this.close(id);
      this.removeToast(id);
      return false;
    }
    const { notice: enriched, target } = this.withTarget(notice, row);
    if (!remember(this.claimed, id, notice.sessionId, NOTIFICATION_LIMITS.claimed)) return false;
    this.targets.push({ notice: structuredClone(enriched), target: structuredClone(target), source });
    while (this.targets.length > this.maxTargets) this.targets.shift();
    this.close(id);
    this.removeToast(id);
    this.activateNotice(enriched, target);
    return true;
  }

  activateNotice(notice, target) {
    try { this.activate?.(structuredClone(notice), { notice: structuredClone(notice), target: structuredClone(target) }); }
    catch (error) { this.log("[notifications] activation failed", error.message); }
    try {
      this.emit?.({ type: "notification_target", sessionId: notice.sessionId, key: notice.key,
        notice: structuredClone(notice), target: structuredClone(target) });
    } catch (error) { this.log("[notifications] target emit failed", error.message); }
  }

  clickToast(idOrNotice) {
    let notice = null;
    if (typeof idOrNotice === "string") {
      const entry = this.toasts.get(idOrNotice);
      if (!entry) return { ok: false, code: "STALE_TARGET" };
      notice = entry.notice;
    } else {
      notice = sanitizeNotice(idOrNotice);
    }
    if (!this.handleClick(notice, "toast")) return { ok: false, code: "STALE_TARGET" };
    return { ok: true };
  }

  dismissToast(idOrNotice) {
    const notice = typeof idOrNotice === "string" ? null : sanitizeNotice(idOrNotice);
    const id = typeof idOrNotice === "string" ? idOrNotice : notice ? noticeIdentity(notice) : null;
    if (id) this.removeToast(id);
  }

  reconcile(sessionId) {
    if (sessionId == null) return;
    const row = this.lookup(sessionId);
    for (const [key, entry] of [...this.active]) {
      if (entry.notice.sessionId === sessionId && !this.relevant(entry.notice, row, "click")) this.close(key);
    }
    for (const [key, entry] of [...this.toasts]) {
      if (entry.notice.sessionId === sessionId && !this.relevant(entry.notice, row, "click")) this.removeToast(key);
    }
    if (row) {
      this.targets = this.targets.filter(entry => entry.notice.sessionId !== sessionId
        || this.relevant(entry.notice, row, "consume"));
    } else {
      this.targets = this.targets.filter(entry => entry.notice.sessionId !== sessionId);
      for (const [key, owner] of [...this.claimed]) if (owner === sessionId) this.claimed.delete(key);
    }
  }

  takeTarget() {
    if (!this.enabled) return null;
    while (this.targets.length) {
      const entry = this.targets.shift();
      const row = this.lookup(entry.notice.sessionId);
      if (!this.relevant(entry.notice, row, "consume")) continue;
      const { notice, target } = this.withTarget(entry.notice, row);
      const normalized = { ...entry.notice, ...notice, target };
      this.removeToast(noticeIdentity(normalized));
      return { notice: structuredClone(normalized), target: structuredClone(target), row };
    }
    return null;
  }

  /** Put a taken target back at the front when renderer navigation changed before it could open. */
  requeueTarget(target) {
    if (!this.enabled) return false;
    const notice = sanitizeNotice(target?.notice ?? target);
    if (!notice || !notice.sessionId || !notice.key) return false;
    const id = noticeIdentity(notice);
    if (this.targets.some(entry => noticeIdentity(entry.notice) === id)) return false;
    const row = this.lookup(notice.sessionId);
    if (!this.relevant(notice, row, "consume")) return false;
    const { notice: enriched, target: resolved } = this.withTarget(target?.notice ?? notice, row);
    this.targets.unshift({ notice: structuredClone(enriched), target: structuredClone(resolved), source: "requeue" });
    while (this.targets.length > this.maxTargets) this.targets.pop();
    return true;
  }

  close(key) {
    const entry = this.active.get(key);
    this.active.delete(key);
    try { entry?.native.close(); } catch { /* native notification may already be gone */ }
  }
}
