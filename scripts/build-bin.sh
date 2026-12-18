#!/usr/bin/env bash
# BRD-013 R7：薄包装——构建逻辑已迁 Node（build-bin.mjs，Windows/macOS 无 /bin/sh 可用）。
# 用法: npm run build:bin [-- --outfile=dist/minipibot]（产物为全平台单一 JS 文件，无交叉编译）
set -euo pipefail
ROOT="$(cd "$(dirname "${BASH_SOURCE[0]}")/.." && pwd)"
exec node "$ROOT/scripts/build-bin.mjs" "$@"
