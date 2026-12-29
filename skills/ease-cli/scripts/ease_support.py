#!/usr/bin/env python3
"""ease-cli 固化入口支撑层：常量、值位白名单校验、二进制解析（scripts/cli.py 薄派发的实现模块）。

安全边界同入口（fail-closed）：值位校验非空/长度/控制字符/未知 flag 一律拒；二进制解析只做
只读探测（isfile/access），死链逐个跳过——本模块不含任何 subprocess 执行（执行在 cli.py main 单点）。
"""
import os
import shutil
from pathlib import Path

DAYS_MIN, DAYS_MAX = 1, 365
LIMIT_MIN, LIMIT_MAX = 1, 200  # messages --limit 钳位
SINCE_MIN, SINCE_MAX = 0, 10_000_000  # messages --since 差量游标钳位（seq 单调递增，0=从头）
WATCH_TIMEOUT_MIN, WATCH_TIMEOUT_MAX = 1, 110  # task watch --timeout 钳位（<115s 入口兜底，防与杀钟竞速）
VALUE_MAX = 128  # 单个值参数长度上限（字符）
SUBPROCESS_TIMEOUT = 115  # 兜底超时：低于宿主 run_adopted_skill 120s 执行预算

DEFAULT_FALLBACKS = (
    "/usr/local/bin/ease-cli",
    "/opt/ease-lynes/resources/ease-cli/ease-linux-arm64",
)


def token_problem(value, what):
    """值位通用校验：非空、≤VALUE_MAX 字符、无控制字符（argv 直传无注入面，此处防异常输入）。"""
    if not value:
        return f"{what}不能为空"
    if len(value) > VALUE_MAX:
        return f"{what}超长（>{VALUE_MAX} 字符）"
    if any(ord(ch) < 0x20 or ord(ch) == 0x7F for ch in value):
        return f"{what}含控制字符"
    return None


def parse_tokens(rest, bool_flags=(), value_flags=()):
    """白名单解析：返回 (bools, values, positional, 错误)。未知 flag/缺值 fail-closed。"""
    bools, values, positional = set(), {}, []
    index = 0
    while index < len(rest):
        token = rest[index]
        if token in bool_flags:
            bools.add(token)
            index += 1
        elif token in value_flags:
            if index + 1 >= len(rest):
                return None, None, None, f"{token} 缺少值"
            values[token] = rest[index + 1]
            index += 2
        elif token.startswith("-"):
            return None, None, None, f"未知 flag {token}"
        else:
            positional.append(token)
            index += 1
    return bools, values, positional, None


def int_flag_problem(values, flag, low, high):
    """整数值 flag 校验：非整数/越界即拒，返回 (整数, 错误)。"""
    if flag not in values:
        return None, None
    try:
        number = int(values[flag])
    except ValueError:
        return None, f"{flag} 需要整数（得到 {values[flag]!r}）"
    if not low <= number <= high:
        return None, f"{flag} 超出范围 {low}..{high}"
    return number, None


def default_ease_dir():
    """EASE_DIR 缺省值——登录态/配置单源 <stateDir>/.ease（2026-12-29 修复）。

    宿主两条执行路径 HOME 不对称（bash 卡 HOME=<stateDir>，python 入口继承 serve HOME），
    ease-cli 按 EASE_DIR || $HOME/.ease 找 session/config——本入口注入 EASE_DIR 与 bash 卡
    收敛到同一存储。stateDir = MINIPIBOT_STATE_DIR（宿主两路径均注入）或 ~/.minipibot 兜底
    （终端直跑），与 orca skill default_data_root 同约定。"""
    state_dir = os.environ.get("MINIPIBOT_STATE_DIR") or str(Path.home() / ".minipibot")
    return str(Path(state_dir) / ".ease")


def child_env():
    """子进程 env：全量继承＋EASE_DIR setdefault（显式设置——含 <stateDir>/.env 注入——优先）。"""
    env = dict(os.environ)
    env.setdefault("EASE_DIR", default_ease_dir())
    return env


def resolve_binary():
    """EASE_CLI_BIN → PATH(ease-cli) → 回退候选；死链逐个跳过，全失败返回 (None, 探测清单)。"""
    candidates, probed = [], []

    def probe(candidate):
        candidates.append(candidate)
        probed.append(candidate)
        try:
            return os.path.isfile(candidate) and os.access(candidate, os.X_OK)
        except OSError:
            return False

    explicit = os.environ.get("EASE_CLI_BIN")
    if explicit and probe(explicit):
        return explicit, None
    found = shutil.which("ease-cli")
    if found and probe(found):
        return found, None
    fallback_env = os.environ.get("EASE_CLI_FALLBACK")
    fallbacks = fallback_env.split(os.pathsep) if fallback_env else list(DEFAULT_FALLBACKS)
    for candidate in fallbacks:
        if candidate and probe(candidate):
            return candidate, None
    return None, probed
