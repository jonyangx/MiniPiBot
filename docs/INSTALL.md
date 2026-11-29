# MiniPiBot 安装指南

本文档覆盖 MiniPiBot 的全部安装环节：pi agent（CLI）安装、pi extensions 安装、编译（源码 / 独立二进制）、macOS 开发机与树莓派（Pi 4）部署、编译后启动。

## 部署方式选择

| 方式 | 目标机要求 | 适合场景 |
|---|---|---|
| **A. 源码 + Node** | Node >= 22.19（推荐 24 LTS）+ npm | 开发机、Pi 上已有 Node、想跟随 git 更新流 |
| **B. 二进制启动器** | Node >= 22.19 + npm；Bun 仅用于构建及设备端重新编译 | 单文件分发 MiniPiBot 应用，保留独立的 Pi 运行时 |

两种方式共用同一套配置（`~/.minipibot/`）与 systemd unit，只差 `ExecStart`（见 `deploy/minipibot.service` 内两种写法）。

## 一、安装私有 Pi 运行时

```bash
minipibot pi install
minipibot pi list
```

一键安装 SDK 和 `pi-memory`。应用启动时从 `<stateDir>/runtime/current` 所指向的版本加载两者，模型和凭据仍在 MiniPiBot 的状态目录。默认状态目录为 `~/.minipibot`，当前 SDK 兼容版本见 `deploy/pi-runtime.json`。通过 systemd 运行时，请以服务用户执行安装。

## 二、安装和更新扩展

```bash
minipibot pi install 'npm:<包名>@<版本或标签>'
minipibot pi update --extensions
```

可指定多个 npm 包。预装的 `pi-memory` 由 MiniPiBot 按会话管理。其他 npm 扩展与手工放在 `<stateDir>/extensions/` 的扩展供管理员单聊和终端对话加载。锁定版本的 npm 包按原版本安装，使用标签或范围的包在更新时重新解析。重启服务后使用新版本。

服务通过 `start`、`restart` 或 `run` 成功加载当前运行时后，会清理闲置的旧版本。仍被运行中会话占用的版本会保留，进程退出后可在下次服务启动时清理。

需要卸载时先退出聊天并停止服务，再执行 `minipibot pi uninstall`。它移除运行时和扩展，保留会话、记忆、凭据和应用配置。

## 三、编译

```bash
git clone git@github.com:jonyangx/MiniPiBot.git
cd MiniPiBot
npm install          # 应用依赖及类型检查、测试依赖
npm run build        # tsc --noEmit 类型检查（必须通过）
npm test             # node --test 全量测试
```

**独立二进制（方式 B 产物，可选）**：

```bash
brew install bun     # macOS；>= 1.2
npm run build:bin    # 产物 dist/minipibot，macOS 自动 ad-hoc 签名
# 树莓派交叉编译（在 macOS 上产出 arm64 二进制）：
npm run build:bin -- --target=bun-linux-arm64
```

## 四、macOS 开发机

1. **Node.js**：`brew install node@24`（>= 22.19）。
2. **编译**：见第三节。
3. **模型配置**：

   ```bash
   npm link                                    # 可选：全局 minipibot 命令
   minipibot pi install
   minipibot setup --import-models ./models.json    # 可选，导入指定文件
   minipibot setup --add-model magpie zhipu/glm-5.3-flash   # 添加并启用进 /models 生效列表
   minipibot setup --set magpie zhipu/glm-5.3-flash          # 默认模型（写 state/.env + 生效列表）
   ```

   会话内 `/models`、`/model` 只显示**生效列表**（`models.enabled.json` ∪ 默认模型）；导入的模型在显式 `--add-model` / `--set` 启用前不进入列表。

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
   sudo -u minipibot -H node --experimental-strip-types src/cli.ts pi install
   ```

3. **systemd**：见下方「systemd 服务」。

### 方式 B：二进制启动器部署

在 macOS 开发机（或任意 bun 机器）：

```bash
npm run build:bin -- --target=bun-linux-arm64
scp dist/minipibot pi@<pi-host>:/tmp/
```

在 Pi 上：

```bash
# 目标机已安装 Node 24 和 npm，并已准备 /opt/minipibot 源码部署目录。
sudo install -d -o minipibot -g minipibot /opt/minipibot/dist
sudo install -o minipibot -g minipibot -m 755 /tmp/minipibot /opt/minipibot/dist/minipibot
sudo -u minipibot -H /opt/minipibot/dist/minipibot pi install
```

`deploy/minipibot.service` 改用二进制 ExecStart（unit 内注释有现成写法）：

```ini
ExecStart=/opt/minipibot/dist/minipibot run
```

> 用 `run` 前台运行，启动器会将退出信号转发给 Node 应用。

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

管理员单聊发送 `/update`，会拉取 `origin/<MINIPIBOT_UPDATE_REF>`，按目标版本重新安装应用依赖和私有 Pi 运行时，并刷新已安装的 npm 扩展。全部成功后才重启。应用提交未变化时，仍检查私有运行时和扩展更新。

源码部署需要服务用户可写的 Git 工作树。二进制部署还需要 Bun 在服务的 `PATH` 中，并且服务用户能替换启动器。若采用手工替换启动器的部署方式，替换后以服务用户执行 `minipibot pi update --extensions` 并重启。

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
| `runtime/` | 由 `minipibot pi` 管理的 SDK 和 npm 扩展 |
| `extensions/` | 运营者放入的本地扩展 |
| `tmp/` | 用户临时文件/传输中转（700） |
| `skills/` | skill 唯一挂载点（additionalSkillPaths 显式挂载）：每个 skill 一个目录 + `SKILL.md`（含 `name`/`description` frontmatter）；全局/项目自动发现关闭，可用 `/skill:<name>` 显式调用 |
| `run-state.json` | 崩溃恢复标记（600，doctor 读取） |

### 放置 skill

把 skill 目录放进 `<stateDir>/skills/`（默认 `~/.minipibot/skills/`）即生效，这是唯一开放的 skill 来源（隔离装配，全局 `~/.pi/agent/skills` 与项目 `.pi/skills` 均不扫描）：

```text
~/.minipibot/skills/my-skill/
└── SKILL.md
```

SKILL.md 的 frontmatter 骨架：

```markdown
---
name: my-skill
description: 一句话说明这个 skill 做什么、什么时候该用它
---

# My Skill
具体指令正文。
```

`description` 决定模型何时加载该 skill，需写清「做什么 + 何时用」；修改后重启 minipibot 生效。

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
| `/models` 列表太多 | 生效列表 = `models.enabled.json` ∪ 默认；用 `setup --add-model <provider> <id>` 逐个启用 |
| 二进制被 SIGKILL（macOS） | 未签名：`codesign -s - dist/minipibot`（构建脚本已自动处理） |
| 启动报「另一个服务进程仍存活」 | run-state.json 检测到并发实例；先 `minipibot status` 确认 |
| 改了模型/任务/通道配置不生效 | models.json / jobs.json / channels.json 启动加载一次；`minipibot restart` |
