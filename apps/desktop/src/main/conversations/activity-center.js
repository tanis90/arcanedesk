import { readFileSync } from "node:fs";
import { replaceFile } from "../atomic-file.js";
import { randomUUID } from "node:crypto";
import { buildNoticeTarget, replyAnchorFromEvent } from "./notification-routing.js";

const activeStates = new Set(["running", "queued", "waiting_user", "stopping"]);
const noticeStates = new Set(["completed", "failed"]);
const contentEvents = new Set(["message_delta", "message", "tool_start", "tool_end", "auto_retry_start", "auto_retry_end"]);
export const ACTIVITY_LIMITS = Object.freeze({ notices: 1024, noticeRecords: 256 });

function initialRow(sessionId, mode, now) {
  return { sessionId, mode, name: "", path: null, state: "idle", taskId: null,
    unread: false, cursor: null, attentionIds: [], replyKey: null, updatedAt: now, available: true };
}

/** Derived activity only: this module never starts, stops or changes a task. */
export class ActivityCenter {
  /** @param {{file?: string, describe?: (id: string) => any, emit?: (event: any) => void,
   * notify?: (notice: any) => void, foreground?: (id: string) => boolean, now?: () => number, delayMs?: number,
   * persist?: (data: any) => void, log?: (...args: any[]) => void}} [options] */
  constructor({ file, describe = () => null, emit = () => {}, notify = () => {}, now = Date.now,
    delayMs = 100, persist, foreground = () => false, log = () => {} } = {}) {
    this.foreground = foreground;
    this.notices = new Map();
    this.noticeRecords = new Map();
    this.terminalNotices = new Map();
    this.savedSummary = null;
    this.describe = describe;
    this.emit = emit;
    this.notify = notify;
    this.now = now;
    this.delayMs = delayMs;
    this.log = log;
    /** @type {Map<string, any>} */
    this.rows = new Map();
    this.dirty = new Set();
    this.timer = null;
    this.storageError = false;
    this.runtimeEpoch = randomUUID();
    this.seq = 0;
    this.persist = persist ?? (data => { if (file) replaceFile(file, JSON.stringify(data)); });
    if (file) {
      try {
        const data = JSON.parse(readFileSync(file, "utf8"));
        const rows = Array.isArray(data) ? data : data.rows?.filter(row => activeStates.has(row.state) || row.state === "interrupted");
        if (!Array.isArray(rows)) throw new Error("Invalid activity summary");
        for (const saved of rows) {
          if (!saved || typeof saved.sessionId !== "string" || !["prep", "combat"].includes(saved.mode)) throw new Error("Invalid activity summary");
          const row = { ...initialRow(saved.sessionId, saved.mode, this.now()), name: String(saved.name ?? ""),
            path: saved.path ?? null, taskId: saved.taskId ?? null, state: "interrupted", unread: true, available: false };
          this.rows.set(row.sessionId, row);
        }
        this.saveSummary();
      } catch (error) {
        if (error.code !== "ENOENT") {
          this.storageError = true;
          this.log("[activity] restore failed", error.message);
        }
      }
    }
  }

  publicRow(row) {
    const { cursor, ...summary } = row;
    const terminal = this.terminalNotices.get(row.sessionId) ?? null;
    return structuredClone({ ...summary,
      needsAttention: row.attentionIds.length > 0 || row.state === "waiting_user",
      terminalNotice: terminal ? { sessionId: terminal.sessionId, taskId: terminal.taskId, kind: terminal.kind,
        replyKey: terminal.replyKey ?? null, target: terminal.target ? { ...terminal.target } : null,
        clickable: Boolean(terminal.clickable) } : null });
  }

  snapshot() {
    return { rows: [...this.rows.values()].map(row => this.publicRow(row)), storageError: this.storageError,
      activityEpoch: this.runtimeEpoch, activitySeq: this.seq };
  }

  get(sessionId) {
    const row = this.rows.get(sessionId);
    return row ? this.publicRow(row) : null;
  }

  noticeRecord(sessionId, key) {
    const record = this.noticeRecords.get(`${sessionId}:${key}`);
    return record ? structuredClone(record) : null;
  }

  rememberNotice(sessionId, key) {
    const full = `${sessionId}:${key}`;
    if (this.notices.has(full)) return false;
    this.notices.set(full, sessionId);
    while (this.notices.size > ACTIVITY_LIMITS.notices) {
      this.notices.delete(this.notices.keys().next().value);
    }
    return true;
  }

  rememberSilently(sessionId, key) {
    if (this.notices.has(`${sessionId}:${key}`)) return;
    this.notices.set(`${sessionId}:${key}`, sessionId);
    while (this.notices.size > ACTIVITY_LIMITS.notices) {
      this.notices.delete(this.notices.keys().next().value);
    }
  }

  recordNotice(notice) {
    const record = { sessionId: notice.sessionId, taskId: notice.taskId ?? null, kind: notice.kind, key: notice.key,
      replyKey: notice.replyKey ?? null, target: notice.target ? { ...notice.target } : buildNoticeTarget(notice),
      clickable: true };
    const full = `${notice.sessionId}:${notice.key}`;
    this.noticeRecords.delete(full);
    this.noticeRecords.set(full, record);
    if (noticeStates.has(notice.kind)) this.terminalNotices.set(notice.sessionId, record);
    while (this.noticeRecords.size > ACTIVITY_LIMITS.noticeRecords) {
      const oldestKey = this.noticeRecords.keys().next().value;
      const oldest = this.noticeRecords.get(oldestKey);
      this.noticeRecords.delete(oldestKey);
      if (oldest && this.terminalNotices.get(oldest.sessionId) === oldest) this.terminalNotices.delete(oldest.sessionId);
    }
    return record;
  }

  invalidateNotice(sessionId, key) {
    const full = `${sessionId}:${key}`;
    const record = this.noticeRecords.get(full);
    if (record) { record.clickable = false; record.target = null; }
    this.noticeRecords.delete(full);
    const terminal = this.terminalNotices.get(sessionId);
    if (terminal && terminal.key === key) this.terminalNotices.delete(sessionId);
  }

  clearSessionNotices(sessionId) {
    for (const [key, record] of this.noticeRecords) {
      if (record.sessionId === sessionId) this.noticeRecords.delete(key);
    }
    this.terminalNotices.delete(sessionId);
  }

  /** Install an authoritative live host snapshot without replaying notifications. */
  reconcile(payload, mode) {
    const { session, task, inFlight } = payload ?? {};
    if (!session?.id || !inFlight?.runtimeEpoch || !["prep", "combat"].includes(mode)) return;
    let row = this.rows.get(session.id);
    if (!row && !task) return;
    if (!row) { row = initialRow(session.id, mode, this.now()); this.rows.set(session.id, row); }
    if (row.cursor?.runtimeEpoch === inFlight.runtimeEpoch && row.cursor.seq > inFlight.seq) return;
    row.cursor = { runtimeEpoch: inFlight.runtimeEpoch, seq: inFlight.seq };
    const previousTaskId = row.taskId;
    const nextTaskId = task?.id ?? null;
    if (nextTaskId) {
      const knownTasks = new Set([previousTaskId, ...[...this.noticeRecords.values()]
        .filter(record => record.sessionId === session.id && record.taskId)
        .map(record => record.taskId)].filter(Boolean));
      if ([...knownTasks].some(taskId => taskId !== nextTaskId)) {
        this.clearSessionNotices(session.id);
        row.replyKey = null;
      }
    }
    const state = task?.state ?? (row.state === "interrupted" ? "interrupted" : "idle");
    const taskChanged = row.taskId !== nextTaskId;
    const stateChanged = row.state !== state;
    if (taskChanged || stateChanged) {
      const newTask = Boolean(nextTaskId) && nextTaskId !== previousTaskId;
      const visibleActivity = newTask || !["idle", "interrupted"].includes(state);
      if (visibleActivity) row.unread ||= !this.foreground(session.id);
      row.updatedAt = this.now();
    }
    row.taskId = nextTaskId;
    row.state = state;
    row.waitingFor = task?.waitingFor ?? null;
    row.available = true;
    row.name = String(session.name ?? row.name ?? "");
    row.path = session.path ?? row.path ?? null;
    row.attentionIds = (payload.attentions ?? []).filter(a => a.state === "pending").map(a => `question:${a.id}`)
      .concat((payload.approvals ?? []).map(a => `approval:${a.approvalId}`));
    const silentKeys = [...row.attentionIds];
    if (noticeStates.has(state)) silentKeys.push(`task:${row.taskId}:${state}`);
    for (const key of silentKeys) this.rememberSilently(session.id, key);
    this.saveSummary();
    this.dirty.add(session.id);
    this.schedule();
  }

  /** Call only with live, ordered host events. Snapshot restoration never calls notify. */
  observe(event) {
    const { sessionId, runtimeEpoch, seq } = event;
    if (!sessionId || !runtimeEpoch || !Number.isSafeInteger(seq) || seq < 1) return;
    let metadata = this.describe(sessionId);
    if (!metadata) {
      const existing = this.rows.get(sessionId);
      if (existing) metadata = { mode: existing.mode, name: existing.name, path: existing.path };
    }
    if (!metadata || !["combat", "prep"].includes(metadata.mode)) return;
    let row = this.rows.get(sessionId);
    if (!row) {
      row = initialRow(sessionId, metadata.mode, this.now());
      this.rows.set(sessionId, row);
    }
    if (row.cursor?.runtimeEpoch === runtimeEpoch && seq <= row.cursor.seq) return;
    row.cursor = { runtimeEpoch, seq };
    row.name = String(metadata.name ?? row.name ?? "");
    row.path = metadata.path ?? row.path ?? null;
    row.available = true;
    let meaningful = contentEvents.has(event.type) && !(event.type === "message" && event.role === "user");
    let notice = null;
    if (event.type === "task_state" && event.task) {
      const taskChanged = row.taskId !== event.task.id;
      if (taskChanged) {
        this.clearSessionNotices(sessionId);
        row.replyKey = null;
        row.attentionIds = [];
      }
      meaningful = taskChanged || row.state !== event.task.state
        || JSON.stringify(row.waitingFor ?? null) !== JSON.stringify(event.task.waitingFor ?? null);
      row.taskId = event.task.id;
      row.state = event.task.state;
      row.waitingFor = event.task.waitingFor ?? null;
      if (meaningful && noticeStates.has(row.state)) notice = { key: `task:${row.taskId}:${row.state}`, kind: row.state };
      if (!activeStates.has(row.state)) row.attentionIds = [];
    } else if (event.type === "attention" && event.attention) {
      const key = `question:${event.attention.id}`;
      const pending = event.attention.state === "pending";
      meaningful = pending !== row.attentionIds.includes(key);
      row.attentionIds = row.attentionIds.filter(id => id !== key);
      if (pending) {
        row.attentionIds.push(key);
        notice = { key, kind: "waiting_user", attentionId: event.attention.id };
      } else {
        this.invalidateNotice(sessionId, key);
      }
    } else if (event.type === "approval_request") {
      const key = `approval:${event.approvalId}`;
      meaningful = !row.attentionIds.includes(key);
      if (meaningful) row.attentionIds.push(key);
      notice = { key, kind: "waiting_user", approvalId: event.approvalId };
    } else if (event.type === "approval_resolved") {
      const key = `approval:${event.approvalId}`;
      meaningful = row.attentionIds.includes(key);
      row.attentionIds = row.attentionIds.filter(id => id !== key);
      this.invalidateNotice(sessionId, key);
    } else if (event.type === "message") {
      const anchor = replyAnchorFromEvent(event);
      if (anchor) row.replyKey = anchor;
    }
    if (meaningful) {
      row.unread ||= !this.foreground(sessionId);
      row.updatedAt = this.now();
    }
    this.dirty.add(sessionId);
    if (notice && this.rememberNotice(sessionId, notice.key)) {
      const taskId = event.taskId ?? row.taskId;
      /** @type {Record<string, any>} */
      const enriched = { key: notice.key, kind: notice.kind, sessionId, taskId, mode: row.mode, name: row.name };
      if (notice.attentionId) enriched.attentionId = notice.attentionId;
      if (notice.approvalId) enriched.approvalId = notice.approvalId;
      if (noticeStates.has(notice.kind)) enriched.replyKey = row.replyKey ?? null;
      enriched.target = buildNoticeTarget(enriched);
      this.recordNotice(enriched);
      this.notify(enriched);
    }
    if (event.type === "task_state") this.saveSummary();
    this.schedule();
  }

  opened(sessionId) {
    const row = this.rows.get(sessionId);
    let changed = false;
    if (row) {
      if (row.unread) {
        row.unread = false;
        changed = true;
      }
      for (const record of this.noticeRecords.values()) {
        if (record.sessionId === sessionId && record.clickable) {
          record.clickable = false;
          changed = true;
        }
      }
      if (changed) {
        this.dirty.add(sessionId);
        this.flush();
      }
    }
    return { ok: true };
  }

  // Only execution-boundary changes can alter the small interruption summary.
  saveSummary() {
    const summary = [...this.rows.values()].filter(row => activeStates.has(row.state) || row.state === "interrupted")
      .map(({ sessionId, mode, name, path, taskId }) => ({ sessionId, mode, name, path, taskId }));
    const serialized = JSON.stringify(summary);
    if (serialized === this.savedSummary) return;
    try {
      this.persist(summary);
      this.savedSummary = serialized;
      this.storageError = false;
    } catch (error) {
      this.storageError = true;
      this.log("[activity] summary save failed", error.message);
    }
  }

  /** Remove only after the owner has actually deleted the session. */
  remove(sessionId) {
    this.rows.delete(sessionId);
    this.dirty.delete(sessionId);
    for (const [key, owner] of this.notices) {
      if (owner === sessionId) this.notices.delete(key);
    }
    this.clearSessionNotices(sessionId);
    this.saveSummary();
    this.flush();
    this.publish({ type: "activity_removed", sessionId });
  }

  schedule() {
    if (this.timer) return;
    this.timer = setTimeout(() => this.flush(), this.delayMs);
    this.timer.unref?.();
  }

  publish(event) {
    this.emit({ ...event, activityEpoch: this.runtimeEpoch, activitySeq: ++this.seq });
  }

  flush() {
    clearTimeout(this.timer);
    this.timer = null;
    const changed = [...this.dirty];
    this.dirty.clear();
    for (const id of changed) {
      const row = this.rows.get(id);
      if (row) this.publish({ type: "activity_update", summary: this.publicRow(row), storageError: this.storageError });
    }
    return !this.storageError;
  }
}
