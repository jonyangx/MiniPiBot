import path from "node:path";
import type { ModelRuntime } from "@earendil-works/pi-coding-agent";
import { createBotSession, createOneShotAsk, runTurn, type BotModel } from "../agent/session.ts";
import type { WeComBotClient } from "../channel/wecom.ts";
import type { ApprovalGate } from "../chat/approval.ts";
import { homeAnchorRule, SHELL_OUTPUT_REPORT_RULE, trustFor, type ChatToolset } from "../chat/assembly.ts";
import type { MemoryCandidates } from "../chat/memory-candidates.ts";
import type { Postmortem } from "../chat/postmortem.ts";
import { createGlobalMemoryWatch } from "../chat/refresh.ts";
import type { ChatRouter } from "../chat/router.ts";
import type { SessionIndexStore } from "../chat/session-index.ts";
import type { SelfReflection } from "../chat/self-repair/reflection.ts";
import type { SelfRepairManager } from "../chat/self-repair/repair.ts";
import type { SkillEvolution } from "../chat/skill-evolution.ts";
import { runDueTaskPanelActions } from "../chat/task-panel.ts";
import { ICON } from "../chat/ui.ts";
import type { AppConfig } from "../config/config.ts";
import { reloadHotConfig } from "../config/runtime-config.ts";
import { CapabilityCatalog, createFileSkillResolver, fileSkillDescription } from "../gateway/catalog.ts";
import { GatewayConcurrency } from "../gateway/concurrency.ts";
import { parseGatewayCallers } from "../gateway/callers.ts";
import { createGateway, type GatewayHandle } from "../gateway/index.ts";
import { log } from "../infra/logger.ts";
import { resolveCodingBackend } from "../../tools/coding-backend.ts";
import { executeShellScript } from "../../tools/script-shell.ts";
import { codingJobs, sweepCodingJobs } from "../../tools/job-process.ts";
import { formatCodingElapsed } from "../chat/coding-tracker.ts";
import { WorkflowManager, describeSchedule } from "./cronjob-manage.ts";
import { loadJobs, Scheduler } from "./scheduler.ts";
import { createCodingTaskPruner } from "../chat/coding-task-store.ts";
import { createCodingExperiencePruner } from "../chat/coding-experience.ts";
import { createSessionPruner } from "./session-retention.ts";
import { pruneRuns } from "./run-log.ts";
import { readMcpSection } from "../chat/mcp-assembly.ts";
import { createTempCleaner } from "./tmp-cleanup.ts";
import { createWorkflowRunner } from "./workflow-runner.ts";
import { WorkflowScheduler, type WorkflowContext } from "./workflow-scheduler.ts";

/** 去掉 WorkflowManager 目标前缀 "dm:"，还原企微 pushMarkdown 需要的原始 userid。 */
function stripDmPrefix(target: string): string {
	return target.startsWith("dm:") ? target.slice(3) : target;
}

export interface BackgroundDeps {
	config: AppConfig;
	appVersion: string;
	runtime: { modelRuntime: ModelRuntime; model: BotModel };
	toolset: ChatToolset;
	client: WeComBotClient | null;
	approvalGate?: ApprovalGate;
	scriptGuards: { sensitivePatterns: string[]; hardDeny: string[] };
	/** BRD-030：Skill 演化引擎（工作流运行经其按绑定版本执行并记录 TaskPerformance；未注入回落裸 runner）。 */
	evolution?: SkillEvolution;
	/** BRD-049 R2：工作流运行终态回调（透传 WorkflowRunStore.onTerminal；宿主挂离线推送）。 */
	onRunTerminal?: (run: import("./workflow-runs.ts").WorkflowRun) => void;
}

export interface BackgroundServices {
	workflowManager: WorkflowManager;
	scheduler: Scheduler;
	workflows?: WorkflowScheduler;
	jobsInFlight: Set<Promise<void>>;
	startGateway: () => Promise<GatewayHandle | undefined>;
}

/** 装配后台常驻服务：WorkflowManager / Scheduler / WorkflowScheduler / Gateway。 */
export function buildBackgroundServices(deps: BackgroundDeps): BackgroundServices {
	const { config, appVersion, runtime, toolset, client, approvalGate, scriptGuards, evolution, onRunTerminal } = deps;
	const { botId, notifyChatid } = config.wecom;
	// BRD-030 R6/R7：工作流运行按 skill 绑定版本取草稿执行（无绑定语义不变），并记录运行结果供版本统计/修订分析。
	const workflowRun: (prompt: string, signal: AbortSignal, context: WorkflowContext) => Promise<string>
		= evolution?.runWorkflow.bind(evolution) ?? createWorkflowRunner(config, runtime);

	const workflowManager: WorkflowManager = new WorkflowManager({
		stateDir: config.stateDir,
		timezone: config.workflowTimezone ?? "Asia/Shanghai",
		botId,
		run: workflowRun,
		// BRD-049 R2：运行终态回调（透传 WorkflowRunStore.onTerminal；宿主挂离线推送）。
		onRunTerminal,
		// BRD-030 R6：与 WorkflowScheduler 同口径绑定 skill 版本 pin/unpin，避免归档/版本漂移。
		pinSkill: evolution ? (chatKey, pin, workflowId) => evolution.versions.pin(chatKey, pin.name, pin.version, workflowId).then(() => undefined) : undefined,
		unpinSkill: evolution ? (chatKey, pin, workflowId) => evolution.versions.unpin(chatKey, pin.name, pin.version, workflowId) : undefined,
		requestEnableApproval: approvalGate && (async ({ draftId, revision, trialRunId, scope, approve }) => {
			const chatKey = `${botId}:u:${scope.owner}`;
			if (scope.botId !== botId || scope.chatKey !== chatKey) return `${ICON.deny} 只能在原单聊确认启用。`;
			const draft = workflowManager.draftFor(scope.owner, draftId);
			if (!draft) return `${ICON.warn} 草稿已失效。`;
			const card = [
				`${ICON.job} 启用定时任务 ${draftId}（修订 ${revision}）`,
				`成功试跑：${trialRunId.slice(0, 8)} · 时区：${draft.timezone}`,
				`调度：${describeSchedule(draft.request, draft.timezone)}`,
				`权限：${draft.executionScope === "fetch_or_text" ? "可读取公开网页" : "仅文字处理"} · 目标：${draft.target === "original_dm" ? "原单聊" : "本地输出"}`,
				`任务：${draft.prompt}`,
			].join("\n");
			return await approvalGate.request({ chatKey, fromUserid: scope.owner, isGroup: false }, `启用定时任务 ${draftId}`,
				{ kind: "managed", card, allowedScopes: ["once"], executeManaged: approve }) ?? `${ICON.warn} 无法创建启用审批。`;
		}),
		notify: async (owner, text, target) => {
			if (client && target === "original_dm") await client.pushMarkdown(stripDmPrefix(owner), text);
			else log.info("[workflow]", text);
		},
		isAllowed: (scope) => scope.botId === botId && trustFor({ isGroup: false, fromUserid: scope.owner }, config) === "admin",
		deliveryGuard: (run) => {
			if (trustFor({ isGroup: false, fromUserid: run.owner }, config) !== "admin") return { ok: false, reasonCode: "owner_not_admin" };
			const managed = workflowManager.runStore.load().managedJobs?.find((job) => job.id === run.jobId
				&& job.owner === run.owner && job.botId === botId && job.revision === run.revision);
			if (managed?.status !== "active" || managed.target !== "original_dm") return { ok: false, reasonCode: "workflow_inactive" };
			return { ok: true };
		},
		deliver: async (run, sendKey) => {
			if (!client) return { ack: "unconfirmed", reasonCode: "no_channel" };
			const targetRef = run.delivery.targetRef;
			if (!targetRef) return { ack: "failed", reasonCode: "delivery_not_authorized" };
			const target = stripDmPrefix(targetRef);
			await client.pushMarkdown(target, run.summary ? `${ICON.job} 定时任务 ${run.jobId}\n\n${run.summary}` : `${ICON.job} 定时任务 ${run.jobId} 执行完成`);
			void sendKey;
			return { ack: "delivered", ackRef: `wecom:${target}` };
		},
	});
	void workflowManager.runStore.recoverOnStart();

	const jobsInFlight = new Set<Promise<void>>();
	const scheduler = new Scheduler((job) => {
		const work = (async () => {
			const session = await createBotSession({
				config, ...runtime,
				loadExtensions: false, customTools: [toolset.bashTool], extraPrompt: [homeAnchorRule(config.stateDir, { hasScriptShell: false }), SHELL_OUTPUT_REPORT_RULE].join("\n\n"),
			});
			try {
				const result = await runTurn(session, job.prompt, { timeoutMs: config.turnTimeoutMs });
				const text = result.text || (result.timedOut ? "任务超时" : "未得到有效回复");
				if (client && notifyChatid) await client.pushMarkdown(notifyChatid, `${ICON.job} **${job.name}**\n\n${text}`);
				else log.info(`[job:${job.name}]`, text);
			} finally { await session.dispose(); }
		})();
		jobsInFlight.add(work);
		void work.then(() => jobsInFlight.delete(work), () => jobsInFlight.delete(work));
		return work;
	}, (job, err) => log.error(`[scheduler] ${job.name} failed:`, err));
	scheduler.start(loadJobs(path.join(config.stateDir, "jobs.json")));

	const workflows = client ? new WorkflowScheduler({
		stateDir: config.stateDir, botId, timezone: config.workflowTimezone ?? "Asia/Shanghai",
		isAllowed: (message) => trustFor(message, config) === "admin",
		run: workflowRun,
		notify: (owner, text) => client.pushMarkdown(owner, text),
		// BRD-030 R6：版本绑定桥——/schedule skill <名> 取该会话已验收生效版本，enable/remove 同步 pin/unpin。
		getSkill: evolution ? async (chatKey, name) => {
			const version = await evolution.versions.get(chatKey, name);
			return version ? { name: version.name, version: version.version } : undefined;
		} : undefined,
		pinSkill: evolution ? (chatKey, pin, workflowId) => evolution.versions.pin(chatKey, pin.name, pin.version, workflowId).then(() => undefined) : undefined,
		unpinSkill: evolution ? (chatKey, pin, workflowId) => evolution.versions.unpin(chatKey, pin.name, pin.version, workflowId) : undefined,
	}) : undefined;

	const startGateway = async (): Promise<GatewayHandle | undefined> => {
		if (!(config.a2aServerPort > 0 || config.mcpServerPort > 0)) return undefined;
		// R7.1 多 caller 凭据：仅 Gateway 启用时解析（配置错误 fail-closed——宁可 gateway 不可用，
		// 绝不静默降级；Gateway 关闭时不影响 serve 其余功能，doctor 体检负责提示）。
		const callers = parseGatewayCallers(process.env.MINIPIBOT_GATEWAY_CALLERS);
		// BRD-021 R4：Gateway 入站执行器统一采用独立的 gatewayRequestTimeoutMs 预算（与聊天轮 turnTimeoutMs 解耦）。
		const oneShot = createOneShotAsk(config, runtime, { timeoutMs: config.gatewayRequestTimeoutMs });
		const scriptOpts = { tmpDir: config.tmpDir, cwd: config.stateDir, timeoutMs: config.gatewayRequestTimeoutMs, ...scriptGuards };
		const catalog = new CapabilityCatalog({
			skills: [...new Set([...config.a2aSkills, ...config.mcpSkills])],
			resolver: createFileSkillResolver(config),
			describe: (name) => fileSkillDescription(config, name),
			executors: {
				runScript: async (_skillName, script, signal) => {
					const result = await executeShellScript(scriptOpts, script, signal);
					if (result.status !== "ok") throw new Error(result.text);
					return result.text;
				},
				runPrompt: (skillName, body, instruction, signal) => oneShot(
					`你是 MiniPiBot 的 skill「${skillName}」执行器（Gateway 远端调用，无工具、纯文本应答）。\n\n` +
					`严格按以下 skill 指引处理用户指令，不得执行任何系统命令、不得编造能力：\n\n${body}\n\n用户指令：\n${instruction}`,
					signal,
				),
			},
		});
		const gateway = createGateway({
			version: appVersion,
			rateLimitPerMin: config.gatewayRateLimit,
			requestTimeoutMs: config.gatewayRequestTimeoutMs,
			concurrency: new GatewayConcurrency(config.gatewayMaxConcurrency),
			catalog,
			callers,
			a2a: {
				port: config.a2aServerPort, bind: config.a2aServerBind,
				token: config.a2aServerToken || config.gatewayToken,
				skills: config.a2aSkills, allowedOrigins: config.gatewayAllowedOrigins,
				tokenEnv: "MINIPIBOT_A2A_SERVER_TOKEN",
				publicUrl: config.a2aPublicUrl,
			},
			mcp: {
				port: config.mcpServerPort, bind: config.mcpServerBind,
				token: config.mcpServerToken || config.gatewayToken,
				skills: config.mcpSkills, allowedOrigins: config.gatewayAllowedOrigins,
				exposePrompts: config.mcpExposePrompts,
				tokenEnv: "MINIPIBOT_MCP_SERVER_TOKEN",
			},
		});
		const handle = await gateway.start();
		log.info("[gateway] inbound servers on", handle.statusLine());
		return handle;
	};

	return { workflowManager, scheduler, workflows, jobsInFlight, startGateway };
}

/** 启动 60s 周期巡检器（统一单源执行 postmortem / selfRepair，并捕齐异步异常）。 */
export function startSweeper(opts: {
	changeWatch?: import("./change-watch.ts").ChangeWatch;
	health?: { sample(): void };
	/** BRD-054：内存预算守卫（guardEnabled 关闭时不注入——零 tick 零开销）。 */
	memoryGuard?: import("./memory-guard.ts").MemoryGuard;
	config: AppConfig;
	router: ChatRouter;
	client: WeComBotClient | null;
	inbox?: { sweep: () => Promise<void> | void };
	approvalGate?: ApprovalGate;
	memoryCandidates: MemoryCandidates;
	commitments?: { sweep: () => Promise<boolean> };
	postmortem: Postmortem;
	workflows?: WorkflowScheduler;
	selfRepair?: SelfRepairManager;
	selfReflection?: SelfReflection;
	workflowManager: WorkflowManager;
	/** BRD-017 R2：会话索引（每 tick 节流 flush；BRD-017 R1 每日保留期清理一并驱动）。 */
	sessionIndex?: SessionIndexStore;
	/** BRD-028：Shell 任务记录保留期清理（每日低峰随 tmp-cleanup 时刻）。 */
	shellTaskStore?: { prune: () => number };
	/** BRD-029：Shell 任务复盘引擎（每日低峰认领；未启用/暂停时零模型调用）。 */
	taskReflection?: { maybeRun: () => Promise<void> };
	/** BRD-030：Skill 版本修订分析（每日低峰一次；经 TaskPerformance 复核信号筛选候选；与 postmortem 同一低峰参数）。 */
	skillEvolution?: { maybeDailyReview: (hour?: number, timezone?: string) => Promise<void> };
}): ReturnType<typeof setInterval> {
	const { config, router, client, inbox, approvalGate, memoryCandidates, commitments, postmortem, workflows, selfRepair, selfReflection, workflowManager, sessionIndex, shellTaskStore, taskReflection, skillEvolution } = opts;
	const tempCleaner = createTempCleaner(config);
	const codingBackend = resolveCodingBackend(config);
	const globalMemoryChanged = createGlobalMemoryWatch(config);
	// OBSP-6：监控 config.json mcp 段结构变更（enabled / servers 增删改），60s sweeper 触发空闲会话 retire 重建。
	let lastMcpFingerprint = JSON.stringify(readMcpSection(config.stateDir));
	const mcpConfigChanged = (): boolean => {
		const next = JSON.stringify(readMcpSection(config.stateDir));
		if (next === lastMcpFingerprint) return false;
		lastMcpFingerprint = next;
		return true;
	};
	const sessionPruner = createSessionPruner(config, router);
	// BRD-025 R6：编码任务记录保留期清理（与 session/tmp 同一低峰时刻，独立去重）。
	const codingTaskPruner = createCodingTaskPruner(config);
	let runsPrunedDay = ""; // BRD-059 R1：run 日志保留期按日去重（sweeper 每分钟都会经过这里）
	// BRD-027 R4：编码经验保留期清理（同款节奏与去重）。
	const experiencePruner = createCodingExperiencePruner(config);
	// BRD-049 R4：本机长任务卡住检测（挂既有 sweeper，复用 BRD-038 心跳/僵尸提醒模式——
	// 后台作业「无输出/无状态变化 ≥N 分钟」推提醒卡；同任务一次、恢复活动即复位；不自动终止）。
	const stallMs = Math.max(60_000, (config.task.stallMinutes ?? 10) * 60_000);
	const stallNotifiedAt = new Map<string, number>(); // jobId → 已提醒的 lastActivityAt
	const registry = codingJobs(config);
	const checkStalledJobs = (): void => {
		try {
			for (const job of registry.stalledJobs(stallMs)) {
				if (stallNotifiedAt.get(job.jobId) === job.lastActivityAt) continue; // 同一次停滞期已提醒
				stallNotifiedAt.set(job.jobId, job.lastActivityAt);
				const quietElapsed = formatCodingElapsed(Math.max(0, Date.now() - job.lastActivityAt));
				const text = [
					`${ICON.warn} [job] 后台作业长时间无进展 · ${job.jobId}`,
					`已连续 ${quietElapsed} 无输出（阈值 ${Math.round(stallMs / 60_000)} 分钟）`,
					`处理：发送 /code status 核对，或 /stop 中止；提醒不自动终止作业`,
				].join("\n");
				if (client && job.chatKey.includes(":u:")) {
					const markedAt = job.lastActivityAt;
					void client.pushMarkdown(job.chatKey.slice(job.chatKey.indexOf(":u:") + 3), text)
						.catch((err: unknown) => {
							if (stallNotifiedAt.get(job.jobId) === markedAt) stallNotifiedAt.delete(job.jobId);
							log.warn("[task-stall] 卡住提醒推送失败（下轮重试）:", (err as Error).message);
						});
				} else {
					log.info("[task-stall] stalled job", { jobId: job.jobId, quiet: quietElapsed });
				}
			}
			// 复位与回收：已结束/恢复活动的作业清除标记（恢复活动即复位——下一停滞期可再提醒）。
			for (const [jobId, notifiedAt] of stallNotifiedAt) {
				if (registry.isRunning(jobId) && registry.lastActivityAtOf(jobId) === notifiedAt) continue;
				stallNotifiedAt.delete(jobId);
			}
		} catch (err) {
			log.warn("[task-stall] 卡住检测异常（tick 不外抛）:", (err as Error).message);
		}
	};

	return setInterval(() => {
		void opts.changeWatch?.tick().catch(() => log.warn("[watch] 巡检异常"));
		opts.health?.sample();
		// BRD-054：内存水位判定 + 三级动作阶梯（L1 告警 / L2 空闲降载 / L3 编码委派限流；
		// tick 内部异常绝不外抛）。与 health.sample 同采样周期——水位粒度即观测粒度。
		opts.memoryGuard?.tick();
		sweepCodingJobs(config);
		checkStalledJobs();
		router.sweep();
		try {
			const hotKeys = reloadHotConfig(config.stateDir, config);
			const mcpChanged = mcpConfigChanged();
			const changed = (hotKeys.length || mcpChanged) ? router.retireAllIdle() : 0;
			const memoryChanged = globalMemoryChanged() ? router.retireAllIdle() : 0;
			void router.refreshExternalMemory()
				.then((n) => { if (n + changed + memoryChanged) log.info("[refresh] retired idle sessions", { hot: changed, global: memoryChanged, perScope: n }); })
				.catch((err: unknown) => log.warn("[refresh] external memory refresh failed:", err));
		} catch (err) { log.error("[refresh] memory check failed:", err); }
		void Promise.resolve(inbox?.sweep()).catch((err: unknown) => log.warn("[inbox] sweep failed:", err));
		void Promise.resolve(approvalGate?.sweep()).catch((err: unknown) => log.warn("[approval] sweep failed:", err));
		memoryCandidates.sweep();
		void Promise.resolve(commitments?.sweep()).catch((err: unknown) => log.warn("[commitment] sweep failed:", err));
		void Promise.resolve(tempCleaner.maybeRun()).catch((err: unknown) => log.warn("[tmp-cleanup] run failed:", err));
		void Promise.resolve(sessionPruner.maybeRun()).catch((err: unknown) => log.warn("[session-retention] run failed:", err));
		// BRD-059 R1：run 事件日志保留期（轮转只挡单 run 体积，总量靠这里收敛）。
		try {
			const today = new Date().toISOString().slice(0, 10);
			if (runsPrunedDay !== today && new Date().getHours() >= config.tmpCleanup.hour) {
				runsPrunedDay = today;
				const pruned = pruneRuns({ stateDir: config.stateDir, olderThanDays: config.sessionRetentionDays || 30, maxRuns: 50 });
				if (pruned.removed.length) log.info("[run-log] 保留期清理", { removed: pruned.removed.length, bytesFreed: pruned.bytesFreed });
			}
		} catch (err) { log.warn("[run-log] 保留期清理失败:", err); }
		void Promise.resolve(codingTaskPruner.maybeRun()).catch((err: unknown) => log.warn("[coding-tasks] retention run failed:", err));
		void Promise.resolve(experiencePruner.maybeRun()).catch((err: unknown) => log.warn("[experience] retention run failed:", err));
		try { shellTaskStore?.prune(); } catch (err) { log.warn("[shell-task] retention run failed:", err); }
		// BRD-029：每日低峰任务复盘（内部按日认领/配额/暂停自门禁；未命中零模型调用）。
		void Promise.resolve(taskReflection?.maybeRun()).catch((err: unknown) => log.warn("[task-reflection] run failed:", err));
		// BRD-030：每日低峰 Skill 修订/复核分析（内部按日认领；候选不足零模型调用；与 postmortem 同一低峰时刻）。
		void Promise.resolve(skillEvolution?.maybeDailyReview(config.postmortemHour, config.workflowTimezone)).catch((err: unknown) => log.warn("[skill-evolution] daily review failed:", err));
		// BRD-017 R2：usage/血缘每轮进内存，这里节流落盘（60s 一次 SD 写，写放大保护）。
		void Promise.resolve(sessionIndex?.flush()).catch((err: unknown) => log.warn("[session-index] flush failed:", err));
		void Promise.resolve(codingBackend.sweep?.()).catch((err: unknown) => log.warn("[coding-backend] sweep failed:", err));
		void Promise.resolve(workflows?.tick()).catch((err: unknown) => log.warn("[workflows] tick failed:", err));
		// BRD-012：开启自修时由 selfRepair 接管反思车道，关闭时仅运行 postmortem（不再重复触发）。
		if (config.selfRepair.enabled) {
			if (selfRepair) {
				void selfRepair.tick().catch((err: unknown) => log.warn("[self-repair] tick failed:", err));
			} else if (selfReflection) {
				void selfReflection.maybeRun().catch((err: unknown) => log.warn("[reflect] run failed:", err));
			}
		} else {
			void postmortem.maybeRun().catch((err: unknown) => log.warn("[postmortem] run failed:", err));
		}
		void workflowManager.tick().catch((err: unknown) => log.warn("[workflow] tick failed:", err));
		void workflowManager.deliverPendingAll().catch((err: unknown) => log.warn("[workflow] delivery sweep failed:", err));
		void runDueTaskPanelActions({
			stateDir: config.stateDir,
			push: client ? (chatKey, text) => {
				if (chatKey.includes(":u:")) return client.pushMarkdown(chatKey.slice(chatKey.indexOf(":u:") + 3), text);
				return undefined;
			} : undefined,
		}).catch((err: unknown) => log.warn("[task-panel] due sweep failed:", err));
	}, 60_000);
}
