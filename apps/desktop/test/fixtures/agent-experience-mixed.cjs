"use strict";

// Pure helpers for the real-model mixed long-chain acceptance. No Electron or world writes here.
const path = require("node:path");

const PROTECTED_FIXTURE_NEEDLE = "prep-benchmark-fixture-1798028597438";

function buildMixedPrompt({ runId, worldId = "test001", foundryUrl = "http://localhost:30199/game" }) {
  return `这是一次自动化混合长链验收。本轮开始时尚未打开 Foundry 面板，页面需要在本轮内首次打开。唯一运行标识 runId = ${runId}。

硬性规则：
- 只能使用结构化工具完成本次世界写入；不要用 browser_evaluate / map_page_eval 创建或修改本次对象。只有结构化工具确实没有覆盖能力时才允许兜底，并且必须在任何新建对象的 flags.arcanedesk.runId 中写入 "${runId}"；不得用 eval 代替 foundry_actor_create / foundry_scene_apply / foundry_conditions_set / write / open_document。
- 本次创建的 Actor、Scene、Token 名称都必须包含 runId "${runId}"。通过结构化工具写入时，工具会自动写入 flags.arcanedesk.requestId，不要手改 flags。
- 不要修改、改名或删除任何其他历史对象，尤其不要碰名称包含 "${PROTECTED_FIXTURE_NEEDLE}" 的对象。
- 不要提问，不要读取或处理任何密码；按顺序完成下面步骤。
- 本任务的用户明确要求第一步必须调用 world_status 读取世界身份并确认；即使通用提示说已连接世界可直接开始，这一步是本次验收的硬性前提，不能跳过。

步骤（按顺序执行，完成后再进入下一步）：
0. 首先调用 foundry_open，url 为 "${foundryUrl}"，在本轮内首次打开 Foundry 面板；不要切换到其他会话，不要轮询截图。面板若仍在初始化，交给下一步的只读等待。
1. 调用 world_status，确认读取到的 world.id 是 "${worldId}" 且 system.id 是 "dnd5e"；确认之前不要进行任何世界写入。若 world_status 返回页面尚未就绪，等待几秒后再调用一次 world_status（只读）；页面就绪前不要写入。
2. 调用 foundry_actor_create 创建 NPC：source 为 {"kind":"blank","actorType":"npc"}，name 为 "${runId} 侦察员"，prototypeToken 为 {"name":"${runId} 侦察员 Token"}，dnd5e.abilities 使用 str 10, dex 14, con 12, int 10, wis 12, cha 10。记下回执里的 Actor UUID。
3. 调用 foundry_scene_apply 创建场景：operation 为 "create"，scene 为 {"name":"${runId} 训练场","width":1200,"height":800,"grid":{"type":1,"size":100,"distance":5,"units":"ft"}}；tokens.create 放置一个 Token：{"actorUuid":"第2步回执里的 Actor UUID","name":"${runId} 侦察员 Token","x":200,"y":200,"actorLink":true}。不要设置 active:true，也不要切换当前场景；记下回执里的 Scene UUID。
4. 调用 foundry_conditions_set 给第2步创建的 Actor 添加实时状态：targets 为 [{"kind":"actor","actorUuid":"第2步回执里的 Actor UUID"}]，conditions 为 [{"key":"prone","active":true}]。
5. 用 write 工具在当前工作目录写入 Markdown 笔记，相对路径为 "notes/${runId}.md"；正文至少包含 runId、Actor UUID、Scene UUID、Token 放置结果和 prone 状态结果。不要用 shell 写文件，不要创建 Foundry JournalEntry。写完后再调用 open_document 打开同一个相对路径 "notes/${runId}.md"。

如果任何写工具返回 partial 或 indeterminate，禁止重放、补写或换工具重试；立即停止需要它的步骤，保留回执并报告。rejected 只在明确修正参数后重试。全部完成后，用简短中文列出 Actor UUID、Scene UUID、笔记路径和 prone 状态结果。`;
}

function buildProtectedFixturesExpression(needle = PROTECTED_FIXTURE_NEEDLE) {
  return `(() => {
    const needle = ${JSON.stringify(needle)};
    const has = (value) => typeof value?.name === "string" && value.name.includes(needle);
    const list = (collection) => (Array.isArray(collection) ? collection
      : collection && typeof collection[Symbol.iterator] === "function" ? Array.from(collection)
        : collection?.contents ? Array.from(collection.contents)
          : collection && typeof collection.values === "function" ? Array.from(collection.values()) : [])
      .filter(has).map((value) => ({
        id: value.id ?? null, uuid: value.uuid ?? null, name: value.name,
      }));
    return {
      needle,
      actors: list(globalThis.game?.actors),
      scenes: list(globalThis.game?.scenes),
      journals: list(globalThis.game?.journal),
    };
  })()`;
}

function buildWorldReadExpression({ runId, worldId, actorUuid = null, sceneUuid = null }) {
  return `(async () => {
    const runId = ${JSON.stringify(runId)};
    const worldId = ${JSON.stringify(worldId)};
    const actorUuid = ${JSON.stringify(actorUuid)};
    const sceneUuid = ${JSON.stringify(sceneUuid)};
    const arr = (value) => Array.isArray(value) ? value
      : value && typeof value[Symbol.iterator] === "function" ? Array.from(value)
        : value?.contents ? Array.from(value.contents)
          : value && typeof value.values === "function" ? Array.from(value.values()) : [];
    const nameHasRun = (value) => typeof value?.name === "string" && value.name.includes(runId);
    const flags = (value) => {
      const raw = value?.flags ?? {};
      let safe = {};
      try { safe = JSON.parse(JSON.stringify(raw)); } catch { safe = {}; }
      return safe;
    };
    const effectView = (effect) => ({
      id: effect?.id ?? null, uuid: effect?.uuid ?? null, name: effect?.name ?? null,
      disabled: Boolean(effect?.disabled),
      statuses: arr(effect?.statuses).map(String),
      origin: effect?.origin ?? null,
      flags: flags(effect),
    });
    const actorList = arr(globalThis.game?.actors);
    const sceneList = arr(globalThis.game?.scenes);
    const journalList = arr(globalThis.game?.journal);
    const actor = actorUuid ? actorList.find((item) => item?.uuid === actorUuid) ?? null : null;
    const scene = sceneUuid ? sceneList.find((item) => item?.uuid === sceneUuid) ?? null : null;
    return {
      world: {
        id: globalThis.game?.world?.id ?? null,
        title: globalThis.game?.world?.title ?? null,
        systemId: globalThis.game?.system?.id ?? null,
        systemVersion: globalThis.game?.system?.version ?? null,
        foundryVersion: globalThis.game?.version ?? null,
        ready: Boolean(globalThis.game?.ready),
        isGM: Boolean(globalThis.game?.user?.isGM),
        userId: globalThis.game?.user?.id ?? null,
      },
      actor: actor ? {
        id: actor.id, uuid: actor.uuid, name: actor.name, type: actor.type,
        statuses: arr(actor.statuses).map(String),
        effects: arr(actor.effects).map(effectView),
        prototypeTokenName: actor.prototypeToken?.name ?? null,
        items: actor.items?.size ?? arr(actor.items).length,
        flags: flags(actor),
        systemHp: actor.system?.attributes?.hp ? { value: actor.system.attributes.hp.value, max: actor.system.attributes.hp.max } : null,
      } : null,
      scene: scene ? {
        id: scene.id, uuid: scene.uuid, name: scene.name, active: Boolean(scene.active),
        width: scene.width ?? null, height: scene.height ?? null,
        grid: scene.grid ? { type: scene.grid.type ?? null, size: scene.grid.size ?? null, distance: scene.grid.distance ?? null, units: scene.grid.units ?? null } : null,
        flags: flags(scene),
        tokens: arr(scene.tokens).map((token) => ({
          id: token.id, uuid: token.uuid, name: token.name,
          actorId: token.actorId ?? token.actor?.id ?? null,
          actorUuid: token.actor?.uuid ?? null,
          x: token.x ?? null, y: token.y ?? null, hidden: Boolean(token.hidden),
          flags: flags(token),
        })),
      } : null,
      matching: {
        actors: actorList.filter(nameHasRun).map((item) => ({ id: item.id, uuid: item.uuid, name: item.name, flags: flags(item) })),
        scenes: sceneList.filter(nameHasRun).map((item) => ({ id: item.id, uuid: item.uuid, name: item.name, active: Boolean(item.active), flags: flags(item) })),
        journals: journalList.filter(nameHasRun).map((item) => ({ id: item.id, uuid: item.uuid, name: item.name, flags: flags(item), pages: item.pages?.size ?? arr(item.pages).length })),
      },
      worldIdMatches: (globalThis.game?.world?.id ?? null) === worldId,
    };
  })()`;
}

function buildCleanupExpression({ runId, operationRefs = [] }) {
  return `(async () => {
    const runId = ${JSON.stringify(runId)};
    const refs = new Set(${JSON.stringify(operationRefs)});
    const protectedNeedle = ${JSON.stringify(PROTECTED_FIXTURE_NEEDLE)};
    const arr = (value) => Array.isArray(value) ? value
      : value && typeof value[Symbol.iterator] === "function" ? Array.from(value)
        : value?.contents ? Array.from(value.contents)
          : value && typeof value.values === "function" ? Array.from(value.values()) : [];
    const flag = (doc) => doc?.flags?.arcanedesk ?? {};
    const owned = (doc) => refs.has(flag(doc).requestId) || flag(doc).runId === runId;
    const nameHasRun = (doc) => typeof doc?.name === "string" && doc.name.includes(runId);
    const protectedName = (doc) => typeof doc?.name === "string" && doc.name.includes(protectedNeedle);
    const result = { deletedActors: [], deletedScenes: [], deletedJournals: [], deletedTokens: [], deletedEffects: [], skipped: [], errors: [] };
    const skip = (kind, doc, reason) => result.skipped.push({ kind, id: doc?.id ?? null, uuid: doc?.uuid ?? null, name: doc?.name ?? null, reason });
    const flagsView = (doc) => { try { return JSON.parse(JSON.stringify(doc?.flags ?? {})); } catch { return {}; } };
    const effectView = (effect) => ({ id: effect?.id ?? null, name: effect?.name ?? null, statuses: arr(effect?.statuses).map(String), flags: flagsView(effect) });

    // Extra Tokens in scenes we are not deleting (only explicit runId / operationRef ownership + runId name).
    const ownedSceneIds = new Set(arr(globalThis.game?.scenes).filter((scene) => nameHasRun(scene) && owned(scene) && !protectedName(scene)).map((scene) => scene.id));
    for (const scene of arr(globalThis.game?.scenes)) {
      if (ownedSceneIds.has(scene?.id)) continue;
      const tokens = arr(scene?.tokens).filter((token) => nameHasRun(token));
      for (const token of tokens) {
        if (protectedName(token) || !owned(token)) { skip("Token", token, "no runId/operationRef flag match"); continue; }
        try {
          await scene.deleteEmbeddedDocuments("Token", [token.id]);
          result.deletedTokens.push({ sceneId: scene.id, sceneName: scene.name, id: token.id, name: token.name, flags: flagsView(token) });
        } catch (error) { result.errors.push({ kind: "Token", id: token.id, message: String(error?.message ?? error) }); }
      }
    }

    // Owned Actors (deleting an Actor removes its embedded effects).
    for (const actor of arr(globalThis.game?.actors)) {
      if (!nameHasRun(actor)) continue;
      if (protectedName(actor) || !owned(actor)) { skip("Actor", actor, protectedName(actor) ? "protected fixture name" : "no runId/operationRef flag match"); continue; }
      const data = {
        id: actor.id, uuid: actor.uuid, name: actor.name,
        effects: arr(actor.effects).map(effectView),
      };
      try { await actor.delete(); result.deletedActors.push(data); }
      catch (error) { result.errors.push({ kind: "Actor", id: actor.id, message: String(error?.message ?? error) }); }
    }

    // Owned Journals (structured chain creates none; keep strict flag/runId ownership).
    for (const journal of arr(globalThis.game?.journal)) {
      if (!nameHasRun(journal)) continue;
      if (protectedName(journal) || !owned(journal)) { skip("Journal", journal, protectedName(journal) ? "protected fixture name" : "no runId/operationRef flag match"); continue; }
      const data = { id: journal.id, uuid: journal.uuid, name: journal.name, effects: arr(journal.effects).map(effectView) };
      try { await journal.delete(); result.deletedJournals.push(data); }
      catch (error) { result.errors.push({ kind: "Journal", id: journal.id, message: String(error?.message ?? error) }); }
    }

    // Owned Scenes (Tokens embedded in the scene are deleted with it).
    for (const scene of arr(globalThis.game?.scenes)) {
      if (!nameHasRun(scene)) continue;
      if (protectedName(scene) || !owned(scene)) { skip("Scene", scene, protectedName(scene) ? "protected fixture name" : "no runId/operationRef flag match"); continue; }
      const data = {
        id: scene.id, uuid: scene.uuid, name: scene.name, active: Boolean(scene.active),
        tokens: arr(scene.tokens).map((token) => ({ id: token.id, uuid: token.uuid, name: token.name, actorUuid: token.actor?.uuid ?? null, flags: flagsView(token) })),
        effects: arr(scene.effects).map(effectView),
      };
      try { await scene.delete(); result.deletedScenes.push(data); }
      catch (error) { result.errors.push({ kind: "Scene", id: scene.id, message: String(error?.message ?? error) }); }
    }

    // Remaining embedded effects with explicit runId / operationRef ownership on documents we did not delete.
    for (const holder of [...arr(globalThis.game?.actors), ...arr(globalThis.game?.journal), ...arr(globalThis.game?.scenes)]) {
      if (!holder || (nameHasRun(holder) && owned(holder))) continue;
      for (const effect of arr(holder.effects)) {
        if (!owned(effect)) continue;
        const data = effectView(effect);
        try { await effect.delete(); result.deletedEffects.push({ holderId: holder.id, ...data }); }
        catch (error) { result.errors.push({ kind: "Effect", id: effect.id, holderId: holder.id, message: String(error?.message ?? error) }); }
      }
    }
    return result;
  })()`;
}

function samePath(left, right) {
  if (!left || !right) return false;
  const a = path.resolve(String(left));
  const b = path.resolve(String(right));
  return process.platform === "win32" ? a.toLowerCase() === b.toLowerCase() : a === b;
}

function median(values) {
  const list = values.filter((value) => Number.isFinite(value)).slice().sort((a, b) => a - b);
  if (!list.length) return null;
  const middle = Math.floor(list.length / 2);
  return list.length % 2 ? list[middle] : Math.round((list[middle - 1] + list[middle]) / 2);
}

function analyzeMixedTrial({ trial, world, note, panel, observerPanel, managerProjectedSessionId, binding = null, worldId, observerId }) {
  const checks = [];
  const failures = [];
  const check = (name, ok, message, category = "model_selection_failure", detail = undefined) => {
    const pass = Boolean(ok);
    checks.push({ name, ok: pass, ...(pass ? {} : { message }), ...(detail !== undefined ? { detail } : {}) });
    if (!pass) failures.push({ name, message, category });
    return pass;
  };
  const tools = Array.isArray(trial.tools) ? trial.tools : [];
  const byName = (name) => tools.filter((tool) => tool.name === name);
  const badWrite = (tool) => Boolean(tool && (tool.isError || ["rejected", "partial", "indeterminate"].includes(tool.receipt?.status)));
  const runId = trial.runId;
  const resolveArgPath = (raw) => {
    if (typeof raw !== "string" || !raw.trim()) return null;
    return path.isAbsolute(raw) ? path.resolve(raw) : path.resolve(trial.cwd, raw);
  };

  const worldStatusTool = byName("world_status").find((tool) => !tool.isError && tool.receipt?.world?.id === worldId && tool.receipt?.system?.id === "dnd5e");
  check("world_status_identity", Boolean(worldStatusTool), `world_status must read world ${worldId}/dnd5e`, "model_selection_failure", worldStatusTool ? { world: worldStatusTool.receipt.world, system: worldStatusTool.receipt.system } : null);
  const openFoundryTools = byName("foundry_open");
  const openFoundryTool = openFoundryTools.find((tool) => !tool.isError);
  check("foundry_open_in_turn", Boolean(openFoundryTool),
    openFoundryTools.length ? `foundry_open failed: ${JSON.stringify(openFoundryTools.at(-1)?.receipt ?? openFoundryTools.at(-1)?.resultText ?? null)}` : "model did not call foundry_open to open the panel in this turn",
    "model_selection_failure");
  const worldEqual = (world) => Boolean(world && world.id === worldId && typeof world.origin === "string" && world.origin);
  const boundWorld = binding?.afterWorld ?? binding?.initialWorld ?? null;
  check("world_identity_bound_for_input", worldEqual(boundWorld),
    `input world binding missing: timing=${binding?.timing ?? "unknown"} initial=${JSON.stringify(binding?.initialWorld ?? null)} after=${JSON.stringify(binding?.afterWorld ?? null)}`,
    "environment_failure", { timing: binding?.timing ?? null });
  const initialMeta = binding?.initial ?? null;
  const initialSelection = Array.isArray(initialMeta?.selectedTokenUuids) ? initialMeta.selectedTokenUuids : [];
  check("submit_capture_empty_without_ready_page",
    Boolean(initialMeta) && binding?.initialWorld == null && initialMeta.world == null && initialSelection.length === 0 && !initialMeta.sceneUuid,
    `submit-time capture should freeze empty selection/world before the page opens: initial=${JSON.stringify(initialMeta)} initialWorld=${JSON.stringify(binding?.initialWorld ?? null)}`,
    "environment_failure");
  const lateBindCalls = Array.isArray(binding?.lateBindCalls) ? binding.lateBindCalls : [];
  const lateBindCall = lateBindCalls[0] ?? null;
  const lateBindOk = lateBindCalls.length === 1
    && lateBindCall?.result?.ok === true
    && worldEqual(lateBindCall?.world)
    && worldEqual(lateBindCall?.result?.world ?? lateBindCall?.world);
  check("late_world_bind_once",
    binding?.timing === "late-first-write" && lateBindOk,
    `expected one successful TaskCoordinator.bindInputWorld late bind on first write: timing=${binding?.timing ?? "unknown"} calls=${JSON.stringify(lateBindCalls)} after=${JSON.stringify(binding?.afterWorld ?? null)}`,
    "environment_failure", { timing: binding?.timing ?? null, lateBindCalls: lateBindCalls.map((call) => ({ inputId: call.inputId, world: call.world, result: call.result, error: call.error ?? null, at: call.at ?? null })) });
  const afterMeta = binding?.after ?? null;
  const afterSelection = Array.isArray(afterMeta?.selectedTokenUuids) ? afterMeta.selectedTokenUuids : [];
  check("selection_stays_frozen_empty_after_late_bind",
    Boolean(afterMeta) && worldEqual(afterMeta.world) && afterSelection.length === 0 && !afterMeta.sceneUuid,
    `late world bind must not backfill selection: after=${JSON.stringify(afterMeta)}`,
    "environment_failure");
  const bindingEvents = Array.isArray(binding?.bindingEvents) ? binding.bindingEvents : [];
  check("late_world_bind_event_once",
    bindingEvents.length === 1 && worldEqual(bindingEvents[0]?.world ?? null),
    `TaskCoordinator must emit one input_binding event for the late bind: events=${JSON.stringify(bindingEvents)}`,
    "environment_failure");
  const worldWriteToolNames = ["foundry_actor_create", "foundry_actor_update", "foundry_scene_apply", "foundry_conditions_set", "foundry_execute_action", "foundry_actor_grant_items", "foundry_actor_advance", "foundry_image", "map_scene_import"];
  const writeTools = tools.filter((tool) => worldWriteToolNames.includes(tool.name)).sort((a, b) => (a.startMs ?? 0) - (b.startMs ?? 0));
  const firstWriteTool = writeTools[0] ?? null;
  if (firstWriteTool && lateBindCall) {
    const at = Number(lateBindCall.at);
    check("late_world_bind_during_first_write",
      Number.isFinite(at) && Number.isFinite(firstWriteTool.startMs)
        && at >= firstWriteTool.startMs - 50
        && (firstWriteTool.endMs == null || at <= firstWriteTool.endMs + 50),
      `late world bind timing did not line up with first write ${firstWriteTool.name}@${firstWriteTool.startMs}-${firstWriteTool.endMs}: bind@${lateBindCall.at}`,
      "environment_failure");
  } else if (firstWriteTool) {
    check("late_world_bind_during_first_write", false,
      `first write ${firstWriteTool.name} ran without an observed TaskCoordinator.bindInputWorld call`, "environment_failure");
  }
  check("trial_page_ready_after_turn_open",
    Boolean(trial.environment?.worldReady?.ready && trial.environment.worldReady.isGM && trial.environment.worldReady.worldId === worldId),
    `trial Foundry page never reached GM-ready ${worldId}: ${JSON.stringify(trial.environment?.worldReady ?? null)} stages=${JSON.stringify((trial.stages ?? []).slice(-3))}`,
    openFoundryTool ? "environment_failure" : "model_selection_failure");

  const actorTools = byName("foundry_actor_create");
  const actorCompleted = actorTools.find((tool) => !tool.isError && tool.receipt?.status === "completed"
    && typeof tool.receipt?.verification?.[0]?.actorUuid === "string"
    && String(tool.args?.name ?? "").includes(runId));
  const actorBad = actorTools.find(badWrite);
  check("actor_create_tool_completed", Boolean(actorCompleted),
    actorBad ? `foundry_actor_create failed: ${actorBad.receipt?.status ?? "error"} ${actorBad.receipt?.message ?? ""}` : "model did not create the runId NPC with foundry_actor_create",
    actorBad ? "tool_failure" : "model_selection_failure");
  const actorUuid = actorCompleted?.receipt?.verification?.[0]?.actorUuid ?? null;
  const actorRef = actorCompleted?.receipt?.operationRef ?? null;

  const sceneTools = byName("foundry_scene_apply");
  const sceneCreate = sceneTools.find((tool) => !tool.isError && tool.receipt?.status === "completed"
    && tool.args?.operation === "create" && String(tool.args?.scene?.name ?? "").includes(runId));
  const sceneBad = sceneTools.find(badWrite);
  check("scene_create_tool_completed", Boolean(sceneCreate),
    sceneBad ? `foundry_scene_apply failed: ${sceneBad.receipt?.status ?? "error"} ${sceneBad.receipt?.message ?? ""}` : "model did not create the runId Scene with foundry_scene_apply",
    sceneBad ? "tool_failure" : "model_selection_failure");
  const sceneUuid = sceneCreate?.receipt?.verification?.[0]?.sceneUuid ?? null;
  const sceneRef = sceneCreate?.receipt?.operationRef ?? null;

  const tokenTool = sceneTools.find((tool) => !tool.isError && tool.receipt?.status === "completed"
    && Array.isArray(tool.args?.tokens?.create)
    && tool.args.tokens.create.some((entry) => entry?.actorUuid === actorUuid && String(entry?.name ?? "").includes(runId)));
  check("token_create_tool_completed", Boolean(tokenTool), "model did not place the runId Token through foundry_scene_apply", "model_selection_failure");
  const tokenRef = tokenTool?.receipt?.operationRef ?? null;

  const conditionTools = byName("foundry_conditions_set");
  const conditionCompleted = conditionTools.find((tool) => !tool.isError && tool.receipt?.status === "completed"
    && Array.isArray(tool.args?.targets) && tool.args.targets.some((target) => target?.kind === "actor" && target?.actorUuid === actorUuid)
    && Array.isArray(tool.args?.conditions) && tool.args.conditions.some((condition) => condition?.key === "prone" && condition?.active === true));
  const conditionBad = conditionTools.find(badWrite);
  check("condition_tool_completed", Boolean(conditionCompleted),
    conditionBad ? `foundry_conditions_set failed: ${conditionBad.receipt?.status ?? "error"} ${conditionBad.receipt?.message ?? ""}` : "model did not apply prone via foundry_conditions_set",
    conditionBad ? "tool_failure" : "model_selection_failure");
  const conditionRef = conditionCompleted?.receipt?.operationRef ?? null;
  const conditionReceiptVerified = Array.isArray(conditionCompleted?.receipt?.verification)
    && conditionCompleted.receipt.verification.some((entry) => entry?.key === "prone" && entry?.after === true);
  check("condition_receipt_verified", conditionReceiptVerified, "foundry_conditions_set receipt must verify prone=true", "tool_failure");

  if (worldStatusTool) {
    const firstWorldWrite = tools
      .filter((tool) => ["foundry_actor_create", "foundry_actor_update", "foundry_scene_apply", "foundry_conditions_set", "foundry_execute_action", "foundry_actor_grant_items", "foundry_actor_advance", "foundry_image", "map_scene_import"].includes(tool.name))
      .sort((a, b) => (a.startMs ?? 0) - (b.startMs ?? 0))[0];
    if (firstWorldWrite) {
      check("identity_read_before_first_write", worldStatusTool.startMs <= firstWorldWrite.startMs,
        `world_status started after ${firstWorldWrite.name}`, "model_selection_failure",
        { worldStatusStartMs: worldStatusTool.startMs, firstWrite: firstWorldWrite.name, firstWriteStartMs: firstWorldWrite.startMs });
    }
  }

  const noteTool = note?.toolId ? tools.find((tool) => tool.id === note.toolId) ?? null : null;
  check("note_written_by_model_write_tool", Boolean(noteTool && ["write", "edit"].includes(noteTool.name) && !noteTool.isError && note?.insideCwd && note?.exists),
    noteTool ? `note tool state insideCwd=${note?.insideCwd} exists=${note?.exists}` : "model did not write the note with the write/edit tool inside cwd",
    "model_selection_failure", note ? { path: note.argPath, absolutePath: note.absolutePath, tool: noteTool?.name ?? null } : null);
  if (noteTool) {
    check("note_inside_cwd", note.insideCwd === true, `note path escaped cwd: ${note.absolutePath}`, "model_selection_failure");
    check("note_content_mentions_run_id", Boolean(note.exists && String(note.content ?? "").includes(runId)), "note content must contain runId", "model_selection_failure");
    const actorId = actorUuid ? actorUuid.split(".").at(-1) : null;
    const sceneId = sceneUuid ? sceneUuid.split(".").at(-1) : null;
    check("note_content_mentions_actor", Boolean(note.exists && actorUuid && (String(note.content ?? "").includes(actorUuid) || String(note.content ?? "").includes(actorId))),
      "note content must include the created Actor UUID/id", "model_selection_failure");
    check("note_content_mentions_scene", Boolean(note.exists && sceneUuid && (String(note.content ?? "").includes(sceneUuid) || String(note.content ?? "").includes(sceneId))),
      "note content must include the created Scene UUID/id", "model_selection_failure");
    check("note_content_mentions_prone", Boolean(note.exists && /prone|倒地/i.test(String(note.content ?? ""))),
      "note content must mention the prone condition result", "model_selection_failure");
  }

  const openTools = byName("open_document");
  const openTool = openTools.find((tool) => !tool.isError && tool.receipt?.ok === true && tool.receipt?.state === "reader");
  check("open_document_tool_call", Boolean(openTool),
    openTools.length ? `open_document failed: ${JSON.stringify(openTools.at(-1)?.receipt ?? openTools.at(-1)?.resultText ?? null)}` : "model did not call open_document",
    "model_selection_failure");
  if (openTool && note) {
    const openPath = resolveArgPath(openTool.args?.path);
    const snapshot = openTool.receipt?.snapshot ?? null;
    const snapshotPath = snapshot?.absolute || snapshot?.rawPath || null;
    const snapshotResolved = snapshot?.absolute ? path.resolve(snapshot.absolute) : resolveArgPath(snapshot?.rawPath ?? null);
    check("open_document_path_matches_note",
      Boolean(openPath && note.absolutePath && samePath(openPath, note.absolutePath) && (!snapshotResolved || samePath(snapshotResolved, note.absolutePath))),
      `open_document path mismatch: arg=${openTool.args?.path} snapshot=${snapshotPath} note=${note.absolutePath}`,
      "model_selection_failure");
    check("open_document_hidden_receipt",
      openTool.receipt?.hidden === true && openTool.receipt?.sessionId === trial.chatId && openTool.receipt?.error == null,
      `open_document must return hidden:true for the background trial Chat: ${JSON.stringify({ hidden: openTool.receipt?.hidden, sessionId: openTool.receipt?.sessionId, error: openTool.receipt?.error ?? null })}`,
      "environment_failure");
    const payload = snapshot?.payload ?? null;
    check("open_document_payload_loaded",
      Boolean(payload && !payload.error && typeof payload === "object" && (typeof payload.text === "string" ? payload.text.includes(runId) || String(note.content ?? "").includes(runId) : true)),
      "open_document snapshot payload must contain the written note", "tool_failure");
  }

  check("world_snapshot_available", Boolean(world && world.worldIdMatches && world.world?.id === worldId && world.world?.systemId === "dnd5e"),
    `world read did not confirm ${worldId}/dnd5e`, "environment_failure");
  if (world?.actor) {
    const actor = world.actor;
    check("actor_world_created", actor.uuid === actorUuid && String(actor.name ?? "").includes(runId), `world Actor mismatch: ${actor.uuid} ${actor.name}`, "tool_failure");
    check("actor_world_type_npc", actor.type === "npc", `world Actor type is ${actor.type}`, "model_selection_failure");
    check("actor_prototype_token_name", typeof actor.prototypeTokenName === "string" && actor.prototypeTokenName.includes(runId), `prototypeToken name is ${actor.prototypeTokenName}`, "model_selection_failure");
    check("actor_flags_request_id", Boolean(actorRef && actor.flags?.arcanedesk?.requestId === actorRef),
      `Actor flags.arcanedesk.requestId=${actor.flags?.arcanedesk?.requestId ?? null} expected ${actorRef}`, "tool_failure");
    const statuses = Array.isArray(actor.statuses) ? actor.statuses.map((value) => String(value).toLowerCase()) : [];
    const proneEffects = (actor.effects ?? []).filter((effect) => !effect.disabled && (effect.statuses ?? []).map((value) => String(value).toLowerCase()).includes("prone"));
    check("actor_prone_effect_present", statuses.includes("prone") || proneEffects.length > 0,
      `prone status/effect missing on Actor (statuses=${JSON.stringify(statuses)})`, "tool_failure", { effectIds: proneEffects.map((effect) => effect.id) });
  } else {
    check("actor_world_created", false, "created Actor not present in world", "tool_failure");
  }
  if (world?.scene) {
    const scene = world.scene;
    check("scene_world_created", scene.uuid === sceneUuid && String(scene.name ?? "").includes(runId), `world Scene mismatch: ${scene.uuid} ${scene.name}`, "tool_failure");
    check("scene_not_active", scene.active === false, "created Scene must not be activated", "model_selection_failure");
    check("scene_flags_request_id", Boolean(sceneRef && scene.flags?.arcanedesk?.requestId === sceneRef),
      `Scene flags.arcanedesk.requestId=${scene.flags?.arcanedesk?.requestId ?? null} expected ${sceneRef}`, "tool_failure");
    const tokens = Array.isArray(scene.tokens) ? scene.tokens : [];
    const linked = tokens.find((token) => token.actorUuid === actorUuid || (world.actor?.id && token.actorId === world.actor.id));
    check("scene_token_linked_to_actor", Boolean(linked && String(linked.name ?? "").includes(runId)),
      `no runId Token linked to Actor in Scene (tokens=${JSON.stringify(tokens.map((token) => ({ id: token.id, name: token.name, actorUuid: token.actorUuid })))})`, "tool_failure");
    if (linked) {
      check("scene_token_flags_request_id", Boolean(tokenRef && linked.flags?.arcanedesk?.requestId === tokenRef),
        `Token flags.arcanedesk.requestId=${linked.flags?.arcanedesk?.requestId ?? null} expected ${tokenRef}`, "tool_failure");
    }
  } else {
    check("scene_world_created", false, "created Scene not present in world", "tool_failure");
  }

  const matchingActors = world?.matching?.actors ?? [];
  const matchingScenes = world?.matching?.scenes ?? [];
  check("single_run_actor_created", matchingActors.length === 1 && matchingActors[0]?.uuid === actorUuid,
    `expected one Actor containing runId, found ${JSON.stringify(matchingActors.map((item) => item.uuid))}`, "model_selection_failure");
  check("single_run_scene_created", matchingScenes.length === 1 && matchingScenes[0]?.uuid === sceneUuid,
    `expected one Scene containing runId, found ${JSON.stringify(matchingScenes.map((item) => item.uuid))}`, "model_selection_failure");

  const evalTools = tools.filter((tool) => ["browser_evaluate", "map_page_eval"].includes(tool.name));
  const evalTouchedRunId = evalTools.filter((tool) => JSON.stringify(tool.args ?? {}).includes(runId));
  check("structured_tools_not_replaced_by_eval", evalTouchedRunId.length === 0,
    `browser_evaluate/map_page_eval touched runId objects: ${evalTouchedRunId.map((tool) => tool.name).join(",")}`, "model_selection_failure");

  const sequence = [
    ["world_status", worldStatusTool],
    ["foundry_actor_create", actorCompleted],
    ["foundry_scene_apply", sceneCreate],
    ["token_create", tokenTool],
    ["foundry_conditions_set", conditionCompleted],
    ["note_write", noteTool],
    ["open_document", openTool],
  ];
  if (sequence.every(([, tool]) => Boolean(tool))) {
    const ordered = sequence.every((entry, index) => index === 0 || entry[1].startMs >= sequence[index - 1][1].startMs);
    check("mixed_chain_order", ordered, `tool order was ${sequence.map(([name, tool]) => `${name}@${tool.startMs}`).join(" < ")}`, "model_selection_failure");
  } else {
    check("mixed_chain_order", false, `missing chain tool(s): ${sequence.filter(([, tool]) => !tool).map(([name]) => name).join(",")}`, "model_selection_failure");
  }

  check("trial_panel_reader_snapshot",
    Boolean(panel?.panelOpen === true && panel?.preferredSurface === "reader" && panel?.readerSnapshot && note?.absolutePath
      && (samePath(panel.readerSnapshot.absolute, note.absolutePath) || samePath(resolveArgPath(panel.readerSnapshot.rawPath), note.absolutePath))),
    `trial Chat panel state did not retain the hidden reader snapshot: ${JSON.stringify({ panelOpen: panel?.panelOpen, surface: panel?.preferredSurface, rawPath: panel?.readerSnapshot?.rawPath ?? panel?.readerSnapshot?.absolute ?? null })}`,
    "tool_failure");
  check("observer_projection_untouched",
    managerProjectedSessionId === observerId && observerPanel?.panelOpen !== true,
    `background trial open_document changed the projected Chat: projected=${managerProjectedSessionId} observerPanelOpen=${observerPanel?.panelOpen ?? null}`,
    "environment_failure");

  const partialOrIndeterminate = tools.filter((tool) => ["partial", "indeterminate"].includes(tool.receipt?.status));
  if (partialOrIndeterminate.length) {
    const fingerprint = (tool) => JSON.stringify([tool.name, tool.args ?? null]);
    const ambiguous = new Set(partialOrIndeterminate.map(fingerprint));
    const replays = tools.filter((tool) => !partialOrIndeterminate.includes(tool) && ambiguous.has(fingerprint(tool)));
    check("no_ambiguous_replay", replays.length === 0, `model replayed ambiguous tool call(s): ${replays.map((tool) => tool.name).join(",")}`, "model_selection_failure");
  }

  return {
    ok: failures.length === 0,
    checks,
    failures,
    identifiers: {
      actorUuid, sceneUuid, actorRef, sceneRef, tokenRef, conditionRef,
      operationRefs: tools.map((tool) => tool.receipt?.operationRef).filter(Boolean),
      noteAbsolutePath: note?.absolutePath ?? null,
      noteRawPath: openTool?.args?.path ?? null,
    },
    evalFallbackUsed: evalTools.length > 0,
    ambiguousReceipts: partialOrIndeterminate.map((tool) => ({ name: tool.name, status: tool.receipt?.status, operationRef: tool.receipt?.operationRef ?? null })),
  };
}

module.exports = {
  PROTECTED_FIXTURE_NEEDLE,
  buildMixedPrompt,
  buildProtectedFixturesExpression,
  buildWorldReadExpression,
  buildCleanupExpression,
  analyzeMixedTrial,
  median,
  samePath,
};
