import { CliError } from "../errors.js";
import { canonicalJson, sha256Hex } from "../output.js";

export function planSha256(plan: unknown): string {
  return `sha256:${sha256Hex(canonicalJson(plan))}`;
}

export function normalizePlanHash(value: unknown): string {
  if (typeof value !== "string") {
    throw new CliError(
      "INPUT_INVALID",
      "--expected-plan-sha256 must be a 64-character hex digest"
    );
  }
  const raw = value.trim().replace(/^sha256:/i, "");
  if (!/^[0-9a-f]{64}$/i.test(raw)) {
    throw new CliError(
      "INPUT_INVALID",
      "--expected-plan-sha256 must be a 64-character hex digest"
    );
  }
  return `sha256:${raw.toLowerCase()}`;
}

export interface PlanSummary {
  kind?: string;
  entryCount?: number;
  assetCount?: number;
  packs?: number;
  totals?: Record<string, unknown>;
  [key: string]: unknown;
}

export function planSummary(plan: unknown): PlanSummary {
  const summary: PlanSummary = {};
  if (!plan || typeof plan !== "object" || Array.isArray(plan)) return summary;
  const record = plan as Record<string, unknown>;
  if (typeof record.kind === "string") summary.kind = record.kind;
  const totals =
    record.totals && typeof record.totals === "object" && !Array.isArray(record.totals)
      ? (record.totals as Record<string, unknown>)
      : null;
  if (totals) {
    summary.totals = { ...totals };
    if (typeof totals.entries === "number") summary.entryCount = totals.entries;
    if (typeof totals.assets === "number") summary.assetCount = totals.assets;
    if (typeof totals.packs === "number") summary.packs = totals.packs;
  }
  for (const key of ["entryCount", "assetCount", "packCount"] as const) {
    if (typeof record[key] === "number" && summary[key] === undefined) {
      summary[key] = record[key];
    }
  }
  return summary;
}

export interface ProjectedPackEntry {
  id: string;
  name: string;
  type: string;
  level?: number;
}

export function projectPackEntry(entry: unknown): ProjectedPackEntry {
  const record = entry && typeof entry === "object" ? (entry as Record<string, unknown>) : {};
  const projected: ProjectedPackEntry = {
    id: String(record.id ?? ""),
    name: String(record.name ?? ""),
    type: String(record.type ?? ""),
  };
  if (typeof record.level === "number") projected.level = record.level;
  return projected;
}

export function projectPackSummary(pack: unknown): Record<string, unknown> {
  const record = pack && typeof pack === "object" ? (pack as Record<string, unknown>) : {};
  const projected: Record<string, unknown> = {
    packId: String(record.packId ?? ""),
    name: String(record.name ?? ""),
  };
  for (const key of ["label", "type", "version", "moduleId"] as const) {
    if (typeof record[key] === "string") projected[key] = record[key];
  }
  if (typeof record.entryCount === "number") projected.entryCount = record.entryCount;
  return projected;
}

export function projectPackPage(value: unknown): Record<string, unknown> {
  const record = value && typeof value === "object" ? (value as Record<string, unknown>) : {};
  return {
    pack: projectPackSummary(record.pack),
    revision: record.revision ?? null,
    entries: Array.isArray(record.entries) ? record.entries.map(projectPackEntry) : [],
    total: typeof record.total === "number" ? record.total : 0,
    nextCursor: record.nextCursor ?? null,
    query: record.query ?? null,
    limit: record.limit ?? null,
  };
}

export function projectPackList(value: unknown): Record<string, unknown> {
  const record = value && typeof value === "object" ? (value as Record<string, unknown>) : {};
  const modules = Array.isArray(record.modules)
    ? record.modules.map(module => {
        const entry =
          module && typeof module === "object" ? (module as Record<string, unknown>) : {};
        return {
          moduleId: String(entry.moduleId ?? ""),
          title: String(entry.title ?? ""),
          packs: Array.isArray(entry.packs) ? entry.packs.map(projectPackSummary) : [],
        };
      })
    : [];
  return {
    revision: record.revision ?? null,
    modules,
    packCount: typeof record.packCount === "number" ? record.packCount : 0,
    total: typeof record.total === "number" ? record.total : 0,
    limit: record.limit ?? null,
    nextCursor: record.nextCursor ?? null,
  };
}

export interface ProjectedRuleset {
  id: string;
  label: string;
  system: string | null;
  supportLevel?: string;
}

export function projectRulesets(value: unknown): ProjectedRuleset[] {
  const record = value && typeof value === "object" ? (value as Record<string, unknown>) : {};
  const list = Array.isArray(record.rulesets)
    ? record.rulesets
    : Array.isArray(value)
      ? value
      : [];
  const rulesets: ProjectedRuleset[] = [];
  for (const item of list) {
    if (typeof item === "string" && item) {
      rulesets.push({ id: item, label: item, system: null });
      continue;
    }
    if (!item || typeof item !== "object") continue;
    const entry = item as Record<string, unknown>;
    if (typeof entry.id !== "string" || !entry.id) continue;
    rulesets.push({
      id: entry.id,
      label: typeof entry.label === "string" ? entry.label : entry.id,
      system: typeof entry.system === "string" ? entry.system : null,
      ...(typeof entry.supportLevel === "string" ? { supportLevel: entry.supportLevel } : {}),
    });
  }
  return rulesets;
}