import { FoundryOperationStore } from "./foundry-operation-store.js";
import { randomUUID } from "node:crypto";
import path from "node:path";
import { MAX_FOUNDRY_IMAGE_BYTES, foundrySceneSourceFormat, readFoundryImage, readFoundrySceneJson, validateDataImagePath } from "./foundry-assets.js";

const aliases = Object.freeze({
  "倒地": "prone", "中毒": "poisoned", "失明": "blinded", "魅惑": "charmed",
  "耳聋": "deafened", "恐慌": "frightened", "恐惧": "frightened", "擒抱": "grappled",
  "失能": "incapacitated", "隐形": "invisible", "麻痹": "paralyzed", "石化": "petrified",
  "束缚": "restrained", "震慑": "stunned", "昏迷": "unconscious", "专注": "concentrating",
  "concentration": "concentrating",
});

const normalizeWorld = world => {
  if (typeof world?.origin !== "string" || !world.origin || typeof world.id !== "string" || !world.id) return null;
  return { origin: world.origin, id: world.id };
};

const normalizeSelection = selection => Array.isArray(selection)
  ? [...new Set(selection.filter(uuid => typeof uuid === "string" && uuid))]
  : [];

function classifyConditionTarget(target) {
  if (!target || typeof target !== "object") return null;
  if (target.kind === "actor") return typeof target.actorUuid === "string" && target.actorUuid ? "prep" : null;
  if (target.kind === "token") return typeof target.tokenUuid === "string" && target.tokenUuid ? "combat" : null;
  if (target.kind === "selected") return "combat";
  if (target.kind === "name") {
    if (typeof target.name !== "string" || !target.name) return null;
    if (target.scope === "actors") return "prep";
    if (target.scope === "focus") return "combat";
    return null;
  }
  return null;
}

/**
 * Derive the SDK runtime mode from the targets themselves. World-document targets
 * (actor, name scope=actors) use prep; live targets (token, selected, name scope=focus)
 * use combat. Mixed, empty, unknown or incomplete targets are rejected before dispatch.
 */
export function deriveConditionsSetMode(targets) {
  if (!Array.isArray(targets) || targets.length === 0) {
    return { ok: false, code: "INPUT_INVALID", message: "targets must contain at least one world-document or live target" };
  }
  let mode = null;
  for (const target of targets) {
    const classified = classifyConditionTarget(target);
    if (!classified) {
      return { ok: false, code: "INPUT_INVALID", message: "Unknown or incomplete target; use actor, token, selected, or name with scope actors|focus" };
    }
    if (mode && mode !== classified) {
      return { ok: false, code: "INPUT_INVALID", message: "targets mix world-document targets (actor / name scope=actors) and live targets (token / selected / name scope=focus); split them into separate calls" };
    }
    mode = classified;
  }
  return { ok: true, mode };
}

/**
 * Credentials tied to one session's browser page generation. Inject the same store
 * into a rebuilt host to keep static/readRef/turn handles while the page generation is
 * unchanged; navigation, reload, crash or reclamation changes the generation and clears them.
 */
export class FoundryCredentialStore {
  constructor({ sessionId = null, browserGeneration = null, staticSnapshot = null, turnSnapshot = null, readRefs = null } = {}) {
    this.sessionId = sessionId;
    this.browserGeneration = browserGeneration;
    this.staticSnapshot = staticSnapshot;
    this.turnSnapshot = turnSnapshot;
    this.readRefs = readRefs instanceof Map ? readRefs : new Map(Object.entries(readRefs ?? {}));
  }

  setGeneration(generation) {
    if (generation === this.browserGeneration) return false;
    this.browserGeneration = generation;
    this.clear();
    return true;
  }

  clear() {
    this.staticSnapshot = null;
    this.turnSnapshot = null;
    this.readRefs = new Map();
  }

  invalidate() {
    this.clear();
  }

  getReadRef(ref) {
    return this.readRefs.get(ref) ?? null;
  }

  putReadRef(ref, state) {
    this.readRefs.set(ref, state);
    return ref;
  }

  deleteReadRef(ref) {
    return this.readRefs.delete(ref);
  }
}

/**
 * Adapts BrowserSessionManager's per-generation credentials facade
 * (binding.credentials()) to the FoundryServices credential store interface.
 * Nothing is stored on the binding itself: every access resolves the current
 * bound generation's manager-owned slot, so host rebuilds on the same page
 * generation reuse static/turn/readRef handles and stale generations fail closed.
 */
export class BrowserBindingCredentialStore {
  constructor({ sessionId = null, getBinding = () => null } = {}) {
    this.sessionId = sessionId;
    this.getBinding = getBinding;
  }

  _binding() {
    try { return this.getBinding?.() ?? null; } catch { return null; }
  }

  _facade() {
    const binding = this._binding();
    if (!binding || typeof binding.credentials !== "function") return null;
    try { return binding.credentials() ?? null; } catch { return null; }
  }

  get browserGeneration() {
    const binding = this._binding();
    return binding?.generation ?? this._facade()?.generation ?? null;
  }

  setGeneration() { return false; }

  get staticSnapshot() {
    const facet = this._facade();
    if (!facet) return null;
    if (typeof facet.get === "function") return facet.get()?.staticSnapshot ?? null;
    return facet.staticSnapshot ?? null;
  }

  set staticSnapshot(value) {
    const facet = this._facade();
    if (!facet) return;
    if (typeof facet.setStaticSnapshot === "function") facet.setStaticSnapshot(value);
    else facet.staticSnapshot = value;
  }

  get turnSnapshot() {
    const facet = this._facade();
    if (!facet) return null;
    if (typeof facet.get === "function") return facet.get()?.turnSnapshot ?? null;
    return facet.turnSnapshot ?? null;
  }

  set turnSnapshot(value) {
    const facet = this._facade();
    if (!facet) return;
    if (typeof facet.setTurnSnapshot === "function") facet.setTurnSnapshot(value);
    else facet.turnSnapshot = value;
  }

  get readRefs() {
    const facet = this._facade();
    if (!facet) return new Map();
    if (typeof facet.get === "function") return facet.get()?.readRefs ?? new Map();
    return facet.readRefs ?? new Map();
  }

  getReadRef(ref) {
    const facet = this._facade();
    if (!facet) return null;
    if (typeof facet.getReadRef === "function") return facet.getReadRef(ref);
    if (typeof facet.get === "function") return facet.get()?.readRefs?.get(ref) ?? null;
    return facet.readRefs?.get?.(ref) ?? null;
  }

  putReadRef(ref, state) {
    const facet = this._facade();
    if (!facet) return ref;
    if (typeof facet.putReadRef === "function") facet.putReadRef(ref, state);
    else if (typeof facet.get === "function") facet.get()?.readRefs?.set(ref, state);
    else facet.readRefs?.set?.(ref, state);
    return ref;
  }

  deleteReadRef(ref) {
    const facet = this._facade();
    if (!facet) return false;
    if (typeof facet.deleteReadRef === "function") return facet.deleteReadRef(ref);
    if (typeof facet.get === "function") return facet.get()?.readRefs?.delete(ref) ?? false;
    return facet.readRefs?.delete?.(ref) ?? false;
  }

  clear() {
    const facet = this._facade();
    if (!facet) return;
    if (typeof facet.clear === "function") facet.clear();
    else if (typeof facet.invalidate === "function") facet.invalidate();
  }

  invalidate() {
    this.clear();
  }
}

/** Per-session handles; the host supplies the shared page lease and runtime. */
export class FoundryServices {
  constructor({ sessionId, directory, mode, withPage, call, getCwd = null, withAssets = null, decodeImage = null,
    credentialStore = null, getBrowserGeneration = null, captureWorld = null, bindInputWorld = null }) {
    this.mode = mode;
    this.sessionId = sessionId;
    this.withPage = withPage;
    this.call = call;
    this.getCwd = getCwd;
    this.withAssets = withAssets;
    this.decodeImage = decodeImage;
    this.store = new FoundryOperationStore({ directory, sessionId });
    if (credentialStore && credentialStore.sessionId && sessionId && credentialStore.sessionId !== sessionId) {
      throw new Error("FOUNDRY_CREDENTIAL_STORE_MISMATCH: credentials belong to another session");
    }
    this.credentialStore = credentialStore ?? new FoundryCredentialStore({ sessionId });
    if (!this.credentialStore.sessionId) this.credentialStore.sessionId = sessionId;
    this.getBrowserGeneration = getBrowserGeneration;
    this.captureWorld = captureWorld;
    this.bindInputWorld = bindInputWorld;
    this._lateWorlds = new Map();
    this._syncGeneration();
  }

  _syncGeneration() {
    if (typeof this.getBrowserGeneration !== "function") return this.credentialStore;
    if (typeof this.credentialStore.setGeneration === "function") this.credentialStore.setGeneration(this.getBrowserGeneration());
    return this.credentialStore;
  }

  _getReadRef(readRef) {
    if (typeof this.credentialStore.getReadRef === "function") return this.credentialStore.getReadRef(readRef);
    return this.credentialStore.readRefs?.get?.(readRef) ?? null;
  }

  _putReadRef(readRef, state) {
    if (typeof this.credentialStore.putReadRef === "function") return this.credentialStore.putReadRef(readRef, state);
    this.credentialStore.readRefs?.set?.(readRef, state);
    return readRef;
  }

  get staticSnapshot() { this._syncGeneration(); return this.credentialStore.staticSnapshot; }
  set staticSnapshot(value) { this._syncGeneration(); this.credentialStore.staticSnapshot = value; }
  get turnSnapshot() { this._syncGeneration(); return this.credentialStore.turnSnapshot; }
  set turnSnapshot(value) { this._syncGeneration(); this.credentialStore.turnSnapshot = value; }
  get readRefs() { this._syncGeneration(); return this.credentialStore.readRefs; }

  /**
   * Resolve world + frozen selection for a write. Selection only ever comes from the
   * submit-time capture; when no ready page existed at submit, the first ready page in
   * this input may bind its world once. A conflicting world is refused before dispatch.
   */
  async _resolveWriteContext(binding) {
    let metadata = null;
    try { metadata = await binding?.metadata; } catch { metadata = null; }
    const selectedTokenUuids = normalizeSelection(metadata?.selectedTokenUuids);
    const capturedWorld = normalizeWorld(metadata?.world);
    const key = binding?.inputId ?? binding?.taskId ?? null;
    let live = null;
    const captureLive = async () => {
      if (live) return live;
      try { live = normalizeWorld(await this.captureWorld?.()); } catch { live = null; }
      return live;
    };
    const confirmLateWorld = async bound => {
      if (!key || !this._lateWorlds.has(key) || typeof this.captureWorld !== "function") return null;
      const current = await captureLive();
      if (current && (current.origin !== bound.origin || current.id !== bound.id)) {
        return { world: null, selectedTokenUuids, error: { code: "WORLD_CONFLICT",
          message: "The ready page is now in a different world; start a new instruction for that world." } };
      }
      return null;
    };
    if (capturedWorld) {
      const conflict = await confirmLateWorld(capturedWorld);
      if (conflict) return conflict;
      return { world: capturedWorld, selectedTokenUuids, error: null };
    }
    if (key && this._lateWorlds.has(key)) {
      const bound = this._lateWorlds.get(key);
      const conflict = await confirmLateWorld(bound);
      if (conflict) return conflict;
      return { world: bound, selectedTokenUuids, error: null };
    }
    live = await captureLive();
    if (!live) {
      return { world: null, selectedTokenUuids, error: { code: "INPUT_WORLD_UNAVAILABLE",
        message: "No ready world is bound to this input yet. Wait for the Foundry page to finish loading, then retry this same input." } };
    }
    if (binding?.inputId && typeof this.bindInputWorld === "function") {
      let bound;
      try { bound = await this.bindInputWorld(binding.inputId, live); }
      catch (error) { bound = { ok: false, code: error?.code ?? "WORLD_BIND_FAILED" }; }
      if (bound && bound.ok === false) {
        return { world: null, selectedTokenUuids, error: { code: bound.code ?? "WORLD_CONFLICT",
          message: "This input is already bound to a different world; start a new instruction for another world." } };
      }
      live = normalizeWorld(bound?.world) ?? live;
    }
    if (key) this._lateWorlds.set(key, live);
    return { world: live, selectedTokenUuids, error: null };
  }

  async readStatic(signal) {
    this._syncGeneration();
    const generation = this.credentialStore.browserGeneration;
    return this.withPage(signal, async () => {
      const data = await this.call("staticContext", {}, { signal, executionTimeoutMs: 30_000 });
      this._syncGeneration();
      if (generation == null || this.credentialStore.browserGeneration === generation) {
        this.credentialStore.staticSnapshot = structuredClone(data);
        this.credentialStore.turnSnapshot = null;
      }
      return data;
    });
  }

  async contentSearch(params, signal) {
    if (this.mode !== "prep") throw new Error("MODE_FORBIDDEN: Content tools are unavailable in this session");
    return this.withPage(signal, () => this.call("contentSearch", params, { signal, executionTimeoutMs: 30_000 }));
  }

  async advancementPlan(params, signal) {
    if (this.mode !== "prep") throw new Error("MODE_FORBIDDEN: Content tools are unavailable in this session");
    return this.withPage(signal, () => this.call("advancementPlan", params, { signal, executionTimeoutMs: 30_000 }));
  }

  async compendiumBrowse(params, signal) {
    if (this.mode !== "prep") throw new Error("MODE_FORBIDDEN: Content tools are unavailable in this session");
    return this.withPage(signal, () => this.call("compendiumBrowse", params, { signal, executionTimeoutMs: 30_000 }));
  }

  async actorRead(params, signal) {
    return this.readContent("actorRead", params, signal);
  }

  async sceneRead(params, signal) {
    return this.readContent("sceneRead", params, signal);
  }

  async readContent(action, params, signal) {
    if (this.mode !== "prep") throw new Error("MODE_FORBIDDEN: Content reading is unavailable in this session");
    this._syncGeneration();
    const generation = this.credentialStore.browserGeneration;
    return this.withPage(signal, async () => {
      const { readState, ...data } = await this.call(action, params, { signal, executionTimeoutMs: 30_000 });
      const readRef = randomUUID();
      this._syncGeneration();
      if (generation == null || this.credentialStore.browserGeneration === generation) {
        this._putReadRef(readRef, structuredClone(readState));
      }
      return { ...data, readRef };
    });
  }

  async writeActor(action, params, binding, toolCallId, signal) {
    return this.writeContent(action, params, binding, toolCallId, signal);
  }

  async writeScene(params, binding, toolCallId, signal) {
    return this.writeContent("sceneApply", params, binding, toolCallId, signal);
  }

  async writeContent(action, params, binding, toolCallId, signal) {
    const reject = (code, message) => ({ status: "rejected", code, message });
    if (this.mode !== "prep" || !["actorCreate", "actorEdit", "actorGrantItems", "actorAdvance", "sceneApply", "imageApply"].includes(action)) return reject("MODE_FORBIDDEN", "Content editing is unavailable in this session");
    this._syncGeneration();
    const replay = this.store.replay({ taskId: binding.taskId, toolCallId, action, input: params });
    if (replay) return replay;
    const { readRef, ...values } = params;
    const readState = readRef ? this._getReadRef(readRef) : null;
    const sceneAction = action === "sceneApply";
    const creating = action === "imageApply" || action === "actorCreate" || (sceneAction && params.operation === "create");
    const identityKey = sceneAction ? "sceneUuid" : "actorUuid";
    if (!creating && (!readState || !params[identityKey] || readState[identityKey] !== params[identityKey])) return reject("READ_REF_INVALID", "Read this document in the current session first");
    const resolved = await this._resolveWriteContext(binding);
    if (resolved.error) return reject(resolved.error.code, resolved.error.message);
    const metadata = { world: resolved.world };
    const args = { ...values, world: metadata.world, ...(readState ? { readState } : {}) };
    const image = sceneAction ? values.scene?.background : ["actorCreate", "imageApply"].includes(action) ? values.image : values.changes?.image;
    const local = image && "sourcePath" in image;
    const cwd = local ? this.getCwd?.() : null;
    if (local && (!cwd || !this.withAssets || !this.decodeImage)) return reject("CAPABILITY_UNAVAILABLE", "Local image upload is unavailable");
    const lease = local ? operation => this.withAssets(cwd, signal, operation) : operation => this.withPage(signal, operation);
    return lease(async () => {
      if (signal?.aborted) return reject("ABORTED", "Cancelled before dispatch");
      let prepared;
      try {
        if (image) {
          if (Object.keys(image).some(key => !["sourcePath", "dataPath", "syncPlacedTokens"].includes(key))
            || (local && "dataPath" in image)) throw new Error("INPUT_INVALID: choose one image source");
          prepared = local ? await readFoundryImage({ cwd, sourcePath: image.sourcePath,
            decodeImage: (bytes, mimeType) => this.decodeImage(bytes, mimeType, signal) }) : null;
          if (!local) validateDataImagePath(image.dataPath);
        }
      } catch (error) { return reject(String(error.message).split(":")[0], String(error.message)); }
      if (signal?.aborted) return reject("ABORTED", "Cancelled before dispatch");
      // Only the digest enters the journal. Base64 exists inside the runtime dispatch, never model output.
      return this.store.execute({ taskId: binding.taskId, toolCallId, world: metadata.world, action, input: params,
        args: { ...args, ...(prepared ? { imageHash: prepared.hash } : {}) } }, ({ requestId }) => {
        let runtimeArgs = { ...args, requestId };
        if (prepared) {
          const runtimeImage = { dataPath: prepared.dataPath, syncPlacedTokens: image.syncPlacedTokens,
            upload: { base64: prepared.bytes.toString("base64"), hash: prepared.hash, extension: prepared.extension, mimeType: prepared.mimeType } };
          runtimeArgs = sceneAction ? { ...runtimeArgs, scene: { ...values.scene, background: runtimeImage } }
            : ["actorCreate", "imageApply"].includes(action) ? { ...runtimeArgs, image: runtimeImage }
            : { ...runtimeArgs, changes: { ...values.changes, image: runtimeImage } };
        }
        return this.call(action, runtimeArgs, { signal, executionTimeoutMs: 60_000 });
      });
    });
  }

  /**
   * mtcompat 备团专用：场景 JSON、UVTT 或纯图片经页面原生 sceneImport 落地。模型输入只有
   * 备团目录内路径，字节与 base64 全部留在运行时派发里，日志/回执只见摘要。
   * @param {{operation: "create" | "update", sceneUuid?: string, readRef?: string,
   *   sourcePath: string, backgroundSourcePath?: string, name?: string,
   *   grid?: {type?: number, size?: number, distance?: number, units?: string}}} params
   * @param {{taskId: string, metadata: Promise<{world: unknown} | null>}} binding
   * @param {string} toolCallId @param {AbortSignal} [signal]
   */
  async importScene(params, binding, toolCallId, signal) {
    const reject = (code, message) => ({ status: "rejected", code, message });
    if (this.mode !== "prep") return reject("MODE_FORBIDDEN", "Scene import is unavailable in this session");
    this._syncGeneration();
    const replay = this.store.replay({ taskId: binding.taskId, toolCallId, action: "sceneImport", input: params });
    if (replay) return replay;
    const creating = params?.operation === "create";
    if (!params || (!creating && params.operation !== "update") || typeof params.sourcePath !== "string"
      || (params.operation === "update"
        && (typeof params.sceneUuid !== "string" || !params.sceneUuid || typeof params.readRef !== "string")))
      return reject("INPUT_INVALID", "Scene import needs operation create/update, a prep-directory sourcePath and, for updates, sceneUuid with readRef");
    let format;
    try { format = foundrySceneSourceFormat(params.sourcePath); }
    catch (error) { return reject(String(error.message).split(":")[0], String(error.message)); }
    if (format !== "foundry-json" && params.backgroundSourcePath !== undefined)
      return reject("INPUT_INVALID", "backgroundSourcePath is only supported with a Foundry scene JSON");
    if (params.name !== undefined && (format !== "image" || !creating))
      return reject("INPUT_INVALID", "name is only supported when creating a Scene from a pure image");
    if (format !== "image" && params.grid !== undefined)
      return reject("INPUT_INVALID", "grid is only supported with a pure image source");
    const readState = creating ? null : this._getReadRef(params.readRef);
    if (!creating && (!readState || readState.sceneUuid !== params.sceneUuid))
      return reject("READ_REF_INVALID", "Read this scene in the current session first");
    const resolved = await this._resolveWriteContext(binding);
    if (resolved.error) return reject(resolved.error.code, resolved.error.message);
    const metadata = { world: resolved.world };
    const cwd = this.getCwd?.();
    if (!cwd) return reject("CAPABILITY_UNAVAILABLE", "The prep directory is unavailable");
    if (params.backgroundSourcePath !== undefined && typeof params.backgroundSourcePath !== "string")
      return reject("INPUT_INVALID", "backgroundSourcePath must be a prep-directory image path when provided");
    const local = format === "image" || typeof params.backgroundSourcePath === "string";
    if (local && (!this.withAssets || !this.decodeImage)) return reject("CAPABILITY_UNAVAILABLE", "Local image upload is unavailable");
    const lease = local ? operation => this.withAssets(cwd, signal, operation) : operation => this.withPage(signal, operation);
    return lease(async () => {
      if (signal?.aborted) return reject("ABORTED", "Cancelled before dispatch");
      let sceneJson, prepared = null;
      try {
        if (format === "image") {
          prepared = await readFoundryImage({ cwd, sourcePath: params.sourcePath,
            decodeImage: (bytes, mimeType) => this.decodeImage(bytes, mimeType, signal) });
        } else {
          sceneJson = await readFoundrySceneJson({ cwd, sourcePath: params.sourcePath,
            ...(format === "uvtt" ? { maxBytes: MAX_FOUNDRY_IMAGE_BYTES } : {}) });
          if (local) prepared = await readFoundryImage({ cwd, sourcePath: params.backgroundSourcePath,
            decodeImage: (bytes, mimeType) => this.decodeImage(bytes, mimeType, signal) });
        }
      } catch (error) { return reject(String(error.message).split(":")[0], String(error.message)); }
      if (signal?.aborted) return reject("ABORTED", "Cancelled before dispatch");
      // Only the digest enters the journal. Base64 exists inside the runtime dispatch, never model output.
      const args = { operation: params.operation, ...(creating ? {} : { sceneUuid: params.sceneUuid }),
        ...(readState ? { readState } : {}), sourceFormat: format, sourceName: path.basename(params.sourcePath),
        ...(params.name !== undefined ? { name: params.name } : {}), ...(params.grid !== undefined ? { grid: params.grid } : {}),
        ...(format === "image" ? { dimensions: { width: prepared.width, height: prepared.height } } : { sceneJson }),
        world: metadata.world,
        // No local background file, no upload: the JSON's own background URL (e.g. a bare
        // OSS https URL) is applied by the page importer as-is.
        ...(prepared ? { background: { dataPath: prepared.dataPath, syncPlacedTokens: false } } : {}) };
      return this.store.execute({ taskId: binding.taskId, toolCallId, world: metadata.world, action: "sceneImport",
        input: params, args: { ...args, ...(prepared ? { backgroundHash: prepared.hash } : {}) } },
      ({ requestId }) => {
        let runtimeArgs = { ...args, requestId };
        if (prepared) runtimeArgs = { ...runtimeArgs, background: { ...runtimeArgs.background,
          upload: { base64: prepared.bytes.toString("base64"), hash: prepared.hash,
            extension: prepared.extension, mimeType: prepared.mimeType } } };
        return this.call("sceneImport", runtimeArgs, { signal, executionTimeoutMs: 120_000 });
      });
    });
  }

  /** @param {{view?: "current" | "turn" | "operation", operationRef?: string}} [params] @param {AbortSignal} [signal] */
  async readPlay({ view = "current", operationRef } = {}, signal) {
    this._syncGeneration();
    if (view === "operation") {
      const result = this.store.lookup(operationRef);
      return result ?? { status: "rejected", code: "OPERATION_NOT_FOUND", message: "Unknown operation in this session" };
    }
    const generation = this.credentialStore.browserGeneration;
    return this.withPage(signal, async () => {
      const data = await this.call("playContext", {}, { signal, executionTimeoutMs: 30_000 });
      this._syncGeneration();
      if (view === "turn" && (generation == null || this.credentialStore.browserGeneration === generation)) {
        this.credentialStore.turnSnapshot = structuredClone(data);
      }
      const valid = !!this.credentialStore.staticSnapshot && data.contextRef === this.credentialStore.staticSnapshot.contextRef;
      const combatants = data.combatants.map(token => {
        const definitions = valid ? this.credentialStore.staticSnapshot.combatants.find(value => value.tokenUuid === token.tokenUuid)?.actions ?? [] : [];
        const available = new Set(token.availableActionIds ?? []);
        return { ...token, availableActionIds: definitions.filter(action => action.resolution === "narrative"
          ? action.resource?.kind === "none" || Number(token.resources?.[action.resource?.key] ?? 0) > 0
          : available.has(action.id)).map(action => action.actionRef) };
      });
      return { ...data, combatants, staticContextValid: valid };
    });
  }

  async setConditions(params, binding, toolCallId, signal) {
    this._syncGeneration();
    const derived = deriveConditionsSetMode(params?.targets);
    if (!derived.ok) return { status: "rejected", code: derived.code, message: derived.message };
    if (!Array.isArray(params?.conditions) || params.conditions.length === 0) {
      return { status: "rejected", code: "INPUT_INVALID", message: "conditions must contain at least one condition" };
    }
    const replay = this.store.replay({ taskId: binding.taskId, toolCallId, action: "conditionsSet", input: params });
    if (replay) return replay;
    const resolved = await this._resolveWriteContext(binding);
    if (resolved.error) return { status: "rejected", code: resolved.error.code, message: resolved.error.message };
    const metadata = { world: resolved.world, selectedTokenUuids: resolved.selectedTokenUuids };
    const args = { targets: params.targets,
      conditions: params.conditions.map(condition => ({ ...condition, key: aliases[condition.key] ?? condition.key })),
      mode: derived.mode, world: metadata.world, selectedTokenUuids: metadata.selectedTokenUuids };
    return this.withPage(signal, async () => {
      if (signal?.aborted) return { status: "rejected", code: "ABORTED", message: "Cancelled before dispatch" };
      return this.store.execute({ taskId: binding.taskId, toolCallId, world: metadata.world,
        action: "conditionsSet", args, input: params }, () => this.call("conditionsSet", args, { signal, executionTimeoutMs: 30_000 }));
    });
  }

  async executeAction(params, binding, toolCallId, signal) {
    this._syncGeneration();
    const replay = this.store.replay({ taskId: binding.taskId, toolCallId, action: "executeAction", input: params });
    if (replay) return replay;
    // Snapshot handles before awaits; later reads/steering cannot replace this call's provenance.
    const snapshot = this.credentialStore.staticSnapshot, turn = this.credentialStore.turnSnapshot;
    const reject = (code, message) => ({ status: "rejected", code, message });
    if (!snapshot) return reject("STATIC_CONTEXT_REQUIRED", "Read static context once before using abilities");
    const specs = params.actions ?? (params.actionRef ? [params] : []);
    if (!specs.length || specs.length > 20 || (params.actions && params.actionRef)) return reject("INPUT_INVALID", "Specify a single action or a sequence");
    const resolvedActions = [];
    for (const spec of specs) {
      let match;
      for (const token of snapshot.combatants) {
        const action = token.actions.find(value => value.actionRef === spec.actionRef);
        if (action) { match = { token, action }; break; }
      }
      if (!match) return reject("ACTION_REFERENCE_UNKNOWN", "Reference is not in this session's current static context");
      const { token, action } = match;
      resolvedActions.push({ actionRef: action.actionRef, actionId: action.id, sourceTokenUuid: token.tokenUuid,
        actorUuid: token.actorUuid, itemId: action.itemId, activityId: action.activityId,
        ...(spec.targetTokenUuids ? { targetTokenUuids: spec.targetTokenUuids } : {}), ...(spec.input ? { input: spec.input } : {}) });
    }
    const resolved = await this._resolveWriteContext(binding);
    if (resolved.error) return reject(resolved.error.code, resolved.error.message);
    const metadata = { world: resolved.world };
    if (snapshot.scope.combatId && (!turn || turn.contextRef !== snapshot.contextRef)) {
      return reject("TURN_CONTEXT_REQUIRED", "Read current turn state before this combat action");
    }
    const args = { world: metadata.world, contextRef: snapshot.contextRef,
      turn: turn?.turn ?? null, resolvedActions, resolution: params.resolution ?? "auto", advance: params.advance === true };
    return this.withPage(signal, async () => {
      if (signal?.aborted) return reject("ABORTED", "Cancelled before dispatch");
      const result = await this.store.execute({ taskId: binding.taskId, toolCallId, world: metadata.world,
        action: "executeAction", args, input: params }, () => this.call("executeAction", args, { signal, executionTimeoutMs: 120_000 }));
      // Every combat execution needs a new turn read, including a failed or interrupted one.
      if (snapshot.scope.combatId) this.credentialStore.turnSnapshot = null;
      return result;
    });
  }
}
