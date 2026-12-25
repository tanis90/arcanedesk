import type { Command } from "commander";
import type { FoundryTargetOptions } from "./foundry-runtime.js";

interface CliGlobalOptions {
  host: string;
  port: string;
  targetId?: string;
  targetUrl?: string;
}

/** Resolve the CDP endpoint exactly the way `cli.ts` does for direct runtime commands. */
export function cdpEndpointForCommand(command: Command): FoundryTargetOptions {
  const opts = command.optsWithGlobals<CliGlobalOptions>();
  return {
    host: opts.host,
    port: Number.parseInt(opts.port, 10),
    ...(opts.targetId ? { targetId: opts.targetId } : {}),
    ...(opts.targetUrl ? { targetUrl: opts.targetUrl } : {}),
  };
}
