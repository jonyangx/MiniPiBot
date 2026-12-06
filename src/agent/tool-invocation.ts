import { createHmac, randomUUID } from "node:crypto";
import fs from "node:fs";
import path from "node:path";
import { writeJsonDurable, type DurableWriteResult } from "../config/durable-write.ts";
import { log } from "../infra/logger.ts";
import { auditEventId, ToolAuditStore, type AuditEvent, type AuditWriteResult } from "../infra/tool-audit.ts";
import { redactText, scopeRefOf } from "../infra/redact.ts";
import { ToolResultStore } from "../infra/tool-results.ts";
import { isPidAlive } from "../ops/service.ts";

/**
 * BRD-008 §4.2/§4.3：受管动作收口（invoke）。
 *
 * 调用顺序（副作用前强制持久确认）：
 *   1. callId + 检查点文件（pre_dispatch）
 *   2. audit: requested
 *   3. authorize —— 失败 → settled rejected（executionStarted=false）
 *   4. 需审副作用：audit: approval_requested → ApprovalGate(kind=managed) 出卡；
 *      显式 ID 批准后 → audit: approval_decided + started → 检查点 dispatch_intent
 *      → 最终复查 → 授予作用域/调用后端
 *   5. 无需审：audit: started → dispatch_intent → 最终复查 → 后端
 *   6. settle CAS：检查点 settled → audit settled（幂等 eventId）→ 清检查点
 *
 * 三处强制边界（申请/决定/开始）任一持久确认失败 → audit_unavailable 回执，
 * 后端执行 0、作用域写入 0（TC-10/13 §3.2）。终态投影失败 → 原真实终态 + degraded；
 * 双写失败 → settlement_pending + observedStatus；重启恢复恰结算一个终态。
 */

export type InvocationStatus = "succeeded" | "rejected" | "failed" | "cancelled" | "timed_out" | "unknown" | "settlement_pending";
export type AuditStatus = "committed" | "degraded" | "unavailable";
export type OutputState = "inline" | "stored" | "truncated" | "none";
export type Effect = "read" | "write" | "admin";

export interface InvocationScope {
	botId: string;
	subject: string;
	entry: string;
	chatKey: string;
	sessionId?: string;
	taskId?: string;
	parentCallId?: string;
	turnId?: string;
}

/** 宿主 prepared 动作（参数/目标/后端由宿主解析，模型声明只是输入资料）。 */
export interface ActionPlan {
	toolId: string;
	verb: string;
	effectiveArgs: Record<string, unknown>;
	target?: string;
	accountRef?: string;
	backend: string;
	version?: string;
	effect: Effect;
}

/** 审批绑定（受管卡专用；HMAC 覆盖规范化参数/目标/主体/后端等）。 */
export interface ApprovalBinding {
	approvalId: string;
	callId: string;
	ownerScope: string;
	slotRevision: number;
	actionDigest: string;
	expiresAt: number;
	allowedScopes: Array<"once" | "session" | "always">;
}

export interface InvocationReceipt {
	callId: string;
	approvalId?: string;
	status: InvocationStatus;
	reasonCode?: string;
	summary: string;
	backend: string;
	executionStarted: boolean | null;
	auditStatus: AuditStatus;
	observedStatus?: string;
	outputState: OutputState;
	artifactId?: string;
	expiresAt?: number;
	/** 供宿主指引（如 /clarify resume、显式 ID 用法）。 */
	hint?: string;
}

export interface InvokeDeps {
	config: { stateDir: string };
	audit: ToolAuditStore;
	results: ToolResultStore;
	/** 当前授权判定（只信当前宿主事实）。 */
	authorize: (plan: ActionPlan, scope: InvocationScope) => { ok: boolean; reasonCode?: string };
	/** 需审副作用出卡（宿主接线 ApprovalGate.request(kind=managed)）；返回模型可见回执文本（可异步）。 */
	requestApproval?: (req: {
		binding: ApprovalBinding;
		display: string;
		why?: string;
		card?: string;
		approve: (scope: "once" | "session" | "always") => Promise<InvocationReceipt>;
		deny: () => void;
	}) => Promise<string | null> | string | null;
	/** 实际后端执行（守卫全部通过后才调用一次；invoke 的 per-call execute 覆盖此缺省）。 */
	execute: (plan: ActionPlan, scope: InvocationScope, signal?: AbortSignal) => Promise<{ text: string; error?: string }>;
	/** 结果溢出阈值（字符，UTF-16 计数；默认 100000）。 */
	resultMaxChars?: number;
	/** 结果页 TTL（缺省产物存储默认）。 */
	now?: () => number;
}

/** invoke 选项（OBSP-4：per-call execute 覆盖——同一实例服务多工具时按调用注入真实执行段）。 */
export interface InvokeOptions {
	input?: unknown;
	signal?: AbortSignal;
	why?: string;
	needsApproval?: boolean;
	allowedScopes?: Array<"once" | "session" | "always">;
	/** 本次调用的真实执行段（缺省 deps.execute）；需审路径批准后同样采用。 */
	execute?: InvokeDeps["execute"];
}

/** 检查点文件（ActiveAudit，§5.1）。 */
export interface ActiveAuditCheckpoint {
	schemaVersion: 1;
	callId: string;
	approvalId: string | null;
	ownerPid: number;
	ownerInstance: string;
	phase: "pre_dispatch" | "dispatch_intent" | "settled";
	/** 脱敏固定字段投影。 */
	projection: {
		botRef: string;
		subjectRef: string;
		entry: string;
		sessionRef: string;
		taskRef?: string;
		toolId: string;
		verb: string;
		backend: string;
		startedAt?: number;
		observedDurationMs?: number;
		terminal?: {
			status: InvocationStatus;
			reasonCode?: string;
			summary: string;
			outputState: OutputState;
			artifactId?: string;
			expiresAt?: number;
			durationMs?: number;
		};
	};
}

const CHECKPOINT_DIR = "logs/tool-audit-active";
const MAX_CHECKPOINTS = 256;

export class ManagedInvocation {
	private readonly deps: InvokeDeps;
	private readonly checkpointDir: string;
	private readonly instance: string;
	private readonly now: () => number;
	/** 同一调用的事件统一时间戳（幂等 eventId 重放同正文；重复确认不产生冲突）。 */
	private readonly callCreatedAt = new Map<string, number>();

	constructor(deps: InvokeDeps, instance?: string) {
		this.deps = deps;
		this.checkpointDir = path.join(deps.config.stateDir, CHECKPOINT_DIR);
		this.instance = instance ?? `${process.pid}.${Math.random().toString(36).slice(2, 10)}`;
		this.now = deps.now ?? Date.now;
	}

	private scopeRef(scope: InvocationScope): string {
		return scopeRefOf(this.deps.config.stateDir, [scope.botId, scope.subject, scope.entry, scope.chatKey, scope.taskId]);
	}

	/** 检查点原子更新（writeJsonDurable 提交契约）。 */
	private writeCheckpoint(checkpoint: ActiveAuditCheckpoint): DurableWriteResult {
		return writeJsonDurable(this.checkpointPath(checkpoint.callId), checkpoint);
	}

	private checkpointPath(callId: string): string {
		return path.join(this.checkpointDir, `${callId}.json`);
	}

	/** 容量守卫：检查点上限 256（资源用尽时需审调用在出卡前 audit_unavailable）。 */
	private checkpointCapacityOk(): boolean {
		try {
			const entries = fs.readdirSync(this.checkpointDir).filter((name) => name.endsWith(".json"));
			return entries.length < MAX_CHECKPOINTS;
		} catch {
			return true;
		}
	}

	/** audit 事件的脱敏固定字段（at 取调用创建时刻——同 ID 重放正文不变）。 */
	private auditBase(callId: string, approvalId: string | null, kind: AuditEvent["kind"], plan: ActionPlan, scope: InvocationScope, extra?: Partial<AuditEvent>): AuditEvent {
		return {
			callId,
			approvalId,
			kind,
			at: this.callCreatedAt.get(callId) ?? this.now(),
			botRef: scope.botId,
			subjectRef: scope.subject,
			entry: scope.entry,
			sessionRef: scope.sessionId ?? scope.chatKey,
			...(scope.taskId ? { taskRef: scope.taskId } : {}),
			toolId: plan.toolId,
			verb: plan.verb,
			decision: extra?.decision ?? "not_applicable",
			backend: plan.backend,
			executionStarted: extra?.executionStarted ?? false,
			...extra,
		};
	}

	private auditWrite(event: AuditEvent): AuditWriteResult {
		return this.deps.audit.appendDurable(event);
	}

	private auditUnavailable(callId: string, plan: ActionPlan, approvalId: string | null, summary: string): InvocationReceipt {
		log.warn("[invocation] audit unavailable", { callId, toolId: plan.toolId });
		return {
			callId,
			...(approvalId ? { approvalId } : {}),
			status: "rejected",
			reasonCode: "audit_unavailable",
			summary,
			backend: plan.backend,
			executionStarted: false,
			auditStatus: "unavailable",
			outputState: "none",
		};
	}

	/**
	 * 受管调用主入口。input 是模型提交的原始参数（unknown）；宿主在 prepare 后传入
	 * ActionPlan——本函数不再信任模型侧字段。
	 *
	 * 由分段原语组装（begin → approval? → dispatch → execute → settle），与 MCP 守卫
	 * 直接使用原语的路径共享同一审计/检查点语义（02 §4.5 分段复用形态）。
	 */
	async invoke(plan: ActionPlan, scope: InvocationScope, opts?: InvokeOptions): Promise<InvocationReceipt> {
		const begun = await this.beginInvocation(plan, scope);
		if (!begun.ok) return begun.receipt;
		const callId = begun.callId;
		const needsApproval = opts?.needsApproval ?? plan.effect !== "read";
		if (needsApproval && this.deps.requestApproval) {
			return this.invokeWithApproval(plan, scope, callId, opts);
		}
		return this.invokeDirect(plan, scope, callId, opts?.signal, undefined, opts?.execute);
	}

	// ---- 分段原语（02 §4.5：供 MCP 守卫在「宿主不直接驱动执行」场景复用同一管道；
	// invoke 自身亦由这些原语组装，两条路径的审计/检查点语义单源）----

	/**
	 * 段 1 begin：callId + 检查点（pre_dispatch）+ requested 审计 + 授权复查。
	 * 失败时返回终态回执（rejected/audit_unavailable），调用方不得继续执行。
	 */
	async beginInvocation(plan: ActionPlan, scope: InvocationScope): Promise<{ ok: true; callId: string } | { ok: false; receipt: InvocationReceipt }> {
		const callId = randomUUID();
		this.callCreatedAt.set(callId, this.now());
		if (this.callCreatedAt.size > 512) {
			// 有界：淘汰最早的调用时间戳（仅影响超长进程的重复确认幂等，审计本身持久）。
			const oldest = this.callCreatedAt.keys().next().value;
			if (oldest) this.callCreatedAt.delete(oldest);
		}
		// 需审调用在申请前先落检查点（0600，容量守卫前置）。
		if (!this.checkpointCapacityOk()) {
			return { ok: false, receipt: this.auditUnavailable(callId, plan, null, "审计检查点容量已满，暂不能处理需确认的操作。") };
		}
		const checkpoint: ActiveAuditCheckpoint = {
			schemaVersion: 1,
			callId,
			approvalId: null,
			ownerPid: process.pid,
			ownerInstance: this.instance,
			phase: "pre_dispatch",
			projection: {
				botRef: scope.botId,
				subjectRef: scope.subject,
				entry: scope.entry,
				sessionRef: scope.sessionId ?? scope.chatKey,
				...(scope.taskId ? { taskRef: scope.taskId } : {}),
				toolId: plan.toolId,
				verb: plan.verb,
				backend: plan.backend,
			},
		};
		const checkpointWrite = this.writeCheckpoint(checkpoint);
		if (checkpointWrite.kind !== "committed") {
			return { ok: false, receipt: this.auditUnavailable(callId, plan, null, "审计检查点写入失败，已取消本次操作（未执行任何副作用）。") };
		}
		// 申请审计（强制边界 1）。
		const requested = this.auditWrite(this.auditBase(callId, null, "requested", plan, scope, { decision: "pending" }));
		if (requested.kind !== "committed") {
			this.removeCheckpointQuiet(callId);
			return { ok: false, receipt: this.auditUnavailable(callId, plan, null, `审计申请持久化失败（${requested.kind}/${"stage" in requested ? requested.stage : "?"}），操作未执行。`) };
		}
		// 实时授权复查（只信当前宿主事实）。
		const grant = this.deps.authorize(plan, scope);
		if (!grant.ok) {
			return { ok: false, receipt: await this.settle(plan, scope, callId, null, {
				status: "rejected",
				reasonCode: grant.reasonCode ?? "policy_denied",
				summary: "当前授权不允许该操作（宿主判定拒绝，未执行）。",
				decision: "policy_denied",
			}) };
		}
		return { ok: true, callId };
	}

	/**
	 * 段 2 approval：approvalId + HMAC 绑定 + approval_requested 审计（强制边界 1.5）。
	 * 失败返回 null（调用方按 audit_unavailable 处置；重启恢复接手残留检查点）。
	 */
	recordApprovalRequested(callId: string, plan: ActionPlan, scope: InvocationScope, opts?: { allowedScopes?: Array<"once" | "session" | "always"> }): ApprovalBinding | null {
		const approvalId = randomUUID();
		// 绑定：HMAC 摘要覆盖规范化参数/目标/主体/后端/版本（宿主私钥域）。
		const binding: ApprovalBinding = {
			approvalId,
			callId,
			ownerScope: this.scopeRef(scope),
			slotRevision: 1,
			actionDigest: digestOf(this.deps.config.stateDir, [plan.toolId, plan.verb, JSON.stringify(plan.effectiveArgs), plan.target ?? "", plan.backend, plan.version ?? "", scope.botId, scope.subject, scope.entry]),
			expiresAt: this.now() + 300_000,
			allowedScopes: opts?.allowedScopes ?? ["once"],
		};
		// 强制边界 1.5：approval_requested 持久确认后才能出卡。
		const requested = this.auditWrite(this.auditBase(callId, approvalId, "approval_requested", plan, scope, { decision: "pending_approval" }));
		if (requested.kind !== "committed") {
			this.removeCheckpointQuiet(callId);
			return null;
		}
		return binding;
	}

	/** 审批决定审计（强制边界 2；approve/deny 共用）。返回 false = 持久化失败（决定未生效）。 */
	recordApprovalDecided(callId: string, plan: ActionPlan, scope: InvocationScope, approvalId: string, decision: "approved" | "denied"): boolean {
		const decided = this.auditWrite(this.auditBase(callId, approvalId, "approval_decided", plan, scope, { decision, approvalId }));
		return decided.kind === "committed";
	}

	/**
	 * 段 3 dispatch：started 审计（强制边界 3）+ dispatch_intent 检查点 + 最终授权复查。
	 * ok 后调用方才可提交实际执行（SDK 工具直跑或 invoke 内部 execute）。
	 */
	async markDispatched(callId: string, plan: ActionPlan, scope: InvocationScope, approved?: { approvalId: string; approvedScope: string }): Promise<{ ok: true; startedAt: number } | { ok: false; receipt: InvocationReceipt }> {
		const approvalId = approved?.approvalId ?? null;
		// 强制边界 3：started 持久确认后才可提交派发意图。
		const started = this.auditWrite(this.auditBase(callId, approvalId, "started", plan, scope, { decision: approved ? "approved" : "not_applicable" }));
		if (started.kind !== "committed") {
			this.removeCheckpointQuiet(callId);
			return { ok: false, receipt: this.auditUnavailable(callId, plan, approvalId, "执行前审计持久化失败，操作未执行（含作用域写入）。") };
		}
		// pre_dispatch → dispatch_intent 原子变更（§5.1：即使 started 被轮转淘汰，检查点仍可证明风险窗口）。
		const startedAt = this.now();
		const checkpoint = this.readCheckpoint(callId);
		if (!checkpoint) {
			// 重复确认同一已结算调用：回原终态（重复确认增量 0，不重执行）。
			const prior = this.statusOf(callId);
			if (prior.found && prior.status) {
				return { ok: false, receipt: {
					callId,
					...(approvalId ? { approvalId } : {}),
					status: prior.status as InvocationStatus,
					...(prior.reasonCode ? { reasonCode: prior.reasonCode } : {}),
					summary: "该调用已结算（重复确认不重复执行）。",
					backend: plan.backend,
					executionStarted: prior.status !== "rejected",
					auditStatus: prior.auditStatus,
					outputState: "none",
				} };
			}
			return { ok: false, receipt: this.auditUnavailable(callId, plan, approvalId, "执行前检查点缺失，操作未执行。") };
		}
		const intentWrite = this.writeCheckpoint({
			...checkpoint,
			approvalId,
			phase: "dispatch_intent",
			projection: { ...checkpoint.projection, startedAt },
		});
		if (intentWrite.kind !== "committed") {
			this.removeCheckpointQuiet(callId);
			return { ok: false, receipt: this.auditUnavailable(callId, plan, approvalId, "派发意图持久化失败，操作未执行。") };
		}
		// 最终复查：副作用前的当前授权/账号/目标/代际（变化即拒绝并给重提回执）。
		const recheck = this.deps.authorize(plan, scope);
		if (!recheck.ok) {
			return { ok: false, receipt: await this.settleInvocation(callId, plan, scope, {
				status: "rejected",
				reasonCode: recheck.reasonCode ?? "scope_revoked",
				summary: "执行前复查发现授权或目标已变化，操作已取消；请重新发起。",
				decision: approved ? "approved" : "not_applicable",
			}, approved) };
		}
		return { ok: true, startedAt };
	}

	/**
	 * 段 4 settle：结果存储（脱敏+溢出产物）+ 终态 CAS + settled 审计。
	 * outcome.text 提供且非拒绝时走产物存储；summary 为空串时用产物摘要，否则拼接。
	 */
	async settleInvocation(callId: string, plan: ActionPlan, scope: InvocationScope, outcome: {
		status: InvocationStatus;
		reasonCode?: string;
		summary: string;
		decision: string;
		durationMs?: number;
		text?: string;
	}, approved?: { approvalId: string; approvedScope: string }): Promise<InvocationReceipt> {
		const approvalId = approved?.approvalId ?? null;
		let outputState: OutputState = "inline";
		let artifactId: string | undefined;
		let expiresAt: number | undefined;
		let summaryText = outcome.summary;
		if (outcome.text !== undefined && outcome.status !== "rejected") {
			const stored = this.storeOutput(callId, scope, outcome.text);
			outputState = stored.outputState;
			artifactId = stored.artifactId;
			expiresAt = stored.expiresAt;
			summaryText = outcome.summary === "" ? stored.summaryText : `${outcome.summary}\n${stored.summaryText}`;
		}
		return this.settle(plan, scope, callId, approvalId, {
			status: outcome.status,
			reasonCode: outcome.reasonCode,
			summary: summaryText,
			decision: outcome.decision,
			durationMs: outcome.durationMs,
			outputState,
			artifactId,
			expiresAt,
		});
	}

	/** 需审路径：approval_requested → 出卡 → 显式批准后 decided/started → 执行。 */
	private async invokeWithApproval(plan: ActionPlan, scope: InvocationScope, callId: string, opts?: { why?: string; allowedScopes?: Array<"once" | "session" | "always">; execute?: InvokeDeps["execute"] }): Promise<InvocationReceipt> {
		const approvalId = randomUUID();
		// 绑定：HMAC 摘要覆盖规范化参数/目标/主体/后端/版本（宿主私钥域）。
		const binding: ApprovalBinding = {
			approvalId,
			callId,
			ownerScope: this.scopeRef(scope),
			slotRevision: 1,
			actionDigest: digestOf(this.deps.config.stateDir, [plan.toolId, plan.verb, JSON.stringify(plan.effectiveArgs), plan.target ?? "", plan.backend, plan.version ?? "", scope.botId, scope.subject, scope.entry]),
			expiresAt: this.now() + 300_000,
			allowedScopes: opts?.allowedScopes ?? ["once"],
		};
		// 强制边界 1.5：approval_requested 持久确认后才能出卡。
		const requested = this.auditWrite(this.auditBase(callId, approvalId, "approval_requested", plan, scope, { decision: "pending_approval" }));
		if (requested.kind !== "committed") {
			this.removeCheckpointQuiet(callId);
			return this.auditUnavailable(callId, plan, approvalId, "审批申请持久化失败，操作未提交审批（未执行）。");
		}
		const display = redactText(`${plan.toolId} ${plan.verb} ${plan.target ?? JSON.stringify(plan.effectiveArgs)}`.slice(0, 300));
		let ack: string | null | undefined;
		try {
			ack = await this.deps.requestApproval!({
				binding,
				display,
				why: opts?.why,
				approve: async (approvedScope) => {
					// 强制边界 2：approval_decided 持久确认。
					const decided = this.auditWrite(this.auditBase(callId, approvalId, "approval_decided", plan, scope, { decision: "approved", approvalId }));
					if (decided.kind !== "committed") {
						// 强制边界 2 失败：批准未生效（无作用域写入、无后端执行）。
						return this.auditUnavailable(callId, plan, approvalId, "审批决定持久化失败，批准未生效（未执行）。");
					}
					return await this.invokeDirect(plan, scope, callId, undefined, { approvalId, approvedScope }, opts?.execute);
				},
				deny: () => {
					const decided = this.auditWrite(this.auditBase(callId, approvalId, "approval_decided", plan, scope, { decision: "denied" }));
					if (decided.kind !== "committed") {
						return this.auditUnavailable(callId, plan, approvalId, "拒绝决定持久化失败；拒绝语义保持（未执行）。");
					}
					return this.settle(plan, scope, callId, approvalId, {
						status: "rejected",
						reasonCode: "approval_denied",
						summary: "用户取消了该操作（/deny），未执行。",
						decision: "denied",
					});
				},
			});
		} catch (err) {
			log.warn("[invocation] approval request failed:", (err as Error).message);
			this.removeCheckpointQuiet(callId);
			return this.auditUnavailable(callId, plan, approvalId, "审批提交失败，操作未执行。");
		}
		// requestApproval 返回卡回执文本（模型先看到等待状态）；真实终态经 approve/deny 完成并
		// 由宿主经审批执行回执/回注送达——工具结果只承载 pending_approval 等待状态。
		return {
			callId,
			approvalId,
			status: "rejected",
			reasonCode: "pending_approval",
			summary: typeof ack === "string" && ack ? ack : "已提交审批，等待用户确认。",
			backend: plan.backend,
			executionStarted: false,
			auditStatus: "committed",
			outputState: "none",
		};
	}

	/** 无需审/已批准公共路径：started 审计（边界 3）→ dispatch_intent → 最终复查 → 执行 → settle。 */
	private async invokeDirect(plan: ActionPlan, scope: InvocationScope, callId: string, signal?: AbortSignal, approved?: { approvalId: string; approvedScope: string }, execOverride?: InvokeDeps["execute"]): Promise<InvocationReceipt> {
		const approvalId = approved?.approvalId ?? null;
		// 强制边界 3：started 持久确认后才可提交派发意图。
		const started = this.auditWrite(this.auditBase(callId, approvalId, "started", plan, scope, { decision: approved ? "approved" : "not_applicable" }));
		if (started.kind !== "committed") {
			this.removeCheckpointQuiet(callId);
			return this.auditUnavailable(callId, plan, approvalId, "执行前审计持久化失败，操作未执行（含作用域写入）。");
		}
		// pre_dispatch → dispatch_intent 原子变更（§5.1：即使 started 被轮转淘汰，检查点仍可证明风险窗口）。
		const startedAt = this.now();
		const checkpoint = this.readCheckpoint(callId);
		if (!checkpoint) {
			// 重复批准同一已结算调用：回原终态（重复确认增量 0，不重执行）。
			const prior = this.statusOf(callId);
			if (prior.found && prior.status) {
				return {
					callId,
					...(approvalId ? { approvalId } : {}),
					status: prior.status as InvocationStatus,
					...(prior.reasonCode ? { reasonCode: prior.reasonCode } : {}),
					summary: "该调用已结算（重复确认不重复执行）。",
					backend: plan.backend,
					executionStarted: prior.status !== "rejected",
					auditStatus: prior.auditStatus,
					outputState: "none",
				};
			}
			return this.auditUnavailable(callId, plan, approvalId, "执行前检查点缺失，操作未执行。");
		}
		const intentWrite = this.writeCheckpoint({
			...checkpoint,
			approvalId,
			phase: "dispatch_intent",
			projection: { ...checkpoint.projection, startedAt },
		});
		if (intentWrite.kind !== "committed") {
			this.removeCheckpointQuiet(callId);
			return this.auditUnavailable(callId, plan, approvalId, "派发意图持久化失败，操作未执行。");
		}
		// 最终复查：副作用前的当前授权/账号/目标/代际（变化即拒绝并给重提回执）。
		const recheck = this.deps.authorize(plan, scope);
		if (!recheck.ok) {
			return this.settle(plan, scope, callId, approvalId, {
				status: "rejected",
				reasonCode: recheck.reasonCode ?? "scope_revoked",
				summary: "执行前复查发现授权或目标已变化，操作已取消；请重新发起。",
				decision: approved ? "approved" : "not_applicable",
			});
		}
		// 后端调用（守卫通过后仅一次；per-call execute 覆盖构造级 deps.execute——OBSP-4）。
		let result: { text: string; error?: string };
		const startedTick = this.now();
		try {
			result = await (execOverride ?? this.deps.execute)(plan, scope, signal);
		} catch (err) {
			result = { text: "", error: (err as Error).message };
		}
		const durationMs = Math.max(0, this.now() - startedTick);
		if (result.error) {
			return this.settle(plan, scope, callId, approvalId, {
				status: signal?.aborted ? "cancelled" : "failed",
				reasonCode: signal?.aborted ? "cancelled" : "backend_failed",
				summary: redactText(`执行失败：${result.error}`.slice(0, 400)),
				decision: approved ? "approved" : "not_applicable",
				durationMs,
			});
		}
		// 结果存储：超阈值转产物（脱敏后逐字节保存可交付结果）。
		const { outputState, artifactId, expiresAt, summaryText } = this.storeOutput(callId, scope, result.text);
		return this.settle(plan, scope, callId, approvalId, {
			status: "succeeded",
			summary: summaryText,
			decision: approved ? "approved" : "not_applicable",
			durationMs,
			outputState,
			artifactId,
			expiresAt,
		});
	}

	/** 输出存储：阈值内 inline；超阈值转产物（写盘失败回 truncated）。 */
	private storeOutput(callId: string, scope: InvocationScope, text: string): { outputState: OutputState; artifactId?: string; expiresAt?: number; summaryText: string } {
		const maxChars = this.deps.resultMaxChars ?? 100_000;
		const safe = redactText(text);
		if (safe.length <= maxChars) return { outputState: "inline", summaryText: safe };
		const stored = this.deps.results.store({ callId, scopeRef: this.scopeRef(scope), content: Buffer.from(safe, "utf8") });
		if (!stored.ok || !stored.artifact || !stored.artifactId) {
			return { outputState: "truncated", summaryText: `${safe.slice(0, 2000)}\n…（结果超限且产物落盘失败，已截断）` };
		}
		return {
			outputState: stored.artifact.truncated ? "truncated" : "stored",
			artifactId: stored.artifactId,
			expiresAt: stored.artifact.expiresAt,
			summaryText: `${safe.slice(0, 2000)}\n…（完整结果已保存为产物 ${stored.artifactId.slice(0, 24)}…，用 tool_result_read 或 /result 分页读取）`,
		};
	}

	/** 终态 CAS：检查点 settled → 审计 settled（幂等）→ 清检查点。 */
	private settle(plan: ActionPlan, scope: InvocationScope, callId: string, approvalId: string | null, outcome: {
		status: InvocationStatus;
		reasonCode?: string;
		summary: string;
		decision: string;
		durationMs?: number;
		outputState?: OutputState;
		artifactId?: string;
		expiresAt?: number;
	}): InvocationReceipt {
		const outputState = outcome.outputState ?? "inline";
		const checkpoint = this.readCheckpoint(callId);
		if (checkpoint) {
			const settledCheckpoint: ActiveAuditCheckpoint = {
				...checkpoint,
				approvalId,
				phase: "settled",
				projection: {
					...checkpoint.projection,
					observedDurationMs: outcome.durationMs,
					terminal: {
						status: outcome.status,
						...(outcome.reasonCode ? { reasonCode: outcome.reasonCode } : {}),
						summary: outcome.summary,
						outputState,
						...(outcome.artifactId ? { artifactId: outcome.artifactId } : {}),
						...(outcome.expiresAt ? { expiresAt: outcome.expiresAt } : {}),
						...(outcome.durationMs !== undefined ? { durationMs: outcome.durationMs } : {}),
					},
				},
			};
			const write = this.writeCheckpoint(settledCheckpoint);
			if (write.kind !== "committed") {
				// 双写失败（检查点 settled 未提交）：settlement_pending + observedStatus。
				return {
					callId,
					...(approvalId ? { approvalId } : {}),
					status: "settlement_pending",
					reasonCode: "checkpoint_store_failed",
					summary: `${outcome.summary}（终态持久化未确认；进程内观察：${outcome.status}）`,
					backend: plan.backend,
					executionStarted: outcome.status !== "rejected",
					auditStatus: "unavailable",
					observedStatus: outcome.status,
					outputState,
					...(outcome.artifactId ? { artifactId: outcome.artifactId } : {}),
				};
			}
		}
		// 终态审计（幂等 eventId）。
		const settledEvent = this.auditWrite(this.auditBase(callId, approvalId, "settled", plan, scope, {
			decision: outcome.decision,
			executionStarted: outcome.status !== "rejected",
			durationMs: outcome.durationMs,
			status: outcome.status,
			reasonCode: outcome.reasonCode,
		}));
		if (settledEvent.kind !== "committed") {
			// 仅终态投影失败：检查点已提交 → 保留原真实终态 + degraded（重启恢复补同 ID 审计一条）。
			return {
				callId,
				...(approvalId ? { approvalId } : {}),
				status: outcome.status,
				...(outcome.reasonCode ? { reasonCode: outcome.reasonCode } : {}),
				summary: outcome.summary,
				backend: plan.backend,
				executionStarted: outcome.status !== "rejected",
				auditStatus: "degraded",
				outputState,
				...(outcome.artifactId ? { artifactId: outcome.artifactId } : {}),
				...(outcome.expiresAt ? { expiresAt: outcome.expiresAt } : {}),
			};
		}
		// 审计已投影：清检查点（清不掉只记日志——幂等 eventId 保证重复恢复不重复补记）。
		this.removeCheckpointQuiet(callId);
		return {
			callId,
			...(approvalId ? { approvalId } : {}),
			status: outcome.status,
			...(outcome.reasonCode ? { reasonCode: outcome.reasonCode } : {}),
			summary: outcome.summary,
			backend: plan.backend,
			executionStarted: outcome.status !== "rejected",
			auditStatus: "committed",
			outputState,
			...(outcome.artifactId ? { artifactId: outcome.artifactId } : {}),
			...(outcome.expiresAt ? { expiresAt: outcome.expiresAt } : {}),
		};
	}

	private readCheckpoint(callId: string): ActiveAuditCheckpoint | undefined {
		// SAFETY: 检查点由本模块 writeJsonDurable 写入；读取失败（缺失/损坏）按不存在处理。
		try {
			return JSON.parse(fs.readFileSync(this.checkpointPath(callId), "utf8")) as ActiveAuditCheckpoint;
		} catch {
			return undefined;
		}
	}

	private removeCheckpointQuiet(callId: string): void {
		try {
			fs.rmSync(this.checkpointPath(callId), { force: true });
		} catch (err) {
			log.debug("[invocation] checkpoint cleanup failed:", (err as Error).message);
		}
	}

	/**
	 * 启动恢复（§5.1）：只结算可证实原进程已结束的检查点。
	 * - phase=settled：采纳终态投影；审计缺行则幂等补一条同 eventId；清检查点。
	 * - dispatch_intent：结算 unknown / executionStarted=null / dispatch_unverified。
	 * - pre_dispatch：rejected / interrupted_before_dispatch（保留原因）。
	 * 每次恢复新增终态恰一个（同 eventId 幂等）。
	 */
	recover(): Array<{ callId: string; status: InvocationStatus; reasonCode?: string }> {
		const out: Array<{ callId: string; status: InvocationStatus; reasonCode?: string }> = [];
		let files: string[];
		try {
			files = fs.readdirSync(this.checkpointDir).filter((name) => name.endsWith(".json"));
		} catch {
			return out;
		}
		for (const file of files) {
			const callId = file.slice(0, -".json".length);
			let checkpoint: ActiveAuditCheckpoint;
			try {
				checkpoint = JSON.parse(fs.readFileSync(path.join(this.checkpointDir, file), "utf8")) as ActiveAuditCheckpoint;
			} catch {
				continue; // 坏文件安全跳过
			}
			// 原持有进程可证明已退出（同机 PID 不存在）才可恢复；仍活着/无法确认则保留。
			if (typeof checkpoint.ownerPid === "number" && checkpoint.ownerPid !== process.pid && isPidAlive(checkpoint.ownerPid)) continue;
			if (checkpoint.ownerPid === process.pid) continue; // 本进程的检查点由运行路径自己结算
			if (checkpoint.phase === "settled" && checkpoint.projection.terminal) {
				const terminal = checkpoint.projection.terminal;
				// 幂等补审计（已有同 eventId 同摘要 → 幂等 committed）。
				this.deps.audit.appendDurable({
					callId,
					approvalId: checkpoint.approvalId,
					kind: "settled",
					at: this.now(),
					botRef: checkpoint.projection.botRef,
					subjectRef: checkpoint.projection.subjectRef,
					entry: checkpoint.projection.entry,
					sessionRef: checkpoint.projection.sessionRef,
					...(checkpoint.projection.taskRef ? { taskRef: checkpoint.projection.taskRef } : {}),
					toolId: checkpoint.projection.toolId,
					verb: checkpoint.projection.verb,
					decision: terminal.status === "rejected" ? "denied" : "approved",
					backend: checkpoint.projection.backend,
					executionStarted: terminal.status !== "rejected",
					durationMs: terminal.durationMs ?? checkpoint.projection.observedDurationMs,
					status: terminal.status,
					reasonCode: terminal.reasonCode,
				});
				this.removeCheckpointQuiet(callId);
				out.push({ callId, status: terminal.status, reasonCode: terminal.reasonCode });
			} else if (checkpoint.phase === "dispatch_intent") {
				this.deps.audit.appendDurable({
					callId,
					approvalId: checkpoint.approvalId,
					kind: "settled",
					at: this.now(),
					botRef: checkpoint.projection.botRef,
					subjectRef: checkpoint.projection.subjectRef,
					entry: checkpoint.projection.entry,
					sessionRef: checkpoint.projection.sessionRef,
					...(checkpoint.projection.taskRef ? { taskRef: checkpoint.projection.taskRef } : {}),
					toolId: checkpoint.projection.toolId,
					verb: checkpoint.projection.verb,
					decision: "unknown",
					backend: checkpoint.projection.backend,
					executionStarted: null,
					status: "unknown",
					reasonCode: "dispatch_unverified",
				});
				this.removeCheckpointQuiet(callId);
				out.push({ callId, status: "unknown", reasonCode: "dispatch_unverified" });
			} else {
				this.deps.audit.appendDurable({
					callId,
					approvalId: checkpoint.approvalId,
					kind: "settled",
					at: this.now(),
					botRef: checkpoint.projection.botRef,
					subjectRef: checkpoint.projection.subjectRef,
					entry: checkpoint.projection.entry,
					sessionRef: checkpoint.projection.sessionRef,
					...(checkpoint.projection.taskRef ? { taskRef: checkpoint.projection.taskRef } : {}),
					toolId: checkpoint.projection.toolId,
					verb: checkpoint.projection.verb,
					decision: "interrupted",
					backend: checkpoint.projection.backend,
					executionStarted: false,
					status: "rejected",
					reasonCode: "interrupted_before_dispatch",
				});
				this.removeCheckpointQuiet(callId);
				out.push({ callId, status: "rejected", reasonCode: "interrupted_before_dispatch" });
			}
		}
		return out;
	}

	/** 调用回执查询（/result status <callId>）：从审计与检查点重建，不触发执行。 */
	statusOf(callId: string): { found: boolean; status?: string; reasonCode?: string; auditStatus: AuditStatus; events: number } {
		const { events, corrupt } = this.deps.audit.queryByCallId(callId);
		if (corrupt && !events.length) return { found: false, auditStatus: "unavailable", events: 0 };
		if (!events.length) {
			const checkpoint = this.readCheckpoint(callId);
			if (checkpoint?.projection.terminal) {
				return { found: true, status: checkpoint.projection.terminal.status, reasonCode: checkpoint.projection.terminal.reasonCode, auditStatus: "degraded", events: 0 };
			}
			return { found: false, auditStatus: corrupt ? "unavailable" : "committed", events: 0 };
		}
		const settled = events.filter((event) => event.kind === "settled");
		if (settled.length) {
			const last = settled[settled.length - 1];
			return { found: true, status: last.status, reasonCode: last.reasonCode, auditStatus: "committed", events: events.length };
		}
		return { found: true, status: undefined, auditStatus: corrupt ? "degraded" : "committed", events: events.length };
	}
}

/** 绑定/动作摘要（stateDir 私钥域 HMAC）。 */
export function digestOf(stateDir: string, parts: string[]): string {
	return createHmac("sha256", `minipibot-binding:${stateDir}`).update(parts.join("|")).digest("hex");
}

export { auditEventId };
