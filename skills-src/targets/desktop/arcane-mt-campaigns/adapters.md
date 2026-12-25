## 桌面端（ArcaneDesk）工具对齐

- 打开/复用大厅：`foundry_open({url: "https://arcanemap.com/"})`（仅在无现成 mtcompat 页面时；已有页面复用其 origin）。
- 大厅动作：`map_api_call`（`lobbyRulesetsList` / `lobbyCampaignsList` / `lobbyCampaignCreate`）、`map_lobby_return({})`、`map_lobby_import_start`、`map_lobby_import_job`、`map_api_search`（查 `lobbyCampaignCreate` 声明）。
- 用户已在提示中写明规则（如“2014 规则”）时，匹配 `lobbyRulesetsList` 返回的 `id` 并继续导入，不重复追问。
- 批量内容包/选包/删除转 `arcane-mt-packs`（同样自包含）。
