#!/bin/sh
set -eu
umask 077

script_dir=$(cd "$(dirname "$0")" && pwd)
bin="${MINIPIBOT_COMPILED_EXECUTABLE:-$script_dir/minipibot}"
if [ -z "${MINIPIBOT_COMPILED_EXECUTABLE:-}" ] && [ ! -x "$bin" ]; then
    bin="$HOME/.minipibot/bin/minipibot"
fi
state_dir="${MINIPIBOT_STATE_DIR:-$HOME/.minipibot}"
mkdir -p "$state_dir/logs"

# bot-swarm 桥（BRD-053）：自签 hub 证书的进程级链信任——存在即注入。
# wsFactory 是裸 new WebSocket(url)（undici 不收 TLS 选项），NODE_EXTRA_CA_CERTS
# 是唯一的信任注入面；证书 SAN 决定可连主机名（本 hub: localhost + 127.0.0.1）。
if [ -f "$state_dir/swarm-ca.pem" ]; then
    NODE_EXTRA_CA_CERTS="$state_dir/swarm-ca.pem"
    export NODE_EXTRA_CA_CERTS
fi
pid_file="$state_dir/launcher.pid"
log_file="$state_dir/logs/launcher.log"
lock_dir="$state_dir/.launcher.lock"

field() {
    # 无 jq 的扁平 JSON 字符串字段提取（与 boot-guard.sh 同口径）。
    # F2（BRD-047）：phase 判定改走字段宽松提取——grep 固定串 '"phase": "restarting"'
    # 隐式依赖写入端 JSON.stringify(x, null, 2) 的带空格格式，格式漂移即静默不拉看门狗。
    sed -n 's/.*"'"$1"'"[[:space:]]*:[[:space:]]*"\([^"]*\)".*/\1/p' "$2" 2>/dev/null | head -n 1
}

repair_phase() {
    field phase "$state_dir/self-repair/active.json"
}

# 串行化三种操作，避免并发启动或在重启时覆盖 PID。
if ! mkdir "$lock_dir" 2>/dev/null; then
    printf '无法锁定 %s，请检查是否已有启动或停止操作。\n' "$lock_dir" >&2
    exit 1
fi
trap 'rm -f "$lock_dir/pid"; rmdir "$lock_dir"' EXIT
trap 'exit 130' INT
trap 'exit 143' TERM

process_identity() {
    entry=$(LC_ALL=C ps -p "$1" -o stat= -o lstart= -o comm=) || return 1
    read -r status identity <<EOF
$entry
EOF
    case "$status" in ''|Z*) return 1 ;; esac
    printf '%s\n' "$identity"
}

read_running_pid() {
    [ -f "$pid_file" ] || return 1
    read -r pid recorded < "$pid_file" || return 1
    case "$pid" in ''|0*|1|*[!0-9]*) return 1 ;; esac
    current=$(process_identity "$pid") || return 1
    [ "$current" = "$recorded" ]
}

start() {
    # F8（BRD-048）：restart 成功信息由 start() 自身输出。旧形态 restart 分支
    # `stop && start && printf '…（PID %s）' "$pid"` 依赖 POSIX sh 函数全局变量耦合——
    # stop 先把 $pid 写成旧值，打印值取决于 start() 是否走到 pid=$!，成功行 pid 与
    # 新拉起进程之间没有绑定保证。现在重启分支只做 stop && start restart，成功行
    # 在下方紧随 pid=$! 输出，pid 恒为新拉起进程真实值；「已在运行」提前 return
    # 形态（并发启动竞态）打印 pid_file 校验通过的存活进程 pid，同样真实。
    label=${1:-}
    if read_running_pid; then
        printf 'MiniPiBot 已在运行（PID %s）。\n' "$pid"
        return
    fi
    rm -f "$pid_file"
    if [ ! -x "$bin" ]; then
        printf '找不到可执行文件 %s。\n' "$bin" >&2
        return 1
    fi
    # 守护进程不钉调用方 cwd（repoDir 缺省按进程 cwd 解析，cwd 在仓库子目录时
    # /update 的 git 守卫会失效）。固定 $HOME；仓库目录经 MINIPIBOT_REPO_DIR
    # （.env）或 config 侧 cwd 上溯解析。
    cd "$HOME"
    MINIPIBOT_COMPILED_EXECUTABLE="$bin"
    export MINIPIBOT_COMPILED_EXECUTABLE
    nohup "$bin" run >> "$log_file" 2>&1 </dev/null &
    pid=$!
    # 稳定窗口（约 3 秒）：进程在窗口内退出（配置/模型目录致命错误等）即判启动失败。
    remaining=6
    while :; do
        sleep 0.5
        if ! identity=$(process_identity "$pid"); then
            printf 'MiniPiBot 启动失败（进程已退出），请查看 %s。\n' "$log_file" >&2
            if [ "$(repair_phase)" = "restarting" ] && [ -x "$script_dir/boot-guard.sh" ]; then
                MINIPIBOT_BOOT_FAILED_FAST=1 MINIPIBOT_LAUNCH_MODE=launcher MINIPIBOT_COMPILED_EXECUTABLE="$bin" \
                    nohup "$script_dir/boot-guard.sh" >> "$state_dir/logs/boot-guard.log" 2>&1 </dev/null &
            fi
            return 1
        fi
        remaining=$((remaining - 1))
        [ "$remaining" -gt 0 ] || break
    done
    printf '%s %s\n' "$pid" "$identity" > "$lock_dir/pid"
    mv -f "$lock_dir/pid" "$pid_file"
    # BRD-012 R6/D4：自修事务处于 restarting 时拉起启动看门狗（就绪窗口内无握手即回滚）。
    # F2（BRD-047）：phase 判定与线 66 统一走 field() 宽松提取（含 compact/pretty 序列化形态）。
    if [ "$(repair_phase)" = "restarting" ] && [ -x "$script_dir/boot-guard.sh" ]; then
        MINIPIBOT_LAUNCH_MODE=launcher MINIPIBOT_COMPILED_EXECUTABLE="$bin" \
            nohup "$script_dir/boot-guard.sh" >> "$state_dir/logs/boot-guard.log" 2>&1 </dev/null &
    fi
    if [ -n "$label" ]; then
        printf '✅ MiniPiBot 重启成功（PID %s），日志写入 %s。\n' "$pid" "$log_file"
    else
        printf 'MiniPiBot 已在后台启动（PID %s），日志写入 %s。\n' "$pid" "$log_file"
    fi
}

stop() {
    if ! read_running_pid; then
        rm -f "$pid_file"
        printf '没有通过脚本运行的 MiniPiBot 进程。\n'
        return
    fi
    if ! kill -TERM "$pid" 2>/dev/null && read_running_pid; then
        printf '无法向 MiniPiBot（PID %s）发送停止信号。\n' "$pid" >&2
        return 1
    fi
    remaining=130
    while read_running_pid; do
        if [ "$remaining" -eq 0 ]; then
            printf 'MiniPiBot（PID %s）仍在退出，请查看 %s。\n' "$pid" "$log_file" >&2
            return 1
        fi
        sleep 1
        remaining=$((remaining - 1))
    done
    rm -f "$pid_file"
    printf 'MiniPiBot 已停止（PID %s）。\n' "$pid"
}

case "${1:-start}" in
    start) start ;;
    stop) stop ;;
    restart)
        # F8（BRD-048）：成功信息由 start() 输出（见 start() 内 label 注释）——本分支
        # 不再引用共享变量 pid、不再独立打印 pid 行（陈旧/空打印的结构性来源）。
        stop && start restart
        ;;
    *) printf '用法：%s [start|stop|restart]\n' "$0" >&2; exit 2 ;;
esac
