#!/usr/bin/env python3
"""orca skill 固定入口（scripts/cli.py）——run_adopted_skill 的只读查询派发器。

到达路径：/skill solidify orca 采纳后，聊天内经 run_adopted_skill(skillName="orca",
args=[...]) 免审批执行本文件（python3 真实路径直跑、argv 直传，不经 shell）。

子命令（只转发 scripts/ 下三个只读查询 sibling，真实路径 + argv 直传）：
  tasks  <args...>   → orca-tasks（按日期/状态查询编排任务，--help 看全量参数）
  help   <args...>   → orca-help（orca CLI 用法/schema 查询）
  status <args...>   → orca-status（一键全景：runs+tasks+workers+桥状态，BRD-044 B1）

安全边界（刻意收窄，勿放宽）：只派发上述只读查询，绝不透传 orca-ide 命令面——
变更类命令必须经 orca_exec 受管工具（只读白名单直跑 / 变更类审批卡，BRD-037）。
本入口若开放任意命令透传，即绕过审批语义（2026-12-22 em065 手写 worker-show
诊断脚本弹审批卡的同族事故，根因是缺合法脚本通道，不是要开放执行面）。

环境：ORCA_USER_DATA_PATH 缺省时按宿主同款约定补默认值
（<stateDir>/.config/orca，stateDir = MINIPIBOT_STATE_DIR 或 ~/.minipibot）；
显式设置（含 <stateDir>/.env 注入进程环境）优先。ORCA_BIN/ORCA_IDE_BIN 原样
透传由 sibling 自行解析二进制。sibling 内容由整包指纹 pin（漂移即拒），
退出码原样透传。
"""
import os
import subprocess
import sys
from pathlib import Path

SCRIPTS_DIR = Path(__file__).resolve().parent
SUBCOMMANDS = {
    "tasks": SCRIPTS_DIR / "orca-tasks",
    "help": SCRIPTS_DIR / "orca-help",
    "status": SCRIPTS_DIR / "orca-status",
}
USAGE = """orca cli.py — orca skill 固定入口（run_adopted_skill 只读查询派发器）

用法:
  cli.py tasks <args...>   按日期/状态查询编排任务(转发 orca-tasks)
  cli.py help  <args...>   查询 orca CLI 用法/schema(转发 orca-help)
  cli.py status <args...>  一键全景:runs+tasks+workers+桥状态(转发 orca-status)

示例:
  cli.py tasks --status running
  cli.py tasks --date 2026-12-22 --status all --json
  cli.py tasks --run run_xxx --full
  cli.py help --search terminal
  cli.py status
  cli.py status --full --json

只读查询;变更类 orca 命令请走 orca_exec(审批语义),不经本入口。
"""


def default_data_root():
    """ORCA_USER_DATA_PATH 缺省值——与宿主 config.orca.userDataPath 缺省同约定。"""
    state_dir = os.environ.get("MINIPIBOT_STATE_DIR") or str(Path.home() / ".minipibot")
    return str(Path(state_dir) / ".config" / "orca")


def main(argv):
    if not argv or argv[0] in ("-h", "--help"):
        print(USAGE.strip())
        return 0
    sub, rest = argv[0], argv[1:]
    target = SUBCOMMANDS.get(sub)
    if target is None:
        print(f"未知子命令:{sub}(可用:tasks / help / status;--help 查看用法)", file=sys.stderr)
        return 2
    if not target.is_file():
        print(f"派发目标缺失:{target}(skill 包不完整,请重装 orca skill)", file=sys.stderr)
        return 1
    env = dict(os.environ)
    env.setdefault("ORCA_USER_DATA_PATH", default_data_root())
    proc = subprocess.run([sys.executable, str(target), *rest], env=env)
    return proc.returncode


if __name__ == "__main__":
    sys.exit(main(sys.argv[1:]))
