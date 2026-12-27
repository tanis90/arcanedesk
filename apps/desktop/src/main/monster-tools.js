// monster-tools.js — 5etools 怪物搜索与一键导入工具（M4）。
//
// 两个 prep 模式工具：
// - foundry_monster_search: 只读，调用 @arcanedesk/monster-5etools 的 searchMonsters，
//   支持中英文搜索与来源书过滤，无需 Foundry 页面就绪、无需审批。
// - foundry_monster_import: 写入（sequential），经审批门后调用 importMonsterPayload
//   拉取并 Clean-Room 转换为 dnd5e 5.x Actor + Activities，再将 buildFoundryImportScript()
//   派发到当前活跃的 Foundry /game 或 mt-compat play.html 页面执行。
import { Type } from "typebox";
import { Value } from "typebox/value";
import { defineTool } from "@earendil-works/pi-coding-agent";
import { evaluateNavigationSafe, readFoundryPageState } from "./foundry-web.js";
import { jsonSafe } from "./json-safe.js";

const MONSTER_PACKAGE_NAME = "@arcanedesk/monster-5etools";
const PAGE_INSPECT_TIMEOUT_MS = 3_000;
const PAGE_IMPORT_TIMEOUT_MS = 60_000;

let cachedModulePromise = null;

/** @template {import("typebox").TProperties} P @param {P} properties */
const exact = (properties) => Type.Object(properties, { additionalProperties: false });

const textResult = (data) => {
  const safe = jsonSafe(data);
  return { content: [{ type: /** @type {const} */ ("text"), text: JSON.stringify(safe) }], details: safe };
};

const searchParamsSchema = exact({
  query: Type.String({
    minLength: 1,
    maxLength: 200,
    description: "Chinese or English monster name, alias, or search keyword (e.g. '成年红龙', 'Adult Red Dragon', 'goblin').",
  }),
  source: Type.Optional(Type.String({
    minLength: 1,
    maxLength: 64,
    description: "Optional 5etools source book code filter (e.g. 'MM', 'XMM', 'MPMM', 'VGM', 'MTF').",
  })),
  limit: Type.Optional(Type.Integer({
    minimum: 1,
    maximum: 30,
    description: "Maximum number of matching monsters to return (1..30).",
  })),
});

const monsterOverridesSchema = exact({
  name: Type.Optional(Type.String({ minLength: 1, maxLength: 256, description: "Override the imported NPC Actor name." })),
  hp: Type.Optional(Type.Number({ minimum: 1, description: "Override max/current HP." })),
  ac: Type.Optional(Type.Number({ minimum: 0, description: "Override flat AC." })),
  cr: Type.Optional(Type.Number({ minimum: 0, description: "Override Challenge Rating (CR)." })),
});

const importParamsSchema = exact({
  id: Type.Optional(Type.String({
    minLength: 1,
    maxLength: 256,
    description: "Monster id returned by foundry_monster_search. Supply id or name (at least one is required).",
  })),
  name: Type.Optional(Type.String({
    minLength: 1,
    maxLength: 256,
    description: "Chinese or English monster name. Supply id or name (at least one is required).",
  })),
  source: Type.Optional(Type.String({
    minLength: 1,
    maxLength: 64,
    description: "Optional 5etools source book code (e.g. 'MM', 'XMM', 'MPMM') to disambiguate.",
  })),
  targetFolder: Type.Optional(Type.String({
    minLength: 1,
    maxLength: 256,
    description: "Optional Foundry Actor folder name to place the imported NPC into (created if missing).",
  })),
  overrides: Type.Optional(monsterOverridesSchema),
});

async function resolveMonsterExport(deps, key) {
  if (typeof deps?.[key] === "function") return deps[key];
  if (!cachedModulePromise) {
    cachedModulePromise = import(MONSTER_PACKAGE_NAME).catch((error) => {
      cachedModulePromise = null;
      throw error;
    });
  }
  const mod = await cachedModulePromise;
  if (typeof mod?.[key] !== "function") {
    throw new Error(`CAPABILITY_UNAVAILABLE: ${MONSTER_PACKAGE_NAME} does not export ${key}`);
  }
  return mod[key];
}

function errorCodeOf(error, fallback) {
  if (typeof error?.code === "string" && error.code) return error.code;
  const message = String(error?.message ?? error ?? "");
  const matched = /^([A-Z][A-Z0-9_]+):/.exec(message);
  return matched ? matched[1] : fallback;
}

function nonEmptyTrimmed(value) {
  return typeof value === "string" ? value.trim() : "";
}

function buildImportSummary(params) {
  const target = nonEmptyTrimmed(params.overrides?.name)
    || nonEmptyTrimmed(params.name)
    || nonEmptyTrimmed(params.id)
    || "monster";
  const sourcePart = nonEmptyTrimmed(params.source) ? ` (${nonEmptyTrimmed(params.source)})` : "";
  const folderPart = nonEmptyTrimmed(params.targetFolder) ? ` into folder "${nonEmptyTrimmed(params.targetFolder)}"` : "";
  return `Import 5etools monster ${target}${sourcePart}${folderPart}`;
}

function buildPageExpression(scriptSource, payload) {
  const cleaned = String(scriptSource ?? "").trim().replace(/;+$/, "");
  if (!cleaned) throw new Error("CAPABILITY_UNAVAILABLE: buildFoundryImportScript() returned an empty script");
  const payloadJsonLiteral = JSON.stringify(JSON.stringify(payload));
  return `(${cleaned})(${payloadJsonLiteral})`;
}

async function runWithBrowserLease(host, signal, operation) {
  const binding = typeof host?.currentBrowserBinding === "function" ? host.currentBrowserBinding() : null;
  if (typeof host?.withBrowserLease === "function") {
    return host.withBrowserLease("tool", signal, () => operation(binding), { binding });
  }
  return operation(binding);
}

/**
 * Definitions are mode-independent; activation belongs to the host's explicit allowlist.
 * @param {any} host
 * @param {{
 *   searchMonsters?: (params: any) => any,
 *   importMonsterPayload?: (params: any, options?: any) => Promise<any>,
 *   buildFoundryImportScript?: () => string,
 *   evaluate?: typeof evaluateNavigationSafe,
 *   inspectPage?: typeof readFoundryPageState,
 * }} [deps]
 */
export function createMonsterTools(host, deps = {}) {
  const evaluate = deps.evaluate ?? evaluateNavigationSafe;
  const inspectPage = deps.inspectPage ?? readFoundryPageState;

  const monsterSearch = defineTool({
    name: "foundry_monster_search",
    label: "Search 5etools Monsters",
    description:
      "Search the local 5etools D&D 5e monster index by Chinese or English name, alias, or keyword, with optional source book filter and result limit (1..30). " +
      "Read-only and requires no open Foundry page or approval; works before or during prep. " +
      "Returns { query, total, results: [{ id, en, zh, source, cr, type, size }] }. Use the returned id or name+source with foundry_monster_import.",
    parameters: searchParamsSchema,
    execute: async (_toolCallId, params) => {
      if (!Value.Check(searchParamsSchema, params)) {
        return textResult({
          status: "rejected",
          code: "INPUT_INVALID",
          message: "Invalid monster search parameters; supply a non-empty query string, optional source, and optional limit (1..30).",
        });
      }
      const query = nonEmptyTrimmed(params.query);
      if (!query) {
        return textResult({
          status: "rejected",
          code: "INPUT_INVALID",
          message: "query must not be blank.",
        });
      }
      try {
        const searchMonsters = await resolveMonsterExport(deps, "searchMonsters");
        const source = nonEmptyTrimmed(params.source);
        const result = await searchMonsters({
          query,
          ...(source ? { source } : {}),
          ...(params.limit !== undefined ? { limit: params.limit } : {}),
        });
        return textResult(result);
      } catch (error) {
        return textResult({
          status: "rejected",
          code: errorCodeOf(error, "MONSTER_SEARCH_FAILED"),
          message: String(error?.message ?? error),
        });
      }
    },
  });

  const monsterImport = defineTool({
    name: "foundry_monster_import",
    label: "Import 5etools Monster",
    description:
      "Fetch a D&D 5e monster from 5etools (auto-fallback Chinese -> English), convert it to a Clean-Room dnd5e 5.x NPC Actor with native Activities, " +
      "and create it in the active Foundry VTT (/game) or ArcaneMap mt-compat (play.html) world. " +
      "Supply at least id (from foundry_monster_search) or name, plus optional source, targetFolder, and stat overrides ({ name, hp, ac, cr }). " +
      "Requires a ready GM world page and DM approval (when approvals are enabled). Returns a structured receipt with actorUuid, name, source, origin, itemCount, activitiesCount, and fellBackToEnglish. " +
      "Never replay indeterminate results without inspecting world Actors first. Prep-only.",
    parameters: importParamsSchema,
    executionMode: "sequential",
    execute: async (_toolCallId, params, signal) => {
      if (!Value.Check(importParamsSchema, params)) {
        return textResult({
          status: "rejected",
          code: "INPUT_INVALID",
          message: "Invalid monster import parameters; check field types and allowed keys.",
        });
      }
      const id = nonEmptyTrimmed(params.id);
      const name = nonEmptyTrimmed(params.name);
      if (!id && !name) {
        return textResult({
          status: "rejected",
          code: "INPUT_INVALID",
          message: "At least one of id or name is required to import a monster.",
        });
      }
      if (signal?.aborted) {
        return textResult({ status: "rejected", code: "ABORTED", message: "Cancelled before dispatch." });
      }

      // Reject mt-compat lobby/auth pages before prompting for approval.
      let panel = null;
      try {
        panel = host?.lobbyClient?.()?.classifyPanelUrl?.();
      } catch {
        panel = null;
      }
      if (panel && (panel.kind === "lobby" || panel.kind === "auth")) {
        return textResult({
          status: "rejected",
          code: "PROFILE_MISMATCH",
          message: "foundry_monster_import requires an active Foundry /game or mt-compat play.html page; lobby and login pages are not supported.",
        });
      }

      if (typeof host?.maybeRequestApproval === "function") {
        const approved = await host.maybeRequestApproval({
          tool: "foundry_monster_import",
          summary: buildImportSummary(params),
          args: params,
        });
        if (!approved) {
          return textResult({ status: "rejected", code: "DECLINED", message: "DM declined; do not retry." });
        }
      }

      if (signal?.aborted) {
        return textResult({ status: "rejected", code: "ABORTED", message: "Cancelled before dispatch." });
      }

      const source = nonEmptyTrimmed(params.source);
      const targetFolder = nonEmptyTrimmed(params.targetFolder);
      const cleanParams = {
        ...(id ? { id } : {}),
        ...(name ? { name } : {}),
        ...(source ? { source } : {}),
        ...(targetFolder ? { targetFolder } : {}),
        ...(params.overrides ? { overrides: params.overrides } : {}),
      };

      let payload;
      let scriptSource;
      try {
        const [importMonsterPayload, buildFoundryImportScript] = await Promise.all([
          resolveMonsterExport(deps, "importMonsterPayload"),
          resolveMonsterExport(deps, "buildFoundryImportScript"),
        ]);
        payload = await importMonsterPayload(cleanParams, signal ? { signal } : undefined);
        scriptSource = buildFoundryImportScript();
      } catch (error) {
        return textResult({
          status: "rejected",
          code: errorCodeOf(error, "MONSTER_PAYLOAD_FAILED"),
          message: String(error?.message ?? error),
        });
      }

      if (signal?.aborted) {
        return textResult({ status: "rejected", code: "ABORTED", message: "Cancelled before page execution." });
      }

      let expression;
      try {
        expression = buildPageExpression(scriptSource, payload);
      } catch (error) {
        return textResult({
          status: "rejected",
          code: errorCodeOf(error, "MONSTER_SCRIPT_INVALID"),
          message: String(error?.message ?? error),
        });
      }

      try {
        return await runWithBrowserLease(host, signal, async (binding) => {
          const view = binding ? binding.getMyView?.() : host?.getFoundryView?.();
          const webContents = view?.webContents;
          if (!webContents || webContents.isDestroyed?.()) {
            return textResult({
              status: "rejected",
              code: "CAPABILITY_UNAVAILABLE",
              message: "No Foundry panel is open yet — call foundry_open first and wait for the world to finish loading.",
            });
          }

          const profileId = host?.panelProfileId?.() ?? undefined;
          const inspected = await inspectPage(webContents, {
            timeoutMs: PAGE_INSPECT_TIMEOUT_MS,
            signal,
            ...(profileId ? { profileId } : {}),
          });
          if (!inspected?.ok) {
            return textResult({
              status: "rejected",
              code: "PAGE_UNAVAILABLE",
              message: `Foundry page could not be inspected before monster import: ${inspected?.error ?? inspected?.status ?? "unknown"}`,
            });
          }
          if (!inspected.state?.ready || !inspected.state?.gm) {
            return textResult({
              status: "rejected",
              code: "PAGE_NOT_READY",
              message: "The active Foundry /game or mt-compat play.html page must be loaded (game.ready) with a GM user before importing a monster.",
            });
          }

          const outcome = await evaluate(webContents, expression, {
            timeoutMs: PAGE_IMPORT_TIMEOUT_MS,
            signal,
          });

          if (outcome.status === "aborted") {
            return textResult({ status: "rejected", code: "ABORTED", message: "Monster import was cancelled." });
          }
          if (outcome.status === "timeout") {
            return textResult({
              status: "indeterminate",
              code: "TIMEOUT",
              message: `Monster import timed out after ${outcome.timeoutMs}ms; inspect world Actors before retrying.`,
            });
          }
          if (outcome.status === "navigated") {
            return textResult({
              status: "indeterminate",
              code: "NAVIGATED",
              url: outcome.url,
              message: "The Foundry page navigated during monster import; inspect world Actors before retrying.",
            });
          }
          if (outcome.status !== "completed") {
            return textResult({
              status: "rejected",
              code: "EVALUATION_FAILED",
              message: outcome.error ?? "Monster import script failed in page.",
            });
          }

          const pageResult = outcome.value && typeof outcome.value === "object" ? outcome.value : null;
          if (!pageResult) {
            return textResult({
              status: "rejected",
              code: "INVALID_PAGE_RESULT",
              message: "Monster import script returned an empty or non-object result.",
            });
          }
          if (pageResult.status === "rejected" || pageResult.status === "error") {
            return textResult(pageResult);
          }

          const meta = payload?.meta && typeof payload.meta === "object" ? payload.meta : {};
          const receipt = {
            status: pageResult.status ?? "completed",
            actorUuid: pageResult.actorUuid ?? null,
            ...(pageResult.actorId ? { actorId: pageResult.actorId } : {}),
            name: pageResult.name ?? payload?.actorData?.name ?? meta.zhName ?? meta.enName ?? null,
            source: pageResult.source ?? meta.source ?? (source || null),
            origin: pageResult.origin ?? meta.origin ?? null,
            itemCount: pageResult.itemCount ?? (Array.isArray(payload?.itemsData) ? payload.itemsData.length : 0),
            activitiesCount: pageResult.activitiesCount ?? 0,
            fellBackToEnglish: Boolean(pageResult.fellBackToEnglish ?? meta.fellBackToEnglish ?? false),
            ...(meta.enName ? { enName: meta.enName } : {}),
            ...(meta.zhName ? { zhName: meta.zhName } : {}),
            ...(meta.targetFolder ? { targetFolder: meta.targetFolder } : targetFolder ? { targetFolder } : {}),
          };
          return textResult(receipt);
        });
      } catch (error) {
        return textResult({
          status: "rejected",
          code: errorCodeOf(error, "MONSTER_IMPORT_FAILED"),
          message: String(error?.message ?? error),
        });
      }
    },
  });

  return [monsterSearch, monsterImport];
}
