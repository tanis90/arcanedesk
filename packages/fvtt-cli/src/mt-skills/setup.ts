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
    source: string;
    latestRevision: number | null;
    bundledRevision: number;
    minCliVersion: string;
    pullAllowed: boolean;
    reason?: string;
  };
  next: {
    pull: string;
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
      reason = `Skills bundle requires arcane-fvtt >= ${latestManifest.minCliVersion}`;
    }
  }

  return {
    latestRevision,
    minCliVersion,
    pullAllowed: latestManifest !== null && reason === undefined,
    ...(reason !== undefined ? { reason } : {}),
  };
}

export async function buildSetupData(options: SetupOptions): Promise<SetupData> {
  const cliVersion = options.cliVersion ?? readCliVersion();
  const env = options.env ?? process.env;
  const { baseUrl } = resolveSkillsBaseUrl({ env });

  let bundled: SkillBundleManifest | null = null;
  try {
    bundled = await readBaselineManifest();
  } catch {
    bundled = null;
  }
  const bundledRevision = bundled?.revision ?? 0;
  const bundledMinCliVersion = bundled?.minCliVersion ?? cliVersion;

  const [cdp, remote] = await Promise.all([
    inspectCdp(options.endpoint),
    inspectRemoteSkills(baseUrl, cliVersion, bundled),
  ]);

  return {
    cli: {
      version: cliVersion,
      node: process.versions.node,
    },
    cdp,
    skills: {
      source: baseUrl,
      latestRevision: remote.latestRevision,
      bundledRevision,
      minCliVersion: remote.latestRevision === null ? bundledMinCliVersion : remote.minCliVersion,
      pullAllowed: remote.pullAllowed,
      ...(remote.reason !== undefined ? { reason: remote.reason } : {}),
    },
    next: {
      pull: "arcane-fvtt skill pull --out .arcane-cli-skills",
      doctor: "arcane-fvtt doctor --target-url <mtcompat-url>",
    },
  };
}