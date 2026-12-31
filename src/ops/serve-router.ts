import { isFailoverModel, type BotRuntime } from "../agent/session.ts";
import { configuredModelList, createChatResource, trustFor, type ChatToolset } from "../chat/assembly.ts";
import type { ApprovalGate } from "../chat/approval.ts";
import { commitmentCommand, correctionCommand, defaultCommands, evolutionCommand, pairingCommand, skillCommand } from "../chat/commands.ts";
import type { ClarifyService } from "../chat/clarify.ts";
import type { ActiveCodingTracker } from "../chat/coding-tracker.ts";
import type { CommitmentTracker } from "../chat/commitments.ts";
import type { CorrectionLearning } from "../chat/correction-learning.ts";
import type { ApprovalEnvelopes } from "../chat/approval-envelope.ts";
import type { ApprovalRules } from "../chat/approval-rules.ts";
import type { MemoryCandidates } from "../chat/memory-candidates.ts";
import type { MemoryHistory } from "../chat/memory-history.ts";
import { resolveVisionModel } from "../chat/model-roles.ts";
import { ChatRouter } from "../chat/router.ts";
import type { SessionIndexStore } from "../chat/session-index.ts";
import { recordTurnFailure } from "../chat/self-repair/reflection.ts";
import type { SelfRepairManager } from "../chat/self-repair/repair.ts";
import type { SkillReflection } from "../chat/skill-reflection.ts";
import type { SkillEvolution } from "../chat/skill-evolution.ts";
import { taskReflectionExtras, type ShellTaskReflection } from "../chat/task-reflection.ts";
import type { ShellTaskStore } from "../chat/shell-task.ts";
import type { TaskWorkOrders } from "../chat/task-workorder.ts";
import type { WeComBotClient } from "../channel/wecom.ts";
import type { AppConfig } from "../config/config.ts";
import { CodingWorkspace } from "../infra/workspaces.ts";
import { backendStatusLine } from "../../tools/coding-backend.ts";
import { sandboxStatusLine } from "../../tools/coding-sandbox.ts";
import type { WorkflowManager } from "./cronjob-manage.ts";
import { platformLine } from "./doctor.ts";
import type { HookPayload } from "./hooks.ts";
import { orcaStatusLine } from "./orca-status.ts";
import type { OrcaBridgeHandle } from "./orca-bridge.ts";
import type { EaseBridgeHandle } from "./ease-bridge.ts";
import type { OrcaPreflightVerdict } from "../chat/orca-preflight.ts";

/**
 * 装配主路由 ChatRouter（F17/BRD-048 自 serveMain 拆出的装配单元）：
 * 依赖显式传参、无共享可变模块态；router 装配时尚不存在的晚绑定产物
 * （gateway handle / inbound inbox）以 getter 形态注入，回调期现读。
 */
export interface ChatRouterDeps {
	config: AppConfig;
	runtime: BotRuntime;
	appVersion: string;
	client: WeComBotClient | null;
	emitHook: (payload: HookPayload) => void;
	/** 审批栈（serve-approval 产物）。 */
	approvalGate?: ApprovalGate;
	approvalEnvelopes?: ApprovalEnvelopes;
	approvalRules?: ApprovalRules;
	registerWorkspace: (key: string, workspace: CodingWorkspace) => void;
	workOrders?: TaskWorkOrders;
	selfRepair?: SelfRepairManager;
	/** 会话学习/记忆族（serve 装配产物）。 */
	corrections: CorrectionLearning;
	commitments?: CommitmentTracker;
	skillReflection: SkillReflection;
	skillEvolution: SkillEvolution;
	taskReflection: ShellTaskReflection;
	shellTaskStore: ShellTaskStore;
	memoryCandidates: MemoryCandidates;
	memoryHistory?: MemoryHistory;
	sessionIndex: SessionIndexStore;
	/** chatKey → 最近一次信任档（onTurnAnswer 观察记忆候选时读取）。 */
	lastTrust: Map<string, string>;
	toolset: ChatToolset;
	/** BRD-034：引擎交互澄清服务。 */
	clarify: ClarifyService;
	/** BRD-051 R3：/steer 转向指令缓冲（serve 单实例；缺省不注入零转向面）。 */
	steerBuffer?: import("../chat/steer-buffer.ts").SteerBuffer;
	/** BRD-040：在途编码注册表与主动推送回调。 */
	codingTracker: ActiveCodingTracker;
	codingPush?: (chatKey: string, text: string) => Promise<void>;
	/** BRD-049 R2：编码终态离线推送（serve 注入 TaskNotify；缺省不注入零推送）。 */
	taskNotify?: import("./task-notify.ts").TaskNotify;
	/** BRD-038/041/043：orca 桥与派发预评估。 */
	orcaBridge: OrcaBridgeHandle | null;
	orcaPreflightAsk: (spec: string, agent: string | undefined) => Promise<OrcaPreflightVerdict | undefined>;
	/** BRD-052 R6：ease 桥（ease_exec 变更注记接线；缺省桥未启动 = 不注入零注记）。 */
	easeBridge?: EaseBridgeHandle | null;
	/** BRD-008：模型侧定时工作流管理器。 */
	workflowManager: WorkflowManager;
	/** 回调期读取：gateway 在 router 装配后才启动（/status gateway 行现读）。 */
	gatewayStatusLine: () => string;
	/** UC-010（001-trash-mechanism）：/status Trash 行（serve 侧 trashStats 聚合 + 降级文案）。 */
	trashStatus: () => Promise<string>;
	/** 回调期读取：inbox 在 inbound 装配后才就绪（media edit_image 原图解析现读）。 */
	resolveAttachmentImage: import("../../tools/batch-tools.ts").BatchToolDeps["resolveAttachmentImage"];
}

export function buildChatRouter(deps: ChatRouterDeps): ChatRouter {
	const {
		config, runtime, appVersion, client, emitHook, approvalGate, approvalEnvelopes, approvalRules,
		registerWorkspace, workOrders, selfRepair, corrections, commitments, skillReflection, skillEvolution, taskReflection,
		shellTaskStore, memoryCandidates, memoryHistory, sessionIndex, lastTrust, toolset, clarify,
		steerBuffer,
		codingTracker, codingPush, taskNotify, orcaBridge, orcaPreflightAsk, workflowManager, gatewayStatusLine, trashStatus, resolveAttachmentImage,
		easeBridge,
	} = deps;
	return new ChatRouter({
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
			correctionCommand(corrections),
			...(commitments ? [commitmentCommand(commitments)] : []),
			evolutionCommand(config, taskReflectionExtras(taskReflection)),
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
		onTurnAnswer: (chatKey, input, answer) => {
			// 群聊无记忆（"group"）；单聊无论工具档位（含普通单聊 trust="none"）均有私有记忆，不应被 NO_MEMORY_PERMISSIONS 拦截。
			const trust = lastTrust.get(chatKey);
			const memoryPerm = chatKey.includes(":g:") ? "group" : (trust === "none" ? "user" : trust);
			memoryCandidates.observe(chatKey, input, answer, memoryPerm);
		},
		pendingNotice: (key) => approvalGate?.describePending(key),
		platformLine: () => platformLine(config),
		sandboxStatus: () => sandboxStatusLine(config),
		backendStatus: () => backendStatusLine(config),
		taskStatus: () => workOrders?.statusLine() ?? "未启用（需企微通道 + 审批模式）",
		orcaStatus: () => orcaStatusLine(config),
		codingStatus: (chatKey) => codingTracker.statusLine(chatKey),
		selfRepairStatus: () => selfRepair?.statusLine() ?? (config.selfRepair.enabled ? "反思启用、修复未启用（需企微通道 + 审批模式）" : "未启用（MINIPIBOT_SELF_REPAIR=1 开启）"),
		gatewayStatus: () => gatewayStatusLine(),
		// UC-010（001-trash-mechanism）：/status Trash 行——关闭态恒显示（BR-020）。
		trashStatus,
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
				// BRD-051 R3：/steer 转向指令缓冲（编码子会话工具/修复边界消费）。
				steerBuffer,
				// BRD-051 R4：任务工作单编排器（propose_plan mode=workorder 动态检查点工作单）。
				workOrders,
				// BRD-040 R1/R7：在途编码任务实时注册表 + 后台主动推送回调。
				codingTracker,
				codingPush,
				// BRD-049 R2：编码终态离线推送（会话回注之外的可选通道；缺省不注入零推送）。
				codingNotify: taskNotify ? (evt) => void taskNotify.notify({ domain: "coding", ...evt }) : undefined,
				// BRD-029 R1：企微会话注入纠错学习（correctionsPrompt 随会话系统提示生效）。
				correctionLearning: corrections,
				commitments,
				authorize: () => trust === "admin" ? trustFor(meta, config) === "admin" : trustFor(meta, config) !== "none",
				envelopes: approvalEnvelopes,
				rules: approvalRules,
				// BRD-038/041：orca 变更派发注记 → 桥发现窗口 + 记录发起单聊 + 短期加频核查。
				orcaMutationNote: orcaBridge ? (_sub, chatKey) => orcaBridge.noteMutation(chatKey) : undefined,
				// BRD-052 R6：ease 变更注记 → 桥（task create 发现窗口 / session-note 直接登记）。
				easeMutationNote: easeBridge ? (mutation, chatKey) => easeBridge.noteMutation(mutation, chatKey) : undefined,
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
				resolveAttachmentImage: (chatKey, id) => resolveAttachmentImage?.(chatKey, id),
			});
		},
	});
}
