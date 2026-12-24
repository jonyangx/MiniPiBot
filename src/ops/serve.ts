import path from "node:path";
import { createBotRuntime, createOneShotAsk, isFailoverModel } from "../agent/session.ts";
import { ManagedInvocation } from "../agent/tool-invocation.ts";
import { WeComBotClient } from "../channel/wecom.ts";
import { buildChatToolset, configuredModelList, createChatResource, createCodingBashGate, trustFor } from "../chat/assembly.ts";
import { correctionCommand, defaultCommands, evolutionCommand, pairingCommand, skillCommand } from "../chat/commands.ts";
import { CommitmentTracker } from "../chat/commitments.ts";
import { CorrectionLearning, correctionAsk } from "../chat/correction-learning.ts";
import { ClarifyService } from "../chat/clarify.ts";
import { clarifyShortId } from "../chat/clarify-cards.ts";
import { TaskInteractionStore } from "../chat/task-interaction.ts";
import { createMemoryAdmin, type MemoryAdmin } from "../chat/memory-admin.ts";
import { MemoryCandidates } from "../chat/memory-candidates.ts";
import { MemoryHistory } from "../chat/memory-history.ts";
import { resolveVisionModel } from "../chat/model-roles.ts";
import { Postmortem } from "../chat/postmortem.ts";
import { ChatRouter } from "../chat/router.ts";
import { SessionIndexStore } from "../chat/session-index.ts";
import { recordTurnFailure, SelfReflection } from "../chat/self-repair/reflection.ts";
import { ICON, icon } from "../chat/ui.ts";
import { SelfRepairManager } from "../chat/self-repair/repair.ts";
import { reflectionAsk, SkillReflection } from "../chat/skill-reflection.ts";
import { ShellTaskReflection, taskReflectionExtras } from "../chat/task-reflection.ts";
import { TaskPerformance } from "../ops/task-performance.ts";
import { startOrcaBridge } from "../ops/orca-bridge.ts";
import { orcaStatusLine } from "../ops/orca-status.ts";
import { ActiveCodingTracker, startCodingWatcher } from "../chat/coding-tracker.ts";
import { ensureSoul } from "../chat/soul.ts";
import { toolAssemblyFor } from "../chat/tool-assembly.ts";
import { loadConfig, type AppConfig } from "../config/config.ts";
import { pairedAdmins } from "../config/pairing.ts";
import type { GatewayHandle } from "../gateway/index.ts";
import { recordDiagnostic, setDiagnosticSink } from "../infra/diagnostics.ts";
import { log, type LogLevel } from "../infra/logger.ts";
import { LruMap } from "../infra/lru-map.ts";
import { pruneOldRuntimes } from "../infra/sdk.ts";
import { CodingWorkspace } from "../infra/workspaces.ts";
import { backendStatusLine } from "../../tools/coding-backend.ts";
import { sandboxStatusLine } from "../../tools/coding-sandbox.ts";
import { surveyBootState, writeBootReady } from "./boot-recovery.ts";
import { startControlChannel } from "./control-channel.ts";
import { platformLine } from "./doctor.ts";
import { fireHooks, hooksPath, loadHooks, type HookPayload } from "./hooks.ts";
import { readAppVersion, sourceUpdateDeps, type OpsDeps } from "./ops.ts";
import { withRuntimeLock } from "./pi-runtime.ts";
import { beginRun, markCleanShutdown, markUncleanShutdown } from "./recovery.ts";
import { GovernanceStore, IssueStore, readTransaction } from "./self-repair-store.ts";
import { buildApprovalStack } from "./serve-approval.ts";
import { shutdownCodingJobs } from "../../tools/job-process.ts";
import { buildBackgroundServices, startSweeper } from "./serve-background.ts";
import { startInboundChannel } from "./serve-inbound.ts";
import { clearPidFile, readPidEntry, recordServiceDeployment, resolveRestartStrategy, spawnRestart, spawnRestartScript, writePidFile } from "./service.ts";
import { confirmPendingUpdateBoot, rollbackPendingUpdateBoot } from "./update-recovery.ts";

let activeConfig: AppConfig | undefined;
/** /update 事务化启动验证：service-entry 在装载应用前登记候选，本进程就绪后 confirm（期间拒收新消息）。 */
let candidateStateDir: string | undefined;

/**
 * 服务主循环（前台运行直到 shutdown 退出）。src/index.ts 是自动运行薄壳，
 * cli 的 `run` 命令与编译二进制的 start 前台回退也走这里。
 * updateStateDir 非空 = 本进程是 /update 后的启动验证候选：就绪后确认事务（提交新版本），
 * 失败/退出路径回滚（serveFatal 与 service-entry 兜底）。
 */
export async function serveMain(updateStateDir?: string): Promise<void> {
	candidateStateDir = updateStateDir;
	const config = loadConfig();
	const appVersion = readAppVersion(config.repoDir);
	const level = process.env.MINIPIBOT_LOG_LEVEL ?? "info";
	if (!["debug", "info", "warn", "error"].includes(level)) throw new Error("invalid MINIPIBOT_LOG_LEVEL");
	log.init({ dir: path.join(config.stateDir, "logs"), level: level as LogLevel, maxBytes: config.logMaxBytes, maxFiles: config.logFiles });
	const run = beginRun(config, { refuseLive: () => 3 });
	if (run.prior?.kind === "live") throw new Error("另一个服务进程仍存活，请先检查 minipibot status");
	activeConfig = config;
	// 记录实际运行入口：独立 CLI/重启器据此识别脚本托管部署（launcher.pid 在稳定窗口后才写）。
	recordServiceDeployment(config);
	// BRD-012 R1：诊断事件流 sink（采集点经模块级 emitDiagnostic 落盘，self-repair 反思消费）。
	setDiagnosticSink((event) => recordDiagnostic(config, event));
	if (run.prior?.kind === "stale-unclean" || run.prior?.kind === "unclean") {
		log.warn("[recovery] 上次运行未正常收尾，原因需结合系统日志确认", run.prior.kind);
		recordDiagnostic(config, { kind: "unclean-exit", summary: `上次运行非正常退出（${run.prior.kind}）${run.prior.detail ? `：${run.prior.detail}` : ""}` });
	}
	// 受管调用崩溃检查点启动恢复（§5.1）：结算已退出进程遗留的 pre_dispatch/dispatch_intent/settled。
	try {
		const assembled = toolAssemblyFor(config);
		const recovered = new ManagedInvocation({
			config: { stateDir: config.stateDir },
			audit: assembled.audit,
			results: assembled.results,
			authorize: () => ({ ok: false }),
			execute: async () => ({ text: "" }),
		}).recover();
		if (recovered.length) log.info("[invocation] recovered stale checkpoints", { count: recovered.length });
	} catch (err) {
		log.warn("[invocation] startup checkpoint recovery failed:", (err as Error).message);
	}

	log.info("[minipibot] starting", { node: process.version, rss: process.memoryUsage().rss });
	const { enabled, botId, secret } = config.wecom;
	if (enabled && (!botId || !secret)) throw new Error("WECOM_BOT_ID / WECOM_BOT_SECRET required");
	const runtime = await createBotRuntime(config, process.env[`${config.modelProvider.toUpperCase()}_API_KEY`]);
	log.info("[model] selected", `${runtime.model.provider}/${runtime.model.id}`);
	const toolset = buildChatToolset(config);
	// 更新候选启动验证需等通道认证就绪再 confirm 事务（认证失败/超时 → 回滚）；
	// 自修重启握手 / 回滚告警推送也复用通道认证状态（防未认证即写 boot-ready 或推送被静默丢弃）。
	let authenticated: (() => void) | undefined;
	let notifyRecoveredApprovals: (() => Promise<void>) | undefined;
	let authenticationFailed: ((error: Error) => void) | undefined;
	let resolveChannelReady: ((ready: boolean) => void) | undefined;
	const channelReady = enabled ? new Promise<boolean>((resolve) => {
		resolveChannelReady = resolve;
	}) : undefined;
	const waitForChannelReady = channelReady ? (timeoutMs: number): Promise<boolean> => {
		let timer: ReturnType<typeof setTimeout> | undefined;
		const timeout = new Promise<boolean>((resolve) => {
			timer = setTimeout(() => resolve(false), timeoutMs);
			timer.unref?.();
		});
		return Promise.race([channelReady, timeout]).finally(() => {
			if (timer) clearTimeout(timer);
		});
	} : undefined;
	const authentication = enabled && candidateStateDir ? new Promise<void>((resolve, reject) => {
		authenticated = resolve;
		authenticationFailed = reject;
	}) : undefined;
	// Authentication can fail before the rest of startup reaches the readiness check.
	void authentication?.catch(() => {});
	let requestShutdown: ((signal: string, code?: number) => void) | undefined;
	const client = enabled ? new WeComBotClient({
		botId,
		secret,
		onAuthenticated: () => {
			resolveChannelReady?.(true);
			authenticated?.();
			void notifyRecoveredApprovals?.();
		},
		onFatal: () => {
			resolveChannelReady?.(false);
			const reason = "企业微信连接终止";
			if (candidateStateDir) {
				authenticationFailed?.(new Error(reason));
				void serveFatal(new Error(reason));
			} else if (requestShutdown) requestShutdown(reason, 1);
			else void serveFatal(new Error(reason));
		},
	}) : null;
	const scriptGuards = { sensitivePatterns: config.sensitivePatterns, hardDeny: config.shellHardDeny };

	const hookFile = hooksPath(config.stateDir);
	const emitHook = (payload: HookPayload): void => {
		void fireHooks(loadHooks(hookFile), payload).catch((err: unknown) =>
			log.warn("[hooks] 触发失败:", (err as Error).message));
	};

	let selfRepair: SelfRepairManager | undefined;
	let selfReflection: SelfReflection | undefined;
	let gatewayHandle: GatewayHandle | undefined;
	let stopping = false;

	const approval = buildApprovalStack({
		config, runtime, client, scriptGuards,
		getRouter: () => router,
		getSelfRepair: () => selfRepair,
		emitHook,
	});
	const { approvalStats, approvalRules, approvalEnvelopes, approvalGate, workOrders, shellTaskStore, registerWorkspace } = approval;

	// 部署形态触发时懒解析（launcher.pid 在进程稳定窗口后才写，装配期解析会把脚本托管误判 daemon）。
	const restartStrategy = () => resolveRestartStrategy(config, process.env.MINIPIBOT_COMPILED_EXECUTABLE, { currentService: true });
	// 在途运维操作：shutdown 先等它们完成再停通道（重启器须跑完，回复后动作不丢）。
	const opsInFlight = new Set<Promise<void>>();
	/**
	 * 独立重启器重启。update=true 时走 /update 事务链：Node 重启器带 update 标志拉起新实例，
	 * 新实例经 service-entry 登记为候选 → 就绪 confirm 提交；重启器失败即回滚待启动事务。
	 */
	const restart = async (update: boolean): Promise<boolean> => {
		if (stopping) return false;
		const strategy = restartStrategy();
		if (strategy.mode === "systemd" || strategy.mode === "launchd") {
			log.info(`[ops] restart via ${strategy.mode}`);
			shutdown("restart");
			return true;
		}
		const script = strategy.mode === "launcher-script" ? strategy.script : undefined;
		const child = script && !update
			? spawnRestartScript(config, script)
			: spawnRestart(config, { targetPid: process.pid, update, script });
		if (await child.started && await child.completion === 0) return true;
		log.error("[ops] restart failed", { mode: strategy.mode, update });
		if (update && !stopping) await rollbackPendingUpdateBoot(config.stateDir);
		return false;
	};
	const opsDeps: Omit<OpsDeps, "restart"> = {
		...sourceUpdateDeps(config, process.env.MINIPIBOT_COMPILED_EXECUTABLE),
		verifyRestart: true,
		// 惰性取值：调度时部署形态才解析得准（装配期 launcher.pid 尚未落盘）。
		restartLabel: () => {
			const strategy = restartStrategy();
			if (strategy.mode === "launcher-script") return `将执行 ${path.basename(strategy.script ?? "restart.sh")}`;
			if (strategy.mode === "schtasks") return "将由任务计划程序重启";
			return strategy.mode === "systemd" || strategy.mode === "launchd" ? `将由 ${strategy.mode} 拉起新实例` : undefined;
		},
	};

	const notifyChat = async (chatKey: string, text: string) => {
		if (client && chatKey.includes(":u:")) {
			await client.pushMarkdown(chatKey.slice(chatKey.indexOf(":u:") + 3), text);
		} else {
			log.info("[evolution] notification", { chatKey, text: text.slice(0, 200) });
		}
	};
	ensureSoul(config);
	// BRD-029 R1：企微形态补齐纠错/进化接线——corrections 传入会话装配（correctionsPrompt 注入）
	// 并注册 /correct、/evolution 宿主命令（终端形态本就有，原企微缺失）。
	const corrections = new CorrectionLearning({ config, ask: correctionAsk(config, runtime), notify: notifyChat });
	new CommitmentTracker({ config, ask: correctionAsk(config, runtime), notify: notifyChat });
	const postmortem = new Postmortem({ config, ask: correctionAsk(config, runtime), notify: notifyChat });
	// BRD-029：Shell 任务证据 → 复盘引擎（建议默认关 taskReflection；证据记录恒开，供反馈/摘要）。
	const taskPerf = new TaskPerformance(config.stateDir);
	const taskReflection = new ShellTaskReflection({
		config,
		perf: taskPerf,
		ask: createOneShotAsk(config, runtime),
		notify: notifyChat,
		offerSkill: (chatKey, proposal) => skillReflection.offerExternal(chatKey, proposal),
	});
	// BRD-030：Skill 试跑与效果评估（版本生命周期 draft→trial→enable + 版本统计 + 每日修订分析）。
	// 采纳的反思提案改走 stageProposal 暂存版本（试跑验收后显式 enable，不再直接发布）。
	const { createWorkflowRunner } = await import("./workflow-runner.ts");
	const { SkillEvolution } = await import("../chat/skill-evolution.ts");
	const skillEvolution = new SkillEvolution({
		stateDir: config.stateDir,
		run: createWorkflowRunner(config, runtime),
		ask: createOneShotAsk(config, runtime),
		notify: notifyChat,
	});
	// BRD-030 R7：定时任务复核信号（连续失败/同类纠正）→ 推送复核建议；零自动变更（当前任务保持不变）。
	skillEvolution.setWorkflowReviewer(async (chatKey, candidate) => {
		await notifyChat(chatKey, [
			`${ICON.note} 定时任务 ${candidate.subject.name} 复核建议`,
			candidate.reason,
			"请检查数据源与任务描述后重新创建或调整该任务；当前任务保持不变，不会被自动修改。",
		].join("\n"));
		return true;
	});
	const skillReflection = new SkillReflection({
		config,
		ask: reflectionAsk(config, runtime),
		// BRD-030 R2：采纳的反思提案不再直接发布，暂存为版本草稿（/skill trial 试跑 → /skill enable 显式启用）。
		stage: (chatKey, proposal) => skillEvolution.stageProposal(chatKey, proposal),
		notify: async (chatKey, text) => {
			if (client && chatKey.includes(":u:")) {
				await client.pushMarkdown(chatKey.slice(chatKey.indexOf(":u:") + 3), text);
			} else {
				log.info("[skill-reflection] notification", { chatKey, text: text.slice(0, 200) });
			}
		},
	});

	const adminBroadcast = async (text: string) => {
		const admins = [...new Set([...config.adminUserids, ...pairedAdmins(config.stateDir)])];
		if (client && admins.length) {
			for (const userid of admins) await client.pushMarkdown(userid, text).catch(() => undefined);
		} else {
			log.info("[self-repair] notification", { text: text.slice(0, 300) });
		}
	};
	if (config.selfRepair.enabled) {
		const issues = new IssueStore(config.stateDir);
		const governance = new GovernanceStore(config.stateDir);
		selfReflection = new SelfReflection({
			config,
			ask: createOneShotAsk(config, runtime),
			notify: async (_chatKey, text) => { await adminBroadcast(text); },
			issues,
		});
		if (approvalGate && client) {
			selfRepair = new SelfRepairManager({
				config,
				runtime: { modelRuntime: runtime.modelRuntime, model: runtime.model },
				approvalGate,
				getRouter: () => router,
				push: async (_chatKey, text) => { await adminBroadcast(text); },
				restart: () => { void restart(false).catch((error) => log.error("[ops] restart failed", error)); },
				platformHealth: () => (client ? client.statusLabel() : "离线模式（MINIPIBOT_WECOM_ENABLED=0）"),
				bashGateFor: (chatKey, fromUserid) => createCodingBashGate(config, runtime, approvalGate, { chatKey, fromUserid, isGroup: false }),
				codingBusy: () => !!workOrders?.hasActiveWork(),
				issues,
				governance,
				reflection: selfReflection,
			});
		} else {
			log.warn("[self-repair] MINIPIBOT_SELF_REPAIR=1 已开启，但缺少企微通道或审批模式——修复流水线不启用（反思仍运行）");
		}
	}

	const lastTrust = new Map<string, string>();
	// BRD-017 R2：会话元数据派生索引（JSONL 正本不动；usage/血缘每轮进内存，sweeper 节流 flush）。
	const sessionIndex = new SessionIndexStore({ stateDir: config.stateDir });
	const memoryHistory = config.memoryHistory ? new MemoryHistory(config.stateDir) : undefined;
	const memoryAdmins = createMemoryAdminCache();
	const memoryAdminFor = (chatKey: string): Promise<MemoryAdmin> => {
		let admin = memoryAdmins.get(chatKey);
		if (!admin) {
			admin = createMemoryAdmin(config.stateDir, chatKey).catch((err) => {
				memoryAdmins.delete(chatKey);
				throw err;
			});
			memoryAdmins.set(chatKey, admin);
		}
		return admin;
	};
	const memoryCandidates = new MemoryCandidates({
		config,
		enabled: config.memoryCandidates,
		ask: createOneShotAsk(config, runtime),
		persist: async (chatKey, text) => {
			const outcome = await (await memoryAdminFor(chatKey)).add("memory", text);
			if (!outcome.ok) throw new Error(outcome.message ?? "记忆写入失败");
		},
		notify: notifyChat,
	});

	const bg = buildBackgroundServices({ config, appVersion, runtime, toolset, client, approvalGate, scriptGuards, evolution: skillEvolution });
	const { workflowManager, scheduler, workflows, jobsInFlight } = bg;

	// BRD-034：引擎交互澄清服务（ask_user 卡片 + 同步等待 + 答复路由）。
	// push 形态与 pushApprovalCard 同源（仅 :u: 单聊）；R7 无 waiter 答复走审批结局回注形态（note + resume）。
	const clarifyPush = client
		? (chatKey: string, text: string) => {
			if (!chatKey.includes(":u:")) return;
			void client.pushMarkdown(chatKey.slice(chatKey.indexOf(":u:") + 3), text)
				.catch((err: unknown) => log.warn("[clarify] push failed:", (err as Error).message));
		}
		: undefined;
	const clarify = new ClarifyService({
		store: new TaskInteractionStore({ stateDir: config.stateDir }),
		push: clarifyPush,
		hasApprovalPending: (key) => (approvalGate?.pendingCount(key) ?? 0) > 0,
		onUnwaitedAnswer: (chatKey, clarification) => {
			router.note(chatKey, `澄清已答复（${clarifyShortId(clarification.id)}）：${clarification.question.slice(0, 120)}\n用户答复：${clarification.answer?.slice(0, 400) ?? ""}`);
			void router.resume(chatKey).then((reply) => {
				if (!reply) return;
				clarifyPush?.(chatKey, icon(reply, "resume"));
			}).catch((err: unknown) => log.warn("[clarify] resume turn failed:", (err as Error).message));
		},
		waitMs: config.clarifyWaitMs,
		waitSlots: config.clarifyWaitSlots,
		maxPerRun: config.clarifyMaxPerRun,
	});
	clarify.expireAbandoned();

	// BRD-037/041：Orca 编排桥——邮箱旁观轮询（澄清/升级/完成通知）推送企微；
	// 优先推回发起任务的管理员单聊 originChatKey，缺省回落 orca.bridgeNotifyChatid / WECOM_NOTIFY_CHATID；
	// 澄清/升级/agentWait 推送成功后经 router.note 回注主会话上下文（免用户催促重新拉取）。
	let routerRef: ChatRouter | undefined;
	// BRD-043 R4：orca 派发预评估（一次性无工具 LLM；config.orca.preflight 热键 getter 现读——
	// 未启用时零调用零会话创建）。
	const { createOrcaPreflight } = await import("../chat/orca-preflight.ts");
	const orcaPreflight = createOrcaPreflight(createOneShotAsk(config, runtime, { workload: "background" }));
	const orcaPreflightAsk = (spec: string, agent: string | undefined) =>
		config.orcaPreflight ? orcaPreflight(spec, agent) : Promise.resolve(undefined);
	const orcaNotifyChatid = config.orca.bridgeNotifyChatid || config.wecom.notifyChatid;
	// BRD-041：即使未配置全局默认 notifyChatid，只要启用桥且有企微通道就启动（支持按任务 originChatKey 回推发起单聊）。
	const orcaBridge = client
		? startOrcaBridge({
			config,
			push: (text, targetChatid) => {
				const dest = targetChatid || orcaNotifyChatid;
				if (!dest) return Promise.reject(new Error("缺少推送目标（未记录发起单聊且未配置 orca.bridgeNotifyChatid / WECOM_NOTIFY_CHATID）"));
				return client.pushMarkdown(dest, text);
			},
			onCardPushed: ({ chatKey, summary }) => { routerRef?.note(chatKey, summary); },
			// BRD-043 R8③：终态结算回注发起会话（compact 摘要里的「进行中」叙述被显式最新事实覆盖）。
			onSettled: ({ chatKey, dispatchId, verdict, title }) => {
				routerRef?.note(chatKey, `[orca] 任务${verdict === "ok" ? "完成" : "失败"}（dispatchId ${dispatchId.slice(0, 20)}）${title ? `「${title.slice(0, 40)}」` : ""}——此为最新终态事实，此前叙述如有「进行中」旧口径以本条为准。`);
			},
		})
		: null;
	if (config.orca.bridgeEnabled && !orcaBridge) log.warn("[orca-bridge] 已开启但企微通道不可用，桥未启动");
	else if (config.orca.bridgeEnabled && !orcaNotifyChatid) log.warn("[orca-bridge] 未配置默认推送目标（orca.bridgeNotifyChatid / WECOM_NOTIFY_CHATID）；仅可回推发起任务的单聊");

	// BRD-040 R1 + R6：`/code` 实时在途注册表 + 按需心跳/静默监控（无在途零 timer）。
	const codingTracker = new ActiveCodingTracker();
	const codingPush = client
		? (chatKey: string, text: string) => {
			if (!chatKey.includes(":u:")) return Promise.resolve();
			return client.pushMarkdown(chatKey.slice(chatKey.indexOf(":u:") + 3), text);
		}
		: undefined;
	const codingWatcher = codingPush ? startCodingWatcher({ tracker: codingTracker, push: codingPush }) : undefined;

	let inbox: Awaited<ReturnType<typeof startInboundChannel>>["inbox"];

	const router: ChatRouter = new ChatRouter({
		ttlMs: config.sessionIdleTtlMs,
		maxActiveSessions: config.maxActiveSessions,
		queueMax: config.queueMax,
		timeoutMs: config.turnTimeoutMs,
		codingTimeoutMs: config.codingTimeoutMs,
		modelRuntime: runtime.modelRuntime,
		// 故障转移虚拟模型（BRD-020）：注册后进 /models 列表、/model 可切回
		//（显式 /model 切到物理模型即绕过转移；runtime.model 即注册产物，未注册不加）。
		configuredModels: () => {
			const list = configuredModelList(config);
			return isFailoverModel(runtime.model)
				? [...list, { provider: "minipibot", id: "failover" }]
				: list;
		},
		resolveVisionModel: () => resolveVisionModel(config, runtime.modelRuntime),
		// /status Model 行：failover 虚拟模型的主/回退展示名（注册点解析；未注册不注入）。
		statusModels: runtime.failover ? () => runtime.failover : undefined,
		commands: [
			...defaultCommands(), pairingCommand(config),
			skillCommand(skillReflection, config, skillEvolution, approvalGate),
			correctionCommand(corrections), evolutionCommand(config, taskReflectionExtras(taskReflection)),
			...(workOrders ? [workOrders.command()] : []), ...(selfRepair ? [selfRepair.command()] : []),
		],
		sessionMaxBytes: config.sessionMaxBytes,
		platformStatus: () => (client ? client.statusLabel() : "无（离线模式 MINIPIBOT_WECOM_ENABLED=0）"),
		appVersion: () => appVersion,
		onCommand: (text, isGroup, key) => emitHook({ event: "command", text, chatKey: key, isGroup }),
		onStop: (chatKey) => { approvalEnvelopes?.void(chatKey); },
		onTurnResult: (chatKey, input, reason, errorMessage) => { if (reason !== "ok") recordTurnFailure(config, chatKey, input, reason, errorMessage); },
		onTurnUsage: (chatKey, usage, model) => sessionIndex.recordUsage(chatKey, usage, model),
		sessionUsage: (chatKey) => sessionIndex.peek(chatKey),
		onTurnAnswer: (chatKey, input, answer) => { memoryCandidates.observe(chatKey, input, answer, lastTrust.get(chatKey)); },
		pendingNotice: (key) => approvalGate?.describePending(key),
		platformLine: () => platformLine(config),
		sandboxStatus: () => sandboxStatusLine(config),
		backendStatus: () => backendStatusLine(config),
		taskStatus: () => workOrders?.statusLine() ?? "未启用（需企微通道 + 审批模式）",
		orcaStatus: () => orcaStatusLine(config),
		codingStatus: (chatKey) => codingTracker.statusLine(chatKey),
		selfRepairStatus: () => selfRepair?.statusLine() ?? (config.selfRepair.enabled ? "反思启用、修复未启用（需企微通道 + 审批模式）" : "未启用（MINIPIBOT_SELF_REPAIR=1 开启）"),
		gatewayStatus: () => gatewayHandle?.statusLine() ?? "未启用",
		approvals: (key) => {
			if (!approvalGate && !approvalEnvelopes && !approvalRules) return undefined;
			const parts: string[] = [];
			const pending = approvalGate?.pendingCount(key) ?? 0;
			if (pending) parts.push(`${pending} 项待批（/approve <编号> 或 /approve all）`);
			const envelope = approvalEnvelopes?.describe(key);
			if (envelope) parts.push(envelope);
			const ruleCount = approvalRules?.list().length ?? 0;
			if (ruleCount) parts.push(`放行规则 ${ruleCount} 条（/approvals rules）`);
			return parts.length ? parts.join(" · ") : undefined;
		},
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
		create: (key, meta) => {
			const trust = trustFor(meta, config);
			lastTrust.set(key, trust);
			const workspace = new CodingWorkspace(config, key);
			registerWorkspace(key, workspace);
			return createChatResource(config, runtime, {
				key, meta, trust, toolset, workspace, approvalGate, skillReflection,
				evolution: skillEvolution,
				shellTaskStore,
				// BRD-034：引擎交互澄清（ask_user 卡片 + 同步等待；无推送通道时服务自报不可用）。
				clarify,
				// BRD-040 R1/R7：在途编码任务实时注册表 + 后台主动推送回调。
				codingTracker,
				codingPush,
				// BRD-029 R1：企微会话注入纠错学习（correctionsPrompt 随会话系统提示生效）。
				correctionLearning: corrections,
				authorize: () => trust === "admin" ? trustFor(meta, config) === "admin" : trustFor(meta, config) !== "none",
				envelopes: approvalEnvelopes,
				rules: approvalRules,
				// BRD-038/041：orca 变更派发注记 → 桥发现窗口 + 记录发起单聊 + 短期加频核查。
				orcaMutationNote: orcaBridge ? (_sub, chatKey) => orcaBridge.noteMutation(chatKey) : undefined,
				// BRD-043 R4：orca 派发预评估（config.orca.preflight 热键 getter 现读——未启用零调用）。
				orcaPreflightAsk,
				// BRD-043 R7①：orca 读时对账（/orca status、tasks 与 /code status 区块渲染前触发桥 readSync）。
				orcaReadSync: orcaBridge ? () => orcaBridge.readSync() : undefined,
				onSessionRotate: (chatKey) => sessionIndex.recordLineage(chatKey, "rotate"),
				workflowManager: { manage: (scope, input) => workflowManager.manage(scope, input as never) },
				panelPush: client ? (chatKey, text) => {
					if (chatKey.includes(":u:")) return client.pushMarkdown(chatKey.slice(chatKey.indexOf(":u:") + 3), text);
					return undefined;
				} : undefined,
				// BRD-027：经验候选就绪推送（与记忆候选同款通道形态）。
				experienceNotify: client ? (chatKey, text) => {
					if (chatKey.includes(":u:")) return client.pushMarkdown(chatKey.slice(chatKey.indexOf(":u:") + 3), text);
					return undefined;
				} : undefined,
				mediaTransport: client ? {
					uploadMedia: (buffer, mediaType, filename) => client.uploadMedia(buffer, mediaType, filename),
					sendMedia: (chatid, mediaType, mediaId) => client.sendMediaMessage(chatid, mediaType, mediaId),
					resolveTarget: (chatKey) => client.resolveDeliveryTarget(chatKey),
				} : undefined,
				deliveryGuard: () => trustFor({ isGroup: false, fromUserid: meta.fromUserid }, config) === "admin",
				resolveAttachmentImage: (chatKey, id) => inbox?.resolveImage(chatKey, id),
			});
		},
	});
	routerRef = router;

	approval.restoreOnBoot();
	// BRD-029：Shell 任务终态 → 证据桥（重放同一终态只计一次；store 内进程内去重）。
	approval.shellTaskStore.onTerminal = (record) => taskReflection.recordShellTask(record);
	notifyRecoveredApprovals = approval.notifyRecovered;
	gatewayHandle = await bg.startGateway();

	const inbound = await startInboundChannel({
		config, runtime, client, router, approvalGate, approvalEnvelopes,
		workflows, workOrders, selfRepair, memoryCandidates, memoryHistory,
		sessionIndex,
		memoryAdmins, lastTrust, opsDeps,
		// BRD-034：问题答复路由（审批 handleText 之后插入）。
		clarify,
		// BRD-040 R2：只读监控旁路（`/code status` 与 `/status` 不等待队列）。
		codingTracker,
		restart, opsInFlight,
		isStopping: () => stopping,
		isCandidateBoot: () => candidateStateDir !== undefined,
		emitHook,
	});
	inbox = inbound.inbox;
	log.info(client ? "[wecom] WebSocket connecting" : "[wecom] disabled; scheduler only");

	// BRD-012 R6：异步等待通道认证就绪后再写 boot-ready 握手或推送回滚告警，不阻塞 sweeper/控制通道/信号注册。
	void runSelfRepairBootHandoff({
		config,
		appVersion,
		selfRepair,
		waitForChannelReady,
		isStopping: () => stopping,
	}).catch((err: unknown) => log.error("[self-repair] boot handoff failed:", (err as Error).message));

	const sweeper = startSweeper({
		config, router, client, inbox, approvalGate,
		memoryCandidates, postmortem, workflows, selfRepair, selfReflection, workflowManager,
		sessionIndex,
		shellTaskStore,
		taskReflection,
		skillEvolution,
	});

	let controlChannel: Awaited<ReturnType<typeof startControlChannel>> | undefined;
	try {
		controlChannel = await startControlChannel(config, { onShutdown: (reason) => shutdown(`control-channel${reason ? `: ${reason}` : ""}`) });
	} catch (err) {
		log.warn("[minipibot] 控制通道启动失败（stop 将走 SIGTERM 路径）:", (err as Error).message);
	}
	// pid 文件自写（BRD-013 R2 同语义）：`run` 被外部直接后台拉起（不经 start/restart 的
	// daemonize 层）时无人写 pid 文件，后续 stop/restart 误判“未在运行”、新实例与活实例
	// 冲突 exit 1（2026-12 两次实发：另一 Claude 会话直接 spawn `node bin/minipibot run`）。
	// 控制通道绑定成功即单例凭据，此处补写自己的条目（与 daemonize 层写入同值幂等）；
	// 关停最后一刻仅当条目仍是自己的才摘除（见 shutdown 内 removeOwnPidEntry）。
	if (controlChannel) writePidFile(config, process.pid);

	const shutdown = (signal: string, code = 0): void => {
		if (stopping) return;
		stopping = true;
		resolveChannelReady?.(false);
		// pid 文件最后一刻才摘除：优雅关停链最长 120s，期间进程还活着——提前摘会让并发的
		// restart 误判“未在运行”再起一个实例（与在退实例冲突）。仅当条目仍是自己的才动，
		// 被更新版/新实例覆盖时不误删。
		const removeOwnPidEntry = (): void => {
			try {
				if (readPidEntry(config)?.pid === process.pid) clearPidFile(config);
			} catch { /* 尽力 */ }
		};
		log.info(`[minipibot] ${signal}, shutting down`);
		scheduler.stop();
		shutdownCodingJobs(config);
		clearInterval(sweeper);
		orcaBridge?.stop();
		codingWatcher?.stop();
		for (const active of codingTracker.listAll()) {
			codingTracker.abort(active.taskId, active.chatKey);
		}
		try { controlChannel?.close(); } catch (error) { log.debug(`[minipibot] 控制通道关闭失败（多为已关）：${(error as Error).message}`); }
		const approvalShutdown = approvalGate?.close();
		const chatShutdown = router.disposeAll()
			.then(() => memoryCandidates.idle())
			.finally(async () => {
				try { await skillReflection.waitForBuilds(); }
				finally {
					// 在途运维操作（重启器）跑完再停通道——回复后动作不丢。
					await Promise.all(opsInFlight);
					client?.stop();
				}
			});
		// 关停组件登记：看门狗超时时报出仍挂起的组件名（卡点自诊断）。
		const pending = new Map<string, Promise<unknown>>();
		const track = (name: string, p: unknown): void => {
			if (!p || typeof (p as { then?: unknown }).then !== "function") return; // 同步 close（void）不登记
			const promise = p as Promise<unknown>;
			pending.set(name, promise);
			promise.then(() => { if (pending.get(name) === promise) pending.delete(name); }, () => { if (pending.get(name) === promise) pending.delete(name); });
		};
		track("chat/router+memory", chatShutdown);
		track("session-index", chatShutdown.then(() => sessionIndex.flush()));
		// BRD-017 R2：会话索引关停兜底 flush——等会话全部 dispose 后把最后几轮 usage 落盘。
		track("inbox", inbox?.close());
		track("gateway", gatewayHandle?.close());
		track("approval", approvalShutdown);
		track("approval-stats", approvalStats?.close());
		track("work-orders", workOrders?.close());
		track("self-repair", selfRepair?.close());
		track("workflows", workflows?.close());
		track("workflow-manager", workflowManager.close());
		// BRD-030：先中止在途修订分析，再等待其结算——关停等待不丢尾巴。
		track("skill-evolution", skillEvolution.close());
		track("jobs-in-flight", Promise.all([...jobsInFlight].map((p) => p.catch(() => {}))));
		void Promise.allSettled([
			chatShutdown,
			// BRD-017 R2：会话索引关停兜底 flush——等会话全部 dispose 后把最后几轮 usage 落盘。
			chatShutdown.then(() => sessionIndex.flush()).catch(() => {}),
			inbox?.close(),
			gatewayHandle?.close(),
			approvalShutdown,
			approvalStats?.close(),
			workOrders?.close(),
			selfRepair?.close(),
			workflows?.close(),
			workflowManager.close(),
			// 任务失败（如关停后 pushMarkdown 必败）不应把优雅退出变成 exit(1)+unclean。
			...[...jobsInFlight].map((p) => p.catch(() => {})),
		]).then((settled) => {
			clearTimeout(shutdownWatchdog);
			const failure = settled.find((result) => result.status === "rejected");
			if (failure) log.error("[minipibot] shutdown failed:", failure.reason);
			if (failure || code) markUncleanShutdown(config, failure ? "shutdown failed" : signal);
			else markCleanShutdown(config, signal);
			log.info("[minipibot] stopped");
			log.close();
			removeOwnPidEntry();
			process.exit(failure ? 1 : code);
		});
		// 防僵尸看门狗：优雅关停链中任一 promise 挂起会让进程带着 stopping=true 存活——
		// WS 未关，每条消息都回复「服务正在关闭」（2026-12 设备实发）。30s 先诊断（打挂起组件），
		// 120s 强制退出（对齐重启器 130s SIGKILL 死线，在其之前先行落位；应用按崩溃容忍设计，
		// 会话可从 JSONL 恢复）。强制退出按意图关停记 clean，真实卡点经 warn 留痕。
		const shutdownWatchdog = setTimeout(() => {
			log.warn("[minipibot] 优雅关停存在挂起组件", { pending: [...pending.keys()] });
		}, 30_000);
		setTimeout(() => {
			log.warn("[minipibot] 优雅关停超时（120s），强制退出", { pending: [...pending.keys()] });
			try { markCleanShutdown(config, signal); } catch { /* 尽力落位 */ }
			removeOwnPidEntry();
			log.close();
			process.exit(0);
		}, 120_000);
	};
	requestShutdown = shutdown;
	process.on("SIGTERM", () => shutdown("SIGTERM"));
	process.on("SIGINT", () => shutdown("SIGINT"));
	process.on("SIGHUP", () => shutdown("SIGHUP"));
	process.on("SIGBREAK", () => shutdown("SIGBREAK"));

	// /update 事务化启动验证收口：通道认证就绪（候选启动时）→ confirm 提交新版本；
	// 认证超时/服务在就绪前被关停 → 抛错交 service-entry 回滚。
	if (candidateStateDir) {
		if (authentication) {
			const timer = setTimeout(() => authenticationFailed?.(new Error("更新后企业微信认证超时")), 25_000);
			try { await authentication; }
			finally { clearTimeout(timer); }
		}
		if (stopping) throw new Error("更新后的服务在就绪前关闭");
		if (!await confirmPendingUpdateBoot(candidateStateDir)) throw new Error("无法确认更新后启动");
		candidateStateDir = undefined;
		log.info("[ops] 更新后服务就绪");
	}

	const removed = await withRuntimeLock(config.stateDir, async () => pruneOldRuntimes(config.stateDir, readTransaction(config.stateDir)?.runtimeBefore))
		.catch((error) => { log.warn("[sdk] 本次启动未清理旧 Pi 运行时:", error); return 0; });
	if (removed) log.info(`[sdk] 已清理 ${removed} 个旧 Pi 运行时`);
}

/** 自修重启握手与状态接管参数（导出供单测直接验证通道门控语义）。 */
export interface SelfRepairBootHandoffOpts {
	config: AppConfig;
	appVersion: string;
	selfRepair?: Pick<SelfRepairManager, "beginVerify" | "handlePickup">;
	/** 企微通道启用时提供：等待 WebSocket 认证完成（超时/致命断开返 false；离线模式不传）。 */
	waitForChannelReady?: (timeoutMs: number) => Promise<boolean>;
	isStopping?: () => boolean;
}

/**
 * BRD-012 R6：自修重启后的就绪握手与回滚/残留状态接管。
 * - phase=restarting：企微通道启用时必须等待 WebSocket 认证成功再写 boot-ready（超时/断开/停机拒写，交启动看门狗回滚）；
 *   离线模式（无 waitForChannelReady）直接写 boot-ready。
 * - phase=rolled-back：企微通道启用时先等认证完成再推送回滚告警，避免启动期推送被静默丢弃。
 */
export async function runSelfRepairBootHandoff(opts: SelfRepairBootHandoffOpts): Promise<void> {
	const { config, appVersion, selfRepair, waitForChannelReady, isStopping } = opts;
	const bootTx = readTransaction(config.stateDir);
	if (bootTx?.phase === "restarting") {
		if (waitForChannelReady) {
			const waitMs = Math.max(5_000, Math.min(25_000, (config.selfRepair.bootTimeoutS - 3) * 1000));
			const ready = await waitForChannelReady(waitMs);
			if (!ready || isStopping?.()) {
				log.error("[self-repair] 企微通道未在就绪窗口内完成认证，拒绝写入 boot-ready（交启动看门狗回滚）", { repairId: bootTx.repairId });
				return;
			}
		} else if (isStopping?.()) {
			return;
		}
		writeBootReady(config, { repairId: bootTx.repairId, pid: process.pid, commit: appVersion });
		selfRepair?.beginVerify(bootTx);
		log.info("[self-repair] boot-ready 已写，重启后验收异步执行", { repairId: bootTx.repairId });
		return;
	}
	const pickup = surveyBootState(config);
	if (!pickup) return;
	if (pickup.kind === "rolled-back-alarm" && waitForChannelReady) {
		await waitForChannelReady(30_000);
		if (isStopping?.()) return;
	}
	try {
		await selfRepair?.handlePickup(pickup);
	} catch (err) {
		log.error("[self-repair] pickup failed:", (err as Error).message);
	}
}

/** 统一的致命错误收尾：serveMain 直接调用方（service-entry 薄壳）共用。 */
let fatalExit = false;
export async function serveFatal(err: unknown): Promise<void> {
	if (fatalExit) return;
	fatalExit = true;
	log.error("[minipibot] fatal:", err);
	// 更新候选启动失败：回滚待启动事务（恢复旧二进制/依赖/运行时），仅限本人是候选时。
	if (candidateStateDir) {
		try { await rollbackPendingUpdateBoot(candidateStateDir, { onlyCurrentCandidate: true }); }
		catch (error) { log.error("[ops] 更新后启动失败，回滚失败", error); }
	}
	if (activeConfig) markUncleanShutdown(activeConfig, "fatal startup/runtime error");
	log.close();
	process.exit(1);
}

/**
 * memoryAdmins 缓存上界（F19/BRD-048）：chatKey → Promise<MemoryAdmin> 的进程内缓存帽。依据：
 * - 下界：不低于缺省并发会话帽（maxActiveSessions=16）——活跃会话的 admin 永不驱逐是行为底线；
 * - 量级：对齐同库进程内有界缓存先例的保守档（wecom msgid 去重 LRU=512），覆盖长 uptime
 *   下不活跃单聊的合理重访密度；
 * - 驱逐安全：MemoryAdmin 不持独占资源，createMemoryAdmin 重建即 loadFromDisk 从盘恢复
 *   （MEMORY.md/USER.md 是唯一真值源），驱逐只是一次重建成本；
 * - 最坏情形收敛：公网 bot 被大量一次性单聊刷屏时，缓存收敛于 256 × 单会话记忆条目内存
 *   （store charLimit 封顶），而非随 chatKey 数线性无界。
 */
export const MEMORY_ADMIN_CACHE_CAP = 256;

/**
 * memoryAdmins 缓存构造缝（回归测试入口）。选型 LRU 上限而非 sweeper 淘汰：访问点是
 * 「每轮答复 memoryCandidates.observe 命中 persist 时 get / miss 才 set」，近期度隐含在
 * 访问序里（Map 插入序 + get 命中重插即天然 LRU，零定时器）；sweeper 淘汰则需要另立
 * TTL 语义，与现有访问模式不匹配。
 */
export function createMemoryAdminCache(cap: number = MEMORY_ADMIN_CACHE_CAP): Map<string, Promise<MemoryAdmin>> {
	return new LruMap(cap);
}
