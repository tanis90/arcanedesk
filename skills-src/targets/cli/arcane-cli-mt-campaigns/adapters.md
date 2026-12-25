## 领域速查（v0.3.1 / revision 4）

- 仅 `mtcompat` 大厅 `lobby.html`：`lobby-rulesets`、`lobby-campaigns`、`api-call`（`lobbyCampaignCreate`）、`lobby-import-start`（`--dry-run` → `--expected-plan-sha256` + `--yes`）、`lobby-import-job`、`lobby-return`、`navigate`。
- `lobbyRulesetsList` 返回真实 `{id,label,system}`；用户已写明规则时直接匹配 `id` 继续，不重复追问。
- `lobby-return --yes` 保留 `returnPlayUrl`，回程用同一 tab id `navigate --url <returnPlayUrl> --target-id <id> --yes`。
- 内容包/选包/删除见 `arcane-cli-mt-packs`。
