---
name: arcane-cli-scene-encounter
description: 用 arcanedesk-cli 在标准 Foundry（/game）或奥法地图（mtcompat play.html）创建/更新单场景、导入地图、配置灯光与战争迷雾、摆放/隐藏遭遇 Token。含 scene-read、scene-apply（create/update + tokens.create/update/delete、active:false）、mtcompat-only 的 scene-import、image-apply，以及灯光/迷雾 page-eval 配方（mtcompat 的 scene.update({ lights, fog }) 与 Foundry 的 createEmbeddedDocuments('AmbientLight')）。先读 arcane-cli-shared。
requires-cli: ">=0.3.1"
---

## CLI 命令与 JSON 契约（arcane-cli-scene-encounter）

Foundry（`/game`）与奥法地图（`play.html`）双端均可用：`scene-read`、`scene-apply`、`image-apply`、`page-eval`、`conditions-set`、`actor-edit`；**`scene-import` 与 `navigate` 仅 `mtcompat`（奥法地图 play.html）提供**，标准 Foundry（`/game`）返回 `CAPABILITY_UNAVAILABLE`。

```bash
arcanedesk-cli scene-read --scene-uuid <uuid> --include "tokens,walls,lights" [--state-out state.json] [--target-url <page-url>]
arcanedesk-cli scene-apply --json-file scene.json --yes [--out receipt.json] [--target-url <page-url>]
arcanedesk-cli scene-import --json-file import.json --yes [--read-state state.json] [--allow-root <dir>] [--out receipt.json] [--target-url <page-url>]
arcanedesk-cli image-apply --json-file image.json --yes [--allow-root <dir>] [--target-url <page-url>]
```

`--include` 逗号列表在 PowerShell 中加引号；先不知道场景 UUID 时用 `content-search` `{ "query": "", "documentType": "Scene", "scope": "world" }` 一次列出全部世界场景与 `active` 状态；`scene-read` 返回 `readRef`，后续 `scene-apply`（update）/`scene-import`（update）可传 `--read-ref <ref>` 或省略（复用最近一次匹配读取）。

### `scene-apply`：创建 / 更新场景与 Token

`create`（不需要 `--read-state`；`active: false`；`scene` 支持 `name`/`active`/`background`/`width`/`height`/`grid`，不要传 `padding`）：

```json
{ "operation": "create", "scene": { "name": "洞穴", "width": 2000, "height": 1500,
    "grid": { "size": 100, "distance": 5, "units": "ft" }, "background": { "sourcePath": "assets/map.png" },
    "active": false },
  "tokens": { "create": [ { "actorUuid": "Actor.abc", "x": 600, "y": 400, "hidden": false } ] } }
```

`update`（带刚读的 `readRef` 或省略复用；更新/删除 Token 用 `tokens.update[].changes` 与 `tokens.deleteIds`）：

```json
{ "operation": "update", "sceneUuid": "Scene.abc", "scene": { "name": "新名字", "active": false },
  "tokens": { "update": [ { "tokenId": "<id>", "changes": { "hidden": true } } ], "deleteIds": [ "<id>" ] } }
```

- 每次合计最多 100 个 Token 创建/更新/删除；删除前说明数量；`tokens.create` 必须带真实 `actorUuid`（不造无链接空壳）。
- `active: false` 保持非激活；**绝不把非当前遭遇场景设为激活或切换玩家画布**，除非用户明确要求。
- `update` 升级遭遇 NPC 用 `actor-edit` 只补请求字段；**绝不覆盖清空 `actor.effects`**（既有 `ActiveEffect` 保留）。
- 一次 `scene-apply` 之后页面指纹已变，需重新 `scene-read` 再继续。

### `scene-import`（仅 `mtcompat`）

```json
{ "operation": "create", "sourcePath": "assets/map.png", "name": "洞穴", "grid": { "size": 100, "distance": 5, "units": "ft" } }
{ "operation": "create", "sourcePath": "assets/scene.json", "backgroundSourcePath": "assets/map.png" }
{ "operation": "update", "sourcePath": "assets/scene.json", "sceneUuid": "Scene.abc" }
```

- 扩展名判型：`.json` 是 Foundry 场景 JSON、`.dd2vtt/.uvtt/.df2vtt` 是 UVTT、`.png/.jpg/.jpeg/.webp` 是纯图片。`backgroundSourcePath` 只搭配 Foundry JSON。
- 文件必须在 cwd 或 `--allow-root` 内；图片 ≤32 MiB、Foundry 场景 JSON ≤10 MiB；只支持 PNG/JPEG/WebP（魔数判定）。
- `--operation update` 必须带 `--read-state`/`--read-ref`。奥法地图换底图优先 `scene-import`（纯图片），不要用 `scene-apply` 的 `scene.background`；标准 Foundry 没有 `scene-import`，用 `image-apply` 上传 + `scene-apply` 字段更新。
- `image-apply` 上传背景：`{ "sourcePath": "assets/map.png" }`（不带 `targetUuid`）拿 `dataPath`，用于 `scene.background.dataPath`。

### 灯光与战争迷雾（`page-eval --script-file`）

**ArcaneMap（mtcompat）**：`scene.createEmbeddedDocuments("AmbientLight", ...)` 会抛错。改用 `scene.update({ tokenVision, fog, lights })`：

```js
// lights-mtcompat.js (page-eval, mtcompat play.html)
const scene = await fromUuid("Scene.<sceneId>");
await scene.update({
  tokenVision: true,
  fog: { exploration: true },
  lights: [{
    x: 300, y: 400, hidden: false,
    config: { dim: 40, bright: 20, color: "#ff9933", alpha: 0.5, animation: { type: "torch", speed: 5, intensity: 5 } },
  }],
});
return { sceneUuid: scene.uuid, lights: scene.lights?.size ?? 1 };
```

**标准 Foundry（`/game`）**：用 `createEmbeddedDocuments("AmbientLight", ...)` + `scene.update`（火把同样带 `animation.type: "torch"`）：

```js
// lights-foundry.js (page-eval, /game)
const scene = await fromUuid("Scene.<sceneId>");
await scene.createEmbeddedDocuments("AmbientLight", [{
  x: 300, y: 400, config: { dim: 40, bright: 20, color: "#ff9933", alpha: 0.5, animation: { type: "torch", speed: 5, intensity: 5 } },
}]);
await scene.update({ tokenVision: true, "fog.exploration": true });
return { sceneUuid: scene.uuid, lights: scene.lights.size, active: scene.active };
```

```bash
arcanedesk-cli page-eval --script-file lights-mtcompat.js --yes [--target-url <page-url>] --out lights-result.json
```

向已有 lights 追加时先读 `scene.toObject().lights` 再合并，不覆盖已有灯。

### `conditions-set`（设置状态）

```bash
arcanedesk-cli conditions-set --mode prep --json-file conditions.json --yes [--out receipt.json] [--target-url <page-url>]
arcanedesk-cli conditions-set --mode combat --json-file conditions.json --yes [--out receipt.json] [--target-url <page-url>]
```

```json
{ "targets": [ { "kind": "actor", "actorUuid": "Actor.abc" }, { "kind": "token", "tokenUuid": "Scene.s1.Token.t1" } ],
  "conditions": [ { "key": "prone", "active": true } ] }
```

- 目标必须是明确的 actor/token uuid；`targets[].kind === "selected"` 返回 `INPUT_INVALID`（CLI 不依赖 UI 选区）。
- 战斗中改状态同样走 `conditions-set`，不要求 `execute-turn`。世界文档目标与现场目标不混在同一次调用。

### 错误速查

| code | 处置 |
|---|---|
| `READ_REF_INVALID` / `READ_REF_STALE` | 重新 `scene-read` 生成新 `readRef`，不改旧文件 |
| `REVISION_MISMATCH` | 重读场景，展示新状态后决定 |
| `IMAGE_DECODE_FAILED` | 图片损坏/伪装；换可解码的 PNG/JPEG/WebP |
| `FILE_OUTSIDE_FENCE` | 源文件不在 cwd/`--allow-root` |
| `CAPABILITY_UNAVAILABLE` | 标准 Foundry 无 `scene-import`/`navigate`；用 `scene-apply`+`image-apply` |
| `JOB_INDETERMINATE` | 先 `scene-read` 对账，不自动重放，`retry:false` |
| `OUTPUT_TOO_LARGE` | 加 `--out` 重跑 |
| `ACTION_FORBIDDEN` | 非 GM 写操作 |

---

# 场景、地图导入与遭遇布置

单场景操作入口。两种运行时档案：

- **ArcaneMap（mtcompat `play.html`）**：`map_scene_import` 是三种地图来源的统一入口（内部完成有界读取、图片解码与上传、原生解析、场景写入和回读）；你只传备团目录内的文件路径，不接触 Base64，不逐段拼墙灯。
- **标准 Foundry（`/game`）**：没有 `map_scene_import`；用 `foundry_image` 上传地图图片，再用 `foundry_scene_apply` 建/改场景并摆 Token。

## 页面与交互预算

- 自有提问为 0：格式、尺寸、文件名和默认网格由工具或来源决定；登录与写操作审批沿用 App 既有流程。
- 先用 `world_status` 确认 ready 游戏页与 GM 身份；`lobby.html`、登录页与玩家账号不调用本 skill 的写工具。
- 只处理用户点名或备团目录内的文件。用户明确给出目录外文件时，先复制到本次任务专用的 cwd 子目录，禁止覆盖，核对字节数和 SHA-256 后传副本；不扫盘、不复制无关文件、不用 shell 上传。

## 地图导入（ArcaneMap / mtcompat：`map_scene_import`）

| 来源 | 调用方式与结果 |
|---|---|
| Foundry 场景 `.json`（≤10 MiB） | 原生导入墙、灯、网格、尺寸等内容。可用 `backgroundSourcePath` 同时传本地背景图（≤32 MiB），也可沿用 JSON 内的裸 HTTPS 背景。 |
| Universal VTT `.dd2vtt/.uvtt/.df2vtt`（≤32 MiB） | 使用文件自己的 `resolution`、内嵌图片、墙体和门窗。不要另传背景，网格来自文件。 |
| 纯 `.png/.jpg/.jpeg/.webp`（≤32 MiB） | 上传并应用背景，以真实图片像素作为场景宽高，offset=0、scale=1；换图会重置旧旋转元数据。没有墙灯，也不会从图片猜网格。 |

扩展名决定分流；不要把 JSON 改名成图片，或把图片改名成 `.dd2vtt`。`backgroundSourcePath` 只允许搭配 Foundry JSON。

### 正面示例

Dungeondraft / Universal VTT，一次完成内嵌图上传与场景导入：

```js
map_scene_import({
  operation: "create",
  sourcePath: "maps/church.dd2vtt",
})
```

Foundry JSON 和独立背景图一次提交：

```js
map_scene_import({
  operation: "create",
  sourcePath: "maps/church.json",
  backgroundSourcePath: "maps/church.jpg",
})
```

只有一张图片，并已知每格像素与距离：

```js
map_scene_import({
  operation: "create",
  sourcePath: "maps/church.jpg",
  name: "教堂",
  grid: { type: 1, size: 150, distance: 5, units: "ft" },
})
```

`name` 只用于纯图片 create；省略时使用文件名。`grid` 只用于纯图片，update 未提供时保留原网格。不知道每格像素时省略 `grid`，使用系统/原场景默认并在报告中说明，后续在原生画布对齐，不猜数值。`type` 使用当前系统支持的网格类型，`size`/`distance` 必须为正数。

### 更新已有场景

先读真实场景拿 `readRef`，再导入。create 不需要 `sceneUuid/readRef`。

```js
foundry_scene_get({
  sceneUuid: "Scene.<id>",
  include: ["walls", "lights"],
})

map_scene_import({
  operation: "update",
  sceneUuid: "Scene.<id>",
  readRef: "<上一步返回值>",
  sourcePath: "maps/church.dd2vtt",
})
```

读取后场景内容发生并发变化时，`READ_REF_STALE` 是零写入；重新读取再决定，不用旧引用重试。纯图片 update 会更新背景与像素尺寸，未传 `grid` 时保留原网格；改场景名用 `foundry_scene_apply`，不在图片 update 里传 `name`。

## 标准 Foundry（`/game`）单场景流程

1. 上传背景图：`foundry_image({ sourcePath: "maps/cave.jpg" })`（**不带** `targetUuid`，返回持久 `dataPath`）。
2. 建场景：

```js
foundry_scene_apply({
  operation: "create",
  scene: {
    name: "洞穴",
    width: 2000,
    height: 1500,
    background: { dataPath: "arcanedesk/assets/cave.jpg" },
    grid: { size: 100, distance: 5, units: "ft" },
    active: false,
  },
})
```

> 注意：`foundry_scene_apply` 的 `scene` 只收 `name`/`active`/`background`/`width`/`height`/`grid`，不要传 `padding`。

3. 光照与战争迷雾（Foundry 原生 API，`browser_evaluate`，火把带 `animation.type: "torch"`）：

```js
browser_evaluate({
  code: `(async () => {
    const scene = game.scenes.get("<sceneId>");
    await scene.createEmbeddedDocuments("AmbientLight", [{
      x: 300, y: 400,
      config: { dim: 40, bright: 20, color: "#ff9933", alpha: 0.5, animation: { type: "torch", speed: 5, intensity: 5 } },
    }]);
    await scene.update({ tokenVision: true, "fog.exploration": true });
    return { lights: scene.lights.size, active: scene.active };
  })()`,
})
```

`foundry_scene_apply` 首版不写墙、灯光、瓦片、笔记和声音；需要时用上面的原生 API，或把 Foundry 场景 JSON 先在 mtcompat 用 `map_scene_import` 导入。

## 非激活场景纪律

准备即将到来的战斗地图或编辑一个非当前遭遇场景（`active: false`）时，**绝不**把场景设为激活或切换玩家当前画布，除非用户明确要求。`foundry_scene_apply` 的 `active: true` 只在所有其它步骤成功后且用户明确要求时才最后执行。

## 灯光与战争迷雾（ArcaneMap / mtcompat 关键兼容配方）

**`mtcompat` 会在你调用 `scene.createEmbeddedDocuments("AmbientLight", ...)` 时抛错。** 改用 `map_page_eval` 直接在 Scene 文档上写 `lights` 数组与 `fog`：

```js
map_page_eval({
  code: `const scene = await fromUuid("Scene.<sceneId>");
  await scene.update({
    tokenVision: true,
    fog: { exploration: true },
    lights: [{
      x: 300, y: 400, hidden: false,
      config: { dim: 40, bright: 20, color: "#ff9933", alpha: 0.5, animation: { type: "torch", speed: 5, intensity: 5 } },
    }],
  });
  return { sceneUuid: scene.uuid, lights: scene.lights?.size ?? 1 };`,
})
```

向已有 lights 追加时先读 `scene.lights` / `scene.toObject().lights` 再合并，不要覆盖性清空已有灯。标准 Foundry 上使用上节的 `createEmbeddedDocuments("AmbientLight", ...)`。

## 遭遇 Token 摆放与隐藏

- 用 `foundry_scene_apply` 的 `tokens.create` 在指定坐标摆怪，**必须带 `actorUuid`（真实链接的 Actor）**，不要造无链接的空壳 Token；一次合计最多 100 个 Token 创建/更新/删除操作，分组提交；`actorLink` 缺省继承 Actor prototype。
- 更新已有场景前用 `foundry_scene_get` 拿 `sceneUuid` 与 `readRef`；编辑/删除存量 Token 要 `include=["tokens"]`。
- 隐藏侧翼 Token：`foundry_scene_apply({ operation: "update", sceneUuid, readRef, tokens: { update: [{ tokenId, changes: { hidden: true } }] } })`（注意字段变更包在 `changes` 内）。
- 删除 Token 前说明数量；部分完成按回执检查，不重复创建或重放整批布局。
- 升级现有遭遇 NPC（`foundry_actor_update`）时**只补请求字段**（`name`、`prototypeToken: { name }`、`hp`、`ac`、`foundry_image` 带 `syncPlacedTokens: true`，必要时用 `scene_apply` 同步存量 Token `name`）——**绝不**清空 `actor.effects`（既有的 `ActiveEffect` 祝福/光环保持不动）。
- 既有场景带 `padding > 0` 时的 `sceneRect` 内框坐标换算、复杂墙体房间一次只读 ASCII 空地投影（免反复截图猜坐标）、存量怪物空壳过滤与 2024 DMG 遭遇 XP 预算速查见 [references/tactical-grid-and-xp.md](references/tactical-grid-and-xp.md)。

## 回执与失败处置

- 成功回执看 `format/sceneUuid/dataPath/stats/verification`：格式、场景 UUID、持久图片地址、墙灯或 UVTT 门窗统计、尺寸和网格必须与实际任务一致。持久引用保持无签名，私有桶显示经页面换签，不把签名 URL 写回文档。
- `completed` 才表示导入落定；`partial/indeterminate` 不自动重放，先用 `foundry_scene_get` 对账。图片上传成功而导入失败时，保留回执中的 `dataPath` 供人工复核，不重复上传。
- `SCENE_FORMAT_UNSUPPORTED`、`SCENE_SIZE_INVALID`、`IMAGE_DECODE_FAILED` 或格式组合错误时修正输入，不改扩展名绕过。
- 旧 App/runtime 不认识多格式导入时报告版本缺口，不退回 `browser_evaluate` 或 `map_page_eval` 手搓场景 JSON 导入。
- 头像、物品图、Token 图和富文本图片仍用 `foundry_image`，不要用场景导入替代。Token 放置和小范围场景元数据修改用 `foundry_scene_apply`。
- 场景导入是带文件处理和专门回执的 workflow，始终用 `map_scene_import`，不走通用 `map_api_call`。

---

<!-- target adapter: cli -->

## 领域速查

- 双端通用：`scene-read`、`scene-apply`、`image-apply`、`page-eval`、`conditions-set`；`scene-import` 与 `navigate` 仅 `mtcompat`。
- `scene-apply` create 用 `"active": false`；update 带 `--read-ref`（或省略复用）；`tokens.create` 必带真实 `actorUuid`。
- 灯光/迷雾：mtcompat 用 `scene.update({ tokenVision, fog, lights })`；Foundry 用 `createEmbeddedDocuments("AmbientLight", ...)` + `scene.update`。
- 升级遭遇 NPC 用 `actor-edit` 只补请求字段，不清空 `actor.effects`。
