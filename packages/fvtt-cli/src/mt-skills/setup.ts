import type { CdpEndpoint } from "../cdp-client.js";
import { listPageTargets } from "../page-target.js";
import { readBaselineManifest, readCliVersion } from "./baseline.js";
import {
  compareSemver,
  MAX_MANIFEST_BYTES,
  MAX_POINTER_BYTES,
  parseSkillManifest,
  parseSkillPointer,
  type SkillBundleManifest,
} from "./bundle.js";
import { fetchBytes } from "./fetch.js";
import { readInstalledSkills } from "./installed.js";
import { resolveSkillsDirectory } from "./paths.js";
import { resolveSkillsBaseUrl } from "./region.js";

export interface SetupOptions {
  endpoint: CdpEndpoint;
  env?: Record<string, string | undefined>;
  cliVersion?: string;
}

export interface SetupData {
  cli: {
    version: string;
    node: string;
  };
  cdp: {
    reachable: boolean;
    tabs: number;
    foundry: number;
    mtcompat: number;
  };
  skills: {
    directory: string;
    installedRevision: number;
    installedValid: boolean;
    installedReason?: string;
    source: string;
    latestRevision: number | null;
    bundledRevision: number;
    minCliVersion: string;
    updateAvailable: boolean;
    pullAllowed: boolean;
    reason?: string;
  };
  next: {
    pull: string;
    update: string;
    updateCli: string;
    updateSkills: string;
    doctor: string;
  };
}

interface CdpCounts {
  reachable: boolean;
  tabs: number;
  foundry: number;
  mtcompat: number;
}

async function inspectCdp(endpoint: CdpEndpoint): Promise<CdpCounts> {
  try {
    const targets = (await listPageTargets(endpoint)).filter(target => target.type === "page");
    return {
      reachable: true,
      tabs: targets.length,
      foundry: targets.filter(target => target.classified.profile === "foundry").length,
      mtcompat: targets.filter(target => target.classified.profile === "mtcompat").length,
    };
  } catch {
    return { reachable: false, tabs: 0, foundry: 0, mtcompat: 0 };
  }
}

interface RemoteSkillsStatus {
  latestRevision: number | null;
  minCliVersion: string;
  pullAllowed: boolean;
  reason?: string;
}

function errorReason(error: unknown): string {
  return error instanceof Error ? error.message : String(error);
}

async function inspectRemoteSkills(
  baseUrl: string,
  cliVersion: string,
  bundled: SkillBundleManifest | null
): Promise<RemoteSkillsStatus> {
  let latestRevision: number | null = null;
  let latestManifest: SkillBundleManifest | null = null;
  let reason: string | undefined;

  try {
    const pointerBytes = await fetchBytes(`${baseUrl}/latest.json`, MAX_POINTER_BYTES);
    const pointer = parseSkillPointer(pointerBytes.toString("utf8"));
    latestRevision = pointer.revision;
    const manifestBytes = await fetchBytes(
      `${baseUrl}/${pointer.revision}/manifest.json`,
      MAX_MANIFEST_BYTES
    );
    latestManifest = parseSkillManifest(manifestBytes.toString("utf8"));
    if (latestManifest.revision !== pointer.revision) {
      reason = `Skills manifest revision ${latestManifest.revision} does not match pointer ${pointer.revision}`;
      latestManifest = null;
    }
  } catch (error) {
    reason = errorReason(error);
  }

  const minCliVersion =
    latestManifest?.minCliVersion ?? bundled?.minCliVersion ?? cliVersion;
  if (latestManifest !== null && reason === undefined) {
    if (compareSemver(cliVersion, latestManifest.minCliVersion) < 0) {
      reason = `Skills bundle requires arcanedesk-cli >= ${latestManifest.minCliVersion}`;
    }
  }

  return {
    latestRevision,
    minCliVersion,
    pullAllowed: latestManifest !== null && reason === undefined,
    ...(reason !== undefined ? { reason } : {}),
  };
}

interface SkillsUpdateDecision {
  updateAvailable: boolean;
  reason?: string;
}

function decideSkillsUpdate(
  installed: Awaited<ReturnType<typeof readInstalledSkills>>,
  remote: RemoteSkillsStatus
): SkillsUpdateDecision {
  const reasons: string[] = [];
  if (!installed.installedValid) {
    reasons.push(
      `Installed skills are not usable: ${installed.installedReason ?? "manifest is invalid"}`
    );
  }
  if (remote.latestRevision === null) {
    reasons.push(remote.reason ?? "Skills update check failed");
    return { updateAvailable: false, reason: reasons.join("; ") };
  }
  if (!remote.pullAllowed) {
    reasons.push(remote.reason ?? "Remote skills bundle is not pullable");
    return { updateAvailable: false, reason: reasons.join("; ") };
  }

  const reason = reasons.length > 0 ? reasons.join("; ") : undefined;
  const latestRevision = remote.latestRevision;
  if (latestRevision > installed.installedRevision) {
    return reason === undefined
      ? { updateAvailable: true }
      : { updateAvailable: true, reason };
  }
  if (latestRevision === installed.installedRevision) {
    return {
      updateAvailable: false,
      reason: reason ?? `Skills are up to date at revision ${installed.installedRevision}`,
    };
  }
  return {
    updateAvailable: false,
    reason:
      `Refusing to downgrade skills from revision ${installed.installedRevision} ` +
      `to ${latestRevision}`,
  };
}

export async function buildSetupData(options: SetupOptions): Promise<SetupData> {
  const cliVersion = options.cliVersion ?? readCliVersion();
  const env = options.env ?? process.env;
  const { baseUrl } = resolveSkillsBaseUrl({ env });
  const directory = resolveSkillsDirectory(env);

  let bundled: SkillBundleManifest | null = null;
  try {
    bundled = await readBaselineManifest();
  } catch {
    bundled = null;
  }
  const bundledRevision = bundled?.revision ?? 0;
  const bundledMinCliVersion = bundled?.minCliVersion ?? cliVersion;

  const [cdp, remote, installed] = await Promise.all([
    inspectCdp(options.endpoint),
    inspectRemoteSkills(baseUrl, cliVersion, bundled),
    readInstalledSkills(directory),
  ]);
  const decision = decideSkillsUpdate(installed, remote);

  return {
    cli: {
      version: cliVersion,
      node: process.versions.node,
    },
    cdp,
    skills: {
      directory,
      installedRevision: installed.installedRevision,
      installedValid: installed.installedValid,
      ...(installed.installedReason !== undefined
        ? { installedReason: installed.installedReason }
        : {}),
      source: baseUrl,
      latestRevision: remote.latestRevision,
      bundledRevision,
      minCliVersion: remote.latestRevision === null ? bundledMinCliVersion : remote.minCliVersion,
      updateAvailable: decision.updateAvailable,
      pullAllowed: remote.pullAllowed,
      ...(decision.reason !== undefined ? { reason: decision.reason } : {}),
    },
    next: {
      pull: "arcanedesk-cli skill pull --out .arcane-cli-skills",
      update: "arcanedesk-cli update --json",
      updateCli: "arcanedesk-cli update cli --json",
      updateSkills: "arcanedesk-cli update skills --json",
      doctor: "arcanedesk-cli doctor --target-url <mtcompat-url>",
    },
  };
}