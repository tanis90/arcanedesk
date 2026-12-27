import assert from "node:assert/strict";
import test from "node:test";
import { Value } from "typebox/value";
import { createMonsterTools } from "../src/main/monster-tools.js";
import { createFoundryTools } from "../src/main/foundry-tools.js";
import { AgentHost } from "../src/main/agent-host.js";
import { activeToolNames, activeToolNamesForProfile } from "../src/main/foundry-tool-policy.js";
import { sideEffectClass, toolFamily } from "../src/main/telemetry/task-taxonomy.js";

test("monster_import schema enforces strict object root and parameter bounds (foundry_monster_search removed)", () => {
  const tools = new Map(createMonsterTools({}).map((tool) => [tool.name, tool]));
  assert.equal(tools.size, 1);
  assert.equal(tools.has("monster_import"), true);
  assert.equal(tools.has("foundry_monster_search"), false);
  assert.equal(tools.has("foundry_monster_import"), false);

  const importTool = tools.get("monster_import");
  const importSchema = importTool.parameters;
  assert.equal(importSchema.type, "object");
  assert.equal(importSchema.anyOf, undefined);
  assert.equal(importTool.executionMode, "sequential");
  assert.match(importTool.description, /content_5e_fetch/);
  assert.doesNotMatch(importTool.description, /foundry_monster_search/);

  // Import schema checks
  assert.equal(Value.Check(importSchema, { id: "adult-red-dragon|mm" }), true);
  assert.equal(Value.Check(importSchema, { name: "成年红龙", source: "MM", targetFolder: "Bosses", overrides: { name: "红龙王", hp: 300, ac: 20, cr: 18 } }), true);
  assert.equal(Value.Check(importSchema, { id: "goblin|mm", overrides: { hp: 0 } }), false);
  assert.equal(Value.Check(importSchema, { id: "goblin|mm", overrides: { ac: -1 } }), false);
  assert.equal(Value.Check(importSchema, { id: "goblin|mm", overrides: { cr: -0.5 } }), false);
  assert.equal(Value.Check(importSchema, { id: "goblin|mm", unknown: 1 }), false);
});

test("monster_import is wired into foundry-tools, AgentHost, telemetry, and both foundry/mtcompat prep allowlists", () => {
  const foundryToolNames = new Set(createFoundryTools({}).map((tool) => tool.name));
  assert.equal(foundryToolNames.has("monster_import"), true);
  assert.equal(foundryToolNames.has("foundry_monster_search"), false);
  assert.equal(foundryToolNames.has("foundry_monster_import"), false);

  const host = new AgentHost({ log() {} });
  const hostToolNames = new Set(host.buildTools().map((tool) => tool.name));
  assert.equal(hostToolNames.has("monster_import"), true);
  assert.equal(hostToolNames.has("foundry_monster_search"), false);
  assert.equal(hostToolNames.has("foundry_monster_import"), false);

  // Allowlisted in prep for BOTH foundry and mtcompat, and excluded from combat.
  const prepFoundry = activeToolNamesForProfile("prep", "foundry");
  const prepMtcompat = activeToolNamesForProfile("prep", "mtcompat");
  const combatFoundry = activeToolNames("combat");
  const combatMtcompat = activeToolNamesForProfile("combat", "mtcompat");
  assert.equal(prepFoundry.includes("monster_import"), true, "foundry prep includes monster_import");
  assert.equal(prepMtcompat.includes("monster_import"), true, "mtcompat prep includes monster_import");
  assert.equal(combatFoundry.includes("monster_import"), false, "foundry combat excludes monster_import");
  assert.equal(combatMtcompat.includes("monster_import"), false, "mtcompat combat excludes monster_import");
  for (const retired of ["foundry_monster_search", "foundry_monster_import"]) {
    assert.equal(prepFoundry.includes(retired), false, `foundry prep excludes ${retired}`);
    assert.equal(prepMtcompat.includes(retired), false, `mtcompat prep excludes ${retired}`);
  }

  assert.equal(toolFamily("monster_import"), "combat.execute");
  assert.equal(sideEffectClass("monster_import"), "world_write");
});

test("monster_import validates id/name and open panel readiness before importing", async () => {
  let payloadCalls = 0;
  const host = {
    getFoundryView: () => null,
  };
  const [importTool] = createMonsterTools(host, {
    importMonsterPayload: async () => { payloadCalls += 1; return {}; },
    buildFoundryImportScript: () => "async function (payloadJson) { return {}; }",
  });

  const missingTarget = await importTool.execute("i0", { source: "MM" });
  assert.equal(missingTarget.details.status, "rejected");
  assert.equal(missingTarget.details.code, "INPUT_INVALID");
  assert.equal(payloadCalls, 0);

  const blankTarget = await importTool.execute("i1", { id: "   ", name: "   " });
  assert.equal(blankTarget.details.code, "INPUT_INVALID");
  assert.equal(payloadCalls, 0);

  const noPanel = await importTool.execute("i2", { name: "成年红龙", source: "MM", targetFolder: "Bosses" });
  assert.equal(payloadCalls, 1);
  assert.equal(noPanel.details.status, "rejected");
  assert.equal(noPanel.details.code, "CAPABILITY_UNAVAILABLE");
});

test("monster_import rejects mtcompat lobby/auth pages before payload fetch", async () => {
  for (const kind of ["lobby", "auth"]) {
    const host = {
      lobbyClient: () => ({ classifyPanelUrl: () => ({ kind }) }),
    };
    const [importTool] = createMonsterTools(host, {
      importMonsterPayload: async () => { throw new Error("should not run"); },
      buildFoundryImportScript: () => "async function () {}",
    });
    const result = await importTool.execute(`i-${kind}`, { id: "goblin|mm" });
    assert.equal(result.details.status, "rejected", kind);
    assert.equal(result.details.code, "PROFILE_MISMATCH", kind);
  }
});

test("monster_import executes payload conversion + page script on Foundry /game and mtcompat play.html", async () => {
  for (const profileId of ["foundry", "mtcompat"]) {
    const inspectedCalls = [];
    const evaluatedExpressions = [];
    const payloadCalls = [];
    let leaseCount = 0;
    const fakeWebContents = { isDestroyed: () => false };
    const host = {
      panelProfileId: () => profileId,
      lobbyClient: () => ({ classifyPanelUrl: () => ({ kind: profileId === "mtcompat" ? "play" : "other" }) }),
      currentBrowserBinding: () => ({ getMyView: () => ({ webContents: fakeWebContents }) }),
      withBrowserLease: async (_kind, _signal, fn) => { leaseCount += 1; return fn(); },
    };
    const [importTool] = createMonsterTools(host, {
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

test("monster_import reports indeterminate on timeout/navigation and rejects when page not ready", async () => {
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
    getFoundryView: () => ({ webContents: { isDestroyed: () => false } }),
  };

  // Not ready / non-GM
  const [notReadyTool] = createMonsterTools(baseHost, {
    ...baseDeps,
    inspectPage: async () => ({ ok: true, state: { ready: true, gm: false } }),
  });
  const notReady = await notReadyTool.execute("nr", { name: "Goblin" });
  assert.equal(notReady.details.status, "rejected");
  assert.equal(notReady.details.code, "PAGE_NOT_READY");

  // Timeout -> indeterminate
  const [timeoutTool] = createMonsterTools(baseHost, {
    ...baseDeps,
    inspectPage: async () => ({ ok: true, state: { ready: true, gm: true } }),
    evaluate: async () => ({ status: "timeout", timeoutMs: 60_000 }),
  });
  const timedOut = await timeoutTool.execute("to", { name: "Goblin" });
  assert.equal(timedOut.details.status, "indeterminate");
  assert.equal(timedOut.details.code, "TIMEOUT");

  // Navigated -> indeterminate
  const [navTool] = createMonsterTools(baseHost, {
    ...baseDeps,
    inspectPage: async () => ({ ok: true, state: { ready: true, gm: true } }),
    evaluate: async () => ({ status: "navigated", url: "http://localhost:30000/join" }),
  });
  const navigated = await navTool.execute("nav", { name: "Goblin" });
  assert.equal(navigated.details.status, "indeterminate");
  assert.equal(navigated.details.code, "NAVIGATED");
});
