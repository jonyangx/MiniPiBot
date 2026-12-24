import { randomUUID } from "node:crypto";
import fs from "node:fs";
import { acquireExclusiveLock } from "../infra/tool-audit.ts";
import { readJsonFile } from "../config/durable-write.ts";
import { writeJsonDurable, type DurableWriteResult } from "../config/durable-write.ts";
import { log } from "../infra/logger.ts";

/**
 * BRD-008 §4.8/§5.3：运行认领、投递持久状态与手动重试（AC-9、QA-4、RQ-02）。
 *
 * - 认领以 (botId, owner, jobId, scheduledAtEpochMs) 为唯一键；认领 Run{execution:"claimed"}
 *   与新 nextAt 在**同一次快照写入**（磁盘出错不开始执行）。
 * - 执行：claimed → running（先持久化再调 runner）→ succeeded|failed|cancelled|timed_out|unknown。
 * - 投递状态机（同一运行快照原子更新）：执行结算时写 delivery=pending/attempt=none（确定目标/
 *   授权引用）；deliverPending 经 guard 复查后 CAS pending→sending（唯一 sendKey，仅返回给完成
 *   提交的进程内持有者一次发送机会）→ 传输一次 → ACK 终态 delivered/failed/unconfirmed。
 * - 恢复表（TC-26/29/32 §3.4）：遗留 claimed/running 无完成证据 → execution=unknown；
 *   遗留 sending → unconfirmed/attempt=unknown（不新增传输）；pending 且原授权有效 → 允许首发
 *   恰 1 次；终态已落盘 → 保留，重复恢复新增发送/runner 均 0。
 * - 重试（RQ-02）：仅 execution=failed 且 retryable=true 且无待送/已送/未确认回执；
 *   重复确认新增运行/执行/发送均为 0；原失败、认领键与 nextAt 保留。
 */

export type DeliveryState = "pending" | "sending" | "delivered" | "failed" | "unconfirmed" | "not_sent" | "not_applicable";
export type DeliveryAttempt = "none" | "sent" | "unknown";
export type RunPhase = "trial" | "scheduled" | "retry";
export type ExecutionState = "claimed" | "running" | "succeeded" | "failed" | "cancelled" | "timed_out" | "unknown";

export interface WorkflowDelivery {
	state: DeliveryState;
	targetRef?: string;
	authorizationRef?: string;
	sendKey?: string;
	attempt: DeliveryAttempt;
	reasonCode?: string;
	ackRef?: string;
	settledAt?: number;
}

export interface WorkflowRun {
	id: string;
	jobId: string;
	owner: string;
	botId: string;
	revision?: string;
	phase: RunPhase;
	/** 已认领发生键（scheduledAtEpochMs；trial/retry 可缺省）。 */
	occurrence?: number;
	retryOf?: string;
	retriedBy?: string;
	stateVersion: number;
	execution: ExecutionState;
	executionReason?: string;
	/** 受控 runner 的结构化失败事实（RQ-02）。 */
	failureFacts?: { exitConfirmed: boolean; effects: "none" | "partial" | "unknown"; messageSubmitted: "yes" | "no" | "unknown"; failureCode?: string };
	retryable?: boolean;
	retryReason?: string;
	delivery: WorkflowDelivery;
	approvalId?: string;
	startedAt: number;
	finishedAt?: number;
	summary?: string;
}

export interface WorkflowStoreDoc {
	schemaVersion: 2;
	jobs?: Array<Record<string, unknown>>;
	managedJobs?: Array<Record<string, unknown>>;
	runs?: WorkflowRun[];
}

export interface DeliveryGuardResult {
	ok: boolean;
	/** 拒绝原因（撤权/修订失效/停用/取消/到期…）。 */
	reasonCode?: string;
	targetRef?: string;
	authorizationRef?: string;
}

export interface WorkflowRunStoreOptions {
	/** scheduled-workflows.json 路径（唯一权威）。 */
	file: string;
	now?: () => number;
	instance?: string;
	/** 目录 fsync 注入（测试用）。 */
	/**
	 * BRD-049 R2：运行终态回调（仅「非终态 → 终态」的首次结算触发；迟到结算/重放
	 * 被终态唯一 CAS 拒绝不触发——复用「同终态重放只计一次」模式）。宿主挂离线推送。
	 */
	onTerminal?: (run: WorkflowRun) => void;
}

const EXECUTION_TERMINAL: ReadonlySet<ExecutionState> = new Set(["succeeded", "failed", "cancelled", "timed_out", "unknown"]);

export class WorkflowRunStore {
	private readonly file: string;
	private readonly lockFile: string;
	private readonly instance: string;
	private readonly now: () => number;

	constructor(options: WorkflowRunStoreOptions) {
		this.file = options.file;
		this.lockFile = `${options.file}.lock`;
		this.instance = options.instance ?? `${process.pid}.${Math.random().toString(36).slice(2, 10)}`;
		this.now = options.now ?? Date.now;
		this.onTerminal = options.onTerminal;
	}

	private readonly onTerminal?: (run: WorkflowRun) => void;

	/** 终态回调触发（异常不外抛；宿主推送失败不影响结算）。 */
	private fireTerminal(run: WorkflowRun): void {
		if (!this.onTerminal) return;
		try {
			this.onTerminal({ ...run });
		} catch (err) {
			log.warn("[workflow-runs] terminal callback failed:", (err as Error).message);
		}
	}

	/** 读文档：schemaVersion 2 权威；旧格式（仅 jobs[]）原样保留进新结构（不执行新项）。 */
	load(): WorkflowStoreDoc {
		const raw = readJsonFile<Record<string, unknown>>(this.file, {});
		if ((raw as { schemaVersion?: unknown }).schemaVersion === 2) {
			// SAFETY: schemaVersion===2 由本模块 writeJsonDurable 写入；字段缺省回退空集合。
			const doc = raw as unknown as WorkflowStoreDoc;
			return { schemaVersion: 2, jobs: doc.jobs ?? [], managedJobs: doc.managedJobs ?? [], runs: doc.runs ?? [] };
		}
		const jobs = Array.isArray(raw.jobs) ? raw.jobs as Array<Record<string, unknown>> : [];
		return { schemaVersion: 2, jobs, managedJobs: [], runs: [] };
	}

	/**
	 * 独占锁 + 重读 + mutate + 持久原子写。返回写入结果；
	 * busy（另一进程持锁）与 failed/uncertain 都阻止执行启动/投递。
	 */
	mutate<T>(mutator: (doc: WorkflowStoreDoc) => { doc: WorkflowStoreDoc; value: T }): { value?: T; write?: DurableWriteResult; busy?: boolean } {
		const release = acquireExclusiveLock(this.lockFile, this.instance);
		if (!release) return { busy: true };
		try {
			const doc = this.load();
			const outcome = mutator(doc);
			const write = writeJsonDurable(this.file, outcome.doc);
			return { value: outcome.value, write };
		} finally {
			release();
		}
	}

	findRun(doc: WorkflowStoreDoc, runId: string): WorkflowRun | undefined {
		return doc.runs?.find((run) => run.id === runId);
	}

	/**
	 * 认领一次定时发生：同一快照写 Run{execution:"claimed"} + 新 nextAt。
	 * 返回 committed（可执行）/ 其他（磁盘出错，不开始执行）。
	 */
	claimOccurrence(input: {
		jobId: string;
		owner: string;
		botId: string;
		revision?: string;
		occurrence: number;
		/** 认领同时写回的下次触发时间。 */
		nextAt: number;
		/** jobs[] 中该任务的 nextAt 更新（legacy 续跑）。 */
		updateJobNextAt?: (job: Record<string, unknown>, nextAt: number) => Record<string, unknown>;
		/** 仅认领仍启用的同一修订与发生点。超窗只推进游标。 */
		managed?: { expectedNextAt: number; skip: boolean };
		targetRef?: string;
		/** 运行阶段（trial/scheduled/retry；缺省 scheduled）。 */
		phase?: "trial" | "scheduled";
	}): { committed: boolean; run?: WorkflowRun; busy?: boolean } {
		const phase = input.phase ?? "scheduled";
		const outcome = this.mutate<{ committed: boolean; run?: WorkflowRun }>((doc) => {
			if (input.managed) {
				const job = doc.managedJobs?.find((entry) => entry.id === input.jobId && entry.owner === input.owner && entry.botId === input.botId);
				if (job?.status !== "active" || job.revision !== input.revision || job.nextAt !== input.managed.expectedNextAt) {
					return { doc, value: { committed: false } };
				}
				job.nextAt = input.nextAt;
				if (input.managed.skip) return { doc, value: { committed: true } };
			}
			// 幂等：同发生键已有认领/终态 → 不再执行（并发触发只成功一次）。
			const existing = doc.runs?.find((run) => run.jobId === input.jobId && run.owner === input.owner
				&& run.botId === input.botId && run.phase === phase && run.occurrence === input.occurrence);
			if (existing) {
				return { doc, value: { committed: false, run: existing } };
			}
			const run: WorkflowRun = {
				id: randomUUID(),
				jobId: input.jobId,
				owner: input.owner,
				botId: input.botId,
				...(input.revision ? { revision: input.revision } : {}),
				phase,
				occurrence: input.occurrence,
				stateVersion: 1,
				execution: "claimed",
				startedAt: this.now(),
				delivery: { state: "not_applicable", attempt: "none" },
				...(input.targetRef ? { delivery: { state: "not_applicable" as DeliveryState, attempt: "none" as DeliveryAttempt, targetRef: input.targetRef } } : {}),
			};
			doc.runs = [...(doc.runs ?? []), run];
			if (input.updateJobNextAt) {
				doc.jobs = (doc.jobs ?? []).map((job) => input.updateJobNextAt!(job, input.nextAt));
			}
			return { doc, value: { committed: true, run } };
		});
		if (outcome.busy) return { committed: false, busy: true };
		const write = outcome.write!;
		if (write.kind !== "committed") {
			log.warn("[workflow-runs] claim persist failed:", write.kind, "reason" in write ? write.reason : "");
			return { committed: false };
		}
		return { committed: outcome.value?.committed === true, run: outcome.value?.run };
	}

	/** 执行状态推进：running 标记 / 取消等非投递结算；终态唯一（迟到事件不覆盖）。 */
	setExecution(runId: string, execution: ExecutionState, extra?: { summary?: string; failureFacts?: WorkflowRun["failureFacts"]; retryable?: boolean; retryReason?: string; finish?: boolean }): { committed: boolean; busy?: boolean } {
		type ExecValue = { committed: boolean; settled?: WorkflowRun };
		const outcome = this.mutate<ExecValue>((doc): { doc: WorkflowStoreDoc; value: ExecValue } => {
			const run = this.findRun(doc, runId);
			if (!run) return { doc, value: { committed: false } };
			if (EXECUTION_TERMINAL.has(run.execution) && EXECUTION_TERMINAL.has(execution)) {
				return { doc, value: { committed: false } }; // 迟到事件不能改变已结算终态
			}
			// BRD-049 R2：仅「非终态 → 终态」的首次结算触发回调（终态唯一 CAS 拒绝重放）。
			const transitioning = !EXECUTION_TERMINAL.has(run.execution) && EXECUTION_TERMINAL.has(execution);
			run.execution = execution;
			run.stateVersion += 1;
			if (extra?.summary !== undefined) run.summary = extra.summary;
			if (extra?.failureFacts) run.failureFacts = extra.failureFacts;
			if (extra?.retryable !== undefined) run.retryable = extra.retryable;
			if (extra?.retryReason !== undefined) run.retryReason = extra.retryReason;
			if (extra?.finish || EXECUTION_TERMINAL.has(execution)) run.finishedAt = run.finishedAt ?? this.now();
			return { doc, value: { committed: true, settled: transitioning ? { ...run } : undefined } };
		});
		if (outcome.busy) return { committed: false, busy: true };
		if (outcome.write?.kind === "committed" && outcome.value?.settled) this.fireTerminal(outcome.value.settled);
		return { committed: outcome.write?.kind === "committed" };
	}

	/**
	 * 执行结算 + 投递计划（同一快照）：trial → delivery not_applicable；
	 * 正式/重试 → pending/attempt=none（含目标与授权引用）。终态唯一，迟到结算不覆盖。
	 */
	settleRunWithDelivery(input: {
		runId: string;
		execution: Extract<ExecutionState, "succeeded" | "failed" | "cancelled" | "timed_out" | "unknown">;
		summary?: string;
		targetRef?: string;
		authorizationRef?: string;
		failureFacts?: WorkflowRun["failureFacts"];
		retryable?: boolean;
		retryReason?: string;
	}): { committed: boolean; busy?: boolean } {
		type SettleValue = { committed: boolean; settled?: WorkflowRun };
		const outcome = this.mutate<SettleValue>((doc) => {
			const run = this.findRun(doc, input.runId);
			if (!run) return { doc, value: { committed: false } };
			if (EXECUTION_TERMINAL.has(run.execution)) return { doc, value: { committed: false } };
			// BRD-049 R2：仅「非终态 → 终态」的首次结算触发回调（终态唯一 CAS 拒绝重放）。
			const transitioning = EXECUTION_TERMINAL.has(input.execution);
			run.execution = input.execution;
			run.finishedAt = this.now();
			run.stateVersion += 1;
			if (input.summary !== undefined) run.summary = input.summary;
			if (input.failureFacts) run.failureFacts = input.failureFacts;
			if (input.retryable !== undefined) run.retryable = input.retryable;
			if (input.retryReason !== undefined) run.retryReason = input.retryReason;
			// 投递计划与执行终态同快照：trial → not_applicable；正式/重试 → pending/attempt=none。
			run.delivery = run.phase === "trial" || !input.targetRef || !input.authorizationRef
				? { state: "not_applicable", attempt: "none" }
				: {
					state: "pending",
					attempt: "none",
					targetRef: input.targetRef,
					authorizationRef: input.authorizationRef,
				};
			return { doc, value: { committed: true, settled: transitioning ? { ...run } : undefined } };
		});
		if (outcome.busy) return { committed: false, busy: true };
		// 终态唯一：迟到结算被 mutator 拒绝（value.committed=false）时不视为已提交。
		if (outcome.write?.kind === "committed" && outcome.value?.settled) this.fireTerminal(outcome.value.settled);
		return { committed: outcome.write?.kind === "committed" && outcome.value?.committed === true };
	}

	/**
	 * 投递认领：guard 复查通过后 CAS pending→sending（唯一 sendKey）。
	 * 返回 sendKey（持有者获得一次发送机会）或明确失败/忙/存储失败。
	 */
	beginDelivery(runId: string, guard: () => DeliveryGuardResult): { sendKey?: string; denied?: DeliveryGuardResult; storageFailed?: boolean; busy?: boolean; notClaimable?: boolean } {
		type BeginValue = { sendKey?: string; denied?: DeliveryGuardResult; notClaimable?: boolean };
		const outcome = this.mutate<BeginValue>((doc): { doc: WorkflowStoreDoc; value: BeginValue } => {
			const run = this.findRun(doc, runId);
			if (!run) return { doc, value: { notClaimable: true } };
			if (run.delivery.state !== "pending") return { doc, value: { notClaimable: true } };
			const verdict = guard();
			if (!verdict.ok) {
				// 撤权/修订失效/停用/取消 → 未认领投递结算 not_sent（带原因）。
				run.delivery = { state: "not_sent", attempt: "none", reasonCode: verdict.reasonCode ?? "eligibility_lost", settledAt: this.now(), ...(verdict.targetRef ? { targetRef: verdict.targetRef } : {}) };
				run.stateVersion += 1;
				return { doc, value: { denied: verdict } };
			}
			const sendKey = randomUUID();
			run.delivery = {
				state: "sending",
				attempt: "none",
				sendKey,
				...(verdict.targetRef ?? run.delivery.targetRef ? { targetRef: verdict.targetRef ?? run.delivery.targetRef } : {}),
				...(verdict.authorizationRef ?? run.delivery.authorizationRef ? { authorizationRef: verdict.authorizationRef ?? run.delivery.authorizationRef } : {}),
			};
			run.stateVersion += 1;
			return { doc, value: { sendKey } };
		});
		if (outcome.busy) return { busy: true };
		const write = outcome.write!;
		if (write.kind === "committed") return outcome.value ?? {};
		// CAS 写入失败且可证明未提交：本进程不再认领；not_sent 尝试落盘（可能仍失败）。
		log.warn("[workflow-runs] delivery claim store failed:", write.kind);
		if (write.kind === "failed") {
			const recovery = this.mutate<boolean>((doc) => {
				const run = this.findRun(doc, runId);
				if (!run || run.delivery.state !== "pending") return { doc, value: false };
				run.delivery = { state: "not_sent", attempt: "none", reasonCode: "delivery_claim_store_failed", settledAt: this.now() };
				run.stateVersion += 1;
				return { doc, value: true };
			});
			// 落盘结果（true=已写 not_sent）不影响返回的 storageFailed 语义；查询侧按盘上状态核对。
			void recovery.value;
			return { storageFailed: true };
		}
		return { storageFailed: true }; // uncertain：本进程停止本运行的自动投递尝试
	}

	/** 发送回执落盘：sending → 终态（delivered/failed/unconfirmed），attempt 按事实；not_applicable 用于无投递通道的本地结算。 */
	settleDelivery(runId: string, outcome: { state: Extract<DeliveryState, "delivered" | "failed" | "unconfirmed" | "not_applicable">; attempt: DeliveryAttempt; reasonCode?: string; ackRef?: string }): { committed: boolean; busy?: boolean } {
		type SettleValue = { committed: boolean };
		const result = this.mutate<SettleValue>((doc): { doc: WorkflowStoreDoc; value: SettleValue } => {
			const run = this.findRun(doc, runId);
			if (!run) return { doc, value: { committed: false } };
			if (run.delivery.state !== "sending") {
				// 已是终态（迟到 ACK）或从未认领：不覆盖。
				return { doc, value: { committed: false } };
			}
			run.delivery = {
				state: outcome.state,
				attempt: outcome.attempt,
				sendKey: run.delivery.sendKey,
				targetRef: run.delivery.targetRef,
				authorizationRef: run.delivery.authorizationRef,
				...(outcome.reasonCode ? { reasonCode: outcome.reasonCode } : {}),
				...(outcome.ackRef ? { ackRef: outcome.ackRef } : {}),
				settledAt: this.now(),
			};
			run.stateVersion += 1;
			return { doc, value: { committed: true } };
		});
		if (result.busy) return { committed: false, busy: true };
		// ACK 已收到而终态写失败：进程内只允许补写原回执（重试一次）。
		if (result.write?.kind !== "committed" && result.write?.kind === "failed") {
			const retry = this.mutate<SettleValue>((doc): { doc: WorkflowStoreDoc; value: SettleValue } => {
				const run = this.findRun(doc, runId);
				if (!run) return { doc, value: { committed: false } };
				if (run.delivery.state !== "sending") return { doc, value: { committed: false } };
				run.delivery = {
					state: outcome.state,
					attempt: outcome.attempt,
					sendKey: run.delivery.sendKey,
					targetRef: run.delivery.targetRef,
					authorizationRef: run.delivery.authorizationRef,
					...(outcome.reasonCode ? { reasonCode: outcome.reasonCode } : {}),
					...(outcome.ackRef ? { ackRef: outcome.ackRef } : {}),
					settledAt: this.now(),
				};
				run.stateVersion += 1;
				return { doc, value: { committed: true } };
			});
			return { committed: retry.write?.kind === "committed" && retry.value?.committed === true, busy: retry.busy };
		}
		return { committed: result.write?.kind === "committed" && result.value?.committed === true };
	}

	/** 撤权/停用/移除/编辑生效：受影响的未认领投递结算 not_sent（宿主在状态变化时调用）。 */
	settleNotSentForJob(jobId: string, reasonCode: string): number {
		let changed = 0;
		this.mutate<number>((doc) => {
			changed = 0;
			for (const run of doc.runs ?? []) {
				if (run.jobId !== jobId) continue;
				if (run.delivery.state !== "pending") continue;
				run.delivery = { state: "not_sent", attempt: "none", reasonCode, settledAt: this.now() };
				run.stateVersion += 1;
				changed++;
			}
			return { doc, value: changed };
		});
		return changed;
	}

	/**
	 * 启动恢复（§5.3）：遗留 claimed/running 无完成证据 → execution=unknown；
	 * 遗留 sending → unconfirmed/attempt=unknown（保留原执行结果）。重复恢复幂等。
	 */
	recoverOnStart(): { executionsUnknown: string[]; deliveriesUnconfirmed: string[] } {
		const executionsUnknown: string[] = [];
		const deliveriesUnconfirmed: string[] = [];
		type RecoveryValue = { executionsUnknown: string[]; deliveriesUnconfirmed: string[] };
		const outcome = this.mutate<RecoveryValue>((doc): { doc: WorkflowStoreDoc; value: RecoveryValue } => {
			for (const run of doc.runs ?? []) {
				if (!EXECUTION_TERMINAL.has(run.execution) && (run.execution === "claimed" || run.execution === "running")) {
					// 恢复无重执行：claimed/running 收敛 unknown，保留原发生键与 nextAt。
					run.execution = "unknown";
					run.executionReason = "recovered_without_completion_evidence";
					run.finishedAt = run.finishedAt ?? this.now();
					run.stateVersion += 1;
					executionsUnknown.push(run.id);
				}
				if (run.delivery.state === "sending") {
					run.delivery = { state: "unconfirmed", attempt: "unknown", sendKey: run.delivery.sendKey, targetRef: run.delivery.targetRef, authorizationRef: run.delivery.authorizationRef, reasonCode: "recovered_from_sending", settledAt: this.now() };
					run.stateVersion += 1;
					deliveriesUnconfirmed.push(run.id);
				}
			}
			return { doc, value: { executionsUnknown, deliveriesUnconfirmed } };
		});
		if (outcome.write && outcome.write.kind !== "committed") {
			log.warn("[workflow-runs] recovery persist failed:", outcome.write.kind);
			return { executionsUnknown: [], deliveriesUnconfirmed: [] };
		}
		return outcome.value ?? { executionsUnknown: [], deliveriesUnconfirmed: [] };
	}

	/** pending 候选（首次投递；保留中的合法 pending）。 */
	pendingDeliveries(): WorkflowRun[] {
		return (this.load().runs ?? []).filter((run) => run.delivery.state === "pending" && EXECUTION_TERMINAL.has(run.execution));
	}

	/** 运行查询（只读；history/run 明细）。 */
	getRun(runId: string): WorkflowRun | undefined {
		return this.findRun(this.load(), runId);
	}

	listRuns(filter?: { jobId?: string; runId?: string }): WorkflowRun[] {
		const runs = this.load().runs ?? [];
		return runs.filter((run) => (!filter?.jobId || run.jobId === filter.jobId) && (!filter?.runId || run.id === filter.runId));
	}

	/**
	 * 手动重试准入（RQ-02）：仅保留期内、确定失败且 retryable=true、无待送/已送/未确认回执。
	 * 通过则原子写 retryOf + 原运行 retriedBy，创建 phase=retry 的新运行记录（执行恰 1 次由宿主跑）。
	 */
	requestRetry(input: { failedRunId: string; owner: string; botId: string; revision?: string; approvalId?: string; targetRef?: string }): { ok: boolean; reason?: "not_found" | "not_failed" | "not_retryable" | "delivery_pending" | "already_retried" | "storage_failed" | "busy"; run?: WorkflowRun } {
		type RetryValue = { ok: boolean; reason?: Exclude<"not_found" | "not_failed" | "not_retryable" | "delivery_pending" | "already_retried", "busy">; run?: WorkflowRun };
		const outcome = this.mutate<RetryValue>((doc): { doc: WorkflowStoreDoc; value: RetryValue } => {
			const failed = this.findRun(doc, input.failedRunId);
			if (!failed) return { doc, value: { ok: false, reason: "not_found" as const } };
			if (failed.execution !== "failed") return { doc, value: { ok: false, reason: "not_failed" as const } };
			if (failed.retryable !== true) return { doc, value: { ok: false, reason: "not_retryable" as const } };
			if (failed.retriedBy) return { doc, value: { ok: false, reason: "already_retried" as const } };
			// 有待送/已送/未确认的主动回执禁止重试（RQ-02）。
			if (failed.delivery.state === "pending" || failed.delivery.state === "sending" || failed.delivery.state === "delivered" || failed.delivery.state === "unconfirmed") {
				return { doc, value: { ok: false, reason: "delivery_pending" as const } };
			}
			// 幂等：同 retryOf 已存在 → 重复确认不再新增。
			const existing = (doc.runs ?? []).find((run) => run.retryOf === input.failedRunId);
			if (existing) return { doc, value: { ok: false, reason: "already_retried" as const, run: existing } };
			const run: WorkflowRun = {
				id: randomUUID(),
				jobId: failed.jobId,
				owner: input.owner,
				botId: input.botId,
				...(input.revision ?? failed.revision ? { revision: input.revision ?? failed.revision } : {}),
				phase: "retry",
				retryOf: failed.id,
				stateVersion: 1,
				execution: "claimed",
				startedAt: this.now(),
				delivery: { state: "not_applicable", attempt: "none" },
				...(input.approvalId ? { approvalId: input.approvalId } : {}),
			};
			failed.retriedBy = run.id;
			failed.stateVersion += 1;
			doc.runs = [...(doc.runs ?? []), run];
			return { doc, value: { ok: true, run } };
		});
		if (outcome.busy) return { ok: false, reason: "busy" };
		if (outcome.write?.kind !== "committed") {
			return { ok: false, reason: "storage_failed", ...(outcome.value?.run ? { run: outcome.value.run } : {}) };
		}
		return outcome.value ?? { ok: false, reason: "storage_failed" };
	}

	/** 运行记录保留：每任务最近 20 条已结束记录 + 唯一执行在途（TC-31）。 */
	pruneRuns(maxPerJob = 20): number {
		let removed = 0;
		this.mutate<number>((doc) => {
			const runs = doc.runs ?? [];
			const byJob = new Map<string, WorkflowRun[]>();
			for (const run of runs) {
				const list = byJob.get(run.jobId) ?? [];
				list.push(run);
				byJob.set(run.jobId, list);
			}
			const keep = new Set<string>();
			for (const [, list] of byJob) {
				const inFlight = list.filter((run) => !EXECUTION_TERMINAL.has(run.execution));
				const finished = list.filter((run) => EXECUTION_TERMINAL.has(run.execution)).sort((a, b) => (b.finishedAt ?? b.startedAt) - (a.finishedAt ?? a.startedAt));
				for (const run of inFlight) keep.add(run.id);
				for (const run of finished.slice(0, maxPerJob)) keep.add(run.id);
			}
			const next = runs.filter((run) => keep.has(run.id));
			removed = runs.length - next.length;
			doc.runs = next;
			return { doc, value: removed };
		});
		return removed;
	}

	/** 文件存在性（测试/诊断）。 */
	exists(): boolean {
		return fs.existsSync(this.file);
	}
}
