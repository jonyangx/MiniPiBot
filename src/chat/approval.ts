import type { WorkspaceTaskPlan } from "./approval-envelope.ts";
import { readableError } from "../infra/error-message.ts";
import { randomUUID } from "node:crypto";
import { MAX_SCRIPT_CHARS, type ShellScriptResult } from "../../tools/script-shell.ts";
import { sameExecutionSnapshot, snapshotInvalidReason, type ExecutionSnapshot } from "../../tools/coding-backend.ts";
import { assessRisk, assessScriptRisk, captureVerdict, impactPreview, MAX_APPROVAL_COMMAND_CHARS, parseCommandSegments, requiresIndividualApproval, requiresIndividualForPending } from "../../tools/risk.ts";
import { lineChangeStats } from "./line-diff.ts";
import type { TrashCtx } from "../infra/trash.ts";
import { log } from "../infra/logger.ts";
import { ICON, RISK } from "./ui.ts";
import {
	APPROVAL_ID_RE,
	DEFAULT_PENDING_MAX,
	DEFAULT_PENDING_TTL_MS,
	DEFAULT_WAIT_LIMIT,
	LATER_MAX_EXTENSIONS,
	LATER_MAX_TOTAL_MS,
	REMIND_BEFORE_MS,
	SUMMARY_MERGE_WINDOW_MS,
	approvalAck,
	approvalOutcomeNote,
	describePendingCommands,
	formatExecutedReply,
	formatApprovalCommand,
	normalizeScript,
	parseDuration,
	planApprovalCard,
	relativeTime,
	renderManagedQuery,
	renderPendingCard,
	scriptApprovalHash,
	shouldResumeOnApproval,
	summaryCard,
	type ApprovalGateOptions,
	type ApprovalMessage,
	type ApprovalOutcomeEvent,
	type ApprovalTelemetry,
	type ExecutedReply,
	type PendingCommand,
	type PendingKind,
	type WaitOutcome,
} from "./approval-cards.ts";
import { ApprovalStore, isRecoverableApproval } from "./approval-store.ts";
import { redactText } from "../infra/redact.ts";
import { scrubTaskText } from "../ops/task-notify.ts";
import { WaiterTracker } from "./approval-waiter.ts";
import { executePending, maybeSuggestRule, runScriptRepair } from "./approval-exec.ts";

interface ApprovalRequest {
	authorizationOnly?: boolean;
	kind?: PendingKind; goal?: string; why?: string; mode?: "ro" | "rw"; card?: string; ttlMs?: number;
	snapshot?: ExecutionSnapshot; verdict?: "allow" | "deny" | "ask";
	plan?: WorkspaceTaskPlan;
	approvalId?: string;
	mountWorkspaceRoot?: string;
	executeManaged?: (scope: "once" | "session" | "always") => Promise<string | ExecutedReply>;
	denyManaged?: () => void;
	allowedScopes?: Array<"once" | "session" | "always">;
}


/**
 * [新增] 装配 trash 上下文 → impactPreview 标注 deps（ImpactDeps.trashVerdict 注入点）。
 * off / retentionDays=0 → undefined（零标注，BR-005/BR-007）；启用时 verdict 闭包绑定
 * captureVerdict 判定单点（roots/stateDir 来自同一装配上下文——与执行拦截同源，TC-0013）。
 */
function isLocalLikeBackend(snapshot?: ExecutionSnapshot): boolean {
	return !snapshot || snapshot.backend === "local" || snapshot.backend === "sandbox";
}

function trashPreviewDeps(trash: TrashCtx | undefined, workspaceRoot?: string): { verdict: (absPath: string) => ReturnType<typeof captureVerdict>; retentionDays: number } | undefined {
	if (!trash || !trash.config.enabled || !(trash.config.retentionDays > 0)) return undefined;
	const base = trash.config.roots ?? [];
	const roots = trash.includeWorkspaceRoot && workspaceRoot && !base.includes(workspaceRoot) ? [...base, workspaceRoot] : base;
	const { stateDir, config } = trash;
	return {
		verdict: (absPath) => captureVerdict(absPath, { roots, enabled: true, retentionDays: config.retentionDays, stateDir }),
		retentionDays: config.retentionDays,
	};
}

/**
 * BRD-050 R3：脚本修订增量描述（superseded 卡）——同一 chatKey 新脚本替换未结算旧脚本时，
 * 让用户看清「改了什么」而不必逐行对比两版脚本：
 * - 变更行 ≤20 行且变更占比 ≤50% → 内联行级 diff（-/+ 行，computeLineDiff 同源 skill-evolution）；
 * - 否则只给变更行数（完整脚本恒在卡内保留，绝不摘要省略正文）。
 */
function describeScriptRevision(before: string, after: string): string {
	const stats = lineChangeStats(before, after);
	const changed = stats.removed + stats.added;
	const total = stats.unchanged + changed;
	if (changed > 20 || (total > 0 && changed / total > 0.5)) {
		return `\n\n${ICON.note} 修订规模：新增 ${stats.added} 行 / 删除 ${stats.removed} 行，请审阅下方完整脚本。`;
	}
	return `\n\n${ICON.note} 修订增量（+${stats.added} 行 / -${stats.removed} 行）：\n${stats.ops.join("\n")}`;
}


/**
 * Hermes 式三级命令审批（管理员单聊，BRD-001 重构）+ BRD-014 Smart Approve：
 * - R3 多请求队列、同命令去重、汇总卡、/approve all（不含高风险）、/deny all；
 * - R2 同步等待（requestAndWait）与 R1 编码执行快照忠实；
 * - R8 韧性（到期前提醒、/approve later、approvals-pending.json 重启恢复）；
 * - R6 风险分级卡片 + 影响预览 + /undo 撤销快照 + 数字快捷回复（1/2/0）。
 * 敏感目标与硬拒清单在 bash 分类层先行拒绝，永远不可经审批放行（不变量）。
 */
export class ApprovalGate {
	private readonly options: ApprovalGateOptions;
	private readonly store: ApprovalStore;
	private readonly waiters: WaiterTracker;
	/** 每 chatKey 多个并存 pending（BRD-014 R3）：chatKey → (seq → pending)。 */
	private readonly pending = new Map<string, Map<number, PendingCommand>>();
	/** 每 chatKey 序号计数器（持久化保持）。 */
	private readonly seqCounters = new Map<string, number>();
	private readonly active = new Set<Promise<string>>();
	private readonly claimed = new Set<PendingCommand>();
	private readonly summaryTimers = new Map<string, ReturnType<typeof setTimeout>>();
	private closing = false;

	constructor(options: ApprovalGateOptions) {
		this.options = options;
		this.store = new ApprovalStore({
			stateDir: options.stateDir,
			now: () => this.now(),
			maxAlways: options.maxAlways,
			sessionTtlMs: options.sessionTtlMs,
		});
		this.waiters = new WaiterTracker(options.waitLimit ?? DEFAULT_WAIT_LIMIT);
	}

	private now(): number { return this.options.now?.() ?? Date.now(); }

	private track(work: Promise<string>): Promise<string> {
		this.active.add(work);
		void work.then(() => this.active.delete(work), () => this.active.delete(work));
		return work;
	}

	/* ---------------- pending 集合操作（BRD-014 R3） ---------------- */

	private pendingsOf(chatKey: string): PendingCommand[] {
		const map = this.pending.get(chatKey);
		if (!map) return [];
		return [...map.values()].sort((a, b) => a.seq - b.seq);
	}

	private nextSeq(chatKey: string): number {
		const next = (this.seqCounters.get(chatKey) ?? 0) + 1;
		this.seqCounters.set(chatKey, next);
		return next;
	}

	private insertPending(pending: PendingCommand): void {
		const map = this.pending.get(pending.chatKey) ?? new Map<number, PendingCommand>();
		map.set(pending.seq, pending);
		this.pending.set(pending.chatKey, map);
	}

	private removePending(pending: PendingCommand): void {
		const map = this.pending.get(pending.chatKey);
		if (!map) return;
		map.delete(pending.seq);
		if (!map.size) this.pending.delete(pending.chatKey);
	}

	private persistPendings(): boolean {
		return this.store.persistPendings(this.seqCounters, this.pending, this.claimed);
	}

	private claim(pendings: PendingCommand[]): boolean {
		for (const pending of pendings) {
			this.removePending(pending);
			if (pending.kind !== "managed" && !pending.authorizationOnly) this.claimed.add(pending);
		}
		if (this.persistPendings() || pendings.every((pending) => pending.kind === "managed")) return true;
		for (const pending of pendings) {
			this.claimed.delete(pending);
			this.insertPending(pending);
		}
		return false;
	}

	private emit(chatKey: string, kind: ApprovalOutcomeEvent["kind"], pending: PendingCommand, result?: string, execution?: ExecutedReply, denyReason?: string): void {
		this.store.recordHistory(chatKey, kind, pending.command);
		this.store.rememberSettledId(chatKey, pending.approvalId, kind);
		if (pending.quiet) return;
		try {
			this.options.onOutcome?.({
				chatKey, kind, pendingKind: pending.kind, denyReason,
				command: pending.command.slice(0, 160), result: result?.slice(0, 1500),
				exitCode: execution?.exitCode, terminal: execution?.terminal,
			});
		} catch (err) {
			log.warn("[approval] outcome callback failed:", (err as Error).message);
		}
	}

	private async safePush(chatKey: string, text: string): Promise<boolean> {
		try {
			if (!this.options.push) return false;
			await this.options.push(chatKey, text);
			return true;
		} catch (err) {
			log.warn("[approval] push card failed:", (err as Error).message);
			return false;
		}
	}

	private noteCardSent(chatKey: string, pendings: PendingCommand[]): void {
		const now = this.now();
		for (const pending of pendings) pending.pushedAt ??= now;
		this.options.telemetry?.noteCardPushed(chatKey);
		this.options.telemetry?.recordCardIssued();
		this.persistPendings();
	}

	private queueSummary(chatKey: string, delayMs: number, rateLimited: boolean): void {
		if (this.summaryTimers.has(chatKey)) return;
		const timer = setTimeout(() => {
			this.summaryTimers.delete(chatKey);
			const commands = this.pendingsOf(chatKey).filter((p) => p.kind === "command" && !p.authorizationOnly && p.expires > this.now());
			if (!commands.some((p) => p.pushedAt === undefined)) return;
			const remaining = this.options.telemetry?.nextCardDelay?.(chatKey) ?? 0;
			if (remaining > 0) {
				this.queueSummary(chatKey, remaining, true);
				return;
			}
			const extra = rateLimited ? `${ICON.queue} 出卡频率过高，已合并为汇总卡。` : undefined;
			void this.safePush(chatKey, summaryCard(commands, this.options.pendingTtlMs ?? DEFAULT_PENDING_TTL_MS, extra, this.options.sandboxNote?.()))
				.then((sent) => {
					if (sent) this.noteCardSent(chatKey, commands);
					else for (const pending of commands) {
						if (pending.pushedAt === undefined && this.pending.get(chatKey)?.get(pending.seq) === pending) {
							this.settleWithoutRun(pending, "superseded");
						}
					}
				});
		}, delayMs);
		timer.unref();
		this.summaryTimers.set(chatKey, timer);
	}

	private cancelSummaries(): void {
		for (const timer of this.summaryTimers.values()) clearTimeout(timer);
		this.summaryTimers.clear();
	}

	private async assessPendingRisk(command: string, snapshot?: ExecutionSnapshot): Promise<{ risk: PendingCommand["risk"]; impact?: string }> {
		const segments = parseCommandSegments(command);
		const risk = assessRisk(segments);
		if (risk.risk === "low") return { risk: { risk: risk.risk, reversible: risk.reversible }, impact: undefined };
		// [修改] impact 尾部拼接 trash 标注（tools/risk.ts trashImpactAnnotation 单点，经
		// ImpactDeps.trashVerdict 注入保持 impactPreview 纯函数）。仅删除/移动分支生效；
		// off（未注入 trash 上下文）不追加任何标注（BR-005/BR-007/EX-008）。标注与执行拦截
		// 共用 parseLiteralDeletionTargets + captureVerdict 同源判定（TC-0013 一致性）；
		// 解析失败/异常 fail-closed 标「不可恢复」（宁可错报不可恢复，不可错报可恢复）。
		// 应用规则：BR-007（卡面标注与执行结局同源判定）；BR-008（不改分类与放行链）。
		// 用例文档：docs/domains/002-reversible-deletion/usecases/001-trash-capture/usecase.md
		const trashDeps = trashPreviewDeps(this.options.trash, snapshot?.workspaceRoot);
		const impact = isLocalLikeBackend(snapshot)
			? await impactPreview(command, snapshot?.cwd ?? this.options.stateDir, trashDeps ? { trashVerdict: trashDeps.verdict, trashRetentionDays: trashDeps.retentionDays } : undefined) : undefined;
		return { risk: { risk: risk.risk, reversible: risk.reversible }, impact };
	}

	/**
	 * BRD-050 R3：脚本卡语义风险预览——tools/risk.ts assessScriptRisk 单点
	 * （逐行静态聚合最高档 + 删除/移动行影响预览 + 动态路径诚实标注）。
	 * 非本地后端不逐行展开影响预览（cwd 语义不适用），保留风险档与动态标注。
	 */
	private async assessScriptPendingRisk(script: string, snapshot?: ExecutionSnapshot): Promise<{ risk: PendingCommand["risk"]; impact?: string }> {
		const local = isLocalLikeBackend(snapshot);
		const trashDeps = trashPreviewDeps(this.options.trash, snapshot?.workspaceRoot);
		const { risk, impact } = await assessScriptRisk(script, snapshot?.cwd ?? this.options.stateDir, trashDeps ? { trashVerdict: trashDeps.verdict, trashRetentionDays: trashDeps.retentionDays } : undefined, { preview: local });
		return { risk: { risk: risk.risk, reversible: risk.reversible }, impact };
	}

	/** R8.3：重启恢复（serve 启动时调用一次）。 */
	restorePersisted(): ReturnType<ApprovalStore["restorePendings"]> {
		const result = this.store.restorePendings(this.seqCounters, (p) => this.insertPending(p));
		this.persistPendings();
		if (result.restored.length) log.info("[approval] pendings restored after restart", { restored: result.restored.length });
		return result;
	}

	/* ---------------- 请求入口 ---------------- */

	hasPendingCommand(chatKey: string, command: string): boolean {
		return this.pendingsOf(chatKey).some(p => p.expires > this.now() && !p.authorizationOnly && p.command === command);
	}

	pendingActions(chatKey: string) {
		const now = this.now();
		return this.pendingsOf(chatKey).filter(p => p.expires > now).map(p => ({
			seq: p.seq, kind: p.kind, expires: p.expires, risk: p.risk?.risk,
			// 2026-12-26 修复「先截断后脱敏」：长 tmpdir 路径在 slice 处被切掉 /tmp/ 标记后，
			// 下游 scrub 不命中、路径片段以原文进卡面/收件箱摘要——先脱敏再截断（BRD-051 §4 红线）。
			title: scrubTaskText(redactText(p.goal ?? p.command), this.options.stateDir).slice(0, 80),
		}));
	}

	async request(meta: ApprovalMessage, command: string, opts?: ApprovalRequest): Promise<string | null> {
		return this.submit(meta, command, opts);
	}

	private async submit(meta: ApprovalMessage, command: string, opts?: ApprovalRequest, onPending?: (pending: PendingCommand) => void): Promise<string | null> {
		if (this.closing) return `${ICON.warn} 审批服务正在关闭，请重试。`;
		if (!this.options.isAllowed(meta)) return `${ICON.deny} 仅管理员可使用命令审批。`;
		const kind = opts?.kind ?? "command";
		const normalized = kind === "command" ? command : kind === "script" ? normalizeScript(command) : command.trim();
		if (!normalized.trim()) return null;
		if (kind === "command" && (command.length > MAX_APPROVAL_COMMAND_CHARS || command.includes("\0"))) {
			return `${ICON.warn} 命令含无效字符或超过 ${MAX_APPROVAL_COMMAND_CHARS} 字符，请调整后重新提交。`;
		}
		if (kind === "mount") {
			if (this.options.mountGranted?.(normalized, meta.chatKey, opts?.mountWorkspaceRoot, opts?.mode)) return null;
		} else if (!opts?.authorizationOnly && !requiresIndividualForPending(kind, normalized)
			&& this.store.scopeGranted(meta.chatKey, kind, normalized, opts?.snapshot)) return null;

		await this.sweep();

		// 先完成异步风险评估，再做去重/淘汰/入队，防止并发请求跨 await 竞态写入重复项。
		let risk: PendingCommand["risk"];
		let impact: string | undefined;
		if ((kind === "command" || kind === "script") && !opts?.authorizationOnly) {
			({ risk, impact } = kind === "script"
				? await this.assessScriptPendingRisk(normalized, opts?.snapshot)
				: await this.assessPendingRisk(normalized, opts?.snapshot));
		}

		if (this.closing) return `${ICON.warn} 审批服务正在关闭，请重试。`;
		const ttlMs = opts?.ttlMs ?? this.options.pendingTtlMs ?? DEFAULT_PENDING_TTL_MS;
		const now = this.now();

		let supersededNote: string | undefined;
		if (kind === "script" || kind === "task" || kind === "repair" || kind === "plan") {
			for (const existing of this.pendingsOf(meta.chatKey)) {
				if (existing.kind !== kind) continue;
				log.info("[approval] superseded pending", { chatKey: meta.chatKey, old: existing.command.slice(0, 120), kind: existing.kind });
				this.settleWithoutRun(existing, "superseded");
				const oldLabel = existing.kind === "script" ? "脚本" : existing.kind === "task" ? "任务工作单" : existing.kind === "repair" ? "自修发布" : "任务计划";
				supersededNote = `${ICON.note} 注意：此审批卡已替换你之前的待批请求（${oldLabel} #${existing.seq}），旧请求不会执行。`;
				// BRD-050 R3：脚本修订增量——让用户看到「改了什么」，不必对比两版全文。
				if (kind === "script" && existing.command !== normalized) {
					supersededNote += describeScriptRevision(existing.command, normalized);
				}
			}
		} else {
			const duplicate = kind === "managed"
				? this.pendingsOf(meta.chatKey).find((p) => p.kind === "managed" && !!opts?.approvalId && p.approvalId === opts.approvalId)
				: this.pendingsOf(meta.chatKey).find((p) => p.kind === kind && p.command === normalized && p.mode === opts?.mode
					&& p.authorizationOnly === opts?.authorizationOnly && p.mountWorkspaceRoot === opts?.mountWorkspaceRoot && sameExecutionSnapshot(p.snapshot, opts?.snapshot));
			if (duplicate && opts?.authorizationOnly) return "相同授权正在等待确认。";
			if (duplicate) {
				duplicate.expires = now + ttlMs;
				onPending?.(duplicate);
				this.waiters.resetTimer(duplicate, duplicate.expires - now, () => this.settleExpired(duplicate));
				this.persistPendings();
				return `${ICON.queue} 相同请求已在待批队列（#${duplicate.seq}），已刷新时限。`;
			}
		}

		let evictedNote: string | undefined;
		const existing = this.pendingsOf(meta.chatKey);
		if (existing.length >= (this.options.pendingMax ?? DEFAULT_PENDING_MAX)) {
			const oldest = existing[0]!;
			log.info("[approval] pending overflow: oldest settled as expired", { chatKey: meta.chatKey, seq: oldest.seq });
			this.settleWithoutRun(oldest, "expired");
			evictedNote = `${ICON.note} 注意：最早的请求 #${oldest.seq} 已因队列上限按超时结算（未执行）。`;
		}

		const pending: PendingCommand = {
			chatKey: meta.chatKey,
			seq: this.nextSeq(meta.chatKey),
			command: normalized, kind, mode: opts?.mode, mountWorkspaceRoot: opts?.mountWorkspaceRoot,
			expires: now + ttlMs, createdAt: now, ttlMs,
			goal: opts?.goal, extensions: 0,
			risk, impact, authorizationOnly: opts?.authorizationOnly, snapshot: opts?.snapshot, verdict: opts?.verdict,
			plan: opts?.plan,
			approvalId: opts?.approvalId ?? randomUUID(),
			executeManaged: opts?.executeManaged,
			denyManaged: opts?.denyManaged,
			allowedScopes: opts?.allowedScopes,
		};
		this.insertPending(pending);
		if (!this.persistPendings() && isRecoverableApproval(pending)) {
			this.removePending(pending);
			return `${ICON.warn} 审批请求未能持久化，操作未启动。`;
		}
		onPending?.(pending);
		if (!this.pending.get(meta.chatKey)?.has(pending.seq)) return "";

		if (supersededNote || evictedNote) supersededNote = [supersededNote, evictedNote].filter(Boolean).join("\n");
		const sandboxNote = this.options.sandboxNote?.();
		if (this.options.push) {
			if (kind === "command" && !opts?.card && !opts?.authorizationOnly) {
				const rateDelay = this.options.telemetry?.nextCardDelay?.(meta.chatKey) ?? 0;
				const mergeWindow = existing.some((p) => p.kind === "command" && p.pushedAt !== undefined && now - p.pushedAt < SUMMARY_MERGE_WINDOW_MS);
				if (rateDelay > 0 || mergeWindow || this.summaryTimers.has(meta.chatKey)) {
					this.queueSummary(meta.chatKey, Math.max(rateDelay, SUMMARY_MERGE_WINDOW_MS), rateDelay > 0);
					return `${ICON.queue} 待批命令 #${pending.seq} 已入队，将随汇总卡送达。请勿重复提交。`;
				}
			}
			const card = renderPendingCard(pending, { card: opts?.card, why: opts?.why, ttlMs, supersededNote, sandboxNote, withPlanTtl: true });
			if (!(await this.safePush(meta.chatKey, card))) {
				if (this.pending.get(meta.chatKey)?.get(pending.seq) === pending) this.settleWithoutRun(pending, "superseded");
				return `${ICON.warn} 审批卡发送失败，待批请求已结束。`;
			}
			this.noteCardSent(meta.chatKey, [pending]);
			return approvalAck(normalized, kind, this.options.resumeNotify?.() ?? true, pending.seq);
		}
		return renderPendingCard(pending, { card: opts?.card, why: opts?.why, ttlMs, supersededNote, sandboxNote, withPlanTtl: false });
	}

	/** BRD-014 R2：同步等待（in-turn wait）。 */
	async requestAndWait(meta: ApprovalMessage, command: string, opts?: {
		why?: string; snapshot?: ExecutionSnapshot; signal?: AbortSignal; authorizationOnly?: boolean;
		suspend?: () => void; resume?: () => void;
	}): Promise<WaitOutcome> {
		if (opts?.signal?.aborted) return { status: "aborted" };
		if (opts?.authorizationOnly && !this.options.push) return { status: "fallback", receipt: "无审批通道" };
		let waiting: Promise<WaitOutcome> | undefined;
		const cardText = await this.submit(meta, command, { why: opts?.why, snapshot: opts?.snapshot, authorizationOnly: opts?.authorizationOnly }, (pending) => {
			waiting = this.waiters.attach(pending, {
				signal: opts?.signal,
				suspend: opts?.suspend,
				resume: opts?.resume,
				timeoutMs: pending.expires - this.now(),
				onAbort: () => {
					this.removePending(pending);
					this.persistPendings();
				},
				onExpire: () => this.settleExpired(pending),
			});
			if (!waiting && opts?.authorizationOnly) this.removePending(pending);
		});
		if (waiting) return waiting;
		if (opts?.authorizationOnly) return { status: "fallback", receipt: cardText };
		if (opts?.signal?.aborted) return { status: "aborted" };
		return cardText === null ? { status: "granted" } : { status: "fallback", receipt: cardText };
	}

	/** A version trial always requires fresh approval of its exact script. */
	async requestScriptTrial(meta: ApprovalMessage, script: string, test: (result: ShellScriptResult) => Promise<string>, context?: {
		title?: string; checks?: readonly unknown[]; validate?: () => Promise<boolean>; push?: boolean;
	}): Promise<string> {
		const unavailable = (message: string) => {
			if (context?.push) throw new Error(message);
			return `${ICON.warn} ${message}`;
		};
		if (this.closing || !this.options.isAllowed(meta) || !this.options.executeScript) return unavailable("当前会话无法审批脚本试跑。");
		if (!script.trim() || script.length > MAX_SCRIPT_CHARS) return unavailable("试跑脚本为空或超过长度上限。");
		await this.sweep();
		if (this.closing || !this.options.isAllowed(meta)) return unavailable("当前会话无法审批脚本试跑。");
		const approvalId = randomUUID();
		const ttlMs = this.options.pendingTtlMs ?? DEFAULT_PENDING_TTL_MS;
		const pending: PendingCommand = {
			chatKey: meta.chatKey, seq: this.nextSeq(meta.chatKey),
			command: script.trim(), kind: "script",
			expires: this.now() + ttlMs,
			createdAt: this.now(), extensions: 0, test, approvalId, allowedScopes: ["once"], validateTrial: context?.validate,
		};
		for (const existing of this.pendingsOf(meta.chatKey)) {
			if (existing.kind === "script") this.settleWithoutRun(existing, "superseded");
		}
		this.insertPending(pending);
		if (!this.persistPendings()) {
			this.removePending(pending);
			return unavailable("脚本审批请求未能持久化，脚本未启动。");
		}
		const card = [
			`${ICON.warn} ${context?.title ?? "脚本单次执行"}（#${pending.seq}）`,
			formatApprovalCommand(pending.command),
			`/approve ${pending.seq} · /deny ${pending.seq}`,
			...(context?.checks ? [`验收规则\n${JSON.stringify(context.checks)}`] : []),
			"本次会在宿主执行完整脚本。脚本可能读写文件、启动进程或访问网络，请核对内容和影响。",
			`批准本次 /approve ${approvalId}\n拒绝 /deny ${approvalId}\n${Math.round(ttlMs / 1000)} 秒内有效。`,
		].join("\n\n");
		if (!context?.push) return card;
		if (await this.safePush(meta.chatKey, card)) {
			this.noteCardSent(meta.chatKey, [pending]);
			return `${ICON.queue} 脚本审批 #${pending.seq} 已送达。`;
		}
		if (this.pending.get(meta.chatKey)?.get(pending.seq) === pending) this.settleWithoutRun(pending, "superseded");
		return unavailable("脚本审批卡发送失败，待批请求已结束。");
	}

	/* ---------------- 决策命令（BRD-014 R3/R8/R6） ---------------- */

	/** 处理 /approve /deny /undo /approvals 与数字快捷回复（1/2/0）。
	 *  引用正文 + 命令时仅检查末条非空行，防粘贴日志中的旧斜杠行误触发审批。 */
	async handleText(meta: ApprovalMessage, text: string): Promise<string | null> {
		const lines = text.trim().split("\n").map((line) => line.trim()).filter(Boolean);
		const lastLine = lines[lines.length - 1] ?? "";
		const input = /^(?:\/deny\b|0\s)/i.test(text.trim()) ? text.trim() : /^\/(approve|deny|approvals|undo)\b/i.test(lastLine) ? lastLine : text.trim();
		if (!this.options.isAllowed(meta)) return null;
		if (/^0\s+\S/.test(input) && this.pendingCount(meta.chatKey)) return this.handleDeny(meta, input.slice(1).trim(), true);
		if (/^[120]$/.test(input)) {
			const list = this.pendingsOf(meta.chatKey);
			if (!list.length) return null;
			if (list.length > 1) {
				return `${ICON.info} 当前有 ${list.length} 项待批（${list.map((p) => `#${p.seq}`).join("、")}）——请带编号回复（如 /approve ${list[0]!.seq}）或 /approve all。`;
			}
			if (list[0]!.kind === "managed") return renderManagedQuery(list[0]!, this.now(), input === "0");
			if (input === "1") return this.decideSingle(meta, list[0]!, "once");
			if (input === "2") return this.decideSingle(meta, list[0]!, "session");
			return this.decideDeny(meta, list[0]!);
		}
		if (!input.startsWith("/")) return null;
		const lower = input.toLowerCase();
		if (lower.startsWith("/approvals")) return this.handleApprovalsCommand(input);
		if (lower.startsWith("/undo")) return this.handleUndo(meta, input);
		const approveMatch = /^\/approve(?:\s+(?<args>[\s\S]+))?$/i.exec(input);
		if (approveMatch) return this.handleApprove(meta, (approveMatch.groups?.args ?? "").trim());
		const denyMatch = /^\/deny(?:\s+(?<args>[\s\S]+))?$/i.exec(input);
		if (denyMatch) return this.handleDeny(meta, (denyMatch.groups?.args ?? "").trim());
		return null;
	}

	private async handleApprove(meta: ApprovalMessage, args: string): Promise<string | null> {
		const tokens = args.split(/\s+/).filter(Boolean);
		if (tokens[0]?.toLowerCase() === "rule") {
			return this.options.rules?.confirmSuggestion(meta.chatKey) ?? `${ICON.info} 规则建议不可用（未启用规则学习）。`;
		}
		if (tokens[0]?.toLowerCase() === "later") return this.approveLater(meta, tokens.slice(1).join(" "));
		if (tokens[0]?.toLowerCase() === "all") return this.approveAll(meta);

		let scope: "once" | "session" | "always" = "once";
		let number: number | undefined;
		let approvalId: string | undefined;
		for (const token of tokens) {
			const t = token.toLowerCase();
			if (t === "session") { scope = "session"; continue; }
			if (t === "always") { scope = "always"; continue; }
			if (/^\d+$/.test(t) && number === undefined) { number = Number(t); continue; }
			if (APPROVAL_ID_RE.test(t) && !approvalId) { approvalId = t; continue; }
			return `${ICON.info} 用法：/approve [编号] [session|always]、/approve <审批 ID>、/approve all、/approve later [30m]、/approve rule。`;
		}
		if (approvalId && number !== undefined) return "请只指定一个审批编号或 ID。";
		if (approvalId) return this.decideById(meta, approvalId, scope, false);
		const list = this.pendingsOf(meta.chatKey);
		if (number !== undefined) {
			const pending = list.find((p) => p.seq === number);
			return pending ? this.decideSingle(meta, pending, scope, true) : this.missReply(meta.chatKey, number);
		}
		if (list.length === 1) return this.decideSingle(meta, list[0]!, scope);
		if (!list.length) return this.missReply(meta.chatKey);
		const lines = list.map((p) => `#${p.seq} ${p.risk?.risk === "high" ? RISK.high : p.risk?.risk === "medium" ? RISK.medium : RISK.low} \`${p.command.replaceAll("`", "'").slice(0, 100)}\`${p.kind === "managed" && p.approvalId ? `（需 /approve ${p.approvalId}）` : ""}`).join("\n");
		const managedNote = list.some((p) => p.kind === "managed") ? "\n受管操作须显式带编号或审批 ID。" : "";
		return `${ICON.info} 当前有 ${list.length} 项待批：\n${lines}\n请带编号回复（如 /approve ${list[0]!.seq}），或 /approve all（批量批准，不含高风险项）、/deny all（全部取消）。${managedNote}`;
	}

	private async handleDeny(meta: ApprovalMessage, args: string, opinionOnly = false): Promise<string | null> {
		const match = opinionOnly ? null : /^(all|\d+|[a-f0-9-]{36})(?:\s+|$)/i.exec(args);
		const target = match?.[1]?.toLowerCase();
		const reason = redactText(args.slice(match?.[0].length ?? 0).trim()).slice(0, 500) || undefined;
		if (target === "all") return this.denyAll(meta, reason);
		const list = this.pendingsOf(meta.chatKey);
		if (target) {
			const pending = list.find((p) => String(p.seq) === target || p.approvalId?.toLowerCase() === target);
			if (pending) return this.decideDeny(meta, pending, true, reason);
			return APPROVAL_ID_RE.test(target) ? this.store.settledIdReply(meta.chatKey, target) : this.missReply(meta.chatKey, Number(target));
		}
		if (list.length === 1) return this.decideDeny(meta, list[0]!, false, reason);
		if (!list.length) {
			if (this.options.rules?.dismissSuggestion(meta.chatKey)) {
				return `${ICON.ok} 已忽略规则建议；同族命令将继续逐条审批。`;
			}
			return this.missReply(meta.chatKey);
		}
		return `${ICON.info} 当前有 ${list.length} 项待批：请带编号回复（如 /deny ${list[0]!.seq}），或 /deny all 全部取消。`;
	}

	private async decideById(meta: ApprovalMessage, id: string, scope: "once" | "session" | "always", isDeny: boolean): Promise<string> {
		const pending = this.pendingsOf(meta.chatKey).find((p) => (p.approvalId ?? "").toLowerCase() === id);
		if (!pending) return this.store.settledIdReply(meta.chatKey, id);
		return isDeny ? this.decideDeny(meta, pending, true) : this.decideSingle(meta, pending, scope, true);
	}

	private async decideSingle(meta: ApprovalMessage, pending: PendingCommand, scope: "once" | "session" | "always", viaId = false): Promise<string> {
		if (pending.authorizationOnly && scope !== "once") return "此授权仅支持本次执行。";
		if (pending.kind === "managed" && !viaId) return renderManagedQuery(pending, this.now());
		if (pending.test && (!viaId || scope !== "once")) {
			return `${ICON.info} 此脚本仅支持凭卡片 ID 批准本次。请使用 /approve ${pending.approvalId}。`;
		}
		if (!pending.authorizationOnly && pending.kind === "command" && pending.pushedAt === undefined && this.summaryTimers.has(meta.chatKey)) {
			return `${ICON.info} #${pending.seq} 正在等待汇总卡。请查看卡片后再批准。`;
		}
		if (this.now() >= pending.expires) {
			this.settleExpired(pending);
			return `${ICON.warn} 批准已超时（#${pending.seq}），命令未执行。请重新发起命令后再批准。`;
		}
		// BRD-035 R4：强制逐次审批对 command / script 同口径（requiresIndividualForPending 单点）——
		// 写门禁载体的脚本拒绝 always/session 放行，杜绝「一次批准终身免审」的门禁自改写通道。
		if (scope !== "once" && requiresIndividualForPending(pending.kind, pending.command)) {
			return `${ICON.warn} 此操作需逐次批准，请回复 /approve ${pending.seq}。`;
		}
		if ((pending.kind === "task" || pending.kind === "plan") && scope !== "once") {
			return `${ICON.info} 任务工作单是一次性计划批准：请直接回复 /approve（批准整单并开始执行）或 /deny（取消）。`;
		}
		if (pending.kind === "repair" && scope !== "once") {
			return `${ICON.info} 自修发布审阅卡仅支持一次性批准：请直接回复 /approve（批准安装发布）或 /deny（取消）。`;
		}
		if (pending.kind === "managed" && scope !== "once" && !(pending.allowedScopes ?? ["once"]).includes(scope)) {
			const id = pending.approvalId ? ` /approve ${pending.approvalId}` : "";
			this.persistPendings();
			return `${ICON.info} 该操作仅支持一次性批准：请直接回复${id || " /approve"}（或 /deny 取消）。`;
		}
		if (scope !== "once" && pending.snapshot) {
			const snapshot = pending.snapshot;
			const workspaceInvalidReason = () => snapshotInvalidReason(snapshot, this.options.resolveWorkspaceRoot?.(pending.chatKey));
			let reason = workspaceInvalidReason();
			if (!reason && this.options.validateCodingBackend) {
				try {
					reason = (await this.options.validateCodingBackend(snapshot, pending.waiter?.signal, pending.chatKey)) ?? workspaceInvalidReason();
				} catch (error) {
					reason = readableError(error);
				}
				if (this.pending.get(meta.chatKey)?.get(pending.seq) !== pending) return this.missReply(meta.chatKey, pending.seq);
				if (this.now() >= pending.expires) {
					this.settleExpired(pending);
					return `${ICON.warn} 批准已超时（#${pending.seq}），命令未执行。请重新发起命令后再批准。`;
				}
				if (!this.options.isAllowed(meta)) return `${ICON.deny} 当前会话已无审批权限。`;
			}
			if (reason) {
				this.settleWithoutRun(pending, "superseded");
				return `${ICON.warn} 执行上下文已失效，未授权：${reason}。请重新发起审批。`;
			}
		}
		if (!this.claim([pending])) return `${ICON.warn} 审批认领未能持久化，操作未启动。可在存储恢复后重新批准。`;
		this.waiters.disarmBeforeExec(pending);
		if (pending.authorizationOnly) {
			this.waiters.settle(pending, { status: "granted" });
			this.emit(meta.chatKey, "approved_only", pending);
			return `${ICON.ok} 已授权 #${pending.seq}，由编码引擎执行。`;
		}
		if (scope === "always" && (pending.kind === "command" || pending.kind === "script")) {
			try { this.store.addAlways(pending.command); }
			catch (err) {
				const reply = `${ICON.warn} 未保存放行配置，操作未启动：${readableError(err)}`;
				this.finishExecution(pending, { reply, exitCode: 1, terminal: "tool_error" });
				return reply;
			}
		} else if (scope === "session" && pending.kind !== "managed") {
			this.store.grantSession(meta.chatKey, pending.command, pending.kind, pending.snapshot);
		}
		const latencyMs = pending.pushedAt !== undefined ? this.now() - pending.pushedAt : -1;
		const blind = this.options.telemetry?.noteApprove(meta.chatKey, latencyMs) ?? false;
		pending.scope = scope;
		const reply = await this.track(this.run(meta, pending));
		const suggestNote = maybeSuggestRule(this.options, meta.chatKey, pending, true);
		const blindNote = blind ? `\n\n${ICON.warn} 审批节奏过快（连续快速批准）——如是重复操作，可回复 /approve rule 确认放行规则，或在编码任务开始前用计划卡一次性批准。` : "";
		return `${reply}${suggestNote ?? ""}${blindNote}`;
	}

	private async decideDeny(meta: ApprovalMessage, pending: PendingCommand, viaId = false, reason?: string): Promise<string> {
		if (pending.kind === "managed" && !viaId && !reason) return renderManagedQuery(pending, this.now(), true);
		if (pending.test && !viaId && !reason) return `${ICON.info} 请使用卡片上的 /deny ${pending.approvalId} 拒绝此脚本。`;
		this.removePending(pending);
		if (isRecoverableApproval(pending) && !this.persistPendings()) {
			this.insertPending(pending);
			return `${ICON.warn} 取消未能持久化，请在存储恢复后重试。`;
		}
		this.settleWithoutRun(pending, "denied", reason);
		this.options.telemetry?.recordDecision("denied", pending.pushedAt !== undefined ? this.now() - pending.pushedAt : -1);
		maybeSuggestRule(this.options, meta.chatKey, pending, false);
		return `${ICON.ok} 已取消 #${pending.seq} 请求，未执行。`;
	}

	private async approveAll(meta: ApprovalMessage): Promise<string> {
		const list = this.pendingsOf(meta.chatKey);
		if (!list.length) return this.missReply(meta.chatKey);
		const eligible = list.filter((p) => p.kind === "command" && !p.authorizationOnly && p.risk?.risk !== "high"
			&& !requiresIndividualApproval(assessRisk(parseCommandSegments(p.command)))
			&& (!this.options.push || p.pushedAt !== undefined));
		const eligibleSet = new Set(eligible);
		const skipped = list.filter((p) => !eligibleSet.has(p));
		if (!eligible.length) {
			return `${ICON.warn} 当前没有可批量批准的条目。请查看审批卡后按卡片指引逐条处理。`;
		}
		// 同步认领全部未过期条目，防执行途中并发 /deny 或 /approve 产生重入竞争。
		const receipts: string[] = [];
		const claimed: PendingCommand[] = [];
		for (const pending of eligible) {
			if (this.now() >= pending.expires) {
				this.settleExpired(pending);
				receipts.push(`#${pending.seq} ${ICON.warn} 已超时取消。`);
				continue;
			}
			pending.scope = "once";
			claimed.push(pending);
		}
		if (!this.claim(claimed)) return `${ICON.warn} 批量审批认领未能持久化，操作未启动。`;
		for (const pending of claimed) this.waiters.disarmBeforeExec(pending);

		for (const pending of claimed) {
			const latencyMs = pending.pushedAt !== undefined ? this.now() - pending.pushedAt : -1;
			this.options.telemetry?.noteApprove(meta.chatKey, latencyMs);
			try {
				const reply = await this.track(this.run(meta, pending));
				receipts.push(`#${pending.seq} ${reply}`);
			} catch (err) {
				receipts.push(`#${pending.seq} ${ICON.error} ${readableError(err).slice(0, 160)}`);
			}
		}
		const skipNote = skipped.length ? `\n\n${ICON.warn} 未包含（高风险/计划类需逐条确认）：${skipped.map((p) => `#${p.seq} \`${p.command.replaceAll("`", "'").slice(0, 80)}\``).join("、")}。` : "";
		return `${ICON.ok} 已批量批准 ${eligible.length} 项：\n\n${receipts.join("\n\n").slice(0, 8000)}${skipNote}`;
	}

	private async denyAll(meta: ApprovalMessage, reason?: string): Promise<string> {
		const list = this.pendingsOf(meta.chatKey);
		if (!list.length) return this.missReply(meta.chatKey);
		for (const pending of list) this.removePending(pending);
		if (list.some(isRecoverableApproval) && !this.persistPendings()) {
			for (const pending of list) this.insertPending(pending);
			return `${ICON.warn} 批量取消未能持久化，请在存储恢复后重试。`;
		}
		for (const pending of list) {
			this.settleWithoutRun(pending, "denied", reason);
			this.options.telemetry?.recordDecision("denied", pending.pushedAt !== undefined ? this.now() - pending.pushedAt : -1);
		}
		return `${ICON.ok} 已取消全部 ${list.length} 项待批请求，未执行。`;
	}

	private approveLater(meta: ApprovalMessage, durationArg: string): string {
		const list = this.pendingsOf(meta.chatKey);
		if (!list.length) return this.missReply(meta.chatKey);
		const durationMs = parseDuration(durationArg) ?? 30 * 60_000;
		const extended: string[] = [];
		const refused: string[] = [];
		for (const pending of list) {
			if (pending.expires <= this.now()) {
				this.settleExpired(pending);
				refused.push(`#${pending.seq}（已到期）`);
				continue;
			}
			if (pending.extensions >= LATER_MAX_EXTENSIONS) { refused.push(`#${pending.seq}（已延期 ${pending.extensions} 次）`); continue; }
			const newExpires = Math.min(this.now() + durationMs, pending.createdAt + LATER_MAX_TOTAL_MS);
			if (newExpires <= this.now()) { refused.push(`#${pending.seq}（总窗口已达 2 小时上限）`); continue; }
			pending.expires = newExpires;
			pending.extensions++;
			pending.reminded = false;
			this.waiters.resetTimer(pending, pending.expires - this.now(), () => this.settleExpired(pending));
			extended.push(`#${pending.seq}（新期限 ${Math.round((newExpires - this.now()) / 1000)} 秒后）`);
		}
		this.persistPendings();
		const parts = [
			extended.length ? `${ICON.ok} 已延期：${extended.join("、")}。` : "",
			refused.length ? `${ICON.warn} 无法延期：${refused.join("、")}。` : "",
		].filter(Boolean);
		return parts.join("\n") || this.missReply(meta.chatKey);
	}

	private handleUndo(meta: ApprovalMessage, input: string): string | null {
		const match = /^\/undo(?:\s+#?(\d+))?$/i.exec(input.trim());
		if (!match) return null;
		const undo = this.options.undo;
		if (!undo) return `${ICON.info} 撤销未启用（需编码工作区审批形态）。`;
		const seq = match[1] ? Number(match[1]) : undefined;
		if (seq === undefined) return `${ICON.info} 用法：/undo <编号>（执行回执中的编号）。`;
		const entry = undo.findBySeq(meta.chatKey, seq);
		if (!entry) return `${ICON.warn} 未找到 #${seq} 的撤销快照（窗口 10 分钟，且只覆盖工作区文件操作）。`;
		return undo.undo(entry.id);
	}

	private handleApprovalsCommand(input: string): string | null {
		const match = /^\/approvals(?:\s+(?<sub>list|clear|rules|stats|revoke))(?:\s+(?<arg>[\S]+))?$/i.exec(input.trim());
		if (!match) {
			if (/^\/approvals?$/i.test(input.trim())) return this.handleApprovalsList("list");
			return null;
		}
		const sub = (match.groups?.sub ?? "list").toLowerCase();
		const arg = (match.groups?.arg ?? "").trim();
		if (sub === "rules") return this.options.rules?.renderRules() ?? `${ICON.info} 规则学习未启用。`;
		if (sub === "revoke") return arg ? (this.options.rules?.revoke(arg) ?? `${ICON.info} 规则学习未启用。`) : `${ICON.info} 用法：/approvals revoke <id>（用 /approvals rules 查看 id）。`;
		if (sub === "stats") {
			if (!this.options.telemetry) return `${ICON.info} 审批统计未启用。`;
			return this.options.telemetry.summary?.(7) ?? `${ICON.info} 审批统计已启用（暂无摘要提供方）。`;
		}
		return this.handleApprovalsList(sub);
	}

	private handleApprovalsList(sub: string): string {
		if (sub === "clear") {
			const count = this.store.clearAlways();
			return `${ICON.ok} 已清空永久放行列表（原 ${count} 条）。`;
		}
		const list = this.store.loadAlways();
		if (!list.length) return `${ICON.info} 永久放行列表为空。`;
		const render = (entry: string): string => entry.length > 120 ? `${entry.slice(0, 120)}…` : entry;
		return `${ICON.note} 永久放行 ${list.length} 条：\n${list.map((entry) => `- ${render(entry)}`).join("\n")}`;
	}

	private missReply(chatKey: string, number?: number): string {
		const record = this.store.getHistory(chatKey);
		const numNote = number !== undefined ? `（编号 #${number} 不在当前待批队列）` : "";
		if (!record) {
			return `${ICON.info} 当前没有待批准的命令${numNote}。bot 发出审批卡后，回复 /approve（或 /approve <编号>、/approve all、/deny）即可处理。`;
		}
		const display = record.command.replaceAll("`", "'").slice(0, 160);
		const ttl = Math.round((this.options.pendingTtlMs ?? DEFAULT_PENDING_TTL_MS) / 1000);
		const reason = ({
			executed: "已被你批准并执行完成，无需再次批准",
			approved_only: "已获批准，实际执行仍待发起",
			approved_failed: "已获批准，执行未成功结算，请查看执行回执",
			unknown: "已获批准，重启后执行结果待核对",
			denied: "已被你取消（/deny），未执行",
			expired: `已超时自动取消（${ttl} 秒内未批准），未执行；请让 bot 重新发起后再批准`,
			superseded: "已被更新的审批请求替换（旧请求未执行）",
		} as const)[record.kind];
		return `${ICON.warn} 当前没有待批准的命令${numNote}。该会话最近一次审批请求（\`${display}\`）${reason}（${relativeTime(this.now() - record.at)}）。`;
	}

	/* ---------------- 执行与结算 ---------------- */

	private settleWithoutRun(pending: PendingCommand, kind: "superseded" | "expired" | "denied", reason?: string): void {
		this.removePending(pending);
		this.waiters.settle(pending, kind === "expired" ? { status: "expired" } : { status: "denied", ...(reason ? { reason } : {}) });
		if (pending.denyManaged) {
			const deny = pending.denyManaged;
			pending.denyManaged = undefined;
			try { deny(); } catch (err) { log.warn("[approval] denyManaged callback failed:", (err as Error).message); }
		}
		if (kind === "expired") {
			this.emit(pending.chatKey, "expired", pending);
			this.options.telemetry?.recordDecision("expired", pending.pushedAt !== undefined ? this.now() - pending.pushedAt : -1);
		} else {
			this.emit(pending.chatKey, kind, pending, undefined, undefined, reason);
		}
		this.persistPendings();
	}

	private settleExpired(pending: PendingCommand): void {
		this.settleWithoutRun(pending, "expired");
	}

	private finishExecution(pending: PendingCommand, execution: ExecutedReply): void {
		const { reply, modelResult, exitCode, terminal } = execution;
		const result = modelResult ?? reply;
		this.waiters.settle(pending, { status: "approved", output: result, exitCode: exitCode === undefined ? 0 : exitCode, ...(terminal ? { terminal } : {}) });
		const failed = (terminal && terminal !== "executed") || (exitCode !== undefined && exitCode !== 0);
		const kind = failed ? "approved_failed" : execution.approvedOnly ? "approved_only" : "executed";
		if (this.claimed.delete(pending)) {
			this.store.recordExecution(pending, kind, { exitCode, terminal });
			this.persistPendings();
		}
		// BRD-042 R4 同款脚本复批计数：finishExecution 是已批准 pending 的唯一终态结算点——
		// decideSingle 认领后 run() 的 try/catch 两路互斥恰走一次、addAlways 失败路径提前 return
		// 不再入 run；claim 已把 pending 移出待批队列，重复 /approve 只落空。deny/超时/被替换走
		// settleWithoutRun 不经此处；重启恢复的已认领请求经 ApprovalStore 记 unknown 也不经此处。
		if (pending.kind === "script") this.options.telemetry?.recordScriptApproval?.(scriptApprovalHash(pending.command));
		this.emit(pending.chatKey, kind, pending, result, execution);
	}

	private async run(meta: ApprovalMessage, pending: PendingCommand): Promise<string> {
		try {
			if (!this.options.isAllowed(meta)) throw new Error("审批人的权限已变更。");
			const execution = await executePending(this.options, meta, pending, (m, p, failure) =>
				runScriptRepair(this.options, m, p, failure, {
					sweep: () => this.sweep(),
					enqueueRevised: (revised, nextRepairs, assessed) => {
						for (const existing of this.pendingsOf(m.chatKey)) {
							if (existing.kind === "script") this.settleWithoutRun(existing, "superseded");
						}
						const expires = this.now() + (this.options.pendingTtlMs ?? DEFAULT_PENDING_TTL_MS);
						const revisedPending: PendingCommand = {
							...p, seq: this.nextSeq(m.chatKey), approvalId: randomUUID(), command: revised, expires,
							extensions: 0, repairs: nextRepairs, risk: assessed.risk, impact: assessed.impact,
							waiter: undefined, quiet: false,
						};
						delete revisedPending.waiter;
						this.insertPending(revisedPending);
						this.persistPendings();
						return this.describePending(m.chatKey);
					},
				}),
			);
			this.finishExecution(pending, execution);
			this.options.telemetry?.recordDecision("approved", pending.pushedAt !== undefined ? this.now() - pending.pushedAt : -1);
			if (pending.verdict) this.options.telemetry?.recordReviewerAgreement(pending.verdict !== "deny");
			return execution.reply;
		} catch (error) {
			const kind = pending.kind;
			const reply = `${ICON.error} ${kind === "script" ? "脚本" : kind === "task" ? "任务工作单" : kind === "repair" ? "自修发布" : kind === "plan" ? "任务计划" : kind === "managed" ? "受管操作" : "命令"}执行失败：${readableError(error).slice(0, 240)}`;
			this.finishExecution(pending, { reply, exitCode: 1, terminal: "tool_error" });
			return reply;
		}
	}

	/* ---------------- sweep / 提醒 / 状态 ---------------- */

	async sweep(): Promise<void> {
		for (const list of [...this.pending.values()]) {
			for (const pending of [...list.values()]) {
				if (pending.expires <= this.now()) {
					this.settleExpired(pending);
					continue;
				}
				if (!pending.reminded && !pending.waiter
					&& (pending.ttlMs ?? this.options.pendingTtlMs ?? DEFAULT_PENDING_TTL_MS) > REMIND_BEFORE_MS
					&& pending.expires - this.now() <= REMIND_BEFORE_MS) {
					pending.reminded = true;
					const display = pending.command.replaceAll("`", "'").slice(0, 100);
					void this.safePush(pending.chatKey,
						`${ICON.warn} 待批请求 #${pending.seq}（\`${display}\`）将在约 ${Math.max(1, Math.round((pending.expires - this.now()) / 1000))} 秒后自动取消，不会执行。可回复 /approve ${pending.seq} 批准，或 /approve later 30m 延期。`);
				}
			}
		}
		this.store.sweepSession();
		this.options.undo?.sweep();
	}

	pendingCount(chatKey: string): number { return this.pendingsOf(chatKey).length; }

	describePending(chatKey: string): string | undefined {
		return describePendingCommands(this.pendingsOf(chatKey), () => this.now());
	}

	async close(): Promise<void> {
		if (this.closing) { await Promise.allSettled(this.active); return; }
		this.closing = true;
		this.cancelSummaries();
		this.persistPendings();
		for (const list of [...this.pending.values()]) {
			for (const pending of [...list.values()]) {
				this.waiters.settle(pending, { status: "aborted" });
			}
		}
		await Promise.allSettled(this.active);
		this.pending.clear();
	}

	clear(): void {
		this.cancelSummaries();
		const dropped = [...this.pending.values()].reduce((sum, map) => sum + map.size, 0);
		for (const list of [...this.pending.values()]) {
			for (const pending of [...list.values()]) {
				this.waiters.settle(pending, { status: "denied" });
				if (pending.denyManaged) {
					const deny = pending.denyManaged;
					pending.denyManaged = undefined;
					try { deny(); } catch { /* 忽略 */ }
				}
			}
		}
		this.pending.clear();
		this.store.clearHistory();
		this.persistPendings();
		this.options.rules?.clearAll();
		this.options.undo?.clear();
		if (dropped) log.info("[approval] cleared with sessions", { dropped });
	}
}

export {
	approvalOutcomeNote,
	formatExecutedReply,
	parseDuration,
	planApprovalCard,
	shouldResumeOnApproval,
	type ApprovalGateOptions,
	type ApprovalMessage,
	type ApprovalOutcomeEvent,
	type ApprovalTelemetry,
	type ExecutedReply,
	type WaitOutcome,
};
