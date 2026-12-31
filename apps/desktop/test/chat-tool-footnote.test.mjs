import test from "node:test";
import assert from "node:assert/strict";
import { readFileSync } from "node:fs";
import vm from "node:vm";

const chatSource = readFileSync(new URL("../src/renderer/chat.js", import.meta.url), "utf8");
const indexSource = readFileSync(new URL("../src/renderer/index.html", import.meta.url), "utf8");

function sourceBetween(startMarker, endMarker) {
  const start = chatSource.indexOf(startMarker);
  const end = chatSource.indexOf(endMarker, start + startMarker.length);
  assert.ok(start >= 0, `start marker not found: ${startMarker}`);
  assert.ok(end > start, `end marker not found after ${startMarker}: ${endMarker}`);
  return chatSource.slice(start, end);
}

// ---------- minimal CSS extraction (handles comments, nested @media and @keyframes) ----------

function extractCssRules(css) {
  const source = css.replace(/\/\*[\s\S]*?\*\//g, "");
  const rules = [];
  const closingBrace = (openIndex) => {
    let depth = 0;
    for (let i = openIndex; i < source.length; i++) {
      if (source[i] === "{") depth++;
      else if (source[i] === "}") {
        depth--;
        if (depth === 0) return i + 1;
      }
    }
    return source.length;
  };
  const parseRange = (start, end) => {
    let i = start;
    while (i < end) {
      while (i < end && /\s/.test(source[i])) i++;
      if (i >= end) break;
      if (source[i] === ";" || source[i] === "}") { i++; continue; }
      const headerStart = i;
      while (i < end && source[i] !== "{" && source[i] !== ";") i++;
      if (i >= end) break;
      if (source[i] === ";") { i++; continue; }
      const header = source.slice(headerStart, i).trim();
      const close = closingBrace(i);
      const body = source.slice(i + 1, close - 1);
      if (header.startsWith("@")) {
        if (/^@(?:media|supports|layer|container|document)\b/i.test(header)) parseRange(i + 1, close - 1);
      } else if (header) {
        rules.push({ selector: header, body });
      }
      i = close;
    }
  };
  parseRange(0, source.length);
  return rules;
}

function selectorsOf(rule) {
  return rule.selector.split(",").map(selector => selector.trim().replace(/\s+/g, " ")).filter(Boolean);
}

function parseDeclarations(body) {
  const declarations = new Map();
  for (const part of body.split(";")) {
    const colon = part.indexOf(":");
    if (colon < 0) continue;
    const property = part.slice(0, colon).trim().toLowerCase();
    const value = part.slice(colon + 1).trim();
    if (property && value) declarations.set(property, value);
  }
  return declarations;
}

function declarationsFor(rules, selector) {
  const declarations = new Map();
  for (const rule of rules) {
    if (!selectorsOf(rule).includes(selector)) continue;
    for (const [property, value] of parseDeclarations(rule.body)) declarations.set(property, value);
  }
  return declarations;
}

function hasRule(rules, selector) {
  return rules.some(rule => selectorsOf(rule).includes(selector));
}

const isZeroBorder = (value) => /^(?:0(?:px|rem|em)?|none)\b/i.test(String(value ?? "").trim());
const isTransparent = (value) => /^(?:transparent|none)\b/i.test(String(value ?? "").trim());

// ---------- lightweight DOM for renderer slices ----------

class FakeClassList {
  constructor(element) { this.element = element; }
  values() { return new Set(this.element.className.split(/\s+/).filter(Boolean)); }
  add(...names) {
    const values = this.values();
    for (const name of names) {
      values.add(name);
      this.element._onClassChange?.("add", name);
    }
    this.element.className = [...values].join(" ");
  }
  remove(...names) {
    const values = this.values();
    for (const name of names) {
      values.delete(name);
      this.element._onClassChange?.("remove", name);
    }
    this.element.className = [...values].join(" ");
  }
  contains(name) { return this.values().has(name); }
  toggle(name, force) {
    const shouldAdd = force === undefined ? !this.contains(name) : Boolean(force);
    if (shouldAdd) this.add(name);
    else this.remove(name);
    return shouldAdd;
  }
}

class FakeElement {
  constructor(tag) {
    this.tagName = String(tag).toUpperCase();
    this.children = [];
    this.parent = null;
    this.dataset = {};
    this.attributes = {};
    this.listeners = new Map();
    this.style = {};
    this._text = "";
    this.className = "";
    this.classList = new FakeClassList(this);
  }
  get textContent() { return this._text; }
  set textContent(value) {
    this._text = String(value ?? "");
    if (this._text === "") this.children = [];
  }
  appendChild(child) {
    if (child.parent) child.remove();
    child.parent = this;
    this.children.push(child);
    return child;
  }
  append(...children) { for (const child of children) this.appendChild(child); }
  prepend(child) {
    if (child.parent) child.remove();
    child.parent = this;
    this.children.unshift(child);
    return child;
  }
  insertBefore(node, reference) {
    if (node.parent) node.remove();
    const index = this.children.indexOf(reference);
    node.parent = this;
    if (index < 0) this.children.push(node);
    else this.children.splice(index, 0, node);
    return node;
  }
  remove() {
    if (!this.parent) return;
    const index = this.parent.children.indexOf(this);
    if (index >= 0) this.parent.children.splice(index, 1);
    this.parent = null;
  }
  contains(node) {
    for (let current = node; current; current = current.parent) if (current === this) return true;
    return false;
  }
  setAttribute(name, value) { this.attributes[name] = String(value); }
  getAttribute(name) { return this.attributes[name]; }
  addEventListener(type, fn) {
    const list = this.listeners.get(type) ?? [];
    list.push(fn);
    this.listeners.set(type, list);
  }
  dispatch(type) {
    for (const fn of [...(this.listeners.get(type) ?? [])]) {
      fn({ preventDefault() {}, stopPropagation() {}, target: this });
    }
  }
  click() { this.dispatch("click"); }
  matches(selector) {
    if (selector.startsWith("[")) {
      const match = selector.match(/^\[([^=\]]+)(?:="([^"]*)")?\]$/);
      if (!match) return false;
      const [, attribute, expected] = match;
      const datasetKey = attribute.startsWith("data-")
        ? attribute.slice(5).replace(/-([a-z])/g, (_, letter) => letter.toUpperCase())
        : null;
      const actual = datasetKey && datasetKey in this.dataset ? this.dataset[datasetKey] : this.attributes[attribute];
      return expected === undefined ? actual !== undefined : String(actual) === expected;
    }
    const match = selector.trim().match(/^([a-zA-Z][\w-]*)?((?:\.[\w-]+)*)$/);
    if (!match) return false;
    const [, tag, classPart] = match;
    if (!tag && !classPart) return false;
    if (tag && this.tagName !== tag.toUpperCase()) return false;
    return classPart.split(".").filter(Boolean).every(name => this.classList.contains(name));
  }
  closest(selector) {
    for (let current = this; current; current = current.parent) {
      if (current instanceof FakeElement && current.matches(selector)) return current;
    }
    return null;
  }
  querySelectorAll(selector) {
    const found = [];
    const walk = (node) => {
      for (const child of node.children ?? []) {
        if (!(child instanceof FakeElement)) continue;
        if (child.matches(selector)) found.push(child);
        walk(child);
      }
    };
    walk(this);
    return found;
  }
  querySelector(selector) { return this.querySelectorAll(selector)[0] ?? null; }
  scrollIntoView() {}
}

class FakeDetailsElement extends FakeElement {
  constructor(tag = "details") {
    super(tag);
    this._open = false;
  }
  get open() { return this._open; }
  set open(value) {
    this._open = Boolean(value);
    this._onOpenChange?.(this._open);
  }
}

const fakeT = (key, params) => params ? `${key}:${JSON.stringify(params)}` : key;

function toolHarness() {
  const source = sourceBetween("let workBlock = null;", "// ---------- approval ----------");
  const messages = new FakeElement("div");
  const documentStub = {
    createElement: (tag) => tag === "details" ? new FakeDetailsElement(tag) : new FakeElement(tag),
  };
  const el = (tag, className, text) => {
    const node = documentStub.createElement(tag);
    if (className) node.className = className;
    if (text != null) node.textContent = text;
    return node;
  };
  const context = vm.createContext({
    messages,
    toolCards: new Map(),
    thinkBlocks: new Map(),
    document: documentStub,
    el,
    t: fakeT,
    dismissWelcome() {},
    scrollToEnd() {},
  });
  const script = `${source}
;globalThis.__chatSlice = {
  workTarget, updateWorkSummary, closeWorkBlock, thinkBlock, settleThinkBlock,
  renderThinkingHistory, summarizeArgs, ensureToolCard, finishToolCard, getWorkBlock: () => workBlock,
};`;
  vm.runInContext(script, context, { filename: "chat-work-tool-slice.js" });
  return { api: context.__chatSlice, messages };
}

test("workTarget starts collapsed and tracks active tools and thinking in the live summary", () => {
  const h = toolHarness();
  const body = h.api.workTarget();
  const work = h.api.getWorkBlock();
  assert.equal(body, work.body);
  assert.equal(work.root.parent, h.messages);
  assert.ok(work.root.classList.contains("work-process"));
  assert.equal(work.root.open, false, "work process root starts collapsed");
  assert.equal(Object.prototype.toString.call(work.activeTools), "[object Map]");
  assert.equal(work.activeTools.size, 0);
  assert.equal(work.thinkingActive, false);

  h.api.thinkBlock("assistant:1");
  assert.equal(work.thinkingActive, true);
  assert.ok(work.root.classList.contains("is-active"));
  assert.match(work.summary.textContent, /chat\.thinking/);
  h.api.settleThinkBlock("assistant:1", "thought");
  assert.equal(work.thinkingActive, false);
  assert.equal(work.root.classList.contains("is-active"), false);
  assert.doesNotMatch(work.summary.textContent, /chat\.thinking/);

  h.api.ensureToolCard("call-1", "web_search", { query: "dragon" });
  assert.equal(work.activeTools.get("call-1"), "web_search");
  assert.ok(work.root.classList.contains("is-active"));
  assert.match(work.summary.textContent, /chat\.workSteps/);
  assert.match(work.summary.textContent, /web_search/);

  h.api.finishToolCard("call-1", "web_search", {
    startedAt: 1000,
    finishedAt: 2300,
    result: JSON.stringify({ status: "completed", results: [] }),
  });
  assert.equal(work.activeTools.has("call-1"), false);
  assert.equal(work.root.classList.contains("is-active"), false);
  assert.doesNotMatch(work.summary.textContent, /web_search/);
});

test("ensureToolCard renders a compact tool footnote card without open state or state chip", () => {
  const h = toolHarness();
  const entry = h.api.ensureToolCard("call-1", "web_search", { query: "dragon" });
  const { card } = entry;
  assert.ok(card.classList.contains("card"));
  assert.ok(card.classList.contains("tool"));
  assert.ok(card.classList.contains("running"));
  assert.equal(card.classList.contains("open"), false, "running tool card is not auto-opened");
  assert.equal(card.dataset.itemKey, "tool:call-1");
  assert.equal(card.querySelector(".state-chip"), null, "tool footnote cards have no state chip");

  const head = card.querySelector(".head");
  assert.ok(head);
  assert.deepEqual(head.children.map(child => child.className), ["dot", "tool-name", "arg-summary", "chev"]);
  assert.equal(head.children[3].textContent, "▸");
  assert.match(head.children[2].textContent, /dragon/);

  const body = card.querySelector(".body");
  const duration = body.querySelector(".duration");
  const receiptNote = body.querySelector(".receipt-note");
  assert.ok(duration, "body has duration");
  assert.ok(receiptNote, "body has receipt-note");
  assert.equal(duration.parent, receiptNote.parent, "duration and receipt-note share the meta row");
  assert.match(duration.parent.className, /meta/);

  const rows = body.querySelectorAll(".io-row");
  assert.ok(rows.length >= 1, "body has input row");
  const inputRow = rows[0];
  assert.equal(inputRow.children[0].className, "io-arrow");
  assert.equal(inputRow.children[0].textContent, "→");
  assert.ok(inputRow.querySelector("pre"));
  assert.match(inputRow.querySelector("pre").textContent, /dragon/);

  assert.equal(h.api.ensureToolCard("call-1", "web_search", { query: "dragon" }), entry);

  // Generic / Foundry / coding tools extract primary params cleanly like Kimi Code Web
  assert.equal(h.api.summarizeArgs("foundry_scene_get", { scene: "鸦巢酒馆" }), "鸦巢酒馆");
  assert.equal(h.api.summarizeArgs("read", { path: "src/main.js", offset: 10, limit: 30 }), "src/main.js:10-39");
  assert.equal(h.api.summarizeArgs("grep", { pattern: "workBlock", path: "src/renderer" }), "workBlock · src/renderer");
  assert.equal(h.api.summarizeArgs("bash", { command: "npm test\necho done" }), "npm test");
  assert.equal(h.api.summarizeArgs("foundry_actor_get", '{"actor":"守门人"}'), "守门人");
  assert.equal(h.api.summarizeArgs("custom_tool", { retries: 3 }), "retries=3");
  assert.equal(h.api.summarizeArgs("noop_tool", {}), "");
});

test("finishToolCard records receipts and output in place without opening or closing cards", () => {
  const h = toolHarness();
  const outputArrow = (card) => {
    const rows = card.querySelector(".body").querySelectorAll(".io-row");
    const row = rows[rows.length - 1];
    assert.equal(row.children[0].className, "io-arrow");
    return row.children[0].textContent;
  };

  for (const receipt of ["completed", "rejected", "partial", "indeterminate"]) {
    const id = `receipt-${receipt}`;
    const card = h.api.ensureToolCard(id, "bash", { command: "echo hi" }).card;
    assert.equal(card.classList.contains("open"), false);
    h.api.finishToolCard(id, "bash", {
      startedAt: 1000,
      finishedAt: 2300,
      result: JSON.stringify({ status: receipt }),
    });
    assert.equal(card.classList.contains("running"), false);
    assert.ok(card.classList.contains("ok"));
    assert.equal(card.classList.contains("open"), false, `${receipt} receipt must not auto-open the card`);
    assert.equal(card.dataset.receipt, receipt);
    assert.equal(card.dataset.hiddenReceipt, undefined);
    assert.equal(card.querySelector(".duration").textContent, "1.3s");
    assert.match(card.querySelector(".receipt-note").textContent, new RegExp(receipt));
    assert.equal(outputArrow(card), "←");
    assert.match(card.querySelector(".body").querySelectorAll(".io-row")[1].querySelector("pre").textContent, new RegExp(receipt));
  }

  const errorCard = h.api.ensureToolCard("error", "bash", { command: "false" }).card;
  h.api.finishToolCard("error", "bash", {
    isError: true,
    startedAt: 2000,
    finishedAt: 2500,
    result: "boom",
  });
  assert.ok(errorCard.classList.contains("err"));
  assert.equal(errorCard.classList.contains("running"), false);
  assert.equal(errorCard.classList.contains("open"), false, "error must not auto-open the card");
  assert.equal(errorCard.dataset.receipt, undefined);
  assert.equal(errorCard.querySelector(".receipt-note").textContent, "");
  assert.equal(errorCard.querySelector(".duration").textContent, "0.5s");
  assert.equal(outputArrow(errorCard), "←");
  assert.match(errorCard.querySelector(".body").querySelectorAll(".io-row")[1].querySelector("pre").textContent, /boom/);

  const collapsed = h.api.ensureToolCard("plain", "bash", { command: "ls" }).card;
  h.api.finishToolCard("plain", "bash", { startedAt: 3000, finishedAt: 3100, result: "plain result" });
  assert.equal(collapsed.classList.contains("open"), false);
  assert.equal(collapsed.dataset.receipt, undefined);
  assert.equal(outputArrow(collapsed), "←");

  const opened = h.api.ensureToolCard("opened", "bash", { command: "ls" }).card;
  opened.classList.add("open");
  h.api.finishToolCard("opened", "bash", { startedAt: 3000, finishedAt: 3100, result: "plain result" });
  assert.equal(opened.classList.contains("open"), true, "finish must not remove a user-opened state");

  const hidden = h.api.ensureToolCard("hidden", "bash", { command: "ls" }).card;
  h.api.finishToolCard("hidden", "bash", {
    hidden: true,
    startedAt: 4000,
    finishedAt: 4100,
    result: JSON.stringify({ status: "completed" }),
  });
  assert.equal(hidden.classList.contains("open"), false);
  assert.equal(hidden.dataset.hiddenReceipt, "true");
  assert.equal(hidden.dataset.receipt, "completed");
  assert.match(hidden.querySelector(".receipt-note").textContent, /chat\.card\.hiddenView/);
  assert.match(hidden.querySelector(".receipt-note").textContent, /completed/);
  assert.equal(outputArrow(hidden), "←");
});

function locatedHarness() {
  const source = sourceBetween("function highlightLocated(node) {", "function noticeFallbackNode(");
  const events = [];
  const context = vm.createContext({
    HTMLElement: FakeElement,
    HTMLDetailsElement: FakeDetailsElement,
    window: { matchMedia: () => ({ matches: true }) },
    clearTimeout() {},
    setTimeout() { return 1; },
    clearLocatedHighlights() { events.push("clear"); },
    followLatest: true,
  });
  vm.runInContext(source, context, { filename: "chat-highlight-slice.js" });
  return { context, events, api: context };
}

test("highlightLocated opens the work-process details and tool card before scrolling", () => {
  const h = locatedHarness();
  const details = new FakeDetailsElement("details");
  details.className = "work-process";
  const card = new FakeElement("div");
  card.className = "card tool ok";
  details.appendChild(card);
  details._onOpenChange = (open) => h.events.push(`details-open:${open}`);
  card._onClassChange = (operation, name) => h.events.push(`class-${operation}:${name}`);
  card.scrollIntoView = () => {
    h.events.push(`scroll:${details.open}:${card.classList.contains("open")}:${card.classList.contains("located")}`);
  };

  assert.equal(h.context.highlightLocated(card), true);
  assert.equal(details.open, true);
  assert.ok(card.classList.contains("open"));
  assert.ok(card.classList.contains("located"));
  assert.equal(h.context.followLatest, false);
  const scrollIndex = h.events.findIndex(entry => entry.startsWith("scroll:"));
  assert.ok(scrollIndex >= 0);
  assert.ok(h.events.indexOf("details-open:true") >= 0 && h.events.indexOf("details-open:true") < scrollIndex);
  assert.ok(h.events.indexOf("class-add:open") >= 0 && h.events.indexOf("class-add:open") < scrollIndex);
  assert.equal(h.events[scrollIndex], "scroll:true:true:true");
});

test("highlightLocated opens details for non-tool anchors but only opens tool cards for tools", () => {
  const h = locatedHarness();
  const details = new FakeDetailsElement("details");
  details.className = "work-process";
  const message = new FakeElement("div");
  message.className = "msg assistant";
  details.appendChild(message);

  assert.equal(h.context.highlightLocated(message), true);
  assert.equal(details.open, true);
  assert.equal(message.classList.contains("open"), false);
  assert.ok(message.classList.contains("located"));
});

test("highlightLocated rejects non-HTMLElement nodes and guards non-HTMLDetailsElement parents", () => {
  const h = locatedHarness();
  assert.equal(h.context.highlightLocated(null), false);
  assert.equal(h.context.highlightLocated({}), false);

  const card = new FakeElement("div");
  card.className = "card tool";
  const fakeParent = { open: false };
  card.closest = () => fakeParent;
  assert.equal(h.context.highlightLocated(card), true);
  assert.equal(fakeParent.open, false, "non-HTMLDetailsElement closest result must not be mutated");
  assert.ok(card.classList.contains("open"));
  assert.ok(card.classList.contains("located"));
});

test("index.html keeps base card, chip and non-tool card styles while tool footnotes are unframed", () => {
  const styleSource = [...indexSource.matchAll(/<style\b[^>]*>([\s\S]*?)<\/style>/gi)]
    .map(match => match[1])
    .join("\n");
  const rules = extractCssRules(styleSource);
  assert.ok(rules.length > 20, "expected CSS rules to be extracted from index.html");

  assert.ok(hasRule(rules, ".card"), "base .card rule remains");
  const cardDecls = declarationsFor(rules, ".card");
  const cardBorder = cardDecls.get("border") ?? cardDecls.get("border-width");
  assert.ok(cardBorder && !isZeroBorder(cardBorder), "base .card keeps a visible border");
  const cardBackground = cardDecls.get("background") ?? cardDecls.get("background-color");
  assert.ok(cardBackground && !isTransparent(cardBackground), "base .card keeps a background");

  assert.ok(hasRule(rules, ".state-chip"), "state-chip styling remains");
  assert.ok(declarationsFor(rules, ".state-chip").size >= 3);
  for (const status of ["running", "ok", "err"]) {
    const statusDecls = declarationsFor(rules, `.state-chip.${status}`);
    assert.ok(statusDecls.has("background"), `.state-chip.${status} keeps background`);
    assert.ok(statusDecls.has("color"), `.state-chip.${status} keeps color`);
  }

  assert.ok(hasRule(rules, ".card.tool"), ".card.tool rule exists");
  const toolDecls = declarationsFor(rules, ".card.tool");
  const toolBorder = toolDecls.get("border") ?? toolDecls.get("border-width");
  const toolBackground = toolDecls.get("background") ?? toolDecls.get("background-color");
  assert.ok(isZeroBorder(toolBorder), ".card.tool removes its border");
  assert.ok(isTransparent(toolBackground), ".card.tool has a transparent background");

  // Kimi Code Web receded gray hierarchy tokens for normal left-pane chat (dark + light)
  for (const themeSelector of [":root", ':root[data-theme="light"]']) {
    const themeDecls = declarationsFor(rules, themeSelector);
    for (const token of ["--tool-fg", "--tool-faint", "--tool-hover", "--tool-guide", "--tool-dot"]) {
      assert.ok(themeDecls.has(token), `${themeSelector} defines ${token}`);
    }
  }
  assert.equal(declarationsFor(rules, ".work-process > summary").get("color"), "var(--tool-faint)");
  assert.equal(declarationsFor(rules, ".card.tool .tool-name").get("color"), "var(--tool-fg)");
  assert.equal(declarationsFor(rules, ".card.tool .arg-summary").get("color"), "var(--tool-faint)");
  assert.equal(declarationsFor(rules, ".wp-body .think .think-head").get("color"), "var(--tool-faint)");
  assert.equal(declarationsFor(rules, ".card.tool .head").get("display"), "inline-flex");

  const approvalDecls = declarationsFor(rules, ".card.approval");
  assert.ok(approvalDecls.has("border-color") && approvalDecls.has("background"), "approval card styling preserved");
  const setupDecls = declarationsFor(rules, ".card.model-setup");
  assert.ok(setupDecls.has("border-color") && setupDecls.has("background"), "model-setup card styling preserved");
  assert.match(chatSource, /el\("div", "card attention open"\)/, "attention card still uses the base card class");
  if (hasRule(rules, ".card.attention")) {
    assert.ok(declarationsFor(rules, ".card.attention").size > 0);
  }
});

test("tool, work-process and deep-link renderer regions avoid innerHTML assignments and parse", () => {
  const workRegion = sourceBetween("// ---- 工作过程折叠块", "// ---------- tool cards ----------");
  const toolRegion = sourceBetween("// ---------- tool cards ----------", "// ---------- approval ----------");
  const deepLinkRegion = sourceBetween("// ---------- 深链定位与高亮 ----------", "// ---------- 跨会话任务 toast ----------");
  for (const [name, region] of [["work", workRegion], ["tool", toolRegion], ["deep-link", deepLinkRegion]]) {
    assert.ok(region.length > 100, `${name} slice should be substantial`);
    assert.doesNotMatch(region, /\.innerHTML\s*(?:\+?=)/, `${name} region must not assign innerHTML`);
  }
  assert.doesNotThrow(() => new vm.Script(chatSource, { filename: "chat.js" }), "chat.js parses");
});
