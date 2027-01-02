import { checkRunBudget, resetRunBudget, runBudgetLimits } from "../ops/run-budget.ts";
import { emitDiagnostic } from "../infra/diagnostics.ts";
import { log } from "../infra/logger.ts";
import { codingEntryGate } from "../../tools/coding-backend.ts";
import type { InvocationScope, ManagedInvocation as ManagedInvocationType } from "../agent/tool-invocation.ts";
import { createCodingInvocation, managedScopeRef } from "./tool-assembly.ts";
import type { PiCodingInvocation } from "../../tools/pi-coding.ts";
import { runPiCodingTurn, type PiCodingAgentDeps, type PiCodingAgentRunOptions } from "./coding-agent.ts";
import {
	failureFingerprint,
	nextRepairStop,
	sessionFallback,
	type AcceptanceStatus,
	type RepairStopReason,
	type SessionStatus,
} from "./verify-acceptance.ts";
import {
	refreshVerification,
	resolveVerifyChecks,
	runVerification,
	snapshotTestFiles,
	testSnapshotTampered,
	type RunVerificationOpts,
	type VerifyCheckSpec,
	type VerifyReport,
} from "./project-verify.ts";
import { renderDeliveryReport, renderVerifyReceiptSummary, type FixLoopReport, type FixLoopRound } from "./delivery-report.ts";
import type { CodingTaskRecord } from "./coding-task-store.ts";
import { correctionsPrompt } from "./correction-learning.ts";
import { captureReviewBaseline, saveVerificationEvidence } from "./project-verify-evidence.ts";
import { channelTag, ICON } from "./ui.ts";
import { startCodingHeartbeat } from "./coding-heartbeat.ts";
import { formatCodingElapsed } from "./coding-tracker.ts";

/**
 * BRD-023：编码交付编排单点（架构 02 §4.4，GATE2 过审版）。
 *
 * 三入口共用（pi_code_agent / /code pi / 工作单）：委派轮（现状语义不变）→ 宿主确定性验证（每轮一次受管
 * invoke 收口，needsApproval:false——审计三边界完整，命令级审批由 runCodingCommand 门禁链承担，D9）
 * → verification_failed 时定向修复循环（≤fixAttempts，OBS-1 三检测点快照复核，FR-4 停止条件）
 * → 交付报告段追加（FR-6）。workspace.run 锁内同链执行（AsyncLocalStorage 重入）。
 *
 * 验收权威关系：本函数内的宿主验证 pass 是交付验收权威；模型侧 project_verify 工具调用产出独立证据
 * 与回执，不写入委派验收（防「模型自报」绕道）。
 */

export interface DeliveryOptions extends PiCodingAgentRunOptions {
	/** 委派、验证与修复的共享预算。工作单传入整单剩余时间。 */
	budgetMs?: number;
	/** 修复尝试上限（缺省 config.verify.fixAttempts）。 */
	maxFixAttempts?: number;
	/** 批准方案快照（工作单/信封批准时刻宿主捕获；存在即整体取代 config 命令集）。 */
	approvedChecks?: readonly VerifyCheckSpec[];
	approvedChecksFor?: (root: string) => readonly VerifyCheckSpec[] | undefined;
	validatorsConfirmedAt?: number;
	/** 验证受管收口实例（缺省新建；audit/results 取 toolAssemblyFor 进程级单例）。 */
	invoke?: ManagedInvocationType;
	/** 验证收口作用域（pi_code_agent=wecom/terminal；工作单=workorder+taskId）。 */
	scope?: InvocationScope;
	/** 测试注入：验证执行器。 */
	runVerify?: typeof runVerification;
	/** 测试注入：测试文件快照（OBS-1 检测点②）。 */
	snapshotTestFiles?: typeof snapshotTestFiles;
	/** 测试注入：委派轮执行器（默认 runPiCodingTurn）。 */
	runTurn?: typeof runPiCodingTurn;
	/** BRD-049 R3 测试注入：心跳间隔覆盖（缺省 max(60s, task.heartbeatMinutes*60s)）。 */
	heartbeatIntervalMs?: number;
}

export interface DeliveryResult {
	/** 兼容字段（= sessionStatus）：既有消费方零改动。 */
	status: SessionStatus;
	/** 回执文本 = 委派回复 + 交付报告段（FR-6）。 */
	text: string;
	sessionStatus: SessionStatus;
	/** FR-1 七值验收态（含会话级映射值）。 */
	acceptance: AcceptanceStatus;
	verify?: VerifyReport;
	fix?: FixLoopReport;
	stopReason?: RepairStopReason;
	/** 全程墙钟（工作单 spentMs 口径，Q8）。 */
	elapsedMs: number;
}

/** 模型发起的检查和交付验收使用同一受管执行及证据收口。 */
export async function runManagedVerification(
	config: PiCodingAgentDeps["config"],
	coding: PiCodingInvocation,
	options: Omit<RunVerificationOpts, "callId" | "scopeRef">,
	resolved: ReturnType<typeof resolveVerifyChecks>,
	runVerify: typeof runVerification = runVerification,
	recordReviewEvidence = true,
): Promise<VerifyReport> {
	let report: VerifyReport | undefined;
	const baseline = recordReviewEvidence && resolved.checks.length ? await captureReviewBaseline(options.workspaceRoot) : undefined;
	const receipt = await coding.invocation.invoke({
		toolId: "minipibot/project_verify",
		verb: "verify",
		effectiveArgs: { source: resolved.source, checkCount: resolved.checks.length, setDigest: resolved.setDigest },
		target: options.workspaceRoot,
		backend: "host:project-verify",
		effect: "write",
	}, coding.scope, {
		needsApproval: false,
		signal: options.signal,
		execute: async (_plan, scope, signal, callId) => {
			report = await runVerify({ config, results: coding.results }, {
				...options,
				signal,
				callId,
				scopeRef: managedScopeRef(config.stateDir, scope),
			});
			const summary = renderVerifyReceiptSummary({ acceptance: report.acceptance, verify: report });
			if (report.acceptance === "cancelled") return { text: "", error: "检查已取消" };
			const denied = report.checks.find((check) => check.terminal === "approval_denied");
			if (denied) return { text: "", error: summary, rejected: denied.reasonCode ?? "approval_denied" };
			if (report.checks.some((check) => ["exec_failed", "tool_error", "timed_out"].includes(check.terminal))) {
				return { text: "", error: summary };
			}
			return { text: summary };
		},
	});
	if (report && receipt.auditStatus === "committed") {
		const verified = { ...report, callId: receipt.callId, candidates: resolved.candidates };
		if (baseline) await saveVerificationEvidence(config.stateDir, coding.scope.chatKey, verified, baseline);
		return verified;
	}
	const reason = receipt.reasonCode ?? receipt.status;
	emitDiagnostic({ kind: "verify-stop", summary: `验证结算异常（${reason}）`, detail: `callId=${receipt.callId}`, chatKey: coding.scope.chatKey });
	return {
		workspaceRoot: options.workspaceRoot,
		callId: receipt.callId,
		source: resolved.source,
		candidates: resolved.candidates,
		checks: [],
		acceptance: options.signal?.aborted ? "cancelled" : receipt.status === "rejected" ? "blocked" : "unverified",
		rule: "empty_set",
		digest: `unavailable:invocation_${receipt.status}`,
		digestTruncated: false,
		setDigest: resolved.setDigest,
		startedAt: Date.now(),
		endedAt: Date.now(),
		reasons: [`验证结算异常（${reason}），未取得可用于交付验收的证据`],
	};
}

function failedCheck(report: VerifyReport) {
	return report.checks.find((check) => check.terminal === "exec_failed");
}

function fingerprint(report: VerifyReport): string | undefined {
	const check = failedCheck(report);
	return check && failureFingerprint({
		specId: check.specId,
		cmd: check.cmd,
		exitCode: check.exitCode,
		outputTail: check.failureOutput ?? check.reason ?? "",
	});
}

function settleDeliveryTask(
	deps: PiCodingAgentDeps, record: CodingTaskRecord, result: DeliveryResult, options: DeliveryOptions,
	selection: ReturnType<typeof resolveVerifyChecks>,
): void {
	const { acceptance, verify, sessionStatus } = result;
	const verification = renderVerifyReceiptSummary({ acceptance, verify });
	const interrupted = acceptance === "cancelled" || acceptance === "timed_out";
	const status = sessionStatus === "failed" ? "failed"
		: acceptance === "verified" || (sessionStatus === "ok" && acceptance === "unverified" && verify?.source === "none")
			? "completed" : "paused";
	deps.taskStore?.finish(record, {
		status, verification, acceptance: {
			status: acceptance, callId: verify?.callId,
			setDigest: (!selection.checks.length && record.acceptance?.checksRequired) ? record.acceptance.setDigest : selection.setDigest,
			digest: verify?.digest, checksRequired: Boolean(selection.checks.length || record.acceptance?.checksRequired),
			validatorsChanged: result.stopReason === "scope_tampered" || (record.acceptance?.validatorsChanged && !options.validatorsConfirmedAt),
			validatorsConfirmedAt: options.validatorsConfirmedAt ?? record.acceptance?.validatorsConfirmedAt,
		},
		remaining: status === "completed" ? undefined : "核对交付验收回执与工作区后从已确认边界继续。",
		unverifiedRuntime: interrupted,
	});
	// BRD-049 R2：编码宿主验收终态 → 离线推送（宿主注入回调；仅 completed 单终态触发，
	// 会话回注（交付回执）恒有之外的可选通道；去重键 = 任务 id + 终态，重放只计一次）。
	try {
		if (status === "completed" && deps.notify) {
			deps.notify({
				key: `coding:${record.id}:completed`,
				badge: `${ICON.ok} [local:pi] 编码任务完成`,
				label: record.title.slice(0, 60),
				keyline: `验收 ${acceptance} · 用时 ${formatCodingElapsed(Date.now() - record.createdAt)} · 任务 ${record.id}`,
				originChatKey: record.chatKey,
			});
		}
	} catch (err) {
		log.warn("[coding-delivery] terminal notify failed (fail-open):", (err as Error).message);
	}
	if (acceptance !== "verified" || !verify?.callId || !deps.experience) return;
	try {
		deps.experience.observeTask({
			chatKey: record.chatKey, projectRoot: record.workspaceRoot, taskSource: `任务 ${record.id}`,
			goal: record.goal, verification, changedFiles: record.changes.map((change) => change.path),
			correctionRules: [correctionsPrompt(deps.config, record.chatKey)].filter(Boolean),
		});
	} catch (error) {
		log.warn("[experience] observe failed:", (error as Error).message);
	}
}

export async function runPiCodingDelivery(deps: PiCodingAgentDeps, task: string, opts: DeliveryOptions = {}): Promise<DeliveryResult> {
	return deps.workspace.run(async (root) => {
		const { config } = deps;
		const started = Date.now();
		const remaining = () => Math.max(0, (opts.budgetMs ?? opts.timeoutMs ?? config.codingTimeoutMs) - (Date.now() - started));
		const timeout = () => Math.min(opts.timeoutMs ?? config.codingTimeoutMs, remaining());
		const runTurn = opts.runTurn ?? runPiCodingTurn;
		// 交付已持有工作区锁，委派和验证必须使用同一个固定根目录。
		const lockedDeps: PiCodingAgentDeps = {
			...deps,
			workspace: { root: () => root, run: (action) => action(root) },
		};
		const getChecks = () => resolveVerifyChecks({
			config, workspaceRoot: root, approvedChecks: opts.approvedChecks ?? (opts.approvedChecksFor ?? deps.approvedChecksFor)?.(root),
		});
		const selection = getChecks();
		const prior = opts.record?.acceptance;
		if (prior?.checksRequired && !selection.checks.length) {
			return {
				status: "failed", sessionStatus: "failed", acceptance: "blocked",
				text: "该任务此前要求宿主检查，当前没有可用检查。恢复原验收配置或批准方案后再续跑。",
				elapsedMs: Date.now() - started,
			};
		}
		if (prior?.setDigest && prior.setDigest !== selection.setDigest && !opts.validatorsConfirmedAt && opts.record) {
			deps.taskStore?.finish(opts.record, {
				status: "paused", acceptance: { ...prior, status: "verification_failed", validatorsChanged: true },
				verification: "交付验收暂停：与上次记录绑定的检查集已变化。",
				remaining: "审阅当前检查集并通过管理员命令确认后再续跑。",
			});
			return {
				status: "failed", sessionStatus: "failed", acceptance: "verification_failed", stopReason: "scope_tampered",
				text: `验收命令集已变化。请核对当前配置后用 /code resume ${opts.record.id} --confirm 确认范围。`,
				elapsedMs: Date.now() - started,
			};
		}
		const maxAttempts = opts.maxFixAttempts ?? config.verify.fixAttempts;
		const snapshot = opts.snapshotTestFiles ?? snapshotTestFiles;
		const baseline = selection.checks.length ? await snapshot(root).catch(() => undefined) : undefined;
		const record = opts.record ?? (!opts.readOnly && task.trim() && !opts.signal?.aborted && deps.authorize?.() !== false
			&& deps.taskStore && deps.chatKey && codingEntryGate(config).allowed
			? await deps.taskStore.create({ chatKey: deps.chatKey, owner: deps.owner ?? "", goal: task, workspaceRoot: root, engine: "pi", trackMode: "full" })
			: undefined);
		if (opts.record && opts.record.status !== "running" && deps.taskStore) deps.taskStore.finish(opts.record, { status: "running" });
		// BRD-040 R1 + R4：登记在途注册表 + 立即输出启动回执（取代 1.2s 沉默期）。
		const trackedId = opts.trackedId ?? record?.id ?? (deps.tracker && deps.chatKey ? `pi-${Date.now().toString(36)}` : undefined);
		const ownsTracker = Boolean(trackedId && deps.tracker && deps.chatKey && !opts.trackedId);
		if (ownsTracker && trackedId && deps.tracker && deps.chatKey) {
			deps.tracker.register({
				taskId: trackedId, chatKey: deps.chatKey, owner: deps.owner, workspaceRoot: root,
				engine: "pi", maxFixAttempts: maxAttempts,
			});
			deps.tracker.setPhase(trackedId, "running", { action: "委派编码子会话" });
		}
		if (opts.onProgress && trackedId) {
			const budgetMin = Math.max(1, Math.round((opts.budgetMs ?? opts.timeoutMs ?? config.codingTimeoutMs) / 60_000));
			opts.onProgress(`${ICON.agent} ${channelTag("pi")} 已启动 · ${trackedId}（预算 ${budgetMin} 分钟，可发 /code status 查进度或 /stop 中止）`);
		}
		// BRD-049 R3：pi 委派进度心跳（保底层，宿主 timer）——委派在途每
		// task.heartbeatMinutes（缺省 2）分钟经 onProgress 播报「编码进行中」；纯宿主 timer
		// 不依赖 SDK 事件流；播报走推送通道不进主 transcript；完成即停（finally 收口）。
		// 无 onProgress 通道（离线/--bg）时不启动任何 timer（零空转）。
		const heartbeat = startCodingHeartbeat({
			onProgress: opts.onProgress,
			taskId: trackedId ?? record?.id,
			intervalMs: opts.heartbeatIntervalMs ?? Math.max(60_000, (config.task.heartbeatMinutes ?? 2) * 60_000),
			minIntervalMs: opts.heartbeatIntervalMs !== undefined ? 1 : 1000,
		});
		const turn = async (input: string, options: PiCodingAgentRunOptions) => {
			try {
				return await runTurn(lockedDeps, input, { ...options, record, trackedId });
			} catch (error) {
				if (record) deps.taskStore?.finish(record, {
					status: "paused", remaining: "委派异常中断，请先核对在途操作与工作区。", unverifiedRuntime: true,
				});
				throw error;
			}
		};
		try {
		const startedTurn = await turn(task, { ...opts, timeoutMs: Math.max(1, timeout()) });
		let sessionStatus = startedTurn.status;
		let modelSummary = startedTurn.text;
		let fallback = sessionFallback(sessionStatus);
		let verify: VerifyReport | undefined;
		let fix: FixLoopReport | undefined;
		let stopReason: RepairStopReason | undefined;
		/** BRD-059 R3：预算拒绝文案（超限时随交付报告回给用户，说明哪条线被撞到） */
		let budgetDetail: string | undefined;
		let reviewBaseline: Awaited<ReturnType<typeof captureReviewBaseline>>;
		const scope: InvocationScope = opts.scope ?? deps.coding?.()?.scope ?? {
			botId: "local", subject: "coding-delivery", entry: "delivery", chatKey: deps.chatKey ?? "coding",
		};

		const checkScope = async () => {
			if (getChecks().setDigest !== selection.setDigest) return false;
			const current = await snapshot(root).catch(() => undefined);
			return Boolean(baseline && current && !testSnapshotTampered(baseline.files, current.files));
		};

		if (!fallback) {
			const coding = deps.coding?.() ?? createCodingInvocation(config, scope, deps.authorize);
			const verifyOnce = async () => {
				if (trackedId && deps.tracker) deps.tracker.setPhase(trackedId, "verifying", { action: `宿主检查（${selection.checks.length} 项）` });
				if (selection.checks.length) opts.onProgress?.(`${ICON.search} [验证] 运行宿主检查（${selection.checks.length} 项）`);
				reviewBaseline = selection.checks.length ? await captureReviewBaseline(root) : undefined;
				return runManagedVerification(config, { ...coding, scope, invocation: opts.invoke ?? coding.invocation }, {
					workspaceRoot: root,
					checks: selection.checks,
					source: selection.source,
					gate: deps.bashGate,
					chatKey: deps.chatKey,
					authorize: deps.authorize,
					signal: opts.signal,
					budgetMs: remaining(),
				}, selection, opts.runVerify, false);
			};

			if (getChecks().setDigest === selection.setDigest && (!selection.checks.length || await checkScope())) verify = await verifyOnce();
			else stopReason = "scope_tampered";

			const rounds: FixLoopRound[] = [];
			const fingerprints: string[] = [];
			const firstFailure = verify && fingerprint(verify);
			if (firstFailure) fingerprints.push(firstFailure);
			if (verify?.acceptance === "verification_failed" && maxAttempts > 0 && startedTurn.executionBlocked) {
				stopReason = "approval_denied";
			} else if (verify?.acceptance === "verification_failed" && maxAttempts > 0) {
				// BRD-059 R2：卡死规则（task.stuckRule 缺省关）。开启时按轮记录「失败检查数」，
				// 连续 3 次不下降即判卡死——与 repeat_fingerprint 互补（后者判同样失败重复，本条判
				// 失败在变但数量不减的原地打转）。关闭时 failingHistory 恒 undefined，判定路径不变。
				const failingHistory: number[] | undefined = config.task.stuckRule ? [failingCountOf(verify)] : undefined;
				while (verify) {
					const stop = nextRepairStop({
						attempts: rounds.length,
						maxAttempts,
						fingerprints,
						lastChecks: verify.checks,
						remainingBudgetMs: remaining(),
						signalAborted: Boolean(opts.signal?.aborted),
						failingHistory,
					});
					if (stop) { stopReason = stop.reason; break; }
					if (verify.acceptance !== "verification_failed") break;
					if (!(await checkScope())) { stopReason = "scope_tampered"; break; }
					if (timeout() <= 0) { stopReason = "budget_exhausted"; break; }
					// BRD-059 R3：Run 预算（缺省关）。同一 runId 跨修复轮累积，超限只拦新一步、不杀在途。
					const budget = checkRunBudget(trackedId ?? record?.id, runBudgetLimits());
					if (!budget.allowed) { stopReason = "budget_exhausted"; budgetDetail = budget.detail; break; }

					const excerpts = verify.checks.filter((check) => check.terminal === "exec_failed").slice(0, 2)
						.map((check) => `- [${check.scope}] \`${check.cmd}\`：${check.reason ?? check.terminal}
${check.failureOutput?.slice(0, 1500) ?? ""}${check.artifactRef ? `
证据 ${check.artifactRef}` : ""}`)
						.join("\n");
					// BRD-051 R3 检查点 B（定向修复边界）：进修复轮前消费一条 /steer 转向指令注入修复提示
					//（修复即受影响轮，注入此处与工具边界同语义；消费一次即出队）。
					const steerNote = deps.steer?.consume();
					const repairTask = `${task}${steerNote ? `

【宿主通知 · 用户中途转向要求】${steerNote}
（修复时请立即按此调整后续步骤）` : ""}

[定向修复] 宿主验证发现以下失败：
${excerpts}
严禁修改/删除测试文件、断言与验证配置。`;
					const repairRound = rounds.length + 1;
					if (trackedId && deps.tracker) deps.tracker.setPhase(trackedId, "fixing", { fixRound: repairRound, action: `定向修复第 ${repairRound}/${maxAttempts} 轮` });
					opts.onProgress?.(`${ICON.tool} [修复 ${repairRound}/${maxAttempts}] 针对失败检查定向修复`);
					const repair = await turn(repairTask, {
						...opts, timeoutMs: timeout(), onDelta: undefined,
					});
					modelSummary = repair.text;
					const index = rounds.length + 1;
					if (repair.status !== "ok") {
						sessionStatus = repair.status;
						fallback = sessionFallback(repair.status);
						rounds.push({ index, verdict: fallback?.acceptance ?? "unverified" });
						if (repair.status === "cancelled") stopReason = "cancelled";
						if (repair.status === "timed_out") stopReason = "budget_exhausted";
						break;
					}
					if (repair.executionBlocked) {
						stopReason = "approval_denied";
						rounds.push({ index, verdict: "blocked" });
						break;
					}
					if (!(await checkScope())) {
						stopReason = "scope_tampered";
						rounds.push({ index, verdict: "verification_failed" });
						break;
					}

					verify = await verifyOnce();
					if (failingHistory) failingHistory.push(failingCountOf(verify));
					const current = fingerprint(verify);
					if (current) fingerprints.push(current);
					rounds.push({ index, fingerprint: current, verdict: verify.acceptance });
					emitDiagnostic({ kind: "verify-stop", summary: `定向修复第 ${index} 轮验收：${verify.acceptance}`,
						detail: `fingerprint=${current?.slice(0, 12) ?? "-"} callId=${verify.callId ?? "-"}`, chatKey: deps.chatKey });
					if (verify.acceptance === "verified") break;
				}
				fix = { attempts: rounds.length, rounds, stopReason };
			}
		}

		if (verify && (getChecks().setDigest !== selection.setDigest
			|| (verify.acceptance === "verified" && !(await checkScope())))) stopReason = "scope_tampered";
		if (!opts.runVerify && verify && !opts.signal?.aborted) verify = await refreshVerification(verify);
		if (opts.signal?.aborted || verify?.acceptance === "cancelled") stopReason = "cancelled";
		if (stopReason) emitDiagnostic({ kind: "verify-stop", summary: `编码交付停止（${stopReason}）`, chatKey: deps.chatKey });
		if (stopReason === "scope_tampered" && verify) {
			verify = { ...verify, acceptance: "verification_failed", digest: "unavailable:scope_changed",
				reasons: ["验证范围发生变化，需要人工审查后重新验证", ...verify.reasons] };
		}
		const acceptance = stopReason === "cancelled" ? "cancelled"
			: stopReason === "approval_denied" && fix?.rounds.at(-1)?.verdict === "blocked" ? "blocked"
			: fallback?.acceptance ?? (stopReason === "scope_tampered" ? "verification_failed" : verify?.acceptance ?? "unverified");
		if (trackedId && deps.tracker) deps.tracker.setPhase(trackedId, "settling", { action: "生成交付报告" });
		// BRD-059 R3：交付结算即释放 Run 预算记账（跨修复轮累积到此为止；无预算时零影响）。
		resetRunBudget(trackedId ?? record?.id);
		const report = renderDeliveryReport({
			sessionStatus, acceptance, workspaceRoot: root,
			modelSummary, verify, fix, stopReason, skipReason: fallback?.reason,
		});
		const confirmation = opts.validatorsConfirmedAt ? "\n\n本轮验收以管理员确认后的验证范围为基线。" : "";
		// BRD-051 R3：任务结算即清残余转向指令（含取消/超时全路径），未消费项在交付文本诚实披露。
		const droppedSteers = deps.steer?.drain() ?? [];
		const droppedNote = droppedSteers.length
			? `\n\n${ICON.info} 未消费的转向指令已随任务结束移除：${droppedSteers.map((s) => `「${s}」`).join("、")}`
			: "";
		const result = { status: sessionStatus, text: `${modelSummary}\n\n${report}${confirmation}${droppedNote}`, sessionStatus, acceptance, verify, fix, stopReason, elapsedMs: Date.now() - started };
		if (acceptance === "verified" && verify && !opts.runVerify) {
			await saveVerificationEvidence(config.stateDir, scope.chatKey, verify, reviewBaseline);
		}
		if (record) {
			settleDeliveryTask(deps, record, result, opts, selection);
			if (record.status !== "completed") result.text += `\n\n任务 ${record.id} 已记录。可用 /code status ${record.id} 核对，再用 /code resume ${record.id} 继续。`;
		}
		return result;
		} finally {
			// BRD-051 R3：异常退出路径同样清空残余转向指令，防污染同一会话的下一次编码任务。
			deps.steer?.drain();
			heartbeat.stop(); // BRD-049 R3：委派收尾即停（无论成败/中止）
			if (ownsTracker && trackedId && deps.tracker) deps.tracker.end(trackedId);
		}
	});
}

/**
 * BRD-051 R2③：后台终态判定（纯函数，runBackground pi 分支头行单点）。
 *
 * 验收语义细分——宿主验证未通过/阻塞/暂停不冒充「后台任务完成」（2026-12-26 实发口径：
 * 旧映射只看会话状态 sessionStatus，验证失败时会话仍 ok → 头行误报完成）。note 为头行
 * 直给原因；详细证据恒在交付报告正文（不因头行精简而丢失）。
 */
/** 失败检查数（BRD-059 R2 进度数字口径：非 pass 的检查数）。 */
function failingCountOf(verify: VerifyReport): number {
	return verify.checks.filter((check) => check.terminal !== "pass").length;
}

export function piDeliveryVerdict(result: {
	status: SessionStatus;
	acceptance: AcceptanceStatus;
	verify?: VerifyReport;
	stopReason?: RepairStopReason;
}): { verdict: "ok" | "failed" | "cancelled" | "timed_out"; note?: string } {
	if (result.status === "cancelled") return { verdict: "cancelled" };
	if (result.status === "timed_out") return { verdict: "timed_out" };
	// 交付成立 = 会话正常结束且（已验证，或本就无验证范围 source=none）。
	const deliveredOk = result.status === "ok"
		&& (result.acceptance === "verified" || (result.acceptance === "unverified" && result.verify?.source === "none"));
	if (deliveredOk) return { verdict: "ok" };
	const failedChecks = (result.verify?.checks ?? []).filter((check) => check.terminal === "exec_failed").length;
	const note = result.stopReason === "scope_tampered" && !result.verify
		? "验收范围已变化，已暂停待确认（/code resume <任务号> --confirm）"
		: result.acceptance === "verification_failed"
			? `宿主验证未通过${failedChecks ? `（失败 ${failedChecks} 项）` : ""}`
			: result.acceptance === "blocked"
				? "验证命令未获批准，任务阻塞"
				: `验收状态 ${result.acceptance}（详见交付报告）`;
	return { verdict: "failed", note };
}

/**
 * BRD-051 R2③：外部引擎回执尾部的宿主验证确认块（inline /code 与 --bg 共用单点）。
 *
 * 外部引擎接入宿主验证前先确认验证范围和工作区基线：建议范围现检测（config / 已批准方案，
 * 与 pi 交付同一 resolveVerifyChecks 单源）+ 基线取任务记录创建时的 gitHead；无检查集返回
 * 空串不出卡（无可确认范围，回执维持现状）。执行入口 = /code verify <任务号>（管理员显式
 * 确认后才跑检查；验证命令照常过审批门禁）。
 */
export async function externalVerifyOffer(
	config: PiCodingAgentDeps["config"],
	workspaceRoot: string,
	taskId: string,
	baseline?: { gitHead?: string },
	approvedChecksFor?: (root: string) => readonly VerifyCheckSpec[] | undefined,
): Promise<string> {
	const selection = resolveVerifyChecks({ config, workspaceRoot, approvedChecks: approvedChecksFor?.(workspaceRoot) });
	if (!selection.checks.length) return "";
	const cmds = selection.checks.map((check) => check.cmd).slice(0, 3).join("；");
	const source = selection.source === "config" ? "config" : "已批准方案";
	const head = baseline?.gitHead ? baseline.gitHead.slice(0, 8) : "无 git 基线";
	return [
		`宿主验证（可选）· 建议范围（${source}）${selection.checks.length} 项：${cmds}${selection.checks.length > 3 ? "…" : ""}`,
		`基线 HEAD ${head} · 回复 /code verify ${taskId} 执行宿主验证（命令过审批门禁；范围/基线变化需 --confirm）。`,
	].join("\n");
}
