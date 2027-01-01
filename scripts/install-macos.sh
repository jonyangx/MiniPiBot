#!/usr/bin/env bash
# MiniPiBot macOS 一键部署脚本（Tier 2：Mac mini 常驻 + 开发，launchd 托管）。
#
# 用法:
#   bash scripts/install-macos.sh [--ref main] [--dir ~/minipibot]
#
# 行为:
#   1. 检查 macOS 14+（Apple 芯片优先）
#   2. Node 24 LTS（Homebrew；已装且 >=22.19 则跳过）
#   3. git clone + npm ci --omit=dev + 安装私有 Pi 运行时
#   4. `minipibot service install`（launchd LaunchAgent：RunAtLoad + KeepAlive 崩溃自拉起）
#
# 完成后按输出提示配置凭据（~/.minipibot/.env）。
# 沙箱说明：macOS 无 bwrap——编码执行面为 gate-only（审批卡会标注「本机无沙箱兜底」）；
# /status Platform 行与 doctor 均呈现实际能力。
set -euo pipefail

REF="main"
DIR="$HOME/minipibot"
while [[ $# -gt 0 ]]; do
  case "$1" in
    --ref) REF="$2"; shift 2 ;;
    --dir) DIR="$2"; shift 2 ;;
    *) echo "未知参数: $1" >&2; exit 1 ;;
  esac
done

log() { echo "[install-macos] $*"; }

MACOS_MAJOR="$(sw_vers -productVersion | cut -d. -f1)"
[[ "$MACOS_MAJOR" -ge 14 ]] || log "警告: macOS $(sw_vers -productVersion) < 14，未承诺级别（Tier 2 要求 macOS 14+）"
command -v git >/dev/null 2>&1 || { echo "缺少 git: xcode-select --install" >&2; exit 1; }

# --- 1. Node 24 LTS（Homebrew；nvm 不适合 launchd 常驻） ---
# F3（BRD-047）：对齐 install-pi.sh 的 minor 校验（major > 22 || major == 22 && minor >= 19）——
# 只查 major 会把缺 22.19+ 修复的 22.0–22.18 误判就绪（22.6 以下无 --experimental-strip-types，
# 装完即启动失败）。字段化数值比较，不依赖 sort -V（macOS BSD sort 无 -V）。
node_ready() {
  command -v node >/dev/null 2>&1 || return 1
  local ver major minor
  ver="$(node -p 'process.versions.node' 2>/dev/null)" || return 1
  major="${ver%%.*}"
  minor="${ver#*.}"; minor="${minor%%.*}"
  case "$major" in ''|*[!0-9]*) return 1 ;; esac
  case "$minor" in ''|*[!0-9]*) return 1 ;; esac
  [ "$major" -gt 22 ] && return 0
  [ "$major" -eq 22 ] && [ "$minor" -ge 19 ]
}
if node_ready; then
  log "Node 已就绪: $(node --version)"
elif command -v brew >/dev/null 2>&1; then
  log "经 Homebrew 安装 Node 24 LTS"
  brew install node@24 || brew install node
else
  echo "Node >= 22.19.0 未就绪（当前: $(command -v node >/dev/null 2>&1 && node --version || echo '未安装')），且缺少 Homebrew——请先安装 Homebrew: https://brew.sh 或升级 Node" >&2
  exit 1
fi
node --version

# --- 2. 源码 ---
if [[ -d "$DIR/.git" ]]; then
  # F4（BRD-047）：更新既有仓库前先查脏树（对齐 install-pi.sh 口径：porcelain 非空即拒绝、
  # 不自动 stash），避免 reset --hard 静默丢弃现场改动（排障补丁、误提交到工作区的配置）。
  git_status="$(git -C "$DIR" status --porcelain)"
  if [[ -n "$git_status" ]]; then
    echo "工作树有未提交改动，停止安装。" >&2
    exit 1
  fi
  log "更新既有仓库 ${DIR}（fetch + reset --hard origin/${REF}）"
  git -C "$DIR" fetch origin "$REF"
  git -C "$DIR" reset --hard "origin/$REF"
else
  log "克隆仓库到 $DIR"
  git clone --depth 1 -b "$REF" git@github.com:jonyangx/MiniPiBot.git "$DIR"
fi
cd "$DIR"
log "安装依赖（npm ci --omit=dev）"
npm ci --omit=dev --no-audit --no-fund
node --experimental-strip-types src/cli/index.ts pi update --extensions

# --- 3. launchd 常驻 ---
log "注册 LaunchAgent（minipibot service install）"
node --experimental-strip-types src/cli/index.ts service install

cat <<EOF

[install-macos] 完成。下一步：
  1. 配置凭据:   ~/.minipibot/.env（WECOM_BOT_ID / WECOM_BOT_SECRET / ANTHROPIC_API_KEY 等）
  2. 启动服务:   minipibot service start
  3. 体检:       minipibot doctor
  日志: ~/.minipibot/logs/ 与 launchd.out.log / launchd.err.log
EOF
