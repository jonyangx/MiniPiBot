import { spawn, spawnSync } from "node:child_process";
import fs from "node:fs";
import path from "node:path";
import { fileURLToPath } from "node:url";
import { killTree, platformId, processIdentity } from "../infra/platform.ts";
import { log } from "../infra/logger.ts";
import type { AppConfig } from "../config/config.ts";
import { recordForcedStop } from "./recovery.ts";
import { sendControlCommand } from "./control-channel.ts";

/** minipibot start/stop/restart/status 的底层实现：systemd 优先，否则内置守护进程。 */

export const SERVICE_NAME = "minipibot";
export type Backend = "systemd" | "daemon";

/** 有 systemd 且装了 unit → systemctl；其余（macOS 开发、未装 unit）→ 内置守护进程。 */
export function resolveBackend(
	exists: (p: string) => boolean,
	platform: string = platformId(),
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

/** launcher 脚本托管（scripts/start.sh）的 pid 记录路径。 */
export function launcherPidPath(config: AppConfig): string {
	return path.join(config.stateDir, "launcher.pid");
}

/** pid 文件条目：`<pid>`（旧格式）或 `<pid> <identity>`（BRD-013 R2 身份防复用）。 */
export interface PidEntry {
	pid: number;
	/** 进程身份（platform.processIdentity；旧格式 pid 文件缺失 → undefined）。 */
	identity?: string;
}

/**
 * pid 文件条目：`<pid>`（旧格式）或 `<pid> <identity>`（BRD-013 R2 身份防复用）。
 * `file` 缺省读服务 pid 文件；launcher 托管判定传 launcherPidPath(config)。
 */
export function readPidEntry(config: AppConfig, file: string = pidFilePath(config)): PidEntry | null {
	try {
		const raw = fs.readFileSync(file, "utf8").trim();
		const [pidPart, identity] = raw.split(/\s+/);
		const pid = Number(pidPart);
		if (!Number.isSafeInteger(pid) || pid <= 0) return null;
		return identity ? { pid, identity } : { pid };
	} catch {
		return null;
	}
}

/** 兼容旧消费形态（仅 pid 数字）。 */
export function readPidFile(config: AppConfig): number | null {
	return readPidEntry(config)?.pid ?? null;
}

export function clearPidFile(config: AppConfig): void {
	fs.rmSync(pidFilePath(config), { force: true });
}

/**
 * launcher.pid 专用条目读取：start.sh 写入的身份是原始 ps 输出（`<pid> <lstart…> <comm>`，
 * 含空格、未 canonical 化）——`readPidEntry` 按空白切分只会取到第一个 token，故这里
 * 首个空白后的整体视为身份（与 writePidFile 的 canonical 单 token 形态同样兼容）。
 */
export function readLauncherPidEntry(config: AppConfig): PidEntry | null {
	try {
		const raw = fs.readFileSync(launcherPidPath(config), "utf8").trim();
		const match = /^(\d+)(?:\s+(.+))?$/.exec(raw);
		if (!match) return null;
		const pid = Number(match[1]);
		if (!Number.isSafeInteger(pid) || pid <= 0) return null;
		return match[2] ? { pid, identity: match[2] } : { pid };
	} catch {
		return null;
	}
}

/** pid 文件身份规范形态：darwin lstart 含空格（"Mon Dec  3 …"）——空格折叠为 `_`，
 * 写入与比对两侧同函数（信息有损但稳定性/唯一性保持，防复用判定不受影响）。 */
function canonicalIdentity(identity: string): string {
	return identity.replace(/\s+/g, "_");
}

/** 写 pid 文件：`<pid> <identity>`——identity 取不到（平台探测失败）时退化为旧单数形态。 */
export function writePidFile(config: AppConfig, pid: number): void {
	const identity = processIdentity(pid);
	fs.writeFileSync(pidFilePath(config), identity ? `${pid} ${canonicalIdentity(identity)}` : String(pid));
}

/**
 * pid 复用防盲杀（BRD-013 R2）：pid 文件记录了启动时的身份（linux starttime / darwin
 * lstart / win32 StartTime.Ticks），当前身份不一致 = 原进程已死、pid 被无关进程复用
 * ——绝不 kill，返回 "mismatch" 由调用方清理 pid 文件并如实报告。
 * 旧格式无身份 → "unknown"（按旧语义放行，不阻塞既有部署）；探测失败 → "gone"。
 */
export function checkPidIdentity(config: AppConfig, pid: number): "match" | "mismatch" | "unknown" | "gone" {
	const entry = readPidEntry(config);
	if (!entry?.identity) return "unknown";
	const current = processIdentity(pid);
	if (current === null) return "gone";
	return canonicalIdentity(current) === entry.identity ? "match" : "mismatch";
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
export function systemctlCapture(args: string[], platform: string = platformId()): {
	status: number;
	stdout: string;
} {
	if (platform !== "linux") return { status: -1, stdout: "" };
	const res = spawnSync("systemctl", args, { encoding: "utf8" });
	return { status: res.status ?? -1, stdout: res.stdout ?? "" };
}

const daemonEntry = (): string => fileURLToPath(new URL("../index.ts", import.meta.url));

/** 后台启动主进程（detached + pid 文件）；1.2s 内即退视为失败并提示看日志。 */
export async function daemonStart(config: AppConfig): Promise<number> {
	const pid = readPidFile(config);
	if (pid && isPidAlive(pid) && checkPidIdentity(config, pid) !== "mismatch") {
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
	writePidFile(config, child.pid!); // BRD-013 R2：<pid> <identity>（防 pid 复用盲杀）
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

/**
 * 优雅停止（BRD-013 R2）：控制通道优先（Windows SIGTERM/SIGINT 不进 handler——
 * 通道 shutdown 走服务内既有优雅关停链，run-state 记 clean）；通道不可达回退 SIGTERM
 * （POSIX 语义不变）；90s 未退 SIGKILL 兜底，强杀前 recordForcedStop 补 unclean 终结。
 * 身份不匹配（pid 复用）绝不 kill——清 pid 文件如实报告。
 */
export async function daemonStop(config: AppConfig): Promise<number> {
	const entry = readPidEntry(config);
	if (!entry) {
		console.log("未在运行（无 pid 文件）");
		return 0;
	}
	const pid = entry.pid;
	if (!isPidAlive(pid)) {
		clearPidFile(config);
		console.log("清理过期 pid 文件");
		return 0;
	}
	if (checkPidIdentity(config, pid) === "mismatch") {
		clearPidFile(config);
		console.log(`pid ${pid} 已被其他进程复用（身份不匹配），清理 pid 文件，未触碰该进程`);
		return 0;
	}
	const viaChannel = (await sendControlCommand(config, "shutdown", { reason: "stop" }).catch(() => ({ ok: false, detail: "通道异常" }))).ok;
	if (viaChannel) {
		log.info("[service] stop via control channel");
	} else {
		try {
			process.kill(pid, "SIGTERM");
		} catch {
			/* raced exit */
		}
	}
	const deadline = Date.now() + 90_000;
	while (isPidAlive(pid) && Date.now() < deadline) {
		await new Promise((r) => setTimeout(r, 300));
	}
	if (isPidAlive(pid)) {
		recordForcedStop(config, "daemonStop 90s 未退出强杀", { pid });
		killTree(pid); // BRD-013 R1：平台单点（POSIX 进程组 SIGKILL；win32 taskkill /T /F）
		console.error("90s 未退出，已强制终止（run-state 已记 forced-stop）");
	}
	clearPidFile(config);
	console.log(`已停止 (pid ${pid})`);
	return 0;
}

/** LSB 约定：运行中 0，停止 3。pid 复用（身份不匹配）按未运行处理。 */
export function daemonStatus(config: AppConfig): number {
	const entry = readPidEntry(config);
	if (entry && isPidAlive(entry.pid)) {
		const verdict = checkPidIdentity(config, entry.pid);
		if (verdict !== "mismatch") {
			console.log(`运行中 (pid ${entry.pid})`);
			return 0;
		}
		console.log(`pid ${entry.pid} 身份不匹配（已被其他进程复用），按未运行处理`);
		return 3;
	}
	console.log("未运行");
	return 3;
}

export async function restartService(config: AppConfig, backend: Backend): Promise<number> {
	if (backend === "systemd") return runSystemctl("restart");
	await daemonStop(config);
	return daemonStart(config);
}

/** boot-guard.sh 路径（self-repair 重启看门狗；仓库部署提供，可能不存在）。 */
function bootGuardPath(config: AppConfig): string {
	return path.join(config.repoDir, "scripts", "boot-guard.sh");
}

/**
 * self-repair 重启链路钩子（BRD-013 R2/D4）：active.json phase=restarting 时先拉起
 * boot-guard.sh 看门狗（等 boot-ready 握手，超时自动回滚），再启动新实例。
 * POSIX only——Windows 无 self-repair 安装链路（跳过并记日志）。
 */
function spawnBootGuardIfNeeded(config: AppConfig): void {
	if (platformId() === "win32") {
		log.warn("[service] skip boot-guard on Windows（self-repair 安装链路不在 Windows 启用）");
		return;
	}
	try {
		const activePath = path.join(config.stateDir, "self-repair", "active.json");
		const active = JSON.parse(fs.readFileSync(activePath, "utf8")) as { phase?: unknown };
		if (active?.phase !== "restarting") return;
	} catch {
		return; // 无事务单：正常重启
	}
	const guard = bootGuardPath(config);
	try {
		if (!fs.statSync(guard).isFile()) return;
		const out = fs.openSync(path.join(config.stateDir, "logs", "boot-guard.log"), "a");
		const child = spawn("/bin/sh", [guard], { detached: true, stdio: ["ignore", out, out], env: process.env });
		child.unref();
		fs.closeSync(out);
		log.info("[service] boot-guard spawned（phase=restarting）");
	} catch (err) {
		log.warn("[service] boot-guard spawn failed:", (err as Error).message);
	}
}

/**
 * Node 重启器（BRD-013 R2，替代 scripts/restart.sh）：spawn 当前入口 detached 跑
 * `restart --detached`——子进程 daemonRestartDetached 完成 stop→start 全程，本进程
 * 随后走既有优雅关停。零 shell 依赖（Windows /restart 缺口闭合：不再需要 /bin/sh）。
 * spawn 失败返回 false（调用方回退 shutdown("restart") 交 systemd/守护层）。
 */
export function spawnRestart(config: AppConfig): boolean {
	try {
		const executable = process.env.MINIPIBOT_COMPILED_EXECUTABLE;
		const args = executable ? ["restart", "--detached"] : ["--experimental-strip-types", daemonEntry(), "restart", "--detached"];
		fs.mkdirSync(path.join(config.stateDir, "logs"), { recursive: true });
		const out = fs.openSync(path.join(config.stateDir, "logs", "restart.log"), "a");
		const child = spawn(executable ?? process.execPath, args, {
			detached: true,
			stdio: ["ignore", out, out],
			cwd: config.repoDir,
			env: process.env,
		});
		child.unref();
		fs.closeSync(out);
		return true;
	} catch (err) {
		log.warn("[service] spawnRestart failed:", (err as Error).message);
		return false;
	}
}

/**
 * daemonRestartDetached 的停机目标选择：minipibot.pid 优先（身份校验，防 pid 复用盲杀），
 * launcher 托管旧实例兜底（isLauncherManaged 身份已验——Node 重启器误派发到脚本托管部署
 * 时不再跳过等待直启，那会让 serveMain 守卫 fatal、旧实例兜底退出后全灭，2026-12-07）。
 * 返回 undefined = 对端不在或无法确认，直接 daemonStart。
 */
export function resolveRestartStopTarget(deps: {
	daemonEntry: PidEntry | null;
	launcherEntry: PidEntry | null;
	selfPid: number;
	isAlive(pid: number): boolean;
	identityCheck(pid: number): "match" | "mismatch" | "unknown" | "gone";
	launcherManaged(): boolean;
}): number | undefined {
	const daemonPid = deps.daemonEntry?.pid;
	if (
		daemonPid !== undefined && daemonPid !== deps.selfPid && deps.isAlive(daemonPid)
		&& deps.identityCheck(daemonPid) !== "mismatch"
	) {
		return daemonPid;
	}
	if (deps.launcherManaged()) {
		const launcherPid = deps.launcherEntry?.pid;
		if (launcherPid !== undefined && launcherPid !== deps.selfPid && deps.isAlive(launcherPid)) return launcherPid;
	}
	return undefined;
}

/**
 * restart --detached 子进程主体：等旧 pid 退出（控制通道/SIGTERM 优雅关停，≤130s，
 * 超时 killTree + recordForcedStop）→ self-repair restarting 时拉 boot-guard → daemonStart。
 */
export async function daemonRestartDetached(config: AppConfig): Promise<number> {
	const pid = resolveRestartStopTarget({
		daemonEntry: readPidEntry(config),
		launcherEntry: readLauncherPidEntry(config),
		selfPid: process.pid,
		isAlive: isPidAlive,
		identityCheck: (p) => checkPidIdentity(config, p),
		launcherManaged: () => isLauncherManaged(config),
	});
	if (pid) {
		const viaChannel = (await sendControlCommand(config, "shutdown", { reason: "restart" }).catch(() => ({ ok: false, detail: "通道异常" }))).ok;
		if (viaChannel) log.info("[service] restart stop via control channel");
		else {
			try { process.kill(pid, "SIGTERM"); } catch { /* raced exit */ }
		}
		const deadline = Date.now() + 130_000;
		while (isPidAlive(pid) && Date.now() < deadline) {
			await new Promise((r) => setTimeout(r, 300));
		}
		if (isPidAlive(pid)) {
			recordForcedStop(config, "daemonRestartDetached 超时强杀", { pid });
			killTree(pid);
			log.warn("[service] restart: old instance force-killed after 130s", { pid });
		}
	}
	spawnBootGuardIfNeeded(config);
	return daemonStart(config); // 残留 stale pid 文件（含身份不匹配）由 daemonStart 清理
}

/**
 * start.sh 同源进程身份读取（LC_ALL=C ps -p <pid> -o stat= -o lstart= -o comm=，与
 * scripts/start.sh 的 process_identity 逐字段同口径）。返回 null = 进程不存在或僵尸。
 * launcher.pid 的记录方与比对方都用这个格式——不存在 minipibot.pid 那种跨平台指纹
 * 不一致问题（platform.processIdentity 是 /proc/lstart 两套格式，这里两侧都是 ps）。
 */
export function launcherProcessIdentity(pid: number): string | null {
	if (platformId() === "win32") return null;
	try {
		const res = spawnSync("ps", ["-p", String(pid), "-o", "stat=", "-o", "lstart=", "-o", "comm="], {
			encoding: "utf8",
			env: { ...process.env, LC_ALL: "C" },
		});
		const out = res.stdout?.trim();
		if (res.status !== 0 || !out) return null;
		const [stat, ...rest] = out.split(/\s+/);
		if (!stat || stat.startsWith("Z")) return null; // 僵尸/空：与 start.sh read_running_pid 同口径
		const identity = rest.join(" ");
		return identity ? canonicalIdentity(identity) : null;
	} catch {
		return null;
	}
}

/**
 * launcher 脚本托管判定（scripts/start.sh 拉起的实例 / 部署处于脚本托管形态）：
 * launcher.pid 记录的 pid 指向存活进程、且身份与记录一致（start.sh `$!` = serve 进程
 * 自身——不是父 shell，旧实现误比 process.ppid 恒假导致 /update 重启全灭，2026-12-07）。
 * 身份用 start.sh 同源 ps 格式比对：pid 复用（陈旧 launcher.pid 恰好命中新进程）会被
 * 身份不匹配拦下，绝不误判；serve 进程自指（pid == process.pid）同样过身份校验。
 * 旧单数格式（无身份）仅认自指；身份无法确认（非自指 + 无身份/比对失败）一律不算。
 */
export function isLauncherManaged(
	config: AppConfig,
	deps: { identityOf?: (pid: number) => string | null } = {},
): boolean {
	const entry = readLauncherPidEntry(config);
	if (!entry) return false;
	if (!entry.identity) return entry.pid === process.pid; // 旧单数格式：无身份可比，仅认自指
	const current = (deps.identityOf ?? launcherProcessIdentity)(entry.pid);
	return current !== null && current === canonicalIdentity(entry.identity);
}

/** /restart 与 /update 末尾的重启策略（按部署形态自动选择）。 */
export interface RestartStrategy {
	mode: "launcher-script" | "systemd" | "daemon";
	/** launcher-script 时执行的 restart.sh 绝对路径；script 缺失回退 daemon。 */
	script?: string;
}

/**
 * 重启策略解析（/restart //update 触发时懒解析——start.sh 在 ~3s 稳定窗口后才写
 * launcher.pid，装配期读不到文件会把脚本托管部署误判成 daemon，2026-12-07）：
 * - systemd 托管 → systemd：优雅退出交 Restart=always 拉起（执行 restart.sh 会脱离
 *   systemd 产生双实例）；
 * - launcher 脚本托管（scripts/start.sh）→ launcher-script：执行 restart.sh（Node
 *   重启器只管 minipibot.pid，读不到 launcher.pid——旧实例靠兜底退出、新实例脱离脚本管理，
 *   stop.sh/restart.sh 从此失联）；POSIX only，脚本缺失回退 daemon 并 warn；
 * - 其余（Node 守护进程 / 前台裸跑 / Windows）→ daemon：Node 重启器 restart --detached。
 */
export function resolveRestartStrategy(
	config: AppConfig,
	compiledExecutable?: string,
	deps: { exists?: (p: string) => boolean; platform?: string; identityOf?: (pid: number) => string | null } = {},
): RestartStrategy {
	const exists = deps.exists ?? ((p: string) => fs.existsSync(p));
	const platform = deps.platform ?? platformId();
	if (resolveBackend(exists, platform) === "systemd") return { mode: "systemd" };
	if (platform !== "win32" && isLauncherManaged(config, { identityOf: deps.identityOf })) {
		const candidates = [
			compiledExecutable ? path.join(path.dirname(compiledExecutable), "restart.sh") : undefined,
			path.join(config.repoDir, "scripts", "restart.sh"),
		].filter((p): p is string => !!p);
		const script = candidates.find((p) => {
			try { return fs.statSync(p).isFile(); } catch { return false; }
		});
		if (script) return { mode: "launcher-script", script };
		log.warn("[service] launcher 托管但找不到 restart.sh（安装目录与仓库 scripts/ 均无）——回退 Node 重启器，建议重新部署运维脚本");
	}
	return { mode: "daemon" };
}

/**
 * 执行 restart.sh（detached——脚本要在本进程被 stop 之后存活去完成 start）。
 * 输出并入 logs/restart.log（与 Node 重启器同一日志）；spawn 同步异常返回 false，
 * 异步失败（如 /bin/sh 缺失）由调用方的兜底关停计时器收尾。
 */
export function spawnRestartScript(config: AppConfig, script: string): boolean {
	try {
		fs.mkdirSync(path.join(config.stateDir, "logs"), { recursive: true });
		const out = fs.openSync(path.join(config.stateDir, "logs", "restart.log"), "a");
		const child = spawn("/bin/sh", [script], {
			detached: true,
			stdio: ["ignore", out, out],
			cwd: path.dirname(script),
			env: process.env,
		});
		child.unref();
		fs.closeSync(out);
		return true;
	} catch (err) {
		log.warn("[service] spawnRestartScript failed:", (err as Error).message);
		return false;
	}
}
