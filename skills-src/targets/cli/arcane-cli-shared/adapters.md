## CLI 快速上手

- 目标页面已就绪时**直接调用对应领域命令**，无需前置 `--version` / `setup --json` / `doctor` / `wait-ready` 仪式；仅报错时按本 skill 自检。
- PowerShell 下始终用 `--json-file <path>` / `--script-file <path>`，不要用 `--json @file.json` / `--script @script.js`（`@` 会触发 splatting 报错）。
- `actor-read`/`scene-read` 返回 `readRef`，后续写入直接 `--read-ref <ref>` 或省略；`--request-id` 自动生成；用户请求明确时直接带 `--yes` 端到端执行。
