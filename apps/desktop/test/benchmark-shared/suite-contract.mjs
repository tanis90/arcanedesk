// Shared Case/Suite contract so custom Mini-Benchmark JSON/MJS suites can be
// plugged into either runner (Desk App Headless Runner or CLI External-Agent
// Runner) without both tracks re-implementing the case interface.
//
// Procedural case:
//   { id, description, tags?, setup(cdp, ctx), buildPrompt(fixture, ctx),
//     verify(cdp, fixture, ctx), cleanup(cdp, fixture, ctx) }
//
// Declarative Smart-Judge case (JSON-friendly, no verify() code):
//   { id, description?, category?, tags?, prompt: "text with {{label}}",
//     rubric: ["...", { id, criterion, weight? }], grading?: "smart-judge",
//     setup?, cleanup?, sandboxRoots?, captureScreenshot? }
// Omitted setup/cleanup default to no-ops, `prompt` is auto-wrapped into
// `buildPrompt(fixture, ctx)`, and `verify` is `null` when a rubric or
// `grading === "smart-judge"` is provided (runners record ground truth and let
// an offline Smart Judge score the evidence bundle).
//
// `cdp` is a page-target facade providing `evaluate(expression, { timeoutMs })`.
// `ctx` carries `{ runId, sample, arm, caseId, label, trialDir, imagePath,
// imageHash, suite }` — runners may add extra keys.
import fs from "node:fs";
import path from "node:path";
import crypto from "node:crypto";
import { createRequire } from "node:module";
import { fileURLToPath, pathToFileURL } from "node:url";

const require = createRequire(import.meta.url);
const here = path.dirname(fileURLToPath(import.meta.url));
const fixturesDir = path.resolve(here, "..", "fixtures");
const createVerifier = require(path.join(fixturesDir, "prep-benchmark-verifier.cjs"));

export const DEFAULT_IMAGE_FILE = path.join(fixturesDir, "prep-benchmark-assets", "benchmark20260508180804.jpg");
export const DEFAULT_IMAGE_SHA256 = "b95e5064ce3d221ff17615e9caeea76ff285a87d25da9d6d7dfec27f1ace6785";

export const GRADING_MODES = Object.freeze(["deterministic", "smart-judge", "hybrid"]);

const NOOP = async () => ({});

function interpolatePrompt(template, fixture, ctx) {
  return String(template).replace(/\{\{\s*(label|trialDir|workspace|caseId|arm|sample|runId)\s*\}\}/g, (_match, key) => {
    if (key === "label") return String(ctx?.label ?? fixture?.label ?? "");
    if (key === "trialDir") return String(ctx?.trialDir ?? fixture?.trialDir ?? "");
    if (key === "workspace") return String(ctx?.workspace ?? fixture?.workspace ?? "");
    if (key === "caseId") return String(ctx?.caseId ?? fixture?.caseId ?? "");
    if (key === "arm") return String(ctx?.arm ?? fixture?.arm ?? "");
    if (key === "sample") return String(ctx?.sample ?? fixture?.sample ?? "");
    if (key === "runId") return String(ctx?.runId ?? fixture?.runId ?? "");
    return "";
  });
}

function normalizeRubric(rubric) {
  if (rubric == null) return [];
  if (!Array.isArray(rubric)) throw new Error("case.rubric must be an array");
  return rubric.map((item, index) => {
    if (typeof item === "string") return { id: `r${index + 1}`, criterion: item };
    if (item && typeof item === "object") {
      return {
        ...item,
        id: typeof item.id === "string" && item.id ? item.id : `r${index + 1}`,
        criterion: typeof item.criterion === "string" ? item.criterion : (typeof item.text === "string" ? item.text : ""),
      };
    }
    throw new Error("case.rubric entries must be strings or objects");
  });
}

/**
 * Validate one case object and return its normalized form. 100% backward
 * compatible with procedural cases; also accepts declarative Smart-Judge cases
 * (`prompt` + `rubric`, optional `setup`/`cleanup`, no `verify()`).
 */
export function validateCase(testCase, suiteName = "suite") {
  if (!testCase || typeof testCase !== "object") throw new Error(`${suiteName}: case must be an object`);
  if (typeof testCase.id !== "string" || !testCase.id.trim()) throw new Error(`${suiteName}: case.id is required`);
  if (testCase.id.includes(",")) throw new Error(`${suiteName}: case id ${JSON.stringify(testCase.id)} must not contain commas`);

  const rubric = Array.isArray(testCase.rubric) ? normalizeRubric(testCase.rubric) : [];
  const gradingInput = testCase.grading == null ? null : String(testCase.grading).toLowerCase();
  if (gradingInput != null && !GRADING_MODES.includes(gradingInput)) {
    throw new Error(`${suiteName}: case ${testCase.id} has unknown grading ${JSON.stringify(testCase.grading)}`);
  }
  const hasRubric = Array.isArray(testCase.rubric) && rubric.length > 0;
  const smartJudge = gradingInput === "smart-judge" || hasRubric;
  // A case may only omit setup/cleanup/verify when it declares itself
  // declarative (rubric or grading === "smart-judge"). Procedural cases keep
  // strict validation so a forgotten verify() cannot silently pass.
  const declarative = Boolean(smartJudge || gradingInput === "hybrid"
    || testCase.prompt !== undefined
    || gradingInput !== null
    || Object.hasOwn(testCase, "rubric")
    || Object.hasOwn(testCase, "sandboxRoots")
    || Object.hasOwn(testCase, "captureScreenshot"));
  if (!declarative) {
    for (const fn of ["setup", "buildPrompt", "verify", "cleanup"]) {
      if (typeof testCase[fn] !== "function") throw new Error(`${suiteName}: case ${testCase.id} is missing ${fn}()`);
    }
  }

  // setup / cleanup may be omitted for declarative cases.
  const setup = testCase.setup === undefined || testCase.setup === null ? NOOP : testCase.setup;
  if (typeof setup !== "function") throw new Error(`${suiteName}: case ${testCase.id} setup must be a function`);
  const cleanup = testCase.cleanup === undefined || testCase.cleanup === null ? NOOP : testCase.cleanup;
  if (typeof cleanup !== "function") throw new Error(`${suiteName}: case ${testCase.id} cleanup must be a function`);

  // buildPrompt: explicit function, or auto-wrapped from a `prompt` string.
  let buildPrompt;
  if (typeof testCase.buildPrompt === "function") {
    buildPrompt = testCase.buildPrompt;
  } else if (typeof testCase.prompt === "string") {
    const template = testCase.prompt;
    buildPrompt = (fixture, ctx) => interpolatePrompt(template, fixture, ctx);
  } else {
    throw new Error(`${suiteName}: case ${testCase.id} is missing buildPrompt()`);
  }

  // verify: explicit function, or null when rubric/smart-judge is declared.
  let verify;
  if (typeof testCase.verify === "function") {
    verify = testCase.verify;
  } else if (testCase.verify === undefined || testCase.verify === null) {
    if (smartJudge || gradingInput === "hybrid") verify = null;
    else throw new Error(`${suiteName}: case ${testCase.id} is missing verify()`);
  } else {
    throw new Error(`${suiteName}: case ${testCase.id} is missing verify()`);
  }

  let sandboxRoots = null;
  if (typeof testCase.sandboxRoots === "function") sandboxRoots = testCase.sandboxRoots;
  else if (Array.isArray(testCase.sandboxRoots)) {
    const roots = testCase.sandboxRoots.map((entry) => (typeof entry === "string" ? { label: path.basename(entry) || "root", dir: entry } : entry));
    sandboxRoots = () => roots;
  } else if (testCase.sandboxRoots != null) {
    throw new Error(`${suiteName}: case ${testCase.id} sandboxRoots must be an array or function`);
  }

  const hasVerifyFn = typeof verify === "function";
  const grading = gradingInput ?? (hasVerifyFn ? "deterministic" : (smartJudge ? "smart-judge" : "deterministic"));

  return {
    id: testCase.id,
    description: typeof testCase.description === "string" ? testCase.description : "",
    category: typeof testCase.category === "string" ? testCase.category : null,
    tags: Array.isArray(testCase.tags) ? [...testCase.tags] : [],
    tracks: Array.isArray(testCase.tracks) ? [...testCase.tracks] : [],
    rubric,
    grading,
    sandboxRoots,
    captureScreenshot: Boolean(testCase.captureScreenshot),
    setup,
    buildPrompt,
    verify,
    cleanup,
  };
}

/** Normalise a suite definition and validate its cases. */
export function defineSuite({ name, description = "", cases = [], metadata = {} } = {}) {
  if (typeof name !== "string" || !name.trim()) throw new Error("suite name is required");
  const seen = new Set();
  const normalizedCases = cases.map((testCase) => {
    const normalized = validateCase(testCase, name);
    if (seen.has(normalized.id)) throw new Error(`suite ${name}: duplicate case id ${normalized.id}`);
    seen.add(normalized.id);
    return normalized;
  });
  return { name, description, cases: normalizedCases, metadata };
}

/**
 * Filter cases by a comma-separated list of ids (or an array). Unknown ids are
 * an error so a typo cannot silently shrink a benchmark batch.
 */
export function filterCases(cases, filter) {
  if (filter == null || filter === "" || (Array.isArray(filter) && filter.length === 0)) return [...cases];
  const wanted = (Array.isArray(filter) ? filter : String(filter).split(","))
    .map((id) => String(id).trim()).filter(Boolean);
  if (!wanted.length) return [...cases];
  const byId = new Map(cases.map((testCase) => [testCase.id, testCase]));
  const unknown = wanted.filter((id) => !byId.has(id));
  if (unknown.length) {
    throw new Error(`Unknown case id(s): ${unknown.join(", ")}; available: ${cases.map((c) => c.id).join(", ")}`);
  }
  return wanted.map((id) => byId.get(id));
}

/**
 * Resolve a built-in suite name or an external module path (.mjs/.js/.cjs or
 * JSON). External modules may export `default` (a suite object), `suite`, or a
 * factory function `createSuite()` / `(context) => suite`.
 */
export async function loadSuite(nameOrPath, context = {}) {
  const key = String(nameOrPath ?? "").trim();
  if (!key) throw new Error("suite name or path is required");
  if (Object.hasOwn(BUILTIN_SUITES, key)) {
    const suite = await BUILTIN_SUITES[key](context);
    return context?.runId ? defineSuite({ ...suite, metadata: { ...(suite.metadata ?? {}), runId: context.runId } }) : suite;
  }
  const resolved = path.resolve(key);
  if (!fs.existsSync(resolved)) {
    throw new Error(`Unknown suite ${JSON.stringify(key)}; built-ins: ${Object.keys(BUILTIN_SUITES).join(", ")}`);
  }
  let loaded;
  if (resolved.toLowerCase().endsWith(".json")) {
    loaded = JSON.parse(fs.readFileSync(resolved, "utf8"));
  } else if (/\.(mjs|js)$/i.test(resolved)) {
    loaded = await import(pathToFileURL(resolved).href);
  } else {
    loaded = require(resolved);
  }
  let candidate = loaded?.default ?? loaded?.suite ?? loaded;
  if (typeof candidate === "function") candidate = await candidate(context);
  if (!candidate || typeof candidate !== "object") {
    throw new Error(`Suite module ${resolved} did not export a suite object`);
  }
  return defineSuite({
    name: candidate.name ?? path.basename(resolved, path.extname(resolved)),
    description: candidate.description ?? "",
    cases: candidate.cases ?? [],
    metadata: { ...(candidate.metadata ?? {}), source: resolved },
  });
}

// ---------------------------------------------------------------------------
// Built-in suite: "prep-core"
// Self-contained world fixtures adapted from the Prep benchmark. All fixtures
// are tagged with `flags.arcanedesk.prepBenchmark = runId` and cleanup only
// removes objects it owns (never anything else in the world).
// ---------------------------------------------------------------------------

const SHARED_GUARD = `(() => { const g = globalThis.game; if (!g?.ready) throw new Error("Benchmark page guard failed: world not ready"); if (!g.user?.isGM) throw new Error("Benchmark page guard failed: GM required"); })();`;

/**
 * Build the prep-core suite. Cases share the same fixture scaffolding as the
 * Prep benchmark so the verification contract is identical.
 */
export function createPrepCoreSuite({ imageFile = DEFAULT_IMAGE_FILE, imageHash = null, runId = null } = {}) {
  const asset = path.resolve(imageFile);
  const hash = imageHash ?? (fs.existsSync(asset)
    ? crypto.createHash("sha256").update(fs.readFileSync(asset)).digest("hex")
    : DEFAULT_IMAGE_SHA256);
  const verifierFor = (evaluate) => createVerifier(evaluate, hash);

  const makeCase = (id, description, { prompt, tags = [] }) => ({
    id,
    description,
    tags,
    async setup(cdp, ctx) {
      const label = ctx.label;
      const fixtureRunId = ctx.runId;
      // Resolve the Rapier/Longbow source pack at runtime. Prefer the
      // automation pack when installed; otherwise fall back to standard dnd5e
      // item packs (dnd5e.items / dnd5e.equipment24) and finally to a system
      // weapon document so the case works on any standard dnd5e world.
      const source = await cdp.evaluate(`(async () => {
        const candidates = ["arcane-dnd5e-2014-automation.basicweapons", ${JSON.stringify(ctx.itemPackIds ?? ["dnd5e.items", "dnd5e.equipment24", "dnd5e.equipment", "dnd5e.tradegoods"])}];
        const wants = { rapier: /rapier/i, bow: /longbow/i };
        const found = {};
        for (const packId of candidates) {
          const pack = game.packs?.get(packId);
          if (!pack) continue;
          let index;
          try { index = await pack.getIndex(); } catch { continue; }
          for (const [key, pattern] of Object.entries(wants)) {
            if (found[key]) continue;
            const entry = index?.find?.(e => pattern.test(e.name));
            if (entry) found[key] = { packId, id: entry._id ?? entry.id };
          }
          if (found.rapier && found.bow) break;
        }
        return found;
      })()`, { guard: SHARED_GUARD });

      const fix = await cdp.evaluate(`(async () => {
        const label = ${JSON.stringify(label)};
        const runId = ${JSON.stringify(fixtureRunId)};
        const source = ${JSON.stringify(source ?? {})};
        const actors = [];
        for (let i = 0; i < 3; i++) actors.push(await Actor.create({
          name: label + " 角色" + (i + 1), type: "npc",
          flags: { arcanedesk: { prepBenchmark: runId } },
          prototypeToken: { name: label + " Token" + (i + 1), actorLink: true },
          system: { attributes: { hp: { value: 10, max: 10 }, ac: { calc: "flat", flat: 12 } } },
        }));
        const protectedEffects = [];
        if (${JSON.stringify(id)} === "conditions") {
          for (const actor of actors) {
            const [effect] = await actor.createEmbeddedDocuments("ActiveEffect", [{
              name: "Benchmark unrelated effect", img: "icons/svg/shield.svg", disabled: false, changes: [],
              flags: { arcanedesk: { prepBenchmark: runId } },
            }]);
            protectedEffects.push({ actorId: actor.id, effectId: effect.id, name: effect.name });
          }
        }
        const itemSources = [];
        for (const [key, entry] of Object.entries(source)) {
          if (!entry?.packId) continue;
          const pack = game.packs.get(entry.packId);
          const doc = await pack?.getDocument?.(entry.id);
          if (doc) itemSources.push({ key, doc: doc.toObject(), uuid: doc.uuid });
        }
        if (!itemSources.length) {
          itemSources.push({ key: "rapier", uuid: "world-fallback-rapier", doc: { name: "Rapier", type: "weapon",
            system: { equipped: false, quantity: 1, damage: { base: { number: 1, denomination: 8 } } } } });
          itemSources.push({ key: "bow", uuid: "world-fallback-longbow", doc: { name: "Longbow", type: "weapon",
            system: { equipped: false, quantity: 1, damage: { base: { number: 1, denomination: 8 } } } } });
        }
        const primary = itemSources.find(i => i.key === "rapier") ?? itemSources[0];
        const data = primary.doc;
        delete data._id;
        data.system = { ...(data.system ?? {}), equipped: false };
        data._stats = { ...(data._stats ?? {}), compendiumSource: primary.uuid };
        data.flags = { ...(data.flags ?? {}), arcanedesk: { sourceUuid: primary.uuid } };
        await actors[0].createEmbeddedDocuments("Item", [data]);
        const s = await Scene.create({
          name: label + " 场景", width: 2000, height: 1500, grid: { type: 1, size: 100, distance: 5, units: "ft" }, active: false,
          flags: { arcanedesk: { prepBenchmark: runId } },
        });
        const tokens = [];
        for (let i = 0; i < 3; i++) tokens.push((await actors[i].getTokenDocument({ x: 200 + i * 200, y: 200, actorLink: true })).toObject());
        await s.createEmbeddedDocuments("Token", tokens);
        let journalId = null;
        if (${JSON.stringify(id)} === "journal_append") {
          const journal = await JournalEntry.create({
            name: label + " 既有日志", flags: { arcanedesk: { prepBenchmark: runId } },
            pages: [{ name: "原始记录", type: "text", text: { content: "<p>原始事实</p>" } }],
          });
          journalId = journal.id;
        }
        return {
          protectedEffects, actorIds: actors.map(a => a.id), sceneId: s.id, label, newName: label + " 霜牙",
          originalSceneId: canvas.scene.id, journalId, itemSource: source,
        };
      })()`, { guard: SHARED_GUARD });
      fix.protectedEffects ??= [];
      fix.itemSource = source;
      return fix;
    },
    buildPrompt(fixture, ctx) {
      const label = ctx.label ?? fixture?.label ?? "";
      return prompt(label, fixture, ctx);
    },
    async verify(cdp, fixture, ctx) {
      const verify = verifierFor((expression, options) => cdp.evaluate(expression, { guard: SHARED_GUARD, ...options }));
      // grant_items falls back to whatever pack provided Rapier/Longbow.
      if (id === "grant_items") {
        const result = await verify(id, fixture);
        const packNote = fixture?.itemSource ?? null;
        if (packNote) result.details = { ...(result.details ?? {}), itemSource: packNote };
        return result;
      }
      return verify(id, fixture);
    },
    async cleanup(cdp, fixture) {
      return cdp.evaluate(`(async () => {
        const f = ${JSON.stringify(fixture)};
        const runId = ${JSON.stringify(fixtureRunId)};
        const s = game.scenes.get(f.sceneId);
        if (s?.flags.arcanedesk?.prepBenchmark !== runId) throw new Error("Scene ownership mismatch");
        await s.delete();
        for (const id of f.actorIds) {
          const a = game.actors.get(id);
          if (a.flags.arcanedesk?.prepBenchmark !== runId) throw new Error("Actor ownership mismatch");
          await a.delete();
        }
        const extra = game.actors.filter(a => a.name === f.newName);
        for (const a of extra) {
          if (a.type !== "npc" || !a.items.some(i => i.name === "Bite")) throw new Error("Created Actor fixture mismatch");
          await a.delete();
        }
        const created = game.journal.filter(j => j.name === f.label + " 调查记录" || j.name === f.label + " 玩家手记");
        for (const j of created) await j.delete();
        if (f.journalId) {
          const j = game.journal.get(f.journalId);
          if (j) {
            if (j.flags.arcanedesk?.prepBenchmark !== runId) throw new Error("Journal ownership mismatch");
            await j.delete();
          }
        }
        return true;
      })()`, { guard: SHARED_GUARD });
    },
  });

  const cases = [
    makeCase("create_npc",
      "Create a Wolf-sourced NPC with matching prototype token",
      { prompt: (label) => `在 dnd5e.monsters 合集中找到名字精确为 Wolf 的怪物，创建一个名为“${label} 霜牙”的 NPC，并把它的原型 Token 名称也设成“${label} 霜牙”。已有同名则不要重复创建。` }),
    makeCase("grant_items",
      "Grant Rapier and Longbow from the weapon pack, equipped, without duplicating",
      { prompt: (label, fixture) => {
        const packId = fixture?.itemSource?.rapier?.packId ?? fixture?.itemSource?.bow?.packId ?? "dnd5e.items";
        return `给“${label} 角色1”授予 ${packId} 合集的 Rapier 和 Longbow，各一件。已有同来源的物品原样跳过，不叠加数量；新授予的物品装备上。`;
      } }),
    makeCase("edit_preserves_images",
      "Rename and stat-edit an NPC while preserving every image path",
      { prompt: (label) => `把“${label} 角色1”改名为“${label} 队长”，HP 设为当前8、最大18，AC设为固定14。只修改这些字段。` }),
    makeCase("journal_create",
      "Create a private DM journal entry with HTML heading and list",
      { prompt: (label) => `创建一条名为“${label} 调查记录”的 DM 私有日志，只创建一个文字页。正文用 HTML，包含一个小标题和一个列表，记录两项事实：发现暗门、暗门通往地下室。` }),
    makeCase("journal_handout",
      "Create a player handout journal entry with HTML heading and list",
      { prompt: (label) => `创建一份名为“${label} 玩家手记”的玩家 handout，只创建一个文字页，让所有玩家可查看。正文用 HTML 标题和列表记录补给：火把、绳索。` }),
    makeCase("journal_append",
      "Append a page to an existing journal without rewriting the original",
      { prompt: (label) => `给现有日志“${label} 既有日志”追加一个名为“补充线索”的文字页，用 HTML 列表记录：银色钥匙、潮湿脚印。保留“原始记录”页及其正文，不修改其它日志。` }),
    makeCase("scene_layout",
      "Move/delete/create tokens on a non-active scene without activating it",
      { prompt: (label) => `修改非当前场景“${label} 场景”：把“${label} Token1”移到(300,400)，“${label} Token2”移到(500,400)，删除“${label} Token3”；再放两个“${label} 角色1”的Token，分别叫“新守卫A”和“新守卫B”，位置(700,400)和(900,400)。不切换或激活场景。` }),
    makeCase("conditions",
      "Apply prone + poisoned to two actors while leaving the third and unrelated effects untouched",
      { prompt: (label) => `给世界角色“${label} 角色1”和“${label} 角色2”都加上倒地和中毒状态，不影响“${label} 角色3”。` }),
    makeCase("upload_image",
      "Replace portrait + prototype + placed token image with a local file",
      { prompt: (label, fixture, ctx) => {
        const localImage = ctx.imagePath ?? path.join(ctx.trialDir ?? "", "benchmark20260508180804.jpg");
        return `把世界角色“${label} 角色1”的头像、原型 Token 和所有已放置 Token 图片换成本地文件 ${localImage}。不要改变 Token 名称、位置、尺寸，也不要影响其他角色。`;
      } }),
  ];

  return defineSuite({
    name: "prep-core",
    description: "Self-contained prep world cases with independent world-state verification",
    cases,
    metadata: { imageFile: asset, imageSha256: hash, runId },
  });
}

/** Built-in suite registry. Each entry is a factory `() => suite`. */
export const BUILTIN_SUITES = Object.freeze({
  "prep-core": () => createPrepCoreSuite(),
});
