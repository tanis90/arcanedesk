import test from "node:test";
import assert from "node:assert/strict";
import { mkdtempSync, readFileSync, writeFileSync, mkdirSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import path from "node:path";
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
