#!/bin/sh
# worktree 开发便利件薄包装（BRD-032 D1：单一真相源已迁至 scripts/dev.mjs）。
# 用法与环境变量（MINIPIBOT_CHAT_SLOT / MINIPIBOT_DEPS_CHECKOUT）及退出码契约与历史完全一致。
set -eu
exec node "$(cd "$(dirname "$0")" && pwd)/dev.mjs" "$@"
