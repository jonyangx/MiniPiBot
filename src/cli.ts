import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { pathToFileURL } from "node:url";
import { createInterface } from "node:readline";
import { createBotRuntime, createBotSession, openChatSessionManager } from "./agent/session.ts";
import { loadConfig, type AppConfig } from "./config.ts";
import { doctorExitCode, runDoctor, type DoctorCheck } from "./doctor.ts";
import { log, type LogLevel } from "./logger.ts";
import { createMemoryScope } from "./memory.ts";
import type { ChatMeta } from "./router.ts";
import { ChatRouter } from "./router.ts";
import {
	daemonStart,
	daemonStatus,
	daemonStop,
	restartService,
	resolveBackend,
	runSystemctl,
} from "./service.ts";
import { createA2ATool, createClaudeCodeTool } from "./tools/agent-calls.ts";
import { createBashTool } from "./tools/bash.ts";
import {
	addJob,
	addModel,
	addProvider,
	copyModelsJson,
	globalPiAgentDir,
	listJobs,
	listModels,
	parseInterval,
	removeJob,
	removeProvider,
	setChannel,
	setModel,
	showChannel,
} from "./setup.ts";

const COMMANDS = ["start", "stop", "restart", "status", "chat", "setup", "doctor", "help"] as const;
type Command = (typeof COMMANDS)[number];

const USAGE = `MiniPiBot CLI

用法: minipibot <命令>

  start            启动服务（有 systemd unit → systemctl；否则内置守护进程 + pid 文件）
  stop             停止服务（SIGTERM 优雅退出，等在途会话/任务收尾）
  restart          重启服务（改 models.json / jobs.json / env / 代码后必须执行）
  status           查看运行状态
  chat             本机终端与 bot 对话（持久会话，流式输出，/exit 退出）
  setup            模型/通道/任务配置：setup 列出 / --set <provider> <modelId> / --add-provider <name> / --add-model <provider> <modelId> / --copy-global / --remove <provider>
                    setup channel wecom [--bot-id ID] [--secret SECRET] [--notify-chatid ID] [--enable | --disable]
                    setup job [列表] / job add <name> --every 1h --prompt <文本> / job remove <name>
  doctor [--fix]   体检：环境/配置/服务/磁盘/日志逐项诊断并给建议；--fix 主动修复可修复项
  help             显示本帮助

配置与默认值见 src/config.ts；日志在 <stateDir>/logs/。
`;

export function parseCommand(argv: string[]): Command | null {
	const cmd = (argv[0] ?? "").trim().toLowerCase();
	return (COMMANDS as readonly string[]).includes(cmd) ? (cmd as Command) : null;
}

function backend(): "systemd" | "daemon" {
	return resolveBackend((p) => fs.existsSync(p), process.platform);
}

/** 终端对话 REPL（router 可注入，便于测试）。 */
export interface RouterLike {
	handle(key: string, text: string, meta: ChatMeta, onDelta?: (delta: string) => void): Promise<string>;
	/** 该会话是否有在途轮；忙时消息进 router 缓冲队列，下一轮合并提交。 */
	isBusy?(key: string): boolean;
}
export interface ChatIo {
	input: NodeJS.ReadableStream;
	output: NodeJS.WritableStream;
}

export class TerminalChat {
	private readonly router: RouterLike;
	private readonly chatKey: string;
	private readonly meta: ChatMeta;
	private readonly io: ChatIo;

	constructor(deps: { router: RouterLike; chatKey: string; meta: ChatMeta; io?: ChatIo }) {
		this.router = deps.router;
		this.chatKey = deps.chatKey;
		this.meta = deps.meta;
		this.io = deps.io ?? { input: process.stdin, output: process.stdout };
	}

	run(banner?: string): Promise<void> {
		const rl = createInterface({ input: this.io.input, output: this.io.output as never });
		if (banner) this.io.output.write(`${banner}\n`);
		const inFlight = new Set<Promise<void>>();
		const processLine = (line: string): void => {
			const text = line.trim();
			if (!text) {
				rl.prompt();
				return;
			}
			if (["/exit", "/quit", "/q"].includes(text.toLowerCase())) {
				rl.close();
				return;
			}
			// 忙时消息交给 router 缓冲队列：下一轮与其他排队消息合并提交，收到合并提示或完整答案。
			if (this.router.isBusy?.(this.chatKey)) {
				this.io.output.write("\n（已排队，将在下一轮一并处理）\n");
			}
			let streamed = false;
			const pending = this.router
				.handle(this.chatKey, text, this.meta, (delta) => {
					streamed = true;
					this.io.output.write(delta);
				})
				.then((answer) => {
					if (!streamed) this.io.output.write(answer ? `${answer}\n` : "");
					else this.io.output.write("\n");
				})
				.catch((err: unknown) => {
					this.io.output.write(`出错了: ${(err as Error).message}\n`);
				});
			inFlight.add(pending);
			void pending.finally(() => inFlight.delete(pending));
		};
		return new Promise((resolve) => {
			rl.setPrompt("> ");
			rl.prompt();
			rl.on("line", (line: string) => {
				processLine(line);
			});
			rl.on("SIGINT", () => rl.close());
			rl.on("close", () => {
				this.io.output.write("再见 👋\n");
				// 等在途答复收尾（含排队合并轮），避免退出时丢失已提交消息的回复。
				void Promise.all(inFlight).finally(() => resolve());
			});
		});
	}
}

function printChecks(checks: DoctorCheck[]): void {
	for (const c of checks) {
		const tag = c.status.toUpperCase().padEnd(5);
		console.log(`[${tag}] ${c.label} — ${c.detail}`);
		if (c.fixedNote) console.log(`        ↳ 已修复: ${c.fixedNote}`);
		if (c.suggestion) console.log(`        ↳ 建议: ${c.suggestion}`);
	}
	const n = (s: string) => checks.filter((c) => c.status === s).length;
	console.log(
		`诊断完成: ${n("ok")} ok / ${n("warn")} warn / ${n("error")} error / ${n("info")} info`
			+ (n("error") > 0 ? "（存在 error，请先处理）" : ""),
	);
}

function safeLoadConfig(): AppConfig | null {
	try {
		return loadConfig();
	} catch (err) {
		console.error(`配置无效（检查 MINIPIBOT_* 环境变量）: ${(err as Error).message}`);
		return null;
	}
}

function runSetupCommand(config: AppConfig, argv: string[]): number {
	const target = config.modelsJsonPath;
	const [flag, ...rest] = argv;
	const flagValue = (name: string): string => {
		const i = rest.indexOf(name);
		return i >= 0 ? (rest[i + 1] ?? "") : "";
	};
	try {
		let result;
		if (!flag || flag === "--list") {
			result = listModels(target);
		} else if (flag === "--set") {
			const [provider, modelId] = rest.filter((s) => !s.startsWith("--"));
			if (!provider || !modelId) throw new Error("用法: minipibot setup --set <provider> <modelId> [--base-url URL] [--api-key KEY]");
			result = setModel(target, path.join(config.stateDir, "env"), provider, modelId, {
				baseUrl: flagValue("--base-url") || undefined,
				apiKey: flagValue("--api-key") || undefined,
			});
		} else if (flag === "--add-provider") {
			const name = rest.find((s) => !s.startsWith("--"));
			if (!name) throw new Error("用法: minipibot setup --add-provider <name> [--base-url URL] [--api-key KEY] [--api openai-completions]");
			result = addProvider(target, name, {
				baseUrl: flagValue("--base-url") || undefined,
				apiKey: flagValue("--api-key") || undefined,
				api: flagValue("--api") || undefined,
			});
		} else if (flag === "--add-model") {
			const [provider, modelId] = rest.filter((s) => !s.startsWith("--"));
			if (!provider || !modelId) throw new Error("用法: minipibot setup --add-model <provider> <modelId>");
			result = addModel(target, provider, modelId);
		} else if (flag === "--copy-global") {
			result = copyModelsJson(path.join(globalPiAgentDir(), "models.json"), target, {
				overwrite: rest.includes("--overwrite"),
			});
		} else if (flag === "--remove") {
			const provider = rest.find((s) => !s.startsWith("--"));
			if (!provider) throw new Error("用法: minipibot setup --remove <provider>");
			result = removeProvider(target, provider);
		} else if (flag === "job") {
			const [sub, ...jargs] = rest;
			const jobsPath = path.join(config.stateDir, "jobs.json");
			if (!sub || sub === "list") {
				result = listJobs(jobsPath);
			} else if (sub === "add") {
				const name = jargs[0];
				const everyIdx = jargs.indexOf("--every");
				const promptIdx = jargs.indexOf("--prompt");
				const rawInterval = everyIdx >= 0 ? jargs[everyIdx + 1] : "";
				const prompt = promptIdx >= 0 ? jargs[promptIdx + 1] : "";
				if (!name || !rawInterval || !prompt) {
					throw new Error("用法: minipibot setup job add <name> --every <1h|30m|90s|ms> --prompt <文本>");
				}
				const intervalMs = parseInterval(rawInterval);
				if (intervalMs === null) throw new Error(`无效的时间间隔: "${rawInterval}"（示例: 30s / 15m / 1h / 60000ms）`);
				result = addJob(jobsPath, name, intervalMs, prompt);
			} else if (sub === "remove") {
				const name = jargs.find((a) => !a.startsWith("--"));
				if (!name) throw new Error("用法: minipibot setup job remove <name>");
				result = removeJob(jobsPath, name);
			} else {
				throw new Error(`未知 job 子命令: ${sub}（见 minipibot help）`);
			}
		} else if (flag === "channel") {
			const [channel, ...cargs] = rest;
			if (!channel) throw new Error("用法: minipibot setup channel <wecom> [--bot-id ID] [--secret SECRET] [--notify-chatid ID] [--enable | --disable]");
			const envFile = path.join(config.stateDir, "env");
			const channelsPath = path.join(config.stateDir, "channels.json");
			const cval = (name: string): string | undefined => {
				const i = cargs.indexOf(name);
				return i >= 0 ? (cargs[i + 1] ?? "") : undefined;
			};
			const fieldFlags = ["--bot-id", "--secret", "--notify-chatid", "--enable", "--disable"];
			if (cargs.some((a) => a.startsWith("--") && !fieldFlags.includes(a))) {
				throw new Error(`未知 channel 参数: ${cargs.find((a) => a.startsWith("--") && !fieldFlags.includes(a))}`);
			}
			result = cargs.length
				? setChannel(channelsPath, envFile, channel, {
					botId: cval("--bot-id"),
					secret: cval("--secret"),
					notifyChatid: cval("--notify-chatid"),
					...(cargs.includes("--enable") ? { enabled: true } : {}),
					...(cargs.includes("--disable") ? { enabled: false } : {}),
				})
				: showChannel(channelsPath, envFile, channel);
		} else {
			throw new Error(`未知 setup 参数: ${flag}（见 minipibot help）`);
		}
		console.log(result.summary);
		return 0;
	} catch (err) {
		console.error(`setup 失败: ${(err as Error).message}`);
		return 1;
	}
}

async function runDoctorCommand(config: AppConfig, fix: boolean): Promise<number> {
	console.log(`minipibot doctor${fix ? " --fix" : ""}（state: ${config.stateDir}）`);
	const checks = await runDoctor(config, { fix });
	printChecks(checks);
	return doctorExitCode(checks);
}

async function runChat(config: AppConfig): Promise<number> {
	log.init({ dir: path.join(config.stateDir, "logs"), level: envLogLevel() });
	const apiKey = process.env[`${config.modelProvider.toUpperCase()}_API_KEY`];
	const { modelRuntime, model } = await createBotRuntime(config, apiKey, { inMemoryModelStore: true });
	const username = os.userInfo().username || "operator";
	const chatKey = `local:u:${username}`;
	const bashTool = createBashTool({ allowlist: config.bashAllowlist, cwd: config.stateDir });
	// 终端操作员 = 管理员形态：bash + A2A/claude 扩展工具（白名单化）。
	const adminExtraTools = [
		...(config.a2aAgents.length ? [createA2ATool(config.a2aAgents)] : []),
		...(config.claudeWorkdirs.length ? [createClaudeCodeTool({ workdirs: config.claudeWorkdirs, taskWorkspace: config.tmpDir, allowedTools: config.claudeAllowedTools })] : []),
	];
	const router = new ChatRouter({
		ttlMs: config.sessionIdleTtlMs,
		maxActiveSessions: config.maxActiveSessions,
		queueMax: config.queueMax,
		timeoutMs: config.turnTimeoutMs,
		modelRuntime,
		create: async (key) => {
			// 终端 = 本机操作员运维形态：白名单 bash + 私有 memory；会话与聊天共用持久化目录。
			const memory = await createMemoryScope(config, modelRuntime, key);
			try {
				const session = await createBotSession({
					config,
					modelRuntime,
					model,
					sessionManager: openChatSessionManager(config, key),
					customTools: [bashTool, ...adminExtraTools],
					memory,
				});
				return { session, detach: memory.attachExtraction(session), shutdown: () => memory.shutdown() };
			} catch (err) {
				memory.shutdown();
				throw err;
			}
		},
	});
	log.info("[cli] terminal chat started", { chatKey, model: `${model.provider}/${model.id}` });
	const chat = new TerminalChat({
		router,
		chatKey,
		meta: { isGroup: false, fromUserid: username },
	});
	await chat.run(
		`MiniPiBot 终端对话 — ${model.provider}/${model.id}；会话: ${path.join(config.stateDir, "sessions")}\n`
		+ `直接输入消息；/exit（或 Ctrl+C/D）退出。`,
	);
	log.info("[cli] terminal chat ended");
	return 0;
}

function envLogLevel(): LogLevel {
	const level = process.env.MINIPIBOT_LOG_LEVEL ?? "info";
	return (["debug", "info", "warn", "error"] as const).includes(level as LogLevel) ? (level as LogLevel) : "info";
}

export async function main(argv: string[]): Promise<number> {
	const cmd = parseCommand(argv);
	if (!cmd || cmd === "help") {
		process.stdout.write(USAGE);
		return cmd ? 0 : 1;
	}
	const config = safeLoadConfig();
	if (!config) return 1;
	switch (cmd) {
		case "chat":
			return runChat(config);
		case "setup":
			return runSetupCommand(config, argv.slice(1));
		case "start":
			return backend() === "systemd" ? runSystemctl("start") : daemonStart(config);
		case "stop":
			return backend() === "systemd" ? runSystemctl("stop") : daemonStop(config);
		case "restart":
			return restartService(config, backend());
		case "status":
			return backend() === "systemd" ? runSystemctl("status") : daemonStatus(config);
		case "doctor":
			return runDoctorCommand(config, argv.slice(1).includes("--fix"));
		default:
			return 1;
	}
}

/* 直接执行时自动运行；被测试 import 时不执行 */
if (process.argv[1] && import.meta.url === pathToFileURL(path.resolve(process.argv[1])).href) {
	main(process.argv.slice(2))
		.then((code) => process.exit(code))
		.catch((err: unknown) => {
			console.error("[cli]", err);
			process.exit(1);
		});
}
