/**
 * BRD-016 R3/R7：服务与系统运维命令——start/run/stop/restart/status/logs/update/version/service。
 * 全部复用 ops/service.ts、ops/recovery.ts、ops/ops.ts 既有管线（零双轨逻辑）。
 */
import fs from "node:fs";
import path from "node:path";
import { EXIT, type CliCommand, type CliContext } from "../framework.ts";
import { Out, renderRows } from "../output.ts";
import {
	daemonRestartDetached,
	daemonStart,
	daemonStop,
	isPidAlive,
	launcherPidPath,
	readPidEntry,
	resolveBackend,
	restartService,
	runSystemctl,
	systemctlCapture,
} from "../../ops/service.ts";
import { platformId } from "../../infra/platform.ts";
import { readRecoveryStatus } from "../../ops/recovery.ts";
import { readAppVersion, runUpdate, sourceUpdateDeps } from "../../ops/ops.ts";
import { currentRuntime, MEMORY_PACKAGE, SDK_PACKAGE } from "../../infra/sdk.ts";
import { runServiceCommand } from "../../ops/service-install.ts";
import type { AppConfig } from "../../config/config.ts";

const COMPILED_EXECUTABLE = process.env.MINIPIBOT_COMPILED_EXECUTABLE;
const COMPILED = Boolean(COMPILED_EXECUTABLE);

function backendOf(config: AppConfig): "systemd" | "daemon" {
	return resolveBackend((p) => fs.existsSync(p), platformId());
}

async function serveForever(): Promise<never> {
	const { serveMain, serveFatal } = await import("../../ops/serve.ts");
	void serveMain().catch(serveFatal);
	// 常驻约定（BRD-016 R2.3）：main() 永不 resolve——退出只由 shutdown/serveFatal 负责。
	return new Promise<never>(() => {});
}

/** 运行判定：systemd → systemctl is-active；daemon → pid 文件 + 存活校验。 */
function serviceRunning(config: AppConfig): { running: boolean; pid?: number; backend: "systemd" | "daemon" } {
	const backend = backendOf(config);
	if (backend === "systemd") {
		const cap = systemctlCapture(["is-active", "--quiet"], platformId());
		return { running: cap.status === 0, backend };
	}
	// 存活判定：服务 pid 文件（内置守护进程）优先；无存活记录再查 launcher.pid
	// （start.sh 脚本托管形态——其进程只写 launcher.pid，不查会误报「已停止」）。
	const entry = readPidEntry(config);
	if (entry && isPidAlive(entry.pid)) return { running: true, pid: entry.pid, backend };
	const launcher = readPidEntry(config, launcherPidPath(config));
	if (launcher && isPidAlive(launcher.pid)) return { running: true, pid: launcher.pid, backend };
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

async function git(repoDir: string, args: string[]): Promise<string> {
	const { execFile } = await import("node:child_process");
	const { promisify } = await import("node:util");
	const res = await promisify(execFile)("git", ["-C", repoDir, ...args], { timeout: 120_000 });
	return String(res.stdout);
}

/** R3.3：update——复用 ops.runUpdate 核心管线（守卫/互斥/回滚不变）；--dry-run 零副作用；--no-restart 不自动重启。 */
async function cmdUpdate(ctx: CliContext): Promise<number> {
	const out = new Out(ctx.io, ctx.flags);
	const dryRun = ctx.args.includes("--dry-run");
	const noRestart = ctx.args.includes("--no-restart");
	if (dryRun) {
		try {
			await git(ctx.config.repoDir, ["fetch", "origin"]);
			const target = `origin/${ctx.config.updateRef}`;
			const head = (await git(ctx.config.repoDir, ["rev-parse", "HEAD"])).trim();
			const remote = (await git(ctx.config.repoDir, ["rev-parse", target])).trim();
			const unpushed = Number((await git(ctx.config.repoDir, ["rev-list", "--count", `${target}..HEAD`])).trim() || "0");
			const behind = Number((await git(ctx.config.repoDir, ["rev-list", "--count", `HEAD..${target}`])).trim() || "0");
			const dirty = (await git(ctx.config.repoDir, ["status", "--porcelain"])).trim().length > 0;
			const commits = behind > 0 ? (await git(ctx.config.repoDir, ["log", "--oneline", `HEAD..${target}`, "-10"])).trim() : "";
			const payload = { dryRun: true, head: head.slice(0, 7), remote: remote.slice(0, 7), upToDate: head === remote, behind, unpushed, dirty, commits };
			if (ctx.flags.json) return out.json(payload);
			out.line([
				`dry-run：HEAD ${head.slice(0, 7)} → origin/${ctx.config.updateRef} ${remote.slice(0, 7)}`,
				head === remote ? "已是最新" : `落后 ${behind} 个提交${commits ? `：\n${commits}` : ""}`,
				unpushed > 0 ? `⚠️ 本地有 ${unpushed} 个未推送提交（reset --hard 将丢弃）` : "",
				dirty ? "❌ 工作树有未提交改动——正式更新会被拒绝" : "工作树干净",
			].filter(Boolean).join("\n"));
			return EXIT.ok;
		} catch (err) {
			return out.error(`dry-run 失败: ${(err as Error).message}`);
		}
	}
	const { installRuntime } = await import("../../ops/pi-runtime.ts");
	const steps: string[] = [];
	const reply = await runUpdate({
		...sourceUpdateDeps(ctx.config, COMPILED_EXECUTABLE),
		restart: () => {
			if (noRestart) {
				steps.push("（--no-restart：跳过自动重启，改动需手动 minipibot restart 生效）");
				return;
			}
			steps.push("重启指令已接受（服务将自动重启加载新版本）");
			void import("../../ops/service.ts").then(({ spawnRestart, restartService }) => {
				if (spawnRestart(ctx.config)) return;
				void restartService(ctx.config, backendOf(ctx.config));
			});
		},
		refreshRuntime: () => installRuntime(ctx.config.stateDir, {
			update: true,
			manifest: path.join(ctx.config.repoDir, "deploy/pi-runtime.json"),
		}),
	});
	if (ctx.flags.json) return out.json({ reply, steps });
	out.line(reply);
	for (const s of steps) out.line(s);
	return /^❌|^⏳/.test(reply) ? EXIT.error : EXIT.ok;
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

