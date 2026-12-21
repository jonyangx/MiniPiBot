# Orca 沙箱安装与环境自检（~/.minipibot）

minipibot 的 orca 集成整体沙箱化：**serve 以 `HOME=~/.minipibot` 运行**，worker 终端继承沙箱 HOME——claude/npm/node 的一切配置都读沙箱内的文件，与用户家目录完全隔离（用户自己的 `~/.claude` 不被 bot 侧网关配置污染）。

## 拓扑

```
serve（HOME=~/.minipibot, ORCA_USER_DATA_PATH=~/.minipibot/.config/orca）
 └─ worker 终端（HOME 继承沙箱）
     └─ claude → 读 ~/.minipibot/.claude/settings.json（env/model/permissions）
     └─ node/npm → PATH（.zshenv/.bashrc 注入 + /usr/local/bin 链接双保险）
```

## 配置清单（重装环境按此重建）

1. **claude 沙箱配置** `~/.minipibot/.claude/settings.json`：
   - `env`：`ANTHROPIC_BASE_URL`/`ANTHROPIC_AUTH_TOKEN` 等网关凭据
   - `model`：如 `fable`
   - `permissions`：`defaultMode: "bypassPermissions"`（worker 自主执行）+ `deny`（如 `Bash(rm -rf :*)`——bypass 下 deny 仍生效）
2. **沙箱 PATH** `~/.minipibot/.bashrc` 与 `~/.minipibot/.zshenv`（zsh 非交互也读 zshenv）：
   `export PATH="/data/VDB1/soft/node/bin:/usr/local/bin:/usr/bin:/bin"`
3. **全局链接**（root，任何 shell 形态裸调兜底）：
   `sudo ln -sf /data/VDB1/soft/node/bin/{node,npm,npx,claude} /usr/local/bin/`（orca-ide 已有）
4. **启动 serve**（唯一口径，HOME 错配是历史事故根因）：
   `HOME=/home/jonyang/.minipibot ORCA_USER_DATA_PATH=/home/jonyang/.minipibot/.config/orca orca-ide serve --project-root /data/VDB1/opensource/MiniPiBot --supervise`（后台运行；重复启动 exit 3 无害；改的是 supervisor 链——重启须连 supervisor 一起停，只杀 orcad 会被以旧 HOME 复活）

## 环境自检（部署/排障先跑这组）

```bash
export ORCA_USER_DATA_PATH=/home/jonyang/.minipibot/.config/orca
orca-ide status --json          # 期望 runtime.state=ready（orcad 可达）
node -v && npm -v               # 期望版本号输出
HOME=/home/jonyang/.minipibot claude -p "只输出ok"   # 期望输出 ok（沙箱 settings 网关连通）
```

任何一步失败对照：
- `runtime_unavailable` → serve 未运行/数据根错 → 按第 4 条启动
- `Unable to connect to Anthropic services` → 沙箱 settings 无 env → 按第 1 条补
- `claude: command not found` → PATH/链接缺失 → 第 2/3 条

## 事故对照史（为什么沙箱化）

2026-12-19/20：serve 曾被以 `HOME=/home/jonyang/.minipibot`（无任何沙箱配置）与 `HOME=/home/jonyang`（读用户 settings）两种错误形态运行——前者 worker claude 直连 api.anthropic.com 失败、后者污染用户配置。沙箱化（HOME=沙箱 + 沙箱内完整配置）是两者共同的根治：见 BRD-037。
