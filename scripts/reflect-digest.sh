#!/usr/bin/env bash
# reflect-digest.sh — BRD 闭环第 1 步：只读采集 + 反思素材追加
# 用法: scripts/reflect-digest.sh [YYYY-MM-DD]
# 只读采集（日志错误/进化账本/git 状态/记忆变更/管线摩擦信号），不调用 LLM、不写仓库；
# 当天对 MiniPiBot 有用的素材按天分节追加到 <stateDir>/lessons.md：
#   - 每节 "## YYYY-MM-DD" + 素材条目，每天最多一节（同一天重跑幂等，不重复追加）
#   - 无有用素材则不追加（文件保持干净）；文件不存在则创建
#   - 状态目录不可写/追加失败只告警不失败（定时任务恒退 0）
# 仓库路径可用 MINIPIBOT_REFLECT_REPO 覆盖（测试与多仓库部署用），默认取脚本所在仓库。
set -u
R="${MINIPIBOT_REFLECT_REPO:-$(cd "$(dirname "${BASH_SOURCE[0]}")/.." && pwd)}"
DATE="${1:-$(date +%F)}"
STATE="${MINIPIBOT_STATE_DIR:-$HOME/.minipibot}"
OUT="$STATE/lessons.md"
LOG="$STATE/logs/minipibot.log"
LEDGER="$STATE/evolution.jsonl"
HOURS=24

# 容错：状态目录不可用 → 告警 + 退 0，不让 systemd oneshot 判失败
if [ ! -d "$STATE" ]; then
  echo "warn: 状态目录不存在，跳过反思采集: $STATE" >&2
  exit 0
fi
if [ ! -w "$STATE" ]; then
  echo "warn: 状态目录不可写，跳过反思采集: $STATE" >&2
  exit 0
fi

MATERIAL="$(mktemp "$STATE/.lessons-material.XXXXXX" 2>/dev/null)" || {
  echo "warn: 无法在状态目录创建临时文件，跳过反思采集: $STATE" >&2
  exit 0
}
trap 'rm -f "$MATERIAL"' EXIT

# ---- 素材条目：各自只在有内容时写入 MATERIAL；空 MATERIAL = 当天无素材，不追加 ----

# F7（BRD-048）：SECRET 打码层——与 src/chat/memory-history.ts:26 的 SECRET 正则同家族口径
# （该正则不导出，shell 侧按家族对齐实现，POSIX ERE 形态）：
#   ① 私钥块（BEGIN..END 范围地址，源正则 [A-Z ]* 本就只认大写）整行打码——src 侧整块
#      [\s\S]* 打码的逐行形态，截断块（只有 BEGIN 无 END）同样持续打码到文件尾，fail-safe 同向；
#   ② 知名 token 形态（sk-* / AKIA* / gh[pousr]_* / github_pat_* / xox[baprs]-*）整体打码；
#   ③ Bearer <token> → 打码 token；
#   ④ key=value / key: value（api key / client secret / token / password / passwd / secret /
#      credential，大小写变体经 [..] 折叠）→ 保留键名打码值。src 侧为整段替换〔已屏蔽〕，
#      shell 侧刻意保留键名（打码后仍保留聚合可读性：同型不同值聚合为一行）。
# 占位符与 src 侧一致（〔已屏蔽〕）。必须在数字归一化之前跑——全数字 secret 若先过
# [0-9]{4,} 归一会被洗成 <n>（键值关联仍泄漏）；先打码直接断链。
# 打码在 sort|uniq 之前做——同型不同值聚合为一行，聚合可读性不降反升。
SECRET_MASK_SED='/-----BEGIN [A-Z ]*PRIVATE KEY-----/,/-----END [A-Z ]*PRIVATE KEY-----/s/.+/〔已屏蔽〕/
s/(sk-[A-Za-z0-9_-]{8,}|AKIA[A-Z0-9]{16}|gh[pousr]_[A-Za-z0-9_]{16,}|github_pat_[A-Za-z0-9_]{16,}|xox[baprs]-[A-Za-z0-9_-]{10,})/〔已屏蔽〕/g
s|([bB][eE][aA][rR][eE][rR])[[:space:]]+([A-Za-z0-9._~+/=-]+)|\1 〔已屏蔽〕|g
s/([aA][pP][iI][-_]?[kK][eE][yY]|[cC][lL][iI][eE][nN][tT][-_]?[sS][eE][cC][rR][eE][tT]|[tT][oO][kK][eE][nN]|[pP][aA][sS][sS][wW][oO][rR][dD]|[pP][aA][sS][sS][wW][dD]|[sS][eE][cC][rR][eE][tT]|[cC][rR][eE][dD][eE][nN][tT][iI][aA][lL])(["'\'']?[[:space:]]*[:=][[:space:]]*)("[^"]*"|'\''[^'\'']*'\''|[^[:space:]]+)/\1\2〔已屏蔽〕/g'

# 1. 日志错误/告警聚合（重复模式 → 可反思的失败信号）
if [ -r "$LOG" ] && [ -s "$LOG" ]; then
  COUNT="$(grep -icE 'error|failed|失败|timeout|超时|ECONN|abort' "$LOG" 2>/dev/null || true)"
  TOP="$(grep -iE 'error|failed|失败|timeout|超时|ECONN|abort' "$LOG" 2>/dev/null \
    | sed -E "$SECRET_MASK_SED" \
    | sed -E 's/^[0-9T:.Z -]+//; s/[0-9a-f]{8}-[0-9a-f-]{27,}/<uuid>/g; s/[0-9]{4,}/<n>/g' \
    | sort | uniq -c | sort -rn | head -10)"
  if [ -n "$TOP" ]; then
    {
      echo "- 日志错误/告警聚合：共 ${COUNT} 条（error/failed/timeout/abort 等；敏感值已打码），Top 模式："
      printf '%s\n' "$TOP" | while read -r c rest; do echo "  - ${c}× ${rest}"; done
      echo
    } >> "$MATERIAL"
  fi
fi

# 2. 进化账本事件（自进化活动：纠错/采纳/承诺等）
if [ -r "$LEDGER" ] && [ -s "$LEDGER" ]; then
  TOTAL="$(wc -l < "$LEDGER")"
  {
    echo "- 进化账本事件：共 ${TOTAL} 条；最近："
    if command -v node >/dev/null 2>&1; then
      node -e '
        const fs=require("fs");
        const lines=fs.readFileSync(process.argv[1],"utf8").split("\n").filter(Boolean);
        const by={};
        for(const l of lines){try{const o=JSON.parse(l);const k=o.kind||o.type||"?";by[k]=(by[k]||0)+1;}catch{}}
        for(const [k,v] of Object.entries(by).sort((a,b)=>b[1]-a[1]))console.log(`${k}: ${v}`);
        console.log("---");
        for(const l of lines.slice(-8)){try{const o=JSON.parse(l);console.log(JSON.stringify(o).slice(0,220));}catch{console.log(l.slice(0,220));}}
      ' "$LEDGER" 2>&1 | sed 's/^/  - /'
    else
      tail -8 "$LEDGER" | sed 's/^/  - /'
    fi
    echo
  } >> "$MATERIAL"
fi

# 3. Git 状态异常（未提交变更滞留 / 未推送提交；普通 checkout 与 worktree 均适用）
if git -C "$R" rev-parse --is-inside-work-tree >/dev/null 2>&1; then
  UNCOMMITTED="$(git -C "$R" status --short 2>/dev/null | head -20 || true)"
  UNPUSHED="$(git -C "$R" log --oneline @{u}.. 2>/dev/null | head -10 || true)"
  if [ -n "$UNCOMMITTED" ] || [ -n "$UNPUSHED" ]; then
    {
      echo "- Git 状态异常："
      if [ -n "$UNCOMMITTED" ]; then
        N="$(printf '%s\n' "$UNCOMMITTED" | sed '/^$/d' | wc -l)"
        echo "  - 未提交变更 ${N} 处（工作区 vs 上次提交）："
        printf '%s\n' "$UNCOMMITTED" | sed 's/^/    /'
      fi
      if [ -n "$UNPUSHED" ]; then
        echo "  - 未推送提交："
        printf '%s\n' "$UNPUSHED" | sed 's/^/    /'
      fi
      echo
    } >> "$MATERIAL"
  fi
fi

# 4. 记忆/人格文件变更（近 HOURS 小时）+ 待采纳 skill 提案
MEM="$(find "$STATE/memories" "$STATE/SOUL.md" -newermt "-${HOURS} hours" -type f 2>/dev/null | head -20 || true)"
PROPOSALS=""
if [ -r "$STATE/skill-proposals.json" ]; then
  PROPOSALS="$(node -e 'try{const j=JSON.parse(require("fs").readFileSync(process.argv[1],"utf8"));const k=Object.keys(j.proposals||{});console.log(k.join("\n"));}catch(e){process.exit(0)}' "$STATE/skill-proposals.json" 2>/dev/null || true)"
fi
if [ -n "$MEM" ] || [ -n "$PROPOSALS" ]; then
  {
    if [ -n "$MEM" ]; then
      echo "- 记忆/人格文件变更（近 ${HOURS}h）："
      printf '%s\n' "$MEM" | sed 's/^/  - /'
    fi
    if [ -n "$PROPOSALS" ]; then
      echo "- 待采纳 skill 提案："
      printf '%s\n' "$PROPOSALS" | sed 's/^/  - /'
    fi
    echo
  } >> "$MATERIAL"
fi

# 5. 管线摩擦信号（BRD-042 R6）：敏感拒绝/硬拒/包装改道事件回流当日分节
#    埋点契约（tools/script-shell.ts log.warn）：
#      [script] sensitive-rejected {"layer":"script"|"args","pattern":...,"line":N}
#      [script] harddeny-rejected  {"layer":"script"|"args","word":...}
#      [script] wrapper-redirected {"skill":...}
#    行格式（src/infra/logger.ts）= "<ISO UTC> [WARN] <tag> <JSON>"（对象经 JSON.stringify，tag 与 { 间恰一空格）。
#    窗口 = $DATE 的本地日 [00:00, 24:00)：logger 时间戳为 UTC，取本地日两端转 UTC 后对行首字段做字典序比较；
#    GNU date 不可用（如 macOS BSD date）时退回 UTC 日期前缀匹配（归日偏差 ≤ 时区偏移，采集 fail-open 不丢节）。
#    只扫当前日志文件：轮转到 .1..N 的旧窗口不回扫（隔日素材已在各自当日节归档）。
#    三类皆零 → 不产出 bullet（零噪声）；当日节已存在时 bullet 走「追加前查重」独立补入（见下方幂等分支）。
FRICTION_BULLET=""
if [ -r "$LOG" ] && [ -s "$LOG" ]; then
  WIN_S="" WIN_E=""
  E0="$(date -d "${DATE} 00:00:00" +%s 2>/dev/null || true)"
  if [ -n "$E0" ]; then
    WIN_S="$(date -u -d "@${E0}" +%Y-%m-%dT%H:%M:%S 2>/dev/null || true)"
    WIN_E="$(date -u -d "@$((E0 + 86400))" +%Y-%m-%dT%H:%M:%S 2>/dev/null || true)"
  fi
  if [ -n "$WIN_S" ] && [ -n "$WIN_E" ]; then
    FR="$(awk -v s="$WIN_S" -v e="$WIN_E" '$1 >= s && $1 < e' "$LOG" 2>/dev/null \
      | grep -E '\[WARN\] \[script\] (sensitive-rejected|harddeny-rejected|wrapper-redirected) \{' || true)"
  else
    FR="$(grep -E "^${DATE}T.*\[WARN\] \[script\] (sensitive-rejected|harddeny-rejected|wrapper-redirected) \{" "$LOG" 2>/dev/null || true)"
  fi
  if [ -n "$FR" ]; then
    SN="$(printf '%s\n' "$FR" | grep -c 'sensitive-rejected' || true)"
    HN="$(printf '%s\n' "$FR" | grep -c 'harddeny-rejected' || true)"
    RN="$(printf '%s\n' "$FR" | grep -c 'wrapper-redirected' || true)"
    SEG=""
    if [ "$SN" -gt 0 ] 2>/dev/null; then
      SP="$(printf '%s\n' "$FR" | grep 'sensitive-rejected' | head -n1 | sed -n 's/.*"pattern":"\([^"]*\)".*/\1/p')"
      if [ -n "$SP" ]; then SEG="敏感拒绝 ${SN} 次（首个命中 pattern \`${SP}\`）"; else SEG="敏感拒绝 ${SN} 次"; fi
    fi
    if [ "$HN" -gt 0 ] 2>/dev/null; then
      HW="$(printf '%s\n' "$FR" | grep 'harddeny-rejected' | head -n1 | sed -n 's/.*"word":"\([^"]*\)".*/\1/p')"
      SEG="${SEG:+${SEG}/ }硬拒 ${HN} 次$( [ -n "$HW" ] && printf '（词 `%s`）' "$HW" )"
    fi
    if [ "$RN" -gt 0 ] 2>/dev/null; then
      RS="$(printf '%s\n' "$FR" | grep 'wrapper-redirected' | head -n1 | sed -n 's/.*"skill":"\([^"]*\)".*/\1/p')"
      SEG="${SEG:+${SEG}/ }包装改道 ${RN} 次$( [ -n "$RS" ] && printf '（skill `%s`）' "$RS" )"
    fi
    [ -n "$SEG" ] && FRICTION_BULLET="- 摩擦信号：${SEG}——按判据自修或升格固化，勿逐条复卡。"
  fi
fi

# 无素材 → 不追加，保持文件干净（摩擦 bullet 也算素材：仅摩擦亦可成节）
# 6. 当日会话活动摘要（BRD-043 R9）：sessions/*/index.json 扫描当日活跃会话——
#    素材形态 = 会话 key 脱敏（sanitizeId 后的目录名，含 botId 前缀但 userid 已哈希化）+ 轮数 + 当日活跃度。
#    契约不变：零 LLM、只读、幂等（同日重跑主素材跳过——小节已存在分支）、无活动零噪声、恒退 0。
#    摘要深度 = 仅活动计数（D9 保守默认——尾部轮结论抽取未启用，避免把未沉淀碎念当经验）。
SESSION_BULLET=""
if [ -d "$STATE/sessions" ]; then
  # 当日活跃判定：index.json lastActiveAt 按本地日匹配 $DATE（无 index.json 的会话不计——正本解析超出 shell 职责）。
  SESSION_SUMMARY="$(node -e '
    const fs = require("fs");
    const path = require("path");
    const stateDir = process.argv[1];
    const date = process.argv[2];
    const sessionsDir = path.join(stateDir, "sessions");
    let entries = [];
    try { entries = fs.readdirSync(sessionsDir, { withFileTypes: true }); } catch { process.exit(0); }
    const rows = [];
    for (const e of entries) {
      if (!e.isDirectory()) continue;
      let doc;
      try { doc = JSON.parse(fs.readFileSync(path.join(sessionsDir, e.name, "index.json"), "utf8")); } catch { continue; }
      if (!doc || typeof doc !== "object" || typeof doc.lastActiveAt !== "number" || typeof doc.turns !== "number") continue;
      // 本地日匹配（lastActiveAt 为 epoch ms）。
      const d = new Date(doc.lastActiveAt);
      const p = (n) => String(n).padStart(2, "0");
      const day = `${d.getFullYear()}-${p(d.getMonth() + 1)}-${p(d.getDate())}`;
      if (day !== date) continue;
      // 会话 key 脱敏形态：目录名 = sanitizeId(chatKey)（含哈希段，userid 不出现原文）。
      rows.push({ key: e.name, turns: doc.turns, tokens: typeof doc.tokens === "number" ? doc.tokens : 0 });
    }
    if (!rows.length) process.exit(0);
    // 有界：每会话一行、上限 8 行（超限汇总计数）。
    const capped = rows.slice(0, 8).map((r) => `  - ${r.key} · ${r.turns} 轮 · ${(r.tokens / 1000).toFixed(1)}k tokens`);
    const more = rows.length > 8 ? `  …（共 ${rows.length} 个活跃会话，仅列前 8）` : "";
    console.log(`- 当日活跃会话 ${rows.length} 个（含轮数与 token 消耗——会话经验沉淀线索；key 为脱敏目录名）：\n${capped.join("\n")}${more}`);
  ' "$STATE" "$DATE" 2>/dev/null || true)"
  if [ -n "$SESSION_SUMMARY" ]; then
    SESSION_BULLET="$SESSION_SUMMARY"
  fi
fi

# 会话摘要 bullet 并入主素材（随节首次落盘；节已存在时幂等跳过——与主素材同语义）。
if [ -n "$SESSION_BULLET" ]; then
  printf '%s\n\n' "$SESSION_BULLET" >> "$MATERIAL"
fi

SECTION_EXISTS=0
if [ -f "$OUT" ] && grep -qE "^## ${DATE}([[:space:]]|$)" "$OUT" 2>/dev/null; then
  SECTION_EXISTS=1
fi

# 当日节尚未存在：摩擦 bullet 并入主素材，随节首次落盘
if [ -n "$FRICTION_BULLET" ] && [ "$SECTION_EXISTS" -eq 0 ]; then
  printf '%s\n\n' "$FRICTION_BULLET" >> "$MATERIAL"
fi

if [ ! -s "$MATERIAL" ] && [ -z "$FRICTION_BULLET" ]; then
  echo "lessons: $DATE 无对 MiniPiBot 有用的素材，不追加"
  exit 0
fi

# 幂等：同一天已有小节则主素材跳过（每天最多一个小节）；
# 摩擦 bullet 例外走「追加前查重」：当日节存在 ≠ 摩擦已记录（节先建、摩擦后发时补入节尾，不重复）。
if [ "$SECTION_EXISTS" -eq 1 ]; then
  if [ -n "$FRICTION_BULLET" ]; then
    # 当日节正文（从 ^## $DATE 行到下一 ^## 行或文件尾），摩擦 bullet 查重只在本节内
    SEC_BODY="$(sed -n "/^## ${DATE}\$/,/^## /p" "$OUT" 2>/dev/null | sed -e '1d' -e '/^## /,$d')"
    if printf '%s\n' "$SEC_BODY" | grep -q '^- 摩擦信号：'; then
      echo "lessons: $DATE 摩擦信号已记录，幂等跳过"
    else
      LASTHDR="$(grep -E '^## ' "$OUT" 2>/dev/null | tail -n1 || true)"
      if printf '%s\n' "$LASTHDR" | grep -qE "^## ${DATE}([[:space:]]|$)"; then
        if [ -n "$(tail -n1 "$OUT" 2>/dev/null)" ]; then
          printf '\n' >> "$OUT" 2>/dev/null || true
        fi
        if printf '%s\n\n' "$FRICTION_BULLET" >> "$OUT" 2>/dev/null; then
          echo "lessons: $DATE 摩擦信号已补入 -> $OUT"
        else
          echo "warn: lessons.md 摩擦信号追加失败: $OUT" >&2
        fi
      else
        echo "lessons: $DATE 当日节非文件末节，摩擦信号跳过补入（当日记录已闭合）"
      fi
    fi
  fi
  if [ -s "$MATERIAL" ]; then
    echo "lessons: $DATE 已记录，幂等跳过"
  fi
  exit 0
fi

# 文件不存在则创建；已有内容不以换行结尾时补一个，保证小节间分隔
if [ -f "$OUT" ]; then
  LAST="$(tail -c1 "$OUT" 2>/dev/null)"
  if [ -n "$LAST" ]; then
    printf '\n' >> "$OUT" 2>/dev/null || { echo "warn: lessons.md 不可写: $OUT" >&2; exit 0; }
  fi
fi

if ! { echo "## $DATE"; echo; cat "$MATERIAL"; } >> "$OUT" 2>/dev/null; then
  echo "warn: lessons.md 追加失败: $OUT" >&2
  exit 0
fi
echo "lessons: $DATE 已追加 -> $OUT"
