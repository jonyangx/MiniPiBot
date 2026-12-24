import { spawn, spawnSync, type ChildProcess } from "node:child_process";
import fs from "node:fs";
import path from "node:path";
import { setTimeout as wait } from "node:timers/promises";
import { fileURLToPath } from "node:url";
import { killTree, platformId, processIdentity } from "../infra/platform.ts";
import { log } from "../infra/logger.ts";
import type { AppConfig } from "../config/config.ts";
import { writeJsonAtomic } from "../config/config-files.ts";
import { readRecoveryStatus, recordForcedStop } from "./recovery.ts";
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

/**
 * F15（BRD-046）：强杀前身份复核（daemonStop 90s 等待后调用）。等待期间目标可能退出
 * 且 pid 被无关进程复用，盲 killTree 即误杀——mismatch/gone 跳过强杀（记日志，调用方
 * 清 pid 文件如实报告）；unknown（旧格式 pid 文件无身份）按既有语义放行，不阻塞既有部署。
 */
export function identitySafeToForceKill(config: AppConfig, pid: number): boolean {
	const verdict = checkPidIdentity(config, pid);
	if (verdict === "mismatch" || verdict === "gone") {
		log.warn("[service] daemonStop 强杀前身份复核不通过，跳过 killTree", { pid, verdict });
		return false;
	}
	return true;
}

/** systemctl 转发（stdio 继承）；非 root 失败时自动重试 sudo。返回退出码。 */
export function runSystemctl(action: string, opts: { quiet?: boolean } = {}): number {
	const base = ["systemctl", action, SERVICE_NAME];
	const stdio: ["inherit", "ignore", "inherit"] | "inherit" = opts.quiet ? ["inherit", "ignore", "inherit"] : "inherit";
	const bin = base[0];
	// 防御守卫：base 以字面量 "systemctl" 开头，bin 不可能 undefined；undefined 分支与命令失败路径一致（返回非零退出码）。
	if (bin === undefined) return 1;
	let res = spawnSync(bin, base.slice(1), { stdio });
	if ((res.status ?? 1) !== 0 && typeof process.getuid === "function" && process.getuid() !== 0) {
		res = spawnSync("sudo", base, { stdio });
	}
	return res.status ?? 1;
}

/** 捕获输出的 systemctl（doctor 用；is-active 等查询无需 root）。 */
export function systemctlCapture(args: string[], platform: string = platformId()): {
	status: number;
	stdout: string;
} {
	if (platform !== "linux") return { status: -1, stdout: "" };
	const res = spawnSync("systemctl", args, { encoding: "utf8", timeout: 3_000 });
	return { status: res.status ?? -1, stdout: res.stdout ?? "" };
}

function sourceEntry(config: AppConfig, relative: string): string {
	const checkout = path.join(config.repoDir, "src", relative);
	try {
		const manifest = JSON.parse(fs.readFileSync(path.join(config.repoDir, "package.json"), "utf8"));
		if (manifest.name === "minipibot" && fs.existsSync(checkout)) return checkout;
	} catch { /* npm 安装时不要求 cwd 是 MiniPiBot 仓库 */ }
	return fileURLToPath(new URL(`../${relative}`, import.meta.url));
}

function serviceEnv(config: AppConfig, executable?: string): NodeJS.ProcessEnv {
	const env: NodeJS.ProcessEnv = {
		...process.env,
		MINIPIBOT_STATE_DIR: config.stateDir,
		MINIPIBOT_REPO_DIR: config.repoDir,
	};
	delete env.MINIPIBOT_RESTART_PLAN;
	if (executable) env.MINIPIBOT_COMPILED_EXECUTABLE = executable;
	else delete env.MINIPIBOT_COMPILED_EXECUTABLE;
	return env;
}

/** 后台启动主进程（detached + pid 文件）；1.2s 内即退视为失败并提示看日志。 */
export async function daemonStart(config: AppConfig, executable = process.env.MINIPIBOT_COMPILED_EXECUTABLE): Promise<number> {
	return startDaemon(config, executable);
}

async function startDaemon(config: AppConfig, executable: string | undefined, windowsLauncher = false): Promise<number> {
	const pid = readPidFile(config);
	if (pid && isPidAlive(pid) && checkPidIdentity(config, pid) !== "mismatch") {
		console.log(`已在运行 (pid ${pid})`);
		return 0;
	}
	clearPidFile(config);
	// 产物是 node shebang 的 JS 文件：POSIX 直接执行，win32 spawn 无法按关联执行 .mjs，
	// 显式经 node 启动。重启时执行当前安装的产物，包含 /update 替换的新版本。
	const args = executable ? ["run"] : ["--experimental-strip-types", sourceEntry(config, "index.ts")];
	const viaNode = executable !== undefined && platformId() === "win32";
	const child = spawn(viaNode ? process.execPath : executable ?? process.execPath, viaNode ? [executable, ...args] : args, {
		detached: true,
		stdio: "ignore",
		cwd: fs.existsSync(config.repoDir) ? config.repoDir : undefined,
		env: serviceEnv(config, executable),
	});
	const result = observeRestartChild(child);
	if (!await result.started || child.pid === undefined) return 1;
	const launcher = windowsLauncher && executable ? launcherPidPath(config) : undefined;
	const launcherIdentity = launcher ? processIdentity(child.pid) : null;
	if (launcher && launcherIdentity && executable) {
		fs.writeFileSync(launcher, [child.pid, launcherIdentity, path.basename(executable).replace(/\.(mjs|exe)$/i, "")].join(" "));
	} else {
		writePidFile(config, child.pid); // BRD-013 R2：<pid> <identity>（防 pid 复用盲杀）
	}
	child.unref();
	const exited = await Promise.race([result.completion, wait(1200)]);
	if (exited !== undefined) {
		clearPidFile(config);
		if (launcher && readLauncherPidEntry(config)?.pid === child.pid) fs.rmSync(launcher, { force: true });
		console.error(`启动失败（exit ${exited}）——查看日志: ${path.join(config.stateDir, "logs", "minipibot.log")}`);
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
		// F15（BRD-046）：等待期间目标退出且 pid 被复用绝不误杀——强杀前再复核身份（与入口同口径）。
		if (!identitySafeToForceKill(config, pid)) {
			clearPidFile(config);
			console.log(`pid ${pid} 等待期间已被其他进程复用（身份复核不通过），清理 pid 文件，未触碰该进程`);
			return 0;
		}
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

export async function restartService(config: AppConfig, backend: Backend | "launchd" | "schtasks", opts: { quiet?: boolean } = {}): Promise<number> {
	if (backend === "systemd") return runSystemctl("restart", opts);
	if (backend === "launchd") {
		const job = launchdJob();
		const stdio: ["inherit", "ignore", "inherit"] | "inherit" = opts.quiet ? ["inherit", "ignore", "inherit"] : "inherit";
		return job ? spawnSync("launchctl", ["kickstart", "-k", job], { stdio, timeout: 15_000 }).status ?? 1 : 1;
	}
	if (backend === "schtasks") {
		const { schtasksBackend } = await import("./service-install.ts");
		const res = await schtasksBackend.restart(config);
		if (!opts.quiet && res.output) console.log(res.output);
		return res.code;
	}
	await daemonStop(config);
	return daemonStart(config);
}

/** boot-guard 路径（POSIX 优先 boot-guard.sh，Windows 用跨平台 boot-guard.mjs）。 */
function bootGuardSpec(config: AppConfig, executable = process.env.MINIPIBOT_COMPILED_EXECUTABLE): { cmd: string; args: string[] } | null {
	const binDir = executable ? path.dirname(executable) : undefined;
	const win32 = platformId() === "win32";
	const mjsCandidates = [
		binDir ? path.join(binDir, "boot-guard.mjs") : undefined,
		path.join(config.repoDir, "scripts", "boot-guard.mjs"),
	].filter((p): p is string => !!p);
	if (win32) {
		const guard = mjsCandidates.find((p) => { try { return fs.statSync(p).isFile(); } catch { return false; } });
		return guard ? { cmd: process.execPath, args: [guard] } : null;
	}
	const shCandidates = [
		binDir ? path.join(binDir, "boot-guard.sh") : undefined,
		path.join(config.repoDir, "scripts", "boot-guard.sh"),
	].filter((p): p is string => !!p);
	const sh = shCandidates.find((p) => { try { return fs.statSync(p).isFile(); } catch { return false; } });
	if (sh) return { cmd: "/bin/sh", args: [sh] };
	const mjs = mjsCandidates.find((p) => { try { return fs.statSync(p).isFile(); } catch { return false; } });
	return mjs ? { cmd: process.execPath, args: [mjs] } : null;
}

/**
 * self-repair 重启链路钩子（BRD-013 R2/D4 + BRD-032 R4）：active.json phase=restarting 时先拉起
 * 启动看门狗（POSIX 走 boot-guard.sh；Windows 走跨平台 boot-guard.mjs），再启动新实例。
 */
function spawnBootGuardIfNeeded(config: AppConfig): void {
	try {
		const activePath = path.join(config.stateDir, "self-repair", "active.json");
		const active = JSON.parse(fs.readFileSync(activePath, "utf8")) as { phase?: unknown };
		if (active?.phase !== "restarting") return;
	} catch {
		return; // 无事务单：正常重启
	}
	const spec = bootGuardSpec(config);
	if (!spec) return;
	try {
		fs.mkdirSync(path.join(config.stateDir, "logs"), { recursive: true });
		const out = fs.openSync(path.join(config.stateDir, "logs", "boot-guard.log"), "a");
		const child = spawn(spec.cmd, spec.args, { detached: true, windowsHide: true, stdio: ["ignore", out, out], env: process.env });
		child.unref();
		fs.closeSync(out);
		log.info("[service] boot-guard spawned（phase=restarting）", { cmd: spec.cmd });
	} catch (err) {
		log.warn("[service] boot-guard spawn failed:", (err as Error).message);
	}
}

export interface RestartChild {
	started: Promise<boolean>;
	completion: Promise<number>;
}

function observeRestartChild(child: ChildProcess): RestartChild {
	const started = new Promise<boolean>((resolve) => {
		child.once("spawn", () => resolve(true));
		child.once("error", () => resolve(false));
	});
	const completion = new Promise<number>((resolve) => {
		child.once("error", (error) => {
			log.error("[service] 子进程启动失败", error.message);
			resolve(1);
		});
		child.once("exit", (code, signal) => {
			if (signal) log.warn("[service] 子进程被信号终止", signal);
			resolve(code ?? 1);
		});
	});
	return { started, completion };
}

function spawnLogged(config: AppConfig, command: string, args: string[], cwd: string, env: NodeJS.ProcessEnv): RestartChild {
	try {
		fs.mkdirSync(path.join(config.stateDir, "logs"), { recursive: true });
		const out = fs.openSync(path.join(config.stateDir, "logs", "restart.log"), "a");
		try {
			return observeRestartChild(spawn(command, args, {
				detached: true,
				windowsHide: true,
				stdio: ["ignore", out, out],
				cwd,
				env,
			}));
		} finally {
			fs.closeSync(out);
		}
	} catch (err) {
		log.warn("[service] 无法启动重启器", (err as Error).message);
		return { started: Promise.resolve(false), completion: Promise.resolve(1) };
	}
}

interface RestartPlan {
	target?: PidEntry;
	update?: boolean;
	script?: string;
}

/** 启动独立重启器。关停由重启器请求，启动子进程本身不代表关停可以开始。 */
export function spawnRestart(config: AppConfig, opts: { targetPid?: number; executable?: string; update?: boolean; script?: string } = {}): RestartChild {
	const executable = Object.hasOwn(opts, "executable") ? opts.executable : process.env.MINIPIBOT_COMPILED_EXECUTABLE;
	const args = executable ? ["restart", "--detached"] : ["--experimental-strip-types", sourceEntry(config, "cli/index.ts"), "restart", "--detached"];
	const target = opts.targetPid === undefined ? undefined : { pid: opts.targetPid, identity: processIdentity(opts.targetPid) ?? undefined };
	const plan: RestartPlan = { target, update: opts.update, script: opts.script };
	const env = { ...serviceEnv(config, executable), MINIPIBOT_RESTART_PLAN: JSON.stringify(plan) };
	// win32 spawn 无法按关联执行 .mjs 产物——显式经 node 启动（POSIX shebang 直接执行）。
	const viaNode = executable !== undefined && platformId() === "win32";
	const command = viaNode ? process.execPath : executable ?? process.execPath;
	const commandArgs = viaNode ? [executable, ...args] : args;
	return spawnLogged(config, command, commandArgs, fs.existsSync(config.repoDir) ? config.repoDir : process.cwd(), env);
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
		&& ["match", "unknown"].includes(deps.identityCheck(daemonPid))
	) {
		return daemonPid;
	}
	if (deps.launcherManaged()) {
		const launcherPid = deps.launcherEntry?.pid;
		if (launcherPid !== undefined && launcherPid !== deps.selfPid && deps.isAlive(launcherPid)) return launcherPid;
	}
	return undefined;
}

const deploymentPath = (config: AppConfig): string => path.join(config.stateDir, "service-deployment.json");

interface Deployment {
	pid: number;
	identity?: string;
	executable?: string;
	launcherPid?: number;
}

/** 服务成功认领 run-state 后记录实际运行入口，供独立 CLI/重启器识别。 */
export function recordServiceDeployment(config: AppConfig, executable = process.env.MINIPIBOT_COMPILED_EXECUTABLE): void {
	try {
		const identity = processIdentity(process.pid);
		if (!identity) return;
		// 产物即应用进程（node 解释 shebang JS），无包装进程——不记 ppid：
		// 新世界 ppid 是服务管理器/交互 shell，重启器等它死会永久挂起。
		writeJsonAtomic(deploymentPath(config), {
			pid: process.pid,
			identity,
			...(executable ? { executable } : {}),
		});
	} catch (error) {
		log.warn("[service] 无法记录服务启动入口", (error as Error).message);
	}
}

/** 落盘部署记录的可执行文件路径（不校验进程存活——CLI 更新在服务未运行时兜底定位安装面）。 */
export function recordedDeploymentExecutable(config: AppConfig): string | undefined {
	try {
		const recorded = JSON.parse(fs.readFileSync(deploymentPath(config), "utf8")) as Deployment;
		return typeof recorded.executable === "string" && recorded.executable ? recorded.executable : undefined;
	} catch { return undefined; }
}

function liveWorkerPid(config: AppConfig): number | undefined {
	const run = readRecoveryStatus(config)?.lastRun;
	return run?.kind === "live" ? run.pid : undefined;
}

function executableOf(pid: number): string | undefined {
	try {
		const platform = platformId();
		if (platform === "linux") return fs.readlinkSync(`/proc/${pid}/exe`).replace(/ \(deleted\)$/, "");
		const result = platform === "win32"
			? spawnSync("powershell", ["-NoProfile", "-Command", `(Get-Process -Id ${pid}).Path`], { encoding: "utf8", timeout: 3_000, windowsHide: true })
			: spawnSync("ps", ["-p", String(pid), "-o", "comm="], { encoding: "utf8", timeout: 3_000 });
		const executable = result.status === 0 ? result.stdout.trim() : "";
		return path.isAbsolute(executable) ? executable : undefined;
	} catch {
		return undefined;
	}
}

function bundledParentPid(pid: number): number | undefined {
	const result = platformId() === "win32"
		? spawnSync("powershell", ["-NoProfile", "-Command",
			`$worker = Get-CimInstance Win32_Process -Filter 'ProcessId=${pid}'; if ($worker) { "$($worker.ParentProcessId) $($worker.CommandLine)" }`],
			{ encoding: "utf8", timeout: 3_000, windowsHide: true })
		: spawnSync("ps", ["-ww", "-p", String(pid), "-o", "ppid=", "-o", "args="], { encoding: "utf8", timeout: 3_000 });
	const output = result.stdout?.trim() ?? "";
	const parent = Number(/^(\d+)\s/.exec(output)?.[1]);
	return result.status === 0 && parent > 1 && /minipibot-app-[^/\\]+[/\\]app\.mjs/.test(output) ? parent : undefined;
}

/** 老版本经已校验的 launcher/daemon PID 或已知应用子进程的父进程恢复入口。 */
export function resolveRunningDeployment(config: AppConfig): Deployment | undefined {
	const workerPid = liveWorkerPid(config);
	if (workerPid !== undefined) {
		try {
			const recorded = JSON.parse(fs.readFileSync(deploymentPath(config), "utf8")) as Deployment;
			if (recorded.pid === workerPid && typeof recorded.identity === "string" && processIdentity(workerPid) === recorded.identity) {
				return recorded;
			}
		} catch { /* 老版本没有启动入口记录 */ }
	}
	const daemon = readPidEntry(config);
	const launcher = readLauncherPidEntry(config);
	const recordedPid = resolveRestartStopTarget({
		daemonEntry: daemon,
		launcherEntry: launcher,
		selfPid: process.pid,
		isAlive: isPidAlive,
		identityCheck: (pid) => checkPidIdentity(config, pid),
		launcherManaged: () => isLauncherManaged(config),
	});
	const launcherPid = recordedPid ?? (workerPid === undefined ? undefined : bundledParentPid(workerPid));
	const hasIdentity = recordedPid !== undefined && (recordedPid !== daemon?.pid || daemon.identity !== undefined);
	const pid = workerPid ?? launcherPid;
	if (pid === undefined) return undefined;
	const executable = launcherPid === undefined ? undefined : executableOf(launcherPid);
	return {
		pid,
		identity: workerPid === undefined && hasIdentity ? processIdentity(pid) ?? undefined : undefined,
		...(executable && !/^node(?:\.exe)?$/i.test(path.basename(executable)) ? { executable, launcherPid } : {}),
	};
}

function readRestartPlan(): RestartPlan {
	try {
		return JSON.parse(process.env.MINIPIBOT_RESTART_PLAN ?? "{}") as RestartPlan;
	} catch {
		return {};
	}
}

function isSameProcess(entry: PidEntry): boolean {
	if (!isPidAlive(entry.pid)) return false;
	return !entry.identity || processIdentity(entry.pid) === entry.identity;
}

async function stopForRestart(config: AppConfig, target?: PidEntry): Promise<boolean> {
	const worker = liveWorkerPid(config);
	const deployment = resolveRunningDeployment(config);
	const tracked = target ?? deployment;
	if (!tracked) return true;
	if (!Number.isSafeInteger(tracked.pid) || tracked.pid === process.pid || tracked.pid <= 1
		|| (target && worker !== undefined && tracked.pid !== worker)) return false;
	if (!isSameProcess(tracked)) return worker === undefined;
	// 控制通道优先。旧版本无启动身份时，只允许经过本状态目录的认证通道关停。
	const viaChannel = await sendControlCommand(config, "shutdown", { reason: "restart" }).catch(() => ({ ok: false }));
	if (!viaChannel.ok && isSameProcess(tracked)) {
		if (!tracked.identity) return false;
		try { process.kill(tracked.pid, "SIGTERM"); } catch { /* raced exit */ }
	}
	const deadline = Date.now() + 130_000;
	while (isPidAlive(tracked.pid) && Date.now() < deadline) await wait(300);
	if (isSameProcess(tracked)) {
		if (!tracked.identity) return false;
		recordForcedStop(config, "daemonRestartDetached 超时强杀", { pid: tracked.pid });
		if (platformId() === "win32") killTree(tracked.pid);
		else try { process.kill(tracked.pid, "SIGKILL"); } catch { /* raced exit */ }
		for (let attempt = 0; attempt < 20 && isPidAlive(tracked.pid); attempt++) await wait(100);
		if (isSameProcess(tracked)) return false;
	}
	const wrapper = deployment?.launcherPid;
	if (wrapper !== undefined && wrapper !== tracked.pid) {
		for (let attempt = 0; attempt < 20 && isPidAlive(wrapper); attempt++) await wait(100);
		if (isPidAlive(wrapper)) return false;
	}
	return true;
}

/** `restart --detached` 在旧服务退出后启动新进程，并监督待确认的更新。 */
export async function daemonRestartDetached(config: AppConfig): Promise<number> {
	const plan = readRestartPlan();
	const executable = process.env.MINIPIBOT_COMPILED_EXECUTABLE;
	const recovery = plan.update ? await import("./update-recovery.ts") : undefined;
	const pending = recovery?.readPendingUpdateBoot(config.stateDir);
	if (plan.update && pending?.status !== "awaiting_boot") return 1;
	const oldPid = plan.target?.pid ?? liveWorkerPid(config);
	const windowsLauncher = platformId() === "win32" && isLauncherManaged(config);
	const start = async (retry: boolean): Promise<number> => {
		if (plan.script) {
			if (plan.script.toLowerCase().endsWith(".ps1")) {
				return spawnLogged(
					config,
					"powershell",
					["-NoProfile", "-ExecutionPolicy", "Bypass", "-File", plan.script, retry ? "start" : "restart"],
					path.dirname(plan.script),
					serviceEnv(config, executable),
				).completion;
			}
			const args = retry ? [path.join(path.dirname(plan.script), "start.sh"), "start"] : [plan.script];
			return spawnLogged(config, "/bin/sh", args, path.dirname(plan.script), serviceEnv(config, executable)).completion;
		}
		spawnBootGuardIfNeeded(config);
		return startDaemon(config, executable, windowsLauncher);
	};
	if (!plan.script && !await stopForRestart(config, plan.target)) {
		log.error("[service] 未能确认或停止旧服务，重启已中止");
		if (recovery) await recovery.rollbackPendingUpdateBoot(config.stateDir, { updateId: pending?.id });
		return 1;
	}
	const exit = await start(false);
	if (!recovery || !pending) return exit;
	const deadline = Date.now() + 60_000;
	let outcome = recovery.readPendingUpdateBoot(config.stateDir);
	while (exit === 0 && outcome?.id === pending.id && outcome.status === "awaiting_boot" && Date.now() < deadline) {
		const candidate = recovery.readUpdateTransaction(config.stateDir)?.candidate;
		if (candidate && !isPidAlive(candidate.pid)) break;
		await wait(300);
		outcome = recovery.readPendingUpdateBoot(config.stateDir);
	}
	if (outcome?.id === pending.id && outcome.status === "committed") return 0;
	if (outcome?.id !== pending.id) return 1;
	const candidate = recovery.readUpdateTransaction(config.stateDir)?.candidate;
	if (candidate && candidate.pid !== oldPid) {
		const target = { pid: candidate.pid, identity: candidate.identity ?? undefined };
		for (let attempt = 0; isSameProcess(target) && attempt < 10; attempt++) await wait(100);
		if (isSameProcess(target) && !await stopForRestart(config, target)) return 1;
	}
	if (outcome.status === "awaiting_boot") {
		const restored = await recovery.rollbackPendingUpdateBoot(config.stateDir, { updateId: pending.id });
		if (!restored && recovery.readPendingUpdateBoot(config.stateDir)?.status !== "rolled_back") return 1;
	}
	if (oldPid !== undefined && liveWorkerPid(config) === oldPid) return 1;
	const restored = await start(true);
	log.info("[service] 更新启动失败，已尝试启动回滚版本", { exit: restored });
	return 1;
}

/**
 * start.sh 同源进程身份读取（LC_ALL=C ps -p <pid> -o stat= -o lstart= -o comm=，与
 * scripts/start.sh 的 process_identity 逐字段同口径）。返回 null = 进程不存在或僵尸。
 * launcher.pid 的记录方与比对方都用这个格式——不存在 minipibot.pid 那种跨平台指纹
 * 不一致问题（platform.processIdentity 是 /proc/lstart 两套格式，这里两侧都是 ps）。
 */
export function launcherProcessIdentity(pid: number): string | null {
	if (platformId() === "win32") return processIdentity(pid);
	try {
		const res = spawnSync("ps", ["-p", String(pid), "-o", "stat=", "-o", "lstart=", "-o", "comm="], {
			encoding: "utf8",
			env: { ...process.env, LC_ALL: "C" },
			timeout: 3_000,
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
	deps: { identityOf?: (pid: number) => string | null; platform?: string } = {},
): boolean {
	const entry = readLauncherPidEntry(config);
	if (!entry) return false;
	if (!entry.identity) return entry.pid === process.pid; // 旧单数格式：无身份可比，仅认自指
	const current = (deps.identityOf ?? launcherProcessIdentity)(entry.pid);
	const expected = (deps.platform ?? platformId()) === "win32" ? entry.identity.split(/\s+/, 1)[0] : canonicalIdentity(entry.identity);
	return current !== null && current === expected;
}

/** /restart 与 /update 末尾的重启策略（按部署形态自动选择）。 */
export interface RestartStrategy {
	mode: "launcher-script" | "systemd" | "launchd" | "schtasks" | "daemon";
	/** launcher-script 时执行的重启脚本绝对路径（POSIX restart.sh / win32 start.ps1）；缺失回退 daemon。 */
	script?: string;
}

function systemdMainPid(): number | undefined {
	const { status, stdout } = systemctlCapture(["show", "--property=ActiveState", "--property=MainPID", SERVICE_NAME + ".service"]);
	const pid = Number(/^MainPID=(\d+)$/m.exec(stdout)?.[1]);
	return status === 0 && /^ActiveState=active$/m.test(stdout) && pid > 1 && isPidAlive(pid) ? pid : undefined;
}

function launchdJob(): string | undefined {
	return typeof process.getuid === "function" ? "gui/" + process.getuid() + "/org.minipibot.bot" : undefined;
}

function launchdMainPid(): number | undefined {
	const job = launchdJob();
	if (!job) return undefined;
	const result = spawnSync("launchctl", ["print", job], { encoding: "utf8", timeout: 3_000 });
	const pid = Number(/^\s*pid = (\d+)\s*$/m.exec(result.stdout ?? "")?.[1]);
	return result.status === 0 && pid > 1 && isPidAlive(pid) ? pid : undefined;
}

/** Windows 任务计划程序是否处于 Running 状态（BRD-032 R4；查询失败/非 Running 一律 false）。 */
function windowsSchtasksRunning(): boolean {
	if (platformId() !== "win32") return false;
	const res = spawnSync("schtasks", ["/Query", "/TN", "MiniPiBot", "/FO", "LIST"], {
		encoding: "utf8", timeout: 3_000, windowsHide: true,
	});
	if (res.status !== 0 || !res.stdout) return false;
	return /^\s*(?:Status|状态)\s*:\s*(?:Running|正在运行)/im.test(res.stdout);
}

/** 查找实际托管当前服务的监督者。安装单元本身无法证明当前服务会被拉起。 */
export function resolveRestartStrategy(
	config: AppConfig,
	compiledExecutable?: string,
	deps: {
		currentService?: boolean;
		platform?: string;
		identityOf?: (pid: number) => string | null;
		systemdPid?: () => number | undefined;
		launchdPid?: () => number | undefined;
		schtasksActive?: () => boolean;
	} = {},
): RestartStrategy {
	const platform = deps.platform ?? platformId();
	const launcher = isLauncherManaged(config, deps) ? readLauncherPidEntry(config) : null;
	// 产物即应用进程（无包装启动器）——currentService 场景 pid 就是自身，与 source 模式一致；
	// 绝不记 ppid（那是服务管理器/交互 shell，误当托管入口会误判/误杀）。
	const deployment = deps.currentService
		? { pid: process.pid }
		: resolveRunningDeployment(config);
	const ownsService = (pid: number): boolean => deployment
		? pid === deployment.pid || pid === deployment.launcherPid
		: !launcher;
	if (platform === "linux") {
		const pid = (deps.systemdPid ?? systemdMainPid)();
		if (pid !== undefined && ownsService(pid)) return { mode: "systemd" };
	}
	if (platform === "darwin") {
		const pid = (deps.launchdPid ?? launchdMainPid)();
		if (pid !== undefined && ownsService(pid)) return { mode: "launchd" };
	}
	if (platform === "win32") {
		if (!launcher && (deps.schtasksActive ?? windowsSchtasksRunning)()) {
			return { mode: "schtasks" };
		}
		if (launcher && (!deployment || ownsService(launcher.pid))) {
			const candidates = [
				compiledExecutable ? path.join(path.dirname(compiledExecutable), "start.ps1") : undefined,
				path.join(config.repoDir, "scripts", "start.ps1"),
			].filter((p): p is string => !!p);
			const script = candidates.find((p) => {
				try { return fs.statSync(p).isFile(); } catch { return false; }
			});
			if (script) return { mode: "launcher-script", script };
		}
		return { mode: "daemon" };
	}
	if (launcher && (!deployment || ownsService(launcher.pid))) {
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

/** 脚本跨服务关停后仍可运行。失败由脚本退出码报告。 */
export function spawnRestartScript(config: AppConfig, script: string, executable = process.env.MINIPIBOT_COMPILED_EXECUTABLE): RestartChild {
	if (script.toLowerCase().endsWith(".ps1")) {
		return spawnLogged(
			config,
			"powershell",
			["-NoProfile", "-ExecutionPolicy", "Bypass", "-File", script, "restart"],
			path.dirname(script),
			serviceEnv(config, executable),
		);
	}
	return spawnLogged(config, "/bin/sh", [script], path.dirname(script), serviceEnv(config, executable));
}
