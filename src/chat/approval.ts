import { randomUUID } from "node:crypto";
import { MAX_SCRIPT_CHARS, type ShellScriptResult } from "../../tools/script-shell.ts";
import { sameExecutionSnapshot, snapshotInvalidReason, type ExecutionSnapshot } from "../../tools/coding-backend.ts";
import { assessRisk, impactPreview, MAX_APPROVAL_COMMAND_CHARS, parseCommandSegments, requiresIndividualApproval } from "../../tools/risk.ts";
import { log } from "../infra/logger.ts";
import { ICON, NUM, RISK } from "./ui.ts";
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
	formatExecutedReply,
	normalizeScript,
	parseDuration,
	planApprovalCard,
	relativeTime,
	renderPendingCard,
	scriptApprovalCard,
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
import { ApprovalStore } from "./approval-store.ts";
import { WaiterTracker } from "./approval-waiter.ts";
import { executePending, maybeSuggestRule, runScriptRepair } from "./approval-exec.ts";

interface ApprovalRequest {
	kind?: PendingKind; goal?: string; why?: string; mode?: "ro" | "rw"; card?: string; ttlMs?: number;
	snapshot?: ExecutionSnapshot; verdict?: "allow" | "deny" | "ask";
	plan?: { goal: string; steps: string[]; expectedCommands: string[]; paths: string[]; workspaceRoot: string };
	approvalId?: string;
	executeManaged?: (scope: "once" | "session" | "always") => Promise<string>;
	denyManaged?: () => void;
	allowedScopes?: Array<"once" | "session" | "always">;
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

	private persistPendings(): void {
		this.store.persistPendings(this.seqCounters, this.pending);
	}

	private emit(chatKey: string, kind: ApprovalOutcomeEvent["kind"], pending: PendingCommand, result?: string): void {
		this.store.recordHistory(chatKey, kind, pending.command);
		this.store.rememberSettledId(chatKey, pending.approvalId, kind);
		if (pending.quiet) return;
		try {
			this.options.onOutcome?.({
				chatKey, kind, pendingKind: pending.kind,
				command: pending.command.slice(0, 160), result: result?.slice(0, 1500),
			});
		} catch (err) {
			log.warn("[approval] outcome callback failed:", (err as Error).message);
		}
	}

	private async safePush(chatKey: string, text: string): Promise<void> {
		try { await this.options.push?.(chatKey, text); }
		catch (err) { log.warn("[approval] push card failed:", (err as Error).message); }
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
			const commands = this.pendingsOf(chatKey).filter((p) => p.kind === "command" && p.expires > this.now());
			if (!commands.some((p) => p.pushedAt === undefined)) return;
			const remaining = this.options.telemetry?.nextCardDelay?.(chatKey) ?? 0;
			if (remaining > 0) {
				this.queueSummary(chatKey, remaining, true);
				return;
			}
			const extra = rateLimited ? `${ICON.queue} 出卡频率过高，已合并为汇总卡。` : undefined;
			this.noteCardSent(chatKey, commands);
			void this.safePush(chatKey, summaryCard(commands, this.options.pendingTtlMs ?? DEFAULT_PENDING_TTL_MS, extra, this.options.sandboxNote?.()));
		}, delayMs);
		timer.unref();
		this.summaryTimers.set(chatKey, timer);
	}

	private cancelSummaries(): void {
		for (const timer of this.summaryTimers.values()) clearTimeout(timer);
		this.summaryTimers.clear();
	}

	private managedQueryReply(pending: PendingCommand, isDeny = false): string {
		const remaining = Math.max(0, Math.round((pending.expires - this.now()) / 1000));
		const display = pending.command.replaceAll("`", "'").slice(0, 200);
		const id = pending.approvalId ?? "";
		return `${ICON.queue} 当前有一条待批操作等待确认：${display}\n` +
			`${ICON.timer} 约 ${remaining} 秒后自动取消。\n` +
			`${ICON.ok} 批准请回复：/approve${id ? `（显式带上审批 ID：/approve ${id}）` : ""}\n` +
			`${NUM["0"]} 取消请回复：/deny${id ? ` ${id}` : ""}\n` +
			`（裸 ${isDeny ? "/deny" : "/approve"} 不结算该受管操作；本回复不改变待批状态与期限。）`;
	}

	private async assessPendingRisk(command: string, snapshot?: ExecutionSnapshot): Promise<{ risk: PendingCommand["risk"]; impact?: string }> {
		const segments = parseCommandSegments(command);
		const risk = assessRisk(segments);
		if (risk.risk === "low") return { risk: { risk: risk.risk, reversible: risk.reversible }, impact: undefined };
		const impact = !snapshot || snapshot.backend === "local"
			? await impactPreview(command, snapshot?.cwd ?? this.options.stateDir) : undefined;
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
			if (this.options.mountGranted?.(normalized)) return null;
		} else if ((kind !== "command" || !requiresIndividualApproval(assessRisk(parseCommandSegments(normalized))))
			&& this.store.scopeGranted(meta.chatKey, kind, normalized, opts?.snapshot)) return null;

		await this.sweep();

		// 先完成异步风险评估，再做去重/淘汰/入队，防止并发请求跨 await 竞态写入重复项。
		let risk: PendingCommand["risk"];
		let impact: string | undefined;
		if (kind === "command") {
			({ risk, impact } = await this.assessPendingRisk(normalized, opts?.snapshot));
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
			}
		} else {
			const duplicate = kind === "managed"
				? this.pendingsOf(meta.chatKey).find((p) => p.kind === "managed" && !!opts?.approvalId && p.approvalId === opts.approvalId)
				: this.pendingsOf(meta.chatKey).find((p) => p.kind === kind && p.command === normalized && sameExecutionSnapshot(p.snapshot, opts?.snapshot));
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
			command: normalized, kind, mode: opts?.mode,
			expires: now + ttlMs, createdAt: now, ttlMs,
			goal: opts?.goal, extensions: 0,
			risk, impact, snapshot: opts?.snapshot, verdict: opts?.verdict,
			plan: opts?.plan,
			approvalId: opts?.approvalId ?? randomUUID(),
			executeManaged: opts?.executeManaged,
			denyManaged: opts?.denyManaged,
			allowedScopes: opts?.allowedScopes,
		};
		this.insertPending(pending);
		onPending?.(pending);
		this.persistPendings();
		if (!this.pending.get(meta.chatKey)?.has(pending.seq)) return "";

		if (supersededNote || evictedNote) supersededNote = [supersededNote, evictedNote].filter(Boolean).join("\n");
		const sandboxNote = this.options.sandboxNote?.();
		if (this.options.push) {
			if (kind === "command" && !opts?.card) {
				const rateDelay = this.options.telemetry?.nextCardDelay?.(meta.chatKey) ?? 0;
				const mergeWindow = existing.some((p) => p.kind === "command" && p.pushedAt !== undefined && now - p.pushedAt < SUMMARY_MERGE_WINDOW_MS);
				if (rateDelay > 0 || mergeWindow || this.summaryTimers.has(meta.chatKey)) {
					this.queueSummary(meta.chatKey, Math.max(rateDelay, SUMMARY_MERGE_WINDOW_MS), rateDelay > 0);
					return `${ICON.queue} 待批命令 #${pending.seq} 已入队，将随汇总卡送达。请勿重复提交。`;
				}
			}
			this.noteCardSent(meta.chatKey, [pending]);
			const card = renderPendingCard(pending, { card: opts?.card, why: opts?.why, ttlMs, supersededNote, sandboxNote, withPlanTtl: true });
			await this.safePush(meta.chatKey, card);
			return approvalAck(normalized, kind, this.options.resumeNotify?.() ?? true, pending.seq);
		}
		return renderPendingCard(pending, { card: opts?.card, why: opts?.why, ttlMs, supersededNote, sandboxNote, withPlanTtl: false });
	}

	/** BRD-014 R2：同步等待（in-turn wait）。 */
	async requestAndWait(meta: ApprovalMessage, command: string, opts?: {
		why?: string; snapshot?: ExecutionSnapshot; signal?: AbortSignal;
		suspend?: () => void; resume?: () => void;
	}): Promise<WaitOutcome> {
		if (opts?.signal?.aborted) return { status: "aborted" };
		let waiting: Promise<WaitOutcome> | undefined;
		const cardText = await this.submit(meta, command, { why: opts?.why, snapshot: opts?.snapshot }, (pending) => {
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
		});
		if (waiting) return waiting;
		if (opts?.signal?.aborted) return { status: "aborted" };
		return cardText === null ? { status: "granted" } : { status: "fallback", receipt: cardText };
	}

	/** A version trial always requires fresh approval of its exact script. */
	async requestScriptTrial(meta: ApprovalMessage, script: string, test: (result: ShellScriptResult) => Promise<string>): Promise<string> {
		if (!this.options.isAllowed(meta) || !this.options.executeScript) return `${ICON.deny} 当前会话无法审批脚本试跑。`;
		if (!script.trim() || script.length > MAX_SCRIPT_CHARS) return `${ICON.warn} 试跑脚本为空或超过长度上限。`;
		await this.sweep();
		const pending: PendingCommand = {
			chatKey: meta.chatKey, seq: this.nextSeq(meta.chatKey),
			command: script.trim(), kind: "script",
			expires: this.now() + (this.options.pendingTtlMs ?? DEFAULT_PENDING_TTL_MS),
			createdAt: this.now(), extensions: 0, test,
		};
		for (const existing of this.pendingsOf(meta.chatKey)) {
			if (existing.kind === "script") this.settleWithoutRun(existing, "superseded");
		}
		this.insertPending(pending);
		this.persistPendings();
		return scriptApprovalCard(script.trim(), true);
	}

	/* ---------------- 决策命令（BRD-014 R3/R8/R6） ---------------- */

	/** 处理 /approve /deny /undo /approvals 与数字快捷回复（1/2/0）。
	 *  引用正文 + 命令时仅检查末条非空行，防粘贴日志中的旧斜杠行误触发审批。 */
	async handleText(meta: ApprovalMessage, text: string): Promise<string | null> {
		const lines = text.trim().split("\n").map((line) => line.trim()).filter(Boolean);
		const lastLine = lines[lines.length - 1] ?? "";
		const input = /^\/(approve|deny|approvals|undo)\b/i.test(lastLine) ? lastLine : text.trim();
		if (!this.options.isAllowed(meta)) return null;
		if (/^[120]$/.test(input)) {
			const list = this.pendingsOf(meta.chatKey);
			if (!list.length) return null;
			if (list.length > 1) {
				return `${ICON.info} 当前有 ${list.length} 项待批（${list.map((p) => `#${p.seq}`).join("、")}）——请带编号回复（如 /approve ${list[0]!.seq}）或 /approve all。`;
			}
			if (list[0]!.kind === "managed") return this.managedQueryReply(list[0]!, input === "0");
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
			if (/^\d+$/.test(t)) { number = Number(t); continue; }
			if (APPROVAL_ID_RE.test(t)) { approvalId = t; continue; }
			return `${ICON.info} 用法：/approve [编号] [session|always]、/approve <审批 ID>、/approve all、/approve later [30m]、/approve rule。`;
		}
		if (approvalId) return this.decideById(meta, approvalId, scope, false);
		const list = this.pendingsOf(meta.chatKey);
		if (number !== undefined) {
			const pending = list.find((p) => p.seq === number);
			return pending ? this.decideSingle(meta, pending, scope) : this.missReply(meta.chatKey, number);
		}
		if (list.length === 1) return this.decideSingle(meta, list[0]!, scope);
		if (!list.length) return this.missReply(meta.chatKey);
		const lines = list.map((p) => `#${p.seq} ${p.risk?.risk === "high" ? RISK.high : p.risk?.risk === "medium" ? RISK.medium : RISK.low} \`${p.command.replaceAll("`", "'").slice(0, 100)}\`${p.kind === "managed" && p.approvalId ? `（需 /approve ${p.approvalId}）` : ""}`).join("\n");
		const managedNote = list.some((p) => p.kind === "managed") ? "\n受管操作只认显式审批 ID（裸 /approve 与编号均不结算）。" : "";
		return `${ICON.info} 当前有 ${list.length} 项待批：\n${lines}\n请带编号回复（如 /approve ${list[0]!.seq}），或 /approve all（批量批准，不含高风险项）、/deny all（全部取消）。${managedNote}`;
	}

	private async handleDeny(meta: ApprovalMessage, args: string): Promise<string | null> {
		const tokens = args.split(/\s+/).filter(Boolean);
		if (tokens[0]?.toLowerCase() === "all") return this.denyAll(meta);
		let number: number | undefined;
		let approvalId: string | undefined;
		for (const token of tokens) {
			if (/^\d+$/.test(token)) { number = Number(token); continue; }
			if (APPROVAL_ID_RE.test(token.toLowerCase())) { approvalId = token.toLowerCase(); continue; }
			return `${ICON.info} 用法：/deny [编号]、/deny <审批 ID>、/deny all。`;
		}
		if (approvalId) return this.decideById(meta, approvalId, "once", true);
		const list = this.pendingsOf(meta.chatKey);
		if (number !== undefined) {
			const pending = list.find((p) => p.seq === number);
			return pending ? this.decideDeny(meta, pending) : this.missReply(meta.chatKey, number);
		}
		if (list.length === 1) return this.decideDeny(meta, list[0]!);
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
		if (pending.kind === "managed" && !viaId) return this.managedQueryReply(pending);
		if (pending.kind === "command" && pending.pushedAt === undefined && this.summaryTimers.has(meta.chatKey)) {
			return `${ICON.info} #${pending.seq} 正在等待汇总卡。请查看卡片后再批准。`;
		}
		if (this.now() >= pending.expires) {
			this.settleExpired(pending);
			return `${ICON.warn} 批准已超时（#${pending.seq}），命令未执行。请重新发起命令后再批准。`;
		}
		if (scope !== "once" && pending.kind === "command" && requiresIndividualApproval(assessRisk(parseCommandSegments(pending.command)))) {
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
					reason = (await this.options.validateCodingBackend(snapshot, pending.waiter?.signal)) ?? workspaceInvalidReason();
				} catch (error) {
					reason = (error as Error).message;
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
		if (scope === "always" && (pending.kind === "command" || pending.kind === "script")) {
			try { this.store.addAlways(pending.command); }
			catch (err) { return `${ICON.warn} 未保存放行配置，请重试：${(err as Error).message}`; }
		} else if (scope === "session" && pending.kind !== "managed") {
			this.store.grantSession(meta.chatKey, pending.command, pending.kind, pending.snapshot);
		}
		const latencyMs = pending.pushedAt !== undefined ? this.now() - pending.pushedAt : -1;
		this.removePending(pending);
		this.waiters.disarmBeforeExec(pending);
		this.persistPendings();

		const blind = this.options.telemetry?.noteApprove(meta.chatKey, latencyMs) ?? false;
		pending.scope = scope;
		const reply = await this.track(this.run(meta, pending));
		const suggestNote = maybeSuggestRule(this.options, meta.chatKey, pending, true);
		const blindNote = blind ? `\n\n${ICON.warn} 审批节奏过快（连续快速批准）——如是重复操作，可回复 /approve rule 确认放行规则，或在编码任务开始前用计划卡一次性批准。` : "";
		return `${reply}${suggestNote ?? ""}${blindNote}`;
	}

	private async decideDeny(meta: ApprovalMessage, pending: PendingCommand, viaId = false): Promise<string> {
		if (pending.kind === "managed" && !viaId) return this.managedQueryReply(pending, true);
		this.removePending(pending);
		this.settleWithoutRun(pending, "denied");
		this.options.telemetry?.recordDecision("denied", pending.pushedAt !== undefined ? this.now() - pending.pushedAt : -1);
		maybeSuggestRule(this.options, meta.chatKey, pending, false);
		return `${ICON.ok} 已取消 #${pending.seq} 请求，未执行。`;
	}

	private async approveAll(meta: ApprovalMessage): Promise<string> {
		const list = this.pendingsOf(meta.chatKey);
		if (!list.length) return this.missReply(meta.chatKey);
		const eligible = list.filter((p) => p.kind === "command" && p.risk?.risk !== "high"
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
			this.removePending(pending);
			this.waiters.disarmBeforeExec(pending);
			pending.scope = "once";
			claimed.push(pending);
		}
		this.persistPendings();

		for (const pending of claimed) {
			const latencyMs = pending.pushedAt !== undefined ? this.now() - pending.pushedAt : -1;
			this.options.telemetry?.noteApprove(meta.chatKey, latencyMs);
			try {
				const reply = await this.track(this.run(meta, pending));
				receipts.push(`#${pending.seq} ${reply}`);
			} catch (err) {
				receipts.push(`#${pending.seq} ${ICON.error} ${(err as Error).message.slice(0, 160)}`);
			}
		}
		const skipNote = skipped.length ? `\n\n${ICON.warn} 未包含（高风险/计划类需逐条确认）：${skipped.map((p) => `#${p.seq} \`${p.command.replaceAll("`", "'").slice(0, 80)}\``).join("、")}。` : "";
		return `${ICON.ok} 已批量批准 ${eligible.length} 项：\n\n${receipts.join("\n\n").slice(0, 8000)}${skipNote}`;
	}

	private async denyAll(meta: ApprovalMessage): Promise<string> {
		const list = this.pendingsOf(meta.chatKey);
		if (!list.length) return this.missReply(meta.chatKey);
		for (const pending of list) {
			this.removePending(pending);
			this.settleWithoutRun(pending, "denied");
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
			denied: "已被你取消（/deny），未执行",
			expired: `已超时自动取消（${ttl} 秒内未批准），未执行；请让 bot 重新发起后再批准`,
			superseded: "已被更新的审批请求替换（旧请求未执行）",
		} as const)[record.kind];
		return `${ICON.warn} 当前没有待批准的命令${numNote}。该会话最近一次审批请求（\`${display}\`）${reason}（${relativeTime(this.now() - record.at)}）。`;
	}

	/* ---------------- 执行与结算 ---------------- */

	private settleWithoutRun(pending: PendingCommand, kind: "superseded" | "expired" | "denied"): void {
		this.removePending(pending);
		this.waiters.settle(pending, kind === "expired" ? { status: "expired" } : { status: "denied" });
		if (pending.denyManaged) {
			const deny = pending.denyManaged;
			pending.denyManaged = undefined;
			try { deny(); } catch (err) { log.warn("[approval] denyManaged callback failed:", (err as Error).message); }
		}
		if (kind === "expired") {
			this.emit(pending.chatKey, "expired", pending);
			this.options.telemetry?.recordDecision("expired", pending.pushedAt !== undefined ? this.now() - pending.pushedAt : -1);
		} else {
			this.emit(pending.chatKey, kind, pending);
		}
		this.persistPendings();
	}

	private settleExpired(pending: PendingCommand): void {
		this.settleWithoutRun(pending, "expired");
	}

	private async run(meta: ApprovalMessage, pending: PendingCommand): Promise<string> {
		try {
			if (!this.options.isAllowed(meta)) throw new Error("审批人的权限已变更。");
			const { reply, modelResult, exitCode } = await executePending(this.options, meta, pending, (m, p, failure) =>
				runScriptRepair(this.options, m, p, failure, {
					sweep: () => this.sweep(),
					enqueueRevised: (revised, nextRepairs) => {
						for (const existing of this.pendingsOf(m.chatKey)) {
							if (existing.kind === "script") this.settleWithoutRun(existing, "superseded");
						}
						const expires = this.now() + (this.options.pendingTtlMs ?? DEFAULT_PENDING_TTL_MS);
						const revisedPending: PendingCommand = {
							...p, seq: this.nextSeq(m.chatKey), command: revised, expires,
							extensions: 0, repairs: nextRepairs, waiter: undefined, quiet: false,
						};
						delete revisedPending.waiter;
						this.insertPending(revisedPending);
						this.persistPendings();
						return this.describePending(m.chatKey);
					},
				}),
			);
			this.waiters.settle(pending, { status: "approved", output: modelResult ?? reply, exitCode: exitCode === undefined ? 0 : exitCode });
			this.emit(meta.chatKey, "executed", pending, modelResult ?? reply);
			this.options.telemetry?.recordDecision("approved", pending.pushedAt !== undefined ? this.now() - pending.pushedAt : -1);
			if (pending.verdict) this.options.telemetry?.recordReviewerAgreement(pending.verdict !== "deny");
			return reply;
		} catch (error) {
			const kind = pending.kind;
			const reply = `${ICON.error} ${kind === "script" ? "脚本" : kind === "task" ? "任务工作单" : kind === "repair" ? "自修发布" : kind === "plan" ? "任务计划" : kind === "managed" ? "受管操作" : "命令"}执行失败：${(error as Error).message.slice(0, 240)}`;
			this.waiters.settle(pending, { status: "approved", output: reply, exitCode: 1 });
			this.emit(meta.chatKey, "executed", pending, reply);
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
		const list = this.pendingsOf(chatKey);
		if (!list.length) return undefined;
		const render = (p: PendingCommand): string => {
			const remaining = Math.max(0, Math.round((p.expires - this.now()) / 1000));
			const display = p.command.replaceAll("`", "'").slice(0, 100);
			const kindLabel = p.kind === "script" ? "脚本" : p.kind === "mount" ? "目录挂载授权" : p.kind === "task" ? "任务工作单" : p.kind === "repair" ? "自修发布" : p.kind === "plan" ? "任务计划" : p.kind === "managed" ? "受管操作" : "命令";
			const idSuffix = p.kind === "managed" && p.approvalId ? `；批准/取消需显式回复 /approve ${p.approvalId}（裸 /approve 不结算）` : "";
			return `#${p.seq} ${kindLabel} \`${display}\`（约 ${remaining} 秒后自动取消）${idSuffix}`;
		};
		if (list.length === 1) {
			const p = list[0]!;
			return `${ICON.queue} 当前有一条待批审批等待用户处理：${render(p)}。` +
				`若用户本轮消息与此相关，请勿重复提交同一请求，可提醒用户回复 /approve（或 /approve ${p.seq}）；与此无关则正常回答用户的问题。`;
		}
		return `${ICON.queue} 当前有 ${list.length} 项待批审批等待用户处理：\n${list.map(render).join("\n")}。` +
			"若用户本轮消息与此相关，请勿重复提交同一请求，可提醒用户回复 /approve all（不含高风险）或逐条 /approve <编号>；与此无关则正常回答用户的问题。";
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
		this.seqCounters.clear();
		this.store.clear();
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
