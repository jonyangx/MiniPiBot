import path from "node:path";
import { createBotRuntime, createOneShotAsk } from "../agent/session.ts";
import { ManagedInvocation } from "../agent/tool-invocation.ts";
import { WeComBotClient } from "../channel/wecom.ts";
import { buildChatToolset, configuredModelList, createChatResource, createCodingBashGate, trustFor } from "../chat/assembly.ts";
import { defaultCommands, pairingCommand, skillCommand } from "../chat/commands.ts";
import { CommitmentTracker } from "../chat/commitments.ts";
import { CorrectionLearning, correctionAsk } from "../chat/correction-learning.ts";
import { createMemoryAdmin, type MemoryAdmin } from "../chat/memory-admin.ts";
import { MemoryCandidates } from "../chat/memory-candidates.ts";
import { MemoryHistory } from "../chat/memory-history.ts";
import { resolveVisionModel } from "../chat/model-roles.ts";
import { Postmortem } from "../chat/postmortem.ts";
import { ChatRouter } from "../chat/router.ts";
import { recordTurnFailure, SelfReflection } from "../chat/self-repair/reflection.ts";
import { SelfRepairManager } from "../chat/self-repair/repair.ts";
import { reflectionAsk, SkillReflection } from "../chat/skill-reflection.ts";
import { ensureSoul } from "../chat/soul.ts";
import { toolAssemblyFor } from "../chat/tool-assembly.ts";
import { loadConfig, type AppConfig } from "../config/config.ts";
import { pairedAdmins } from "../config/pairing.ts";
import type { GatewayHandle } from "../gateway/index.ts";
import { recordDiagnostic, setDiagnosticSink } from "../infra/diagnostics.ts";
import { log, type LogLevel } from "../infra/logger.ts";
import { pruneOldRuntimes } from "../infra/sdk.ts";
import { CodingWorkspace } from "../infra/workspaces.ts";
import { backendStatusLine } from "../../tools/coding-backend.ts";
import { sandboxStatusLine } from "../../tools/coding-sandbox.ts";
import { resolveImagesMediaProvider } from "../../tools/media.ts";
import { surveyBootState, writeBootReady } from "./boot-recovery.ts";
import { startControlChannel } from "./control-channel.ts";
import { platformLine } from "./doctor.ts";
import { fireHooks, hooksPath, loadHooks, type HookPayload } from "./hooks.ts";
import { readAppVersion, sourceUpdateDeps, type OpsDeps } from "./ops.ts";
import { withRuntimeLock } from "./pi-runtime.ts";
import { beginRun, markCleanShutdown, markUncleanShutdown } from "./recovery.ts";
import { GovernanceStore, IssueStore, readTransaction } from "./self-repair-store.ts";
import { buildApprovalStack } from "./serve-approval.ts";
import { buildBackgroundServices, startSweeper } from "./serve-background.ts";
import { startInboundChannel } from "./serve-inbound.ts";
import { resolveRestartStrategy, spawnRestart, spawnRestartScript } from "./service.ts";

let activeConfig: AppConfig | undefined;

/**
 * 服务主循环（前台运行直到 shutdown 退出）。src/index.ts 是自动运行薄壳，
 * cli 的 `run` 命令与编译二进制的 start 前台回退也走这里。
 */
export async function serveMain(): Promise<void> {
	const config = loadConfig();
	const appVersion = readAppVersion(config.repoDir);
	const level = process.env.MINIPIBOT_LOG_LEVEL ?? "info";
	if (!["debug", "info", "warn", "error"].includes(level)) throw new Error("invalid MINIPIBOT_LOG_LEVEL");
	log.init({ dir: path.join(config.stateDir, "logs"), level: level as LogLevel, maxBytes: config.logMaxBytes, maxFiles: config.logFiles });
	const run = beginRun(config, { refuseLive: () => 3 });
	if (run.prior?.kind === "live") throw new Error("另一个服务进程仍存活，请先检查 minipibot status");
	activeConfig = config;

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
	const client = enabled ? new WeComBotClient({ botId, secret }) : null;
	const scriptGuards = { sensitivePatterns: config.sensitivePatterns, hardDeny: config.shellHardDeny };

	const hookFile = hooksPath(config.stateDir);
	const emitHook = (payload: HookPayload): void => {
		void fireHooks(loadHooks(hookFile), payload).catch((err: unknown) =>
			log.warn("[hooks] 触发失败:", (err as Error).message));
	};

	let selfRepair: SelfRepairManager | undefined;
	let gatewayHandle: GatewayHandle | undefined;
	let stopping = false;

	const approval = buildApprovalStack({
		config, runtime, client, scriptGuards,
		getRouter: () => router,
		getSelfRepair: () => selfRepair,
		emitHook,
	});
	const { approvalStats, approvalRules, approvalEnvelopes, approvalGate, workOrders, registerWorkspace } = approval;

	const restartStrategy = resolveRestartStrategy(config, process.env.MINIPIBOT_COMPILED_EXECUTABLE);
	const opsDeps: OpsDeps = {
		...sourceUpdateDeps(config, process.env.MINIPIBOT_COMPILED_EXECUTABLE),
		restartLabel: restartStrategy.mode === "launcher-script"
			? "将执行 restart.sh"
			: restartStrategy.mode === "systemd" ? "将由 systemd 拉起新实例" : undefined,
		restart: () => setTimeout(() => {
			if (restartStrategy.mode === "launcher-script" && restartStrategy.script && spawnRestartScript(config, restartStrategy.script)) {
				log.info("[ops] restart via restart.sh（stop 旧实例 → start 新二进制）", { script: restartStrategy.script });
				setTimeout(() => { if (!stopping) shutdown("restart"); }, 8_000);
				return;
			}
			if (restartStrategy.mode === "systemd") {
				log.info("[ops] restart via systemd（优雅退出，Restart=always 拉起）");
				shutdown("restart");
				return;
			}
			if (spawnRestart(config)) {
				log.info("[ops] restart via Node restarter（restart --detached：stop 旧实例→boot-guard→start）");
				setTimeout(() => { if (!stopping) shutdown("restart"); }, 8_000);
				return;
			}
			shutdown("restart");
		}, 2_000),
	};

	const notifyChat = async (chatKey: string, text: string) => {
		if (client && chatKey.includes(":u:")) {
			await client.pushMarkdown(chatKey.slice(chatKey.indexOf(":u:") + 3), text);
		} else {
			log.info("[evolution] notification", { chatKey, text: text.slice(0, 200) });
		}
	};
	ensureSoul(config);
	new CorrectionLearning({ config, ask: correctionAsk(config, runtime), notify: notifyChat });
	new CommitmentTracker({ config, ask: correctionAsk(config, runtime), notify: notifyChat });
	const postmortem = new Postmortem({ config, ask: correctionAsk(config, runtime), notify: notifyChat });
	const skillReflection = new SkillReflection({
		config,
		ask: reflectionAsk(config, runtime),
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
		const selfReflection = new SelfReflection({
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
				restart: () => opsDeps.restart(),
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
	const memoryHistory = config.memoryHistory ? new MemoryHistory(config.stateDir) : undefined;
	const memoryAdmins = new Map<string, Promise<MemoryAdmin>>();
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

	const bg = buildBackgroundServices({ config, appVersion, runtime, toolset, client, scriptGuards });
	const { workflowManager, scheduler, workflows, jobsInFlight } = bg;

	const router: ChatRouter = new ChatRouter({
		ttlMs: config.sessionIdleTtlMs,
		maxActiveSessions: config.maxActiveSessions,
		queueMax: config.queueMax,
		timeoutMs: config.turnTimeoutMs,
		codingTimeoutMs: config.codingTimeoutMs,
		modelRuntime: runtime.modelRuntime,
		configuredModels: () => configuredModelList(config),
		resolveVisionModel: () => resolveVisionModel(config, runtime.modelRuntime),
		roleModels: () => ({
			vision: config.visionModel,
			imageGen: config.imageGenModel,
			visionValid: Boolean(resolveVisionModel(config, runtime.modelRuntime)),
			imageGenReady: Boolean(resolveImagesMediaProvider(config)),
		}),
		commands: [...defaultCommands(), pairingCommand(config), skillCommand(skillReflection, config), ...(workOrders ? [workOrders.command()] : []), ...(selfRepair ? [selfRepair.command()] : [])],
		sessionMaxBytes: config.sessionMaxBytes,
		platformStatus: () => (client ? client.statusLabel() : "无（离线模式 MINIPIBOT_WECOM_ENABLED=0）"),
		appVersion: () => appVersion,
		onCommand: (text, isGroup, key) => emitHook({ event: "command", text, chatKey: key, isGroup }),
		onStop: (chatKey) => { approvalEnvelopes?.void(chatKey); },
		onTurnResult: (chatKey, input, reason) => { if (reason !== "ok") recordTurnFailure(config, chatKey, input, reason); },
		onTurnAnswer: (chatKey, input, answer) => { memoryCandidates.observe(chatKey, input, answer, lastTrust.get(chatKey)); },
		pendingNotice: (key) => approvalGate?.describePending(key),
		platformLine: () => platformLine(config),
		sandboxStatus: () => sandboxStatusLine(config),
		backendStatus: () => backendStatusLine(config),
		taskStatus: () => workOrders?.statusLine() ?? "未启用（需企微通道 + 审批模式）",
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
				envelopes: approvalEnvelopes,
				rules: approvalRules,
				workflowManager: { manage: (scope, input) => workflowManager.manage(scope, input as never) },
				panelPush: client ? (chatKey, text) => {
					if (chatKey.includes(":u:")) return client.pushMarkdown(chatKey.slice(chatKey.indexOf(":u:") + 3), text);
					return undefined;
				} : undefined,
				mediaTransport: client ? {
					uploadMedia: (buffer, mediaType, filename) => client.uploadMedia(buffer, mediaType, filename),
					sendMedia: (chatid, mediaType, mediaId) => client.sendMediaMessage(chatid, mediaType, mediaId),
					resolveTarget: (chatKey) => client.resolveDeliveryTarget(chatKey),
				} : undefined,
				deliveryGuard: () => trustFor({ isGroup: false, fromUserid: meta.fromUserid }, config) === "admin",
			});
		},
	});

	approval.restoreOnBoot();
	gatewayHandle = await bg.startGateway();

	const { inbox } = await startInboundChannel({
		config, runtime, client, router, approvalGate, approvalEnvelopes,
		workflows, workOrders, selfRepair, memoryCandidates, memoryHistory,
		memoryAdmins, lastTrust, opsDeps,
		isStopping: () => stopping,
		emitHook,
	});
	log.info(client ? "[wecom] WebSocket connecting" : "[wecom] disabled; scheduler only");

	// BRD-012 R6：在通道与网关均就绪后再写 boot-ready 握手并触发异步验收（防通道初始化失败被误判就绪）。
	const bootTx = readTransaction(config.stateDir);
	if (bootTx?.phase === "restarting") {
		writeBootReady(config, { repairId: bootTx.repairId, pid: process.pid, commit: appVersion });
		selfRepair?.beginVerify(bootTx);
		log.info("[self-repair] boot-ready 已写，重启后验收异步执行", { repairId: bootTx.repairId });
	} else {
		const pickup = surveyBootState(config);
		if (pickup) {
			void selfRepair?.handlePickup(pickup).catch((err: unknown) =>
				log.error("[self-repair] pickup failed:", (err as Error).message));
		}
	}

	const sweeper = startSweeper({
		config, router, client, inbox, approvalGate,
		memoryCandidates, postmortem, workflows, selfRepair, workflowManager,
	});

	let controlChannel: Awaited<ReturnType<typeof startControlChannel>> | undefined;
	try {
		controlChannel = await startControlChannel(config, { onShutdown: (reason) => shutdown(`control-channel${reason ? `: ${reason}` : ""}`) });
	} catch (err) {
		log.warn("[minipibot] 控制通道启动失败（stop 将走 SIGTERM 路径）:", (err as Error).message);
	}

	const shutdown = (signal: string): void => {
		if (stopping) return;
		stopping = true;
		log.info(`[minipibot] ${signal}, shutting down`);
		scheduler.stop();
		clearInterval(sweeper);
		try { controlChannel?.close(); } catch { /* 已关 */ }
		const chatShutdown = router.disposeAll()
			.then(() => memoryCandidates.idle())
			.finally(async () => {
				try { await skillReflection.waitForBuilds(); }
				finally { client?.stop(); }
			});
		void Promise.all([
			chatShutdown,
			inbox?.close(),
			gatewayHandle?.close(),
			approvalGate?.close(),
			approvalStats?.close(),
			workOrders?.close(),
			selfRepair?.close(),
			workflows?.close(),
			workflowManager.close(),
			...[...jobsInFlight].map((p) => p.catch(() => {})),
		]).then(() => {
			log.info("[minipibot] stopped");
			markCleanShutdown(config, signal);
			log.close();
			process.exit(0);
		}, (err: unknown) => {
			log.error("[minipibot] shutdown failed:", err);
			markUncleanShutdown(config, "shutdown failed");
			log.close();
			process.exit(1);
		});
	};
	process.on("SIGTERM", () => shutdown("SIGTERM"));
	process.on("SIGINT", () => shutdown("SIGINT"));
	process.on("SIGHUP", () => shutdown("SIGHUP"));
	process.on("SIGBREAK", () => shutdown("SIGBREAK"));

	const removed = await withRuntimeLock(config.stateDir, async () => pruneOldRuntimes(config.stateDir))
		.catch((error) => { log.warn("[sdk] 本次启动未清理旧 Pi 运行时:", error); return 0; });
	if (removed) log.info(`[sdk] 已清理 ${removed} 个旧 Pi 运行时`);
}

/** 统一的致命错误收尾：serveMain 直接调用方（index 薄壳 / cli）共用。 */
export function serveFatal(err: unknown): void {
	if (activeConfig) markUncleanShutdown(activeConfig, "fatal startup/runtime error");
	log.error("[minipibot] fatal:", err);
	log.close();
	process.exit(1);
}
