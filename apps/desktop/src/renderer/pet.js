// 桌宠渲染入口。同一页面按 location.search 的 role / surface 参数复用:
//   - 默认(icon)或 ?surface=icon:固定 84×72 的透明图标窗,负责状态视觉、拖拽手势、DND 角标;
//   - ?role=popover 或 ?surface=bubble:独立轻聊浮窗,负责最近 20 条纯文本/工具卡、输入、附件、通知与会话切换。
// 所有会话命令都经 window.arcanePet 白名单桥走到主进程共享 host;此处没有任何 mock 或额外能力。
"use strict";

(function () {
  const U = /** @type {any} */ (globalThis).ArcanePetUtils;
  if (!U) return;

  const $ = (id) => /** @type {any} */ (document.getElementById(id));
  const doc = document;

  const role = U.resolvePetRole(location.search);
  doc.documentElement.dataset.role = role;

  function storedLocale() {
    try {
      return localStorage.getItem("arcane-locale");
    } catch {
      return null;
    }
  }

  function resolveLocale(snapshotLocale) {
    return U.resolveLocale({
      search: location.search,
      snapshotLocale,
      storedLocale: storedLocale(),
      navigatorLocale: navigator.language || (navigator.languages && navigator.languages[0]) || "",
    });
  }

  const state = {
    role,
    locale: resolveLocale(null),
    raw: {},
    snap: U.normalizeSnapshot({}),
    expanded: false,
    pinned: false,
    dnd: false,
    dragging: false,
    seenVersion: 0,
    drafts: Object.create(null),
    attachments: Object.create(null),
    answerDrafts: Object.create(null),
    dismissed: new Set(),
    menuOpen: false,
    menuAnchor: null,
    filePickerOpen: false,
    filePickerSource: "",
    notificationNav: false,
    notificationNavTimer: null,
    restoring: false,
    sendPending: false,
    stopPending: false,
    respondPendingId: null,
    steerPendingId: null,
    error: "",
    bridgeConnected: false,
    pendingExpandedUntil: 0,
    pendingPinnedUntil: 0,
    pendingDndUntil: 0,
    bodySig: "",
    bodyBuilt: false,
    lastSessionId: "",
    wasExpanded: false,
    dragTotal: null,
    dragErrorShown: false,
    menuNativeTimer: null,
    locateId: null,
    locateTimer: null,
    navPendingDone: false,
    composerSignature: "",
    unsubscribe: null,
    initialized: false,
  };

  const rawBridge = /** @type {any} */ (globalThis).arcanePet;
  const bridge = U.createPetBridge(rawBridge);

  const motionQuery = typeof window.matchMedia === "function"
    ? window.matchMedia("(prefers-reduced-motion: reduce)")
    : null;

  function isReducedMotion() {
    return Boolean(state.snap.reducedMotion || (motionQuery && motionQuery.matches));
  }

  const workPoseHold = U.createWorkingPoseHold({
    onRelease: () => {
      if (state.role === "icon") renderIcon();
    },
  });

  function resetDeskGaze(button) {
    const node = button || $("pet-button");
    if (!node || !node.style) return;
    node.style.setProperty("--gaze-x", "0px");
    node.style.setProperty("--gaze-y", "0px");
  }

  function t(key, params) {
    return U.translate(state.locale, key, params);
  }

  function hasAny(object, keys) {
    if (!object || typeof object !== "object") return false;
    return keys.some((key) => Object.prototype.hasOwnProperty.call(object, key));
  }

  function displayState() {
    return U.derivePetState(state.snap, { dragging: state.dragging });
  }

  function currentSessionId() {
    return state.snap.sessionId || "";
  }

  function currentAttachments() {
    const id = currentSessionId();
    if (!state.attachments[id]) state.attachments[id] = [];
    return state.attachments[id];
  }

  function addPendingAttachments(items) {
    const list = currentAttachments();
    let added = 0;
    let overflow = 0;
    for (const item of Array.isArray(items) ? items : []) {
      if (!item) continue;
      if (list.length >= U.MAX_ATTACHMENTS) {
        overflow += 1;
        continue;
      }
      list.push(item);
      added += 1;
    }
    return { added, overflow };
  }

  function currentDraft() {
    const input = $("b-input");
    if (input) return input.value || "";
    return state.drafts[currentSessionId()] || "";
  }

  function currentAggregate() {
    return U.aggregateNotifications(state.snap.notifications, {
      currentSessionId: currentSessionId(),
      dnd: state.dnd,
    });
  }

  function errorMessage(error, method) {
    if (error && error.code === "PET_BRIDGE_UNAVAILABLE") {
      return t("error.bridgeMissing", { method: error.method || method || "unknown" });
    }
    const message = error && error.message ? error.message : String(error ?? "");
    return t("error.generic", { message });
  }

  function setError(message) {
    state.error = message ? String(message) : "";
    renderError();
  }

  function clearError() {
    if (state.error) {
      state.error = "";
      renderError();
    }
  }

  function latchNotificationNav(ms) {
    state.notificationNav = true;
    if (state.notificationNavTimer != null) clearTimeout(state.notificationNavTimer);
    state.notificationNavTimer = setTimeout(() => {
      state.notificationNav = false;
      state.notificationNavTimer = null;
      if (state.navPendingDone) {
        state.navPendingDone = false;
        bridge.navigationDone().catch(() => {});
      }
    }, ms == null ? 1500 : ms);
  }

  function syncComposerState() {
    if (state.role !== "popover") return;
    const input = $("b-input");
    const hasDraft = Boolean(((input && input.value) || "").trim());
    const hasAttachments = currentAttachments().length > 0;
    const signature = `${hasDraft ? 1 : 0}:${hasAttachments ? 1 : 0}`;
    if (signature === state.composerSignature) return;
    state.composerSignature = signature;
    bridge.setComposerState({ hasDraft, hasAttachments }).catch(() => {});
  }

  function syncFileDialog(open) {
    if (state.role !== "popover") return;
    bridge.setMenuState({ fileDialogOpen: Boolean(open) }).catch(() => {});
  }

  function setLocateTarget(targetId) {
    state.locateId = targetId ? String(targetId) : null;
    if (state.locateTimer != null) clearTimeout(state.locateTimer);
    state.locateTimer = null;
    if (!state.locateId) return;
    state.locateTimer = setTimeout(() => {
      state.locateTimer = null;
      state.locateId = null;
      state.bodySig = "";
      if (state.role === "popover") renderPopover();
    }, 2400);
  }

  function applyMotion() {
    const reduced = isReducedMotion();
    doc.documentElement.dataset.reducedMotion = String(reduced);
    if (reduced) resetDeskGaze();
  }

  function setLocale(next) {
    const locale = next === "en-US" || next === "zh-CN" ? next : resolveLocale(state.snap.locale);
    state.locale = locale;
    doc.documentElement.lang = locale;
    doc.documentElement.dataset.locale = locale;
    applyStaticText();
  }

  function applyStaticText() {
    const title = t("app.title");
    doc.title = title;
    const petButton = $("pet-button");
    if (petButton && !petButton.dataset.state) petButton.dataset.state = "idle";
    const setTitle = (id, key, ariaId) => {
      const node = $(id);
      if (!node) return;
      node.title = t(key);
      if (ariaId) node.setAttribute("aria-label", t(ariaId));
    };
    setTitle("b-pin", "btn.pinTitle", null);
    $("b-pin").textContent = t("btn.pin");
    setTitle("b-dnd", "btn.dndTitle", null);
    $("b-dnd").textContent = t("btn.dnd");
    setTitle("b-expand", "btn.expandTitle", null);
    $("b-expand").textContent = t("btn.expand");
    setTitle("b-close", "btn.close", "btn.close");
    $("b-close").title = t("btn.close");
    setTitle("b-menu", "btn.menu", "btn.menu");
    $("b-menu").setAttribute("aria-label", t("btn.menu"));
    setTitle("b-send", "btn.sendTitle", "btn.send");
    $("b-send").title = t("btn.sendTitle");
    setTitle("b-stop", "btn.stopTitle", "btn.stop");
    $("b-stop").title = t("btn.stopTitle");
    setTitle("b-plus", "btn.addImage", "btn.addImage");
    const input = $("b-input");
    if (input) {
      input.placeholder = t("input.placeholder");
      input.setAttribute("aria-label", t("input.aria"));
    }
    const switcher = $("b-session-switch");
    if (switcher) {
      switcher.setAttribute("aria-label", t("session.switchAria"));
      switcher.title = t("session.selectTitle");
    }
    const toasts = $("b-toasts");
    if (toasts) toasts.setAttribute("aria-label", t("toasts.aria"));
    const onboarding = $("b-onboarding");
    if (onboarding) onboarding.setAttribute("aria-label", t("onboarding.aria"));
    const onbText = $("b-onb-text");
    if (onbText) onbText.textContent = t("onboarding.text");
    const onbAck = $("b-onb-ack");
    if (onbAck) onbAck.textContent = t("onboarding.ack");
    const menu = $("pet-menu");
    if (menu) menu.setAttribute("aria-label", t("menu.aria"));
  }

  // ---------------------------------------------------------------------------
  // 快照同步
  // ---------------------------------------------------------------------------

  function normalizeSnapshotResponse(response) {
    if (!response || typeof response !== "object") return null;
    if (response.ok === false) {
      const error = response.error && typeof response.error === "object"
        ? response.error.message || response.error.error
        : response.error;
      throw new Error(error || "snapshot failed");
    }
    if (response.snapshot && typeof response.snapshot === "object" && !response.sessionId && !response.messages) {
      return response.snapshot;
    }
    return response;
  }

  function applyRawSnapshot(raw) {
    if (!raw || typeof raw !== "object") return;
    state.raw = raw;
    state.snap = U.normalizeSnapshot(raw);
    state.bridgeConnected = true;
    syncFromSnapshot(raw);
    renderAll();
  }

  function syncFromSnapshot(raw) {
    const snap = state.snap;
    const now = Date.now();
    const expandedPresent = hasAny(raw, ["expanded", "bubbleOpen", "popoverOpen"])
      || Boolean(raw.pet && typeof raw.pet === "object" && (hasAny(raw.pet, ["expanded"]) || /^PET_/.test(String(raw.pet.state ?? raw.pet.mode ?? ""))));
    if (expandedPresent && now >= state.pendingExpandedUntil) state.expanded = snap.expanded;
    else if (!expandedPresent && state.role === "popover") state.expanded = true;
    const pinnedPresent = hasAny(raw, ["pinned", "bubblePinned"])
      || Boolean(raw.pet && typeof raw.pet === "object" && hasAny(raw.pet, ["pinned"]));
    if (pinnedPresent && now >= state.pendingPinnedUntil) state.pinned = snap.pinned;
    const dndPresent = hasAny(raw, ["dnd", "doNotDisturb", "dndEnabled"])
      || Boolean(raw.pet && typeof raw.pet === "object" && hasAny(raw.pet, ["dnd"]));
    if (dndPresent && now >= state.pendingDndUntil) state.dnd = snap.dnd;

    state.seenVersion = Math.max(state.seenVersion, snap.seenVersion);
    if (snap.onboardingSeen) state.seenVersion = Math.max(state.seenVersion, snap.onboardingVersion);

    const nextLocale = resolveLocale(snap.locale);
    if (nextLocale !== state.locale) setLocale(nextLocale);

    if (snap.sessionId !== state.lastSessionId) {
      state.lastSessionId = snap.sessionId;
      state.bodySig = "";
      state.bodyBuilt = false;
      state.respondPendingId = null;
      state.steerPendingId = null;
      state.menuOpen = false;
      state.menuAnchor = null;
      if (state.role === "popover") {
        const id = snap.sessionId || "";
        if (state.drafts[id] === undefined) {
          state.drafts[id] = raw && typeof raw.draft === "string" ? raw.draft : "";
        }
        const input = $("b-input");
        if (input) {
          input.value = state.drafts[id] || "";
          resizeInput();
        }
        state.composerSignature = "";
        syncComposerState();
      }
    }
    if (state.role === "popover") {
      if (raw && typeof raw.draft === "string" && snap.sessionId && state.drafts[snap.sessionId] === undefined) {
        state.drafts[snap.sessionId] = raw.draft;
      }
      if (state.expanded && !state.wasExpanded) focusComposerSoon();
      state.wasExpanded = state.expanded;
      syncComposerState();
    }
  }

  async function refreshSnapshot() {
    try {
      const response = await bridge.snapshot();
      const raw = normalizeSnapshotResponse(response);
      if (raw) applyRawSnapshot(raw);
      clearError();
    } catch (error) {
      setError(errorMessage(error, "snapshot"));
    }
  }

  let refreshTimer = null;
  function scheduleRefresh() {
    if (refreshTimer != null) return;
    refreshTimer = setTimeout(() => {
      refreshTimer = null;
      refreshSnapshot();
    }, 60);
  }

  function onEvent(event) {
    if (!event || typeof event !== "object") return;
    const result = U.applyPetEvent(state.raw, event);
    if (result.locateId) setLocateTarget(result.locateId);
    if (result.trayHint) {
      const list = Array.isArray(state.raw.notifications) ? state.raw.notifications.slice() : [];
      const note = {
        id: "pet-tray-hint",
        sessionId: state.snap.sessionId,
        note: true,
        kind: "completed",
        title: t("tray.hint"),
      };
      const index = list.findIndex((item) => item && (item.id === note.id || item.note === true && item.id === note.id));
      if (index >= 0) list[index] = note;
      else list.unshift(note);
      while (list.length > 6) list.pop();
      result.snapshot = { ...state.raw, notifications: list };
    }
    if (result.snapshot) applyRawSnapshot(result.snapshot);
    if (result.error) setError(String(result.error));
    if (result.menuOpen != null) {
      state.menuOpen = Boolean(result.menuOpen);
      if (state.role === "popover") renderAll();
    }
    if (result.notificationNav) {
      if (event.type === "notification_target") state.navPendingDone = true;
      latchNotificationNav();
    }
    if (result.action) {
      state.menuOpen = false;
      state.menuAnchor = null;
      handleAction(result.action, event);
      if (state.role === "popover") renderAll();
    } else if (result.refresh && !result.snapshot) {
      scheduleRefresh();
    }
    if (result.menuClosed && state.menuOpen) {
      state.menuOpen = false;
      state.menuAnchor = null;
      renderMenu();
    }
    if (result.locateId && state.role === "popover") {
      state.bodySig = "";
      renderPopover();
    }
  }

  function handleAction(rawAction, event) {
    const action = String(rawAction || "").toLowerCase();
    if (!action) return;
    if (/^(restore|full[-_]?chat|open[-_]?full|fullchat)/.test(action)) {
      restoreFullChat("menu");
    } else if (/^(chat|bubble|open[-_]?chat|toggle[-_]?chat|quick[-_]?chat)/.test(action)) {
      setExpanded(typeof event?.expanded === "boolean" ? event.expanded : true, "menu");
    } else if (/^(dnd|toggle[-_]?dnd|do[-_]?not[-_]?disturb)/.test(action)) {
      if (typeof event?.dnd === "boolean") {
        state.dnd = event.dnd;
        state.pendingDndUntil = Date.now() + 600;
        renderAll();
      } else {
        toggleDnd();
      }
    } else if (/^(exit|quit|close[-_]?pet|normal)/.test(action)) {
      exitPet("menu");
    } else if (/^(pin|toggle[-_]?pin)/.test(action)) {
      if (typeof event?.pinned === "boolean") {
        state.pinned = event.pinned;
        state.pendingPinnedUntil = Date.now() + 600;
        renderAll();
      } else {
        togglePin();
      }
    }
  }

  // ---------------------------------------------------------------------------
  // 渲染：图标窗
  // ---------------------------------------------------------------------------

  function renderAll() {
    applyMotion();
    const iconView = $("icon-view");
    const popoverView = $("popover-view");
    if (iconView) iconView.hidden = state.role !== "icon";
    if (popoverView) popoverView.hidden = state.role !== "popover";
    renderIcon();
    if (state.role === "popover") renderPopover();
    renderMenu();
    renderError();
  }

  function renderIcon() {
    const button = $("pet-button");
    if (!button) return;
    const logical = displayState();
    const visual = workPoseHold.resolve(logical, {
      dnd: state.dnd,
      reducedMotion: isReducedMotion(),
    });
    button.dataset.state = visual;
    if (state.dnd || state.dragging || isReducedMotion() || (visual !== "idle" && visual !== "waiting")) {
      resetDeskGaze(button);
    }
    button.classList.toggle("dnd", state.dnd);
    button.classList.toggle("dragging", state.dragging);
    button.setAttribute("aria-expanded", String(Boolean(state.expanded)));
    button.setAttribute("aria-label", t("icon.aria", { state: t(`state.${logical}`) }));
    button.title = state.error ? `${t("icon.title")} — ${state.error}` : t("icon.title");

    const aggregate = currentAggregate();
    const dndBadge = $("dnd-badge");
    if (dndBadge) {
      const visible = state.dnd && aggregate.badgeCount > 0;
      dndBadge.hidden = !visible;
      dndBadge.textContent = visible ? t("notif.badge", { count: aggregate.badgeCount }) : "";
      dndBadge.title = visible ? t("dnd.aggregatedTitle") : "";
      dndBadge.setAttribute("aria-label", visible ? t("notif.dot", { count: aggregate.badgeCount }) : "");
    }
    const notifDot = $("notif-dot");
    if (notifDot) {
      const count = aggregate.visible.filter((n) => !state.dismissed.has(n.id)).length;
      const visible = !state.dnd && !state.expanded && count > 0;
      notifDot.hidden = !visible;
      notifDot.title = visible ? t("notif.dot", { count }) : "";
    }
    const onboardingDot = $("onboarding-dot");
    if (onboardingDot) {
      const show = U.shouldShowOnboarding(state.seenVersion, state.snap.onboardingVersion);
      onboardingDot.hidden = !show;
      onboardingDot.title = show ? t("onboarding.text") : "";
    }
    const live = $("icon-live");
    if (live) live.textContent = state.error || "";
  }

  // ---------------------------------------------------------------------------
  // 渲染：轻聊浮窗
  // ---------------------------------------------------------------------------

  function renderPopover() {
    if (state.role !== "popover") return;
    const snap = state.snap;
    const shown = displayState();
    const chip = $("b-state");
    if (chip) {
      chip.dataset.state = shown;
      chip.dataset.tone = U.statusTone(shown);
      chip.textContent = t(`state.${shown}`);
    }

    renderSessionHeader();
    renderFoundryStatus();

    const pin = $("b-pin");
    if (pin) pin.setAttribute("aria-pressed", String(Boolean(state.pinned)));
    const dnd = $("b-dnd");
    if (dnd) dnd.setAttribute("aria-pressed", String(Boolean(state.dnd)));

    const onboarding = $("b-onboarding");
    if (onboarding) {
      const show = U.shouldShowOnboarding(state.seenVersion, snap.onboardingVersion);
      onboarding.hidden = !show;
      const version = $("b-onb-version");
      if (version) version.textContent = t("onboarding.version", { version: snap.onboardingVersion });
    }

    const aggregate = currentAggregate();
    renderToasts(aggregate);
    renderBody(aggregate);
    renderAttachments();
    renderFooterState();
    renderMenu();
    renderError();
  }

  function renderSessionHeader() {
    const snap = state.snap;
    const titleNode = $("b-session");
    const switcher = $("b-session-switch");
    if (!titleNode || !switcher) return;
    const foundry = U.selectFoundrySessions(snap.sessions);
    const currentId = snap.sessionId;
    if (foundry.length > 1) {
      const options = foundry.slice();
      if (currentId && !options.some((s) => s.id === currentId)) {
        options.unshift({
          id: currentId,
          title: snap.sessionTitle || t("session.fallback"),
          hasFoundry: false,
          active: true,
        });
      }
      const sig = options.map((s) => `${s.id}:${s.title}`).join("\u0001");
      if (switcher.dataset.sig !== sig) {
        switcher.textContent = "";
        for (const option of options) {
          const node = doc.createElement("option");
          node.value = option.id;
          node.textContent = option.title || option.id;
          switcher.append(node);
        }
        switcher.dataset.sig = sig;
      }
      switcher.hidden = false;
      titleNode.hidden = true;
      switcher.value = currentId || options[0].id;
    } else {
      switcher.hidden = true;
      titleNode.hidden = false;
      titleNode.textContent = snap.sessionTitle || t("session.fallback");
    }
  }

  function translatedConnectionStatus(status) {
    const value = String(status || "").toLowerCase();
    if (/lost|crash|disconnect|closed|failed|error/.test(value)) return t("connection.lost");
    if (/recover|reconnect|restart|loading/.test(value)) return t("connection.recovering");
    if (/ok|ready|healthy|connected|open|alive/.test(value) || value === "") return t("connection.ok");
    return status;
  }

  function renderFoundryStatus() {
    const node = $("foundry-status");
    if (!node) return;
    const snap = state.snap;
    const status = String(snap.foundryStatus || "ok").toLowerCase();
    const healthy = status === "ok" || status === "ready" || status === "healthy" || status === "connected" || status === "open" || status === "";
    const degraded = !healthy || Boolean(snap.foundryError);
    node.hidden = !degraded;
    if (degraded) {
      node.textContent = snap.foundryError
        ? t("foundry.degraded", { status: snap.foundryError })
        : t("foundry.degraded", { status: translatedConnectionStatus(snap.foundryStatus) });
    }
  }

  function toastKindLabel(kind) {
    if (kind === "failed") return t("toast.failed");
    if (kind === "waiting") return t("toast.waiting");
    return t("toast.completed");
  }

  function buildToastNode(notification) {
    const node = doc.createElement("div");
    node.className = "toast" + (notification.stale ? " stale" : "");
    node.dataset.kind = notification.kind;
    const icon = doc.createElement("span");
    icon.className = "t-ico";
    icon.setAttribute("aria-hidden", "true");
    icon.textContent = notification.kind === "completed" ? "✓" : notification.kind === "failed" ? "!" : "?";
    const main = doc.createElement("button");
    main.type = "button";
    main.className = "t-main";
    main.setAttribute("aria-label", `${notification.sessionTitle || t("toast.sessionDeleted")} · ${toastKindLabel(notification.kind)} · ${notification.title || ""}`);
    const head = doc.createElement("div");
    head.className = "t-head";
    const session = doc.createElement("span");
    session.className = "t-session";
    session.textContent = notification.sessionTitle || t("toast.sessionDeleted");
    const kind = doc.createElement("span");
    kind.className = "t-kind";
    kind.textContent = toastKindLabel(notification.kind) + (notification.stale ? ` · ${t("toast.sessionDeleted")}` : "");
    head.append(session, kind);
    main.append(head);
    if (notification.title) {
      const title = doc.createElement("div");
      title.className = "t-title";
      title.textContent = notification.title;
      main.append(title);
    }
    if (notification.summary) {
      const sub = doc.createElement("div");
      sub.className = "t-sub";
      sub.textContent = notification.summary;
      main.append(sub);
    }
    main.addEventListener("click", () => openNotification(notification));
    node.append(icon, main);
    if (!notification.stale) {
      const go = doc.createElement("span");
      go.className = "t-go";
      go.textContent = t("toast.view");
      node.append(go);
    }
    const dismiss = doc.createElement("button");
    dismiss.type = "button";
    dismiss.className = "t-x";
    dismiss.textContent = "✕";
    dismiss.setAttribute("aria-label", t("toast.dismiss"));
    dismiss.addEventListener("click", (event) => {
      event.stopPropagation();
      dismissNotification(notification);
    });
    node.append(dismiss);
    return node;
  }

  function renderToasts(aggregate) {
    const box = $("b-toasts");
    if (!box) return;
    const visible = aggregate.visible.filter((n) => !state.dismissed.has(n.id));
    box.textContent = "";
    box.hidden = visible.length === 0;
    for (const notification of visible) box.append(buildToastNode(notification));
  }

  function bodySignature(aggregate) {
    const snap = state.snap;
    const messages = U.selectRecentMessages(snap.messages, U.GESTURE.RECENT_MESSAGE_LIMIT)
      .filter((m) => m.role !== "attention")
      .map((m) => m.role === "tool"
        ? ["tool", m.id, m.tool.name, m.tool.arg, m.tool.output, m.tool.status]
        : [m.role, m.id, m.text, m.images ? m.images.length : 0]);
    const queued = snap.queued.map((q) => [q.id, q.text, q.steerable]);
    const attention = snap.attention
      ? [snap.attention.id, snap.attention.kind, snap.attention.question, snap.attention.options.map((o) => o.value)]
      : null;
    const aggregated = aggregate.aggregated
      .filter((n) => !state.dismissed.has(n.id))
      .map((n) => [n.id, n.kind, n.title]);
    return JSON.stringify([
      snap.sessionId, snap.state, snap.running, snap.waiting, snap.error, snap.taskTitle,
      messages, queued, attention, snap.requiresFullChat, state.dnd, aggregated, state.locale,
      state.respondPendingId, state.steerPendingId, state.locateId,
    ]);
  }

  function renderBody(aggregate) {
    const body = $("b-body");
    if (!body) return;
    const sig = bodySignature(aggregate);
    if (state.bodyBuilt && sig === state.bodySig) return;
    const nearBottom = !state.bodyBuilt || body.scrollHeight - body.scrollTop - body.clientHeight < 48;
    state.bodySig = sig;
    state.bodyBuilt = true;
    body.textContent = "";

    const snap = state.snap;
    if (state.dnd && aggregate.aggregated.length > 0) renderDndSummary(body, aggregate);

    const recent = U.selectRecentMessages(snap.messages, U.GESTURE.RECENT_MESSAGE_LIMIT)
      .filter((m) => m.role !== "attention");
    for (const message of recent) renderMessage(body, message);

    if (snap.queued.length > 0 || snap.state === "queued") renderQueued(body, snap);
    if (snap.state === "failed" || snap.error) renderFailed(body, snap);
    if (snap.attention) renderAttention(body, snap.attention);
    else if (snap.requiresFullChat) renderFullChatRequired(body);
    else if (snap.state === "waiting") renderWaitingFallback(body);

    if (body.childElementCount === 0) {
      const empty = doc.createElement("div");
      empty.className = "b-empty";
      empty.textContent = t("empty.messages");
      body.append(empty);
    }
    if (nearBottom) body.scrollTop = body.scrollHeight;
  }

  function renderDndSummary(body, aggregate) {
    const box = doc.createElement("div");
    box.className = "b-dnd-summary";
    const title = doc.createElement("div");
    title.className = "d-title";
    title.textContent = t("dnd.aggregatedTitle");
    box.append(title);
    const rows = aggregate.aggregated.filter((n) => !state.dismissed.has(n.id));
    for (const notification of rows) {
      const row = doc.createElement("button");
      row.type = "button";
      row.className = "b-tool";
      row.dataset.status = notification.kind === "failed" ? "err" : notification.kind === "waiting" ? "running" : "ok";
      const dot = doc.createElement("span");
      dot.className = "dot";
      const name = doc.createElement("span");
      name.className = "name";
      name.textContent = `${notification.sessionTitle || t("toast.sessionDeleted")} · ${toastKindLabel(notification.kind)}`;
      const arg = doc.createElement("span");
      arg.className = "arg";
      arg.textContent = notification.title || "";
      const go = doc.createElement("span");
      go.className = "go";
      go.textContent = t("toast.view");
      row.append(dot, name, arg, go);
      row.addEventListener("click", () => openNotification(notification));
      box.append(row);
    }
    if (box.childElementCount > 1) body.append(box);
  }

  function renderMessage(body, message) {
    if (message.role === "tool") {
      const card = doc.createElement("button");
      card.type = "button";
      card.className = "b-tool" + (isLocated(message.id) ? " located" : "");
      card.dataset.status = message.tool.status;
      card.dataset.mid = message.id;
      card.title = t("tool.locateTitle");
      card.setAttribute("aria-label", `${t("tool.locateTitle")}: ${message.tool.name} ${message.tool.arg || ""}`.trim());
      const dot = doc.createElement("span");
      dot.className = "dot";
      const name = doc.createElement("span");
      name.className = "name";
      name.textContent = message.tool.name;
      const arg = doc.createElement("span");
      arg.className = "arg";
      arg.textContent = message.tool.arg || message.tool.output || "";
      const go = doc.createElement("span");
      go.className = "go";
      go.textContent = t("tool.open");
      card.append(dot, name, arg, go);
      card.addEventListener("click", () => openToolDetail(message));
      body.append(card);
      return;
    }
    const node = doc.createElement("div");
    node.className = `b-msg ${message.role}` + (isLocated(message.id) ? " located" : "");
    node.dataset.mid = message.id;
    let text = message.text || "";
    if (!text && message.images && message.images.length > 0) {
      text = `📎 ×${message.images.length}`;
    }
    node.textContent = text;
    body.append(node);
  }

  function isLocated(id) {
    if (!state.locateId || !id) return false;
    return String(state.locateId) === String(id) || String(state.locateId).includes(String(id));
  }

  function renderFullChatRequired(body) {
    const card = doc.createElement("div");
    card.className = "b-att";
    const hint = doc.createElement("div");
    hint.className = "hint";
    hint.textContent = t("attention.complexHint");
    const row = doc.createElement("div");
    row.className = "row";
    const back = doc.createElement("button");
    back.type = "button";
    back.className = "primary";
    back.textContent = t("attention.complexButton");
    back.addEventListener("click", () => openFullChat({
      reason: "requires-full-chat",
      sessionId: currentSessionId(),
    }, "requires-full-chat"));
    row.append(back);
    card.append(hint, row);
    body.append(card);
  }

  function renderQueued(body, snap) {
    const box = doc.createElement("div");
    box.className = "b-queued";
    const title = doc.createElement("div");
    title.className = "q-title";
    title.textContent = t("queued.title");
    box.append(title);
    for (const item of snap.queued) {
      const row = doc.createElement("div");
      row.className = "q-row";
      const text = doc.createElement("span");
      text.className = "q-text";
      text.textContent = item.text;
      row.append(text);
      if (item.steerable && item.id) {
        const button = doc.createElement("button");
        button.type = "button";
        button.textContent = t("queued.steer");
        button.disabled = state.steerPendingId === item.id;
        button.addEventListener("click", () => steerQueued(item));
        row.append(button);
      }
      box.append(row);
    }
    body.append(box);
  }

  function renderFailed(body, snap) {
    const card = doc.createElement("div");
    card.className = "b-att failed";
    const question = doc.createElement("div");
    question.className = "q";
    question.textContent = t("failed.title");
    const hint = doc.createElement("div");
    hint.className = "hint";
    hint.textContent = snap.error || snap.taskTitle || "";
    const row = doc.createElement("div");
    row.className = "row";
    const retry = doc.createElement("button");
    retry.type = "button";
    retry.className = "primary";
    retry.textContent = t("failed.retry");
    retry.title = t("failed.retryTitle");
    retry.addEventListener("click", retryFailed);
    row.append(retry);
    card.append(question, hint, row);
    body.append(card);
  }

  function renderAttention(body, attention) {
    const card = doc.createElement("div");
    card.className = "b-att" + (isLocated(attention.id) ? " located" : "");
    card.dataset.attentionId = attention.id || "";
    const question = doc.createElement("div");
    question.className = "q";
    question.textContent = attention.question || t("attention.questionFallback");
    card.append(question);
    if (attention.complex) {
      const hint = doc.createElement("div");
      hint.className = "hint";
      hint.textContent = t("attention.complexHint");
      const row = doc.createElement("div");
      row.className = "row";
      const back = doc.createElement("button");
      back.type = "button";
      back.className = "primary";
      back.textContent = t("attention.complexButton");
      back.addEventListener("click", () => openFullChat({
        reason: "complex-attention",
        sessionId: currentSessionId(),
        attentionId: attention.id,
      }, "complex-attention"));
      row.append(back);
      card.append(hint, row);
      body.append(card);
      return;
    }
    if (attention.options.length > 0) {
      const row = doc.createElement("div");
      row.className = "row";
      for (const option of attention.options) {
        const button = doc.createElement("button");
        button.type = "button";
        button.textContent = option.label;
        button.disabled = Boolean(state.respondPendingId);
        button.addEventListener("click", () => submitAnswer(option.value, attention));
        row.append(button);
      }
      card.append(row);
    }
    const textarea = doc.createElement("textarea");
    textarea.rows = 2;
    textarea.placeholder = t("attention.placeholder");
    textarea.setAttribute("aria-label", t("attention.aria"));
    textarea.value = state.answerDrafts[attention.id] || "";
    textarea.addEventListener("input", () => {
      state.answerDrafts[attention.id] = textarea.value;
    });
    const row = doc.createElement("div");
    row.className = "row";
    const submit = doc.createElement("button");
    submit.type = "button";
    submit.className = "primary";
    submit.textContent = t("attention.submit");
    submit.disabled = Boolean(state.respondPendingId);
    submit.addEventListener("click", () => submitAnswer(textarea.value, attention));
    row.append(submit);
    card.append(textarea, row);
    body.append(card);
  }

  function renderWaitingFallback(body) {
    const card = doc.createElement("div");
    card.className = "b-att";
    const hint = doc.createElement("div");
    hint.className = "hint";
    hint.textContent = t("attention.waiting");
    const row = doc.createElement("div");
    row.className = "row";
    const back = doc.createElement("button");
    back.type = "button";
    back.className = "primary";
    back.textContent = t("attention.complexButton");
    back.addEventListener("click", () => openFullChat({
      reason: "waiting-user",
      sessionId: currentSessionId(),
    }, "waiting-user"));
    row.append(back);
    card.append(hint, row);
    body.append(card);
  }

  function renderAttachments() {
    const strip = $("b-attach-strip");
    if (!strip) return;
    const list = currentAttachments();
    strip.textContent = "";
    strip.hidden = list.length === 0;
    list.forEach((attachment, index) => {
      const chip = doc.createElement("button");
      chip.type = "button";
      chip.className = "b-chip";
      chip.title = t("attach.remove", { name: attachment.name });
      chip.setAttribute("aria-label", t("attach.remove", { name: attachment.name }));
      if (attachment.dataUrl) {
        const img = doc.createElement("img");
        img.src = attachment.dataUrl;
        img.alt = "";
        img.setAttribute("aria-hidden", "true");
        chip.append(img);
      }
      const name = doc.createElement("span");
      name.className = "chip-name";
      name.textContent = `📎 ${attachment.name}`;
      const close = doc.createElement("span");
      close.setAttribute("aria-hidden", "true");
      close.textContent = "✕";
      chip.append(name, close);
      chip.addEventListener("click", () => {
        const current = currentAttachments();
        current.splice(index, 1);
        renderAttachments();
        renderFooterState();
        syncComposerState();
      });
      strip.append(chip);
    });
  }

  function renderFooterState() {
    if (state.role !== "popover") return;
    const input = $("b-input");
    const send = $("b-send");
    const stop = $("b-stop");
    const plus = $("b-plus");
    const snap = state.snap;
    if (input) resizeInput();
    if (plus) {
      plus.disabled = state.filePickerOpen;
      plus.title = t("btn.addImage");
      plus.setAttribute("aria-label", t("btn.addImage"));
    }
    if (send) {
      const hasContent = Boolean((input && input.value || "").trim()) || currentAttachments().length > 0;
      send.disabled = state.sendPending || !hasContent;
      send.textContent = "↑";
      send.title = t("btn.sendTitle");
      send.setAttribute("aria-label", t("btn.send"));
    }
    if (stop) {
      const canStop = snap.state === "running" || snap.state === "thinking" || snap.state === "queued" || snap.running;
      stop.hidden = !canStop;
      stop.disabled = state.stopPending;
      stop.title = t("btn.stopTitle");
      stop.setAttribute("aria-label", t("btn.stop"));
    }
  }

  function renderError() {
    const node = $("b-error");
    if (node) {
      node.hidden = !state.error;
      node.textContent = state.error || "";
      node.setAttribute("role", "alert");
    }
    const live = $("icon-live");
    if (live) live.textContent = state.error || "";
    const button = $("pet-button");
    if (button) {
      button.title = state.error ? `${t("icon.title")} — ${state.error}` : t("icon.title");
    }
  }

  function renderMenu() {
    const menu = $("pet-menu");
    if (!menu) return;
    const visible = state.menuOpen && state.role === "popover";
    menu.hidden = !visible;
    const menuButton = $("b-menu");
    if (menuButton) menuButton.setAttribute("aria-expanded", String(Boolean(state.menuOpen)));
    const labels = { restore: "menu.restore", chat: "menu.chat", dnd: "menu.dnd", exit: "menu.exit" };
    menu.querySelectorAll("button[data-action]").forEach((button) => {
      const action = button.dataset.action;
      button.textContent = "";
      const text = doc.createElement("span");
      text.textContent = t(labels[action] || action);
      button.append(text);
      if (action === "dnd") {
        const check = doc.createElement("span");
        check.className = "chk";
        check.textContent = t(state.dnd ? "menu.on" : "menu.off");
        button.append(check);
        button.setAttribute("aria-checked", String(Boolean(state.dnd)));
      }
    });
    if (!visible) return;
    const width = menu.offsetWidth || 168;
    const height = menu.offsetHeight || 140;
    let left = 8;
    let top = 8;
    if (state.menuAnchor && Number.isFinite(Number(state.menuAnchor.x))) {
      left = Number(state.menuAnchor.x);
      top = Number(state.menuAnchor.y);
    } else if (menuButton) {
      const rect = menuButton.getBoundingClientRect();
      left = rect.right - width;
      top = rect.bottom + 4;
    }
    left = Math.min(Math.max(4, left), Math.max(4, window.innerWidth - width - 4));
    top = Math.min(Math.max(4, top), Math.max(4, window.innerHeight - height - 4));
    menu.style.left = `${Math.round(left)}px`;
    menu.style.top = `${Math.round(top)}px`;
  }

  // ---------------------------------------------------------------------------
  // 用户操作 / 桥接调用
  // ---------------------------------------------------------------------------

  async function setExpanded(next, reason) {
    const value = Boolean(next);
    if (state.expanded === value) return;
    const previous = state.expanded;
    state.expanded = value;
    state.pendingExpandedUntil = Date.now() + 700;
    if (!value) {
      blurArbiter?.cancel();
      if (state.filePickerOpen && state.filePickerSource === "fallback") {
        state.filePickerOpen = false;
        state.filePickerSource = "";
        syncFileDialog(false);
      }
      if (state.menuOpen) closeMenu(false);
    }
    renderAll();
    try {
      await bridge.setExpanded(value);
      clearError();
      state.pendingExpandedUntil = Date.now() + 300;
      void reason;
    } catch (error) {
      state.expanded = previous;
      state.pendingExpandedUntil = 0;
      setError(errorMessage(error, "setExpanded"));
      renderAll();
    }
  }

  async function togglePin() {
    const previous = state.pinned;
    const next = !previous;
    state.pinned = next;
    state.pendingPinnedUntil = Date.now() + 800;
    renderAll();
    try {
      await bridge.setPinned(next);
      clearError();
    } catch (error) {
      state.pinned = previous;
      state.pendingPinnedUntil = 0;
      setError(errorMessage(error, "setPinned"));
      renderAll();
    }
  }

  async function toggleDnd() {
    const previous = state.dnd;
    const next = !previous;
    state.dnd = next;
    state.pendingDndUntil = Date.now() + 800;
    renderAll();
    try {
      await bridge.setDnd(next);
      clearError();
    } catch (error) {
      state.dnd = previous;
      state.pendingDndUntil = 0;
      setError(error && error.code === "PET_BRIDGE_UNAVAILABLE"
        ? t("error.dndUnavailable", { method: error.method || "setDnd" })
        : errorMessage(error, "setDnd"));
      renderAll();
    }
  }

  async function expandOrRestore(reason) {
    await restoreFullChat(reason);
  }

  async function restoreFullChat(reason) {
    return openFullChat({
      reason: reason || "explicit",
      sessionId: currentSessionId(),
    }, reason || "restore");
  }

  async function openFullChat(payload, fallbackReason) {
    if (state.restoring) return;
    state.restoring = true;
    blurArbiter?.cancel();
    if (state.menuOpen) {
      state.menuOpen = false;
      state.menuAnchor = null;
      renderMenu();
    }
    try {
      await bridge.openFullChat(payload);
      clearError();
    } catch (error) {
      if (error && error.code === "PET_BRIDGE_UNAVAILABLE") {
        try {
          await bridge.exit(fallbackReason || "restore");
          clearError();
        } catch (second) {
          setError(errorMessage(second, "exit"));
        }
      } else {
        setError(errorMessage(error, "openFullChat"));
      }
    } finally {
      state.restoring = false;
      if (state.role === "popover") renderAll();
    }
  }

  async function exitPet(reason) {
    if (state.restoring) return;
    state.restoring = true;
    blurArbiter?.cancel();
    state.menuOpen = false;
    try {
      await bridge.exit(reason || "menu");
      clearError();
    } catch (error) {
      setError(errorMessage(error, "exit"));
    } finally {
      state.restoring = false;
      renderAll();
    }
  }

  function openToolDetail(message) {
    openFullChat({
      reason: "tool-detail",
      sessionId: currentSessionId(),
      messageId: message.id,
      toolCallId: message.tool?.callId || message.id,
    }, "tool-detail");
  }

  function resizeInput() {
    const input = $("b-input");
    if (!input) return;
    input.style.height = "auto";
    const height = Math.min(76, Math.max(36, input.scrollHeight || 36));
    input.style.height = `${height}px`;
  }

  function focusComposerSoon() {
    if (state.role !== "popover") return;
    setTimeout(() => {
      if (state.menuOpen || state.restoring) return;
      const attentionArea = $("b-body")?.querySelector(".b-att textarea");
      const target = attentionArea || $("b-input");
      if (target && typeof target.focus === "function") target.focus();
    }, 0);
  }

  async function sendPrompt() {
    if (state.sendPending) return;
    const input = $("b-input");
    const text = input ? input.value : "";
    const attachments = currentAttachments().slice();
    const payload = U.buildPromptPayload(text, attachments, state.snap);
    if (!payload) {
      setError(t("error.noPrompt"));
      return;
    }
    state.sendPending = true;
    renderFooterState();
    try {
      await bridge.prompt(payload.text, payload.images, payload.context);
      clearError();
      if (input) {
        input.value = "";
        resizeInput();
      }
      state.drafts[currentSessionId()] = "";
      state.attachments[currentSessionId()] = [];
      syncComposerState();
      renderAll();
      await refreshSnapshot();
    } catch (error) {
      setError(errorMessage(error, "prompt"));
    } finally {
      state.sendPending = false;
      renderFooterState();
      renderPopover();
    }
  }

  async function stopTask() {
    if (state.stopPending) return;
    state.stopPending = true;
    renderFooterState();
    try {
      await bridge.abort(U.buildContext(state.snap));
      clearError();
      await refreshSnapshot();
    } catch (error) {
      setError(errorMessage(error, "abort"));
    } finally {
      state.stopPending = false;
      renderFooterState();
      renderPopover();
    }
  }

  async function submitAnswer(answer, attention) {
    const value = String(answer ?? "").trim();
    if (!value) {
      setError(t("error.noAnswer"));
      return;
    }
    if (state.respondPendingId) return;
    state.respondPendingId = attention.id || "pending";
    renderPopover();
    try {
      await bridge.respond(U.buildRespondRequest(state.snap, value));
      if (attention.id) delete state.answerDrafts[attention.id];
      clearError();
      await refreshSnapshot();
    } catch (error) {
      setError(errorMessage(error, "respond"));
    } finally {
      state.respondPendingId = null;
      renderPopover();
    }
  }

  async function retryFailed() {
    const context = U.buildContext(state.snap);
    try {
      if (bridge.available("retry")) {
        await bridge.retry(context);
      } else {
        const text = state.snap.lastUserPrompt;
        if (!text) {
          setError(t("error.retryUnavailable"));
          return;
        }
        await bridge.prompt(text, [], context);
      }
      clearError();
      await refreshSnapshot();
    } catch (error) {
      setError(errorMessage(error, "retry"));
    }
  }

  async function steerQueued(item) {
    if (state.steerPendingId) return;
    state.steerPendingId = item.id;
    renderPopover();
    try {
      await bridge.queuedInput(item.id, "steer", U.buildContext(state.snap));
      clearError();
      await refreshSnapshot();
    } catch (error) {
      setError(errorMessage(error, "queuedInput"));
    } finally {
      state.steerPendingId = null;
      renderPopover();
    }
  }

  async function switchSession(sessionId) {
    if (!sessionId || sessionId === currentSessionId()) return;
    try {
      await bridge.switchSession(sessionId);
      clearError();
      await refreshSnapshot();
    } catch (error) {
      setError(error && error.code === "PET_BRIDGE_UNAVAILABLE"
        ? t("error.switchUnavailable", { method: error.method || "switchSession" })
        : errorMessage(error, "switchSession"));
      renderPopover();
    }
  }

  async function dismissOnboarding() {
    const version = state.snap.onboardingVersion;
    state.seenVersion = Math.max(state.seenVersion, version);
    renderAll();
    try {
      await bridge.confirmOnboarding(version);
      clearError();
    } catch (error) {
      setError(error && error.code === "PET_BRIDGE_UNAVAILABLE"
        ? t("error.onboardingUnavailable", { method: error.method || "confirmOnboarding" })
        : errorMessage(error, "confirmOnboarding"));
    }
  }

  async function openNotification(notification) {
    if (!notification) return;
    latchNotificationNav();
    if (notification.stale) {
      state.dismissed.add(notification.id);
      renderAll();
      return;
    }
    try {
      if (bridge.available("activateNotification")) {
        await bridge.activateNotification(notification);
        clearError();
        return;
      }
      if (notification.sessionId && notification.sessionId !== currentSessionId() && bridge.available("switchSession")) {
        await bridge.switchSession(notification.sessionId);
        await bridge.setExpanded(true);
        clearError();
        await refreshSnapshot();
        return;
      }
      await bridge.openFullChat({
        reason: "notification",
        sessionId: notification.sessionId,
        targetId: notification.targetId,
        taskId: notification.taskId,
        notificationId: notification.id,
      });
      clearError();
    } catch (error) {
      setError(error && error.code === "PET_BRIDGE_UNAVAILABLE"
        ? t("error.notificationUnavailable", { method: error.method || "activateNotification" })
        : errorMessage(error, "activateNotification"));
    }
  }

  async function dismissNotification(notification) {
    if (!notification) return;
    state.dismissed.add(notification.id);
    renderAll();
    if (bridge.available("dismissNotification")) {
      try {
        await bridge.dismissNotification(notification.id);
      } catch (error) {
        setError(errorMessage(error, "dismissNotification"));
      }
    }
  }

  function readFileAsDataUrl(file) {
    return new Promise((resolve, reject) => {
      const reader = new FileReader();
      reader.onload = () => resolve(String(reader.result || ""));
      reader.onerror = () => reject(reader.error || new Error("read failed"));
      reader.readAsDataURL(file);
    });
  }

  function openFallbackPicker() {
    if (state.filePickerOpen) return;
    if (currentAttachments().length >= U.MAX_ATTACHMENTS) {
      setError(t("error.imageLimit"));
      renderFooterState();
      return;
    }
    const input = $("b-file");
    if (!input || typeof input.click !== "function") {
      setError(t("error.imagePickFailed", { message: "HTML file input unavailable" }));
      renderAll();
      return;
    }
    state.filePickerOpen = true;
    state.filePickerSource = "fallback";
    syncFileDialog(true);
    renderFooterState();
    input.value = "";
    try {
      input.click();
    } catch (error) {
      state.filePickerOpen = false;
      state.filePickerSource = "";
      syncFileDialog(false);
      setError(t("error.imagePickFailed", { message: error && error.message ? error.message : String(error ?? "") }));
      renderAll();
    }
  }

  async function chooseImage() {
    if (state.filePickerOpen) return;
    if (currentAttachments().length >= U.MAX_ATTACHMENTS) {
      setError(t("error.imageLimit"));
      renderFooterState();
      return;
    }
    state.filePickerOpen = true;
    state.filePickerSource = "native";
    renderFooterState();
    let fallback = false;
    try {
      const outcome = await U.pickNativeImages({
        pickImages: () => bridge.pickImages(),
        existingCount: currentAttachments().length,
        maxAttachments: U.MAX_ATTACHMENTS,
      });
      if (outcome.status === "selected") {
        const { overflow } = addPendingAttachments(outcome.attachments);
        if (overflow > 0 || outcome.overflow > 0) setError(t("error.imageLimit"));
        else if (outcome.invalid > 0 && outcome.attachments.length === 0) setError(t("error.imageFormat"));
        else clearError();
      } else if (outcome.status === "limit") {
        setError(t("error.imageLimit"));
      } else if (outcome.status === "fallback") {
        fallback = true;
      } else if (outcome.status === "error") {
        const message = outcome.error && outcome.error.message ? outcome.error.message : String(outcome.error ?? "");
        setError(t("error.imagePickFailed", { message }));
      }
    } catch (error) {
      setError(t("error.imagePickFailed", { message: error && error.message ? error.message : String(error ?? "") }));
    } finally {
      if (state.filePickerSource === "native") {
        state.filePickerOpen = false;
        state.filePickerSource = "";
      }
      syncComposerState();
      renderAll();
    }
    if (fallback) openFallbackPicker();
  }

  async function handleFiles(fileList) {
    const files = Array.from(fileList || []);
    const items = [];
    let overflow = 0;
    for (const file of files) {
      if (!U.isImageFile(file)) continue;
      if (currentAttachments().length + items.length >= U.MAX_ATTACHMENTS) {
        overflow += 1;
        continue;
      }
      try {
        const dataUrl = await readFileAsDataUrl(file);
        items.push(U.dataUrlToAttachment(dataUrl, file.name, file.type));
      } catch {
        setError(t("error.imageRead", { name: file.name }));
      }
    }
    const result = addPendingAttachments(items);
    if (result.overflow > 0 || overflow > 0) setError(t("error.imageLimit"));
    syncComposerState();
    renderAll();
  }

  // ---------------------------------------------------------------------------
  // 菜单
  // ---------------------------------------------------------------------------

  function openMenu(anchor, viaKeyboard) {
    if (state.role !== "popover") return;
    state.menuOpen = true;
    state.menuAnchor = anchor && typeof anchor === "object" ? anchor : null;
    renderAll();
    bridge.setMenuState(true).catch((error) => setError(errorMessage(error, "setMenuState")));
    const menu = $("pet-menu");
    const first = menu?.querySelector("button");
    if (first) first.focus();
    void viaKeyboard;
  }

  function closeMenu(notify) {
    if (!state.menuOpen) return;
    state.menuOpen = false;
    state.menuAnchor = null;
    renderMenu();
    if (notify !== false) bridge.setMenuState(false).catch(() => {});
  }

  async function requestNativeMenu(x, y, viaKeyboard) {
    state.menuOpen = true;
    renderIcon();
    try {
      await bridge.setMenuState(true);
    } catch (error) {
      setError(errorMessage(error, "setMenuState"));
    }
    try {
      if (bridge.available("requestMenu")) {
        await bridge.requestMenu({ x, y, viaKeyboard: Boolean(viaKeyboard) });
        return;
      }
      // 主进程仅提供 setMenuState 时:已调用 setMenuState(true),由主进程按原生菜单语义处理；
      // 短时间内无动作则复位本地状态,避免永久抑制失焦。
      if (state.menuNativeTimer != null) clearTimeout(state.menuNativeTimer);
      state.menuNativeTimer = setTimeout(() => {
        state.menuNativeTimer = null;
        state.menuOpen = false;
        renderIcon();
      }, 5000);
    } catch (error) {
      state.menuOpen = false;
      renderIcon();
      bridge.setMenuState(false).catch(() => {});
      setError(t("error.menuUnavailable", { method: error?.method || "requestMenu" }));
    }
  }

  // ---------------------------------------------------------------------------
  // 手势与事件绑定
  // ---------------------------------------------------------------------------

  let gesture = null;
  let blurArbiter = null;

  function bindIconGestures() {
    const button = $("pet-button");
    if (!button) return;
    gesture = U.createGestureController({
      now: () => performance.now(),
      setTimeoutFn: (fn, ms) => setTimeout(fn, ms),
      clearTimeoutFn: (id) => clearTimeout(id),
      requestAnimationFrame: (cb) => requestAnimationFrame(cb),
      cancelAnimationFrame: (id) => cancelAnimationFrame(id),
      onSingleClick: () => {
        if (state.role === "icon") setExpanded(!state.expanded, "single-click");
      },
      onDoubleClick: () => {
        if (state.role === "icon") restoreFullChat("double-click");
      },
      onDragStart: (info) => {
        state.dragging = true;
        state.dragTotal = { dx: 0, dy: 0 };
        state.dragErrorShown = false;
        button.classList.add("dragging");
        button.dataset.dragOffset = `${Math.round(info.offsetX)},${Math.round(info.offsetY)}`;
        renderIcon();
        bridge.dragStart().catch((error) => {
          if (!state.dragErrorShown) {
            state.dragErrorShown = true;
            setError(errorMessage(error, "dragStart"));
          }
        });
      },
      onDragMove: (info) => {
        state.dragTotal = { dx: info.totalDx, dy: info.totalDy };
        if (info.frameDx === 0 && info.frameDy === 0) return;
        bridge.dragMove(info.frameDx, info.frameDy).catch((error) => {
          if (!state.dragErrorShown) {
            state.dragErrorShown = true;
            setError(errorMessage(error, "dragMove"));
          }
        });
      },
      onDragEnd: (info) => {
        state.dragging = false;
        state.dragTotal = null;
        button.classList.remove("dragging");
        delete button.dataset.dragOffset;
        renderIcon();
        bridge.dragEnd(info.totalDx, info.totalDy, state.snap).catch((error) => {
          setError(errorMessage(error, "dragEnd"));
        });
      },
      onDragCancel: (info) => {
        state.dragging = false;
        state.dragTotal = null;
        button.classList.remove("dragging");
        delete button.dataset.dragOffset;
        renderIcon();
        bridge.dragCancel(info.sentDx, info.sentDy).catch(() => {});
      },
    });

    button.addEventListener("pointerdown", (event) => {
      if (event.button !== 0) return;
      state.menuOpen = false;
      event.preventDefault();
      try {
        button.setPointerCapture(event.pointerId);
      } catch { /* pointer capture optional in synthetic events */ }
      const rect = button.getBoundingClientRect();
      gesture.pointerDown(event.pointerId, event.clientX, event.clientY, {
        button: event.button,
        offsetX: event.clientX - rect.left,
        offsetY: event.clientY - rect.top,
      });
    });
    button.addEventListener("pointermove", (event) => {
      gesture.pointerMove(event.pointerId, event.clientX, event.clientY);
      const visual = button.dataset.state || "idle";
      if (!state.dragging && !state.dnd && !isReducedMotion() && (visual === "idle" || visual === "waiting")) {
        const rect = button.getBoundingClientRect();
        const gaze = U.computeDeskGazeOffset(
          event.clientX - rect.left,
          event.clientY - rect.top,
          rect.width || U.PET_ICON_WIDTH,
          rect.height || U.PET_ICON_HEIGHT,
        );
        button.style.setProperty("--gaze-x", `${gaze.x}px`);
        button.style.setProperty("--gaze-y", `${gaze.y}px`);
      }
    });
    button.addEventListener("pointerleave", () => {
      resetDeskGaze(button);
    });
    button.addEventListener("pointerup", (event) => {
      gesture.pointerUp(event.pointerId, event.clientX, event.clientY);
      try {
        button.releasePointerCapture(event.pointerId);
      } catch { /* ignore */ }
    });
    button.addEventListener("pointercancel", (event) => {
      gesture.pointerCancel(event.pointerId);
      try {
        button.releasePointerCapture(event.pointerId);
      } catch { /* ignore */ }
    });
    button.addEventListener("click", (event) => {
      if (event.detail === 0) {
        event.preventDefault();
        setExpanded(!state.expanded, "keyboard");
      }
    });
    button.addEventListener("keydown", (event) => {
      if (event.key === "Enter" || event.key === " ") {
        event.preventDefault();
        setExpanded(!state.expanded, "keyboard");
      } else if (event.key === "Escape" && state.expanded) {
        event.preventDefault();
        setExpanded(false, "escape");
      } else if (event.key === "ContextMenu" || (event.shiftKey && event.key === "F10")) {
        event.preventDefault();
        const rect = button.getBoundingClientRect();
        requestNativeMenu(rect.left + rect.width / 2, rect.top + rect.height / 2, true);
      }
    });
    button.addEventListener("contextmenu", (event) => {
      event.preventDefault();
      requestNativeMenu(event.clientX, event.clientY, false);
    });
  }

  function bindPopoverEvents() {
    const expand = $("b-expand");
    expand?.addEventListener("click", () => expandOrRestore("expand-button"));
    $("b-close")?.addEventListener("click", () => setExpanded(false, "close-button"));
    $("b-pin")?.addEventListener("click", togglePin);
    $("b-dnd")?.addEventListener("click", toggleDnd);
    $("b-onb-ack")?.addEventListener("click", dismissOnboarding);
    $("b-plus")?.addEventListener("click", chooseImage);
    $("b-send")?.addEventListener("click", sendPrompt);
    $("b-stop")?.addEventListener("click", stopTask);

    const file = $("b-file");
    file?.addEventListener("change", () => {
      if (state.filePickerSource === "fallback") {
        state.filePickerOpen = false;
        state.filePickerSource = "";
      }
      syncFileDialog(false);
      handleFiles(file.files);
    });

    const input = $("b-input");
    if (input) {
      input.addEventListener("input", () => {
        state.drafts[currentSessionId()] = input.value;
        resizeInput();
        renderFooterState();
        syncComposerState();
      });
      input.addEventListener("keydown", (event) => {
        if (event.key === "Enter" && !event.shiftKey && !event.isComposing && !event.ctrlKey && !event.metaKey) {
          event.preventDefault();
          sendPrompt();
        }
      });
    }

    const switcher = $("b-session-switch");
    switcher?.addEventListener("change", () => switchSession(switcher.value));

    const menuButton = $("b-menu");
    menuButton?.addEventListener("click", () => {
      if (state.menuOpen) closeMenu(true);
      else openMenu(null, false);
    });

    const menu = $("pet-menu");
    menu?.addEventListener("click", (event) => {
      const eventTarget = /** @type {any} */ (event.target);
      const button = eventTarget && eventTarget.closest ? eventTarget.closest("button[data-action]") : null;
      if (!button) return;
      const action = button.dataset.action;
      closeMenu(true);
      if (action === "restore") restoreFullChat("menu");
      else if (action === "chat") setExpanded(true, "menu");
      else if (action === "dnd") toggleDnd();
      else if (action === "exit") exitPet("menu");
    });
    menu?.addEventListener("keydown", (event) => {
      const items = Array.from(menu.querySelectorAll("button[data-action]"));
      const index = items.indexOf(doc.activeElement);
      if (event.key === "ArrowDown" || event.key === "ArrowUp") {
        event.preventDefault();
        if (items.length === 0) return;
        const delta = event.key === "ArrowDown" ? 1 : -1;
        const next = items[(index + delta + items.length) % items.length];
        next.focus();
      } else if (event.key === "Escape") {
        event.preventDefault();
        event.stopPropagation();
        closeMenu(true);
        menuButton?.focus();
      }
    });

    const popover = $("popover");
    popover?.addEventListener("contextmenu", (event) => {
      const target = /** @type {any} */ (event.target);
      if (target && target.closest && target.closest("input, textarea")) return;
      event.preventDefault();
      openMenu({ x: event.clientX, y: event.clientY }, false);
    });

    doc.addEventListener("pointerdown", (event) => {
      if (!state.menuOpen) return;
      const target = /** @type {any} */ (event.target);
      if (target && target.closest && (target.closest("#pet-menu") || target.closest("#b-menu"))) return;
      closeMenu(true);
    });

    doc.addEventListener("keydown", (event) => {
      if (event.key !== "Escape") return;
      if (state.menuOpen) {
        event.preventDefault();
        closeMenu(true);
        menuButton?.focus();
        return;
      }
      if (state.expanded) {
        event.preventDefault();
        setExpanded(false, "escape");
      }
    });
  }

  function bindBlur() {
    if (state.role !== "popover") return;
    blurArbiter = U.createBlurCloseArbiter({
      delayMs: U.GESTURE.BLUR_DELAY_MS,
      shouldHold: () => U.shouldHoldBubbleOnBlur({
        pinned: state.pinned,
        draft: currentDraft(),
        attachments: currentAttachments(),
        running: state.snap.running || state.snap.state === "running" || state.snap.state === "thinking",
        waiting: state.snap.waiting || state.snap.state === "waiting" || Boolean(state.snap.attention),
        filePickerOpen: state.filePickerOpen,
        menuOpen: state.menuOpen,
        notificationNav: state.notificationNav,
        restoring: state.restoring,
      }),
      onClose: () => {
        if (state.role === "popover" && state.expanded) setExpanded(false, "blur");
      },
    });
    window.addEventListener("blur", () => {
      if (state.expanded) blurArbiter.schedule();
    });
    window.addEventListener("focus", () => {
      blurArbiter.cancel();
      if (state.filePickerOpen && state.filePickerSource === "fallback") {
        state.filePickerOpen = false;
        state.filePickerSource = "";
        syncFileDialog(false);
        renderFooterState();
      }
    });
  }

  function bindGlobalKeyboard() {
    doc.addEventListener("keydown", (event) => {
      if (event.key === "Escape" && state.role === "icon" && state.expanded) {
        event.preventDefault();
        setExpanded(false, "escape");
      }
    });
  }

  function bindMotion() {
    if (!motionQuery) return;
    const listener = () => {
      applyMotion();
      renderIcon();
    };
    if (typeof motionQuery.addEventListener === "function") motionQuery.addEventListener("change", listener);
    else if (typeof motionQuery.addListener === "function") motionQuery.addListener(listener);
  }

  function subscribeEvents() {
    try {
      let result;
      try {
        result = bridge.subscribe(onEvent);
      } catch (error) {
        throw error;
      }
      if (result && typeof result.then === "function") {
        result.then((value) => {
          state.unsubscribe = typeof value === "function" ? value : () => {};
        }).catch((error) => setError(errorMessage(error, "subscribe")));
      } else {
        state.unsubscribe = typeof result === "function" ? result : () => {};
      }
    } catch (error) {
      setError(errorMessage(error, "subscribe"));
    }
  }

  async function init() {
    doc.documentElement.lang = state.locale;
    doc.documentElement.dataset.locale = state.locale;
    const iconView = $("icon-view");
    const popoverView = $("popover-view");
    if (iconView) iconView.hidden = state.role !== "icon";
    if (popoverView) popoverView.hidden = state.role !== "popover";
    applyStaticText();
    bindIconGestures();
    if (state.role === "popover") bindPopoverEvents();
    bindGlobalKeyboard();
    bindBlur();
    bindMotion();
    applyMotion();
    renderAll();
    state.initialized = true;
    try {
      const response = await bridge.snapshot();
      const raw = normalizeSnapshotResponse(response);
      if (raw) applyRawSnapshot(raw);
      clearError();
    } catch (error) {
      setError(errorMessage(error, "snapshot"));
    }
    subscribeEvents();
    if (state.role === "popover") {
      renderAll();
      syncComposerState();
      if (state.expanded) focusComposerSoon();
      state.wasExpanded = state.expanded;
    }
  }

  if (doc.readyState === "loading") doc.addEventListener("DOMContentLoaded", init, { once: true });
  else init();
})();
