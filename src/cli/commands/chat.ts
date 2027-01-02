import { shutdownCodingJobs } from "../../../tools/job-process.ts";
/**
 * BRD-016 R5：终端对话（chat）与非交互单轮问答（ask）。
 * 两个命令都加载 Pi SDK / ModelRuntime（heavy=true，冷启动保证不覆盖）；
 * 业务装配与 serve 形态同源（assembly/session），零双轨逻辑。
 * ask 默认 --no-tools（D3：纯问答安全默认，管道场景零副作用）；--tools = operator 权限。
 */
import os from "node:os";
import path from "node:path";
import { EXIT, type CliCommand, type CliContext } from "../framework.ts";
import { Out } from "../output.ts";
import { TerminalChat } from "../terminal-chat.ts";
import type { AppConfig } from "../../config/config.ts";
// 纯类型导入（strip-types 运行时整句擦除）——不触发模块加载，懒加载不变量不破。
import type { MemoryAdmin } from "../../chat/memory-admin.ts";

interface ChatOptions {
	fresh: boolean;
	model?: string;
	thinking?: string;
}

function parseChatArgs(args: string[]): ChatOptions {
	const opts: ChatOptions = { fresh: false };
	for (let i = 0; i < args.length; i++) {
		const a = args[i]!;
		if (a === "--fresh") opts.fresh = true;
		else if (a === "--model") opts.model = args[++i];
		else if (a === "--thinking") opts.thinking = args[++i];
		else throw new Error(`未知 chat 参数: ${a}（用法: minipibot chat [--fresh] [--model <provider/id>] [--thinking <档位>]）`);
	}
	return opts;
}

/** 终端对话：与 serve 形态同一装配（operator 全量工具 + 私有 memory + 自我进化）。 */
export async function runChat(config: AppConfig, argv: string[]): Promise<number> {
	const opts = parseChatArgs(argv);
	const { log } = await import("../../infra/logger.ts");
	const {
		buildChatToolset, configuredModelList, createChatResource,
	} = await import("../../chat/assembly.ts");
	const { MemoryHistory } = await import("../../chat/memory-history.ts");
	const { MemoryCandidates } = await import("../../chat/memory-candidates.ts");
	const { createMemoryAdmin } = await import("../../chat/memory-admin.ts");
	const { createBotRuntime, createOneShotAsk, isFailoverModel } = await import("../../agent/session.ts");
	const { parseSystemCommand, readAppVersion, systemCommandReply } = await import("../../ops/ops.ts");
	const { ChatRouter } = await import("../../chat/router.ts");
	const { defaultCommands, skillCommand, correctionCommand, commitmentCommand, evolutionCommand } = await import("../../chat/commands.ts");
	const { reflectionAsk, SkillReflection } = await import("../../chat/skill-reflection.ts");
	const { CorrectionLearning, correctionAsk } = await import("../../chat/correction-learning.ts");
	const { CommitmentTracker } = await import("../../chat/commitments.ts");
	const { Postmortem, recordFailure } = await import("../../chat/postmortem.ts");
	const { ensureSoul } = await import("../../chat/soul.ts");
	const { operatorOpsDeps } = await import("./service.ts");
	const { platformLine } = await import("../../ops/doctor.ts");
	// BRD-034：终端同权接入引擎交互澄清（ask_user 卡片内联打印；答复经 gate 拦截，零双轨）。
	const { inboxStatus } = await import("../../ops/inbox-status.ts");
	const { ClarifyService } = await import("../../chat/clarify.ts");
	const { clarifyShortId } = await import("../../chat/clarify-cards.ts");
	const { TaskInteractionStore } = await import("../../chat/task-interaction.ts");
	const { ApprovalGate } = await import("../../chat/approval.ts");
	const approvalGate = new ApprovalGate({
		stateDir: config.stateDir, isAllowed: m => !m.isGroup && m.chatKey === chatKey,
		execute: async () => { throw new Error("终端仅支持引擎授权"); },
		push: (_key, text) => { process.stdout.write(`\n${text}\n`); },
	});
	const clarify = new ClarifyService({
		hasApprovalPending: key => approvalGate.pendingCount(key) > 0,
		store: new TaskInteractionStore({ stateDir: config.stateDir }),
		push: (_chatKey, text) => { process.stdout.write(`\n${text}\n`); },
		// 无 waiter 答复（pi 路径历史形态）与 serve 同款 note + resume 续投。
		onUnwaitedAnswer: (chatKey, clarification) => {
			router.note(chatKey, `澄清已答复（${clarifyShortId(clarification.id)}）：${clarification.question.slice(0, 120)}\n用户答复：${clarification.answer?.slice(0, 400) ?? ""}`);
			void router.resume(chatKey).then((reply) => {
				if (reply) process.stdout.write(`\n${reply}\n`);
			}).catch(() => {});
		},
		waitMs: config.clarifyWaitMs,
		waitSlots: config.clarifyWaitSlots,
		maxPerRun: config.clarifyMaxPerRun,
	});
	clarify.expireAbandoned();

	log.init({ dir: path.join(config.stateDir, "logs"), level: envLogLevel(), maxBytes: config.logMaxBytes, maxFiles: config.logFiles });
	const appVersion = readAppVersion(config.repoDir);
	const apiKey = process.env[`${config.modelProvider.toUpperCase()}_API_KEY`];
	const { modelRuntime, model, failover } = await createBotRuntime(config, apiKey, { inMemoryModelStore: true });
	const username = os.userInfo().username || "operator";
	// R5.1：--fresh = 全新会话（独立 chatKey，不续接历史）；--model/--thinking = 启动预设（等价会话内 /model //thinking 语义）。
	const chatKey = opts.fresh ? `local:u:${username}:fresh:${Date.now()}` : `local:u:${username}`;
	const toolset = buildChatToolset(config);
	ensureSoul(config);
	const notifyTerminal = async (_chatKey: string, text: string) => { process.stdout.write(`\n${text}\n`); };
	const corrections = new CorrectionLearning({ config, ask: correctionAsk(config, { modelRuntime, model }), notify: notifyTerminal });
	const commitments = new CommitmentTracker({ config, ask: correctionAsk(config, { modelRuntime, model }), notify: notifyTerminal });
	const postmortem = new Postmortem({ config, ask: correctionAsk(config, { modelRuntime, model }), notify: notifyTerminal });
	const memoryHistory = config.memoryHistory ? new MemoryHistory(config.stateDir) : undefined;
	const memoryAdmins = new Map<string, Promise<MemoryAdmin>>();
	const memoryAdminFor = (key: string): Promise<MemoryAdmin> => {
		let admin = memoryAdmins.get(key);
		if (!admin) {
			admin = createMemoryAdmin(config.stateDir, key);
			memoryAdmins.set(key, admin);
		}
		return admin;
	};
	const memoryCandidates = new MemoryCandidates({
		config,
		enabled: config.memoryCandidates,
		ask: createOneShotAsk(config, { modelRuntime, model }),
		persist: async (key, text) => {
			const outcome = await (await memoryAdminFor(key)).add("memory", text);
			if (!outcome.ok) throw new Error(outcome.message ?? "记忆写入失败");
		},
		notify: notifyTerminal,
	});
	const skillReflection = new SkillReflection({
		config,
		ask: reflectionAsk(config, { modelRuntime, model }),
		notify: async (_key, text) => { process.stdout.write(`\n${text}\n`); },
		// BRD-030 R2：采纳反思提案不再直接发布，暂存为版本草稿（须 /skill trial + /skill enable）。
		stage: (key, proposal) => skillEvolution.stageProposal(key, proposal),
	});
	// BRD-029：终端同权接入 Shell 任务复盘（证据记录恒开；建议默认关 taskReflection）。
	const { ShellTaskReflection, taskReflectionExtras } = await import("../../chat/task-reflection.ts");
	const { TaskPerformance } = await import("../../ops/task-performance.ts");
	const taskReflection = new ShellTaskReflection({
		config,
		perf: new TaskPerformance(config.stateDir),
		ask: createOneShotAsk(config, { modelRuntime, model }),
		notify: notifyTerminal,
		offerSkill: (key, proposal) => skillReflection.offerExternal(key, proposal),
	});
	// BRD-030：Skill 版本生命周期（draft→trial→enable）与版本统计；采纳提案暂存版本。
	const { SkillEvolution } = await import("../../chat/skill-evolution.ts");
	const { createWorkflowRunner } = await import("../../ops/workflow-runner.ts");
	const skillEvolution = new SkillEvolution({
		stateDir: config.stateDir,
		scriptOptions: { cwd: config.stateDir, tmpDir: config.tmpDir, timeoutMs: config.turnTimeoutMs,
			sensitivePatterns: config.sensitivePatterns, hardDeny: config.shellHardDeny },
		run: createWorkflowRunner(config, { modelRuntime, model }),
		ask: createOneShotAsk(config, { modelRuntime, model }),
		notify: notifyTerminal,
	});
	const sweeper = setInterval(() => { void commitments.sweep(); void postmortem.maybeRun(); memoryCandidates.sweep(); void taskReflection.maybeRun().catch(() => {}); void skillEvolution.maybeDailyReview(config.postmortemHour, config.workflowTimezone).catch(() => {}); }, 60_000);
	sweeper.unref();
	// BRD-008 §4.7：终端本地工作流管理（诊断 + 无投递草稿/试跑；本地 stdout 回执）。
	const { WorkflowManager } = await import("../../ops/cronjob-manage.ts");
	const terminalWorkflowManager = new WorkflowManager({
		stateDir: config.stateDir,
		timezone: config.workflowTimezone ?? "Asia/Shanghai",
		botId: "terminal",
		// BRD-030：本地工作流运行按 skill 绑定版本执行并记录结果（无绑定语义不变）。
		run: (prompt, signal, context) => skillEvolution.runWorkflow(prompt, signal, context),
		notify: async (_owner, text) => { process.stdout.write(`\n${text}\n`); },
		isAllowed: () => true,
		isTerminalScope: () => true,
	});
	const router = new ChatRouter({
		ttlMs: config.sessionIdleTtlMs,
		maxActiveSessions: config.maxActiveSessions,
		queueMax: config.queueMax,
		onTurnResult: (key, input, reason) => { if (reason !== "ok") recordFailure(config, key, input, reason); },
		onTurnAnswer: (key, input, answer) => { memoryCandidates.observe(key, input, answer); },
		timeoutMs: config.turnTimeoutMs,
		codingTimeoutMs: config.codingTimeoutMs,
		modelRuntime,
		configuredModels: () => {
			const list = configuredModelList(config);
			if (isFailoverModel(model) && !list.some((m) => m.provider === model.provider && m.id === model.id)) {
				list.push({ provider: model.provider, id: model.id });
			}
			return list;
		},
		// /status Model 行：failover 虚拟模型的主/回退展示名（注册点解析；未注册不注入）。
		statusModels: failover ? () => failover : undefined,
		sessionMaxBytes: config.sessionMaxBytes,
		commands: [...defaultCommands(), skillCommand(skillReflection, config, skillEvolution), correctionCommand(corrections), commitmentCommand(commitments), evolutionCommand(config, taskReflectionExtras(taskReflection))],
		platformStatus: () => "终端（本机 REPL）",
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
			evolution: skillEvolution,
			correctionLearning: corrections,
			commitments,
			// BRD-034：终端 /code claude 交互澄清（卡片内联打印 + gate 拦截答复）。
			clarify, externalApprovalGate: approvalGate,
			// BRD-008 §4.7：终端真会话的本地草稿/试跑（local_stdout；无外部推送）。
			workflowManager: terminalWorkflowManager ? { manage: (scope, input) => terminalWorkflowManager.manage(scope, input as never) } : undefined,
		}),
	});
	// R5.1 预设：等价会话内 /model <provider/id> 与 /thinking <档位>——经命令注册表执行，
	// 复用同一校验、生效列表约束与 per-chatKey 记忆路径（零双轨）。
	const meta: { isGroup: boolean; fromUserid: string } = { isGroup: false, fromUserid: username };
	if (opts.model) await router.handle(chatKey, `/model ${opts.model}`, meta);
	if (opts.thinking) await router.handle(chatKey, `/thinking ${opts.thinking}`, meta);
	log.info("[cli] terminal chat started", { chatKey, model: `${model.provider}/${model.id}` });
	const chat = new TerminalChat({
		router,
		chatKey,
		meta: { isGroup: false, fromUserid: username },
		gate: async (text) => {
			if (text.trim().toLowerCase() === "/stop") {
				return router.stop(chatKey) ? "已发送停止指令，正在结束当前处理。" : "当前没有正在处理的任务。";
			}
			if (/^\/inbox$/i.test(text.trim())) return inboxStatus({ config, chatKey, approvalGate, clarify, memoryCandidates, skillEvolution, router }).render();
			const approval = await approvalGate.handleText({ chatKey, isGroup: false, fromUserid: username }, text);
			if (approval !== null) return approval;
			if (parseSystemCommand(text)) {
				return systemCommandReply(text, { userid: username, isGroup: false }, [username], operatorOpsDeps(config));
			}
			// BRD-034：问题答复拦截（/clarify 族 + 裸数字快捷答复）；未命中 null 穿透给 router。
			return clarify.handleText({ chatKey, isGroup: false, fromUserid: username }, text);
		},
		onProgress: (hint: string) => process.stdout.write(`\n${hint}\n`),
	});
	try {
		await chat.run(
			`MiniPiBot 终端对话 — ${model.provider}/${model.id}；会话: ${path.join(config.stateDir, "sessions")}\n`
			+ `直接输入消息；/exit（或 Ctrl+C/D）退出。`,
		);
	} finally {
		clearInterval(sweeper);
		await router.disposeAll();
		await memoryCandidates.idle();
		await approvalGate.close();
		shutdownCodingJobs(config);
		await terminalWorkflowManager?.close();
		// BRD-030：中止在途修订分析并等待结算，不丢尾巴。
		await skillEvolution.close();
	}
	await skillReflection.waitForBuilds();
	log.info("[cli] terminal chat ended");
	log.close();
	return 0;
}

/** chatKey 预设已改为经 router 命令注册表注入（见 runChat）。 */

function envLogLevel(): "debug" | "info" | "warn" | "error" {
	const level = process.env.MINIPIBOT_LOG_LEVEL ?? "info";
	return (["debug", "info", "warn", "error"] as const).includes(level as never) ? (level as "debug" | "info" | "warn" | "error") : "info";
}

/* ================= R5.2：ask 非交互单轮问答 ================= */

export interface AskOutcome { answer: string; model: string; durationMs: number }

/**
 * ask 核心（sessionFactory 可注入 → 单测用 fake，不加载真 SDK）。
 * D3：默认 --no-tools 纯问答；--tools = operator 工具面（白名单 bash 等）。
 * 默认 inMemory 即用即弃（不写 SD 卡 JSONL）；--session <name> 复用命名持久会话。
 */
export async function runAskCore(config: AppConfig, opts: {
	prompt: string;
	sessionFactory?: (opts: { inMemory: boolean; withTools: boolean; sessionName?: string }) => Promise<{ run: (text: string) => Promise<AskOutcome>; dispose: () => Promise<void> }>;
	noTools: boolean;
	sessionName?: string;
	timeoutS?: number;
}): Promise<AskOutcome> {
	if (!opts.prompt.trim()) throw new Error("提问内容为空（传位置参数或经 stdin 管道输入）");
	const factory = opts.sessionFactory ?? ((o: { inMemory: boolean; withTools: boolean; sessionName?: string }) => defaultAskSession(config, { ...o, timeoutS: opts.timeoutS }));
	const bound = await factory({ inMemory: !opts.sessionName, withTools: !opts.noTools, sessionName: opts.sessionName });
	try {
		return await bound.run(opts.prompt);
	} finally {
		await bound.dispose();
	}
}

/** 默认会话工厂：真实 SDK 装配（inMemory 单轮即用即弃 / 命名持久会话）。 */
async function defaultAskSession(config: AppConfig, o: { inMemory: boolean; withTools: boolean; sessionName?: string; timeoutS?: number }): Promise<{ run: (text: string) => Promise<AskOutcome>; dispose: () => Promise<void> }> {
	const { createBotRuntime, createBotSession, runTurn, openChatSessionManager } = await import("../../agent/session.ts");
	const { buildChatToolset, homeAnchorRule } = await import("../../chat/assembly.ts");
	const apiKey = process.env[`${config.modelProvider.toUpperCase()}_API_KEY`];
	const { modelRuntime, model } = await createBotRuntime(config, apiKey);
	const toolset = o.withTools ? buildChatToolset(config, { standalone: true }) : undefined;
	const customTools = toolset ? [toolset.bashTool, ...toolset.adminExtraTools] : undefined;
	const chatKey = `local:ask:${o.sessionName ?? "oneshot"}`;
	// inMemory（默认）即用即弃不写盘；--session 复用聊天持久层（continueRecent + 超限轮转同款）。
	const sessionManager = o.inMemory ? undefined : await openChatSessionManager(config, chatKey);
	const session = await createBotSession({
		config,
		modelRuntime,
		model,
		loadExtensions: false,
		customTools,
		sessionManager,
		hint: o.withTools ? undefined : "纯问答模式：本会话没有任何工具，直接用文字回答。",
		// 路径/$HOME 约定由宿主段承载（bash 工具指引不再复述）；CLI 无 chat 装配，此处补齐同一段。
		extraPrompt: customTools ? homeAnchorRule(config.stateDir, { hasScriptShell: false }) : undefined,
	});
	const started = Date.now();
	return {
		async run(text: string): Promise<AskOutcome> {
			const timeoutMs = (o.timeoutS && o.timeoutS > 0 ? o.timeoutS * 1000 : config.turnTimeoutMs);
			const result = await runTurn(session, text, { timeoutMs });
			if (result.timedOut) throw new Error(`ask 超时（${Math.round(timeoutMs / 1000)}s）——可用 --timeout 调大`);
			if (!result.text.trim()) throw new Error("模型未返回有效文本");
			return { answer: result.text, model: `${model.provider}/${model.id}`, durationMs: Date.now() - started };
		},
		dispose: async () => { session.dispose(); },
	};
}

async function cmdAsk(ctx: CliContext): Promise<number> {
	const out = new Out(ctx.io, ctx.flags);
	let prompt = ctx.args.filter((a) => !a.startsWith("-")).join(" ").trim();
	let noTools = true; // D3：默认纯问答
	let sessionName: string | undefined;
	let timeoutS: number | undefined;
	for (let i = 0; i < ctx.args.length; i++) {
		const a = ctx.args[i]!;
		if (a === "--tools") noTools = false;
		else if (a === "--no-tools") noTools = true;
		else if (a === "--session") sessionName = ctx.args[++i];
		else if (a === "--timeout") timeoutS = Number(ctx.args[++i]);
		else if (a.startsWith("-")) return out.error(`未知 ask 参数: ${a}（用法: minipibot ask [提问] [--tools|--no-tools] [--session <名称>] [--timeout <秒>] [--json]；stdin 管道输入可叠加）`, EXIT.usage);
	}
	// 管道输入叠加：`cat err.log | minipibot ask "分析错误"` → <提问>\n\n<管道内容>。
	// TTY 直接运行时不等待 stdin；脚本无管道（/dev/null/关闭）时立即 EOF。
	if (!ctx.io.isTTY) {
		const piped = await readStdinFully(ctx.io.stdin);
		if (piped.trim()) prompt = prompt ? `${prompt}\n\n${piped.trim()}` : piped.trim();
	}
	if (!prompt) return out.error("用法: minipibot ask [提问]（或经 stdin 管道输入）", EXIT.usage);
	try {
		const outcome = await runAskCore(ctx.config, { prompt, noTools, sessionName, timeoutS });
		if (ctx.flags.json) {
			return out.json({ answer: outcome.answer, model: outcome.model, durationMs: outcome.durationMs }, outcome.answer);
		}
		ctx.io.stdout.write(`${outcome.answer}\n`);
		return EXIT.ok;
	} catch (err) {
		return out.error(`ask 失败: ${(err as Error).message}`);
	}
}

/** stdin 全量读取（非 TTY 场景；EOF 即返回，坏流按空串处理不阻塞管道消费）。 */
async function readStdinFully(stdin: NodeJS.ReadableStream): Promise<string> {
	const chunks: Buffer[] = [];
	try {
		for await (const chunk of stdin as AsyncIterable<Buffer | string>) {
			chunks.push(typeof chunk === "string" ? Buffer.from(chunk) : chunk);
		}
	} catch { /* 坏流：返回已读部分 */ }
	return Buffer.concat(chunks).toString("utf8");
}

export const commands: CliCommand[] = [
	{
		name: "chat",
		heavy: true,
		summary: "本机终端与 bot 对话（持久会话、流式输出、/exit 退出）",
		usage: "[--fresh] [--model <provider/id>] [--thinking <档位>]",
		run: async (ctx) => runChat(ctx.config, ctx.args),
	},
	{
		name: "ask",
		aliases: [],
		heavy: true,
		summary: "非交互单轮问答（默认无工具纯问答；管道友好，退出码 0/1）",
		usage: "[提问] [--tools|--no-tools] [--session <名称>] [--timeout <秒>] [--json]",
		run: cmdAsk,
	},
];
