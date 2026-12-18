#!/usr/bin/env bash
# reflect-brd-new.sh — 从 BRD 模板新建一份草稿并登记到 INDEX.md
# 用法: scripts/reflect-brd-new.sh <slug> [标题] [优先级]
set -u
R="$(cd "$(dirname "${BASH_SOURCE[0]}")/.." && pwd)"
SLUG="${1:?slug required (lowercase-a-z-0-9-dash)}"
TITLE="${2:-$SLUG}"
PRIO="${3:-P1}"
DATE="$(date +%F)"
ID="BRD-$(date +%Y%m%d)-$SLUG"
F="$R/docs/brd/$ID.md"
if [ -e "$F" ]; then echo "exists: $F" >&2; exit 1; fi
sed -e "s/BRD-YYYYMMDD-slug/$ID/" -e "s/提出的标题|$TITLE/" \
    -e "s/YYYY-MM-DD/$DATE/" -e "s/优先级\*\*：P0 \/ P1 \/ P2/优先级**：$PRIO/" \
    "$R/docs/brd/TEMPLATE.md" | sed "1s/.*/# $ID — $TITLE/" > "$F"
printf '| %s | %s | draft | %s | %s |\n' "$ID" "$TITLE" "$DATE" "$PRIO" >> "$R/docs/brd/INDEX.md"
echo "created: $F"
