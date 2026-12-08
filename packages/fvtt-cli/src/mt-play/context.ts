export interface ContextProjectionOptions {
  tokenUuid?: string;
  actionQuery?: string;
  offset?: number;
  limit?: number;
}

interface ProjectedAction {
  tokenUuid: string | null;
  tokenId: string | null;
  tokenName: string | null;
  actionRef: string;
  id: string;
  name: string | null;
  itemId: string | null;
  activityId: string | null;
  resolution: string;
  available: boolean;
}

const DEFAULT_LIMIT = 50;
const MAX_LIMIT = 100;

function tokenActions(value: unknown): any[] {
  if (!value || typeof value !== "object") return [];
  const actions = (value as { actions?: unknown }).actions;
  return Array.isArray(actions) ? actions : [];
}

function lightToken(value: unknown): Record<string, any> | null {
  return value && typeof value === "object" ? (value as Record<string, any>) : null;
}

function actionAvailable(
  definition: Record<string, any>,
  light: Record<string, any> | null
): boolean {
  if ((definition.resolution ?? "auto") === "narrative") {
    const resource = definition.resource;
    if (!resource || resource.kind === "none") return true;
    const key = typeof resource.key === "string" ? resource.key : "";
    return Number(light?.resources?.[key] ?? 0) > 0;
  }
  const available = Array.isArray(light?.availableActionIds)
    ? light.availableActionIds
    : [];
  return available.includes(definition.id);
}

function matchesQuery(action: ProjectedAction, query: string): boolean {
  if (!query) return true;
  const haystack = [
    action.actionRef,
    action.id,
    action.name,
    action.itemId,
    action.activityId,
  ];
  return haystack.some(
    value => typeof value === "string" && value.toLocaleLowerCase().includes(query)
  );
}

export function projectContext(
  kind: "static" | "play",
  staticContext: Record<string, any>,
  playContext: Record<string, any>,
  options: ContextProjectionOptions = {}
): Record<string, any> {
  const base = kind === "static" ? staticContext : playContext;
  const staticCombatants = Array.isArray(staticContext?.combatants)
    ? staticContext.combatants
    : [];
  const playCombatants = Array.isArray(playContext?.combatants)
    ? playContext.combatants
    : [];

  const definitionsByToken = new Map<string, any[]>();
  for (const combatant of staticCombatants) {
    const tokenUuid = typeof combatant?.tokenUuid === "string" ? combatant.tokenUuid : "";
    if (tokenUuid) definitionsByToken.set(tokenUuid, tokenActions(combatant));
  }
  const lightByToken = new Map<string, Record<string, any> | null>();
  for (const combatant of playCombatants) {
    const tokenUuid = typeof combatant?.tokenUuid === "string" ? combatant.tokenUuid : "";
    if (tokenUuid) lightByToken.set(tokenUuid, lightToken(combatant));
  }

  const baseCombatants = Array.isArray(base?.combatants) ? base.combatants : [];
  const tokenFilter =
    typeof options.tokenUuid === "string" && options.tokenUuid
      ? options.tokenUuid
      : undefined;
  const query =
    typeof options.actionQuery === "string"
      ? options.actionQuery.toLocaleLowerCase()
      : "";
  const limit =
    Number.isInteger(options.limit) && (options.limit ?? 0) > 0
      ? Math.min(options.limit!, MAX_LIMIT)
      : DEFAULT_LIMIT;
  const offset =
    Number.isInteger(options.offset) && (options.offset ?? 0) > 0 ? options.offset! : 0;

  const combatants: Array<Record<string, any>> = [];
  const allActions: ProjectedAction[] = [];

  for (const combatant of baseCombatants) {
    const tokenUuid = typeof combatant?.tokenUuid === "string" ? combatant.tokenUuid : null;
    if (!tokenUuid) continue;
    if (tokenFilter && tokenUuid !== tokenFilter) continue;

    const definitions = definitionsByToken.get(tokenUuid) ?? [];
    const light = lightByToken.get(tokenUuid) ?? null;
    const projected: ProjectedAction[] = definitions.map(definition => ({
      tokenUuid,
      tokenId: typeof combatant.tokenId === "string" ? combatant.tokenId : null,
      tokenName: typeof combatant.name === "string" ? combatant.name : null,
      actionRef: String(definition.actionRef ?? ""),
      id: String(definition.id ?? ""),
      name: typeof definition.name === "string" ? definition.name : null,
      itemId: typeof definition.itemId === "string" ? definition.itemId : null,
      activityId:
        typeof definition.activityId === "string" ? definition.activityId : null,
      resolution: String(definition.resolution ?? "auto"),
      available: actionAvailable(definition, light),
    }));

    combatants.push({
      tokenUuid,
      tokenId: typeof combatant.tokenId === "string" ? combatant.tokenId : null,
      actorUuid: typeof combatant.actorUuid === "string" ? combatant.actorUuid : null,
      name: typeof combatant.name === "string" ? combatant.name : null,
      side: typeof combatant.side === "string" ? combatant.side : null,
      actionCount: projected.length,
    });
    allActions.push(...projected);
  }

  const filtered = allActions.filter(action => matchesQuery(action, query));
  const page = filtered.slice(offset, offset + limit);

  return {
    schema: base?.schema ?? "arcane.play.v1",
    contextRef: base?.contextRef ?? null,
    scope: base?.scope ?? {},
    turn: base?.turn ?? null,
    degraded: Array.isArray(base?.degraded) ? base.degraded : [],
    ...(kind === "play"
      ? {
          staticContextValid:
            typeof staticContext?.contextRef === "string" &&
            staticContext.contextRef === playContext?.contextRef,
        }
      : {}),
    combatants,
    total: filtered.length,
    offset,
    limit,
    nextOffset: offset + limit < filtered.length ? offset + limit : null,
    actions: page,
  };
}