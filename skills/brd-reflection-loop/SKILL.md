---
name: brd-reflection-loop
description: 把“定时反思→只读采集日志与仓库状态→把当天对 MiniPiBot 有用的素材追加到运行时状态目录 lessons.md→人工或 LLM 提炼为 docs/brd 需求→用户批准后才用 /code --engine claude 实现”固化为可复用流程。核心约束：采集阶段必须只读，不得修改仓库或调用 LLM；需求与实现之间设置强制审批门；计划频率默认每天一次（systemd 用户 timer 17:30）；凭据与私有数据不写入脚本或文档。
---

# 定时反思 → 提炼 BRD → 审批后实现 的闭环流程

## 何时使用
- 用户希望在某个代码仓库上建立“定时反思总结、产出需求文档、再实现需求”的持续改进闭环。
- 用户提到“每天/每周自动反思”“整理成 BRD/需求文档”“用 claude 实现需求”“要等我批准”。
- 已有 docs/brd 目录与 lessons.md，需要补充或重跑当天的素材采集。

## 执行步骤
1. **澄清三件事**（若用户未明确，先问）：执行方式（A 自动采集 + 人工/LLM 提炼，B 全自动）、是否必须用户批准后再实现、频率（默认每天 17:30，可改为每周）。
2. **建立目录骨架**：在目标仓库创建 docs/brd/、docs/brd/archive/；**不再生成 docs/brd/_digest/ 新文件**（历史 _digest 老文件保持原样，不迁移不删除）。
3. **调度与门禁**：采集由 systemd 用户单元 `minipibot-reflect.timer`（每天 17:30，Persistent=true）触发 `minipibot-reflect.service` 执行 scripts/reflect-digest.sh；门禁约定恒为「需求必须人工批准才可实现、实现引擎 = /code --engine claude、autoImplement=false」。
4. **编写只读采集脚本** scripts/reflect-digest.sh：读取会话日志/git 状态/进化账本/记忆变更，把当天对 MiniPiBot 有用的素材按天分节**追加**到 `<stateDir>/lessons.md`（stateDir 解析走 `$MINIPIBOT_STATE_DIR`，缺省 `~/.minipibot`）。脚本不调用 LLM、不改动仓库、不读取凭据。见文末脚本模板。
5. **提炼需求**：从 lessons.md 当日小节归纳 1~3 条候选需求，写入 docs/brd/<topic>.md（含背景、问题、验收标准、非目标）。
6. **人工确认**：把候选需求提交给用户确认，未经批准不进入实现阶段。
7. **实现委派**：用户批准后，提示使用 `/code --engine claude <brd-path>` 执行实现（不要用 bash 直接调 AI CLI）。
8. **归档与复跑**：完成后把旧需求移入 docs/brd/archive/；次日按同一流程重新采集（同一天重跑幂等，不重复追加小节）。

## 注意事项
- 采集脚本必须只读；删除、格式化、改系统配置、读取密钥/凭据（如口令文件、token、crontab 修改）都不得放进脚本。
- 计划频率仅通过 systemd timer（minipibot-reflect.timer）调整，避免在脚本中硬编码。
- 回复用户时只给结论与产物路径，不展示脚本源码、SKILL.md 内容等中间探测过程。
- lessons.md 按天分节追加（`## YYYY-MM-DD` + 素材条目），每天最多一节；当天无有用素材则不追加；目标文件已存在时追加而非覆盖。
- 状态目录不可写时采集脚本只告警不失败（定时任务退 0）。
- 需求文档里不要包含账号、内网地址、凭据等私有信息；lessons.md 位于运行时状态目录，不入库。

```bash
#!/usr/bin/env bash
# reflect-digest.sh — BRD 闭环第 1 步：只读采集 + 反思素材追加（skill 模板）
# 用法: reflect-digest.sh <repo-root> [YYYY-MM-DD]
# 只读采集，不调用 LLM、不写仓库；当天有用素材按天分节追加 <stateDir>/lessons.md（幂等）。
set -u
R="${1:-${MINIPIBOT_REFLECT_REPO:-$(pwd)}}"
DATE="${2:-$(date +%F)}"
STATE="${MINIPIBOT_STATE_DIR:-$HOME/.minipibot}"
OUT="$STATE/lessons.md"
LOG="$STATE/logs/minipibot.log"
LEDGER="$STATE/evolution.jsonl"
HOURS=24

# 容错：状态目录不可用 → 告警 + 退 0，不让定时任务失败
if [ ! -d "$STATE" ] || [ ! -w "$STATE" ]; then
  echo "warn: 状态目录不可用，跳过反思采集: $STATE" >&2
  exit 0
fi
MATERIAL="$(mktemp "$STATE/.lessons-material.XXXXXX" 2>/dev/null)" || { echo "warn: 无法创建临时文件: $STATE" >&2; exit 0; }
trap 'rm -f "$MATERIAL"' EXIT

# 1. 日志错误/告警聚合（重复模式 = 可反思的失败信号）
if [ -r "$LOG" ] && [ -s "$LOG" ]; then
  TOP="$(grep -iE 'error|failed|失败|timeout|超时|ECONN|abort' "$LOG" 2>/dev/null \
    | sed -E 's/^[0-9T:.Z -]+//; s/[0-9a-f]{8}-[0-9a-f-]{27,}/<uuid>/g; s/[0-9]{4,}/<n>/g' \
    | sort | uniq -c | sort -rn | head -10)"
  if [ -n "$TOP" ]; then
    {
      echo "- 日志错误/告警聚合：Top 模式："
      printf '%s\n' "$TOP" | while read -r c rest; do echo "  - ${c}× ${rest}"; done
      echo
    } >> "$MATERIAL"
  fi
fi

# 2. 进化账本事件（自进化活动：纠错/采纳/承诺等）
if [ -r "$LEDGER" ] && [ -s "$LEDGER" ]; then
  {
    echo "- 进化账本事件：共 $(wc -l < "$LEDGER") 条；最近："
    tail -8 "$LEDGER" | sed 's/^/  - /'
    echo
  } >> "$MATERIAL"
fi

# 3. Git 状态异常（未提交变更滞留 / 未推送提交）
if git -C "$R" rev-parse --is-inside-work-tree >/dev/null 2>&1; then
  UNCOMMITTED="$(git -C "$R" status --short 2>/dev/null | head -20 || true)"
  UNPUSHED="$(git -C "$R" log --oneline @{u}.. 2>/dev/null | head -10 || true)"
  if [ -n "$UNCOMMITTED" ] || [ -n "$UNPUSHED" ]; then
    {
      echo "- Git 状态异常："
      if [ -n "$UNCOMMITTED" ]; then
        echo "  - 未提交变更 $(printf '%s\n' "$UNCOMMITTED" | sed '/^$/d' | wc -l) 处："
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

# 4. 记忆/人格文件变更（近 HOURS 小时）
MEM="$(find "$STATE/memories" "$STATE/SOUL.md" -newermt "-${HOURS} hours" -type f 2>/dev/null | head -20 || true)"
if [ -n "$MEM" ]; then
  {
    echo "- 记忆/人格文件变更（近 ${HOURS}h）："
    printf '%s\n' "$MEM" | sed 's/^/  - /'
    echo
  } >> "$MATERIAL"
fi

# 无素材 → 不追加，保持文件干净
if [ ! -s "$MATERIAL" ]; then
  echo "lessons: $DATE 无对 MiniPiBot 有用的素材，不追加"
  exit 0
fi
# 幂等：同一天已有小节则跳过（每天最多一个小节）
if [ -f "$OUT" ] && grep -qE "^## ${DATE}([[:space:]]|$)" "$OUT" 2>/dev/null; then
  echo "lessons: $DATE 已记录，幂等跳过"
  exit 0
fi
# 文件不存在则创建；已有内容不以换行结尾时补一个
if [ -f "$OUT" ]; then
  LAST="$(tail -c1 "$OUT" 2>/dev/null)"
  [ -n "$LAST" ] && { printf '\n' >> "$OUT" 2>/dev/null || { echo "warn: lessons.md 不可写: $OUT" >&2; exit 0; }; }
fi
if ! { echo "## $DATE"; echo; cat "$MATERIAL"; } >> "$OUT" 2>/dev/null; then
  echo "warn: lessons.md 追加失败: $OUT" >&2
  exit 0
fi
echo "lessons: $DATE 已追加 -> $OUT"
```
