import { CliError } from "./errors.js";
import { listTargets, type CdpEndpoint, type CdpTarget } from "./cdp-client.js";
import {
  classifyUrl,
  loadProfileOverrides,
  type ClassifiedUrl,
  type PageKind,
  type ProfileId,
} from "./page-profile.js";

export interface PageTarget extends CdpTarget {
  classified: ClassifiedUrl;
}

export interface SelectTargetOptions {
  endpoint: CdpEndpoint;
  targetId?: string;
  targetUrl?: string;
  profile: "auto" | ProfileId;
  pageKinds: PageKind[];
}

export interface SelectedPageTarget {
  target: PageTarget;
  profile: ProfileId;
  page: PageKind;
}

export async function listPageTargets(endpoint: CdpEndpoint): Promise<PageTarget[]> {
  const overrides = loadProfileOverrides();
  const targets = await listTargets(endpoint);
  return targets.map(target => ({
    ...target,
    classified: classifyUrl(target.url, overrides),
  }));
}

function matchesTargetUrl(target: CdpTarget, targetUrl: string): boolean {
  let requested: URL;
  let actual: URL;
  try {
    requested = new URL(targetUrl);
    actual = new URL(target.url);
  } catch {
    return false;
  }
  if (requested.origin !== actual.origin) return false;
  if (requested.pathname === "/") return true;
  return requested.pathname === actual.pathname;
}

function targetSummary(target: PageTarget): {
  id: string;
  title: string;
  url: string;
  page: PageKind;
} {
  return {
    id: target.id,
    title: target.title,
    url: target.url,
    page: target.classified.page,
  };
}

export async function selectPageTarget(
  options: SelectTargetOptions
): Promise<SelectedPageTarget> {
  const pageTargets = (await listPageTargets(options.endpoint)).filter(
    target => target.type === "page" && !!target.webSocketDebuggerUrl
  );

  const baseCandidates = pageTargets.filter(target => {
    if (options.targetId !== undefined && target.id !== options.targetId) return false;
    if (options.targetUrl !== undefined && !matchesTargetUrl(target, options.targetUrl)) {
      return false;
    }
    return options.pageKinds.includes(target.classified.page);
  });

  if (baseCandidates.length === 0) {
    throw new CliError(
      "TARGET_UNAVAILABLE",
      "No debuggable page target matches the requested profile and page kind",
      {
        targetId: options.targetId ?? null,
        targetUrl: options.targetUrl ?? null,
        profile: options.profile,
        pageKinds: options.pageKinds,
        candidates: [],
      }
    );
  }

  const candidates =
    options.profile === "auto"
      ? baseCandidates
      : baseCandidates.filter(target => target.classified.profile === options.profile);

  if (candidates.length === 0) {
    throw new CliError(
      "PROFILE_MISMATCH",
      `Expected a ${options.profile} page but the selected target is ${
        baseCandidates[0]!.classified.profile ?? "unknown"
      }`,
      {
        expected: options.profile,
        actual: baseCandidates.map(target => target.classified.profile),
        candidates: baseCandidates.map(targetSummary),
      }
    );
  }

  if (candidates.length > 1) {
    throw new CliError(
      "TARGET_UNAVAILABLE",
      "Multiple debuggable page targets match; select one with --target-id or a complete --target-url",
      {
        targetId: options.targetId ?? null,
        targetUrl: options.targetUrl ?? null,
        profile: options.profile,
        pageKinds: options.pageKinds,
        candidates: candidates.map(targetSummary),
      }
    );
  }

  const target = candidates[0]!;
  const profile = target.classified.profile;
  if (profile === null) {
    throw new CliError(
      "TARGET_UNAVAILABLE",
      "The selected page target is not an http(s) page",
      {
        target: targetSummary(target),
        candidates: candidates.map(targetSummary),
      }
    );
  }

  return { target, profile, page: target.classified.page };
}