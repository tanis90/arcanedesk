## 桌面端（ArcaneDesk）工具对齐

- 日志写入使用原生 Document API：Foundry 用 `browser_evaluate`，mtcompat 用 `map_page_eval`（先 `map_api_search({ prefix: "game.journal" })` 读声明面）。
- 图片上传/插图页：`foundry_image`（`targetUuid` 指向 `journalUuid` 或 `type:"image"` 页的 `pageUuid`）。
- `world_status` 确认 ready 游戏页与 GM 身份；大厅/登录页不做日志写入。
