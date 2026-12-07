#!/bin/sh
# 构建独立二进制并部署到 ~/.minipibot/bin/minipibot。
# 注意：替换正在运行的二进制前请先执行 ~/.minipibot/bin/stop.sh。
# 用法: sh scripts/build.sh
set -eu

repo="$(cd "$(dirname "$0")/.." && pwd)"
bin_dir="$HOME/.minipibot/bin"

cd "$repo"
npm run build:bin
mkdir -p "$bin_dir"
cp dist/minipibot "$bin_dir/minipibot"
printf '[build.sh] 已部署: %s/minipibot\n' "$bin_dir"
