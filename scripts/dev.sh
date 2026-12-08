#!/bin/sh
# worktree 开发便利件：deps 引导 → 槽位隔离 → Pi 运行时确保 → 启动 CLI。
#
# 用法: scripts/dev.sh [minipibot 参数…]        # 无参数 = chat
#   MINIPIBOT_CHAT_SLOT=n    并行实例隔离：状态目录切到 ~/.minipibot-slot-n（会话/记忆/配置
#                            完全独立；.env 首次自动从 ~/.minipibot/.env 播种）。显式
#                            MINIPIBOT_STATE_DIR / --state-dir 时槽位不接管。
#   MINIPIBOT_DEPS_CHECKOUT  覆盖 deps checkout（缺省 = git worktree list 主 checkout）。
# 退出码：跟随 CLI；参数/配置错误为 2（对齐 CLI 退出码契约）。
set -eu

R="$(git rev-parse --show-toplevel 2>/dev/null || { cd "$(dirname "$0")/.." && pwd; })"

# 1) deps 引导（矩阵逻辑单源：dev-deps.sh 可独立运行，如 `scripts/dev-deps.sh && npm test`）。
sh "$R/scripts/dev-deps.sh"

# 2) 槽位隔离（并行 chat 默认共享 ~/.minipibot 会互串会话/记忆——chatKey 同为 local:u:<用户名>）。
MPB_SLOT="${MINIPIBOT_CHAT_SLOT:-}"
if [ -n "$MPB_SLOT" ]; then
	case "$MPB_SLOT" in
	*[!0-9]*)
		echo "dev: MINIPIBOT_CHAT_SLOT 必须为纯数字（收到: ${MPB_SLOT}）" >&2
		exit 2
		;;
	esac
	MPB_EXPLICIT=0
	[ -n "${MINIPIBOT_STATE_DIR:-}" ] && MPB_EXPLICIT=1
	for MPB_ARG in "$@"; do
		case "$MPB_ARG" in
		--state-dir | --state-dir=*) MPB_EXPLICIT=1 ;;
		esac
	done
	if [ "$MPB_EXPLICIT" -eq 1 ]; then
		echo "dev: 检测到显式状态目录，槽位 $MPB_SLOT 本次不生效"
	else
		export MINIPIBOT_STATE_DIR="$HOME/.minipibot-slot-$MPB_SLOT"
		mkdir -p "$MINIPIBOT_STATE_DIR"
		if [ -f "$HOME/.minipibot/.env" ] && [ ! -f "$MINIPIBOT_STATE_DIR/.env" ]; then
			cp "$HOME/.minipibot/.env" "$MINIPIBOT_STATE_DIR/.env"
			chmod 600 "$MINIPIBOT_STATE_DIR/.env"
			echo "dev: 槽位 $MPB_SLOT 已从 ~/.minipibot/.env 播种 .env"
		fi
		echo "dev: 槽位 $MPB_SLOT → ${MINIPIBOT_STATE_DIR}（会话/记忆/配置独立）"
	fi
fi

# 3) 缺省命令 chat。
if [ $# -eq 0 ]; then
	set -- chat
fi

# 4) Pi 运行时确保——仅对加载 SDK 的命令触发（SDK 从 <stateDir>/runtime/current 加载，
#    缺失时 CLI 自身会报「请先运行 minipibot pi install」；--help/doctor/status 等轻命令
#    永不触发网络安装，保持即时）。
MPB_STATE_DIR="${MINIPIBOT_STATE_DIR:-$HOME/.minipibot}"
MPB_NEED_RUNTIME=0
case "$1" in
chat | ask | run | start) MPB_NEED_RUNTIME=1 ;;
job) [ "${2:-}" = "run" ] && MPB_NEED_RUNTIME=1 ;;
esac
if [ "$MPB_NEED_RUNTIME" -eq 1 ] && [ ! -e "$MPB_STATE_DIR/runtime/current" ]; then
	echo "dev: $MPB_STATE_DIR 缺 Pi 运行时，自动执行 pi install（每状态目录一次性）…"
	(cd "$R" && node bin/minipibot.js pi install)
fi

# 5) 启动（bin shim 按自身位置解析 src/ → 在 worktree 里跑即跑 worktree 代码）。
cd "$R"
exec node bin/minipibot.js "$@"
