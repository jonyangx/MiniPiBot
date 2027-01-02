/**
 * BRD-034：引擎交互澄清服务（ask_user 卡片式问题 + 同步等待 + 答复路由）。
 *
 * - 结算单点在 TaskInteractionStore 之上加 waiter 层，**不进 ApprovalGate 队列**（D2）：
 *   审批裸数字答复语义（1=once/2=session/0=deny）与澄清选项序号必然撞车，混队列=误批风险。
 *   路由上审批先行（serve-inbound 现状序），澄清永不反向抢占审批数字；两者并存时裸数字一律不猜。
 * - ask()：建 store 记录 → 渲染推卡 → 同步等待（挂起引擎超时计时——D6）→ 四态结算
 *   （answered / unconfirmed(timeout|cancelled) / aborted / fallback(slots|limit)）。
 * - handleText()：/clarify 直答族 + 裸数字快捷答复；答复回执作为入站回复（成功只发简短回执）。
 * - 重启语义：expireAbandoned() 把跨重启的引擎挂起问题全部作废（引擎轮随进程消亡，
 *   waiter 不可复活）；迟到答复获明确反馈不静默。pi 路径无 waiter 的澄清不在作废范围
 *   （沿用 store 既有「重启后原 ID 可查/可答」），其答复经 onUnwaitedAnswer 宿主续投（R7）。
 */
import { log } from "../infra/logger.ts";
import { redactText } from "../infra/redact.ts";
import { sanitizeId } from "../config/config.ts";
import type { ClaudeAskInput, ClaudeAskOutcome, TimeoutPauseHandle } from "../../tools/claude-sdk.ts";
import { CLARIFY_TTL_MS, TaskInteractionStore, type Clarification } from "./task-interaction.ts";
import { clarifyShortId, renderClarifyCard, renderClarifyList } from "./clarify-cards.ts";
import { ICON } from "./ui.ts";

/** runCounts 防泄漏上限（每次运行一个 runId 条目；超限整体清零——额度计数允许重新开始）。 */
const RUN_COUNTS_MAX = 256;
/** 问题 ID 前缀匹配的最短长度（防过短前缀多义）。 */
const ID_PREFIX_MIN = 4;
const ID_TOKEN = `[0-9a-f-]{${ID_PREFIX_MIN},36}`;
/** /clarify 直答族解析式（ID_TOKEN 是编译期常量 → 模块级编译一次，不在每次改字时重编译）。 */
const CLARIFY_CANCEL_RE = new RegExp(`^cancel\\s+(${ID_TOKEN})$`, "i");
const CLARIFY_REPLY_RE = new RegExp(`^reply\\s+(${ID_TOKEN})\\s+([\\s\\S]+)$`, "i");
const CLARIFY_INDEX_RE = new RegExp(`^(${ID_TOKEN})\\s+(\\d+)$`);
const CLARIFY_FREE_RE = new RegExp(`^(${ID_TOKEN})\\s+(?:其他|other)[：:]\\s*([\\s\\S]+)$`, "i");
const CLARIFY_ID_ONLY_RE = new RegExp(`^${ID_TOKEN}$`, "i");

export interface ClarifyAskContext {
	chatKey: string;
	/** 单次引擎运行的唯一 ID（per-run 问题额度计数键；store taskId = `engine:<runId>`）。 */
	runId: string;
	/** 发起提问的编码引擎（卡片徽章展示，默认 "claude"）。 */
	engine?: "claude" | "pi";
	signal?: AbortSignal;
	/** 引擎超时暂停句柄（同步等待期间挂起 runClaudeSdkTask 计时——D6）。 */
	timeoutPause?: TimeoutPauseHandle;
}

export interface ClarifyServiceOptions {
	store: TaskInteractionStore;
	/** 卡片直推（`:u:` 单聊提取/终端 stdout 由装配方封装；缺省 = 服务不可用，不注入交互）。 */
	push?: (chatKey: string, text: string) => void;
	/** 审批 pending 探测（裸数字路由门禁——两者并存一律不猜，D2）。 */
	hasApprovalPending?: (chatKey: string) => boolean;
	/** R7：无 waiter 的已接受答复（pi 路径历史形态）→ 宿主续投（note + resume）。 */
	onUnwaitedAnswer?: (chatKey: string, clarification: Clarification) => void;
	/** 每问题同步等待预算（缺省 15min，对齐 store CLARIFY_TTL_MS）。 */
	waitMs?: number;
	/** 全进程同步等待槽（缺省 1；槽满回退异步卡）。 */
	waitSlots?: number;
	/** 单次运行问题额度（缺省 6）。 */
	maxPerRun?: number;
}

type ClarifyAnswer =
	| { kind: "cancel" }
	| { kind: "choice"; index: number }
	| { kind: "free"; text: string };

interface ClarifyWaiter {
	reschedule?: (delayMs: number) => void;
	reminder?: ReturnType<typeof setTimeout>;
	reminded?: boolean;
	timer?: ReturnType<typeof setTimeout>;
	onAbort?: () => void;
	signal?: AbortSignal;
	finish: (outcome: ClaudeAskOutcome) => void;
}

/**
 * Clarification → 卡面信息单点映射（2026-12-26 e2e 实发：Clarification 存 taskContext，
 * renderClarifyCard 读 context（可选字段静默漏传）——「背景」行恒不渲染，claude/pi 两路径同中招）。
 */
function toCardInfo(c: Clarification) {
	return { id: c.id, question: c.question, choices: c.choices, context: c.taskContext || undefined, expiresAt: c.expiresAt };
}

export class ClarifyService {
	private readonly store: TaskInteractionStore;
	private readonly push?: (chatKey: string, text: string) => void;
	private readonly hasApprovalPending: (chatKey: string) => boolean;
	private readonly onUnwaitedAnswer?: (chatKey: string, clarification: Clarification) => void;
	private readonly waitMs: number;
	private readonly waitSlots: number;
	private readonly maxPerRun: number;
	private readonly waiters = new Map<string, ClarifyWaiter>();
	private readonly runCounts = new Map<string, number>();
	private activeWaits = 0;

	constructor(options: ClarifyServiceOptions) {
		this.store = options.store;
		this.push = options.push;
		this.hasApprovalPending = options.hasApprovalPending ?? (() => false);
		this.onUnwaitedAnswer = options.onUnwaitedAnswer;
		this.waitMs = options.waitMs ?? CLARIFY_TTL_MS;
		this.waitSlots = Math.max(1, options.waitSlots ?? 1);
		this.maxPerRun = Math.max(1, options.maxPerRun ?? 6);
	}

	/** 交互可用性（无推送通道 = 无法送达也无法收答复 → 引擎不注入 ask_user）。 */
	isAvailable(): boolean {
		return Boolean(this.push);
	}

	/** 启动恢复：作废跨重启的引擎挂起问题（返回作废条数）。 */
	expireAbandoned(): number {
		return this.store.expireEnginePending();
	}

	/**
	 * ask_user 主入口（R1/R2）：额度 → 建记录推卡 → 槽满回退 → 同步等待。
	 * 入参校验在 MCP 工具层（claude-sdk.ts）已完成；此处只处理服务语义。
	 */
	async ask(ctx: ClarifyAskContext, input: ClaudeAskInput): Promise<ClaudeAskOutcome> {
		const used = this.runCounts.get(ctx.runId) ?? 0;
		if (used >= this.maxPerRun) {
			log.info("[clarify] per-run limit reached", { runId: ctx.runId.slice(0, 24), chatKey: sanitizeId(ctx.chatKey) });
			return { status: "fallback", reason: "limit" };
		}
		this.runCounts.set(ctx.runId, used + 1);
		if (this.runCounts.size > RUN_COUNTS_MAX) this.runCounts.clear();

		const reply = this.store.createClarification(ctx.chatKey, {
			question: input.question.trim(),
			choices: (input.choices ?? []).map((c) => c.trim()).filter(Boolean).slice(0, 8),
			taskId: `engine:${ctx.runId}`,
			taskContext: (input.context ?? "").trim(),
			ttlMs: this.waitMs,
		});
		if (!reply.ok || !reply.clarification) {
			log.warn("[clarify] create failed", { reason: reply.reason, chatKey: sanitizeId(ctx.chatKey) });
			return { status: "fallback", reason: "limit" };
		}
		const clarification = reply.clarification;
		this.push?.(ctx.chatKey, redactText(renderClarifyCard({ ...toCardInfo(clarification), engine: ctx.engine })));
		log.info("[clarify] question card pushed", {
			chatKey: sanitizeId(ctx.chatKey), id: clarifyShortId(clarification.id), choices: clarification.choices.length,
		});
		// 槽满 → 异步回退（卡已推；引擎按引导继续/收尾）。
		if (this.activeWaits >= this.waitSlots) return { status: "fallback", reason: "slots" };

		this.activeWaits++;
		ctx.timeoutPause?.suspend();
		return await new Promise<ClaudeAskOutcome>((resolve) => {
			const waiter: ClarifyWaiter = { finish: (outcome) => settle(outcome) };
			const settle = (outcome: ClaudeAskOutcome): void => {
				if (this.waiters.get(clarification.id) !== waiter) return;
				this.waiters.delete(clarification.id);
				this.activeWaits = Math.max(0, this.activeWaits - 1);
				if (waiter.timer) clearTimeout(waiter.timer);
				if (waiter.reminder) clearTimeout(waiter.reminder);
				if (waiter.onAbort && waiter.signal) waiter.signal.removeEventListener("abort", waiter.onAbort);
				ctx.timeoutPause?.resume();
				resolve(outcome);
			};
			const onTimeout = (): void => {
				const cancelled = this.store.cancelPendingClarification(ctx.chatKey, clarification.id);
				this.push?.(ctx.chatKey, `${ICON.warn} 问题 ${clarifyShortId(clarification.id)} 超时未答复，已按未确认处理（引擎不会臆测继续）。`);
				log.info("[clarify] wait timeout", { id: clarifyShortId(clarification.id), cancelled });
				settle({ status: "unconfirmed", reason: "timeout" });
			};
			const onAbort = (): void => {
				void this.store.cancelPendingClarification(ctx.chatKey, clarification.id);
				settle({ status: "aborted" });
			};
			waiter.reschedule = (delayMs) => {
				clearTimeout(waiter.timer);
				clearTimeout(waiter.reminder);
				waiter.timer = setTimeout(onTimeout, delayMs);
				if (!waiter.reminded && delayMs > 120000) {
					waiter.reminder = setTimeout(() => {
						waiter.reminded = true;
						this.push?.(ctx.chatKey, `问题 ${clarifyShortId(clarification.id)} 将在 2 分钟后到期，可回复 /clarify later ${clarifyShortId(clarification.id)} 30m 延期。`);
					}, delayMs - 120000);
				}
			};
			waiter.reschedule(this.waitMs);
			// 先登记再检查 aborted——防挂起窗内已中止时 settle 早退导致永久悬挂。
			this.waiters.set(clarification.id, waiter);
			if (ctx.signal) {
				if (ctx.signal.aborted) {
					onAbort();
					return;
				}
				waiter.signal = ctx.signal;
				waiter.onAbort = onAbort;
				ctx.signal.addEventListener("abort", onAbort, { once: true });
			}
		});
	}

	/**
	 * 答复路由（R3，宿主直答）：/clarify 直答族 + 裸数字快捷答复。
	 * 位于审批 handleText **之后**被调用——裸数字到达此处即代表审批未认领；
	 * 但审批与澄清并存时仍不猜（D2），要求 /clarify <ID> 显式寻址。
	 */
	handleText(meta: { chatKey: string; isGroup: boolean; fromUserid: string }, text: string): string | null {
		if (meta.isGroup || !this.push) return null;
		const raw = text.trim();
		if (!raw) return null;
		const lower = raw.toLowerCase();
		if (lower === "/clarify" || lower.startsWith("/clarify ")) return this.handleCommand(meta.chatKey, raw);
		if (/^\d+$/.test(raw)) {
			const pendings = this.store.listPendingClarifications(meta.chatKey);
			if (!pendings.length) return null;
			if (this.hasApprovalPending(meta.chatKey)) {
				return `${ICON.info} 当前有待审批项与挂起问题并存，为避免误答：审批请回复 /approve；问题请回复 /clarify <问题ID> <序号>（/clarify 查看列表）。`;
			}
			return this.answerByIndex(meta.chatKey, pendings[pendings.length - 1]!, Number(raw));
		}
		return null;
	}

	pendingActions(chatKey: string) {
		return this.store.listPendingClarifications(chatKey).filter(c => c.expiresAt > Date.now());
	}

	private handleCommand(chatKey: string, raw: string): string {
		const body = raw.slice("/clarify".length).trim();
		if (!body) return renderClarifyList(this.store.listPendingClarifications(chatKey).map(toCardInfo));
		if (/^later\b/i.test(body)) {
			const match = /^later(?:\s+([a-f0-9-]{4,36}))?(?:\s+(\d{1,3})m)?$/i.exec(body);
			const minutes = Number(match?.[2] ?? 30);
			if (!match || minutes < 1 || minutes > 120) return "用法 /clarify later [问题ID] [30m]";
			const pending = this.pendingActions(chatKey).filter(c => !match[1] || c.id.startsWith(match[1].toLowerCase()));
			if (!pending.length || (match[1] && pending.length !== 1)) return "没有唯一匹配的挂起问题，请查看 /clarify。";
			return pending.map(c => {
				const expires = this.store.extendClarification(chatKey, c.id, minutes * 60000);
				if (!expires) return `${clarifyShortId(c.id)} 未延期，请核对问题状态及 2 次、总计 2 小时上限。`;
				this.waiters.get(c.id)?.reschedule?.(Math.max(1, expires - Date.now()));
				return `${clarifyShortId(c.id)} 已延期 ${minutes} 分钟。`;
			}).join("\n");
		}
		const cancelMatch = CLARIFY_CANCEL_RE.exec(body);
		if (cancelMatch) {
			const resolved = this.resolveId(chatKey, cancelMatch[1]!);
			if (!resolved) return `${ICON.warn} 未找到匹配的挂起问题（/clarify 查看列表）。`;
			return this.settleAnswer(chatKey, resolved, { kind: "cancel" });
		}
		const replyMatch = CLARIFY_REPLY_RE.exec(body);
		if (replyMatch) {
			const resolved = this.resolveId(chatKey, replyMatch[1]!);
			if (!resolved) return `${ICON.warn} 未找到匹配的挂起问题（/clarify 查看列表）。`;
			return this.answerByText(chatKey, resolved, replyMatch[2]!.trim());
		}
		const numMatch = CLARIFY_INDEX_RE.exec(body);
		if (numMatch) {
			const resolved = this.resolveId(chatKey, numMatch[1]!);
			if (!resolved) return `${ICON.warn} 未找到匹配的挂起问题（/clarify 查看列表）。`;
			return this.answerByIndex(chatKey, resolved, Number(numMatch[2]));
		}
		const freeMatch = CLARIFY_FREE_RE.exec(body);
		if (freeMatch) {
			const resolved = this.resolveId(chatKey, freeMatch[1]!);
			if (!resolved) return `${ICON.warn} 未找到匹配的挂起问题（/clarify 查看列表）。`;
			return this.answerByText(chatKey, resolved, freeMatch[2]!.trim());
		}
		if (CLARIFY_ID_ONLY_RE.test(body)) {
			const resolved = this.resolveId(chatKey, body);
			if (!resolved) return `${ICON.warn} 未找到匹配的挂起问题（/clarify 查看列表）。`;
			if (resolved.phase !== "pending") {
				// 已结算问题寻址：给明确状态反馈，不重发带 TTL 尾注的旧卡。
				return resolved.answer
					? `${ICON.info} 问题 ${clarifyShortId(resolved.id)} 已答复（${resolved.answer.slice(0, 80)}）。`
					: `${ICON.info} 问题 ${clarifyShortId(resolved.id)} 已不在挂起状态。`;
			}
			return renderClarifyCard(toCardInfo(resolved));
		}
		return `用法：/clarify（列出挂起问题）· /clarify <问题ID> <序号> · /clarify <问题ID> 其他：<自由答复> · /clarify cancel <问题ID>`;
	}

	/**
	 * 问题 ID 前缀解析（唯一匹配才结算；多义/无匹配返回 undefined）。
	 * 检索范围含已结算历史（R3：迟到答复/重复答复给明确反馈——「此前已答复不重复派发」，
	 * cancelled 记录已被 store 惰性清理 → 未找到即「不在挂起状态」的自然表达）。
	 */
	private resolveId(chatKey: string, prefix: string): Clarification | undefined {
		const matches = this.store.listClarifications(chatKey).filter((c) => c.id.startsWith(prefix.toLowerCase()));
		return matches.length === 1 ? matches[0]! : undefined;
	}

	private answerByIndex(chatKey: string, clarification: Clarification, index: number): string {
		if (index === 0) return this.settleAnswer(chatKey, clarification, { kind: "cancel" });
		if (index < 1 || index > clarification.choices.length) {
			return `${ICON.warn} 序号超出范围（1..${clarification.choices.length}，0 取消）。`;
		}
		return this.settleAnswer(chatKey, clarification, { kind: "choice", index });
	}

	/** 文本答复（/clarify reply 兼容形态）：精确命中选项 → 方案；纯数字 → 序号；否则自由答复。 */
	private answerByText(chatKey: string, clarification: Clarification, text: string): string {
		if (clarification.choices.length) {
			const index = clarification.choices.indexOf(text) + 1;
			if (index > 0) return this.settleAnswer(chatKey, clarification, { kind: "choice", index });
			if (/^\d+$/.test(text)) return this.answerByIndex(chatKey, clarification, Number(text));
		}
		return this.settleAnswer(chatKey, clarification, { kind: "free", text });
	}

	/** 结算单点：CAS 落库 → 唤醒 waiter / R7 宿主续投 → 简短回执。 */
	private settleAnswer(chatKey: string, clarification: Clarification, answer: ClarifyAnswer): string {
		const id8 = clarifyShortId(clarification.id);
		const entry = this.waiters.get(clarification.id);
		// 已结算（重复答复/重启前遗留）：只查原状态，绝不再派发。
		if (!entry) {
			const existing = this.store.getClarification(chatKey, clarification.id);
			if (existing && existing.phase !== "pending") {
				return existing.answer
					? `${ICON.info} 问题 ${id8} 此前已答复（${existing.answer.slice(0, 80)}），不重复派发。`
					: `${ICON.info} 问题 ${id8} 已不在挂起状态（可能已随任务结束作废）。`;
			}
		}
		if (answer.kind === "cancel") {
			const cancelled = this.store.cancelPendingClarification(chatKey, clarification.id);
			if (!cancelled) return `${ICON.info} 问题 ${id8} 已不在挂起状态（可能已答复或已作废）。`;
			entry?.finish({ status: "unconfirmed", reason: "cancelled" });
			log.info("[clarify] cancelled by user", { id: id8 });
			return `${ICON.ok} 已取消问题 ${id8}：引擎将按「未确认」处理，不臆测继续。`;
		}
		const text = answer.kind === "choice" ? clarification.choices[answer.index - 1]! : answer.text;
		const reply = this.store.replyClarification(chatKey, clarification.id, text, { freeText: answer.kind === "free" });
		if (!reply.ok || !reply.clarification) {
			switch (reply.reason) {
				case "invalid_choice":
					return `${ICON.warn} 答复与该问题的选项不匹配（共 ${clarification.choices.length} 项）。回复 /clarify ${id8} 查看问题。`;
				case "expired":
					return `${ICON.warn} 问题 ${id8} 已过期作废。`;
				case "invalid_input":
					return `${ICON.warn} 答复为空或超长（≤2000 字）。`;
				default:
					return `${ICON.warn} 问题 ${id8} 已不在挂起状态（可能已答复或已作废）。`;
			}
		}
		const accepted = reply.clarification;
		if (entry) {
			entry.finish(answer.kind === "choice"
				? { status: "answered", choice: answer.index, label: text, isFreeText: false, text }
				: { status: "answered", isFreeText: true, text });
		} else {
			// R7：无 waiter（pi 路径历史形态）→ 宿主续投回调（note + resume 由装配方接线）。
			this.onUnwaitedAnswer?.(chatKey, accepted);
		}
		log.info("[clarify] answered", { id: id8, mode: answer.kind, chatKey: sanitizeId(chatKey) });
		return answer.kind === "choice"
			? `${ICON.ok} 已收到：方案 ${answer.index}/${clarification.choices.length} —— ${text}`
			: `${ICON.ok} 已收到自由答复（问题 ${id8}）。`;
	}
}
