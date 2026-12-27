import { CliError } from "./errors.js";
import { sha256Hex } from "./output.js";

export type ProfileId = "foundry" | "mtcompat";
export type PageKind = "game" | "join" | "play" | "lobby" | "auth" | "other";

export interface ClassifiedUrl {
  url: string;
  origin: string;
  pathname: string;
  profile: ProfileId | null;
  page: PageKind;
  trusted: boolean;
  campaignId: string | null;
}

export const PROFILE_OVERRIDES_ENV = "ARCANE_FVTT_PROFILE_OVERRIDES";

export const TRUSTED_MTCOMPAT_ORIGINS = [
  "https://map.criticalrole.top",
  "https://arcanemap.ssskill.cn",
  "https://arcanemap.com",
  "https://arcanemap.cn",
] as const;

const PLAY_PATH_PATTERN = /\/user-files\/compat(?:-[\w-]+)?\/play\.html$/;
const LOBBY_PATH_PATTERN = /\/user-files\/compat(?:-[\w-]+)?\/lobby\.html$/;
const AUTH_PATH_PATTERN = /^\/auth(?:\/|$)/;

function overrideProfile(url: string, overrides: Record<string, string>): ProfileId | null {
  let match: string | null = null;
  for (const prefix of Object.keys(overrides)) {
    if (url.startsWith(prefix) && (match === null || prefix.length > match.length)) {
      match = prefix;
    }
  }
  if (match === null) return null;
  const profile = overrides[match];
  return profile === "mtcompat" || profile === "foundry" ? profile : null;
}

function foundryPageKind(pathname: string): PageKind {
  const normalized = pathname.replace(/\/+$/, "");
  if (normalized === "/game") return "game";
  if (normalized === "/join") return "join";
  return "other";
}

export function classifyUrl(
  url: string,
  overrides: Record<string, string> = {}
): ClassifiedUrl {
  let parsed: URL;
  try {
    parsed = new URL(url);
  } catch {
    return {
      url,
      origin: "",
      pathname: "",
      profile: null,
      page: "other",
      trusted: false,
      campaignId: null,
    };
  }

  if (parsed.protocol !== "http:" && parsed.protocol !== "https:") {
    return {
      url,
      origin: parsed.origin,
      pathname: parsed.pathname,
      profile: null,
      page: "other",
      trusted: false,
      campaignId: null,
    };
  }

  const overridden = overrideProfile(url, overrides);
  const trustedOrigin = (TRUSTED_MTCOMPAT_ORIGINS as readonly string[]).includes(parsed.origin);
  const profile: ProfileId = overridden ?? (trustedOrigin ? "mtcompat" : "foundry");
  const trusted = profile === "mtcompat";

  let page: PageKind;
  let campaignId: string | null = null;

  if (profile === "mtcompat") {
    if (PLAY_PATH_PATTERN.test(parsed.pathname)) {
      page = "play";
      const campaign = parsed.searchParams.get("campaign");
      campaignId = campaign ? campaign : null;
    } else if (LOBBY_PATH_PATTERN.test(parsed.pathname)) {
      page = "lobby";
    } else if (AUTH_PATH_PATTERN.test(parsed.pathname)) {
      page = "auth";
    } else {
      page = "other";
    }
  } else {
    page = foundryPageKind(parsed.pathname);
  }

  return {
    url,
    origin: parsed.origin,
    pathname: parsed.pathname,
    profile,
    page,
    trusted,
    campaignId,
  };
}

export function loadProfileOverrides(
  env: Record<string, string | undefined> = process.env
): Record<string, string> {
  const raw = env[PROFILE_OVERRIDES_ENV];
  if (!raw) return {};
  let parsed: unknown;
  try {
    parsed = JSON.parse(raw);
  } catch {
    return {};
  }
  if (!parsed || typeof parsed !== "object" || Array.isArray(parsed)) return {};
  const overrides: Record<string, string> = {};
  for (const [prefix, profile] of Object.entries(parsed as Record<string, unknown>)) {
    if (typeof profile === "string") overrides[prefix] = profile;
  }
  return overrides;
}

export function parseProfileFlag(value: string | undefined): "auto" | ProfileId {
  if (value === undefined || value === "") return "auto";
  if (value === "auto" || value === "foundry" || value === "mtcompat") return value;
  throw new CliError(
    "INPUT_INVALID",
    `Invalid profile ${JSON.stringify(value)}; expected auto, foundry or mtcompat`,
    { value }
  );
}

export function urlDigest(url: string): string {
  const parsed = new URL(url);
  const campaign = parsed.pathname.endsWith("/play.html")
    ? parsed.searchParams.get("campaign") ?? ""
    : "";
  const canonical = JSON.stringify({
    origin: parsed.origin,
    pathname: parsed.pathname,
    ...(campaign ? { campaign } : {}),
  });
  return `sha256:${sha256Hex(canonical)}`;
}