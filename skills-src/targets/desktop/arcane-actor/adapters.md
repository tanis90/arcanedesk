## 桌面端（ArcaneDesk）工具对齐

- 页面与工具准入按 core 执行：`world_status` → 结构化工具；裸 JS 在 Foundry 用 `browser_evaluate`，mtcompat 用 `map_api_search` + `map_page_eval` 并读 `touched/missing`。
- 结构化写工具：`foundry_actor_create` / `foundry_actor_get` / `foundry_actor_update` / `foundry_actor_grant_items` / `foundry_actor_advance`；官方怪物检索与导入：`content_5e_fetch`（`action: "search", kind: "monster"`）→ `monster_import`；发现与计划：`foundry_compendium_browse` / `foundry_advancement_plan` / `foundry_content_search`；图片：`foundry_image`。
- 头像回退使用标准 Foundry `icons/...` 路径（如 `icons/svg/mystery-man.svg`）；`foundry_module_prepare({ query: "arcane-assets" })` 只在当前世界没有 `modules/arcane-assets/index.json` 时调用一次。
- 详见 `references/dnd5e-data-pitfalls.md`。
