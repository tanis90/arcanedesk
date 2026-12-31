import test from "node:test";
import assert from "node:assert/strict";
import { mkdtempSync, readFileSync, writeFileSync, mkdirSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import path from "node:path";
import vm from "node:vm";
import { SessionNavigation, projectKey, sanitizeLastPanelUrl } from "../src/main/conversations/session-navigation.js";

function fixture(t) {
  const root = mkdtempSync(path.join(tmpdir(), "arcane-navigation-"));
  t.after(() => rmSync(root, { recursive: true, force: true }));
  const file = path.join(root, "navigation.json");
  return { file, store: new SessionNavigation({ file }) };
}
test("pin, custom title, archive and restore survive process-independent reload without deleting history", t => {
  const { file, store } = fixture(t);
  const history = file + ".history"; writeFileSync(history, "history and external results");
  store.mutate("a", "rename", "My title"); store.mutate("a", "pin", true);
  const order = store.get("a").pinnedOrder; store.mutate("a", "pin", true);
  assert.equal(store.get("a").pinnedOrder, order);
  store.mutate("b", "pin", true); assert.ok(store.get("b").pinnedOrder > order);
  store.mutate("a", "archive");
  assert.equal(store.get("a").pinnedOrder, undefined);
  const restoredProcess = new SessionNavigation({ file });
  assert.equal(restoredProcess.get("a").customTitle, "My title");
  restoredProcess.mutate("a", "restore");
  assert.equal(restoredProcess.get("a").pinnedOrder, undefined);
  assert.equal(readFileSync(history, "utf8"), "history and external results");
});
test("navigation still disables archiving active work in its own UI action", t => {
  const { store } = fixture(t);
  for (const state of ["queued", "running", "waiting_user", "stopping"]) {
    assert.throws(() => store.mutate("a", "archive", null, { busy: true, task: { state } }), { code: "SESSION_BUSY" });
    assert.equal(store.get("a").archivedAt, undefined);
  }
  assert.throws(() => store.mutate("a", "archive", null, { operations: 1 }), { code: "SESSION_BUSY" });
  store.mutate("a", "archive", null, { busy: false });
  assert.throws(() => store.mutate("a", "restore", null, { deleting: true }), { code: "SESSION_DELETING" });
});
test("failed atomic replace never changes visible metadata or publishes success", t => {
  const { file, store } = fixture(t); store.mutate("a", "rename", "Before");
  let notifications = 0; store.emit = () => notifications++;
  mkdirSync(file + ".tmp");
  assert.throws(() => store.mutate("a", "archive"));
  assert.equal(store.get("a").archivedAt, undefined); assert.equal(notifications, 0);
  assert.equal(new SessionNavigation({ file }).get("a").customTitle, "Before");
});
test("corrupt navigation can be replaced by a new metadata edit", t => {
  const { file } = fixture(t); writeFileSync(file, "corrupt");
  const store = new SessionNavigation({ file });
  store.mutate("a", "rename", "New title");
  assert.equal(new SessionNavigation({ file }).get("a").customTitle, "New title");
});
test("project keys normalize absolute paths without merging equal folder names", () => {
  assert.notEqual(projectKey(path.resolve("first/game")), projectKey(path.resolve("second/game")));
  assert.equal(projectKey(path.resolve("first/game/../game")), projectKey(path.resolve("first/game")));
  assert.equal(projectKey(null), "");
});


test("sanitizeLastPanelUrl keeps only http(s) origin and path campaign identifier", () => {
  assert.equal(sanitizeLastPanelUrl("https://vtt.example/game"), "https://vtt.example/game");
  assert.equal(sanitizeLastPanelUrl("https://gm:secret@vtt.example:30000/game?token=abc#frag"), "https://vtt.example:30000/game");
  assert.equal(sanitizeLastPanelUrl("http://127.0.0.1:30000/join/world-42?u=x#h"), "http://127.0.0.1:30000/join/world-42");
  assert.equal(sanitizeLastPanelUrl("ftp://vtt.example/game"), null);
  assert.equal(sanitizeLastPanelUrl("javascript:alert(1)"), null);
  assert.equal(sanitizeLastPanelUrl("not a url"), null);
  assert.equal(sanitizeLastPanelUrl(null), null);
});

test("sanitizeLastPanelUrl preserves only the safe campaign parameter and drops auth/token queries", () => {
  assert.equal(
    sanitizeLastPanelUrl("https://gm:secret@vtt.example:30000/play.html?campaign=world_42.v1-~&token=abc&code=1&key=k&secret=s#frag"),
    "https://vtt.example:30000/play.html?campaign=world_42.v1-~"
  );
  assert.equal(
    sanitizeLastPanelUrl("https://vtt.example/play.html?campaign=world%2D42&auth=Bearer#x"),
    "https://vtt.example/play.html?campaign=world-42"
  );
  assert.equal(
    sanitizeLastPanelUrl("https://vtt.example/play.html?campaign=a%7Eb"),
    "https://vtt.example/play.html?campaign=a~b"
  );
  assert.equal(
    sanitizeLastPanelUrl("https://vtt.example/play.html?token=auth-1&campaign=world1&code=2"),
    "https://vtt.example/play.html?campaign=world1"
  );
});

test("sanitizeLastPanelUrl removes invalid or duplicate campaign parameters", () => {
  const base = "https://vtt.example/play.html";
  assert.equal(sanitizeLastPanelUrl(`${base}?campaign=`), base);
  assert.equal(sanitizeLastPanelUrl(`${base}?campaign=bad%20value`), base);
  assert.equal(sanitizeLastPanelUrl(`${base}?campaign=a%2Fb`), base);
  assert.equal(sanitizeLastPanelUrl(`${base}?campaign=a%26b`), base);
  assert.equal(sanitizeLastPanelUrl(`${base}?campaign=${"a".repeat(129)}`), base);
  assert.equal(sanitizeLastPanelUrl(`${base}?campaign=a&campaign=b`), base);
  assert.equal(sanitizeLastPanelUrl(`${base}?campaign=world&campaign=world`), base);
  assert.equal(sanitizeLastPanelUrl(`${base}?campaign=${"a".repeat(128)}`), `${base}?campaign=${"a".repeat(128)}`);
  assert.equal(sanitizeLastPanelUrl(`${base}?token=auth&code=2&key=3&secret=4`), base);
});

test("lastPanelUrl persistence keeps a safe campaign across reload and strips sensitive query values", t => {
  const { file, store } = fixture(t);
  store.mutate("a", "lastPanelUrl", "https://user:pass@vtt.example/play.html?campaign=world_42&token=abc&code=1#frag");
  assert.equal(store.get("a").lastPanelUrl, "https://vtt.example/play.html?campaign=world_42");
  const raw = readFileSync(file, "utf8");
  assert.equal(raw.includes("pass"), false);
  assert.equal(raw.includes("token"), false);
  assert.equal(raw.includes("code=1"), false);
  assert.equal(raw.includes("frag"), false);
  const reloaded = new SessionNavigation({ file });
  assert.equal(reloaded.get("a").lastPanelUrl, "https://vtt.example/play.html?campaign=world_42");

  reloaded.mutate("a", "lastPanelUrl", "https://vtt.example/play.html?campaign=bad%20value&token=abc");
  assert.equal(reloaded.get("a").lastPanelUrl, "https://vtt.example/play.html");
});

test("lastPanelUrl persists per session sanitized and rejects non-http(s) values", t => {
  const { file, store } = fixture(t);
  store.patch("a", { lastPanelUrl: "https://gm:secret@vtt.example:30000/game?token=abc&world=x#frag" });
  assert.equal(store.get("a").lastPanelUrl, "https://vtt.example:30000/game");
  store.mutate("a", "rename", "Campaign A");
  store.mutate("b", "lastPanelUrl", "http://127.0.0.1:30000/join/world-42?u=1#h");
  store.mutate("b", "rename", "Campaign B");
  assert.throws(() => store.patch("a", { lastPanelUrl: "javascript:alert(1)" }), { code: "INVALID_PANEL_URL" });
  assert.throws(() => store.mutate("a", "lastPanelUrl", "file:///etc/passwd"), { code: "INVALID_PANEL_URL" });

  const raw = readFileSync(file, "utf8");
  assert.equal(raw.includes("secret"), false);
  assert.equal(raw.includes("token"), false);
  assert.equal(raw.includes("frag"), false);
  assert.equal(raw.includes("u=1"), false);

  const reloaded = new SessionNavigation({ file });
  assert.equal(reloaded.get("a").lastPanelUrl, "https://vtt.example:30000/game");
  assert.equal(reloaded.get("a").customTitle, "Campaign A");
  assert.equal(reloaded.get("b").lastPanelUrl, "http://127.0.0.1:30000/join/world-42");
  assert.equal(reloaded.get("b").customTitle, "Campaign B");

  reloaded.mutate("a", "lastPanelUrl", null);
  assert.equal(new SessionNavigation({ file }).get("a").lastPanelUrl, undefined);
  assert.equal(new SessionNavigation({ file }).get("a").customTitle, "Campaign A");
});

test("legacy lastPanelUrl with credentials/query is sanitized on load and empty-session metadata is preserved", t => {
  const { file } = fixture(t);
  writeFileSync(file, JSON.stringify({
    schemaVersion: 1,
    sessions: { empty: { customTitle: "新会话", lastPanelUrl: "https://user:pass@vtt.example/game?x=1#y" } },
  }));
  const store = new SessionNavigation({ file });
  assert.equal(store.error, null);
  assert.equal(store.get("empty").lastPanelUrl, "https://vtt.example/game");
  assert.equal(store.get("empty").customTitle, "新会话");
  store.mutate("empty", "rename", "空会话");
  const reloaded = new SessionNavigation({ file });
  assert.equal(reloaded.get("empty").customTitle, "空会话");
  assert.equal(reloaded.get("empty").lastPanelUrl, "https://vtt.example/game");
});

test("NavigationView groups internal combat/prep fallback sessions under unknownProject without leaking internal workspace paths", async () => {
  class NavEl {
    constructor(tag) {
      this.tagName = String(tag).toUpperCase();
      this.children = [];
      this.parentElement = null;
      this.dataset = {};
      this.attributes = new Map();
      this.listeners = new Map();
      this.style = {};
      this.className = "";
      this.textContent = "";
      this.hidden = false;
      this.disabled = false;
      this.value = "";
      this.classList = {
        tokens: () => new Set(this.className.split(/\s+/).filter(Boolean)),
        add: (...names) => { const s = this.classList.tokens(); names.forEach(n => s.add(n)); this.className = [...s].join(" "); },
        remove: (...names) => { const s = this.classList.tokens(); names.forEach(n => s.delete(n)); this.className = [...s].join(" "); },
        contains: (name) => this.classList.tokens().has(name),
        toggle: (name, force) => { const on = force === undefined ? !this.classList.contains(name) : Boolean(force); if (on) this.classList.add(name); else this.classList.remove(name); return on; },
      };
    }
    appendChild(child) {
      if (child.parentElement) child.remove();
      child.parentElement = this;
      this.children.push(child);
      return child;
    }
    append(...kids) { for (const k of kids) this.appendChild(k); }
    prepend(child) {
      if (child.parentElement) child.remove();
      child.parentElement = this;
      this.children.unshift(child);
    }
    insertBefore(node, ref) {
      if (node.parentElement) node.remove();
      node.parentElement = this;
      const idx = ref ? this.children.indexOf(ref) : -1;
      if (idx < 0) this.children.push(node);
      else this.children.splice(idx, 0, node);
      return node;
    }
    replaceChildren(...kids) {
      for (const c of this.children) c.parentElement = null;
      this.children = [];
      this.append(...kids);
    }
    remove() {
      if (!this.parentElement) return;
      const idx = this.parentElement.children.indexOf(this);
      if (idx >= 0) this.parentElement.children.splice(idx, 1);
      this.parentElement = null;
    }
    setAttribute(k, v) { this.attributes.set(k, String(v)); }
    getAttribute(k) { return this.attributes.get(k) ?? null; }
    addEventListener(type, fn) {
      if (!this.listeners.has(type)) this.listeners.set(type, []);
      this.listeners.get(type).push(fn);
    }
    click() {
      for (const fn of this.listeners.get("click") ?? []) fn({ stopPropagation() {}, preventDefault() {} });
      this.onclick?.();
    }
    showModal() { this.open = true; }
    close() { this.open = false; this.onclose?.(); }
    focus() {}
    matches(sel) {
      const [tag, ...classes] = sel.trim().split(".");
      if (tag && this.tagName !== tag.toUpperCase()) return false;
      return classes.every(c => this.classList.contains(c));
    }
    querySelectorAll(sel) {
      const out = [];
      const walk = (n) => {
        for (const c of n.children) {
          if (c.matches(sel)) out.push(c);
          walk(c);
        }
      };
      walk(this);
      return out;
    }
    querySelector(sel) { return this.querySelectorAll(sel)[0] ?? null; }
  }

  const byId = new Map();
  const body = new NavEl("body");
  for (const id of [
    "archive-page", "archive-list", "session-list", "session-archives",
    "archive-back", "archive-restore", "navigation-retry", "archive-empty",
    "navigation-toast", "session-search",
  ]) {
    const el = new NavEl("div");
    el.id = id;
    byId.set(id, el);
    body.appendChild(el);
  }
  const document = {
    body,
    activeElement: null,
    createElement: (tag) => new NavEl(tag),
    getElementById: (id) => byId.get(id) ?? null,
    addEventListener: () => {},
    querySelector: (sel) => body.querySelector(sel),
  };
  const window = { document, innerWidth: 1200, innerHeight: 800, addEventListener: () => {} };
  const context = vm.createContext({
    window,
    document,
    innerWidth: 1200,
    innerHeight: 800,
    localStorage: { getItem: () => null, setItem: () => {} },
    setTimeout,
    clearTimeout,
  });
  context.globalThis = context;
  const navSource = readFileSync(new URL("../src/renderer/conversations/navigation-view.js", import.meta.url), "utf8");
  vm.runInContext(navSource, context, { filename: "navigation-view.js" });
  const NavigationView = context.ArcaneNavigationView;

  const createdCwds = [];
  const sessions = [
    {
      id: "legacy-combat",
      name: "鸦巢酒馆遭遇战",
      cwd: "C:\\Users\\gm\\AppData\\Roaming\\arcane-desktop\\workspaces\\combat",
      internal: true,
      projectKey: "",
      sourceMode: "combat",
    },
    {
      id: "legacy-prep-fallback",
      name: "未选目录的旧备团",
      cwd: "C:\\Users\\gm\\AppData\\Roaming\\arcane-desktop\\workspaces\\prep",
      internal: true,
      projectKey: "",
      sourceMode: "prep",
    },
    {
      id: "pinned-combat",
      name: "置顶老跑团",
      cwd: "C:\\Users\\gm\\AppData\\Roaming\\arcane-desktop\\workspaces\\combat",
      internal: true,
      projectKey: "",
      pinnedOrder: 1,
      sourceMode: "combat",
    },
    {
      id: "real-combat-folder",
      name: "真实战役目录",
      cwd: "D:\\Campaigns\\combat",
      internal: false,
      projectKey: projectKey("D:\\Campaigns\\combat"),
      sourceMode: "prep",
    },
  ];

  const t = (key) => ({
    "navigation.unknownProject": "未指定目录",
    "navigation.pinned": "置顶",
    "navigation.projects": "项目",
    "navigation.newInProject": "在此项目新建会话",
    "navigation.menu": "会话操作",
    "navigation.search": "搜索",
    "navigation.searchPlaceholder": "搜索…",
    "navigation.searchEmpty": "无匹配",
    "navigation.archived": "已归档",
    "sessions.untitled": "(空会话)",
  }[key] ?? key);

  const view = new NavigationView({
    api: { sessionNavigation: async () => ({ ok: true, sessions }) },
    t,
    selected: () => "legacy-combat",
    open: async () => {},
    create: async (cwd) => { createdCwds.push(cwd); },
    changed: () => {},
    removed: () => {},
    empty: () => {},
  });
  await view.load();

  // 1. Both legacy combat and fallback prep sessions coalesce into one "未指定目录" group (key ""),
  //    while a genuine user folder named D:\Campaigns\combat stays its own "combat" project without collision.
  assert.equal(view.groups.size, 2);
  const unknownGroup = view.groups.get("");
  const realGroup = view.groups.get(projectKey("D:\\Campaigns\\combat"));
  assert.ok(unknownGroup, "internal sessions coalesce into the empty-key unknownProject group");
  assert.ok(realGroup, "real user project group exists separately");
  assert.equal(unknownGroup.title.textContent, "未指定目录");
  assert.equal(unknownGroup.root.querySelector(".nav-project-toggle").title, "未指定目录");
  assert.equal(unknownGroup.root.querySelector(".nav-project-new").disabled, true, "cannot create a project session inside internal workspace");
  assert.equal(unknownGroup.children.children.length, 2);

  // Real folder named "combat" does not collide with internal workspaces/combat basename
  assert.equal(realGroup.title.textContent, "combat");
  const realAdd = realGroup.root.querySelector(".nav-project-new");
  assert.equal(realAdd.disabled, false);
  realAdd.click();
  assert.deepEqual(createdCwds, ["D:\\Campaigns\\combat"]);

  // 2. Tooltips, pinned subtitle, and search dialog never leak AppData\...\workspaces\combat
  assert.equal(view.items.get("legacy-combat").title, "");
  assert.equal(view.items.get("pinned-combat").title, "");
  assert.equal(view.items.get("pinned-combat").querySelector(".s-meta").textContent, "未指定目录");

  view.search();
  const dialog = body.querySelector("dialog");
  assert.ok(dialog);
  const searchInput = dialog.querySelector("input");
  searchInput.value = "AppData";
  searchInput.oninput();
  assert.equal(dialog.querySelectorAll("button.search-result").length, 0, "hidden internal workspace path must not match search");
  searchInput.value = "鸦巢酒馆";
  searchInput.oninput();
  const hits = dialog.querySelectorAll("button.search-result");
  assert.equal(hits.length, 1);
  assert.equal(hits[0].querySelector(".s-meta").textContent, "未指定目录");
});
