#!/usr/bin/env bash
# MiniPiBot 树莓派一键部署脚本（源码方式，Pi 4 / Pi OS 64 位 aarch64）。
#
# 用法:
#   bash scripts/install-pi.sh [--ref main] [--dir /opt/minipibot] [--skip-node]
#
# 行为:
#   1. 检查 aarch64 + systemd
#   2. Node 24 LTS（NodeSource apt；已装且 >=22.19 则跳过，--skip-node 强制跳过）
#   3. 创建系统用户 minipibot（服务运行身份）与部署目录
#   4. git clone + npm ci --omit=dev（运行时依赖，devDeps 仅类型检查用）
#   5. 安装 systemd unit 并 enable --now
#
# 完成后按输出提示配置凭据（~/.minipibot/.env）。
# 二进制方式部署（目标机无需 Node）见 docs/INSTALL.md「方式 B」。
set -euo pipefail

REF="main"
DIR="/opt/minipibot"
SKIP_NODE=0
while [[ $# -gt 0 ]]; do
  case "$1" in
    --ref) REF="$2"; shift 2 ;;
    --dir) DIR="$2"; shift 2 ;;
    --skip-node) SKIP_NODE=1; shift ;;
    *) echo "未知参数: $1" >&2; exit 1 ;;
  esac
done

log() { echo "[install-pi] $*"; }

[[ "$(uname -m)" == "aarch64" ]] || log "警告: 架构为 $(uname -m)，本脚本面向 aarch64（Pi 4 64 位）继续"
command -v systemctl >/dev/null 2>&1 || { echo "需要 systemd" >&2; exit 1; }
command -v git >/dev/null 2>&1 || { echo "缺少 git: sudo apt-get install -y git" >&2; exit 1; }

# --- 1. Node 24 LTS（Pi OS 自带 apt Node 太旧；nvm 不适合系统服务） ---
if [[ "$SKIP_NODE" == "1" ]]; then
  log "跳过 Node 安装（--skip-node）"
elif command -v node >/dev/null 2>&1; then
  NODE_MAJOR="$(node -p 'process.versions.node.split(".")[0]')"
  if [[ "$NODE_MAJOR" -ge 22 ]]; then
    log "Node 已就绪: $(node --version)"
  else
    log "Node 过旧（$NODE_MAJOR.x < 22.19），安装 NodeSource 24 LTS"
    curl -fsSL https://deb.nodesource.com/setup_24.x | sudo -E bash -
    sudo apt-get install -y nodejs
  fi
else
  log "安装 NodeSource 24 LTS"
  curl -fsSL https://deb.nodesource.com/setup_24.x | sudo -E bash -
  sudo apt-get install -y nodejs
fi
node --version

# --- 2. 系统用户（服务运行身份，home 即状态目录所在） ---
if ! id minipibot >/dev/null 2>&1; then
  log "创建系统用户 minipibot"
  sudo useradd -r -m -d /home/minipibot -s /usr/sbin/nologin minipibot
fi

# --- 3. 拉取代码与依赖 ---
if [[ -d "$DIR/.git" ]]; then
  log "已存在仓库，更新到 origin/$REF"
  git -C "$DIR" fetch origin
  git -C "$DIR" reset --hard "origin/$REF"
else
  log "克隆仓库到 $DIR（branch: $REF）"
  sudo mkdir -p "$DIR"
  sudo chown "$USER" "$DIR"
  git clone -b "$REF" git@github.com:jonyangx/MiniPiBot.git "$DIR"
fi
log "安装运行时依赖（npm ci --omit=dev）"
( cd "$DIR" && npm ci --omit=dev )
sudo chown -R minipibot:minipibot "$DIR"

# --- 4. 安装服务用户的私有 Pi 运行时 ---
sudo -u minipibot -H env MINIPIBOT_STATE_DIR=/home/minipibot/.minipibot \
  node --experimental-strip-types "$DIR/src/cli.ts" pi update --extensions

# --- 5. systemd 服务 ---
log "安装 systemd unit"
sudo cp "$DIR/deploy/minipibot.service" /etc/systemd/system/minipibot.service
sudo systemctl daemon-reload
sudo systemctl enable --now minipibot

cat <<'EOF'

[install-pi] 部署完成。后续步骤:

  1) 配置凭据（600，勿入库）:
       sudo -u minipibot tee /home/minipibot/.minipibot/.env >/dev/null <<'ENV'
       WECOM_BOT_ID=...
       WECOM_BOT_SECRET=...
       WECOM_NOTIFY_CHATID=...
       # ANTHROPIC_API_KEY=sk-...   # 模型凭据（或 .pi/auth.json）
       ENV
       sudo -u minipibot chmod 600 /home/minipibot/.minipibot/.env
     或用 CLI 配置（模型/通道/任务）:
       sudo -u minipibot node /opt/minipibot/bin/minipibot.js setup --help

  2) 体检并查看日志:
       sudo -u minipibot node /opt/minipibot/bin/minipibot.js doctor
       journalctl -u minipibot -f

  3) 修改配置后重启服务:
       sudo systemctl restart minipibot
EOF
