#!/usr/bin/env bash
# reflect-digest.sh — BRD 闭环第 1 步：只读采集 + 机械摘要
# 用法: scripts/reflect-digest.sh [YYYY-MM-DD]
# 不修改仓库、不调用 LLM；输出 docs/brd/_digest/<date>.md
set -u
R="$(cd "$(dirname "${BASH_SOURCE[0]}")/.." && pwd)"
DATE="${1:-$(date +%F)}"
OUT="$R/docs/brd/_digest/$DATE.md"
STATE="${MINIPIBOT_STATE_DIR:-$HOME/.minipibot}"
LOG="$STATE/logs/minipibot.log"
LEDGER="$STATE/evolution.jsonl"
HOURS=24

mkdir -p "$R/docs/brd/_digest"
{
  echo "# 反思采集 $DATE"
  echo
  echo "> 机器生成，只读采集。人工/LLM 反思在会话中进行，本文件是证据底座。"
  echo "> 生成时间: $(date '+%F %T %Z')  仓库: $R"
  echo

  echo "## 1. 日志错误聚合（近 ${HOURS}h）"
  echo
  if [ -r "$LOG" ]; then
    echo '```'
    echo "总行数: $(wc -l < "$LOG")"
    echo "按级别:"
    grep -oE '\[(error|warn|info|debug)\]' "$LOG" 2>/dev/null | sort | uniq -c | sort -rn || echo "  (无量级标记)"
    echo
    echo "Top 错误消息（去掉时间戳/ID 后归并）:"
    grep -iE 'error|failed|失败|timeout|超时|ECONN|abort' "$LOG" 2>/dev/null \
      | sed -E 's/^[0-9T:.Z -]+//; s/[0-9a-f]{8}-[0-9a-f-]{27,}/<uuid>/g; s/[0-9]{4,}/<n>/g' \
      | sort | uniq -c | sort -rn | head -15
    echo '```'
  else
    echo "_日志不可读: ${LOG}"
  fi
  echo

  echo "## 2. 进化账本事件"
  echo
  if [ -r "$LEDGER" ]; then
    echo '```'
    echo "总事件: $(wc -l < "$LEDGER")"
    if command -v node >/dev/null 2>&1; then
      node -e '
        const fs=require("fs");
        const lines=fs.readFileSync(process.argv[1],"utf8").split("\n").filter(Boolean);
        const by={};
        for(const l of lines){try{const o=JSON.parse(l);const k=o.kind||o.type||"?";by[k]=(by[k]||0)+1;}catch{}}
        for(const [k,v] of Object.entries(by).sort((a,b)=>b[1]-a[1]))console.log(`  ${k}: ${v}`);
        console.log("\n最近 8 条:");
        for(const l of lines.slice(-8)){try{const o=JSON.parse(l);console.log("  "+JSON.stringify(o).slice(0,220));}catch{console.log("  "+l.slice(0,220));}}
      ' "$LEDGER" 2>&1
    fi
    echo '```'
  else
    echo "_账本不存在: ${LEDGER}"
  fi
  echo

  echo "## 3. Git 状态"
  echo
  echo '```'
  echo "分支: $(git -C "$R" rev-parse --abbrev-ref HEAD 2>&1)"
  echo "HEAD: $(git -C "$R" log --oneline -1 2>&1)"
  echo
  echo "未提交变更:"
  git -C "$R" status --short 2>&1 | head -40
  echo
  echo "未推送提交:"
  git -C "$R" log --oneline @{u}.. 2>/dev/null | head -10 || echo "  (无上游或无未推送)"
  echo
  echo "近 24h 提交:"
  git -C "$R" log --since="24 hours ago" --oneline 2>&1 | head -10 || true
  echo '```'
  echo

  echo "## 4. 记忆/人格文件变更（近 ${HOURS}h）"
  echo
  echo '```'
  find "$STATE/memories" "$STATE/SOUL.md" -newermt "-${HOURS} hours" -type f 2>/dev/null | head -20 || true
  echo '--- 待采纳 skill 提案 ---'
  if [ -r "$STATE/skill-proposals.json" ]; then
    node -e 'try{const j=JSON.parse(require("fs").readFileSync(process.argv[1],"utf8"));const k=Object.keys(j.proposals||j||{});console.log("proposals keys:",k.length);console.log(k.slice(0,10).join("\n"));}catch(e){console.log("(parse fail)")}' "$STATE/skill-proposals.json" 2>&1
  fi
  echo '```'
  echo

  echo "## 5. 代码健康信号"
  echo
  echo '```'
  echo "TODO/FIXME/HACK 计数:"
  grep -rnE '\b(TODO|FIXME|HACK|XXX)\b' --include=*.ts src tools test 2>/dev/null | wc -l
  echo
  echo "按文件 top:"
  grep -rlE '\b(TODO|FIXME|HACK)\b' --include=*.ts src tools 2>/dev/null | head -10
  echo
  echo "BRD 在途:"
  ls -1 "$R/docs/brd"/BRD-*.md 2>/dev/null | head -10 || echo "  (无)"
  echo '```'
  echo

  echo "## 6. 反思提示（给 LLM 的输入清单）"
  echo
  echo "- 上面有没有**反复出现**的错误模式？（同一消息出现≥3次）"
  echo "- 有没有**未提交变更**长期滞留？（git status 与上次 digest 对比）"
  echo "- 有没有**在途 BRD 卡住**无人推进？"
  echo "- 有没有**用户纠正**未被沉淀为规则？"
  echo "- 有没有**能力缺口**可以从日志里的"做不到"推断？"
} > "$OUT.tmp"
mv "$OUT.tmp" "$OUT"
echo "digest -> $OUT"
