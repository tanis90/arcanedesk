// 服务器镜像通道地址的单一事实来源回归锁：部署 skill 文案里的根前缀字面量必须与
// region.mjs 默认值表逐字节一致（与 skill-mirror-index-parity 同一纪律）。运行期
// 取址永远走 ARCANE_SERVER_RELEASE_BASE（main.js 按 region 注入），字面量只是
// env 缺失时的回落散文事实——一旦与表漂移，agent 按 §4 通道下载就是 404。
import assert from "node:assert/strict";
import fs from "node:fs";
import path from "node:path";
import test from "node:test";
import { fileURLToPath } from "node:url";

import { ensureRegionEnv, regionDefaults } from "../src/main/region.mjs";

const desktopRoot = path.resolve(path.dirname(fileURLToPath(import.meta.url)), "..");
const VENDOR_MAP = path.join(
  desktopRoot, "skills", "prep", "arcane-fvtt-setup", "references", "server-vendor-map.md",
);

test("server-vendor-map.md 的 cn/intl 通道根前缀与 region 默认值表逐字节一致", () => {
  const text = fs.readFileSync(VENDOR_MAP, "utf8");
  assert.equal(
    text.includes(`\`${regionDefaults("cn").serverDeployBaseUrl}\``),
    true,
    "server-vendor-map.md must quote the cn serverDeployBaseUrl exactly as registered in region.mjs",
  );
  assert.equal(
    text.includes(`\`${regionDefaults("intl").serverDeployBaseUrl}\``),
    true,
    "server-vendor-map.md must quote the intl serverDeployBaseUrl exactly as registered in region.mjs",
  );
});

test("main.js 与 agent-host.js 经 ensureRegionEnv 按 region 注入 ARCANE_SERVER_RELEASE_BASE（接线模式与 modIndexUrl 一致）", () => {
  const main = fs.readFileSync(path.join(desktopRoot, "src", "main", "main.js"), "utf8");
  const agentHost = fs.readFileSync(path.join(desktopRoot, "src", "main", "agent-host.js"), "utf8");
  assert.equal(
    main.includes("ensureRegionEnv()"),
    true,
    "main.js must invoke ensureRegionEnv() at startup",
  );
  assert.equal(
    agentHost.includes("ensureRegionEnv()"),
    true,
    "agent-host.js must invoke ensureRegionEnv() for headless/embedded hosts",
  );

  const missingRegionFile = path.join(desktopRoot, "generated", "__nonexistent_region__.json");
  const cnEnv = { ARCANE_REGION: "cn" };
  ensureRegionEnv(cnEnv, missingRegionFile);
  assert.equal(cnEnv.ARCANE_SERVER_RELEASE_BASE, regionDefaults("cn").serverDeployBaseUrl);
  assert.equal(cnEnv.ARCANE_MOD_INDEX_URL, regionDefaults("cn").modIndexUrl);

  const intlEnv = { ARCANE_REGION: "intl" };
  ensureRegionEnv(intlEnv, missingRegionFile);
  assert.equal(intlEnv.ARCANE_SERVER_RELEASE_BASE, regionDefaults("intl").serverDeployBaseUrl);
  assert.equal(intlEnv.ARCANE_MOD_INDEX_URL, regionDefaults("intl").modIndexUrl);

  const overrideEnv = {
    ARCANE_REGION: "cn",
    ARCANE_SERVER_RELEASE_BASE: "https://custom.example.test/server",
  };
  ensureRegionEnv(overrideEnv, missingRegionFile);
  assert.equal(overrideEnv.ARCANE_SERVER_RELEASE_BASE, "https://custom.example.test/server");
});
