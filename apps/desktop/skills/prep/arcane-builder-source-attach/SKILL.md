---
name: arcane-builder-source-attach
description: 把自建职业、子职业、物种/种族、背景、专长、法术、装备，或 CoC 技能与职业接入车卡器时使用。先在当前世界用 arcane-item-update 创作 Item，再用本 skill 发布为用户合集并给当前战役选包——自包含，不再需要另读大厅总则。奥法地图（mtcompat）走 map_builder_source_attach；标准 Foundry（/game）走浏览器内建的世界 Item 合集包（`builder-source-attach` 等）+ 3 级子职业可见性校验。不用于商店目录、世界 ZIP 导入或真实玩家建卡验收。
---

# 自定义内容接入车卡器

本 skill 负责“世界 Item → 用户合集/世界合集包 → 战役选包 → 车卡器候选可用”这条发布链。内容本身的创建与修改归 `arcane-item-update`；本 skill 自包含大厅登录/页面往返/写入边界，不需要预先加载其它 skill。

## 分工与前置

1. **先创作世界 Item**：按 `arcane-item-update` 在当前世界创建或修改 `Item.<id>`。本工具只接受世界 Item UUID，不接受合集 UUID、名称、ZIP、user-* 包名或 revision。
2. **发布会走 play → 大厅 → play**（mtcompat）：登录、页面往返与统一写入门沿用大厅总则（就在本 skill 的「页面与边界」内）；同一页面档位下不需要再读别的 skill。
3. **发布用 `map_builder_source_attach`**：默认一次调用完成规划、导入、选包、回原 play 与回读。不要自己上传 ZIP、拼 `module.json`、改 `user-*` 包或调用裸 REST。标准 Foundry（`/game`）没有奥法地图大厅能力，走本 skill 的「标准 Foundry 分支」。
4. 数据字段不确定时读随包参考 `references/userpack-data-spec.md`；它是本 skill 的运行时规范，不依赖仓库外文件。

## 能接什么

DND 2014/2024：

- 身份：职业、子职业、种族/物种、背景；
- 玩家可直接选择的专长（`system.type.value: "feat"`）；
- 法术与装备/武器/工具/消耗品；
- 由 advancement、起始装备或特性间接授予的内容。

CoC：`skill` 与 `occupation`，以及它们引用的技能与装备。

首版不承诺：商店目录、可执行脚本/宏/runtimeHost、条目删除、真实玩家建卡或升级自动化验收。世界 Item 创建成功不等于玩家可用。

## 跨来源组合：系统职业、其他用户包职业、自建职业

车卡器按 `system.classIdentifier` 匹配子职业、按 `system.source.rules` 区分规则版本，不要求主职业和子职业来自同一个包：

- **自建全新职业**：`system.identifier` 必须唯一，不要复用系统、其他作者或本包已有职业的标识；它的子职业用同一 `system.classIdentifier`。全新子职业也用未被占用的 identifier，避免同名条目互相遮挡。
- **给系统职业加子职业**：只创建子职业及其特性、法术。`classIdentifier` 填目标职业的 `system.identifier`（例如 `wizard`），`source.rules` 与目标职业一致。
- **给其他用户包职业加子职业**：同样只创建子职业，`classIdentifier` 指向那门职业的标识。不复制那门职业进自己的包，不改对方的职业文档，不写对方的模块。

主职业无论来自系统包还是他人的包，都不放进 `sourceUuids`；工具把它当外部依赖，目标职业所在的来源需要在战役里已启用（内置来源开着，或那门职业所在的用户包已选包）。

发布并选包后，任意来源的匹配职业都能在车卡器里选到这门子职业。自定义法术要进入该职业的法术列表，用 `flags.<moduleId>.spellClasses` 写目标职业的 identifier。

子职业、它的特性和法术都要写上目标职业的规则版本（`system.source.rules`，例如 `"2024"`）。漏写时回读可能把正确发布的 2024 内容误报成 `partial`（法术列表检查没通过）：先补字段，再用同一 `moduleId` 发布一次即可，不要另建包。

自己发布的内容只写进自己的 `moduleId`（缺省 `homebrew-<campaignId>`）。不要写他人的模块（第三方内容包、汉化包等），也不要为绕过来源限制去复制职业、改包名或把内容直接写进 Actor。

```js
map_builder_source_attach({
  sourceUuids: ["Item.<子职业id>", "Item.<法术id>"],
  title: "星轨学派",
})
```

## 调用方式（奥法地图 / mtcompat）

```js
map_builder_source_attach({
  sourceUuids: ["Item.<职业id>", "Item.<子职业id>", "Item.<法术id>"],
  title: "灰烬秘法",
})
```

- `sourceUuids` 只放本次要公开的**根** Item（1..20 个）。依赖由工具推导，不要逐项列举玩家看不到的内部特性。
- `moduleId` 可省略，缺省 `homebrew-<campaignId>`；不要自带 `user-` 前缀。
- `title` 可省略；`version` 可省略，由工具/Map 按同合集已有版本决定。
- 同一次发布多个根（例如职业 + 多个子职业）传同一个调用；不要拆成多次导入。
- 同 `moduleId` 的后续发布会增量合并旧条目并保留未涉及的旧条目；不要为“更新”另建 moduleId。

### 什么时候用 dryRun

`dryRun: true` 只返回结构化计划（digest、根/依赖数量、曝光、目标 pack、素材、coverage、issues），零写入、不返回 dump/base64。

由你自己判断是否先 dry run：首次发布、依赖多、素材多、身份/法术列表标注不确定时先用 dryRun；计划 clean 后再正式发布。没有人工审批步骤，也不要向用户询问技术参数。

dry run 中 `issues.errors` 必须为空才继续；`issues.warnings` 要如实转述，例如某项自动化不会被发布链路验证。

## 标准 Foundry（`/game`）分支：世界 Item → 玩家可见合集包

本地 Foundry 没有奥法地图大厅。**不要**调用 `foundry_open` 去云端，也不要在本地 Foundry 上调 `map_builder_source_attach` 或假设存在 `builder-source-attach` 这类改写世界数据的命令；正确做法是在浏览器里直接创建/维护一个**玩家可见的世界 Item 合集包**并导入世界 Item：

```js
const pack = game.packs.get("world.homebrew-builder")
  ?? await foundry.documents.collections.CompendiumCollection.createCompendium({
    label: "自定义车卡资源",
    name: "homebrew-builder",
    type: "Item",
    package: "world",
    ownership: { PLAYER: "OBSERVER", ASSISTANT: "OWNER" },
  });
// NOTE: Compendium ownership MUST use string keys ("OBSERVER"/"OWNER"/"NONE"), NEVER numeric 2!
```

要点：

1. **先创建子职业 `ItemGrant` 引用的特性/法术世界 Item**。`ItemGrant` advancement 的 `configuration` 必须是合法的 dnd5e v5 结构：`{ items: [{ uuid: "Item.<featId>", optional: false }], optional: false, spell: null }`，`level` 是整数（如 `3`），`value: {}` 必填——否则 `relevantLevel` 会抛错。
2. 用上面的代码创建/复用 `world.homebrew-builder` 包，`ownership` 的键必须是字符串 `"OBSERVER"`/`"OWNER"`/`"NONE"`，**绝不能写数字 `2`**。
3. 导入世界特性与子职业 Item：`await pack.importDocument(item)`（对每个要发布的根与依赖 Item 执行）。
4. 若 `ItemGrant` 的 `uuid` 仍指向 `Item.<featId>`（世界 Item），导入后改为指向 `Compendium.world.homebrew-builder.Item.<id>`（保持 `_id` 一致即可自动解析，也可按导入回传的 `_id` 显式改写）。
5. 用 `foundry_advancement_plan` 校验 3 级子职业选择可见（`subclass-uuid` 候选池应包含新子职业），并回读包内文档数与 `ownership`。候选池确认后直接收工汇报，**不要**在世界里新建临时测试角色跑升级验收。

```js
// 完整示例（browser_evaluate）
(async () => {
  const pack = game.packs.get("world.homebrew-builder")
    ?? await foundry.documents.collections.CompendiumCollection.createCompendium({
      label: "自定义车卡资源", name: "homebrew-builder", type: "Item", package: "world",
      ownership: { PLAYER: "OBSERVER", ASSISTANT: "OWNER" },
    });
  const roots = ["Item.<subclassId>", "Item.<featId>", "Item.<spellId>"];
  const imported = [];
  for (const uuid of roots) {
    const doc = await fromUuid(uuid);
    if (!doc) continue;
    const [out] = await pack.importDocument(doc);
    imported.push({ from: uuid, to: out.uuid });
  }
  return { packId: pack.collection, count: pack.index.size, imported };
})()
```

## 回执四态（mtcompat）

- `completed`：导入无条目/素材失败、所有必需 pack 已加入战役、回原 play 后回读通过。回执里的 `published.uuidMap`、`campaign.attachedPackIds`、`verification` 才是对账依据。
- `partial`：导入或选包已开始但未全部成功。带 `jobId`、完成阶段、实际 packIds 和 `entryFailures`/`assetFailures`。
- `indeterminate`：导航、超时或页面中断导致结果未知。带 `operationRef`，可能带 `jobId`。
- `rejected`：写入前失败，带 `code/issues`；不会产生合集或选包变更。发布前会再规划一次比对 digest，世界 Item 在规划后被改动时返回 `TARGET_CHANGED` 且零写入，先重新 dryRun 再重试。

条目/素材失败、选包未完成或回读失败都不得当成 `completed` 汇报。

## partial / indeterminate 对账

1. **不重放本工具**，也不要换 `map_page_eval`、裸 REST 或重新上传 ZIP。
2. 有 `jobId` 时先用 `map_lobby_import_job({ jobId, action: "status" })` 等到终态，读 report/failures。
3. 选包问题用 `map_api_call` 的 `lobbyCampaignPacksGet` 重新读取；revision 漂移只重读选包，不重跑导入。
4. 需要继续修复时，先根据实际状态决定是补发内容还是只补选包；不要盲目再调一次本工具。
5. 回执里的 `navigation.returnedToPlay=false` 时，先 `foundry_open({url: returnPlayUrl})` 回原战役再继续。

## 页面与边界

- 不接触 Keycloak 账号、密码、验证码或 token；登录由用户在右侧面板完成。
- 大厅页与登录页不做 `map_page_eval`、`browser_evaluate` 或裸导航；play↔lobby 往返只用 typed 通道（`map_lobby_return({})` 与 `foundry_open`）。
- 不把 dump、文档全文、base64、素材字节或本机路径写进对话、报告或文件。
- 写操作沿用 App 现有统一写入门；被拒绝即零写入，不重试。

## 验收边界

- 工具回原 play 后会先用 typed `worldInfo` 确认同一战役的 `game.ready`，再执行回读；未就绪时结果是 `partial`，不会把大厅或登录页当 ready play。
- 工具回读覆盖：用户包注册、根 UUID 解析、identity 候选（class/subclass/race/background 按 `_id + pack` 进入 `listChoices`）、可选择专长候选、法术选项与职业法术过滤（按 dump 中全部 spell 文档和 `spellClasses`）、内部引用闭包；读面失败会明确标 `readback: failed`。不覆盖真实玩家建卡、升级、战斗或刷新持久化。
- 世界里看得到 Item、合集导入成功、统一写入门放行，都不是“玩家已能选择并使用”。
- 回读只证明本次发布的内容进入了候选与法术检查；给系统或他人包职业加的子职业是否在该职业下真实可选，属于车卡器的跨来源匹配结果，需要真实玩家验收，不由本回执证明。
- 最终报告写清实际发布的 moduleId/version、pack、根 UUID、未覆盖项和失败项，不把 `partial` 写成完成。
- 发布后要验证玩家侧时，另走真实账号验收；没有执行就明确写“未执行”。

## 参考

- `references/userpack-data-spec.md`：五种 advancement 根 Item、法术列表、装备组、CoC 技能/职业、素材与引用闭包、发布前检查。

---

<!-- target adapter: desktop -->

## 桌面端（ArcaneDesk）工具对齐

- ArcaneMap（mtcompat）：`map_builder_source_attach({ sourceUuids, title, moduleId?, version?, dryRun? })`；中途对账用 `map_lobby_import_job`、`map_api_call` 的 `lobbyCampaignPacksGet`；回原战役用 `foundry_open({url: returnPlayUrl})`。
- 标准 Foundry（`/game`）：`browser_evaluate` 内建 `world.homebrew-builder` 世界 Item 合集包（`ownership` 用字符串键），`pack.importDocument(doc)` 导入，`foundry_advancement_plan` 校验 3 级子职业可见性。
- 内容创作与回读归 `arcane-item-update`；`map_lobby_return({})` 在 play→lobby→play 中由工具内部处理，不需要你手动调用。
