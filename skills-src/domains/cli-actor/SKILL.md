## CLI 命令与 JSON 契约（arcane-cli-actor）

所有写命令在 PowerShell 下用 `--json-file`（或 `--script-file`），加 `--yes` 直接执行用户已明确的请求；刚 `actor-read` 后可直接省略 `--read-state`/`--read-ref`（自动复用页内最近一次读取）。`--include "items,prototypeToken"` 等逗号列表在 PowerShell 中加引号。**页面已就绪时直接跑下方业务命令，无需前置 `doctor`/`wait-ready`（仅连接报错时排障使用）。**

### 内容发现与官方怪物导入

```bash
arcanedesk-cli content-search --json-file search.json [--out result.json] [--target-url <page-url>]
arcanedesk-cli compendium-browse --json-file browse.json [--out result.json] [--target-url <page-url>]
arcanedesk-cli advancement-plan --json-file plan-input.json [--out plan.json] [--target-url <page-url>]
arcanedesk-cli content-5e-fetch --action search --kind monster --query "<中英文怪物名>" [--source <书目>] [--limit 10]
arcanedesk-cli monster-import --json-file monster.json --yes [--out receipt.json] [--target-url <page-url>]
```

`monster.json`（官方/非 SRD 怪物导入：先 `content-5e-fetch --action search --kind monster`（或 `--json-file`）查本地双语索引拿 `id`/`name`/`source`，再 `monster-import` 确定性建 dnd5e 5.x Actor + `Activities` + `actorLink: false`，双端通用；仅原创/未收录时才手搓空白 NPC）：

```json
{ "name": "眼魔", "source": "MM", "targetFolder": "怪物库", "overrides": { "name": "深渊眼魔" } }
```

`search.json`（`content-search` 兜底身份解析；`scope: "world" | "compendium" | "all"`，找合集怪物推荐显式 `"scope": "compendium"`，`"all"` 会自动合并世界+合集结果）：

```json
{ "query": "食人魔", "documentType": "Actor", "scope": "compendium", "limit": 10 }
```

`browse.json`（发现主工具；`scope` 默认 `"compendium"`，也可显式写出）：目录型 `type: "class" | "subclass" | "race"`；法术/物品 `type: "spell" | "item"` + `names[]` / `query` / `classUuid` / `maxLevel` / `itemType`；`uuids[]` 仅语义选择与异常对账：

```json
{ "scope": "compendium", "type": "class" }
{ "scope": "compendium", "type": "spell", "classUuid": "Compendium.dnd5e.classes.Item.xxx", "names": ["火球术", "法师护甲"] }
{ "scope": "compendium", "type": "item", "names": ["长剑", "皮甲"] }
```

- **修饰词剥离与基础原型回退（至多 2 轮检索）**：官方/SRD 合集只收录通用基础器物（通用护甲、衣物、基础武器、工具套组），不收录带剧情身份或材质前缀的定制称谓（如“皇家卫队披风”“学徒木杖”）。复合名称首轮未命中时，**只再查 1 次剥离修饰词后的核心器物原型词**，命中基础原型后授予并按需改名（或直接创建自定义 Item），不要围绕同义词做 3 轮以上穷举搜索。

`plan-input.json`（`advancement-plan`；`rules` 不传；`raceUuid` 必传）：

```json
{ "actorUuid": "Actor.abc", "classUuid": "Compendium.dnd5e.classes.Item.xxx", "raceUuid": "Compendium.dnd5e.races.Item.xxx", "characterLevel": 5 }
```

### 读角色：`readRef` 零文件交接

```bash
arcanedesk-cli actor-read --actor-uuid <uuid> --include "items,prototypeToken" [--state-out state.json] [--target-url <page-url>]
```

- stdout 返回 `readRef`（页面内存缓存）；随后写命令传 `--read-ref <ref>` 或**省略**（自动复用该页最近一次匹配读取）。完整 `readState` 只在需要落盘时用 `--state-out`，不要 `cat`。
- `--include` 可选 `items`、`resources`、`prototypeToken`、`sceneTokens`；分页 `--limit`/`--cursor`。

### 写角色（NPC 与 PC 路由见 core）

```bash
arcanedesk-cli actor-create --json-file actor.json --yes [--out receipt.json] [--target-url <page-url>]
arcanedesk-cli actor-edit --actor-uuid <uuid> --json-file changes.json --yes [--out receipt.json] [--target-url <page-url>]
arcanedesk-cli actor-grant-items --actor-uuid <uuid> --json-file items.json --yes [--out receipt.json] [--target-url <page-url>]
arcanedesk-cli actor-advance --actor-uuid <uuid> --json-file advance.json --yes [--out receipt.json] [--target-url <page-url>]
```

- `--request-id` 自动生成；需要跨调用对账时显式传 `/^[A-Za-z0-9._-]{8,128}$/`。
- 写命令在读后自动带 `--read-ref`（或省略），不需要手工 `--read-state`。

`actor.json`（建空白 NPC / 空白 PC / 从合集复制；**注意 `actor-create` 的 `dnd5e` 只收 `abilities` 六维基础值**——NPC 的 `hp`/`ac` 随后用 `actor-read` + `actor-edit` 写入，移动速度/施法属性/法术位/技能熟练等深层字段用一次 `page-eval` `actor.update({...})` 写入）：

```json
{ "name": "教堂守卫", "source": { "kind": "blank", "actorType": "npc" },
  "dnd5e": { "abilities": { "str": 14, "dex": 12, "con": 13, "int": 10, "wis": 11, "cha": 8 } } }
```

```json
{ "name": "艾拉", "source": { "kind": "blank", "actorType": "character" },
  "dnd5e": { "abilities": { "str": 15, "dex": 14, "con": 13, "int": 12, "wis": 10, "cha": 8 } } }
```

```json
{ "name": "食人魔", "source": { "kind": "compendium", "packId": "dnd5e.monsters", "entryId": "<entryId>" } }
```

`changes.json`（`actor-edit`；字段变更包在 `changes` 下；`image.sourcePath` 带 `syncPlacedTokens`）：

```json
{ "changes": { "name": "新名字",
  "dnd5e": { "hp": { "value": 45, "max": 45 }, "ac": { "flat": 15 } },
  "prototypeToken": { "name": "新名字" },
  "image": { "sourcePath": "assets/portrait.png", "syncPlacedTokens": true } } }
```

`items.json`（`actor-grant-items`；同来源去重）：

```json
{ "items": [ { "uuid": "Compendium.dnd5e.items.Item.xxx", "quantity": 1 } ] }
```

`advance.json`（`actor-advance`；从 `advancement-plan` 的 `actorAdvanceArgs` 起，填 `choices.bySlot`）：

```json
{ "...actorAdvanceArgsFromPlan": true,
  "choices": { "bySlot": { "<slotKey>": { "choose": "<candidateId>" } } },
  "additionalItems": [ { "uuid": "Compendium.dnd5e.spells.Item.xxx" } ],
  "fullSpellList": true }
```

> 实际操作时把 `actorAdvanceArgs` 展开原样放入，不要真的写 `"...actorAdvanceArgsFromPlan": true`。

### NPC 物品装备（`equipped: true`）：`page-eval --script-file`

`actor-grant-items` 只授予；NPC 的武器/护甲要 `system.equipped: true` 才能计入 AC / 显示已装备。用脚本一次授予并置 equipped：

```js
// equip-npc-items.js — page-eval 异步函数体（顶层 await 可用，return 结果）
const actor = await fromUuid("Actor.<npcId>");
const uuids = ["Compendium.dnd5e.items.Item.xxx"];
const created = [];
for (const uuid of uuids) {
  const doc = await fromUuid(uuid);
  if (!doc) continue;
  const [item] = await actor.createEmbeddedDocuments("Item", [doc.toObject()]);
  created.push(item);
}
const equip = created.filter(i => ["weapon", "equipment"].includes(i.type)).map(i => ({ _id: i.id, "system.equipped": true }));
if (equip.length) await actor.updateEmbeddedDocuments("Item", equip);
return { actorUuid: actor.uuid, created: created.map(i => ({ id: i.id, name: i.name, type: i.type })), equipped: equip.length };
```

```bash
arcanedesk-cli page-eval --script-file equip-npc-items.js --yes [--target-url <page-url>] --out equip-result.json
```

### 头像/Token 图：`image-apply`（`--allow-root`）

```bash
arcanedesk-cli image-apply --json-file image.json --yes [--allow-root <dir>] [--out receipt.json] [--target-url <page-url>]
```

```json
{ "sourcePath": "assets/church-guard.webp", "targetUuid": "Actor.<id>", "syncPlacedTokens": true }
```

- `sourcePath` 必须在 cwd 或 `--allow-root` 内（越界 `FILE_OUTSIDE_FENCE`）；也可用 `dataPath`（已上传 Data 路径）不重复上传。
- **快速回退**：用户未提供本地图片时，直接复用相近 SRD 怪物/物品自带图标或写 `dataPath: "icons/svg/mystery-man.svg"` 等 Foundry 内置图标；**不要**在 `/modules/arcane-assets/index.json` 做多轮画库检索，也**不要**用 shell/curl 去 GitHub 找 `arcane-assets`。

### 车卡链（browse → plan → advance）

1. `compendium-browse` `{ "type": "class" }` → 选行拿 `classUuid`；`{ "type": "race" }` → `raceUuid`。
2. `advancement-plan`（`actorUuid`、`classUuid`、`raceUuid`、`characterLevel`）→ 拿 `steps`/`choices[]`/`spellBudget`/`autoGrantedSpells`/`actorAdvanceArgs`。
   - 子职业：先不带 `subclassUuid` 拿候选池，定下后带 `subclassUuid` 重调一次。
   - `fullList` 职业：`actor-advance` 传 `"fullSpellList": true`；`autoGrantedSpells` 里的 uuid 不要重复选。
3. `actor-read` → `actor-advance`（`choices.bySlot` 按 plan 的 `key` 填）。HP、法术位、资源由 dnd5e 计算。
4. 写回执 `completed` 即当前运行时对账；要证明持久化时用 `navigate --url <同一 play URL> --yes`（mtcompat）或新文档再 `actor-read`。

### 错误速查

| code | 处置 |
|---|---|
| `LOGIN_REQUIRED` | 让用户自行登录后重跑 `doctor`/`wait-ready` |
| `CAPABILITY_UNAVAILABLE` | 更新前端或 CLI；核对 `setup`/`doctor` |
| `READ_REF_INVALID` / `READ_REF_STALE` | 重新 `actor-read` 生成新 `readRef`，不改旧文件 |
| `WORLD_CHANGED` | 重新读取；不跨世界复用 |
| `REVISION_MISMATCH` | 重读目标，展示新状态后决定 |
| `JOB_INDETERMINATE` | 先 `actor-read` 对账，不自动重放，`retry:false` |
| `FILE_OUTSIDE_FENCE` | 源文件不在 cwd/`--allow-root`；移动或补 `--allow-root` |
| `OUTPUT_TOO_LARGE` | 加 `--out` 重跑 |
| `ACTION_FORBIDDEN` | 非 GM 写操作；换 GM 或只读 |
| `INPUT_INVALID` | 修正 uuid、JSON、`--yes` 或 requestId |
