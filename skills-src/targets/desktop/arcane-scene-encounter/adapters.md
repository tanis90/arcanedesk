## 桌面端（ArcaneDesk）工具对齐

- ArcaneMap（mtcompat）：`map_scene_import`（`operation: "create" | "update"` + `readRef`）、`foundry_scene_get`、`foundry_scene_apply`、`map_page_eval`、`foundry_image`。
- 标准 Foundry（`/game`）：`foundry_image`（不带 `targetUuid` 上传）→ `foundry_scene_apply` → `browser_evaluate` 写 `AmbientLight` / `fog`。
- 遭遇升级：`foundry_actor_update` 只补请求字段，`foundry_image({ ..., syncPlacedTokens: true })`；绝不清空 `actor.effects`。
- 多章节整体建世界（模组）改用 `arcane-module-to-fvtt`。
