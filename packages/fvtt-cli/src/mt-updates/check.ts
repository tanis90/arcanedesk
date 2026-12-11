import type { CdpEndpoint } from "../cdp-client.js";
import { readCliVersion } from "../mt-skills/baseline.js";
import { buildSetupData, type SetupData } from "../mt-skills/setup.js";
import { fetchNpmLatestVersion, isNewerVersion, type NpmLatestLookup } from "./npm.js";

export interface UpdateCheckCli {
  version: string;
  latestVersion: string | null;
  updateAvailable: boolean;
  source: "npm";
  registry: string;
  reason?: string;
}

export type UpdateCheckSkills = SetupData["skills"];

export interface UpdateCheckData {
  cli: UpdateCheckCli;
  skills: UpdateCheckSkills;
  next: {
    check: string;
    cli: string;
    skills: string;
    update: string;
  };
}

export interface UpdateCheckOptions {
  endpoint: CdpEndpoint;
  env?: Record<string, string | undefined>;
  cliVersion?: string;
}

function cliBlock(cliVersion: string, lookup: NpmLatestLookup): UpdateCheckCli {
  const latestVersion = lookup.latestVersion;
  return {
    version: cliVersion,
    latestVersion,
    updateAvailable: latestVersion !== null && isNewerVersion(latestVersion, cliVersion),
    source: "npm",
    registry: lookup.registry,
    ...(lookup.failure !== undefined ? { reason: lookup.failure.reason } : {}),
  };
}

export async function buildUpdateCheck(options: UpdateCheckOptions): Promise<UpdateCheckData> {
  const env = options.env ?? process.env;
  const cliVersion = options.cliVersion ?? readCliVersion();
  const [lookup, setup] = await Promise.all([
    fetchNpmLatestVersion({ env }),
    buildSetupData({ endpoint: options.endpoint, env, cliVersion }),
  ]);

  return {
    cli: cliBlock(cliVersion, lookup),
    skills: setup.skills,
    next: {
      check: "arcanedesk-cli update --check",
      cli: setup.next.updateCli,
      skills: setup.next.updateSkills,
      update: setup.next.update,
    },
  };
}