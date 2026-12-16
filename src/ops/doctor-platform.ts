import { readableError } from "../infra/error-message.ts";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { spawnSync } from "node:child_process";
import type { AppConfig } from "../config/config.ts";
import { isOwnerOnly, platformInfo, resolveShell, restrictToOwner } from "../infra/platform.ts";
import { probeBwrap, sandboxCapabilities } from "../../tools/coding-sandbox.ts";
import { checkPidIdentity, clearPidFile, readPidFile, resolveBackend, SERVICE_NAME } from "./service.ts";
import { LAUNCHD_LABEL, resolveServiceBackend, SCHTASKS_TASK } from "./service-install.ts";
import { mb, type DoctorCheck, type DoctorContext } from "./doctor-types.ts";

function fileMode(p: string): number | null {
	try { return fs.statSync(p).mode & 0o777; } catch { return null; }
}

/** 敏感文件权限体检（POSIX mode / Windows ACL；不存在的可选文件跳过，防 Windows 误报）。 */
export function permissionChecks(config: AppConfig, ctx: DoctorContext): DoctorCheck {
	const items: { p: string; want: number; label: string }[] = [
		{ p: config.stateDir, want: 0o700, label: "state 目录权限" },
		{ p: path.join(config.stateDir, "env"), want: 0o600, label: "env 文件权限" },
		{ p: path.join(config.stateDir, ".env"), want: 0o600, label: ".env 权限" },
		{ p: path.join(config.agentDir, "auth.json"), want: 0o600, label: "auth.json 权限" },
	];
	const win32 = ctx.platform === "win32";
	const isLoose = (it: { p: string }): boolean => {
		if (!ctx.exists(it.p)) return false;
		if (win32) return !isOwnerOnly(it.p, { platform: "win32" });
		const mode = fileMode(it.p);
		return mode !== null && (mode & 0o077) !== 0;
	};
	const describe = (it: { p: string }): string =>
		win32 ? `${it.p} (ACL 含共享授予)` : `${it.p} (${fileMode(it.p)!.toString(8)})`;
	const looseOf = () => items.filter(isLoose);
	const loose = looseOf();
	const okDetail = win32 ? "state 目录与凭据文件 ACL 仅属主可访问（或尚不存在）" : "state 目录 700、凭据文件 600（或尚不存在）";
	const check: DoctorCheck = loose.length === 0
		? { id: "permissions", label: "敏感文件权限", status: "ok", detail: okDetail }
		: {
			id: "permissions", label: "敏感文件权限", status: "warn",
			detail: `权限过宽: ${loose.map(describe).join(", ")}`,
			suggestion: "执行 --fix 收紧权限，或手动 chmod / icacls",
		};
	if (loose.length > 0) {
		check.fix = () => {
			const notes: string[] = [];
			for (const it of looseOf()) {
				restrictToOwner(it.p, { dir: it.want === 0o700 });
				notes.push(`restrictToOwner ${it.want.toString(8)} ${it.p}`);
			}
			if (looseOf().length === 0) {
				check.status = "ok";
				check.detail = `${okDetail.replace("（或尚不存在）", "")}（已修复）`;
				check.suggestion = undefined;
			}
			return notes.join("; ");
		};
	}
	return check;
}

/** 编码沙箱、服务托管后端、控制通道、文件系统大小写及 win32 专属体检。 */
export function platformDoctorChecks(config: AppConfig, ctx: DoctorContext): DoctorCheck[] {
	const checks: DoctorCheck[] = [];
	const probe = probeBwrap(ctx.platform);
	const caps = sandboxCapabilities(config);
	const linuxUserns = ctx.platform === "linux"
		? (() => {
			try {
				return ctx.readText("/proc/sys/kernel/unprivileged_userns_clone").trim() === "0"
					? "（内核禁用非特权 userns）" : "（内核默认）";
			} catch { return "（内核默认）"; }
		})()
		: "";
	const degraded = !probe.available;
	checks.push({
		id: "coding-sandbox", label: "编码沙箱", status: degraded ? "info" : "ok",
		detail: probe.available
			? `bubblewrap 可用${linuxUserns}；${caps.summary}`
			: `降级 gate-only：${probe.reason}；${caps.summary}`,
		suggestion: probe.fix ?? (degraded && ctx.platform === "linux" ? "Pi 上建议 apt install bubblewrap 启用编码沙箱（MINIPIBOT_SANDBOX=auto；降级时 /status 显示 gate-only）" : undefined),
	});

	const runProbe = ctx.run ?? ((cmd, args) => {
		const res = spawnSync(cmd, args, { encoding: "utf8", timeout: 10_000, windowsHide: true });
		return { status: res.status, stdout: res.stdout ?? "", stderr: res.stderr ?? "" };
	});
	const safeRun = (cmd: string, args: string[]): { status: number | null; stdout: string; stderr: string } => {
		try { return runProbe(cmd, args); } catch (err) { return { status: null, stdout: "", stderr: readableError(err) }; }
	};

	if (ctx.platform === "darwin") {
		const uid = typeof process.getuid === "function" ? process.getuid() : 501;
		const res = safeRun("launchctl", ["print", `gui/${uid}/${LAUNCHD_LABEL}`]);
		const installed = ctx.exists(path.join(os.homedir(), "Library", "LaunchAgents", `${LAUNCHD_LABEL}.plist`));
		checks.push({
			id: "service-backend", label: "服务托管（launchd）",
			status: res.status === 0 ? "ok" : installed ? "warn" : "info",
			detail: res.status === 0 ? `LaunchAgent ${LAUNCHD_LABEL} 已加载` : installed ? "plist 已安装但未加载" : "未安装 LaunchAgent（常驻需 macOS 14+，Mac mini 场景建议安装）",
			suggestion: res.status === 0 ? undefined : "minipibot service install",
		});
	} else if (ctx.platform === "win32") {
		const res = safeRun("schtasks", ["/Query", "/TN", SCHTASKS_TASK, "/FO", "LIST"]);
		checks.push({
			id: "service-backend", label: "服务托管（任务计划程序）",
			status: res.status === 0 ? "ok" : "info",
			detail: res.status === 0 ? `计划任务 ${SCHTASKS_TASK} 已注册` : "未注册计划任务（登录/开机自启需注册）",
			suggestion: res.status === 0 ? undefined : "minipibot service install",
		});
	}

	const tokenExists = ctx.exists(path.join(config.stateDir, "ctrl-token"));
	checks.push({
		id: "control-channel", label: "控制通道", status: "ok",
		detail: tokenExists
			? "凭据就绪（stop/restart 优先走控制通道优雅关停）"
			: "无凭据（服务从未启动或旧版本——下次启动自动创建，stop 走 SIGTERM 兜底）",
	});

	const sensitive = platformInfo(ctx.platform === "linux" || ctx.platform === "darwin" || ctx.platform === "win32" ? { platform: ctx.platform } : undefined).caseSensitiveFs;
	checks.push({
		id: "fs-case", label: "文件系统大小写", status: "ok",
		detail: sensitive
			? "大小写敏感（路径比较按原样）"
			: "大小写不敏感（工作区包含判断/敏感路径匹配已按平台规则规范化比较）",
	});

	if (ctx.platform === "win32") {
		try {
			const shell = resolveShell({ platform: "win32", exists: ctx.exists });
			checks.push({ id: "win-shell", label: `shell（${shell.kind}）`, status: "ok", detail: `${shell.kind}: ${shell.executable}` });
		} catch (err) {
			checks.push({
				id: "win-shell", label: "shell（cmd/PowerShell）", status: "warn", detail: readableError(err),
				suggestion: "脚本与命令执行依赖平台 shell：检查系统环境变量（Windows 10+ 默认自带 cmd.exe 与 powershell.exe）",
			});
		}
		const wsl = safeRun("wsl.exe", ["--status"]);
		checks.push({
			id: "win-wsl", label: "WSL", status: wsl.status === 0 ? "ok" : "info",
			detail: wsl.status === 0
				? "WSL 可用（推荐路线：MINIPIBOT_CODING_BACKEND=wsl 在发行版内运行编码命令，可获 Linux 语义）"
				: "WSL 未安装（编码执行面默认关闭；推荐在 WSL 内按 Tier 1 运行本服务）",
			suggestion: wsl.status === 0 ? undefined : "wsl --install 后可用 MINIPIBOT_CODING_BACKEND=wsl 开启编码（或显式 MINIPIBOT_CODING_NATIVE_CONFIRM=1 确认原生风险）",
		});
		const chcp = safeRun("cmd.exe", ["/d", "/c", "chcp"]);
		const page = /(\d+)/.exec(chcp.stdout)?.[1];
		if (page && page !== "65001") {
			checks.push({
				id: "win-codepage", label: "控制台代码页", status: "ok",
				detail: `活动代码页 ${page}——原生命令输出已按对应编码解码（中文不乱码）`,
			});
		}
		const longpath = safeRun("reg.exe", ["query", "HKLM\\SYSTEM\\CurrentControlSet\\Control\\FileSystem", "/v", "LongPathsEnabled"]);
		const enabled = /0x1/.test(longpath.stdout);
		checks.push({
			id: "win-longpath", label: "长路径", status: "ok",
			detail: enabled ? "LongPathsEnabled 已开启" : "长路径支持未开启（>260 字符路径写入时自动使用 \\\\?\\ 前缀兜底）",
		});
		checks.push({
			id: "win-durability", label: "持久化级别", status: "info",
			detail: "文件级 fsync + 原子替换（Windows 不支持目录级 fsync，已在持久化与审计层单点收口）",
		});
	}
	return checks;
}

/** 服务运行状态体检（systemd / daemon + checkPidIdentity 防 PID 复用误判）。 */
export function serviceStatusCheck(config: AppConfig, ctx: DoctorContext): DoctorCheck {
	const backend = resolveBackend(ctx.exists, ctx.platform);
	if (backend === "systemd") {
		const state = ctx.systemdActive();
		if (state === "active") return { id: "service", label: "服务状态", status: "ok", detail: "systemd 服务运行中" };
		if (state === "failed") {
			return {
				id: "service", label: "服务状态", status: "error", detail: "systemd 服务 failed",
				suggestion: `journalctl -u ${SERVICE_NAME} -n 50 查看原因；修复后 minipibot start`,
			};
		}
		return { id: "service", label: "服务状态", status: "warn", detail: "systemd 服务未运行", suggestion: "minipibot start" };
	}
	const pid = readPidFile(config);
	if (pid && ctx.pidAlive(pid) && checkPidIdentity(config, pid) !== "mismatch") {
		let rss = "";
		if (ctx.platform === "linux") {
			try {
				const m = ctx.readText(`/proc/${pid}/status`).match(/VmRSS:\s+(\d+) kB/);
				if (m) rss = `，RSS ${mb(Number(m[1]) * 1024)}`;
			} catch { /* /proc 不可读则跳过 */ }
		}
		return { id: "service", label: "服务状态", status: "ok", detail: `守护进程运行中 (pid ${pid}${rss})` };
	}
	if (pid) {
		return {
			id: "service", label: "服务状态", status: "warn",
			detail: `pid 文件过期 (pid ${pid} 已不在运行)`,
			fix: () => {
				clearPidFile(config);
				return `删除 ${path.join(config.stateDir, `${SERVICE_NAME}.pid`)}`;
			},
		};
	}
	return {
		id: "service", label: "服务状态", status: "warn", detail: "未运行",
		suggestion: "minipibot start（若在树莓派上且未装 systemd unit，先部署 deploy/minipibot.service）",
	};
}

/** /status Platform 行（BRD-013 R8）：os/arch + 服务后端 + 沙箱能力摘要。 */
export function platformLine(config: AppConfig): string {
	const info = platformInfo();
	const osLabel = info.os === "darwin" ? "macOS" : info.os === "win32" ? "Windows" : info.os === "linux" ? "Linux" : info.os;
	const wsl = info.isWSL ? "（WSL）" : "";
	const container = info.isContainer ? "（容器内）" : "";
	const service = resolveServiceBackend().id;
	return `${osLabel} ${process.arch}${wsl}${container} · 服务: ${service} · 沙箱: ${sandboxCapabilities(config).summary}`;
}
