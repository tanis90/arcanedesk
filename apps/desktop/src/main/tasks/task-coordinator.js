import { createHash, randomUUID } from "node:crypto";
import { PendingInputs } from "./pending-inputs.js";
import { TaskAdmission } from "../scheduling/execution-scheduler.js";

const activeStates = new Set(["running", "stopping", "waiting_user", "queued"]);
const pendingStates = new Set(["accepted", "queued", "dispatching", "context"]);
const messageText = message => typeof message?.content === "string" ? message.content
  : (message?.content ?? []).filter(p => p.type === "text").map(p => p.text).join("");
const normalizeWorld = world => {
  if (typeof world?.origin !== "string" || !world.origin || typeof world.id !== "string" || !world.id) return null;
  return { origin: world.origin, id: world.id };
};
const sameWorld = (left, right) => Boolean(left && right && left.origin === right.origin && left.id === right.id);
const normalizeSelection = metadata => ({
  selectedTokenUuids: Array.isArray(metadata?.selectedTokenUuids)
    ? [...new Set(metadata.selectedTokenUuids.filter(uuid => typeof uuid === "string" && uuid))] : [],
  sceneUuid: typeof metadata?.sceneUuid === "string" ? metadata.sceneUuid : null,
});
const metadataView = input => ({
  world: input.world ? { ...input.world } : null,
  selectedTokenUuids: [...(input.selectedTokenUuids ?? [])],
  sceneUuid: input.sceneUuid ?? null,
});

/** One owner for a session's commands and task lifecycle. No view selection state. */
export class TaskCoordinator {
  /** @param {{sessionId: string, adapter: any, emit?: (event: any) => void, pending?: PendingInputs, pendingModel?: any, saveModel?: (model: any) => void, scheduler?: any}} options */
  constructor({ sessionId, adapter, emit = () => {}, pending = new PendingInputs(), pendingModel = null, saveModel = () => {}, scheduler = null }) {
    this.scheduler = scheduler; this.admission = null;
    this.sessionId = sessionId;
    this.adapter = adapter;
    this.emit = emit;
    this.pending = pending;
    this.saveModel = saveModel;
    this.commands = new Map();
    this.inputs = new Map();
    this.task = null;
    this.run = null;
    this.dispatching = null;
    this.queueing = null;
    this.normalEnd = false;
    this.aborted = false;
    this.lastError = null;
    this.queueWrites = new Set();
    this.attentions = new Map();
    this.attentionResolvers = new Map();
    this.inputBindings = new Map();
    this.userWaits = 0;
    this.pendingModel = pendingModel;
    for (const input of pending.inputs) this.inputs.set(input.id, { ...input, state: "interrupted" });
  }

  get busy() { return activeStates.has(this.task?.state); }
  snapshotAttentions() { return structuredClone([...this.attentions.values()]); }
  setPendingModel(model) {
    this.saveModel(model);
    this.pendingModel = model ? { ...model } : null;
    this.emit({ type: "model_pending", model: this.pendingModel });
  }
  updateAttention(attention) {
    this.attentions.set(attention.id, attention);
    this.emit({ type: "attention", attention: structuredClone(attention) });
  }

  ask({ question, options = [] }, signal) {
    if (!this.busy || this.task.state === "stopping" || signal?.aborted) return Promise.resolve({ cancelled: true });
    if (typeof question !== "string" || !question.trim() || question.length > 12000) throw new Error("Invalid question");
    if (!Array.isArray(options) || options.length > 8 || options.some(option => typeof option !== "string" || option.length > 1000)) throw new Error("Invalid answer options");
    const attention = { id: randomUUID(), taskId: this.task.id, question, options: [...options], state: "pending", createdAt: Date.now() };
    this.updateAttention(attention);
    const pending = new Promise(resolve => {
      const cancel = () => this.cancelAttention(attention.id);
      this.attentionResolvers.set(attention.id, response => {
        signal?.removeEventListener("abort", cancel);
        resolve(response);
      });
      signal?.addEventListener("abort", cancel, { once: true });
      if (signal?.aborted) cancel();
    });
    return this.waitForUser(pending).catch(() => ({ cancelled: true }));
  }

  async waitForUser(pending) {
    this.userWaits++;
    if (!this.admission && this.busy && this.task.state !== "stopping") this.setTaskState("waiting_user");
    try { return await (this.admission ? this.admission.waitForUser(pending) : pending); }
    finally {
      this.userWaits--;
      if (!this.admission && !this.userWaits && this.task?.state === "waiting_user") this.setTaskState("running");
    }
  }

  cancelAttention(id) {
    const attention = this.attentions.get(id);
    if (!attention || attention.state !== "pending") return;
    this.updateAttention({ ...attention, state: "cancelled" });
    this.attentionResolvers.get(id)?.({ cancelled: true });
    this.attentionResolvers.delete(id);
  }

  respond({ commandId, taskId, attentionId, response }) {
    if (typeof commandId !== "string" || !commandId || typeof response !== "string" || !response.trim() || response.length > 20000) {
      return { ok: false, code: "INVALID_RESPONSE" };
    }
    const fingerprint = createHash("sha256").update(JSON.stringify({ taskId, attentionId, response })).digest("hex");
    const previous = this.commands.get(commandId);
    if (previous) return previous.fingerprint === fingerprint ? { ...previous.ack, duplicate: true } : { ok: false, code: "COMMAND_CONFLICT" };
    const attention = this.attentions.get(attentionId);
    if (taskId !== this.task?.id || attention?.taskId !== taskId || attention.state !== "pending" || !this.attentionResolvers.has(attentionId) || this.task.state === "stopping") {
      return { ok: false, code: "STALE_ATTENTION" };
    }
    const answered = { ...attention, state: "answered", response, answeredAt: Date.now() };
    const ack = { ok: true, commandId, sessionId: this.sessionId, taskId, attentionId };
    const record = { type: "response", commandId, fingerprint, attention: answered, ack };
    this.commands.set(commandId, record);
    this.attentions.set(attentionId, answered);
    this.emit({ type: "attention", attention: structuredClone(answered) });
    this.attentionResolvers.get(attentionId)({ response });
    this.attentionResolvers.delete(attentionId);
    return ack;
  }
  snapshotInputCommandIds() { return [...this.inputs.values()].map(input => input.commandId); }
  snapshotInputs(messageKeys = null) {
    return [...this.inputs.values()].filter(input => !messageKeys || messageKeys.has(input.messageKey)
      || !["consumed", "handled"].includes(input.state))
      .map(({ id, commandId, taskId, state, text, images, messageKey }) =>
        ({ id, commandId, taskId, state, text, images: state === "interrupted" ? images : undefined, messageKey }));
  }
  setTaskState(state, error = null) {
    this.task = { ...this.task, state, error, endedAt: activeStates.has(state) ? null : Date.now(), queued: null };
    this.emit({ type: "task_state", task: { ...this.task } });
  }
  updateQueued(info) {
    const queued = info ? { ...info } : null;
    if (this.task.state === "queued" && JSON.stringify(this.task.queued ?? null) === JSON.stringify(queued)) return;
    this.task = { ...this.task, state: "queued", error: null, endedAt: null, queued };
    this.emit({ type: "task_state", task: { ...this.task } });
  }
  setInputState(input, state) {
    if (input.state === state) return; // 幂等:重复迁移(如改道时的 queued→queued)不再发事件
    if (["consumed", "handled"].includes(state)) {
      this.pending.save([...this.inputs.values()].filter(item => item.id !== input.id));
      delete input.images; delete input.executionText; delete input.expandedText;
    }
    input.state = state;
    this.emit({ type: "input_state", inputId: input.id, commandId: input.commandId, taskId: input.taskId, state });
  }

  /** Accept synchronously after durable registration; execution is asynchronous. */
  submit({ commandId = randomUUID(), text, images = [], prepare = null, replacesInputId = null }) {
    const fingerprint = createHash("sha256").update(JSON.stringify({ text, images })).digest("hex");
    const previous = this.commands.get(commandId);
    if (previous) {
      if (previous.fingerprint !== fingerprint) return { ok: false, code: "COMMAND_CONFLICT", error: "Command content changed" };
      return { ...previous.ack, duplicate: true };
    }
    if (this.task?.state === "stopping") return { ok: false, code: "TASK_STOPPING", error: "Task is stopping" };
    const executionText = prepare ? prepare(text, images) : text;
    const supplement = this.busy;
    // 投递方式只在"补充且 SDK 正在流式"时存在;busy 但非流式(如等调度)时 input 停留 app 层,delivery=null。
    const streaming = supplement && Boolean(this.adapter.isStreaming?.());
    // 记录即事实:声明 followUp 但缺该方法的 adapter 实际走 steer,delivery 也记 steer。
    const declared = streaming ? this.adapter.streamingDelivery?.() ?? "steer" : null;
    const delivery = declared === "followUp" && !this.adapter.followUp ? "steer" : declared;
    const task = supplement ? this.task : { id: randomUUID(), state: this.scheduler ? "queued" : "running", startedAt: Date.now(), endedAt: null, queued: null, modelToApply: this.pendingModel };
    const input = { id: randomUUID(), commandId, taskId: task.id, text, executionText, images, state: "accepted", expandedText: null, delivery,
      world: null, selectedTokenUuids: [], sceneUuid: null, selectionFrozen: false, captureSettled: false, metadata: null };
    const ack = { ok: true, status: "accepted", commandId, inputId: input.id, sessionId: this.sessionId,
      taskId: task.id, disposition: supplement ? "supplement" : "new_task", delivery };
    const record = { type: "accepted", commandId, fingerprint, input, task, ack };
    const replaced = this.inputs.get(replacesInputId);
    const replaceId = replaced?.state === "interrupted" ? replaced.id : null;
    this.pending.save([...this.inputs.values()].filter(item => item.id !== replaceId).concat(input));
    if (replaceId) this.inputs.delete(replaceId);
    this.commands.set(commandId, record);
    this.inputs.set(input.id, input);
    // Selection is frozen by this submit-time capture only. A null/failed capture locks it
    // empty forever; only the world identity may be bound later, once, for this input.
    if (this.adapter.captureInput) {
      let capture;
      try { capture = this.adapter.captureInput(); } catch { capture = null; }
      const binding = Promise.resolve(capture).catch(() => null).then(metadata => {
        const selection = normalizeSelection(metadata);
        input.selectedTokenUuids = selection.selectedTokenUuids;
        input.sceneUuid = selection.sceneUuid;
        input.selectionFrozen = true;
        const capturedWorld = normalizeWorld(metadata?.world);
        if (capturedWorld && !input.world) input.world = capturedWorld;
        input.captureSettled = true;
        input.metadata = metadataView(input);
        return input.metadata;
      });
      this.inputBindings.set(input.id, binding);
      binding.catch(() => {}); // Tools/dispatch observe capture failures, never unhandled rejection.
    } else {
      input.selectionFrozen = true;
      input.captureSettled = true;
      input.metadata = metadataView(input);
    }
    this.task = task;
    if (!supplement && this.scheduler) this.admission = new TaskAdmission(this.scheduler,
      { sessionId: this.sessionId, taskId: task.id }, (state, info) => {
        if (this.task?.id !== task.id || !this.busy || this.task.state === "stopping") return;
        if (state === "queued") { this.updateQueued(info); return; }
        if (this.task.state !== state) this.setTaskState(state);
      });
    this.emit({ type: "task_state", task: { ...task } });
    this.emit({ type: "input_state", inputId: input.id, commandId, taskId: task.id, state: "accepted" });
    if (!this.run) this.schedule();
    else if (streaming) {
      this.queueInput(input);
    }
    return ack;
  }

  schedule() {
    const taskId = this.task.id;
    this.run = Promise.resolve().then(() => this.drain(taskId)).catch(error => {
      // Persistence failures must stop scheduling, not spin retrying the same write.
      this.task = { ...this.task, state: "failed", error: error.message, endedAt: Date.now() };
      this.emit({ type: "task_state", task: { ...this.task } });
    }).finally(() => {
      this.run = null;
      if (this.busy && [...this.inputs.values()].some(i => i.taskId === this.task.id && pendingStates.has(i.state))) this.schedule();
    });
    this.run.catch(() => {});
  }

  inputMetadata(input) {
    const capture = this.inputBindings.get(input.id);
    const settled = capture ? Promise.resolve(capture).catch(() => null) : Promise.resolve();
    // Read the view after the submit-time capture settled so a later one-time world bind is visible.
    return settled.then(() => metadataView(input));
  }

  /** Snapshot the input identity now, before an awaited tool can consume later steering. */
  currentInputBinding() {
    const input = [...this.inputs.values()].filter(value => value.taskId === this.task?.id
      && ["context", "consumed"].includes(value.state)).at(-1);
    if (!input) return { inputId: null, taskId: this.task?.id, metadata: Promise.resolve(null) };
    return { inputId: input.id, taskId: input.taskId, metadata: this.inputMetadata(input) };
  }

  snapshotInputBinding(inputId) {
    const input = this.inputs.get(inputId);
    if (!input) return null;
    return {
      inputId: input.id, taskId: input.taskId,
      world: input.world ? { ...input.world } : null,
      selectedTokenUuids: [...(input.selectedTokenUuids ?? [])],
      sceneUuid: input.sceneUuid ?? null,
      selectionFrozen: Boolean(input.selectionFrozen), captureSettled: Boolean(input.captureSettled),
      metadata: metadataView(input),
    };
  }

  /**
   * One-time world binding for an input whose submit-time capture had no ready page.
   * Selection stays frozen as captured; a second, different world is always refused.
   * The host performs the actual page read; this only records the binding.
   */
  async bindInputWorld(inputId, world) {
    const input = typeof inputId === "string" ? this.inputs.get(inputId) : null;
    if (!input || input.taskId !== this.task?.id || !this.busy) return { ok: false, code: "STALE_INPUT" };
    if (this.task.state === "stopping") return { ok: false, code: "TASK_STOPPING" };
    const normalized = normalizeWorld(world);
    if (!normalized) return { ok: false, code: "WORLD_INVALID" };
    const capture = this.inputBindings.get(input.id);
    if (capture) await capture.catch(() => null);
    if (!this.inputs.has(input.id) || input.taskId !== this.task?.id || !this.busy) return { ok: false, code: "STALE_INPUT" };
    if (this.task.state === "stopping") return { ok: false, code: "TASK_STOPPING" };
    if (input.world) {
      if (sameWorld(input.world, normalized)) return { ok: true, inputId: input.id, world: { ...input.world }, already: true };
      return { ok: false, code: "WORLD_CONFLICT", inputId: input.id, world: { ...input.world } };
    }
    input.world = normalized;
    input.metadata = metadataView(input);
    this.emit({ type: "input_binding", inputId: input.id, taskId: input.taskId, world: { ...normalized },
      selectedTokenUuids: [...(input.selectedTokenUuids ?? [])] });
    return { ok: true, inputId: input.id, world: { ...normalized } };
  }

  bindWorld(inputId, world) { return this.bindInputWorld(inputId, world); }

  queueInput(input) {
    this.queueing = input;
    // 缺 followUp 能力的 adapter(旧 mock)回退 steer,与 streamingDelivery 的 "steer" 默认值一致。
    const deliver = input.delivery === "followUp" && this.adapter.followUp ? this.adapter.followUp : this.adapter.steer;
    const deliveredText = input.executionText ?? input.text;
    let pending;
    try { pending = deliver.call(this.adapter, deliveredText, input.images); }
    catch { pending = Promise.reject(new Error("Unable to queue input")); }
    this.queueing = null;
    const write = Promise.resolve(pending).then(() => {
      // pi 0.87 起 queue_update 不再随 steer 同步触发(变成异步事件),不能靠它确认入队:
      // 投递成功即确认;expandedText 取实际投递文本,供 observe 匹配随后的 message_start。
      // 若 queue_update 仍同步到达(旧 SDK), observe 已写过 expandedText,这里不覆盖。
      if (input.state === "accepted") {
        input.expandedText ??= deliveredText;
        this.setInputState(input, "queued");
      }
    }).catch(() => {
      // The app retains this input and will dispatch it after the current run.
      if (input.state === "queued") this.setInputState(input, "accepted");
    }).finally(() => this.queueWrites.delete(write));
    this.queueWrites.add(write);
  }

  /** pi 无单条删除:clearQueue 全清后幸存者按序重排(走 queueInput,展开结果确定)。 */
  requeueSurvivors(exceptId) {
    for (const survivor of this.inputs.values()) {
      if (survivor.id !== exceptId && survivor.taskId === this.task?.id && survivor.state === "queued") this.queueInput(survivor);
    }
  }

  /** 取消一条 SDK 排队的输入;目标按 drain 同款 cancelled 收尾(重启后可召回)。 */
  cancelQueuedInput(inputId) {
    const input = this.inputs.get(inputId);
    if (!input || input.taskId !== this.task?.id || input.state !== "queued") return { ok: false, code: "STALE_INPUT" };
    // adapter 无队列控制时,SDK 队列里的目标会被照常投递;假装取消成功会让 UI 与现实矛盾。
    if (!this.adapter.clearQueue) return { ok: false, code: "NO_QUEUE_CONTROL" };
    this.adapter.clearQueue();
    this.setInputState(input, "cancelled");
    this.requeueSurvivors(input.id);
    return { ok: true, commandId: input.commandId };
  }

  /** 排队输入改道 steer,下个 turn 边界软打断生效;reject 回退 accepted 由 drain 兜底。 */
  steerQueuedInput(inputId) {
    const input = this.inputs.get(inputId);
    if (!input || input.taskId !== this.task?.id || input.state !== "queued") return { ok: false, code: "STALE_INPUT" };
    if (!this.adapter.clearQueue) return { ok: false, code: "NO_QUEUE_CONTROL" };
    this.adapter.clearQueue();
    input.delivery = "steer";
    this.queueInput(input);
    this.requeueSurvivors(input.id);
    return { ok: true, commandId: input.commandId };
  }

  observe(event) {
    if (!this.busy) return;
    if (event.type === "queue_update" && this.queueing) {
      // 两模式各只写一条队列;按本次投递方式读对应数组,取末位(刚压入的那条)。
      const queued = this.queueing.delivery === "followUp" ? event.followUp : event.steering;
      if (queued?.length) {
        this.queueing.expandedText = queued.at(-1);
        this.setInputState(this.queueing, "queued");
      }
    }
    if (event.type === "message_start" && event.message?.role === "user") {
      const text = messageText(event.message);
      let input = [...this.inputs.values()].find(i => i.taskId === this.task.id && i.state === "queued" && i.expandedText === text);
      if (!input && this.dispatching && this.dispatching.state === "dispatching") input = this.dispatching;
      if (input) {
        input.messageKey = event.message.arcaneMessageKey ?? `user:${event.message.timestamp}`;
        this.setInputState(input, "context");
      }
    }
    if (event.type === "message_start" && event.message?.role === "assistant") {
      // A user message can enter SDK history during abort without a model call.
      // Only an assistant stream starting proves the queued context reached a model.
      for (const input of this.inputs.values()) {
        if (input.taskId === this.task.id && input.state === "context") this.setInputState(input, "consumed");
      }
    }
    if (event.type === "message_end" && event.message?.role === "assistant") {
      this.aborted ||= event.message.stopReason === "aborted";
      if (event.message.errorMessage && event.message.stopReason !== "aborted") this.lastError = event.message.errorMessage;
    }
    if (event.type === "agent_end" && !event.willRetry) this.normalEnd = !this.aborted && !this.lastError;
    if (event.type === "auto_retry_start") this.normalEnd = false;
    if (event.type === "auto_retry_end" && event.success) this.lastError = null;
  }

  async drain(taskId) {
    const admission = this.admission;
    try {
      await admission?.acquire();
      if (admission?.controller.signal.aborted) throw new Error("Execution cancelled");
      if (admission) admission.started = true;
      await this.adapter.beginTask?.(this.task.modelToApply);
      while (this.task.id === taskId && this.task.state !== "stopping") {
        const input = [...this.inputs.values()].find(i => i.taskId === taskId && pendingStates.has(i.state));
        if (!input) break;
        this.adapter.clearQueue?.();
        this.normalEnd = false; this.aborted = false; this.lastError = null;
        this.dispatching = input;
        this.setInputState(input, "dispatching");
        await this.inputBindings.get(input.id);
        if (this.task.state === "stopping") break;
        await this.adapter.prompt(input.executionText ?? input.text, input.images);
        await Promise.all([...this.queueWrites]);
        if (input.state === "dispatching") this.setInputState(input, "handled"); // extension commands may consume input without a model message
        this.dispatching = null;
        if (this.aborted) { this.setTaskState("stopping"); break; }
        if (this.lastError) throw new Error(this.lastError);
      }
      this.adapter.clearQueue?.();
      const hasPending = [...this.inputs.values()].some(i => i.taskId === taskId && pendingStates.has(i.state));
      const state = this.task.state === "stopping" && !(this.normalEnd && !this.aborted && !hasPending) ? "stopped" : "completed";
      for (const input of this.inputs.values()) {
        if (input.taskId === taskId && pendingStates.has(input.state)) this.setInputState(input, "cancelled");
      }
      this.setTaskState(state);
    } catch (error) {
      this.adapter.clearQueue?.();
      for (const input of this.inputs.values()) {
        if (input.taskId === taskId && pendingStates.has(input.state)) this.setInputState(input, this.task.state === "stopping" ? "cancelled" : "failed");
      }
      this.setTaskState(this.task.state === "stopping" ? admission && !admission.started ? "cancelled" : "stopped" : "failed", error.message);
    } finally {
      // A cancelled steering input may still be resolving its capture. Deletion waits for run.
      await Promise.allSettled([...this.inputBindings.values()]);
      this.dispatching = null; admission?.release();
    }
  }

  async stop(taskId) {
    if (taskId && taskId !== this.task?.id) return { ok: false, code: "STALE_TASK" };
    if (!this.busy) return { ok: true, task: this.task };
    this.setTaskState("stopping");
    this.admission?.cancel();
    for (const id of this.attentionResolvers.keys()) this.cancelAttention(id);
    this.adapter.clearQueue?.();
    await this.adapter.abort();
    this.adapter.clearQueue?.();
    await this.run;
    return { ok: true, task: this.task };
  }
}
