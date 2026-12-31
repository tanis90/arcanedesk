// Shared command surface for the full Chat renderer and the Pet renderer.
// Runs every call through the same host/TaskCoordinator path, with explicit
// session / deleting / retired / generation / caller-bound validation.

import { mkdirSync, statSync, writeFileSync } from "node:fs";
import path from "node:path";

export const IMAGE_MIME_EXT = Object.freeze({
  "image/png": "png",
  "image/jpeg": "jpg",
  "image/webp": "webp",
  "image/gif": "gif",
});
export const MAX_IMAGES = 6;
export const MAX_IMAGE_B64 = 2 * 1024 * 1024;
export const PET_HISTORY_LIMIT = 20;

const ALLOWED_CALLERS = new Set(["main", "pet"]);
const PET_VIEW_TYPES = new Set(["message", "message_delta", "tool_start", "tool_end", "task_state", "attention", "input_state"]);

const fail = (code, error, extra = {}) => ({ ok: false, code, ...(error ? { error } : {}), ...extra });
const finiteInteger = (value) => Number.isInteger(value);

export function sanitizeImages(raw) {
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

function sanitizeCommandId(value) {
  if (value == null) return { ok: true, value: undefined };
  if (typeof value !== "string" || !value.trim() || value.length > 200) {
    return { ok: false, ...fail("INVALID_COMMAND_ID", "Invalid commandId") };
  }
  return { ok: true, value };
}

function saveInboxImages(host, images, commandId) {
  if (!images.length) return [];
  const cwd = typeof host.cwd === "function" ? host.cwd() : host.cwd;
  if (typeof cwd !== "string" || !cwd) return [];
  const dir = path.join(cwd, ".arcane", "inbox");
  mkdirSync(dir, { recursive: true });
  const stamp = /^[a-zA-Z0-9-_]{1,80}$/.test(commandId ?? "")
    ? commandId
    : new Date().toISOString().replace(/[:.]/g, "-");
  return images.map((image, index) => {
    const file = path.join(dir, `${stamp}-${index + 1}.${IMAGE_MIME_EXT[image.mimeType]}`);
    writeFileSync(file, Buffer.from(image.data, "base64"));
    return file;
  });
}

const summarizeValue = (value, max = 300) => {
  if (value == null) return "";
  let text;
  try { text = typeof value === "string" ? value : JSON.stringify(value); }
  catch { text = String(value ?? ""); }
  if (!text || text === "{}" || text === '""') return "";
  return text.length > max ? `${text.slice(0, max)}…` : text;
};

/** @param {any} payload @param {any} [options] */
export function toPetSnapshot(payload, options = {}) {
  const { sessionId, mode = null, generation = null, limit = PET_HISTORY_LIMIT } = options ?? {};
  const rows = Array.isArray(payload?.history) ? payload.history : [];
  const recent = rows.slice(-Math.max(1, Math.min(limit, PET_HISTORY_LIMIT)));
  const history = recent.map((row) => {
    const compact = {
      role: row?.role ?? "assistant",
      key: row?.key ?? null,
      ts: row?.ts ?? null,
      text: typeof row?.text === "string" ? row.text : "",
    };
    if (row?.error) compact.error = String(row.error);
    if (row?.images?.length) compact.imageCount = row.images.length;
    if (Array.isArray(row?.toolCalls) && row.toolCalls.length) {
      compact.toolCalls = row.toolCalls.map((call) => ({
        id: call?.id ?? null,
        name: call?.name ?? "tool",
        hasResult: Boolean(call?.hasResult),
        isError: Boolean(call?.isError),
        argsSummary: summarizeValue(call?.args, 240),
        resultSummary: summarizeValue(call?.resultText, 400),
      }));
    }
    return compact;
  });
  const inputs = Array.isArray(payload?.inputs) ? payload.inputs : [];
  const compactInputs = inputs.map((input) => ({
    id: input?.id ?? null,
    commandId: input?.commandId ?? null,
    taskId: input?.taskId ?? null,
    state: input?.state ?? "accepted",
    text: typeof input?.text === "string" ? input.text : "",
    imageCount: input?.images?.length ?? 0,
    messageKey: input?.messageKey ?? null,
  }));
  const queued = compactInputs.filter((input) => input.state === "queued")
    .map(({ id, commandId, text, imageCount }) => ({ id, commandId, text, imageCount }));
  const task = payload?.task ? {
    id: payload.task.id ?? null,
    state: payload.task.state ?? "idle",
    startedAt: payload.task.startedAt ?? null,
    endedAt: payload.task.endedAt ?? null,
    ...(payload.task.waitingFor != null ? { waitingFor: payload.task.waitingFor } : {}),
    ...(payload.task.error ? { error: String(payload.task.error) } : {}),
  } : null;
  const attentions = (Array.isArray(payload?.attentions) ? payload.attentions : []).map((attention) => ({
    id: attention?.id ?? null,
    taskId: attention?.taskId ?? null,
    commandId: typeof attention?.commandId === "string" && attention.commandId
      ? attention.commandId
      : (attention?.id ? `att-${attention.id}` : null),
    question: typeof attention?.question === "string" ? attention.question : "",
    options: Array.isArray(attention?.options) ? attention.options.map(String) : [],
    state: attention?.state ?? "pending",
    createdAt: attention?.createdAt ?? null,
  }));
  const approvals = Array.isArray(payload?.approvals) ? payload.approvals.length : 0;
  const page = payload?.historyPage ? {
    total: payload.historyPage.total ?? rows.length,
    lastKey: history.at(-1)?.key ?? null,
    hasOlder: Boolean(payload.historyPage.hasOlder) || rows.length > recent.length,
    hasNewer: Boolean(payload.historyPage.hasNewer),
  } : { total: rows.length, lastKey: history.at(-1)?.key ?? null, hasOlder: rows.length > recent.length, hasNewer: false };
  return {
    sessionId: sessionId ?? payload?.session?.id ?? null,
    mode,
    generation,
    session: {
      id: payload?.session?.id ?? sessionId ?? null,
      name: typeof payload?.session?.name === "string" ? payload.session.name : "",
    },
    busy: Boolean(payload?.busy),
    task,
    commandId: attentions.find((attention) => attention.state === "pending")?.commandId ?? null,
    attentions,
    inputs: compactInputs,
    queued,
    queuedCount: queued.length,
    recoveryWarning: payload?.recoveryWarning ?? null,
    supportsImages: Boolean(payload?.supportsImages),
    history,
    historyPage: page,
    requiresFullChat: { approvals, needed: approvals > 0 },
  };
}

export class ConversationCommandService {
  /**
   * @param {{
   *   findHost: (sessionId: string) => Promise<any> | any,
   *   getExpectedGeneration?: (host: any, context: any) => number | null | undefined | Promise<number | null | undefined>,
   *   getPublicContext?: (host: any, context: any) => any,
   *   getPetBoundSessionId?: () => string | null,
   *   errorText?: (key: string) => string,
   *   prepareInput?: (args: any) => string,
   *   validateProject?: (host: any) => { ok: boolean, error?: string, code?: string } | void,
   *   onSubmitted?: (args: any) => void,
   *   onSteered?: (args: any) => void,
   *   onSnapshot?: (payload: any, host: any, context: any, caller: string) => void,
   *   openNotificationTarget?: (notice: any, context: any) => any,
   *   isQueuedInputAllowed?: (host: any, context?: any) => boolean,
   *   log?: (...args: any[]) => void,
   * }} options
   */
  constructor(options) {
    if (typeof options?.findHost !== "function") throw new TypeError("findHost is required");
    this.options = options;
    this.log = options.log ?? (() => {});
  }

  #public(host, context) {
    if (typeof this.options.getPublicContext === "function") {
      return this.options.getPublicContext(host, context) ?? {};
    }
    return { mode: context.mode ?? host?.profile?.mode ?? null, generation: context.generation ?? null };
  }

  /** @returns {Promise<any>} */
  async #resolve(context, options = {}) {
    const { checkBinding = true, requireGeneration = true } = options ?? {};
    const caller = context?.caller;
    if (!ALLOWED_CALLERS.has(caller)) return fail("UNTRUSTED_CALLER", "Unknown caller");
    const sessionId = context?.sessionId;
    if (typeof sessionId !== "string" || !sessionId.trim() || sessionId.length > 200) {
      return fail("INVALID_SESSION_ID", "Invalid sessionId");
    }
    if (caller === "pet" && checkBinding) {
      const bound = this.options.getPetBoundSessionId?.() ?? null;
      if (!bound || bound !== sessionId) return fail("SESSION_NOT_BOUND", "Session is not bound to the pet");
    }
    let host;
    try {
      host = await this.options.findHost(sessionId);
    } catch (error) {
      return fail(error?.code ?? "SESSION_LOAD_FAILED", error?.message ?? String(error));
    }
    if (!host) return fail("SESSION_NOT_FOUND", "Session not found");
    if (host.retired) return fail("SESSION_RETIRED", "Session has been retired");
    if (host.deleting) return fail("SESSION_DELETING", "Session is being deleted or has been deleted");
    if (host.closing || host.registry?.closing) return fail("APP_STOPPING", "Application is stopping");
    const current = typeof host.describeCurrent === "function" ? host.describeCurrent() : null;
    if (current?.id && current.id !== sessionId) return fail("SESSION_NOT_FOUND", "Session not found");

    const profileMode = host.profile?.mode ?? null;
    if (context?.mode != null) {
      if (context.mode !== "prep" && context.mode !== "combat") {
        return fail("INVALID_MODE_CONTEXT", "Invalid mode context", {
          mode: profileMode,
          generation: null,
        });
      }
      if (profileMode && context.mode !== profileMode) {
        return fail("STALE_MODE_CONTEXT", "Mode context is stale", {
          mode: profileMode,
          generation: null,
        });
      }
    }
    if (context?.generation != null && !finiteInteger(context.generation)) {
      return fail("INVALID_MODE_CONTEXT", "Invalid generation", { mode: profileMode, generation: null });
    }
    if (caller === "pet" && requireGeneration && !finiteInteger(context?.generation)) {
      return fail("INVALID_MODE_CONTEXT", "Generation is required", { mode: profileMode, generation: null });
    }
    let expected = null;
    if (typeof this.options.getExpectedGeneration === "function") {
      try { expected = await this.options.getExpectedGeneration(host, { ...context, caller }); }
      catch (error) { return fail("MODE_CONTEXT_UNAVAILABLE", error?.message ?? String(error)); }
    }
    if (expected == null && finiteInteger(host.generation)) expected = host.generation;
    if (expected != null) {
      if (context?.generation == null) {
        if (caller === "pet" && requireGeneration) {
          return fail("STALE_MODE_CONTEXT", "Mode context is stale", { mode: profileMode, generation: expected });
        }
      } else if (context.generation !== expected) {
        return fail("STALE_MODE_CONTEXT", "Mode context is stale", { mode: profileMode, generation: expected });
      }
    }
    const resolved = {
      sessionId,
      caller,
      mode: profileMode ?? context?.mode ?? null,
      generation: context?.generation ?? expected ?? null,
      taskId: context?.taskId ?? null,
      commandId: context?.commandId ?? null,
    };
    return { ok: true, host, context: resolved };
  }

  #errorText(key, fallback) {
    try {
      const value = this.options.errorText?.(key);
      return value || fallback;
    } catch {
      return fallback;
    }
  }

  async #validateProject(host) {
    if (typeof this.options.validateProject === "function") {
      try {
        const result = this.options.validateProject(host);
        if (result && result.ok === false) return result;
        return { ok: true };
      } catch (error) {
        return { ok: false, code: "PROJECT_UNAVAILABLE", error: error?.message ?? String(error) };
      }
    }
    const cwd = typeof host.cwd === "function" ? host.cwd() : host.cwd;
    if (typeof cwd !== "string" || !cwd) return { ok: true };
    try {
      if (!statSync(cwd).isDirectory()) throw new Error("Missing directory");
      return { ok: true };
    } catch {
      return {
        ok: false,
        code: "PROJECT_UNAVAILABLE",
        error: this.#errorText("navigation.missingProject", "Project directory is unavailable"),
      };
    }
  }

  async submit(context, payload) {
    try {
      const resolved = await this.#resolve(context ?? {}, { checkBinding: true });
      if (!resolved.ok) return resolved;
      const { host, context: ctx } = resolved;
      const message = typeof payload === "string" ? payload : String(payload?.text ?? "");
      const images = sanitizeImages(typeof payload === "string" ? null : payload?.images);
      if (!message && images.length === 0) return { ok: false, code: "INVALID_MESSAGE", error: "empty message" };
      const command = sanitizeCommandId(payload?.commandId ?? context?.commandId);
      if (!command.ok) return command;
      const replacesInputId = typeof payload === "object" ? payload?.replacesInputId : undefined;
      if (replacesInputId != null && (typeof replacesInputId !== "string" || !replacesInputId)) {
        return fail("INVALID_REQUEST", "Invalid replacesInputId");
      }
      const project = await this.#validateProject(host);
      if (!project.ok) return project;
      const missingKey = host.missingApiKeyForCurrentModel?.();
      if (missingKey) {
        return {
          ok: false,
          code: "MODEL_PROVIDER_KEY_REQUIRED",
          error: this.#errorText("err.chat.modelNotConfigured", "Model provider is not configured"),
          ...missingKey,
        };
      }
      if (message === "/compact" || message.startsWith("/compact ")) {
        if (host.busy) {
          return {
            ok: false,
            error: this.#errorText("err.chat.busyCompact", "Compaction is already running"),
            compacted: true,
          };
        }
        const instructions = message.slice("/compact".length).trim();
        try {
          const result = await host.compact(instructions);
          return { ...result, compacted: true, ...this.#public(host, ctx) };
        } catch (error) {
          return { ok: false, error: error?.message ?? String(error), compacted: true };
        }
      }
      const mode = ctx.mode ?? host.profile?.mode ?? "prep";
      const prepare = (text, prepareImages) => {
        if (typeof this.options.prepareInput === "function") {
          return this.options.prepareInput({
            host,
            context: ctx,
            text,
            images: prepareImages,
            commandId: command.value,
            mode,
          });
        }
        if (!prepareImages?.length || mode !== "prep") return text;
        try {
          const files = saveInboxImages(host, prepareImages, command.value);
          return files.length ? `${text}\n\n[附带图片已存为本地文件:${files.join("; ")}]` : text;
        } catch (error) {
          this.log("[commands] save inbox images failed:", error?.message ?? error);
          return text;
        }
      };
      const result = host.submitInput(message, images, command.value, prepare, replacesInputId);
      if (result?.ok && !result.duplicate && typeof this.options.onSubmitted === "function") {
        try {
          this.options.onSubmitted({
            host,
            context: ctx,
            result,
            inputText: message,
            imageCount: images.length,
            submitMethod: typeof payload === "object" ? payload?.submitMethod : undefined,
          });
        } catch (error) { this.log("[commands] onSubmitted failed:", error?.message ?? error); }
      }
      return { ...result, ...this.#public(host, ctx) };
    } catch (error) {
      const message = String(error?.message ?? error);
      if (/No API key found/i.test(message)) {
        return {
          ok: false,
          code: "MODEL_PROVIDER_KEY_REQUIRED",
          error: this.#errorText("err.chat.modelNotConfigured", "Model provider is not configured"),
        };
      }
      return { ok: false, error: message, ...(error?.code ? { code: error.code } : {}) };
    }
  }

  async abort(context) {
    try {
      const resolved = await this.#resolve(context ?? {});
      if (!resolved.ok) return resolved;
      const { host, context: ctx } = resolved;
      const result = await host.abort(context?.taskId ?? ctx.taskId ?? null);
      return { ...(result ?? {}), ...this.#public(host, ctx) };
    } catch (error) {
      return { ok: false, error: error?.message ?? String(error), ...(error?.code ? { code: error.code } : {}) };
    }
  }

  async respond(context, payload) {
    const caller = context?.caller;
    if (!ALLOWED_CALLERS.has(caller)) return fail("UNTRUSTED_CALLER", "Unknown caller");
    if (payload?.approvalId != null || payload?.kind === "approval" || payload?.channel === "approval"
      || context?.channel === "approval" || context?.approvalId != null) {
      return caller === "pet"
        ? fail("APPROVAL_NOT_ALLOWED", "Tool approvals require the full chat")
        : fail("APPROVAL_CHANNEL_UNSUPPORTED", "Use the approval channel for tool approvals");
    }
    try {
      const resolved = await this.#resolve(context ?? {});
      if (!resolved.ok) return resolved;
      const { host, context: ctx } = resolved;
      const command = sanitizeCommandId(payload?.commandId ?? context?.commandId);
      if (!command.ok) return command;
      const attentionId = payload?.attentionId;
      const response = payload?.response;
      const taskId = payload?.taskId ?? context?.taskId ?? null;
      if (typeof attentionId !== "string" || !attentionId || typeof response !== "string" || !response.trim() || response.length > 20000) {
        return fail("INVALID_RESPONSE", "Invalid response");
      }
      const coordinator = typeof host.taskCoordinator === "function" ? host.taskCoordinator() : null;
      if (!coordinator || typeof coordinator.respond !== "function") {
        return fail("TASK_COORDINATOR_UNAVAILABLE", "Task coordinator is unavailable");
      }
      const result = coordinator.respond({
        commandId: command.value,
        taskId,
        attentionId,
        response,
      });
      return { ...result, ...this.#public(host, ctx) };
    } catch (error) {
      return { ok: false, error: error?.message ?? String(error), ...(error?.code ? { code: error.code } : {}) };
    }
  }

  async queuedInput(context, payload) {
    try {
      const resolved = await this.#resolve(context ?? {});
      if (!resolved.ok) return resolved;
      const { host, context: ctx } = resolved;
      const inputId = payload?.inputId;
      const action = payload?.action;
      if (typeof inputId !== "string" || !inputId || !["cancel", "steer"].includes(action)) {
        return fail("INVALID_REQUEST", "Invalid queued input request");
      }
      const allowed = typeof this.options.isQueuedInputAllowed === "function"
        ? Boolean(this.options.isQueuedInputAllowed(host, ctx))
        : (host.profile?.mode ?? ctx.mode) === "prep";
      if (!allowed) return fail("WRONG_MODE", "Queued input is only available in prep mode");
      const coordinator = typeof host.taskCoordinator === "function" ? host.taskCoordinator() : null;
      if (!coordinator) return fail("TASK_COORDINATOR_UNAVAILABLE", "Task coordinator is unavailable");
      const result = action === "cancel"
        ? coordinator.cancelQueuedInput(inputId)
        : coordinator.steerQueuedInput(inputId);
      if (result?.ok && action === "steer" && typeof this.options.onSteered === "function") {
        try { this.options.onSteered({ host, context: ctx, result }); }
        catch (error) { this.log("[commands] onSteered failed:", error?.message ?? error); }
      }
      return { ...result, ...this.#public(host, ctx) };
    } catch (error) {
      return { ok: false, error: error?.message ?? String(error), ...(error?.code ? { code: error.code } : {}) };
    }
  }

  async snapshot(params = {}) {
    try {
      const caller = params?.caller ?? "main";
      const resolved = await this.#resolve({
        caller,
        sessionId: params?.sessionId,
        mode: params?.mode,
        generation: params?.generation,
        taskId: params?.taskId,
      }, { checkBinding: caller === "pet" });
      if (!resolved.ok) return resolved;
      const { host, context: ctx } = resolved;
      let query = params?.historyQuery;
      if (caller === "pet") {
        const safe = query && typeof query === "object" && !Array.isArray(query) ? { ...query } : {};
        const requested = Number.isInteger(safe.limit) ? safe.limit : PET_HISTORY_LIMIT;
        safe.limit = Math.max(1, Math.min(requested, PET_HISTORY_LIMIT));
        query = safe;
      }
      const payload = host.currentPayload(query);
      if (typeof this.options.onSnapshot === "function") {
        try { this.options.onSnapshot(payload, host, ctx, caller); }
        catch (error) { this.log("[commands] onSnapshot failed:", error?.message ?? error); }
      }
      if (caller === "pet") {
        return {
          ok: true,
          ...toPetSnapshot(payload, {
            sessionId: ctx.sessionId,
            mode: ctx.mode,
            generation: ctx.generation,
            limit: PET_HISTORY_LIMIT,
          }),
        };
      }
      return { ...payload, ok: true, ...this.#public(host, ctx) };
    } catch (error) {
      return { ok: false, error: error?.message ?? String(error), ...(error?.code ? { code: error.code } : {}) };
    }
  }

  async openNotificationTarget(notice, { caller = "main" } = {}) {
    if (!ALLOWED_CALLERS.has(caller)) return fail("UNTRUSTED_CALLER", "Unknown caller");
    if (!notice || typeof notice !== "object" || typeof notice.sessionId !== "string" || !notice.sessionId) {
      return fail("INVALID_NOTICE", "Invalid notification target");
    }
    if (typeof this.options.openNotificationTarget !== "function") {
      return fail("NOTIFICATION_ROUTER_UNAVAILABLE", "Notification routing is unavailable");
    }
    const resolved = await this.#resolve({
      caller,
      sessionId: notice.sessionId,
    }, { checkBinding: false, requireGeneration: false });
    if (!resolved.ok) return resolved;
    try {
      const result = await this.options.openNotificationTarget(notice, {
        caller,
        host: resolved.host,
        context: resolved.context,
      });
      return result ?? { ok: true };
    } catch (error) {
      return { ok: false, error: error?.message ?? String(error), ...(error?.code ? { code: error.code } : {}) };
    }
  }
}

export { PET_VIEW_TYPES };
