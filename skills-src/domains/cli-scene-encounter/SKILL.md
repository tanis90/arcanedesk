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
