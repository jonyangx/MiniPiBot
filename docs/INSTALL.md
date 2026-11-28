# MiniPiBot 安装指南

本文档覆盖 MiniPiBot 运行所需的全部依赖：pi agent 运行时、pi extensions、系统依赖，以及 macOS 开发机与树莓派（Pi 4）两套环境的安装步骤。

## 依赖总览

| 依赖 | 版本要求 | 用途 | 必需性 |
|---|---|---|---|
| Node.js | >= 22.19（推荐 24 LTS） | 运行时（`--experimental-strip-types` 直接跑 TS） | 必需 |
| pi coding agent | `@earendil-works/pi-coding-agent@1.6.1` | agent 内核（npm 依赖，随 `npm ci` 安装） | 必需 |
| @amaster.ai/pi-memory | ^0.1.42 | 跨会话记忆（npm 依赖） | 必需 |
| @wecom/aibot-node-sdk | ^1.0.7 | 企业微信智能机器人通道（npm 依赖） | 必需 |
| bun | >= 1.2（仅构建二进制时） | `npm run build:bin` 单文件打包 | 可选 |
| uv | 最新（仅用 pi-agentshell 时） | AgentShell Python 运行时管理 | 可选 |
| Python | >= 3.12（仅用 pi-agentshell 时） | AgentShell worker（uv 可自动提供） | 可选 |
| Claude Code CLI | 最新（仅用 claude_code 工具时） | 本地编程任务委派 | 可选 |
| systemd | Pi OS 自带 | 服务常驻/内存护栏/崩溃自动重启 | 树莓派部署必需 |

## 一、macOS 开发机

### 1. Node.js

```bash
# 需 >= 22.19（strip-types 稳定版起点）
brew install node@24
node --version   # v24.x
```

### 2. 项目依赖（npm）

```bash
git clone git@github.com:jonyangx/MiniPiBot.git
cd MiniPiBot
npm install          # 安装 pi-coding-agent / pi-memory / wecom SDK
npm run build        # tsc --noEmit 类型检查（必须通过）
npm test             # node --test 全量测试
```

### 3. pi extensions（可选能力）

MiniPiBot 启动时加载 **pi agent 缺省目录** `~/.pi/agent/extensions/` 下的扩展（单文件 `.ts/.js` 或含 `index.ts` 的子目录包）。注意：加载列表由此目录显式控制，用户全局 `~/.pi/agent` 的其他自动发现路径不生效（隔离装配）。

**pi-agentshell（委派任务给 Codex/Claude Code/Grok 等多个 coding agent）**：

```bash
# 1) 前置：uv + Python 3.12+
brew install uv

# 2) 安装扩展到 pi agent 缺省目录（pi 官方方式，等价于手动放置）
pi install npm:@scottrbk/pi-agentshell-extension
# 手动方式：npm pack 后解压到 ~/.pi/agent/extensions/pi-agentshell-extension/

# 3) 初始化 AgentShell Python 运行时（首次需要）
cd ~/.pi/agent/extensions/pi-agentshell-extension
uv sync --project . --locked --no-build

# 4) 重启 minipibot 后，扩展注册的委派工具可用（runtime 缺失时 stderr 提示、工具不注册，不影响其他功能）
```

### 4. Claude Code CLI（可选：claude_code 工具）

```bash
# 安装（官方安装器，装到 ~/.local/bin）
curl -fsSL https://claude.ai/install.sh | bash
claude --version

# 已认证（~/.claude/settings.json 有凭据）即可被 minipibot 的 claude_code 工具调用
# 权限模式/允许工具由运营者通过 env 配置，模型不可覆盖（见下文配置节）
```

### 5. 模型配置

```bash
minipibot setup --copy-global                 # 复制全局 ~/.pi/agent/models.json
minipibot setup --add-provider magpie --base-url http://127.0.0.1:3425/v1
minipibot setup --add-model magpie zhipu/glm-5.3-flash
minipibot setup --set magpie zhipu/glm-5.3-flash   # 默认模型（写 state/.env）
```

会话内 `/models` 查看目录、`/model <provider>/<modelId>` 切换。

### 6. 运行

```bash
minipibot doctor    # 体检：Node/凭据/目录权限/崩溃恢复
minipibot chat      # 终端对话
# 企业微信：
#   state/.env 配 WECOM_BOT_ID / WECOM_BOT_SECRET / WECOM_NOTIFY_CHATID
#   minipibot start
```

### 7. 独立二进制（可选）

```bash
brew install bun          # >= 1.2
npm run build:bin         # 产物 dist/minipibot（~67MB，内含 bun runtime）
./dist/minipibot doctor   # 目标机无需 Node/npm
# 树莓派交叉编译：
npm run build:bin -- --target=bun-linux-arm64
```

## 二、树莓派（Pi 4）部署

### 1. Node.js（apt 源，勿用系统自带）

```bash
# Pi OS 自带 apt Node 太旧；用 NodeSource 装 24 LTS
curl -fsSL https://deb.nodesource.com/setup_24.x | sudo -E bash -
sudo apt-get install -y nodejs
node --version   # >= 22.19
```

> nvm 不适合系统服务（systemd 环境变量不加载 nvm）；OS 大版本升级后 NodeSource 需重装。

### 2. 拉取代码与依赖

```bash
sudo mkdir -p /opt/minipibot && sudo chown $USER /opt/minipibot
git clone git@github.com:jonyangx/MiniPiBot.git /opt/minipibot
cd /opt/minipibot
npm ci --omit=dev    # devDependencies 仅 typescript/@types/node，运行时不需要
```

### 3. pi extensions（树莓派上）

同 macOS 第 3 节；若用 pi-agentshell，`uv` 在 Pi 上安装：

```bash
curl -LsSf https://astral.sh/uv/install.sh | sh
```

### 4. systemd 服务

```bash
sudo cp deploy/minipibot.service /etc/systemd/system/
sudo systemctl daemon-reload
sudo systemctl enable --now minipibot
systemctl status minipibot
journalctl -u minipibot -f
```

服务内置护栏（见 `deploy/minipibot.service`）：`MemoryHigh=350M / MemoryMax=450M`、`Restart=always`（通道终态退出自动拉起）、`ProtectSystem=strict`。

### 5. SD 卡保护（Pi OS 默认已满足，确认即可）

- journald volatile（日志不落 SD）
- fstab `noatime`
- 禁用 dphys-swapfile
- 硬件看门狗：`dtparam=watchdog=on` + `RuntimeWatchdogSec=10s`

### 6. 更新流程

```bash
cd /opt/minipibot
git fetch origin && git reset --hard origin/main
npm ci --omit=dev
sudo systemctl restart minipibot
```

## 三、配置速查

全部配置集中在 `<stateDir>`（默认 `~/.minipibot`，树莓派为 `/home/minipibot/.minipibot`）：

| 文件/目录 | 说明 |
|---|---|
| `.env` | 全局密钥（600）：`WECOM_BOT_ID` / `WECOM_BOT_SECRET` / `WECOM_NOTIFY_CHATID` / `<PROVIDER>_API_KEY` |
| `channels.json` | 企微通道配置（600，secret 支持 `$ENV` 插值） |
| `models.json` | pi 原生模型配置（JSON，多 provider/多 model） |
| `jobs.json` | 定时任务 |
| `memories/<scope>/` | per-chatKey 私有记忆（MEMORY.md / USER.md） |
| `.pi/auth.json` | pi 凭据（600） |
| pi extensions | 运营者扩展放在 pi 缺省目录 `~/.pi/agent/extensions/`（加载列表经 `additionalExtensionPaths`） |
| `tmp/` | 用户临时文件/传输中转（700） |
| `run-state.json` | 崩溃恢复标记（600，doctor 读取） |

关键 env（完整表见 AGENTS.md）：

| env | 默认 | 说明 |
|---|---|---|
| `MINIPIBOT_A2A_AGENTS` | 空 | A2A 远端 agent：`name=url[@token]` 逗号分隔 |
| `MINIPIBOT_CLAUDE_WORKDIRS` | 空 | claude_code 允许的工作目录；空 = 工具不注入 |
| `MINIPIBOT_CLAUDE_ALLOWED_TOOLS` | `Bash` | 放行给子 claude 的工具 |
| `MINIPIBOT_ADMIN_USERIDS` | 空 | 管理员（决定 bash/a2a/claude 工具与 /update、/restart 系统命令是否可用） |
| `MINIPIBOT_SENSITIVE_PATTERNS` | `.env,.pem,...` | 敏感目标子串硬拒（白名单也不可越过） |
| `MINIPIBOT_SHELL_HARD_DENY` | `mkfs*,dd,shutdown,...` | 系统破坏命令硬拒清单 |
| `MINIPIBOT_REPO_DIR` / `MINIPIBOT_UPDATE_REF` | cwd / `main` | `/update` 仓库目录与远端 ref |

## 四、常见问题

| 现象 | 原因/处理 |
|---|---|
| `找不到 claude 可执行文件` | Claude CLI 未装或不在 PATH；systemd 环境需绝对路径或配置 `bin` |
| agentshell 工具不出现 | AgentShell runtime 未装：在扩展目录执行 `uv sync --project . --locked --no-build` 后重启 |
| models.json 报无效 | 必须 JSON（pi 约定），providers 为对象非数组 |
| 二进制被 SIGKILL（macOS） | 未签名：`codesign -s - dist/minipibot`（构建脚本已自动处理） |
| 启动报「另一个服务进程仍存活」 | run-state.json 检测到并发实例；先 `minipibot status` 确认 |
