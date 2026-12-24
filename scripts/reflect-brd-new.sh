#!/usr/bin/env bash
# reflect-brd-new.sh — 从 BRD 模板新建一份草稿并登记到 docs/brd/INDEX.md
# 用法: scripts/reflect-brd-new.sh <slug> [标题] [优先级]
#
# F1（BRD-046）修复：
# - set -euo pipefail——任何一步失败即非零退出，不再产出「索引有记录、正文为空」的静默损坏；
# - 正文先算后写：sed 结果进变量并校验非空，成功才创建 $F——失败路径零残留；
# - docs/brd/TEMPLATE.md 缺失时用脚本内置 heredoc 模板兜底（模板入库形态的自足替代）；
# - $TITLE/$PRIO/$ID 做 sed 替换串转义（\ / & 与分隔符 |），标题/优先级不再破坏表达式；
# - 替换统一为一次 sed 的四个互不重叠占位符（slug→ID、提出的标题→标题、日期、优先级），
#   消除旧替换链「先改写 slug 使标题替换落空」的顺序缺陷；
# - 仓库根可经 MINIPIBOT_REFLECT_REPO 覆写（测试 stub 用，与 reflect-digest.sh 同口径）。
set -euo pipefail
R="${MINIPIBOT_REFLECT_REPO:-$(cd "$(dirname "${BASH_SOURCE[0]}")/.." && pwd)}"
SLUG="${1:?slug required (lowercase-a-z-0-9-dash)}"
TITLE="${2:-$SLUG}"
PRIO="${3:-P1}"
TITLE="${TITLE//$'\n'/ }"
PRIO="${PRIO//$'\n'/ }"
if ! [[ "$SLUG" =~ ^[a-z0-9][a-z0-9-]*$ ]]; then
	echo "invalid slug: ${SLUG}（须为小写字母/数字/连字符）" >&2
	exit 1
fi
DATE="$(date +%F)"
ID="BRD-$(date +%Y%m%d)-$SLUG"
F="$R/docs/brd/$ID.md"
INDEX="$R/docs/brd/INDEX.md"
if [ -e "$F" ]; then echo "exists: $F" >&2; exit 1; fi

# sed 替换串转义：\ / | &（replacement 侧元字符），TITLE/PRIO/ID 均经此净化。
sed_escape() { printf '%s' "$1" | sed 's/[\\|&]/\\&/g'; }
E_TITLE="$(sed_escape "$TITLE")"
E_PRIO="$(sed_escape "$PRIO")"
E_ID="$(sed_escape "$ID")"

# 内置兜底模板（TEMPLATE.md 在库时优先用库内版本；占位符与本脚本替换链一一对应）。
BUILTIN_TEMPLATE="$(cat <<'BRD_TEMPLATE_EOF'
# BRD-YYYYMMDD-slug：提出的标题

| 项 | 内容 |
|---|---|
| 项目 | MiniPiBot |
| 状态 | 草案 |
| 日期 | YYYY-MM-DD |
| 优先级 | P0 / P1 / P2 |
| 需求一句话 | （背景 + 要解决什么 + 成功口径） |
| 范围 | （改动面清单） |
| 不做 | （明确排除项） |
| 验收 | （可验证的验收标准） |

## 1. 问题与背景

（现象、触发、证据）

## 2. 方案

（决策点与取舍）

## 3. 实施记录

（实施中回写）
BRD_TEMPLATE_EOF
)"

TEMPLATE="$R/docs/brd/TEMPLATE.md"
if [ -f "$TEMPLATE" ]; then
	TEMPLATE_TEXT="$(cat "$TEMPLATE")"
else
	TEMPLATE_TEXT="$BUILTIN_TEMPLATE"
fi
# 占位符互不重叠、一次 sed 完成——替换顺序不再互相破坏（F1 顺序缺陷）。
BODY="$(printf '%s\n' "$TEMPLATE_TEXT" | sed \
	-e "s|BRD-YYYYMMDD-slug|$E_ID|g" \
	-e "s|提出的标题|$E_TITLE|g" \
	-e "s|YYYY-MM-DD|$DATE|g" \
	-e "s|P0 / P1 / P2|$E_PRIO|g")"
if [ -z "$BODY" ]; then
	echo "template resolved empty（模板缺失或为空），中止且不落盘" >&2
	exit 1
fi

mkdir -p "$R/docs/brd"
printf '%s\n' "$BODY" > "$F"
if [ ! -f "$INDEX" ]; then
	{
		printf '# BRD 索引（scripts/reflect-brd-new.sh 维护）\n\n'
		printf '| 编号 | 主题 | 状态 | 日期 | 优先级 |\n'
		printf '|---|---|---|---|---|\n'
	} > "$INDEX"
fi
printf '| %s | %s | draft | %s | %s |\n' "$ID" "$TITLE" "$DATE" "$PRIO" >> "$INDEX"
echo "created: $F"
