## 桌面端（ArcaneDesk）工具对齐

- 上下文：`foundry_static_context` → `foundry_play_context(view="turn")`；执行：`foundry_execute_action`；状态与专注：`foundry_conditions_set`。
- 临时开战：`foundry_actor_create` 建/克隆怪物 → `foundry_scene_apply` 的 `tokens.create`（带真实 `actorUuid`）→ 创建 `Combat` 并投先攻（`browser_evaluate` / `map_page_eval`，创建时设 `active: true`，不调 `combat.activate()`）。
- 回复只报返回值明确给出的数值；不把聊天卡或提交响应当作伤害事实。
