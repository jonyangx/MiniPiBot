#!/bin/sh
# worktree 开发便利件：deps 引导（参考 Hermes Agent worktree-ui-dev 模式）。
#
# 主 checkout = 唯一 deps checkout（唯一真正 npm install 的地方）；其余 worktree 借用其
# node_modules——每次运行比对 package-lock.json：逐字节一致才借（符号链接）；不一致
# （分支改了依赖）降级本地一次性 npm ci——绝不静默跑在过期包上，也绝不穿透符号链接
# 写进 deps checkout。已存在的真实 node_modules 一律不动（存量 worktree 行为不变）。
#
# 可独立运行：worktree 里 `scripts/dev-deps.sh && npm test`（测试自带 MINIPIBOT_TEST_SDK=1，
# SDK 走 repo node_modules 回退，无需 pi install）。
# 退出码：0 成功；1 运营类错误；2 配置/引导类提示。
# 环境变量：MINIPIBOT_DEPS_CHECKOUT 覆盖 deps checkout（缺省 = git worktree list 主 checkout）。
set -eu

# 仓库根：git 优先，回退脚本父目录。
R="$(git rev-parse --show-toplevel 2>/dev/null || { cd "$(dirname "$0")/.." && pwd; })"
[ -f "$R/package.json" ] && [ -d "$R/src" ] || {
	echo "dev-deps: $R 不是 MiniPiBot 检出（缺 package.json/src）" >&2
	exit 2
}
[ -f "$R/package-lock.json" ] || {
	echo "dev-deps: $R 缺 package-lock.json，请直接运行: npm install" >&2
	exit 2
}

NM="$R/node_modules"

# deps checkout：env 优先；否则 git worktree list --porcelain 首个条目（主 checkout）。
D="${MINIPIBOT_DEPS_CHECKOUT:-}"
if [ -z "$D" ]; then
	D="$(git -C "$R" worktree list --porcelain 2>/dev/null | sed -n 's/^worktree //p' | head -n 1 || true)"
fi
D="${D%/}"

# 主 checkout 自身（R==D 或 D 解析不到）：只保证本地 node_modules 存在，不做借用。
if [ -z "$D" ] || [ "$R" = "$D" ]; then
	if [ -d "$NM/" ]; then
		exit 0
	fi
	echo "dev-deps: $R 缺 node_modules，请先运行: npm install" >&2
	exit 2
fi

mpb_locks_match() {
	# $1 $2 = 两个 checkout 根；package-lock.json 逐字节一致才返回 0。
	[ -f "$1/package-lock.json" ] && [ -f "$2/package-lock.json" ] &&
		cmp -s "$1/package-lock.json" "$2/package-lock.json"
}

mpb_missing_branch() {
	# 缺失/摘链后的统一出路：D 已安装且锁一致 → 链接借用；否则本地一次性 npm ci。
	if [ -d "$D/node_modules/" ] && mpb_locks_match "$R" "$D"; then
		ln -s "$D/node_modules" "$NM"
		echo "dev-deps: 借用 $D 的 node_modules（锁一致）"
	else
		echo "dev-deps: 无法借用 ${D}（锁不一致或未安装依赖），本 worktree 一次性本地安装（npm ci）…"
		(cd "$R" && npm ci --no-fund --no-audit)
	fi
}

# 守卫矩阵——分支序固定：[ -L ] → [ -d ] → [ -e ]（-d 对符号链接为真，顺序不能反）。
if [ -L "$NM" ]; then
	# 有效性对照【链接自身目标根】（手工链接可能指向别处），相对目标按 R 归一。
	MPB_TROOT="$(cd "$R" && cd "$(dirname "$(readlink "$NM")")" 2>/dev/null && pwd)" || MPB_TROOT=""
	if [ -n "$MPB_TROOT" ] && [ -d "$NM/" ] && mpb_locks_match "$R" "$MPB_TROOT"; then
		echo "dev-deps: 借用 $MPB_TROOT 的 node_modules（锁一致）"
		exit 0
	fi
	# 失效/悬空/指向过期检出：摘链，走缺失分支（与 deps checkout 锁一致则重链到 D）。
	rm -f "$NM"
	mpb_missing_branch
	exit 0
fi

if [ -d "$NM" ]; then
	exit 0 # 真实目录：原样使用。
fi

if [ -e "$NM" ]; then
	echo "dev-deps: $NM 既非目录亦非符号链接，请手动处理后重试" >&2
	exit 1
fi

# 缺失。
if [ ! -d "$D/node_modules/" ]; then
	echo "dev-deps: deps checkout $D 尚未安装依赖，请先在该目录运行: npm install" >&2
	exit 1
fi
mpb_missing_branch
