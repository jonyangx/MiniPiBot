---
name: orca
description: 操作 Orca IDE 的 CLI 技能(454 条命令、97 组)。当用户需要启动/管理 Orca 运行时、编排 agent 会话、管理终端/工作树/仓库/项目、集成 Linear/Jira/Slack/Google、桌面控制、浏览器自动化、管理插件与 skills 时使用。编排高频命令参数速查内置于本文档（先查表再动手）；其余命令细节经 orca_exec 只读探查（--help / agent-context）、任务进度经固化入口 run_adopted_skill（scripts/cli.py）查询；终端可顺用本 skill 的 scripts/orca-help 查询。
---

# Orca IDE CLI 技能

## Orca vs `/code` 快速分流（先选对通道）

- **小改 / 当前工作区直改 / 需检查点回退**：优先本地 `/code <任务>`（`[local:pi]`）或 `pi_code_agent`；想在当前工作区用 Claude 澄清需求出 BRD 用 `/code --engine claude --spec`（`[local:claude:spec]`）。
- **大需求 / 后台异步 / 隔离分支 / 多任务并行 / 点名 orca**：走本技能 + `orca_exec`（`[orca]`，审批后后台跑，不锁主工作区，宿主桥自动跟进推送）。
- **只说「用 claude 写/改代码」未指定通道**：不要静默二选一——先按任务特征给出推荐，再附 2 选 1 短问（`1 [local:claude]` vs `2 [orca]`）。
- 查在途任务可用 `/orca status` 或 `/orca tasks`（无参 `/code status` 也会一并汇总 `[orca]` 在途）。

- 二进制:`orca`(2026-12 起 CLI 由 `orca-ide` 改名;旧名 `orca-ide` 仍受支持,脚本同时解析双名)
- 通式:`orca <组> <子命令> [flags]`;只读用 `list/show/read/get`,变更用 `create/edit/rm/set/clear/add/remove`
- 规模与版本以 CLI 为准:`orca-help --info`(本文档写作时为 454 条命令 / 97 组,schema v1.4.320)
- **权威来源是 CLI 自身**:`orca <命令> --help` 打印 usage/flags/notes;`orca agent-context --json` 输出全量机器可读 schema。命令参考不维护静态文档(全部收敛进 `scripts/orca-help`);跨命令操作模式见 `references/playbook.md`(或 `orca-help --patterns`)。

## 先查后跑(核心工作流)

**通道分工**：聊天内的查询与执行一律走 `orca_exec`——只读命令直接执行不出卡（`--help` 探查恒只读；`orca agent-context --json` 全量 schema；`status` 与各组 `list·show·read·inbox` 白名单直跑）。任务进度（按日期/状态）查询走固化入口：`run_adopted_skill {"skillName":"orca","args":["tasks",…]}`（`/skill solidify orca` 采纳后免审批，见「任务查询」节）。**直跑** `scripts/` 下脚本（orca-help/orca-tasks）在聊天内没有免审批通道——经 run_shell_script 会弹审批卡，不要在聊天里尝试；它们是终端工具，聊天内经 cli.py 派发。

1. **编排命令先查下方「编排高频命令参数速查」表**——表内命令按表构造，禁止 `--help` 摸参与猜 flag（2026-12-24 实发：摸参+猜 flag 浪费多轮且出废卡）。表外命令才用 `orca_exec` 探查：组级 `orca <组> --help` 列出该组子命令，再 `orca <组> <子命令> --help` 看完整 usage/flags/示例（恒只读直跑）。
2. 只知道大概功能 → 按本文档域名与 `references/playbook.md` 的操作模式定位组再组级 `--help` 浏览;也可 `orca agent-context --json` 拿机器可读全量 schema 自行筛选。
3. 终端环境下可顺手用 `scripts/orca-help <关键词>` / `--search <文本>` / `--groups` 快查（仅供人在终端使用）。
4. 执行前按速查表/usage/示例/备注构造命令;**速查表未收录且无 usage 记载的 flags 才加 `--help` 核实**(只读命令安全)——不要凭记忆或会话历史猜 flag 名。
5. **提交审批卡前必先核实命令与 flag**（BRD-044 B2 纪律，宿主已做子命令级拦截，flag 级靠本条兜底）：任何变更命令出卡前，先用 `orca <组> --help`（恒只读直跑）或 `cli.py help --search <关键词>` 确认组+子命令与 flag 真实存在——臆造名/过期 flag 会废掉一张卡和一轮等待。

## 编排高频命令参数速查（先查此表——表内命令禁止再 --help 摸参或猜 flag）

2026-12-24 会话实发复盘：worker-read 用位置参数形态失败重试、worker-start 三轮迭代补 flag、连发 4 次 `--help` 探查——根因是参数细节不在文档里只能靠猜。下表为编排高频命令的**完整正确形态**（逐条与 schema v1.4.320 `agent-context` 核对；**表内命令直接照此构造**，表外命令才回到「先查后跑」的 --help 探查）：

| 命令 | 正确形态（粗体 = 易错点） |
|---|---|
| worker-start | `--agent <id> --worktree new-top-level --repo <选择器> --task-title <文本> --spec <文本>`；**`--spec` / `--task` / `--spec-file` 三选一必填**；独立任务先 run-create 再 `--run <run_id>` 显式挂载；重试用 `--retry-of <dispatchId> --task <taskId>`；`--model`+`--effort` 必须成对（见「模型与档位」） |
| worker-read | `--dispatch <ctxId> [--source auto\|transcript\|terminal] [--cursor <c>] [--limit <n>]`——**没有位置参数形态**，`worker-read ctx_xxx` 直接报错 |
| worker-show | `--dispatch <ctxId> [--json]` |
| worker-list | `[--run <id>] [--limit <1-100>] [--terminal-state <状态>] [--cursor <c>]` |
| run-create | `--objective <文本>`（唯一必填；长文本走 flag，作位置参数会报 Unknown command） |
| run-show | `--id <run_id>`——**不是 `--run`**（`--run` 是 task-list/worker-list 的 flag） |
| run-use | `--id <run_id>`（切换当前绑定，切换即解绑其他） |
| task-create | `--spec <文本> [--task-title <t>] [--run <id>] [--deps <json数组>] [--parent <taskId>]` |
| task-list | `[--run <id>] [--status <s>] [--ready] [--brief]`——**无日期过滤**（按日查询走固化入口 `cli.py tasks`） |
| reply | `--id <消息id> --body <文本>`（或 `--body-file <path>`）；澄清先 `inbox --json` 取消息 id |
| ask | `--question <文本> [--options <csv>]`，续投用 `--resume <消息id>` |
| gate-resolve | `--id <gate_id> --resolution <文本>` |
| dispatch | `--task <taskId> --to <终端句柄> [--inject]`（句柄先 `terminal list` 现查） |

全局 flags（`--json`/`--from`/`--environment`）见下节；orchestration 的 `--from` 由 orca_exec 自动注入，**永不手填**。

## 全局 flags(所有 parsed 命令可用,usage 里不显示)

- `--json` 输出机器可读 JSON(自动化/脚本场景优先加)
- `--pairing-code <code>` 对远程 Orca 服务器执行(`orca://pair?...` 配对码)
- `--environment <selector>` 对已保存的远程环境执行(id/name/WSL 中继/`local`)

## 选择器与句柄(先锁定对象,别赌当前焦点)

- repo 选择器:`id:<id>` · `name:<name>` · `path:<path>`
- worktree 选择器:`active`/`current` · `id:<repo-id>::<path>` · `identity:<identity>` · `folder:<id>` · `name:<显示名>` · `branch:<分支>` · `issue:<编号>` · `path:<绝对路径>`(orchestration 另有 `new-child`/`new-top-level`,见编排领域要点)
- 句柄一律**现查现用**:终端句柄先 `terminal list`;浏览器元素 `ref`(`@eN`)只信最近一次 `snapshot`(导航/点击后旧 ref 即失效);repo/worktree id 先 `list`/`current` 现查。多 Agent 并行时焦点随时被抢,每轮动作前确认对象仍有效。

## 能力地图(9 域 → 组名)

| 域 | 组 |
|---|---|
| 1 运行时与会话 | open · serve · status · pair · auth · account · environment · host |
| 2 Agent 编排 | orchestration · agent · automations · workspace · intercept · claude-teams |
| 3 开发资源 | repo · worktree · project · file · terminal · tab · vm · emulator · ports |
| 4 外部集成 | linear · jira · slack · calendar · drive · gmail · google · contacts · bot · cookie · speech · set |
| 5 桌面控制 | computer · mouse · capture · clipboard · dialog · window · focus · screenshot · full-screenshot · snapshot · highlight |
| 6 浏览器自动化 | goto · reload · back/forward · click · dblclick · hover · scroll/scrollintoview · fill · select/select-all · inserttext · keypress · drag · get/is/find · wait · open-url · download · pdf · network · geolocation · browser |
| 7 内容与知识 | docs · artifacts · skills · reference · search · console · eval · chat |
| 8 配置与插件 | plugin · mcp · extension · storage · profile · diagnostics · check |
| 9 其他 | agent-context · clear · exec · sheets · terminal-daemon · type · uncheck · upload · viewport |

各域命令清单:`orca-help --domain <1-9>`。

## 常用任务速查(细节一律经 orca-help 展开)

- **启动/健康**:`open` 启动(仅当用户要求,或 `status --json` 显示未运行且等待约 30 秒仍连不上)· `serve` 无头服务 · `status` 健康检查
- **服务化/配对**:`serve service install/status/uninstall` 后台服务 · `pair` / `pair devices` / `pair revoke`
- **编排**:`orchestration run-create/run-list/run-show` · `task-create/task-list/task-update` · `worker-start/worker-list/worker-show` · `dispatch` · `inbox` · `gate-create/gate-resolve`;**按日期/状态查任务**聊天内固化后走 `run_adopted_skill`(args `tasks …`,见「任务查询」节)或宿主命令 `/orca tasks`,终端用 `scripts/orca-tasks`(免拼 CLI 链);**指定模型/思考档位**用 `--model`/`--effort`(见「模型与档位」节)
- **开发资源**:`repo list` · `worktree` · `project` · `file` · `terminal list` · `tab list` · `vm` · `emulator`
- **终端闭环**:`read → send → wait --for tui-idle → read`(`--cursor` 增量读;`--enter` 补回车;句柄先 `terminal list` 取)
- **集成**:`linear issue` / `linear list-issues` · `jira issue` · `slack` · `calendar` · `drive` · `gmail` · `bot`
- **桌面**:`computer`(应用元素点击/拖拽/热键/快照)· `screenshot` · `clipboard` · `dialog`;模拟器坐标是 0..1 归一化(`emulator tap 0.5 0.7`),不是像素
- **浏览器闭环**:`snapshot → act(如 click --element @eN)→ snapshot`——ref 只信最近一次快照,导航/点击后旧 ref 失效
- **收尾复核**:`file diff <path> --staged` · `file open-changed --mode both`;看过 diff、任务确认结束后才 `worktree rm --force`(不可逆)
- **内容**:`docs` · `artifacts` · `skills get <name>`(取与当前版本匹配的 skill 指南)· `search`
- **插件**:`plugin catalog list/add` · `plugin check` · `mcp` · `storage`
- **开发任务闭环**(feature 分支→人审→合并推送):见 `references/playbook.md`——worker 隔离分支产出、审核包+`/review` 独立评审、审批卡即合并确认、build/测试守卫后推送并清理。**用 ease skill 开发**:worker 沙箱已装 ease 插件,spec 点名流程即可(quick-develop/三阶段 flow/starter——模板见 playbook「派发时使用 ease skill」节)。

## 通用注意

- 多数命令需要 Orca 在运行:先 `orca status --json` 确认 app/runtime/graph 就绪;未运行时按上文规则决定是否 `open`/`serve`。
- `claude-teams` 是唯一 passthrough 命令:参数原样透传,无 flag 解析(也没有全局 flags)。
- 14 条命令有别名(如 `rm`/`remove`、`get`/`show`),`orca-help --aliases` 可查;查询工具已同时按别名匹配。
- CLI 报"Unknown command"时会带 suggestions,可直接采纳。
- 长流程拆小循环、每步可自查:先读后写(`status`/`list`/`show`/`read`/`snapshot` 先行,再 `create`/`send`/`click`);并行任务各自绑定独立 worktree。完整模式见 `references/playbook.md`。

## 执行入口（必读）——orca_exec 工具

**执行 orca 命令一律用 `orca_exec` 受管工具**，不要经 bash 拼 orca 命令行。宿主已处理三件事，你不需要也不应该手动做：

1. **数据根**：工具自动注入 `ORCA_USER_DATA_PATH`（无头 serve 独立 profile）——bash 直跑不带此前缀必报 `runtime_unavailable`。
2. **编排句柄**：orchestration 子命令自动注入 `--from <桥句柄>`（宿主桥保活的专属终端，`orca-bridge.json` 现读现注入）。**永不手填 `term_*` 句柄**——会话历史/摘要里的句柄可能截断或已失效（unknown terminal / selector_not_found 即此因）。要接管历史 run 用 `orchestration run-use --id <run_id>`（--from 自动注入）。
3. **引号**：参数是字符串数组，`--spec`/`--body`/`--question` 长文本作为**单个数组元素**直接传，无需任何引号转义。

示例：
- 查状态：`{"args": ["status", "--json"]}`
- 起 claude worker（变更类——会出审批卡，用户批准后由宿主执行）：`{"args": ["orchestration", "worker-start", "--agent", "claude", "--worktree", "current", "--task-title", "标题", "--spec", "任务正文多行文本…"]}`
- 读 worker 输出：`{"args": ["orchestration", "worker-read", "--dispatch", "ctx_xxx", "--source", "auto"]}`

只读查询（status/各 list·show·read/inbox）工具直跑；**变更类命令（worker-start/gate-resolve/reply/terminal send/computer/…）不直跑**——审批模式提交审批卡（宿主已生成完整命令行），批准后由宿主执行并回注结果。worker-start/dispatch 派出后**宿主桥自动分任务跟进**（发现即注册跟踪 → 差分推送进展与 agentWait 卡 → 终态推卡即停止跟进），勿用 --wait 也不必手动轮询进度；用户问历史/跨天任务时用固化入口 `run_adopted_skill`（args `tasks …`，见下节）。脚本面只剩两类合法用途：①固化后经 `run_adopted_skill` 跑本 skill 固定入口 `scripts/cli.py`（tasks/help/status 只读查询，免审批）；②一次性运维动作（如 serve 启动）。查询不要写成 run_shell_script 脚本——`orca_exec`（命令）与 `run_adopted_skill`（任务查询）已覆盖，手写 orca-ide 诊断脚本只会弹审批卡。

## 任务查询（按日期/状态）——scripts/cli.py（固化入口）/ scripts/orca-tasks（终端）

**聊天内（优先，免审批）**：固化（`/skill solidify orca`）后 `run_adopted_skill {"skillName":"orca","args":["tasks","--status","running"]}`——即固定入口 `scripts/cli.py tasks …`（只读派发 orca-tasks，自动补 ORCA_USER_DATA_PATH 默认数据根；参数与终端完全同款，见下方清单）。不经过模型时用宿主命令 `/orca tasks [running|done|failed|all] [--date …] [--run …] [--full]`（宿主直答零 LLM）。**不要为任务查询手写 run_shell_script 脚本**——固化入口存在时，包装脚本也会被宿主改道回 run_adopted_skill。

**一键全景（BRD-044 B1）**：`run_adopted_skill {"skillName":"orca","args":["status"]}`（或 `["status","--full","--json"]`）——即固定入口 `scripts/cli.py status …`（只读派发 orca-status）：一次输出 runs 概要 + 当日/在途 tasks + workers 全景 + 桥状态（读 `<stateDir>/orca-bridge.json`），头部一行「活跃 worker：N 个」判定供一眼定向；桥未启用/状态文件缺失时降级输出可用部分并明示。全程只读零审批、零变更命令调用。

「今天/指定日期的编排任务」查询用封装脚本，不拼 CLI 链——CLI 无日期过滤 API（`run-list` 仅 `--limit/--cursor`，带 `--full` 才有 created/updated 时间戳但行内 `status` 恒 null；`task-list` 有 `--status/--ready` 且必须绑定 `--run`），日期过滤只能在客户端做：脚本遍历 run × task 逐个过滤——run 级预滤经实证不可行（run 行无 status；updated_at 不随任务活动推进，样本 run updated 02:51Z 而其任务活动到 03:15Z），任务级过滤不可省：

```bash
skills/orca/scripts/orca-tasks --status running                # 今天在途（--date 缺省 today）
skills/orca/scripts/orca-tasks --status done                   # 今天已完成
skills/orca/scripts/orca-tasks --status 异常                   # 今天失败/异常
skills/orca/scripts/orca-tasks --date 2026-12-20 --status all  # 指定日期全部
skills/orca/scripts/orca-tasks --date all --status running --json   # 跨天在途；--json 供程序消费
```

- 安装路径同 orca-help：`<stateDir>/skills/orca/scripts/orca-tasks`。二进制解析顺序 `ORCA_BIN`/`ORCA_IDE_BIN` env → PATH 的 `orca`/`orca-ide` → 常见安装位置。
- 状态别名：`running/进行中`（未进终态）· `done/完成` · `failed/异常` · `cancelled/取消` · `all`；其余值按 status 原文子串匹配（如 `--status dispatched`）。
- `--full` 追加打印每任务的规格与结果摘要（spec ≤200/result ≤800 字符）；`--run <id>` 只看单个 run；`--limit <n>` 透传 run-list 翻页上限。
- 日期比较字段是 task 的 `created_at`——实测 created/completed 均为 **UTC**（naive 无标记与 `…Z` 同钟），脚本统一转本地时区做过滤与显示——**更早的任务需 `--date <日期>` 或 `--date all`**，这是客户端过滤的数据边界。
- legacy 伪 run（`run_legacy_local`）默认跳过，`--include-legacy` 才查。
- bot 侧（无头 profile）与 CLI 同口径需带环境前缀：`env ORCA_USER_DATA_PATH=<stateDir>/.config/orca <stateDir>/skills/orca/scripts/orca-tasks …`；经固化入口 cli.py（run_adopted_skill）执行则无需手动前缀——派发器自动补默认数据根（显式设置的 env 优先）。

## 有界等待（BRD-044 B4——等待任务结果的唯一合法模板，勿自写无界轮询）

`--wait` 被 orca_exec 拒收（可阻塞 10 分钟超预算），宿主桥自动跟进推送终态。**确需在轮内等待**（如等一个查询结果落地再决策）时，只能用下面的**有界模板**：窗口 **≤96s**（run_shell_script / 固化入口执行预算缺省 120s，减启动与输出开销的余量）、循环内每 **~15s 心跳输出**（已等待时长 + 最新状态行，防静默被判死）、**到期未达终态即退出**并报告当前状态 + 续查指引（等宿主桥推送 / 下一轮再查 worker-list/task-list），绝不空转硬等。自写无界轮询脚本会被 120s 预算强杀（#114 实发）。

```bash
# 有界等待模板（POSIX bash；win32 按 cmd/PowerShell 方言改写同口径）
export ORCA_USER_DATA_PATH="${ORCA_USER_DATA_PATH:-<stateDir>/.config/orca}"   # bot 侧缺省数据根
start=$(date +%s); deadline=$((start + 96))
while :; do
  now=$(date +%s)
  state=$(orca orchestration worker-list --json --limit 100 2>/dev/null | python3 -c '
import sys, json
rows = (json.load(sys.stdin).get("result") or {}).get("workers") or []
print(next((w.get("workerState") or w.get("dispatchStatus") or "?") for w in rows if w.get("dispatchId") == "<dispatchId>"), end="")' 2>/dev/null || echo unknown)
  echo "[bounded-wait] 已等待 $((now - start))s · 最新状态: $state"
  case "$state" in
    succeeded|completed|done|ok|failed|error|abandoned|stopped|cancelled|denied)
      echo "[bounded-wait] 达终态: $state"; exit 0 ;;
  esac
  if (( now >= deadline )); then
    echo "[bounded-wait] ${deadline}s 内未达终态，退出。当前 $state；续查：等宿主桥推送终态卡，或下轮用 orca_exec 查 worker-list/task-list。"
    exit 0
  fi
  sleep 15
done
```

模板要点：窗口与心跳间隔是硬约束（≤96s / ~15s）；循环体必须每拍打印一行（不静默）；到期必须退出并带续查指引（不空转）。

## 模型与档位（--model / --effort，本次启动生效）

`agent launch` 与 `orchestration worker-start` 都支持 `--model <id>` + `--effort <level>`，**只对本次启动生效**（不改该 agent 的默认设置）。三条硬口径：

- **`--effort` 必须与 `--model` 一起传**（单独传 `--effort` 无效）。
- **先查后传**：档位按模型定（`gemini-4-neon` 支持到 `xhigh`，`gemini-4-carbon` 最高只列 `high`），勿凭记忆猜。查询可用模型与档位（只读直跑）：

```bash
for agent in claude codex antigravity; do
  echo "[$agent]"
  orca agent models --agent "$agent" --worktree current --json |
    jq -r '.result.models[] | [.id, ([.efforts[].value] | join(", "))] | @tsv'
done
```

第一列传 `--model`，第二列选一个值传 `--effort`（`resolvedModel`/`label` 字段可对照别名实际指向）。

- agent ID 三选一：`claude`（原生 CLI `claude`）· `codex`（原生 `codex`）· `antigravity`（原生 CLI **`agy`**）。模型别名（opus/sonnet/haiku…）按本机 agent 配置解析——要确定实际指向，用清单第一列的具体 id。

示例（终端形态；聊天内经 `orca_exec` 时把 flags 拆成 args 数组元素，如 `"--model", "glm-5.3", "--effort", "high"`）：

```bash
# Claude Code
orca agent launch --worktree current --agent claude \
  --model glm-5.3 --effort high --prompt '审查当前分支的改动'

# Codex
orca agent launch --worktree current --agent codex \
  --model gpt-6.3-astra --effort xhigh --prompt '审查当前分支的改动'

# Antigravity（原生 CLI agy）
orca agent launch --worktree current --agent antigravity \
  --model gemini-4-neon --effort xhigh --prompt '审查当前分支的改动'

# 编排跟踪任务同一组参数；任务正文用 --spec（worker-start 派出后宿主桥自动分任务跟进）
orca orchestration worker-start --worktree current --agent codex \
  --model gpt-6.3-astra --effort xhigh --spec '审查当前分支的改动' --json
```

- `--surface chat|terminal` 可选：强制**本次**走 Orca Chat 或原生 CLI（缺省按用户的 Chat | CLI 设置；`--surface terminal` 恒跑 agent CLI；`--surface chat` 在启动前可判定不可用时会拒绝，无法预判时可能回退 terminal，回执 `outcome.kind`/`receipt.detail` 说明实际走向）。
- 定时自动化 `automations create` 同样接受模型/档位（bot 场景 `--agent <agent> --model <id> --effort <level>`，须配 `--runs-in new`；通用形态 `--extra-agent-args="--model <id> --effort <level>"`——仅接受 model/effort 等少量安全项），作用于**每次**定时运行的 agent 启动。
- `worker-start` 是变更类照旧走审批卡——模型/档位参数不改变审批语义与跟进流程。

## 编排领域要点（与执行入口无关的命令语义）

- **worktree 选型**：调用方不在 Orca 管理的工作区里，`--worktree new-child` 会报 workspace 无法解析——用 `--worktree new-top-level --repo <repo-id|路径>`（repo id 用 `repo list --json` 查）。
- **查询命令用 flag 不用位置参数**：`run-show --id <id>`（**不是 `--run`**——`--run` 是 task-list/worker-list 的 flag，run-show 用了会报 Unknown flag）、`task-list --run <id>`；写 `orchestration run-show run_xxx` 会报 Unknown command。
- **长文本必须 flag 传参**：任务目标/正文/答复跟在 `--objective`/`--spec`/`--body`/`--question` 后作为独立元素——作位置参数会报 `Unknown command: orchestration run-create <正文>`（orca_exec 已在出卡前拦截并给指引）。
- **子命令名以 schema 为准**：臆造名（如 run-remove）会被 orca_exec 拦下并附有效清单。**编排状态清理的现实**：`orchestration reset` 仅三全域档（`--all|--tasks|--messages`），**没有按 run 删除**——空壳 run 只是 run-list 的登记行、无运行时占用，默认不动；切勿为「清理几个空 run」跑 `reset --all/--tasks`（会连 run_legacy_local 等全部记账一起全域重置）。
- **用法探查免出卡**：任何命令加 `--help` 只打印用法——orca_exec 恒按只读直跑，无需审批。
- **答复澄清卡**：先 `orca_exec {args:["orchestration","inbox","--json"]}`（或 gate-list）取该 ask 的消息 `id`，再 `reply --id <id> --body <答复>`；用户在对话中直接回复时由此路径代发。
- **run 归属（多任务勿混挂）**：`worker-start` 缺省挂到协调者**当前绑定的 run**（一个时刻只绑一个）——无关任务会混进同一 run（邮箱/复盘归属混淆）。独立任务先 `run-create --objective <目标>` 建新 run，再 `worker-start … --run <run_id>` 显式指定；`run-use --id <run_id>` 可切换当前绑定（切换即解绑其他）。
- **禁止 `--wait`**（工具已拒收）：澄清与完成通知由宿主 Orca 桥轮询邮箱推送企微；需要结果时轮询 `run-list`/`worker-read`/`inbox`。
- **答复澄清/升级**：`orca_exec {"args": ["orchestration", "reply", "--id", "<消息id>", "--body", "<答复>"]}`（--from 自动注入）；升级的 deny 需 `--dispatch`/`--prompt`（在 escalation 消息 payload 里）。
- **claude worker 的环境前置（沙箱）**：worker 终端 HOME=沙箱，`claude` 读 `~/.minipibot/.claude/settings.json` 的 `env` 段（ANTHROPIC_BASE_URL/ANTHROPIC_AUTH_TOKEN 等）与 `model` 键；缺失时 worker 启动即失败，escalation 显示 "Unable to connect to Anthropic services"（排障按 `references/sandbox-setup.md` 自检清单）。修复后用 `worker-start --retry-of <dispatchId> --task <taskId>` 重试同一任务。
- **claude worker 权限模式（已实证）**：Orca 拉起 worker 的真实 argv 为 `claude --dangerously-skip-permissions --plugin-dir <orca-agent-view>`（2026-12-20 /proc cmdline 抓取确认）；叠加 `~/.claude/settings.json` `permissions.defaultMode: "bypassPermissions"` 双保险——写文件任务零 escalation 直接 succeeded。settings 的 `deny` 规则（如 `Bash(rm -rf :*)`）在 bypass 下仍生效。若重建环境丢失 settings 键，CLI flag 仍兜底免提示，但 deny 防线随之消失。
- **终端 tab 会骗人**：`terminal list` 里 `verdict: exited`/`ptyId: null` 的是 serve 重启恢复的空壳 tab（可列不可写）；宿主桥终端（`orca-bridge.json` 的句柄，桥保活）是唯一可靠常驻终端。环境探测用它 `terminal read`，**不要为探测一次性 `terminal create`**（命令退出终端即消失，读回为空会误判环境异常）。
- **启动无头运行时**（仅当 status 显示未运行且用户要求）：经 run_shell_script 后台执行 `HOME=<stateDir> ORCA_USER_DATA_PATH=<stateDir>/.config/orca orca serve --project-root <仓库> --supervise`——**HOME 必须是 `~/.minipibot` 沙箱**（worker 终端继承它：claude 读沙箱 `.claude/settings.json`、PATH 由沙箱 `.zshenv` 注入；完整安装与自检清单见 `references/sandbox-setup.md`）。已在运行时重复启动会 exit 3 无害；重启须连 supervisor 一起停（只杀 orcad 会被以旧 HOME 复活）。
- **派发 spec 模板约定（BRD-044 C1/C2，同步/批量任务）**：派发同步类任务时，spec 开头固定带两步——①**网络可达性预检**：先探测各 origin 可达（浅探测带超时上限），不可达的直接标注 unreachable 并跳过，不中途提问，产出中汇总各 origin 可达结论；②**换行符噪音判别**：遇报大量差异的「脏」仓库先 `git diff --ignore-all-space --stat` 区分换行符噪音与真实冲突再定同步策略。环境类不可达 = 降级标注跳过，**只有重要决策点才经 `orchestration ask` 升级提问**。完整模板见 `references/playbook.md`「派发 spec 约定」节。

## 维护

- `orca-help --patterns`:打印 `references/playbook.md` 操作模式速览。
- `orca-help --refresh`:Orca 升级后强制重拉 schema(平时自动检测版本变化,并缓存于 `cache/schema.json`,二进制不在时回退缓存)。
- `orca-help --dump-md --all`:如需静态 markdown 参考(旧版 SKILL.md 的形态),可随时再生成,内容以 CLI schema 为准。
- **速查表同步纪律**:「编排高频命令参数速查」表是 2026-12-24 对 schema v1.4.320 逐条核对的快照——每次 `orca-help --refresh`（Orca 升级）后须核对表内 usage/flag 是否漂移并更新本表;表与 schema 脱节 = 模型照表构造出废卡。

## 执行通道（免审批）

本 skill 已固化（`/skill solidify`），固定脚本入口 `scripts/cli.py`。请用宿主工具 `run_adopted_skill` 执行该固定脚本，子命令与参数放 `args` 数组逐项直传（如 `{"skillName":"orca","args":["子命令","--参数","值"]}`）。**不要**用 `run_shell_script` 包装执行——固化入口带参即可免审批直达，包装会重新触发审批卡。

<!-- minipibot-solidify:adopted-exec-channel -->
