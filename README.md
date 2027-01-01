# MiniPiBot

MiniPiBot 是面向树莓派和家用服务器的企业微信 Bot。它用 Pi SDK 提供多轮对话、按会话隔离的记忆、定时报告和管理员运维。企业微信通道使用出站 WebSocket 连接，在 NAT 内网也能运行。

## 快速安装

构建机需要 Bun 和 Node.js 22.19+。运行机器需要 Node.js 22.19+ 和 npm，推荐 Node.js 24 LTS。在仓库根目录执行：

```bash
npm ci
npm run build:bin
install -d -m 755 "$HOME/.minipibot/bin"
install -m 755 dist/minipibot scripts/start.sh scripts/stop.sh scripts/restart.sh "$HOME/.minipibot/bin/"
"$HOME/.minipibot/bin/minipibot" pi install
```

安装后可以离开源码目录。`~/.minipibot/bin/minipibot` 内嵌应用代码，Pi SDK、`pi-memory` 和 npm 扩展由 `minipibot pi` 管理，位于 `~/.minipibot/runtime/`。

编辑 `~/.minipibot/.env`，填入模型凭据和企业微信智能机器人的 `WECOM_BOT_ID`、`WECOM_BOT_SECRET`。仅想在本机试运行时，用离线模式跳过企业微信连接。配置示例和树莓派部署步骤见 [安装与使用指南](docs/INSTALL.md)。

## 日常使用

```bash
# 后台启动。首次离线验证可在命令前加 MINIPIBOT_WECOM_ENABLED=0
"$HOME/.minipibot/bin/start.sh"

# 看日志、重启、停止
tail -f "$HOME/.minipibot/logs/launcher.log"  # Ctrl+C 退出日志查看
"$HOME/.minipibot/bin/restart.sh"
"$HOME/.minipibot/bin/stop.sh"
```

脚本用 `nohup` 托管进程，把 PID 记录在 `~/.minipibot/launcher.pid`。从脚本启动的服务由同一组脚本管理。树莓派采用 systemd 部署时，用 `systemctl` 管理服务和开机自启。

```bash
"$HOME/.minipibot/bin/minipibot" chat       # 只在终端对话
"$HOME/.minipibot/bin/minipibot" doctor     # 检查配置和运行环境
"$HOME/.minipibot/bin/minipibot" pi list    # 查看私有 SDK 和扩展版本
```

## 重复任务与脚本执行

Bot 默认每 10 轮单聊检查近期请求和记忆。发现有复用价值的重复任务时，会发送依据和 Skill 草稿。回复 `/skill adopt` 后，Bot 在后台构建并通知结果。构建成功后，新会话会加载这个 Skill，发送 `/new` 可以立即开启新会话。用 `/skill` 查看提案或构建进度。

管理员单聊中，通过 `/approve` 执行的 Bash 脚本出错时，Bot 会结合预期结果、退出状态和输出诊断。如果能安全重跑，Bot 会提交含验证步骤的修订稿，等待再次批准后执行。

## 长期记忆与历史检索

单聊用户可以让 Bot 记住跨会话生效的偏好和事实：直接说「记住 回答先给结论」「更正 先给结论 为 先列步骤」「忘掉 先列步骤」（内容前可加「画像：」或「记忆：」指定目标）。写入由宿主直接执行并回显结果；Bot 无法被网页或工具输出诱导写入长期记忆。

```bash
/memory status                     # 条目数量与容量
/memory list                       # 全部条目
/memory search 发布窗口 after:2026-06-01   # 查找历史对话（需 MINIPIBOT_MEMORY_HISTORY=1，默认关）
/memory candidates                 # 审阅记忆候选（需 MINIPIBOT_MEMORY_CANDIDATES=1，默认关）
/memory accept 1 · reject 1        # 确认或拒绝候选
/memory clear entries|history|all  # 三档清除（带确认码）
```

长期记忆跨 `/new` 与重启生效；`/memory clear history` 只清除本单聊历史与索引，长期记忆保留；`/clear` 是管理员全局清空，两者不同。

设置 `MINIPIBOT_MEMORY_ROUTER=1` 后重启，即可在单聊按当前问题召回最多五条私有记忆。`/memory status` 显示最近一次召回是命中、未命中、空库或失败等状态。召回会把问题和候选的短描述送给选择模型，并计入本轮用量。可用 `MINIPIBOT_MEMORY_ROUTER_MODEL=provider/id` 指定轻量文本模型。也可在 `config.json` 中配置 `memory.router` 和 `memory.routerModel`。

## 企微图片处理

管理员可在单聊中直接发送 JPEG、PNG、WebP 或 GIF，每张最多 5 MiB。收到操作菜单后，回复 `1` 提取文字、`2` 总结图片，或直接输入问题。回复「保存」可把识别结果整理成知识库笔记。一条消息同时带一张图和问题时，Bot 下载后会回答并把结果推回原单聊。

图片分析使用该单聊选用的视觉模型。可发 `/attachment` 查看当前图片和操作选项，发「取消」删除图片。待处理图片默认保留 15 分钟。

## 企微定时任务

在管理员单聊中直接描述频率、时间和任务，例如：

- `定时每天7点，查询深圳天气情况`
- `定时每天6点，查询BBC新闻，整理3段学习资料，有中英对照，精读学习，包括词汇和短语，句子联想。`
- `每周一上午七点半查询深圳天气` 或 `每隔30分钟检查 https://example.com`。

Bot 会回显草稿。发送 `/schedule test` 后，Bot 在后台试跑并推送结果。确认结果后发送 `/schedule enable`，任务立即生效。后续由 MiniPiBot 进程内调度，结果回到创建任务的单聊，无需逐次审批。发送 `/schedule list` 查看任务编号、`/schedule remove <编号>` 移除任务，或 `/schedule cancel` 放弃草稿。重新描述任务可替换待试跑的草稿。

每天或每周的任务默认使用 `Asia/Shanghai`。可用 `MINIPIBOT_WORKFLOW_TIMEZONE` 指定新任务的 IANA 时区。Bot 每分钟检查一次，到期任务串行执行。重启后保留已启用任务，错过超过约 5 分钟的执行不会补发。工作流可以读取公开网页并整理结果，深圳天气默认使用 Open-Meteo，BBC 新闻默认使用其公开 RSS。

## 变化订阅

企微单聊管理员可用 `/watch` 订阅公开 HTTP(S) 地址。地址不得含凭据、查询参数或片段。检查间隔为 5–1440 分钟，默认 60 分钟。订阅随服务重启保留，首次成功建立基线，后续变化推回原单聊。检查无需调用模型。

| 命令 | 通知条件 |
|---|---|
| `/watch add https://example.org/news 30` | 网页、RSS 或文本的前 20000 字符变化，忽略连续空白差异 |
| `/watch status https://example.org/health 5` | HTTP 检查连续两次失败，以及恢复成功 |
| `/watch threshold https://example.org/value 80 15` | 纯数字页面从低于 80 升至 80 或以上，或回落至低于 80 |

所有类型都报告连续失败和恢复。用 `/watch list` 查看自己的订阅、编号及最近推送失败标记。用 `/watch pause <ID>`、`/watch resume <ID>` 或 `/watch remove <ID>` 管理订阅。每人最多 8 项，全局最多 32 项。

## 更新

- **私有 Pi SDK 和扩展**用 `~/.minipibot/bin/minipibot pi update --extensions` 更新，再运行 `restart.sh` 或用 systemd 重启。服务启动后会清理闲置的旧运行时。
- **从二进制部署的应用**可替换 `~/.minipibot/bin/minipibot`，随后更新私有 Pi 运行时并重启。
- **保留 Git 工作树的部署**可以由企业微信单聊管理员发 `/update`，统一升级应用和私有 Pi。二进制部署若要使用 `/update`，还需要 Bun（仅作构建期打包器）和可写的产物路径。

## 配置速查

用 `minipibot config files` 查看配置文件、管理命令和通道覆盖项。用 `minipibot config switches` 查看本次 CLI 读取的开关值、来源和生效时机，也可指定单项，例如 `minipibot config switches memory.guardEnabled`。写入 `config.json` 前会校验候选配置。详细规则见 [配置文件与运营开关](docs/brd/058-config-inventory-and-switches.md)。

| 位置或配置项 | 用途 |
|---|---|
| `minipibot config check` | 只读配置预检。可连续传 `--set <键> <值>`、`--unset <键>`，用 `--jobs` 预演本机任务迁移 |
| `~/.minipibot/config.json` | 运营配置与运行状态，使用 `minipibot config set <键> <值>` 修改运营参数 |
| `~/.minipibot/.env` | 模型密钥、企微凭据和环境变量 |
| `~/.minipibot/models.json` | OpenAI 兼容端点、Ollama、vLLM 等模型目录 |
| `~/.minipibot/jobs.json` | 通过本机 `setup job` 配置的间隔任务 |
| `~/.minipibot/scheduled-workflows.json` | 已启用的企微定时工作流，由 Bot 管理 |
| `~/.minipibot/hooks.json` | 消息、轮次结束和命令事件的 hooks |
| `MINIPIBOT_ADMIN_USERIDS` | 逗号分隔的企微管理员 ID，可在单聊使用运维工具 |
| `MINIPIBOT_VISION_MODEL` | 视觉模型角色键（`provider/id`，如 `minimax/MiniMax-H3-Image`）：管理员单聊带图消息整轮切该模型识图；models.json 条目须声明 `"input": ["text","image"]`；未配置时图片走附件问答流程（现状） |
| `MINIPIBOT_IMAGEGEN_MODEL` | 图片生成模型角色键（`provider/id`）：配好且 `media.enabled=true` 后 admin 会话获得 `media` 工具，`generate_image` 额度内免审批、产物自动发回当前聊天；也可用 `minipibot model set-vision/set-image` 写入 config.json |
| `MINIPIBOT_APPROVAL_MODE` | `admin`（默认）：管理员单聊白名单外命令转三级审批卡；`off` = 纯白名单拒绝 |
| `MINIPIBOT_LOG_MAX_BYTES` / `MINIPIBOT_LOG_FILES` | 日志轮转：默认单文件 100 MiB、保留 3 个，最旧覆盖 |
| `MINIPIBOT_TMP_CLEANUP` / `_DAYS` / `_HOUR` | 每天默认 4 点清理 3 天前的 `tmp` 临时文件；`MINIPIBOT_TMP_CLEANUP=0` 关闭 |
| `MINIPIBOT_CODING_TIMEOUT_MS` | `600000`：编码任务超时（模型编码轮与外部 CLI 共用） |
| `WECOM_NOTIFY_CHATID` | 任务推送目标，单聊填 userid，群聊填 chatid |
| `MINIPIBOT_STATE_DIR` | 覆盖状态目录，默认 `~/.minipibot` |

技术架构、工具权限和完整环境变量见 [AGENTS.md](AGENTS.md)。树莓派部署和真实企业微信连接仍待实机验证。

## 开发

```bash
npm ci
npm run build
npm test
bin/minipibot.js pi install
MINIPIBOT_WECOM_ENABLED=0 npm start
```

`bin/minipibot.js` 是源码入口。构建输出 `dist/minipibot`（node shebang 的 JS 产物，全平台单一文件，需系统 Node ≥22.19 运行）用于脱离仓库分发，`scripts/start.sh`、`stop.sh` 和 `restart.sh` 可一同分发。

## License

MIT
