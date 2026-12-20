/**
 * BRD-016 R3/R7：服务与系统运维命令——start/run/stop/restart/status/logs/update/version/service。
 * 全部复用 ops/service.ts、ops/recovery.ts、ops/ops.ts 既有管线（零双轨逻辑）。
 */
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { EXIT, type CliCommand, type CliContext } from "../framework.ts";
import { Out, renderRows } from "../output.ts";
import {
	checkPidIdentity,
	daemonRestartDetached,
	daemonStart,
	daemonStop,
	isPidAlive,
	launcherPidPath,
	readPidEntry,
	recordedDeploymentExecutable,
	resolveBackend,
	resolveRestartStrategy,
	resolveRunningDeployment,
	restartService,
	runSystemctl,
	SERVICE_NAME,
	spawnRestart,
	spawnRestartScript,
	systemctlCapture,
} from "../../ops/service.ts";
import { platformId } from "../../infra/platform.ts";
import { readRecoveryStatus } from "../../ops/recovery.ts";
import { ICON } from "../../chat/ui.ts";
import { readAppVersion, runUpdate, sourceUpdateDeps, type OpsDeps } from "../../ops/ops.ts";
import { currentRuntime, MEMORY_PACKAGE, SDK_PACKAGE } from "../../infra/sdk.ts";
import { runServiceCommand } from "../../ops/service-install.ts";
import type { AppConfig } from "../../config/config.ts";

const COMPILED_EXECUTABLE = process.env.MINIPIBOT_COMPILED_EXECUTABLE;
const COMPILED = Boolean(COMPILED_EXECUTABLE);

function backendOf(config: AppConfig): "systemd" | "daemon" {
	return resolveBackend((p) => fs.existsSync(p), platformId());
}

async function serveForever(): Promise<never> {
	const { startServiceProcess } = await import("../../ops/service-entry.ts");
	void startServiceProcess();
	// 常驻约定（BRD-016 R2.3）：main() 永不 resolve——退出只由 shutdown/serveFatal 负责。
	return new Promise<never>(() => {});
}

/** 运行判定：systemd → systemctl is-active minipibot；daemon → pid 文件 + 存活与身份校验。 */
function serviceRunning(config: AppConfig): { running: boolean; pid?: number; backend: "systemd" | "daemon" } {
	const backend = backendOf(config);
	if (backend === "systemd") {
		const cap = systemctlCapture(["is-active", "--quiet", SERVICE_NAME], platformId());
		return { running: cap.status === 0, backend };
	}
	// 存活判定：服务 pid 文件（内置守护进程）优先；无存活记录再查 launcher.pid
	// （start.sh 脚本托管形态——其进程只写 launcher.pid，不查会误报「已停止」）。
	const entry = readPidEntry(config);
	if (entry && isPidAlive(entry.pid) && checkPidIdentity(config, entry.pid) !== "mismatch") {
		return { running: true, pid: entry.pid, backend };
	}
	const launcher = readPidEntry(config, launcherPidPath(config));
	if (launcher && isPidAlive(launcher.pid) && checkPidIdentity(config, launcher.pid) !== "mismatch") {
		return { running: true, pid: launcher.pid, backend };
	}
	return { running: false, backend };
}

/** R3.1：聚合状态视图（文本与 --json 同源；无明文凭据）。 */
export async function statusPayload(config: AppConfig): Promise<Record<string, unknown>> {
	const running = serviceRunning(config);
	const recovery = readRecoveryStatus(config);
	const { gatewaySummary } = await import("../../gateway/describe.ts");
	return {
		running: running.running,
		pid: running.pid,
		backend: running.backend,
		version: readAppVersion(config.repoDir),
		lastRun: recovery?.lastRun?.kind ?? "unknown",
		lastRunDetail: recovery?.lastRun?.detail,
		model: `${config.modelProvider}/${config.modelId}`,
		wecomEnabled: config.wecom.enabled,
		gateway: gatewaySummary(config).split("\n")[0],
		stateDir: config.stateDir,
	};
}

function renderStatus(payload: Record<string, unknown>): string {
	return renderRows([
		["服务", payload.running ? `运行中 (pid ${payload.pid ?? "?"})` : "已停止"],
		["后端", String(payload.backend)],
		["版本", String(payload.version)],
		["上次运行", String(payload.lastRun) + (payload.lastRunDetail ? `（${payload.lastRunDetail}）` : "")],
		["默认模型", String(payload.model)],
		["企微通道", payload.wecomEnabled ? "已启用" : "未启用"],
		["Gateway", String(payload.gateway)],
		["状态目录", String(payload.stateDir)],
	]);
}

async function cmdStatus(ctx: CliContext): Promise<number> {
	const out = new Out(ctx.io, ctx.flags);
	const payload = await statusPayload(ctx.config);
	if (ctx.flags.json) return out.json(payload);
	out.line(renderStatus(payload));
	// LSB 约定（R1.4）：未运行 → 3。
	return payload.running ? EXIT.ok : EXIT.notRunning;
}

async function cmdLogs(ctx: CliContext): Promise<number> {
	const out = new Out(ctx.io, ctx.flags);
	const args = ctx.args;
	let n = 50;
	let follow = false;
	let level: string | undefined;
	let source = "main";
	for (let i = 0; i < args.length; i++) {
		const a = args[i]!;
		if (a === "-n" || a === "--lines") n = Number(args[++i]);
		else if (a === "-f" || a === "--follow") follow = true;
		else if (a === "--level") level = (args[++i] ?? "").toLowerCase();
		else if (a === "--source") source = (args[++i] ?? "main").toLowerCase();
		else return out.error(`未知 logs 参数: ${a}（用法: minipibot logs [-n 条数] [-f] [--level debug|info|warn|error] [--source main|restart]）`, EXIT.usage);
	}
	if (!Number.isInteger(n) || n <= 0) return out.error("-n 需要正整数", EXIT.usage);
	if (level && !["debug", "info", "warn", "error"].includes(level)) return out.error(`未知日志级别: ${level}`, EXIT.usage);
	if (!["main", "restart"].includes(source)) return out.error(`未知日志源: ${source}（main | restart）`, EXIT.usage);
	const file = path.join(ctx.config.stateDir, "logs", source === "restart" ? "restart.log" : "minipibot.log");
	const readTail = (): string[] => {
		try {
			const lines = fs.readFileSync(file, "utf8").split("\n").filter(Boolean);
			return (level ? lines.filter((l) => l.includes(` [${level.toUpperCase()}] `)) : lines).slice(-n);
		} catch { return []; }
	};
	const initial = readTail();
	if (ctx.flags.json) {
		out.json({ file, lines: initial, following: follow });
	} else {
		if (initial.length === 0) out.note(`（${file} 暂无${level ? ` ${level} 级` : ""}日志）`);
		for (const l of initial) ctx.io.stdout.write(`${l}\n`);
	}
	if (!follow) return EXIT.ok;
	// -f：轮转感知的追加监听（size 回退即从头重读）。Ctrl+C 退出。
	let offset = fileSize(file);
	ctx.io.stdout.write(`—— following ${file}（Ctrl+C 退出）——\n`);
	const poll = setInterval(() => {
		try {
			const size = fileSize(file);
			if (size < offset) offset = 0;
			if (size > offset) {
				const fd = fs.openSync(file, "r");
				try {
					const buf = Buffer.alloc(size - offset);
					fs.readSync(fd, buf, 0, buf.length, offset);
					for (const l of buf.toString("utf8").split("\n").filter(Boolean)) {
						if (!level || l.includes(` [${level.toUpperCase()}] `)) ctx.io.stdout.write(`${l}\n`);
					}
				} finally { fs.closeSync(fd); }
				offset = size;
			}
		} catch { /* 轮转窗口暂不可读：下一轮重试 */ }
	}, 500);
	// follow 由信号终止；显式持有事件循环。
	setInterval(() => undefined, 3_600_000);
	poll.unref();
	return new Promise<never>(() => {});
}

function fileSize(file: string): number {
	try { return fs.statSync(file).size; } catch { return 0; }
}

async function git(repoDir: string, args: string[], env?: NodeJS.ProcessEnv): Promise<string> {
	const { execFile } = await import("node:child_process");
	const { promisify } = await import("node:util");
	const res = await promisify(execFile)("git", ["-C", repoDir, ...args], { timeout: 120_000, env });
	return String(res.stdout);
}

/**
 * CLI 侧更新/重启目标二进制解析链：运行中部署记录（服务在跑，安装面以此为准）→
 * 显式 MINIPIBOT_COMPILED_EXECUTABLE（运营者意图，始终权威）→ 落盘部署记录（服务已停）
 * → 已知安装位置（<stateDir>/bin、<repoDir>/dist——build.sh 产物）。全链落空返回 undefined
 * （源码部署形态合法——runUpdate 会如实披露跳过二进制构建）。
 */
export function resolveOperatorExecutable(config: AppConfig): string | undefined {
	const deployed = resolveRunningDeployment(config)?.executable;
	if (deployed) return deployed;
	// 调用点现读（与 service.ts 各 spawn 点同口径）：显式设置压过启发式发现。
	const compiled = process.env.MINIPIBOT_COMPILED_EXECUTABLE;
	if (compiled) return compiled;
	const exe = platformId() === "win32" ? "minipibot.mjs" : "minipibot";
	return [
		recordedDeploymentExecutable(config),
		path.join(config.stateDir, "bin", exe),
		path.join(config.repoDir, "dist", exe),
	].find((p) => {
		if (!p) return false;
		try { return fs.statSync(p).isFile(); } catch { return false; }
	});
}

/** 终端和 CLI 都更新目标服务的安装路径，并等待重启器给出结果。 */
export function operatorOpsDeps(config: AppConfig, { noRestart = false, quiet = false }: { noRestart?: boolean; quiet?: boolean } = {}): OpsDeps {
	const executable = resolveOperatorExecutable(config);
	return {
		...sourceUpdateDeps(config, executable),
		verifyRestart: !noRestart,
		restart: noRestart ? undefined : async (reason) => {
			const strategy = resolveRestartStrategy(config, executable);
			if (strategy.mode === "systemd" || strategy.mode === "launchd" || strategy.mode === "schtasks") {
				const code = await restartService(config, strategy.mode, { quiet });
				if (code !== 0) throw new Error(`${strategy.mode} 重启失败（退出码 ${code}）`);
				return;
			}
			const attempt = reason === "restart" && strategy.script
				? spawnRestartScript(config, strategy.script, executable)
				: spawnRestart(config, { executable, update: reason === "update", script: strategy.script });
			if (!await attempt.started) throw new Error("无法启动重启器，请查看 logs/restart.log");
			const code = await attempt.completion;
			if (code !== 0) throw new Error(`重启失败（退出码 ${code}），请查看 logs/restart.log`);
		},
	};
}

async function previewUpdate(config: AppConfig) {
	const { repoDir, updateRef } = config;
	const ref = `refs/heads/${updateRef}`;
	const env: NodeJS.ProcessEnv = { ...process.env, GIT_OPTIONAL_LOCKS: "0", GIT_TERMINAL_PROMPT: "0" };
	await git(repoDir, ["check-ref-format", ref], env);
	const advertised = await git(repoDir, ["ls-remote", "--exit-code", "--refs", "origin", ref], env);
	const match = advertised.trim().split("\n").map((line) => line.split("\t")).find(([, name]) => name === ref);
	const remote = match?.[0];
	if (!remote || !/^(?:[a-f\d]{40}|[a-f\d]{64})$/.test(remote)) throw new Error(`远端分支不存在：origin/${updateRef}`);
	const head = (await git(repoDir, ["rev-parse", "HEAD"], env)).trim();
	// --absolute-git-dir（git 2.13+）代替 2.31 才有的 rev-parse --path-format=absolute。
	const gitDir = (await git(repoDir, ["rev-parse", "--absolute-git-dir"], env)).trim();
	const originalObjects = path.join(gitDir, "objects");
	const objects = fs.mkdtempSync(path.join(os.tmpdir(), "minipibot-update-preview-"));
	try {
		const previewEnv = {
			...env,
			GIT_OBJECT_DIRECTORY: objects,
			GIT_ALTERNATE_OBJECT_DIRECTORIES: [JSON.stringify(originalObjects), env.GIT_ALTERNATE_OBJECT_DIRECTORIES].filter(Boolean).join(path.delimiter),
		};
		// 临时对象库保留真实提交计数，原仓库不写远端引用、FETCH_HEAD 或索引。
		// --no-write-fetch-head/--no-auto-maintenance 是 git 2.27+/2.26+ flags；老 git（如 2.20）
		// 不识别 → 回退：快照/还原 FETCH_HEAD 保同一“不写入”契约（老 git fetch 不触发 auto
		// maintenance，FETCH_HEAD 是唯一写点）。
		const fetchArgs = ["--no-tags", "--refmap=", "origin", remote];
		try {
			await git(repoDir, ["fetch", "--no-write-fetch-head", "--no-auto-maintenance", ...fetchArgs], previewEnv);
		} catch (err) {
			const stderr = String((err as { stderr?: string }).stderr ?? err);
			if (!/unknown option/i.test(stderr)) throw err;
			const fetchHead = path.join(gitDir, "FETCH_HEAD");
			const snapshot = fs.existsSync(fetchHead) ? fs.readFileSync(fetchHead) : null;
			try {
				await git(repoDir, ["fetch", ...fetchArgs], previewEnv);
			} finally {
				if (snapshot === null) fs.rmSync(fetchHead, { force: true });
				else fs.writeFileSync(fetchHead, snapshot);
			}
		}
		const unpushed = Number((await git(repoDir, ["rev-list", "--count", `${remote}..HEAD`], previewEnv)).trim());
		const behind = Number((await git(repoDir, ["rev-list", "--count", `HEAD..${remote}`], previewEnv)).trim());
		const dirty = Boolean((await git(repoDir, ["status", "--porcelain"], env)).trim());
		const commits = behind > 0 ? (await git(repoDir, ["log", "--oneline", `HEAD..${remote}`, "-10"], previewEnv)).trim() : "";
		return { dryRun: true, head: head.slice(0, 7), remote: remote.slice(0, 7), upToDate: head === remote, behind, unpushed, dirty, commits };
	} finally {
		fs.rmSync(objects, { recursive: true, force: true });
	}
}

/** R3.3：update 支持预览和只安装两种本地运维操作。 */
async function cmdUpdate(ctx: CliContext): Promise<number> {
	const out = new Out(ctx.io, ctx.flags);
	const invalid = ctx.args.find((arg) => arg !== "--dry-run" && arg !== "--no-restart");
	if (invalid) return out.error(`未知 update 参数: ${invalid}`, EXIT.usage);
	const dryRun = ctx.args.includes("--dry-run");
	const noRestart = ctx.args.includes("--no-restart");
	if (dryRun) {
		try {
			const payload = await previewUpdate(ctx.config);
			const { head, remote, upToDate, behind, unpushed, dirty, commits } = payload;
			if (ctx.flags.json) return out.json(payload);
			out.line([
				`dry-run：HEAD ${head} → origin/${ctx.config.updateRef} ${remote}`,
				upToDate ? "已是最新" : `落后 ${behind} 个提交${commits ? `：\n${commits}` : ""}`,
				unpushed > 0 ? `${ICON.warn} 本地有 ${unpushed} 个未推送提交，正式更新会将当前分支指向远端版本` : "",
				dirty ? `${ICON.error} 工作树有未提交改动——正式更新会被拒绝` : "工作树干净",
			].filter(Boolean).join("\n"));
			return EXIT.ok;
		} catch (err) {
			return out.error(`dry-run 失败: ${(err as Error).message}`);
		}
	}
	const reply = await runUpdate(operatorOpsDeps(ctx.config, { noRestart, quiet: ctx.flags.json || ctx.flags.quiet }));
	if (new RegExp(`^(?:${ICON.error}|${ICON.queue})`, "u").test(reply)) return out.error(reply);
	if (ctx.flags.json) return out.json({ reply });
	out.line(reply);
	return EXIT.ok;
}

/** R3.4：version——应用版本/Node/OS/部署形态/私有 Pi 运行时解析版本。 */
async function cmdVersion(ctx: CliContext): Promise<number> {
	const out = new Out(ctx.io, ctx.flags);
	const app = appVersion(ctx.config.repoDir);
	const payload: Record<string, unknown> = {
		app,
		node: process.version,
		os: `${platformId()}/${process.arch}`,
		mode: COMPILED ? "binary" : "source",
	};
	payload.piRuntime = piRuntimeVersions(ctx.config.stateDir);
	if (ctx.flags.json) return out.json(payload);
	const pi = payload.piRuntime as { sdk: string | null; memory: string | null } | null;
	out.line([
		`minipibot ${app}（${payload.mode}）`,
		`Node ${payload.node} · ${payload.os}`,
		pi ? `Pi 运行时：pi-coding-agent ${pi.sdk ?? "?"} · pi-memory ${pi.memory ?? "?"}` : "Pi 运行时：未安装",
	].join("\n"));
	return EXIT.ok;
}

function appVersion(repoDir: string): string {
	const candidates = [path.join(repoDir, "package.json"), new URL("../../../package.json", import.meta.url).pathname];
	for (const file of candidates) {
		try {
			const v = (JSON.parse(fs.readFileSync(file, "utf8")) as { version?: string }).version;
			if (v) return v;
		} catch { /* 尝试下一个候选 */ }
	}
	return "unknown";
}

function piRuntimeVersions(stateDir: string): { sdk: string | null; memory: string | null } | null {
	try {
		const release = currentRuntime(stateDir);
		if (!release) return null;
		const read = (pkg: string): string | null => {
			try {
				return (JSON.parse(fs.readFileSync(path.join(release, "node_modules", pkg, "package.json"), "utf8")) as { version?: string }).version ?? null;
			} catch { return null; }
		};
		return { sdk: read(SDK_PACKAGE), memory: read(MEMORY_PACKAGE) };
	} catch { return null; }
}

/** R7：`minipibot service install|uninstall|start|stop|restart|status`（BRD-013 服务托管单点）。 */
const serviceCommand: CliCommand = {
	name: "service",
	summary: "服务托管（按平台解析：systemd / launchd / 任务计划程序 / 内置守护进程）",
	usage: "service <install|uninstall|start|stop|restart|status>",
	run: async (ctx) => runServiceCommand(ctx.config, (ctx.args[0] ?? "").trim().toLowerCase()),
};

export const commands: CliCommand[] = [
	{
		name: "start",
		summary: "启动服务（systemd → systemctl；否则内置守护进程；编译二进制回退前台运行）",
		run: async (ctx) => {
			if (COMPILED) { await serveForever(); return EXIT.ok; }
			return backendOf(ctx.config) === "systemd" ? runSystemctl("start") : daemonStart(ctx.config);
		},
	},
	{ name: "run", summary: "前台运行服务（SIGTERM/SIGINT 优雅退出）", run: async () => { await serveForever(); return EXIT.ok; } },
	{ name: "stop", summary: "停止服务（控制通道优雅关停优先，SIGTERM 兜底）", run: async (ctx) => backendOf(ctx.config) === "systemd" ? runSystemctl("stop") : daemonStop(ctx.config) },
	{
		name: "restart",
		summary: "重启服务（改配置/代码后必须执行）",
		run: async (ctx) => {
			// BRD-013 R2：--detached = 重启器子进程模式（服务 /restart 与 spawnRestart 调用）。
			if (ctx.args.includes("--detached")) return daemonRestartDetached(ctx.config);
			return restartService(ctx.config, backendOf(ctx.config));
		},
	},
	{
		name: "status",
		summary: "查看运行状态（pid/后端/版本/上次退出归因/模型/通道/Gateway）",
		options: [{ name: "--json", boolean: true, description: "结构化状态载荷" }],
		run: cmdStatus,
	},
	{ name: "logs", summary: "查看服务日志尾部（默认 50 行）", usage: "[-n 条数] [-f|--follow] [--level debug|info|warn|error] [--source main|restart]", run: cmdLogs },
	{ name: "update", summary: "本机更新（git fetch → reset → npm ci → 运行时刷新 → 重启）", usage: "[--dry-run] [--no-restart]", run: cmdUpdate },
	{ name: "version", summary: "打印版本信息", options: [{ name: "--json", boolean: true, description: "结构化版本载荷" }], run: cmdVersion },
	serviceCommand,
];

