import { spawn, spawnSync } from "node:child_process";
import fs from "node:fs";
import path from "node:path";
import { fileURLToPath } from "node:url";
import type { AppConfig } from "../config/config.ts";

/** minipibot start/stop/restart/status 的底层实现：systemd 优先，否则内置守护进程。 */

export const SERVICE_NAME = "minipibot";
export type Backend = "systemd" | "daemon";

/** 有 systemd 且装了 unit → systemctl；其余（macOS 开发、未装 unit）→ 内置守护进程。 */
export function resolveBackend(
	exists: (p: string) => boolean,
	platform: string = process.platform,
): Backend {
	if (platform !== "linux" || !exists("/run/systemd/system")) return "daemon";
	return exists(`/etc/systemd/system/${SERVICE_NAME}.service`)
		|| exists(`/usr/lib/systemd/system/${SERVICE_NAME}.service`)
		? "systemd"
		: "daemon";
}

/** kill(pid, 0)：存活 true；EPERM（无权限但进程在）也算 true。 */
export function isPidAlive(pid: number): boolean {
	try {
		process.kill(pid, 0);
		return true;
	} catch (err) {
		return (err as NodeJS.ErrnoException).code === "EPERM";
	}
}

export function pidFilePath(config: AppConfig): string {
	return path.join(config.stateDir, `${SERVICE_NAME}.pid`);
}

export function readPidFile(config: AppConfig): number | null {
	try {
		const v = Number(fs.readFileSync(pidFilePath(config), "utf8").trim());
		return Number.isSafeInteger(v) && v > 0 ? v : null;
	} catch {
		return null;
	}
}

export function clearPidFile(config: AppConfig): void {
	fs.rmSync(pidFilePath(config), { force: true });
}

/** systemctl 转发（stdio 继承）；非 root 失败时自动重试 sudo。返回退出码。 */
export function runSystemctl(action: string): number {
	const base = ["systemctl", action, SERVICE_NAME];
	let res = spawnSync(base[0], base.slice(1), { stdio: "inherit" });
	if ((res.status ?? 1) !== 0 && typeof process.getuid === "function" && process.getuid() !== 0) {
		res = spawnSync("sudo", base, { stdio: "inherit" });
	}
	return res.status ?? 1;
}

/** 捕获输出的 systemctl（doctor 用；is-active 等查询无需 root）。 */
export function systemctlCapture(args: string[], platform: string = process.platform): {
	status: number;
	stdout: string;
} {
	if (platform !== "linux") return { status: -1, stdout: "" };
	const res = spawnSync("systemctl", args, { encoding: "utf8" });
	return { status: res.status ?? -1, stdout: res.stdout ?? "" };
}

const daemonEntry = (): string => fileURLToPath(new URL("../index.ts", import.meta.url));

/** 后台启动主进程（detached + pid 文件）；1.2s 内即退视为失败并提示看日志。 */
/** scripts/restart.sh 的路径（/update 同款 repoDir 定位；脚本由仓库部署提供）。 */
export function restartScriptPath(config: AppConfig): string {
	return path.join(config.repoDir, "scripts", "restart.sh");
}

/**
 * 触发 scripts/restart.sh 重启服务（2026-12 /restart 修复：不依赖 systemd）。
 * 脚本语义：stop（SIGTERM 本进程 → 等优雅退出，最多 130s）→ start（nohup 拉起新实例 + pid 文件）。
 * 本函数只 spawn 脚本（detached、输出重定向 logs/restart.log、错误回执 false 供调用方回退旧语义）；
 * 优雅关停由脚本 stop 段的 SIGTERM 触发（进程的 SIGTERM handler 即 shutdown）。
 */
export function triggerRestartScript(config: AppConfig): boolean {
	const script = restartScriptPath(config);
	try {
		const stat = fs.statSync(script);
		if (!stat.isFile()) return false;
	} catch {
		return false; // 仓库部署不含 scripts/（如 compiled 裸部署）→ 调用方回退 exit 语义
	}
	try {
		fs.mkdirSync(path.join(config.stateDir, "logs"), { recursive: true });
		const out = fs.openSync(path.join(config.stateDir, "logs", "restart.log"), "a");
		const child = spawn("/bin/sh", [script], {
			detached: true,
			stdio: ["ignore", out, out],
			cwd: config.repoDir,
			env: process.env,
		});
		child.unref();
		fs.closeSync(out);
		return true;
	} catch {
		return false; // /bin/sh 不可用（如 win32 开发机）→ 回退
	}
}

export async function daemonStart(config: AppConfig): Promise<number> {
	const pid = readPidFile(config);
	if (pid && isPidAlive(pid)) {
		console.log(`已在运行 (pid ${pid})`);
		return 0;
	}
	clearPidFile(config);
	// 启动器将应用解包到临时文件。重启时执行当前安装的启动器，包含 /update 替换的新版本。
	const executable = process.env.MINIPIBOT_COMPILED_EXECUTABLE;
	const args = executable ? ["run"] : ["--experimental-strip-types", daemonEntry()];
	const child = spawn(executable ?? process.execPath, args, {
		detached: true,
		stdio: "ignore",
		env: process.env,
	});
	fs.writeFileSync(pidFilePath(config), String(child.pid));
	child.unref();
	await new Promise((r) => setTimeout(r, 1200));
	if (child.exitCode !== null && child.exitCode !== undefined) {
		clearPidFile(config);
		console.error(`启动失败（exit ${child.exitCode}）——查看日志: ${path.join(config.stateDir, "logs", "minipibot.log")}`);
		return 1;
	}
	console.log(`已启动 (pid ${child.pid})，日志: ${path.join(config.stateDir, "logs", "minipibot.log")}`);
	return 0;
}

/** SIGTERM 优雅停止；等 90s（单轮超时 120s 的收尾窗口）后 SIGKILL 兜底。 */
export async function daemonStop(config: AppConfig): Promise<number> {
	const pid = readPidFile(config);
	if (!pid) {
		console.log("未在运行（无 pid 文件）");
		return 0;
	}
	if (!isPidAlive(pid)) {
		clearPidFile(config);
		console.log("清理过期 pid 文件");
		return 0;
	}
	try {
		process.kill(pid, "SIGTERM");
	} catch {
		/* raced exit */
	}
	const deadline = Date.now() + 90_000;
	while (isPidAlive(pid) && Date.now() < deadline) {
		await new Promise((r) => setTimeout(r, 300));
	}
	if (isPidAlive(pid)) {
		try {
			process.kill(pid, "SIGKILL");
		} catch {
			/* already gone */
		}
		console.error("90s 未退出，已 SIGKILL");
	}
	clearPidFile(config);
	console.log(`已停止 (pid ${pid})`);
	return 0;
}

/** LSB 约定：运行中 0，停止 3。 */
export function daemonStatus(config: AppConfig): number {
	const pid = readPidFile(config);
	if (pid && isPidAlive(pid)) {
		console.log(`运行中 (pid ${pid})`);
		return 0;
	}
	console.log("未运行");
	return 3;
}

export async function restartService(config: AppConfig, backend: Backend): Promise<number> {
	if (backend === "systemd") return runSystemctl("restart");
	await daemonStop(config);
	return daemonStart(config);
}
