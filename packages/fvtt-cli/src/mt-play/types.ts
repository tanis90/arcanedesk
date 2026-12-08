import type { Command } from "commander";
import type { PageKind } from "../page-profile.js";
import type { PageTarget } from "../page-target.js";
import type { MtCommandContext } from "../mt-commands/index.js";

export interface MtHandlerContext extends MtCommandContext {
  target: PageTarget;
  page: PageKind;
}

export type MtHandler = (command: Command, ctx: MtHandlerContext) => Promise<void>;