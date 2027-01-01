#!/usr/bin/env bash
# MiniPiBot 树莓派一键部署脚本（源码方式，Pi 4 / Pi OS 64 位 aarch64）。
#
# 用法:
#   bash scripts/install-pi.sh [--ref main] [--dir /opt/minipibot] [--git-url URL] [--skip-node]
#
# 行为:
#   1. 检查 aarch64 + systemd
#   2. Node 24 LTS（NodeSource apt；已装且 >=22.19 则跳过，--skip-node 强制跳过）
#   3. 创建系统用户 minipibot（服务运行身份）与部署目录
#   4. git clone + npm ci --omit=dev（运行时依赖，devDeps 仅类型检查用）
#   5. 安装 systemd unit 并 enable --now
#
# 完成后按输出提示配置凭据（~/.minipibot/.env）。
# 二进制方式部署见 docs/INSTALL.md。
set -euo pipefail

REF="main"
DIR="/opt/minipibot"
SKIP_NODE=0
GIT_URL=""
while [[ $# -gt 0 ]]; do
  case "$1" in
    --ref|--dir|--git-url)
      if [[ -z "${2:-}" ]]; then echo "缺少 $1 的值" >&2; exit 2; fi
      case "$1" in
        --ref) REF="$2" ;;
        --dir) DIR="$2" ;;
        --git-url) GIT_URL="$2" ;;
      esac
      shift 2 ;;
    --skip-node) SKIP_NODE=1; shift ;;
    *) echo "未知参数: $1" >&2; exit 1 ;;
  esac
done

log() { echo "[install-pi] $*"; }

[[ "$(uname -m)" == "aarch64" ]] || log "警告: 架构为 $(uname -m)，本脚本面向 aarch64（Pi 4 64 位）继续"
command -v systemctl >/dev/null 2>&1 || { echo "需要 systemd" >&2; exit 1; }
command -v git >/dev/null 2>&1 || { echo "缺少 git: sudo apt-get install -y git" >&2; exit 1; }
git check-ref-format "refs/heads/$REF" || { echo "无效的 Git 分支: $REF" >&2; exit 2; }
DIR="$(realpath -m -- "$DIR")"
if [[ "$DIR" == / || "$DIR" == *$'\n'* || "$DIR" == *$'\r'* || "$DIR" == *'\' || "$DIR" == *[[:space:]] ]]; then
  echo "无法将此部署路径写入 systemd 单元: $DIR" >&2
  exit 2
fi

# --- 1. Node 24 LTS（Pi OS 自带 apt Node 太旧；nvm 不适合系统服务） ---
node_supported() {
  command -v node >/dev/null 2>&1 &&
    node -e 'const [major, minor] = process.versions.node.split(".").map(Number); process.exit(major > 22 || (major === 22 && minor >= 19) ? 0 : 1);'
}
if [[ "$SKIP_NODE" == "1" ]]; then
  log "跳过 Node 安装（--skip-node）"
elif ! node_supported; then
  log "安装 NodeSource 24 LTS"
  curl -fsSL https://deb.nodesource.com/setup_24.x | sudo -E bash -
  sudo apt-get install -y nodejs
fi
node_supported || { echo "需要系统用户可执行的 Node.js 22.19 或更高版本" >&2; exit 1; }
NODE_BIN="$(command -v node)"
log "Node 已就绪: $("$NODE_BIN" --version)"

# --- 2. 系统用户（服务运行身份，home 即状态目录所在） ---
if ! id minipibot >/dev/null 2>&1; then
  log "创建系统用户 minipibot"
  sudo useradd -r -m -d /home/minipibot -s /usr/sbin/nologin minipibot
fi
service_command() (
  cd /
  sudo -u minipibot -H env GIT_TERMINAL_PROMPT=0 "$@" </dev/null
)
check_origin() {
  if ! service_command git "$@" >/dev/null 2>&1; then
    echo "服务用户无法读取目标分支 ${REF}。请传入 --git-url，或为 /home/minipibot/.ssh 配置只读部署密钥和已验证的 known_hosts。" >&2
    exit 1
  fi
}

# --- 3. 拉取代码与依赖 ---
if [[ -d "$DIR/.git" ]]; then
  log "已存在仓库，更新到 origin/$REF"
  sudo chown -R minipibot:minipibot "$DIR"
  git_status="$(service_command git -C "$DIR" status --porcelain)"
  if [[ -n "$git_status" ]]; then
    echo "工作树有未提交改动，停止安装。" >&2
    exit 1
  fi
  check_origin -C "$DIR" ls-remote --exit-code --refs -- "${GIT_URL:-origin}" "refs/heads/$REF"
  if [[ -n "$GIT_URL" ]]; then service_command git -C "$DIR" remote set-url origin "$GIT_URL"; fi
  service_command git -C "$DIR" fetch origin "+refs/heads/$REF:refs/remotes/origin/$REF"
  service_command git -C "$DIR" reset --keep "refs/remotes/origin/$REF"
else
  GIT_URL="${GIT_URL:-https://github.com/jonyangx/MiniPiBot.git}"
  check_origin ls-remote --exit-code --refs -- "$GIT_URL" "refs/heads/$REF"
  log "克隆仓库到 ${DIR}（branch: ${REF}）"
  sudo mkdir -p "$DIR"
  sudo chown minipibot:minipibot "$DIR"
  service_command git clone --branch "$REF" -- "$GIT_URL" "$DIR"
fi
log "安装运行时依赖（npm ci --omit=dev）"
service_command sh -c 'cd "$1" && npm ci --omit=dev' minipibot-install "$DIR"

# --- 4. 安装服务用户的私有 Pi 运行时 ---
service_command env MINIPIBOT_STATE_DIR=/home/minipibot/.minipibot MINIPIBOT_REPO_DIR="$DIR" \
  "$NODE_BIN" --experimental-strip-types "$DIR/src/cli/index.ts" pi update --extensions

# --- 5. systemd 服务 ---
log "安装 systemd unit"
unit_file="$(mktemp)"
trap 'rm -f "$unit_file"' EXIT
"$NODE_BIN" --input-type=module - "$DIR" "$REF" "$NODE_BIN" > "$unit_file" <<'NODE'
import fs from "node:fs";
import path from "node:path";
const [dir, ref, node] = process.argv.slice(2);
const specifiers = (value) => value.replaceAll("%", "%%");
const word = (value) => JSON.stringify(specifiers(value));
const unit = fs.readFileSync(path.join(dir, "deploy", "minipibot.service"), "utf8");
process.stdout.write(unit
  .replace(/^WorkingDirectory=.*$/m, () => `WorkingDirectory=${specifiers(dir)}`)
  .replace(/^ExecStart=\/usr\/bin\/node(?= )/m, () => `ExecStart=${word(node)}`)
  .replace(/^ExecStartPost=\/opt\/minipibot\/scripts\/boot-guard\.sh$/m, () => `ExecStartPost=${word(path.join(dir, "scripts", "boot-guard.sh"))}`)
  .replace(/^ReadWritePaths=\/opt\/minipibot$/m, () => `ReadWritePaths=${word(dir)}`)
  .replace(/^Environment=MINIPIBOT_REPO_DIR=\/opt\/minipibot$/m, () => `Environment=${word(`MINIPIBOT_REPO_DIR=${dir}`)}`)
  .replace(/^Environment=MINIPIBOT_STATE_DIR=.*$/m, (line) => `${line}\nEnvironment=${word(`MINIPIBOT_UPDATE_REF=${ref}`)}`));
NODE
sudo install -m 0644 "$unit_file" /etc/systemd/system/minipibot.service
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
       在部署目录运行 sudo -u minipibot -H node bin/minipibot.js setup --help

  2) 体检并查看日志:
       在部署目录运行 sudo -u minipibot -H node bin/minipibot.js doctor
       journalctl -u minipibot -f

  3) 修改配置后重启服务:
       sudo systemctl restart minipibot
EOF
