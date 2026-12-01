// ProviderCatalog — 内置 provider 预设与模型能力表(provider-catalog.json)。
// 解决 pi 的缺省陷阱:模型定义不显式声明 input 就按 ["text"] 处理,图片被静默降级。
// 这里给设置页两个能力:① 选预设自动带出模型清单;② 已知模型自动预勾 vision。
// 同一张表里的 contextWindow 记录已知模型的上下文窗口:pi 按「窗口 − 预留」触发压缩,
// 用户自建 provider 的模型条目不带这个字段,不查表的话全部落回 256K 兜底值。
import { readFileSync } from "node:fs";
import path from "node:path";
import { fileURLToPath } from "node:url";
import { err } from "./i18n-error.mjs";
import { validateProviderBaseUrl } from "./provider-endpoint.js";

const catalogPath = path.join(path.dirname(fileURLToPath(import.meta.url)), "provider-catalog.json");
const catalog = JSON.parse(readFileSync(catalogPath, "utf8"));

const visionPatterns = (catalog.vision?.patterns ?? []).map((p) => new RegExp(p, "i"));
const visionExact = new Map(Object.entries(catalog.vision?.exact ?? {}).map(([k, v]) => [k.toLowerCase(), v]));

const contextWindow = catalog.contextWindow ?? {};
const contextWindowExact = new Map(Object.entries(contextWindow.exact ?? {}).map(([k, v]) => [k.toLowerCase(), v]));
const contextWindowPatterns = (contextWindow.patterns ?? []).map((p) => ({ re: new RegExp(p.pattern, "i"), value: p.value }));

/** 模型是否支持图片输入:exact 实测表优先,其次启发式 pattern,默认 false(保守)。 */
export function resolveVision(modelId) {
  const id = String(modelId ?? "").toLowerCase();
  if (visionExact.has(id)) return visionExact.get(id);
  return visionPatterns.some((re) => re.test(id));
}

/**
 * 模型的上下文窗口(token):exact 表优先,其次 patterns;都没有返回 null,由调用方
 * 回落默认值。只按模型 id 解析——窗口是模型本身的属性,不随托管方变。
 */
export function resolveContextWindow(modelId) {
  const id = String(modelId ?? "").toLowerCase();
  if (contextWindowExact.has(id)) return contextWindowExact.get(id);
  const hit = contextWindowPatterns.find((p) => p.re.test(id));
  return hit ? hit.value : null;
}

/** 给设置页的预设视图:模型清单带上 vision 预勾与已知窗口;nameEn 供英文界面取显示名。 */
export function listPresets() {
  return catalog.providers.map((p) => ({
    id: p.id,
    name: p.name,
    nameEn: p.nameEn ?? null,
    api: p.api,
    baseUrl: p.baseUrl,
    models: (p.models ?? []).map((id) => ({ id, vision: resolveVision(id), contextWindow: resolveContextWindow(id) })),
  }));
}

/**
 * 用 API key 调 OpenAI 兼容端点的 GET /models 拉取可用模型,逐个标注 vision 与已知窗口。
 * 仅支持 openai-completions 类端点;其他 API 类型(anthropic/google)由调用方拦截。
 */
export async function fetchModels({ baseUrl, apiKey }) {
  if (!String(baseUrl ?? "").trim()) return { ok: false, error: err("err.fetch.needBaseUrl") };
  const endpoint = validateProviderBaseUrl(baseUrl);
  if (!endpoint.ok) return endpoint;
  if (!apiKey) return { ok: false, error: err("err.fetch.needApiKey") };
  let res;
  try {
    res = await fetch(`${endpoint.baseUrl}/models`, {
      method: "GET",
      headers: { Authorization: `Bearer ${apiKey}` },
      redirect: "error",
      signal: AbortSignal.timeout(15000),
    });
  } catch (error) {
    return { ok: false, error: err("err.fetch.requestFailed", { error: error.message }) };
  }
  const body = await res.json().catch(() => null);
  if (!res.ok) {
    const detail = body?.error?.message ?? JSON.stringify(body)?.slice(0, 200) ?? "";
    return { ok: false, error: `HTTP ${res.status} ${detail}`.trim() };
  }
  const ids = (body?.data ?? []).map((m) => m?.id).filter(Boolean);
  if (ids.length === 0) return { ok: false, error: err("err.fetch.noModels") };
  return { ok: true, models: ids.sort().map((id) => ({ id, vision: resolveVision(id), contextWindow: resolveContextWindow(id) })) };
}
