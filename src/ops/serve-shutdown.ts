import type { ChatRouter } from "../chat/router.ts";
import type { ActiveCodingTracker, CodingWatcherHandle } from "../chat/coding-tracker.ts";
import type { MemoryCandidates } from "../chat/memory-candidates.ts";
import type { ApprovalGate } from "../chat/approval.ts";
import type { ApprovalStats } from "../chat/approval-stats.ts";
import type { SelfRepairManager } from "../chat/self-repair/repair.ts";
import type { SessionIndexStore } from "../chat/session-index.ts";
import type { SkillReflection } from "../chat/skill-reflection.ts";
import type { SkillEvolution } from "../chat/skill-evolution.ts";
import type { TaskWorkOrders } from "../chat/task-workorder.ts";
import type { WeComBotClient } from "../channel/wecom.ts";
import type { AppConfig } from "../config/config.ts";
import type { GatewayHandle } from "../gateway/index.ts";
import { log } from "../infra/logger.ts";
import { shutdownCodingJobs } from "../../tools/job-process.ts";
import type { Scheduler } from "./scheduler.ts";
import type { ControlChannel } from "./control-channel.ts";
import type { OrcaBridgeHandle } from "./orca-bridge.ts";
import { markCleanShutdown, markUncleanShutdown } from "./recovery.ts";
import type { startInboundChannel } from "./serve-inbound.ts";
import type { WorkflowScheduler } from "./workflow-scheduler.ts";
import type { WorkflowManager } from "./cronjob-manage.ts";
import { clearPidFile, readPidEntry } from "./service.ts";

export interface ShutdownDeps {
	changeWatch?: import("./change-watch.ts").ChangeWatch;
	config: AppConfig;
	/** 关停旗归 serveMain 持有（restart / inbound isStopping / 候选确认同读此旗）。 */
	isStopping: () => boolean;
	beginStopping: () => void;
	/** 通道就绪 resolver（关停即 resolve false；离线模式 undefined）。 */
	resolveChannelReady: ((ready: boolean) => void) | undefined;
	scheduler: Scheduler;
	sweeper: ReturnType<typeof setInterval>;
	orcaBridge: OrcaBridgeHandle | null;
	/** BRD-052：ease 桥（monitor 档先行）。 */
	easeBridge?: { stop(): void } | null;
	/** BRD-053：bot-swarm-dsh 出站 WSS 协同桥。 */
	swarmBridge?: { stop(): void } | null;
	codingWatcher?: CodingWatcherHandle;
	codingTracker: ActiveCodingTracker;
	controlChannel?: ControlChannel;
	approvalGate?: ApprovalGate;
	approvalStats?: ApprovalStats;
	workOrders?: TaskWorkOrders;
	router: ChatRouter;
	memoryCandidates: MemoryCandidates;
	skillReflection: SkillReflection;
	opsInFlight: Set<Promise<void>>;
	client: WeComBotClient | null;
	inbox?: Awaited<ReturnType<typeof startInboundChannel>>["inbox"];
	gatewayHandle?: GatewayHandle;
	selfRepair?: SelfRepairManager;
	workflows?: WorkflowScheduler;
	workflowManager: WorkflowManager;
	skillEvolution: SkillEvolution;
	jobsInFlight: Set<Promise<void>>;
	sessionIndex: SessionIndexStore;
}

/**
 * 装配优雅关停函数（F17/BRD-048 自 serveMain 拆出的装配单元）：组件停序、
 * 关停登记（看门狗诊断面）、clean/unclean 落位与 pid 条目最后摘除。
 * 依赖显式传参、无共享可变模块态；关停旗（stopping）归 serveMain 持有，以
 * isStopping/beginStopping 注入。
 */
export function buildShutdown(deps: ShutdownDeps): (signal: string, code?: number) => void {
	const {
		config, isStopping, beginStopping, resolveChannelReady, scheduler, sweeper, orcaBridge, easeBridge, swarmBridge,
		codingWatcher, codingTracker, controlChannel, approvalGate, approvalStats, workOrders,
		router, memoryCandidates, skillReflection, opsInFlight, client, inbox, gatewayHandle,
		selfRepair, workflows, workflowManager, skillEvolution, jobsInFlight, sessionIndex,
	} = deps;
	return (signal: string, code = 0): void => {
		if (isStopping()) return;
		beginStopping();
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
		easeBridge?.stop();
		swarmBridge?.stop();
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
		// 关停组件单次调用后同时登记于看门狗与 Promise.allSettled（防重复调用 close/flush 及漏等）。
		const sessionIndexFlush = chatShutdown.then(() => sessionIndex.flush()).catch(() => {});
		const inboxClose = inbox?.close();
		const gatewayClose = gatewayHandle?.close();
		const approvalStatsClose = approvalStats?.close();
		const workOrdersClose = workOrders?.close();
		const selfRepairClose = selfRepair?.close();
		const workflowsClose = workflows?.close();
		const workflowManagerClose = workflowManager.close();
		const watchShutdown = deps.changeWatch?.close();
		// BRD-030：先中止在途修订分析，再等待其结算——关停等待不丢尾巴。
		const skillEvolutionClose = skillEvolution.close();
		const jobsDone = Promise.all([...jobsInFlight].map((p) => p.catch(() => {})));
		track("chat/router+memory", chatShutdown);
		// BRD-017 R2：会话索引关停兜底 flush——等会话全部 dispose 后把最后几轮 usage 落盘。
		track("session-index", sessionIndexFlush);
		track("inbox", inboxClose);
		track("gateway", gatewayClose);
		track("approval", approvalShutdown);
		track("approval-stats", approvalStatsClose);
		track("work-orders", workOrdersClose);
		track("self-repair", selfRepairClose);
		track("workflows", workflowsClose);
		track("workflow-manager", workflowManagerClose);
		track("watch", watchShutdown);
		track("skill-evolution", skillEvolutionClose);
		track("jobs-in-flight", jobsDone);
		void Promise.allSettled([
			chatShutdown,
			sessionIndexFlush,
			inboxClose,
			gatewayClose,
			approvalShutdown,
			approvalStatsClose,
			workOrdersClose,
			selfRepairClose,
			workflowsClose,
			workflowManagerClose,
			watchShutdown,
			skillEvolutionClose,
			// 任务失败（如关停后 pushMarkdown 必败）不应把优雅退出变成 exit(1)+unclean。
			jobsDone,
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
}
