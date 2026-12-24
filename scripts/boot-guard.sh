#!/bin/sh
# BRD-012 R6/D4：启动看门狗（防变砖第一道防线，轻量一次性脚本，无常驻进程）。
#
# 统一协议：<stateDir>/self-repair/active.json（phase=restarting）+ boot-ready.json。
# daemon 模式：scripts/start.sh start() 拉起新进程后经 nohup 调用本脚本；
# systemd 模式：ExecStartPost= 调用同一脚本（D4：两套部署形态回滚语义一致）。
#
# 行为：active.json 非 restarting → 直接退出；否则在新进程就绪窗口
# （优先 active.json verifyDeadline 剩余时间 clamp [10, 300]，否则 MINIPIBOT_REPAIR_BOOT_TIMEOUT_S 默认 30s）内轮询 boot-ready.json：
#   - 匹配 repairId 且 pid 存活 → 就绪成功，退出 0（验收由新进程 TS 侧继续）；
#   - 快速失败信号（MINIPIBOT_BOOT_FAILED_FAST=1）/ 进程退出 / 崩溃 / 超时未就绪 → 判定启动失败：
#     1) 超时且进程仍挂死 → SIGTERM（最多等 5s）→ SIGKILL；
#     2) backupBinary 存在 → 纯 shell mv 先恢复旧二进制（belt-and-braces，不依赖可能损坏的新代码）；
#     3) 调用 TS 侧 `self-repair boot-rollback`（git/node_modules 回滚 + 事务置 rolled-back）；
#     4) TS 侧不可用/失败时纯 shell git reset --hard + node_modules 还原 + active.json 改写兜底；
#     5) 重新拉起旧版本（按 launch_mode / bin / node），systemd 场景（INVOCATION_ID 非空）exit 1 交 Restart=always。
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

path_within() {
    # F6（BRD-047）路径白名单判定：候选路径（$2）须等于锚点（$1）或位于锚点之内。
    # 字符串级判定：先拒绝含 .. 路径段的候选（防「锚点/..」前缀拼接逃逸），再以
    # 「相等 或 锚点/ 前缀」匹配（候选补尾斜杠保证 /anchorX 不被 /anchor 前缀误纳）。
    # 锚点必须来自可信源（MINIPIBOT_REPO_DIR / 安装根 / 写端合法落点），不含符号链接
    # 解析（POSIX 无可移植 realpath -f；写端与锚点同源构造，字符串形态一致）。
    _wl_c="$2"
    case "$_wl_c" in
        ''|..|../*|*/..|*/../*) return 1 ;;
    esac
    while [ "$_wl_c" != "${_wl_c%/}" ]; do _wl_c="${_wl_c%/}"; done
    [ -n "$_wl_c" ] || return 1
    _wl_a="$1"
    while [ "$_wl_a" != "${_wl_a%/}" ]; do _wl_a="${_wl_a%/}"; done
    [ -n "$_wl_a" ] || return 1
    [ "$_wl_c" = "$_wl_a" ] && return 0
    case "$_wl_c/" in
        "$_wl_a"/*) return 0 ;;
    esac
    return 1
}

pid_alive() {
    [ -n "$1" ] && kill -0 "$1" 2>/dev/null
}

read_pid_file() {
    [ -f "$1" ] || return 0
    _p=$(num_field pid "$1")
    if [ -z "$_p" ]; then
        read -r _p _ < "$1" 2>/dev/null || _p=""
    fi
    case "$_p" in
        ''|0|*[!0-9]*) return 0 ;;
        *) printf '%s\n' "$_p" ;;
    esac
}

[ -f "$active" ] || exit 0
phase=$(field phase "$active")
project=$(field project "$active")
[ "${project:-self}" = "self" ] || exit 0
case "$phase" in
    restarting) ;;
    installing|rolling-back) MINIPIBOT_BOOT_FAILED_FAST=1 ;;
    rollback-failed) exit 1 ;;
    *) exit 0 ;;
esac

mkdir -p "$state_dir/logs" 2>/dev/null || true

repair_id=$(field repairId "$active")
backup_binary=$(field backupBinary "$active")
from_commit=$(field fromCommit "$active")
backup_nm=$(field backupNodeModules "$active")
binary_path=$(field binaryPath "$active")
modern=0
if grep -qE '"installPrepared"|"runtimeBefore"|"nodeModulesBaseline"|"binaryPath"' "$active"; then modern=1; fi

active_repo=$(field repoDir "$active")
if [ -n "$active_repo" ]; then
    # F6（BRD-047）：字段驱动的 repoDir 须等于或位于信任锚点（MINIPIBOT_REPO_DIR，缺省
    # 安装根 = 本脚本上两级，与缺省回退链同源）之内且不含 .. 路径段——污染即告警并拒绝
    # 执行回滚，事务保留走 exit 1 兜底（systemd Restart=always / 人工处置）。
    wl_anchor="${MINIPIBOT_REPO_DIR:-$(cd "$script_dir/.." && pwd)}"
    if path_within "$wl_anchor" "$active_repo"; then
        repo_dir="$active_repo"
    else
        log "F6 whitelist violation: repoDir=$active_repo not within anchor=$wl_anchor; refusing rollback (transaction retained)"
        exit 1
    fi
elif [ -n "${MINIPIBOT_REPO_DIR:-}" ]; then
    repo_dir="$MINIPIBOT_REPO_DIR"
else
    repo_dir="$(cd "$script_dir/.." && pwd)"
fi

# F6（BRD-047）：备份路径白名单——backupNodeModules 唯一合法落点为
# <repoDir>/.git/minipibot-repair-backups（写端 self-repair-install.ts stashNodeModules），
# backupBinary 唯一合法落点为 <stateDir>/self-repair/backups（写端 installBinary 的
# selfRepairPath(stateDir, "backups", ...)）。任一非空且越界 → 告警 + 拒绝执行回滚
# （拦截点在 rm -rf / mv -f / cp -f 全部危险动作之前）。
wl_violations=""
if [ -n "$backup_nm" ] && ! path_within "$repo_dir/.git/minipibot-repair-backups" "$backup_nm"; then
    wl_violations=" backupNodeModules"
fi
if [ -n "$backup_binary" ] && ! path_within "$state_dir/self-repair/backups" "$backup_binary"; then
    wl_violations="$wl_violations backupBinary"
fi
if [ -n "$wl_violations" ]; then
    log "F6 whitelist violation:$wl_violations not within allowed prefix; refusing rollback (transaction retained)"
    exit 1
fi

verify_deadline=$(num_field verifyDeadline "$active")
if [ -n "$verify_deadline" ]; then
    case "$verify_deadline" in
        ????*) deadline_s="${verify_deadline%???}" ;;
        *) deadline_s=0 ;;
    esac
    now_s=$(date +%s 2>/dev/null || printf '0')
    rem=$((deadline_s - now_s))
    if [ "$rem" -lt 10 ]; then
        timeout_s=10
    elif [ "$rem" -gt 300 ]; then
        timeout_s=300
    else
        timeout_s="$rem"
    fi
fi

log "watchdog armed: repairId=$repair_id timeout=${timeout_s}s repo=$repo_dir"

launcher_pid=$(read_pid_file "$state_dir/launcher.pid")
daemon_pid=$(read_pid_file "$state_dir/minipibot.pid")
launch_mode="${MINIPIBOT_LAUNCH_MODE:-}"
if [ -z "$launch_mode" ]; then
    if [ -n "$launcher_pid" ] || [ -f "$state_dir/launcher.pid" ]; then
        launch_mode="launcher"
    elif [ -n "$daemon_pid" ] || [ -f "$state_dir/minipibot.pid" ]; then
        launch_mode="daemon"
    fi
fi
target_pid="${launcher_pid:-$daemon_pid}"

if [ "${MINIPIBOT_BOOT_FAILED_FAST:-0}" = "1" ]; then
    log "fast-fail signalled by launcher"
else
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
        if [ -z "$target_pid" ]; then
            launcher_pid=$(read_pid_file "$state_dir/launcher.pid")
            daemon_pid=$(read_pid_file "$state_dir/minipibot.pid")
            target_pid="${launcher_pid:-$daemon_pid}"
        fi
        # 新进程已死（目标 pid 消失且无就绪标记）→ 立即判定失败
        if [ -n "$target_pid" ] && ! pid_alive "$target_pid" && [ ! -f "$ready" ]; then
            log "new process died before ready (pid=$target_pid)"
            break
        fi
        sleep 1
        elapsed=$((elapsed + 1))
    done

    if [ "$elapsed" -ge "$timeout_s" ]; then
        log "timeout waiting for boot-ready (${timeout_s}s)"
        if [ -n "$target_pid" ] && pid_alive "$target_pid"; then
            log "terminating hung process (pid=$target_pid)"
            kill -TERM "$target_pid" 2>/dev/null || true
            kill_wait=0
            while [ "$kill_wait" -lt 5 ] && pid_alive "$target_pid"; do
                sleep 1
                kill_wait=$((kill_wait + 1))
            done
            if pid_alive "$target_pid"; then
                log "force killing hung process (pid=$target_pid)"
                kill -KILL "$target_pid" 2>/dev/null || true
            fi
        fi
    fi
fi

# —— 启动失败，回滚 ——
exec_target="${binary_path:-${MINIPIBOT_COMPILED_EXECUTABLE:-$bin}}"
binary_restored=1
if [ "$modern" = "0" ] && [ -n "$backup_binary" ] && [ -f "$backup_binary" ] && [ -n "$exec_target" ]; then
    log "restoring backup binary via same-dir staging + atomic mv (shell-level)"
    tmp_restore="${exec_target}.rollback.$$"
    if cp -f "$backup_binary" "$tmp_restore" && chmod 0755 "$tmp_restore" && mv -f "$tmp_restore" "$exec_target"; then
        log "binary restore OK"
    else
        rm -f "$tmp_restore" 2>/dev/null || true
        log "binary restore FAILED"
        binary_restored=0
    fi
elif [ -n "$backup_binary" ]; then
    binary_restored=0
fi

rollback_ok=0
log "invoking self-repair boot-rollback (TS side)"
if [ -f "$repo_dir/src/cli/index.ts" ] && command -v node >/dev/null 2>&1; then
    # 调用导出的入口。二进制形态有 MINIPIBOT_COMPILED_EXECUTABLE，直接运行 index.ts 会跳过入口。
    rc=0
    MINIPIBOT_STATE_DIR="$state_dir" MINIPIBOT_REPO_DIR="$repo_dir" node --experimental-strip-types --input-type=module --eval '
        import { pathToFileURL } from "node:url";
        const [entry, repairId] = process.argv.slice(1);
        const { main } = await import(pathToFileURL(entry).href);
        process.exitCode = await main(["self-repair", "boot-rollback", repairId]);
    ' "$repo_dir/src/cli/index.ts" "$repair_id" >> "$log_file" 2>&1 || rc=$?
    if [ "$rc" -eq 0 ]; then rollback_ok=1; else log "boot-rollback source CLI FAILED (exit $rc)"; fi
elif [ "$modern" = "0" ] && [ -x "$bin" ]; then
    rc=0
    MINIPIBOT_STATE_DIR="$state_dir" MINIPIBOT_REPO_DIR="$repo_dir" "$bin" self-repair boot-rollback "$repair_id" >> "$log_file" 2>&1 || rc=$?
    if [ "$rc" -eq 0 ]; then rollback_ok=1; else log "boot-rollback CLI FAILED (exit $rc)"; fi
else
    log "matching boot-rollback CLI unavailable (repo=$repo_dir)"
fi
if [ "$rollback_ok" = "1" ]; then
    if [ "$(field phase "$active")" != "rolled-back" ] \
        || [ "$(field repairId "$active")" != "$repair_id" ] \
        || { [ "$modern" = "1" ] && ! grep -qE '"rollbackVerified"[[:space:]]*:[[:space:]]*true' "$active"; } \
        || { [ "$modern" = "0" ] && [ -n "$from_commit" ] \
            && [ "$(git -C "$repo_dir" rev-parse HEAD 2>/dev/null)" != "$from_commit" ]; } \
        || { [ -n "$backup_binary" ] && ! cmp -s "$backup_binary" "$exec_target"; }; then
        log "rollback CLI did not verify restoration"
        rollback_ok=0
    fi
fi

if [ "$rollback_ok" = "0" ] && [ "$modern" = "0" ] && [ "$binary_restored" = "1" ] \
    && [ "$(field phase "$active")" != "rollback-failed" ] \
    && [ "${project:-self}" = "self" ] \
    && ! grep -qE '"nodeModulesWasAbsent"' "$active" \
    && [ -n "$from_commit" ] && [ -d "$repo_dir/.git" ] && command -v git >/dev/null 2>&1; then
    log "running pure-shell git fallback rollback to $from_commit"
    if git -C "$repo_dir" reset --hard "$from_commit" >> "$log_file" 2>&1 \
        && [ "$(git -C "$repo_dir" rev-parse HEAD)" = "$from_commit" ]; then
        if [ -n "$backup_nm" ]; then
            if [ -e "$backup_nm" ] || [ -L "$backup_nm" ]; then
                if ! rm -rf "$repo_dir/node_modules" || ! mv -f "$backup_nm" "$repo_dir/node_modules"; then
                    log "node_modules restore FAILED"
                    exit 1
                fi
            elif [ ! -e "$repo_dir/node_modules" ] && [ ! -L "$repo_dir/node_modules" ]; then
                log "node_modules backup and target are both missing"
                exit 1
            fi
        fi
        tmp_active="${active}.rollback.$$"
        if sed -E 's/"phase"[[:space:]]*:[[:space:]]*"(restarting|installing|rolling-back)"/"phase": "rolled-back"/' "$active" > "$tmp_active" \
            && chmod 0600 "$tmp_active" && mv -f "$tmp_active" "$active" \
            && [ "$(field phase "$active")" = "rolled-back" ]; then
            rm -f "$ready" 2>/dev/null || true
            rollback_ok=1
            log "pure-shell fallback rollback OK"
        else
            rm -f "$tmp_active" 2>/dev/null || true
        fi
    else
        log "pure-shell git reset FAILED"
    fi
fi
if [ "$rollback_ok" != "1" ]; then
    log "rollback not verified; recovery transaction retained"
    exit 1
fi

# 重新拉起旧版本（systemd 环境下由 exit 1 触发 Restart=always，不重复拉起）
if [ -z "${INVOCATION_ID:-}" ]; then
    log "relaunching previous version (mode=${launch_mode:-auto})"
    if [ "$launch_mode" = "launcher" ] && [ -x "$script_dir/start.sh" ]; then
        wait_lock=0
        while [ -d "$state_dir/.launcher.lock" ] && [ "$wait_lock" -lt 5 ]; do
            sleep 1
            wait_lock=$((wait_lock + 1))
        done
        "$script_dir/start.sh" start >> "$log_file" 2>&1 || true
    elif [ -x "$bin" ]; then
        MINIPIBOT_STATE_DIR="$state_dir" "$bin" start >> "$log_file" 2>&1 || true
    elif [ -f "$repo_dir/src/cli/index.ts" ] && command -v node >/dev/null 2>&1; then
        MINIPIBOT_STATE_DIR="$state_dir" MINIPIBOT_REPO_DIR="$repo_dir" node --experimental-strip-types "$repo_dir/src/cli/index.ts" start >> "$log_file" 2>&1 || true
    fi
fi
exit 1
