export interface WriteReceiptIdentity {
  actorUuid?: string;
  sceneUuid?: string;
}

const MAX_WARNINGS = 50;
const MAX_WARNING_LENGTH = 500;

function projectWarnings(value: unknown): string[] | undefined {
  if (!Array.isArray(value)) return undefined;
  return value.slice(0, MAX_WARNINGS).map(warning => {
    const text = typeof warning === "string" ? warning : JSON.stringify(warning);
    return text.length > MAX_WARNING_LENGTH
      ? text.slice(0, MAX_WARNING_LENGTH)
      : text;
  });
}

const CURRENT_RUNTIME_DURABILITY = Object.freeze({
  status: "not-verified",
  verificationScope: "current-runtime",
});

const DURABILITY_STATUSES = new Set(["completed", "partial", "indeterminate"]);

export function withWriteReceiptDurability(
  receipt: Record<string, any>
): Record<string, any> {
  if (receipt.durability !== undefined) return receipt;
  if (!DURABILITY_STATUSES.has(String(receipt.status))) return receipt;
  return { ...receipt, durability: { ...CURRENT_RUNTIME_DURABILITY } };
}

export function projectWriteReceipt(
  receipt: Record<string, any>,
  identity: WriteReceiptIdentity = {}
): Record<string, any> {
  const source = withWriteReceiptDurability(receipt);
  const projected: Record<string, any> = {
    status: source.status ?? null,
  };
  if (source.code !== undefined) projected.code = source.code;
  if (source.message !== undefined) projected.message = source.message;
  const actorUuid = source.actorUuid ?? identity.actorUuid;
  const sceneUuid = source.sceneUuid ?? identity.sceneUuid;
  if (actorUuid !== undefined) projected.actorUuid = actorUuid;
  if (sceneUuid !== undefined) projected.sceneUuid = sceneUuid;
  if (source.revision !== undefined) projected.revision = source.revision;
  if (source.steps !== undefined) projected.steps = source.steps;
  const warnings = projectWarnings(source.warnings);
  if (warnings !== undefined) projected.warnings = warnings;
  if (source.verification !== undefined) projected.verification = source.verification;
  if (source.recovered !== undefined) projected.recovered = source.recovered;
  if (source.dataPath !== undefined) projected.dataPath = source.dataPath;
  if (source.durability !== undefined) projected.durability = source.durability;
  return projected;
}

export function projectTurnReceipt(receipt: Record<string, any>): Record<string, any> {
  const projected: Record<string, any> = {
    status: receipt.status ?? null,
  };
  if (receipt.code !== undefined) projected.code = receipt.code;
  if (receipt.message !== undefined) projected.message = receipt.message;
  if (receipt.completed !== undefined) projected.completed = receipt.completed;
  if (receipt.requested !== undefined) projected.requested = receipt.requested;
  if (receipt.advance !== undefined) projected.advance = receipt.advance;
  if (receipt.retry !== undefined) projected.retry = receipt.retry;
  if (Array.isArray(receipt.actions)) {
    projected.actions = receipt.actions.map((action: any) => ({
      actionId: action?.actionId ?? null,
      started: action?.started === true,
      completed: action?.completed === true,
      error: action?.error ?? null,
    }));
  }
  if (receipt.receipt !== undefined) projected.receipt = receipt.receipt;
  const warnings = projectWarnings(receipt.warnings);
  if (warnings !== undefined) projected.warnings = warnings;
  return projected;
}

export function compactArtifactResult(
  result: Record<string, any>,
  artifact: unknown
): Record<string, any> {
  const summary: Record<string, any> = { artifact };
  for (const key of ["status", "schema", "battleId", "ended", "total", "nextCursor"]) {
    if (result?.[key] !== undefined) summary[key] = result[key];
  }
  const counts: Record<string, number> = {};
  for (const [key, value] of Object.entries(result ?? {})) {
    if (Array.isArray(value)) counts[key] = value.length;
  }
  if (Object.keys(counts).length > 0) summary.counts = counts;
  if (result?.turn !== undefined) summary.turn = result.turn;
  if (Array.isArray(result?.combatants)) {
    summary.combatantCount = result.combatants.length;
  }
  return summary;
}