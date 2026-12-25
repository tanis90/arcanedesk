## 桌面端（ArcaneDesk）工具对齐

- 运行时契约：`ARCANE_FVTT_NODE` 为随包 Node 绝对路径；不要切换到系统 Node、nvm 或自行安装其它 Node。
- 排障时可用 `foundry_open` + `foundry_screenshot` 做页面视觉诊断（仅 Foundry 本体页面，不进奥法地图 `lobby.html`/`/auth/**`）；精确状态用 `browser_evaluate`、端口探测或日志回读，不从像素猜数值。
- 有副作用的操作（停服、清锁、改 `options.json`）前用一句话说明要做什么；改 `options.json` 前先备份。
