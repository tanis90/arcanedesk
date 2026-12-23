import test from "node:test";
import assert from "node:assert/strict";
import { mkdtempSync } from "node:fs";
import os from "node:os";
import path from "node:path";
import { TaskCoordinator } from "../src/main/tasks/task-coordinator.js";
import { PendingInputs } from "../src/main/tasks/pending-inputs.js";

function deferred() { let resolve; const promise = new Promise(r => { resolve = r; }); return { promise, resolve }; }
const tick = () => new Promise(resolve => setImmediate(resolve));

test("stopping retains capacity until the SDK prompt settles", async () => {
  const { ExecutionScheduler } = await import("../src/main/scheduling/execution-scheduler.js");
  const scheduler = new ExecutionScheduler({ capacity: 1 }), prompt = deferred();
  const c = new TaskCoordinator({ sessionId: "A", scheduler, adapter: {
    prompt: () => prompt.promise, abort: async () => {},
  } });
  c.submit({ text: "run" }); await tick();
  const stop = c.stop(c.task.id); await tick();
  assert.equal(c.task.state, "stopping"); assert.equal(scheduler.active.size, 1);
  prompt.resolve(); await stop;
  assert.equal(c.task.state, "stopped"); assert.equal(scheduler.active.size, 0);
});

test("supplement received during a prompt continues the same task", async () => {
  const gate = deferred(), calls = [];
  const c = new TaskCoordinator({ sessionId: "A", adapter: {
    prompt: async text => { calls.push(text); await gate.promise; },
  } });
  const first = c.submit({ text: "first" }); await tick();
  const second = c.submit({ text: "second" }); assert.equal(second.taskId, first.taskId);
  gate.resolve(); await c.run;
  assert.deepEqual(calls, ["first", "second"]); assert.equal(c.task.state, "completed");
});

test("acceptance precedes execution; identical command retry executes once and changed content conflicts", async () => {
  const gate = deferred(); const calls = [];
  const coordinator = new TaskCoordinator({ sessionId: "A", adapter: {
    prompt: async text => { calls.push(text); await gate.promise; },
  } });
  const ack = coordinator.submit({ commandId: "one", text: "hello" });
  assert.equal(ack.status, "accepted");
  assert.deepEqual(calls, []);
  assert.equal(coordinator.submit({ commandId: "one", text: "hello" }).duplicate, true);
  assert.equal(coordinator.submit({ commandId: "one", text: "different" }).code, "COMMAND_CONFLICT");
  await tick(); assert.deepEqual(calls, ["hello"]);
  gate.resolve(); await coordinator.run;
  assert.equal(coordinator.task.state, "completed");
});

test("queued input is consumed when the model starts; a missed end-of-turn steer is drained", async () => {
  const gate = deferred(); const calls = [];
  let coordinator;
  const adapter = {
    isStreaming: () => true,
    async prompt(text) {
      calls.push(text);
      coordinator.observe({ type: "message_start", message: { role: "user", content: text } });
      coordinator.observe({ type: "message_start", message: { role: "assistant" } });
      if (text === "first") await gate.promise;
    },
    steer(text) { coordinator.observe({ type: "queue_update", steering: [text] }); },
    clearQueue() {},
  };
  coordinator = new TaskCoordinator({ sessionId: "A", adapter });
  const first = coordinator.submit({ commandId: "first", text: "first" });
  await tick();
  const second = coordinator.submit({ commandId: "second", text: "second" });
  assert.equal(second.taskId, first.taskId);
  assert.equal(coordinator.inputs.get(second.inputId).state, "queued");
  gate.resolve(); await coordinator.run;
  assert.deepEqual(calls, ["first", "second"]);
  assert.equal(coordinator.inputs.get(second.inputId).state, "consumed");
});

test("failed persistence never acknowledges or dispatches an input", async () => {
  let calls = 0;
  const pending = new PendingInputs(); pending.save = () => { throw new Error("disk full"); };
  const coordinator = new TaskCoordinator({ sessionId: "A", pending, adapter: { prompt: async () => { calls++; } } });
  assert.throws(() => coordinator.submit({ text: "work" }), /disk full/);
  await tick(); assert.equal(calls, 0); assert.equal(coordinator.task, null);
});

test("already consumed steering is not prompted a second time", async () => {
  const gate = deferred(); const calls = [];
  let coordinator;
  coordinator = new TaskCoordinator({ sessionId: "A", adapter: {
    isStreaming: () => true,
    async prompt(text) { calls.push(text); coordinator.observe({ type: "message_start", message: { role: "user", content: text } }); coordinator.observe({ type: "message_start", message: { role: "assistant" } }); await gate.promise; },
    steer(text) {
      coordinator.observe({ type: "queue_update", steering: [text] });
      coordinator.observe({ type: "message_start", message: { role: "user", content: text } });
      coordinator.observe({ type: "message_start", message: { role: "assistant" } });
    }, clearQueue() {},
  } });
  coordinator.submit({ text: "first" }); await tick();
  const ack = coordinator.submit({ text: "second" });
  assert.equal(coordinator.inputs.get(ack.inputId).state, "consumed");
  gate.resolve(); await coordinator.run;
  assert.deepEqual(calls, ["first"]);
});

test("stop cancels undelivered inputs and an old task cannot stop the next one", async () => {
  const gate = deferred();
  const coordinator = new TaskCoordinator({ sessionId: "A", adapter: {
    prompt: () => gate.promise, abort: async () => gate.resolve(), clearQueue() {},
  } });
  const first = coordinator.submit({ text: "first" }); await tick();
  const second = coordinator.submit({ text: "second" });
  const stopped = coordinator.stop(first.taskId);
  assert.equal(coordinator.submit({ text: "too late" }).code, "TASK_STOPPING");
  await stopped;
  assert.equal(coordinator.inputs.get(second.inputId).state, "cancelled");
  const third = coordinator.submit({ text: "third" });
  assert.notEqual(third.taskId, first.taskId);
  assert.equal((await coordinator.stop(first.taskId)).code, "STALE_TASK");
  await coordinator.run;
});

test("input submitted on the terminal event starts a subsequent task despite the old promise cleanup", async () => {
  const calls = []; let coordinator; let next;
  coordinator = new TaskCoordinator({ sessionId: "A", adapter: { prompt: async text => { calls.push(text); } },
    emit: event => {
      if (event.type === "task_state" && event.task.state === "completed" && !next) {
        next = true; coordinator.submit({ text: "second" });
      }
    } });
  coordinator.submit({ text: "first" });
  await tick(); await tick();
  assert.deepEqual(calls, ["first", "second"]);
});

test("restart keeps all unconsumed input bodies without restoring command dedup or running work", async () => {
  const file = path.join(mkdtempSync(path.join(os.tmpdir(), "arcane-input-test-")), "pending.json");
  const gate = deferred();
  const original = new TaskCoordinator({ sessionId: "A", pending: new PendingInputs(file), adapter: { prompt: () => gate.promise } });
  const first = original.submit({ commandId: "old", text: "first", images: [{ data: "data", mimeType: "image/png" }] });
  original.submit({ commandId: "old2", text: "second" }); await tick();
  const recovered = new TaskCoordinator({ sessionId: "A", pending: new PendingInputs(file), adapter: {} });
  assert.equal(recovered.task, null); assert.equal(recovered.commands.size, 0); assert.equal(recovered.run, null);
  assert.deepEqual(recovered.snapshotInputs().map(i => i.text), ["first", "second"]);
  assert.equal(recovered.inputs.get(first.inputId).state, "interrupted");
  assert.equal(recovered.inputs.get(first.inputId).images[0].data, "data");
  gate.resolve(); await original.run;
});

test("structured answer is scoped and idempotent within a running host, then resumes the same task", async () => {
  let coordinator; let question;
  coordinator = new TaskCoordinator({ sessionId: "A", adapter: {
    prompt: async () => { question = coordinator.ask({ question: "Which scene?", options: ["Forest", "City"] }); await question; },
  } });
  const task = coordinator.submit({ text: "prepare" }); await tick();
  assert.equal(coordinator.task.state, "waiting_user");
  const attention = coordinator.snapshotAttentions()[0];
  assert.equal(coordinator.respond({ commandId: "wrong", taskId: "old", attentionId: attention.id, response: "Forest" }).code, "STALE_ATTENTION");
  const command = { commandId: "answer", taskId: task.taskId, attentionId: attention.id, response: "Forest" };
  assert.equal(coordinator.respond(command).ok, true);
  assert.equal(coordinator.respond(command).duplicate, true);
  assert.equal(coordinator.respond({ ...command, response: "City" }).code, "COMMAND_CONFLICT");
  assert.deepEqual(await question, { response: "Forest" });
  await coordinator.run;
  assert.equal(coordinator.task.id, task.taskId);
  assert.equal(coordinator.task.state, "completed");
  assert.equal(coordinator.snapshotAttentions()[0].response, "Forest");
});

test("stop resolves a waiting question and rejects later answers", async () => {
  let coordinator; let answer;
  coordinator = new TaskCoordinator({ sessionId: "A", adapter: {
    prompt: async () => { answer = await coordinator.ask({ question: "Continue?" }); }, abort: async () => {},
  } });
  const task = coordinator.submit({ text: "work" }); await tick();
  const attentionId = coordinator.snapshotAttentions()[0].id;
  await coordinator.stop(task.taskId);
  assert.deepEqual(answer, { cancelled: true });
  assert.equal(coordinator.task.state, "stopped");
  assert.equal(coordinator.snapshotAttentions()[0].state, "cancelled");
  assert.equal(coordinator.respond({ commandId: "late", taskId: task.taskId, attentionId, response: "yes" }).code, "STALE_ATTENTION");
});

test("recovery does not restore an unresolved question or answer consumer", async () => {
  const dir = mkdtempSync(path.join(os.tmpdir(), "arcane-attention-test-"));
  const file = path.join(dir, "journal.jsonl");
  let original;
  original = new TaskCoordinator({ sessionId: "A", pending: new PendingInputs(file), adapter: {
    prompt: async () => { await original.ask({ question: "Choose?" }); }, abort: async () => {},
  } });
  const task = original.submit({ text: "work" }); await tick();
  const restored = new TaskCoordinator({ sessionId: "A", pending: new PendingInputs(file), adapter: {} });
  const attention = original.snapshotAttentions()[0];
  assert.deepEqual(restored.snapshotAttentions(), []);
  assert.equal(restored.respond({ commandId: "after-restart", taskId: task.taskId, attentionId: attention.id, response: "yes" }).code, "STALE_ATTENTION");
  await original.stop(task.taskId);
});

test("prep followUp: queued input rides the same run to consumption (spec §7.1-3)", async () => {
  const gate = deferred(); const calls = { prompt: [], steer: [], followUp: [] };
  let coordinator;
  coordinator = new TaskCoordinator({ sessionId: "A", adapter: {
    isStreaming: () => true,
    streamingDelivery: () => "followUp",
    async prompt(text) {
      calls.prompt.push(text);
      coordinator.observe({ type: "message_start", message: { role: "user", content: text } });
      coordinator.observe({ type: "message_start", message: { role: "assistant" } });
      await gate.promise;
    },
    steer(text) { calls.steer.push(text); },
    followUp(text) {
      calls.followUp.push(text);
      coordinator.observe({ type: "queue_update", steering: [], followUp: [text] });
    },
    clearQueue() {},
  } });
  const first = coordinator.submit({ commandId: "first", text: "first" });
  await tick();
  const second = coordinator.submit({ commandId: "second", text: "second" });
  assert.equal(second.taskId, first.taskId);
  assert.equal(second.delivery, "followUp");
  assert.deepEqual(calls.steer, []);
  assert.deepEqual(calls.followUp, ["second"]);
  const input = coordinator.inputs.get(second.inputId);
  assert.equal(input.state, "queued");
  assert.equal(input.expandedText, "second");
  // SDK 在同一 run 内投递 followUp:message_start(user) 命中 expandedText → context;assistant → consumed。
  coordinator.observe({ type: "message_start", message: { role: "user", content: "second" } });
  assert.equal(input.state, "context");
  coordinator.observe({ type: "message_start", message: { role: "assistant" } });
  assert.equal(input.state, "consumed");
  assert.equal(coordinator.busy, true);
  gate.resolve(); await coordinator.run;
  assert.deepEqual(calls.prompt, ["first"]); // followUp 续跑不产生第二次 prompt
  assert.equal(coordinator.task.state, "completed");
});

test("followUp rejection keeps the input accepted and the drain dispatches it after the run (spec §7.4)", async () => {
  const gate = deferred(); const calls = [];
  let coordinator;
  coordinator = new TaskCoordinator({ sessionId: "A", adapter: {
    isStreaming: () => true,
    streamingDelivery: () => "followUp",
    async prompt(text) {
      calls.push(text);
      coordinator.observe({ type: "message_start", message: { role: "user", content: text } });
      coordinator.observe({ type: "message_start", message: { role: "assistant" } });
      if (text === "first") await gate.promise;
    },
    steer() { throw new Error("steer must not be called"); },
    followUp: async () => { throw new Error("Extension command \"/x\" cannot be queued"); },
    clearQueue() {},
  } });
  coordinator.submit({ text: "first" }); await tick();
  const second = coordinator.submit({ text: "/x" });
  assert.equal(second.delivery, "followUp");
  await tick(); await tick();
  // extension 命令在 SDK push 前 reject:queue_update 未发出,input 始终 accepted,不经 queued。
  assert.equal(coordinator.inputs.get(second.inputId).state, "accepted");
  gate.resolve(); await coordinator.run;
  assert.deepEqual(calls, ["first", "/x"]);
  assert.equal(coordinator.inputs.get(second.inputId).state, "consumed");
});

test("stop cancels a followUp-queued input and clears the SDK queue (spec §7.5)", async () => {
  const gate = deferred(); let clears = 0;
  let coordinator;
  coordinator = new TaskCoordinator({ sessionId: "A", adapter: {
    isStreaming: () => true,
    streamingDelivery: () => "followUp",
    prompt: () => gate.promise,
    followUp(text) { coordinator.observe({ type: "queue_update", steering: [], followUp: [text] }); },
    clearQueue() { clears++; },
    abort: async () => gate.resolve(),
  } });
  const first = coordinator.submit({ text: "first" }); await tick();
  const second = coordinator.submit({ text: "second" });
  assert.equal(coordinator.inputs.get(second.inputId).state, "queued");
  await coordinator.stop(first.taskId);
  assert.equal(coordinator.inputs.get(second.inputId).state, "cancelled");
  assert.ok(clears >= 1);
});

test("combat keeps steering queued input and never calls followUp (spec §7.6)", async () => {
  const gate = deferred(); const calls = { followUp: [] };
  let coordinator;
  coordinator = new TaskCoordinator({ sessionId: "A", adapter: {
    isStreaming: () => true,
    streamingDelivery: () => "steer",
    async prompt(text) {
      coordinator.observe({ type: "message_start", message: { role: "user", content: text } });
      coordinator.observe({ type: "message_start", message: { role: "assistant" } });
      await gate.promise;
    },
    steer(text) {
      coordinator.observe({ type: "queue_update", steering: [text], followUp: [] });
      coordinator.observe({ type: "message_start", message: { role: "user", content: text } });
      coordinator.observe({ type: "message_start", message: { role: "assistant" } });
    },
    followUp(text) { calls.followUp.push(text); },
    clearQueue() {},
  } });
  coordinator.submit({ text: "first" }); await tick();
  const second = coordinator.submit({ text: "second" });
  assert.equal(second.delivery, "steer");
  assert.deepEqual(calls.followUp, []);
  assert.equal(coordinator.inputs.get(second.inputId).state, "consumed");
  gate.resolve(); await coordinator.run;
  assert.equal(coordinator.task.state, "completed");
});

test("two queued followUps each take the tail of their queue_update and deliver in order (spec §7.7)", async () => {
  const gate = deferred(); const prompts = []; const followUps = [];
  let coordinator;
  coordinator = new TaskCoordinator({ sessionId: "A", adapter: {
    isStreaming: () => true,
    streamingDelivery: () => "followUp",
    async prompt(text) {
      prompts.push(text);
      coordinator.observe({ type: "message_start", message: { role: "user", content: text } });
      coordinator.observe({ type: "message_start", message: { role: "assistant" } });
      await gate.promise;
    },
    followUp(text) {
      followUps.push(text);
      coordinator.observe({ type: "queue_update", steering: [], followUp: [...followUps] });
    },
    clearQueue() {},
  } });
  coordinator.submit({ text: "first" }); await tick();
  const second = coordinator.submit({ text: "second" });
  const third = coordinator.submit({ text: "third" });
  const secondInput = coordinator.inputs.get(second.inputId);
  const thirdInput = coordinator.inputs.get(third.inputId);
  assert.equal(secondInput.expandedText, "second");
  assert.equal(thirdInput.expandedText, "third");
  assert.equal(secondInput.state, "queued");
  assert.equal(thirdInput.state, "queued");
  // SDK one-at-a-time 逐条投递:先 second 后 third,expandedText 匹配互不串扰。
  coordinator.observe({ type: "message_start", message: { role: "user", content: "second" } });
  coordinator.observe({ type: "message_start", message: { role: "assistant" } });
  assert.equal(secondInput.state, "consumed");
  assert.equal(thirdInput.state, "queued");
  coordinator.observe({ type: "message_start", message: { role: "user", content: "third" } });
  coordinator.observe({ type: "message_start", message: { role: "assistant" } });
  assert.equal(thirdInput.state, "consumed");
  gate.resolve(); await coordinator.run;
  assert.deepEqual(prompts, ["first"]);
  assert.equal(coordinator.task.state, "completed");
});

test("stranded followUp (run ended before delivery) is redispatched once by the drain (spec §7.8)", async () => {
  const prompts = []; let clears = 0;
  let coordinator; let resolveFirst;
  coordinator = new TaskCoordinator({ sessionId: "A", adapter: {
    isStreaming: () => true,
    streamingDelivery: () => "followUp",
    prompt(text) {
      prompts.push(text);
      coordinator.observe({ type: "message_start", message: { role: "user", content: text } });
      coordinator.observe({ type: "message_start", message: { role: "assistant" } });
      if (prompts.length === 1) return new Promise(resolve => { resolveFirst = resolve; });
      return Promise.resolve();
    },
    followUp(text) {
      // 入队成功(queue_update 同步发出)但 run 已结束、SDK 不再投递 —— 搁浅(spec §6.9)。
      coordinator.observe({ type: "queue_update", steering: [], followUp: [text] });
    },
    clearQueue() { clears++; },
  } });
  coordinator.submit({ text: "first" }); await tick();
  const second = coordinator.submit({ text: "second" });
  const input = coordinator.inputs.get(second.inputId);
  assert.equal(input.state, "queued");
  resolveFirst(); await coordinator.run;
  // drain 重新捡到 queued input:clearQueue 丢掉 SDK 搁浅副本后作为新 prompt 重发,只发一次。
  assert.deepEqual(prompts, ["first", "second"]);
  assert.ok(clears >= 1);
  assert.equal(input.state, "consumed");
  assert.equal(coordinator.task.state, "completed");
});

test("delivery is null when a supplement waits at app level (busy but not streaming, spec §3③)", async () => {
  const gate = deferred();
  const coordinator = new TaskCoordinator({ sessionId: "A", adapter: {
    isStreaming: () => false,
    prompt: () => gate.promise,
  } });
  coordinator.submit({ text: "first" }); await tick();
  const second = coordinator.submit({ text: "second" });
  assert.equal(second.disposition, "supplement");
  assert.equal(second.delivery, null);
  gate.resolve(); await coordinator.run;
  assert.equal(coordinator.task.state, "completed");
});

test("cancelQueuedInput cancels the target, survivors stay queued in order (spec §7.9)", async () => {
  const gate = deferred(); const prompts = []; const followUps = []; let clears = 0;
  let coordinator;
  coordinator = new TaskCoordinator({ sessionId: "A", adapter: {
    isStreaming: () => true,
    streamingDelivery: () => "followUp",
    prompt(text) { prompts.push(text); return gate.promise; },
    followUp(text) {
      followUps.push(text);
      coordinator.observe({ type: "queue_update", steering: [], followUp: [...followUps] });
    },
    clearQueue() { clears++; },
    abort: async () => gate.resolve(),
  } });
  coordinator.submit({ text: "first" }); await tick();
  const second = coordinator.submit({ text: "second" });
  const third = coordinator.submit({ text: "third" });
  assert.equal(coordinator.cancelQueuedInput("missing").code, "STALE_INPUT");
  const clearsBeforeCancel = clears;
  assert.equal(coordinator.cancelQueuedInput(second.inputId).ok, true);
  assert.equal(coordinator.inputs.get(second.inputId).state, "cancelled");
  assert.equal(coordinator.inputs.get(third.inputId).state, "queued");
  // 全清 + 幸存者按序重排:只有 third 重新入队,目标不重发。
  assert.equal(clears, clearsBeforeCancel + 1);
  assert.deepEqual(followUps, ["second", "third", "third"]);
  assert.equal(coordinator.cancelQueuedInput(second.inputId).code, "STALE_INPUT"); // 已非 queued
  gate.resolve(); await coordinator.run;
  // 被取消的 second 不会被 drain 兜底 dispatch;搁浅的 third 按 §6.9 重发一次。
  assert.deepEqual(prompts, ["first", "third"]);
  assert.equal(coordinator.task.state, "completed");
});

test("steerQueuedInput reroutes the queued input to steering, survivors stay queued (spec §7.10)", async () => {
  const gate = deferred(); const followUps = []; const steers = []; const states = [];
  let coordinator;
  coordinator = new TaskCoordinator({ sessionId: "A", adapter: {
    isStreaming: () => true,
    streamingDelivery: () => "followUp",
    prompt: () => gate.promise,
    steer(text) {
      steers.push(text);
      coordinator.observe({ type: "queue_update", steering: [text], followUp: [] });
      coordinator.observe({ type: "message_start", message: { role: "user", content: text } });
      coordinator.observe({ type: "message_start", message: { role: "assistant" } });
    },
    followUp(text) {
      followUps.push(text);
      coordinator.observe({ type: "queue_update", steering: [], followUp: [...followUps] });
    },
    clearQueue() {},
    abort: async () => gate.resolve(),
  }, emit: event => { if (event.type === "input_state") states.push(`${event.commandId}:${event.state}`); } });
  coordinator.submit({ commandId: "first", text: "first" }); await tick();
  const second = coordinator.submit({ commandId: "second", text: "second" });
  const third = coordinator.submit({ commandId: "third", text: "third" });
  assert.equal(coordinator.steerQueuedInput(second.inputId).ok, true);
  assert.deepEqual(steers, ["second"]);
  // 目标经 steering 投递 → context → consumed;幸存者仍 queued 且重排不含目标。
  assert.equal(coordinator.inputs.get(second.inputId).state, "consumed");
  assert.equal(coordinator.inputs.get(third.inputId).state, "queued");
  assert.deepEqual(followUps, ["second", "third", "third"]);
  // setInputState 幂等:改道时的 queued→queued 不重复发事件。
  assert.equal(states.filter(s => s === "second:queued").length, 1);
  gate.resolve(); await coordinator.run;
  assert.equal(coordinator.task.state, "completed");
});

test("adapter declaring followUp without the method is recorded and delivered as steer", async () => {
  const gate = deferred(); const steers = [];
  let coordinator;
  coordinator = new TaskCoordinator({ sessionId: "A", adapter: {
    isStreaming: () => true,
    streamingDelivery: () => "followUp",
    prompt: () => gate.promise,
    steer(text) {
      steers.push(text);
      coordinator.observe({ type: "queue_update", steering: [text] });
    },
    clearQueue() {},
  } });
  coordinator.submit({ text: "first" }); await tick();
  const second = coordinator.submit({ text: "second" });
  // 记录即事实:ack 与 input.delivery 都是实际要走的 steer,不是声明的 followUp。
  assert.equal(second.delivery, "steer");
  assert.equal(coordinator.inputs.get(second.inputId).delivery, "steer");
  assert.deepEqual(steers, ["second"]);
  assert.equal(coordinator.inputs.get(second.inputId).state, "queued");
  gate.resolve(); await coordinator.run;
});

test("cancel and steer fail explicitly when the adapter has no queue control", async () => {
  const gate = deferred(); const followUps = [];
  let coordinator;
  coordinator = new TaskCoordinator({ sessionId: "A", adapter: {
    isStreaming: () => true,
    streamingDelivery: () => "followUp",
    prompt(text) {
      coordinator.observe({ type: "message_start", message: { role: "user", content: text } });
      coordinator.observe({ type: "message_start", message: { role: "assistant" } });
      return gate.promise;
    },
    followUp(text) {
      followUps.push(text);
      coordinator.observe({ type: "queue_update", steering: [], followUp: [...followUps] });
    },
    // 无 clearQueue:SDK 队列不可控,取消/改道必须显式失败而不是假装成功。
    abort: async () => gate.resolve(),
  } });
  coordinator.submit({ text: "first" }); await tick();
  const second = coordinator.submit({ text: "second" });
  const input = coordinator.inputs.get(second.inputId);
  assert.equal(input.state, "queued");
  assert.equal(coordinator.cancelQueuedInput(second.inputId).code, "NO_QUEUE_CONTROL");
  assert.equal(coordinator.steerQueuedInput(second.inputId).code, "NO_QUEUE_CONTROL");
  assert.equal(input.state, "queued"); // 不动 SDK 队列就不动状态
  gate.resolve(); await coordinator.run;
});

test("null submit-time capture freezes selection empty; world binds once for that input", async () => {
  const world = { origin: "https://foundry.example", id: "world-a" };
  let coordinator; let observed;
  coordinator = new TaskCoordinator({ sessionId: "A", adapter: {
    captureInput: () => null,
    async prompt(text) {
      coordinator.observe({ type: "message_start", message: { role: "user", content: text } });
      coordinator.observe({ type: "message_start", message: { role: "assistant" } });
      const binding = coordinator.currentInputBinding();
      const before = await binding.metadata;
      const frozen = coordinator.snapshotInputBinding(binding.inputId);
      const first = await coordinator.bindInputWorld(binding.inputId, world);
      const conflict = await coordinator.bindInputWorld(binding.inputId, { ...world, id: "world-b" });
      const again = await coordinator.bindInputWorld(binding.inputId, { ...world });
      const after = await coordinator.currentInputBinding().metadata;
      observed = { inputId: binding.inputId, before, frozen, first, conflict, again, after,
        snapshot: coordinator.snapshotInputBinding(binding.inputId) };
    },
  } });
  const ack = coordinator.submit({ text: "go" });
  await coordinator.run;
  assert.equal(observed.inputId, ack.inputId);
  assert.deepEqual(observed.before, { world: null, selectedTokenUuids: [], sceneUuid: null });
  assert.equal(observed.frozen.selectionFrozen, true);
  assert.deepEqual(observed.frozen.selectedTokenUuids, []);
  assert.equal(observed.first.ok, true);
  assert.equal(observed.conflict.code, "WORLD_CONFLICT");
  assert.equal(observed.again.already, true);
  assert.deepEqual(observed.after, { world, selectedTokenUuids: [], sceneUuid: null });
  assert.deepEqual(observed.snapshot.selectedTokenUuids, []);
  assert.deepEqual(observed.snapshot.world, world);
});

test("capture snapshot keeps selection separate from world and refuses cross-world binding", async () => {
  const world = { origin: "https://foundry.example", id: "world-a" };
  let coordinator; let seen;
  coordinator = new TaskCoordinator({ sessionId: "A", adapter: {
    captureInput: async () => ({ world, sceneUuid: "Scene.s", selectedTokenUuids: ["Token.a", "Token.a", "Token.b"] }),
    async prompt(text) {
      coordinator.observe({ type: "message_start", message: { role: "user", content: text } });
      coordinator.observe({ type: "message_start", message: { role: "assistant" } });
      const binding = coordinator.currentInputBinding();
      const metadata = await binding.metadata;
      const conflict = await coordinator.bindInputWorld(binding.inputId, { origin: world.origin, id: "world-b" });
      const same = await coordinator.bindInputWorld(binding.inputId, { ...world });
      seen = { metadata, conflict, same, snapshot: coordinator.snapshotInputBinding(binding.inputId) };
    },
  } });
  coordinator.submit({ text: "go" }); await coordinator.run;
  assert.deepEqual(seen.metadata, { world, selectedTokenUuids: ["Token.a", "Token.b"], sceneUuid: "Scene.s" });
  assert.equal(seen.conflict.code, "WORLD_CONFLICT");
  assert.equal(seen.same.already, true);
  assert.deepEqual(seen.snapshot.selectedTokenUuids, ["Token.a", "Token.b"]);
  assert.equal(seen.snapshot.sceneUuid, "Scene.s");
});

test("selection captured without a world stays frozen while the world binds later", async () => {
  const world = { origin: "https://foundry.example", id: "world-a" };
  let coordinator; let seen;
  coordinator = new TaskCoordinator({ sessionId: "A", adapter: {
    captureInput: () => ({ world: null, sceneUuid: "Scene.s", selectedTokenUuids: ["Token.a"] }),
    async prompt(text) {
      coordinator.observe({ type: "message_start", message: { role: "user", content: text } });
      coordinator.observe({ type: "message_start", message: { role: "assistant" } });
      const binding = coordinator.currentInputBinding();
      const before = await binding.metadata;
      const bound = await coordinator.bindInputWorld(binding.inputId, world);
      const after = await coordinator.currentInputBinding().metadata;
      seen = { before, bound, after };
    },
  } });
  coordinator.submit({ text: "go" }); await coordinator.run;
  assert.deepEqual(seen.before, { world: null, selectedTokenUuids: ["Token.a"], sceneUuid: "Scene.s" });
  assert.equal(seen.bound.ok, true);
  assert.deepEqual(seen.after, { world, selectedTokenUuids: ["Token.a"], sceneUuid: "Scene.s" });
});

test("failed capture locks selection empty like null", async () => {
  const seen = [];
  let coordinator;
  coordinator = new TaskCoordinator({ sessionId: "A", adapter: {
    captureInput: () => Promise.reject(new Error("page not ready")),
    async prompt(text) {
      coordinator.observe({ type: "message_start", message: { role: "user", content: text } });
      coordinator.observe({ type: "message_start", message: { role: "assistant" } });
      seen.push(await coordinator.currentInputBinding().metadata);
    },
  } });
  coordinator.submit({ text: "go" }); await coordinator.run;
  assert.deepEqual(seen, [{ world: null, selectedTokenUuids: [], sceneUuid: null }]);
});

test("world binding rejects stale, stopping and invalid requests", async () => {
  const gate = deferred(), abortGate = deferred();
  const coordinator = new TaskCoordinator({ sessionId: "A", adapter: {
    captureInput: () => null,
    prompt: () => gate.promise,
    abort: async () => { await abortGate.promise; },
  } });
  const ack = coordinator.submit({ text: "go" }); await tick();
  assert.equal((await coordinator.bindInputWorld("missing", { origin: "https://foundry.example", id: "w" })).code, "STALE_INPUT");
  assert.equal((await coordinator.bindInputWorld(ack.inputId, { origin: "", id: "w" })).code, "WORLD_INVALID");
  const stopping = coordinator.stop(ack.taskId); await tick();
  assert.equal(coordinator.task.state, "stopping");
  assert.equal((await coordinator.bindInputWorld(ack.inputId, { origin: "https://foundry.example", id: "w" })).code, "TASK_STOPPING");
  abortGate.resolve(); gate.resolve(); await stopping;
  assert.equal(coordinator.task.state, "stopped");
  assert.equal((await coordinator.bindInputWorld(ack.inputId, { origin: "https://foundry.example", id: "w" })).code, "STALE_INPUT");
});
