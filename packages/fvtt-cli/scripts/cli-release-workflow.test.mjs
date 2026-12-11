import assert from "node:assert/strict";
import { readFile } from "node:fs/promises";

const runner = process.env.VITEST === "true"
  ? await import("vitest")
  : await import("node:test");
const { describe, it } = runner;

const [npmWorkflow, skillsWorkflow, buildAction, releaseWorkflow] = await Promise.all([
  readFile(new URL("../../../.github/workflows/cli-npm-release.yml", import.meta.url), "utf8"),
  readFile(new URL("../../../.github/workflows/cli-skills-release.yml", import.meta.url), "utf8"),
  readFile(new URL("../../../.github/actions/build-cli-packages/action.yml", import.meta.url), "utf8"),
  readFile(new URL("../../../.github/workflows/release.yml", import.meta.url), "utf8"),
]);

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

function count(text, pattern) {
  return (text.match(pattern) ?? []).length;
}

describe("cli-npm-release workflow", () => {
  it("defaults to a dry run and stage bootstrap", () => {
    assert.equal(inputDefault(npmWorkflow, "dry_run"), "true");
    assert.equal(inputDefault(npmWorkflow, "dist_tag"), "next");
    assert.equal(inputDefault(npmWorkflow, "release_mode"), "stage");
  });

  it("publishes the single public @arcanedesk-cli/cli package", () => {
    assert.match(npmWorkflow, /CLI_PACKAGE_NAME: "@arcanedesk-cli\/cli"/);
    assert.match(buildAction, /CLI_PACKAGE_NAME: "@arcanedesk-cli\/cli"/);
    assert.match(buildAction, /packed\.name !== "@arcanedesk-cli\/cli"/);
    assert.ok(!npmWorkflow.includes("@arcanedesk/fvtt-cli"), "the old package name must be gone");
    assert.ok(!buildAction.includes("@arcanedesk/fvtt-cli"), "the old package name must be gone");
    assert.ok(!skillsWorkflow.includes("@arcanedesk/fvtt-cli"), "the old package name must be gone");
    assert.match(skillsWorkflow, /@arcanedesk-cli\/cli/);
  });

  it("never packs, publishes, or installs an SDK tarball", () => {
    for (const text of [npmWorkflow, buildAction, releaseWorkflow]) {
      assert.ok(!text.includes("SDK_TGZ"), "no SDK tarball variable is allowed");
      assert.ok(!/foundry-sdk-\*\.tgz/.test(text), "no SDK tarball glob is allowed");
      assert.ok(!/npm (?:stage )?publish[^\n]*foundry-sdk/.test(text), "the SDK must not be published");
      assert.ok(!/npm pack[^\n]*foundry-sdk/.test(text), "the SDK must not be packed");
      assert.ok(!/npm install -g[^\n]*foundry-sdk/.test(text), "the SDK must not be installed");
    }
    assert.equal(count(buildAction, /npm pack --workspace/g), 1);
    assert.match(buildAction, /npm pack --workspace packages\/fvtt-cli/);
    assert.match(buildAction, /dependencies\?\.\["@arcanedesk\/foundry-sdk"\]/);
    assert.match(buildAction, /must be bundled into dist\/cli\.js/);
    assert.ok(!buildAction.includes("npm publish"), "the shared action must not publish");
    assert.ok(!buildAction.includes("npm stage publish"), "the shared action must not stage");
  });

  it("packs only one CLI tarball with checksums and provenance", () => {
    assert.match(jobBlock(npmWorkflow, "packages"), /expected exactly one CLI tarball/);
    assert.match(jobBlock(npmWorkflow, "packages"), /subject-checksums: artifacts\/npm\/SHA256SUMS/);
    assert.match(releaseWorkflow, /subject-checksums: artifacts\/npm\/SHA256SUMS/);
    assert.match(buildAction, /sha256sum \.\/\*\.tgz > SHA256SUMS/);
    for (const text of [npmWorkflow, buildAction, releaseWorkflow]) {
      assert.ok(!text.includes("npm sbom"), "a monorepo SBOM must not masquerade as a package SBOM");
      assert.ok(!text.includes("sbom-path"), "the attestation must not claim an SBOM");
      assert.ok(!text.includes("sbom.cdx.json"), "no SBOM artifact is produced for the CLI");
    }
  });

  it("pins npm 11.21.0 in every job that publishes or verifies", () => {
    for (const job of ["verify", "install-smoke", "stage", "publish", "verify-release"]) {
      const block = jobBlock(npmWorkflow, job);
      assert.match(block, /npm install -g npm@11\.21\.0/, `${job} must pin npm 11.21.0`);
      assert.match(block, /npm --version/, `${job} must assert the pinned npm version`);
      assert.match(block, /11\.21\.0/, `${job} must compare against 11.21.0`);
    }
    assert.match(jobBlock(npmWorkflow, "packages"), /uses: \.\/\.github\/actions\/build-cli-packages/);
    assert.match(buildAction, /npm-version:/);
    assert.match(buildAction, /default: "11\.21\.0"/);
    assert.match(buildAction, /npm install -g "npm@\$\{\{ inputs\.npm-version \}\}"/);
    assert.match(buildAction, /npm --version/);
  });

  it("uses the cli-v<version> tag for releases and requires it for latest", () => {
    assert.match(npmWorkflow, /cli-v<version>/);
    assert.match(npmWorkflow, /refs\/tags\/cli-v\$VERSION/);
    assert.match(npmWorkflow, /dist_tag=latest requires refs\/tags\/cli-v\$VERSION/);
    assert.match(npmWorkflow, /CLI releases use the dedicated tag refs\/tags\/cli-v\$VERSION/);
    assert.match(
      npmWorkflow,
      /dist_tag=next requires refs\/heads\/main, refs\/heads\/release or refs\/tags\/cli-v\$VERSION/
    );

    const publish = jobBlock(npmWorkflow, "publish");
    assert.match(publish, /if \[\[ "\$GITHUB_REF" != "refs\/tags\/cli-v\$VERSION" \]\]/);
    assert.match(publish, /refs\/heads\/main\|refs\/heads\/release\|"refs\/tags\/cli-v\$VERSION"/);
  });

  it("keeps stage as a token-only bootstrap that never publishes directly", () => {
    const stage = jobBlock(npmWorkflow, "stage");
    assert.match(stage, /environment: npm-production/);
    assert.match(stage, /npm stage publish "\$CLI_TGZ" --access public --tag "\$DIST_TAG"/);
    assert.match(stage, /secrets\.NPM_BOOTSTRAP_TOKEN/);
    assert.match(stage, /requires NPM_BOOTSTRAP_TOKEN in the npm-production environment/);
    assert.ok(!stage.includes("id-token: write"), "stage must not request id-token");
    assert.ok(!/npm stage publish[^\n]*--provenance/.test(stage), "stage bootstrap has no provenance");
    assert.ok(!stage.includes("dist-tag add"), "stage must not move any dist-tag");
    assert.ok(!stage.includes('npm publish "$CLI_TGZ"'), "stage must not direct publish");
    assert.ok(!/npm install -g "\$CLI_(?:PACKAGE_NAME|TGZ)/.test(stage), "stage must not install a version");
    assert.match(stage, /already exists on npm/);
    assert.match(stage, /stopped at npm staging/);
    assert.match(stage, /Revoke it in the npm organisation/);
    assert.match(
      jobBlock(npmWorkflow, "packages"),
      /release_mode=stage is a bootstrap-only step and must use dist_tag=next/
    );
  });

  it("direct publishes once with OIDC provenance and verifies the registry afterwards", () => {
    const publish = jobBlock(npmWorkflow, "publish");
    assert.match(publish, /environment: npm-production/);
    assert.match(
      publish,
      /permissions:\n      contents: read\n      actions: read\n      id-token: write/
    );
    assert.match(publish, /npm publish "\$CLI_TGZ" --access public --provenance --tag "\$DIST_TAG"/);
    assert.equal(count(publish, /npm publish /g), 1, "publish mode must publish exactly once");
    assert.ok(!publish.includes("npm stage publish"), "publish mode must not stage");
    assert.ok(!publish.includes("dist-tag add"), "latest must be set by --tag, not a second dist-tag add");
    assert.ok(!publish.includes("NODE_AUTH_TOKEN"), "publish mode must not use a token");
    assert.ok(!publish.includes("registry-url"), "OIDC publish must not configure token auth");

    const duplicateGuard = publish.indexOf("Refuse to republish an existing immutable version");
    const publishIndex = publish.indexOf('npm publish "$CLI_TGZ"');
    assert.ok(duplicateGuard >= 0, "duplicate-version guard is missing");
    assert.ok(duplicateGuard < publishIndex, "duplicate check must run before npm publish");
    assert.match(publish, /npm view "\$CLI_PACKAGE_NAME@\$VERSION" version/);
    assert.match(publish, /npm install -g "\$CLI_PACKAGE_NAME@\$VERSION"/);
    assert.ok(
      publish.indexOf("Registry acceptance (exact version from npm)") > publishIndex,
      "registry acceptance must run after the publish"
    );
    assert.match(publish, /arcanedesk-cli --version/);
    assert.match(publish, /arcanedesk-cli --help/);
    assert.match(publish, /Usage: arcanedesk-cli/);
    assert.match(publish, /arcanedesk-cli skill pull --offline --revision 2/);
  });

  it("waits up to six minutes for the published version to become visible", () => {
    const publish = jobBlock(npmWorkflow, "publish");
    assert.equal(count(publish, /npm publish /g), 1, "publish mode must still publish exactly once");
    assert.match(publish, /for attempt in \$\(seq 1 36\)/, "publish must poll the version for 36 attempts");
    assert.match(publish, /attempt \$\{attempt\}\/36/);
    assert.match(publish, /if \[\[ "\$registered" == "\$VERSION" \]\]/, "only the exact version may satisfy the wait");
    assert.match(publish, /Do not republish this immutable version/);
    assert.match(publish, /use release_mode=verify/);

    const verifyRelease = jobBlock(npmWorkflow, "verify-release");
    assert.match(verifyRelease, /for attempt in \$\(seq 1 12\)/, "the latest dist-tag readback must stay at 12 attempts");
    assert.match(verifyRelease, /attempt \$\{attempt\}\/12/);
    assert.ok(!verifyRelease.includes("seq 1 36"), "the registry visibility window must not leak into verify mode");
  });

  it("verify mode never publishes and only moves latest from the matching tag", () => {
    const verifyRelease = jobBlock(npmWorkflow, "verify-release");
    assert.ok(!verifyRelease.includes("npm publish"), "verify mode must not run npm publish");
    assert.ok(!verifyRelease.includes("npm stage publish"), "verify mode must not stage");
    assert.ok(!verifyRelease.includes(".tgz"), "verify mode installs from the registry, not a tarball");
    assert.ok(!verifyRelease.includes("actions/download-artifact"), "verify mode needs no artifact");
    assert.ok(!verifyRelease.includes("actions: read"), "verify mode downloads nothing");
    assert.match(verifyRelease, /environment: npm-production/);
    assert.match(verifyRelease, /id-token: write/);
    assert.match(verifyRelease, /npm install -g "\$CLI_PACKAGE_NAME@\$VERSION"/);
    assert.match(verifyRelease, /Confirm the version is published/);
    assert.match(verifyRelease, /npm view "\$CLI_PACKAGE_NAME@\$VERSION" version/);
    assert.match(verifyRelease, /arcanedesk-cli --version/);
    assert.match(verifyRelease, /arcanedesk-cli --help/);
    assert.match(verifyRelease, /Usage: arcanedesk-cli/);
    assert.match(verifyRelease, /arcanedesk-cli skill pull --offline --revision 2/);

    assert.equal(count(verifyRelease, /npm dist-tag add/g), 1);
    assert.match(
      verifyRelease,
      /if: inputs\.dist_tag == 'latest' && !contains\(inputs\.version, '-'\)/
    );
    assert.match(verifyRelease, /if \[\[ "\$GITHUB_REF" != "refs\/tags\/cli-v\$VERSION" \]\]/);
    assert.match(verifyRelease, /npm view "\$CLI_PACKAGE_NAME" dist-tags\.latest/);
  });

  it("waits for the latest dist-tag to read back the exact version", () => {
    const verifyRelease = jobBlock(npmWorkflow, "verify-release");
    assert.equal(count(verifyRelease, /npm dist-tag add/g), 1, "the dist-tag write must happen exactly once");
    assert.ok(
      !/npm dist-tag add[^\n]*\|\| true/.test(verifyRelease),
      "dist-tag add must fail loudly instead of swallowing errors"
    );

    const addIndex = verifyRelease.indexOf("npm dist-tag add");
    const loopIndex = verifyRelease.indexOf("for attempt in $(seq 1 12)");
    assert.ok(addIndex >= 0, "dist-tag add is missing");
    assert.ok(loopIndex > addIndex, "the single write must run before the bounded readback loop");

    assert.match(
      verifyRelease,
      /latest="\$\(npm view "\$CLI_PACKAGE_NAME" dist-tags\.latest 2>\/dev\/null \|\| true\)"/
    );
    assert.match(verifyRelease, /if \[\[ "\$latest" == "\$VERSION" \]\]/);
    assert.match(verifyRelease, /sleep 10/);
    assert.match(
      verifyRelease,
      /echo "latest dist-tag is \$\{latest:-nothing\}; expected \$VERSION \(attempt \$\{attempt\}\/12\)"/
    );
    assert.match(
      verifyRelease,
      /echo "latest dist-tag is \$\{latest:-nothing\}; expected \$VERSION" >&2[\s\S]*?exit 1/
    );
  });

  it("accepts only the CLI tarball on Linux, macOS, and Windows", () => {
    const smoke = jobBlock(npmWorkflow, "install-smoke");
    assert.match(smoke, /ubuntu-latest/);
    assert.match(smoke, /macos-latest/);
    assert.match(smoke, /windows-latest/);
    assert.match(smoke, /actions\/download-artifact@v8/);
    assert.match(smoke, /expected exactly one CLI tarball/);
    assert.match(smoke, /npm install -g "\$CLI_TGZ"/);
    assert.ok(!/npm install -g[^\n]*foundry-sdk/.test(smoke), "smoke must install only the CLI tarball");
    assert.match(smoke, /npm ls -g --depth=0 "@arcanedesk\/foundry-sdk"/);
    assert.match(smoke, /arcanedesk-cli --version/);
    assert.match(smoke, /arcanedesk-cli --help/);
    assert.match(smoke, /Usage: arcanedesk-cli/);
    assert.match(smoke, /arcane-fvtt --version/, "the install smoke must keep checking the old alias");
    assert.match(smoke, /arcanedesk-cli skill pull --offline --revision 2/);
    assert.match(smoke, /mktemp -d "\$RUNNER_TEMP\/arcane-cli-skills\.XXXXXX"/);
    assert.match(smoke, /envelope\.data\.revision !== 2/);
    assert.match(smoke, /VERSION: \$\{\{ inputs\.version \}\}/);
  });

  it("resolves the tarball to an absolute path without bash 4 mapfile", () => {
    assert.ok(!npmWorkflow.includes("mapfile"), "macOS system bash 3.2 has no mapfile");
    for (const job of ["packages", "install-smoke", "stage", "publish"]) {
      const block = jobBlock(npmWorkflow, job);
      assert.match(block, /cli_tgz="\$\(node -e '/, `${job} must resolve the tarball with Node`);
      assert.match(block, /path\.resolve\(dir, tarballs\[0\]\)/, `${job} must emit an absolute tarball path`);
      assert.match(block, /expected exactly one CLI tarball/, `${job} must enforce exactly one tarball`);
      assert.ok(!block.includes("tarballs[@]"), `${job} must not depend on a bash array`);
      assert.ok(
        !/tar -xOf "\$cli_tgz"/.test(block),
        `${job} must feed the tarball on stdin so Windows drive paths are not read as tar remotes`
      );
    }

    const smoke = jobBlock(npmWorkflow, "install-smoke");
    assert.match(smoke, /printf 'CLI_TGZ=%s\\n' "\$cli_tgz" >> "\$GITHUB_ENV"/);
    assert.match(smoke, /npm install -g "\$CLI_TGZ"/);
    assert.ok(
      !/npm install -g (?:pkg\/|\.\/|\.\.\/)/.test(smoke),
      "npm must install the resolved absolute path, not a relative glob"
    );
    assert.match(jobBlock(npmWorkflow, "stage"), /npm stage publish "\$CLI_TGZ"/);
    assert.match(jobBlock(npmWorkflow, "publish"), /npm publish "\$CLI_TGZ"/);
  });

  it("reads the version from package.json instead of hardcoding it", () => {
    assert.ok(!npmWorkflow.includes("0.1.0"), "the CLI version must come from package.json");
    assert.match(npmWorkflow, /CLI_PACKAGE_PATH: packages\/fvtt-cli/);
    assert.match(npmWorkflow, /package\.json'\)\.version/);
    assert.match(npmWorkflow, /packed_version" != "\$VERSION"/);
    assert.match(buildAction, /SOURCE_PACKAGE_JSON/);
    assert.match(buildAction, /packed\.version !== source\.version/);
  });

  it("uses GitHub-hosted runners and keeps the bootstrap token out of normal publishes", () => {
    for (const text of [npmWorkflow, skillsWorkflow, buildAction, releaseWorkflow]) {
      assert.ok(!text.includes("self-hosted"), "trusted publishing requires GitHub-hosted runners");
    }
    assert.doesNotMatch(npmWorkflow, /\bNPM_TOKEN\b/);
    assert.match(npmWorkflow, /NPM_BOOTSTRAP_TOKEN/);
    assert.ok(!jobBlock(npmWorkflow, "publish").includes("NPM_BOOTSTRAP_TOKEN"));
    assert.ok(!jobBlock(npmWorkflow, "verify-release").includes("NPM_BOOTSTRAP_TOKEN"));
  });

  it("uses npm-production without inventing an approval gate", () => {
    assert.equal(count(npmWorkflow, /environment: npm-production/g), 3);
    assert.ok(!/required reviewers|required_reviewers|required_approvals/i.test(npmWorkflow));
  });

  it("builds the CLI through the shared action", () => {
    assert.match(buildAction, /name: Build the CLI npm package/);
    assert.match(buildAction, /node-version:/);
    assert.match(buildAction, /default: "24\.12\.0"/);
    assert.match(buildAction, /npm ci --workspaces --include-workspace-root/);
    assert.match(buildAction, /npm run build --workspace packages\/fvtt-cli/);
    assert.match(buildAction, /package\/dist\/cli\.js/);
    assert.match(buildAction, /package\/skills\/bundle\.json/);
    assert.match(buildAction, /package\/dist\/skills-baseline\//);
    assert.match(buildAction, /packed\.bin\?\.\["arcanedesk-cli"\]/);
    assert.match(buildAction, /packed\.bin\?\.\["arcane-fvtt"\]/);
  });
});

describe("release.yml", () => {
  it("builds only the CLI candidate through the shared action", () => {
    assert.match(releaseWorkflow, /uses: \.\/\.github\/actions\/build-cli-packages/);
    assert.match(releaseWorkflow, /upload-artifact: "false"/);
    assert.match(releaseWorkflow, /path: artifacts\/npm/);
    assert.match(releaseWorkflow, /name: npm-package-candidates/);
    assert.ok(!releaseWorkflow.includes("npm pack"), "packing belongs to the shared action");
    assert.ok(!releaseWorkflow.includes("packages/foundry-sdk"));
    assert.ok(!releaseWorkflow.includes("SDK_TGZ"));
    assert.ok(!releaseWorkflow.includes("npm sbom"));
    assert.ok(!releaseWorkflow.includes("sbom-path"));
  });
});

describe("cli-skills-release workflow", () => {
  it("stays OSS-only and uses the renamed CLI workspace", () => {
    assert.match(skillsWorkflow, /@arcanedesk-cli\/cli/);
    assert.ok(!skillsWorkflow.includes("@arcanedesk/fvtt-cli"));
    assert.ok(!skillsWorkflow.includes(".tgz"), "the skills workflow must not handle CLI tarballs");
    assert.ok(!/npm (?:stage )?publish/.test(skillsWorkflow));
    assert.match(skillsWorkflow, /environment: oss-production/);
    assert.match(skillsWorkflow, /publish-cli-skills\.mjs/);
    assert.match(skillsWorkflow, /OSS_RELEASE_KEY_ID/);
    assert.match(skillsWorkflow, /R2_ACCESS_KEY_ID/);
    assert.match(skillsWorkflow, /skill pull/);
  });

  it("keeps revision exact while treating minCliVersion as an explicit minimum", () => {
    const plan = jobBlock(skillsWorkflow, "plan");
    assert.match(plan, /bundle\.revision !== revision/);
    assert.ok(
      !/bundle\.minCliVersion\s*!==\s*pkg\.version/.test(plan),
      "minCliVersion must not be compared for equality with package.json"
    );
    assert.ok(!plan.includes("does not match package.json"), "the old equality error must be gone");
    assert.match(plan, /publish-cli-skills\.mjs/);
    assert.match(plan, /--dry-run/);
  });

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
