## 领域速查

- 命令：`content-search`、`compendium-browse`、`advancement-plan`、`content-5e-fetch`（`--action search --kind monster`）、`monster-import`、`actor-create`、`actor-read`、`actor-edit`、`actor-grant-items`、`actor-advance`、`image-apply`（Foundry 与奥法地图双端通用）。
- 车卡顺序：`compendium-browse class` → `compendium-browse race` → `advancement-plan`（带 `raceUuid`）→ `actor-advance`（`choices.bySlot`）；子职业两次调用。
- NPC 要 `equipped: true` 时用 `page-eval --script-file` 授予并 `updateEmbeddedDocuments("Item", ...)`；头像无画库时直接回退 `icons/svg/mystery-man.svg` 等内置图标，**不去 GitHub 找 `arcane-assets`**。
