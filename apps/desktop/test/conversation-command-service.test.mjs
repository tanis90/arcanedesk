import assert from "node:assert/strict";
import { createHash } from "node:crypto";
import { existsSync, mkdtempSync } from "node:fs";
import os from "node:os";
import path from "node:path";
import test from "node:test";

import {
  ConversationCommandService,
  MAX_IMAGE_B64,
  toPetSnapshot,
} from "../src/main/conversation-command-service.js";

function makeCoordinator(sessionId) {
  const commands = new Map();
  const attentions = new Map([[`att-${sessionId}`, { id: `att-${sessionId}`, taskId: "task-1", state: "pending", question: "Q?" }]]);
  const inputs = new Map();
  const calls = { respond: [], cancel: [], steer: [] };
  return {
    calls,
    attentions,
    inputs,
    respond({ commandId, taskId, attentionId, response }) {
      calls.respond.push({ commandId, taskId, attentionId, response });
      if (typeof commandId !== "string" || !commandId || typeof response !== "string" || !response.trim()) {
        return { ok: false, code: "INVALID_RESPONSE" };
      }
      const fingerprint = createHash("sha256").update(JSON.stringify({ taskId, attentionId, response })).digest("hex");
      const previous = commands.get(commandId);
      if (previous) return previous.fingerprint === fingerprint ? { ...previous.ack, duplicate: true } : { ok: false, code: "COMMAND_CONFLICT" };
      const attention = attentions.get(attentionId);
      if (taskId !== "task-1" || attention?.taskId !== taskId || attention?.state !== "pending") {
        return { ok: false, code: "STALE_ATTENTION" };
      }
      attention.state = "answered";
      const ack = { ok: true, commandId, sessionId, taskId, attentionId };
      commands.set(commandId, { fingerprint, ack });
      return ack;
    },
    cancelQueuedInput(inputId) {
      calls.cancel.push(inputId);
      return inputId === "q1" ? { ok: true, commandId: "cmd-q1" } : { ok: false, code: "STALE_INPUT" };
    },
    steerQueuedInput(inputId) {
      calls.steer.push(inputId);
      return inputId === "q1" ? { ok: true, commandId: "cmd-q1" } : { ok: false, code: "STALE_INPUT" };
    },
  };
}

function makeHost(id, overrides = {}) {
  const dir = mkdtempSync(path.join(os.tmpdir(), "arcane-command-"));
  const coordinator = makeCoordinator(id);
  const submitCalls = [];
  const aborts = [];
  const compactCalls = [];
  const snapshotQueries = [];
  let payload = overrides.payload ?? {
    session: { id, name: "Session A", path: "C:/secret/session.jsonl" },
    busy: false,
    task: null,
    attentions: [],
    approvals: [],
    inputs: [],
    history: [],
    historyPage: { total: 0, lastKey: null, hasOlder: false, hasNewer: false },
    modelLabel: "provider/model-secret",
    pendingModel: { providerId: "secret", modelId: "secret" },
  };
  const host = {
    generation: 5,
    profile: { mode: "prep" },
    cwd: () => dir,
    dir,
    coordinator,
    submitCalls,
    aborts,
    compactCalls,
    snapshotQueries,
    get payload() { return payload; },
    set payload(value) { payload = value; },
    describeCurrent: () => ({ id, name: "Session A" }),
    missingApiKeyForCurrentModel: () => null,
    busy: false,
    submitInput(text, images, commandId, prepare, replacesInputId) {
      const prepared = prepare ? prepare(text, images) : text;
      submitCalls.push({ text, images, commandId, replacesInputId, prepared });
      const fingerprint = createHash("sha256").update(JSON.stringify({ text, images })).digest("hex");
      const previous = coordinator.commands?.get?.(commandId);
      if (commandId && submitCalls.filter((call) => call.commandId === commandId).length > 1) {
        return { ok: true, duplicate: true, commandId, sessionId: id };
      }
      void previous;
      return { ok: true, status: "accepted", commandId: commandId ?? null, inputId: `input-${submitCalls.length}`, sessionId: id, taskId: "task-1", disposition: "new_task", delivery: null };
    },
    async abort(taskId) {
      aborts.push(taskId);
      return { ok: true };
    },
    async compact(instructions) {
      compactCalls.push(instructions);
      return { ok: true, tokensBefore: 100 };
    },
    taskCoordinator: () => coordinator,
    currentPayload(query) {
      snapshotQueries.push(query);
      return structuredClone(payload);
    },
    ...overrides,
  };
  return host;
}

function harness({ hosts = {}, bound = "s1", options = {} } = {}) {
  const hostMap = new Map(Object.entries(hosts));
  const calls = { submitted: [], steered: [], snapshots: [], opened: [] };
  const service = new ConversationCommandService({
    findHost: async (sessionId) => hostMap.get(sessionId) ?? null,
    getPetBoundSessionId: () => bound,
    onSubmitted: (args) => calls.submitted.push(args),
    onSteered: (args) => calls.steered.push(args),
    onSnapshot: (...args) => calls.snapshots.push(args),
    openNotificationTarget: async (notice, context) => {
      calls.opened.push({ notice, context });
      return { ok: true, action: "pet-bound" };
    },
    ...options,
  });
  return { service, calls, hostMap };
}

test("submit sanitizes images, saves prep inbox files and reuses host commandId idempotency", async () => {
  const host = makeHost("s1");
  const { service, calls } = harness({ hosts: { s1: host } });
  const images = Array.from({ length: 8 }, (_, index) => ({
    data: Buffer.from(`image-${index}`).toString("base64"),
    mimeType: "image/png",
  }));
  images.push({ data: "x", mimeType: "image/svg+xml" });
  const first = await service.submit({ caller: "main", sessionId: "s1", mode: "prep" }, {
    text: "hello",
    images,
    commandId: "cmd-1",
  });
  assert.equal(first.ok, true);
  assert.equal(first.mode, "prep");
  assert.equal(host.submitCalls.length, 1);
  assert.equal(host.submitCalls[0].images.length, 6);
  assert.equal(host.submitCalls[0].commandId, "cmd-1");
  assert.match(host.submitCalls[0].prepared, /附带图片已存为本地文件/);
  const inboxFile = host.submitCalls[0].prepared.match(/\[附带图片已存为本地文件:(.+)\]/)[1].split(";")[0];
  assert.equal(existsSync(inboxFile), true);
  assert.equal(calls.submitted.length, 1);
  assert.equal(calls.submitted[0].inputText, "hello");
  assert.equal(calls.submitted[0].imageCount, 6);

  const duplicate = await service.submit({ caller: "main", sessionId: "s1" }, { text: "hello", images, commandId: "cmd-1" });
  assert.equal(duplicate.duplicate, true);

  const tooBig = await service.submit({ caller: "main", sessionId: "s1", mode: "prep" }, {
    text: "big",
    images: [{ data: "a".repeat(MAX_IMAGE_B64 + 1), mimeType: "image/png" }],
    commandId: "cmd-big",
  });
  assert.equal(tooBig.ok, true);
  assert.equal(host.submitCalls.at(-1).images.length, 0);
});

test("submit validates empty input, commandId, project, provider key and compact", async () => {
  const host = makeHost("s1");
  host.missingApiKeyForCurrentModel = () => ({ providerId: "p" });
  const { service } = harness({ hosts: { s1: host } });
  assert.equal((await service.submit({ caller: "main", sessionId: "s1" }, { text: "" })).code, "INVALID_MESSAGE");
  assert.equal((await service.submit({ caller: "main", sessionId: "s1" }, { text: "x", commandId: "" })).code, "INVALID_COMMAND_ID");
  const missingKey = await service.submit({ caller: "main", sessionId: "s1" }, { text: "x" });
  assert.equal(missingKey.code, "MODEL_PROVIDER_KEY_REQUIRED");
  assert.equal(missingKey.providerId, "p");

  host.missingApiKeyForCurrentModel = () => null;
  const compact = await service.submit({ caller: "main", sessionId: "s1", mode: "prep" }, { text: "/compact focus" });
  assert.equal(compact.compacted, true);
  assert.deepEqual(host.compactCalls, ["focus"]);

  host.busy = true;
  const busy = await service.submit({ caller: "main", sessionId: "s1" }, { text: "/compact" });
  assert.equal(busy.ok, false);
  assert.equal(busy.compacted, true);

  const projectUnavailable = harness({
    hosts: { s1: host },
    options: { validateProject: () => ({ ok: false, code: "PROJECT_UNAVAILABLE", error: "missing" }) },
  });
  assert.equal((await projectUnavailable.service.submit({ caller: "main", sessionId: "s1" }, { text: "x" })).code, "PROJECT_UNAVAILABLE");
});

test("pet calls require bound session and fresh mode generation; deleted/retired hosts fail closed", async () => {
  const host = makeHost("s1");
  const other = makeHost("s2");
  const { service } = harness({ hosts: { s1: host, s2: other }, bound: "s1" });

  const ok = await service.submit({ caller: "pet", sessionId: "s1", mode: "prep", generation: 5 }, { text: "hi" });
  assert.equal(ok.ok, true);
  assert.equal((await service.submit({ caller: "pet", sessionId: "s2", mode: "prep", generation: 5 }, { text: "hi" })).code, "SESSION_NOT_BOUND");
  assert.equal((await service.submit({ caller: "pet", sessionId: "s1", mode: "prep" }, { text: "hi" })).code, "INVALID_MODE_CONTEXT");
  assert.equal((await service.submit({ caller: "pet", sessionId: "s1", mode: "prep", generation: 4 }, { text: "hi" })).code, "STALE_MODE_CONTEXT");
  assert.equal((await service.submit({ caller: "pet", sessionId: "s1", mode: "combat", generation: 5 }, { text: "hi" })).code, "STALE_MODE_CONTEXT");
  assert.equal((await service.submit({ caller: "pet", sessionId: "s1", mode: "weird", generation: 5 }, { text: "hi" })).code, "INVALID_MODE_CONTEXT");
  assert.equal((await service.submit({ caller: "robot", sessionId: "s1" }, { text: "hi" })).code, "UNTRUSTED_CALLER");
  assert.equal((await service.submit({ caller: "main", sessionId: "s1", generation: 4 }, { text: "hi" })).code, "STALE_MODE_CONTEXT");

  host.deleting = true;
  assert.equal((await service.submit({ caller: "main", sessionId: "s1" }, { text: "hi" })).code, "SESSION_DELETING");
  host.deleting = false;
  host.retired = true;
  assert.equal((await service.abort({ caller: "main", sessionId: "s1" })).code, "SESSION_RETIRED");
  assert.equal((await service.snapshot({ caller: "main", sessionId: "missing" })).code, "SESSION_NOT_FOUND");
});

test("abort, respond and queuedInput reuse coordinator semantics and reject approval channel", async () => {
  const host = makeHost("s1");
  const { service, calls } = harness({ hosts: { s1: host } });

  const aborted = await service.abort({ caller: "main", sessionId: "s1", taskId: "task-9" });
  assert.equal(aborted.ok, true);
  assert.deepEqual(host.aborts, ["task-9"]);

  const petApproval = await service.respond(
    { caller: "pet", sessionId: "s1", mode: "prep", generation: 5 },
    { approvalId: "appr-1", approved: true, commandId: "c", attentionId: "att-s1", response: "yes" },
  );
  assert.equal(petApproval.code, "APPROVAL_NOT_ALLOWED");
  const mainApproval = await service.respond({ caller: "main", sessionId: "s1" }, { approvalId: "appr-1" });
  assert.equal(mainApproval.code, "APPROVAL_CHANNEL_UNSUPPORTED");

  const respondPayload = { commandId: "resp-1", taskId: "task-1", attentionId: "att-s1", response: "42" };
  const first = await service.respond({ caller: "main", sessionId: "s1", taskId: "task-1" }, respondPayload);
  assert.equal(first.ok, true);
  const duplicate = await service.respond({ caller: "main", sessionId: "s1", taskId: "task-1" }, respondPayload);
  assert.equal(duplicate.duplicate, true);
  const conflict = await service.respond({ caller: "main", sessionId: "s1", taskId: "task-1" }, { ...respondPayload, response: "43" });
  assert.equal(conflict.code, "COMMAND_CONFLICT");
  assert.equal((await service.respond({ caller: "main", sessionId: "s1" }, { ...respondPayload, commandId: "resp-2", response: "" })).code, "INVALID_RESPONSE");

  assert.equal((await service.queuedInput({ caller: "main", sessionId: "s1" }, { inputId: "q1", action: "cancel" })).ok, true);
  assert.equal((await service.queuedInput({ caller: "main", sessionId: "s1" }, { inputId: "q1", action: "steer" })).ok, true);
  assert.deepEqual(host.coordinator.calls.cancel, ["q1"]);
  assert.deepEqual(host.coordinator.calls.steer, ["q1"]);
  assert.equal(calls.steered.length, 1);
  assert.equal((await service.queuedInput({ caller: "main", sessionId: "s1" }, { inputId: "q1", action: "nope" })).code, "INVALID_REQUEST");
  assert.equal((await service.queuedInput({ caller: "main", sessionId: "s1" }, { inputId: "missing", action: "cancel" })).code, "STALE_INPUT");

  host.profile.mode = "combat";
  assert.equal((await service.queuedInput({ caller: "main", sessionId: "s1" }, { inputId: "q1", action: "cancel" })).code, "WRONG_MODE");
});

test("snapshots return full payload for main and a compact 20-message view for pet without model/provider data", async () => {
  const host = makeHost("s1");
  const history = Array.from({ length: 30 }, (_, index) => ({
    key: `k${index}`,
    role: index % 2 ? "assistant" : "user",
    ts: index,
    text: `message ${index}`,
    thinking: "secret-thinking",
    images: index === 10 ? [{ data: "base64", mimeType: "image/png" }] : undefined,
    toolCalls: index === 11 ? [{ id: "t1", name: "world_status", args: { secret: "x" }, hasResult: true, isError: false, resultText: "result".repeat(200) }] : undefined,
  }));
  host.payload = {
    session: { id: "s1", name: "Session A", path: "C:/secret/session.jsonl" },
    busy: true,
    task: { id: "task-1", state: "running", startedAt: 1, endedAt: null, modelToApply: { providerId: "secret", modelId: "secret" } },
    attentions: [{ id: "att-s1", taskId: "task-1", question: "Q?", options: ["a"], state: "pending", createdAt: 1 }],
    approvals: [{ approvalId: "appr-1", tool: "write" }],
    inputs: [
      { id: "i1", commandId: "c1", taskId: "task-1", state: "queued", text: "later", images: [{ data: "x" }], messageKey: "k1" },
      { id: "i2", commandId: "c2", taskId: "task-1", state: "consumed", text: "done", images: [] },
    ],
    history,
    historyPage: { total: 30, lastKey: "k29", hasOlder: true, hasNewer: false },
    modelLabel: "provider/model-secret",
    pendingModel: { providerId: "secret", modelId: "secret" },
    supportsImages: true,
    recoveryWarning: null,
  };
  const { service, calls } = harness({ hosts: { s1: host } });

  const main = await service.snapshot({ caller: "main", sessionId: "s1" });
  assert.equal(main.ok, true);
  assert.equal(main.history.length, 30);
  assert.equal(main.modelLabel, "provider/model-secret");
  assert.equal(main.mode, "prep");

  const pet = await service.snapshot({ caller: "pet", sessionId: "s1", mode: "prep", generation: 5, historyQuery: { limit: 100 } });
  assert.equal(pet.ok, true);
  assert.equal(pet.sessionId, "s1");
  assert.equal(pet.mode, "prep");
  assert.equal(pet.generation, 5);
  assert.equal(pet.history.length, 20);
  assert.equal(pet.history[0].key, "k10");
  assert.equal(pet.history.at(-1).key, "k29");
  assert.equal(pet.historyPage.hasOlder, true);
  assert.equal(pet.queuedCount, 1);
  assert.deepEqual(pet.queued[0], { id: "i1", commandId: "c1", text: "later", imageCount: 1 });
  assert.equal(pet.inputs[0].imageCount, 1);
  assert.equal(pet.requiresFullChat.approvals, 1);
  assert.equal(pet.task.state, "running");
  assert.equal("modelToApply" in pet.task, false);
  assert.equal("modelLabel" in pet, false);
  assert.equal("pendingModel" in pet, false);
  assert.equal(JSON.stringify(pet).includes("model-secret"), false);
  assert.equal(JSON.stringify(pet).includes("secret-thinking"), false);
  assert.equal(JSON.stringify(pet).includes("C:/secret"), false);
  const toolRow = pet.history.find((row) => row.key === "k11");
  assert.equal(toolRow.toolCalls[0].name, "world_status");
  assert.ok(toolRow.toolCalls[0].argsSummary.length <= 241);
  assert.ok(toolRow.toolCalls[0].resultSummary.length <= 401);
  assert.deepEqual(host.snapshotQueries.at(-1), { limit: 20 });
  assert.equal(calls.snapshots.length, 2);

  assert.equal(toPetSnapshot(host.payload, { sessionId: "s1", mode: "prep", generation: 5 }).history.length, 20);
});

test("openNotificationTarget validates the target session but does not require pet binding", async () => {
  const host = makeHost("s2");
  const { service, calls } = harness({ hosts: { s2: host }, bound: "s1" });
  const result = await service.openNotificationTarget({ sessionId: "s2", key: "task:t:completed", kind: "completed" }, { caller: "pet" });
  assert.equal(result.ok, true);
  assert.equal(result.action, "pet-bound");
  assert.equal(calls.opened.length, 1);
  assert.equal(calls.opened[0].context.caller, "pet");
  assert.equal(calls.opened[0].context.host, host);

  assert.equal((await service.openNotificationTarget({ sessionId: "missing" }, { caller: "main" })).code, "SESSION_NOT_FOUND");
  assert.equal((await service.openNotificationTarget({}, { caller: "main" })).code, "INVALID_NOTICE");
  host.deleting = true;
  assert.equal((await service.openNotificationTarget({ sessionId: "s2" }, { caller: "main" })).code, "SESSION_DELETING");
});
