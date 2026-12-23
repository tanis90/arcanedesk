import test from "node:test";
import assert from "node:assert/strict";
import { parseNotificationSettings, serializeNotificationSettings } from "../src/main/conversations/notification-settings.js";
import { buildNoticeTarget, findReplyAnchor, matchesReplyAnchor, replyAnchorFromEvent, routeNotification, sanitizeNotice } from "../src/main/conversations/notification-routing.js";

test("missing settings default on; legacy false is preserved; malformed objects are storage errors", () => {
  assert.deepEqual(parseNotificationSettings(undefined), { enabled: true, storageError: false, schemaVersion: 1, updatedAt: null });
  assert.equal(parseNotificationSettings(JSON.stringify({ enabled: false })).enabled, false);
  assert.equal(parseNotificationSettings(JSON.stringify({ enabled: false })).storageError, false);
  assert.equal(parseNotificationSettings(JSON.stringify({ enabled: true })).enabled, true);
  for (const raw of ["{", "null", "[]", "{}", JSON.stringify({ enabled: "false" }), JSON.stringify({ schemaVersion: 9, enabled: false })]) {
    const parsed = parseNotificationSettings(raw);
    assert.equal(parsed.enabled, true, raw);
    assert.equal(parsed.storageError, true, raw);
  }
  const saved = JSON.parse(serializeNotificationSettings({ enabled: false, updatedAt: 123 }));
  assert.deepEqual(saved, { schemaVersion: 1, enabled: false, updatedAt: 123 });
});

test("routing policy covers disabled, current, other-session, background native and unsupported OS", () => {
  const base = { enabled: true, appInForeground: false, currentSession: "B", osSupported: true, sessionId: "A" };
  assert.equal(routeNotification({ ...base, enabled: false }).channel, "none");
  assert.equal(routeNotification({ ...base, appInForeground: true, currentSession: "A" }).channel, "none");
  assert.equal(routeNotification({ ...base, appInForeground: true, currentSession: "B" }).channel, "toast");
  assert.equal(routeNotification({ ...base, appInForeground: true, currentSession: "B", osSupported: false }).channel, "toast");
  assert.equal(routeNotification(base).channel, "native");
  assert.equal(routeNotification({ ...base, osSupported: false }).channel, "none");
});

test("reply anchors match live keys and legacy history pagination keys", () => {
  assert.equal(replyAnchorFromEvent({ type: "message_delta", role: "assistant", key: "assistant:1" }), null);
  assert.equal(replyAnchorFromEvent({ type: "message", role: "user", key: "user:1" }), null);
  assert.equal(replyAnchorFromEvent({ type: "message", role: "assistant", key: "assistant:100" }), "assistant:100");
  const history = [
    { key: "assistant:99", legacyKey: "assistant:99", text: "old" },
    { key: "message:abc", legacyKey: "assistant:100", text: "latest" },
  ];
  assert.equal(matchesReplyAnchor("assistant:100", history[1]), true);
  assert.equal(findReplyAnchor(history, "assistant:100"), history[1]);
  const plain = [{ key: "assistant:101", legacyKey: "assistant:101" }];
  assert.equal(findReplyAnchor(plain, "assistant:101"), plain[0]);
  assert.equal(findReplyAnchor(history, "assistant:404"), null);
});

test("notice sanitization and target keep only anchors and never message bodies", () => {
  const raw = { sessionId: "A", taskId: "a", key: "task:a:failed", kind: "failed", name: "A", mode: "prep",
    replyKey: "message:1", text: "PRIVATE_BODY", args: { secret: "PRIVATE_ARGS" } };
  const clean = sanitizeNotice(raw);
  assert.deepEqual(clean, { sessionId: "A", taskId: "a", key: "task:a:failed", kind: "failed", name: "A", mode: "prep", replyKey: "message:1" });
  assert.deepEqual(buildNoticeTarget({ sessionId: "A", taskId: "a", key: "task:a:failed", kind: "failed", replyKey: null }),
    { sessionId: "A", taskId: "a", key: "task:a:failed", kind: "failed", replyKey: null });
});
