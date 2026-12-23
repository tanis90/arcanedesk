import assert from "node:assert/strict";
import { existsSync, mkdtempSync, mkdirSync, readFileSync, symlinkSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import path from "node:path";
import test from "node:test";

import { SessionManager } from "@earendil-works/pi-coding-agent";
import {
  ARCANE_SESSION_MARKER,
  attachUnifiedSession,
  claimSessionMode,
  claimUnifiedSession,
  createUnifiedSessionManager,
  isDescendantPath,
  isPathInside,
  openUnifiedSessionManager,
  readSessionMode,
  readUnifiedStoredSession,
  sessionDirForMode,
  sessionDirectoryForPath,
  SessionModeError,
} from "../src/main/session-mode.js";

function tempLayout() {
  const root = mkdtempSync(path.join(tmpdir(), "arcane-native-session-mode-"));
  const agentDir = path.join(root, "agent");
  const cwdA = path.join(root, "project-a");
  const cwdB = path.join(root, "project-b");
  mkdirSync(agentDir, { recursive: true });
  mkdirSync(cwdA);
  mkdirSync(cwdB);
  return {
    root,
    agentDir,
    cwdA,
    cwdB,
    combatDir: sessionDirForMode(agentDir, "combat"),
    prepDir: sessionDirForMode(agentDir, "prep"),
  };
}

function appendPersistedTurn(manager, label) {
  manager.appendMessage({ role: "user", content: `hello-${label}`, timestamp: Date.now() });
  manager.appendMessage({
    role: "assistant",
    content: [{ type: "text", text: `world-${label}` }],
    api: "openai-completions",
    provider: "test",
    model: "test",
    usage: {
      input: 0,
      output: 0,
      cacheRead: 0,
      cacheWrite: 0,
      totalTokens: 0,
      cost: { input: 0, output: 0, cacheRead: 0, cacheWrite: 0, total: 0 },
    },
    stopReason: "stop",
    timestamp: Date.now(),
  });
}

test("uses two Pi-native direct session directories", () => {
  const { agentDir, combatDir, prepDir } = tempLayout();
  assert.equal(combatDir, path.join(agentDir, "sessions", "arcane-desktop-combat"));
  assert.equal(prepDir, path.join(agentDir, "sessions", "arcane-desktop-prep"));
  assert.notEqual(combatDir, prepDir);
});

test("stores the mode marker inside Pi JSONL on first assistant flush", () => {
  const { cwdA, prepDir } = tempLayout();
  const manager = SessionManager.create(cwdA, prepDir);
  const sessionFile = manager.getSessionFile();

  claimSessionMode(manager, "prep");
  assert.equal(existsSync(sessionFile), false, "Pi defers a new JSONL until an assistant message exists");
  assert.equal(readSessionMode(manager), "prep");

  appendPersistedTurn(manager, "prep");
  assert.equal(existsSync(sessionFile), true);
  const lines = readFileSync(sessionFile, "utf8").trim().split("\n").map(line => JSON.parse(line));
  assert.equal(lines[0].type, "session");
  assert.equal(lines[1].type, "custom");
  assert.equal(lines[1].customType, ARCANE_SESSION_MARKER);
  assert.deepEqual(lines[1].data, { mode: "prep", schemaVersion: 1 });

  const reopened = SessionManager.open(sessionFile, prepDir);
  assert.equal(readSessionMode(reopened), "prep");
});

test("custom sessionDir keeps modes physical and still filters prep projects by header cwd", async () => {
  const { cwdA, cwdB, combatDir, prepDir } = tempLayout();
  const sessions = [
    { cwd: cwdA, dir: combatDir, mode: "combat", label: "combat-a" },
    { cwd: cwdB, dir: combatDir, mode: "combat", label: "combat-b" },
    { cwd: cwdA, dir: prepDir, mode: "prep", label: "prep-a" },
  ];
  for (const item of sessions) {
    const manager = SessionManager.create(item.cwd, item.dir);
    claimSessionMode(manager, item.mode);
    appendPersistedTurn(manager, item.label);
  }

  const combatA = await SessionManager.list(cwdA, combatDir);
  const combatB = await SessionManager.list(cwdB, combatDir);
  const prepA = await SessionManager.list(cwdA, prepDir);
  assert.equal(combatA.length, 1);
  assert.equal(combatB.length, 1);
  assert.equal(prepA.length, 1);
  assert.match(combatA[0].firstMessage, /combat-a/);
  assert.match(prepA[0].firstMessage, /prep-a/);
});

test("rejects missing or conflicting markers instead of silently defaulting to combat", () => {
  const { cwdA, combatDir } = tempLayout();
  const unmarked = SessionManager.create(cwdA, combatDir);
  appendPersistedTurn(unmarked, "legacy");
  const unmarkedFile = unmarked.getSessionFile();
  assert.throws(
    () => claimSessionMode(SessionManager.open(unmarkedFile, combatDir), "combat"),
    (error) => error instanceof SessionModeError && error.code === "SESSION_MODE_MISSING"
  );

  const marked = SessionManager.create(cwdA, combatDir);
  claimSessionMode(marked, "combat");
  assert.throws(
    () => claimSessionMode(marked, "prep"),
    (error) => error instanceof SessionModeError && error.code === "SESSION_MODE_MISMATCH"
  );
});

test("mode directory containment rejects traversal and sibling-prefix paths", () => {
  const { root, combatDir } = tempLayout();
  const child = path.join(combatDir, "session.jsonl");
  const siblingPrefix = path.join(root, "agent", "sessions", "arcane-desktop-combat-copy", "session.jsonl");
  assert.equal(isPathInside(combatDir, child), true);
  assert.equal(isPathInside(combatDir, path.join(combatDir, "..", "arcane-desktop-prep", "session.jsonl")), false);
  assert.equal(isPathInside(combatDir, siblingPrefix), false);
  assert.equal(isPathInside(combatDir, combatDir), false);
});

test("a not-yet-created child under a symlinked directory still counts as inside", (t) => {
  // 回归（2026-09-11 CI macOS/Windows）：root 存在时走 realpath、候选不存在时
  // 曾退回裸 resolve，规范不一致把 "alias/new.jsonl" 误判为目录外（mac /var
  // symlink、Windows 8.3 短名同机理）。
  const { root } = tempLayout();
  const real = path.join(root, "real-prep");
  mkdirSync(real);
  const alias = path.join(root, "alias-prep");
  try {
    symlinkSync(real, alias, "dir");
  } catch {
    // Windows 无 symlink 权限时用 junction（免管理员）达到同样的 reparse 效果。
    try {
      symlinkSync(real, alias, "junction");
    } catch (error) {
      t.skip(`symlink/junction unavailable on this host: ${error.message}`);
      return;
    }
  }
  assert.equal(isPathInside(alias, path.join(alias, "new-session.jsonl")), true);
  assert.equal(isPathInside(alias, path.join(alias, "nested", "deep-session.jsonl")), true);
  assert.equal(isPathInside(alias, path.join(root, "elsewhere", "x.jsonl")), false);
});

test("directory containment has the same boundary semantics on Windows and POSIX", () => {
  const windowsRoot = "C:\\Users\\dm\\.pi\\agent\\sessions\\arcane-desktop-combat";
  assert.equal(isDescendantPath(path.win32, windowsRoot, path.win32.join(windowsRoot, "session.jsonl")), true);
  assert.equal(
    isDescendantPath(path.win32, windowsRoot, "C:\\Users\\dm\\.pi\\agent\\sessions\\arcane-desktop-combat-copy\\session.jsonl"),
    false
  );
  assert.equal(isDescendantPath(path.win32, windowsRoot, "D:\\sessions\\session.jsonl"), false);

  const posixRoot = "/Users/dm/.pi/agent/sessions/arcane-desktop-combat";
  assert.equal(isDescendantPath(path.posix, posixRoot, path.posix.join(posixRoot, "session.jsonl")), true);
  assert.equal(
    isDescendantPath(path.posix, posixRoot, "/Users/dm/.pi/agent/sessions/arcane-desktop-combat-copy/session.jsonl"),
    false
  );
  assert.equal(isDescendantPath(path.posix, posixRoot, "/Users/dm/.pi/agent/sessions/arcane-desktop-prep/session.jsonl"), false);
});


/**
 * @param {string} file
 * @param {Record<string, any>} header
 * @param {"prep" | "combat"} mode
 * @param {string[]} [messages]
 * @returns {string}
 */
function writeRawSession(file, header, mode, messages = []) {
  mkdirSync(path.dirname(file), { recursive: true });
  const lines = [
    { type: "session", ...header },
    { type: "custom", customType: ARCANE_SESSION_MARKER, data: { mode, schemaVersion: 1 } },
    ...messages.map(content => ({ type: "message", message: { role: "user", content, timestamp: 1 } })),
  ];
  writeFileSync(file, lines.map(line => JSON.stringify(line)).join("\n") + "\n");
  return file;
}

test("unified claim: new sessions land in prep with prep marker; historical combat opens at original path", () => {
  const { agentDir, cwdA, combatDir } = tempLayout();
  const created = createUnifiedSessionManager({ cwd: cwdA, agentDir, SessionManager });
  const file = created.getSessionFile();
  assert.equal(sessionDirectoryForPath(agentDir, file), "prep");
  assert.equal(readSessionMode(created), "prep");
  assert.equal(existsSync(file), true, "new unified session identity is persisted before first turn");

  const combat = SessionManager.create(cwdA, combatDir);
  claimSessionMode(combat, "combat");
  appendPersistedTurn(combat, "historical-combat");
  const combatFile = combat.getSessionFile();
  const before = readFileSync(combatFile, "utf8");

  const opened = openUnifiedSessionManager({ sessionPath: combatFile, agentDir, SessionManager });
  assert.equal(opened.getSessionFile(), combatFile);
  assert.equal(readSessionMode(opened), "combat");
  assert.equal(readFileSync(combatFile, "utf8"), before, "opening history never rewrites it");
  assert.equal(claimUnifiedSession(opened, { agentDir }).sourceMode, "combat");
  assert.equal(attachUnifiedSession(opened, { agentDir }).mode, "combat");

  const externalDir = mkdtempSync(path.join(tmpdir(), "arcane-external-"));
  const external = SessionManager.create(cwdA, externalDir);
  claimSessionMode(external, "combat");
  appendPersistedTurn(external, "external");
  assert.throws(
    () => openUnifiedSessionManager({ sessionPath: external.getSessionFile(), agentDir, SessionManager }),
    (error) => error instanceof SessionModeError && error.code === "SESSION_PATH_OUTSIDE_UNIFIED_DIR"
  );
});

test("unified directory rules: combat dir only combat; prep dir prep or historical combat fork; external rejected", () => {
  const { agentDir, cwdA, combatDir, prepDir } = tempLayout();
  const combatFile = writeRawSession(path.join(combatDir, "combat.jsonl"), { id: "combat-1", cwd: cwdA }, "combat");
  const prepFile = writeRawSession(path.join(prepDir, "prep.jsonl"), { id: "prep-1", cwd: cwdA }, "prep");
  assert.equal(readUnifiedStoredSession({ agentDir, sessionPath: combatFile }).sourceMode, "combat");
  assert.equal(readUnifiedStoredSession({ agentDir, sessionPath: prepFile }).sourceMode, "prep");

  const prepInCombat = writeRawSession(path.join(combatDir, "wrong.jsonl"), { id: "wrong-1", cwd: cwdA }, "prep");
  assert.throws(() => readUnifiedStoredSession({ agentDir, sessionPath: prepInCombat }), { code: "SESSION_SOURCE_REJECTED" });

  const strayCombat = writeRawSession(path.join(prepDir, "stray.jsonl"), { id: "stray-1", cwd: cwdA }, "combat");
  assert.throws(() => readUnifiedStoredSession({ agentDir, sessionPath: strayCombat }), { code: "SESSION_SOURCE_REJECTED" });

  const forkedCombat = writeRawSession(
    path.join(prepDir, "forked.jsonl"),
    { id: "forked-1", cwd: cwdA, parentSession: path.resolve(combatFile) },
    "combat",
    ["forked"]
  );
  assert.equal(readUnifiedStoredSession({ agentDir, sessionPath: forkedCombat }).sourceMode, "combat");
  const manager = openUnifiedSessionManager({ sessionPath: forkedCombat, agentDir, SessionManager });
  assert.equal(claimUnifiedSession(manager, { agentDir }).sourceMode, "combat");

  const externalDir = mkdtempSync(path.join(tmpdir(), "arcane-external-"));
  const external = writeRawSession(path.join(externalDir, "outside.jsonl"), { id: "outside-1", cwd: cwdA }, "combat");
  assert.throws(() => readUnifiedStoredSession({ agentDir, sessionPath: external }), { code: "SESSION_PATH_OUTSIDE_UNIFIED_DIR" });

  assert.throws(() => claimUnifiedSession(SessionManager.create(cwdA, combatDir), { agentDir }), { code: "SESSION_SOURCE_REJECTED" });
  const unmarked = path.join(prepDir, "unmarked.jsonl");
  writeFileSync(unmarked, JSON.stringify({ type: "session", id: "unmarked", cwd: cwdA }) + "\n");
  assert.throws(() => claimUnifiedSession(SessionManager.open(unmarked, prepDir), { agentDir }), { code: "SESSION_MODE_MISSING" });
});
