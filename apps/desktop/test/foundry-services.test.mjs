import assert from "node:assert/strict";
import test from "node:test";
import { mkdtempSync, rmSync } from "node:fs";
import os from "node:os";
import path from "node:path";
import { FoundryServices } from "../src/main/foundry-services.js";

function fixture(t) {
  const directory = mkdtempSync(path.join(os.tmpdir(), "arcane-services-"));
  t.after(() => rmSync(directory, { recursive: true, force: true }));
  let locked = false, contextRef = "first";
  const calls = [];
  const service = new FoundryServices({ sessionId: "A", directory, mode: "combat",
    withPage: async (_signal, fn) => { assert.equal(locked, false); locked = true; try { return await fn(); } finally { locked = false; } },
    call: async (action, args) => {
      assert.equal(locked, true);
      calls.push({ action, args });
      return action === "conditionsSet" ? { status: "completed", steps: [], verification: [], warnings: [] }
        : { contextRef, combatants: [{ tokenId: "A" }] };
    } });
  const binding = { taskId: "task", metadata: Promise.resolve({ world: { origin: "https://f.test", id: "w" }, selectedTokenUuids: ["Scene.s.Token.original"] }) };
  return { service, binding, calls, change: () => { contextRef = "next"; } };
}

test("one lease, bound selection, alias resolution and operation lookup without extra page reads", async t => {
  const f = fixture(t);
  const result = await f.service.setConditions({ targets: [{ kind: "selected" }], conditions: [{ key: "倒地", active: true }] }, f.binding, "call");
  assert.equal(result.status, "completed");
  assert.equal(f.calls.length, 1);
  assert.deepEqual(f.calls[0].args.selectedTokenUuids, ["Scene.s.Token.original"]);
  assert.deepEqual(f.calls[0].args.conditions, [{ key: "prone", active: true }]);
  assert.equal(f.calls[0].args.mode, "combat");
  assert.deepEqual(await f.service.readPlay({ view: "operation", operationRef: result.operationRef }), result);
  assert.equal(f.calls.length, 1);
});

test("independent image operations need no Actor handle, bind world and replay once", async t => {
  const f = fixture(t), params = { image: { dataPath: "assets/image.png" }, targetUuid: "JournalEntry.j.JournalEntryPage.p" };
  assert.equal((await f.service.writeContent("imageApply", params, f.binding, "image")).code, "MODE_FORBIDDEN");
  f.service.mode = "prep";
  f.service.call = async (action, args) => { f.calls.push({ action, args }); return { status: "completed", dataPath: args.image.dataPath, steps: [], verification: [], warnings: [] }; };
  const result = await f.service.writeContent("imageApply", params, f.binding, "image");
  assert.equal(result.status, "completed"); assert.equal(result.dataPath, params.image.dataPath);
  assert.equal(f.calls[0].action, "imageApply"); assert.equal(f.calls[0].args.targetUuid, params.targetUuid);
  assert.deepEqual(f.calls[0].args.world, (await f.binding.metadata).world);
  assert.deepEqual(await f.service.writeContent("imageApply", params, f.binding, "image"), result);
  assert.equal(f.calls.length, 1);

  const remote = { image: { dataPath: "https://media.example.com/campaign/church.jpg" }, targetUuid: "Scene.s" };
  const remoteResult = await f.service.writeContent("imageApply", remote, f.binding, "remote-image");
  assert.equal(remoteResult.status, "completed");
  assert.equal(remoteResult.dataPath, remote.image.dataPath);
  assert.equal(f.calls[1].args.image.dataPath, remote.image.dataPath);
});

test("missing admission world and cancellation never dispatch", async t => {
  const f = fixture(t), params = { targets: [{ kind: "actor", actorUuid: "Actor.a" }], conditions: [{ key: "prone", active: true }] };
  assert.equal((await f.service.setConditions(params, { taskId: "t", metadata: Promise.resolve(null) }, "call")).code, "INPUT_WORLD_UNAVAILABLE");
  const controller = new AbortController(); controller.abort();
  assert.equal((await f.service.setConditions(params, f.binding, "call", controller.signal)).code, "ABORTED");
  assert.equal(f.calls.length, 0);
});

test("dynamic reads signal invalidation without returning cached definitions", async t => {
  const f = fixture(t);
  assert.equal((await f.service.readPlay()).staticContextValid, false);
  await f.service.readStatic();
  assert.equal((await f.service.readPlay()).staticContextValid, true);
  f.change();
  assert.equal((await f.service.readPlay()).staticContextValid, false);
  assert.equal((await f.service.readPlay({ view: "operation", operationRef: "other" })).code, "OPERATION_NOT_FOUND");
});

test("execution resolves references from the session snapshot and requires fresh combat turn evidence", async t => {
  const f = fixture(t);
  const params = { actionRef: "ref" };
  assert.equal((await f.service.executeAction(params, f.binding, "one")).code, "STATIC_CONTEXT_REQUIRED");
  f.service.staticSnapshot = { contextRef: "first", scope: { combatId: "combat" }, combatants: [{
    tokenUuid: "Scene.s.Token.t", actorUuid: "Actor.a", actions: [{ actionRef: "ref", id: "action", itemId: "item", activityId: "activity" }] }] };
  assert.equal((await f.service.executeAction({ actionRef: "other" }, f.binding, "one")).code, "ACTION_REFERENCE_UNKNOWN");
  assert.equal((await f.service.executeAction(params, f.binding, "one")).code, "TURN_CONTEXT_REQUIRED");
  f.service.turnSnapshot = { contextRef: "first", turn: { tokenId: "t", round: 1, index: 0 } };
  await f.service.executeAction(params, f.binding, "one");
  const sent = f.calls[0];
  assert.equal(sent.action, "executeAction");
  assert.equal(sent.args.resolvedActions[0].sourceTokenUuid, "Scene.s.Token.t");
  assert.equal(sent.args.resolvedActions[0].actionId, "action");
  assert.equal(f.service.turnSnapshot, null);
});

test("light context maps current IDs to stable references and narrative availability without leaking schemas", async t => {
  const f = fixture(t);
  f.service.staticSnapshot = { contextRef: "first", combatants: [{ tokenUuid: "Token.t", actions: [
    { id: "native", actionRef: "ref-native", resolution: "auto", input: { heavy: "definition" } },
    { id: "spell", actionRef: "ref-spell", resolution: "narrative", resource: { kind: "spellSlot", key: "spell1" } },
  ] }] };
  let slots = 1;
  f.service.call = async () => ({ contextRef: "first", combatants: [{ tokenUuid: "Token.t", availableActionIds: ["native"], resources: { spell1: slots } }] });
  const live = await f.service.readPlay();
  assert.deepEqual(live.combatants[0].availableActionIds, ["ref-native", "ref-spell"]);
  assert.equal(JSON.stringify(live).includes("definition"), false);
  slots = 0;
  assert.deepEqual((await f.service.readPlay()).combatants[0].availableActionIds, ["ref-native"]);
});

test("content search is prep-only and uses one fixed read call", async t => {
  const f = fixture(t), query = { scope: "world", documentType: "Actor", query: "Guard" };
  await assert.rejects(f.service.contentSearch(query), /MODE_FORBIDDEN/);
  assert.equal(f.calls.length, 0);
  f.service.mode = "prep";
  await f.service.contentSearch(query);
  assert.deepEqual(f.calls, [{ action: "contentSearch", args: query }]);
});

test("Actor readRef hides internal state, binds to this session and injects request identity into writes", async t => {
  const f = fixture(t); f.service.mode = "prep";
  const readState = { actorUuid: "Actor.a", world: { origin: "https://f.test", id: "w" }, fields: { name: "Guard" }, include: [] };
  const calls = [];
  f.service.call = async (action, args) => { calls.push({ action, args }); return action === "actorRead"
    ? { actorUuid: "Actor.a", name: "Guard", readState } : { status: "completed", steps: [], verification: [], warnings: [] }; };
  const read = await f.service.actorRead({ actorUuid: "Actor.a" });
  assert.ok(read.readRef); assert.equal("readState" in read, false);
  const input = { actorUuid: "Actor.a", readRef: read.readRef, changes: { name: "New" } };
  assert.equal((await f.service.writeActor("actorEdit", { ...input, actorUuid: "Actor.other" }, f.binding, "bad")).code, "READ_REF_INVALID");
  const result = await f.service.writeActor("actorEdit", input, f.binding, "edit");
  assert.equal(result.status, "completed"); assert.equal(calls[1].args.requestId, result.operationRef);
  assert.deepEqual(calls[1].args.readState, readState); assert.equal("readRef" in calls[1].args, false);
  const other = fixture(t); other.service.mode = "prep";
  assert.equal((await other.service.writeActor("actorEdit", input, f.binding, "edit")).code, "READ_REF_INVALID");
});

test("local Actor images use one combined lease, internal bytes, and a replay-safe operation", async t => {
  const { writeFileSync, readFileSync } = await import("node:fs");
  const directory = mkdtempSync(path.join(os.tmpdir(), "arcane-image-service-"));
  t.after(() => rmSync(directory, { recursive: true, force: true }));
  const png = Buffer.from("iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAQAAAC1HAwCAAAAC0lEQVR42mP8/x8AAwMCAO+aO1cAAAAASUVORK5CYII=", "base64");
  writeFileSync(path.join(directory, "actor.png"), png);
  let locked = false, calls = 0;
  const service = new FoundryServices({ sessionId: "images", directory, mode: "prep", getCwd: () => directory,
    withPage: () => { throw Error("must acquire page and cwd together"); },
    withAssets: async (cwd, _signal, callback) => {
      assert.equal(cwd, directory); assert.equal(locked, false); locked = true;
      try { return await callback(); } finally { locked = false; }
    },
    decodeImage: bytes => { assert.equal(locked, true); assert.deepEqual(bytes, png); return { width: 1, height: 1 }; },
    call: async (action, args) => {
      assert.equal(locked, true); assert.equal(action, "actorCreate"); calls++;
      assert.equal(args.image.upload.base64, png.toString("base64"));
      assert.equal("sourcePath" in args.image, false); assert.ok(args.requestId);
      return { status: "completed", steps: [{ step: "upload-image", state: "completed", targets: [args.image.dataPath] }], verification: [], warnings: [] };
    },
  });
  const binding = { taskId: "task", metadata: Promise.resolve({ world: { origin: "https://f.test", id: "w" } }) };
  const params = { source: { kind: "blank", actorType: "npc" }, name: "Image Actor", image: { sourcePath: "actor.png" } };
  const first = await service.writeActor("actorCreate", params, binding, "image-call");
  assert.equal(first.status, "completed");
  assert.deepEqual(await service.writeActor("actorCreate", params, binding, "image-call"), first);
  assert.equal(calls, 1);
  const journal = readFileSync(path.join(directory, "images.jsonl"), "utf8");
  assert.equal(journal.includes(png.toString("base64")), false);
  assert.equal(JSON.stringify(first).includes("base64"), false);
  const invalid = await service.writeActor("actorCreate", { ...params, image: { ...params.image, dataPath: "also.png" } }, binding, "invalid");
  assert.equal(invalid.code, "INPUT_INVALID"); assert.equal(calls, 1);
});

test("Scene reads and writes share document services but cannot reuse Actor handles", async t => {
  const f = fixture(t); f.service.mode = "prep";
  const readState = { sceneUuid: "Scene.other", world: { origin: "https://f.test", id: "w" }, fields: { name: "Other" }, include: [] };
  const calls = [];
  f.service.call = async (action,args) => { calls.push({action,args}); return action === "sceneRead" ? { sceneUuid: "Scene.other", readState }
    : { status: "completed", steps: [], verification: [], warnings: [] }; };
  const read = await f.service.sceneRead({ sceneUuid: "Scene.other" });
  assert.equal("readState" in read,false);
  const params = { operation: "update", sceneUuid: "Scene.other", readRef: read.readRef, scene: { name: "Edited" } };
  const result = await f.service.writeScene(params,f.binding,"scene-call");
  assert.equal(result.status,"completed"); assert.equal(calls[1].action,"sceneApply");
  assert.equal(calls[1].args.requestId,result.operationRef); assert.equal(calls[1].args.readState.sceneUuid,"Scene.other");
  assert.equal((await f.service.writeActor("actorEdit",{ actorUuid: "Actor.a", readRef: read.readRef, changes: { name: "Wrong" } },f.binding,"bad")).code,"READ_REF_INVALID");
  assert.equal(calls.length,2);
});

test("restarted content service returns the original result before resolving expired readRef or world", async t => {
  const directory = mkdtempSync(path.join(os.tmpdir(), "arcane-replay-service-"));
  t.after(() => rmSync(directory,{ recursive: true, force: true }));
  let writes = 0;
  const options = { sessionId: "replay", directory, mode: "prep", withPage: async (_signal,fn) => fn(),
    call: async () => { writes++; return { status: "completed", steps: [], verification: [], warnings: [] }; } };
  const first = new FoundryServices(options);
  first.readRefs.set("read",{ actorUuid: "Actor.a", fields: { name: "Old" } });
  const params = { actorUuid: "Actor.a", readRef: "read", changes: { name: "New" } };
  const binding = { taskId: "task", metadata: Promise.resolve({ world: { origin: "https://f.test", id: "world" } }) };
  const result = await first.writeActor("actorEdit",params,binding,"call");
  const restarted = new FoundryServices({ ...options, withPage: () => { throw Error("replay must not acquire page"); } });
  const noWorld = { taskId: "task", metadata: Promise.resolve(null) };
  assert.deepEqual(await restarted.writeActor("actorEdit",params,noWorld,"call"),result);
  assert.equal(writes,1);
  assert.equal((await restarted.writeActor("actorEdit",{ ...params, changes: { name: "Other" } },noWorld,"call")).code,"TOOL_CALL_CONFLICT");
  assert.equal((await restarted.writeActor("actorEdit",params,noWorld,"different-call")).code,"READ_REF_INVALID");
});

test("scene import dispatches page-native JSON once, binds update readRef and replays identical calls", async t => {
  const { writeFileSync } = await import("node:fs");
  const directory = mkdtempSync(path.join(os.tmpdir(), "arcane-import-service-"));
  t.after(() => rmSync(directory, { recursive: true, force: true }));
  const sceneJson = { name: "教堂", walls: [{ c: [0, 0, 100, 0] }],
    background: { src: "https://arcanedesk-media.oss-cn-beijing.aliyuncs.com/campaign/church.jpg" } };
  writeFileSync(path.join(directory, "church.json"), JSON.stringify(sceneJson));
  const calls = [];
  const service = new FoundryServices({ sessionId: "import", directory, mode: "combat", getCwd: () => directory,
    withPage: async (_signal, fn) => fn(),
    decodeImage: () => { throw new Error("decode must not run without a local background"); },
    call: async (action, args) => {
      assert.equal(action, "sceneImport"); calls.push(args);
      return { status: "completed", sceneUuid: "Scene.new", steps: [], verification: [], warnings: [] };
    } });
  const binding = { taskId: "task", metadata: Promise.resolve({ world: { origin: "https://f.test", id: "w" } }) };
  assert.equal((await service.importScene({ operation: "create", sourcePath: "church.json" }, binding, "create")).code, "MODE_FORBIDDEN");
  assert.equal(calls.length, 0);
  service.mode = "prep";

  const create = { operation: "create", sourcePath: "church.json" };
  const created = await service.importScene(create, binding, "create");
  assert.equal(created.status, "completed"); assert.equal(created.sceneUuid, "Scene.new");
  assert.equal(calls.length, 1);
  assert.equal(calls[0].operation, "create");
  assert.equal(calls[0].sourceFormat, "foundry-json");
  assert.equal(calls[0].sourceName, "church.json");
  assert.deepEqual(calls[0].sceneJson, sceneJson);
  assert.deepEqual(calls[0].world, { origin: "https://f.test", id: "w" });
  assert.equal(calls[0].requestId, created.operationRef);
  assert.equal("sceneUuid" in calls[0], false); assert.equal("readState" in calls[0], false);
  assert.equal("background" in calls[0], false, "no local background file means no upload object");
  assert.deepEqual(await service.importScene(create, binding, "create"), created);
  assert.equal(calls.length, 1, "identical model input replays the stored receipt");

  assert.equal((await service.importScene({ operation: "update", sceneUuid: "Scene.new", sourcePath: "church.json" }, binding, "update")).code, "INPUT_INVALID");
  assert.equal((await service.importScene({ operation: "update", sceneUuid: "Scene.new", readRef: "missing", sourcePath: "church.json" }, binding, "update")).code, "READ_REF_INVALID");
  assert.equal((await service.importScene({ operation: "update", sceneUuid: "Scene.other", readRef: "read", sourcePath: "church.json" }, binding, "update")).code, "READ_REF_INVALID");
  const noWorld = { taskId: "task", metadata: Promise.resolve(null) };
  service.readRefs.set("read", { sceneUuid: "Scene.new", fields: { name: "Old" } });
  assert.equal((await service.importScene({ operation: "update", sceneUuid: "Scene.new", readRef: "read", sourcePath: "church.json" }, noWorld, "update")).code, "INPUT_WORLD_UNAVAILABLE");
  assert.equal(calls.length, 1);

  const update = { operation: "update", sceneUuid: "Scene.new", readRef: "read", sourcePath: "church.json" };
  const updated = await service.importScene(update, binding, "update");
  assert.equal(updated.status, "completed");
  assert.equal(calls[1].operation, "update");
  assert.equal(calls[1].sceneUuid, "Scene.new");
  assert.deepEqual(calls[1].readState, { sceneUuid: "Scene.new", fields: { name: "Old" } });
  assert.equal("readRef" in calls[1], false);
  assert.equal(calls[1].requestId, updated.operationRef);
  assert.deepEqual(await service.importScene(update, binding, "update"), updated);
  assert.equal(calls.length, 2);
});

test("scene import reads scene and background bytes under one combined lease and journals only digests", async t => {
  const { writeFileSync, readFileSync } = await import("node:fs");
  const directory = mkdtempSync(path.join(os.tmpdir(), "arcane-import-image-"));
  t.after(() => rmSync(directory, { recursive: true, force: true }));
  const cwd = path.join(directory, "prep");
  const outside = path.join(directory, "outside");
  await (await import("node:fs/promises")).mkdir(cwd);
  await (await import("node:fs/promises")).mkdir(outside);
  const png = Buffer.from("iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAQAAAC1HAwCAAAAC0lEQVR42mP8/x8AAwMCAO+aO1cAAAAASUVORK5CYII=", "base64");
  writeFileSync(path.join(cwd, "scene.json"), JSON.stringify({ name: "Map" }));
  writeFileSync(path.join(cwd, "map.png"), png);
  writeFileSync(path.join(outside, "map.png"), png);
  let locked = false, pageLeased = 0, calls = 0;
  const service = new FoundryServices({ sessionId: "importbg", directory, mode: "prep", getCwd: () => cwd,
    withPage: async (_signal, fn) => { pageLeased++; assert.equal(locked, false); return fn(); },
    withAssets: async (assetsCwd, _signal, callback) => {
      assert.equal(assetsCwd, cwd); assert.equal(locked, false); locked = true;
      try { return await callback(); } finally { locked = false; }
    },
    decodeImage: bytes => { assert.equal(locked, true); assert.deepEqual(bytes, png); return { width: 1, height: 1 }; },
    call: async (action, args) => {
      assert.equal(locked, true); assert.equal(action, "sceneImport"); calls++;
      assert.deepEqual(args.sceneJson, { name: "Map" });
      assert.match(args.background.dataPath, /^arcanedesk\/assets\/[a-f0-9]{64}\.png$/);
      assert.equal(args.background.syncPlacedTokens, false);
      assert.equal(args.background.upload.base64, png.toString("base64"));
      assert.equal(args.background.upload.extension, "png");
      assert.equal(args.background.upload.mimeType, "image/png");
      assert.equal("sourcePath" in args.background, false); assert.ok(args.requestId);
      return { status: "completed", sceneUuid: "Scene.bg", steps: [{ step: "upload-image", state: "completed", targets: [args.background.dataPath] }], verification: [], warnings: [] };
    } });
  const binding = { taskId: "task", metadata: Promise.resolve({ world: { origin: "https://f.test", id: "w" } }) };
  const params = { operation: "create", sourcePath: "scene.json", backgroundSourcePath: "map.png" };
  const result = await service.importScene(params, binding, "bg-call");
  assert.equal(result.status, "completed");
  assert.deepEqual(await service.importScene(params, binding, "bg-call"), result);
  assert.equal(calls, 1); assert.equal(pageLeased, 0, "local background uses the combined lease, never the bare page lease");
  const journal = readFileSync(path.join(directory, "importbg.jsonl"), "utf8");
  assert.equal(journal.includes(png.toString("base64")), false);
  assert.equal(journal.includes("sceneJson"), false);
  assert.equal(JSON.stringify(result).includes("base64"), false);

  const escape = await service.importScene({ ...params, backgroundSourcePath: path.join(outside, "map.png") }, binding, "escape");
  assert.equal(escape.code, "IMAGE_PATH_OUTSIDE_CWD"); assert.equal(calls, 1);
  writeFileSync(path.join(cwd, "broken.json"), "{");
  assert.equal((await service.importScene({ operation: "create", sourcePath: "broken.json" }, binding, "broken")).code, "SCENE_JSON_INVALID");
  assert.equal(calls, 1);
  const controller = new AbortController(); controller.abort();
  assert.equal((await service.importScene(params, binding, "aborted", controller.signal)).code, "ABORTED");
  assert.equal(calls, 1);
});


test("scene import forwards UVTT and pure image sources with bounded internal payloads", async t => {
  const { writeFileSync, readFileSync } = await import("node:fs");
  const { mkdir } = await import("node:fs/promises");
  const directory = mkdtempSync(path.join(os.tmpdir(), "arcane-import-formats-"));
  t.after(() => rmSync(directory, { recursive: true, force: true }));
  const cwd = path.join(directory, "prep");
  await mkdir(cwd);
  const uvtt = { resolution: { map_origin: { x: 0, y: 0 }, map_size: { x: 2, y: 3 }, pixels_per_grid: 50 },
    line_of_sight: [[{ x: 0, y: 0 }, { x: 1, y: 1 }]], portals: [], image: "aW1hZ2U=" };
  writeFileSync(path.join(cwd, "church.dd2vtt"), JSON.stringify(uvtt));
  const png = Buffer.from("iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAQAAAC1HAwCAAAAC0lEQVR42mP8/x8AAwMCAO+aO1cAAAAASUVORK5CYII=", "base64");
  writeFileSync(path.join(cwd, "church.png"), png);
  const calls = [];
  const service = new FoundryServices({ sessionId: "formats", directory, mode: "prep", getCwd: () => cwd,
    withPage: async (_signal, fn) => fn(),
    withAssets: async (_cwd, _signal, fn) => fn(),
    decodeImage: () => ({ width: 320, height: 200 }),
    call: async (action, args) => {
      assert.equal(action, "sceneImport");
      calls.push(args);
      return { status: "completed", sceneUuid: `Scene.${args.sourceFormat}`, steps: [], verification: [], warnings: [] };
    } });
  const binding = { taskId: "task", metadata: Promise.resolve({ world: { origin: "https://f.test", id: "w" } }) };

  const uvttResult = await service.importScene({ operation: "create", sourcePath: "church.dd2vtt" }, binding, "uvtt");
  assert.equal(uvttResult.status, "completed");
  assert.equal(calls[0].sourceFormat, "uvtt");
  assert.equal(calls[0].sourceName, "church.dd2vtt");
  assert.deepEqual(calls[0].sceneJson, uvtt);
  assert.equal("background" in calls[0], false);

  const imageResult = await service.importScene({ operation: "create", sourcePath: "church.png", name: "教堂",
    grid: { type: 1, size: 150, distance: 5, units: "ft" } }, binding, "image");
  assert.equal(imageResult.status, "completed");
  assert.equal(calls[1].sourceFormat, "image");
  assert.equal(calls[1].sourceName, "church.png");
  assert.equal(calls[1].name, "教堂");
  assert.deepEqual(calls[1].dimensions, { width: 320, height: 200 });
  assert.deepEqual(calls[1].grid, { type: 1, size: 150, distance: 5, units: "ft" });
  assert.equal("sceneJson" in calls[1], false);
  assert.equal(calls[1].background.upload.base64, png.toString("base64"));

  for (const [id, params, code] of [
    ["uvtt-background", { operation: "create", sourcePath: "church.dd2vtt", backgroundSourcePath: "church.png" }, "INPUT_INVALID"],
    ["json-name", { operation: "create", sourcePath: "church.json", name: "wrong" }, "INPUT_INVALID"],
    ["uvtt-grid", { operation: "create", sourcePath: "church.dd2vtt", grid: { size: 100 } }, "INPUT_INVALID"],
    ["image-update-name", { operation: "update", sceneUuid: "Scene.image", readRef: "read", sourcePath: "church.png", name: "wrong" }, "INPUT_INVALID"],
    ["unknown-extension", { operation: "create", sourcePath: "church.txt" }, "SCENE_FORMAT_UNSUPPORTED"],
  ]) {
    assert.equal((await service.importScene(params, binding, id)).code, code, id);
  }
  assert.equal(calls.length, 2, "invalid format combinations never dispatch");
  const journal = readFileSync(path.join(directory, "formats.jsonl"), "utf8");
  assert.equal(journal.includes(png.toString("base64")), false);
  assert.equal(journal.includes("sceneJson"), false);
  assert.equal(journal.includes("resolution"), false);
});

test("conditionsSet derives prep/combat from target class, ignoring service mode, and rejects mixed/unknown/empty before dispatch", async t => {
  const f = fixture(t); f.service.mode = "prep"; // 旧 prep 值不能绕过现场保护，也不能决定派生 mode
  const conditions = [{ key: "prone", active: true }];
  const actor = await f.service.setConditions({ targets: [{ kind: "actor", actorUuid: "Actor.a" }, { kind: "name", name: "Guard", scope: "actors" }], conditions }, f.binding, "world");
  assert.equal(actor.status, "completed");
  assert.equal(f.calls.at(-1).args.mode, "prep");
  const live = await f.service.setConditions({ targets: [{ kind: "token", tokenUuid: "Scene.s.Token.t" }, { kind: "selected" }, { kind: "name", name: "Guard", scope: "focus" }], conditions }, f.binding, "live");
  assert.equal(live.status, "completed");
  assert.equal(f.calls.at(-1).args.mode, "combat");
  assert.deepEqual(f.calls.at(-1).args.selectedTokenUuids, ["Scene.s.Token.original"]);
  const before = f.calls.length;
  for (const [id, targets] of [
    ["empty", []],
    ["mixed", [{ kind: "actor", actorUuid: "Actor.a" }, { kind: "selected" }]],
    ["unknown", [{ kind: "mystery" }]],
    ["missing-scope", [{ kind: "name", name: "Guard" }]],
    ["bad-scope", [{ kind: "name", name: "Guard", scope: "other" }]],
    ["missing-id", [{ kind: "actor" }]],
    ["not-object", [null]],
  ]) {
    const result = await f.service.setConditions({ targets, conditions }, f.binding, id);
    assert.equal(result.status, "rejected", id);
    assert.equal(result.code, "INPUT_INVALID", id);
  }
  assert.equal(f.calls.length, before, "invalid targets never dispatch");
  // Replaying the same invalid model input still yields INPUT_INVALID before any stored receipt.
  assert.equal((await f.service.setConditions({ targets: [], conditions }, f.binding, "empty")).code, "INPUT_INVALID");
});

test("late world binding: empty submit selection stays frozen, ready page binds world once, cross-world is refused", async t => {
  const directory = mkdtempSync(path.join(os.tmpdir(), "arcane-late-world-"));
  t.after(() => rmSync(directory, { recursive: true, force: true }));
  let liveWorld = null, binds = 0;
  const boundByInput = new Map();
  const calls = [];
  const service = new FoundryServices({ sessionId: "late", directory, mode: "prep",
    captureWorld: async () => liveWorld,
    bindInputWorld: async (inputId, world) => {
      binds++;
      const existing = boundByInput.get(inputId);
      if (existing && (existing.origin !== world.origin || existing.id !== world.id)) return { ok: false, code: "WORLD_CONFLICT" };
      if (existing) return { ok: true, already: true, world: existing };
      boundByInput.set(inputId, world);
      return { ok: true, world };
    },
    withPage: async (_signal, fn) => fn(),
    call: async (action, args) => {
      calls.push({ action, args });
      return { status: "completed", steps: [], verification: [], warnings: [] };
    } });
  const binding = { taskId: "task", inputId: "input-1", metadata: Promise.resolve({ world: null, selectedTokenUuids: [], sceneUuid: null }) };
  const params = { targets: [{ kind: "selected" }], conditions: [{ key: "prone", active: true }] };
  const waiting = await service.setConditions(params, binding, "call-1");
  assert.equal(waiting.code, "INPUT_WORLD_UNAVAILABLE");
  assert.equal(calls.length, 0);
  liveWorld = { origin: "https://f.test", id: "w1" };
  const bound = await service.setConditions(params, binding, "call-2");
  assert.equal(bound.status, "completed");
  assert.equal(binds, 1);
  assert.deepEqual(calls[0].args.world, { origin: "https://f.test", id: "w1" });
  assert.deepEqual(calls[0].args.selectedTokenUuids, [], "selection is never re-captured after submit");
  assert.equal(calls[0].args.mode, "combat");
  // Same input, same world: reuses the one-time binding without asking the coordinator again.
  const again = await service.setConditions({ targets: [{ kind: "selected" }], conditions: [{ key: "prone", active: false }] }, binding, "call-3");
  assert.equal(again.status, "completed");
  assert.equal(binds, 1);
  // Same input, different world: refused before dispatch.
  liveWorld = { origin: "https://f.test", id: "w2" };
  const conflictBinding = { taskId: "task", inputId: "input-1", metadata: Promise.resolve({ world: null, selectedTokenUuids: [] }) };
  const conflict = await service.setConditions({ targets: [{ kind: "selected" }], conditions: [{ key: "poisoned", active: true }] }, conflictBinding, "call-4");
  assert.equal(conflict.code, "WORLD_CONFLICT");
  assert.equal(calls.length, 2);
});

test("injected credential store survives host rebuild for the same browser generation and clears on navigation", async t => {
  const directory = mkdtempSync(path.join(os.tmpdir(), "arcane-credential-store-"));
  t.after(() => rmSync(directory, { recursive: true, force: true }));
  const { FoundryCredentialStore } = await import("../src/main/foundry-services.js");
  const store = new FoundryCredentialStore({ sessionId: "S", browserGeneration: 1 });
  let generation = 1;
  const readState = { actorUuid: "Actor.a", fields: { name: "Guard" } };
  const make = () => new FoundryServices({ sessionId: "S", directory, mode: "prep", credentialStore: store,
    getBrowserGeneration: () => generation, withPage: async (_signal, fn) => fn(),
    call: async (action) => action === "actorRead" ? { actorUuid: "Actor.a", readState }
      : action === "playContext" ? { contextRef: "c", combatants: [] }
      : { status: "completed", steps: [], verification: [], warnings: [] } });
  const first = make();
  const read = await first.actorRead({ actorUuid: "Actor.a" });
  await first.readStatic();
  await first.readPlay({ view: "turn" });
  assert.ok(store.readRefs.has(read.readRef));
  assert.ok(store.staticSnapshot);
  assert.ok(store.turnSnapshot);
  // Host evicted and rebuilt: same generation reuses readRef and static/turn snapshots.
  const second = make();
  const binding = { taskId: "task", metadata: Promise.resolve({ world: { origin: "https://f.test", id: "w" } }) };
  const written = await second.writeActor("actorEdit", { actorUuid: "Actor.a", readRef: read.readRef, changes: { name: "New" } }, binding, "edit");
  assert.equal(written.status, "completed");
  assert.equal((await second.readPlay({ view: "operation", operationRef: "missing" })).code, "OPERATION_NOT_FOUND");
  assert.ok(store.staticSnapshot);
  // Navigation/reload/crash/reclaim bumps the generation and invalidates every credential.
  generation = 2;
  const third = make();
  assert.equal(store.staticSnapshot, null);
  assert.equal(store.turnSnapshot, null);
  assert.equal(store.readRefs.size, 0);
  assert.equal((await third.writeActor("actorEdit", { actorUuid: "Actor.a", readRef: read.readRef, changes: { name: "Old" } }, binding, "edit-2")).code, "READ_REF_INVALID");
  // A store injected for another session is rejected instead of leaking handles.
  assert.throws(() => new FoundryServices({ sessionId: "other", directory, mode: "prep", credentialStore: store,
    withPage: async (_s, fn) => fn(), call: async () => ({}) }), /FOUNDRY_CREDENTIAL_STORE_MISMATCH/);
});
