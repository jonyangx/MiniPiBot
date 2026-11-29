# MiniPiBot 安装指南

本文档覆盖 MiniPiBot 的全部安装环节：pi agent（CLI）安装、pi extensions 安装、编译（源码 / 独立二进制）、macOS 开发机与树莓派（Pi 4）部署、编译后启动。

## 部署方式选择

| 方式 | 目标机要求 | 适合场景 |
|---|---|---|
| **A. 源码 + Node** | Node >= 22.19（推荐 24 LTS）+ npm | 开发机、Pi 上已有 Node、想跟随 git 更新流 |
| **B. 独立二进制** | 无（自包含 bun runtime，~67MB） | Pi 上不想装 Node/npm；单文件 scp 即走 |

两种方式共用同一套配置（`~/.minipibot/`）与 systemd unit，只差 `ExecStart`（见 `deploy/minipibot.service` 内两种写法）。

## 一、pi agent（CLI）安装

MiniPiBot 的 agent 内核是 npm 包 `@earendil-works/pi-coding-agent`，**随 `npm install` 自动安装**，不需要单独装 pi CLI。但**方式 A 的 pi extensions 官方安装命令（`pi install`）依赖 pi CLI**：

```bash
npm install -g @earendil-works/pi-coding-agent
pi --version   # 1.6.x
```

- pi CLI 用于：`pi install <扩展>` 安装扩展、`~/.pi/agent/models.json` 全局模型目录（`minipibot setup --copy-global` 的复制源）。
- minipibot 运行**不读用户全局 `~/.pi/agent`**（隔离装配：`agentDir`/`authPath`/`modelsPath` 全部指向 `<stateDir>/.pi/`）——pi CLI 只是安装/复制工具。

## 二、pi extensions 安装

MiniPiBot 启动时加载 **pi agent 缺省目录** `~/.pi/agent/extensions/` 下的扩展（单文件 `.ts/.js` 或含 `index.ts` 的子目录包）。加载列表由此目录显式控制；用户全局 `~/.pi/agent` 的其他自动发现路径不生效（隔离装配）。

**官方方式（推荐，需 pi CLI，见第一节）**：

```bash
pi install npm:@scottrbk/pi-agentshell-extension
# 装到 ~/.pi/agent/extensions/pi-agentshell-extension/
```

**手动方式（无 pi CLI 时等价）**：

```bash
npm pack @scottrbk/pi-agentshell-extension
mkdir -p ~/.pi/agent/extensions/pi-agentshell-extension
tar -xzf pi-agentshell-extension-*.tgz -C ~/.pi/agent/extensions/pi-agentshell-extension --strip-components=1
```

**pi-agentshell（委派任务给 Codex/Claude Code/Grok 等 coding agent）额外初始化**：

```bash
# 前置：uv + Python 3.12+
brew install uv          # macOS；Pi 上 curl -LsSf https://astral.sh/uv/install.sh | sh
cd ~/.pi/agent/extensions/pi-agentshell-extension
uv sync --project . --locked --no-build
# 重启 minipibot 后扩展注册的委派工具可用（runtime 缺失时 stderr 提示、工具不注册，不影响其他功能）
```

内置扩展（memory / wecom 通道 / bash 白名单）全部经 npm 依赖随 `npm ci` 安装，无需 pi extensions 目录。

## 三、编译

```bash
git clone git@github.com:jonyangx/MiniPiBot.git
cd MiniPiBot
npm install          # 运行时依赖：pi-coding-agent 1.6.1 / pi-memory / wecom SDK
npm run build        # tsc --noEmit 类型检查（必须通过）
npm test             # node --test 全量测试
```

**独立二进制（方式 B 产物，可选）**：

```bash
brew install bun     # macOS；>= 1.2
npm run build:bin    # 产物 dist/minipibot（~67MB，内含 bun runtime；macOS 自动 codesign -s -）
# 树莓派交叉编译（在 macOS 上产出 arm64 二进制）：
npm run build:bin -- --target=bun-linux-arm64
```

## 四、macOS 开发机

1. **Node.js**：`brew install node@24`（>= 22.19）。
2. **编译**：见第三节。
3. **模型配置**：

   ```bash
   npm link                                    # 可选：全局 minipibot 命令
   minipibot setup --copy-global               # 复制全局 ~/.pi/agent/models.json 到 <stateDir>/models.json（仅目录，不自动生效）
   minipibot setup --add-model magpie zhipu/glm-5.3-flash   # 添加并启用进 /models 生效列表
   minipibot setup --set magpie zhipu/glm-5.3-flash          # 默认模型（写 state/.env + 生效列表）
   ```

   会话内 `/models`、`/model` 只显示**生效列表**（`models.enabled.json` ∪ 默认模型）；`--copy-global` 复制的整本目录在显式 `--add-model` / `--set` 启用前不进入列表。

4. **可选能力**：pi extensions（第二节）、Claude Code CLI（`curl -fsSL https://claude.ai/install.sh | bash`，claude_code 工具用）。

## 五、树莓派（Pi 4）部署

### 方式 A1：一键脚本（推荐）

```bash
bash scripts/install-pi.sh            # 源码方式：Node + git clone + npm ci + systemd enable --now
# 可选参数：--ref main / --dir /opt/minipibot / --skip-node
```

脚本完成后按输出提示配置凭据（`~/.minipibot/.env`），再 `sudo systemctl restart minipibot`。

### 方式 A2：手动源码部署

1. **Node.js**（apt 源，勿用系统自带）：

   ```bash
   curl -fsSL https://deb.nodesource.com/setup_24.x | sudo -E bash -
   sudo apt-get install -y nodejs && node --version   # >= 22.19
   ```

   > nvm 不适合系统服务（systemd 不加载 nvm 环境）；OS 大版本升级后 NodeSource 需重装。

2. **代码与依赖**：

   ```bash
   sudo mkdir -p /opt/minipibot && sudo chown $USER /opt/minipibot
   git clone git@github.com:jonyangx/MiniPiBot.git /opt/minipibot
   cd /opt/minipibot && npm ci --omit=dev
   ```

3. **systemd**：见下方「systemd 服务」。

### 方式 B：独立二进制部署（目标机无需 Node/npm）

在 macOS 开发机（或任意 bun 机器）：

```bash
npm run build:bin -- --target=bun-linux-arm64
scp dist/minipibot pi@<pi-host>:/tmp/
```

在 Pi 上：

```bash
sudo install -m 755 /tmp/minipibot /usr/local/bin/minipibot
minipibot doctor                          # 自包含，直接可跑
```

`deploy/minipibot.service` 改用二进制 ExecStart（unit 内注释有现成写法）：

```ini
ExecStart=/usr/local/bin/minipibot run
```

> 二进制方式用 `run`（前台常驻）。二进制内 `start` 会回退为前台 serve，但语义以 `run` 为准；daemon 自 spawn 在编译二进制内不成立（node 语义 + `$bunfs` 虚拟路径）。

### systemd 服务（方式 A 共用）

```bash
sudo cp deploy/minipibot.service /etc/systemd/system/
sudo systemctl daemon-reload
sudo systemctl enable --now minipibot
systemctl status minipibot
journalctl -u minipibot -f
```

服务内置护栏：`MemoryHigh=350M / MemoryMax=450M`、`Restart=always`（通道终态退出自动拉起）、`ProtectSystem=strict`。

## 六、编译后启动（启动命令速查）

| 命令 | 作用 |
|---|---|
| `minipibot doctor [--fix]` | 体检：Node/凭据/目录权限/崩溃恢复；先跑一次确认环境 |
| `minipibot run` | **前台运行服务**（二进制部署 / systemd ExecStart 用；SIGTERM/SIGINT 优雅退出） |
| `minipibot start` | 后台启动（systemd 环境 → `systemctl start`；否则内置守护进程 + pid 文件；编译二进制回退前台 run） |
| `minipibot stop` / `restart` | 停止 / 重启（改 models.json / jobs.json / env / 代码后必须 restart） |
| `minipibot status` | 运行状态 |
| `minipibot chat` | 本机终端与 bot 对话（operator 形态：全量工具；`/exit` 退出） |

**首次启动验证**（离线模式，不连企微）：

```bash
MINIPIBOT_WECOM_ENABLED=0 minipibot run    # 前台看到 starting / model selected / wecom disabled
# Ctrl+C 优雅退出后，正式启用企微：systemctl enable --now minipibot
```

企微凭据（`~/.minipibot/.env`，600）：

```ini
WECOM_BOT_ID=...
WECOM_BOT_SECRET=...
WECOM_NOTIFY_CHATID=...
MINIPIBOT_ADMIN_USERIDS=<你的 userid>       # bash/a2a/claude_code 与 /update /restart 只给管理员
```

## 七、SD 卡保护（Pi OS 默认已满足，确认即可）

- journald volatile（日志不落 SD）
- fstab `noatime`
- 禁用 dphys-swapfile
- 硬件看门狗：`dtparam=watchdog=on` + `RuntimeWatchdogSec=10s`

## 八、更新流程

源码方式：

```bash
cd /opt/minipibot
git fetch origin && git reset --hard origin/main
npm ci --omit=dev
sudo systemctl restart minipibot
# 或直接在单聊里对 bot 发 /update（管理员，自动完成上述步骤 + 重启）
```

二进制方式：重新 `npm run build:bin -- --target=bun-linux-arm64` → scp → `install` → `sudo systemctl restart minipibot`。

## 九、配置速查

全部配置集中在 `<stateDir>`（默认 `~/.minipibot`，树莓派为 `/home/minipibot/.minipibot`）：

| 文件/目录 | 说明 |
|---|---|
| `.env` | 全局密钥（600）：`WECOM_BOT_ID` / `WECOM_BOT_SECRET` / `WECOM_NOTIFY_CHATID` / `<PROVIDER>_API_KEY` |
| `channels.json` | 企微通道配置（600，secret 支持 `$ENV` 插值） |
| `models.json` | pi 原生模型目录（JSON，多 provider/多 model；启动加载一次，改后需重启） |
| `models.enabled.json` | **生效模型列表**（`/models`、`/model` 的来源；`setup --set` / `--add-model` 写入；缺失时回退整个 models.json） |
| `jobs.json` | 定时任务 |
| `memories/<scope>/` | per-chatKey 私有记忆（MEMORY.md / USER.md） |
| `.pi/auth.json` | pi 凭据（600） |
| pi extensions | 运营者扩展放在 pi 缺省目录 `~/.pi/agent/extensions/` |
| `tmp/` | 用户临时文件/传输中转（700） |
| `run-state.json` | 崩溃恢复标记（600，doctor 读取） |

关键 env（完整表见 AGENTS.md）：

| env | 默认 | 说明 |
|---|---|---|
| `MINIPIBOT_A2A_AGENTS` | 空 | A2A 远端 agent：`name=url[@token]` 逗号分隔 |
| `MINIPIBOT_CLAUDE_WORKDIRS` | 空 | claude_code 允许的工作目录；空 = 工具不注入 |
| `MINIPIBOT_CLAUDE_ALLOWED_TOOLS` | `Bash` | 放行给子 claude 的工具 |
| `MINIPIBOT_ADMIN_USERIDS` | 空 | 管理员（决定 bash/a2a/claude 工具与 /update、/restart 系统命令是否可用） |
| `MINIPIBOT_TOOLS_FOR_ALL_USERS` | `0` | `1` = 所有单聊用户注入白名单 bash（不含 a2a/claude_code） |
| `MINIPIBOT_SENSITIVE_PATTERNS` | `.env,.pem,...` | 敏感目标子串硬拒（白名单也不可越过；union 语义：env 只增不减） |
| `MINIPIBOT_SHELL_HARD_DENY` | `mkfs*,dd,shutdown,...` | 系统破坏命令硬拒清单（union 语义：env 只增不减） |
| `MINIPIBOT_REPO_DIR` / `MINIPIBOT_UPDATE_REF` | cwd / `main` | `/update` 仓库目录与远端 ref |

## 十、常见问题

| 现象 | 原因/处理 |
|---|---|
| `找不到 claude 可执行文件` | Claude CLI 未装或不在 PATH；systemd 环境需绝对路径或配置 `bin` |
| agentshell 工具不出现 | AgentShell runtime 未装：在扩展目录执行 `uv sync --project . --locked --no-build` 后重启 |
| models.json 报无效 | 必须 JSON（pi 约定），providers 为对象非数组 |
| `/models` 列表太多（整本 copy-global 目录） | 正常：生效列表 = `models.enabled.json` ∪ 默认；用 `setup --add-model <provider> <id>` 逐个启用即可收窄 |
| 二进制被 SIGKILL（macOS） | 未签名：`codesign -s - dist/minipibot`（构建脚本已自动处理） |
| 启动报「另一个服务进程仍存活」 | run-state.json 检测到并发实例；先 `minipibot status` 确认 |
| 改了模型/任务/通道配置不生效 | models.json / jobs.json / channels.json 启动加载一次；`minipibot restart` |
