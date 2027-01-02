import { readableError } from "../infra/error-message.ts";
import { randomUUID } from "node:crypto";
import { log } from "../infra/logger.ts";
import { redactText, scopeRefOf } from "../infra/redact.ts";
import { clipJson } from "../infra/format.ts";
import { auditEventId, type AuditEvent, type AuditWriteResult } from "../infra/tool-audit.ts";
import { CheckpointStore } from "./invocation-checkpoint.ts";
import {
	DEFAULT_APPROVAL_TTL_MS,
	digestOf,
	type ActionPlan,
	type ActiveAuditCheckpoint,
	type ApprovalBinding,
	type AuditStatus,
	type Effect,
	type InvocationReceipt,
	type InvocationScope,
	type InvocationStatus,
	type InvokeDeps,
	type InvokeOptions,
	type OutputState,
} from "./invocation-types.ts";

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

export class ManagedInvocation {
	private readonly deps: InvokeDeps;
	private readonly checkpoints: CheckpointStore;
	private readonly instance: string;
	private readonly now: () => number;
	/** 同一调用的事件统一时间戳（幂等 eventId 重放同正文；重复确认不产生冲突）。 */
	private readonly callCreatedAt = new Map<string, number>();
	/** 同步派发 CAS 集：防并发重复 approve / markDispatched 在首个 settle 前重入执行。 */
	private readonly dispatchedCalls = new Set<string>();

	constructor(deps: InvokeDeps, instance?: string) {
		this.deps = deps;
		this.checkpoints = new CheckpointStore(deps.config.stateDir);
		this.instance = instance ?? `${process.pid}.${Math.random().toString(36).slice(2, 10)}`;
		this.now = deps.now ?? Date.now;
	}

	private scopeRef(scope: InvocationScope): string {
		return scopeRefOf(this.deps.config.stateDir, [scope.botId, scope.subject, scope.entry, scope.chatKey, scope.taskId]);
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
	 */
	async invoke(plan: ActionPlan, scope: InvocationScope, opts?: InvokeOptions): Promise<InvocationReceipt> {
		const begun = await this.beginInvocation(plan, scope);
		if (!begun.ok) return begun.receipt;
		const callId = begun.callId;
		const needsApproval = opts?.needsApproval ?? plan.effect !== "read";
		if (needsApproval) {
			if (this.deps.requestApproval) {
				return this.invokeWithApproval(plan, scope, callId, opts);
			}
			if (this.deps.requireApprovalHandler) {
				return this.settle(plan, scope, callId, null, {
					status: "rejected",
					reasonCode: "approval_unavailable",
					summary: "该操作需要审批确认，但当前入口未提供审批通道，已拒绝执行。",
					decision: "policy_denied",
					outputState: "none",
				});
			}
		}
		return this.invokeDirect(plan, scope, callId, opts?.signal, undefined, opts?.execute);
	}

	/**
	 * 段 1 begin：callId + 检查点（pre_dispatch）+ requested 审计 + 授权复查。
	 * 失败时返回终态回执（rejected/audit_unavailable），调用方不得继续执行。
	 */
	async beginInvocation(plan: ActionPlan, scope: InvocationScope): Promise<{ ok: true; callId: string } | { ok: false; receipt: InvocationReceipt }> {
		const callId = randomUUID();
		this.callCreatedAt.set(callId, this.now());
		if (this.callCreatedAt.size > 512) {
			const oldest = this.callCreatedAt.keys().next().value;
			if (oldest) this.callCreatedAt.delete(oldest);
		}
		if (!this.checkpoints.capacityOk()) {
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
		const checkpointWrite = this.checkpoints.write(checkpoint);
		if (checkpointWrite.kind !== "committed") {
			return { ok: false, receipt: this.auditUnavailable(callId, plan, null, "审计检查点写入失败，已取消本次操作（未执行任何副作用）。") };
		}
		const requested = this.auditWrite(this.auditBase(callId, null, "requested", plan, scope, { decision: "pending" }));
		if (requested.kind !== "committed") {
			this.checkpoints.removeQuiet(callId);
			return { ok: false, receipt: this.auditUnavailable(callId, plan, null, `审计申请持久化失败（${requested.kind}/${"stage" in requested ? requested.stage : "?"}），操作未执行。`) };
		}
		const grant = this.deps.authorize(plan, scope);
		if (!grant.ok) {
			return {
				ok: false,
				receipt: this.settle(plan, scope, callId, null, {
					status: "rejected",
					reasonCode: grant.reasonCode ?? "policy_denied",
					summary: "当前授权不允许该操作（宿主判定拒绝，未执行）。",
					decision: "policy_denied",
				}),
			};
		}
		return { ok: true, callId };
	}

	/**
	 * 段 2 approval：approvalId + HMAC 绑定 + approval_requested 审计（强制边界 1.5）。
	 */
	recordApprovalRequested(callId: string, plan: ActionPlan, scope: InvocationScope, opts?: { allowedScopes?: Array<"once" | "session" | "always"> }): ApprovalBinding | null {
		const approvalId = randomUUID();
		const binding: ApprovalBinding = {
			approvalId,
			callId,
			ownerScope: this.scopeRef(scope),
			slotRevision: 1,
			actionDigest: digestOf(this.deps.config.stateDir, [
				plan.toolId, plan.verb, JSON.stringify(plan.effectiveArgs), plan.target ?? "",
				plan.backend, plan.version ?? "", scope.botId, scope.subject, scope.entry,
			]),
			expiresAt: this.now() + DEFAULT_APPROVAL_TTL_MS,
			allowedScopes: opts?.allowedScopes ?? ["once"],
		};
		const requested = this.auditWrite(this.auditBase(callId, approvalId, "approval_requested", plan, scope, { decision: "pending_approval" }));
		if (requested.kind !== "committed") {
			this.checkpoints.removeQuiet(callId);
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
	 * 段 3 dispatch：同步 CAS + 检查点 phase===pre_dispatch + started 审计（强制边界 3）+ dispatch_intent + 最终复查。
	 * ok 后调用方才可提交实际执行（SDK 工具直跑或 invoke 内部 execute）。
	 */
	async markDispatched(callId: string, plan: ActionPlan, scope: InvocationScope, approved?: { approvalId: string; approvedScope: string }): Promise<{ ok: true; startedAt: number } | { ok: false; receipt: InvocationReceipt }> {
		const approvalId = approved?.approvalId ?? null;
		// 同步 CAS：防并发双确认在同一 tick 内绕过检查点重入执行。
		if (this.dispatchedCalls.has(callId)) {
			return {
				ok: false,
				receipt: {
					callId,
					...(approvalId ? { approvalId } : {}),
					status: "rejected",
					reasonCode: "already_dispatched",
					summary: "该调用已在执行中（重复确认不重复执行）。",
					backend: plan.backend,
					executionStarted: null,
					auditStatus: "committed",
					outputState: "none",
				},
			};
		}
		const checkpoint = this.checkpoints.read(callId);
		if (!checkpoint) {
			const prior = this.statusOf(callId);
			if (prior.found && prior.status) {
				return {
					ok: false,
					receipt: {
						callId,
						...(approvalId ? { approvalId } : {}),
						status: prior.status as InvocationStatus,
						...(prior.reasonCode ? { reasonCode: prior.reasonCode } : {}),
						summary: "该调用已结算（重复确认不重复执行）。",
						backend: plan.backend,
						executionStarted: prior.status !== "rejected",
						auditStatus: prior.auditStatus,
						outputState: "none",
					},
				};
			}
			return { ok: false, receipt: this.auditUnavailable(callId, plan, approvalId, "执行前检查点缺失，操作未执行。") };
		}
		if (checkpoint.phase !== "pre_dispatch") {
			const terminal = checkpoint.projection.terminal;
			return {
				ok: false,
				receipt: {
					callId,
					...(approvalId ? { approvalId } : {}),
					status: terminal?.status ?? "rejected",
					reasonCode: terminal?.reasonCode ?? "already_dispatched",
					summary: "该调用已派发或已结算（重复确认不重复执行）。",
					backend: plan.backend,
					executionStarted: terminal ? terminal.status !== "rejected" : null,
					auditStatus: "committed",
					outputState: "none",
				},
			};
		}

		this.dispatchedCalls.add(callId);
		// 强制边界 3：started 持久确认后才可提交派发意图。
		const started = this.auditWrite(this.auditBase(callId, approvalId, "started", plan, scope, { decision: approved ? "approved" : "not_applicable" }));
		if (started.kind !== "committed") {
			this.dispatchedCalls.delete(callId);
			this.checkpoints.removeQuiet(callId);
			return { ok: false, receipt: this.auditUnavailable(callId, plan, approvalId, "执行前审计持久化失败，操作未执行（含作用域写入）。") };
		}
		const startedAt = this.now();
		const intentWrite = this.checkpoints.write({
			...checkpoint,
			approvalId,
			phase: "dispatch_intent",
			projection: { ...checkpoint.projection, startedAt },
		});
		if (intentWrite.kind !== "committed") {
			this.dispatchedCalls.delete(callId);
			this.checkpoints.removeQuiet(callId);
			return { ok: false, receipt: this.auditUnavailable(callId, plan, approvalId, "派发意图持久化失败，操作未执行。") };
		}
		// 最终复查：副作用前的当前授权/账号/目标/代际（变化即拒绝并给重提回执）。
		const recheck = this.deps.authorize(plan, scope);
		if (!recheck.ok) {
			return {
				ok: false,
				receipt: await this.settleInvocation(callId, plan, scope, {
					status: "rejected",
					reasonCode: recheck.reasonCode ?? "scope_revoked",
					summary: "执行前复查发现授权或目标已变化，操作已取消；请重新发起。",
					decision: approved ? "approved" : "not_applicable",
				}, approved),
			};
		}
		return { ok: true, startedAt };
	}

	/**
	 * 段 4 settle：结果存储（脱敏+溢出产物）+ 终态 CAS + settled 审计。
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

	/** 需审路径：复用 recordApprovalRequested / recordApprovalDecided / invokeDirect 单源语义。 */
	private async invokeWithApproval(plan: ActionPlan, scope: InvocationScope, callId: string, opts?: { why?: string; allowedScopes?: Array<"once" | "session" | "always">; execute?: InvokeDeps["execute"] }): Promise<InvocationReceipt> {
		const binding = this.recordApprovalRequested(callId, plan, scope, { allowedScopes: opts?.allowedScopes });
		if (!binding) {
			return this.auditUnavailable(callId, plan, null, "审批申请持久化失败，操作未提交审批（未执行）。");
		}
		const { approvalId } = binding;
		const display = redactText(`${plan.toolId} ${plan.verb} ${plan.target ?? clipJson(plan.effectiveArgs)}`.slice(0, 300));
		let ack: string | null | undefined;
		try {
			ack = await this.deps.requestApproval!({
				binding,
				display,
				why: opts?.why,
				approve: async (approvedScope) => {
					if (!binding.allowedScopes.includes(approvedScope)) {
						return this.settle(plan, scope, callId, approvalId, {
							status: "rejected",
							reasonCode: "scope_not_allowed",
							summary: `审批作用域 ${approvedScope} 不在允许列表内，已拒绝。`,
							decision: "denied",
							outputState: "none",
						});
					}
					if (this.now() > binding.expiresAt) {
						return this.settle(plan, scope, callId, approvalId, {
							status: "rejected",
							reasonCode: "approval_expired",
							summary: "审批请求已过期，操作未执行；请重新发起。",
							decision: "expired",
							outputState: "none",
						});
					}
					if (!this.recordApprovalDecided(callId, plan, scope, approvalId, "approved")) {
						return this.auditUnavailable(callId, plan, approvalId, "审批决定持久化失败，批准未生效（未执行）。");
					}
					return await this.invokeDirect(plan, scope, callId, undefined, { approvalId, approvedScope }, opts?.execute);
				},
				deny: () => {
					// 已派发/已结算的调用不再被迟到的 deny 覆盖。
					const cp = this.checkpoints.read(callId);
					if (this.dispatchedCalls.has(callId) || !cp || cp.phase !== "pre_dispatch") return;
					if (!this.recordApprovalDecided(callId, plan, scope, approvalId, "denied")) {
						return;
					}
					this.settle(plan, scope, callId, approvalId, {
						status: "rejected",
						reasonCode: "approval_denied",
						summary: "用户取消了该操作（/deny），未执行。",
						decision: "denied",
					});
				},
			});
		} catch (err) {
			log.warn("[invocation] approval request failed:", (err as Error).message);
			this.checkpoints.removeQuiet(callId);
			return this.auditUnavailable(callId, plan, approvalId, "审批提交失败，操作未执行。");
		}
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

	/** 无需审/已批准公共路径：markDispatched → 执行 → settleInvocation。 */
	private async invokeDirect(plan: ActionPlan, scope: InvocationScope, callId: string, signal?: AbortSignal, approved?: { approvalId: string; approvedScope: string }, execOverride?: InvokeDeps["execute"]): Promise<InvocationReceipt> {
		const dispatched = await this.markDispatched(callId, plan, scope, approved);
		if (!dispatched.ok) return dispatched.receipt;
		let result: Awaited<ReturnType<InvokeDeps["execute"]>>;
		const startedTick = this.now();
		try {
			signal?.throwIfAborted();
			result = await (execOverride ?? this.deps.execute)(plan, scope, signal, callId);
		} catch (err) {
			result = { text: "", error: readableError(err) };
		}
		const durationMs = Math.max(0, this.now() - startedTick);
		const decision = approved ? "approved" : "not_applicable";
		if (result.error || result.rejected || signal?.aborted) {
			return this.settle(plan, scope, callId, approved?.approvalId ?? null, {
				status: signal?.aborted ? "cancelled" : result.rejected ? "rejected" : "failed",
				reasonCode: signal?.aborted ? "cancelled" : result.rejected ?? "backend_failed",
				summary: redactText((result.error ?? (signal?.aborted ? "执行已取消" : "执行被拒绝")).slice(0, 400)),
				decision,
				durationMs,
			});
		}
		const { outputState, artifactId, expiresAt, summaryText } = this.storeOutput(callId, scope, result.text);
		return this.settle(plan, scope, callId, approved?.approvalId ?? null, {
			status: "succeeded",
			summary: summaryText,
			decision,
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
		this.dispatchedCalls.delete(callId);
		const outputState = outcome.outputState ?? "inline";
		const checkpoint = this.checkpoints.read(callId);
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
			const write = this.checkpoints.write(settledCheckpoint);
			if (write.kind !== "committed") {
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
		const settledEvent = this.auditWrite(this.auditBase(callId, approvalId, "settled", plan, scope, {
			decision: outcome.decision,
			executionStarted: outcome.status !== "rejected",
			durationMs: outcome.durationMs,
			status: outcome.status,
			reasonCode: outcome.reasonCode,
		}));
		if (settledEvent.kind !== "committed") {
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
		this.checkpoints.removeQuiet(callId);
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

	/** 启动恢复（§5.1）。 */
	recover(): Array<{ callId: string; status: InvocationStatus; reasonCode?: string }> {
		return this.checkpoints.recover(this.deps.audit, this.now);
	}

	/** 调用回执查询（/result status <callId>）：从审计与检查点重建，不触发执行。 */
	statusOf(callId: string): { found: boolean; status?: string; reasonCode?: string; auditStatus: AuditStatus; events: number } {
		return this.checkpoints.statusOf(callId, this.deps.audit);
	}
}

export {
	auditEventId,
	digestOf,
	type ActionPlan,
	type ActiveAuditCheckpoint,
	type ApprovalBinding,
	type AuditStatus,
	type Effect,
	type InvocationReceipt,
	type InvocationScope,
	type InvocationStatus,
	type InvokeDeps,
	type InvokeOptions,
	type OutputState,
};
