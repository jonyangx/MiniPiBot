#!/bin/sh
# worktree 开发便利件：deps 引导薄包装（BRD-032 D1：单一真相源已迁至 scripts/dev-deps.mjs）。
# 用法与环境变量（MINIPIBOT_DEPS_CHECKOUT）及退出码（0/1/2）与历史完全一致。
set -eu
exec node "$(cd "$(dirname "$0")" && pwd)/dev-deps.mjs" "$@"
