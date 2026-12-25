## 桌面端（ArcaneDesk）工具对齐

- 原生工具 `foundry_module_prepare({ query, version? })` 走 Arcane 镜像（毫秒级返回）；`ARCANE_FVTT_MOD_MANAGER` 指向随包 `mod-manager.mjs`，各类 `inspect/stage/commit/world-*/local-*/mirror-*` 命令用它执行。
- 镜像索引地址以 `ARCANE_MOD_INDEX_URL` 为唯一事实来源；只读 `world-catalog` / `mirror-catalog` 与检查类命令可直接跑。
- 新装 mod 的启用走 ready GM 会话的 `browser_evaluate` `game.settings.set("core", "moduleConfiguration", ...)`，详见 `references/install.md` 第 5 节。
- 参考：`references/prepared-module.md`、`references/local-module.md`、`references/install.md`、`references/updates.md`、`references/demo-world.md`。
