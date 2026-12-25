import type { Command } from "commander";
import { CliError } from "../errors.js";
import { parseJsonInput, writeJson } from "../json.js";
import { emitSuccess, redactLocalPaths, writeArtifact, type Artifact } from "../output.js";
import { MtPageClient, withMtPage } from "../page-runtime.js";
import {
  projectWriteReceipt,
  withWriteReceiptDurability,
  type WriteReceiptIdentity,
} from "./receipts.js";
import type { MtHandlerContext } from "./types.js";

export function options(command: Command): Record<string, any> {
  return command.opts<Record<string, any>>();
}

export function requireYes(opts: Record<string, any>): void {
  if (opts.yes !== true) {
    throw new CliError(
      "INPUT_INVALID",
      "This command requires --yes after user confirmation"
    );
  }
}

export function rejectNoGmOnWrite(opts: Record<string, any>): void {
  if (opts.gm === false) {
    throw new CliError(
      "INPUT_INVALID",
      "--no-gm cannot be used on an mtcompat write path"
    );
  }
}

export function runtimeTimeout(opts: Record<string, any>, fallback = 30000): number {
  const value = Number.parseInt(String(opts.timeout ?? ""), 10);
  return Number.isFinite(value) && value > 0 ? value : fallback;
}

export function parseIntegerOption(
  value: unknown,
  name: string,
  fallback: number,
  minimum: number,
  maximum: number
): number {
  if (value === undefined) return fallback;
  const parsed = Number.parseInt(String(value), 10);
  if (!Number.isInteger(parsed) || parsed < minimum || parsed > maximum) {
    throw new CliError(
      "INPUT_INVALID",
      `${name} must be an integer between ${minimum} and ${maximum}`,
      { value }
    );
  }
  return parsed;
}

export function parseInclude(value: unknown): string[] {
  if (value === undefined) return [];
  if (typeof value !== "string") return [];
  return value
    .split(",")
    .map(entry => entry.trim())
    .filter(Boolean);
}

export async function readObjectJson(raw: unknown): Promise<Record<string, any>> {
  const parsed = await parseJsonInput(typeof raw === "string" ? raw : undefined);
  if (!parsed || typeof parsed !== "object" || Array.isArray(parsed)) {
    throw new CliError("INPUT_INVALID", "--json must be a JSON object");
  }
  return parsed as Record<string, any>;
}

/**
 * Resolve the JSON input for a command that accepts both `--json <value>` and
 * `--json-file <path>`: an inline value (or `@file`) wins over the file alias.
 */
export function resolveJsonArg(opts: Record<string, any>): string | undefined {
  if (typeof opts.json === "string" && opts.json.length > 0) return opts.json;
  if (typeof opts.jsonFile === "string" && opts.jsonFile.length > 0) return `@${opts.jsonFile}`;
  return undefined;
}

/** Read a `--json` / `--json-file` object payload (empty object when neither is passed). */
export async function readJsonObjectOpts(opts: Record<string, any>): Promise<Record<string, any>> {
  return readObjectJson(resolveJsonArg(opts));
}

const CONTENT_SEARCH_DOCUMENT_TYPES: Record<string, string> = {
  actor: "Actor",
  item: "Item",
  scene: "Scene",
  journal: "JournalEntry",
  journalentry: "JournalEntry",
  rolltable: "RollTable",
  table: "RollTable",
};

/**
 * `content-search` expects `documentType` (`Actor` …), and models frequently
 * pass `type` (the `compendium-browse` key) or `scope: "all"` / omitted `scope`.
 * Map `type` -> `documentType`; leave `scope` normalization / `"all"` fan-out
 * to the caller via `expandContentSearchScopes`.
 */
export function normalizeContentSearchArgs(
  args: Record<string, any>
): Record<string, any> {
  if (args.documentType !== undefined || typeof args.type !== "string") return { ...args };
  const { type, ...rest } = args;
  const mapped = CONTENT_SEARCH_DOCUMENT_TYPES[type.trim().toLowerCase()];
  return { ...rest, documentType: mapped ?? type };
}

/**
 * Determine which runtime `contentSearch` scopes to query.
 * - `scope: "world"` -> `["world"]`
 * - `scope: "compendium"` -> `["compendium"]`
 * - `scope: "all"` or omitted -> valid scopes for `documentType`
 *   (`Actor` -> `["world", "compendium"]`, `Scene` -> `["world"]`, `Item` -> `["compendium"]`;
 *    when `packIds` is present, only `"compendium"` is valid).
 */
export function expandContentSearchScopes(
  args: Record<string, any>
): Array<"world" | "compendium"> {
  if (args.scope === "world" || args.scope === "compendium") {
    return [args.scope];
  }
  if (args.scope !== undefined && args.scope !== "all") {
    return [args.scope as "world" | "compendium"];
  }
  if (args.packIds !== undefined) return ["compendium"];
  if (args.documentType === "Scene") return ["world"];
  if (args.documentType === "Item") return ["compendium"];
  if (args.documentType === "Actor") return ["world", "compendium"];
  return ["world", "compendium"];
}

/** Auto-fill `scope: "compendium"` on `compendium-browse` payloads when omitted. */
export function normalizeCompendiumBrowseArgs(
  args: Record<string, any>
): Record<string, any> {
  if (args.scope !== undefined) return args;
  return { ...args, scope: "compendium" };
}

/**
 * Normalize `scene-apply` JSON payloads:
 * - Strip unsupported `scene.padding` (Foundry SDK `sceneApply` accepts only
 *   `name`, `active`, `background`, `width`, `height`, `grid`).
 * - Map `tokens.delete` -> `tokens.deleteIds`.
 * - Wrap flat `tokens.update` entries (`{ tokenId, hidden: true }`) into
 *   `{ tokenId, changes: { hidden: true } }`.
 */
export function normalizeSceneApplyArgs(
  args: Record<string, any>
): Record<string, any> {
  const out: Record<string, any> = { ...args };
  delete out.readRef;
  if (out.scene && typeof out.scene === "object" && !Array.isArray(out.scene)) {
    const { padding: _padding, ...restScene } = out.scene as Record<string, any>;
    out.scene = restScene;
  }
  if (out.tokens && typeof out.tokens === "object" && !Array.isArray(out.tokens)) {
    const rawTokens = { ...(out.tokens as Record<string, any>) };
    if (rawTokens.delete !== undefined) {
      if (rawTokens.deleteIds === undefined) rawTokens.deleteIds = rawTokens.delete;
      delete rawTokens.delete;
    }
    if (Array.isArray(rawTokens.update)) {
      rawTokens.update = rawTokens.update.map((entry: unknown) => {
        if (!entry || typeof entry !== "object" || Array.isArray(entry)) return entry;
        const rec = entry as Record<string, any>;
        if ("changes" in rec) return rec;
        const { tokenId, id, ...changes } = rec;
        const resolvedId = tokenId ?? id;
        return resolvedId !== undefined ? { tokenId: resolvedId, changes } : rec;
      });
    }
    out.tokens = rawTokens;
  }
  return out;
}

/**
 * Normalize `conditions-set` JSON payloads:
 * - `targets[]`: map `{ kind: "actor", uuid }` -> `{ kind: "actor", actorUuid: uuid }`,
 *   and `{ kind: "token", uuid }` -> `{ kind: "token", tokenUuid: uuid }`.
 * - `conditions`: accept `{ add: ["prone"], remove: ["blinded"] }` object shorthand
 *   in addition to the canonical `[{ key: "prone", active: true }]` array.
 */
export function normalizeConditionsSetArgs(
  args: Record<string, any>
): Record<string, any> {
  const out: Record<string, any> = { ...args };
  if (Array.isArray(out.targets)) {
    out.targets = out.targets.map((entry: unknown) => {
      if (!entry || typeof entry !== "object" || Array.isArray(entry)) return entry;
      const rec = { ...(entry as Record<string, any>) };
      if (rec.kind === "actor" && typeof rec.uuid === "string" && rec.actorUuid === undefined) {
        rec.actorUuid = rec.uuid;
        delete rec.uuid;
      } else if (rec.kind === "token" && typeof rec.uuid === "string" && rec.tokenUuid === undefined) {
        rec.tokenUuid = rec.uuid;
        delete rec.uuid;
      }
      return rec;
    });
  }
  if (
    out.conditions &&
    typeof out.conditions === "object" &&
    !Array.isArray(out.conditions)
  ) {
    const condObj = out.conditions as { add?: unknown; remove?: unknown };
    if (Array.isArray(condObj.add) || Array.isArray(condObj.remove)) {
      const list: Array<{ key: string; active: boolean }> = [];
      for (const key of Array.isArray(condObj.add) ? condObj.add : []) {
        if (typeof key === "string" && key.trim()) list.push({ key: key.trim(), active: true });
      }
      for (const key of Array.isArray(condObj.remove) ? condObj.remove : []) {
        if (typeof key === "string" && key.trim()) list.push({ key: key.trim(), active: false });
      }
      out.conditions = list;
    }
  }
  return out;
}

/** Resolve `--script <value>` or `--script-file <path>` into a single input token. */
export function resolveScriptArg(opts: Record<string, any>): string | undefined {
  if (typeof opts.script === "string" && opts.script.length > 0) return opts.script;
  if (typeof opts.scriptFile === "string" && opts.scriptFile.length > 0) {
    return `@${opts.scriptFile}`;
  }
  return undefined;
}

/** Foundry-profile success envelope (`directCdp: true`). */
export function emitFoundry(data: unknown, action: string): void {
  writeJson({ ok: true, data, meta: { action, directCdp: true } });
}

export function emitMt(
  data: unknown,
  ctx: MtHandlerContext,
  action: string
): void {
  emitSuccess({
    data,
    meta: {
      profile: "mtcompat",
      page: ctx.page,
      action,
      target: { id: ctx.target.id },
    },
  });
}

export async function writeOut(
  opts: Record<string, any>,
  value: unknown
): Promise<Artifact | undefined> {
  if (typeof opts.out !== "string" || !opts.out) return undefined;
  return writeArtifact(opts.out, value);
}

export async function withAdopted<T>(
  ctx: MtHandlerContext,
  fn: (client: MtPageClient) => Promise<T>
): Promise<T> {
  const client = new MtPageClient(ctx.target);
  return withMtPage(client, async () => {
    await client.adoptRuntime();
    return fn(client);
  });
}

export async function finishWrite(
  ctx: MtHandlerContext,
  action: string,
  receipt: Record<string, any>,
  opts: Record<string, any>,
  identity: WriteReceiptIdentity
): Promise<void> {
  const stored = withWriteReceiptDurability(receipt);
  const data = projectWriteReceipt(stored, identity);
  if (typeof opts.out === "string" && opts.out) {
    try {
      data.artifact = await writeArtifact(opts.out, stored);
    } catch (error) {
      if (!(error instanceof CliError)) throw error;
      data.artifactError = {
        code: error.code,
        message: redactLocalPaths(error.message),
      };
      emitMt(data, ctx, action);
      process.exitCode = 1;
      return;
    }
  }
  emitMt(data, ctx, action);
}
