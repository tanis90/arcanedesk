import test from "node:test";
import assert from "node:assert/strict";
import { ExecutionScheduler, TaskAdmission } from "../src/main/scheduling/execution-scheduler.js";
import { TaskCoordinator } from "../src/main/tasks/task-coordinator.js";
const tick = () => new Promise(resolve => setImmediate(resolve));
function deferred() { let resolve; const promise = new Promise(r => { resolve = r; }); return { promise, resolve }; }

test("two tasks run concurrently, FIFO waiters cancel without starting, and release is idempotent", async () => {
  const scheduler = new ExecutionScheduler({ capacity: 2 });
  const a = await scheduler.acquire({ taskId: "a" });
  const b = await scheduler.acquire({ taskId: "b" });
  const signal = new AbortController(); const order = [];
  const c = scheduler.acquire({ taskId: "c" }, signal.signal).then(() => order.push("c"), error => error.name);
  const d = scheduler.acquire({ taskId: "d" }).then(lease => { order.push("d"); return lease; });
  signal.abort(); assert.equal(await c, "AbortError");
  a.release(); a.release();
  const lease = await d;
  assert.deepEqual(order, ["d"]); assert.equal(scheduler.active.size, 2);
  b.release(); lease.release(); assert.equal(scheduler.active.size, 0);
});

test("cancelling a queued coordinator never calls its prompt and retains cancelled inputs", async () => {
  const scheduler = new ExecutionScheduler({ capacity: 1 });
  const lease = await scheduler.acquire({ taskId: "holder" });
  let calls = 0;
  const coordinator = new TaskCoordinator({ sessionId: "A", scheduler, adapter: { prompt: async () => { calls++; }, abort: async () => {} } });
  const ack = coordinator.submit({ text: "wait" });
  await tick(); assert.equal(coordinator.task.state, "queued");
  await coordinator.stop(ack.taskId);
  assert.equal(coordinator.task.state, "cancelled"); assert.equal(calls, 0);
  assert.equal(coordinator.inputs.get(ack.inputId).state, "cancelled");
  lease.release(); await tick(); assert.equal(calls, 0);
});

test("waiting for multiple user answers releases once and resumes only after all answers and capacity", async () => {
  const scheduler = new ExecutionScheduler({ capacity: 1 }); const states = [];
  const admission = new TaskAdmission(scheduler, { taskId: "A" }, state => states.push(state));
  await admission.acquire();
  const first = deferred(), second = deferred(); let resumed = 0;
  const one = admission.waitForUser(first.promise).then(() => resumed++);
  const two = admission.waitForUser(second.promise).then(() => resumed++);
  const other = await scheduler.acquire({ taskId: "B" });
  first.resolve(); await tick(); assert.equal(resumed, 0);
  second.resolve(); await tick(); assert.equal(states.at(-1), "queued"); assert.equal(resumed, 0);
  other.release(); await Promise.all([one, two]);
  assert.equal(resumed, 2); assert.equal(scheduler.active.size, 1);
  admission.release(); assert.equal(scheduler.active.size, 0);
});

test("stop keeps the execution lease until the actual prompt exits", async () => {
  const scheduler = new ExecutionScheduler({ capacity: 1 }); const gate = deferred(); let stopped = false;
  const a = new TaskCoordinator({ sessionId: "A", scheduler, adapter: { prompt: () => gate.promise, abort: async () => { stopped = true; } } });
  const b = new TaskCoordinator({ sessionId: "B", scheduler, adapter: { prompt: async () => {}, abort: async () => {} } });
  a.submit({ text: "A" }); await tick(); b.submit({ text: "B" });
  const stopping = a.stop(a.task.id); await tick();
  assert.equal(stopped, true); assert.equal(b.task.state, "queued");
  gate.resolve(); await stopping; await b.run;
  assert.equal(a.task.state, "stopped"); assert.equal(b.task.state, "completed");
  assert.equal(scheduler.active.size, 0);
});

test("active session reserves one interactive slot and background waits with a visible reason", async () => {
  const scheduler = new ExecutionScheduler({ capacity: 2 });
  assert.equal(scheduler.snapshot().backgroundLimit, 2);
  assert.equal(scheduler.setActiveSession("FG").backgroundLimit, 1);
  assert.equal(scheduler.snapshot().queuedDetails.length, 0);
  let bg1; scheduler.acquire({ sessionId: "B1", taskId: "bg1" }).then(lease => { bg1 = lease; });
  await tick(); assert.ok(bg1);
  const bg2Queue = []; let bg2;
  scheduler.acquire({ sessionId: "B2", taskId: "bg2" }, null, info => bg2Queue.push(info)).then(lease => { bg2 = lease; });
  await tick();
  assert.equal(scheduler.active.size, 1);
  assert.equal(bg2, undefined);
  assert.equal(bg2Queue.at(-1).reason, "reserved");
  assert.equal(bg2Queue.at(-1).priority, "background");
  assert.equal(bg2Queue.at(-1).position, 1);
  const details = scheduler.snapshot().queuedDetails;
  assert.equal(details[0].taskId, "bg2");
  assert.equal(details[0].reason, "reserved");
  assert.equal(details[0].backgroundLimit, 1);

  // The reserved slot admits the foreground session immediately without touching background.
  const fg = await scheduler.acquire({ sessionId: "FG", taskId: "fg" });
  assert.equal(scheduler.active.size, 2);
  fg.release(); await tick();
  assert.equal(bg2, undefined, "background still cannot take the reserved slot");
  assert.equal(bg2Queue.at(-1).reason, "reserved");

  // Moving the active session to B2 promotes its queued task into the reserved slot.
  scheduler.setActiveSession("B2"); await tick();
  assert.ok(bg2);
  assert.equal(scheduler.active.size, 2);
  bg1.release(); bg2.release(); await tick();
  assert.equal(scheduler.active.size, 0);
});

test("foreground waiters jump the queue and same-session owners remain serialized", async () => {
  const scheduler = new ExecutionScheduler({ capacity: 1 });
  scheduler.setActiveSession("FG");
  const holder = await scheduler.acquire({ sessionId: "H", taskId: "h" });
  const order = [];
  let bg, fg;
  scheduler.acquire({ sessionId: "B", taskId: "b" }).then(lease => { bg = lease; order.push("bg"); });
  scheduler.acquire({ sessionId: "FG", taskId: "fg" }).then(lease => { fg = lease; order.push("fg"); });
  await tick();
  assert.equal(order.length, 0);
  holder.release(); await tick();
  assert.deepEqual(order, ["fg"]);
  assert.equal(bg, undefined);
  fg.release(); await tick();
  assert.deepEqual(order, ["fg", "bg"]);
  bg.release(); await tick();

  // Same session is serial even when slots are otherwise free (active session unset).
  const serial = new ExecutionScheduler({ capacity: 2 });
  let one; serial.acquire({ sessionId: "S", taskId: "1" }).then(lease => { one = lease; });
  await tick(); assert.ok(one);
  const waits = []; let two;
  serial.acquire({ sessionId: "S", taskId: "2" }, null, info => waits.push(info)).then(lease => { two = lease; });
  await tick();
  assert.equal(serial.active.size, 1);
  assert.equal(two, undefined);
  assert.equal(waits.at(-1).reason, "session");
  const other = await serial.acquire({ sessionId: "T", taskId: "3" });
  assert.equal(serial.active.size, 2);
  one.release(); await tick();
  assert.ok(two);
  two.release(); other.release(); await tick();
  assert.equal(serial.active.size, 0);
});

test("background queue is FIFO and keeps running while foreground tasks cycle", async () => {
  const scheduler = new ExecutionScheduler({ capacity: 2 });
  scheduler.setActiveSession("FG");
  const leases = {};
  const enqueue = (owner, key, events) => scheduler.acquire(owner, null, info => events?.push(info))
    .then(lease => { leases[key] = lease; });
  enqueue({ sessionId: "B1", taskId: "b1" }, "b1");
  await tick(); assert.ok(leases.b1);
  const bgEvents = [];
  enqueue({ sessionId: "B2", taskId: "b2" }, "b2", bgEvents);
  await tick();
  assert.equal(leases.b2, undefined);
  assert.equal(bgEvents.at(-1).reason, "reserved");
  for (let index = 0; index < 3; index++) {
    const fg = await scheduler.acquire({ sessionId: "FG", taskId: `f${index}` });
    assert.equal(scheduler.active.size, 2);
    assert.ok(leases.b1, "background keeps its slot across foreground cycles");
    assert.equal(leases.b2, undefined);
    fg.release(); await tick();
  }
  leases.b1.release(); await tick();
  assert.ok(leases.b2, "next background task runs once the previous one finishes");
  leases.b2.release(); await tick();
  assert.equal(scheduler.active.size, 0);
});

test("stopping keeps its slot and reservation while foreground work is admitted", async () => {
  const scheduler = new ExecutionScheduler({ capacity: 2 });
  scheduler.setActiveSession("FG");
  const gate = deferred();
  const bg = new TaskCoordinator({ sessionId: "B1", scheduler, adapter: { prompt: () => gate.promise, abort: async () => {} } });
  const bg2 = new TaskCoordinator({ sessionId: "B2", scheduler, adapter: { prompt: async () => {}, abort: async () => {} } });
  const fg = new TaskCoordinator({ sessionId: "FG", scheduler, adapter: { prompt: async () => {}, abort: async () => {} } });
  bg.submit({ text: "bg" }); await tick();
  assert.equal(bg.task.state, "running");
  const stopping = bg.stop(bg.task.id); await tick();
  assert.equal(bg.task.state, "stopping");
  assert.equal(scheduler.active.size, 1, "stopping still owns capacity");
  fg.submit({ text: "fg" }); await tick();
  assert.equal(fg.task.state, "completed", "foreground uses the reserved slot while background is stopping");
  bg2.submit({ text: "bg2" }); await tick();
  assert.equal(bg2.task.state, "queued");
  assert.equal(bg2.task.queued.reason, "reserved", "stopping background still counts against the background limit");
  gate.resolve(); await stopping; await bg2.run;
  assert.equal(bg.task.state, "stopped");
  assert.equal(bg2.task.state, "completed");
  assert.equal(scheduler.active.size, 0);
});

test("coordinator exposes queued slot details and active-session switch promotes its task", async () => {
  const scheduler = new ExecutionScheduler({ capacity: 2 });
  scheduler.setActiveSession("FG");
  const gate1 = deferred(), gate2 = deferred();
  const events = [];
  const bg1 = new TaskCoordinator({ sessionId: "B1", scheduler, adapter: { prompt: () => gate1.promise, abort: async () => {} } });
  const bg2 = new TaskCoordinator({ sessionId: "B2", scheduler, emit: event => events.push(event),
    adapter: { prompt: () => gate2.promise, abort: async () => {} } });
  bg1.submit({ text: "one" }); await tick();
  bg2.submit({ text: "two" }); await tick();
  assert.equal(bg2.task.state, "queued");
  assert.equal(bg2.task.queued.reason, "reserved");
  assert.equal(bg2.task.queued.priority, "background");
  assert.equal(bg2.task.queued.position, 1);
  assert.equal(scheduler.snapshot().queuedDetails[0].sessionId, "B2");
  scheduler.setActiveSession("B2"); await tick();
  assert.equal(bg2.task.state, "running");
  assert.equal(bg2.task.queued, null);
  assert.ok(events.some(event => event.type === "task_state" && event.task.state === "queued" && event.task.queued?.reason === "reserved"));
  assert.ok(events.some(event => event.type === "task_state" && event.task.state === "running" && event.task.queued === null));
  gate1.resolve(); gate2.resolve(); await bg1.run; await bg2.run;
});
