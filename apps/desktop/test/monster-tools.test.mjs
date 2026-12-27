import assert from "node:assert/strict";
import test from "node:test";
import { Value } from "typebox/value";
import { createMonsterTools } from "../src/main/monster-tools.js";
import { createFoundryTools } from "../src/main/foundry-tools.js";
import { AgentHost } from "../src/main/agent-host.js";
import { activeToolNames, activeToolNamesForProfile } from "../src/main/foundry-tool-policy.js";
import { sideEffectClass } from "../src/main/telemetry/task-taxonomy.js";

test("monster tools schemas enforce strict object roots and parameter bounds", () => {
  const tools = new Map(createMonsterTools({}).map((tool) => [tool.name, tool]));
  assert.equal(tools.has("foundry_monster_search"), true);
  assert.equal(tools.has("foundry_monster_import"), true);

  const searchSchema = tools.get("foundry_monster_search").parameters;
  const importSchema = tools.get("foundry_monster_import").parameters;
  assert.equal(searchSchema.type, "object");
  assert.equal(searchSchema.anyOf, undefined);
  assert.equal(importSchema.type, "object");
  assert.equal(importSchema.anyOf, undefined);
  assert.equal(tools.get("foundry_monster_import").executionMode, "sequential");

  // Search schema checks
  assert.equal(Value.Check(searchSchema, { query: "成年红龙" }), true);
  assert.equal(Value.Check(searchSchema, { query: "Adult Red Dragon", source: "MM", limit: 10 }), true);
  assert.equal(Value.Check(searchSchema, { query: "" }), false);
  assert.equal(Value.Check(searchSchema, { query: "dragon", limit: 0 }), false);
  assert.equal(Value.Check(searchSchema, { query: "dragon", limit: 31 }), false);
  assert.equal(Value.Check(searchSchema, { query: "dragon", extra: true }), false);

  // Import schema checks
  assert.equal(Value.Check(importSchema, { id: "adult-red-dragon|mm" }), true);
  assert.equal(Value.Check(importSchema, { name: "成年红龙", source: "MM", targetFolder: "Bosses", overrides: { name: "红龙王", hp: 300, ac: 20, cr: 18 } }), true);
  assert.equal(Value.Check(importSchema, { id: "goblin|mm", overrides: { hp: 0 } }), false);
  assert.equal(Value.Check(importSchema, { id: "goblin|mm", overrides: { ac: -1 } }), false);
  assert.equal(Value.Check(importSchema, { id: "goblin|mm", overrides: { cr: -0.5 } }), false);
  assert.equal(Value.Check(importSchema, { id: "goblin|mm", unknown: 1 }), false);
});

test("monster tools are wired into foundry-tools, AgentHost, telemetry, and both foundry/mtcompat prep allowlists", () => {
  const foundryToolNames = new Set(createFoundryTools({}).map((tool) => tool.name));
  assert.equal(foundryToolNames.has("foundry_monster_search"), true);
  assert.equal(foundryToolNames.has("foundry_monster_import"), true);

  const host = new AgentHost({ log() {} });
  const hostToolNames = new Set(host.buildTools().map((tool) => tool.name));
  assert.equal(hostToolNames.has("foundry_monster_search"), true);
  assert.equal(hostToolNames.has("foundry_monster_import"), true);

  // Allowlisted in prep for BOTH foundry and mtcompat, and excluded from combat.
  const prepFoundry = activeToolNamesForProfile("prep", "foundry");
  const prepMtcompat = activeToolNamesForProfile("prep", "mtcompat");
  const combatFoundry = activeToolNames("combat");
  const combatMtcompat = activeToolNamesForProfile("combat", "mtcompat");
  for (const name of ["foundry_monster_search", "foundry_monster_import"]) {
    assert.equal(prepFoundry.includes(name), true, `foundry prep includes ${name}`);
    assert.equal(prepMtcompat.includes(name), true, `mtcompat prep includes ${name}`);
    assert.equal(combatFoundry.includes(name), false, `foundry combat excludes ${name}`);
    assert.equal(combatMtcompat.includes(name), false, `mtcompat combat excludes ${name}`);
  }

  assert.equal(sideEffectClass("foundry_monster_search"), "read");
  assert.equal(sideEffectClass("foundry_monster_import"), "world_write");
});

test("foundry_monster_search executes without approval or open Foundry page and validates blank query", async () => {
  let approvalCalls = 0;
  const searchCalls = [];
  const host = {
    maybeRequestApproval: async () => { approvalCalls += 1; return true; },
    getFoundryView: () => null,
  };
  const [searchTool] = createMonsterTools(host, {
    searchMonsters: (params) => {
      searchCalls.push(params);
      return {
        query: params.query,
        total: 1,
        results: [{ id: "adult-red-dragon|mm", en: "Adult Red Dragon", zh: "成年红龙", source: "MM", cr: "17", type: "dragon", size: "H" }],
      };
    },
  });

  const blank = await searchTool.execute("s0", { query: "   " });
  assert.equal(blank.details.status, "rejected");
  assert.equal(blank.details.code, "INPUT_INVALID");
  assert.equal(searchCalls.length, 0);

  const result = await searchTool.execute("s1", { query: "  成年红龙 ", source: " MM ", limit: 5 });
  assert.equal(approvalCalls, 0);
  assert.deepEqual(searchCalls, [{ query: "成年红龙", source: "MM", limit: 5 }]);
  assert.equal(result.details.total, 1);
  assert.equal(result.details.results[0].id, "adult-red-dragon|mm");
  assert.equal(JSON.parse(result.content[0].text).results[0].zh, "成年红龙");
});

test("foundry_monster_import validates id/name before approval and respects DM denial", async () => {
  const approvals = [];
  let payloadCalls = 0;
  const host = {
    maybeRequestApproval: async (payload) => { approvals.push(payload); return false; },
    getFoundryView: () => ({ webContents: { isDestroyed: () => false } }),
  };
  const [, importTool] = createMonsterTools(host, {
    importMonsterPayload: async () => { payloadCalls += 1; return {}; },
    buildFoundryImportScript: () => "async function (payloadJson) { return {}; }",
  });

  const missingTarget = await importTool.execute("i0", { source: "MM" });
  assert.equal(missingTarget.details.status, "rejected");
  assert.equal(missingTarget.details.code, "INPUT_INVALID");
  assert.equal(approvals.length, 0);

  const blankTarget = await importTool.execute("i1", { id: "   ", name: "   " });
  assert.equal(blankTarget.details.code, "INPUT_INVALID");
  assert.equal(approvals.length, 0);

  const declined = await importTool.execute("i2", { name: "成年红龙", source: "MM", targetFolder: "Bosses" });
  assert.equal(approvals.length, 1);
  assert.equal(approvals[0].tool, "foundry_monster_import");
  assert.match(approvals[0].summary, /成年红龙/);
  assert.match(approvals[0].summary, /Bosses/);
  assert.equal(declined.details.status, "rejected");
  assert.equal(declined.details.code, "DECLINED");
  assert.equal(payloadCalls, 0);
});

test("foundry_monster_import rejects mtcompat lobby/auth pages before approval", async () => {
  for (const kind of ["lobby", "auth"]) {
    let approvals = 0;
    const host = {
      lobbyClient: () => ({ classifyPanelUrl: () => ({ kind }) }),
      maybeRequestApproval: async () => { approvals += 1; return true; },
    };
    const [, importTool] = createMonsterTools(host, {
      importMonsterPayload: async () => { throw new Error("should not run"); },
      buildFoundryImportScript: () => "async function () {}",
    });
    const result = await importTool.execute(`i-${kind}`, { id: "goblin|mm" });
    assert.equal(result.details.status, "rejected", kind);
    assert.equal(result.details.code, "PROFILE_MISMATCH", kind);
    assert.equal(approvals, 0, kind);
  }
});

test("foundry_monster_import executes payload conversion + page script on Foundry /game and mtcompat play.html", async () => {
  for (const profileId of ["foundry", "mtcompat"]) {
    const inspectedCalls = [];
    const evaluatedExpressions = [];
    const payloadCalls = [];
    let leaseCount = 0;
    const fakeWebContents = { isDestroyed: () => false };
    const host = {
      panelProfileId: () => profileId,
      lobbyClient: () => ({ classifyPanelUrl: () => ({ kind: profileId === "mtcompat" ? "play" : "other" }) }),
      maybeRequestApproval: async () => true,
      currentBrowserBinding: () => ({ getMyView: () => ({ webContents: fakeWebContents }) }),
      withBrowserLease: async (_kind, _signal, fn) => { leaseCount += 1; return fn(); },
    };
    const [, importTool] = createMonsterTools(host, {
      importMonsterPayload: async (params) => {
        payloadCalls.push(params);
        return {
          actorData: { name: "成年红龙", type: "npc" },
          itemsData: [{ name: "啃咬", type: "weapon" }, { name: "火焰吐息", type: "feat" }],
          spellNames: [],
          meta: {
            enName: "Adult Red Dragon",
            zhName: "成年红龙",
            source: "MM",
            origin: "cn-mirror",
            fellBackToEnglish: false,
            targetFolder: "Bosses",
          },
        };
      },
      buildFoundryImportScript: () => "async function (payloadJson) { const p = JSON.parse(payloadJson); return { status: 'completed', actorUuid: 'Actor.red1', actorId: 'red1', name: p.actorData.name, itemCount: p.itemsData.length, activitiesCount: 3, source: p.meta.source, origin: p.meta.origin, fellBackToEnglish: p.meta.fellBackToEnglish }; }",
      inspectPage: async (_wc, opts) => {
        inspectedCalls.push(opts);
        return { ok: true, state: { profile: profileId, ready: true, gm: true, detected: true } };
      },
      evaluate: async (_wc, expression) => {
        evaluatedExpressions.push(expression);
        // Actually run the generated expression in JS to verify valid syntax & JSON round-trip!
        const value = await eval(expression);
        return { status: "completed", value };
      },
    });

    const result = await importTool.execute("imp-1", {
      id: "adult-red-dragon|mm",
      targetFolder: "Bosses",
      overrides: { hp: 300 },
    });

    assert.equal(leaseCount, 1, profileId);
    assert.equal(inspectedCalls[0].profileId, profileId);
    assert.deepEqual(payloadCalls, [{ id: "adult-red-dragon|mm", targetFolder: "Bosses", overrides: { hp: 300 } }]);
    assert.equal(evaluatedExpressions.length, 1);
    assert.equal(result.details.status, "completed");
    assert.equal(result.details.actorUuid, "Actor.red1");
    assert.equal(result.details.actorId, "red1");
    assert.equal(result.details.name, "成年红龙");
    assert.equal(result.details.source, "MM");
    assert.equal(result.details.origin, "cn-mirror");
    assert.equal(result.details.itemCount, 2);
    assert.equal(result.details.activitiesCount, 3);
    assert.equal(result.details.fellBackToEnglish, false);
    assert.equal(result.details.targetFolder, "Bosses");
  }
});

test("foundry_monster_import reports indeterminate on timeout/navigation and rejects when page not ready", async () => {
  const baseDeps = {
    importMonsterPayload: async () => ({
      actorData: { name: "Goblin", type: "npc" },
      itemsData: [],
      spellNames: [],
      meta: { enName: "Goblin", source: "MM", origin: "en-5etools", fellBackToEnglish: true },
    }),
    buildFoundryImportScript: () => "async function (payloadJson) { return {}; }",
  };
  const baseHost = {
    maybeRequestApproval: async () => true,
    getFoundryView: () => ({ webContents: { isDestroyed: () => false } }),
  };

  // Not ready / non-GM
  const [, notReadyTool] = createMonsterTools(baseHost, {
    ...baseDeps,
    inspectPage: async () => ({ ok: true, state: { ready: true, gm: false } }),
  });
  const notReady = await notReadyTool.execute("nr", { name: "Goblin" });
  assert.equal(notReady.details.status, "rejected");
  assert.equal(notReady.details.code, "PAGE_NOT_READY");

  // Timeout -> indeterminate
  const [, timeoutTool] = createMonsterTools(baseHost, {
    ...baseDeps,
    inspectPage: async () => ({ ok: true, state: { ready: true, gm: true } }),
    evaluate: async () => ({ status: "timeout", timeoutMs: 60_000 }),
  });
  const timedOut = await timeoutTool.execute("to", { name: "Goblin" });
  assert.equal(timedOut.details.status, "indeterminate");
  assert.equal(timedOut.details.code, "TIMEOUT");

  // Navigated -> indeterminate
  const [, navTool] = createMonsterTools(baseHost, {
    ...baseDeps,
    inspectPage: async () => ({ ok: true, state: { ready: true, gm: true } }),
    evaluate: async () => ({ status: "navigated", url: "http://localhost:30000/join" }),
  });
  const navigated = await navTool.execute("nav", { name: "Goblin" });
  assert.equal(navigated.details.status, "indeterminate");
  assert.equal(navigated.details.code, "NAVIGATED");
});
