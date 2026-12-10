import { CliError } from "../errors.js";
import { assertSkillUrl } from "./fetch.js";

export type SkillsRegion = "cn" | "intl";

export const SKILLS_REGION_ENV = "ARCANE_REGION";
export const SKILLS_BASE_URL_ENV = "ARCANE_CLI_SKILLS_BASE_URL";

export const SKILLS_REGION_BASE_URLS: Readonly<Record<SkillsRegion, string>> = Object.freeze({
  cn: "https://arcane-package.oss-cn-beijing.aliyuncs.com/desktop/arcane-desk/cli-skills",
  intl: "https://dl.arcanedesk.app/desktop/arcane-desk-intl/cli-skills",
});

export interface ResolveSkillsBaseUrlOptions {
  flag?: string;
  env?: Record<string, string | undefined>;
}

export interface ResolvedSkillsBaseUrl {
  region: SkillsRegion;
  baseUrl: string;
}

export function resolveSkillsRegion(
  env: Record<string, string | undefined> = process.env
): SkillsRegion {
  const raw = env[SKILLS_REGION_ENV];
  if (raw === undefined || raw === "") return "cn";
  if (raw === "cn" || raw === "intl") return raw;
  throw new CliError(
    "INPUT_INVALID",
    `ARCANE_REGION must be cn or intl; got ${JSON.stringify(raw)}`,
    { value: raw }
  );
}

export function normalizeSkillsBaseUrl(value: string): string {
  const parsed = assertSkillUrl(value);
  return parsed.toString().replace(/\/+$/, "");
}

export function resolveSkillsBaseUrl(
  options: ResolveSkillsBaseUrlOptions = {}
): ResolvedSkillsBaseUrl {
  const env = options.env ?? process.env;
  const region = resolveSkillsRegion(env);
  const override = options.flag ?? env[SKILLS_BASE_URL_ENV];
  const baseUrl =
    override !== undefined && override !== ""
      ? normalizeSkillsBaseUrl(override)
      : SKILLS_REGION_BASE_URLS[region];
  return { region, baseUrl };
}