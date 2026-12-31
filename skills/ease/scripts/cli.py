#!/usr/bin/env python3
"""ease-cli skill 固定入口（scripts/cli.py）——run_adopted_skill 的只读查询派发器。

到达路径：/skill solidify ease-cli 采纳后，聊天内经 run_adopted_skill(skillName="ease-cli",
args=[...]) 免审批执行本文件（python3 真实路径直跑、argv 直传，不经 shell）。
实现按宿主固化约束（入口文件 16K 字符上限）拆分到 scripts/ 同级模块，入口只保留薄派发层：
  ease_support.py  —— 常量、值位白名单校验（token_problem/parse_tokens/int_flag_problem）、二进制解析
  ease_commands.py —— USAGE、只读子命令构造器（BUILDERS 派发表）、task-list 三要素裁剪

子命令（ease-cli schema 5 候选 / Lynes 1.1.8 实装只读命令面——EM-096 会话家族退役后，只构造 ease-cli
的只读查询命令词，参数经白名单校验后直跑；标注 1.1.3 的两项在旧二进制上报未知命令，
升级 ease-lynes 后生效）：
  status [--json] / whoami
  project-list [--project <名>] [--json] / project-members / project-sessions
  team-list [--agent <id>] / team-get --team-id / team-sessions --team-id [--include-archived]
  task-list [--session-id] [--project] [--page] [--pick] [--full]（默认只输出「序号 | 标题 | 状态」
            三要素行——用户定则：列表不贴全量 JSON，详情用 task-detail <序号> 另查）
  task-detail <id> [--json] / task-progress <id>
  task-watch <id> [--timeout <秒>]（有界等待任务终态：终态 exit 0／超时 exit 3，
            默认 96 秒；退出码原样透传）
  task-watch-stream [--json] [--card] [--cursor n] [--project <名>] [--timeout <秒>]（EM-121 SSE
            事件流订阅，四型帧；--card 须连 --json：逐帧 {type, card, cursor, questionKey?, digest?}
            ——card＝渲染完成可直接推的通知卡文本，问卡含全文/选项逐行/答复回环〔EM-122，bot 零
            呈现逻辑〕；timeout 恒显式补 96 防无界；1.1.9 候选面，1.1.8 未含）
  task-summary [--project <名>] [--full] / task-pending [--json]（跨任务「待我决策」盘点）
  task-tree [--session-id <编号>] / task-delegation-status <delegationId> [--session-id]
  task-messages <sessionId> [--since n] [--limit n] [--events-only] [--json]（--since 差量
            游标，取响应 nextAfterSeq 作下轮 --since 续读——events 桥断点续读依赖；
            --events-only 滤心跳与用户消息〔EM-120 schema 4 起〕）
  task-locate <远端任务编号> [--domain remote|local] [--json]（EM-111 旁路定位四要素，
            1.1.3 起；id=task_ taskKey 或数字 topicId，非 A:短引用/T-code）
  task-diagnose <id> [--cursor n] [--limit n]（EM-119 旁路诊断六段：状态投影/四要素/
            事件线/迁移线/日志线索/DB 痕迹，纯只读；1.1.9 候选面，1.1.8 未含）
  self-heal-audit [--limit n] [--json]（EM-114 本地自愈审计留痕，1.1.3 起，纯本地零 RPC）
  cleanup-preview [--json] / cleanup-report [--json]（EM-110 只读两步；run 删除类不入）
  repo-find <系统名> / issue-recent --assignee <名> [--days n]
  help

安全边界（刻意收窄，勿放宽）：命令词只来自 ease_commands.BUILDERS 派发表——用户参数只填
值位，永不充当命令词。task create/answer/choose/pause/resume/cancel/retry/terminate、
task delegation cancel/digest、cleanup run、team create、project create、issue create、
init、/login、/logout 一律不可达，必须走 bash 审批链（聊天内出审批卡）。退役词
（chat/session/dpms/ask）同样不可达——会话读取=task-messages，问题卡=task-pending。
开放任意命令透传即绕过审批语义（与 orca cli.py 同款边界，BRD-037 口径）。

task/project/team 查询需已 /login（一次性凭据动作走审批链；1.0.81 起 --reuse-only 可复用
桌面登录态零扫码，登录态持久；未登录报 NOT_LOGGED_IN 结构化错误；1.1.3 起派工链路对幂等
请求自动自愈——SESSION_INVALID 静默复用桌面登录态换发新会话＋同载荷幂等重放，审计可经
self-heal-audit 查询）。盯守 = task-watch
有界等待（默认 96 秒，终态 exit 0／超时 exit 3，退出码原样透传；--timeout 钳位 1..110
防与 115s 入口兜底竞速）——替代旧「窗口间多次查询」口径，勿自写无界轮询。

二进制解析（ease_support.resolve_binary，对齐 orca R1 回退链）：EASE_CLI_BIN 显式路径 →
PATH 解析 ease-cli → 回退候选（EASE_CLI_FALLBACK 覆盖缺省清单）。死链逐个跳过，全部失败
报错附探测清单。env 全量继承＋EASE_DIR 缺省注入 <stateDir>/.ease（ease_support.child_env，
setdefault 语义显式设置优先）——登录态与宿主 bash 卡（$HOME 已钉 bot 状态目录）收敛同一
存储；EASE_DIR 为 ease-cli 二进制内建变量（0.9.2 反编译核实，--help/agent-context 未收录，
升级后需复核仍生效）。退出码原样透传。
"""
import subprocess
import sys

from ease_commands import BUILDERS, USAGE
from ease_support import SUBPROCESS_TIMEOUT, child_env, resolve_binary


def usage_error(message):
    print(f"用法错误：{message}（cli.py --help 查看用法）", file=sys.stderr)
    return 2


def main(argv):
    if not argv or argv[0] in ("-h", "--help", "help"):
        print(USAGE.strip())
        return 0
    builder = BUILDERS.get(argv[0])
    if builder is None:
        available = " / ".join(sorted(BUILDERS))
        print(f"未知子命令：{argv[0]}（可用：{available}；--help 查看用法）", file=sys.stderr)
        return 2
    ease_argv, trimmer, problem = builder(argv[1:])
    if problem:
        return usage_error(problem)
    binary, probed = resolve_binary()
    if binary is None:
        print(
            "ease-cli 二进制未找到（探测清单：" + "、".join(probed) +
            "）。用 EASE_CLI_BIN 显式指定路径，或把 ease-cli 装进 PATH。",
            file=sys.stderr)
        return 1
    try:
        proc = subprocess.run(
            [binary, *ease_argv], timeout=SUBPROCESS_TIMEOUT,
            capture_output=trimmer is not None, text=True, env=child_env())
    except subprocess.TimeoutExpired:
        print(f"ease-cli 执行超时（>{SUBPROCESS_TIMEOUT}s）已中止。", file=sys.stderr)
        return 1
    if trimmer is None:
        return proc.returncode
    # 裁剪通道：stderr 恒透传；成功且能解析出三要素行则替换 stdout，否则原样透传（fail-open）。
    if proc.stderr:
        sys.stderr.write(proc.stderr)
    if proc.returncode == 0 and proc.stdout:
        trimmed = trimmer(proc.stdout)
        if trimmed is not None:
            print(trimmed)
            return proc.returncode
    if proc.stdout:
        sys.stdout.write(proc.stdout)
    return proc.returncode


if __name__ == "__main__":
    sys.exit(main(sys.argv[1:]))
