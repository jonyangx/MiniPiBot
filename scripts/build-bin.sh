#!/usr/bin/env bash
# BRD-013 R7：薄包装——构建逻辑已迁 Node（build-bin.mjs，Windows/macOS 无 /bin/sh 可用）。
# 用法不变: npm run build:bin [-- --target=bun-linux-x64]
set -euo pipefail
ROOT="$(cd "$(dirname "${BASH_SOURCE[0]}")/.." && pwd)"
exec node "$ROOT/scripts/build-bin.mjs" "$@"
