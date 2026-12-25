## 桌面端（ArcaneDesk）工具对齐

- 打开/复用大厅：`foundry_open`；play→lobby 往返：`map_lobby_return({})` 与 `foundry_open({url: returnPlayUrl})`。
- 上传/替换：`map_lobby_import_start({sourcePath, expectedKind: "collection"})` + `map_lobby_import_job`。
- 库与选包：`map_api_call` 的 `lobbyPacksList`、`lobbyPackRead`、`lobbyCampaignsList`、`lobbyCampaignPacksGet`、`lobbyCampaignPacksUpdate`、`lobbyPacksDeletePreview`、`lobbyPacksDelete`。
- 世界包导入归 `arcane-mt-campaigns`；车卡器内容发布归 `arcane-builder-source-attach`。
