# 2026-09-08 交互验收证据

activity-* 和 error-collapsed 图片来自隔离 Electron renderer。foundry-failure.json 在复跑 `test/fixtures/panel-ui.cjs` 时生成，来自生产 main 的真实 WebContentsView，记录两次失败后右侧错误页的内容；它不是截图或人工验收。该文件只记页面相对地址，不入库。navigation-evidence 内的图片已由本轮生产侧栏回归更新。

完整范围与结果见 ../interaction-priority-review.md。
