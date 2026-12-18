#!/bin/sh
# 构建独立产物并部署到 ~/.minipibot/bin/（BRD-032 D1 薄包装：单一真相源已迁至 scripts/build.mjs）。
# 注意：替换正在运行的二进制前请先执行 ~/.minipibot/bin/stop.sh。
# 用法: sh scripts/build.sh
set -eu
exec node "$(cd "$(dirname "$0")" && pwd)/build.mjs" "$@"
