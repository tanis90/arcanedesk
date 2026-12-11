import assert from "node:assert/strict";
import { readFile } from "node:fs/promises";

const runner = process.env.VITEST === "true"
  ? await import("vitest")
  : await import("node:test");
const { describe, it } = runner;

const npmWorkflow = await readFile(
  new URL("../../../.github/workflows/skill-hub-npm-release.yml", import.meta.url),
  "utf8",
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

function count(text, pattern) {
  return (text.match(pattern) ?? []).length;
}

describe("skill-hub-npm-release workflow", () => {
  it("defaults to a dry run and stage bootstrap", () => {
    assert.equal(inputDefault(npmWorkflow, "dry_run"), "true");
    assert.equal(inputDefault(npmWorkflow, "dist_tag"), "next");
    assert.equal(inputDefault(npmWorkflow, "release_mode"), "stage");
    assert.match(npmWorkflow, /must match packages\/skill-hub\/package\.json/);
  });

  it("releases only @arcanedesk-cli/skill-hub with its own skill-hub-v tag", () => {
    assert.match(npmWorkflow, /SKILL_HUB_PACKAGE_NAME: "@arcanedesk-cli\/skill-hub"/);
    assert.match(npmWorkflow, /SKILL_HUB_PACKAGE_PATH: packages\/skill-hub/);
    assert.match(npmWorkflow, /skill-hub-v<version>/);
    assert.match(npmWorkflow, /refs\/tags\/skill-hub-v\$VERSION/);
    assert.match(npmWorkflow, /dist_tag=latest requires refs\/tags\/skill-hub-v\$VERSION/);
    assert.match(
      npmWorkflow,
      /Skill Hub releases use the dedicated tag refs\/tags\/skill-hub-v\$VERSION/
    );
    assert.match(
      npmWorkflow,
      /dist_tag=next requires refs\/heads\/main, refs\/heads\/release or refs\/tags\/skill-hub-v\$VERSION/
    );
    assert.ok(!npmWorkflow.includes("cli-v"), "the Skill Hub must not share the CLI release tag");
    assert.ok(!npmWorkflow.includes("@arcanedesk/fvtt-cli"), "the old package name must be gone");
  });

  it("packs only the single Skill Hub tarball with checksums and provenance", () => {
    const packages = jobBlock(npmWorkflow, "packages");
    assert.equal(count(npmWorkflow, /npm pack --workspace/g), 1);
    assert.match(packages, /npm pack --workspace packages\/skill-hub/);
    assert.match(packages, /expected exactly one Skill Hub tarball/);
    assert.match(packages, /package\/skills\/arcane-fvtt-setup\/SKILL\.md/);
    assert.match(packages, /package\/skills\/arcane-fvtt-router\/SKILL\.md/);
    assert.match(packages, /sha256sum \.\/\*\.tgz > SHA256SUMS/);
    assert.match(packages, /subject-checksums: artifacts\/npm\/SHA256SUMS/);
    assert.match(packages, /name: skill-hub-package-candidates/);
    assert.equal(count(npmWorkflow, /actions\/attest@v4/g), 1);
    for (const text of [npmWorkflow]) {
      assert.ok(!text.includes("npm sbom"), "no SBOM is produced for the Skill Hub");
      assert.ok(!text.includes("sbom-path"), "the attestation must not claim an SBOM");
      assert.ok(!text.includes("sbom.cdx.json"), "no SBOM artifact is produced");
    }
  });

  it("has no build step and does not reuse the CLI packaging action", () => {
    assert.ok(!npmWorkflow.includes("build-cli-packages"), "the CLI action builds the CLI");
    assert.ok(!npmWorkflow.includes("npm run build"), "the Skill Hub has no build step");
    assert.ok(!npmWorkflow.includes("dist/cli.js"), "the Skill Hub ships src/cli.js as-is");
    assert.ok(!npmWorkflow.includes("skill pull"), "domain skill distribution is not part of this package");
    assert.match(jobBlock(npmWorkflow, "packages"), /package\/src\/cli\.js/);
  });

  it("pins Node 24.12.0 and npm 11.21.0 in every job", () => {
    for (const job of ["verify", "packages", "install-smoke", "stage", "publish", "verify-release"]) {
      const block = jobBlock(npmWorkflow, job);
      assert.match(block, /node-version: 24\.12\.0/, `${job} must use Node 24.12.0`);
      assert.match(block, /npm install -g npm@11\.21\.0/, `${job} must pin npm 11.21.0`);
      assert.match(block, /npm --version/, `${job} must assert the pinned npm version`);
      assert.match(block, /11\.21\.0/, `${job} must compare against 11.21.0`);
    }
  });

  it("runs the full workspace verification as the release gate", () => {
    const verify = jobBlock(npmWorkflow, "verify");
    assert.match(verify, /npm ci --workspaces --include-workspace-root/);
    assert.match(verify, /npm run verify/);
    assert.match(verify, /node scripts\/audit-production\.mjs/);
    assert.match(verify, /runs-on: ubuntu-latest/);
  });

  it("keeps stage as a token-only bootstrap that never publishes directly", () => {
    const stage = jobBlock(npmWorkflow, "stage");
    assert.match(stage, /environment: npm-production/);
    assert.match(stage, /secrets\.NPM_BOOTSTRAP_TOKEN/);
    assert.match(stage, /requires NPM_BOOTSTRAP_TOKEN in the npm-production environment/);
    assert.match(stage, /setup-node@v7/);
    assert.match(stage, /registry-url: https:\/\/registry\.npmjs\.org/);
    assert.match(stage, /NODE_AUTH_TOKEN: \$\{\{ secrets\.NPM_BOOTSTRAP_TOKEN \}\}/);
    assert.match(stage, /npm stage publish "\$SKILL_HUB_TGZ" --access public --tag "\$DIST_TAG"/);
    assert.equal(count(stage, /npm stage publish/g), 1);
    assert.ok(!stage.includes("id-token: write"), "stage must not request id-token");
    assert.ok(!stage.includes("--provenance"), "stage bootstrap has no provenance");
    assert.ok(!stage.includes("dist-tag add"), "stage must not move any dist-tag");
    assert.ok(!stage.includes('npm publish "$SKILL_HUB_TGZ"'), "stage must not direct publish");
    assert.ok(!/npm install -g[^\n]*SKILL_HUB/.test(stage), "stage must not install a version");
    assert.match(stage, /already exists on npm/);
    assert.match(stage, /stopped at npm staging/);
    assert.match(stage, /Revoke it in the npm organisation/);
    assert.match(stage, /approve .* with 2FA, configure the npm Trusted Publisher/);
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
    assert.match(publish, /npm publish "\$SKILL_HUB_TGZ" --access public --provenance --tag "\$DIST_TAG"/);
    assert.equal(count(publish, /npm publish /g), 1, "publish mode must publish exactly once");
    assert.ok(!publish.includes("npm stage publish"), "publish mode must not stage");
    assert.ok(!publish.includes("dist-tag add"), "latest must be set by --tag, not a second dist-tag add");
    assert.ok(!publish.includes("NODE_AUTH_TOKEN"), "publish mode must not use a token");
    assert.ok(!publish.includes("NPM_BOOTSTRAP_TOKEN"), "publish mode must not use the bootstrap token");
    assert.ok(!publish.includes("registry-url"), "OIDC publish must not configure token auth");

    const duplicateGuard = publish.indexOf("Refuse to republish an existing immutable version");
    const publishIndex = publish.indexOf('npm publish "$SKILL_HUB_TGZ"');
    assert.ok(duplicateGuard >= 0, "duplicate-version guard is missing");
    assert.ok(duplicateGuard < publishIndex, "duplicate check must run before npm publish");
    assert.match(publish, /npm view "\$SKILL_HUB_PACKAGE_NAME@\$VERSION" version/);
    assert.ok(
      publish.indexOf("Registry acceptance (exact version install)") > publishIndex,
      "registry acceptance must run after the publish"
    );
    assert.match(publish, /npm install -g "\$SKILL_HUB_PACKAGE_NAME@\$VERSION"/);
  });

  it("waits up to six minutes for the published version to become visible", () => {
    const publish = jobBlock(npmWorkflow, "publish");
    assert.equal(count(publish, /npm publish /g), 1, "publish mode must still publish exactly once");
    assert.match(publish, /for attempt in \$\(seq 1 36\)/, "publish must poll the version for 36 attempts");
    assert.match(publish, /attempt \$\{attempt\}\/36/);
    assert.match(publish, /sleep 10/);
    assert.match(publish, /if \[\[ "\$registered" == "\$VERSION" \]\]/, "only the exact version may satisfy the wait");
    assert.match(publish, /Do not republish this immutable version/);
    assert.match(publish, /use release_mode=verify/);

    const verifyRelease = jobBlock(npmWorkflow, "verify-release");
    assert.match(verifyRelease, /for attempt in \$\(seq 1 12\)/, "the latest dist-tag readback must stay at 12 attempts");
    assert.match(verifyRelease, /attempt \$\{attempt\}\/12/);
    assert.ok(!verifyRelease.includes("seq 1 36"), "the registry visibility window must not leak into verify mode");
  });

  it("verify mode never downloads a tarball and never publishes", () => {
    const verifyRelease = jobBlock(npmWorkflow, "verify-release");
    assert.match(verifyRelease, /needs: verify\n/);
    assert.ok(!verifyRelease.includes("npm publish"), "verify mode must not run npm publish");
    assert.ok(!verifyRelease.includes("npm stage publish"), "verify mode must not stage");
    assert.ok(!verifyRelease.includes(".tgz"), "verify mode installs from the registry, not a tarball");
    assert.ok(!verifyRelease.includes("actions/download-artifact"), "verify mode needs no artifact");
    assert.ok(!verifyRelease.includes("actions: read"), "verify mode downloads nothing");
    assert.ok(!verifyRelease.includes("npm pack"), "verify mode never packs");
    assert.match(verifyRelease, /environment: npm-production/);
    assert.match(verifyRelease, /id-token: write/);
    assert.match(verifyRelease, /Confirm the version is published/);
    assert.match(verifyRelease, /npm view "\$SKILL_HUB_PACKAGE_NAME@\$VERSION" version/);
    assert.match(verifyRelease, /npm install -g "\$SKILL_HUB_PACKAGE_NAME@\$VERSION"/);
  });

  it("skips packing and tarball installs entirely in verify mode", () => {
    assert.ok(
      jobBlock(npmWorkflow, "packages").includes("if: ${{ inputs.release_mode != 'verify' }}"),
      "verify mode must not pack the tarball"
    );
    assert.ok(
      jobBlock(npmWorkflow, "install-smoke").includes("if: ${{ inputs.release_mode != 'verify' }}"),
      "verify mode must not run the tarball install smoke"
    );
  });

  it("moves latest once with OIDC only from the matching tag", () => {
    const verifyRelease = jobBlock(npmWorkflow, "verify-release");
    assert.equal(count(verifyRelease, /npm dist-tag add/g), 1);
    assert.match(
      verifyRelease,
      /if: inputs\.dist_tag == 'latest' && !contains\(inputs\.version, '-'\)/
    );
    assert.match(verifyRelease, /if \[\[ "\$GITHUB_REF" != "refs\/tags\/skill-hub-v\$VERSION" \]\]/);
    assert.match(verifyRelease, /npm view "\$SKILL_HUB_PACKAGE_NAME" dist-tags\.latest/);

    const addIndex = verifyRelease.indexOf("npm dist-tag add");
    const loopIndex = verifyRelease.indexOf("for attempt in $(seq 1 12)");
    assert.ok(addIndex >= 0, "dist-tag add is missing");
    assert.ok(loopIndex > addIndex, "the single write must run before the bounded readback loop");
    assert.ok(
      !/npm dist-tag add[^\n]*\|\| true/.test(verifyRelease),
      "dist-tag add must fail loudly instead of swallowing errors"
    );
    assert.match(verifyRelease, /if \[\[ "\$latest" == "\$VERSION" \]\]/);
    assert.match(
      verifyRelease,
      /echo "latest dist-tag is \$\{latest:-nothing\}; expected \$VERSION \(attempt \$\{attempt\}\/12\)"/
    );
  });

  it("accepts the same tarball on Linux, macOS, and Windows", () => {
    const smoke = jobBlock(npmWorkflow, "install-smoke");
    assert.match(smoke, /ubuntu-latest/);
    assert.match(smoke, /macos-latest/);
    assert.match(smoke, /windows-latest/);
    assert.match(smoke, /actions\/download-artifact@v8/);
    assert.match(smoke, /name: skill-hub-package-candidates/);
    assert.equal(count(npmWorkflow, /actions\/download-artifact@v8/g), 3);
    assert.equal(count(npmWorkflow, /actions\/upload-artifact@v7/g), 1);
    assert.equal(count(npmWorkflow, /name: skill-hub-package-candidates/g), 4);
    assert.match(smoke, /SHA256SUMS/);
    assert.match(smoke, /checksum mismatch/);
    assert.match(smoke, /expected exactly one Skill Hub tarball/);
    assert.match(smoke, /npm install -g "\$SKILL_HUB_TGZ"/);
    assert.match(smoke, /arcane-skill-hub --help/);
    assert.match(smoke, /arcane-skill-hub install --out "\$out" --yes/);
    assert.match(smoke, /for slug in arcane-fvtt-setup arcane-fvtt-router/);
    assert.match(smoke, /\$out\/\$slug\/SKILL\.md/);
    assert.match(smoke, /changed:false/);
    assert.match(smoke, /unchanged/);
    assert.match(smoke, /install --out "\$dry" --dry-run/);
    assert.match(smoke, /if \[\[ ! -s "\$out\/\$slug\/SKILL\.md" \]\]/);
    assert.ok(!/npm install -g[^\n]*@arcanedesk-cli\/cli/.test(smoke), "smoke must not install the CLI");
    assert.ok(!/npm install -g[^\n]*foundry-sdk/.test(smoke), "smoke must not install the SDK");
    assert.ok(!smoke.includes("arcane-fvtt "), "smoke must not depend on the arcane-fvtt CLI");
    assert.match(smoke, /VERSION: \$\{\{ inputs\.version \}\}/);
  });

  it("runs the same install acceptance after publish and in verify mode", () => {
    const publish = jobBlock(npmWorkflow, "publish");
    const verifyRelease = jobBlock(npmWorkflow, "verify-release");
    for (const block of [publish, verifyRelease]) {
      assert.match(block, /Registry acceptance \(exact version install\)/);
      assert.match(block, /Registry acceptance \(install writes both skills and repeat install is unchanged\)/);
      assert.match(block, /Registry acceptance \(--dry-run writes nothing\)/);
      assert.match(block, /arcane-skill-hub install --out "\$out" --yes/);
      assert.match(block, /for slug in arcane-fvtt-setup arcane-fvtt-router/);
      assert.match(block, /changed:false/);
      assert.match(block, /unchanged/);
      assert.match(block, /install --out "\$dry" --dry-run/);
    }
  });

  it("resolves the tarball to an absolute path without bash 4 mapfile", () => {
    assert.ok(!npmWorkflow.includes("mapfile"), "macOS system bash 3.2 has no mapfile");
    for (const job of ["packages", "install-smoke", "stage", "publish"]) {
      const block = jobBlock(npmWorkflow, job);
      assert.match(block, /skill_hub_tgz="\$\(node -e '/, `${job} must resolve the tarball with Node`);
      assert.match(block, /path\.resolve\(dir, tarballs\[0\]\)/, `${job} must emit an absolute tarball path`);
      assert.match(block, /expected exactly one Skill Hub tarball/, `${job} must enforce exactly one tarball`);
      assert.ok(!block.includes("tarballs[@]"), `${job} must not depend on a bash array`);
      assert.match(
        block,
        /tar -xzOf - package\/package\.json < "\$skill_hub_tgz"/,
        `${job} must feed the tarball on stdin so Windows drive paths are not read as tar remotes`
      );
      assert.ok(
        !/tar -x[z]?Of "\$skill_hub_tgz"/.test(block),
        `${job} must not pass the tarball path to tar`
      );
    }

    const smoke = jobBlock(npmWorkflow, "install-smoke");
    assert.match(smoke, /printf 'SKILL_HUB_TGZ=%s\\n' "\$skill_hub_tgz" >> "\$GITHUB_ENV"/);
    assert.match(smoke, /npm install -g "\$SKILL_HUB_TGZ"/);
    assert.ok(
      !/npm install -g (?:pkg\/|\.\/|\.\.\/)/.test(smoke),
      "npm must install the resolved absolute path, not a relative glob"
    );
    assert.match(jobBlock(npmWorkflow, "stage"), /npm stage publish "\$SKILL_HUB_TGZ"/);
    assert.match(jobBlock(npmWorkflow, "publish"), /npm publish "\$SKILL_HUB_TGZ"/);
  });

  it("reads the npm version from package.json instead of hardcoding it", () => {
    assert.ok(!npmWorkflow.includes("0.1.0"), "the npm version must come from package.json");
    assert.ok(!npmWorkflow.includes("1.2.0"), "the Skill version is independent of the npm version");
    assert.match(npmWorkflow, /SKILL_HUB_PACKAGE_PATH: packages\/skill-hub/);
    assert.match(npmWorkflow, /package\.json'\)\.version/);
    assert.match(npmWorkflow, /packed_version" != "\$VERSION"/);
    assert.match(npmWorkflow, /packed\.version !== process\.env\.VERSION/);
  });

  it("uses GitHub-hosted runners and keeps the bootstrap token out of normal publishes", () => {
    assert.ok(!npmWorkflow.includes("self-hosted"), "trusted publishing requires GitHub-hosted runners");
    assert.doesNotMatch(npmWorkflow, /\bNPM_TOKEN\b/);
    assert.match(npmWorkflow, /NPM_BOOTSTRAP_TOKEN/);
    assert.ok(!jobBlock(npmWorkflow, "publish").includes("NPM_BOOTSTRAP_TOKEN"));
    assert.ok(!jobBlock(npmWorkflow, "verify-release").includes("NPM_BOOTSTRAP_TOKEN"));
  });

  it("uses npm-production without inventing an approval gate", () => {
    assert.equal(count(npmWorkflow, /environment: npm-production/g), 3);
    assert.ok(!/required reviewers|required_reviewers|required_approvals/i.test(npmWorkflow));
  });

  it("never stages or publishes from a dry run", () => {
    assert.match(
      jobBlock(npmWorkflow, "stage"),
      /if: \$\{\{ inputs\.dry_run == false && inputs\.release_mode == 'stage' \}\}/
    );
    assert.match(
      jobBlock(npmWorkflow, "publish"),
      /if: \$\{\{ inputs\.dry_run == false && inputs\.release_mode == 'publish' \}\}/
    );
    assert.match(
      jobBlock(npmWorkflow, "verify-release"),
      /if: \$\{\{ inputs\.dry_run == false && inputs\.release_mode == 'verify' \}\}/
    );
  });
});