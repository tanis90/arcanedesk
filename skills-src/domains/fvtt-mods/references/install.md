# 单个 mod 安装或升级

## 1. 只读检查

确认真实 Foundry Data 目录后运行：

```text
mod-manager inspect --manifest-url <HTTPS module.json URL> --data-dir <数据目录>
```

解析 JSON 结果，向用户展示：id、title、目标版本、download URL、已知体积、SHA256 来源、现有
版本与目录、Foundry compatibility，以及 `requiredModules` 中缺失或版本不足的依赖。若
`kind` 不是 `module`、URL 非 HTTPS、manifest 字段不合法或本地有重复 id，停止。

若 dependency 也在 arcane mirror 索引中，可分别 `inspect` 后把它加入同一安装计划；未收录的
依赖与主包一起走第 2 节的一次风险提示。不要自动安装推荐项或可选项。

## 2. 计划确认门与一次风险提示

下载或提交前向用户说明：

- manifest 与 ZIP 的域名；
- module id、当前版本 → 目标版本；
- 目标 `<数据目录>/Data/modules/<id>` 或已有同 id 目录；
- 索引给出的体积与 SHA256（没有则明确说“发布方哈希不可用”）；
- 已有目录将先备份；
- 正在运行的 Foundry 将在 staging 成功后停服，提交后恢复原世界；
- 新安装在重启后的 ready GM 世界里默认自动启用（含已解析的 required dependencies），
  见第 5 节。

计划是确认门：上面各项摆出来后，等用户一句“可以/继续”再进第 3 节；用户之前说“帮我装 XX”
表达的是意图，不代替对这份具体计划的确认。主包或任一依赖不在 arcane mirror 索引中时，把
下面这次大白话风险提示并进同一次确认：“这个 mod 不在 Arcane 镜像的收录范围，要从公开网络的
原地址直接下载。镜像里的包我们都核对过来源和哈希，公开网络上的没人替你挡这一道——确认你
信任它的作者和发布页，要继续吗？用着好的话也欢迎到官网
https://arcanedesk.bitterbebop.cn/ 反馈，我们评估后把它收进镜像。”用户确认后继续，后续环节
不再二次确认。

## 3. 下载并验证到 staging

把 `inspect` 返回的稳定字段原样传回，防止远端内容变化：

```text
mod-manager stage --manifest-url <URL> --expected-id <id> --expected-version <version> --expected-download-url <URL>
```

`stage` 只写 OS 临时目录。它会重新读取外部 manifest、下载 ZIP、计算 SHA256、安全解压，并核对
archive 根 `module.json` 的 id/version。归档内的上游 manifest/download URL 只是构建来源元数据，
可以与镜像不同；ZIP 与身份通过后，helper 用已验证外部 manifest 的原始字节替换 staging 中的
`module.json`。检查返回的 `id`、`version`、`manifestSha256`、`archiveSha256`、`archiveBytes`、
`trustedByMirrorIndex`、`stageDir` 和 `requiresSecondConfirmation`。

- 镜像索引包：bytes 与 SHA256 必须匹配；匹配后按已确认的计划继续。
- 非索引包：第 2 节的一次风险提示已覆盖本次安装，`requiresSecondConfirmation` 不再触发新的
  用户确认；把计算出的 SHA256 和实际体积写进最终报告，明确它只是本次下载指纹。
- 网络层失败重试：若失败原因是连不上 GitHub（连接超时、reset、TLS 中断）且目标 host 是
  github.com 或 *.githubusercontent.com，按 SKILL.md「共同边界」的 GitHub 加速条目搜一个当前
  可用的加速前缀，给 `inspect` 和 `stage` 加同一个 `--github-mirror-prefix <前缀>` 重跑；
  expected-* 字段仍按原始 URL 取值，不要换成加速后的地址。

## 4. 停服并提交

若 Foundry 正在运行，先记录当前 world id 与目标 mod 的 active 状态，再按 `arcane-fvtt-ops`
精确停服。调用：

```text
mod-manager commit --stage-dir <stageDir> --data-dir <数据目录> --expected-current-version <version-or-none>
```

非索引包还必须追加：

```text
--accept-sha256 <stage 返回的完整 SHA256>
```

`expected-current-version` 必须来自 `inspect`；未安装时传字面量 `none`。若提交前本地版本已经
变化，helper 会拒绝，重新 inspect 而不是强行覆盖。

提交成功后保存 JSON 返回值，尤其是 `target` 与 `backup`。失败时不要手动删除 incoming、
staging 或 backup；先报告 helper 的准确错误。

## 5. 重启与验收

原先运行着 Foundry 时，用同一 Core、Data 与 world id 启动。升级已启用的 mod 时，在 ready GM
世界用只读 `browser_evaluate` 回读：

```js
(() => {
  const mod = game.modules.get("<id>");
  return mod ? { id: mod.id, version: mod.version, active: mod.active } : null;
})()
```

新安装的 mod 重启后已被 Foundry 发现但尚未启用。在 ready GM 世界用 `browser_evaluate`
合并写入启用配置——先读出现有 `moduleConfiguration`，并入目标 mod 与缺失的 required
dependencies，不动已有条目：

```js
(async () => {
  const current = game.settings.get("core", "moduleConfiguration");
  await game.settings.set("core", "moduleConfiguration", {
    ...current,
    "<id>": true, // 及每个缺失的 required dependency
  });
  game.reload();
})()
```

reload 后等世界重新 ready，再回读每个新启用 mod 的 `version` 与 `active`，全部
`active === true` 才算完成。够不到 ready GM 会话（世界未运行、无 GM 权限、目标世界不明确）
时不直写 world 数据库或 settings 文件；回退为提醒用户打开世界的“管理模块 /
Manage Modules”，启用目标与 required dependencies，然后刷新/重启世界。若用户完成后要求
核对，再回读 `version` 与 `active`。
