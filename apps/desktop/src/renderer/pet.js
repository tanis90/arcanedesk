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
  const SVG_NS = "http://www.w3.org/2000/svg";

  /**
   * @param {string} tag
   * @param {Record<string, string | number>} attrs
   */
  function svgNode(tag, attrs) {
    const node = doc.createElementNS(SVG_NS, tag);
    for (const [name, value] of Object.entries(attrs)) node.setAttribute(name, String(value));
    return node;
  }

  /**
   * 纯 DOM 构建的内联 SVG 图标工厂（不用 HTML 字符串拼接）。
   * @param {string} kind
   * @param {string} [className]
   */
  function svgIcon(kind, className = "pet-ico") {
    const isScroll = kind === "emptyScroll";
    const svg = doc.createElementNS(SVG_NS, "svg");
    svg.setAttribute("viewBox", isScroll ? "0 0 28 28" : "0 0 16 16");
    if (isScroll) {
      svg.setAttribute("width", "28");
      svg.setAttribute("height", "28");
    }
    if (className) svg.setAttribute("class", className);
    svg.setAttribute("aria-hidden", "true");
    svg.setAttribute("focusable", "false");
    const strokeBase = {
      fill: "none",
      stroke: "currentColor",
      "stroke-linecap": "round",
      "stroke-linejoin": "round",
    };
    const add = (/** @type {string} */ tag, /** @type {Record<string, string | number>} */ attrs) => {
      const node = svgNode(tag, attrs);
      svg.append(node);
      return node;
    };
    if (kind === "expand") {
      add("path", { ...strokeBase, "stroke-width": 1.5, d: "M9.5 2.5 H13.5 V6.5 M13.2 2.8 L8.8 7.2 M6.5 13.5 H2.5 V9.5 M2.8 13.2 L7.2 8.8" });
    } else if (kind === "close") {
      add("path", { ...strokeBase, "stroke-width": 1.6, d: "M4.2 4.2 L11.8 11.8 M11.8 4.2 L4.2 11.8" });
    } else if (kind === "send") {
      add("path", { ...strokeBase, "stroke-width": 1.7, d: "M8 12.5 V3.8 M4.5 7.2 L8 3.5 L11.5 7.2" });
    } else if (kind === "retry") {
      add("path", { ...strokeBase, "stroke-width": 1.5, d: "M12.5 5.2 A4.8 4.8 0 1 0 12.8 9.8 M12.6 2.6 V5.5 H9.7" });
    } else if (kind === "chevRight") {
      add("path", { ...strokeBase, "stroke-width": 1.7, d: "M6 4.2 L10 8 L6 11.8" });
    } else if (kind === "spark") {
      add("path", { d: "M8 2.2 L9.4 6.6 L13.8 8 L9.4 9.4 L8 13.8 L6.6 9.4 L2.2 8 L6.6 6.6 Z", fill: "currentColor" });
    } else if (kind === "alert") {
      add("circle", { ...strokeBase, "stroke-width": 1.5, cx: 8, cy: 8, r: 5.8 });
      add("path", { ...strokeBase, "stroke-width": 1.5, d: "M8 5.2 V8.5" });
      add("circle", { cx: 8, cy: 11, r: 0.7, fill: "currentColor", stroke: "none" });
    } else if (kind === "image") {
      add("rect", { ...strokeBase, "stroke-width": 1.5, x: 2.4, y: 3.2, width: 11.2, height: 9.6, rx: 1.8 });
      add("circle", { ...strokeBase, "stroke-width": 1.5, cx: 5.8, cy: 6.4, r: 1 });
      add("path", { ...strokeBase, "stroke-width": 1.5, d: "M3.2 11.4 L6.8 8.2 L9.4 10.4 L11.2 8.8 L13 10.8" });
    } else if (kind === "emptyScroll") {
      add("path", {
        fill: "none",
        stroke: "currentColor",
        "stroke-width": 1.35,
        "stroke-linecap": "round",
        "stroke-linejoin": "round",
        d: "M6.5 8.5 A2.5 2.5 0 0 1 9 6 H20.5 A2.5 2.5 0 0 1 20.5 11 H9 A2.5 2.5 0 0 1 6.5 8.5 Z M9 11 V19.5 A2.5 2.5 0 0 0 11.5 22 H20.5 A2.5 2.5 0 0 0 23 19.5 V9.5 M12.5 14.5 H19 M12.5 17.5 H17",
      });
    }
    return svg;
  }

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
    sessionListOpen: false,
    expandedToolIds: new Set(),
    expandedGroupKeys: new Set(),
    lastAnnouncedMsgKey: "",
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
    const setTitle = (id, titleKey, ariaKey) => {
      const node = $(id);
      if (!node) return;
      node.title = t(titleKey);
      if (ariaKey) node.setAttribute("aria-label", t(ariaKey));
    };
    setTitle("b-pin", "btn.pinTitle", "btn.pin");
    setTitle("b-dnd", "btn.dndTitle", "btn.dnd");
    setTitle("b-expand", "btn.expandTitle", "btn.expand");
    setTitle("b-close", "btn.close", "btn.close");
    setTitle("b-send", "btn.sendTitle", "btn.send");
    setTitle("b-stop", "btn.stopTitle", "btn.stop");
    setTitle("b-plus", "btn.addImage", "btn.addImage");
    setTitle("b-onb-ack", "onboarding.ack", "onboarding.ack");
    const input = $("b-input");
    if (input) {
      input.placeholder = t("input.placeholder");
      input.setAttribute("aria-label", t("input.aria"));
    }
    const sessionList = $("b-session-list");
    if (sessionList) sessionList.setAttribute("aria-label", t("session.switchAria"));
    const toasts = $("b-toasts");
    if (toasts) toasts.setAttribute("aria-label", t("toasts.aria"));
    const onboarding = $("b-onboarding");
    if (onboarding) {
      onboarding.setAttribute("aria-label", t("onboarding.text"));
      onboarding.title = t("onboarding.text");
    }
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
      state.sessionListOpen = false;
      state.expandedToolIds.clear();
      state.expandedGroupKeys.clear();
      state.lastAnnouncedMsgKey = "";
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
      if (state.role === "icon") renderIcon();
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
    const dot = $("b-status-dot");
    if (dot) {
      dot.dataset.tone = U.statusTone(shown);
      dot.dataset.degraded = String(isFoundryDegraded());
      dot.title = t(`state.${shown}`);
    }
    $("popover")?.setAttribute("data-pinned", String(Boolean(state.pinned)));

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
    }

    const aggregate = currentAggregate();
    renderToasts(aggregate);
    renderBody(aggregate);
    renderAttachments();
    renderFooterState();
    renderError();
  }

  function renderSessionHeader() {
    const snap = state.snap;
    const titleNode = $("b-session");
    const trigger = $("b-session-trigger");
    const list = $("b-session-list");
    const chev = $("b-session-chev");
    if (titleNode) titleNode.textContent = snap.sessionTitle || t("session.fallback");
    if (!trigger) return;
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
      trigger.dataset.switchable = "true";
      trigger.setAttribute("aria-expanded", String(Boolean(state.sessionListOpen)));
      trigger.title = t("session.selectTitle");
      trigger.setAttribute("aria-label", `${snap.sessionTitle || t("session.fallback")} — ${t("session.switchAria")}`);
      if (chev) chev.hidden = false;
      if (list) {
        list.hidden = !state.sessionListOpen;
        const sig = JSON.stringify([currentId, options.map((s) => [s.id, s.title || ""])]);
        if (list.dataset.sig !== sig) {
          list.textContent = "";
          for (const option of options) {
            const button = doc.createElement("button");
            button.type = "button";
            button.className = "b-session-opt";
            button.setAttribute("role", "option");
            button.dataset.sessionId = option.id;
            button.setAttribute("aria-selected", String(option.id === currentId));
            const dot = doc.createElement("span");
            dot.className = "opt-dot";
            const label = doc.createElement("span");
            label.className = "opt-label";
            label.textContent = option.title || option.id;
            button.append(dot, label);
            button.addEventListener("click", () => chooseSession(option.id));
            list.append(button);
          }
          list.dataset.sig = sig;
        }
      }
    } else {
      state.sessionListOpen = false;
      trigger.dataset.switchable = "false";
      trigger.setAttribute("aria-expanded", "false");
      trigger.removeAttribute("title");
      trigger.removeAttribute("aria-label");
      if (chev) chev.hidden = true;
      if (list) list.hidden = true;
    }
  }

  function chooseSession(sessionId) {
    state.sessionListOpen = false;
    renderSessionHeader();
    if (sessionId) switchSession(sessionId);
  }

  function translatedConnectionStatus(status) {
    const value = String(status || "").toLowerCase();
    if (/lost|crash|disconnect|closed|failed|error/.test(value)) return t("connection.lost");
    if (/recover|reconnect|restart|loading/.test(value)) return t("connection.recovering");
    if (/ok|ready|healthy|connected|open|alive/.test(value) || value === "") return t("connection.ok");
    return status;
  }

  function isFoundryDegraded() {
    const snap = state.snap;
    const status = String(snap.foundryStatus || "ok").toLowerCase();
    const healthy = status === "ok" || status === "ready" || status === "healthy" || status === "connected" || status === "open" || status === "";
    return !healthy || Boolean(snap.foundryError);
  }

  function renderFoundryStatus() {
    const node = $("foundry-status");
    if (!node) return;
    const snap = state.snap;
    const degraded = isFoundryDegraded();
    node.hidden = !degraded;
    if (degraded) {
      node.textContent = "";
      node.append(svgIcon("alert", "pet-ico-sm"));
      const text = doc.createElement("span");
      text.textContent = snap.foundryError || translatedConnectionStatus(snap.foundryStatus);
      node.append(text);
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
    if (notification.note) {
      const glyph = doc.createElement("span");
      glyph.className = "t-glyph";
      glyph.setAttribute("aria-hidden", "true");
      glyph.append(svgIcon("spark", "pet-ico-sm"));
      node.append(glyph);
    } else {
      const dot = doc.createElement("span");
      dot.className = "t-dot";
      dot.setAttribute("aria-hidden", "true");
      node.append(dot);
    }
    const main = doc.createElement("button");
    main.type = "button";
    main.className = "t-main";
    main.setAttribute("aria-label", `${notification.sessionTitle || t("toast.sessionDeleted")} · ${toastKindLabel(notification.kind)} · ${notification.title || ""}`);
    if (!notification.note) {
      const session = doc.createElement("span");
      session.className = "t-session";
      session.textContent = notification.sessionTitle || t("toast.sessionDeleted");
      main.append(session);
    }
    const title = doc.createElement("span");
    title.className = "t-title";
    title.textContent = notification.title || notification.summary || toastKindLabel(notification.kind);
    main.append(title);
    main.addEventListener("click", () => openNotification(notification));
    node.append(main);
    const dismiss = doc.createElement("button");
    dismiss.type = "button";
    dismiss.className = "t-x";
    dismiss.setAttribute("aria-label", t("toast.dismiss"));
    dismiss.append(svgIcon("close", "pet-ico-sm"));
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
    const visible = aggregate.visible.filter((n) => !state.dismissed.has(n.id)).slice(0, 3);
    box.textContent = "";
    box.hidden = visible.length === 0;
    for (const notification of visible) box.append(buildToastNode(notification));
  }

  function itemKeyOf(node) {
    const el = /** @type {any} */ (node);
    return el && el.dataset && el.dataset.itemKey ? String(el.dataset.itemKey) : "";
  }

  /**
   * 按 key/sig 复用已有节点，流式刷新时不销毁选区、滚动位置与输入焦点。
   * @param {HTMLElement} container
   * @param {Array<{ key: string, sig: string, build: () => HTMLElement, update?: (existing: HTMLElement) => void }>} descriptors
   */
  function reconcileChildren(container, descriptors) {
    /** @type {Map<string, HTMLElement>} */
    const existingMap = new Map();
    for (const child of Array.from(container.children)) {
      const key = itemKeyOf(child);
      if (key) existingMap.set(key, /** @type {HTMLElement} */ (child));
    }
    const keep = new Set(descriptors.map((desc) => desc.key));
    for (const child of Array.from(container.children)) {
      if (!keep.has(itemKeyOf(child))) child.remove();
    }
    let cursor = container.firstElementChild;
    for (const desc of descriptors) {
      const existing = existingMap.get(desc.key);
      let node;
      if (existing && existing.dataset.itemSig === desc.sig) {
        node = existing;
      } else if (existing && typeof desc.update === "function") {
        desc.update(existing);
        existing.dataset.itemSig = desc.sig;
        node = existing;
      } else {
        node = desc.build();
        node.dataset.itemKey = desc.key;
        node.dataset.itemSig = desc.sig;
        if (existing && existing.parentNode === container) {
          container.replaceChild(node, existing);
          cursor = node.nextElementSibling;
          continue;
        }
      }
      if (node !== cursor) container.insertBefore(node, cursor);
      else cursor = cursor.nextElementSibling;
    }
  }

  function buildDndSummary(rows) {
    const box = doc.createElement("div");
    box.className = "b-dnd-summary";
    for (const notification of rows) box.append(buildToastNode(notification));
    return box;
  }

  function renderAssistantMarkdown(node, text) {
    const md = /** @type {any} */ (globalThis).arcaneMd;
    if (md && typeof md.render === "function") md.render(node, text);
    else node.textContent = text;
    node.querySelectorAll("img.md-img").forEach((img) => {
      const src = img.getAttribute("src") || "";
      if (/^https?:\/\//i.test(src)) {
        const a = doc.createElement("a");
        a.href = src;
        a.target = "_blank";
        a.rel = "noopener noreferrer";
        a.textContent = img.getAttribute("alt") || src;
        img.replaceWith(a);
      }
    });
  }

  function buildMessageNode(message, isStreamingTail, located) {
    const node = doc.createElement("div");
    node.dataset.mid = message.id;
    if (!message.text && message.images && message.images.length > 0) {
      node.className = "b-msg " + message.role + (located ? " located" : "");
      const media = doc.createElement("span");
      media.className = "b-msg-media";
      media.append(svgIcon("image", "pet-ico-sm"), doc.createTextNode("×" + message.images.length));
      node.append(media);
    } else if (message.role === "assistant" && !isStreamingTail) {
      node.className = "b-msg assistant msg" + (located ? " located" : "");
      renderAssistantMarkdown(node, message.text || "");
    } else {
      node.className = "b-msg " + message.role + (located ? " located" : "");
      node.textContent = message.text || "";
    }
    return node;
  }

  function buildToolIoRow(arrow, text) {
    const row = doc.createElement("div");
    row.className = "tool-io-row";
    const marker = doc.createElement("span");
    marker.className = "tool-io-arrow";
    marker.setAttribute("aria-hidden", "true");
    marker.textContent = arrow;
    const pre = doc.createElement("pre");
    pre.textContent = text;
    row.append(marker, pre);
    return row;
  }

  function buildToolNote(message, isOpen, groupKey = "") {
    const tool = message.tool;
    const root = doc.createElement("div");
    root.className = "tool-note" + (isLocated(message.id) ? " located" : "");
    root.dataset.status = tool.status;
    root.dataset.mid = message.id;
    if (tool.hidden) root.dataset.hidden = "true";

    const row = doc.createElement("div");
    row.className = "tool-note-row";
    const head = doc.createElement("button");
    head.type = "button";
    head.className = "tool-note-head";
    head.setAttribute("aria-expanded", String(Boolean(isOpen)));
    head.setAttribute("aria-label", t("tool.expandAria", { name: tool.name }));
    const dot = doc.createElement("span");
    dot.className = "dot";
    const name = doc.createElement("span");
    name.className = "name";
    name.textContent = tool.name;
    const arg = doc.createElement("span");
    arg.className = "arg";
    arg.textContent = tool.arg || tool.output || "";
    head.append(dot, name, arg);
    head.addEventListener("click", () => {
      const parentGroup = root.closest("details.tool-group");
      if (parentGroup instanceof HTMLDetailsElement && parentGroup.open && groupKey) {
        state.expandedGroupKeys.add(groupKey);
      }
      if (state.expandedToolIds.has(message.id)) state.expandedToolIds.delete(message.id);
      else state.expandedToolIds.add(message.id);
      state.bodySig = "";
      renderBody(currentAggregate());
    });

    const locate = doc.createElement("button");
    locate.type = "button";
    locate.className = "tool-note-locate";
    locate.title = t("tool.locateTitle");
    locate.setAttribute("aria-label", `${t("tool.locateTitle")}: ${tool.name}`);
    locate.append(svgIcon("expand", "pet-ico-xs"));
    locate.addEventListener("click", (event) => {
      event.stopPropagation();
      openToolDetail(message);
    });

    row.append(head, locate);
    root.append(row);

    if (isOpen) {
      const bodyBox = doc.createElement("div");
      bodyBox.className = "tool-note-body";
      const inText = tool.argDetail || tool.arg || "";
      const outText = tool.outputDetail || tool.output || "";
      if (inText) bodyBox.append(buildToolIoRow("→", inText));
      if (outText) bodyBox.append(buildToolIoRow("←", outText));
      if (!inText && !outText) {
        const statusKey = tool.status === "running" ? "running" : tool.status === "err" ? "failed" : "completed";
        bodyBox.append(buildToolIoRow("⋯", t(`state.${statusKey}`)));
      }
      root.append(bodyBox);
    }
    return root;
  }

  function toolGroupSig(group, groupOpen) {
    return JSON.stringify([
      Boolean(groupOpen), group.status, group.activeToolName, state.locale,
      group.tools.map((tm) => [
        tm.id, tm.tool.name, tm.tool.arg, tm.tool.argDetail, tm.tool.output, tm.tool.outputDetail,
        tm.tool.status, tm.tool.hidden, state.expandedToolIds.has(tm.id) || isLocated(tm.id), isLocated(tm.id),
      ]),
    ]);
  }

  function buildToolGroup(group, groupOpen) {
    const anyLocated = group.tools.some((tm) => isLocated(tm.id));
    const details = doc.createElement("details");
    details.className = "tool-group" + (anyLocated ? " located" : "");
    details.dataset.status = group.status;
    details.open = Boolean(groupOpen);
    const summary = doc.createElement("summary");
    summary.append(svgIcon("chevRight", "pet-ico-xs tg-chev"));
    const dot = doc.createElement("span");
    dot.className = "tg-dot";
    summary.append(dot);
    const label = doc.createElement("span");
    label.className = "tg-label";
    label.textContent = group.status === "running"
      ? t("tool.groupRunning", { count: group.count, name: group.activeToolName })
      : t("tool.groupSummary", { count: group.count });
    summary.append(label);
    const bodyBox = doc.createElement("div");
    bodyBox.className = "tool-group-body";
    for (const tm of group.tools) {
      bodyBox.append(buildToolNote(tm, state.expandedToolIds.has(tm.id) || isLocated(tm.id), group.key));
    }
    details.append(summary, bodyBox);
    details.addEventListener("toggle", () => {
      if (details.open) state.expandedGroupKeys.add(group.key);
      else state.expandedGroupKeys.delete(group.key);
      details.dataset.itemSig = toolGroupSig(group, details.open);
    });
    return details;
  }

  function buildQueuedBox(snap) {
    const box = doc.createElement("div");
    box.className = "b-queued";
    for (const item of snap.queued) {
      const row = doc.createElement("div");
      row.className = "q-row";
      const dot = doc.createElement("span");
      dot.className = "q-dot";
      const text = doc.createElement("span");
      text.className = "q-text";
      text.textContent = item.text;
      row.append(dot, text);
      if (item.steerable && item.id) {
        const button = doc.createElement("button");
        button.type = "button";
        button.className = "q-steer";
        button.title = t("queued.steer");
        button.setAttribute("aria-label", t("queued.steer"));
        button.disabled = state.steerPendingId === item.id;
        button.append(svgIcon("send", "pet-ico-sm"));
        button.addEventListener("click", () => steerQueued(item));
        row.append(button);
      }
      box.append(row);
    }
    return box;
  }

  function buildFailedCard(snap) {
    const card = doc.createElement("div");
    card.className = "b-att failed";
    const question = doc.createElement("div");
    question.className = "q";
    question.textContent = snap.error || snap.taskTitle || t("failed.title");
    const retry = doc.createElement("button");
    retry.type = "button";
    retry.className = "icon-action";
    retry.title = t("failed.retryTitle");
    retry.setAttribute("aria-label", t("failed.retry"));
    retry.append(svgIcon("retry", "pet-ico-sm"));
    retry.addEventListener("click", retryFailed);
    card.append(question, retry);
    return card;
  }

  function buildAttentionCard(attention, located) {
    const card = doc.createElement("div");
    card.className = "b-att" + (located ? " located" : "");
    card.dataset.attentionId = attention.id || "";
    const question = doc.createElement("div");
    question.className = "q";
    question.textContent = attention.question || t("attention.questionFallback");
    card.append(question);
    if (attention.options.length > 0) {
      const row = doc.createElement("div");
      row.className = "row";
      for (const option of attention.options) {
        const button = doc.createElement("button");
        button.type = "button";
        button.className = "opt-btn";
        button.textContent = option.label;
        button.disabled = Boolean(state.respondPendingId);
        button.addEventListener("click", () => submitAnswer(option.value, attention));
        row.append(button);
      }
      card.append(row);
    }
    const composer = doc.createElement("div");
    composer.className = "b-att-composer";
    const textarea = doc.createElement("textarea");
    textarea.rows = 1;
    textarea.placeholder = t("attention.placeholder");
    textarea.setAttribute("aria-label", t("attention.aria"));
    textarea.value = state.answerDrafts[attention.id] || "";
    textarea.addEventListener("input", () => {
      state.answerDrafts[attention.id] = textarea.value;
    });
    const send = doc.createElement("button");
    send.type = "button";
    send.className = "att-send";
    send.disabled = Boolean(state.respondPendingId);
    send.title = t("attention.submit");
    send.setAttribute("aria-label", t("attention.submit"));
    send.append(svgIcon("send", "pet-ico-sm"));
    send.addEventListener("click", () => submitAnswer(textarea.value, attention));
    textarea.addEventListener("keydown", (event) => {
      if (event.key === "Enter" && !event.shiftKey && !event.isComposing) {
        event.preventDefault();
        submitAnswer(textarea.value, attention);
      }
    });
    composer.append(textarea, send);
    card.append(composer);
    return card;
  }

  function buildComplexCard(question, payload, fallbackReason, located, attentionId) {
    const card = doc.createElement("div");
    card.className = "b-att complex" + (located ? " located" : "");
    card.setAttribute("role", "button");
    card.tabIndex = 0;
    if (attentionId) card.dataset.attentionId = attentionId;
    const text = doc.createElement("div");
    text.className = "q";
    text.textContent = question;
    const action = doc.createElement("span");
    action.className = "icon-action";
    action.setAttribute("aria-hidden", "true");
    action.append(svgIcon("expand", "pet-ico-sm"));
    card.append(text, action);
    const open = () => openFullChat(payload, fallbackReason);
    card.addEventListener("click", open);
    card.addEventListener("keydown", (event) => {
      if (event.key === "Enter" || event.key === " ") {
        event.preventDefault();
        open();
      }
    });
    return card;
  }

  function renderBody(aggregate) {
    const body = $("b-body");
    if (!body) return;
    const snap = state.snap;
    const wasBuilt = state.bodyBuilt;
    const nearBottom = !wasBuilt || body.scrollHeight - body.scrollTop - body.clientHeight < 48;
    state.bodyBuilt = true;
    /** @type {Array<{ key: string, sig: string, build: () => HTMLElement, update?: (existing: HTMLElement) => void }>} */
    const descriptors = [];

    if (state.dnd && aggregate.aggregated.length > 0) {
      const rows = aggregate.aggregated.filter((n) => !state.dismissed.has(n.id));
      if (rows.length > 0) {
        descriptors.push({
          key: "sys:dnd",
          sig: JSON.stringify(rows.map((n) => [n.id, n.sessionId, n.kind, n.title, n.summary, n.sessionTitle, n.stale, n.targetId, n.taskId])),
          build: () => buildDndSummary(rows),
        });
      }
    }

    const recent = U.selectRecentMessages(snap.messages, U.GESTURE.RECENT_MESSAGE_LIMIT);
    let streamingTailId = null;
    if (snap.running) {
      const renderable = recent.filter((m) => m.role !== "attention");
      const lastItem = renderable[renderable.length - 1];
      if (lastItem && lastItem.role === "assistant") streamingTailId = lastItem.id;
    }

    for (const group of U.groupRenderableMessages(recent)) {
      if (group.kind === "message") {
        const m = group.message;
        const isStreamingTail = m.role === "assistant" && m.id === streamingTailId;
        const located = isLocated(m.id);
        const sig = JSON.stringify([m.role, m.text, m.images ? m.images.length : 0, isStreamingTail, located, state.locale]);
        /** @type {{ key: string, sig: string, build: () => HTMLElement, update?: (existing: HTMLElement) => void }} */
        const desc = {
          key: group.key,
          sig,
          build: () => buildMessageNode(m, isStreamingTail, located),
        };
        if (isStreamingTail) {
          desc.update = (existing) => {
            if (existing.classList.contains("assistant") && !existing.classList.contains("msg")) {
              existing.textContent = m.text || "";
              existing.classList.toggle("located", located);
            }
          };
        }
        descriptors.push(desc);
      } else if (group.kind === "tool") {
        const m = group.message;
        const open = state.expandedToolIds.has(m.id) || isLocated(m.id);
        const sig = JSON.stringify([m.tool.name, m.tool.arg, m.tool.argDetail, m.tool.output, m.tool.outputDetail, m.tool.status, m.tool.hidden, open, isLocated(m.id), state.locale]);
        descriptors.push({
          key: group.key,
          sig,
          build: () => buildToolNote(m, open),
        });
      } else if (group.kind === "tool-group") {
        const anyLocated = group.tools.some((tm) => isLocated(tm.id));
        const groupOpen = state.expandedGroupKeys.has(group.key) || anyLocated;
        const sig = toolGroupSig(group, groupOpen);
        descriptors.push({
          key: group.key,
          sig,
          build: () => buildToolGroup(group, groupOpen),
        });
      }
    }

    if (snap.queued.length > 0) {
      descriptors.push({
        key: "sys:queued",
        sig: JSON.stringify([snap.sessionId, snap.queued, state.steerPendingId, state.locale]),
        build: () => buildQueuedBox(snap),
      });
    }

    if (snap.state === "failed" || Boolean(snap.error)) {
      descriptors.push({
        key: "sys:failed",
        sig: JSON.stringify([snap.sessionId, snap.error, snap.taskTitle, state.locale]),
        build: () => buildFailedCard(snap),
      });
    }

    if (snap.attention) {
      const attention = snap.attention;
      const located = isLocated(attention.id);
      if (attention.complex) {
        descriptors.push({
          key: "att:" + (attention.id || "complex"),
          sig: JSON.stringify([snap.sessionId, attention.id, attention.kind, attention.complex, attention.question, located, state.locale]),
          build: () => buildComplexCard(
            attention.question || t("attention.complexHint"),
            { reason: "complex-attention", sessionId: currentSessionId(), attentionId: attention.id },
            "complex-attention",
            located,
            attention.id,
          ),
        });
      } else {
        descriptors.push({
          key: "att:" + (attention.id || "current"),
          sig: JSON.stringify([
            snap.sessionId, attention.id, attention.kind, attention.question,
            attention.options.map((o) => [o.label, o.value]),
            located, state.respondPendingId, state.locale,
          ]),
          build: () => buildAttentionCard(attention, located),
        });
      }
    } else if (snap.requiresFullChat) {
      descriptors.push({
        key: "sys:fullchat",
        sig: JSON.stringify([snap.sessionId, state.locale]),
        build: () => buildComplexCard(
          t("attention.complexHint"),
          { reason: "requires-full-chat", sessionId: currentSessionId() },
          "requires-full-chat",
          false,
        ),
      });
    } else if (snap.state === "waiting") {
      descriptors.push({
        key: "sys:waiting",
        sig: JSON.stringify([snap.sessionId, state.locale]),
        build: () => buildComplexCard(
          t("attention.waiting"),
          { reason: "waiting-user", sessionId: currentSessionId() },
          "waiting-user",
          false,
        ),
      });
    }

    if (descriptors.length === 0) {
      descriptors.push({
        key: "sys:empty",
        sig: "empty",
        build: () => {
          const empty = doc.createElement("div");
          empty.className = "b-empty";
          empty.setAttribute("aria-hidden", "true");
          empty.append(svgIcon("emptyScroll", ""));
          return empty;
        },
      });
    }

    reconcileChildren(body, descriptors);

    const renderableRecent = recent.filter((m) => m.role !== "attention");
    const tailItem = renderableRecent[renderableRecent.length - 1];
    const lastSettledAssistant = tailItem && tailItem.role === "assistant" && tailItem.id !== streamingTailId
      ? tailItem
      : null;
    if (lastSettledAssistant) {
      if (!wasBuilt) {
        state.lastAnnouncedMsgKey = lastSettledAssistant.id;
      } else if (lastSettledAssistant.id !== state.lastAnnouncedMsgKey) {
        state.lastAnnouncedMsgKey = lastSettledAssistant.id;
        const live = $("b-live");
        if (live) live.textContent = (lastSettledAssistant.text || "").slice(0, 160);
      }
    }

    if (nearBottom) body.scrollTop = body.scrollHeight;
  }

  function isLocated(id) {
    if (!state.locateId || !id) return false;
    return String(state.locateId) === String(id) || String(state.locateId).includes(String(id));
  }

  function renderAttachments() {
    const thumbs = $("b-thumbs");
    if (!thumbs) return;
    const list = currentAttachments();
    thumbs.textContent = "";
    thumbs.hidden = list.length === 0;
    list.forEach((attachment, index) => {
      const chip = doc.createElement("button");
      chip.type = "button";
      chip.className = "thumb-item";
      const label = t("attach.remove", { name: attachment.name });
      chip.title = label;
      chip.setAttribute("aria-label", label);
      if (attachment.dataUrl) {
        const img = doc.createElement("img");
        img.src = attachment.dataUrl;
        img.alt = "";
        chip.append(img);
      } else {
        chip.append(svgIcon("image", "pet-ico-sm"));
      }
      const close = doc.createElement("span");
      close.className = "thumb-x";
      close.setAttribute("aria-hidden", "true");
      close.append(svgIcon("close", "pet-ico-sm"));
      chip.append(close);
      chip.addEventListener("click", () => {
        const current = currentAttachments();
        current.splice(index, 1);
        renderAttachments();
        renderFooterState();
        syncComposerState();
      });
      thumbs.append(chip);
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
      node.textContent = "";
      if (state.error) {
        node.append(svgIcon("alert", "pet-ico-sm"));
        const text = doc.createElement("span");
        text.textContent = state.error;
        node.append(text);
      }
      node.setAttribute("role", "alert");
    }
    const live = $("icon-live");
    if (live) live.textContent = state.error || "";
    const button = $("pet-button");
    if (button) {
      button.title = state.error ? `${t("icon.title")} — ${state.error}` : t("icon.title");
    }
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
      state.sessionListOpen = false;
      blurArbiter?.cancel();
      if (state.filePickerOpen && state.filePickerSource === "fallback") {
        state.filePickerOpen = false;
        state.filePickerSource = "";
        syncFileDialog(false);
      }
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
    const height = Math.min(76, Math.max(28, input.scrollHeight || 28));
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
  // 原生图标菜单
  // ---------------------------------------------------------------------------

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

    const trigger = $("b-session-trigger");
    trigger?.addEventListener("click", () => {
      if (trigger.dataset.switchable !== "true") return;
      state.sessionListOpen = !state.sessionListOpen;
      renderSessionHeader();
      if (state.sessionListOpen) {
        const list = $("b-session-list");
        const selected = list
          ? list.querySelector('.b-session-opt[aria-selected="true"]') || list.querySelector(".b-session-opt")
          : null;
        if (selected && typeof selected.focus === "function") selected.focus();
      }
    });

    const sessionList = $("b-session-list");
    sessionList?.addEventListener("keydown", (event) => {
      const options = Array.from(sessionList.querySelectorAll(".b-session-opt"));
      const active = /** @type {any} */ (doc.activeElement);
      const index = options.indexOf(active);
      if (event.key === "ArrowDown" || event.key === "ArrowUp") {
        if (options.length === 0) return;
        event.preventDefault();
        const delta = event.key === "ArrowDown" ? 1 : -1;
        const nextIndex = index < 0 ? 0 : (index + delta + options.length) % options.length;
        const next = /** @type {HTMLElement} */ (options[nextIndex]);
        next.focus();
      } else if (event.key === "Enter" || event.key === " ") {
        const option = index >= 0 ? /** @type {HTMLElement} */ (options[index]) : null;
        if (!option) return;
        event.preventDefault();
        event.stopPropagation();
        chooseSession(option.dataset.sessionId || "");
      } else if (event.key === "Escape") {
        event.preventDefault();
        event.stopPropagation();
        state.sessionListOpen = false;
        renderSessionHeader();
        $("b-session-trigger")?.focus();
      }
    });

    doc.addEventListener("pointerdown", (event) => {
      if (!state.sessionListOpen) return;
      const target = /** @type {any} */ (event.target);
      if (target && target.closest && target.closest(".b-title-wrap")) return;
      state.sessionListOpen = false;
      renderSessionHeader();
    });

    doc.addEventListener("keydown", (event) => {
      if (event.key !== "Escape") return;
      if (state.sessionListOpen) {
        event.preventDefault();
        state.sessionListOpen = false;
        renderSessionHeader();
        $("b-session-trigger")?.focus();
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
