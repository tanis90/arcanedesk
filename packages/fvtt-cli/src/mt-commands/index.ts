import type { Command } from "commander";
import { CliError } from "../errors.js";
import { parseProfileFlag, type PageKind } from "../page-profile.js";
import { listPageTargets, selectPageTarget, type PageTarget } from "../page-target.js";
import type { MtHandler } from "../mt-play/types.js";
import { registerLobbyCommands } from "./lobby.js";
import { registerPlayCommands } from "./play.js";
import { registerSkillCommands } from "./skills.js";

export type MtProfileFlag = "auto" | "foundry" | "mtcompat";

export interface MtCommandContext {
  profileFlag: MtProfileFlag;
}

export const MT_COMPAT_HANDLERS: Record<string, MtHandler> = {};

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
  "page-reload": ["navigate"],
};

interface RouteGlobalOptions {
  host: string;
  port: string;
  targetId?: string;
  targetUrl?: string;
  profile?: "auto" | "foundry" | "mtcompat";
}

const ROUTE_FALLBACK_CODES = new Set([
  "TARGET_UNAVAILABLE",
  "ERR_CDP_UNREACHABLE",
  "ERR_CDP_HTTP",
  "ERR_CDP_BAD_TARGET_LIST",
]);

let activeContext: MtCommandContext = { profileFlag: "auto" };

const LOGIN_HINT_COMMANDS = new Set(["doctor", "wait-ready", "login"]);

async function findAuthPage(opts: RouteGlobalOptions): Promise<PageTarget | null> {
  let targets: PageTarget[];
  try {
    targets = await listPageTargets({ host: opts.host, port: Number.parseInt(opts.port, 10) });
  } catch {
    return null;
  }
  const expectedOrigin = opts.targetUrl ? originOf(opts.targetUrl) : null;
  return targets.find(target =>
    target.classified.trusted && target.classified.page === "auth"
    && (expectedOrigin === null || target.classified.origin === expectedOrigin)
  ) ?? null;
}

function originOf(url: string): string | null {
  try {
    return new URL(url).origin;
  } catch {
    return null;
  }
}

export async function routeMtmOrFoundry(
  command: Command,
  foundry: () => Promise<void>
): Promise<void> {
  const opts = command.optsWithGlobals<RouteGlobalOptions>();
  let selection: Awaited<ReturnType<typeof selectPageTarget>>;
  try {
    selection = await selectPageTarget({
      endpoint: {
        host: opts.host,
        port: Number.parseInt(opts.port, 10),
      },
      ...(opts.targetId ? { targetId: opts.targetId } : {}),
      ...(opts.targetUrl ? { targetUrl: opts.targetUrl } : {}),
      profile: parseProfileFlag(opts.profile ?? process.env.ARCANE_FVTT_PROFILE),
      pageKinds: ["game", "join", "play", "lobby", "auth"] as PageKind[],
    });
  } catch (error) {
    if (error instanceof CliError && ROUTE_FALLBACK_CODES.has(error.code)) {
      if (error.code === "TARGET_UNAVAILABLE" && LOGIN_HINT_COMMANDS.has(command.name())) {
        const authPage = await findAuthPage(opts);
        if (authPage) {
          throw new CliError(
            "LOGIN_REQUIRED",
            "The mtcompat page is in the Keycloak sign-in flow; sign in directly in the browser, then retry",
            { authUrl: authPage.url, target: { id: authPage.id } }
          );
        }
      }
      return foundry();
    }
    throw error;
  }

  if (selection.profile !== "mtcompat") {
    return foundry();
  }

  const name = command.name();
  const handler = MT_COMPAT_HANDLERS[name];
  if (handler) {
    return handler(command, {
      ...activeContext,
      target: selection.target,
      page: selection.page,
    });
  }

  const alternatives = MT_COMPAT_UNSUPPORTED_ALTERNATIVES[name] ?? [];
  const message = alternatives.length
    ? `${name} is not supported on mtcompat pages; use ${alternatives.join(" or ")}`
    : `${name} is not supported on mtcompat pages`;
  throw new CliError(
    "UNSUPPORTED_ON_MTCOMPAT",
    message,
    {
      command: name,
      page: selection.page,
      target: {
        id: selection.target.id,
        title: selection.target.title,
        url: selection.target.url,
      },
    },
    { alternatives }
  );
}

export function registerMtCommands(program: Command, ctx: MtCommandContext): void {
  activeContext = ctx;
  registerLobbyCommands(program, ctx);
  registerSkillCommands(program, ctx);
  registerPlayCommands(program, ctx, MT_COMPAT_HANDLERS, routeMtmOrFoundry);
}