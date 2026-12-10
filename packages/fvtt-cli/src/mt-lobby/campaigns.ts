import { CliError } from "../errors.js";
import type { LobbyClient } from "./client.js";

export interface CampaignRef {
  packId: string;
  ownerPid?: string | null;
  addedAt?: string | null;
  missing?: boolean;
  [key: string]: unknown;
}

export interface CampaignPacksView extends Record<string, unknown> {
  campaignId: string;
  revision: unknown;
  refs: CampaignRef[];
}

export async function readCampaignPacksAll(
  client: LobbyClient,
  campaignId: string,
  timeoutMs: number
): Promise<CampaignPacksView> {
  const first = await client.call<Record<string, unknown>>(
    "lobbyCampaignPacksGet",
    { campaignId, includeBuiltins: false },
    { timeoutMs }
  );
  const refs: CampaignRef[] = Array.isArray(first.refs)
    ? (first.refs as CampaignRef[])
    : [];
  let cursor =
    typeof first.nextRefCursor === "string" && first.nextRefCursor
      ? first.nextRefCursor
      : null;
  let pages = 1;
  while (cursor) {
    if (pages >= 1000) {
      throw new CliError(
        "INPUT_INVALID",
        "Campaign pack pagination exceeded the safety limit"
      );
    }
    const next = await client.call<Record<string, unknown>>(
      "lobbyCampaignPacksGet",
      { campaignId, includeBuiltins: false, cursor },
      { timeoutMs }
    );
    if (String(next.revision) !== String(first.revision)) {
      throw new CliError(
        "REVISION_MISMATCH",
        "Campaign pack revision changed while reading pages",
        { expected: first.revision ?? null, actual: next.revision ?? null }
      );
    }
    if (Array.isArray(next.refs)) refs.push(...(next.refs as CampaignRef[]));
    cursor =
      typeof next.nextRefCursor === "string" && next.nextRefCursor
        ? next.nextRefCursor
        : null;
    pages += 1;
  }
  return {
    ...first,
    campaignId,
    revision: first.revision ?? null,
    refs,
    nextRefCursor: null,
  };
}

export interface CampaignRefDiff {
  added: string[];
  removed: string[];
}

export function diffCampaignRefs(
  refs: CampaignRef[],
  add: string[],
  remove: string[]
): CampaignRefDiff {
  const present = new Set(refs.map(ref => String(ref.packId)));
  return {
    added: add.filter(id => !present.has(id)),
    removed: remove.filter(id => present.has(id)),
  };
}

export function normalizeEnabledSourcesPatch(
  value: unknown
): Record<string, boolean> | undefined {
  if (value === undefined) return undefined;
  if (!value || typeof value !== "object" || Array.isArray(value)) {
    throw new CliError("INPUT_INVALID", "enabledSourcesPatch must be an object");
  }
  const source = value as Record<string, unknown>;
  const patch: Record<string, boolean> = {};
  for (const key of ["srd2014", "srd2024"]) {
    if (typeof source[key] === "boolean") patch[key] = source[key] as boolean;
  }
  if (Object.keys(patch).length === 0) {
    throw new CliError(
      "INPUT_INVALID",
      "enabledSourcesPatch needs srd2014 or srd2024 booleans"
    );
  }
  return patch;
}