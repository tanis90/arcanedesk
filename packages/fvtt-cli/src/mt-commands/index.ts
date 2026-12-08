import type { Command } from "commander";
import { registerLobbyCommands } from "./lobby.js";
import { registerSkillCommands } from "./skills.js";

export type MtProfileFlag = "auto" | "foundry" | "mtcompat";

export interface MtCommandContext {
  profileFlag: MtProfileFlag;
}

export const MT_COMPAT_UNSUPPORTED_ALTERNATIVES: Record<string, string[]> = {
  "actor-search": ["content-search"],
  "actor-get": ["actor-read"],
  "actor-update": ["actor-edit"],
  "actor-create-from-compendium": ["actor-create"],
  "actor-add-items": ["actor-grant-items"],
  "actor-add-items-from-compendium": ["actor-grant-items"],
  "actor-set-image": ["image-apply"],
  "use-action": ["execute-action"],
  "apply-token-state": ["actor-edit", "conditions-set"],
  "scene-snapshot": ["scene-read"],
  "combat-snapshot": ["play-context"],
  "create-token": ["scene-apply"],
  "delete-token": ["scene-apply"],
  "start-combat": ["execute-action", "execute-turn"],
  "next-turn": ["execute-turn"],
  "advance-turn": ["execute-turn"],
  "asset-upload": ["image-apply"],
  "debug-eval": ["page-eval"],
  "profile-execute-turn": ["page-eval"],
};

export function registerMtCommands(program: Command, ctx: MtCommandContext): void {
  registerLobbyCommands(program, ctx);
  registerSkillCommands(program, ctx);
}