import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { pathToFileURL } from "node:url";
import { createInterface } from "node:readline";
import { platformId } from "../infra/platform.ts";
import { buildChatToolset, configuredModelList, createChatResource } from "../chat/assembly.ts";
import { MemoryHistory } from "../chat/memory-history.ts";
import { MemoryCandidates } from "../chat/memory-candidates.ts";
import { createMemoryAdmin, type MemoryAdmin } from "../chat/memory-admin.ts";
import { createBotRuntime, createOneShotAsk } from "../agent/session.ts";
import { loadConfig, type AppConfig } from "../config/config.ts";
import { doctorExitCode, platformLine, runDoctor, type DoctorCheck } from "../ops/doctor.ts";
import { log, type LogLevel } from "../infra/logger.ts";
import { readAppVersion, systemCommandReply, sourceUpdateDeps, type OpsDeps } from "../ops/ops.ts";
import { runBootRollbackCli } from "../ops/self-repair-install.ts";
import { readTransaction } from "../ops/self-repair-store.ts";
import type { ProgressSink } from "../chat/progress.ts";
import type { ChatMeta } from "../chat/router.ts";
import { ChatRouter } from "../chat/router.ts";
import { defaultCommands, skillCommand } from "../chat/commands.ts";
import { reflectionAsk, SkillReflection } from "../chat/skill-reflection.ts";
import { CorrectionLearning, correctionAsk } from "../chat/correction-learning.ts";
import { CommitmentTracker } from "../chat/commitments.ts";
import { Postmortem, recordFailure } from "../chat/postmortem.ts";
import { correctionCommand, commitmentCommand, evolutionCommand } from "../chat/commands.ts";
import { ensureSoul } from "../chat/soul.ts";
import { serveFatal, serveMain } from "../ops/serve.ts";
import { ICON } from "../chat/ui.ts";
import {
	daemonRestartDetached,
	daemonStart,
	daemonStatus,
	daemonStop,
	restartService,
	resolveBackend,
	runSystemctl,
	spawnRestart,
} from "../ops/service.ts";
import { runServiceCommand, serviceBackendForTopLevel } from "../ops/service-install.ts";
import type { ServiceBackendId } from "../ops/service-install.ts";
import { runPiCommand } from "../ops/pi-runtime.ts";
import { runSetupCommand } from "../config/setup-cli.ts";
import { gatewaySummary } from "../gateway/describe.ts";

const COMMANDS = ["start", "run", "stop", "restart", "status", "service", "chat", "setup", "doctor", "pi", "gateway", "help"] as const;
type Command = (typeof COMMANDS)[number];

// 打包入口由启动器交给 Node，start 保持前台运行。
const COMPILED_EXECUTABLE = process.env.MINIPIBOT_COMPILED_EXECUTABLE;
const COMPILED = Boolean(COMPILED_EXECUTABLE);

const USAGE = `MiniPiBot CLI

用法: minipibot <命令>

  start            启动服务（有 systemd unit → systemctl；否则内置守护进程 + pid 文件；编译二进制回退前台运行）
  run              前台运行服务（二进制部署 / systemd ExecStart 用；SIGTERM/SIGINT 优雅退出）
  stop             停止服务（控制通道优雅关停优先，SIGTERM 兜底，等在途会话/任务收尾）
  restart          重启服务（改 models.json / jobs.json / env / 代码后必须执行）
  status           查看运行状态
  service          服务托管：service install | uninstall | start | stop | restart | status
                    （按平台解析：linux systemd / macOS launchd / Windows 任务计划程序 / 其余内置守护进程）
  chat             本机终端与 bot 对话（持久会话，流式输出，/exit 退出）
  pi               私有 Pi 管理：install [npm:<包>[@<版本>] | <本地.tgz> | <本地目录>]... / remove <包名> / update [--extensions] / uninstall / list
  gateway          对外服务网关：gateway status（监听/名单/接入示例）· gateway mcp-stdio（本机 stdio↔loopback MCP 转发薄壳，供 Claude Desktop/Cursor 拉起）
  setup            模型/通道/任务配置：setup 列出 / --set <provider> <modelId> / --add-provider <name> / --add-model <provider> <modelId> / --import-models <文件> / --remove <provider>
                    注：/models、/model 只显示生效列表（models.enabled.json）∪ 默认模型
                    setup channel wecom [--bot-id ID] [--secret SECRET] [--notify-chatid ID] [--enable | --disable]
                    setup job [列表] / job add <name> --every 1h --prompt <文本> / job remove <name>
                    setup hook [列表] / hook add <id> --event <message|turn_end|command> (--cmd <program> [参数…] | --url <https://…>) / hook remove <id>
  doctor [--fix]   体检：环境/配置/服务/磁盘/日志逐项诊断并给建议；--fix 主动修复可修复项
  help             显示本帮助

配置与默认值见 src/config.ts；日志在 <stateDir>/logs/。
`;

export function parseCommand(argv: string[]): Command | null {
	const cmd = (argv[0] ?? "").trim().toLowerCase();
	return (COMMANDS as readonly string[]).includes(cmd) ? (cmd as Command) : null;
}

function backend(): "systemd" | "daemon" {
	return resolveBackend((p) => fs.existsSync(p), platformId());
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
	/** 系统 slash 命令门禁（/update、/restart）：命中返回回复文案（宿主直答），null 穿透给 router。 */
	private readonly gate?: (text: string) => Promise<string | null>;
	/** 轮次进度提示（思考中 / 检索中…）；终端直接打印到输出流。 */
	private readonly onProgress?: ProgressSink;

	constructor(deps: {
		router: RouterLike;
		chatKey: string;
		meta: ChatMeta;
		io?: ChatIo;
		gate?: (text: string) => Promise<string | null>;
		onProgress?: ProgressSink;
	}) {
		this.router = deps.router;
		this.chatKey = deps.chatKey;
		this.meta = deps.meta;
		this.io = deps.io ?? { input: process.stdin, output: process.stdout };
		this.gate = deps.gate;
		this.onProgress = deps.onProgress;
	}

	run(banner?: string): Promise<void> {
		const rl = createInterface({ input: this.io.input, output: this.io.output as never });
		if (banner) this.io.output.write(`${banner}\n`);
		const inFlight = new Set<Promise<void>>();
		const processLine = async (line: string): Promise<void> => {
			const text = line.trim();
			if (!text) {
				rl.prompt();
				return;
			}
			if (["/exit", "/quit", "/q"].includes(text.toLowerCase())) {
				rl.close();
				return;
			}
			// 系统 slash 命令门禁：命中即宿主直答，不进 LLM 路由。
			if (this.gate) {
				try {
					const gated = await this.gate(text);
					if (gated !== null) {
						this.io.output.write(`${gated}\n`);
						rl.prompt();
						return;
					}
				} catch (err) {
					this.io.output.write(`${ICON.error} 出错了: ${(err as Error).message}\n`);
					rl.prompt();
					return;
				}
			}
			// 忙时消息交给 router 缓冲队列：下一轮与其他排队消息合并提交，收到合并提示或完整答案。
			if (this.router.isBusy?.(this.chatKey)) {
				this.io.output.write(`\n${ICON.queue} 已排队，将在下一轮一并处理\n`);
			}
			let streamed = false;
			const pending = this.router
				.handle(this.chatKey, text, { ...this.meta, onProgress: this.onProgress }, (delta) => {
					streamed = true;
					this.io.output.write(delta);
				})
				.then((answer) => {
					if (streamed) {
						this.io.output.write("\n");
					} else {
						this.io.output.write(answer ? `${answer}\n` : "");
					}
				})
				.catch((err: unknown) => {
					this.io.output.write(`${ICON.error} 出错了: ${(err as Error).message}\n`);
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

/**
 * BRD-012：`minipibot self-repair` 子命令（boot-guard.sh 与人工回滚通道）。
 * 零 SDK 依赖（stdlib + store/git 模块），坏配置/坏运行时也不阻塞回滚。
 * 动词：boot-rollback [repairId]（看门狗回滚）、status（事务单状态）。
 */
function runSelfRepairCli(argv: string[]): number {
	const verb = (argv[0] ?? "").trim().toLowerCase();
	const stateDir = process.env.MINIPIBOT_STATE_DIR || path.join(os.homedir(), ".minipibot");
	const repoDir = process.env.MINIPIBOT_REPO_DIR || process.cwd();
	if (verb === "boot-rollback") {
		const reason = argv.slice(1).filter((a) => !a.startsWith("--")).join(" ") || "boot watchdog rollback";
		const repairId = /--repair-id[= ](\S+)/.exec(argv.join(" "))?.[1];
		void runBootRollbackCli(stateDir, repoDir, repairId ? `${reason}（${repairId}）` : reason)
			.then((code) => process.exit(code))
			.catch((err) => {
				console.error("[self-repair]", err);
				process.exit(1);
			});
		return 0; // 实际退出码由上面的 process.exit 决定（bin-entry 以 resolve 后 exit 为约定）
	}
	if (verb === "status") {
		const tx = readTransaction(stateDir);
		if (!tx) {
			console.log("无活动自修事务。");
			return 0;
		}
		console.log(JSON.stringify(tx, null, 2));
		return 0;
	}
	console.error("用法：minipibot self-repair boot-rollback [repairId] | status");
	return 2;
}


async function runDoctorCommand(config: AppConfig, fix: boolean): Promise<number> {
	console.log(`minipibot doctor${fix ? " --fix" : ""}（state: ${config.stateDir}）`);
	const checks = await runDoctor(config, { fix });
	printChecks(checks);
	return doctorExitCode(checks);
}

async function runChat(config: AppConfig): Promise<number> {
	log.init({ dir: path.join(config.stateDir, "logs"), level: envLogLevel(), maxBytes: config.logMaxBytes, maxFiles: config.logFiles });
	// /status 的 Version 行：repoDir 是 git 检出时读短哈希。
	const appVersion = readAppVersion(config.repoDir);
	const apiKey = process.env[`${config.modelProvider.toUpperCase()}_API_KEY`];
	const { modelRuntime, model } = await createBotRuntime(config, apiKey, { inMemoryModelStore: true });
	const username = os.userInfo().username || "operator";
	const chatKey = `local:u:${username}`;
	// 聊天工具集与 index.ts 服务形态共享同一装配（claude_code busy 锁进程级单例语义）。
	const toolset = buildChatToolset(config);
	// 自我进化（终端形态同样生效）：SOUL/纠错/承诺/复盘，通知打印终端。
	ensureSoul(config);
	const notifyTerminal = async (_chatKey: string, text: string) => { process.stdout.write(`
${text}
`); };
	const corrections = new CorrectionLearning({ config, ask: correctionAsk(config, { modelRuntime, model }), notify: notifyTerminal });
	const commitments = new CommitmentTracker({ config, ask: correctionAsk(config, { modelRuntime, model }), notify: notifyTerminal });
	const postmortem = new Postmortem({ config, ask: correctionAsk(config, { modelRuntime, model }), notify: notifyTerminal });
	// BRD-011 R4/R5：历史检索与记忆候选（终端形态同款装配；运营者开关，默认关）。
	const memoryHistory = config.memoryHistory ? new MemoryHistory(config.stateDir) : undefined;
	const memoryAdmins = new Map<string, Promise<MemoryAdmin>>();
	const memoryAdminFor = (chatKey: string): Promise<MemoryAdmin> => {
		let admin = memoryAdmins.get(chatKey);
		if (!admin) {
			admin = createMemoryAdmin(config.stateDir, chatKey);
			memoryAdmins.set(chatKey, admin);
		}
		return admin;
	};
	const memoryCandidates = new MemoryCandidates({
		config,
		enabled: config.memoryCandidates,
		ask: createOneShotAsk(config, { modelRuntime, model }),
		persist: async (chatKey, text) => {
			const outcome = await (await memoryAdminFor(chatKey)).add("memory", text);
			if (!outcome.ok) throw new Error(outcome.message ?? "记忆写入失败");
		},
		notify: notifyTerminal,
	});
	// skill 提案和后台构建结果直接打印到终端。
	const skillReflection = new SkillReflection({
		config,
		ask: reflectionAsk(config, { modelRuntime, model }),
		notify: async (_chatKey, text) => { process.stdout.write(`\n${text}\n`); },
	});
	// 失败采集 + 承诺到期提醒（终端 60s sweeper）。
	const sweeper = setInterval(() => { void commitments.sweep(); void postmortem.maybeRun(); memoryCandidates.sweep(); }, 60_000);
	sweeper.unref(); // 不阻塞 REPL 退出
	const router = new ChatRouter({
		ttlMs: config.sessionIdleTtlMs,
		maxActiveSessions: config.maxActiveSessions,
		queueMax: config.queueMax,
		onTurnResult: (chatKey, input, reason) => { if (reason !== "ok") recordFailure(config, chatKey, input, reason); },
		onTurnAnswer: (chatKey, input, answer) => { memoryCandidates.observe(chatKey, input, answer); },
		timeoutMs: config.turnTimeoutMs,
		modelRuntime,
		configuredModels: () => configuredModelList(config),
		sessionMaxBytes: config.sessionMaxBytes,
		// 命令注册表：默认命令 + skill 反思处理（终端无需配对指令）。
		commands: [...defaultCommands(), skillCommand(skillReflection, config), correctionCommand(corrections), commitmentCommand(commitments), evolutionCommand(config)],
		// /status 的 Connected Platforms 行：终端形态即本机 REPL。
		platformStatus: () => "终端（本机 REPL）",
		// BRD-013 R8：/status Platform 行（os/arch/服务后端/沙箱能力摘要）。
		platformLine: () => platformLine(config),
		appVersion: () => appVersion,
		memoryHistory: memoryHistory ? {
			search: (key, keyword, range) => memoryHistory.search(key, keyword, range),
			status: () => memoryHistory.status(),
			clear: (key) => memoryHistory.clear(key),
			clearAll: () => memoryHistory.clearAll(),
		} : undefined,
		invalidateHistory: memoryHistory ? (key) => memoryHistory.clear(key) : undefined,
		memoryCandidates: memoryCandidates.enabled() ? {
			list: (key) => memoryCandidates.list(key),
			accept: (key, id, edited) => memoryCandidates.accept(key, id, edited),
			reject: (key, id) => memoryCandidates.reject(key, id),
			invalidateChat: (key) => memoryCandidates.invalidateChat(key),
		} : undefined,
		create: (key) => createChatResource(config, { modelRuntime, model }, {
			key,
			// 终端 = 本机操作员运维形态（operator）：全量工具 + 私有 memory。
			meta: { isGroup: false, fromUserid: username },
			trust: "operator",
			toolset,
				skillReflection,
				correctionLearning: corrections,
				commitments,
		}),
	});
	log.info("[cli] terminal chat started", { chatKey, model: `${model.provider}/${model.id}` });
	// 系统 slash 命令（/update、/restart）：终端操作员 = 本机管理员（运维形态，始终可执行）。
	// restart 走 minipibot restart 语义（systemd / 守护进程重启服务）。
	const opsAdmins = config.adminUserids.length ? config.adminUserids : [username];
	const opsDeps: OpsDeps = {
		...sourceUpdateDeps(config, COMPILED_EXECUTABLE),
		// /restart 依赖——BRD-013 R2：Node 重启器优先（零 shell 依赖，Windows 缺口闭合）；
		// spawn 失败回退 restartService（systemctl / 守护进程 stop+start）。
		restart: () => setTimeout(() => {
			if (spawnRestart(config)) {
				log.info("[ops] service restart via Node restarter");
				return;
			}
			void restartService(config, backend())
				.then((code) => log.info("[ops] service restart done", { exit: code }))
				.catch((err: unknown) => log.error("[ops] service restart failed:", err));
		}, 2_000),
	};
	const chat = new TerminalChat({
		router,
		chatKey,
		meta: { isGroup: false, fromUserid: username },
		gate: (text) => systemCommandReply(text, { userid: username, isGroup: false }, opsAdmins, opsDeps),
		// 终端形态的进度提示：直接打印到 stdout（思考中 / 检索中…）。
		onProgress: (hint) => process.stdout.write(`\n${hint}\n`),
	});
	await chat.run(
		`MiniPiBot 终端对话 — ${model.provider}/${model.id}；会话: ${path.join(config.stateDir, "sessions")}\n`
		+ `直接输入消息；/exit（或 Ctrl+C/D）退出。`,
	);
	await skillReflection.waitForBuilds();
	log.info("[cli] terminal chat ended");
	return 0;
}

function envLogLevel(): LogLevel {
	const level = process.env.MINIPIBOT_LOG_LEVEL ?? "info";
	return (["debug", "info", "warn", "error"] as const).includes(level as LogLevel) ? (level as LogLevel) : "info";
}

/**
 * 常驻服务命令（run / 编译二进制的 start）的返回约定：main() 的 Promise 永不 resolve——
 * serveMain resolve 只代表装配完成，进程靠事件循环（sweeper 等）保活；退出只由
 * shutdown 信号路径与 serveFatal 的 process.exit 负责。绝不能在 resolve 后
 * process.exit：bin-entry 与直跑守卫的 `.then((code) => process.exit(code))` 会把
 * resolve 当作命令结束，在启动 ~250ms 后杀掉刚起的服务（编译二进制实测）。
 */
function serveForever(): Promise<number> {
	void serveMain().catch(serveFatal);
	return new Promise<number>(() => {});
}

/**
 * BRD-015：`minipibot gateway <子命令>`。
 *   status     —— 配置视图：各协议监听/名单/认证形态 + 客户端接入示例（gatewaySummary）。
 *   mcp-stdio  —— 本机 stdio↔loopback MCP 转发薄壳（纯协议转发，不装配 Pi 运行时）；
 *                 bin/minipibot.js 已在进程入口直接分派到 mcp-stdio.ts（不经过本函数），
 *                 这里兜底直跑路径（如 node src/cli/cli.ts gateway mcp-stdio）。
 */
async function runGatewayCommand(config: AppConfig, argv: string[]): Promise<number> {
	const [sub] = argv;
	if (sub === "mcp-stdio") {
		const { runMcpStdioBridge } = await import("../gateway/mcp-stdio.ts");
		return runMcpStdioBridge(argv.slice(1));
	}
	if (sub && sub !== "status") {
		console.error(`未知 gateway 子命令: ${sub}（支持 status、mcp-stdio）`);
		return 1;
	}
	process.stdout.write(`${gatewaySummary(config)}\n`);
	return 0;
}

export async function main(argv: string[]): Promise<number> {
	// BRD-012 R6：self-repair 回滚命令必须在 safeLoadConfig 之前拦截——坏配置
	// （恰可能由一次失败的自修引入）不能堵死回滚通道。实现零 SDK 依赖。
	if ((argv[0] ?? "").trim().toLowerCase() === "self-repair") {
		return runSelfRepairCli(argv.slice(1));
	}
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
		case "pi":
			return runPiCommand(config.stateDir, argv.slice(1));
		case "gateway":
			return runGatewayCommand(config, argv.slice(1));
		case "start":
			// 打包入口的工作文件是临时文件，无法作为守护进程的源码入口。
			if (COMPILED) return serveForever();
			return backend() === "systemd" ? runSystemctl("start") : daemonStart(config);
		case "run":
			return serveForever();
		case "stop":
			return backend() === "systemd" ? runSystemctl("stop") : daemonStop(config);
		case "restart":
			// BRD-013 R2：--detached = 重启器子进程模式（服务 /restart 与 spawnRestart 调用），
			// stop 旧实例（控制通道/SIGTERM，≤130s）→ boot-guard → daemonStart。
			if (argv.includes("--detached")) return daemonRestartDetached(config);
			return restartService(config, backend());
		case "status":
			return backend() === "systemd" ? runSystemctl("status") : daemonStatus(config);
		case "service":
			return runServiceCommand(config, (argv[1] ?? "").trim().toLowerCase());
		case "doctor":
			return runDoctorCommand(config, argv.slice(1).includes("--fix"));
		default:
			return 1;
	}
}

// 打包版由 bin-entry.ts 调用 main，源码模式才使用此守卫。
if (!COMPILED && process.argv[1] && import.meta.url === pathToFileURL(path.resolve(process.argv[1])).href) {
	main(process.argv.slice(2))
		.then((code) => process.exit(code))
		.catch((err: unknown) => {
			console.error("[cli]", err);
			process.exit(1);
		});
}
