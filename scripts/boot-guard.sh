#!/bin/sh
# BRD-012 R6/D4：启动看门狗（防变砖第一道防线，轻量一次性脚本，无常驻进程）。
#
# 统一协议：<stateDir>/self-repair/active.json（phase=restarting）+ boot-ready.json。
# daemon 模式：scripts/start.sh start() 拉起新进程后经 nohup 调用本脚本；
# systemd 模式：ExecStartPost= 调用同一脚本（D4：两套部署形态回滚语义一致）。
#
# 行为：active.json 非 restarting → 直接退出；否则在新进程就绪窗口
# （MINIPIBOT_REPAIR_BOOT_TIMEOUT_S，默认 30s）内轮询 boot-ready.json：
#   - 匹配 repairId 且 pid 存活 → 就绪成功，退出 0（验收由新进程 TS 侧继续）；
#   - 进程退出 / 崩溃 / 超时未就绪 → 判定启动失败：
#     1) backupBinary 存在 → 纯 shell mv 先恢复旧二进制（belt-and-braces，
#        不依赖可能损坏的新代码）；
#     2) exec 新代码的 `self-repair boot-rollback`（git/node_modules 回滚 + 事务置 rolled-back）；
#     3) 重新拉起旧版本（start.sh start），systemd 场景 exit 1 交 Restart=always。
set -u

state_dir="${MINIPIBOT_STATE_DIR:-$HOME/.minipibot}"
script_dir="$(cd "$(dirname "$0")" && pwd)"
bin="${MINIPIBOT_BIN:-$HOME/.minipibot/bin/minipibot}"
timeout_s="${MINIPIBOT_REPAIR_BOOT_TIMEOUT_S:-30}"
active="$state_dir/self-repair/active.json"
ready="$state_dir/self-repair/boot-ready.json"
log_file="$state_dir/logs/boot-guard.log"

log() { printf '%s [boot-guard] %s\n' "$(date '+%Y-%m-%dT%H:%M:%S')" "$*" >> "$log_file" 2>/dev/null || true; }

field() {
    # 无 jq 的扁平 JSON 字符串字段提取
    sed -n 's/.*"'"$1"'"[[:space:]]*:[[:space:]]*"\([^"]*\)".*/\1/p' "$2" 2>/dev/null | head -n 1
}

num_field() {
    # 无 jq 的扁平 JSON 数字字段提取（如 boot-ready.json 的 "pid":12345）
    sed -n 's/.*"'"$1"'"[[:space:]]*:[[:space:]]*\([0-9][0-9]*\).*/\1/p' "$2" 2>/dev/null | head -n 1
}

pid_alive() {
    [ -n "$1" ] && kill -0 "$1" 2>/dev/null
}

[ -f "$active" ] || exit 0
phase=$(field phase "$active")
[ "$phase" = "restarting" ] || exit 0

repair_id=$(field repairId "$active")
backup_binary=$(field backupBinary "$active")
log "watchdog armed: repairId=$repair_id timeout=${timeout_s}s"

launcher_pid=""
if [ -f "$state_dir/launcher.pid" ]; then
    read -r launcher_pid _ < "$state_dir/launcher.pid" 2>/dev/null || launcher_pid=""
fi

elapsed=0
while [ "$elapsed" -lt "$timeout_s" ]; do
    if [ -f "$ready" ]; then
        ready_id=$(field repairId "$ready")
        ready_pid=$(num_field pid "$ready")
        if [ -z "$ready_pid" ]; then ready_pid=$(field pid "$ready"); fi
        if [ "$ready_id" = "$repair_id" ] && pid_alive "$ready_pid"; then
            log "boot-ready OK (pid=$ready_pid); verify handed to new process"
            exit 0
        fi
    fi
    # 新进程已死（launcher pid 消失且无就绪标记）→ 立即判定失败
    if [ -n "$launcher_pid" ] && ! pid_alive "$launcher_pid" && [ ! -f "$ready" ]; then
        log "new process died before ready (pid=$launcher_pid)"
        break
    fi
    sleep 1
    elapsed=$((elapsed + 1))
done

if [ "$elapsed" -ge "$timeout_s" ]; then
    log "timeout waiting for boot-ready (${timeout_s}s)"
fi

# —— 启动失败，回滚 ——
if [ -n "$backup_binary" ] && [ -f "$backup_binary" ] && [ -n "${MINIPIBOT_COMPILED_EXECUTABLE:-}" ]; then
    log "restoring backup binary via same-dir staging + atomic mv (shell-level)"
    tmp_restore="${MINIPIBOT_COMPILED_EXECUTABLE}.rollback.$$"
    if cp -f "$backup_binary" "$tmp_restore" && chmod 0755 "$tmp_restore" && mv -f "$tmp_restore" "$MINIPIBOT_COMPILED_EXECUTABLE"; then
        log "binary restore OK"
    else
        rm -f "$tmp_restore" 2>/dev/null || true
        log "binary restore FAILED"
    fi
fi

log "invoking self-repair boot-rollback (TS side)"
if [ -x "$bin" ]; then
    MINIPIBOT_STATE_DIR="$state_dir" "$bin" self-repair boot-rollback "$repair_id" >> "$log_file" 2>&1 || log "boot-rollback CLI FAILED (exit $?)"
elif [ -n "${MINIPIBOT_REPO_DIR:-}" ] && [ -f "$MINIPIBOT_REPO_DIR/src/cli/index.ts" ] && command -v node >/dev/null 2>&1; then
    MINIPIBOT_STATE_DIR="$state_dir" MINIPIBOT_REPO_DIR="$MINIPIBOT_REPO_DIR" node --experimental-strip-types "$MINIPIBOT_REPO_DIR/src/cli/index.ts" self-repair boot-rollback "$repair_id" >> "$log_file" 2>&1 || log "boot-rollback node fallback FAILED (exit $?)"
else
    log "binary $bin not executable; git-side rollback skipped"
fi

# 重新拉起旧版本（systemd 环境下由 exit 1 触发 Restart=always，不重复拉起 start.sh）
if [ -z "${INVOCATION_ID:-}" ]; then
    log "relaunching previous version"
    if [ -x "$script_dir/start.sh" ]; then
        "$script_dir/start.sh" start >> "$log_file" 2>&1 || true
    fi
fi
exit 1
