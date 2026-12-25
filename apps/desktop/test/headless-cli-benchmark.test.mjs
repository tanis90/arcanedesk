import test from "node:test";
import assert from "node:assert/strict";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { spawnSync } from "node:child_process";
import { createRequire } from "node:module";
import { fileURLToPath } from "node:url";

import {
  buildAgentEnvironment,
  buildPlan,
  createCliShim,
  extractCliCommands,
  normalizeOptions,
  parseArgs,
  redactReportValue,
  resolveCliBinary,
  resolveSkillsSources,
  runCliCommandSync,
  stageSkillsInto,
  sha256File,
} from "./headless-cli-benchmark.mjs";

const require = createRequire(import.meta.url);
const __dirname = path.dirname(fileURLToPath(import.meta.url));
const LAUNCHER = path.join(__dirname, "headless-cli-benchmark.mjs");
const WORKER = require("./fixtures/headless-cli-eval.cjs");
const REPO_ROOT = path.resolve(__dirname, "..", "..", "..");
const CLI_JS = path.join(REPO_ROOT, "packages", "fvtt-cli", "dist", "cli.js");

function tmpDir(prefix) {
  return fs.mkdtempSync(path.join(os.tmpdir(), prefix));
}

function runLauncher(args) {
  return spawnSync(process.execPath, [LAUNCHER, ...args], { cwd: REPO_ROOT, encoding: "utf8", timeout: 30_000 });
}

test("--help prints usage and exits 0 without a profile", () => {
  const result = runLauncher(["--help"]);
  assert.equal(result.status, 0, result.stderr);
  assert.match(result.stdout, /--dry-run/);
  assert.match(result.stdout, /--qa-root/);
  assert.match(result.stdout, /arcanedesk-cli/);
  assert.match(result.stdout, /arcane\.dual-bench\.v1/);
});

test("--dry-run prints an arcanedesk dual-bench plan with track=cli and input hashes", () => {
  const result = runLauncher(["--dry-run", "--cases=create_npc,grant_items", "--thinking=medium"]);
  assert.equal(result.status, 0, result.stderr);
  const plan = JSON.parse(result.stdout);
  assert.equal(plan.schema, "arcane.dual-bench.v1");
  assert.equal(plan.track, "cli");
  assert.equal(plan.status, "dry_run");
  assert.deepEqual(plan.experiment.cases, ["create_npc", "grant_items"]);
  assert.deepEqual(plan.experiment.arms, ["candidate"]);
  assert.equal(plan.experiment.samplesPerCase, 1);
  assert.equal(plan.experiment.taskTimeoutMs, 180000);
  assert.equal(plan.experiment.experienceTargetMs, 120000);
  assert.equal(plan.model.thinking, "medium");
  assert.equal(plan.target.cdpPort, 9230);
  assert.equal(plan.target.url, "http://127.0.0.1:30000/game");
  assert.equal(plan.target.profile, "foundry");
  assert.equal(plan.experiment.inputs.cli.candidate.path, CLI_JS);
  assert.equal(plan.experiment.inputs.cli.candidate.sha256, sha256File(CLI_JS));
  assert.equal(plan.plan.cliKind, fs.existsSync(CLI_JS) ? "build" : "source");
  assert.ok(plan.experiment.inputs.skills.candidate.dirs.includes("arcanedesk-cli"));
  assert.ok(plan.experiment.inputs.skills.candidate.dirs.includes("arcane-cli-shared"));
  assert.match(plan.experiment.inputs.skills.candidate.sha256, /^[0-9a-f]{64}$/);
  assert.equal(plan.experiment.inputs.image.sha256, "b95e5064ce3d221ff17615e9caeea76ff285a87d25da9d6d7dfec27f1ace6785");
  assert.equal(plan.plan.expectedTrials, 2);
  assert.deepEqual(plan.plan.environment, {
    ARCANE_FVTT_CDP_PORT: "9230",
    ARCANE_FVTT_TARGET_URL: "http://127.0.0.1:30000/game",
  });
  assert.equal(plan.trials.length, 0);
});

test("--dry-run supports paired A/B ablation flags and reports both arms", () => {
  const dir = tmpDir("cli-ab-");
  try {
    const baselineCli = path.join(dir, "baseline-cli.cjs");
    fs.writeFileSync(baselineCli, "console.log('baseline');\n");
    const baselineSkills = path.join(dir, "baseline-skills");
    fs.mkdirSync(path.join(baselineSkills, "arcanedesk-cli"), { recursive: true });
    fs.writeFileSync(path.join(baselineSkills, "arcanedesk-cli", "SKILL.md"), "---\nname: arcanedesk-cli\ndescription: baseline\n---\n");
    const result = runLauncher([
      "--dry-run",
      `--baseline-cli-bin=${baselineCli}`,
      `--baseline-skills-dir=${baselineSkills}`,
      "--cases=create_npc",
      "--samples=2",
    ]);
    assert.equal(result.status, 0, result.stderr);
    const plan = JSON.parse(result.stdout);
    assert.deepEqual(plan.experiment.arms, ["baseline", "candidate"]);
    assert.equal(plan.experiment.abMode, true);
    assert.equal(plan.experiment.inputs.cli.baseline.path, baselineCli);
    assert.equal(plan.experiment.inputs.cli.baseline.sha256, sha256File(baselineCli));
    assert.deepEqual(plan.experiment.inputs.skills.baseline.dirs, ["arcanedesk-cli"]);
    assert.equal(plan.plan.expectedTrials, 4);
    assert.match(plan.experiment.pairing, /interleaved/);
  } finally {
    fs.rmSync(dir, { recursive: true, force: true });
  }
});

test("--dry-run validates --qa-root provider metadata without decrypting secrets", async () => {
  const dir = tmpDir("cli-qa-");
  try {
    fs.mkdirSync(path.join(dir, "config"), { recursive: true });
    fs.writeFileSync(path.join(dir, "Local State"), JSON.stringify({ os_crypt: { encrypted_key: "encrypted" } }));
    fs.writeFileSync(path.join(dir, "config", "providers.json"), JSON.stringify({
      providers: [{
        id: "qa-provider", name: "QA", baseUrl: "https://api.example.com/v1", api: "openai-completions",
        apiKeyProtected: { scheme: "electron-safe-storage-v1", data: "ZHVtbXk=" },
        models: [{ id: "qa-model", reasoning: true }],
      }],
      selectedModel: { providerId: "qa-provider", modelId: "qa-model" },
    }));
    const plan = await buildPlan(normalizeOptions(parseArgs(["--dry-run", `--qa-root=${dir}`, "--thinking=low", "--cases=create_npc"])));
    assert.equal(plan.errors.length, 0);
    assert.equal(plan.report.model.providerId, "qa-provider");
    assert.equal(plan.report.model.modelId, "qa-model");
    assert.equal(plan.report.model.baseUrl, "https://api.example.com/v1");
    assert.equal(plan.report.model.thinking, "low");
    assert.equal(plan.report.experiment.profileStatus, "ok");
    assert.equal(plan.report.experiment.out, path.join(dir, `${plan.report.runId}.json`));
    // The protected ciphertext is never echoed into the plan.
    assert.ok(!JSON.stringify(plan.report).includes("ZHVtbXk="));
  } finally {
    fs.rmSync(dir, { recursive: true, force: true });
  }
});

test("--dry-run fails when qa-root lacks config or Local State", async () => {
  const dir = tmpDir("cli-qa-bad-");
  try {
    fs.mkdirSync(path.join(dir, "config"), { recursive: true });
    fs.writeFileSync(path.join(dir, "config", "providers.json"), JSON.stringify({
      providers: [{ id: "p", baseUrl: "https://x.test/v1", apiKeyProtected: { scheme: "electron-safe-storage-v1", data: "AA==" }, models: [{ id: "m" }] }],
    }));
    const plan = await buildPlan(normalizeOptions(parseArgs(["--dry-run", `--qa-root=${dir}`, "--cases=create_npc"])));
    assert.ok(plan.errors.some((e) => /Local State/.test(e)), JSON.stringify(plan.errors));
  } finally {
    fs.rmSync(dir, { recursive: true, force: true });
  }
});

test("parseArgs / normalizeOptions reject invalid values", () => {
  const opts = parseArgs(["--qa-root=foo", "--cdp-port", "9333", "--thinking=HIGH", "--cases=a, b ,,a", "--samples=2", "--dry-run"]);
  assert.equal(opts.dryRun, true);
  const normalized = normalizeOptions(opts);
  assert.equal(normalized.cdpPort, 9333);
  assert.equal(normalized.thinking, "high");
  assert.deepEqual(normalized.cases, ["a", "b"]);
  assert.equal(normalized.samples, 2);
  assert.throws(() => normalizeOptions(parseArgs(["--thinking=extreme"])), /Invalid --thinking/);
  assert.throws(() => normalizeOptions(parseArgs(["--cdp-port=0"])), /Invalid --cdp-port/);
  assert.throws(() => normalizeOptions(parseArgs(["--samples=0"])), /Invalid --samples/);
  assert.throws(() => normalizeOptions(parseArgs(["--task-timeout-ms=10"])), /Invalid --task-timeout-ms/);
  assert.throws(() => normalizeOptions(parseArgs(["--target-url=ftp://x"])), /Invalid --target-url/);
  assert.throws(() => parseArgs(["--nope"])), /Unknown option/;
  assert.throws(() => parseArgs(["positional"]), /Unexpected positional/);
});

test(".bin shims are created for arcanedesk-cli and arcane-fvtt and execute on Windows/POSIX", () => {
  const ws = tmpDir("cli-shim-");
  try {
    const { binDir, files } = createCliShim({ workspace: ws, cliBin: CLI_JS });
    const names = files.map((f) => path.basename(f)).sort();
    if (process.platform === "win32") {
      assert.deepEqual(names, [
        "arcane-fvtt", "arcane-fvtt.cmd", "arcane-fvtt.ps1",
        "arcanedesk-cli", "arcanedesk-cli.cmd", "arcanedesk-cli.ps1",
      ]);
      const cmd = fs.readFileSync(path.join(binDir, "arcanedesk-cli.cmd"), "utf8");
      assert.ok(cmd.startsWith("@echo off\r\n"));
      assert.ok(cmd.includes(`"${CLI_JS}" %*`));
    } else {
      assert.deepEqual(names, ["arcane-fvtt", "arcanedesk-cli"]);
    }
    const sh = fs.readFileSync(path.join(binDir, "arcane-fvtt"), "utf8");
    assert.ok(sh.startsWith("#!/bin/sh\n"));
    assert.ok(sh.includes("$@"));

    // Execute the real shim: it must invoke the CLI and return its version.
    const env = buildAgentEnvironment({ baseEnv: process.env, binDir, cdpPort: 9230, targetUrl: "http://127.0.0.1:30000/game" });
    assert.equal(env.PATH.split(path.delimiter)[0], binDir);
    assert.equal(env.ARCANE_FVTT_CDP_PORT, "9230");
    assert.equal(env.ARCANE_FVTT_TARGET_URL, "http://127.0.0.1:30000/game");
    const command = process.platform === "win32" ? path.join(binDir, "arcanedesk-cli.cmd") : path.join(binDir, "arcanedesk-cli");
    const result = runCliCommandSync(command, ["--version"], { env });
    assert.equal(result.status, 0, `${result.stdout}\n${result.stderr}`);
    assert.match(result.stdout, /\d+\.\d+\.\d+/);
    const alias = process.platform === "win32" ? path.join(binDir, "arcane-fvtt.cmd") : path.join(binDir, "arcane-fvtt");
    const aliasResult = runCliCommandSync(alias, ["--version"], { env });
    assert.equal(aliasResult.status, 0, aliasResult.stderr);
    assert.match(aliasResult.stdout, /\d+\.\d+\.\d+/);
  } finally {
    fs.rmSync(ws, { recursive: true, force: true });
  }
});

test(".agents/skills staging copies the default CLI skills and hashes them", () => {
  const ws = tmpDir("cli-skills-");
  try {
    const { sources } = resolveSkillsSources({});
    assert.ok(sources.some((s) => s.name === "arcanedesk-cli"));
    assert.ok(sources.some((s) => s.name === "arcane-cli-shared"));
    assert.ok(sources.some((s) => s.name === "arcane-cli-actor"));
    assert.ok(sources.some((s) => s.name === "arcane-cli-scene-encounter"));
    assert.ok(sources.some((s) => s.name === "arcane-cli-fvtt-ops"));
    const staged = stageSkillsInto({ sources, workspace: ws });
    assert.equal(staged.targetRoot, path.join(ws, ".agents", "skills"));
    for (const source of sources) {
      assert.ok(fs.existsSync(path.join(staged.targetRoot, source.name, "SKILL.md")), `${source.name}/SKILL.md missing`);
    }
    const mainSkill = staged.staged.find((f) => f.path === ".agents/skills/arcanedesk-cli/SKILL.md");
    assert.ok(mainSkill, "arcanedesk-cli/SKILL.md must be staged");
    assert.equal(mainSkill.sha256, sha256File(path.join(REPO_ROOT, "skills", "arcanedesk-cli", "SKILL.md")));
    assert.ok(staged.staged.some((f) => f.path === ".agents/skills/arcanedesk-cli/router.md"));
    // Custom --skills-dir override.
    const custom = tmpDir("cli-custom-skills-");
    try {
      fs.mkdirSync(path.join(custom, "my-skill"), { recursive: true });
      fs.writeFileSync(path.join(custom, "my-skill", "SKILL.md"), "---\nname: my-skill\ndescription: test\n---\nbody\n");
      const override = resolveSkillsSources({ skillsDir: custom });
      assert.deepEqual(override.sources.map((s) => s.name), ["my-skill"]);
      const ws2 = tmpDir("cli-skills2-");
      try {
        const staged2 = stageSkillsInto({ sources: override.sources, workspace: ws2 });
        assert.deepEqual(staged2.staged, [{ name: "my-skill", path: ".agents/skills/my-skill/SKILL.md", sha256: sha256File(path.join(custom, "my-skill", "SKILL.md")) }]);
      } finally { fs.rmSync(ws2, { recursive: true, force: true }); }
    } finally { fs.rmSync(custom, { recursive: true, force: true }); }

    // Worker helper produces the same skill set.
    const workerNames = WORKER.listRepoDefaultSkills().map((s) => s.name);
    assert.deepEqual(workerNames, sources.map((s) => s.name));
  } finally {
    fs.rmSync(ws, { recursive: true, force: true });
  }
});

test("extractCliCommands pulls CLI invocations out of shell tool calls", () => {
  const commands = extractCliCommands([
    "Get-ChildItem",
    "arcanedesk-cli --version",
    "PS C:\\ws> arcanedesk-cli actor create --name \"测试\" --type npc 2>&1",
    "$env:ARCANE_FVTT_CDP_PORT=9230; arcanedesk-cli --json actor list",
    ".\\.bin\\arcanedesk-cli --json actor get --id abc",
    "arcane-fvtt actor update --id abc --patch '{\"hp\":8}' | Select-Object -First 20",
    "echo hello && arcanedesk-cli.cmd world status",
    "node packages/fvtt-cli/dist/cli.js --version",
    "some-command --mention arcanedesk-cli-labs",
    "curl https://example.com",
  ].join("\n"));
  assert.deepEqual(commands, [
    "arcanedesk-cli --version",
    "arcanedesk-cli actor create --name \"测试\" --type npc",
    "arcanedesk-cli --json actor list",
    ".\\.bin\\arcanedesk-cli --json actor get --id abc",
    "arcane-fvtt actor update --id abc --patch '{\"hp\":8}'",
    "arcanedesk-cli.cmd world status",
  ]);
  assert.deepEqual(extractCliCommands(""), []);
  assert.deepEqual(extractCliCommands(null), []);
});

test("worker fallback trace recorder captures CLI commands, skill reads and tool-call metrics", () => {
  const dir = tmpDir("cli-trace-");
  try {
    const tracePath = path.join(dir, "agent-trace.jsonl");
    const recorder = WORKER.createFallbackTraceRecorder({ tracePath });
    const listeners = [];
    const fakeSession = { subscribe: (fn) => { listeners.push(fn); return () => { listeners.length = 0; }; } };
    const unsubscribe = recorder.attach(fakeSession);
    const emit = (event) => { for (const fn of listeners) fn(event); };
    emit({ type: "agent_start" });
    emit({ type: "tool_execution_start", toolCallId: "t1", toolName: "read", args: { path: "C:\\ws\\.agents\\skills\\arcanedesk-cli\\SKILL.md" } });
    emit({ type: "tool_execution_end", toolCallId: "t1", toolName: "read", isError: false, result: { content: [{ type: "text", text: "skill body" }] } });
    const fakeKey = ["sk", "abcdefghijklmnopqrstuvwx"].join("-");
    emit({ type: "tool_execution_start", toolCallId: "t2", toolName: "powershell", args: { command: `arcanedesk-cli --json actor create --name X ${fakeKey}` } });
    emit({ type: "tool_execution_end", toolCallId: "t2", toolName: "powershell", isError: true, result: { details: { status: "indeterminate" }, content: [] } });
    emit({ type: "message_end", message: { role: "assistant", usage: { input: 100, cacheRead: 40, output: 20, reasoning: 5 }, stopReason: "stop" } });
    emit({ type: "agent_end" });
    unsubscribe();
    const summary = recorder.summary({ ms: 1234 });
    assert.equal(summary.track, "cli");
    assert.equal(summary.turns, 1);
    assert.deepEqual(summary.skillReads, ["C:/ws/.agents/skills/arcanedesk-cli/SKILL.md"]);
    assert.equal(summary.cliCommands.length, 1);
    assert.ok(summary.cliCommands[0].startsWith("arcanedesk-cli --json actor create --name X"));
    assert.ok(!summary.cliCommands[0].includes(fakeKey), "secret must be redacted in recorded commands");
    assert.equal(summary.toolCalls.length, 2);
    assert.equal(summary.errorCount, 1);
    assert.equal(summary.indeterminateCount, 1);
    assert.deepEqual(summary.usage, { inputTokens: 100, cacheReadTokens: 40, outputTokens: 20, reasoningTokens: 5 });
    const lines = fs.readFileSync(tracePath, "utf8").trim().split("\n").map((l) => JSON.parse(l));
    assert.equal(lines.length, 7);
    assert.ok(!fs.readFileSync(tracePath, "utf8").includes(fakeKey));
  } finally {
    fs.rmSync(dir, { recursive: true, force: true });
  }
});

test("secret redaction keeps paths intact and removes provider key shapes", () => {
  const fakeKey = ["sk", "abcdefghijklmnopqrstuvwxyz0123456789"].join("-");
  const redacted = redactReportValue({
    path: "C:\\Users\\me\\code\\sk-bench\\apps\\cli.js",
    nested: { apiKey: fakeKey, text: "Bearer abcdefghijklmnop1234567890 and ghp_abcdefghijklmnopqrstuvwxyz0123456789" },
    list: ["sk-ant-abcdefghijklmnopqrstuvwxyz0123456789"],
  });
  assert.equal(redacted.path, "C:\\Users\\me\\code\\sk-bench\\apps\\cli.js");
  assert.equal(redacted.nested.apiKey, "[redacted]");
  assert.ok(!redacted.nested.text.includes("ghp_"));
  assert.ok(!redacted.nested.text.includes("abcdefghijklmnop1234567890"));
  assert.equal(redacted.list[0], "[redacted]");
  assert.equal(WORKER.redactSecrets("token sk-proj-abcdefghijklmnopqrstuvwxyz012345"), "token [redacted]");
  assert.equal(WORKER.redactSecrets({ secret: "x", ok: 2 }).secret, "[redacted]");
});

test("resolveCliBinary honours --cli-bin override and source fallback", () => {
  const dir = tmpDir("cli-bin-");
  try {
    const fake = path.join(dir, "cli.js");
    fs.writeFileSync(fake, "console.log('x');\n");
    const resolved = resolveCliBinary({ cliBin: fake });
    assert.equal(resolved.path, fake);
    assert.equal(resolved.sha256, sha256File(fake));
    assert.throws(() => resolveCliBinary({ cliBin: path.join(dir, "missing.js") }), /CLI binary not found/);
  } finally {
    fs.rmSync(dir, { recursive: true, force: true });
  }
});

test("worker expose only coding tools in a CLI session (no foundry_* tools) and preamble carries target facts", async () => {
  const ws = tmpDir("cli-session-");
  try {
    const skillDir = path.join(ws, ".agents", "skills");
    fs.mkdirSync(path.join(skillDir, "arcanedesk-cli"), { recursive: true });
    fs.writeFileSync(path.join(skillDir, "arcanedesk-cli", "SKILL.md"), "---\nname: arcanedesk-cli\ndescription: test skill\n---\n# Test\n");
    const preamble = WORKER.buildAgentPreamble({ targetUrl: "http://127.0.0.1:30000/game", cdpPort: 9230, runId: "run-1", caseId: "create_npc", arm: "candidate" });
    assert.match(preamble, /http:\/\/127\.0\.0\.1:30000\/game/);
    assert.match(preamble, /9230/);
    assert.doesNotMatch(preamble, /create_npc/);

    // Fake Pi module: records the options passed to createAgentSession and lets
    // us assert the CLI session never activates foundry_* tools.
    const calls = { createAgentSession: [], loaderOptions: null };
    const fakeTools = ["powershell", "read", "write", "edit", "grep", "find", "ls"];
    const fakePi = {
      getAgentDir: () => path.join(ws, "agentdir"),
      DefaultResourceLoader: class {
        constructor(options) { calls.loaderOptions = options; }
        async reload() {}
      },
      SessionManager: { create: (cwd, sessionDir) => ({ cwd, sessionDir, id: "sess-1", buildSessionContext: () => ({}) }) },
      createAgentSession: async (options) => {
        calls.createAgentSession.push(options);
        return {
          session: {
            getActiveToolNames: () => fakeTools,
            subscribe: () => () => {},
            dispose: () => {},
          },
        };
      },
    };
    const model = { provider: "qa", id: "model-x" };
    const built = await WORKER.createCliCodingSession({
      pi: fakePi, workspace: ws, agentDir: path.join(ws, "agentdir"), model, modelRuntime: {}, skillsDir: skillDir, preamble,
    });
    assert.ok(built.session);
    assert.equal(calls.createAgentSession.length, 1);
    const options = calls.createAgentSession[0];
    assert.equal(options.cwd, ws);
    assert.equal(options.model, model);
    assert.equal(options.resourceLoader, calls.createAgentSession[0].resourceLoader);
    assert.equal(options.noTools, undefined, "noTools must stay unset so the SDK provides the standard coding built-ins");
    assert.equal(options.tools, undefined, "no tools allowlist narrows the coding agent");
    // Additional skill path is the staged `.agents/skills` dir and the dispatch preamble is neutral.
    assert.deepEqual(calls.loaderOptions.additionalSkillPaths, [skillDir]);
    const append = calls.loaderOptions.appendSystemPromptOverride();
    assert.equal(append.length, 1);
    assert.equal(append[0], preamble);
    assert.ok(!/foundry_/.test(append[0]), "preamble must not hint at native app tools");
    // Session must reject a tool set that exposes App-only tools.
    const leakyPi = { ...fakePi, createAgentSession: async () => ({ session: { getActiveToolNames: () => ["read", "foundry_actor_create"], subscribe: () => () => {}, dispose: () => {} } }) };
    await assert.rejects(
      () => WORKER.createCliCodingSession({ pi: leakyPi, workspace: ws, agentDir: path.join(ws, "agentdir"), model, modelRuntime: {}, skillsDir: skillDir, preamble }),
      /must not expose App tools/,
    );
  } finally {
    fs.rmSync(ws, { recursive: true, force: true });
  }
});

test("worker suite loader uses benchmark-shared suite-contract when available", async () => {
  const sharedContract = path.join(__dirname, "benchmark-shared", "suite-contract.mjs");
  if (!fs.existsSync(sharedContract)) return; // standalone fallback tests only
  const suite = await WORKER.loadSuiteForWorker({ suiteName: "prep-core", runId: "run-x" });
  assert.equal(suite.name, "prep-core");
  const ids = suite.cases.map((c) => c.id);
  for (const id of ["create_npc", "grant_items", "edit_preserves_images", "journal_create", "journal_handout", "journal_append", "scene_layout", "conditions", "upload_image"]) {
    assert.ok(ids.includes(id), `missing case ${id}`);
  }
  for (const c of suite.cases) {
    for (const fn of ["setup", "buildPrompt", "verify", "cleanup"]) assert.equal(typeof c[fn], "function", `${c.id}.${fn}`);
  }
});
