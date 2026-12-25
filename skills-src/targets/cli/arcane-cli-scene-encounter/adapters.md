## 领域速查

- 双端通用：`scene-read`、`scene-apply`、`image-apply`、`page-eval`、`conditions-set`；`scene-import` 与 `navigate` 仅 `mtcompat`。
- `scene-apply` create 用 `"active": false`；update 带 `--read-ref`（或省略复用）；`tokens.create` 必带真实 `actorUuid`。
- 灯光/迷雾：mtcompat 用 `scene.update({ tokenVision, fog, lights })`；Foundry 用 `createEmbeddedDocuments("AmbientLight", ...)` + `scene.update`。
- 升级遭遇 NPC 用 `actor-edit` 只补请求字段，不清空 `actor.effects`。
