#!/usr/bin/env node
// Publish CLI skills to the immutable <root>/<rev>/ layout, then switch latest.json.
// Credentials and storage targets reuse apps/desktop/scripts/publish-release.mjs;
// runtime CLI code must never import from apps/.
//
// Re-publishing a revision is allowed only when every existing immutable object
// is byte-for-byte identical to the local plan: each such object is downloaded
// over the public URL, SHA-256 hashed locally, and reused without a PUT. Content
// that differs is never overwritten (that would break the immutable contract),
// and latest.json is not touched until every immutable object is confirmed.

import { execFileSync } from "node:child_process";
import crypto from "node:crypto";
import fs from "node:fs";
import fsp from "node:fs/promises";
import os from "node:os";
import path from "node:path";
import { fileURLToPath, pathToFileURL } from "node:url";
import { createStorageClient, resolveTarget, uploadObject, verifyUrl } from "../../../apps/desktop/scripts/publish-release.mjs";
import { REGION_IDS } from "../../../apps/desktop/src/main/region.mjs";
import {
  assertRevisionFresh,
  buildPublishPlan,
  buildSkillsPackage,
  loadSkillsConfig,
  parseRemoteRevision,
} from "./cli-skills-lib.mjs";

const packageDir = path.resolve(path.dirname(fileURLToPath(import.meta.url)), "..");

export function parsePublishArgs(argv) {
  const args = { region: "cn", dryRun: false, skipLatest: false };
  for (let index = 0; index < argv.length; index += 1) {
    const value = argv[index];
    if (value === "--dry-run") {
      args.dryRun = true;
    } else if (value === "--skip-latest") {
      args.skipLatest = true;
    } else if (value === "--region") {
      const region = argv[index + 1];
      if (!region || region.startsWith("--")) throw new Error("--region requires a value");
      args.region = region;
      index += 1;
    } else {
      throw new Error(`unknown option: ${value}`);
    }
  }
  if (!REGION_IDS.includes(args.region)) {
    throw new Error(`--region must be one of ${REGION_IDS.join("/")}; got: ${args.region}`);
  }
  return args;
}

function cliSkillsRootFor(target) {
  if (!target.skillsRoot.endsWith("/skills")) {
    throw new Error(`unexpected desktop skills root: ${target.skillsRoot}`);
  }
  return `${target.skillsRoot.slice(0, -"/skills".length)}/cli-skills`;
}

async function readRemoteRevision(baseUrl, latestKey, tolerateFailure) {
  try {
    const response = await fetch(`${baseUrl}/${latestKey}`, {
      cache: "no-store",
      redirect: "error",
      signal: AbortSignal.timeout(15_000),
      headers: { "accept-encoding": "identity" },
    });
    if (response.status === 404) return 0;
    if (!response.ok) throw new Error(`HTTP ${response.status}`);
    return parseRemoteRevision(await response.text());
  } catch (error) {
    if (!tolerateFailure) throw error;
    console.warn(
      `warning: cannot read remote CLI skills pointer (${error?.message ?? error}); `
      + "dry-run continues without the monotonic check",
    );
    return null;
  }
}

function sha256Hex(buffer) {
  return crypto.createHash("sha256").update(buffer).digest("hex");
}

async function readExistingObject(fetchImpl, url, key) {
  const response = await fetchImpl(url, {
    cache: "no-store",
    redirect: "error",
    headers: { "accept-encoding": "identity" },
    signal: AbortSignal.timeout(15_000),
  });
  if (response.status !== 200) {
    throw new Error(
      `immutable object already exists: ${key} but could not be read for verification (HTTP ${response.status})`,
    );
  }
  return Buffer.from(await response.arrayBuffer());
}

export async function uploadAndVerify({
  client,
  plan,
  bundle,
  manifestBytes,
  baseUrl,
  skipLatest,
  verify = verifyUrl,
  fetchImpl = fetch,
}) {
  const workDir = await fsp.mkdtemp(path.join(os.tmpdir(), "arcane-cli-skills-publish-"));
  try {
    const bundleFile = path.join(workDir, "bundle.tar.gz");
    await fsp.writeFile(bundleFile, bundle);
    const uploadObjects = [
      { ...plan.immutable[0], file: bundleFile },
      { ...plan.immutable[1], body: manifestBytes.toString("utf8") },
    ];

    // Never trust HEAD or Content-Length here: compare the full public payload
    // against the plan hash before deciding that an existing object is reusable.
    const reused = [];
    for (const object of uploadObjects) {
      let exists = false;
      try {
        await client.head(object.key);
        exists = true;
      } catch (error) {
        if (Number(error?.status) !== 404) throw error;
      }
      if (!exists) continue;

      const remoteBytes = await readExistingObject(fetchImpl, `${baseUrl}/${object.key}`, object.key);
      const remoteSha256 = sha256Hex(remoteBytes);
      if (remoteSha256 !== object.sha256) {
        throw new Error(
          `immutable object already exists: ${object.key} with different content `
          + `(remote sha256 ${remoteSha256}, plan sha256 ${object.sha256}); bump skills/bundle.json`,
        );
      }
      reused.push(object.key);
    }

    const reusedKeys = new Set(reused);
    for (const object of uploadObjects) {
      if (!reusedKeys.has(object.key)) await uploadObject(client, object);
    }

    for (const object of uploadObjects) {
      if (!(await verify(`${baseUrl}/${object.key}`, object.bytes, object.key))) {
        throw new Error(`${object.key} failed verification; latest remains unchanged`);
      }
    }
    const uploaded = uploadObjects.map((object) => object.key);
    if (skipLatest === true) {
      return { latestUpdated: false, uploaded, reused };
    }

    await uploadObject(client, plan.latest);
    if (!(await verify(`${baseUrl}/${plan.latest.key}`, plan.latest.bytes, plan.latest.key))) {
      throw new Error("CLI skills latest.json failed verification; do NOT announce this publish");
    }
    return { latestUpdated: true, uploaded: [...uploaded, plan.latest.key], reused };
  } finally {
    await fsp.rm(workDir, { recursive: true, force: true }).catch(() => {});
  }
}

export async function planPublish({ region, dryRun, baseUrlOverride } = {}) {
  if (!REGION_IDS.includes(region)) {
    throw new Error(`--region must be one of ${REGION_IDS.join("/")}; got: ${region}`);
  }
  const repoSkillCompiler = path.resolve(packageDir, "..", "..", "scripts", "build-unified-skills.mjs");
  if (fs.existsSync(repoSkillCompiler)) {
    execFileSync(process.execPath, [repoSkillCompiler, "--check"], { stdio: "inherit" });
  }
  const target = resolveTarget(region);
  const skillsRoot = cliSkillsRootFor(target);
  const latestKey = `${skillsRoot}/latest.json`;

  const packageJson = JSON.parse(await fsp.readFile(path.join(packageDir, "package.json"), "utf8"));
  const skillsDir = path.join(packageDir, "skills");
  const { revision, minCliVersion } = await loadSkillsConfig(skillsDir, packageJson.version);
  const { manifestBytes, bundle, files } = await buildSkillsPackage({
    skillsDir,
    revision,
    minCliVersion,
  });

  const baseUrl = baseUrlOverride ?? target.baseUrl;
  const remoteRevision = await readRemoteRevision(baseUrl, latestKey, dryRun === true);
  assertRevisionFresh(revision, remoteRevision);
  const plan = buildPublishPlan({
    skillsRoot,
    revision,
    manifestBytes,
    bundleBytes: bundle,
  });

  return { target, baseUrl, revision, minCliVersion, files, manifestBytes, bundle, remoteRevision, plan, dryRun: dryRun === true };
}

async function main() {
  const args = parsePublishArgs(process.argv.slice(2));
  const result = await planPublish({
    region: args.region,
    dryRun: args.dryRun,
  });
  const { plan, files, bundle, manifestBytes, revision, minCliVersion, remoteRevision } = result;

  console.log(
    `CLI skills bundle r${revision} (${args.region}) — ${files.length} files, `
    + `${plan.immutable[0].bytes} bytes, sha256 ${plan.immutable[0].sha256.slice(0, 12)}…, `
    + `requires CLI >= ${minCliVersion}`,
  );
  console.log(`root: ${plan.root} (remote latest: ${remoteRevision === null ? "unknown" : `r${remoteRevision}`})`);
  for (const object of plan.immutable) console.log(`immutable: ${object.key} (${object.bytes} bytes)`);
  console.log(
    args.skipLatest
      ? `latest: ${plan.latest.key} (unchanged: --skip-latest)`
      : `latest: ${plan.latest.key}`,
  );

  if (args.dryRun) {
    console.log("dry-run: skip upload & verify");
    return;
  }

  const client = await createStorageClient(result.target);
  const outcome = await uploadAndVerify({
    client,
    plan,
    bundle,
    manifestBytes,
    baseUrl: result.baseUrl,
    skipLatest: args.skipLatest,
  });
  if (outcome.latestUpdated) {
    console.log(`CLI skills latest now points to verified bundle r${revision} (${args.region})`);
  } else {
    console.log(
      `CLI skills immutable objects for r${revision} verified (${args.region}); latest left unchanged`,
    );
  }
}

const invokedPath = process.argv[1] ? pathToFileURL(path.resolve(process.argv[1])).href : null;
if (invokedPath === import.meta.url) {
  main().catch((error) => {
    console.error(error?.stack ?? error);
    process.exit(1);
  });
}