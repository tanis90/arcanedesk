import { evaluateNavigationSafe } from "./foundry-web.js";

// Read at admission, outside the write queue: selection must not drift while a task waits.
// This fixed expression reads identity only and has no Document or navigation side effects.
const INPUT_CONTEXT = `(() => {
  const game = globalThis.game, canvas = globalThis.canvas;
  if (!game?.ready || !game.user?.isGM) return null;
  return { world: { origin: location.origin, id: game.world?.id ?? null },
    sceneUuid: canvas?.scene?.uuid ?? null,
    selectedTokenUuids: (canvas?.tokens?.controlled ?? []).map(token => token.document?.uuid).filter(Boolean) };
})()`;

const WORLD_CONTEXT = `(() => {
  const game = globalThis.game;
  if (!game?.ready || !game.user?.isGM) return null;
  return { origin: location.origin, id: game.world?.id ?? null };
})()`;

export async function captureFoundryInputContext(webContents) {
  if (!webContents || webContents.isDestroyed?.()) return null;
  const result = await evaluateNavigationSafe(webContents, INPUT_CONTEXT, { timeoutMs: 3000 });
  if (result.status !== "completed" || !result.value?.world?.origin || !result.value?.world?.id) return null;
  return result.value;
}

/** Read only the ready GM world identity; used for one-time late world binding. */
export async function captureFoundryWorld(webContents) {
  if (!webContents || webContents.isDestroyed?.()) return null;
  const result = await evaluateNavigationSafe(webContents, WORLD_CONTEXT, { timeoutMs: 3000 });
  if (result.status !== "completed" || !result.value?.origin || !result.value?.id) return null;
  return { origin: result.value.origin, id: result.value.id };
}
