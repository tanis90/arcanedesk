## 领域速查

- 命令：`content-5e-fetch`、`dsl-compile`、`pack-build`（5e.tools 1–20 级职业/法术 DSL 自动化打包，见 `references/dsl-authoring-cheatsheet.md`）、`actor-grant-items`、`image-apply`、`page-eval --script-file`、`builder-source-attach`（Foundry 与奥法地图双端通用）。
- 世界 Item 绑定 dnd5e 活动：`system.activities` 是 16 位 ID 键控对象（`attack`/`save` + `ActiveEffect statuses`/`reaction`/`utility`），见 `references/dnd5e-activity-eval.md`。
- Journal：`ownership: { default: 0 }` 私有 / `{ default: 2 }` 玩家 handout（无剧透）；**多页循环单页创建**；`text.content` 为 HTML；`@UUID[Actor.<id>]{显示名}`。
- `builder-source-attach --json-file attach.json --yes`：本地 Foundry 建 `world.homebrew-builder` 世界 Item 合集包（ownership 字符串键）；mtcompat 走大厅发布。
