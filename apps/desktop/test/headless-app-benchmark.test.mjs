// Offline unit & smoke tests for the M2 shared benchmark core + headless
// Desk App eval runner. No live Foundry server, API keys or Electron process
// is required.
import assert from "node:assert/strict";
import test from "node:test";
import http from "node:http";
import crypto from "node:crypto";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { fileURLToPath } from "node:url";
import { spawnSync } from "node:child_process";

import { openCdpTarget, selectCdpTarget, classifyTargetProfile, redactSecrets } from "./benchmark-shared/cdp-target.mjs";
import { createTrialTraceRecorder, buildBenchmarkReport, summarizeTrials, REPORT_SCHEMA } from "./benchmark-shared/trace-recorder.mjs";
import { defineSuite, loadSuite, filterCases, createPrepCoreSuite, validateCase } from "./benchmark-shared/suite-contract.mjs";
import { buildTrialSchedule, buildDryRunReport, parseArgs } from "./headless-app-benchmark.mjs";

const HERE = path.dirname(fileURLToPath(import.meta.url));
const REPO_ROOT = path.resolve(HERE, "..", "..", "..");
const RUNNER = path.join(HERE, "headless-app-benchmark.mjs");
const FIXTURE = path.join(HERE, "fixtures", "headless-app-eval.cjs");

// ---------------------------------------------------------------------------
// Minimal mock HTTP + WebSocket CDP server (no external deps).
// ---------------------------------------------------------------------------
function websocketAccept(key) {
  return crypto.createHash("sha1").update(`${key}258EAFA5-E914-47DA-95CA-C5AB0DC85B11`).digest("base64");
}

function encodeWsTextFrame(text) {
  const payload = Buffer.from(text, "utf8");
  if (payload.length < 126) return Buffer.concat([Buffer.from([0x81, payload.length]), payload]);
  const header = Buffer.alloc(4);
  header[0] = 0x81;
  header[1] = 126;
  header.writeUInt16BE(payload.length, 2);
  return Buffer.concat([header, payload]);
}

function decodeWsFrames(buffer) {
  const frames = [];
  let offset = 0;
  while (offset + 2 <= buffer.length) {
    const first = buffer[offset];
    const second = buffer[offset + 1];
    const opcode = first & 0x0f;
    const masked = (second & 0x80) !== 0;
    let length = second & 0x7f;
    let headerLength = 2;
    if (length === 126) { length = buffer.readUInt16BE(offset + 2); headerLength = 4; }
    else if (length === 127) { length = Number(buffer.readBigUInt64BE(offset + 2)); headerLength = 10; }
    const maskOffset = offset + headerLength;
    const dataOffset = maskOffset + (masked ? 4 : 0);
    if (dataOffset + length > buffer.length) break;
    const mask = masked ? buffer.subarray(maskOffset, maskOffset + 4) : null;
    const payload = Buffer.from(buffer.subarray(dataOffset, dataOffset + length));
    if (mask) for (let i = 0; i < payload.length; i++) payload[i] ^= mask[i % 4];
    frames.push({ opcode, payload });
    offset = dataOffset + length;
  }
  return { frames, rest: buffer.subarray(offset) };
}

const PNG_BYTES = Buffer.from("89504e470d0a1a0a0000000d49484452", "hex");

/** Start a mock CDP endpoint with the given page targets and an expression handler. */
async function startMockCdp({ targets, evaluateExpression = (expression) => ({ value: expression }) } = {}) {
  const requests = [];
  const sockets = new Set();
  const server = http.createServer();
  server.on("connection", (socket) => {
    sockets.add(socket);
    socket.on("close", () => sockets.delete(socket));
  });
  server.on("upgrade", (req, socket) => {
    sockets.add(socket);
    socket.on("close", () => sockets.delete(socket));
    const key = req.headers["sec-websocket-key"];
    socket.write([
      "HTTP/1.1 101 Switching Protocols",
      "Upgrade: websocket",
      "Connection: Upgrade",
      `Sec-WebSocket-Accept: ${websocketAccept(key)}`,
      "", "",
    ].join("\r\n"));
    let pending = Buffer.alloc(0);
    socket.on("data", (chunk) => {
      pending = Buffer.concat([pending, chunk]);
      const { frames, rest } = decodeWsFrames(pending);
      pending = rest;
      for (const frame of frames) {
        if (frame.opcode === 0x8) { socket.destroy(); continue; }
        if (frame.opcode !== 0x1) continue;
        const message = JSON.parse(frame.payload.toString("utf8"));
        requests.push(message);
        if (message.method === "Runtime.evaluate") {
          const outcome = evaluateExpression(message.params.expression, message.params);
          const result = outcome && typeof outcome === "object" && "value" in outcome
            ? { result: { type: typeof outcome.value, value: outcome.value } }
            : outcome ?? {};
          socket.write(encodeWsTextFrame(JSON.stringify({ id: message.id, result })));
        } else if (message.method === "Page.captureScreenshot") {
          socket.write(encodeWsTextFrame(JSON.stringify({ id: message.id, result: { data: PNG_BYTES.toString("base64") } })));
        } else {
          socket.write(encodeWsTextFrame(JSON.stringify({ id: message.id, result: {} })));
        }
      }
    });
  });
  await new Promise((resolve) => server.listen(0, "127.0.0.1", resolve));
  const port = server.address().port;
  const url = `http://127.0.0.1:${port}`;
  const fixedTargets = targets.map((target) => ({
    ...target,
    webSocketDebuggerUrl: `ws://127.0.0.1:${port}/devtools/page/${target.id}`,
  }));
  server.on("request", (req, res) => {
    if (req.url === "/json/list") {
      res.writeHead(200, { "content-type": "application/json" });
      res.end(JSON.stringify(fixedTargets));
      return;
    }
    res.writeHead(404);
    res.end("not found");
  });
  const close = () => new Promise((resolve) => {
    for (const socket of sockets) { try { socket.destroy(); } catch { /* ignore */ } }
    server.close(() => resolve());
    if (typeof server.closeAllConnections === "function") server.closeAllConnections();
  });
  return { port, url, requests, targets: fixedTargets, close };
}

// ---------------------------------------------------------------------------
// 1. Dry-run CLI
// ---------------------------------------------------------------------------
test("headless-app-benchmark --dry-run works without Foundry or API keys", () => {
  const result = spawnSync(process.execPath, [RUNNER, "--dry-run", "--samples=2", "--cases=create_npc,conditions"], {
    cwd: REPO_ROOT, encoding: "utf8", timeout: 60_000,
  });
  assert.equal(result.status, 0, result.stderr);
  const report = JSON.parse(result.stdout);
  assert.equal(report.schema, REPORT_SCHEMA);
  assert.equal(report.track, "app");
  assert.equal(report.status, "dry_run");
  assert.equal(report.target.cdpPort, 9230);
  assert.equal(report.target.url, "http://127.0.0.1:30000/game");
  assert.equal(report.experiment.suite, "prep-core");
  assert.deepEqual(report.experiment.cases, ["create_npc", "conditions"]);
  assert.deepEqual(report.experiment.arms, ["candidate"]);
  assert.equal(report.experiment.samplesPerCase, 2);
  // SHA-256 input hashes are present and well-formed.
  for (const key of ["unifiedMdSha256", "foundryToolsSha256", "runtimeSourceSha256", "skillsDirSha256"]) {
    assert.match(report.experiment.inputs[key], /^[0-9a-f]{64}$/, `${key} must be a sha256 hex digest`);
  }
  assert.equal(report.experiment.inputs.skillsDirFiles > 0, true);
  // Interleaved trial schedule covers every (sample, case).
  assert.equal(report.schedule.length, 4);
  assert.deepEqual(report.schedule.map((entry) => `${entry.sample}:${entry.caseId}`), ["0:create_npc", "0:conditions", "1:create_npc", "1:conditions"]);
  assert.deepEqual(report.trials, []);
});

test("dry-run with paired baseline skills dirs produces interleaved arms and --out writes the file", (t) => {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), "headless-dryrun-"));
  t.after(() => fs.rmSync(dir, { recursive: true, force: true }));
  const baselineDir = path.join(dir, "baseline-skills");
  const candidateDir = path.join(dir, "candidate-skills");
  fs.mkdirSync(path.join(baselineDir, "demo"), { recursive: true });
  fs.mkdirSync(path.join(candidateDir, "demo"), { recursive: true });
  fs.writeFileSync(path.join(baselineDir, "demo", "SKILL.md"), "# baseline v1\n");
  fs.writeFileSync(path.join(candidateDir, "demo", "SKILL.md"), "# candidate v2\n");
  const out = path.join(dir, "plan.json");
  const result = spawnSync(process.execPath, [
    RUNNER, "--dry-run", "--cases=conditions", "--samples=2", "--disable-tools=foundry_image,web_search",
    `--baseline-skills-dir=${baselineDir}`, `--skills-dir=${candidateDir}`, `--out=${out}`,
  ], { cwd: REPO_ROOT, encoding: "utf8", timeout: 60_000 });
  assert.equal(result.status, 0, result.stderr);
  const report = JSON.parse(fs.readFileSync(out, "utf8"));
  assert.deepEqual(report.experiment.arms, ["baseline", "candidate"]);
  assert.deepEqual(report.experiment.disableTools, ["foundry_image", "web_search"]);
  assert.notEqual(report.experiment.inputs.skillsDirSha256, report.experiment.inputs.baselineSkillsDirSha256);
  // sample 0: baseline -> candidate; sample 1 (odd): reversed.
  assert.deepEqual(report.schedule.map((entry) => `${entry.sample}:${entry.arm}`), ["0:baseline", "0:candidate", "1:candidate", "1:baseline"]);
});

test("headless-app-benchmark --help prints usage and exits 0", () => {
  const result = spawnSync(process.execPath, [RUNNER, "--help"], { cwd: REPO_ROOT, encoding: "utf8", timeout: 30_000 });
  assert.equal(result.status, 0);
  assert.match(result.stdout, /--dry-run/);
  assert.match(result.stdout, /--baseline-skills-dir/);
  assert.match(result.stdout, /--disable-tools/);
});

test("parseArgs rejects unknown flags and validates transport/thinking", () => {
  assert.throws(() => parseArgs(["--nope=1"]), /Unknown option/);
  assert.throws(() => parseArgs(["--cdp-port=abc"]), /requires a number/);
  const { options } = parseArgs(["--transport=offscreen", "--thinking=high", "--disable-tools=a,b"]);
  assert.equal(options.transport, "offscreen");
  assert.equal(options.thinking, "high");
  assert.deepEqual(options.disableTools, ["a", "b"]);
});

test("the Electron fixture is syntactically valid CommonJS", () => {
  const source = fs.readFileSync(FIXTURE, "utf8");
  assert.doesNotThrow(() => new Function("require", "module", "exports", "__dirname", "__filename", source));
  assert.match(source, /app\.disableHardwareAcceleration\(\)/);
  assert.match(source, /ARCANE_TELEMETRY_DISABLED/);
  assert.match(source, /ARCANE_APPROVALS/);
  assert.match(source, /windowsHide|WebContentsView/);
});

// ---------------------------------------------------------------------------
// 2. cdp-target.mjs
// ---------------------------------------------------------------------------
test("classifyTargetProfile uses page-profiles: foundry vs mtcompat", () => {
  assert.equal(classifyTargetProfile("http://127.0.0.1:30000/game"), "foundry");
  assert.equal(classifyTargetProfile("https://arcanemap.cn/user-files/compat/play.html?campaign=1"), "mtcompat");
  assert.equal(classifyTargetProfile("https://arcanemap.cn/user-files/compat-dev/play.html"), "mtcompat");
  assert.equal(classifyTargetProfile("https://arcanemap.cn/user-files/compat/lobby.html"), "mtcompat");
  // Untrusted origin with the same path stays in the open Foundry default.
  assert.equal(classifyTargetProfile("https://example.com/user-files/compat/play.html"), "foundry");
  assert.equal(classifyTargetProfile("file:///tmp/play.html"), null);
});

test("cdp-target: multi-statement evaluate (trailing semicolons), screenshot, WebContents shim", async () => {
  const server = await startMockCdp({
    targets: [
      { id: "other", type: "page", url: "http://127.0.0.1:30000/other" },
      { id: "game1", type: "page", url: "http://127.0.0.1:30000/game" },
    ],
    evaluateExpression: (expression) => {
      // Mock evaluates capture-guard separately; report the raw expression back.
      return { value: { length: expression.length, expression } };
    },
  });
  try {
    const cdp = await openCdpTarget({ port: server.port, targetUrl: "http://127.0.0.1:30000/game" });
    assert.equal(cdp.targetId, "game1");
    assert.equal(cdp.profile, "foundry");
    assert.equal(cdp.url, "http://127.0.0.1:30000/game");

    // Multi-statement script with trailing semicolons and a final expression.
    const script = "const a = 1;\nconst b = 2;\na + b;";
    const evaluated = await cdp.evaluate(script);
    assert.equal(evaluated.length, script.length);
    assert.equal(evaluated.expression, script, "expression must not be parenthesised or otherwise rewritten");
    const requests = server.requests.filter((request) => request.method === "Runtime.evaluate");
    assert.equal(requests.at(-1).params.returnByValue, true);
    assert.equal(requests.at(-1).params.awaitPromise, true);

    // `guard` is emitted as a separate leading statement; expression stays intact.
    const guarded = await cdp.evaluate(script, { guard: "if (1 !== 1) throw new Error('x');" });
    assert.equal(guarded.expression, `{if (1 !== 1) throw new Error('x');}\n${script}`);

    // captureScreenshot decodes the base64 buffer.
    const shot = await cdp.captureScreenshot({ format: "png" });
    assert.equal(shot.mimeType, "image/png");
    assert.equal(shot.base64, PNG_BYTES.toString("base64"));
    assert.deepEqual(shot.buffer, PNG_BYTES);

    // WebContents shim: executeJavaScript + capturePage with nativeImage.
    const created = [];
    const nativeImage = { createFromBuffer: (buffer) => { created.push(buffer); return { isEmpty: () => false, size: buffer.length }; } };
    const contents = cdp.createElectronWebContentsShim({ nativeImage });
    assert.equal(contents.getURL(), "http://127.0.0.1:30000/game");
    assert.equal(contents.isDestroyed(), false);
    assert.equal(contents.isLoadingMainFrame(), false);
    const image = await contents.capturePage();
    assert.equal(created.length, 1);
    assert.deepEqual(created[0], PNG_BYTES);
    assert.equal(image.size, PNG_BYTES.length);
    const jsResult = await contents.executeJavaScript(script);
    assert.equal(jsResult.expression, script);

    // Page.bringToFront + Emulation.setFocusEmulationEnabled are both attempted.
    const front = await cdp.bringToFront();
    assert.equal(front.bringToFront, true);
    assert.equal(front.focus, true);
    const methods = server.requests.map((request) => request.method);
    assert.ok(methods.includes("Page.bringToFront"));
    assert.ok(methods.includes("Emulation.setFocusEmulationEnabled"));
    assert.equal(server.requests.find((r) => r.method === "Emulation.setFocusEmulationEnabled").params.enabled, true);

    cdp.close();
    assert.equal(cdp.isClosed(), true);
  } finally {
    await server.close();
  }
});

test("cdp-target: secret redaction in errors and mtcompat profile classification", async () => {
  const server = await startMockCdp({
    targets: [
      { id: "mt1", type: "page", url: "https://arcanemap.cn/user-files/compat/play.html?campaign=cos" },
    ],
    evaluateExpression: (expression) => {
      if (expression.includes("explode")) {
        return { exceptionDetails: { text: "Uncaught", exception: { description: "Error: bad key sk-ABC123xyz_987654321 in request" } } };
      }
      return { value: expression };
    },
  });
  try {
    const cdp = await openCdpTarget({ port: server.port });
    assert.equal(cdp.targetId, "mt1");
    assert.equal(cdp.profile, "mtcompat");
    await assert.rejects(() => cdp.evaluate("throw new Error('explode')"), (error) => {
      assert.match(error.message, /\[redacted\]/);
      assert.ok(!error.message.includes("sk-ABC123xyz"));
      return true;
    });
    assert.equal(redactSecrets("sk-abc-def"), "[redacted]");
    cdp.close();
  } finally {
    await server.close();
  }
});

test("selectCdpTarget errors are explicit when nothing or too much matches", () => {
  const targets = [
    { id: "a", type: "page", url: "http://127.0.0.1:30000/game", webSocketDebuggerUrl: "ws://x/a" },
    { id: "b", type: "page", url: "http://127.0.0.1:30001/game", webSocketDebuggerUrl: "ws://x/b" },
  ];
  assert.throws(() => selectCdpTarget(targets, { targetUrl: "http://127.0.0.1:30000/nope" }), /No CDP page target/);
  assert.throws(() => selectCdpTarget(targets), /2 page targets/);
  assert.equal(selectCdpTarget(targets, { targetId: "b" }).id, "b");
  assert.equal(selectCdpTarget(targets, { targetUrl: "http://127.0.0.1:30000/game" }).id, "a");
});

// ---------------------------------------------------------------------------
// 3. trace-recorder.mjs
// ---------------------------------------------------------------------------
test("trace-recorder records toolCalls, skillReads, indeterminateCount, usage and redacts secrets", (t) => {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), "trace-recorder-"));
  t.after(() => fs.rmSync(dir, { recursive: true, force: true }));
  const tracePath = path.join(dir, "agent-trace.jsonl");
  const recorder = createTrialTraceRecorder({ tracePath, experienceTargetMs: 5_000 });

  const listeners = [];
  const session = { subscribe: (fn) => { listeners.push(fn); return () => listeners.splice(listeners.indexOf(fn), 1); } };
  const unsubscribe = recorder.attach(session);
  const emit = (event) => listeners.forEach((fn) => fn(event));

  emit({ type: "agent_start" });
  emit({ type: "tool_execution_start", toolCallId: "c1", toolName: "read", args: { path: "C:\\skills\\prep\\arcane-actor-update\\SKILL.md" } });
  emit({ type: "tool_execution_end", toolCallId: "c1", toolName: "read", isError: false,
    result: { content: [{ type: "text", text: "skill body with sk-leak-123456789" }], details: { status: "completed" } } });
  emit({ type: "tool_execution_start", toolCallId: "c2", toolName: "read", args: { path: "apps/desktop/skills/prep/arcane-dnd5e-rules/references/spells.md" } });
  emit({ type: "tool_execution_end", toolCallId: "c2", toolName: "read", isError: false, result: { details: { status: "completed" } } });
  emit({ type: "tool_execution_start", toolCallId: "c3", toolName: "foundry_actor_create", args: { name: "x" } });
  emit({ type: "tool_execution_end", toolCallId: "c3", toolName: "foundry_actor_create", isError: true,
    result: { details: { status: "indeterminate", code: "WRITE_INDETERMINATE" } } });
  emit({ type: "message_end", message: { role: "assistant", stopReason: "stop",
    content: [{ type: "thinking", thinking: "plan" }, { type: "text", text: "done" }],
    usage: { input: 100, cacheRead: 20, output: 30, reasoning: 10 } } });
  emit({ type: "agent_end" });
  emit({ type: "message_end", message: { role: "assistant", stopReason: "stop", content: [{ type: "text", text: "second" }],
    usage: { input: 50, cacheRead: 5, output: 7, reasoning: 3 } } });
  unsubscribe();

  const summary = recorder.summary({ ms: 4_000 });
  assert.equal(summary.withinExperienceTarget, true);
  assert.equal(summary.turns, 2);
  assert.equal(summary.toolCalls.length, 3);
  assert.deepEqual(summary.toolCalls.map((call) => call.name), ["read", "read", "foundry_actor_create"]);
  assert.equal(summary.toolCalls[2].isError, true);
  assert.equal(summary.toolCalls[2].status, "indeterminate");
  assert.equal(summary.toolCalls[2].code, "WRITE_INDETERMINATE");
  assert.ok(summary.toolCalls.every((call) => Number.isFinite(call.ms)));
  assert.equal(summary.toolCalls[0].resultBytes > 0, true);
  assert.equal(summary.errorCount, 1);
  assert.equal(summary.indeterminateCount, 1);
  assert.deepEqual(summary.skillReads.sort(), [
    "C:/skills/prep/arcane-actor-update/SKILL.md",
    "apps/desktop/skills/prep/arcane-dnd5e-rules/references/spells.md",
  ]);
  assert.deepEqual(summary.usage, { inputTokens: 150, cacheReadTokens: 25, outputTokens: 37, reasoningTokens: 13 });
  assert.equal(summary.thinkingBlocks, 1);

  // JSONL written, parseable and free of secrets.
  const raw = fs.readFileSync(tracePath, "utf8");
  assert.ok(!raw.includes("sk-leak-123456789"), "trace must redact sk- secrets");
  assert.ok(raw.includes("[redacted]"));
  const rows = raw.trim().split("\n").map((line) => JSON.parse(line));
  assert.equal(rows[0].type, "agent_start");
  assert.equal(rows[0].sequence, 0);
  assert.equal(rows.at(-1).type, "message_end");
  assert.equal(rows[1].toolName, "read");
  assert.equal(rows[1].args.path.includes("SKILL.md"), true);

  // Past the target -> not within experience target.
  const late = recorder.summary({ ms: 6_000 });
  assert.equal(late.withinExperienceTarget, false);
});

test("buildBenchmarkReport emits the arcane.dual-bench.v1 shape and summarizeTrials aggregates", () => {
  const report = buildBenchmarkReport({
    runId: "r1", track: "cli", status: "completed",
    model: { providerId: "p", modelId: "m" },
    target: { url: "http://127.0.0.1:30000/game", cdpPort: 9230, profile: "foundry", worldId: "COS" },
    experiment: { suite: "prep-core", cases: ["conditions"], arms: ["candidate"], samplesPerCase: 1, taskTimeoutMs: 180000, experienceTargetMs: 120000, commit: "abc", inputs: { a: 1 } },
    trials: [
      { success: true, ms: 100, withinExperienceTarget: true, usage: { inputTokens: 1, cacheReadTokens: 2, outputTokens: 3, reasoningTokens: 4 }, skillReads: ["a/SKILL.md"], toolCalls: [{}], turns: 1, errorCount: 0, indeterminateCount: 0 },
      { success: false, ms: 300, withinExperienceTarget: false, usage: { inputTokens: 10, cacheReadTokens: 20, outputTokens: 30, reasoningTokens: 40 }, skillReads: ["a/SKILL.md", "b/SKILL.md"], toolCalls: [{}, {}], turns: 2, errorCount: 1, indeterminateCount: 0 },
    ],
  });
  assert.equal(report.schema, REPORT_SCHEMA);
  assert.equal(report.track, "cli");
  assert.deepEqual(Object.keys(report.model).sort(), ["baseUrl", "modelId", "providerId", "thinking"]);
  assert.deepEqual(Object.keys(report.target).sort(), ["cdpPort", "profile", "url", "worldId"]);
  for (const key of ["suite", "cases", "arms", "samplesPerCase", "taskTimeoutMs", "experienceTargetMs", "commit", "inputs", "extra"]) {
    if (key === "extra") continue;
    assert.ok(key in report.experiment, `experiment.${key}`);
  }
  assert.throws(() => buildBenchmarkReport({ track: "nope" }), /Unknown benchmark track/);
  assert.throws(() => buildBenchmarkReport({ status: "nope" }), /Unknown benchmark status/);

  const summary = summarizeTrials(report.trials);
  assert.equal(summary.total, 2);
  assert.equal(summary.succeeded, 1);
  assert.equal(summary.withinExperienceTarget, 1);
  assert.equal(summary.meanMs, 200);
  assert.deepEqual(summary.usage, { inputTokens: 11, cacheReadTokens: 22, outputTokens: 33, reasoningTokens: 44 });
  assert.deepEqual(summary.skillReads.sort(), ["a/SKILL.md", "b/SKILL.md"]);
});

// ---------------------------------------------------------------------------
// 4. suite-contract.mjs
// ---------------------------------------------------------------------------
test("prep-core built-in suite exposes the expected self-contained cases", async () => {
  const suite = await loadSuite("prep-core");
  assert.equal(suite.name, "prep-core");
  const ids = suite.cases.map((testCase) => testCase.id);
  for (const id of ["create_npc", "grant_items", "edit_preserves_images", "journal_create", "journal_handout", "journal_append", "scene_layout", "conditions", "upload_image"]) {
    assert.ok(ids.includes(id), `missing ${id}`);
  }
  for (const testCase of suite.cases) validateCase(testCase, "prep-core");
  // buildPrompt is pure and does not require a live page.
  const fixture = { label: "HB-1" };
  const prompt = suite.cases.find((c) => c.id === "conditions").buildPrompt(fixture, { label: "HB-1" });
  assert.match(prompt, /HB-1 角色1/);
  const uploadPrompt = suite.cases.find((c) => c.id === "upload_image").buildPrompt(fixture, { label: "HB-1", trialDir: "/tmp/trial" });
  assert.match(uploadPrompt, /benchmark20260508180804\.jpg/);
});

test("suite-contract: custom .mjs suite loading, case filtering and error handling", async (t) => {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), "suite-contract-"));
  t.after(() => fs.rmSync(dir, { recursive: true, force: true }));
  const suiteFile = path.join(dir, "mini-suite.mjs");
  fs.writeFileSync(suiteFile, `
    export default {
      name: "mini",
      description: "custom mini suite",
      cases: [
        { id: "alpha", description: "a", setup: async () => ({}), buildPrompt: () => "alpha", verify: async () => ({ ok: true }), cleanup: async () => {} },
        { id: "beta", description: "b", tags: ["x"], setup: async () => ({}), buildPrompt: () => "beta", verify: async () => ({ ok: true }), cleanup: async () => {} },
      ],
    };
  `);
  const suite = await loadSuite(suiteFile);
  assert.equal(suite.name, "mini");
  assert.deepEqual(suite.cases.map((c) => c.id), ["alpha", "beta"]);
  assert.deepEqual(filterCases(suite.cases, "beta").map((c) => c.id), ["beta"]);
  assert.deepEqual(filterCases(suite.cases, "beta,alpha").map((c) => c.id), ["beta", "alpha"]);
  assert.deepEqual(filterCases(suite.cases, null).map((c) => c.id), ["alpha", "beta"]);
  assert.throws(() => filterCases(suite.cases, "gamma"), /Unknown case id\(s\): gamma/);

  // A suite module can also export a factory.
  const factoryFile = path.join(dir, "factory-suite.mjs");
  fs.writeFileSync(factoryFile, `
    export default (ctx) => ({ name: "factory", cases: [
      { id: "only", description: String(ctx?.runId ?? ""), setup: async () => ({}), buildPrompt: () => "", verify: async () => ({ ok: true }), cleanup: async () => {} },
    ] });
  `);
  const factorySuite = await loadSuite(factoryFile, { runId: "R-9" });
  assert.equal(factorySuite.name, "factory");
  assert.equal(factorySuite.cases[0].description, "R-9");

  // Validation catches malformed cases and duplicate ids.
  assert.throws(() => validateCase({ id: "x" }), /missing setup\(\)/);
  assert.throws(() => defineSuite({ name: "dup", cases: [
    { id: "a", setup() {}, buildPrompt() {}, verify() {}, cleanup() {} },
    { id: "a", setup() {}, buildPrompt() {}, verify() {}, cleanup() {} },
  ] }), /duplicate case id/);
  await assert.rejects(() => loadSuite("definitely-not-a-suite"), /Unknown suite/);
});

test("createPrepCoreSuite threads the runId into fixture ownership", () => {
  const suite = createPrepCoreSuite({ runId: "RUN-42" });
  assert.equal(suite.metadata.runId, "RUN-42");
  const conditions = suite.cases.find((c) => c.id === "conditions");
  const calls = [];
  const cdp = { evaluate: async (expression) => { calls.push(expression); return { actorIds: ["a", "b", "c"], sceneId: "s" }; } };
  // Feed a script-level check rather than executing it: just confirm the runId literal is embedded.
  return conditions.setup(cdp, { runId: "RUN-42", label: "L" }).then(() => {
    assert.ok(calls.some((expression) => expression.includes("RUN-42")), "runId must be embedded in fixture scripts");
  });
});

test("buildTrialSchedule interleaves arms and buildDryRunReport handles paired baseline", async () => {
  const schedule = buildTrialSchedule({ cases: ["a"], arms: ["baseline", "candidate"], samples: 3 });
  assert.deepEqual(schedule.map((entry) => `${entry.sample}:${entry.arm}`), [
    "0:baseline", "0:candidate", "1:candidate", "1:baseline", "2:baseline", "2:candidate",
  ]);
  const suite = createPrepCoreSuite();
  const report = await buildDryRunReport({
    options: { ...parseArgs(["--cases=conditions"]).options, baselineSkillsDir: null },
    suite: { ...suite, cases: suite.cases.filter((c) => c.id === "conditions") },
  });
  assert.equal(report.status, "dry_run");
  assert.equal(report.experiment.suite, "prep-core");
});
