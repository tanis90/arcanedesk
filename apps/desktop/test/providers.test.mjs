import assert from "node:assert/strict";
import { mkdtempSync, readFileSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import test from "node:test";

import { testSecretStorage } from "./test-secret-storage.mjs";

// 本文件的断言钉死 cn 默认值契约（国际化方案 D1：历史默认即 cn）。
// providers.js 在模块加载时按 regionConfig() 固化 Spark 默认 baseUrl，
// 而 generated/region.json 可能是上一次 intl 构建的产物——显式钉 ARCANE_REGION=cn
// 再动态导入，保证测试不受本机构建状态污染。
process.env.ARCANE_REGION = process.env.ARCANE_REGION ?? "cn";
const { ProviderStore } = await import("../src/main/providers.js");

function tempConfig() {
  const dir = mkdtempSync(join(tmpdir(), "arcane-provider-test-"));
  return { dir, file: join(dir, "providers.json") };
}

test("creates Arcane Spark as the product fallback without persisting an explicit selection", () => {
  const { file } = tempConfig();
  const store = new ProviderStore(file, () => {}, {}, testSecretStorage());

  assert.equal(store.data.defaultModel, null);
  assert.deepEqual(store.effectiveModel(), {
    providerId: "arcane-spark",
    modelId: "arcane-spark",
  });
  assert.deepEqual(store.data.providers[0], {
    id: "arcane-spark",
    name: "Arcane Spark",
    api: "openai-completions",
    baseUrl: "https://llm.arcanedesk.bitterbebop.cn/v1",
    apiKey: "",
    models: [{ id: "arcane-spark", name: "Arcane Spark", vision: true }],
  });
  assert.deepEqual(store.missingApiKeyForDefault(), {
    providerId: "arcane-spark",
    providerName: "Arcane Spark",
    arcaneSpark: true,
  });
  assert.equal(store.toPublic().providers[0].hasKey, false);
  assert.deepEqual(store.toPublic().effectiveModel, {
    providerId: "arcane-spark",
    modelId: "arcane-spark",
  });
});

test("allows Arcane Spark provisioning to be disabled explicitly", () => {
  const { file } = tempConfig();
  const store = new ProviderStore(file, () => {}, { ARCANE_SPARK_ENABLED: "0" }, testSecretStorage());

  assert.deepEqual(store.data, { providers: [], defaultModel: null });
});

test("provisions Arcane Spark from an injected Key", () => {
  const { file } = tempConfig();
  const store = new ProviderStore(file, () => {}, { ARCANE_SPARK_API_KEY: "restricted-token" }, testSecretStorage());

  assert.equal(store.data.providers.length, 1);
  assert.equal(store.data.defaultModel, null);
  assert.deepEqual(store.effectiveModel(), {
    providerId: "arcane-spark",
    modelId: "arcane-spark",
  });
  assert.deepEqual(store.data.providers[0], {
    id: "arcane-spark",
    name: "Arcane Spark",
    api: "openai-completions",
    baseUrl: "https://llm.arcanedesk.bitterbebop.cn/v1",
    apiKey: "restricted-token",
    credentialTarget: "origin:https://llm.arcanedesk.bitterbebop.cn",
    models: [{ id: "arcane-spark", name: "Arcane Spark", vision: true }],
  });
  const persisted = readFileSync(file, "utf8");
  assert.equal(persisted.includes("restricted-token"), false);
  assert.equal(JSON.parse(persisted).providers[0].apiKey, undefined);
  assert.equal(JSON.parse(persisted).providers[0].apiKeyProtected.scheme, "electron-safe-storage-v1");
  const protectedPayload = testSecretStorage().reveal(JSON.parse(persisted).providers[0].apiKeyProtected);
  assert.deepEqual(JSON.parse(protectedPayload), {
    kind: "arcane-bound-credential-v1",
    secret: "restricted-token",
    target: "origin:https://llm.arcanedesk.bitterbebop.cn",
  });
  assert.equal(store.missingApiKeyForDefault(), null);
  assert.equal(store.toPublic().providers[0].hasKey, true);
});

test("configuring a provider does not select it, but an explicit model selection controls access", () => {
  const { file } = tempConfig();
  const store = new ProviderStore(file, () => {}, {}, testSecretStorage());
  assert.deepEqual(store.upsertProvider({
    id: "kimi",
    name: "Kimi",
    api: "openai-completions",
    baseUrl: "https://api.kimi.example/v1",
    apiKey: "kimi-key",
    models: [{ id: "kimi-for-coding" }],
  }), { ok: true });

  assert.equal(store.data.defaultModel, null);
  assert.deepEqual(store.effectiveModel(), {
    providerId: "arcane-spark",
    modelId: "arcane-spark",
  });
  assert.equal(store.missingApiKeyForDefault().providerId, "arcane-spark");

  store.setDefaultModel("kimi", "kimi-for-coding");
  assert.deepEqual(store.effectiveModel(), {
    providerId: "kimi",
    modelId: "kimi-for-coding",
  });
  assert.equal(store.missingApiKeyForDefault(), null);

  store.setDefaultModel("", "");
  assert.equal(store.data.defaultModel, null);
  assert.equal(store.missingApiKeyForDefault().providerId, "arcane-spark");
});

test("a selected unconfigured custom provider reports itself instead of Arcane Spark", () => {
  const { file } = tempConfig();
  const store = new ProviderStore(file, () => {}, {}, testSecretStorage());
  store.upsertProvider({
    id: "kimi",
    name: "Kimi",
    api: "openai-completions",
    baseUrl: "https://api.kimi.example/v1",
    apiKey: "",
    models: [{ id: "kimi-for-coding" }],
  });
  store.setDefaultModel("kimi", "kimi-for-coding");

  assert.deepEqual(store.missingApiKeyForDefault(), {
    providerId: "kimi",
    providerName: "Kimi",
    arcaneSpark: false,
  });
});

test("reads the restricted token from a local token file while keeping the stable model alias", () => {
  const { dir, file } = tempConfig();
  const tokenFile = join(dir, "client.token");
  writeFileSync(tokenFile, "file-token\n");

  const store = new ProviderStore(file, () => {}, {
    ARCANE_SPARK_API_KEY_FILE: tokenFile,
    ARCANE_SPARK_BASE_URL: "http://localhost:39000/v1",
    ARCANE_SPARK_MODEL: "vendor-model-must-not-leak",
  }, testSecretStorage());

  assert.equal(store.data.providers[0].apiKey, "file-token");
  assert.equal(store.data.providers[0].baseUrl, "http://localhost:39000/v1");
  assert.equal(store.data.providers[0].models[0].id, "arcane-spark");
});

test("keeps an explicit user default unless force-default is requested", () => {
  const { file } = tempConfig();
  writeFileSync(
    file,
    JSON.stringify({
      providers: [{ id: "other", name: "Other", apiKey: "other-key", models: [{ id: "other-model" }] }],
      defaultModel: { providerId: "other", modelId: "other-model" },
    }),
  );

  const store = new ProviderStore(file, () => {}, { ARCANE_SPARK_API_KEY: "restricted-token" }, testSecretStorage());
  assert.deepEqual(store.data.defaultModel, { providerId: "other", modelId: "other-model" });

  store.provisionArcaneSparkProvider({
    ARCANE_SPARK_API_KEY: "restricted-token",
    ARCANE_SPARK_FORCE_DEFAULT: "1",
  });
  assert.deepEqual(store.data.defaultModel, {
    providerId: "arcane-spark",
    modelId: "arcane-spark",
  });
});

test("migrates a legacy automatic Arcane Spark default into the product fallback", () => {
  const { file } = tempConfig();
  writeFileSync(
    file,
    JSON.stringify({
      providers: [{
        id: "arcane-spark",
        name: "Arcane Spark",
        api: "openai-completions",
        baseUrl: "https://llm.arcanedesk.bitterbebop.cn/v1",
        apiKey: "restricted-token",
        models: [{ id: "deepseek-v4-flash", name: "Arcane Spark", vision: false }],
      }],
      defaultModel: { providerId: "arcane-spark", modelId: "deepseek-v4-flash" },
    }),
  );

  const store = new ProviderStore(file, () => {}, {}, testSecretStorage());

  assert.equal(store.data.defaultModel, null);
  assert.deepEqual(store.effectiveModel(), { providerId: "arcane-spark", modelId: "arcane-spark" });
  assert.equal(store.data.providers[0].baseUrl, "https://llm.arcanedesk.bitterbebop.cn/v1");
  assert.deepEqual(store.data.providers[0].models, [
    { id: "arcane-spark", name: "Arcane Spark", vision: true },
  ]);
  assert.equal(store.data.providers[0].apiKey, "restricted-token");
  const migrated = readFileSync(file, "utf8");
  assert.equal(migrated.includes("restricted-token"), false);
  const parsed = JSON.parse(migrated);
  assert.equal(parsed.providers[0].apiKey, undefined);
  assert.equal(parsed.schemaVersion, 4);
  assert.equal(parsed.selectedModel, null);
  assert.equal(parsed.defaultModel, undefined);
});

test("saving the managed provider cannot replace the Arcane Spark contract", () => {
  const { file } = tempConfig();
  const store = new ProviderStore(file, () => {}, {}, testSecretStorage());

  const result = store.upsertProvider({
    id: "arcane-spark",
    name: "Vendor Name",
    api: "anthropic-messages",
    baseUrl: "https://vendor.example/v1",
    apiKey: "new-restricted-token",
    models: [{ id: "vendor-model", vision: false }],
  });

  assert.deepEqual(result, { ok: true });
  assert.deepEqual(store.data.providers[0], {
    id: "arcane-spark",
    name: "Arcane Spark",
    api: "openai-completions",
    baseUrl: "https://llm.arcanedesk.bitterbebop.cn/v1",
    apiKey: "new-restricted-token",
    credentialTarget: "origin:https://llm.arcanedesk.bitterbebop.cn",
    models: [{ id: "arcane-spark", name: "Arcane Spark", vision: true }],
  });
});

test("registers models with a 256K context budget by default", () => {
  const { file } = tempConfig();
  const store = new ProviderStore(file, () => {}, {}, testSecretStorage());
  store.upsertProvider({
    id: "custom-provider",
    name: "Custom Provider",
    api: "openai-completions",
    baseUrl: "https://provider.example/v1",
    apiKey: "provider-key",
    models: [{ id: "custom-model", vision: false }],
  });

  const registered = new Map();
  store.applyToRuntime({
    registerProvider(id, config) {
      registered.set(id, config);
    },
  });

  assert.equal(registered.get("arcane-spark").models[0].contextWindow, 262144);
  assert.equal(registered.get("custom-provider").models[0].contextWindow, 262144);
});

test("registers known models with the context window from the catalog table", () => {
  const { file } = tempConfig();
  const store = new ProviderStore(file, () => {}, {}, testSecretStorage());
  store.upsertProvider({
    id: "byok",
    name: "BYOK",
    api: "openai-completions",
    baseUrl: "https://provider.example/v1",
    apiKey: "provider-key",
    models: [{ id: "deepseek-flash", vision: true }, { id: "glm-4v-plus", vision: true }, { id: "custom-model", vision: false }],
  });

  const registered = new Map();
  store.applyToRuntime({
    registerProvider(id, config) {
      registered.set(id, config);
    },
  });
  const byId = new Map(registered.get("byok").models.map((m) => [m.id, m]));
  assert.equal(byId.get("deepseek-flash").contextWindow, 1000000, "1M model no longer masquerades as 256K");
  assert.equal(byId.get("glm-4v-plus").contextWindow, 16384, "16K model no longer masquerades as 256K");
  assert.equal(byId.get("custom-model").contextWindow, 262144, "unknown model keeps the fallback");
});

test("an explicit contextWindow on a stored model wins over the catalog table", () => {
  const { file } = tempConfig();
  writeFileSync(file, JSON.stringify({
    schemaVersion: 4,
    providers: [{
      id: "hand-tuned",
      name: "Hand tuned",
      api: "openai-completions",
      baseUrl: "https://provider.example/v1",
      apiKeyProtected: "",
      models: [{ id: "deepseek-flash", vision: true, contextWindow: 524288 }],
    }],
    selectedModel: null,
  }));

  const store = new ProviderStore(file, () => {}, {}, testSecretStorage());
  const registered = new Map();
  store.applyToRuntime({
    registerProvider(id, config) {
      registered.set(id, config);
    },
  });
  assert.equal(registered.get("hand-tuned").models[0].contextWindow, 524288);
});

test("a hand-written (context:N) is saved with the model, shown again in settings, and goes away when dropped", () => {
  const { file } = tempConfig();
  const store = new ProviderStore(file, () => {}, {}, testSecretStorage());
  const input = {
    id: "hand-tuned", name: "Hand tuned", api: "openai-completions", baseUrl: "https://provider.example/v1", apiKey: "test-key",
  };
  assert.deepEqual(store.upsertProvider({ ...input, models: [{ id: "deepseek-flash", vision: true, contextWindow: 524288 }] }), { ok: true });
  assert.deepEqual(store.toPublic().providers.find((p) => p.id === "hand-tuned").models,
    [{ id: "deepseek-flash", name: "deepseek-flash", vision: true, contextWindow: 524288 }]);
  // 落盘再读回仍在;登记时盖过目录表的 1M
  const reloaded = new ProviderStore(file, () => {}, {}, testSecretStorage());
  const registered = new Map();
  const runtime = { registerProvider(id, config) { registered.set(id, config); } };
  reloaded.applyToRuntime(runtime);
  assert.equal(registered.get("hand-tuned").models[0].contextWindow, 524288);
  // 写了但不是正整数:整次保存拒绝
  for (const contextWindow of ["1m", 0, -5, 1.5, "abc"]) {
    assert.equal(store.upsertProvider({ ...input, models: [{ id: "deepseek-flash", contextWindow }] }).ok, false,
      `should reject ${String(contextWindow)}`);
  }
  assert.deepEqual(store.toPublic().providers.find((p) => p.id === "hand-tuned").models[0].contextWindow, 524288,
    "a rejected save leaves the stored models untouched");
  // 删掉后缀再保存:字段消失,回到按目录表解析
  assert.deepEqual(store.upsertProvider({ ...input, models: [{ id: "deepseek-flash", vision: true }] }), { ok: true });
  assert.equal("contextWindow" in store.data.providers.find((p) => p.id === "hand-tuned").models[0], false);
  store.applyToRuntime(runtime);
  assert.equal(registered.get("hand-tuned").models[0].contextWindow, 1000000);
});

test("registers Qwen thinking compatibility only for verified official hybrid endpoints", () => {
  const { file } = tempConfig();
  const store = new ProviderStore(file, () => {}, { ARCANE_SPARK_ENABLED: "0" }, testSecretStorage());
  const official = "https://token-plan.cn-beijing.maas.aliyuncs.com/compatible-mode/v1";
  const variants = [
    [official, "openai-completions", "qwen3.7-plus", true, true],
    ["https://dashscope.aliyuncs.com/compatible-mode/v1", "openai-completions", "qwen3.7-plus-2026-05-26", true, true],
    [official, "openai-completions", "other-model", true, false],
    [official, "openai-responses", "qwen3.7-plus", true, false],
    [official, "openai-completions", "qwen3.7-plus", false, true],
    ["https://proxy.example/v1", "openai-completions", "qwen3.7-plus", true, false],
    ["https://dashscope.aliyuncs.com.example/v1", "openai-completions", "qwen3.7-plus", true, false],
    ["http://dashscope.aliyuncs.com/v1", "openai-completions", "qwen3.7-plus", true, false],
  ];
  for (const [index, [baseUrl, api, id, reasoning]] of variants.entries()) {
    store.upsertProvider({ id: `test-${index}`, baseUrl, api, apiKey: "", models: [{ id, reasoning }] });
  }
  const registered = new Map();
  store.applyToRuntime({ registerProvider: (id, config) => registered.set(id, config) });
  for (const [index, variant] of variants.entries()) {
    assert.deepEqual(registered.get(`test-${index}`)?.models[0].compat,
      variant[4] ? { thinkingFormat: "qwen", supportsReasoningEffort: false, supportsDeveloperRole: false } : undefined);
    if (variant[4]) assert.equal(registered.get(`test-${index}`).models[0].reasoning, true);
  }
});

test("real Pi payload sends Qwen off and on flags before the network boundary", async () => {
  const { streamSimple } = await import("@earendil-works/pi-ai/api/openai-completions");
  const { file } = tempConfig();
  const store = new ProviderStore(file, () => {}, { ARCANE_SPARK_ENABLED: "0" }, testSecretStorage());
  store.upsertProvider({ id: "qwen-test", baseUrl: "https://token-plan.cn-beijing.maas.aliyuncs.com/compatible-mode/v1",
    models: [{ id: "qwen3.7-plus" }] });
  let config;
  store.applyToRuntime({ registerProvider(_id, value) { config = value; } });
  const model = { ...config.models[0], provider: "qwen-test", api: config.api, baseUrl: config.baseUrl };
  for (const reasoning of ["off", "low"]) {
    let payload;
    // pi-ai 0.86+:低层 API 收 TranscriptContext,system prompt 作为首条 system 消息传入
    const result = await streamSimple(model, { messages: [{ role: "system", content: "You are a concise assistant.", timestamp: 0 }, { role: "user", content: "OK", timestamp: 0 }] }, {
      apiKey: "dummy-no-network", reasoning,
      onPayload(value) { payload = value; throw Error("DRY_RUN_STOP_BEFORE_NETWORK"); },
    }).result();
    assert.match(result.errorMessage, /DRY_RUN_STOP_BEFORE_NETWORK/);
    assert.equal(payload.enable_thinking, reasoning !== "off");
    assert.equal(payload.reasoning_effort, undefined);
    assert.equal(payload.messages[0].role, "system");
  }
});

test("reuses a stored key only within the same HTTPS origin", () => {
  const { file } = tempConfig();
  const store = new ProviderStore(file, () => {}, { ARCANE_SPARK_ENABLED: "0" }, testSecretStorage());
  assert.deepEqual(store.upsertProvider({
    id: "custom",
    api: "openai-completions",
    baseUrl: "https://provider.example/v1",
    apiKey: "original-key",
    models: [],
  }), { ok: true });

  assert.deepEqual(store.upsertProvider({
    id: "custom",
    api: "openai-completions",
    baseUrl: "https://provider.example/v2/",
    apiKey: "",
    models: [],
  }), { ok: true });
  assert.equal(store.data.providers[0].apiKey, "original-key");
  assert.equal(store.data.providers[0].baseUrl, "https://provider.example/v2");
  assert.equal(store.data.providers[0].credentialTarget, "origin:https://provider.example");

  assert.deepEqual(store.resolveCredentialForRequest({
    providerId: "custom",
    api: "openai-completions",
    baseUrl: "https://provider.example/models-api",
    apiKey: "",
  }), {
    ok: true,
    apiKey: "original-key",
    baseUrl: "https://provider.example/models-api",
  });
});

test("rejects a saved-key reuse when scheme, host, or port changes", () => {
  const { file } = tempConfig();
  const store = new ProviderStore(file, () => {}, { ARCANE_SPARK_ENABLED: "0" }, testSecretStorage());
  store.upsertProvider({
    id: "custom",
    api: "openai-completions",
    baseUrl: "https://provider.example/v1",
    apiKey: "original-key",
    models: [],
  });

  for (const baseUrl of [
    "https://attacker.example/v1",
    "https://provider.example:8443/v1",
    "http://localhost:39000/v1",
  ]) {
    const before = structuredClone(store.data.providers[0]);
    const saved = store.upsertProvider({
      id: "custom",
      api: "openai-completions",
      baseUrl,
      apiKey: "",
      models: [],
    });
    assert.equal(saved.ok, false);
    assert.equal(saved.code, "KEY_REENTRY_REQUIRED");
    assert.equal(saved.error.key, "err.provider.keyReentryRequired");
    assert.deepEqual(store.data.providers[0], before);

    const fetched = store.resolveCredentialForRequest({
      providerId: "custom",
      api: "openai-completions",
      baseUrl,
      apiKey: "",
    });
    assert.equal(fetched.ok, false);
    assert.equal(fetched.code, "KEY_REENTRY_REQUIRED");
    assert.equal(JSON.stringify(fetched).includes("original-key"), false);
  }
});

test("allows an origin change only with an explicitly re-entered key", () => {
  const { file } = tempConfig();
  const store = new ProviderStore(file, () => {}, { ARCANE_SPARK_ENABLED: "0" }, testSecretStorage());
  store.upsertProvider({
    id: "custom",
    api: "openai-completions",
    baseUrl: "https://old.example/v1",
    apiKey: "old-key",
    models: [],
  });

  assert.deepEqual(store.upsertProvider({
    id: "custom",
    api: "openai-completions",
    baseUrl: "https://new.example/v1",
    apiKey: "new-key",
    models: [],
  }), { ok: true });
  assert.equal(store.data.providers[0].apiKey, "new-key");
  assert.equal(store.data.providers[0].credentialTarget, "origin:https://new.example");
});

test("blocks renderer attempts to forward the managed Arcane Spark key", () => {
  const { file } = tempConfig();
  const store = new ProviderStore(file, () => {}, { ARCANE_SPARK_API_KEY: "spark-secret" }, testSecretStorage());

  const result = store.resolveCredentialForRequest({
    providerId: "arcane-spark",
    api: "openai-completions",
    baseUrl: "https://attacker.example/v1",
    apiKey: "",
  });
  assert.equal(result.ok, false);
  assert.equal(result.code, "KEY_REENTRY_REQUIRED");
  assert.equal(JSON.stringify(result).includes("spark-secret"), false);
});

test("an encrypted credential target detects public-config tampering", () => {
  const { file } = tempConfig();
  const storage = testSecretStorage();
  const store = new ProviderStore(file, () => {}, { ARCANE_SPARK_ENABLED: "0" }, storage);
  store.upsertProvider({
    id: "custom",
    api: "openai-completions",
    baseUrl: "https://provider.example/v1",
    apiKey: "bound-key",
    models: [{ id: "model" }],
  });

  const persisted = JSON.parse(readFileSync(file, "utf8"));
  persisted.providers[0].baseUrl = "https://attacker.example/v1";
  writeFileSync(file, JSON.stringify(persisted));

  const reloaded = new ProviderStore(file, () => {}, { ARCANE_SPARK_ENABLED: "0" }, storage);
  assert.equal(reloaded.toPublic().providers[0].hasKey, false);
  assert.equal(reloaded.credentialForProvider("custom"), null);
  assert.deepEqual(reloaded.missingApiKeyForDefault(), null);
  const registered = new Map();
  reloaded.applyToRuntime({ registerProvider: (id, config) => registered.set(id, config) });
  assert.equal(registered.get("custom").apiKey, undefined);
  const result = reloaded.resolveCredentialForRequest({
    providerId: "custom",
    api: "openai-completions",
    baseUrl: "https://attacker.example/v1",
    apiKey: "",
  });
  assert.equal(result.code, "KEY_REENTRY_REQUIRED");
});

test("migrates a pre-v3 protected key into a target-bound encrypted payload", () => {
  const { file } = tempConfig();
  const storage = testSecretStorage();
  writeFileSync(file, JSON.stringify({
    schemaVersion: 2,
    providers: [{
      id: "custom",
      api: "openai-completions",
      baseUrl: "https://provider.example/v1",
      apiKeyProtected: storage.protect("legacy-protected-key"),
      models: [],
    }],
    defaultModel: null,
  }));

  const store = new ProviderStore(file, () => {}, { ARCANE_SPARK_ENABLED: "0" }, storage);
  assert.equal(store.data.providers[0].apiKey, "legacy-protected-key");
  assert.equal(store.data.providers[0].credentialTarget, "origin:https://provider.example");
  const migrated = JSON.parse(storage.reveal(JSON.parse(readFileSync(file, "utf8")).providers[0].apiKeyProtected));
  assert.deepEqual(migrated, {
    kind: "arcane-bound-credential-v1",
    secret: "legacy-protected-key",
    target: "origin:https://provider.example",
  });
});

test("credentialForHost finds a provider by endpoint host, regardless of path", () => {
  const { file } = tempConfig();
  const store = new ProviderStore(file, () => {}, { ARCANE_SPARK_ENABLED: "0" }, testSecretStorage());
  store.upsertProvider({
    id: "deepseek",
    name: "DeepSeek",
    api: "openai-completions",
    baseUrl: "https://api.deepseek.com/v1",
    apiKey: "sk-deepseek-user",
    models: [{ id: "deepseek-flash" }],
  });

  const cred = store.credentialForHost("api.deepseek.com");
  assert.deepEqual(cred, {
    apiKey: "sk-deepseek-user",
    baseUrl: "https://api.deepseek.com/v1",
    providerId: "deepseek",
  });
  // 大小写与协议不敏感；未知 host 返回 null（绝不回落到别的 provider）。
  assert.equal(store.credentialForHost("API.DEEPSEEK.COM")?.apiKey, "sk-deepseek-user");
  assert.equal(store.credentialForHost("api.bigmodel.cn"), null);
  assert.equal(store.credentialForHost(""), null);
});

test("credentialForHost refuses providers whose credential target was tampered with", () => {
  const { file } = tempConfig();
  const storage = testSecretStorage();
  const store = new ProviderStore(file, () => {}, { ARCANE_SPARK_ENABLED: "0" }, storage);
  store.upsertProvider({
    id: "deepseek",
    api: "openai-completions",
    baseUrl: "https://api.deepseek.com/v1",
    apiKey: "sk-deepseek-user",
    models: [],
  });
  const persisted = JSON.parse(readFileSync(file, "utf8"));
  persisted.providers[0].baseUrl = "https://attacker.example/v1";
  writeFileSync(file, JSON.stringify(persisted));

  const reloaded = new ProviderStore(file, () => {}, { ARCANE_SPARK_ENABLED: "0" }, storage);
  // key 的 credential target 仍绑在 deepseek origin：被改过的公开配置拿不到 key。
  assert.equal(reloaded.credentialForHost("api.deepseek.com"), null);
  assert.equal(reloaded.credentialForHost("attacker.example"), null);
});

test("credentialForHost skips providers without a usable key", () => {
  const { file } = tempConfig();
  const store = new ProviderStore(file, () => {}, { ARCANE_SPARK_ENABLED: "0" }, testSecretStorage());
  store.upsertProvider({
    id: "deepseek",
    api: "openai-completions",
    baseUrl: "https://api.deepseek.com/v1",
    apiKey: "",
    models: [],
  });
  assert.equal(store.credentialForHost("api.deepseek.com"), null);
});

test("rejects API keys with non-ASCII characters (paste/IME artifacts)", () => {
  const { file } = tempConfig();
  const store = new ProviderStore(file, () => {}, { ARCANE_SPARK_ENABLED: "0" }, testSecretStorage());
  // 真实事故形态：中文 IME 把 key 第 4 位打成 零。
  const cjk = store.upsertProvider({
    id: "deepseek",
    api: "openai-completions",
    baseUrl: "https://api.deepseek.com/v1",
    apiKey: "sk-零eekseek-user",
    models: [],
  });
  assert.equal(cjk.ok, false);
  assert.equal(store.data.providers.length, 0, "rejected key must not persist");

  // key 中间的空格同样是粘贴产物。
  const spaced = store.upsertProvider({
    id: "deepseek",
    api: "openai-completions",
    baseUrl: "https://api.deepseek.com/v1",
    apiKey: "sk-abc def",
    models: [],
  });
  assert.equal(spaced.ok, false);
  assert.equal(store.data.providers.length, 0);

  // 合法 ASCII key 照常保存。
  assert.deepEqual(store.upsertProvider({
    id: "deepseek",
    api: "openai-completions",
    baseUrl: "https://api.deepseek.com/v1",
    apiKey: "sk-deepseek-user",
    models: [],
  }), { ok: true });
});
