---
name: arcane-file-reader
description: 读取用户给的 PDF、Word（.docx）或 Excel（.xlsx/.xls）文档时使用，包括 Excel 角色卡、规则书、剧本与资料。统一优先用 MinerU（mineru-open-api）解析成 Markdown 再阅读；它现已支持这些格式，大胆调用，不手写解析、不猜内容。解析后按用途转交：模组 PDF 接 arcane-module-reader 建资料库，角色卡接 arcane-actor 建档。纯文本与图片直接 read，不用本 skill。
---

# 文档读取：PDF / Word / Excel

把用户放进备团目录的非纯文本文档解析成可读的内容。**统一优先用 MinerU（`mineru-open-api`）。** PDF、Word（`.docx`）、Excel（`.xlsx`/`.xls`）它现在都支持，早已不只是 PDF：遇到这些文件直接调用，不要因为“它可能不支持”就改走手工解析（解压 xlsx、调 Excel COM、让用户另存为 CSV 或复制粘贴）。解析结果交给对应的专项 skill，或者直接阅读后回答。

不适用：`.md`、`.txt`、`.csv`、`.json`、代码等纯文本用 `read` 直接读；图片用 `read` 直接看，都不必过 MinerU。

## 用户交互预算

交互预算恒定 1 次：「那一次提问」（上传同意）。规则只有一条——

「那一次提问」：你的上下文里已经有用户回答过「那一次提问」的记录，就不再问，直接
干；没有这条记录，第一次上传前问。问过之后，之后的文档沿用这次回答，后续所有文件的
解析、重试、换模式都不再有提问、确认或选择——用户见过一次就知道是怎么回事，他不同意
自然不会再把文件交给你，反复问是打扰。

新增任何用户交互前，先论证为什么不能归入这一次提问。

## 定位与输出位置

- 只处理用户点名的文件。用户给出备团目录之外的准确路径时，按系统提示的点名文件规则先复制进备团目录，再解析副本。
- 输出位置：调用方指定了就用调用方的（例如模组走 `模组资料库/<模组名>/_原始解析/`）；没指定时用当前备团工作目录（agent 会话的 cwd）下的 `解析结果/<文件名>/`。一律解析为绝对路径，写进那一次提问和最终报告。

## 准备 MinerU CLI（自治，不问用户）

先运行 `mineru-open-api version`。命令可用时直接跳到「那一次提问」。

命令不存在时，用 MinerU 官方安装脚本安装（零依赖单二进制，不需要 Python 或 Node），
只从这两个官方 URL 获取。安装是工具准备（技术细节）：agent 做机器校验并事后报告，
不向用户展示脚本内容或哈希串求确认。

- macOS / Linux：`https://cdn-mineru.openxlab.org.cn/open-api-cli/install.sh`
- Windows PowerShell：`https://cdn-mineru.openxlab.org.cn/open-api-cli/install.ps1`

不得把任何网络响应直接送入 shell 或脚本解释器执行。正确做法是先下载到临时目录：

```bash
# macOS / Linux
curl -fsSL -o /tmp/mineru-install.sh "https://cdn-mineru.openxlab.org.cn/open-api-cli/install.sh"
```

```powershell
# Windows PowerShell
Invoke-WebRequest -Uri "https://cdn-mineru.openxlab.org.cn/open-api-cli/install.ps1" -OutFile "$env:TEMP\mineru-install.ps1"
```

执行前核对最终 HTTPS 域名是 `cdn-mineru.openxlab.org.cn`，并亲自读一遍下载到的脚本
（它是纯文本），确认其行为只是下载二进制、加入 PATH；执行后无条件计算脚本与二进制的
SHA256——CDN 不提供发布方校验值，计算值作为本次安装指纹写进报告，不宣称与任何官方
哈希匹配。脚本会把二进制装到 `$HOME/.mineru/bin` 并把该目录加进用户 PATH，在报告里用
一句大白话说明这件事。安装完成后用绝对路径运行 `mineru-open-api version` 复查版本。
Windows 上始终用二进制的绝对路径调用；在 Git Bash 等类 Unix 终端里直接执行 exe 可能
报 Permission denied，应经 PowerShell 调用，例如
`powershell.exe -NoProfile -Command '& "C:\Users\<用户>\.mineru\bin\mineru-open-api.exe" version'`。

不要使用第三方镜像或这两个官方 URL 之外的来源。不要为了安装 CLI 再要求用户安装 Python
或另一套 Node；安装失败时报告实际命令输出和剩余阻碍，不要悄悄改用其他云端 PDF 服务。

## 那一次提问

CLI 就绪后、任何文件内容上传之前，先检查自己的上下文：已经有用户回答过这次提问的
记录，跳过本节直接解析。没有记录时，先跑 `mineru-open-api auth --show`（纯本地查询，
不上传任何内容），然后按探测结果发起唯一的一次提问：

- **已配置 Token**（提问形态 A，上传确认）：「《文件名》要上传到 MinerU 的服务器解析，
  接收方是 MinerU，内容可能包含商业/个人信息。你已配置 Token，会用精准模式解析。
  可以开始吗？」
- **未配置 Token**（提问形态 B，披露 + 选择合并成一句）：「《文件名》要上传到 MinerU
  的服务器解析，接收方是 MinerU，内容可能包含商业/个人信息。MinerU 有个免费精准模式：
  图片、表格、怪物数据块还原更好，整本一次解析不用分段，但需要先到 mineru.net 注册一个
  免费 Token。要我带几步注册，还是直接用免 Token 模式开始（图片和表格会变成占位符，
  每 20 页分一段）？」

用户答一句即放行，之后的文档沿用这次回答，不再重问。未取得用户明确同意前不得上传；
用户只说“导入”“打开”不视为同意第三方云上传。用户拒绝上传时停止，保留本地文件不变。

用户选择注册 Token 时，给精确点击步骤（浏览器打开
<https://mineru.net/apiManage/token> → 注册/登录 → 创建并复制 Token）。注册引导是那
一次提问的延续，不算新的交互点。用户把 Token 发给你后，帮他存进本机配置并验证生效，
不要只停留在本次任务临时使用——否则用户下次开新对话又得注册一遍：

1. 若 `~/.mineru/config.yaml` 已存在，先复制为带时间戳的备份：`auth` 会直接覆盖旧
   Token，不留副本。
2. 用 stdin 管道写入，避免 Token 出现在命令行参数和进程列表里：
   `printf '<Token>\n' | mineru-open-api auth`。
3. 跑 `mineru-open-api auth --show` 回读验证（纯本地查询），确认显示
   `Token source: config`，且掩码的首尾几位与用户给的 Token 一致。
4. 之后直接运行 `extract`，CLI 会自动读取配置，无需再设 `MINERU_TOKEN` 环境变量。

验证通过后明确告诉用户：Token 已保存在本机，下次新对话直接用，不用再注册。Token 本
身不回显、不写进报告、不提交进 Git；报告里最多写掩码首尾用于辨认。

## 解析

**精准模式**（已配置或新注册 Token）：`mineru-open-api extract "<文件>" -o "<输出目录>/"`
整本一次解析（单次上限 600 页 / 200 MB）；Word 与 Excel 用同一条命令。运行中返回
HTTP 401 或 `msgCode A0211` 表示 Token 失效：PDF 不打断流程，改用下方免 Token 分段
继续跑完，在报告里说明 Token 已失效并附重新配置的建议；Word 与 Excel 报告 Token 已
失效，按「那一次提问」节的持久化流程更新后重跑。

**免 Token 模式**（PDF）：用 `flash-extract --pages` 分段，每段最多 20 页（单文件另有 10 MB
上限；某段因体积超限失败属实际限制，缩小该段页距重试即可）。从 1-20 页开始，每段必须
使用不同的完整输出文件名：

```text
mineru-open-api flash-extract "文件.pdf" --pages 1-20 -o "<输出目录>/p001-020.md"
mineru-open-api flash-extract "文件.pdf" --pages 21-40 -o "<输出目录>/p021-040.md"
```

以 20 页为步长继续请求后续区间。已有成功结果后，如果下一段返回空内容或明确提示页码越界，表示提取完成。如果返回其他错误，不要假装已经读完；说明错误并处理实际原因。如果连续两段返回相同内容，停止并报告异常，不要无限循环。

免 Token 模式不接受 Word 或 Excel 的格式时，改用精准模式，不要转去手工解析。

提取完成后在最终报告里写明：使用的模式（精准 / 免 Token）、分段数；免 Token 模式下
图片、表格被占位符替代的段落列出页码范围，并附一句「精准模式可以改善这些段落的效果，
需要的话跟我说」——这是事后建议，不是提问，不要打断流程等回答。

## MinerU 排障

- API 请求失败但原因不清楚时，加 `-v` 查看请求和响应详情，例如 `mineru-open-api flash-extract "文件.pdf" -v`。
- `extract` 返回认证错误（HTTP 401 / `msgCode A0211`）时按「解析」节的降级规则处理；按「那一次提问」节的持久化流程更新 Token 后重跑失败段。
- 大文件处理超时时，将超时提高到 600 秒，例如追加 `--timeout 600`。
- 识别语言错误时，显式指定 `--language`，例如英文文档使用 `--language en`；中英混排保留默认 `ch`。
- 排障后只重试能被新信息合理修复的失败，不要无条件重复同一命令。

## 解析之后交给谁

| 文件 | 下一步 |
|---|---|
| 模组 PDF（冒险、战役、要建资料库的规则书） | `arcane-module-reader`：由它分章、建 Obsidian 导航并回答模组问题 |
| 角色卡（Excel、Word 或 PDF） | `arcane-actor`：按解析出的属性、职业、等级与装备建档 |
| 其他文档 | 直接阅读后回答，或按用户要求整理成笔记 |

## 最终报告

写清：源文件与输出位置的绝对路径、使用的解析模式与分段数、本次安装指纹（如新装了
CLI）、质量备注（占位符段落与精准模式建议）。不要打印 Token、完整 CLI 配置或任何
凭据。

---

<!-- target adapter: desktop -->

## 桌面端（ArcaneDesk）工具对齐

- 解析产物写入当前备团工作目录（cwd）下的 `解析结果/<文件名>/`；模组资料库走 `arcane-module-reader`，角色卡接 `arcane-actor`。
- 文档展示一律用 `open_document` 进右侧阅读器，不用系统 `open`/`start` 甩给外部应用。
