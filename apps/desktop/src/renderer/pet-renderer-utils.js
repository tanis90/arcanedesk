// 桌宠渲染层纯逻辑:状态派生、快照归一化、手势仲裁、失焦抑制、通知聚合与桥接适配。
// 不触碰 DOM / Electron,供 pet.js 与 node --test 共用(与 renderer 其余 classic script 同款挂全局)。
"use strict";

(function (root) {
  const PET_ICON_WIDTH = 84;
  const PET_ICON_HEIGHT = 72;
  const GESTURE = Object.freeze({
    DRAG_THRESHOLD_PX: 4,
    CLICK_DELAY_MS: 260,
    DRAG_SUPPRESS_MS: 500,
    BLUR_DELAY_MS: 200,
    DRAG_FRAME_MS: 16,
    RECENT_MESSAGE_LIMIT: 20,
    ONBOARDING_VERSION: 1,
  });
  const STATES = Object.freeze(["idle", "running", "thinking", "queued", "waiting", "completed", "failed", "dragging"]);
  const WAITING_STATES = Object.freeze(["waiting_user"]);
  const MAX_ATTACHMENTS = 6;
  const IMAGE_EXTENSIONS = Object.freeze({
    "image/png": "png",
    "image/jpeg": "jpg",
    "image/webp": "webp",
    "image/gif": "gif",
  });

  const PET_MESSAGES = Object.freeze({
    "zh-CN": Object.freeze({
      "app.title": "Arcane 小桌",
      "icon.aria": "小桌：{state}。单击轻聊，双击返回完整对话，可拖动",
      "icon.title": "单击轻聊 · 双击恢复完整对话 · 拖动摆放",
      "state.idle": "空闲",
      "state.running": "运行中",
      "state.thinking": "思考中",
      "state.queued": "等待槽位",
      "state.waiting": "等待回答",
      "state.completed": "完成",
      "state.failed": "失败",
      "state.dragging": "拖拽中",
      "session.fallback": "当前会话",
      "session.switchAria": "在有活动 Foundry 的会话间切换",
      "session.selectTitle": "切换会话",
      "btn.pin": "钉住",
      "btn.pinTitle": "钉住气泡",
      "btn.dnd": "勿扰",
      "btn.dndTitle": "勿扰",
      "btn.expand": "展开完整对话",
      "btn.expandTitle": "展开完整对话",
      "btn.close": "收起气泡",
      "btn.menu": "更多操作",
      "btn.send": "发送",
      "btn.sendTitle": "发送",
      "btn.stop": "停止任务",
      "btn.stopTitle": "停止任务",
      "btn.addImage": "添加图片",
      "input.placeholder": "轻聊一句…",
      "input.aria": "轻聊输入",
      "attach.remove": "移除附件 {name}",
      "attach.chip": "📎 {name} ✕",
      "toasts.aria": "跨会话任务提示",
      "toast.view": "查看",
      "toast.dismiss": "关闭提示",
      "toast.sessionDeleted": "会话已删除",
      "toast.completed": "已完成",
      "toast.failed": "失败",
      "toast.waiting": "等待回答",
      "notif.badge": "+{count}",
      "notif.dot": "{count} 条跨会话提示",
      "onboarding.text": "拖动摆放，单击轻聊，双击返回完整对话",
      "onboarding.ack": "知道了",
      "onboarding.version": "首次引导 · 版本 {version}",
      "onboarding.aria": "首次使用引导",
      "menu.aria": "小桌菜单",
      "menu.restore": "恢复完整对话",
      "menu.chat": "打开轻聊",
      "menu.dnd": "勿扰",
      "menu.on": "开",
      "menu.off": "关",
      "menu.exit": "退出小桌",
      "attention.questionFallback": "需要你的回答才能继续",
      "attention.placeholder": "写下你的回答…",
      "attention.aria": "回答",
      "attention.submit": "提交",
      "attention.complexHint": "这个选择需要在完整对话里处理。",
      "attention.complexButton": "回完整对话处理",
      "attention.waiting": "任务正在等待你的回答",
      "tool.locateTitle": "在完整对话中定位这条工具卡",
      "tool.open": "↗",
      "tool.groupSummary": "{count} 步工具调用",
      "tool.groupRunning": "{count} 步 · {name}",
      "tool.expandAria": "展开或收起工具详情：{name}",
      "queued.title": "等待执行槽位",
      "queued.steer": "立即发送",
      "failed.title": "任务失败",
      "failed.retry": "重试",
      "failed.retryTitle": "用上一条消息重试",
      "dnd.aggregatedTitle": "勿扰期间聚合的提示",
      "empty.messages": "还没有消息，直接说一句吧。",
      "foundry.degraded": "{status}",
      "connection.ok": "正常",
      "connection.lost": "连接已断开",
      "connection.recovering": "正在恢复",
      "error.bridgeMissing": "小桌桥接接口不可用：{method}",
      "error.generic": "操作失败：{message}",
      "error.noPrompt": "请输入消息或添加图片",
      "error.noAnswer": "请输入回答",
      "error.switchUnavailable": "当前版本不支持在此切换会话：{method}",
      "error.dndUnavailable": "无法更新勿扰状态：{method}",
      "error.retryUnavailable": "没有可重试的消息",
      "error.imageRead": "读取图片失败：{name}",
      "error.notificationUnavailable": "无法打开该通知目标：{method}",
      "error.menuUnavailable": "无法打开小桌菜单：{method}",
      "error.onboardingUnavailable": "无法保存引导状态：{method}",
      "error.imageLimit": "最多添加 6 张图片",
      "error.imagePickFailed": "选择图片失败：{message}",
      "error.imageFormat": "仅支持图片文件",
      "tray.hint": "主窗口已收进托盘，小桌继续陪伴；右键小桌或托盘可退出",
      "md.copy": "复制",
      "md.copied": "已复制",
      "md.mermaidSource": "查看源码",
      "md.mermaidFailed": "流程图渲染失败",
    }),
    "en-US": Object.freeze({
      "app.title": "Arcane Mini Desk",
      "icon.aria": "Mini Desk: {state}. Click for quick chat, double-click to restore full chat, drag to move",
      "icon.title": "Click for quick chat · Double-click to restore full chat · Drag to move",
      "state.idle": "Idle",
      "state.running": "Running",
      "state.thinking": "Thinking",
      "state.queued": "Queued",
      "state.waiting": "Waiting for answer",
      "state.completed": "Completed",
      "state.failed": "Failed",
      "state.dragging": "Dragging",
      "session.fallback": "Current session",
      "session.switchAria": "Switch between sessions with Foundry open",
      "session.selectTitle": "Switch session",
      "btn.pin": "Pin",
      "btn.pinTitle": "Pin bubble",
      "btn.dnd": "Do not disturb",
      "btn.dndTitle": "Do not disturb",
      "btn.expand": "Open full chat",
      "btn.expandTitle": "Open full chat",
      "btn.close": "Close bubble",
      "btn.menu": "More actions",
      "btn.send": "Send",
      "btn.sendTitle": "Send",
      "btn.stop": "Stop task",
      "btn.stopTitle": "Stop task",
      "btn.addImage": "Add image",
      "input.placeholder": "Quick message…",
      "input.aria": "Quick chat input",
      "attach.remove": "Remove attachment {name}",
      "attach.chip": "📎 {name} ✕",
      "toasts.aria": "Cross-session task alerts",
      "toast.view": "View",
      "toast.dismiss": "Dismiss alert",
      "toast.sessionDeleted": "Session deleted",
      "toast.completed": "Completed",
      "toast.failed": "Failed",
      "toast.waiting": "Waiting for answer",
      "notif.badge": "+{count}",
      "notif.dot": "{count} cross-session alerts",
      "onboarding.text": "Drag to move, click for quick chat, double-click to return to full chat",
      "onboarding.ack": "Got it",
      "onboarding.version": "First-run guide · version {version}",
      "onboarding.aria": "First-run guide",
      "menu.aria": "Mini Desk menu",
      "menu.restore": "Restore full chat",
      "menu.chat": "Open quick chat",
      "menu.dnd": "Do not disturb",
      "menu.on": "On",
      "menu.off": "Off",
      "menu.exit": "Exit Mini Desk",
      "attention.questionFallback": "Your answer is needed to continue",
      "attention.placeholder": "Type your answer…",
      "attention.aria": "Answer",
      "attention.submit": "Submit",
      "attention.complexHint": "This choice needs to be handled in full chat.",
      "attention.complexButton": "Handle in full chat",
      "attention.waiting": "The task is waiting for your answer",
      "tool.locateTitle": "Locate this tool card in full chat",
      "tool.open": "↗",
      "tool.groupSummary": "{count} tool calls",
      "tool.groupRunning": "{count} steps · {name}",
      "tool.expandAria": "Toggle tool details: {name}",
      "queued.title": "Waiting for an execution slot",
      "queued.steer": "Send now",
      "failed.title": "Task failed",
      "failed.retry": "Retry",
      "failed.retryTitle": "Retry with the previous message",
      "dnd.aggregatedTitle": "Alerts aggregated while in do not disturb",
      "empty.messages": "No messages yet. Say something.",
      "foundry.degraded": "{status}",
      "connection.ok": "OK",
      "connection.lost": "Disconnected",
      "connection.recovering": "Recovering",
      "error.bridgeMissing": "Mini Desk bridge API unavailable: {method}",
      "error.generic": "Action failed: {message}",
      "error.noPrompt": "Type a message or add an image",
      "error.noAnswer": "Please enter an answer",
      "error.switchUnavailable": "Session switching is not available here: {method}",
      "error.dndUnavailable": "Cannot update do not disturb: {method}",
      "error.retryUnavailable": "No message to retry",
      "error.imageRead": "Could not read image: {name}",
      "error.notificationUnavailable": "Cannot open notification target: {method}",
      "error.menuUnavailable": "Cannot open Mini Desk menu: {method}",
      "error.onboardingUnavailable": "Cannot save onboarding state: {method}",
      "error.imageLimit": "You can attach up to 6 images",
      "error.imagePickFailed": "Could not pick images: {message}",
      "error.imageFormat": "Only image files are supported",
      "tray.hint": "The main window is in the tray; Mini Desk keeps running. Right-click Mini Desk or the tray to exit.",
      "md.copy": "Copy",
      "md.copied": "Copied",
      "md.mermaidSource": "View source",
      "md.mermaidFailed": "Diagram render failed",
    }),
  });

  function parseQuery(search) {
    const out = Object.create(null);
    const text = String(search || "").replace(/^\?/, "");
    if (!text) return out;
    for (const pair of text.split("&")) {
      if (!pair) continue;
      const index = pair.indexOf("=");
      const key = index >= 0 ? pair.slice(0, index) : pair;
      const value = index >= 0 ? pair.slice(index + 1) : "";
      try {
        out[decodeURIComponent(key.replace(/\+/g, " "))] = decodeURIComponent(value.replace(/\+/g, " "));
      } catch {
        out[key] = value;
      }
    }
    return out;
  }

  function resolveLocale(options) {
    const opts = options && typeof options === "object" ? options : {};
    const query = typeof opts.search === "string" ? parseQuery(opts.search) : {};
    const candidates = [query.lang, opts.snapshotLocale, opts.storedLocale];
    for (const value of candidates) {
      if (value === "zh-CN" || value === "en-US") return value;
    }
    return /^zh/i.test(String(opts.navigatorLocale || "")) ? "zh-CN" : "en-US";
  }

  function resolvePetRole(search) {
    const query = typeof search === "string" ? parseQuery(search) : {};
    if (query.role === "popover" || query.role === "bubble") return "popover";
    if (query.surface === "bubble" || query.surface === "popover") return "popover";
    return "icon";
  }

  function translate(locale, key, params) {
    const table = PET_MESSAGES[locale] || PET_MESSAGES["zh-CN"];
    let value = table[key] ?? PET_MESSAGES["zh-CN"][key] ?? key;
    if (params) {
      value = value.replace(/\{(\w+)\}/g, (match, name) =>
        Object.prototype.hasOwnProperty.call(params, name) ? String(params[name]) : match);
    }
    return value;
  }

  function normalizeStatus(value) {
    const source = value && typeof value === "object" ? value.state ?? value.status : value;
    const state = String(source ?? "").trim().toLowerCase();
    if (/^(running|streaming|in_progress|working|active|executing)$/.test(state)) return "running";
    if (/^(thinking|reasoning|planning)$/.test(state)) return "thinking";
    if (/^(queued|queue|waiting_slot|waiting_for_slot|pending_slot|slot)$/.test(state)) return "queued";
    if (/^(waiting_user|waiting|needs_input|awaiting_user|awaiting_input|asking|attention|waiting_answer)$/.test(state)) return "waiting";
    if (/^(completed|complete|done|succeeded|success|finished)$/.test(state)) return "completed";
    if (/^(failed|failure|error|errored)$/.test(state)) return "failed";
    return "idle";
  }

  function normalizeNotificationKind(value) {
    const normalized = normalizeStatus(value);
    if (normalized === "completed" || normalized === "failed") return normalized;
    if (normalized === "waiting" || WAITING_STATES.includes(String(value ?? "").toLowerCase())) return "waiting";
    return normalizeStatus(value) === "idle" ? "completed" : normalized;
  }

  function extractText(value) {
    if (typeof value === "string") return value;
    if (typeof value === "number" || typeof value === "boolean") return String(value);
    if (Array.isArray(value)) {
      return value.map((part) => {
        if (typeof part === "string") return part;
        if (part && typeof part === "object") return extractText(part.text ?? part.content ?? part.value ?? "");
        return "";
      }).filter(Boolean).join("\n");
    }
    if (value && typeof value === "object") {
      return extractText(value.text ?? value.content ?? value.message ?? value.value ?? "");
    }
    return "";
  }

  const TOOL_PRIMARY_ARG_KEYS = Object.freeze([
    "path", "file_path", "filePath", "command", "cmd", "script",
    "pattern", "query", "url", "uri", "scene", "actor", "target",
    "name", "title", "description", "prompt", "id",
  ]);

  function summarizeToolArg(value, maxLength) {
    const limit = Number.isFinite(maxLength) ? Math.max(8, Number(maxLength)) : 72;
    const clip = (raw) => {
      const clean = String(raw ?? "").split(/\r?\n/)[0].replace(/\s+/g, " ").trim();
      if (!clean || clean === "{}" || clean === '""') return "";
      return clean.length > limit ? `${clean.slice(0, Math.max(1, limit - 1))}…` : clean;
    };
    if (value == null) return "";
    let input = value;
    if (typeof input === "string") {
      const trimmed = input.trim();
      if (!trimmed || trimmed === "{}" || trimmed === '""') return "";
      if (trimmed.startsWith("{") && trimmed.endsWith("}")) {
        try { input = JSON.parse(trimmed); }
        catch { return clip(trimmed); }
      } else {
        return clip(trimmed);
      }
    }
    if (typeof input !== "object" || Array.isArray(input)) return summarizeArgs(input, limit);
    const entries = Object.entries(input).filter(([, v]) => v != null && v !== "");
    if (entries.length === 0) return "";
    for (const key of TOOL_PRIMARY_ARG_KEYS) {
      const candidate = input[key];
      if (typeof candidate === "string" && candidate.trim()) return clip(candidate);
      if (typeof candidate === "number" && Number.isFinite(candidate)) return String(candidate);
    }
    const firstString = entries.find(([, v]) => typeof v === "string" && v.trim().length > 0);
    if (firstString) return clip(firstString[1]);
    const firstPrimitive = entries.find(([, v]) => typeof v === "number" || typeof v === "boolean");
    if (firstPrimitive) return clip(`${firstPrimitive[0]}=${firstPrimitive[1]}`);
    return summarizeArgs(input, limit);
  }

  function summarizeArgs(value, maxLength) {
    const limit = Number.isFinite(maxLength) ? Math.max(8, Number(maxLength)) : 72;
    let text = "";
    if (typeof value === "string") text = value;
    else if (value == null) text = "";
    else {
      try {
        text = JSON.stringify(value);
      } catch {
        text = String(value);
      }
    }
    text = text.replace(/\s+/g, " ").trim();
    if (!text || text === "{}" || text === '""') return "";
    return text.length > limit ? `${text.slice(0, Math.max(1, limit - 1))}…` : text;
  }

  function summarizeDetail(value, maxLength) {
    const limit = Number.isFinite(maxLength) ? Math.max(8, Number(maxLength)) : 240;
    let text = "";
    if (typeof value === "string") text = value;
    else if (value == null) text = "";
    else {
      try {
        const serialized = JSON.stringify(value, null, 2);
        text = typeof serialized === "string" ? serialized : String(value);
      } catch {
        text = String(value);
      }
    }
    text = text.replace(/\r\n?/g, "\n").trim();
    if (!text || text === "{}" || text === '""') return "";
    return text.length > limit ? `${text.slice(0, Math.max(1, limit - 1))}…` : text;
  }

  function normalizeToolState(value) {
    const state = String(value ?? "").trim().toLowerCase();
    if (/^(running|streaming|pending|in_progress|working|active)$/.test(state)) return "running";
    if (/^(error|err|failed|failure)$/.test(state)) return "err";
    return "ok";
  }

  function normalizeMessage(raw, index) {
    const source = raw && typeof raw === "object" ? raw : {};
    const roleRaw = String(source.role ?? source.kind ?? "").toLowerCase();
    const toolObject = source.tool && typeof source.tool === "object" ? source.tool : null;
    const toolName = source.toolName ?? source.name ?? toolObject?.name
      ?? (typeof source.tool === "string" ? source.tool : null);
    let role = "assistant";
    if (roleRaw === "user" || roleRaw === "human") role = "user";
    else if (roleRaw === "system" || roleRaw === "notice") role = "system";
    else if (roleRaw === "attention" || roleRaw === "question") role = "attention";
    else if (roleRaw === "tool" || toolName) role = "tool";
    const text = extractText(source.text ?? source.content ?? source.message ?? "");
    const id = String(source.id ?? source.messageId ?? source.toolCallId ?? source.key ?? `m-${index ?? 0}`);
    if (role === "tool") {
      const status = source.error || source.ok === false || toolObject?.error
        ? "err"
        : normalizeToolState(toolObject?.state ?? toolObject?.status ?? source.state ?? source.status);
      const argsValue = source.arg ?? source.args ?? source.input ?? source.arguments
        ?? toolObject?.arg ?? toolObject?.args ?? toolObject?.input ?? "";
      const output = source.out ?? source.output ?? source.result ?? source.summary ?? source.error
        ?? toolObject?.out ?? toolObject?.output ?? toolObject?.result ?? "";
      return {
        id,
        role,
        text,
        tool: {
          name: String(toolName ?? "tool"),
          arg: summarizeToolArg(argsValue),
          argDetail: summarizeDetail(argsValue, 240),
          output: summarizeArgs(output, 120),
          outputDetail: summarizeDetail(output, 400),
          status,
          duration: source.dur ?? source.duration ?? "",
          hidden: Boolean(source.hidden ?? toolObject?.hidden),
          callId: String(source.toolCallId ?? source.callId ?? toolObject?.callId ?? source.id ?? id),
        },
      };
    }
    if (role === "attention") {
      return {
        id,
        role,
        text,
        attention: normalizeAttention({ ...source, question: source.question ?? source.text ?? source.content ?? "" }),
      };
    }
    const images = Array.isArray(source.images)
      ? source.images.map((img, i) => ({
        name: String(img?.name ?? `image-${i + 1}`),
        mimeType: String(img?.mimeType ?? img?.type ?? "image/png"),
      }))
      : [];
    return { id, role, text, images };
  }

  function normalizeAttention(raw) {
    const source = raw && typeof raw === "object" ? raw : { question: extractText(raw) };
    const kindRaw = String(source.kind ?? source.type ?? source.attentionKind ?? "question").toLowerCase();
    const isQuestion = /question|user_input|input|answer/.test(kindRaw);
    const complexFlag = source.complex === true || source.requiresFullChat === true
      || (!isQuestion && /approval|permission|display|media|source|system|tool/.test(kindRaw));
    let kind = "question";
    if (complexFlag) {
      if (kindRaw.includes("approval")) kind = "approval";
      else if (kindRaw.includes("permission")) kind = "permission";
      else if (/display|media|source/.test(kindRaw)) kind = "display";
      else kind = kindRaw || "complex";
    }
    const rawOptions = Array.isArray(source.options) ? source.options : Array.isArray(source.choices) ? source.choices : [];
    const options = rawOptions.map((option, index) => {
      if (option && typeof option === "object") {
        const label = extractText(option.label ?? option.text ?? option.title ?? option.value ?? option.id ?? `Option ${index + 1}`);
        return { label, value: String(option.value ?? option.id ?? label) };
      }
      const label = extractText(option);
      return { label, value: label };
    });
    const pending = source.pending === false ? false
      : source.resolved === true || source.answered === true || source.dismissed === true ? false
        : !["resolved", "answered", "dismissed", "cancelled"].includes(String(source.state ?? source.status ?? "").toLowerCase());
    return {
      id: String(source.id ?? source.attentionId ?? source.requestId ?? ""),
      kind,
      complex: complexFlag,
      question: extractText(source.question ?? source.prompt ?? source.text ?? source.message ?? ""),
      options,
      pending,
      taskId: String(source.taskId ?? ""),
      commandId: String(source.commandId ?? ""),
    };
  }

  function normalizeHistoryRows(rows) {
    const list = Array.isArray(rows) ? rows : [];
    const out = [];
    list.forEach((row, index) => {
      const source = row && typeof row === "object" ? row : {};
      const imageCount = Number.isInteger(source.imageCount) ? source.imageCount : 0;
      const images = imageCount > 0
        ? Array.from({ length: imageCount }, (_, i) => ({ name: `image-${i + 1}`, mimeType: "image/*" }))
        : undefined;
      const calls = Array.isArray(source.toolCalls) ? source.toolCalls : [];
      const hasBody = Boolean(String(source.text ?? "").trim() || source.error || imageCount > 0 || calls.length === 0);
      if (hasBody) {
        out.push(normalizeMessage({
          id: source.key ?? source.id ?? `h-${index}`,
          role: source.role ?? "assistant",
          text: source.text ?? "",
          error: source.error,
          images,
          key: source.key,
        }, index));
      }
      calls.forEach((call, callIndex) => {
        const item = call && typeof call === "object" ? call : {};
        out.push(normalizeMessage({
          id: item.id ?? `h-${index}-tool-${callIndex}`,
          role: "tool",
          tool: {
            name: item.name ?? "tool",
            args: item.argsSummary ?? item.args ?? "",
            output: item.resultSummary ?? item.result ?? "",
            state: item.isError ? "err" : item.hasResult ? "ok" : "running",
          },
          toolCallId: item.id,
        }, out.length));
      });
    });
    return out;
  }

  function normalizeSession(raw, currentSessionId) {
    const source = raw && typeof raw === "object" ? raw : {};
    const id = String(source.id ?? source.sessionId ?? source.path ?? "");
    if (!id) return null;
    const hasFoundry = Boolean(
      source.hasFoundry ?? source.hasFoundryView ?? source.foundryAvailable
      ?? source.panelOpen ?? (source.foundry && typeof source.foundry === "object" ? source.foundry.open : undefined),
    );
    return {
      id,
      title: String(source.title ?? source.name ?? source.sessionTitle ?? id),
      hasFoundry,
      active: Boolean(source.active ?? source.current ?? source.selected ?? (stateEquals(source.sessionId, currentSessionId))),
      state: normalizeStatus(source.state ?? source.task?.state ?? source.status),
      unread: Boolean(source.unread),
    };
  }

  function stateEquals(a, b) {
    return a != null && b != null && String(a) === String(b);
  }

  function normalizeNotification(raw, index) {
    const source = raw && typeof raw === "object" ? raw : {};
    const notice = source.notice && typeof source.notice === "object" ? source.notice : {};
    const target = source.target && typeof source.target === "object" ? source.target : {};
    const sessionId = String(source.sessionId ?? source.chatId ?? notice.sessionId ?? source.session?.id ?? "");
    const kind = normalizeNotificationKind(source.kind ?? notice.kind ?? source.state ?? source.status ?? "completed");
    const id = String(source.id ?? source.noticeId ?? source.notificationId ?? source.key
      ?? `${sessionId || "session"}:${source.taskId ?? notice.taskId ?? index ?? 0}:${kind}`);
    const targetId = String(
      source.targetId ?? source.messageId
      ?? target.attentionId ?? target.replyKey ?? target.key
      ?? source.attentionId ?? notice.attentionId ?? source.key ?? notice.key ?? "",
    );
    return {
      id,
      sessionId,
      sessionTitle: String(source.sessionTitle ?? source.sessionName ?? source.chatTitle ?? source.name ?? notice.name ?? sessionId),
      kind,
      title: extractText(source.title ?? source.taskTitle ?? source.summary ?? source.text ?? ""),
      summary: extractText(source.sub ?? source.summary ?? source.detail ?? source.body ?? ""),
      targetId,
      taskId: String(source.taskId ?? notice.taskId ?? ""),
      stale: source.stale === true || source.expired === true || source.available === false,
      note: source.note === true,
    };
  }

  function normalizeSnapshot(rawInput) {
    const raw = rawInput && typeof rawInput === "object" ? rawInput : {};
    const session = raw.session && typeof raw.session === "object" ? raw.session : {};
    const task = raw.task && typeof raw.task === "object" ? raw.task : {};
    const pet = raw.pet && typeof raw.pet === "object" ? raw.pet : {};
    const sessionId = String(raw.sessionId ?? session.id ?? raw.binding?.sessionId ?? pet.sessionId ?? "");
    const sessionTitle = String(raw.sessionTitle ?? session.title ?? session.name ?? raw.sessionName ?? sessionId ?? "");
    const uncheckedState = raw.taskState ?? task.state ?? (typeof raw.task === "string" ? raw.task : undefined)
      ?? pet.taskState ?? raw.state ?? raw.status;
    const rawState = /^PET_/.test(String(uncheckedState ?? "")) ? undefined : uncheckedState;
    let state = normalizeStatus(rawState);

    const rawMessages = Array.isArray(raw.messages) ? raw.messages
      : Array.isArray(raw.recentMessages) ? raw.recentMessages
        : Array.isArray(raw.history) ? normalizeHistoryRows(raw.history)
          : [];
    const messages = Array.isArray(raw.messages) || Array.isArray(raw.recentMessages)
      ? rawMessages.map(normalizeMessage)
      : rawMessages;

    let attention = null;
    const rawAttention = raw.attention ?? raw.pendingAttention ?? task.attention ?? raw.question
      ?? (Array.isArray(raw.attentions)
        ? (raw.attentions.find((item) => item && !["resolved", "answered", "dismissed", "cancelled"].includes(String(item.state ?? "").toLowerCase()))
          ?? raw.attentions[0])
        : null)
      ?? null;
    if (rawAttention) attention = normalizeAttention(rawAttention);
    if (!attention) {
      for (let i = messages.length - 1; i >= 0; i -= 1) {
        if (messages[i].role === "attention") {
          attention = { ...messages[i].attention, id: messages[i].attention.id || messages[i].id };
          break;
        }
      }
    }
    if (attention && attention.pending === false) attention = null;

    const rawQueued = raw.queued ?? raw.queuedInputs ?? raw.queue ?? task.queued
      ?? (Array.isArray(raw.inputs) ? raw.inputs.filter((input) => input && input.state === "queued") : []);
    const queued = (Array.isArray(rawQueued) ? rawQueued : []).map((item, index) => {
      if (item && typeof item === "object") {
        const explicitId = item.id ?? item.inputId ?? item.commandId;
        return {
          id: String(explicitId ?? `q-${index}`),
          text: extractText(item.text ?? item.content ?? item.message ?? ""),
          steerable: explicitId != null && explicitId !== "",
        };
      }
      return { id: `q-${index}`, text: extractText(item), steerable: false };
    }).filter((item) => item.text);

    if (state === "idle" && attention) state = "waiting";
    if (state === "idle" && (raw.running === true || raw.busy === true)) state = "running";
    if (state === "idle" && queued.length > 0 && (raw.queued === true || raw.queuedState === true || raw.queuedCount > 0)) state = "queued";

    const running = raw.running != null ? Boolean(raw.running) : state === "running" || state === "thinking";
    const waiting = state === "waiting" || Boolean(attention);
    const requiresFullChat = Boolean(
      raw.requiresFullChat === true
      || raw.requiresFullChat?.needed === true
      || Number(raw.requiresFullChat?.approvals) > 0,
    );

    const rawSessions = raw.sessions ?? raw.foundrySessions ?? raw.switchableSessions ?? raw.availableSessions ?? [];
    const sessions = (Array.isArray(rawSessions) ? rawSessions : [])
      .map((entry) => normalizeSession(entry, sessionId))
      .filter(Boolean)
      .filter((entry, index, list) => list.findIndex((other) => other.id === entry.id) === index);

    const rawNotifications = raw.notifications ?? raw.toasts ?? raw.crossSessionNotifications ?? pet.notifications ?? [];
    const normalizedNotifications = (Array.isArray(rawNotifications) ? rawNotifications : [])
      .map(normalizeNotification)
      .filter(Boolean);
    const notificationIds = new Set();
    const notifications = normalizedNotifications.filter((notification) => {
      if (notificationIds.has(notification.id)) return false;
      notificationIds.add(notification.id);
      return true;
    });

    const onboarding = raw.onboarding && typeof raw.onboarding === "object" ? raw.onboarding : {};
    const onboardingVersion = Math.max(1, Number(raw.onboardingVersion ?? onboarding.version ?? pet.onboardingVersion ?? GESTURE.ONBOARDING_VERSION) || GESTURE.ONBOARDING_VERSION);
    const seenCandidate = raw.onboardingSeenVersion ?? onboarding.seenVersion ?? onboarding.acknowledgedVersion ?? pet.onboardingSeenVersion;
    let seenVersion = Number.isFinite(Number(seenCandidate)) ? Number(seenCandidate) : 0;
    const seenBoolean = raw.onboardingSeen ?? onboarding.seen ?? pet.onboardingSeen;
    if (seenBoolean === true || pet.onboardingRequired === false) seenVersion = Math.max(seenVersion, onboardingVersion);

    const positionRaw = raw.position ?? raw.windowPosition ?? raw.window?.position ?? raw.bounds ?? null;
    const position = positionRaw && typeof positionRaw === "object" && Number.isFinite(Number(positionRaw.x)) && Number.isFinite(Number(positionRaw.y))
      ? { x: Number(positionRaw.x), y: Number(positionRaw.y) }
      : null;

    const foundryRaw = raw.foundryStatus ?? raw.foundry?.status ?? raw.connection?.status ?? raw.connectionState ?? "ok";
    const foundryStatus = String(foundryRaw || "ok");
    const foundryError = String(raw.foundryError ?? raw.foundry?.error ?? raw.connection?.error ?? "");
    const errorRaw = raw.error ?? task.error ?? pet.error ?? "";
    const error = errorRaw && typeof errorRaw === "object" ? String(errorRaw.message ?? errorRaw.error ?? "") : String(errorRaw || "");

    const lastUserMessage = [...messages].reverse().find((m) => m.role === "user");

    return {
      sessionId,
      sessionTitle: sessionTitle || sessionId,
      mode: raw.mode ?? session.mode ?? null,
      generation: raw.generation ?? session.generation ?? null,
      state,
      rawState: typeof rawState === "string" ? rawState : (rawState?.state ?? ""),
      taskId: String(raw.taskId ?? task.id ?? ""),
      taskTitle: extractText(raw.taskTitle ?? task.title ?? ""),
      messages,
      attention,
      queued,
      queuedState: state === "queued" || queued.length > 0,
      running,
      waiting,
      pinned: Boolean(raw.pinned ?? raw.bubblePinned ?? pet.pinned),
      dnd: Boolean(raw.dnd ?? raw.doNotDisturb ?? raw.dndEnabled ?? pet.dnd),
      expanded: Boolean(
        raw.expanded ?? raw.bubbleOpen ?? raw.popoverOpen ?? pet.expanded
        ?? (pet.state === "PET_EXPANDED" || pet.mode === "PET_EXPANDED" || raw.state === "PET_EXPANDED"),
      ),
      dragging: Boolean(raw.dragging ?? pet.dragging),
      requiresFullChat,
      onboardingVersion,
      seenVersion,
      onboardingSeen: seenVersion >= onboardingVersion,
      locale: ["zh-CN", "en-US"].includes(raw.locale) ? raw.locale : ["zh-CN", "en-US"].includes(pet.locale) ? pet.locale : null,
      reducedMotion: Boolean(raw.reducedMotion ?? raw.prefersReducedMotion ?? pet.reducedMotion),
      sessions,
      notifications,
      position,
      foundryStatus,
      foundryError,
      error,
      lastUserPrompt: extractText(raw.lastUserPrompt ?? lastUserMessage?.text ?? ""),
      menuOpen: Boolean(raw.menuOpen),
      filePickerOpen: Boolean(raw.filePickerOpen),
      notificationNav: Boolean(raw.notificationNav),
      restoring: Boolean(raw.restoring),
    };
  }

  function derivePetState(snapshot, options) {
    const opts = options && typeof options === "object" ? options : {};
    if (opts.dragging || (snapshot && snapshot.dragging)) return "dragging";
    const state = snapshot && snapshot.state;
    return STATES.includes(state) && state !== "dragging" ? state : "idle";
  }

  function statusTone(state) {
    if (state === "running" || state === "thinking" || state === "queued" || state === "dragging") return "running";
    if (state === "waiting") return "waiting";
    if (state === "failed") return "err";
    return "ok";
  }

  function selectRecentMessages(messages, limit) {
    const list = Array.isArray(messages) ? messages : [];
    const max = Number.isFinite(limit) ? Math.max(1, Math.floor(limit)) : GESTURE.RECENT_MESSAGE_LIMIT;
    return list.slice(-max);
  }

  function groupRenderableMessages(messages) {
    const list = (Array.isArray(messages) ? messages : []).filter((m) => m && m.role !== "attention");
    const groups = [];
    let index = 0;
    while (index < list.length) {
      const current = list[index];
      if (current.role !== "tool") {
        groups.push({ kind: "message", key: "msg:" + current.id, message: current });
        index += 1;
        continue;
      }
      const run = [];
      while (index < list.length && list[index].role === "tool") {
        run.push(list[index]);
        index += 1;
      }
      if (run.length === 1) {
        groups.push({ kind: "tool", key: "tool:" + run[0].id, message: run[0] });
        continue;
      }
      const activeTool = [...run].reverse().find((t) => t.tool?.status === "running")
        ?? run[run.length - 1];
      groups.push({
        kind: "tool-group",
        key: "tgrp:" + run[0].id,
        tools: run,
        count: run.length,
        status: run.some((t) => t.tool?.status === "running")
          ? "running"
          : run.some((t) => t.tool?.status === "err")
            ? "err"
            : "ok",
        activeToolName: activeTool?.tool?.name || "tool",
      });
    }
    return groups;
  }

  function aggregateNotifications(notifications, options) {
    const opts = options && typeof options === "object" ? options : {};
    const currentSessionId = opts.currentSessionId == null ? "" : String(opts.currentSessionId);
    const dnd = Boolean(opts.dnd);
    const seen = new Set();
    const deduped = [];
    for (const notification of Array.isArray(notifications) ? notifications : []) {
      if (!notification || typeof notification !== "object") continue;
      const key = notification.id || `${notification.sessionId}:${notification.kind}:${notification.title}`;
      if (seen.has(key)) continue;
      seen.add(key);
      deduped.push(notification);
    }
    const cross = deduped.filter((n) => !n.note && (!n.sessionId || n.sessionId !== currentSessionId));
    const notes = deduped.filter((n) => n.note);
    if (dnd) {
      return { badgeCount: cross.length, visible: notes, aggregated: cross, total: cross.length };
    }
    return { badgeCount: 0, visible: [...cross, ...notes], aggregated: [], total: cross.length };
  }

  function shouldHoldBubbleOnBlur(input) {
    const source = input && typeof input === "object" ? input : {};
    const reasons = [];
    if (source.pinned) reasons.push("pinned");
    if (String(source.draft ?? "").trim()) reasons.push("draft");
    if (Array.isArray(source.attachments) ? source.attachments.length > 0 : Number(source.attachments) > 0) reasons.push("attachments");
    if (source.running) reasons.push("running");
    if (source.waiting) reasons.push("waiting");
    if (source.filePickerOpen) reasons.push("filePickerOpen");
    if (source.menuOpen) reasons.push("menuOpen");
    if (source.notificationNav) reasons.push("notificationNav");
    if (source.restoring) reasons.push("restoring");
    return { hold: reasons.length > 0, reasons };
  }

  function createBlurCloseArbiter(options) {
    const opts = options && typeof options === "object" ? options : {};
    const delayMs = Number.isFinite(opts.delayMs) ? Math.max(0, Number(opts.delayMs)) : GESTURE.BLUR_DELAY_MS;
    const setTimeoutFn = typeof opts.setTimeoutFn === "function" ? opts.setTimeoutFn : setTimeout;
    const clearTimeoutFn = typeof opts.clearTimeoutFn === "function" ? opts.clearTimeoutFn : clearTimeout;
    const shouldHold = typeof opts.shouldHold === "function" ? opts.shouldHold : () => false;
    const onClose = typeof opts.onClose === "function" ? opts.onClose : () => {};
    let timer = null;

    function evaluate() {
      const result = shouldHold();
      if (result && typeof result === "object") {
        return { hold: Boolean(result.hold), reasons: Array.isArray(result.reasons) ? result.reasons : [] };
      }
      return { hold: Boolean(result), reasons: [] };
    }

    function cancel() {
      if (timer != null) {
        clearTimeoutFn(timer);
        timer = null;
      }
    }

    function schedule() {
      const decision = evaluate();
      if (decision.hold) {
        cancel();
        return false;
      }
      if (timer != null) return true;
      timer = setTimeoutFn(() => {
        timer = null;
        const current = evaluate();
        if (!current.hold) onClose();
      }, delayMs);
      return true;
    }

    return {
      schedule,
      cancel,
      evaluate,
      pending: () => timer != null,
    };
  }

  function shouldShowOnboarding(seenVersion, onboardingVersion) {
    const target = Math.max(1, Number(onboardingVersion) || GESTURE.ONBOARDING_VERSION);
    const seen = Number.isFinite(Number(seenVersion)) ? Number(seenVersion) : 0;
    return seen < target;
  }

  function selectFoundrySessions(sessions) {
    const list = Array.isArray(sessions) ? sessions : [];
    const seen = new Set();
    return list.filter((session) => {
      if (!session || !session.id || seen.has(session.id)) return false;
      const hasFoundry = Boolean(
        session.hasFoundry ?? session.hasFoundryView ?? session.foundryAvailable
        ?? session.panelOpen ?? (session.foundry && typeof session.foundry === "object" ? session.foundry.open : undefined),
      );
      if (!hasFoundry) return false;
      seen.add(session.id);
      return true;
    }).sort((a, b) => Number(Boolean(b.active ?? b.current ?? b.selected)) - Number(Boolean(a.active ?? a.current ?? a.selected)));
  }

  function formatToolSummary(name, args) {
    const arg = summarizeArgs(args, 64);
    return arg ? `${name} · ${arg}` : String(name || "tool");
  }

  function buildContext(snapshot) {
    const source = snapshot && typeof snapshot === "object" ? snapshot : {};
    const context = {};
    if (source.sessionId) context.sessionId = source.sessionId;
    if (source.mode != null) context.mode = source.mode;
    if (source.generation != null) context.generation = source.generation;
    if (source.taskId) context.taskId = source.taskId;
    return context;
  }

  function buildPromptPayload(text, attachments, snapshot) {
    const trimmed = String(text ?? "").trim();
    const images = (Array.isArray(attachments) ? attachments : [])
      .map((item) => ({
        data: String(item?.data ?? ""),
        mimeType: String(item?.mimeType ?? item?.type ?? "image/png"),
      }))
      .filter((item) => item.data);
    if (!trimmed && images.length === 0) return null;
    return { text: trimmed, images, context: buildContext(snapshot) };
  }

  function dataUrlToAttachment(dataUrl, name, mimeType) {
    const text = String(dataUrl ?? "");
    const match = /^data:([^;,]*)(;base64)?,(.*)$/s.exec(text);
    const resolvedType = String(mimeType || (match && match[1]) || "image/png");
    const data = match ? (match[2] ? match[3] : match[3]) : text;
    return {
      name: String(name || "image"),
      type: resolvedType,
      mimeType: resolvedType,
      data,
      dataUrl: match ? text : `data:${resolvedType};base64,${data}`,
    };
  }

  function isImageFile(file) {
    return Boolean(file && typeof file.type === "string" && /^image\//i.test(file.type));
  }

  function imageExtension(mimeType) {
    const normalized = String(mimeType || "").toLowerCase();
    if (IMAGE_EXTENSIONS[normalized]) return IMAGE_EXTENSIONS[normalized];
    const subtype = normalized.startsWith("image/") ? normalized.slice(6) : "";
    const cleaned = subtype.replace(/[^a-z0-9.+-]/g, "").replace(/\+xml$/, "");
    return cleaned || "img";
  }

  function nativeImagesToAttachments(images, options) {
    const opts = options && typeof options === "object" ? options : {};
    const limit = Number.isFinite(opts.limit) ? Math.max(0, Math.floor(opts.limit)) : MAX_ATTACHMENTS;
    const startIndex = Number.isFinite(opts.startIndex) ? Math.max(0, Math.floor(opts.startIndex)) : 0;
    const items = [];
    let skipped = 0;
    for (const raw of Array.isArray(images) ? images : []) {
      if (items.length >= limit) {
        skipped += 1;
        continue;
      }
      const source = raw && typeof raw === "object" ? raw : {};
      const data = typeof source.data === "string" ? source.data : "";
      const mimeType = String(source.mimeType ?? source.type ?? "").trim();
      if (!data || !/^image\//i.test(mimeType)) {
        skipped += 1;
        continue;
      }
      const baseName = typeof source.name === "string" && source.name.trim()
        ? source.name.trim()
        : `image-${startIndex + items.length + 1}.${imageExtension(mimeType)}`;
      const dataUrl = /^data:/i.test(data) ? data : `data:${mimeType};base64,${data}`;
      items.push({
        name: baseName,
        type: mimeType,
        mimeType,
        data,
        dataUrl,
      });
    }
    return { items, skipped };
  }

  function shouldFallbackToFileInput(error) {
    const code = error && typeof error === "object" ? String(error.code ?? "") : "";
    return code === "PET_BRIDGE_UNAVAILABLE" || code === "IMAGE_PICKER_UNAVAILABLE";
  }

  async function pickNativeImages(options) {
    const opts = options && typeof options === "object" ? options : {};
    const maxAttachments = Number.isFinite(opts.maxAttachments) ? Math.max(0, Math.floor(opts.maxAttachments)) : MAX_ATTACHMENTS;
    const existingCount = Number.isFinite(opts.existingCount) ? Math.max(0, Math.floor(opts.existingCount)) : 0;
    const remaining = Math.max(0, maxAttachments - existingCount);
    if (remaining === 0) return { status: "limit", attachments: [], skipped: 0 };
    if (typeof opts.pickImages !== "function") {
      return { status: "fallback", attachments: [], skipped: 0, error: new PetBridgeUnavailableError("pickImages") };
    }
    let result;
    try {
      result = await opts.pickImages();
    } catch (error) {
      if (shouldFallbackToFileInput(error)) {
        return { status: "fallback", attachments: [], skipped: 0, error };
      }
      return { status: "error", attachments: [], skipped: 0, error };
    }
    if (!result || typeof result !== "object") {
      return { status: "error", attachments: [], skipped: 0, error: new Error("Invalid image picker result") };
    }
    if (result.ok === false) {
      const error = /** @type {any} */ (new Error(result.error || result.code || "Image picker failed"));
      error.code = result.code || "IMAGE_PICKER_FAILED";
      error.method = "pickImages";
      if (shouldFallbackToFileInput(error)) {
        return { status: "fallback", attachments: [], skipped: 0, error };
      }
      return { status: "error", attachments: [], skipped: 0, error };
    }
    if (result.cancelled === true) {
      return { status: "cancelled", attachments: [], skipped: 0 };
    }
    const rawImages = Array.isArray(result.images) ? result.images : [];
    const converted = nativeImagesToAttachments(rawImages, { limit: rawImages.length, startIndex: existingCount });
    const overflow = Math.max(0, converted.items.length - remaining);
    const accepted = converted.items.slice(0, remaining);
    return {
      status: "selected",
      attachments: accepted,
      skipped: converted.skipped + overflow,
      overflow,
      invalid: converted.skipped,
    };
  }

  function buildRespondRequest(snapshot, answer) {
    const source = snapshot && typeof snapshot === "object" ? snapshot : {};
    const attention = source.attention && typeof source.attention === "object" ? source.attention : {};
    const payload = {
      sessionId: source.sessionId ?? "",
      taskId: source.taskId || attention.taskId || "",
      attentionId: attention.id ?? "",
      commandId: attention.commandId || source.commandId || "",
      response: String(answer ?? ""),
    };
    if (source.mode != null) payload.mode = source.mode;
    if (source.generation != null) payload.generation = source.generation;
    return payload;
  }

  function applyPetEvent(currentRaw, event) {
    if (!event || typeof event !== "object") return { refresh: true };
    const base = currentRaw && typeof currentRaw === "object" ? currentRaw : {};
    const type = String(event.type ?? event.kind ?? "");

    if (event.snapshot && typeof event.snapshot === "object") {
      const hasPet = Boolean(
        (base.pet && typeof base.pet === "object")
        || (event.pet && typeof event.pet === "object")
        || (event.snapshot.pet && typeof event.snapshot.pet === "object"),
      );
      const pet = { ...(base.pet && typeof base.pet === "object" ? base.pet : {}), ...(event.pet && typeof event.pet === "object" ? event.pet : {}) };
      const snapshot = {
        ...event.snapshot,
        sessionId: event.snapshot.sessionId ?? event.sessionId ?? base.sessionId,
      };
      if (hasPet) {
        snapshot.pet = {
          ...(event.snapshot.pet && typeof event.snapshot.pet === "object" ? event.snapshot.pet : {}),
          ...pet,
        };
      }
      return {
        snapshot,
        notificationNav: type === "notification-nav" || event.notificationNav === true,
        action: event.action ?? event.menuAction ?? null,
      };
    }
    if (type === "pet_snapshot" || type === "snapshot") {
      const rawSnapshot = event.snapshot && typeof event.snapshot === "object" ? event.snapshot
        : event.data && typeof event.data === "object" && type === "snapshot" ? event.data : null;
      if (rawSnapshot) {
        const hasPet = Boolean(
          (base.pet && typeof base.pet === "object")
          || (event.pet && typeof event.pet === "object")
          || (rawSnapshot.pet && typeof rawSnapshot.pet === "object"),
        );
        const pet = { ...(base.pet && typeof base.pet === "object" ? base.pet : {}), ...(event.pet && typeof event.pet === "object" ? event.pet : {}) };
        const snapshot = {
          ...rawSnapshot,
          sessionId: rawSnapshot.sessionId ?? event.sessionId ?? base.sessionId,
        };
        if (rawSnapshot.notifications == null && Array.isArray(base.notifications)) {
          snapshot.notifications = base.notifications;
        }
        if (hasPet) {
          snapshot.pet = {
            ...(rawSnapshot.pet && typeof rawSnapshot.pet === "object" ? rawSnapshot.pet : {}),
            ...pet,
          };
        }
        return {
          snapshot,
          notificationNav: event.notificationNav === true,
          action: event.action ?? event.menuAction ?? null,
        };
      }
      if (type === "pet_snapshot" && event.pet && typeof event.pet === "object") {
        return {
          snapshot: {
            ...base,
            sessionId: event.sessionId ?? base.sessionId,
            pet: { ...(base.pet && typeof base.pet === "object" ? base.pet : {}), ...event.pet },
          },
        };
      }
      return { refresh: true };
    }
    if (type === "pet_state") {
      const pet = { ...(base.pet && typeof base.pet === "object" ? base.pet : {}), ...event };
      const next = { ...base, pet };
      if (typeof event.sessionId === "string" && event.sessionId) next.sessionId = event.sessionId;
      if (event.taskState != null) {
        next.taskState = event.taskState;
        if (base.task && typeof base.task === "object") next.task = { ...base.task, state: event.taskState };
        else next.task = { state: event.taskState };
      }
      for (const key of ["pinned", "dnd", "onboardingVersion", "onboardingSeenVersion", "locale"]) {
        if (Object.prototype.hasOwnProperty.call(event, key)) next[key] = event[key];
      }
      if (typeof event.pinned === "boolean") next.pinned = event.pinned;
      if (typeof event.dnd === "boolean") next.dnd = event.dnd;
      if (typeof event.expanded === "boolean") next.expanded = event.expanded;
      if (Object.prototype.hasOwnProperty.call(event, "onboardingRequired")) {
        if (event.onboardingRequired === false) next.onboardingSeen = true;
        else delete next.onboardingSeen;
      }
      if (typeof event.state === "string" && /^PET_/.test(event.state)) {
        next.expanded = event.state === "PET_EXPANDED";
        delete next.state;
      }
      return { snapshot: next };
    }
    if (type === "pet_onboarding") {
      const pet = {
        ...(base.pet && typeof base.pet === "object" ? base.pet : {}),
        onboardingRequired: true,
        onboardingVersion: event.version ?? event.onboardingVersion ?? base.onboardingVersion,
      };
      const next = { ...base, pet };
      next.onboardingVersion = event.version ?? event.onboardingVersion ?? next.onboardingVersion;
      delete next.onboardingSeen;
      return { snapshot: next };
    }
    if (type === "pet_dragging") {
      const pet = { ...(base.pet && typeof base.pet === "object" ? base.pet : {}), dragging: Boolean(event.dragging) };
      return { snapshot: { ...base, dragging: Boolean(event.dragging), pet } };
    }
    if (type === "pet_dnd") {
      const pet = { ...(base.pet && typeof base.pet === "object" ? base.pet : {}), dnd: Boolean(event.dnd) };
      return { snapshot: { ...base, dnd: Boolean(event.dnd), pet } };
    }
    if (type === "pet_error") {
      return { error: event.error || event.code || "Pet error" };
    }
    if (type === "pet_tray_hint") {
      return { trayHint: true };
    }
    if (type === "notification_target") {
      const notice = event.notice && typeof event.notice === "object" ? event.notice : {};
      const target = event.target && typeof event.target === "object" ? event.target : {};
      return {
        notificationNav: true,
        locateId: notice.attentionId ?? notice.replyKey ?? target.attentionId ?? target.replyKey ?? notice.key ?? null,
        refresh: false,
      };
    }
    if (type === "task_toast") {
      const list = Array.isArray(base.notifications) ? base.notifications.slice() : [];
      if (event.action === "clear") list.length = 0;
      else if (event.action === "remove") {
        const key = event.key ?? event.toast?.id;
        const noticeKey = event.noticeKey;
        for (let i = list.length - 1; i >= 0; i -= 1) {
          const item = list[i] || {};
          const itemKeys = [item.id, item.key, item.notice?.key].filter(Boolean).map(String);
          if ((key && itemKeys.includes(String(key))) || (noticeKey && itemKeys.includes(String(noticeKey)))) list.splice(i, 1);
        }
      } else if (event.toast && typeof event.toast === "object") {
        const toast = event.toast;
        const id = String(toast.id ?? toast.key ?? `${toast.sessionId ?? ""}:${toast.kind ?? ""}`);
        const index = list.findIndex((item) => item && String(item.id ?? item.key ?? "") === id);
        if (index >= 0) list[index] = toast;
        else list.unshift(toast);
        while (list.length > 6) list.pop();
      }
      return { snapshot: { ...base, notifications: list } };
    }
    if (type === "notification-nav") {
      return { notificationNav: true, refresh: true, action: event.action ?? null };
    }
    if (type === "menu-action" || type === "pet-action" || type === "action") {
      return { action: event.action ?? event.id ?? event.name ?? null, refresh: false, menuClosed: true };
    }
    if (type === "menu-state") {
      return { menuOpen: event.open === true || event.menuOpen === true };
    }
    if (type === "expanded" && typeof event.expanded === "boolean") {
      const next = { ...base, expanded: event.expanded };
      return { snapshot: next, notificationNav: event.notificationNav === true };
    }
    if (type === "dnd" || type === "pinned" || type === "onboarding") {
      const key = type === "pinned" ? "pinned" : type === "dnd" ? "dnd" : "onboardingSeen";
      const value = typeof event.value === "boolean" ? event.value : event[type];
      const next = { ...base, [key]: value };
      return { snapshot: next };
    }
    if (type === "task_state" && event.task && typeof event.task === "object") {
      return { snapshot: { ...base, task: event.task, taskState: event.task.state, sessionId: event.sessionId ?? base.sessionId } };
    }
    if (type === "attention") {
      return {
        snapshot: {
          ...base,
          sessionId: event.sessionId ?? base.sessionId,
          attention: event.attention ?? null,
        },
      };
    }
    if (type === "message" || type === "message_delta" || type === "tool_start" || type === "tool_end"
      || type === "input_state" || type === "agent_start" || type === "agent_end" || type === "agent_settled") {
      return { refresh: true };
    }
    const patchSource = event.patch && typeof event.patch === "object" ? event.patch : event;
    const patchKeys = [
      "sessionId", "sessionTitle", "state", "status", "task", "taskState", "running", "busy", "messages",
      "recentMessages", "history", "attention", "attentions", "pendingAttention", "queued", "queuedInputs", "queue", "inputs",
      "pinned", "dnd", "doNotDisturb", "expanded", "dragging", "sessions", "foundrySessions", "notifications",
      "toasts", "onboardingSeen", "onboardingSeenVersion", "onboardingVersion", "onboardingRequired", "locale",
      "foundryStatus", "connection", "error", "lastUserPrompt", "position", "windowPosition",
      "menuOpen", "filePickerOpen", "notificationNav", "restoring", "reducedMotion", "mode", "generation", "taskId",
      "requiresFullChat",
    ];
    const patch = {};
    for (const key of patchKeys) {
      if (Object.prototype.hasOwnProperty.call(patchSource, key)) patch[key] = patchSource[key];
    }
    if (Object.keys(patch).length === 0) return { refresh: true };
    const next = { ...base, ...patch };
    return {
      snapshot: next,
      notificationNav: event.notificationNav === true || type === "notification-nav",
      action: event.action ?? null,
    };
  }

  class PetBridgeUnavailableError extends Error {
    constructor(method) {
      super(`Pet bridge method unavailable: ${method}`);
      this.name = "PetBridgeUnavailableError";
      this.code = "PET_BRIDGE_UNAVAILABLE";
      this.method = method;
    }
  }

  function resolvePath(target, path) {
    let current = target;
    for (const part of String(path).split(".")) {
      if (current == null) return undefined;
      current = current[part];
    }
    return current;
  }

  function createPetBridge(rawBridge) {
    const source = rawBridge && (typeof rawBridge === "object" || typeof rawBridge === "function") ? rawBridge : null;

    function find(names) {
      if (!source) return null;
      for (const name of names) {
        const candidate = resolvePath(source, name);
        if (typeof candidate === "function") return { fn: candidate, owner: name.includes(".") ? resolvePath(source, name.split(".").slice(0, -1).join(".")) : source, name };
      }
      return null;
    }

    function has(names) {
      return Boolean(find(names));
    }

    function ensureOk(result, method) {
      if (result && typeof result === "object" && result.ok === false) {
        const error = /** @type {any} */ (new Error(result.error || result.code || `${method} failed`));
        error.name = "PetBridgeActionError";
        error.code = result.code || "PET_ACTION_FAILED";
        error.method = method;
        throw error;
      }
      return result;
    }

    async function invoke(names, method, args) {
      const found = find(names);
      if (!found) throw new PetBridgeUnavailableError(method);
      const result = await found.fn.apply(found.owner, args);
      return ensureOk(result, method);
    }

    function optional(names) {
      return find(names);
    }

    return {
      available: (method) => has(METHOD_ALIASES[method] || [method]),
      snapshot: () => invoke(["snapshot", "getSnapshot"], "snapshot", []),
      prompt: (text, images, context) => invoke(["prompt", "sendPrompt"], "prompt", [text, images, context]),
      abort: (context) => invoke(["abort", "stop"], "abort", [context]),
      respond: (payload) => invoke(["respond", "respondToTask"], "respond", [payload]),
      queuedInput: (inputId, action, context) => {
        const direct = find(["queuedInput"]);
        if (direct) return Promise.resolve(direct.fn.apply(direct.owner, [context, inputId, action])).then((value) => ensureOk(value, "queuedInput"));
        const legacy = find(["updateQueuedInput"]);
        if (legacy) return Promise.resolve(legacy.fn.apply(legacy.owner, [context, inputId, action])).then((value) => ensureOk(value, "queuedInput"));
        return Promise.reject(new PetBridgeUnavailableError("queuedInput"));
      },
      setExpanded: (expanded) => invoke(["setExpanded"], "setExpanded", [Boolean(expanded)]),
      exit: (reason) => invoke(["exit", "exitPet"], "exit", [reason]),
      moveBy: (dx, dy) => invoke(["moveBy"], "moveBy", [Number(dx) || 0, Number(dy) || 0]),
      setPosition: (x, y) => invoke(["setPosition"], "setPosition", [Number(x) || 0, Number(y) || 0]),
      dragStart: () => {
        if (!has(["dragStart"])) return Promise.resolve(null);
        return invoke(["dragStart"], "dragStart", []);
      },
      dragMove: (frameDx, frameDy) => {
        if (has(["dragMove"])) return invoke(["dragMove"], "dragMove", []);
        return invoke(["moveBy"], "moveBy", [Number(frameDx) || 0, Number(frameDy) || 0]);
      },
      dragEnd: (totalDx, totalDy, snapshot) => {
        if (has(["dragEnd"])) return invoke(["dragEnd"], "dragEnd", []);
        const explicit = find(["endDrag", "commitDrag"]);
        if (explicit) {
          return Promise.resolve(explicit.fn.apply(explicit.owner, [{ dx: Number(totalDx) || 0, dy: Number(totalDy) || 0 }]))
            .then((value) => ensureOk(value, "dragEnd"));
        }
        const position = snapshot && snapshot.position && typeof snapshot.position === "object" ? snapshot.position : null;
        const x = position ? Number(position.x) + (Number(totalDx) || 0) : Number(totalDx) || 0;
        const y = position ? Number(position.y) + (Number(totalDy) || 0) : Number(totalDy) || 0;
        return invoke(["setPosition"], "setPosition", [x, y]);
      },
      dragCancel: (sentDx, sentDy) => {
        if (has(["dragCancel"])) return invoke(["dragCancel"], "dragCancel", []);
        if (sentDx === 0 && sentDy === 0) return Promise.resolve(null);
        return invoke(["moveBy"], "moveBy", [-(Number(sentDx) || 0), -(Number(sentDy) || 0)]);
      },
      setPinned: (pinned) => invoke(["setPinned"], "setPinned", [Boolean(pinned)]),
      setMenuState: (stateValue) => {
        const value = stateValue && typeof stateValue === "object" ? stateValue : Boolean(stateValue);
        return invoke(["setMenuState"], "setMenuState", [value]);
      },
      setComposerState: (stateValue) => {
        if (!has(["setComposerState"])) return Promise.resolve(null);
        const value = stateValue && typeof stateValue === "object" ? stateValue : {};
        return invoke(["setComposerState"], "setComposerState", [{
          hasDraft: Boolean(value.hasDraft),
          hasAttachments: Boolean(value.hasAttachments),
        }]);
      },
      navigationDone: () => {
        if (!has(["navigationDone"])) return Promise.resolve(null);
        return invoke(["navigationDone"], "navigationDone", []);
      },
      openFullChat: (payload) => invoke(["openFullChat", "restoreFullChat"], "openFullChat", [payload && typeof payload === "object" ? payload : {}]),
      subscribe: (handler) => {
        const found = find(["subscribe", "onEvent", "events.subscribe", "events.on", "on"]);
        if (!found) throw new PetBridgeUnavailableError("subscribe");
        const result = found.fn.apply(found.owner, [handler]);
        if (typeof result === "function") return result;
        if (result && typeof result.unsubscribe === "function") return () => result.unsubscribe();
        return () => {};
      },
      pickImages: () => invoke(["pickImages"], "pickImages", []),
      setDnd: (dnd) => invoke(["setDnd", "setDoNotDisturb", "setDndEnabled"], "setDnd", [Boolean(dnd)]),
      switchSession: (sessionId) => invoke(["switchSession", "switchPetSession", "selectSession", "bindSession", "setSession"], "switchSession", [sessionId]),
      activateNotification: (notification) => invoke(["activateNotification", "openNotification", "navigateNotification", "activateNotice"], "activateNotification", [notification]),
      retry: (context) => invoke(["retry", "retryTask"], "retry", [context]),
      confirmOnboarding: (version) => invoke(["confirmOnboarding", "dismissOnboarding", "setOnboardingSeen", "ackOnboarding"], "confirmOnboarding", [Number(version) || GESTURE.ONBOARDING_VERSION]),
      requestMenu: (payload) => invoke(["showMenu", "requestMenu", "openMenu", "popupMenu", "showPetMenu"], "requestMenu", [payload && typeof payload === "object" ? payload : {}]),
      dismissNotification: (id) => invoke(["dismissNotification", "closeNotification"], "dismissNotification", [id]),
    };
  }

  const METHOD_ALIASES = {
    snapshot: ["snapshot", "getSnapshot"],
    prompt: ["prompt", "sendPrompt"],
    abort: ["abort", "stop"],
    respond: ["respond", "respondToTask"],
    queuedInput: ["queuedInput", "updateQueuedInput"],
    setExpanded: ["setExpanded"],
    exit: ["exit", "exitPet"],
    moveBy: ["moveBy"],
    setPosition: ["setPosition"],
    dragStart: ["dragStart"],
    dragMove: ["dragMove"],
    dragEnd: ["dragEnd"],
    dragCancel: ["dragCancel"],
    setPinned: ["setPinned"],
    setMenuState: ["setMenuState"],
    setComposerState: ["setComposerState"],
    navigationDone: ["navigationDone"],
    openFullChat: ["openFullChat", "restoreFullChat"],
    subscribe: ["subscribe", "onEvent", "events.subscribe", "events.on", "on"],
    pickImages: ["pickImages"],
    setDnd: ["setDnd", "setDoNotDisturb", "setDndEnabled"],
    switchSession: ["switchSession", "switchPetSession", "selectSession", "bindSession", "setSession"],
    activateNotification: ["activateNotification", "openNotification", "navigateNotification", "activateNotice"],
    retry: ["retry", "retryTask"],
    confirmOnboarding: ["confirmOnboarding", "dismissOnboarding", "ackOnboarding", "setOnboardingSeen"],
    requestMenu: ["showMenu", "requestMenu", "openMenu", "popupMenu", "showPetMenu"],
    dismissNotification: ["dismissNotification", "closeNotification"],
  };

  function createGestureController(options) {
    const opts = options && typeof options === "object" ? options : {};
    const now = typeof opts.now === "function" ? opts.now : () => Date.now();
    const setTimeoutFn = typeof opts.setTimeoutFn === "function" ? opts.setTimeoutFn : setTimeout;
    const clearTimeoutFn = typeof opts.clearTimeoutFn === "function" ? opts.clearTimeoutFn : clearTimeout;
    const rafFn = typeof opts.requestAnimationFrame === "function"
      ? opts.requestAnimationFrame
      : (callback) => setTimeoutFn(() => callback(now()), GESTURE.DRAG_FRAME_MS);
    const cancelRafFn = typeof opts.cancelAnimationFrame === "function"
      ? opts.cancelAnimationFrame
      : (id) => clearTimeoutFn(id);
    const threshold = Number.isFinite(opts.dragThresholdPx) ? Number(opts.dragThresholdPx) : GESTURE.DRAG_THRESHOLD_PX;
    const clickDelay = Number.isFinite(opts.clickDelayMs) ? Number(opts.clickDelayMs) : GESTURE.CLICK_DELAY_MS;
    const suppressMs = Number.isFinite(opts.dragSuppressMs) ? Number(opts.dragSuppressMs) : GESTURE.DRAG_SUPPRESS_MS;
    const frameMs = Number.isFinite(opts.dragFrameMs) ? Number(opts.dragFrameMs) : GESTURE.DRAG_FRAME_MS;
    const onSingleClick = typeof opts.onSingleClick === "function" ? opts.onSingleClick : () => {};
    const onDoubleClick = typeof opts.onDoubleClick === "function" ? opts.onDoubleClick : () => {};
    const onDragStart = typeof opts.onDragStart === "function" ? opts.onDragStart : () => {};
    const onDragMove = typeof opts.onDragMove === "function" ? opts.onDragMove : () => {};
    const onDragEnd = typeof opts.onDragEnd === "function" ? opts.onDragEnd : () => {};
    const onDragCancel = typeof opts.onDragCancel === "function" ? opts.onDragCancel : () => {};

    let active = null;
    let clickTimer = null;
    let pendingTap = false;
    let lastTapAt = 0;
    let suppressUntil = 0;

    function clearClickTimer() {
      if (clickTimer != null) {
        clearTimeoutFn(clickTimer);
        clickTimer = null;
      }
    }

    function cancelPendingClick() {
      clearClickTimer();
      pendingTap = false;
      lastTapAt = 0;
    }

    function handleTap(time) {
      if (time < suppressUntil) return "suppressed";
      if (pendingTap && time - lastTapAt <= clickDelay) {
        cancelPendingClick();
        onDoubleClick({ time });
        return "double";
      }
      clearClickTimer();
      pendingTap = true;
      lastTapAt = time;
      clickTimer = setTimeoutFn(() => {
        clickTimer = null;
        if (!pendingTap) return;
        pendingTap = false;
        lastTapAt = 0;
        onSingleClick({ time: now() });
      }, clickDelay);
      return "tap";
    }

    function scheduleFrame(gesture, time) {
      if (gesture.raf != null) return;
      const tick = () => {
        gesture.raf = null;
        if (active !== gesture) return;
        const current = now();
        const elapsed = current - gesture.lastFrameAt;
        if (elapsed < frameMs) {
          gesture.raf = rafFn(tick);
          return;
        }
        gesture.lastFrameAt = current;
        const frameDx = gesture.lastX - gesture.sentX;
        const frameDy = gesture.lastY - gesture.sentY;
        gesture.sentX = gesture.lastX;
        gesture.sentY = gesture.lastY;
        onDragMove({
          pointerId: gesture.pointerId,
          totalDx: gesture.lastX - gesture.startX,
          totalDy: gesture.lastY - gesture.startY,
          frameDx,
          frameDy,
          time,
        });
      };
      gesture.raf = rafFn(tick);
    }

    function flush(gesture, force) {
      if (gesture.raf != null) {
        cancelRafFn(gesture.raf);
        gesture.raf = null;
      }
      const frameDx = gesture.lastX - gesture.sentX;
      const frameDy = gesture.lastY - gesture.sentY;
      if (!force && frameDx === 0 && frameDy === 0) return;
      gesture.sentX = gesture.lastX;
      gesture.sentY = gesture.lastY;
      onDragMove({
        pointerId: gesture.pointerId,
        totalDx: gesture.lastX - gesture.startX,
        totalDy: gesture.lastY - gesture.startY,
        frameDx,
        frameDy,
        time: now(),
      });
    }

    function pointerDown(pointerId, x, y, optionsArg) {
      const info = optionsArg && typeof optionsArg === "object" ? optionsArg : {};
      if (info.button != null && info.button !== 0) return false;
      if (active) return false;
      active = {
        pointerId,
        startX: Number(x) || 0,
        startY: Number(y) || 0,
        lastX: Number(x) || 0,
        lastY: Number(y) || 0,
        sentX: Number(x) || 0,
        sentY: Number(y) || 0,
        moved: false,
        raf: null,
        lastFrameAt: -Infinity,
        offsetX: info.offsetX ?? 0,
        offsetY: info.offsetY ?? 0,
      };
      return true;
    }

    function pointerMove(pointerId, x, y) {
      if (!active || active.pointerId !== pointerId) return false;
      const nx = Number(x) || 0;
      const ny = Number(y) || 0;
      active.lastX = nx;
      active.lastY = ny;
      const dx = nx - active.startX;
      const dy = ny - active.startY;
      if (!active.moved) {
        if (Math.hypot(dx, dy) < threshold) return false;
        active.moved = true;
        cancelPendingClick();
        active.lastFrameAt = -Infinity;
        onDragStart({
          pointerId: active.pointerId,
          startX: active.startX,
          startY: active.startY,
          x: nx,
          y: ny,
          offsetX: active.offsetX,
          offsetY: active.offsetY,
        });
      }
      scheduleFrame(active, now());
      return true;
    }

    function pointerUp(pointerId, x, y) {
      if (!active || active.pointerId !== pointerId) return "ignored";
      if (x != null || y != null) {
        const nx = x == null ? active.lastX : Number(x) || 0;
        const ny = y == null ? active.lastY : Number(y) || 0;
        if (!active.moved) {
          pointerMove(pointerId, nx, ny);
        } else {
          active.lastX = nx;
          active.lastY = ny;
        }
      }
      const gesture = active;
      active = null;
      if (gesture.raf != null) {
        cancelRafFn(gesture.raf);
        gesture.raf = null;
      }
      if (!gesture.moved) {
        return handleTap(now());
      }
      const dx = gesture.lastX - gesture.sentX;
      const dy = gesture.lastY - gesture.sentY;
      if (dx !== 0 || dy !== 0) {
        gesture.sentX = gesture.lastX;
        gesture.sentY = gesture.lastY;
        onDragMove({
          pointerId: gesture.pointerId,
          totalDx: gesture.lastX - gesture.startX,
          totalDy: gesture.lastY - gesture.startY,
          frameDx: dx,
          frameDy: dy,
          time: now(),
        });
      }
      suppressUntil = now() + suppressMs;
      cancelPendingClick();
      onDragEnd({
        pointerId: gesture.pointerId,
        totalDx: gesture.lastX - gesture.startX,
        totalDy: gesture.lastY - gesture.startY,
        time: now(),
      });
      return "drag";
    }

    function pointerCancel(pointerId) {
      if (!active || active.pointerId !== pointerId) return "ignored";
      const gesture = active;
      active = null;
      if (gesture.raf != null) {
        cancelRafFn(gesture.raf);
        gesture.raf = null;
      }
      cancelPendingClick();
      if (gesture.moved) {
        onDragCancel({
          pointerId: gesture.pointerId,
          totalDx: gesture.lastX - gesture.startX,
          totalDy: gesture.lastY - gesture.startY,
          sentDx: gesture.sentX - gesture.startX,
          sentDy: gesture.sentY - gesture.startY,
          time: now(),
        });
      }
      return "cancel";
    }

    return {
      pointerDown,
      pointerMove,
      pointerUp,
      pointerCancel,
      cancelPendingClick,
      isDragging: () => Boolean(active && active.moved),
      isActive: () => Boolean(active),
      isSuppressed: () => now() < suppressUntil,
      suppressUntil: () => suppressUntil,
      destroy: () => {
        cancelPendingClick();
        if (active) {
          if (active.raf != null) cancelRafFn(active.raf);
          active = null;
        }
      },
    };
  }

  const MIN_WORK_DWELL_MS = 600;

  function isWorkingPetState(state) {
    return state === "running" || state === "thinking" || state === "queued";
  }

  function createWorkingPoseHold(options = {}) {
    const minDwellMs = Math.max(0, Number(options.minDwellMs ?? MIN_WORK_DWELL_MS) || 0);
    const now = typeof options.now === "function" ? options.now : Date.now;
    const setTimer = typeof options.setTimer === "function" ? options.setTimer : setTimeout;
    const clearTimer = typeof options.clearTimer === "function" ? options.clearTimer : clearTimeout;
    const onRelease = typeof options.onRelease === "function" ? options.onRelease : null;

    let workStartedAt = 0;
    let activeWorkState = "";
    let deferredState = "";
    let timer = null;

    function cancelTimer() {
      if (timer != null) {
        clearTimer(timer);
        timer = null;
      }
    }

    function resolve(targetState, flags = {}) {
      const target = String(targetState || "idle");
      if (flags.dnd || flags.reducedMotion || minDwellMs <= 0) {
        cancelTimer();
        workStartedAt = 0;
        activeWorkState = "";
        deferredState = "";
        return target;
      }
      if (isWorkingPetState(target)) {
        cancelTimer();
        if (!activeWorkState) workStartedAt = now();
        activeWorkState = target;
        deferredState = "";
        return target;
      }
      // 拖拽、待用户回答与失败态必须立即响应，不能被敲击驻留阻塞
      if (target === "dragging" || target === "waiting" || target === "failed") {
        cancelTimer();
        workStartedAt = 0;
        activeWorkState = "";
        deferredState = "";
        return target;
      }
      if (activeWorkState) {
        const elapsed = Math.max(0, now() - workStartedAt);
        if (elapsed < minDwellMs) {
          deferredState = target;
          if (timer == null) {
            timer = setTimer(() => {
              timer = null;
              workStartedAt = 0;
              activeWorkState = "";
              const released = deferredState || "idle";
              deferredState = "";
              if (onRelease) onRelease(released);
            }, minDwellMs - elapsed);
          }
          return activeWorkState;
        }
        cancelTimer();
        workStartedAt = 0;
        activeWorkState = "";
        deferredState = "";
      }
      return target;
    }

    function reset() {
      cancelTimer();
      workStartedAt = 0;
      activeWorkState = "";
      deferredState = "";
    }

    return { resolve, reset, isHolding: () => Boolean(timer != null && activeWorkState) };
  }

  function computeDeskGazeOffset(offsetX, offsetY, width = PET_ICON_WIDTH, height = PET_ICON_HEIGHT, maxOffset = 1.8) {
    const w = Number(width) > 0 ? Number(width) : PET_ICON_WIDTH;
    const h = Number(height) > 0 ? Number(height) : PET_ICON_HEIGHT;
    const cap = Math.max(0, Number(maxOffset) || 0);
    if (!Number.isFinite(offsetX) || !Number.isFinite(offsetY) || cap === 0) {
      return { x: 0, y: 0 };
    }
    const nx = Math.max(-1, Math.min(1, ((offsetX / w) - 0.5) * 2));
    const ny = Math.max(-1, Math.min(1, ((offsetY / h) - 0.62) * 2));
    return {
      x: Math.round(nx * cap * 100) / 100,
      y: Math.round(ny * cap * 0.72 * 100) / 100,
    };
  }

  const UTILS = Object.freeze({
    PET_ICON_WIDTH,
    PET_ICON_HEIGHT,
    MAX_ATTACHMENTS,
    MIN_WORK_DWELL_MS,
    GESTURE,
    STATES,
    PET_MESSAGES,
    parseQuery,
    resolveLocale,
    resolvePetRole,
    translate,
    normalizeStatus,
    normalizeNotificationKind,
    extractText,
    summarizeToolArg,
    summarizeArgs,
    summarizeDetail,
    normalizeMessage,
    normalizeAttention,
    normalizeSession,
    normalizeNotification,
    normalizeSnapshot,
    derivePetState,
    isWorkingPetState,
    createWorkingPoseHold,
    computeDeskGazeOffset,
    statusTone,
    selectRecentMessages,
    groupRenderableMessages,
    aggregateNotifications,
    shouldHoldBubbleOnBlur,
    createBlurCloseArbiter,
    shouldShowOnboarding,
    selectFoundrySessions,
    formatToolSummary,
    buildContext,
    buildPromptPayload,
    dataUrlToAttachment,
    isImageFile,
    nativeImagesToAttachments,
    shouldFallbackToFileInput,
    pickNativeImages,
    buildRespondRequest,
    applyPetEvent,
    createPetBridge,
    createGestureController,
    PetBridgeUnavailableError,
  });

  root.ArcanePetUtils = UTILS;

  if (!root.ArcaneI18n) {
    root.ArcaneI18n = {
      t: (key, params) => {
        const rawLocale = typeof document !== "undefined" && document.documentElement
          ? document.documentElement.dataset.locale
          : "zh-CN";
        const locale = rawLocale === "en-US" ? "en-US" : "zh-CN";
        return translate(locale, key, params);
      },
    };
  }
})(typeof globalThis !== "undefined" ? globalThis : this);
