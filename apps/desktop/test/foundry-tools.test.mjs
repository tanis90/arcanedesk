import assert from "node:assert/strict";
import test from "node:test";
import { Value } from "typebox/value";
import { createFoundryTools } from "../src/main/foundry-tools.js";

test("new schemas reject unknown keys and unbounded selectors", () => {
  const tools = new Map(createFoundryTools({}).map(tool => [tool.name, tool]));
  const valid = (name, params) => Value.Check(tools.get(name).parameters, params);
  assert.equal(valid("foundry_static_context", {}), true);
  assert.equal(valid("foundry_static_context", { source: "actor" }), false);
  assert.equal(valid("foundry_play_context", { view: "operation", operationRef: "known" }), true);
  assert.equal(valid("foundry_play_context", { view: "current" }), true);
  assert.equal(valid("foundry_play_context", { view: "scene" }), false);
  assert.equal(valid("foundry_conditions_set", { targets: [{ kind: "selected" }], conditions: [{ key: "prone", active: false }] }), true);
  assert.equal(valid("foundry_conditions_set", { targets: Array(21).fill({ kind: "selected" }), conditions: [{ key: "prone", active: false }] }), false);
  assert.equal(valid("foundry_conditions_set", { targets: [{ kind: "selected", code: "x" }], conditions: [{ key: "prone", toggle: true }] }), false);
  assert.equal(valid("foundry_image", { sourcePath: "images/npc.webp", targetUuid: "Item.a" }), true);
  assert.equal(valid("foundry_image", { dataPath: "assets/npc.png", targetUuid: "JournalEntry.j.JournalEntryPage.p" }), true);
  const actor = image => ({ actorUuid: "Actor.a", readRef: "read", changes: { image } });
  assert.equal(valid("foundry_actor_update", actor({ sourcePath: "images/npc.webp", syncPlacedTokens: true })), false);
  assert.equal(valid("foundry_actor_update", actor({ dataPath: "assets/npc.png" })), false);
  assert.equal(valid("foundry_actor_update", actor({ sourcePath: "npc.png", dataPath: "assets/npc.png" })), false);
  assert.equal(valid("foundry_actor_update", actor({ dataPath: "assets/npc.png", upload: { base64: "secret" } })), false);
  assert.equal(valid("foundry_scene_apply", { operation: "create", scene: { name: "Encounter" }, tokens: { create: [{ actorUuid: "Actor.a", x: 0, y: 0 }] } }), true);
  assert.equal(valid("foundry_scene_apply", { operation: "update", sceneUuid: "Scene.s", readRef: "ref", tokens: { walls: [] } }), false);
  assert.equal(valid("foundry_scene_apply", { operation: "create", scene: { name: "Encounter", background: { sourcePath: "map.webp", syncPlacedTokens: true } } }), false);
  assert.equal(valid("map_scene_import", { operation: "create", sourcePath: "maps/church.json" }), true);
  assert.equal(valid("map_scene_import", { operation: "create", sourcePath: "maps/church.json", backgroundSourcePath: "maps/church.png" }), true);
  assert.equal(valid("map_scene_import", { operation: "update", sceneUuid: "Scene.s", readRef: "ref", sourcePath: "maps/church.json" }), true);
  assert.equal(valid("map_scene_import", { operation: "create", sourcePath: "maps/church.dd2vtt" }), true);
  assert.equal(valid("map_scene_import", { operation: "create", sourcePath: "maps/church.jpg", name: "教堂",
    grid: { type: 1, size: 150, distance: 5, units: "ft" } }), true);
  assert.equal(valid("map_scene_import", { operation: "update", sceneUuid: "Scene.s", readRef: "ref",
    sourcePath: "maps/church.webp", grid: { size: 100 } }), true);
  assert.equal(valid("map_scene_import", { operation: "create", sourcePath: "maps/church.jpg", grid: { size: 0 } }), false);
  // Flattened publish schema keeps cross-branch fields optional; the exact union check
  // rejects mismatched branches (update without readRef, create with sceneUuid) before dispatch.
  assert.equal(valid("map_scene_import", { operation: "update", sceneUuid: "Scene.s", sourcePath: "maps/church.json" }), true);
  assert.equal(valid("map_scene_import", { operation: "create", sourcePath: "maps/church.json", sceneUuid: "Scene.s" }), true);
  assert.equal(valid("map_scene_import", { operation: "create", sourcePath: "maps/church.json", background: { dataPath: "a.png" } }), false);
  assert.equal(valid("map_scene_import", { operation: "update", sceneUuid: "Scene.s", readRef: "ref", sourcePath: "maps/church.json", readState: { sceneUuid: "Scene.s" } }), false);
});

test("provider object schemas retain exact branch validation before host access or writes", async () => {
  const tools = new Map(createFoundryTools({}).map(tool => [tool.name, tool]));
  for (const [name, params] of [
    ["foundry_play_context", { view: "operation" }],
    ["foundry_play_context", { view: "current", operationRef: "unexpected" }],
    ["foundry_scene_apply", { operation: "update", sceneUuid: "Scene.s", scene: { name: "Renamed" } }],
    ["foundry_scene_apply", { operation: "create", scene: { name: "New" }, sceneUuid: "Scene.s" }],
    ["map_scene_import", { operation: "create", sourcePath: "scene.json", sceneUuid: "Scene.s" }],
    ["map_scene_import", { operation: "update", sceneUuid: "Scene.s", sourcePath: "scene.json" }],
    ["foundry_execute_action", {}],
    ["foundry_execute_action", { actionRef: "one", actions: [{ actionRef: "two" }] }],
    ["foundry_execute_action", { actions: [{ actionRef: "one" }], resolution: "narrative" }],
  ]) {
    const tool = tools.get(name);
    assert.equal(tool.parameters.type, "object"); assert.equal(tool.parameters.anyOf, undefined);
    assert.equal((await tool.execute("invalid", params)).details.code, "INPUT_INVALID");
  }
});

test("condition approval pins the consumed input and denial does not create an operation", async () => {
  let approved, called = 0, current = { taskId: "original" }, received;
  const host = {
    taskCoordinator: () => ({ currentInputBinding: () => current }),
    maybeRequestApproval: () => new Promise(resolve => { approved = resolve; }),
    foundryServices: () => ({ setConditions: async (_params, binding) => { called++; received = binding; return { status: "completed" }; } }),
  };
  const tool = createFoundryTools(host).find(value => value.name === "foundry_conditions_set");
  const params = { targets: [{ kind: "selected" }], conditions: [{ key: "prone", active: true }] };
  const pending = tool.execute("call", params);
  current = { taskId: "later" }; approved(true); await pending;
  assert.equal(received.taskId, "original"); assert.equal(called, 1);
  const declined = tool.execute("next", params); approved(false);
  assert.equal((await declined).details.code, "DECLINED"); assert.equal(called, 1);
});

test("tool results survive circular service payloads (dnd5e back-references)", async () => {
  const actor = { name: "Cleric", system: { attributes: {} } };
  // structured-clone from the page preserves cycles; dnd5e 5.3 actors carry them
  actor.system.attributes.hd = actor;
  const host = { foundryServices: () => ({ actorRead: async () => ({ actor }) }) };
  const tool = createFoundryTools(host).find(value => value.name === "foundry_actor_get");
  const result = await tool.execute("call", { actorUuid: "Actor.a" });
  assert.doesNotThrow(() => JSON.stringify(result));
  assert.equal(result.details.actor.system.attributes.hd, "[Circular]");
  assert.equal(JSON.parse(result.content[0].text).actor.name, "Cleric");
});

test("HUD schemas are strict, bounded, and reset is a single-operation form", async () => {
  const tools = new Map(createFoundryTools({}).map(tool => [tool.name, tool]));
  const valid = (name, params) => Value.Check(tools.get(name).parameters, params);
  const item = "Actor.a.Item.i";
  const apply = operations => ({ actorUuid: "Actor.a", readRef: "read", operations });

  assert.equal(valid("foundry_hud_get", { actorUuid: "Actor.a" }), true);
  assert.equal(valid("foundry_hud_get", { actorUuid: "Actor.a", include: ["items"] }), false);
  assert.equal(valid("foundry_hud_get", {}), false);

  assert.equal(valid("foundry_hud_apply", apply([{ op: "move", uuid: item, container: "hotbar", index: 0, slot: "0-0" }])), true);
  assert.equal(valid("foundry_hud_apply", apply([{ op: "move", uuid: item, container: "weapon", index: 1, slot: "1-2" }])), true);
  assert.equal(valid("foundry_hud_apply", apply([{ op: "move", uuid: item, container: "hotbar", index: 99, slot: "99-99" }])), true);
  assert.equal(valid("foundry_hud_apply", apply([{ op: "hide", uuid: item }, { op: "unhide", uuid: item }])), true);
  assert.equal(valid("foundry_hud_apply", apply([{ op: "activeSet", index: 1 }])), true);
  assert.equal(valid("foundry_hud_apply", apply([{ op: "reset" }])), true);
  assert.equal(valid("foundry_hud_apply", { ...apply([{ op: "reset" }]), dryRun: true }), true);
  assert.equal(valid("foundry_hud_apply", { ...apply([{ op: "reset" }]), dryRun: "yes" }), false);
  assert.equal(valid("foundry_hud_apply", apply(Array.from({ length: 100 }, () => ({ op: "activeSet", index: 0 })))), true);
  assert.equal(valid("foundry_hud_apply", apply(Array.from({ length: 101 }, () => ({ op: "activeSet", index: 0 })))), false);
  // reset must stand alone
  assert.equal(valid("foundry_hud_apply", apply([{ op: "reset" }, { op: "hide", uuid: item }])), false);
  assert.equal(valid("foundry_hud_apply", apply([{ op: "reset" }, { op: "reset" }])), false);
  // no add / extraRefs / arbitrary JS
  assert.equal(valid("foundry_hud_apply", apply([{ op: "add", uuid: item }])), false);
  assert.equal(valid("foundry_hud_apply", apply([{ op: "move", uuid: item, container: "hotbar", index: 0, slot: "0-0", extraRefs: [item] }])), false);
  assert.equal(valid("foundry_hud_apply", apply([{ op: "hide", uuid: item, code: "actor.update({})" }])), false);
  assert.equal(valid("foundry_hud_apply", apply([{ op: "hide", uuid: item, js: "return 1" }])), false);
  // bounded container/index/slot/uuid
  assert.equal(valid("foundry_hud_apply", apply([{ op: "move", uuid: item, container: "bag", index: 0, slot: "0-0" }])), false);
  assert.equal(valid("foundry_hud_apply", apply([{ op: "move", uuid: item, container: "hotbar", index: -1, slot: "0-0" }])), false);
  assert.equal(valid("foundry_hud_apply", apply([{ op: "move", uuid: item, container: "hotbar", index: 100, slot: "0-0" }])), false);
  assert.equal(valid("foundry_hud_apply", apply([{ op: "move", uuid: item, container: "hotbar", index: 0, slot: "row-col" }])), false);
  assert.equal(valid("foundry_hud_apply", apply([{ op: "move", uuid: item, container: "hotbar", index: 0, slot: "100-0" }])), false);
  assert.equal(valid("foundry_hud_apply", apply([{ op: "move", uuid: "not-a-uuid", container: "hotbar", index: 0, slot: "0-0" }])), false);
  assert.equal(valid("foundry_hud_apply", { ...apply([{ op: "activeSet", index: 1 }]), world: {} }), false);

  // The provider object schema keeps exact branch validation before dispatch.
  for (const operations of [
    [{ op: "reset" }, { op: "hide", uuid: item }],
    [{ op: "add", uuid: item }],
    [{ op: "move", uuid: item, container: "hotbar", index: 0, slot: "0-0", extraRefs: [item] }],
  ]) {
    const tool = tools.get("foundry_hud_apply");
    assert.equal(tool.parameters.type, "object"); assert.equal(tool.parameters.anyOf, undefined);
    assert.equal((await tool.execute("invalid", apply(operations))).details.code, "INPUT_INVALID");
  }
});

test("HUD apply always asks for approval, forwards dryRun, and denial never reaches services", async () => {
  let approve, summary, calls = 0, received;
  const host = {
    taskCoordinator: () => ({ currentInputBinding: () => ({ taskId: "task" }) }),
    maybeRequestApproval: args => { summary = args.summary; return new Promise(resolve => { approve = resolve; }); },
    foundryServices: () => ({ hudApply: async (params, binding, toolCallId) => {
      calls += 1; received = { params, binding, toolCallId };
      return { status: "completed", steps: [{ step: "hudApply", state: "completed", dryRun: params.dryRun }],
        verification: [{ actorUuid: params.actorUuid, written: !params.dryRun }], warnings: [] };
    } }),
  };
  const tool = createFoundryTools(host).find(value => value.name === "foundry_hud_apply");
  const params = { actorUuid: "Actor.a", readRef: "read", operations: [{ op: "reset" }], dryRun: true };

  const pending = tool.execute("hud-call", params);
  assert.match(summary, /^Dry-run HUD layout: reset$/);
  approve(true);
  const result = await pending;
  assert.equal(calls, 1);
  assert.deepEqual(received.params, params);
  assert.equal(received.binding.taskId, "task");
  assert.equal(received.toolCallId, "hud-call");
  assert.equal(result.details.status, "completed");
  assert.equal(result.details.verification[0].written, false);

  const declined = tool.execute("hud-declined", { ...params, dryRun: false });
  approve(false);
  assert.equal((await declined).details.code, "DECLINED");
  assert.equal(calls, 1, "declined HUD writes never reach the service");
});

test("HUD read passes actorUuid through and surfaces capability error receipts unchanged", async () => {
  let received;
  const host = { foundryServices: () => ({ hudRead: async (params) => {
    received = params;
    return { status: "rejected", code: "CAPABILITY_UNAVAILABLE", message: "BG3 HUD layout API is not installed" };
  } }) };
  const tool = createFoundryTools(host).find(value => value.name === "foundry_hud_get");
  const result = await tool.execute("hud-read", { actorUuid: "Actor.a" });
  assert.deepEqual(received, { actorUuid: "Actor.a" });
  assert.equal(result.details.status, "rejected");
  assert.equal(result.details.code, "CAPABILITY_UNAVAILABLE");
  assert.equal(JSON.parse(result.content[0].text).message, "BG3 HUD layout API is not installed");
});

test("HUD tool descriptions keep layout-only semantics and the grant/eval boundaries explicit", () => {
  const tools = new Map(createFoundryTools({}).map(tool => [tool.name, tool]));
  const get = tools.get("foundry_hud_get").description;
  const apply = tools.get("foundry_hud_apply").description;
  assert.match(get, /read-only/i);
  assert.match(get, /foundry_actor_grant_items/);
  assert.match(apply, /foundry_actor_grant_items/);
  assert.match(apply, /reset must be the only operation/);
  assert.match(apply, /map_page_eval/);
  assert.match(apply, /hudLayout/);
  assert.match(apply, /dryRun/);
});
