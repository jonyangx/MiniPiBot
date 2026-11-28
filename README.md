# MiniPiBot

低资源、面向树莓派长期运行的企微/微信 Bot：基于 [pi coding agent SDK](https://www.npmjs.com/package/@earendil-works/pi-coding-agent)（`@earendil-works/pi-coding-agent`），通过**企业微信智能机器人（AI Bot）** 双向对话，支持定时自主任务与管理员运维助手。单 Node 进程；通道为 WebSocket 长连接（纯出站流量），NAT 内网可直接运行，无需公网 IP / 回调 URL。

> **当前状态**：macOS（Node 26）已通过类型检查、单元测试与离线冒烟（`MINIPIBOT_WECOM_ENABLED=0`，含文件日志 / SIGTERM 退出验证）；**尚未连接真实企业微信，尚未在树莓派硬件上验证**；文中资源数值均为估算。

架构设计与装配约定（单一来源）见 [AGENTS.md](AGENTS.md)。

## 功能

- **双向对话**：企业微信单聊/群聊直接与 bot 对话；按会话（单聊 userid / 群聊 chatid）持久化 JSONL 会话，闲置 15 分钟释放内存，重新打开自动恢复上下文。
- **定时任务**：`jobs.json` 配置 interval + prompt，每次运行用全新内存会话（即用即弃，带白名单 bash——job prompt 由运营者配置），结果推送 `WECOM_NOTIFY_CHATID`。
- **运维助手**：仅管理员（`MINIPIBOT_ADMIN_USERIDS`）单聊可用，白名单 bash（默认 `uptime` / `free -m` / `df -h` / `vcgencmd measure_temp`，`*` 通配，超时 + 截断）；命令不经 shell——按空白切分后直接 argv 执行，含管道/重定向/命令替换等元字符的命令直接拒绝。
- **记忆**：按会话私有的跨会话记忆（`@amaster.ai/pi-memory`，单聊即 bot+用户私有）；群聊无记忆、无 bash。
- **多模型**：`models.json` 接任意 OpenAI 兼容端点 / Ollama / vLLM / 代理，改文件重启即换模型。

## 快速开始（本地）

要求 Node >= 22.19（树莓派上用 Node 24 LTS）。

```bash
npm install        # devDependencies 仅 typescript / @types/node，类型检查用
npm run build      # tsc --noEmit 类型检查（必须过）
npm test           # 单元测试
npm start          # 启动（默认连企业微信，需 WECOM_* 凭据；本地先跑加 MINIPIBOT_WECOM_ENABLED=0，见下）
```

不连企业微信、先跑定时任务的离线模式：

```bash
MINIPIBOT_WECOM_ENABLED=0 npm start
```

配置模型（二选一）：

- 最简单：`MINIPIBOT_WECOM_ENABLED=0 ANTHROPIC_API_KEY=sk-... npm start`（本地不连企微；默认 anthropic / `claude-haiku-4-5`。注意默认 `MINIPIBOT_WECOM_ENABLED=1`，缺 `WECOM_BOT_ID` 等凭据会启动失败）
- 任意 OpenAI 兼容端点 / Ollama / vLLM：复制 `deploy/models.example.json` 为 `<stateDir>/models.json` 按需修改；`apiKey` 支持 `$ENV` 环境变量插值。models.json 在**启动时加载一次，改完需重启进程**。

## 企业微信智能机器人

1. 企业微信管理台开通「智能机器人」，取得 `botId` + `secret`；
2. 设置 env：`WECOM_BOT_ID` / `WECOM_BOT_SECRET` / `WECOM_NOTIFY_CHATID`（定时报告推送目标：单聊填 userid，群聊填 chatid）；
3. 启动即建立出站 WebSocket 长连接；瞬断由 SDK 自动重连，仅重连/认证耗尽或被新连接踢下线（终态）时进程退出，由 systemd Restart 拉起。

## 定时任务 `<stateDir>/jobs.json`

```json
{
  "jobs": [
    {
      "name": "system-report",
      "intervalMs": 21600000,
      "prompt": "检查系统负载、内存与磁盘使用，输出一段简短中文报告。"
    },
    {
      "name": "ip-check",
      "intervalMs": 3600000,
      "prompt": "运行 uptime 与 free -m，异常时给出结论。"
    }
  ]
}
```

每个 job：`intervalMs` 到点运行一次全新会话（运行中不会重入，错误互相隔离；会话带白名单 bash——job prompt 由运营者配置，不受聊天侧管理员限制约束），结果以 markdown 推送；通道关闭时打印 stdout。

## 环境变量（默认值统一见 `src/config.ts`）

| 变量 | 默认 | 说明 |
|---|---|---|
| `MINIPIBOT_STATE_DIR` | `./state`（已 gitignore） | 状态根目录：会话 / 记忆 / 日志 / jobs.json / models.json / .pi |
| `MINIPIBOT_WECOM_ENABLED` | `1` | `0` = 离线模式：不连企业微信，仅跑定时任务 |
| `WECOM_BOT_ID` / `WECOM_BOT_SECRET` | 空 | 企业微信智能机器人凭据 |
| `WECOM_NOTIFY_CHATID` | 空 | 定时任务推送目标（单聊 userid / 群聊 chatid） |
| `MINIPIBOT_MODELS_JSON` | `<stateDir>/models.json` | pi 原生外部模型配置；文件存在才加载，启动时读一次 |
| `MINIPIBOT_MODEL_PROVIDER` | `anthropic` | 默认 provider |
| `MINIPIBOT_MODEL_ID` | `claude-haiku-4-5` | 默认模型 id |
| `<PROVIDER>_API_KEY` | 空 | 运行时凭据（如 `ANTHROPIC_API_KEY`）；或 `<stateDir>/.pi/auth.json` |
| `MINIPIBOT_SESSION_IDLE_TTL_MS` | `900000` | 聊天会话闲置 TTL（15min）；dispose 只释放内存，上下文可恢复 |
| `MINIPIBOT_TURN_TIMEOUT_MS` | `120000` | 单轮对话超时：到点 abort；已产生的部分输出可能仍会返回 |
| `MINIPIBOT_MAX_ACTIVE_SESSIONS` | `16` | 同时活跃会话数上限 |
| `MINIPIBOT_SESSION_MAX_BYTES` | `2000000` | 会话重开时的 JSONL 轮转阈值（非实时硬上限）：超限转 `chat.old` 并开新会话 |
| `MINIPIBOT_MEMORY_EXTRACTION` | `0` | `1` = 开启后台记忆抽取（每 5 轮调 LLM，有额外 API 开销） |
| `MINIPIBOT_ADMIN_USERIDS` | 空 | 管理员 userid（逗号分隔）；仅管理员单聊注入白名单 bash |
| `MINIPIBOT_BASH_ALLOWLIST` | `uptime,free -m,df -h,vcgencmd measure_temp` | 白名单命令模式，逗号分隔，`*` 通配；不经 shell（元字符拒绝） |
| `MINIPIBOT_LOG_LEVEL` | `info` | `debug` / `info` / `warn` / `error` |

## 日志

`<stateDir>/logs/minipibot.log`，固定轮转策略：单文件 50MiB、最多保留 3 个（`minipibot.log` / `.1` / `.2`），轮转时最旧的直接覆盖删除——**大小与文件数不可配置**。级别经 `MINIPIBOT_LOG_LEVEL` 调整；日志同时镜像 stdout（systemd 下 journald 可见）。

## 树莓派部署

运行时只需 Node 24 LTS 与生产依赖（`typescript` / `@types/node` 是 devDependencies，仅 `npm run build` 类型检查用，运行时不需要）。

```bash
# 1. Node 24 LTS（NodeSource；Pi OS 自带 apt Node 太旧）
curl -fsSL https://deb.nodesource.com/setup_24.x | sudo -E bash -
sudo apt-get install -y nodejs

# 2. 专用用户 + 代码（私有仓库需给 minipibot 用户配 deploy key）
sudo useradd -r -s /usr/sbin/nologin minipibot
sudo mkdir -p /opt/minipibot && sudo chown minipibot:minipibot /opt/minipibot
sudo -u minipibot git clone git@github.com:jonyangx/MiniPiBot.git /opt/minipibot

# 3. 仅安装生产依赖
cd /opt/minipibot && sudo -u minipibot npm ci --omit=dev

# 4. 凭据单独放 env 文件（勿入库），并在 unit 里解开 EnvironmentFile 注释
sudo -u minipibot install -d -m 700 /opt/minipibot/state
sudo -u minipibot editor /opt/minipibot/state/env   # WECOM_BOT_ID=... / WECOM_BOT_SECRET=... / WECOM_NOTIFY_CHATID=... / ANTHROPIC_API_KEY=...
sudo chmod 600 /opt/minipibot/state/env

# 5. systemd 常驻
sudo cp deploy/minipibot.service /etc/systemd/system/
sudo systemctl daemon-reload
sudo systemctl enable --now minipibot
journalctl -u minipibot -f    # stdout 镜像进 journald
```

后续更新（Tailscale SSH）：

```bash
cd /opt/minipibot && sudo -u minipibot git fetch origin \
  && sudo -u minipibot git reset --hard origin/main \
  && sudo -u minipibot npm ci --omit=dev && sudo systemctl restart minipibot
```

建议的系统级配套（SD 卡保护 / 硬件看门狗）：journald 保持 volatile、fstab 加 `noatime`、禁用 dphys-swapfile、`dtparam=watchdog=on` + `RuntimeWatchdogSec=10s`；详见 AGENTS.md「部署要点」。

## 启动 / 停止 / 重启（agent 服务）

### `minipibot` CLI（推荐）

仓库目录内执行一次安装（全局命令直指仓库，代码更新无需重装）：

```bash
cd /opt/minipibot && sudo npm link    # 本地开发在仓库目录直接 npm link
```

| 命令 | 作用 |
|---|---|
| `minipibot start` | 启动：装了 systemd unit → 转 systemctl（非 root 自动加 sudo）；否则内置守护进程（后台进程 + `<stateDir>/minipibot.pid`） |
| `minipibot stop` | 停止：SIGTERM 优雅退出，等在途会话/任务收尾（最长 90s 后强杀；systemd 下转 systemctl） |
| `minipibot restart` | 重启——改 `models.json` / `jobs.json` / `state/env` / 代码后必须执行 |
| `minipibot status` | 运行状态（守护进程模式含 pid；systemd 下转 systemctl status） |
| `minipibot doctor` | 体检：Node 版本 / 状态目录 / 模型配置与可用性 / 企微凭据 / 服务状态 / jobs.json / 磁盘空间 / 近 24h 日志 ERROR，逐项给建议；存在 error 时退出码 1 |
| `minipibot doctor --fix` | 诊断并主动修复可修复项：创建缺失目录、收紧 `state/` 与 `env`/`auth.json` 权限（700/600）、清理过期 pid 文件 |
| `minipibot chat` | 本机终端与 bot 对话（见下节） |

### `minipibot chat`（终端对话）

```
$ minipibot chat
MiniPiBot 终端对话 — anthropic/claude-haiku-4-5；会话: <stateDir>/sessions
直接输入消息；/exit（或 Ctrl+C/D）退出。
> 帮我看下系统负载
（流式输出回答）
> /exit
```

- 与企业微信通道共用同一套装配：持久 JSONL 会话（key `local:u:<用户名>`，多轮上下文跨退出恢复）、私有 memory、白名单 bash（终端 = 本机操作员的运维形态）。
- 需要模型凭据（`ANTHROPIC_API_KEY` 或 `models.json`），**不需要**企业微信凭据；处理中的新输入自动排队。

### systemd 手工操作（与 CLI 等价）

```bash
sudo systemctl start minipibot      # 启动（enable --now 已含首次启动）
sudo systemctl stop minipibot       # 停止：发 SIGTERM，等在途会话/定时任务收尾后退出
sudo systemctl restart minipibot    # 重启：改 models.json / jobs.json / state/env / 代码后必须执行
sudo systemctl status minipibot     # 运行状态（active / 最近日志几行）
journalctl -u minipibot -f          # 实时日志（stdout 镜像）
```

- **自动拉起**：unit 配置 `Restart=always`——进程异常退出（含通道终态：重连/认证耗尽、被新连接踢下线）5 秒后自动重启；`stop` 期间不会自动拉起。
- **开机自启**：`sudo systemctl enable minipibot` 开启，`sudo systemctl disable minipibot` 关闭。
- **配置生效时机**：`models.json`、`jobs.json`、`state/env`、`MINIPIBOT_*` 环境变量都在**启动时读取一次**——改完必须 `restart` 才生效。
- 停止/重启会等在途会话与定时任务收尾（单轮最长 `MINIPIBOT_TURN_TIMEOUT_MS`＝120s）；systemd 默认 90s 后强杀兜底。
- 日志两处：journald（stdout 镜像）与 `<stateDir>/logs/minipibot.log`（落盘轮转文件）。

### 本地开发（前台进程）

```bash
MINIPIBOT_WECOM_ENABLED=0 npm start   # 启动（离线模式）
# 停止：Ctrl+C（SIGINT，同样走优雅退出）
```

前台进程没有自动重启；改配置或代码后 Ctrl+C 再 `npm start` 即可。终端对话直接用 `minipibot chat`（无需企业微信凭据）。

## 目录结构

```
bin/
└── minipibot.js      # CLI 入口（npm link 后全局 minipibot 命令）
src/
├── index.ts          # 装配入口：通道 → ChatRouter、scheduler、退出处理
├── cli.ts            # CLI 命令：start/stop/restart/status/chat/doctor
├── service.ts        # 服务管理：systemd 转发 / 内置守护进程（pid 文件）
├── doctor.ts         # doctor 体检项与 --fix 修复
├── config.ts         # 全部配置与默认值（env 解析）
├── router.ts         # ChatRouter：按 chatKey 的会话路由、闲置 TTL 回收
├── agent/session.ts  # 进程级 ModelRuntime、会话工厂、runTurn（超时/串行）
├── channel/wecom.ts  # 企业微信智能机器人 WebSocket 客户端
├── tools/bash.ts     # 白名单 bash 工具
├── scheduler.ts      # jobs.json 定时调度（防重入、错误隔离）
├── memory.ts         # @amaster.ai/pi-memory 集成（每 chatKey 私有 scope）
└── logger.ts         # 零依赖轮转文件日志
deploy/
├── minipibot.service # systemd 部署单元
└── models.example.json
test/                # wecom / session / router / bash / scheduler / memory / logger / cli / doctor（+ helpers；session 等含真实本地 SDK 装配用例）
```

## License

MIT
