#!/usr/bin/env python3
"""ease-cli 固化入口命令层（ease-cli schema 5 候选 / 1.1.8 实装 schema 4 只读命令面）：USAGE、子命令构造器、BUILDERS 派发表。

EM-096 会话家族退役后命令面（agent-context schema_version，2026-12-31 按实装 1.1.8（schema 4）＋
1.1.9 候选（schema 5）校准——task pending/cleanup/terminate 等新面随 f401658 vendored 前滚进 1.1.2，
1.0.81 无此面；EM-121/122 watch-stream＋--card 为 1.1.9 候选面）：
session 族/chat 族/dpms/ask 已退役，会话读取收敛 task 系单入口（task messages --session-id）；
team 族回归（组织域）；task pending/delegation、cleanup 只读两步。
Lynes 1.1.3 起（a35f52a 已出包）：新增 task locate（EM-111 旁路定位）与 self-heal audit
（EM-114 自愈审计）——旧二进制上报未知命令，升级 ease-lynes 后生效。
schema 4 面（EM-120-S1，ease-omnisight develop e56cfcf7 起，随包待发）：task messages 增
--events-only（事件面过滤）＋消息行 subtype/node/verdict 结构化。**1.1.9 候选面**（EM-119-S1
task diagnose＋EM-121-S1 task watch-stream（含 EM-122-S1 --card），2026-12-31 develop 落地，1.1.8 未含待前滚）：
旧二进制上报未知命令＝如实告知需升级，勿改用其他工具旁路。

安全边界同入口（刻意收窄，勿放宽）：命令词只来自 BUILDERS 派发表——本模块只构造 ease-cli
的只读查询命令词，用户参数只填值位，永不充当命令词（派发表之外无任何 ease-cli 命令可达）。
变更类（task create/answer/choose/pause/resume/cancel/retry/terminate、task delegation
cancel/digest、cleanup run、team create、project create、issue create、init、/login、/logout）
一律不可达，走 bash 审批链。退役词（chat/session/dpms/ask）同样不可达。
"""
import json

from ease_support import (
    DAYS_MAX,
    DAYS_MIN,
    LIMIT_MAX,
    LIMIT_MIN,
    SINCE_MAX,
    SINCE_MIN,
    WATCH_TIMEOUT_MAX,
    WATCH_TIMEOUT_MIN,
    int_flag_problem,
    parse_tokens,
    token_problem,
)

USAGE = """ease-cli cli.py — ease-cli skill 固定入口（run_adopted_skill 只读查询派发器，schema 5 候选 / 1.1.8 实装命令面）

用法:
  cli.py status [--json]                            本机实例就绪探针(healthy/recovering/unreachable)
  cli.py whoami                                     当前配置与连接状态
  cli.py project-list [--project <名>] [--json]     列出项目、目录和会话数
  cli.py project-members [--project <名>] [--json]  项目可用成员
  cli.py project-sessions [--project <名>] [--json] 项目会话(编号/标题,定位 sessionId 用)
  cli.py team-list [--agent <id>] [--json]          当前账号团队列表(组织域)
  cli.py team-get --team-id <编号> [--json]          查询团队和成员
  cli.py team-sessions --team-id <编号> [--include-archived] [--json]
                                                    团队会话列表
  cli.py task-list [--session-id <编号>] [--project <名>] [--page <n>] [--pick <示例>] [--full]
                                                    项目需求列表——默认只输出「序号 | 标题 | 状态」
                                                    三要素行(序号=任务A:短引用;详情/盯守用
                                                    task-detail/task-watch <序号> 另查);--full 原始 JSON
  cli.py task-detail <任务id> [--json]              需求详情(状态/结论/进度;任务id=A:/T-code/全id)
  cli.py task-progress <任务id>                     需求进度(同上任务 id 口径,分阶段 ✅/⏳)
  cli.py task-watch <任务id> [--timeout <秒>]       有界等待任务终态:终态 exit 0,
                                                    超时 exit 3(默认 96 秒,入口透传退出码)
  cli.py task-watch-stream [--json] [--card] [--cursor n] [--project <名>] [--timeout <秒>]
                                                    SSE 长驻事件流订阅(四型帧:阶段/终态/问卡/
                                                    健康);--card 须连 --json:逐帧 {type,card,
                                                    cursor,questionKey?,digest?}——card=渲染完成
                                                    可直接推的通知卡文本(问卡含全文/选项逐行/
                                                    答复回环;bot 零呈现逻辑;EM-122);timeout 恒
                                                    显式补 96 防无界(1.1.9 候选,1.1.8 未含)
  cli.py task-diagnose <任务id> [--cursor n] [--limit n]
                                                    单任务六段旁路诊断(状态投影/E7 四要素/
                                                    flow 事件线/迁移线/日志线索/DB 痕迹,纯
                                                    只读;1.1.9 候选,1.1.8 未含)
  cli.py task-summary [--project <名>] [--full]     一行看全局:进行中/待答复/卡住/最近事件
                                                    (--full 全景:每任务阶段/最近动作/分支/完成度)
  cli.py task-pending [--json]                      跨任务「待我决策」盘点(问题摘要+等待时长
                                                    +作答入口;等最久的在前;--json 含 key/digest 原值)
  cli.py task-tree [--session-id <编号>] [--json]   委派组子任务树(组→子任务,含 lane 标记)
  cli.py task-delegation-status <delegationId> [--session-id <编号>]
                                                    委派组状态查询(只读面;cancel/digest 不入)
  cli.py task-messages <sessionId> [--since n] [--limit n] [--json]
                                                    会话消息(分页读;--since 差量游标,取响应
                                                    nextAfterSeq 下轮续读)
  cli.py task-locate <远端任务编号> [--domain remote|local] [--json]
                                                    旁路定位四要素:进展/阻塞点+证据/停留原因/
                                                    故障原因(Lynes 1.1.3 起;id=task_ 前缀
                                                    taskKey 或数字 topicId,非 A:短引用/T-code,
                                                    task-list --full 的 providerTaskId 换算)
  cli.py self-heal-audit [--limit n] [--json]       本地自愈审计留痕查询(登录自动重登/瞬态幂等
                                                    重试/超限升级人工;Lynes 1.1.3 起,纯本地零 RPC)
  cli.py cleanup-preview [--json]                   本地资源清扫只读盘点(零删除副作用)
  cli.py cleanup-report [--json]                    清扫逐项影响报告(类别/大小/时效/判定依据)
  cli.py repo-find <系统名>                          按系统名模糊查询仓库 git 地址
  cli.py issue-recent --assignee <名> [--days n]    近期已派发到 EaseFlow 的 Issue
  cli.py help                                       本用法

示例:
  cli.py status
  cli.py task-list
  cli.py task-detail 42
  cli.py task-pending --json
  cli.py task-messages 42 --since 22 --limit 5
  cli.py task-watch 42 --timeout 5
  cli.py task-watch-stream --json --card --timeout 30
  cli.py task-locate task_227f575b9c21 --domain remote
  cli.py self-heal-audit --limit 20 --json
  cli.py issue-recent --assignee zhangsan --days 14

只读查询;变更类(task create/answer/choose/pause/resume/cancel/retry/terminate、task
delegation cancel/digest、cleanup run、team create、project create、issue create、init、
/login、/logout)走 bash 审批链,不经本入口。退役词(chat/session/dpms/ask)不可达——
会话读取=task-messages --session-id,问题卡发现=task-pending,作答走审批链 task answer。
task/project/team 查询需先 /login 登录(1.0.81 起 --reuse-only 可复用桌面登录态零扫码;
登录态持久)。盯守用 task-watch 有界等待(默认 96 秒;终态 exit 0/超时 exit 3,退出码原样
透传),替代旧「窗口间多次查询」口径,勿自写无界轮询。
二进制解析:EASE_CLI_BIN → PATH(ease-cli) → 回退候选(EASE_CLI_FALLBACK 可覆盖缺省清单)。
"""


_ID_KEYS = ("session_id", "sessionId", "session-id", "task_id", "taskId", "id", "编号", "no", "序号")
_TITLE_KEYS = ("title", "sessionTitle", "name", "标题", "subject", "需求")
_STATUS_KEYS = ("status", "状态", "state")


def _first_str(item, keys):
    for key in keys:
        value = item.get(key)
        if value not in (None, ""):
            return str(value)
    return "-"


def _task_ref(item):
    """任务行序号列（0.9.2 实测口径）：task detail/progress/watch 吃任务 id（非 sessionId）。
    全 id（36 字符 UUID）压缩为平台 A: 短引用（尾 6 hex——watch/detail/progress 实测接受）；
    其次 code（T-…）原文；无任务标识回落通用键（兼容旧形态数据）。"""
    for key in ("id", "task_id", "taskId", "code"):
        value = item.get(key)
        if value in (None, ""):
            continue
        text = str(value)
        if len(text) == 36 and text.count("-") == 4:
            return "A:" + text[-6:]
        return text
    return _first_str(item, _ID_KEYS)


def trim_task_list(text):
    """task list --json 输出裁剪（用户定则：列表只取「序号 | 标题 | 状态」三要素，详情
    用 task-detail <序号> 另查）。解析不出对象数组形态时 fail-open 返回 None（原样透传）。"""
    try:
        data = json.loads(text)
    except ValueError:
        return None
    items = data
    if isinstance(data, dict):
        items = None
        for key in ("data", "list", "tasks", "items", "sessions", "requirements"):
            if isinstance(data.get(key), list):
                items = data[key]
                break
        if items is None:
            return None
    if not isinstance(items, list) or not items:
        return None
    lines = []
    for item in items:
        if not isinstance(item, dict):
            return None
        lines.append(f"{_task_ref(item)} | {_first_str(item, _TITLE_KEYS)} | {_first_str(item, _STATUS_KEYS)}")
    header = f"共 {len(lines)} 条（序号=任务A:短引用 | 标题 | 状态；详情/盯守用 task-detail/task-watch <序号> 另查）："
    return header + "\n" + "\n".join(lines)


def build_status(rest):
    bools, _, positional, problem = parse_tokens(rest, bool_flags=("--json",))
    if problem:
        return None, None, problem
    if positional:
        return None, None, "status 不接受位置参数"
    return ["status"] + (["--json"] if "--json" in bools else []), None, None


def build_whoami(rest):
    _, _, positional, problem = parse_tokens(rest)
    if problem:
        return None, None, problem
    if positional:
        return None, None, "whoami 不接受位置参数"
    return ["whoami"], None, None


def _build_list_cmd(rest, cmd_argv, name):
    """list 型通用构造：--project <名> + --json，无位置参数。"""
    bools, values, positional, problem = parse_tokens(rest, bool_flags=("--json",), value_flags=("--project",))
    if problem:
        return None, None, problem
    if positional:
        return None, None, f"{name} 不接受位置参数"
    argv = list(cmd_argv)
    if "--json" in bools:
        argv.append("--json")
    if "--project" in values:
        problem = token_problem(values["--project"], "--project")
        if problem:
            return None, None, problem
        argv.extend(("--project", values["--project"]))
    return argv, None, None


def build_project_list(rest):
    return _build_list_cmd(rest, ("project", "list"), "project-list")


def build_project_members(rest):
    """project members：项目可用成员（--project 过滤/--json）。"""
    return _build_list_cmd(rest, ("project", "members"), "project-members")


def build_project_sessions(rest):
    """project sessions：项目会话（编号/标题；--project 过滤/--json）——sessionId 定位来源。"""
    return _build_list_cmd(rest, ("project", "sessions"), "project-sessions")


def build_team_list(rest):
    """team list（1.0.81 组织域回归）：当前账号团队列表；可选 --agent <id> 过滤 + --json。"""
    bools, values, positional, problem = parse_tokens(rest, bool_flags=("--json",), value_flags=("--agent",))
    if problem:
        return None, None, problem
    if positional:
        return None, None, "team-list 不接受位置参数"
    argv = ["team", "list"]
    if "--agent" in values:
        problem = token_problem(values["--agent"], "--agent")
        if problem:
            return None, None, problem
        argv.extend(("--agent", values["--agent"]))
    if "--json" in bools:
        argv.append("--json")
    return argv, None, None


def _team_id_argv(rest, cmd_argv, name, extra_bool_flags=()):
    """team get/sessions 通用构造：--team-id 必填 + --json + 可选 bool flag。"""
    bools, values, positional, problem = parse_tokens(
        rest, bool_flags=("--json",) + tuple(extra_bool_flags), value_flags=("--team-id",))
    if problem:
        return None, None, problem
    if positional:
        return None, None, f"{name} 不接受位置参数"
    if "--team-id" not in values:
        return None, None, f"{name} 需要 --team-id <编号>（team-list 查询）"
    problem = token_problem(values["--team-id"], "--team-id")
    if problem:
        return None, None, problem
    argv = list(cmd_argv) + ["--team-id", values["--team-id"]]
    for flag in extra_bool_flags:
        if flag in bools:
            argv.append(flag)
    if "--json" in bools:
        argv.append("--json")
    return argv, None, None


def build_team_get(rest):
    """team get：查询团队和成员（--team-id 必填）。"""
    return _team_id_argv(rest, ("team", "get"), "team-get")


def build_team_sessions(rest):
    """team sessions：团队会话列表（--team-id 必填；--include-archived 含归档）。"""
    return _team_id_argv(rest, ("team", "sessions"), "team-sessions", extra_bool_flags=("--include-archived",))


def _build_id_query(rest, cmd_argv, name, extra_value_flags=(), extra_bool_flags=(), emit_positional=False, id_label="session_id", id_hint=None):
    """单 id 查询通用构造：位置参数 → --session-id（或 emit_positional 直传）；可选
    --limit/--since/--timeout/--json 等附加 flag。id_label/id_hint 区分任务 id 与会话 id
    （实测：task detail/progress/watch 吃任务 id，messages 吃 session id）。"""
    bools, values, positional, problem = parse_tokens(
        rest, bool_flags=("--json",) + tuple(extra_bool_flags),
        value_flags=tuple(extra_value_flags))
    if problem:
        return None, None, problem
    if len(positional) != 1:
        return None, None, f"{name} 需要 1 个位置参数（{id_hint or id_label}）"
    problem = token_problem(positional[0], id_label)
    if problem:
        return None, None, problem
    argv = list(cmd_argv) + ([positional[0]] if emit_positional else ["--session-id", positional[0]])
    if "--json" in bools:
        argv.append("--json")
    for flag in extra_bool_flags:
        if flag in bools:
            argv.append(flag)
    int_ranges = {
        "--limit": (LIMIT_MIN, LIMIT_MAX),
        "--since": (SINCE_MIN, SINCE_MAX),
        "--cursor": (SINCE_MIN, SINCE_MAX),
        "--timeout": (WATCH_TIMEOUT_MIN, WATCH_TIMEOUT_MAX),
    }
    for flag in extra_value_flags:
        if flag in values:
            if flag in int_ranges:
                low, high = int_ranges[flag]
                number, problem = int_flag_problem(values, flag, low, high)
                if problem:
                    return None, None, problem
                argv.extend((flag, str(number)))
            else:
                problem = token_problem(values[flag], flag)
                if problem:
                    return None, None, problem
                argv.extend((flag, values[flag]))
    return argv, None, None


_TASK_ID_HINT = "任务 id：A:短引用/T-code/全 id，用 task-list 查询（不是 sessionId）"


def build_task_detail(rest):
    return _build_id_query(rest, ("task", "detail"), "task-detail", emit_positional=True, id_label="任务 id", id_hint=_TASK_ID_HINT)


def build_task_progress(rest):
    return _build_id_query(rest, ("task", "progress"), "task-progress", emit_positional=True, id_label="任务 id", id_hint=_TASK_ID_HINT)


def build_task_watch(rest):
    """task watch <任务id>（EM-094-S1）：有界等待任务终态——只等待＋查询，无变更。
    终态 exit 0／超时 exit 3（退出码原样透传，调用方可判态）；--timeout 钳位 1..110。
    任务 id = A:短引用/T-code/全 id（task-list 序号列；create 回执的「派发 <短id>」不是本引用）。"""
    return _build_id_query(
        rest, ("task", "watch"), "task-watch",
        extra_value_flags=("--timeout",), emit_positional=True, id_label="任务 id", id_hint=_TASK_ID_HINT)

def build_task_watch_stream(rest):
    """task watch-stream（EM-121-S1＋EM-122-S1，1.1.9 候选面——1.1.8 未含）：长驻 SSE 事件流
    订阅——四型帧（阶段/终态/问卡/健康），--json 逐帧一行原样帧对象；--card（须与 --json 连用）
    逐帧输出 {type, card, cursor, questionKey?, digest?}——card＝渲染完成可直接推送的通知卡文本
    （问卡含 1000 限宽全文/选项逐行/task answer 答复回环行；bot 零呈现逻辑，EM-122）；EOF
    exit 0＋末帧游标回显、静默超时 exit 3；断线以 --cursor <末帧游标> 重启续订（0=全量重放；
    缺省=当前高水位起订不回放），无自动重连（调用方按退出码自编排）。**timeout 恒显式**
    （缺省补 96，钳位 1..110）——固化入口绝不无界订阅；一般盯守仍用 task-watch，本入口用于
    事件流帧消费/桥数据面对账/推卡场景。"""
    bools, values, positional, problem = parse_tokens(
        rest, bool_flags=("--json", "--card"), value_flags=("--cursor", "--project", "--timeout"))
    if problem:
        return None, None, problem
    if positional:
        return None, None, "task-watch-stream 不接受位置参数（订阅当前范围事件流，非单任务查询）"
    has_card = "--card" in bools
    if has_card and "--json" not in bools:
        return None, None, "--card 须与 --json 连用（卡面输出为 JSON 行）"
    argv = ["task", "watch-stream"]
    if "--json" in bools:
        argv.append("--json")
    if has_card:
        argv.append("--card")
    if "--timeout" in values:
        number, problem = int_flag_problem(values, "--timeout", WATCH_TIMEOUT_MIN, WATCH_TIMEOUT_MAX)
        if problem:
            return None, None, problem
    else:
        number = 96
    argv.extend(("--timeout", str(number)))
    if "--cursor" in values:
        number, problem = int_flag_problem(values, "--cursor", SINCE_MIN, SINCE_MAX)
        if problem:
            return None, None, problem
        argv.extend(("--cursor", str(number)))
    if "--project" in values:
        problem = token_problem(values["--project"], "--project")
        if problem:
            return None, None, problem
        argv.extend(("--project", values["--project"]))
    return argv, None, None


def build_task_summary(rest):
    """task summary：一行看全局——进行中/待答复/卡住/最近事件，含执行域标记。
    只读（create 回执推荐的即时状态入口）；--project 过滤；--full 全景（每任务阶段/最近动作/
    分支/完成度/等待信号）。CLI 未收录 --json，传了 fail-closed 拒。"""
    bools, values, positional, problem = parse_tokens(rest, bool_flags=("--full",), value_flags=("--project",))
    if problem:
        return None, None, problem
    if positional:
        return None, None, "task-summary 不接受位置参数"
    argv = ["task", "summary"]
    if "--full" in bools:
        argv.append("--full")
    if "--project" in values:
        problem = token_problem(values["--project"], "--project")
        if problem:
            return None, None, problem
        argv.extend(("--project", values["--project"]))
    return argv, None, None


def build_task_pending(rest):
    """task pending（EM-109）：跨任务「待我决策」盘点——只读纯投影（摘要＋等待时长＋作答入口，
    含 CLI 提交的任务，等最久的在前）；--json 行内含 key/digest 原值（答复走审批链 task answer）。"""
    bools, _, positional, problem = parse_tokens(rest, bool_flags=("--json",))
    if problem:
        return None, None, problem
    if positional:
        return None, None, "task-pending 不接受位置参数"
    return ["task", "pending"] + (["--json"] if "--json" in bools else []), None, None


def build_task_tree(rest):
    """task tree（EM-093-S1）：委派组子任务树（组→子任务，含 lane 标记）——只读。
    无位置参数；可选 --session-id <编号>（ease-cli 侧必填项由本入口按需透传）。"""
    bools, values, positional, problem = parse_tokens(
        rest, bool_flags=("--json",), value_flags=("--session-id",))
    if problem:
        return None, None, problem
    if positional:
        return None, None, "task-tree 不接受位置参数"
    argv = ["task", "tree"]
    if "--session-id" in values:
        problem = token_problem(values["--session-id"], "--session-id")
        if problem:
            return None, None, problem
        argv.extend(("--session-id", values["--session-id"]))
    if "--json" in bools:
        argv.append("--json")
    return argv, None, None


def build_task_delegation_status(rest):
    """task delegation status <delegationId>（EM-093-S1 只读面）：委派组状态查询。
    命令词钉死 status（cancel 变更类、digest 不入派发表）；可选 --session-id 限定。"""
    bools, values, positional, problem = parse_tokens(rest, value_flags=("--session-id",))
    if problem:
        return None, None, problem
    if len(positional) != 1:
        return None, None, "task-delegation-status 需要 1 个位置参数（delegationId）"
    problem = token_problem(positional[0], "delegationId")
    if problem:
        return None, None, problem
    argv = ["task", "delegation", "status", positional[0]]
    if "--session-id" in values:
        problem = token_problem(values["--session-id"], "--session-id")
        if problem:
            return None, None, problem
        argv.extend(("--session-id", values["--session-id"]))
    return argv, None, None


def build_task_messages(rest):
    """task messages --session-id <S>（EM-096 保留，原 session messages 承接）：差量游标 --since
    （取响应 nextAfterSeq 下轮续读——events 桥断点续读依赖）＋ --limit 分页；--events-only
    （EM-120，schema 4 起）滤周期心跳与用户自身消息——事件流消费面（游标语义不变）。"""
    return _build_id_query(
        rest, ("task", "messages"), "task-messages",
        extra_value_flags=("--limit", "--since"), extra_bool_flags=("--events-only",))


# EM-111-S2 task locate 的 id 口径（Lynes 1.1.3 起）：远端任务编号——task_ 前缀 taskKey 或数字
# topicId。与 task detail/progress/watch 的 A:短引用/T-code 口径不同，A:/T-code 传入即拒
# （防串口径：task-list --full 的 providerTaskId 字段才是换算来源）。
_LOCATE_ID_PREFIXES = ("task_",)


def _locate_id_problem(value):
    text = value.strip()
    if text != value:
        return "task-locate 的任务编号含首尾空白"
    lowered = text.lower()
    if not (any(lowered.startswith(p) and len(text) > len(p) and text[len(p):].isalnum() for p in _LOCATE_ID_PREFIXES)
            or text.isdigit()):
        return "task-locate 吃远端任务编号（task_ 前缀 taskKey 或数字 topicId），不是 A:短引用/T-code——用 task-list --full 查 providerTaskId 换算"
    return None


def build_task_locate(rest):
    """task locate <远端任务编号>（EM-111-S2，Lynes 1.1.3 起）：旁路定位四要素——进展/阻塞点＋
    证据/停留原因/故障原因一次拿齐，等待证据化（「在等」与「为什么在等」同交付）。
    --domain remote（缺省，云端）/local（本地实例）；只读零写。id 口径与 task detail/watch 不同
    （远端任务编号，非 A:短引用/T-code）——串口径 fail-closed 拒并给换算指引。"""
    bools, values, positional, problem = parse_tokens(
        rest, bool_flags=("--json",), value_flags=("--domain",))
    if problem:
        return None, None, problem
    if len(positional) != 1:
        return None, None, "task-locate 需要 1 个位置参数（远端任务编号：task_ 前缀 taskKey 或数字 topicId，task-list --full 的 providerTaskId）"
    problem = token_problem(positional[0], "远端任务编号") or _locate_id_problem(positional[0])
    if problem:
        return None, None, problem
    if "--domain" in values and values["--domain"] not in ("remote", "local"):
        return None, None, "--domain 仅支持 remote（缺省，云端）或 local（本地实例）"
    argv = ["task", "locate", positional[0]]
    if "--json" in bools:
        argv.append("--json")
    if "--domain" in values:
        argv.extend(("--domain", values["--domain"]))
    return argv, None, None


def build_task_diagnose(rest):
    """task diagnose <任务id>（EM-119-S1，1.1.9 候选面——1.1.8 未含）：旁路诊断稳定入口——
    一条命令六段（状态投影/E7 locate 四要素/事件线带游标/本地迁移线/日志检索线索/DB 痕迹
    位置），纯只读零写，某段不可达如实标注不编造；--cursor/--limit 事件线分页。
    任务 id 口径同 task detail/progress/watch（A:短引用/T-code/全 id）。"""
    return _build_id_query(
        rest, ("task", "diagnose"), "task-diagnose",
        extra_value_flags=("--limit", "--cursor", "--project", "--workspace"),
        emit_positional=True, id_label="任务 id", id_hint=_TASK_ID_HINT)

def build_self_heal_audit(rest):
    """self-heal audit（EM-114-S1，Lynes 1.1.3 起）：本地自愈审计留痕只读查询——登录自动重登/
    瞬态幂等重试/超限升级人工；--limit 默认 50；纯本地零 RPC（读 <EASE_DIR>/self-heal-audit.jsonl）。"""
    bools, values, positional, problem = parse_tokens(
        rest, bool_flags=("--json",), value_flags=("--limit",))
    if problem:
        return None, None, problem
    if positional:
        return None, None, "self-heal-audit 不接受位置参数"
    argv = ["self-heal", "audit"]
    if "--json" in bools:
        argv.append("--json")
    if "--limit" in values:
        limit, problem = int_flag_problem(values, "--limit", 1, 1000)
        if problem:
            return None, None, problem
        argv.extend(("--limit", str(limit)))
    return argv, None, None


def build_task_list(rest):
    """task list：恒 --json；默认裁剪为三要素行，--full 输出原始 JSON（--full 是入口本地
    flag，不透传给 ease-cli）；--page 翻页/--pick 沿列表末尾示例换序号。"""
    bools, values, positional, problem = parse_tokens(
        rest, bool_flags=("--full",), value_flags=("--session-id", "--project", "--page", "--pick"))
    if problem:
        return None, None, problem
    if positional:
        return None, None, "task-list 不接受位置参数"
    argv = ["task", "list", "--json"]
    if "--page" in values:
        page, problem = int_flag_problem(values, "--page", 1, 10000)
        if problem:
            return None, None, problem
        argv.extend(("--page", str(page)))
    for flag in ("--session-id", "--project", "--pick"):
        if flag in values:
            problem = token_problem(values[flag], flag)
            if problem:
                return None, None, problem
            argv.extend((flag, values[flag]))
    trimmer = None if "--full" in bools else trim_task_list
    return argv, trimmer, None


def build_cleanup_preview(rest):
    """cleanup preview（EM-110）：本地资源清扫只读盘点——零删除副作用。run（删除执行）不入派发表。"""
    bools, _, positional, problem = parse_tokens(rest, bool_flags=("--json",))
    if problem:
        return None, None, problem
    if positional:
        return None, None, "cleanup-preview 不接受位置参数"
    return ["cleanup", "preview"] + (["--json"] if "--json" in bools else []), None, None


def build_cleanup_report(rest):
    """cleanup report（EM-110）：清扫逐项影响报告（类别/大小/时效/判定依据）——只读零删除。"""
    bools, _, positional, problem = parse_tokens(rest, bool_flags=("--json",))
    if problem:
        return None, None, problem
    if positional:
        return None, None, "cleanup-report 不接受位置参数"
    return ["cleanup", "report"] + (["--json"] if "--json" in bools else []), None, None


def build_repo_find(rest):
    _, _, positional, problem = parse_tokens(rest)
    if problem:
        return None, None, problem
    if len(positional) != 1:
        return None, None, "repo-find 需要 1 个位置参数（系统名）"
    problem = token_problem(positional[0], "系统名")
    if problem:
        return None, None, problem
    return ["repo", "find", "--system", positional[0]], None, None


def build_issue_recent(rest):
    _, values, positional, problem = parse_tokens(rest, value_flags=("--assignee", "--days"))
    if problem:
        return None, None, problem
    if positional:
        return None, None, "issue-recent 不接受位置参数"
    if "--assignee" not in values:
        return None, None, "issue-recent 需要 --assignee <指派人>"
    problem = token_problem(values["--assignee"], "--assignee")
    if problem:
        return None, None, problem
    argv = ["issue", "recent", "--assignee", values["--assignee"]]
    if "--days" in values:
        days, problem = int_flag_problem(values, "--days", DAYS_MIN, DAYS_MAX)
        if problem:
            return None, None, problem
        argv.extend(("--days", str(days)))
    return argv, None, None


BUILDERS = {
    "status": build_status,
    "whoami": build_whoami,
    "project-list": build_project_list,
    "project-members": build_project_members,
    "project-sessions": build_project_sessions,
    "team-list": build_team_list,
    "team-get": build_team_get,
    "team-sessions": build_team_sessions,
    "task-list": build_task_list,
    "task-detail": build_task_detail,
    "task-progress": build_task_progress,
    "task-watch": build_task_watch,
    "task-watch-stream": build_task_watch_stream,
    "task-summary": build_task_summary,
    "task-pending": build_task_pending,
    "task-tree": build_task_tree,
    "task-delegation-status": build_task_delegation_status,
    "task-messages": build_task_messages,
    "task-locate": build_task_locate,
    "task-diagnose": build_task_diagnose,
    "self-heal-audit": build_self_heal_audit,
    "cleanup-preview": build_cleanup_preview,
    "cleanup-report": build_cleanup_report,
    "repo-find": build_repo_find,
    "issue-recent": build_issue_recent,
}
