#!/usr/bin/env python3
"""ease-cli 固化入口命令层（ease-cli 0.9.2 只读命令面）：USAGE、子命令构造器、BUILDERS 派发表。

安全边界同入口（刻意收窄，勿放宽）：命令词只来自 BUILDERS 派发表——本模块只构造 ease-cli
的只读查询命令词，用户参数只填值位，永不充当命令词（派发表之外无任何 ease-cli 命令可达）。
变更类（task create/answer/pause/resume/cancel/retry、session send/answer、chat session send、
chat workspace switch/mkdir、chat question answer、issue create、init、/login、/logout、
choose、ask）一律不可达，走 bash 审批链。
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

USAGE = """ease-cli cli.py — ease-cli skill 固定入口（run_adopted_skill 只读查询派发器，ease-cli 0.9.2 命令面）

用法:
  cli.py status [--json]                            本机实例就绪探针(healthy/recovering/unreachable)
  cli.py whoami                                     当前配置与连接状态
  cli.py chat-status                                Lynes harness 连接检查
  cli.py chat-agent-list [--ready-only]             Lynes 成员查询(--ready-only 只看就绪)
  cli.py chat-agent-connectors                      Lynes 连接器查询
  cli.py project-list [--project <名>] [--json]     列出项目、目录和会话数
  cli.py project-members [--project <名>] [--json]  项目可用成员(team list 的 0.9.2 替代)
  cli.py project-sessions [--project <名>] [--json] 项目会话(编号/标题/创建时间)
  cli.py session-list [--project <名>] [--json]     会话编号、项目和标题(任务序号的来源)
  cli.py session-get <session_id> [--json]          会话详情、进度和问题卡
  cli.py session-messages <session_id> [--since n] [--limit n] [--json]
                                                    会话消息(分页读;--since 差量游标,取响应
                                                    nextAfterSeq 下轮续读)
  cli.py task-list [--session-id <编号>] [--project <名>] [--full]
                                                    项目需求列表——默认只输出「序号 | 标题 | 状态」
                                                    三要素行(序号=任务A:短引用;详情/盯守用
                                                    task-detail/task-watch <序号> 另查);--full 原始 JSON
  cli.py task-detail <任务id> [--json]              需求详情(状态/结论/进度;任务id=A:/T-code/全id)
  cli.py task-progress <任务id>                     需求进度(同上任务 id 口径)
  cli.py task-watch <任务id> [--timeout <秒>]       有界等待任务终态:终态 exit 0,
                                                    超时 exit 3(默认 96 秒,入口透传退出码)
  cli.py task-summary [--project <名>]              一行看全局:进行中/待答复/卡住/最近事件(0.9.2)
  cli.py task-tree [--session-id <编号>]            委派组子任务树(组→子任务,含 lane 标记)
  cli.py task-messages <session_id> [--limit n] [--json]      读取指定会话的消息
  cli.py repo-find <系统名>                          按系统名模糊查询仓库 git 地址
  cli.py issue-recent --assignee <名> [--days n]    近期已派发到 EaseFlow 的 Issue
  cli.py dpms <编号> [--plan] [--json]              按 DPMS 系统需求/发布计划编号查会话
  cli.py help                                       本用法

示例:
  cli.py status
  cli.py task-list
  cli.py task-detail 42
  cli.py session-messages 42 --limit 20
  cli.py session-messages 42 --since 22 --limit 5
  cli.py task-watch 42 --timeout 5
  cli.py issue-recent --assignee zhangsan --days 14

只读查询;变更类(task create/answer/pause/resume/cancel/retry、session send/answer、chat
session send、chat workspace switch/mkdir、chat question answer、issue create、init、
/login、/logout、choose、ask)走 bash 审批链,不经本入口。task/session/project 查询需先
/login 登录(一次性,登录态持久)。盯守用 task-watch 有界等待(0.9.2 内置,默认 96 秒;终态
exit 0/超时 exit 3,退出码原样透传),替代旧「窗口间多次查询」口径,勿自写无界轮询。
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


def build_chat_status(rest):
    _, _, positional, problem = parse_tokens(rest)
    if problem:
        return None, None, problem
    if positional:
        return None, None, "chat-status 不接受位置参数"
    return ["chat", "status"], None, None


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
    """project members（0.9.2）：项目可用成员——team list 的 0.9.2 替代（--project 过滤/--json）。"""
    return _build_list_cmd(rest, ("project", "members"), "project-members")


def build_project_sessions(rest):
    """project sessions（0.9.2）：项目会话（编号/标题/创建时间；--project 过滤/--json）。"""
    return _build_list_cmd(rest, ("project", "sessions"), "project-sessions")


def build_chat_agent_list(rest):
    """chat agent list（0.9.2，Lynes）：成员查询；--ready-only 只看就绪成员（派工前核验面）。"""
    bools, _, positional, problem = parse_tokens(rest, bool_flags=("--ready-only",))
    if problem:
        return None, None, problem
    if positional:
        return None, None, "chat-agent-list 不接受位置参数"
    return ["chat", "agent", "list"] + (["--ready-only"] if "--ready-only" in bools else []), None, None


def build_chat_agent_connectors(rest):
    """chat agent connectors（0.9.2，Lynes）：连接器查询，无 flag。"""
    _, _, positional, problem = parse_tokens(rest)
    if problem:
        return None, None, problem
    if positional:
        return None, None, "chat-agent-connectors 不接受位置参数"
    return ["chat", "agent", "connectors"], None, None


def build_session_list(rest):
    return _build_list_cmd(rest, ("session", "list"), "session-list")


def _build_id_query(rest, cmd_argv, name, extra_value_flags=(), extra_bool_flags=(), emit_positional=False, id_label="session_id", id_hint=None):
    """单 id 查询通用构造：位置参数 → --session-id（或 emit_positional 直传）；可选
    --limit/--since/--timeout/--json 等附加 flag。id_label/id_hint 区分任务 id 与会话 id
    （0.9.2 实测：task detail/progress/watch 吃任务 id，session/tree/messages 吃 session id）。"""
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


def build_session_get(rest):
    return _build_id_query(rest, ("session", "get"), "session-get")


def build_session_messages(rest):
    return _build_id_query(
        rest, ("session", "messages"), "session-messages",
        extra_value_flags=("--limit", "--since"))


_TASK_ID_HINT = "任务 id：A:短引用/T-code/全 id，用 task-list 查询（不是 sessionId）"


def build_task_detail(rest):
    return _build_id_query(rest, ("task", "detail"), "task-detail", emit_positional=True, id_label="任务 id", id_hint=_TASK_ID_HINT)


def build_task_progress(rest):
    return _build_id_query(rest, ("task", "progress"), "task-progress", emit_positional=True, id_label="任务 id", id_hint=_TASK_ID_HINT)


def build_task_watch(rest):
    """task watch <任务id>（0.9.2 EM-094-S1）：有界等待任务终态——只等待＋查询，无变更。
    终态 exit 0／超时 exit 3（退出码原样透传，调用方可判态）；--timeout 钳位 1..110。
    任务 id = A:短引用/T-code/全 id（task-list 序号列；create 回执的「派发 <短id>」不是本引用）。"""
    return _build_id_query(
        rest, ("task", "watch"), "task-watch",
        extra_value_flags=("--timeout",), emit_positional=True, id_label="任务 id", id_hint=_TASK_ID_HINT)


def build_task_summary(rest):
    """task summary（0.9.2）：一行看全局——进行中/待答复/卡住/最近事件，含执行域标记。
    只读（create 回执推荐的即时状态入口）；仅 --project（CLI 未收录 --json，传了 fail-closed 拒）。"""
    _, values, positional, problem = parse_tokens(rest, value_flags=("--project",))
    if problem:
        return None, None, problem
    if positional:
        return None, None, "task-summary 不接受位置参数"
    argv = ["task", "summary"]
    if "--project" in values:
        problem = token_problem(values["--project"], "--project")
        if problem:
            return None, None, problem
        argv.extend(("--project", values["--project"]))
    return argv, None, None


def build_task_tree(rest):
    """task tree（0.9.2 EM-093-S1）：委派组子任务树（组→子任务，含 lane 标记）——只读。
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


def build_task_messages(rest):
    return _build_id_query(rest, ("task", "messages"), "task-messages", extra_value_flags=("--limit",))


def build_task_list(rest):
    """task list：恒 --json；默认裁剪为三要素行，--full 输出原始 JSON（--full 是入口本地
    flag，不透传给 ease-cli）。"""
    bools, values, positional, problem = parse_tokens(
        rest, bool_flags=("--full",), value_flags=("--session-id", "--project"))
    if problem:
        return None, None, problem
    if positional:
        return None, None, "task-list 不接受位置参数"
    argv = ["task", "list", "--json"]
    for flag in ("--session-id", "--project"):
        if flag in values:
            problem = token_problem(values[flag], flag)
            if problem:
                return None, None, problem
            argv.extend((flag, values[flag]))
    trimmer = None if "--full" in bools else trim_task_list
    return argv, trimmer, None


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


def build_dpms(rest):
    bools, _, positional, problem = parse_tokens(rest, bool_flags=("--plan", "--json"))
    if problem:
        return None, None, problem
    if len(positional) != 1:
        return None, None, "dpms 需要 1 个位置参数（DPMS 编号）"
    problem = token_problem(positional[0], "DPMS 编号")
    if problem:
        return None, None, problem
    argv = ["dpms", positional[0]]
    if "--plan" in bools:
        argv.append("--plan")
    if "--json" in bools:
        argv.append("--json")
    return argv, None, None


BUILDERS = {
    "status": build_status,
    "whoami": build_whoami,
    "chat-status": build_chat_status,
    "chat-agent-list": build_chat_agent_list,
    "chat-agent-connectors": build_chat_agent_connectors,
    "project-list": build_project_list,
    "project-members": build_project_members,
    "project-sessions": build_project_sessions,
    "session-list": build_session_list,
    "session-get": build_session_get,
    "session-messages": build_session_messages,
    "task-list": build_task_list,
    "task-detail": build_task_detail,
    "task-progress": build_task_progress,
    "task-watch": build_task_watch,
    "task-summary": build_task_summary,
    "task-tree": build_task_tree,
    "task-messages": build_task_messages,
    "repo-find": build_repo_find,
    "issue-recent": build_issue_recent,
    "dpms": build_dpms,
}
