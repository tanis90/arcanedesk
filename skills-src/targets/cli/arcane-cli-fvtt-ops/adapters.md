## 快速检查清单

- 先确认目标 Data 目录（含 `Config/`、`Data/`、`Logs/` 的那层）；打印任何 `options.json` 前先脱敏，不输出 license/凭据。
- 端口冲突先看 PID 的 `--dataPath`，改目标 `options.json` 的 `port`/`dataPath`，不 `taskkill` 无关在线实例。
- `invalidLocal` 双层嵌套：有效模块移到 `Data/modules/<id>/`，残骸移到 `Data/.arcane-mod-backups/modules/`；保留 `arcane-dnd5e-2014-automation`。
- 不动 `.ldb` / 不扫仓库 `node_modules`；`.zip` 世界包离线解压到 `Data/worlds/<id>/` 不覆盖已有世界。
