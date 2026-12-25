// Offline unit & integration tests for the M2 evidence harvester and
// declarative Smart-Judge benchmark suites. No live Foundry server, API keys or
// Electron process is required.
import assert from "node:assert/strict";
import test from "node:test";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import vm from "node:vm";
import { spawnSync } from "node:child_process";
import { fileURLToPath } from "node:url";

import {
  TRIAL_BUNDLE_SCHEMA,
  captureWorldSnapshot,
  diffWorldSnapshots,
  captureFilesystemSnapshot,
  diffFilesystemSnapshots,
  buildContextEnvelope,
  writeTrialEvidenceBundle,
  toBlindEvidenceBundle,
} from "./benchmark-shared/evidence-harvester.mjs";
import { validateCase, defineSuite, loadSuite } from "./benchmark-shared/suite-contract.mjs";
import { summarizeTrials } from "./benchmark-shared/trace-recorder.mjs";
import { computeArmMetrics, summarizeBenchmark } from "./summarize-dual-benchmark.mjs";

const HERE = path.dirname(fileURLToPath(import.meta.url));
const REPO_ROOT = path.resolve(HERE, "..", "..", "..");
const APP_RUNNER = path.join(HERE, "headless-app-benchmark.mjs");
const CLI_RUNNER = path.join(HERE, "headless-cli-benchmark.mjs");

function tmpDir(prefix) {
  return fs.mkdtempSync(path.join(os.tmpdir(), prefix));
}

// ---------------------------------------------------------------------------
// 1. World snapshot + diff on a mock Foundry page
// ---------------------------------------------------------------------------

const mkMap = (rows) => ({ contents: rows, size: rows.length, get: (id) => rows.find((r) => (r.id ?? r._id) === id) });

function makeActor({ id, name, acFlat = 14, hp = 10, activities = {}, effects = [], items = [] }) {
  const packedItems = items.map((item) => ({
    id: item.id,
    name: item.name,
    type: item.type ?? "weapon",
    system: {
      equipped: item.equipped ?? false,
      identifier: item.identifier ?? null,
      classIdentifier: item.classIdentifier ?? null,
      activities: item.activities ?? activities,
      damage: item.damage ?? null,
    },
    effects: item.effects ?? [],
  }));
  const packedEffects = effects.map((effect) => ({
    id: effect.id,
    name: effect.name,
    disabled: Boolean(effect.disabled),
    statuses: effect.statuses ?? [],
  }));
  return {
    id,
    uuid: `Actor.${id}`,
    name,
    type: "character",
    folder: null,
    items: mkMap(packedItems),
    effects: mkMap(packedEffects),
    system: { attributes: { ac: { flat: acFlat, calc: "flat" }, hp: { value: hp, max: 20 } }, details: { cr: 1 }, spells: {} },
    toObject() {
      return {
        _id: id,
        name,
        type: "character",
        system: { attributes: { ac: { flat: acFlat, calc: "flat" }, hp: { value: hp, max: 20 } } },
        _stats: { modifiedTime: Math.floor(Math.random() * 1e6), lastModifiedBy: "gm", exportSource: { coreVersion: "13" } },
      };
    },
  };
}

function makeJournal() {
  return {
    id: "j1",
    uuid: "JournalEntry.j1",
    name: "Investigation Log",
    type: "journalentry",
    ownership: { default: 0 },
    pages: mkMap([
      { id: "p1", name: "Original", type: "text", ownership: { default: 0 }, text: { content: "<p>原始事实</p>" }, src: null },
    ]),
    toObject() { return { _id: "j1", name: "Investigation Log", ownership: { default: 0 } }; },
  };
}

function makePageContext({ actors = [], journals = [], packs = [], worldSettings = null }) {
  return {
    location: { href: "http://127.0.0.1:30000/game", pathname: "/game" },
    game: {
      ready: true,
      world: { id: "COS", title: "COS" },
      system: { id: "dnd5e", version: "5.3.3" },
      user: { isGM: true },
      collections: { actors: mkMap(actors), journal: mkMap(journals) },
      packs: mkMap(packs),
      settings: { storage: { get: () => (worldSettings ? new Map(worldSettings) : new Map()) } },
    },
    CONFIG: { DND5E: { sourceBooks: { PHB: { label: "Player's Handbook" } } } },
    document: { querySelectorAll: () => [] },
  };
}

function makeCdpForContext(pageContext) {
  return {
    url: pageContext?.location?.href ?? null,
    async evaluate(expression) {
      // Mirror CDP `Runtime.evaluate({ returnByValue: true })`: the result must
      // be a plain JSON value, not a cross-realm vm object graph.
      const value = await vm.runInNewContext(`(async () => { return await (${expression}); })()`, pageContext, { timeout: 5_000 });
      return value === undefined ? undefined : JSON.parse(JSON.stringify(value));
    },
  };
}

test("captureWorldSnapshot + diffWorldSnapshots detects added/modified/deleted Actors, Activities, ActiveEffects, Journal and world packs", async () => {
  const pack = {
    collection: "world.new-pack",
    metadata: { packageType: "world", label: "New Pack", documentName: "Item", packageName: "world" },
    visible: true,
    locked: false,
    ownership: null,
    index: new Map(),
    async getIndex() {
      return new Map([
        ["i1", { _id: "i1", name: "Flame Blade", type: "spell", uuid: "Item.i1", img: "icons/flame.svg" }],
      ]);
    },
  };
  const systemPack = {
    collection: "dnd5e.items",
    metadata: { packageType: "system", label: "Items", documentName: "Item", packageName: "dnd5e" },
    visible: true,
    locked: true,
    ownership: null,
    index: new Map(),
    async getIndex() { throw new Error("system packs must not be indexed by the harvester"); },
  };

  const before = await captureWorldSnapshot(makeCdpForContext(makePageContext({
    actors: [
      makeActor({ id: "a1", name: "Hero", items: [{ id: "i1", name: "Rapier", equipped: true, identifier: "weapon:rapier", activities: { dnd5eattack: { type: "attack", damage: { parts: [{ number: 1, denomination: 8 }] } } } }], effects: [{ id: "e1", name: "Prone", statuses: ["prone"] }] }),
      makeActor({ id: "a2", name: "ToDelete" }),
    ],
    journals: [makeJournal()],
    packs: [],
    worldSettings: [["arcane.builder.sources", ["PHB"]]],
  })));

  const after = await captureWorldSnapshot(makeCdpForContext(makePageContext({
    actors: [
      makeActor({ id: "a1", name: "Hero", acFlat: 16, hp: 8, items: [
        { id: "i1", name: "Rapier", equipped: true, identifier: "weapon:rapier", activities: { dnd5eattack: { type: "attack", damage: { parts: [{ number: 1, denomination: 8 }] } } } },
        { id: "i2", name: "Firebolt", type: "spell", identifier: "spell:firebolt", activities: { dnd5ecast: { type: "utility", save: { dc: 13 } } } },
      ], effects: [{ id: "e1", name: "Prone", statuses: ["prone"] }, { id: "e2", name: "Poisoned", statuses: ["poisoned"] }] }),
      makeActor({ id: "a3", name: "New NPC", acFlat: 12 }),
    ],
    journals: [{
      ...makeJournal(),
      ownership: { default: 2 },
      pages: mkMap([
        { id: "p1", name: "Original", type: "text", ownership: { default: 0 }, text: { content: "<p>原始事实</p>" }, src: null },
        { id: "p2", name: "Appendix", type: "text", ownership: { default: 2 }, text: { content: "<ul><li>key</li></ul>" }, src: null },
      ]),
      toObject() { return { _id: "j1", name: "Investigation Log", ownership: { default: 2 } }; },
    }],
    packs: [pack, systemPack],
    worldSettings: [["arcane.builder.sources", ["PHB", "DMG"]]],
  })));

  assert.equal(before.available, true);
  assert.equal(before.pageKind, "world");
  assert.equal(before.collections.actors.length, 2);
  assert.equal(before.collections.actors[0].runtimeDerived.itemSummaries[0].hasDamage, true);
  assert.equal(before.collections.actors[0].runtimeDerived.itemSummaries[0].activitiesCount, 1);
  assert.deepEqual(before.collections.actors[0].runtimeDerived.activeEffects, [{ id: "e1", name: "Prone", disabled: false, statuses: ["prone"] }]);
  assert.equal(before.collections.journal[0].runtimeDerived.pages[0].textContent, "<p>原始事实</p>");
  assert.equal(after.collections.actors[0].runtimeDerived.itemSummaries[1].hasSave, true);
  assert.equal(after.collections.actors[0].runtimeDerived.itemSummaries[1].activitiesCount, 1);
  assert.equal(after.collections.actors[0].runtimeDerived.activeEffects.length, 2);
  assert.equal(after.collections.actors[0].runtimeDerived.ac.flat, 16);
  assert.equal(after.collections.journal[0].runtimeDerived.pageCount, 2);
  assert.equal(after.packs.find((p) => p.collection === "world.new-pack").indexEntries.length, 1);
  assert.equal(after.packs.find((p) => p.collection === "dnd5e.items").indexEntries.length, 0);

  const diff = diffWorldSnapshots(before, after);
  const actors = diff.collections.actors;
  const hero = actors.modified.find((row) => row.id === "a1");
  assert.ok(hero, "a1 must be modified");
  assert.deepEqual(hero.changedTopKeys, ["system"]);
  assert.equal(hero.beforeRawSource.name, hero.afterRawSource.name);
  assert.equal(hero.beforeRuntimeDerived.itemSummaries.length, 1);
  assert.equal(hero.afterRuntimeDerived.itemSummaries.length, 2);
  assert.equal(hero.afterRuntimeDerived.ac.flat, 16);
  assert.deepEqual(actors.added.map((r) => r.id), ["a3"]);
  assert.deepEqual(actors.deleted.map((r) => r.id), ["a2"]);
  assert.equal(diff.collections.actors.added[0].rawSource.name, "New NPC");

  const journal = diff.collections.journal.modified.find((row) => row.id === "j1");
  assert.ok(journal);
  assert.equal(journal.afterRuntimeDerived.ownership.default, 2);
  assert.equal(journal.afterRuntimeDerived.pages[1].textContent, "<ul><li>key</li></ul>");

  // Packs: world pack added (with indexed entries), system pack added without
  // an index probe (getIndex() must not be called on system packs).
  assert.deepEqual(diff.packs.added.map((p) => p.collection), ["world.new-pack", "dnd5e.items"]);
  const addedWorldPack = diff.packs.added.find((p) => p.collection === "world.new-pack");
  assert.equal(addedWorldPack.indexEntries[0].name, "Flame Blade");
  assert.deepEqual(diff.packs.added.find((p) => p.collection === "dnd5e.items").indexEntries, []);
  assert.equal(diff.packs.modified.length, 0);
  assert.equal(diff.summary.packs.indexEntriesAdded, 0); // whole pack added => no entry-level diff
  // A world pack that already existed but gained an index entry counts at the entry level.
  const packBefore = { collection: "world.new-pack", label: "New Pack", documentName: "Item", packageType: "world", packageName: "world", visible: true, locked: false, ownership: null, indexSize: 0, indexEntries: [] };
  const packAfter = { ...packBefore, indexSize: 1, indexEntries: [{ _id: "i1", name: "Flame Blade", type: "spell", uuid: "Item.i1", img: null }] };
  const entryDiff = diffWorldSnapshots({ available: true, pageKind: "world", collections: {}, packs: [packBefore] }, { available: true, pageKind: "world", collections: {}, packs: [packAfter] });
  assert.equal(entryDiff.packs.modified.length, 1);
  assert.equal(entryDiff.packs.indexEntries.added[0].collection, "world.new-pack");
  assert.equal(entryDiff.packs.indexEntries.added[0].entries[0].name, "Flame Blade");
  assert.equal(entryDiff.summary.packs.indexEntriesAdded, 1);
  // Second capture: system pack unchanged => no pack modifications at all.
  const sameAgain = await captureWorldSnapshot(makeCdpForContext(makePageContext({ packs: [systemPack] })));
  const afterSystemOnly = await captureWorldSnapshot(makeCdpForContext(makePageContext({ packs: [systemPack] })));
  assert.equal(diffWorldSnapshots(sameAgain, afterSystemOnly).packs.modified.length, 0);
  // Builder source config diff.
  assert.equal(diff.builderSources.changed, true);
  assert.deepEqual(diff.builderSources.after.worldSettings, [{ key: "arcane.builder.sources", value: ["PHB", "DMG"] }]);
  // Summary counts at a glance.
  assert.deepEqual(diff.summary.collections.actors, { added: 1, modified: 1, deleted: 1 });
  assert.equal(diff.summary.totalAdded, 1);
  assert.equal(diff.summary.totalModified, 2); // actor + journal
  assert.equal(diff.summary.totalDeleted, 1);
});

test("untouched documents compare equal even when volatile _stats change", async () => {
  const before = await captureWorldSnapshot(makeCdpForContext(makePageContext({
    actors: [makeActor({ id: "a1", name: "Hero" })],
  })));
  const after = await captureWorldSnapshot(makeCdpForContext(makePageContext({
    actors: [makeActor({ id: "a1", name: "Hero" })],
  })));
  const diff = diffWorldSnapshots(before, after);
  assert.equal(diff.collections.actors.modified.length, 0);
  assert.equal(diff.summary.totalModified, 0);
});

test("captureWorldSnapshot is safe on lobby, non-world, null and failing targets", async () => {
  const lobbyCtx = {
    location: { href: "https://arcanemap.com/user-files/compat/lobby.html", pathname: "/user-files/compat/lobby.html" },
    __MT_AUTH__: true,
    __MT_LOBBY_SERVICE__: { dispatch: () => {} },
    __MT_LOBBY_STATE__: { campaigns: [{ id: "c1" }] },
    document: { querySelectorAll: () => [{ getAttribute: () => "world-1", textContent: "COS Campaign" }] },
  };
  const lobby = await captureWorldSnapshot(makeCdpForContext(lobbyCtx));
  assert.equal(lobby.available, false);
  assert.equal(lobby.pageKind, "lobby");
  assert.deepEqual(lobby.collections, {});
  assert.deepEqual(lobby.packs, []);
  assert.equal(lobby.builderSources, null);
  assert.equal(lobby.lobby.auth, true);
  assert.equal(lobby.lobby.service, true);
  assert.deepEqual(lobby.lobby.lobbyState, { campaigns: [{ id: "c1" }] });
  assert.equal(lobby.lobby.cards[0].id, "world-1");
  assert.equal(lobby.lobby.cards[0].text, "COS Campaign");

  const nonWorld = await captureWorldSnapshot(makeCdpForContext({
    location: { href: "https://example.com/plain", pathname: "/plain" },
    document: { querySelectorAll: () => [] },
  }));
  assert.equal(nonWorld.available, false);
  assert.equal(nonWorld.pageKind, "non-world");

  const nullSnapshot = await captureWorldSnapshot(null);
  assert.equal(nullSnapshot.available, false);
  assert.equal(nullSnapshot.pageKind, "non-world");

  const failing = await captureWorldSnapshot({ url: "http://127.0.0.1:30000/game", evaluate: async () => { throw new Error("CDP closed"); } });
  assert.equal(failing.available, false);
  assert.match(failing.error, /CDP closed/);
});

// ---------------------------------------------------------------------------
// 2. Filesystem snapshot + diff
// ---------------------------------------------------------------------------

test("captureFilesystemSnapshot + diffFilesystemSnapshots: nested mod dirs, symlinks, secrets redacted", (t) => {
  const root = tmpDir("ev-fs-");
  t.after(() => { try { fs.rmSync(root, { recursive: true, force: true }); } catch { /* ignore */ } });
  const dataDir = path.join(root, "Data");
  fs.mkdirSync(path.join(dataDir, "worlds", "COS"), { recursive: true });
  fs.mkdirSync(path.join(dataDir, "modules"), { recursive: true });
  fs.writeFileSync(path.join(dataDir, "worlds", "COS", "world.json"), JSON.stringify({ name: "COS", title: "Curse of Strahd" }));

  const missingRoot = { label: "missing", dir: path.join(root, "not-yet-created") };
  const roots = [{ label: "Data", dir: dataDir }, missingRoot];
  const beforeFs = captureFilesystemSnapshot(roots);
  assert.equal(beforeFs.roots[0].exists, true);
  assert.equal(beforeFs.roots[1].exists, false);
  assert.deepEqual(beforeFs.roots[1].entries, []);
  const worldEntry = beforeFs.roots[0].entries.find((e) => e.path === "worlds/COS/world.json");
  assert.equal(worldEntry.kind, "file");
  assert.match(worldEntry.sha256, /^[0-9a-f]{64}$/);
  assert.match(worldEntry.inlinePreview.text, /Curse of Strahd/);

  // Mutate: add nested mod (with secret in JSON), modify world.json, create symlink, create missing root.
  fs.mkdirSync(path.join(dataDir, "modules", "arcane-mod", "scripts"), { recursive: true });
  const fakeModKey = ["sk", "live", "abcdef0123456789"].join("-");
  fs.writeFileSync(path.join(dataDir, "modules", "arcane-mod", "module.json"), JSON.stringify({ id: "arcane-mod", version: "1.0.0", apiKey: fakeModKey }));
  fs.writeFileSync(path.join(dataDir, "modules", "arcane-mod", "scripts", "main.js"), "console.log('hi');\n");
  fs.writeFileSync(path.join(dataDir, "worlds", "COS", "world.json"), JSON.stringify({ name: "COS", title: "Curse of Strahd v2" }));
  fs.mkdirSync(missingRoot.dir, { recursive: true });
  fs.writeFileSync(path.join(missingRoot.dir, "created.txt"), "new root content sk-abc123secret");
  try { fs.symlinkSync(path.join(dataDir, "worlds", "COS"), path.join(dataDir, "cos-link"), "junction"); } catch { /* skip if no privilege */ }

  const afterFs = captureFilesystemSnapshot(roots);
  const diff = diffFilesystemSnapshots(beforeFs, afterFs);
  const dataDiff = diff.roots.Data;
  assert.ok(dataDiff.added.some((e) => e.path === "modules/arcane-mod/module.json"));
  assert.ok(dataDiff.added.some((e) => e.path === "modules/arcane-mod/scripts/main.js"));
  assert.equal(dataDiff.added.find((e) => e.path === "modules/arcane-mod/module.json").inlinePreview !== undefined, true);
  assert.ok(dataDiff.modified.some((e) => e.path === "worlds/COS/world.json" && e.inlinePreview.text.includes("v2")));
  // Secret redaction in inlinePreview.
  const modulePreview = dataDiff.added.find((e) => e.path === "modules/arcane-mod/module.json").inlinePreview.text;
  assert.ok(!modulePreview.includes("sk-live-abcdef0123456789"), "apiKey secret must be redacted");
  assert.ok(modulePreview.includes("[redacted]"));
  const createdPreview = diff.roots.missing.added.find((e) => e.path === "created.txt").inlinePreview.text;
  assert.ok(!createdPreview.includes("sk-abc123secret"));
  assert.equal(diff.roots.missing.beforeExists, false);
  assert.equal(diff.roots.missing.afterExists, true);
  // Junction/symlink captured as symlink kind (when privileges allow).
  if (process.platform === "win32" || process.platform === "linux" || process.platform === "darwin") {
    const link = dataDiff.added.find((e) => e.kind === "symlink");
    if (link) {
      assert.equal(link.path, "cos-link");
      assert.match(String(link.symlinkTarget), /COS/);
    }
  }
  // Non-existent root before must not throw:
  assert.deepEqual(diff.roots.missing.deleted, []);
  // Ignored evidence files must never show up.
  fs.writeFileSync(path.join(dataDir, "trial-bundle.json"), "{}");
  assert.equal(captureFilesystemSnapshot(roots).roots[0].entries.some((e) => e.path === "trial-bundle.json"), false);
  assert.equal(captureFilesystemSnapshot(roots).roots[0].entries.some((e) => e.path.startsWith(".git")), false);
});

// ---------------------------------------------------------------------------
// 3. writeTrialEvidenceBundle + toBlindEvidenceBundle
// ---------------------------------------------------------------------------

test("writeTrialEvidenceBundle writes self-contained artifacts and toBlindEvidenceBundle strips arm/baseline/candidate leaks", (t) => {
  const dir = tmpDir("ev-bundle-");
  t.after(() => fs.rmSync(dir, { recursive: true, force: true }));
  const trialDir = path.join(dir, "trials", "0-create_npc-candidate");
  fs.mkdirSync(trialDir, { recursive: true });
  const tracePath = path.join(trialDir, "agent-trace.jsonl");
  fs.writeFileSync(tracePath, [
    JSON.stringify({ sequence: 0, type: "agent_start" }),
    JSON.stringify({ sequence: 1, type: "tool_execution_start", toolName: "foundry_actor_create", args: { name: "Hero" } }),
    JSON.stringify({ sequence: 2, type: "tool_execution_end", toolName: "foundry_actor_create", isError: false, result: { content: [{ type: "text", text: "ok sk-leak-abcdef0123456789" }] } }),
    JSON.stringify({ sequence: 3, type: "agent_end" }),
  ].join("\n") + "\n");

  const caseSpec = { id: "create_npc", description: "Create an NPC", category: "prep", grading: "smart-judge", rubric: ["Actor exists", "HP is set"], tags: ["npc"] };
  const bundle = writeTrialEvidenceBundle({
    trialDir,
    runId: "run-abc",
    track: "app",
    arm: "candidate",
    sample: 0,
    caseSpec,
    prompt: "Create NPC {{label}}",
    contextEnvelope: buildContextEnvelope({
      runId: "run-abc", track: "app", arm: "candidate", sample: 0, caseId: "create_npc", prompt: "Create NPC HB-0",
      activeTools: ["foundry_actor_create"], toolDefinitions: [{ name: "foundry_actor_create", description: "Create actor" }],
      skillsDir: "C:\\skills\\candidate-skills", thinking: "medium", targetProfile: "foundry",
      trialDir, model: { providerId: "p", modelId: "m" }, commit: "abc123",
    }),
    tracePath,
    runtimeMetrics: { ms: 1234, turns: 1, toolCalls: [], usage: { inputTokens: 1 } },
    worldDiff: { summary: { totalAdded: 1 } },
    fsDiff: { summary: { totalAdded: 0 } },
    screenshotPath: null,
    verified: { ok: null, mode: "smart-judge", details: { rubricCount: 2 } },
  });
  // The bundle carries the raw trialDir under the context envelope and artifact paths.
  assert.ok(JSON.stringify(bundle).includes(JSON.stringify(trialDir).slice(1, -1)), "bundle must record trialDir");

  for (const name of ["context-envelope.json", "evidence-diff.json", "trial-bundle.json"]) {
    assert.equal(fs.existsSync(path.join(trialDir, name)), true, `${name} must exist`);
  }
  assert.equal(bundle.schema, TRIAL_BUNDLE_SCHEMA);
  const written = JSON.parse(fs.readFileSync(path.join(trialDir, "trial-bundle.json"), "utf8"));
  assert.equal(written.schema, TRIAL_BUNDLE_SCHEMA);
  assert.deepEqual(written.rubric, ["Actor exists", "HP is set"]);
  assert.equal(written.caseSpec.grading, "smart-judge");
  // Self-contained: embedded trace events with full tool calls, secrets scrubbed.
  assert.equal(written.traceEvents.length, 4);
  assert.equal(written.traceEvents[1].toolName, "foundry_actor_create");
  assert.ok(!JSON.stringify(written).includes("sk-leak-abcdef0123456789"));
  // No raw secret in any artifact file.
  for (const name of ["context-envelope.json", "evidence-diff.json", "trial-bundle.json"]) {
    assert.ok(!fs.readFileSync(path.join(trialDir, name), "utf8").includes("sk-leak-abcdef0123456789"));
  }
  assert.equal(written.evidenceDiff, undefined); // world/fs diff live under their own keys
  assert.deepEqual(written.worldDiff.summary, { totalAdded: 1 });
  assert.equal(written.verified.mode, "smart-judge");

  // Blind bundle: deep-cloned, anonymized, zero arm/baseline/candidate leakage.
  const blind = toBlindEvidenceBundle(written, { blindId: "run-anonymous" });
  const blindJson = JSON.stringify(blind);
  assert.equal(blind.blindId, "run-anonymous");
  assert.equal(blind.blinded, true);
  assert.equal(blind.arm, undefined);
  assert.equal(blind.runId, undefined);
  assert.equal(blind.commit, undefined);
  assert.equal(blind.contextEnvelope.arm, undefined);
  assert.equal(blind.contextEnvelope.runId, undefined);
  assert.equal(blind.contextEnvelope.commit, undefined);
  assert.equal(blind.contextEnvelope.skillsDir, undefined);
  assert.ok(!/baseline|candidate/i.test(blindJson), `blind bundle leaked arm markers: ${blindJson}`);
  assert.ok(!blindJson.includes(trialDir), "blind bundle leaked the trial dir path");
  assert.ok(!blindJson.includes("C:\\\\skills"), "blind bundle leaked the skills path");
  assert.equal(blind.traceEvents.length, 4, "trace events survive blinding");
  // Tool names survive (only attacker-controlled strings/paths are rewritten).
  assert.match(blind.traceEvents[1].toolName, /_actor_create$/);
  assert.equal(blind.traceEvents[1].args.name, "Hero");
  // Original bundle is untouched by blinding.
  assert.equal(written.arm, "candidate");
  assert.ok(JSON.stringify(written).includes(JSON.stringify(trialDir).slice(1, -1)), "original bundle must keep the trial dir");
});

test("toBlindEvidenceBundle removes arm words inside prompts, trace args and paths (CLI track shape)", (t) => {
  const dir = tmpDir("ev-blind-");
  t.after(() => fs.rmSync(dir, { recursive: true, force: true }));
  const trialDir = path.join(dir, "trials", "0-create_npc-baseline");
  fs.mkdirSync(trialDir, { recursive: true });
  const skillsDir = path.join(dir, "baseline-skills");
  const tracePath = path.join(trialDir, "agent-trace.jsonl");
  fs.writeFileSync(tracePath, [
    JSON.stringify({ sequence: 0, type: "tool_execution_start", toolName: "read", args: { path: path.join(skillsDir, "demo", "SKILL.md") } }),
    JSON.stringify({ sequence: 1, type: "tool_execution_end", toolName: "powershell", isError: false, result: { content: [{ type: "text", text: "candidate run ok" }] } }),
  ].join("\n") + "\n");
  const bundle = writeTrialEvidenceBundle({
    trialDir,
    runId: "r-1",
    track: "cli",
    arm: "baseline",
    sample: 0,
    caseSpec: { id: "create_npc", rubric: ["ok"] },
    prompt: "p",
    contextEnvelope: buildContextEnvelope({
      runId: "r-1", track: "cli", arm: "baseline", armConfig: { skillsDir },
      trialDir, skillsDir, baselineSkillsDir: skillsDir, cliBin: "C:/repo/cli.js", baselineCliBin: "C:/repo/cli.js",
      prompt: "Use baseline skills", model: { providerId: "p", modelId: "m" }, commit: "deadbeef",
    }),
    tracePath,
  });
  const blind = toBlindEvidenceBundle(bundle, { blindId: "anon-7" });
  const json = JSON.stringify(blind);
  assert.ok(!/baseline|candidate/i.test(json), `leaked arm words: ${json}`);
  assert.ok(!json.includes(skillsDir) && !json.includes("ev-blind-"), "leaked local path");
  assert.ok(!json.includes("C:/repo"), "leaked repo path");
  assert.equal(blind.contextEnvelope.armConfig, undefined);
  assert.equal(blind.contextEnvelope.skillsStaged, undefined);
  assert.equal(blind.contextEnvelope.prompt, "Use anon-7 skills");
  assert.deepEqual(blind.traceEvents[0].args, { path: "[artifact]" });
});

// ---------------------------------------------------------------------------
// 4. Declarative Smart-Judge suite contract
// ---------------------------------------------------------------------------

test("suite-contract accepts declarative cases (prompt + rubric, no verify/setup/cleanup functions)", () => {
  const normalized = validateCase({
    id: "declarative_npc",
    description: "Create a wolf NPC",
    category: "prep",
    tags: ["npc"],
    tracks: ["app", "cli"],
    prompt: "Create an NPC named {{label}} under {{trialDir}}.",
    rubric: ["NPC exists with correct name", { id: "hp", criterion: "HP is 10", weight: 2 }],
    grading: "smart-judge",
    sandboxRoots: [{ label: "workspace", dir: "/ws" }],
    captureScreenshot: true,
  }, "smart-suite");
  assert.equal(normalized.verify, null);
  assert.equal(normalized.grading, "smart-judge");
  assert.equal(normalized.rubric.length, 2);
  assert.equal(normalized.rubric[0].id, "r1");
  assert.equal(normalized.rubric[1].id, "hp");
  assert.equal(normalized.category, "prep");
  assert.deepEqual(normalized.tracks, ["app", "cli"]);
  assert.equal(normalized.captureScreenshot, true);
  assert.equal(typeof normalized.setup, "function");
  assert.equal(typeof normalized.cleanup, "function");
  assert.equal(typeof normalized.buildPrompt, "function");
  const prompt = normalized.buildPrompt({}, { label: "HB-1", trialDir: "/tmp/trial" });
  assert.equal(prompt, "Create an NPC named HB-1 under /tmp/trial.");
  assert.deepEqual(normalized.sandboxRoots(), [{ label: "workspace", dir: "/ws" }]);

  // rubric alone without explicit grading => smart-judge.
  const rubricOnly = validateCase({ id: "r1", prompt: "x", rubric: ["a"] });
  assert.equal(rubricOnly.verify, null);
  assert.equal(rubricOnly.grading, "smart-judge");

  // Procedural cases stay strict: no verify() and no rubric => throws.
  assert.throws(() => validateCase({ id: "broken", setup() {}, buildPrompt() {}, cleanup() {} }), /missing verify\(\)/);
  assert.throws(() => validateCase({ id: "broken2" }), /missing setup\(\)/);

  // validateCase remains backward compatible with a procedural case.
  const procedural = validateCase({
    id: "proc", description: "d", setup() {}, buildPrompt() { return "p"; }, verify() { return { ok: true }; }, cleanup() {},
  });
  assert.equal(procedural.grading, "deterministic");
  assert.deepEqual(procedural.rubric, []);
  assert.equal(typeof procedural.setup, "function");
  assert.equal(typeof procedural.verify, "function");
});

test("declarative JSON suite loads via suite-contract and dry-runs in app and CLI launchers", (t) => {
  const dir = tmpDir("ev-declarative-");
  t.after(() => fs.rmSync(dir, { recursive: true, force: true }));
  const suitePath = path.join(dir, "smart-judge-suite.json");
  fs.writeFileSync(suitePath, JSON.stringify({
    name: "smart-judge-demo",
    description: "Declarative rubric suite",
    cases: [
      {
        id: "create_wolf_npc",
        description: "Create a wolf NPC",
        category: "prep",
        prompt: "Create an NPC named {{label}} based on the Wolf stat block.",
        rubric: ["NPC named {{label}} exists", "HP and AC match the Wolf stat block"],
        grading: "smart-judge",
      },
      {
        id: "journal_handout",
        description: "Player handout",
        prompt: "Create a player handout journal entry named {{label}} 玩家手记.",
        rubric: ["Journal entry exists and is visible to players"],
      },
    ],
  }));

  // Direct load via suite-contract.
  return loadSuite(suitePath).then((suite) => {
    assert.equal(suite.name, "smart-judge-demo");
    assert.deepEqual(suite.cases.map((c) => c.id), ["create_wolf_npc", "journal_handout"]);
    for (const testCase of suite.cases) {
      assert.equal(typeof testCase.buildPrompt, "function");
      assert.equal(testCase.verify, null);
      assert.equal(testCase.grading, "smart-judge");
      assert.ok(testCase.rubric.length >= 1);
      const prompt = testCase.buildPrompt({}, { label: "HB-1", trialDir: "/tmp/trial" });
      assert.match(prompt, /HB-1/);
    }

    // App launcher --dry-run with the declarative JSON suite.
    const appDry = spawnSync(process.execPath, [APP_RUNNER, "--dry-run", `--suite=${suitePath}`], { cwd: REPO_ROOT, encoding: "utf8", timeout: 60_000 });
    assert.equal(appDry.status, 0, appDry.stderr);
    const appReport = JSON.parse(appDry.stdout);
    assert.equal(appReport.status, "dry_run");
    assert.equal(appReport.experiment.suite, "smart-judge-demo");
    assert.deepEqual(appReport.experiment.cases, ["create_wolf_npc", "journal_handout"]);

    // CLI launcher --dry-run with the declarative JSON suite.
    const cliDry = spawnSync(process.execPath, [CLI_RUNNER, "--dry-run", `--suite=${suitePath}`], { cwd: REPO_ROOT, encoding: "utf8", timeout: 60_000 });
    assert.equal(cliDry.status, 0, cliDry.stderr);
    const cliPlan = JSON.parse(cliDry.stdout);
    assert.equal(cliPlan.track, "cli");
    assert.equal(cliPlan.experiment.suite, "smart-judge-demo");
    assert.deepEqual(cliPlan.experiment.cases, ["create_wolf_npc", "journal_handout"]);

    // Custom .mjs suite exporting declarative cases via defineSuite.
    const mjsPath = path.join(dir, "smart-judge.mjs");
    fs.writeFileSync(mjsPath, `export default { name: "mjs-smart", cases: [{ id: "only", prompt: "Do {{label}}", rubric: ["works"] }] };`);
    return loadSuite(mjsPath).then((mjsSuite) => {
      assert.equal(mjsSuite.name, "mjs-smart");
      assert.equal(mjsSuite.cases[0].verify, null);
      assert.equal(mjsSuite.cases[0].grading, "smart-judge");
      const prompt = mjsSuite.cases[0].buildPrompt({}, { label: "L1" });
      assert.equal(prompt, "Do L1");
      // defineSuite keeps declarative fields.
      const defined = defineSuite({ name: "d", cases: [{ id: "c", prompt: "p", rubric: ["r"], category: "cat", tracks: ["app"], captureScreenshot: true }] });
      assert.equal(defined.cases[0].category, "cat");
      assert.deepEqual(defined.cases[0].tracks, ["app"]);
      assert.equal(defined.cases[0].captureScreenshot, true);
    });
  });
});

test("--artifacts-dir is accepted by app and CLI launchers and stripped from dry-run plan fields", () => {
  const appHelp = spawnSync(process.execPath, [APP_RUNNER, "--help"], { cwd: REPO_ROOT, encoding: "utf8", timeout: 30_000 });
  assert.equal(appHelp.status, 0);
  assert.match(appHelp.stdout, /--artifacts-dir/);
  const cliHelp = spawnSync(process.execPath, [CLI_RUNNER, "--help"], { cwd: REPO_ROOT, encoding: "utf8", timeout: 30_000 });
  assert.equal(cliHelp.status, 0);
  assert.match(cliHelp.stdout, /--artifacts-dir/);

  const dir = tmpDir("ev-artifacts-");
  try {
    const appDry = spawnSync(process.execPath, [APP_RUNNER, "--dry-run", `--artifacts-dir=${dir}`, "--cases=conditions"], { cwd: REPO_ROOT, encoding: "utf8", timeout: 60_000 });
    assert.equal(appDry.status, 0, appDry.stderr);
    assert.equal(JSON.parse(appDry.stdout).experiment.artifactsDir, path.resolve(dir));
    const cliDry = spawnSync(process.execPath, [CLI_RUNNER, "--dry-run", `--artifacts-dir=${dir}`, "--cases=conditions"], { cwd: REPO_ROOT, encoding: "utf8", timeout: 60_000 });
    assert.equal(cliDry.status, 0, cliDry.stderr);
    assert.equal(JSON.parse(cliDry.stdout).experiment.artifactsDir, path.resolve(dir));
  } finally {
    fs.rmSync(dir, { recursive: true, force: true });
  }
});

// ---------------------------------------------------------------------------
// 5. Smart-Judge trial accounting in reporters
// ---------------------------------------------------------------------------

test("CLI worker buildTrialEvidence + writeTrialEvidenceBundle produces a complete smart-judge bundle under artifactsDir/trials", async (t) => {
  const require = (await import("node:module")).createRequire(import.meta.url);
  const worker = require("./fixtures/headless-cli-eval.cjs");
  const dir = tmpDir("ev-worker-");
  t.after(() => fs.rmSync(dir, { recursive: true, force: true }));
  const trialDir = path.join(dir, "trials", "0-create_wolf_npc-candidate");
  fs.mkdirSync(path.join(trialDir, "workspace"), { recursive: true });
  const tracePath = path.join(trialDir, "agent-trace.jsonl");
  fs.writeFileSync(tracePath, `${JSON.stringify({ sequence: 0, type: "tool_execution_start", toolName: "powershell", args: { command: "arcanedesk-cli --version" } })}\n`);
  const testCase = { id: "create_wolf_npc", description: "wolf", category: "prep", grading: "smart-judge", rubric: ["wolf exists"], tags: ["npc"] };
  const evidence = worker.buildTrialEvidence({
    trialDir, runId: "run-1", arm: "candidate", sample: 0, testCase,
    prompt: "Create wolf", contextEnvelope: buildContextEnvelope({ runId: "run-1", track: "cli", arm: "candidate", prompt: "Create wolf", trialDir }),
    tracePath, metrics: { ms: 100, turns: 1, usage: { inputTokens: 5 } },
    worldDiff: { summary: { totalAdded: 1 } }, fsDiff: { summary: { totalAdded: 0 } },
    screenshotPath: null, verified: { ok: null, mode: "smart-judge", details: { rubricCount: 1 } },
  });
  assert.equal(evidence.track, "cli");
  assert.equal(evidence.caseSpec.grading, "smart-judge");
  assert.deepEqual(evidence.caseSpec.rubric, ["wolf exists"]);
  const bundle = writeTrialEvidenceBundle(evidence);
  for (const name of ["context-envelope.json", "evidence-diff.json", "trial-bundle.json"]) {
    assert.equal(fs.existsSync(path.join(trialDir, name)), true, `${name} may not be missing`);
  }
  assert.equal(bundle.schema, TRIAL_BUNDLE_SCHEMA);
  assert.equal(bundle.trace.total, 1);
  assert.equal(bundle.traceEvents.length, 1);
  assert.equal(bundle.traceEvents[0].toolName, "powershell");
  assert.deepEqual(bundle.rubric, ["wolf exists"]);
  // The written artifact is self-contained and blindable.
  const written = JSON.parse(fs.readFileSync(path.join(trialDir, "trial-bundle.json"), "utf8"));
  const blind = toBlindEvidenceBundle(written, { blindId: "anon" });
  assert.ok(!/baseline|candidate/i.test(JSON.stringify(blind)));
});

test("summarizeTrials and summarize-dual-benchmark account for smart-judge trials as pendingJudge", () => {
  const smartTrial = {
    sample: 0, caseId: "create_npc", arm: "candidate", track: "cli", state: "completed", ms: 5_000,
    verified: { ok: null, mode: "smart-judge", details: { rubricCount: 2 } }, success: null,
    turns: 1, toolCalls: [], skillReads: [], errorCount: 0, indeterminateCount: 0,
    usage: { inputTokens: 10, cacheReadTokens: 0, outputTokens: 5, reasoningTokens: 0 },
  };
  const deterministic = {
    ...smartTrial, caseId: "conditions", state: "completed", ms: 9_000,
    verified: { ok: true }, success: true, withinExperienceTarget: true,
  };
  const summary = summarizeTrials([smartTrial, deterministic]);
  assert.equal(summary.total, 2);
  assert.equal(summary.succeeded, 1);
  assert.equal(summary.pendingJudge, 1);
  assert.equal(summary.withinExperienceTarget, 1);

  const metrics = computeArmMetrics([smartTrial, deterministic]);
  assert.equal(metrics.pendingJudge, 1);
  assert.equal(metrics.succeeded, 1);
  assert.equal(metrics.failed, 1); // not succeeded yet — but NOT listed as a failed trial
  assert.equal(metrics.failedTrials.length, 0);

  const report = {
    schema: "arcane.dual-bench.v1", runId: "r", track: "cli", status: "completed",
    model: { providerId: "p", modelId: "m" }, target: { url: "http://127.0.0.1:30000/game", cdpPort: 9230, profile: "foundry", worldId: "COS" },
    experiment: { suite: "smart", cases: ["create_npc", "conditions"], arms: ["candidate"], samplesPerCase: 1, taskTimeoutMs: 1, experienceTargetMs: 120000, commit: null, inputs: {} },
    trials: [smartTrial, deterministic],
  };
  const dual = summarizeBenchmark({ report });
  assert.equal(dual.aggregate.before.pendingJudge, 1);
  assert.ok(dual.caveats.some((c) => /pending Smart-Judge/.test(c)));
  const row = dual.cases.find((c) => c.caseId === "create_npc");
  assert.equal(row.before.pendingJudge, 1);
  assert.equal(row.before.failedTrials.length, 0);
});
