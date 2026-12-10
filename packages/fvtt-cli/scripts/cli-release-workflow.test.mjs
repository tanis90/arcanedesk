import assert from "node:assert/strict";
import { readFile } from "node:fs/promises";

const runner = process.env.VITEST === "true"
  ? await import("vitest")
  : await import("node:test");
const { describe, it } = runner;

const npmWorkflow = await readFile(
  new URL("../../../.github/workflows/cli-npm-release.yml", import.meta.url),
  "utf8"
);
const skillsWorkflow = await readFile(
  new URL("../../../.github/workflows/cli-skills-release.yml", import.meta.url),
  "utf8"
);
const buildAction = await readFile(
  new URL("../../../.github/actions/build-cli-packages/action.yml", import.meta.url),
  "utf8"
);

function jobBlock(text, name) {
  const lines = text.split("\n");
  const start = lines.findIndex(line => line === `  ${name}:`);
  assert.notEqual(start, -1, `job ${name} not found`);
  let end = lines.length;
  for (let index = start + 1; index < lines.length; index += 1) {
    if (/^  [A-Za-z0-9_-]+:$/.test(lines[index])) {
      end = index;
      break;
    }
  }
  return lines.slice(start, end).join("\n");
}

function inputDefault(text, input) {
  const match = new RegExp(
    `\\n      ${input}:\\n(?:        .*\\n)*?        default: (.+)\\n`
  ).exec(text);
  assert.ok(match, `input ${input} with a default not found`);
  return match[1].trim();
}

describe("cli-npm-release workflow", () => {
  it("pins npm 11.21.0 in every job that publishes or verifies", () => {
    for (const job of ["verify", "install-smoke", "stage", "publish", "verify-release"]) {
      const block = jobBlock(npmWorkflow, job);
      assert.match(block, /npm install -g npm@11\.21\.0/, `${job} must pin npm 11.21.0`);
      assert.match(block, /npm --version/, `${job} must assert the pinned npm version`);
      assert.match(block, /11\.21\.0/, `${job} must compare against 11.21.0`);
    }
    assert.match(buildAction, /npm-version:/);
    assert.match(buildAction, /default: "11\.21\.0"/);
    assert.match(buildAction, /npm install -g "npm@\$\{\{ inputs\.npm-version \}\}"/);
    assert.match(buildAction, /npm --version/);
  });

  it("uses the cli-v<version> tag for releases and requires it for latest", () => {
    assert.match(npmWorkflow, /cli-v<version>/);
    assert.match(npmWorkflow, /refs\/tags\/cli-v\$VERSION/);
    assert.match(
      npmWorkflow,
      /dist_tag=latest requires refs\/tags\/cli-v\$VERSION/
    );
    assert.match(npmWorkflow, /CLI releases use the dedicated tag refs\/tags\/cli-v\$VERSION/);

    const publish = jobBlock(npmWorkflow, "publish");
    assert.match(publish, /if \[\[ "\$GITHUB_REF" != "refs\/tags\/cli-v\$VERSION" \]\]/);
    assert.match(publish, /refs\/heads\/main\|refs\/heads\/release\|"refs\/tags\/cli-v\$VERSION"/);
  });

  it("runs release_mode=verify without any publish command", () => {
    const verify = jobBlock(npmWorkflow, "verify-release");
    assert.match(verify, /inputs\.release_mode == 'verify'/);
    assert.ok(!verify.includes("npm publish"), "verify mode must not run npm publish");
    assert.ok(!verify.includes("npm stage publish"), "verify mode must not run npm stage publish");
    assert.match(verify, /npm install -g "@arcanedesk\/fvtt-cli@\$\{VERSION\}"/);
    assert.match(verify, /Confirm the version is published/);
    assert.match(verify, /npm view "@arcanedesk\/fvtt-cli@\$\{VERSION\}" version/);
    assert.match(verify, /id-token: write/);

    const stage = jobBlock(npmWorkflow, "stage");
    assert.match(stage, /npm stage publish/);
    assert.ok(!stage.includes("id-token: write"), "stage must not request id-token");

    const publish = jobBlock(npmWorkflow, "publish");
    assert.match(publish, /npm publish "\$SDK_TGZ"/);
    assert.match(publish, /npm publish "\$CLI_TGZ"/);
    assert.ok(!publish.includes("npm stage publish"), "publish mode must not stage");
  });

  it("never moves latest from stage mode", () => {
    const stage = jobBlock(npmWorkflow, "stage");
    assert.ok(!stage.includes("dist-tag add"), "stage must not move any dist-tag");
    assert.match(
      jobBlock(npmWorkflow, "packages"),
      /release_mode=stage cannot move the latest dist-tag/
    );
    assert.match(stage, /Registry acceptance \(skipped while staged\)/);
    assert.match(
      stage,
      /refs\/heads\/main\|refs\/heads\/release\|"refs\/tags\/cli-v\$VERSION"/
    );
  });

  it("checks for existing immutable versions before direct publish", () => {
    const publish = jobBlock(npmWorkflow, "publish");
    const checkIndex = publish.indexOf("Refuse to republish existing immutable versions");
    const publishIndex = publish.indexOf('npm publish "$SDK_TGZ"');
    assert.ok(checkIndex >= 0, "duplicate-version guard is missing");
    assert.ok(checkIndex < publishIndex, "duplicate check must run before npm publish");
    assert.match(publish, /npm view "\$spec" version/);
    assert.match(publish, /@arcanedesk\/foundry-sdk@\$\{SDK_VERSION\}/);
    assert.match(publish, /@arcanedesk\/fvtt-cli@\$\{VERSION\}/);
    assert.match(publish, /release_mode=verify/);
  });

  it("grants actions: read only to jobs that download artifacts", () => {
    for (const job of ["install-smoke", "stage", "publish", "verify-release"]) {
      assert.match(jobBlock(npmWorkflow, job), /actions: read/, `${job} needs actions: read`);
    }
    const verify = jobBlock(npmWorkflow, "verify");
    assert.ok(!verify.includes("actions: read"), "workspace verify does not download artifacts");
  });

  it("moves latest for both CLI and SDK only when dist_tag=latest", () => {
    const adds = [...npmWorkflow.matchAll(/npm dist-tag add/g)];
    assert.ok(adds.length >= 2, "expected CLI and SDK dist-tag updates");
    for (const match of adds) {
      const before = npmWorkflow.slice(Math.max(0, match.index - 1500), match.index);
      assert.match(before, /inputs\.dist_tag == 'latest'/);
    }
    assert.match(
      npmWorkflow,
      /npm dist-tag add "@arcanedesk\/fvtt-cli@\$\{VERSION\}" latest/
    );
    assert.match(
      npmWorkflow,
      /npm dist-tag add "@arcanedesk\/foundry-sdk@\$\{SDK_VERSION\}" latest/
    );
    assert.match(npmWorkflow, /requireFromCli\("@arcanedesk\/foundry-sdk\/package\.json"\)\.version/);
    assert.match(npmWorkflow, /dist-tags\.latest/);
  });

  it("uses GitHub-hosted runners and no long-lived npm token", () => {
    assert.ok(!npmWorkflow.includes("self-hosted"));
    assert.ok(!skillsWorkflow.includes("self-hosted"));
    assert.ok(!buildAction.includes("self-hosted"));
    assert.doesNotMatch(npmWorkflow, /\bNPM_TOKEN\b/);
    assert.match(npmWorkflow, /NPM_BOOTSTRAP_TOKEN/);
    assert.match(
      jobBlock(npmWorkflow, "publish"),
      /permissions:\n      contents: read\n      actions: read\n      id-token: write/
    );
  });
});

describe("cli-skills-release workflow", () => {
  it("defaults to a dry run and keeps latest unless explicitly requested", () => {
    assert.equal(inputDefault(skillsWorkflow, "dry_run"), "true");
    assert.equal(inputDefault(skillsWorkflow, "publish_latest"), "false");
    assert.match(
      skillsWorkflow,
      /if \[\[ "\$PUBLISH_LATEST" != "true" \]\]; then args\+=\(--skip-latest\); fi/
    );
    assert.match(jobBlock(skillsWorkflow, "publish"), /environment: oss-production/);
    assert.match(jobBlock(skillsWorkflow, "publish"), /--skip-latest/);
    assert.match(jobBlock(skillsWorkflow, "publish"), /skill pull/);
  });
});