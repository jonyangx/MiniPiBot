import path from "node:path";
import { createBotRuntime, createOneShotAsk } from "../agent/session.ts";
import { ManagedInvocation } from "../agent/tool-invocation.ts";
import { buildChatToolset, createCodingBashGate, trustFor } from "../chat/assembly.ts";
import { createFallbackDnsResolver } from "../../tools/fetch-url.ts";
import { ChangeWatch } from "./change-watch.ts";
import { CommitmentTracker } from "../chat/commitments.ts";
import { CorrectionLearning, correctionAsk } from "../chat/correction-learning.ts";
import { ClarifyService } from "../chat/clarify.ts";
import { SteerBuffer } from "../chat/steer-buffer.ts";
import { clarifyShortId } from "../chat/clarify-cards.ts";
import { TaskInteractionStore } from "../chat/task-interaction.ts";
import { createMemoryAdmin, type MemoryAdmin } from "../chat/memory-admin.ts";
import { MemoryCandidates } from "../chat/memory-candidates.ts";
import { MemoryHistory } from "../chat/memory-history.ts";
import { Postmortem } from "../chat/postmortem.ts";
import type { ChatRouter } from "../chat/router.ts";
import { formatTrashStatus } from "../chat/commands-report.ts";
import { SessionIndexStore } from "../chat/session-index.ts";
import { SelfReflection } from "../chat/self-repair/reflection.ts";
import { ICON, icon } from "../chat/ui.ts";
import { SelfRepairManager } from "../chat/self-repair/repair.ts";
import { reflectionAsk, SkillReflection } from "../chat/skill-reflection.ts";
import { ShellTaskReflection } from "../chat/task-reflection.ts";
import { TaskPerformance } from "../ops/task-performance.ts";
import { inboxStatus } from "./inbox-status.ts";
import { startOrcaBridge } from "../ops/orca-bridge.ts";
// BRD-052：ease 桥（monitor 档先行——status 探针 + 登录分型提醒；事件档待 EM-084 P0 能力门控）。
import { startEaseBridge, readEaseNotifyChatid } from "../ops/ease-bridge.ts";
// BRD-053：bot-swarm-dsh 出站 WSS 协同桥（默认关；纯出站、零新依赖）。
import { startSwarmBridge } from "../ops/swarm-bridge.ts";
import { createSwarmAgentAsk } from "../ops/swarm-agent.ts";
import { ActiveCodingTracker, formatCodingElapsed, startCodingWatcher } from "../chat/coding-tracker.ts";
import { ensureSoul } from "../chat/soul.ts";
import { toolAssemblyFor } from "../chat/tool-assembly.ts";
import { loadConfig, type AppConfig } from "../config/config.ts";
import { pairedAdmins } from "../config/pairing.ts";
import type { GatewayHandle } from "../gateway/index.ts";
import { cgroupCurrentSampler } from "../infra/cgroup.ts";
import { recordDiagnostic, setDiagnosticSink } from "../infra/diagnostics.ts";
import { log, type LogLevel } from "../infra/logger.ts";
import { LruMap } from "../infra/lru-map.ts";
import { pruneOldRuntimes } from "../infra/sdk.ts";
import { trashStats } from "../infra/trash.ts";
import { surveyBootState, writeBootReady } from "./boot-recovery.ts";
import { startControlChannel } from "./control-channel.ts";
import { fireHooks, hooksPath, loadHooks, type HookPayload } from "./hooks.ts";
import { readAppVersion, sourceUpdateDeps, type OpsDeps } from "./ops.ts";
import { withRuntimeLock } from "./pi-runtime.ts";
import { beginRun, markUncleanShutdown } from "./recovery.ts";
import { GovernanceStore, IssueStore, readTransaction } from "./self-repair-store.ts";
import { buildApprovalStack } from "./serve-approval.ts";
import { buildWeComChannel } from "./serve-channel.ts";
import { buildChatRouter } from "./serve-router.ts";
import { buildShutdown } from "./serve-shutdown.ts";
import { buildBackgroundServices, startSweeper } from "./serve-background.ts";
import { startInboundChannel } from "./serve-inbound.ts";
import { HealthMonitor } from "./health.ts";
import { MemoryGuard, activeMemoryGuard, memoryGuardStatusLine, setActiveMemoryGuard } from "./memory-guard.ts";
import { TaskNotify, terminalBadge } from "./task-notify.ts";
import type { TasksStatusDeps } from "./tasks-status.ts";
import { settleLinkedExecTasks } from "../chat/task-panel.ts";
import { CodingTaskStore } from "../chat/coding-task-store.ts";
import { codingJobs } from "../../tools/job-process.ts";
import { OUTCOME_LABELS } from "../chat/shell-task.ts";
import { recordServiceDeployment, resolveRestartStrategy, spawnRestart, spawnRestartScript, writePidFile } from "./service.ts";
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
	// F17（BRD-048）：通道装配（认证/就绪脚手架 + WeComBotClient）拆至 serve-channel.ts；
	// 晚绑定依赖（候选态 / shutdown / 恢复审批推送）回调期才可得，以 getter 注入。
	let notifyRecoveredApprovals: (() => Promise<void>) | undefined;
	let requestShutdown: ((signal: string, code?: number) => void) | undefined;
	const { client, resolveChannelReady, waitForChannelReady, authentication, authenticationFailed } = buildWeComChannel({
		config,
		getCandidateStateDir: () => candidateStateDir,
		getRequestShutdown: () => requestShutdown,
		getNotifyRecoveredApprovals: () => notifyRecoveredApprovals,
		serveFatal,
	});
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
	// BRD-050 R4：信封任务活跃探针的 late-bound holder——buildApprovalStack 早于 codingTracker
	// 创建，闭包持引用（非快照）注入，tracker 与 workOrders 就绪后赋值即生效。
	const codingTaskProbeRef: { tracker?: ActiveCodingTracker; workOrders?: import("../chat/task-workorder.ts").TaskWorkOrders } = {};

	const approval = buildApprovalStack({
		config, runtime, client, scriptGuards,
		getRouter: () => router,
		getSelfRepair: () => selfRepair,
		emitHook,
		taskActive: (chatKey) =>
			(codingTaskProbeRef.tracker?.listByChat(chatKey).length ?? 0) > 0
			|| Boolean(codingTaskProbeRef.workOrders?.hasRunning(chatKey)),
	});
	const { approvalStats, approvalRules, approvalEnvelopes, approvalGate, workOrders, shellTaskStore, registerWorkspace } = approval;
	codingTaskProbeRef.workOrders = workOrders;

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
	const commitments = new CommitmentTracker({ config, ask: correctionAsk(config, runtime), notify: notifyChat });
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
		scriptOptions: { ...scriptGuards, cwd: config.stateDir, tmpDir: config.tmpDir, timeoutMs: config.turnTimeoutMs },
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

	skillEvolution.setQueryContext({
		config, reflection: skillReflection,
		isAdmin: (chatKey) => {
			const fromUserid = chatKey.split(":u:")[1];
			return !!fromUserid && config.approvalMode === "admin" && trustFor({ isGroup: false, fromUserid }, config) === "admin";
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

	// BRD-049 R2：任务终态离线推送双通道（task.notifyEnabled 缺省 false——off 与现状
	// 逐字节一致零推送）。各域终态单写点挂同一服务：会话回注恒有之外追加可选推送，
	// 去重键 + 各域终态唯一 CAS 双保险（同终态只推一次）；推送失败不阻塞结算。
	const taskNotify = new TaskNotify({
		config,
		push: client ? (chatid, text) => client.pushMarkdown(chatid, text) : undefined,
	});
	// BRD-051 R4：执行域终态 → 任务看板联动（模型 link_exec 绑定的面板卡片：成功 → review、
	// 失败 → blocked；重复事件只结算一次由 settleLinkedExecTasks 内部守卫）。fail-open——
	// 联动失败不影响终态结算与推送。
	const settlePanelLink = (chatKey: string, refId: string, domain: "coding" | "shell" | "orca", ok: boolean, note: string): void => {
		try { settleLinkedExecTasks(config.stateDir, chatKey, { refId, domain, ok, note }); }
		catch (err) { log.warn("[task-panel] linked-exec settle failed:", (err as Error).message); }
	};
	const bg = buildBackgroundServices({
		config, appVersion, runtime, toolset, client, approvalGate, scriptGuards, evolution: skillEvolution,
		// BRD-049 R2：workflow 运行终态 → 离线推送（WorkflowRunStore 终态唯一 CAS 恰一次）。
		onRunTerminal: (run) => {
			void taskNotify.notify({
				domain: "workflow",
				failed: run.execution !== "succeeded",
				key: `workflow:${run.id}:${run.execution}`,
				badge: terminalBadge("workflow", run.execution === "succeeded"),
				label: `任务 ${run.jobId}`,
				keyline: `${run.execution} · 运行 ${run.phase} · 用时 ${formatCodingElapsed((run.finishedAt ?? Date.now()) - run.startedAt)}`,
				originChatKey: `${run.botId}:u:${run.owner}`,
			});
		},
	});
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
				taskNotify.history.record(chatKey, {
					id: dispatchId, domain: "orca", label: title ?? "Orca 任务",
					result: verdict === "ok" ? "已完成" : "失败", failed: verdict !== "ok",
				});
				// BRD-051 R4：orca 终态 → 看板联动（ok → review，其余 → blocked）。
				settlePanelLink(chatKey, dispatchId, "orca", verdict === "ok",
					verdict === "ok" ? "Orca 任务完成，待验收" : "Orca 任务失败");
				routerRef?.note(chatKey, `[orca] 任务${verdict === "ok" ? "完成" : "失败"}（dispatchId ${dispatchId.slice(0, 20)}）${title ? `「${title.slice(0, 40)}」` : ""}——此为最新终态事实，此前叙述如有「进行中」旧口径以本条为准。`);
			},
		})
		: null;
	if (config.orca.bridgeEnabled && !orcaBridge) log.warn("[orca-bridge] 已开启但企微通道不可用，桥未启动");
	else if (config.orca.bridgeEnabled && !orcaNotifyChatid) log.warn("[orca-bridge] 未配置默认推送目标（orca.bridgeNotifyChatid / WECOM_NOTIFY_CHATID）；仅可回推发起任务的单聊");

	// BRD-052：ease 桥（ease-cli/OmniSight 反向通知——monitor 面 status 探针＋登录分型提醒；
	// stream 面 watch-stream --card 事件流由能力探针门控〔schema ≥5〕，CLI 升级自动跟进）。
	// ease.* 需重启（bridgeActivePollMs 已随流面重构移除）。
	const easeNotifyChatid = readEaseNotifyChatid(config);
	const easeBridge = client
		? startEaseBridge({
			config,
			push: (text, targetChatid) => {
				const dest = targetChatid || easeNotifyChatid;
				if (!dest) return Promise.reject(new Error("缺少推送目标（未配置 ease.bridgeNotifyChatid / WECOM_NOTIFY_CHATID）"));
				return client.pushMarkdown(dest, text);
			},
		})
		: null;
	if (config.ease.bridgeEnabled && !easeBridge) log.warn("[ease-bridge] 已开启但企微通道不可用，桥未启动");
	else if (config.ease.bridgeEnabled && !easeNotifyChatid) log.warn("[ease-bridge] 未配置推送目标（ease.bridgeNotifyChatid / WECOM_NOTIFY_CHATID），提醒卡无法送达");

	// BRD-053：bot-swarm-dsh 出站 WSS 协同桥（默认关；独立于企微通道，受限执行上下文无工具无记忆）。
	// M2：local-admin-approval 模式下经本地企微审批门控（authorizationOnly），绝不接收 hub 远程代批。
	// 2026-12-28：trustMode=agent-session 档注入 Claude Agent SDK 会话执行器（权限按
	// ~/.claude/settings.json，见 src/ops/swarm-agent.ts；每任务一次性 query 即用即弃，
	// 草稿 cwd 在 tmp，无 memory/无管理员面）。
	const swarmApprovalUser = config.wecom.notifyChatid.trim();
	const swarmBridge = startSwarmBridge({
		config,
		appVersion,
		scriptGuards,
		oneShot: createOneShotAsk(config, runtime, { timeoutMs: config.gatewayRequestTimeoutMs, workload: "background" }),
		runAgentTask: createSwarmAgentAsk(config, { timeoutMs: config.gatewayRequestTimeoutMs }),
		requestApproval: config.swarm.trustMode === "local-admin-approval" && client && approvalGate && swarmApprovalUser && config.wecom.botId
			? async (req) => {
				const chatKey = `${config.wecom.botId}:u:${swarmApprovalUser}`;
				const outcome = await approvalGate.requestAndWait(
					{ chatKey, fromUserid: swarmApprovalUser, isGroup: false },
					`swarm:${req.namespace} mode=${req.mode}${req.skill ? ` skill=${req.skill}` : ""} ref=${req.approvalRef}`,
					{
						why: `来自 bot-swarm-dsh 的跨节点任务请求（${req.namespace}/${req.taskId ?? req.messageId}）：${req.summary}`,
						authorizationOnly: true,
						signal: req.signal,
					},
				);
				if (outcome.status === "granted" || outcome.status === "approved") return "approved";
				if (outcome.status === "expired") return "timeout";
				return "denied";
			}
			: undefined,
		onUsage: (entry) => {
			sessionIndex.recordUsage(
				`swarm:${config.swarm.botName}:${entry.namespace}`,
				{ tokens: entry.usage.tokens ?? 0, cost: entry.usage.costUsd ?? 0 },
				entry.usage.model,
			);
		},
	});

	// BRD-040 R1 + R6：`/code` 实时在途注册表 + 按需心跳/静默监控（无在途零 timer）。
	const codingTracker = new ActiveCodingTracker();
	codingTaskProbeRef.tracker = codingTracker; // BRD-050 R4：信封任务活跃探针接线（late-bound holder）。
	const codingPush = client
		? (chatKey: string, text: string) => {
			if (!chatKey.includes(":u:")) return Promise.resolve();
			return client.pushMarkdown(chatKey.slice(chatKey.indexOf(":u:") + 3), text);
		}
		: undefined;
	const codingWatcher = codingPush ? startCodingWatcher({ tracker: codingTracker, push: codingPush }) : undefined;

	let inbox: Awaited<ReturnType<typeof startInboundChannel>>["inbox"];

	// BRD-051 R3：/steer 转向指令缓冲（进程级单实例；serve-inbound 入队 + 编码检查点消费）。
	const steerBuffer = new SteerBuffer();

	// F17（BRD-048）：主路由装配拆至 serve-router.ts（依赖显式传参）；gateway/inbox
	// 在 router 装配时尚不存在，以 getter 回调期现读（原闭包读 let 同语义）。
	const router = buildChatRouter({
		config, runtime, appVersion, client, emitHook,
		approvalGate, approvalEnvelopes, approvalRules, registerWorkspace,
		workOrders, selfRepair,
		corrections, commitments, skillReflection, skillEvolution, taskReflection, shellTaskStore,
		memoryCandidates, memoryHistory, sessionIndex, lastTrust, toolset, clarify,
		steerBuffer,
		codingTracker, codingPush, taskNotify, orcaBridge, orcaPreflightAsk, workflowManager,
		gatewayStatusLine: () => gatewayHandle?.statusLine() ?? "未启用",
		// UC-010（001-trash-mechanism）：/status Trash 行——trashStats 聚合（API-009）+
		// formatTrashStatus 单源文案；serve 恒注入，关闭态恒显示（BR-020）。
		// 失败降级明示（trash 故障不影响 /status 其余行）。
		trashStatus: async () => {
			try {
				return formatTrashStatus(await trashStats({ stateDir: config.stateDir, config: config.delete.trash }));
			} catch (err) {
				log.warn("[serve] trashStats failed:", (err as Error).message);
				return "状态不可用（trashStats 查询失败，详见日志）";
			}
		},
		resolveAttachmentImage: (chatKey, id) => inbox?.resolveImage(chatKey, id),
	});
	routerRef = router;

	approval.restoreOnBoot();
	const codingRecords = new CodingTaskStore({ config });
	codingRecords.startTracking(record => {
		const result = record.lastPhase === "interrupted" ? "进程中断，执行结果未知，请先核对现场"
			: `${record.status} · 验收 ${record.acceptance?.status ?? "未验证"}`;
		const failed = record.status !== "completed";
		// BRD-051 R4：编码终态 → 看板联动（成功 completed → review，其余 → blocked）。
		settlePanelLink(record.chatKey, record.id, "coding", !failed, failed ? result : `编码任务完成，待验收（${record.id}）`);
		if (record.trackMode === "lite" && record.lastPhase !== "interrupted") {
			void taskNotify.notify({
				domain: "coding", key: `coding:${record.id}:${record.status}`, failed,
				badge: terminalBadge("coding", !failed), label: record.title, keyline: result, originChatKey: record.chatKey,
			});
		} else if (failed && record.lastPhase !== "interrupted") {
			void taskNotify.notify({
				domain: "coding", key: `coding:${record.id}:${record.status}`, failed: true,
				badge: terminalBadge("coding", false), label: record.title, keyline: result, originChatKey: record.chatKey,
			});
		} else if (failed) {
			taskNotify.history.record(record.chatKey, {
				domain: "coding", id: record.id, label: record.title, failed, result,
			});
		}
	}, record => {
		taskNotify.history.record(record.chatKey, {
			id: record.id, domain: "coding", label: record.title, failed: record.status !== "completed",
			result: record.lastPhase === "interrupted" ? "进程中断，结果未知，请先核对现场"
				: `${record.status} · 验收 ${record.acceptance?.status ?? "未验证"}`,
			at: record.endedAt ?? record.updatedAt,
		}, "disabled", true);
	});
	shellTaskStore.startTracking(
		record => record.steps.some(step => step.status === "awaiting_approval" && approvalGate?.hasPendingCommand(record.chatKey, step.content)),
		record => {
			settlePanelLink(record.chatKey, record.id, "shell", false, record.outcomeNote ?? "进程中断，执行结果未知");
			taskNotify.history.record(record.chatKey, {
				id: record.id, domain: "shell", label: record.goal, failed: true,
				result: record.outcomeNote ?? "执行结果未知",
			});
		},
		record => taskNotify.history.record(record.chatKey, {
			id: record.id, domain: "shell", label: record.goal, failed: record.outcome !== "verified",
			result: record.outcome === "terminated" && record.outcomeNote?.startsWith("进程中断") ? "进程中断，执行结果未知，请先核对现场"
				: record.outcome ? OUTCOME_LABELS[record.outcome] : "未知",
			at: record.outcomeAt ?? record.updatedAt,
		}, "disabled", true),
	);
	// BRD-029：Shell 任务终态 → 证据桥（重放同一终态只计一次；store 内进程内去重）。
	// BRD-049 R2：同一终态单写点追加离线推送（shell 域——终态徽章 + 目标 + 关键数值 + 续查指引）。
	approval.shellTaskStore.onTerminal = (record) => {
		taskReflection.recordShellTask(record);
		if (record.outcome) {
			// BRD-051 R4：shell_task 终态 → 看板联动（verified → review，其余 → blocked）。
			settlePanelLink(record.chatKey, record.id, "shell", record.outcome === "verified",
				record.outcome === "verified" ? `运维任务完成，待验收（${record.id}）` : OUTCOME_LABELS[record.outcome] ?? record.outcome);
			void taskNotify.notify({
				domain: "shell",
				failed: record.outcome !== "verified",
				key: `shell:${record.id}:${record.outcome}`,
				badge: terminalBadge("shell", record.outcome === "verified"),
				label: record.goal.slice(0, 60),
				keyline: `${OUTCOME_LABELS[record.outcome]} · 任务 ${record.id}`,
				originChatKey: record.chatKey,
			});
		}
	};
	// BRD-049 R2：后台作业终态 → 离线推送（settle 先落定者胜恰一次；job 域）。
	// 纪律：推送内容绝不含命令原文/脚本/输出——label 只给作业 ID，脱敏命令摘要仅进日志。
	codingJobs(config).onStarted = (id, chatKey) => {
		taskNotify.history.record(chatKey, { id, domain: "job", label: `作业 ${id}`, result: "执行中", failed: false });
	};
	codingJobs(config).onTerminal = (settled) => {
		log.info("[task-notify] job terminal", { jobId: settled.jobId, status: settled.status, cmd: settled.commandDisplay });
		void taskNotify.notify({
			domain: "job",
			failed: settled.status !== "succeeded",
			key: `job:${settled.jobId}`,
			badge: terminalBadge("job", settled.status === "succeeded"),
			label: `作业 ${settled.jobId}`,
			keyline: `终态 ${settled.status} · exit ${settled.exitCode ?? "?"} · 用时 ${formatCodingElapsed(settled.endedAt - settled.startedAt)}`,
			originChatKey: settled.chatKey,
		});
	};
	notifyRecoveredApprovals = approval.notifyRecovered;
	gatewayHandle = await bg.startGateway();

	// /tasks 在途总览限单聊管理员，历史查询额外按发起会话过滤。
	const tasksStatus: TasksStatusDeps = {
		config,
		coding: codingTracker,
		codingRecords,
		history: taskNotify.history,
		workflowRuns: () => workflowManager.runStore.listRuns(),
		shell: shellTaskStore,
		...(swarmBridge ? { swarm: swarmBridge } : {}),
		workflow: workflowManager,
		jobs: scheduler,
	};

	const health = new HealthMonitor({ stateDir: config.stateDir });
	// BRD-054：内存预算守卫（L1 告警 / L2 空闲降载缺省开；L3 编码委派限流缺省关）。
	// 挂 60s sweeper（memoryGuard.tick）；diag 采集点走 recordDiagnostic；推送回落
	// WECOM_NOTIFY_CHATID（orca/ease/task 桥同先例），离线模式或无目标 → 仅日志。
	// setDiagnosticSink 同款进程内单例缝：装配点注入，工具面（pi_code_agent）零穿透读取。
	if (config.memory.guardEnabled) {
		const notifyChatid = config.wecom.notifyChatid;
		const memoryGuard = new MemoryGuard({
			warnMib: config.memory.warnMib,
			maxMib: config.memory.maxMib,
			shedCoding: config.memory.shedCoding,
			// BRD-056：执法量优先采样（cgroup current 与 systemd MemoryHigh/Max 同口径；读不到回退 RSS）。
			cgroupCurrentBytes: cgroupCurrentSampler(),
			...(client && notifyChatid ? { notify: (text: string) => client.pushMarkdown(notifyChatid, text) } : {}),
			retireIdle: () => router.retireAllIdle(),
			onTransition: (s, measureMib) => recordDiagnostic(config, {
				kind: "memory-pressure",
				summary: `内存${s.pressure === "critical" ? "临界" : "高压"}：${s.source === "cgroup-current" ? "cgroup current" : "RSS"} ${measureMib.toFixed(0)} MiB（RSS ${s.rssMib.toFixed(0)} MiB；告警 ${s.warnMib} / 上限 ${s.maxMib} MiB）`,
				detail: `disposals=${s.disposals} shed=${s.shedActive}`,
			}),
		});
		setActiveMemoryGuard(memoryGuard);
	} else {
		// 重启复用进程（Node 重启器路径）时摘除旧守卫——关闭态不残留水位判定与 L3 拒绝面。
		setActiveMemoryGuard(undefined);
	}
	const changeWatch = client ? new ChangeWatch({
		stateDir: config.stateDir, botId,
		isAdmin: fromUserid => trustFor({ isGroup: false, fromUserid }, config) === "admin",
		notify: (owner, text) => client.pushMarkdown(owner, text),
		fetchOptions: { timeoutMs: 15_000, fallbackResolveHost: createFallbackDnsResolver(config.fetchDnsServers ?? []) },
	}) : undefined;
	const inbound = await startInboundChannel({
		changeWatch,
		orcaBridge,
		inboxStatus: (chatKey) => inboxStatus({ config, chatKey, approvalGate, clarify, memoryCandidates, skillEvolution, router }),
		healthReport: () => {
			const base = health.render(client?.statusLabel() ?? "离线模式", router.activeKeys().length, codingTracker.listAll().length);
			// BRD-054：守卫启用时追加内存水位行（无守卫/关闭 → 输出与现状一致）。
			const memoryLine = memoryGuardStatusLine();
			return memoryLine ? `${base}\n${memoryLine}` : base;
		},
		config, runtime, client, router, approvalGate, approvalEnvelopes,
		workflows, workOrders, selfRepair, memoryCandidates, memoryHistory,
		sessionIndex,
		memoryAdmins, lastTrust, opsDeps,
		// BRD-034：问题答复路由（审批 handleText 之后插入）。
		clarify,
		// BRD-051 R3：/steer stage-0 入队 + /stop、/clear 清理。
		steerBuffer,
		// BRD-040 R2：只读监控旁路（`/code status` 与 `/status` 不等待队列）。
		codingTracker,
		// BRD-049 R1：/tasks 宿主直答数据源（五域只读聚合）。
		tasksStatus,
		// BRD-052 盯守登记面：/ease watch|unwatch|status 宿主直答。
		easeBridge,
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
		changeWatch,
		health,
		// BRD-054：内存预算守卫（config.memory.guardEnabled 关闭时不注入——零 tick 零开销）。
		...(config.memory.guardEnabled ? { memoryGuard: activeMemoryGuard() } : {}),
		config, router, client, inbox, approvalGate,
		memoryCandidates, commitments, postmortem, workflows, selfRepair, selfReflection, workflowManager,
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
	// 冲突 exit 1（2026-12 两次实发：另一 Claude 会话直接后台 spawn CLI 入口跑 `run`）。
	// 控制通道绑定成功即单例凭据，此处补写自己的条目（与 daemonize 层写入同值幂等）；
	// 关停最后一刻仅当条目仍是自己的才摘除（见 shutdown 内 removeOwnPidEntry）。
	if (controlChannel) writePidFile(config, process.pid);

	// F17（BRD-048）：优雅关停装配拆至 serve-shutdown.ts（组件停序/登记/落位逐字迁移）；
	// 关停旗 stopping 归本函数持有（restart / inbound isStopping / 候选确认同读），getter 注入。
	const shutdown = buildShutdown({
		changeWatch,
		config,
		isStopping: () => stopping,
		beginStopping: () => { stopping = true; health.flush(); setActiveMemoryGuard(undefined); },
		resolveChannelReady,
		scheduler, sweeper, orcaBridge, easeBridge, swarmBridge, codingWatcher, codingTracker, controlChannel,
		approvalGate, approvalStats, workOrders,
		router, memoryCandidates, skillReflection, opsInFlight, client, inbox,
		gatewayHandle, selfRepair, workflows, workflowManager, skillEvolution, jobsInFlight, sessionIndex,
	});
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
