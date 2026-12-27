## 桌面端（ArcaneDesk）工具对齐

- 5e.tools 职业/子职（1–20 级）与法术自动化打包：`foundry_5etools_fetch` → `foundry_dsl_compile`（DSL 模板见 `references/dsl-authoring-cheatsheet.md`）→ `foundry_pack_build`（`targetMode: "module_zip"` 接大厅导入勾选，或 `"world_items"` 直写当前世界）。
- 发现来源：`foundry_compendium_browse`（合集）/ `foundry_content_search`（名称兜底）。
- 授予 Actor：`foundry_actor_grant_items`（先 `foundry_actor_get(include:["items"])` 拿 `readRef`）。
- 世界 Item 创建/编辑：`browser_evaluate`（Foundry）或 `map_api_search({ prefix: "game.items" })` + `map_page_eval`（mtcompat）。
- 换图：`foundry_image({ sourcePath, targetUuid: "Item.<id>" 或 "Actor.<id>.Item.<id>" })`。
- 活动/advancement 最小结构详见 `references/dnd5e-activity-eval.md`；数据层坑见 `references/dnd5e-data-pitfalls.md`。
