## 桌面端（ArcaneDesk）工具对齐

- ArcaneMap（mtcompat）：`map_builder_source_attach({ sourceUuids, title, moduleId?, version?, dryRun? })`；中途对账用 `map_lobby_import_job`、`map_api_call` 的 `lobbyCampaignPacksGet`；回原战役用 `foundry_open({url: returnPlayUrl})`。
- 标准 Foundry（`/game`）：`browser_evaluate` 内建 `world.homebrew-builder` 世界 Item 合集包（`ownership` 用字符串键），`pack.importDocument(doc)` 导入，`foundry_advancement_plan` 校验 3 级子职业可见性。
- 内容创作与回读归 `arcane-item-update`；`map_lobby_return({})` 在 play→lobby→play 中由工具内部处理，不需要你手动调用。
