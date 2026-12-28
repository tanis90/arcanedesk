// Suite 5: 离线静态架构守卫。
// 这是 zero-LLM 的静态回归网：只读文件系统，不发网络请求，防止已修复的
// 事实错误（旧版备团/战斗模式切换话术、不受支持的 Mermaid 类型、过期路由盲区、
// 断链）在任何 skill 文案重构中静默回流。
import assert from "node:assert/strict";
import { spawnSync } from "node:child_process";
import { cpSync, existsSync, mkdtempSync, readdirSync, readFileSync, rmSync, statSync, writeFileSync } from "node:fs";
import os from "node:os";
import path from "node:path";
import test from "node:test";
import { fileURLToPath } from "node:url";
import { compileTarget, diffTarget, loadTargetManifest } from "../../../scripts/build-unified-skills.mjs";

const desktopRoot = path.resolve(path.dirname(fileURLToPath(import.meta.url)), "..");
const repoRoot = path.resolve(desktopRoot, "..", "..");

const desktopSkillsRoot = path.join(desktopRoot, "skills", "prep");
const cliSkillsRoot = path.join(repoRoot, "packages", "fvtt-cli", "skills");
const cliHubRoot = path.join(repoRoot, "packages", "fvtt-cli", "skill-hub");
const arcaneCliEntryRoot = path.join(repoRoot, "skills", "arcanedesk-cli");
const unifiedPromptPath = path.join(desktopRoot, "system-prompts", "unified.md");

function walkFiles(root, predicate) {
  const out = [];
  const visit = (dir) => {
    for (const entry of readdirSync(dir, { withFileTypes: true })) {
      const absolute = path.join(dir, entry.name);
      if (entry.isDirectory()) visit(absolute);
      else if (entry.isFile() && predicate(absolute)) out.push(absolute);
    }
  };
  visit(root);
  return out.sort();
}

function markdownFiles(root) {
  return walkFiles(root, (file) => file.toLowerCase().endsWith(".md"));
}

function relative(file) {
  return path.relative(repoRoot, file).split(path.sep).join("/");
}

function read(file) {
  return readFileSync(file, "utf8").replace(/^\uFEFF/, "");
}

function parseFrontmatter(text) {
  const match = /^---\r?\n([\s\S]*?)\r?\n---(?:\r?\n|$)/.exec(text);
  if (!match) return null;
  const fields = new Map();
  for (const line of match[1].split(/\r?\n/)) {
    if (line.length === 0 || /^\s/.test(line) || line.startsWith("#")) continue;
    const pair = /^([A-Za-z0-9_-]+)\s*:\s*(.*?)\s*$/.exec(line);
    if (!pair) continue;
    const raw = pair[2];
    const unquoted =
      raw.length >= 2 &&
      ((raw.startsWith('"') && raw.endsWith('"')) || (raw.startsWith("'") && raw.endsWith("'")));
    fields.set(pair[1], unquoted ? raw.slice(1, -1) : raw);
  }
  return fields;
}

const MODE_SWITCH_TERMS = [
  "切到备团模式",
  "切换到备团模式",
  "切回备团模式",
  "切到战斗模式",
  "切换到战斗模式",
  "切回战斗模式",
  "备团模式可用",
  "跑团/战斗模式没有",
];

function skillCorpora() {
  return [
    { label: "desktop skills", root: desktopSkillsRoot, files: markdownFiles(desktopSkillsRoot) },
    { label: "cli skills", root: cliSkillsRoot, files: markdownFiles(cliSkillsRoot) },
    { label: "arcanedesk-cli entry", root: arcaneCliEntryRoot, files: markdownFiles(arcaneCliEntryRoot) },
  ];
}

test("no obsolete 'switch between prep and combat mode' instructions remain in any skill text", () => {
  const hits = [];
  for (const corpus of skillCorpora()) {
    for (const file of corpus.files) {
      const text = read(file);
      for (const term of MODE_SWITCH_TERMS) {
        if (text.includes(term)) hits.push(`${relative(file)}: contains "${term}"`);
      }
    }
  }
  assert.deepEqual(hits, [], `obsolete mode-switch instructions found:\n${hits.join("\n")}`);
});

test("desktop skill diagrams never recommend the unsupported Mermaid 'mindmap' type", () => {
  const hits = [];
  for (const file of markdownFiles(desktopSkillsRoot)) {
    const text = read(file);
    const lines = text.split(/\r?\n/);
    lines.forEach((line, index) => {
      if (/`mindmap`|\bmindmap\b/.test(line)) {
        hits.push(`${relative(file)}:${index + 1}: ${line.trim()}`);
      }
    });
  }
  assert.deepEqual(hits, [], `unsupported mindmap recommendation found:\n${hits.join("\n")}`);
});

test("every arcane-* skill referenced by the unified system prompt exists with a non-empty SKILL.md", () => {
  const prompt = read(unifiedPromptPath);
  const referenced = new Set(prompt.match(/\barcane-[a-z0-9-]+/g) ?? []);
  assert.ok(referenced.size >= 5, `expected unified.md to reference arcane-* skills, saw ${referenced.size}`);
  const missing = [];
  for (const name of [...referenced].sort()) {
    const dir = path.join(desktopSkillsRoot, name);
    const skillFile = path.join(dir, "SKILL.md");
    if (!existsSync(dir) || !statSync(dir).isDirectory()) {
      missing.push(`${name}: directory missing under apps/desktop/skills/prep/`);
      continue;
    }
    if (!existsSync(skillFile)) {
      missing.push(`${name}: SKILL.md missing`);
      continue;
    }
    const body = read(skillFile).trim();
    if (body.length === 0) missing.push(`${name}: SKILL.md is empty`);
  }
  assert.deepEqual(missing, [], `unified.md references unknown/empty skills:\n${missing.join("\n")}`);
});

test("router domain skills exist with valid frontmatter and document Standard Foundry dual-profile support", () => {
  const routerPath = path.join(arcaneCliEntryRoot, "router.md");
  const router = read(routerPath);
  const referenced = new Set(router.match(/`(arcane-cli-[a-z0-9-]+)`/g)?.map((m) => m.slice(1, -1)) ?? []);
  assert.ok(referenced.size >= 5, `router.md should route to the CLI domain skills, saw ${referenced.size}`);

  const problems = [];
  for (const name of [...referenced].sort()) {
    const skillFile = path.join(cliSkillsRoot, name, "SKILL.md");
    if (!existsSync(skillFile)) {
      problems.push(`${name}: missing packages/fvtt-cli/skills/${name}/SKILL.md`);
      continue;
    }
    const fields = parseFrontmatter(read(skillFile));
    if (!fields) {
      problems.push(`${name}: missing YAML frontmatter`);
      continue;
    }
    const fieldName = fields.get("name");
    const description = fields.get("description");
    const requiresCli = fields.get("requires-cli");
    if (fieldName !== name) problems.push(`${name}: frontmatter name is ${JSON.stringify(fieldName)}`);
    if (!description || description.trim().length === 0) problems.push(`${name}: empty description`);
    if (!requiresCli || !/^>=\d+\.\d+\.\d+$/.test(requiresCli)) {
      problems.push(`${name}: invalid requires-cli ${JSON.stringify(requiresCli)}`);
    }
  }
  assert.deepEqual(problems, [], `router domain skill frontmatter problems:\n${problems.join("\n")}`);

  for (const doc of [routerPath, path.join(cliSkillsRoot, "arcane-cli-actor", "SKILL.md"), path.join(cliSkillsRoot, "arcane-cli-live-play", "SKILL.md")]) {
    const text = read(doc);
    assert.match(text, /foundry/i, `${relative(doc)} must mention foundry profile`);
    assert.match(text, /\/game/, `${relative(doc)} must mention the /game page`);
    assert.match(text, /mtcompat/, `${relative(doc)} must mention mtcompat profile`);
  }

  // mtcompat-only 边界必须在路由与场景技能中写清楚，不能把 scene-import/navigate 说成双档可用。
  const sceneEncounter = read(path.join(cliSkillsRoot, "arcane-cli-scene-encounter", "SKILL.md"));
  assert.match(sceneEncounter, /scene-import[^\n]*mtcompat|mtcompat-only[^\n]*scene-import|仅\s*`mtcompat`/);
  const sharedDoc = read(path.join(cliSkillsRoot, "arcane-cli-shared", "SKILL.md"));
  assert.match(sharedDoc, /scene-import[^\n]*mtcompat|mtcompat-only[^\n]*scene-import|`scene-import`[^\n]*仅\s*`mtcompat`/);
  const livePlay = read(path.join(cliSkillsRoot, "arcane-cli-live-play", "SKILL.md"));
  assert.doesNotMatch(livePlay, /所有命令都在受信\s*`?play\.html`?\s*上执行/);
});

test("hub router and arcane-cli-shared document both profiles and the arcanedesk-cli command name", () => {
  const hubRouter = read(path.join(cliHubRoot, "arcane-fvtt-router", "SKILL.md"));
  for (const needle of ["/game", "profile=foundry", "mtcompat", "arcanedesk-cli", "arcane-cli-actor", "arcane-cli-live-play", "arcane-cli-mt-campaigns", "arcane-cli-mt-packs", "arcane-cli-fvtt-ops"]) {
    assert.ok(hubRouter.includes(needle), `hub router missing ${needle}`);
  }
  const shared = read(path.join(cliSkillsRoot, "arcane-cli-shared", "SKILL.md"));
  for (const needle of ["/game", "profile=foundry", "mtcompat", "arcanedesk-cli"]) {
    assert.ok(shared.includes(needle), `arcane-cli-shared missing ${needle}`);
  }
  // 领域命令示例以 arcanedesk-cli 为主。
  for (const skill of ["arcane-cli-actor", "arcane-cli-live-play"]) {
    const text = read(path.join(cliSkillsRoot, skill, "SKILL.md"));
    assert.match(text, /^arcanedesk-cli (content-search|static-context)/m, `${skill} must use arcanedesk-cli in examples`);
    assert.doesNotMatch(text, /^arcane-fvtt /m, `${skill} must not use the legacy alias as the primary command`);
  }
});

test("unified skill sources stay in sync with compiled targets (build-unified-skills.mjs --check)", () => {
  const result = spawnSync(process.execPath, [path.join(repoRoot, "scripts", "build-unified-skills.mjs"), "--check"], {
    cwd: repoRoot,
    encoding: "utf8",
  });
  assert.equal(result.status, 0, `unified skills drift detected:\n${result.stdout}\n${result.stderr}`);
});

test("desktop arcane-fvtt-mods/scripts/fvtt-mods.mjs is byte-identical to single-source asset and guarded by build-unified-skills.mjs --check", (t) => {
  const canonicalAsset = path.join(repoRoot, "skills-src", "domains", "cli-fvtt-ops", "assets", "scripts", "fvtt-mods.mjs");
  const desktopCopy = path.join(desktopSkillsRoot, "arcane-fvtt-mods", "scripts", "fvtt-mods.mjs");
  assert.equal(existsSync(canonicalAsset), true, "canonical skills-src fvtt-mods.mjs must exist");
  assert.equal(existsSync(desktopCopy), true, "desktop arcane-fvtt-mods/scripts/fvtt-mods.mjs must exist");
  const canonicalBytes = readFileSync(canonicalAsset);
  const desktopBytes = readFileSync(desktopCopy);
  assert.equal(canonicalBytes.equals(desktopBytes), true, "desktop fvtt-mods.mjs drifted from skills-src asset");

  const manifest = loadTargetManifest("desktop");
  const compiled = compileTarget("desktop", manifest);
  assert.equal(compiled.files.has("arcane-fvtt-mods/scripts/fvtt-mods.mjs"), true);
  assert.equal(compiled.files.get("arcane-fvtt-mods/scripts/fvtt-mods.mjs").equals(canonicalBytes), true);
  // Ensure cli-fvtt-ops SKILL.md was NOT merged into desktop arcane-fvtt-mods/SKILL.md.
  assert.equal(
    compiled.files.get("arcane-fvtt-mods/SKILL.md").toString("utf8").includes("name: arcane-cli-fvtt-ops"),
    false,
  );

  // Verify `--check --target desktop` succeeds on the in-sync tree.
  const checkDesktop = spawnSync(
    process.execPath,
    [path.join(repoRoot, "scripts", "build-unified-skills.mjs"), "--check", "--target", "desktop"],
    { cwd: repoRoot, encoding: "utf8" },
  );
  assert.equal(checkDesktop.status, 0, `--check --target desktop failed:\n${checkDesktop.stdout}\n${checkDesktop.stderr}`);

  // Prove drift detection catches BOTH modified and deleted fvtt-mods.mjs in an isolated sandbox
  // while ignoring unmanaged vendored files (mod-manager.mjs, archive-zip.mjs).
  const sandbox = mkdtempSync(path.join(os.tmpdir(), "arcane-unified-skills-"));
  t.after(() => rmSync(sandbox, { recursive: true, force: true }));
  cpSync(desktopSkillsRoot, sandbox, {
    recursive: true,
    filter: (src) => !src.includes(`${path.sep}node_modules`),
  });
  // Baseline sandbox (includes unmanaged mod-manager.mjs & archive-zip.mjs) has zero drift:
  const cleanDiff = diffTarget("desktop", manifest, sandbox);
  assert.deepEqual({ added: cleanDiff.added, changed: cleanDiff.changed, removed: cleanDiff.removed }, {
    added: [],
    changed: [],
    removed: [],
  });

  // Modifying fvtt-mods.mjs triggers `changed`:
  const sandboxScript = path.join(sandbox, "arcane-fvtt-mods", "scripts", "fvtt-mods.mjs");
  writeFileSync(sandboxScript, "// drifted\n");
  const modifiedDiff = diffTarget("desktop", manifest, sandbox);
  assert.deepEqual(modifiedDiff.changed, ["arcane-fvtt-mods/scripts/fvtt-mods.mjs"]);

  // Deleting fvtt-mods.mjs triggers `added`:
  rmSync(sandboxScript);
  const deletedDiff = diffTarget("desktop", manifest, sandbox);
  assert.deepEqual(deletedDiff.added, ["arcane-fvtt-mods/scripts/fvtt-mods.mjs"]);
});

test("new orthogonal desktop and CLI skills exist; retired skill directories are gone", () => {
  for (const name of [
    "arcane-actor", "arcane-item-update", "arcane-journal-update", "arcane-scene-encounter",
    "arcane-live-play", "arcane-builder-source-attach", "arcane-mt-campaigns", "arcane-mt-packs",
    "arcane-fvtt-ops", "arcane-fvtt-mods", "arcane-fvtt-setup", "arcane-compendium-discovery",
    "arcane-file-reader", "arcane-module-reader", "arcane-module-style-marking", "arcane-module-to-fvtt",
  ]) {
    assert.ok(existsSync(path.join(desktopSkillsRoot, name, "SKILL.md")), `missing desktop skill ${name}`);
  }
  for (const retired of [
    "arcane-content-catalog", "arcane-actor-update", "arcane-scene-import", "arcane-mt-lobby",
    "arcane-world-create", "arcane-world-import", "arcane-dnd5e-rules",
  ]) {
    assert.equal(existsSync(path.join(desktopSkillsRoot, retired)), false, `retired desktop skill still present: ${retired}`);
  }
  for (const name of [
    "arcane-cli-shared", "arcane-cli-actor", "arcane-cli-item-journal", "arcane-cli-scene-encounter",
    "arcane-cli-live-play", "arcane-cli-mt-campaigns", "arcane-cli-mt-packs", "arcane-cli-fvtt-ops",
    "arcane-cli-troubleshooting",
  ]) {
    assert.ok(existsSync(path.join(cliSkillsRoot, name, "SKILL.md")), `missing CLI skill ${name}`);
  }
  for (const retired of [
    "arcane-cli-mtcompat-lobby", "arcane-cli-mtcompat-packs", "arcane-cli-mtcompat-play", "arcane-cli-mtcompat-prep",
  ]) {
    assert.equal(existsSync(path.join(cliSkillsRoot, retired)), false, `retired CLI skill still present: ${retired}`);
  }
  assert.equal(JSON.parse(read(path.join(desktopSkillsRoot, "bundle.json"))).revision, 71);
  assert.equal(JSON.parse(read(path.join(cliSkillsRoot, "bundle.json"))).revision, 5);
});

test("relative markdown links inside desktop and CLI SKILL.md files resolve to existing files", () => {
  const skillFiles = [
    ...walkFiles(desktopSkillsRoot, (file) => path.basename(file) === "SKILL.md"),
    ...walkFiles(cliSkillsRoot, (file) => path.basename(file) === "SKILL.md"),
    ...walkFiles(cliHubRoot, (file) => path.basename(file) === "SKILL.md"),
    ...markdownFiles(arcaneCliEntryRoot),
  ];
  const broken = [];
  for (const file of skillFiles) {
    const text = read(file);
    const links = text.matchAll(/!?(?:\[[^\]]*\])\(([^)]+)\)/g);
    for (const match of links) {
      const original = match[1].trim();
      const target = original.replace(/^<|>$/g, "").split("#", 1)[0].trim();
      if (!target) continue;
      if (/^(?:https?:|mailto:|#)/i.test(target)) continue;
      let decoded;
      try {
        decoded = decodeURIComponent(target);
      } catch {
        broken.push(`${relative(file)}: malformed link encoding: ${original}`);
        continue;
      }
      const absolute = path.resolve(path.dirname(file), decoded);
      if (!existsSync(absolute)) broken.push(`${relative(file)}: missing link target ${original}`);
    }
  }
  assert.deepEqual(broken, [], `broken relative markdown links:\n${broken.join("\n")}`);
});

test("compiled CLI skills enforce top-ordering: cli-* domain first, commands in lines 1..60, file flags in lines 1..120", () => {
  const cliManifest = JSON.parse(read(path.join(repoRoot, "skills-src", "targets", "cli", "manifest.json")));
  const violations = [];
  for (const entry of cliManifest.skills) {
    if (Array.isArray(entry.domains) && entry.domains.length > 1 && !String(entry.domains[0]).startsWith("cli-")) {
      violations.push(`${entry.name}: manifest domains[0] must start with "cli-" (got "${entry.domains[0]}")`);
    }
    if (entry.name === "arcane-cli-fvtt-ops") continue;
    const lines = read(path.join(cliSkillsRoot, entry.name, "SKILL.md")).split(/\r?\n/);
    if (!/\barcanedesk-cli\s+[a-z0-9-]+/.test(lines.slice(0, 60).join("\n"))) {
      violations.push(`${entry.name}: missing "arcanedesk-cli <subcommand>" within lines 1..60`);
    }
    if (!/--(?:json-file|script-file)\b/.test(lines.slice(0, 120).join("\n"))) {
      violations.push(`${entry.name}: missing "--json-file" or "--script-file" within lines 1..120`);
    }
  }
  assert.deepEqual(violations, [], `CLI top-ordering budget violations:\n${violations.join("\n")}`);
});

test("skills-src contains zero bespoke arcane-bench task proper nouns (anti-overfitting guard)", () => {
  const skillsSrcRoot = path.join(repoRoot, "skills-src");
  const bespokeBenchNouns = [
    "学者法袍", "腐心古树", "缠根藤蔓", "护木反击", "铸星武士", "星辉覆甲",
    "灰塔学徒", "守钟人", "钟铭拓片", "钟楼地下墓穴", "林间伏击点", "巡逻小队长",
    "林地伪装祝福", "石廊酒馆", "噬脑怪", "塔莎狂笑术", "保全生命", "cleric-life-2024",
    "沉船战规则裁定速查",
  ];
  const pattern = new RegExp(bespokeBenchNouns.join("|"));
  const leaks = [];
  for (const file of walkFiles(skillsSrcRoot, (f) => /\.(?:md|json)$/i.test(f))) {
    const lines = read(file).split(/\r?\n/);
    lines.forEach((line, idx) => {
      const m = pattern.exec(line);
      if (m) leaks.push(`${relative(file)}:${idx + 1} leaked benchmark noun "${m[0]}"`);
    });
  }
  assert.deepEqual(leaks, [], `benchmark overfitting nouns found in skills-src:\n${leaks.join("\n")}`);
});
