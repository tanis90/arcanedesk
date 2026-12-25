// Skill 内容回归网:平台安装流程拆在 skills/prep/arcane-fvtt-setup/references/ 下,
// 以下安全与运行规则在重构时不允许静默丢失。
import assert from "node:assert/strict";
import { readFileSync } from "node:fs";
import path from "node:path";
import test from "node:test";
import { fileURLToPath } from "node:url";
import vm from "node:vm";

const appRoot = path.resolve(path.dirname(fileURLToPath(import.meta.url)), "..");

const REQUIRED_MARKERS = new Map([
  ["skills/prep/arcane-fvtt-setup/SKILL.md", [
    "ARCANE_FVTT_NODE",
    "私钥材料永不进入对话",
    "references/local-install.md",
    "references/server-deploy.md",
    "references/windows-install.md",
    "references/macos-install.md",
  ]],
  ["skills/prep/arcane-fvtt-setup/references/local-install.md", [
    "installDefaults.systems/modules/worlds",
    "--allow-missing-data-dir",
    "交付物料只授权读取与验证",
  ]],
  ["skills/prep/arcane-fvtt-setup/references/server-deploy.md", [
    "ARCANE_SERVER_RELEASE_BASE",
    "docker load",
    "不要比较 imageId",
    "hostname: arcane-fvtt",
    "coreVersion ≤13.351",
  ]],
  ["skills/prep/arcane-fvtt-setup/references/server-ssh.md", [
    "永不进入 agent 上下文",
    "authorized_keys",
    "arcane-server",
  ]],
  ["skills/prep/arcane-fvtt-setup/references/server-vendor-map.md", [
    "30000/TCP",
    "下载源",
  ]],
  ["skills/prep/arcane-fvtt-setup/references/macos-install.md", [
    "xattr -dr com.apple.quarantine",
    "library load disallowed by system policy",
    "ELECTRON_RUN_AS_NODE",
  ]],
  ["skills/prep/arcane-fvtt-setup/references/windows-install.md", [
    "Start-Process -Verb RunAs -Wait -PassThru",
    "/D=",
    "UAC",
  ]],
  ["skills/prep/arcane-fvtt-ops/SKILL.md", [
    "EPIPE",
    "用户明确授权",
  ]],
  ["skills/prep/arcane-actor/SKILL.md", [
    "不拿另一版顶替",
    "arcane-assets",
    "foundry_module_prepare",
    "map_api_search({ prefix: \"game.actors\" })",
    "prototypeToken.texture.src",
    "ring.subject.texture",
    "保持 `img`、原型和存量 Token 图像不变",
    "本身不下载或安装",
    "镜像未收录不等于画库不存在",
    "type/style/attrs/tags/name/name_zh/desc/desc_zh",
    "原始 `.svg` 不传给 `foundry_image`",
    "advance 与授予前必须",
    "type: \"npc\"",
    "type: \"character\"",
    "equipped: true",
    "icons/",
    "绝不要",
  ]],
  ["skills/prep/arcane-actor/references/dnd5e-data-pitfalls.md", [
    "system.skills.<key>.ability",
    "ac.calc",
    "flat",
    "system.attributes.movement.walk",
  ]],
  ["skills/prep/arcane-item-update/SKILL.md", [
    "map_api_search({ prefix: \"game.items\" })",
    "touched/missing",
    "JSON.parse(JSON.stringify(doc))",
    "CONFIG.Item.documentClass.create",
    "arcane-journal-update",
    "arcane-builder-source-attach",
    "map_builder_source_attach",
    "不复制那门职业",
    "system.activities",
    "dnd5e-activity-eval.md",
  ]],
  ["skills/prep/arcane-item-update/references/dnd5e-activity-eval.md", [
    "type: \"attack\"",
    "type: \"save\"",
    "statuses: [\"restrained\"]",
    "type: \"reaction\"",
    "type: \"utility\"",
    "ItemGrant",
    "level: 3",
  ]],
  ["skills/prep/arcane-builder-source-attach/SKILL.md", [
    "map_builder_source_attach",
    "sourceUuids",
    "references/userpack-data-spec.md",
    "dryRun: true",
    "map_lobby_import_job",
    "partial",
    "indeterminate",
    "不重放本工具",
    "世界 Item 创建成功不等于玩家可用",
    "页面往返与统一写入门",
    "readback: failed",
    "game.ready",
    "world.homebrew-builder",
    "CompendiumCollection.createCompendium",
    "ownership: { PLAYER: \"OBSERVER\", ASSISTANT: \"OWNER\" }",
    "绝不能写数字",
  ]],
  ["skills/prep/arcane-builder-source-attach/references/userpack-data-spec.md", [
    "五种 advancement 根 Item",
    "spellClasses",
    "preparedSpellTable",
    "startingEquipment",
    "occupation",
    "user-<moduleId>",
    "32 MiB",
  ]],
  ["skills/prep/arcane-journal-update/SKILL.md", [
    "JournalEntryPage",
    "`text.content` 是 HTML 字符串",
    "<h2>教堂调查</h2>",
    "map_api_search({ prefix: \"game.journal\" })",
    "map_page_eval",
    "browser_evaluate",
    "多页必须循环单页创建",
    "ownership: { default: 2 }",
    "page.update({ \"text.content\": updatedHtml })",
    "不等于已经在玩家屏幕弹窗展示",
    "foundry_image",
  ]],
  ["skills/prep/arcane-scene-encounter/SKILL.md", [
    "map_scene_import",
    "scene.createEmbeddedDocuments(\"AmbientLight\"",
    "scene.update({ tokenVision: true, \"fog.exploration\": true })",
    "fog: { exploration: true }",
    "lights: [{",
    "active: false",
    "foundry_scene_apply",
    "actor.effects",
    "tokens: { update:",
  ]],
  ["skills/prep/arcane-live-play/SKILL.md", [
    "foundry_static_context",
    "foundry_play_context(view=turn)",
    "foundry_execute_action",
    "CONFIG.Combat.documentClass.create",
    "createEmbeddedDocuments(\"Combatant\"",
    "combat.rollAll",
    "combat.startCombat",
    "combat.activate()",
  ]],
  ["skills/prep/arcane-file-reader/SKILL.md", [
    "mineru-open-api",
    "cdn-mineru.openxlab.org.cn",
    "大胆调用",
    ".docx",
    ".xlsx",
    "那一次提问",
    "arcane-module-reader",
    "arcane-actor",
  ]],
  ["skills/prep/arcane-mt-campaigns/SKILL.md", [
    "复用当前 URL 的 origin",
    "activatedTools",
    "action/workflow/job",
    "OPERATION_KIND_UNSUPPORTED",
    "lobbyCampaignCreate",
    "lobbyRulesetsList",
    "map_api_search",
    "map_api_call",
    "kind: \"action\"",
    "不走 `map_api_call`",
    "map_lobby_return",
    "map_lobby_import_start",
    "map_lobby_import_job",
    "不要停下来重复追问",
    "arcane-mt-packs",
  ]],
  ["skills/prep/arcane-mt-packs/SKILL.md", [
    "复用当前 URL 的 origin",
    "lobbyPacksList",
    "lobbyCampaignPacksUpdate",
    "lobbyPacksDelete",
    "不是先读",
  ]],
  ["skills/prep/arcane-compendium-discovery/SKILL.md", [
    "用户只说“找合集包”或“找内容资源”而未提平台时也应使用",
    "GitHub Repository Search API",
    "topic:dnd2014 topic:fvtt",
    "topic:dnd2024 topic:fvtt",
    "topic:coc7e topic:fvtt",
    "web_search",
    "## 来源汇报",
    "arcane-mt-packs",
  ]],
  ["skills/prep/arcane-module-to-fvtt/SKILL.md", [
    "arcane-assets",
    "格式受支持",
  ]],
  ["skills/prep/arcane-fvtt-mods/SKILL.md", [
    "ARCANE_FVTT_MOD_MANAGER",
    "index.json",
    "Data/.arcane-mod-backups/modules/",
    "--accept-sha256",
    "Manage Modules",
    "references/install.md",
    "references/updates.md",
    "references/demo-world.md",
    "Data/.arcane-world-backups/<id>/",
    "--expected-resolution-sha256 <resolutionSha256>",
    "不得复用旧会话",
  ]],
  ["skills/prep/arcane-fvtt-mods/references/demo-world.md", [
    "world-inspect",
    "world-stage",
    "world-commit",
    "foundry-environment-profile",
    "Data/.arcane-managed/profiles/",
    "--world=arcane-demo",
    "--expected-resolution-sha256 <resolutionSha256>",
    "不得照抄旧会话",
  ]],
]);

for (const [file, markers] of REQUIRED_MARKERS) {
  test(`${file} keeps its hard-won operational rules`, () => {
    const content = readFileSync(path.join(appRoot, file), "utf8");
    const missing = markers.filter(marker => !content.includes(marker));
    assert.deepEqual(missing, [], `${file} is missing required markers: ${missing.join(", ")}`);
  });
}

test("compendium discovery keeps GitHub entry points generic", () => {
  const content = readFileSync(
    path.join(appRoot, "skills/prep/arcane-compendium-discovery/SKILL.md"),
    "utf8",
  );
  assert.doesNotMatch(content, /(?:^|\s)(?:org|user|repo):/i);
  const urls = content.match(/https:\/\/(?:api\.)?github\.com\/[^\s)`]+/g) ?? [];
  assert.ok(urls.length >= 3);
  for (const url of urls) {
    assert.ok(
      url.startsWith("https://api.github.com/search/repositories?")
        || url.startsWith("https://github.com/topics/")
        || url.startsWith("https://github.com/search?"),
      `unexpected GitHub URL: ${url}`,
    );
  }
});

// 跨来源职业/子职业组合：Map 按 classIdentifier + rules 匹配，Desk 只发子职业这一侧。
// 以下措辞是运行时教义，删改即失去"不复制职业、不写他人模块"的护栏。
const CROSS_SOURCE_RULES = new Map([
  ["skills/prep/arcane-builder-source-attach/SKILL.md", [
    "跨来源组合：系统职业、其他用户包职业、自建职业",
    "`system.identifier` 必须唯一",
    "它的子职业用同一 `system.classIdentifier`",
    "给系统职业加子职业",
    "给其他用户包职业加子职业",
    "只创建子职业",
    "不复制那门职业进自己的包",
    "不写对方的模块",
    "都不放进 `sourceUuids`",
    "不要写他人的模块",
    "把内容直接写进 Actor",
    "`flags.<moduleId>.spellClasses`",
  ]],
  ["skills/prep/arcane-builder-source-attach/references/userpack-data-spec.md", [
    "### 3.5 跨来源组合（系统职业、其他用户包职业、自建职业）",
    "`system.identifier` 必须全局唯一",
    "`system.classIdentifier` 必须等于目标职业的 `system.identifier`",
    "不复制进自己的包，不改他人职业文档，也不写入他人的 `moduleId`",
    "发布只写自己的 `moduleId`",
    "不复制他人职业绕过来源限制",
    "不以直接改 Actor 代替发布",
  ]],
]);

for (const [file, markers] of CROSS_SOURCE_RULES) {
  test(`${file} keeps cross-source composition rules`, () => {
    const content = readFileSync(path.join(appRoot, file), "utf8");
    const missing = markers.filter(marker => !content.includes(marker));
    assert.deepEqual(missing, [], `${file} is missing cross-source markers: ${missing.join(", ")}`);
  });
}

function toolExample(source, toolName) {
  const match = source.match(new RegExp(`\`\`\`js\\n(${toolName}\\(\\{[\\s\\S]*?\\n\\}\\))\\n\`\`\``));
  assert.ok(match, `Missing ${toolName} example`);
  return match[1];
}

test("ops skill documents multi-instance dataPath command-line inspection and offline options.json port repair", () => {
  const content = readFileSync(path.join(appRoot, "skills/prep/arcane-fvtt-ops/SKILL.md"), "utf8");
  for (const marker of [
    "ARCANE_FVTT_NODE",
    "Windows PowerShell",
    "Get-NetTCPConnection",
    "Start-Process",
    "taskkill.exe /PID",
    "EPIPE",
    "用户明确授权",
    "--dataPath",
    "CommandLine",
    "options.json",
    "\"port\"",
  ]) {
    assert.ok(content.includes(marker), `arcane-fvtt-ops missing marker: ${marker}`);
  }
});

test("mods skill documents offline local zip world install and invalidLocal nested cleanup", () => {
  const content = readFileSync(path.join(appRoot, "skills/prep/arcane-fvtt-mods/SKILL.md"), "utf8");
  for (const marker of [
    "仅在 `web_search` 已在当前工具列表激活时",
    "world.json",
    "Data/worlds/<world.id>/",
    "..",
    "invalidLocal",
    "Data/.arcane-mod-backups/modules/",
    "Data/modules/<module.id>/",
    "arcane-dnd5e-2014-automation",
    "https://arcane-package.oss-cn-beijing.aliyuncs.com/index.json",
    "https://dl.arcanedesk.app/mods/index-en.json",
  ]) {
    assert.ok(content.includes(marker), `arcane-fvtt-mods missing marker: ${marker}`);
  }
});

test("journal examples execute native writes with HTML on both runtimes", async () => {
  const source = readFileSync(path.join(appRoot, "skills/prep/arcane-journal-update/SKILL.md"), "utf8");
  const AsyncFunction = Object.getPrototypeOf(async function () {}).constructor;
  for (const toolName of ["map_page_eval", "browser_evaluate"]) {
    const writes = [];
    const creates = [];
    const context = vm.createContext({
      CONFIG: { JournalEntry: { documentClass: { create: async data => {
        creates.push(data);
        return {
          ...data,
          uuid: `Journal.j${writes.length + 1}`,
          createEmbeddedDocuments: async (type, pages) => {
            writes.push({ type, pages });
            return pages.map((page, index) => ({
              ...page,
              uuid: `Journal.j1.JournalEntryPage.p${index + 1}`,
              text: { ...page.text },
            }));
          },
        };
      } } } },
    });
    context.map_page_eval = ({ code }) => new AsyncFunction("CONFIG", code)(context.CONFIG);
    context.browser_evaluate = ({ code }) => vm.runInContext(code, context);
    const result = await vm.runInContext(toolExample(source, toolName), context);
    assert.equal(creates.length, 1, toolName);
    assert.equal(creates[0].ownership.default, 0, toolName);
    assert.equal(writes.length, 1, toolName);
    assert.equal(writes[0].type, "JournalEntryPage", toolName);
    assert.equal(writes[0].pages.length, 1, toolName);
    assert.match(writes[0].pages[0].text.content, /<h2>调查发现<\/h2>/, toolName);
    assert.match(writes[0].pages[0].text.content, /<strong>被移动过的暗门<\/strong>/, toolName);
    assert.equal(result.pageUuid, "Journal.j1.JournalEntryPage.p1", toolName);
  }
});
