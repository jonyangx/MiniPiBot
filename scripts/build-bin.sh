#!/usr/bin/env bash
# 构建携带 MiniPiBot 应用代码的单文件启动器。Pi SDK 在目标机由 Node 从私有目录加载。
# 用法: npm run build:bin [-- --target=bun-linux-x64]  (交叉编译目标见 bun build --help)
set -euo pipefail

ROOT="$(cd "$(dirname "${BASH_SOURCE[0]}")/.." && pwd)"
cd "$ROOT"

if ! command -v bun >/dev/null 2>&1; then
  echo "[build:bin] 需要 bun（>=1.2）: https://bun.sh" >&2
  exit 1
fi

# 解析构建参数（构建脚本入口 src/cli/bin-entry.ts 使用无守卫的 main()）
EXTRA_ARGS=()
OUT="dist/minipibot"
for arg in "$@"; do
  if [[ "$arg" == --outfile=* ]]; then
    OUT="${arg#--outfile=}"
  elif [[ "$arg" == --target=* ]] || [[ "$arg" == --compile-executable-path=* ]]; then
    EXTRA_ARGS+=("$arg")
  fi
done

mkdir -p "$(dirname "$OUT")"
BUILD_DIR="$(mktemp -d)"
trap 'rm -rf "$BUILD_DIR"' EXIT
FETCH_URL_SKILL_JSON="$(node -p 'JSON.stringify(require("node:fs").readFileSync("skills/fetch-url/SKILL.md", "utf8"))')"
bun build src/cli/bin-entry.ts --target=node --format=esm --outfile="$BUILD_DIR/app.mjs" \
  --define "MINIPIBOT_FETCH_URL_SKILL=$FETCH_URL_SKILL_JSON"
cp scripts/bin-launcher.mjs "$BUILD_DIR/launcher.mjs"
bun build "$BUILD_DIR/launcher.mjs" \
  --compile \
  --target=bun \
  --outfile="$OUT" \
  ${EXTRA_ARGS[@]+"${EXTRA_ARGS[@]}"}

# macOS 对未签名新二进制会 SIGKILL（exit 137）—— ad-hoc 签名即可，无需开发者证书。
if [[ "$(uname -s)" == "Darwin" ]] && command -v codesign >/dev/null 2>&1; then
  codesign -s - "$OUT" >/dev/null 2>&1 || echo "[build:bin] codesign 失败，运行时可能需手动: codesign -s - $OUT" >&2
fi

echo "[build:bin] 已生成 $OUT ($(du -h "$OUT" | cut -f1))"
