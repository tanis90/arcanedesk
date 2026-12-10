import type { Command } from "commander";
import { CliError } from "../errors.js";
import { parseJsonInput } from "../json.js";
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