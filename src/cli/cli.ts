import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { pathToFileURL } from "node:url";
import { createInterface } from "node:readline";
import { buildChatToolset, configuredModelList, createChatResource } from "../chat/assembly.ts";
import { WorkflowManager } from "../ops/cronjob-manage.ts";
import { createWorkflowRunner } from "../ops/workflow-runner.ts";
import { createBotRuntime } from "../agent/session.ts";
import { loadConfig, type AppConfig } from "../config/config.ts";
import { doctorExitCode, runDoctor, runToolAuditQuery, type DoctorCheck } from "../ops/doctor.ts";
import { log, type LogLevel } from "../infra/logger.ts";
import { readAppVersion, systemCommandReply, sourceUpdateDeps, type OpsDeps } from "../ops/ops.ts";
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
	daemonStart,
	daemonStatus,
	daemonStop,
	restartService,
	triggerRestartScript,
	resolveBackend,
	runSystemctl,
} from "../ops/service.ts";
import { runPiCommand } from "../ops/pi-runtime.ts";
import { runSetupCommand } from "../config/setup-cli.ts";

const COMMANDS = ["start", "run", "stop", "restart", "status", "chat", "setup", "doctor", "pi", "help"] as const;
type Command = (typeof COMMANDS)[number];

// 打包入口由启动器交给 Node，start 保持前台运行。
const COMPILED_EXECUTABLE = process.env.MINIPIBOT_COMPILED_EXECUTABLE;
const COMPILED = Boolean(COMPILED_EXECUTABLE);

const USAGE = `MiniPiBot CLI

用法: minipibot <命令>

  start            启动服务（有 systemd unit → systemctl；否则内置守护进程 + pid 文件；编译二进制回退前台运行）
  run              前台运行服务（二进制部署 / systemd ExecStart 用；SIGTERM/SIGINT 优雅退出）
  stop             停止服务（SIGTERM 优雅退出，等在途会话/任务收尾）
  restart          重启服务（改 models.json / jobs.json / env / 代码后必须执行）
  status           查看运行状态
  chat             本机终端与 bot 对话（持久会话，流式输出，/exit 退出）
  pi               私有 Pi 管理：install [npm:<包>[@<版本>] | <本地.tgz> | <本地目录>]... / remove <包名> / update [--extensions] / uninstall / list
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
					if (!streamed) this.io.output.write(answer ? `${answer}\n` : "");
					else this.io.output.write("\n");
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

async function runDoctorCommand(config: AppConfig, fix: boolean, tools = false): Promise<number> {
	console.log(`minipibot doctor${fix ? " --fix" : ""}${tools ? " --tools" : ""}（state: ${config.stateDir}）`);
	// BRD-008 AC-1：--tools 输出工具目录状态矩阵（ID/名称/组/来源/状态/缺失依赖）。
	const checks = await runDoctor(config, { fix, ...(tools ? { tools: true } : {}) });
	printChecks(checks);
	return doctorExitCode(checks);
}

/** BRD-008 B（OBSP-2）：doctor --tool-audit <callId>——ToolAuditStore 脱敏查询（读取 0 执行）。 */
function runToolAuditQueryCommand(config: AppConfig, callId: string): number {
	const result = runToolAuditQuery(config, callId);
	console.log(`minipibot doctor --tool-audit ${callId}（state: ${config.stateDir}）`);
	if (!result.found) {
		console.log(result.lines[0] ?? "保留范围内无记录。");
		return 1;
	}
	console.log(`审计事件 ${result.events} 条（终态唯一；固定字段投影，无原始参数）${result.corrupt ? "【注意：存储存在损坏诊断】" : ""}:`);
	for (const line of result.lines) console.log(`  ${line}`);
	return 0;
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
	// skill 提案和后台构建结果直接打印到终端。
	const skillReflection = new SkillReflection({
		config,
		ask: reflectionAsk(config, { modelRuntime, model }),
		notify: async (_chatKey, text) => { process.stdout.write(`\n${text}\n`); },
	});
	// 失败采集 + 承诺到期提醒（终端 60s sweeper）。
	const sweeper = setInterval(() => { void commitments.sweep(); void postmortem.maybeRun(); }, 60_000);
	sweeper.unref(); // 不阻塞 REPL 退出
	const router = new ChatRouter({
		ttlMs: config.sessionIdleTtlMs,
		maxActiveSessions: config.maxActiveSessions,
		queueMax: config.queueMax,
		onTurnResult: (chatKey, input, reason) => { if (reason !== "ok") recordFailure(config, chatKey, input, reason); },
		timeoutMs: config.turnTimeoutMs,
		modelRuntime,
		configuredModels: () => configuredModelList(config),
		sessionMaxBytes: config.sessionMaxBytes,
		// 命令注册表：默认命令 + skill 反思处理（终端无需配对指令）。
		commands: [...defaultCommands(), skillCommand(skillReflection, config), correctionCommand(corrections), commitmentCommand(commitments), evolutionCommand(config)],
		// /status 的 Connected Platforms 行：终端形态即本机 REPL。
		platformStatus: () => "终端（本机 REPL）",
		appVersion: () => appVersion,
		create: (key) => createChatResource(config, { modelRuntime, model }, {
			key,
			// 终端 = 本机操作员运维形态（operator）：全量工具 + 私有 memory。
			meta: { isGroup: false, fromUserid: username },
			trust: "operator",
			toolset,
				skillReflection,
				correctionLearning: corrections,
				commitments,
			// BRD-008 §4.7：终端真会话的本地草稿/试跑（local_stdout；无外部推送）。
			workflowManager: terminalWorkflowManager ? { manage: (scope, input) => terminalWorkflowManager!.manage(scope, input as never) } : undefined,
		}),
	});
	// BRD-008 §4.7：终端本地工作流管理（诊断 + 无投递草稿/试跑；本地 stdout 回执）。
	const terminalWorkflowManager = new WorkflowManager({
		stateDir: config.stateDir,
		timezone: config.workflowTimezone ?? "Asia/Shanghai",
		botId: "terminal",
		run: createWorkflowRunner(config, { modelRuntime, model }),
		notify: async (_owner, text) => { console.log(text); },
		isAllowed: () => true,
		isTerminalScope: () => true,
	});
	log.info("[cli] terminal chat started", { chatKey, model: `${model.provider}/${model.id}` });
	// 系统 slash 命令（/update、/restart）：终端操作员 = 本机管理员（运维形态，始终可执行）。
	// restart 走 minipibot restart 语义（systemd / 守护进程重启服务）。
	const opsAdmins = config.adminUserids.length ? config.adminUserids : [username];
	const opsDeps: OpsDeps = {
		...sourceUpdateDeps(config, COMPILED_EXECUTABLE),
		// /restart 修复（2026-12）：优先 scripts/restart.sh（不依赖 systemd）；脚本不可用回退
		// restartService（systemctl / 内置守护进程 stop+start）。
		restart: () => setTimeout(() => {
			if (triggerRestartScript(config)) {
				log.info("[ops] service restart via scripts/restart.sh");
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
		case "pi":
			return runPiCommand(config.stateDir, argv.slice(1));
		case "start":
			// 打包入口的工作文件是临时文件，无法作为守护进程的源码入口。
			if (COMPILED) return serveForever();
			return backend() === "systemd" ? runSystemctl("start") : daemonStart(config);
		case "run":
			return serveForever();
		case "stop":
			return backend() === "systemd" ? runSystemctl("stop") : daemonStop(config);
		case "restart":
			return restartService(config, backend());
		case "status":
			return backend() === "systemd" ? runSystemctl("status") : daemonStatus(config);
		case "doctor": {
			// BRD-008 B（OBSP-2）：--tool-audit <callId> 审计对账（AC-1～3/5/6/7 验收入口）。
			const auditFlag = argv.slice(1).indexOf("--tool-audit");
			if (auditFlag >= 0) {
				const callId = argv.slice(1)[auditFlag + 1];
				if (!callId || callId.startsWith("--")) {
					console.log("用法：minipibot doctor --tool-audit <callId>");
					return 1;
				}
				return runToolAuditQueryCommand(config, callId);
			}
			return runDoctorCommand(config, argv.slice(1).includes("--fix"), argv.slice(1).includes("--tools"));
		}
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
