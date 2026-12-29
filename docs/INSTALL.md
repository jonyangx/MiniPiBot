# MiniPiBot 安装与使用

## 选择部署方式

| 方式 | 适用场景 | 如何管理服务 |
| --- | --- | --- |
| 二进制和运维脚本 | macOS、Linux 或 Windows 用户目录，可脱离源码运行 | POSIX：`start.sh`、`stop.sh`、`restart.sh`；Windows：`start.bat`、`stop.bat`、`restart.bat` |
| 树莓派 systemd | 开机自启和退出后自动拉起 | `systemctl` |
| 源码运行 | 开发和调试 | `npm start` 或 `scripts/dev.sh`（worktree 开发）/ `node --experimental-strip-types src/cli/index.ts` |

运行机器需要 Node.js 22.19+ 和 npm，推荐 Node.js 24 LTS。构建机另外需要 Bun。MiniPiBot 将 Pi SDK 和扩展安装到自己的状态目录。

## 平台支持分级（BRD-013）

| 级别 | 平台 | 承诺 |
| --- | --- | --- |
| Tier 1 | Linux arm64（Raspberry Pi OS 64 位 / Debian 12+）、Linux x64（Debian/Ubuntu LTS），systemd | 全部功能；bwrap 沙箱可用时自动启用（Ubuntu 23.10+ 的 AppArmor userns 限制会在 doctor 中给出修复建议，降级 gate-only 并在 /status 明示原因） |
| Tier 2 | macOS 14+（Apple 芯片优先） | 全部功能；launchd 托管；无 bwrap——编码执行面为 gate-only，审批卡会标注「本机无沙箱兜底」 |
| Tier 3 | Windows 11 / Server 2022+ | 推荐 WSL2 内按 Tier 1 运行；原生形态：聊天、记忆、定时任务、白名单命令可用，**编码执行面默认关闭**（`MINIPIBOT_CODING_BACKEND=wsl` 或 `MINIPIBOT_CODING_NATIVE_CONFIRM=1` 显式开放） |

任一安全能力（沙箱、ACL、no-follow、进程树终止）缺失都会呈现在 doctor、`/status`（Platform 行）和相关审批卡中——降级可见，不静默放宽。

## macOS 部署（Tier 2：Mac mini 常驻）

```bash
bash scripts/install-macos.sh --ref main
```

脚本安装 Homebrew Node 24、源码部署到 `~/minipibot` 并执行 `minipibot service install`（launchd LaunchAgent：登录自启 + 崩溃自动拉起）。服务管理：

```bash
minipibot service status    # launchctl print gui/$UID/org.minipibot.bot
minipibot service stop      # SIGTERM 优雅关停（控制通道优先）
minipibot service restart
minipibot service uninstall # bootout + 删除 plist
```

日志：`~/.minipibot/logs/`（应用）与 `~/Library/Logs/` 旁的 launchd.out.log / launchd.err.log（launchd 重定向到状态目录）。凭据配置 `~/.minipibot/.env`。

## Windows 部署（Tier 3）

**推荐路线（UC-002）**：`wsl --install` 安装 Ubuntu 后，在 WSL 内执行 Tier 1 安装（`scripts/install-pi.sh` 的 x64 变体，启用 WSL systemd），功能与树莓派一致。

**原生轻量形态（UC-003）**：聊天 / 记忆 / 定时任务 / 白名单命令可用：

```powershell
powershell -ExecutionPolicy Bypass -File scripts\install-windows.ps1 -Ref main
```

脚本经 winget 安装 Node 24、部署到 `%USERPROFILE%\minipibot`、注册任务计划程序常驻项（登录/开机自启、失败重启 ×3）、用 icacls 收紧状态目录 ACL。服务管理：

```powershell
minipibot service status    # schtasks /Query /TN MiniPiBot
minipibot service stop      # 控制通道优雅关停优先（Windows 外部 SIGTERM 是强杀，不进 handler）
minipibot service restart
minipibot service uninstall
```

原生编码执行面默认关闭（无 bwrap、无文件系统围栏）：`minipibot doctor` 会给出 git-bash / WSL / 代码页 / 长路径检查结果；`/status` 的 Platform 行呈现实际能力。


## 安装到 `~/.minipibot/bin`

在构建机的仓库根目录执行。产物是带 node shebang 的 JS 文件（全平台单一产物，无交叉编译），由系统 Node（≥22.19，需在 PATH）运行。

```bash
npm ci
npm run build:bin
install -d -m 755 "$HOME/.minipibot/bin"
install -m 755 dist/minipibot scripts/start.sh scripts/stop.sh scripts/restart.sh "$HOME/.minipibot/bin/"
```

跨机器部署时，复制 `dist/minipibot` 和三个脚本到目标用户的 `~/.minipibot/bin/`——产物与平台无关，任何机器构建一份即可。

Windows 构建机执行 `npm run build:bin` 生成 `dist/minipibot.mjs`，用 PowerShell 复制：

```powershell
New-Item -ItemType Directory -Force "$env:USERPROFILE\.minipibot\bin" | Out-Null
Copy-Item dist\minipibot.mjs scripts\start.bat scripts\stop.bat scripts\restart.bat scripts\start.ps1 "$env:USERPROFILE\.minipibot\bin\"
```

`.bat` 是操作入口（双击或命令行均可，自带 `-ExecutionPolicy Bypass`）；进程 PID 捕获与身份校验的引擎逻辑在同目录 `start.ps1`——纯 batch 无法获取分离进程的 PID，`wmic` 在 Windows 11 24H2+ 已移除。

以下命令可从任意工作目录执行。`pi install` 安装当前应用版本兼容的 Pi SDK 和 `pi-memory`，并初始化状态目录与 `.env` 模板。

```bash
"$HOME/.minipibot/bin/minipibot" pi install
"$HOME/.minipibot/bin/minipibot" pi list
```

## 配置模型和企业微信

MiniPiBot 默认读取 `~/.minipibot/.env`。根据所用模型填写密钥。使用企业微信时，在管理台开通智能机器人并填写 Bot ID 和 Secret。定时任务需要主动推送时，再填写 `WECOM_NOTIFY_CHATID`。

```dotenv
ANTHROPIC_API_KEY=你的模型密钥
WECOM_BOT_ID=你的BotID
WECOM_BOT_SECRET=你的BotSecret
WECOM_NOTIFY_CHATID=接收定时报告的userid或chatid
MINIPIBOT_ADMIN_USERIDS=你的企微userid
```

使用 Ollama、vLLM 或 OpenAI 兼容端点时，可从仓库的 `deploy/models.example.json` 创建 `~/.minipibot/models.json`，也可导入已有的模型文件。`--set` 选择启动默认模型，`--add-model` 将模型加入会话内 `/models` 的生效列表。

```bash
"$HOME/.minipibot/bin/minipibot" setup --import-models ./models.json
"$HOME/.minipibot/bin/minipibot" setup --set '<provider>' '<model-id>'
"$HOME/.minipibot/bin/minipibot" doctor
```

在命令中将 `<provider>` 和 `<model-id>` 换为实际值。凭据文件权限保持 `600`。修改 `.env`、模型目录、通道配置或定时任务后重启服务。

## 后台启动、停止和重启

第一次可以先用离线模式启动，确认应用和定时任务调度器能运行。离线模式跳过企业微信连接，定时任务仍需要可用的模型。

```bash
MINIPIBOT_WECOM_ENABLED=0 "$HOME/.minipibot/bin/start.sh"
tail -f "$HOME/.minipibot/logs/launcher.log"
```

按 `Ctrl+C` 退出日志查看，后台服务继续运行。填好企微凭据后，运行 `restart.sh` 启用正式配置。上述命令中的离线环境变量仅作用于那次启动。

Windows 用 `.bat` 入口（在 PowerShell 或 cmd 中执行；也可设 `MINIPIBOT_WECOM_ENABLED=0` 离线首启）：

```powershell
& "$env:USERPROFILE\.minipibot\bin\start.bat"
Get-Content "$env:USERPROFILE\.minipibot\logs\minipibot.log" -Tail 20 -Wait
```

| 命令 | 行为 |
| --- | --- |
| `~/.minipibot/bin/start.sh` | 用 `nohup` 在后台运行，打印 PID 和日志路径。重复执行会报告已有进程 |
| `~/.minipibot/bin/stop.sh` | 发出 `SIGTERM` 并等待优雅退出。若超时会保留 PID 以便再次检查 |
| `~/.minipibot/bin/restart.sh` | 等旧进程停止后启动新进程 |
| `~\.minipibot\bin\start.bat`（Windows） | `Start-Process` 分离启动（隐藏窗口），记录 PID 与进程起始时间（PID 复用防护）。重复执行会报告已有进程 |
| `~\.minipibot\bin\stop.bat`（Windows） | `taskkill /F /T` 终止整棵进程树（启动器及其 node 子进程）。Windows 无跨进程信号，无法优雅退出；应用按崩溃容忍设计（会话可从 JSONL 恢复），等价于一次崩溃退出 |
| `~\.minipibot\bin\restart.bat`（Windows） | 等旧进程停止后启动新进程 |
| `~/.minipibot/bin/minipibot run` | 前台运行，按 `Ctrl+C` 退出 |
| `~/.minipibot/bin/minipibot chat` | 仅在终端对话，输入 `/exit` 退出，需要模型凭据 |

在企微单聊或终端对话发送 `/new` 可开始新会话。MiniPiBot 会回复「新会话已开始。」，长期记忆仍可在新会话中使用。群聊的会话由成员共享，`/new` 仅在单聊和终端可用。

脚本把启动器进程记录在 `<stateDir>/launcher.pid`，将输出追加到 `<stateDir>/logs/launcher.log`（Windows 为 `launcher.out.log` / `launcher.err.log`，启动前轮换保留一代 `.old`）。程序自己的 `minipibot.log` 会自动轮转。查看进程是否启动可重复运行 `start.sh` / `start.bat`，检查企业微信是否连通请查看日志中的连接和认证记录。

脚本和内置守护进程各自管理 PID。从脚本启动的实例统一用这三个脚本管理。如果通过 `MINIPIBOT_STATE_DIR` 指定了自定义状态目录，启动、停止和重启都应传入相同的目录。脚本依赖 `nohup` 让进程在退出终端后继续运行。需要开机自启或异常退出后自动拉起时，使用系统服务管理器。

## 读取公开网页

管理员在企业微信单聊和本机终端可以使用以下命令。先用新版 `minipibot pi install` 将仓库的 `skills/fetch-url/SKILL.md` 安装到 `<stateDir>/skills/fetch-url/`。已有的本地 `SKILL.md` 会保留。

```text
/fetch https://example.com/article
/skill:fetch-url https://example.com/article
/fetch --summary https://example.com/article
```

前两条直接返回提取的正文，不调用模型。第三条先获取正文，成功后才开一个不带工具和长期记忆的模型轮生成摘要。也可发送「访问 https://example.com/article，阅读文字，总结」。取网页不需要浏览器或搜索 API。该工具读取公开 HTML、文本和 JSON，页面依赖登录或 JavaScript 时可能无法提取正文。

若本机代理启用了 Fake-IP，网页工具可能收到 `198.18.0.0/15` 内的保留地址。可在 `<stateDir>/.env` 设置 `MINIPIBOT_FETCH_DNS_SERVERS`，填可达且信任的 DNS 地址（逗号分隔），再重启。只有系统 DNS 返回的地址全部属于该代理网段时，网页工具才使用备用 DNS，随后仍校验解析结果和每次重定向。

## 命令审批与停止

管理员单聊开启命令审批（默认开启，`MINIPIBOT_APPROVAL_MODE=admin`）：模型请求的白名单外命令不会执行，而是回复审批卡。只读诊断命令（ls/cat/grep/git status 等，聊天与编码两侧同一份清单）直接执行不打扰；自动审查（reviewer）判「放行」的命令若含写文件/装包/提交/网络外发等副作用，仍会升级为审批卡（不信任模型裁决）——回复 `/approve` 仅本次执行、`/approve session` 本会话内同命令免批、`/approve always` 永久放行（写入 `<stateDir>/approvals.json`）、`/deny` 取消；60 秒未回复自动取消。`/approvals list` 与 `/approvals clear` 管理永久放行列表。敏感目标与硬拒清单命令先于审批直接拒绝，不可经审批放行；shell 元字符命令（管线/重定向）维持拒绝。

处理过程中发送 `/stop` 可中止当前任务：在途轮以「已停止本轮处理」结束，排队消息回执未处理；若该会话有正在编排的任务工作单（见下），当前阶段一并中止。编码任务（编码工作区与外部 CLI）的超时预算独立为 `MINIPIBOT_CODING_TIMEOUT_MS`（默认 600 秒）。

## 外部编码引擎（claude / agy）

管理员单聊与终端可用 `/code <任务>`（默认引擎）或 `/code --engine claude <任务>` 把编码任务委派给外部 AI CLI。首次使用前需配置 CLI 绝对路径（写入 `<stateDir>/.env` 后重启）：

```bash
echo 'MINIPIBOT_CODING_CLAUDE_BIN=/Users/jon/.local/bin/claude' >> ~/.minipibot/.env
```

引擎在独立 HOME（`<stateDir>/coding-homes/<engine>`）中运行，工作目录为当前编码工作区；claude 的凭据会自动从 `~/.claude/settings.json` 种子（代理网关与令牌随之生效）。任务超时预算为 `MINIPIBOT_CODING_TIMEOUT_MS`（默认 600 秒）。运行中可用 `/stop` 中止。引擎直接运行于宿主（进程组超时 SIGKILL、输出截断；2026-12 起编码执行不再使用 bubblewrap 沙箱——pi 编码 Bash 走「敏感/硬拒扫描 → 自动审查 → 审批卡」门禁链，外部引擎内部 Bash 与 claude_code 一致按 workdir 约束为已知边界）。

## 任务工作单（长任务编排，BRD-005）

管理员单聊可把多阶段 skill 任务交给宿主编排器自主完成（审批一次、阶段汇报、无需反复催「继续」）：

```
/task run --skill ease-code-review --target ~/opensource/myproj
```

宿主从 skill 的 `SKILL.md` 解析阶段清单（skill 作者用 `## Steps` 节 + `- [ ]` 复选框声明步骤，每行一个阶段；无该节则整份正文作为单阶段），回复一张工作单卡（阶段清单 + 目标目录读写挂载 + 预算）。回复 `/approve` 批准整单后，bot 逐阶段自主执行并在每阶段完成时推送汇报；期间可发 `/stop` 中止。

- `--target <目录>`：产物目标目录（评审报告等按 skill 要求写入其 `docs/`）——批准即授权沙箱内读写挂载（`/ext/<别名>`，目录内敏感文件始终遮蔽）；沙箱未激活时阶段内 bash 直接使用宿主路径。
- `--workspace <别名>`：阶段委派使用的工作区（`/work` 的别名，默认 scratch）。
- `/task status` 查看进度、`/task list` 列历史、`/task resume [序号]` 断点续跑（服务重启后已完成阶段不重跑）、`/task cancel [序号]` 取消。
- 单会话同时只有一个进行中工作单；工作单批准不豁免阶段内命令审批（门禁链照常）。
- 工作单记录持久化在 `<stateDir>/tasks/`（每会话保留最近 10 份）；`/status` 的 Tasks 行显示进行中数量。

## 接收文档附件（企业微信）

管理员在企业微信单聊直接发送文件，或发送 `/attachment <HTTPS 下载链接>`。Bot 先回复任务编号，再流式下载、解密并校验文件大小，完成后向当前单聊发送处理选项。MiniPiBot 单文件默认上限为 **100 MiB**，可用 `MINIPIBOT_ATTACHMENT_MAX_MIB` 调低。企微客户端和 Bot 通道的发送上限由平台决定。链接须能通过 HTTPS 直接下载，Bot 会检查 DNS 和每次重定向，拒绝访问本机和内网地址。签名下载链接只在下载期间使用。

- **Markdown、TXT 和有文本层的 PDF** 支持按章、行或页分块提问，回复可标注出处。企微的 PDF 分块阅读使用 Poppler 的 `pdftotext`，树莓派可通过系统的 `poppler-utils` 软件包安装。扫描版 PDF 需要先做 OCR。重复提问时，模型可以复用相同的证据前缀，缓存是否命中由模型服务决定。
- **总结全文**时回复 `2` 或「总结全文」。Bot 后台逐块处理，完成后推送总结和覆盖范围。中断后可在 24 小时内再次发送 `2`，复用已完成的块。文档越长，需要的模型调用越多。当前仅处理一份后台全文总结。
- **Markdown 附件**直接提供总结、提问、保存和取消选项。其他格式仍可预览转换结果。DOCX、XLSX、PPTX 和压缩包沿用现有解析方法，解析量受 `MINIPIBOT_ATTACHMENT_MAX_CHARS` 和格式专用限制约束。
- 发送 `/attachment` 查看当前附件状态，回复「取消」可中止并清理临时文件。普通附件最后一次处理后保留 15 分钟。每个单聊保留一份附件，新文件替换旧文件。原文件和检查点位于 `<stateDir>/tmp/wecom-attachments/` 下的私有目录。

### 树莓派验收

在 Pi 4 源码目录运行 `node --experimental-strip-types scripts/bench-attachments.mjs`。脚本分别在独立进程中生成 20 MiB 和 100 MiB 的模拟企微加密响应，校验落盘大小和 SHA-256，检查最后一行能被索引和检索，并输出下载与全程峰值 RSS。每个样本使用系统临时目录，运行前确认有约 250 MiB 可用磁盘空间。

用测试 Bot 在实际企微管理员单聊分别发送 20 MiB、100 MiB 样本，记录可直发的最大大小，以及任务回执和完成通知。若其中一份被企微拒收，用同样的文件和短期 HTTPS 下载链接验证替代入口。回复 `2` 验证覆盖范围，发送「取消」验证临时文件清理。对同一证据连续提问时，可在 debug 日志比较 `cacheRead`、首 token 延迟和调用成本。

## 更新和卸载

### 更新私有 Pi 和扩展

```bash
"$HOME/.minipibot/bin/minipibot" pi update --extensions
"$HOME/.minipibot/bin/restart.sh"
"$HOME/.minipibot/bin/minipibot" pi list
```

SDK 和 `pi-memory` 的目标版本由当前应用的兼容清单指定（仓库中的 `deploy/pi-runtime.json`）。如需安装其他扩展，可以运行 `minipibot pi install 'npm:包名@版本'`，也支持本地来源：`minipibot pi install /path/to/扩展目录`（含 package.json 的目录）或 `minipibot pi install /path/to/扩展.tgz`（npm tarball），本地依赖以副本装进运行时并按 `file:` 规格登记，`/update` 合并保留且不重新解析版本（源路径需持续存在）；同名覆盖已装 registry 包会被拒绝，先 `minipibot pi remove 包名` 再装。`pi remove <包名>...` 可单个移除扩展。固定版本会按原版本安装，标签或范围会在更新时重新解析。运营者也可把本地扩展放在 `<stateDir>/extensions/`。这些附加扩展用于管理员单聊和终端对话。

服务成功启动后会清理闲置的旧运行时。仍被其他进程占用的版本会保留，进程退出后可在下次启动清理。

### 编码沙箱（可选，推荐 Pi 部署安装）

编码 bash 与外部引擎可收进 bubblewrap 挂载沙箱：默认只见基础只读系统层 + 工作区 + 显式授权的外部目录（`<stateDir>/sandbox.json` 静态声明 / 聊天内授权卡动态授予），目录内敏感文件始终遮蔽。部署前置：

```bash
sudo apt install bubblewrap   # Pi OS Bookworm 非特权 userns 默认可用；老系统需 sysctl kernel.unprivileged_userns_clone=1
minipibot doctor              # 「编码沙箱」项报告 bwrap 可用性
```

未安装 bwrap 时自动降级为门禁直跑（`/status` Sandbox 行显示 `gate-only（degraded:…）`，不静默）。`MINIPIBOT_SANDBOX=off` 可显式关闭。

### 更新应用

**脱离源码部署**时，先用 `stop.sh` 停止服务，复制新编译的 `minipibot` 和脚本到安装目录，执行新二进制的 `pi update --extensions`，再用 `start.sh` 启动。

**保留 Git 工作树**时，企微单聊管理员和本机终端操作员可发送 `/update`。更新会检查工作树、拉取 `origin/<MINIPIBOT_UPDATE_REF>`、按需安装应用依赖、构建并更新已部署的二进制和运维脚本，再按 `deploy/pi-runtime.json` 刷新私有运行时。启用源码自修时保留开发依赖。工作树需对更新进程可写，仓库位置由 `MINIPIBOT_REPO_DIR` 指定，编译部署使用 `/update` 还需要 Bun（仅作构建期打包器）与可写的产物路径。

企微会先发送安装结果，再按当前服务的托管方式重启。脚本托管执行 `restart.sh`，systemd 和 launchd 由各自的服务管理器继续托管，其他部署由 Node 重启器停止旧实例并启动新实例。更新备份保留到新服务通过启动验证，启用企微时还须完成认证。更新失败时恢复先前的应用和运行时。`minipibot update --no-restart` 可以仅安装，供运营者稍后重启。

### 卸载私有 Pi

```bash
"$HOME/.minipibot/bin/stop.sh"
"$HOME/.minipibot/bin/minipibot" pi uninstall
```

先关闭所有终端对话和服务进程。卸载会移除私有运行时及其托管扩展，保留 `<stateDir>/extensions/` 手工扩展、应用二进制、运维脚本、会话、记忆、凭据和配置。

## 树莓派 systemd 部署

在 64 位树莓派上推荐使用 Node.js 24 LTS。仓库内的一键脚本用源码部署到 `/opt/minipibot` 并创建专用服务用户。

```bash
bash scripts/install-pi.sh --ref main
```

安装后编辑 `/home/minipibot/.minipibot/.env`，配置模型和企微凭据。该脚本会启用并尝试启动服务，完成配置后执行 `sudo systemctl restart minipibot`。

如果已有 `/opt/minipibot` 部署目录并希望使用编译产物，把 `dist/minipibot` 放在 `/opt/minipibot/dist/minipibot`（产物与构建机平台无关），以服务用户运行其 `pi install`。再按 `deploy/minipibot.service` 注释把 `ExecStart` 切换为 `/opt/minipibot/dist/minipibot run`，执行 `sudo systemctl daemon-reload` 后重启。源码部署也可按单元中已有的 `ExecStart` 继续运行。

```bash
sudo systemctl start minipibot
sudo systemctl stop minipibot
sudo systemctl restart minipibot
systemctl status minipibot
sudo journalctl -u minipibot -f
```

服务默认在退出后自动拉起，`systemctl stop` 会停止托管的实例。状态目录属于 `minipibot` 用户，安装私有依赖与修改配置时使用同一服务账号。

## 状态目录速查

| 位置 | 内容 |
| --- | --- |
| `bin/` | 编译后的 MiniPiBot 和运维脚本 |
| `runtime/current` | 当前私有 Pi SDK 与扩展版本的指针 |
| `.env`、`.pi/auth.json` | 服务环境变量和模型认证 |
| `models.json` | 模型目录（pi 原生格式，`setup --set` 等管理） |
| `config.json` | 单一配置载体（BRD-006）：运营参数 + 审批放行/挂载授权/配对/生效模型/技能采纳/运行状态六段；`setup config` 管理 |
| `channels.json` | 企微通道配置，可用 `setup channel wecom` 管理 |
| `jobs.json`、`hooks.json` | 定时任务和事件钩子（BRD-007 存档：暂未并入 config.json） |
| `tasks/` | 任务工作单记录（每会话最近 10 份，`/task` 命令管理） |
| `tmp/spillover/` | 超过 10 万字符的工具输出全文（`read` 可分页读取，3 天过期清理） |
| `sessions/`、`memories/` | 持久会话和按会话隔离的记忆 |
| `skills/`、`extensions/` | 运营者安装的本地技能和扩展 |
| `launcher.pid`、`logs/` | 后台脚本的进程记录和日志 |

`MINIPIBOT_STATE_DIR` 默认是 `~/.minipibot`。详细环境变量、装配和权限说明见 [AGENTS.md](../AGENTS.md)。

## 从源码开发

```bash
npm ci
npm run build
npm test
node --experimental-strip-types src/cli/index.ts pi install
MINIPIBOT_WECOM_ENABLED=0 npm start
```

源码形态直接跑 `src/`（`npm start` / `scripts/dev.sh` / `node --experimental-strip-types src/cli/index.ts`）。要单独分发或部署，使用 `npm run build:bin` 生成的 `dist/minipibot`（node shebang JS，由系统 Node 解释运行；npm bin 与服务部署统一指向它——历史 `bin/minipibot.js` shim 已移除）。

### 在 git worktree 中开发

主 checkout 是唯一的 deps checkout（唯一真正 `npm install` 的地方）；其余 worktree 经 `scripts/dev.sh` 借用它的 `node_modules`。每次启动比对 `package-lock.json`：逐字节一致即借用（符号链接）；不一致（分支改了依赖）自动降级为本地一次性 `npm ci`——绝不静默跑在过期包上，也绝不穿透符号链接写进主 checkout。已有真实 `node_modules` 的 worktree 一律不动。

```bash
# 任意 worktree 内：
scripts/dev.sh chat              # 引导 deps → 启动终端对话（无参数等价 chat）
npm run dev -- chat              # 同上（package.json 别名）
scripts/dev-deps.sh && npm test  # 跑测试只需 deps：test 自带 MINIPIBOT_TEST_SDK=1，
                                 # SDK 走 repo node_modules 回退，无需 pi install
```

注意：

- **Pi 运行时按状态目录安装**：dev chat 的 SDK 从 `<stateDir>/runtime/current` 加载（repo node_modules 只供 pi-memory/MCP 等依赖与测试回退）。缺失时 `scripts/dev.sh` 自动执行一次 `pi install`（源码入口）——仅 `chat`（缺省）/`ask`/`run`/`start`/`job run` 这些加载 SDK 的命令触发；`--help`/`doctor`/`status` 等轻命令永不触发网络安装。
- **并行实例默认共享 `~/.minipibot`**：两个 chat 的 chatKey 同为 `local:u:<用户名>`，会互相串会话与记忆。并行请用槽位隔离或 `--fresh`：
  ```bash
  MINIPIBOT_CHAT_SLOT=1 scripts/dev.sh chat   # 状态目录切到 ~/.minipibot-slot-1（会话/记忆/
                                              # 配置独立），.env 首次自动从 ~/.minipibot/.env
                                              # 播种（600）；每槽各自付一次 pi install 与磁盘
                                              # runtime 副本
  ```
  显式 `MINIPIBOT_STATE_DIR` 或 `--state-dir`（两种形态均可）时槽位不接管；槽位值必须为纯数字。
- **worktree 会话里勿用 `/update`**：`/update` 作用于所在 worktree，会 `reset --hard origin/<MINIPIBOT_UPDATE_REF，默认 main>`，把功能分支硬切到远端主线（仅 reflog 可救）。worktree 请用 git 手动同步。
- 主 checkout `npm ci` 进行中时，借用方可能短暂看到半安装的共享 `node_modules`，下次启动自愈。
- 空间回收：旧 worktree 改用借用模式，`rm -rf node_modules && scripts/dev-deps.sh`（锁一致时重链；锁漂移后会本地重装）。
- deps checkout 定位：`git worktree list` 主 checkout 自动发现；`MINIPIBOT_DEPS_CHECKOUT` 可覆盖。
- 本 helper 仅 POSIX shell（macOS/Linux）；Windows 开发机直接 `npm ci` + `npm run dev`（或 WSL）。
