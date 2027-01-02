import { readableError } from "../infra/error-message.ts";
import fs from "node:fs";
import type { ImageContent } from "@earendil-works/pi-ai";
import type { AgentSession, ModelRuntime } from "@earendil-works/pi-coding-agent";
import { runTurn, type BotModel, type TurnSession } from "../agent/session.ts";
import { sanitizeId, type ThinkingLevelValue } from "../config/config.ts";
import { defaultCommands, type BotCommand } from "./commands.ts";
import { log } from "../infra/logger.ts";
import type { ProgressSink } from "./progress.ts";
import { ICON } from "./ui.ts";

import type { ChatMeta, ChatResource, HandleOptions } from "./router-resource.ts";
export type { ChatMeta, ChatResource, CodingAccess, CodingPiHooks, DocsAccess, HandleOptions, OrcaCommandAccess, WebAccess } from "./router-resource.ts";

interface TurnCallbacks {
	signal?: AbortSignal;
	onDelta?: (delta: string) => void;
	onProgress?: ProgressSink;
	onToolEnd?: (toolName: string, isError: boolean) => void;
}
interface BufferedMessage {
	text: string;
	callbacks: TurnCallbacks;
	resolve: (answer: string) => void;
	/** 带图轮：图片只随批次首条消息生效（合并时其余消息的图片丢弃、文字保留）。 */
	images?: ImageContent[];
}
/** 宿主通知（审批结局等）：下一轮 LLM 输入前注入的上限。 */
const MAX_NOTES_PER_KEY = 4;
/** 单条通知长度上限（截断防滥用）。 */
const MAX_NOTE_CHARS = 1500;
/** 全局通知键数上限（不再发言的 chatKey 不永久占用）。 */
const MAX_NOTE_KEYS = 512;
/** 连续审批唤醒上限（无真实用户发言穿插时止损，防 expired → resume → 重新出卡无限循环）。 */
const MAX_CONSECUTIVE_RESUMES = 3;

interface Slot {
	ready: Promise<ChatResource>;
	queue: Promise<void>;
	pending: number;
	lastUsed: number;
	/** 会话归属（isGroup 供命令门禁：群聊共享会话，模型切换须拒绝）。 */
	meta: ChatMeta;
	/** create 完成后回填；sweep 据此检查 JSONL 无界增长。 */
	transcriptFile?: () => string | undefined;
	/** create 完成后回填；/stop 整树终止 delegate_task 子任务。 */
	stopDelegates?: () => number;
	/** 忙时到达的消息缓冲；本轮结束后合并为一条提交下一轮 */
	buffer: BufferedMessage[];
	/** 是否有 turn 在途（含缓冲合并轮） */
	running: boolean;
	/** 在途轮的 abort 控制器（/stop 用） */
	abort?: AbortController;
	revoked?: boolean;
	/** 视觉模型恢复失败标记：下次空闲回收或在下一普通轮强制重建/恢复，防黏在视觉模型。 */
	modelDirty?: boolean;
	/** 连续宿主 resume 计数（每次用户主动 handle 重置）。 */
	consecutiveResumes: number;
}
export interface RouterOptions {
	/** Shared catalog; commands never create another SDK runtime. */
	modelRuntime?: Pick<ModelRuntime, "getModels" | "getModel">;
	/**
	 * minipibot 自己配置的模型列表（<stateDir>/models.json + 默认模型）。
	 * 注入后 /models 只列配置列表、/model 只允许切换列表内模型（不暴露 pi 内建目录）；
	 * 未注入时回退 runtime.getModels() 全目录（兼容旧行为）。
	 */
	configuredModels?: () => Array<{ provider: string; id: string }>;
	/**
	 * 宿主直答命令注册表（不经 LLM；barrier=true 的命令单独成轮）。
	 * 默认 = defaultCommands()。router 本体不内置任何具体命令。
	 */
	commands?: BotCommand[];
	/** 通道连接状态文案（/status 的 Connected Platforms 行）；未注入则该行省略。 */
	platformStatus?: () => string;
	/** 应用版本文案（/status 的 Version 行，如 git 短哈希）；未注入则该行省略。 */
	appVersion?: () => string;
	/** 活跃会话 JSONL 增长护栏：sweep 发现超限即 retire（重开时轮转 chat.old），防永不闲置的群聊写满 SD。 */
	sessionMaxBytes?: number;
	/** 轮次结果回调（供失败复盘采集：timeout/empty/error；宿主注入 postmortem 记录器）。 */
	onTurnResult?: (chatKey: string, input: string, reason: "ok" | "timeout" | "empty" | "error", errorMessage?: string) => void;
	/** BRD-017 R2：完成轮 usage 采集（宿主会话索引累计轮数/计费；error 抛出轮不触发）。 */
	onTurnUsage?: (chatKey: string, usage: { tokens: number; cost: number }, model?: string, harness?: import("./harness-fingerprint.ts").HarnessFingerprint) => void;
	/** BRD-017 R2：进程内会话累计（/status Lifetime 行合并用；宿主注入 SessionIndexStore.peek）。 */
	sessionUsage?: (chatKey: string) => { tokens: number; cost: number } | undefined;
	/** BRD-011 R5：成功轮回调（记忆候选 observe 挂点；失败/超时轮不触发）。 */
	onTurnAnswer?: (chatKey: string, input: string, answer: string) => void;
	invalidateHistory?: (chatKey: string) => Promise<string>;
	/**
	 * pending 感知（R3，BRD-001）：每轮 LLM 输入前调用，返回当前待批事项说明（无则 undefined）。
	 * 注入文本随输入进入模型上下文，使模型在有 pending 时不再盲提交新请求。
	 */
	/** 编码沙箱形态文案（BRD-004 R6）；注入后 /status 显示 Sandbox 行（降级原因可见，不静默）。 */
	sandboxStatus?: () => string;
	/** BRD-013 R8：平台行文案（os/arch/服务后端/沙箱能力摘要）；注入后 /status 显示 Platform 行。 */
	platformLine?: () => string;
	/** BRD-008 B（FR-8）：执行后端三元组（/status Backend 行）。 */
	backendStatus?: () => Promise<string>;
	/** 任务工作单状态文案（BRD-005 R6）；注入后 /status 显示 Tasks 行。 */
	taskStatus?: () => string;
	/** BRD-039 R4：Orca 编排桥状态行（仅启用时返回文案，关闭态返回 undefined 不占行）。 */
	orcaStatus?: () => string | undefined;
	/** BRD-040 R8：在途 `/code` 任务摘要行（按 chatKey 隔离，仅在途非空时返回）。 */
	codingStatus?: (chatKey: string) => string | undefined;
	/** BRD-012 R7：自修流水线状态（/status Self-Repair 行）。 */
	selfRepairStatus?: () => string;
	/** BRD-015：Gateway 行文案（各协议监听地址与暴露数）；未注入/未启用则该行省略。 */
	gatewayStatus?: () => string;
	/** UC-010（001-trash-mechanism）：/status Trash 行（trashStats 聚合）；未注入则该行省略（终端旧装配兼容）。 */
	trashStatus?: () => Promise<string>;
	/** BRD-014：审批形态行（待批/任务信封/放行规则摘要——Smart Approve 可见性）。 */
	approvals?: (key: string) => string | undefined;
	/** 带图轮视觉模型解析（多模型自适应切换；serve 注入 resolveVisionModel 闭包）。undefined/返回 undefined = 不切换、按当前模型处理。 */
	resolveVisionModel?: () => BotModel | undefined;
	/** /status Model 行：failover 虚拟模型包裹的主/回退模型展示名（BotRuntime 注册产物；未注册不注入）。 */
	statusModels?: () => { primary: string; fallback: string } | undefined;
	/** BRD-011 R4：历史检索（派生索引，运营者开关）；未注入时 /memory search 报未启用。 */
	memoryHistory?: {
		search(chatKey: string, keyword: string, range?: { after?: number; before?: number }): Promise<string>;
		status(): string;
		clear(chatKey: string): Promise<string>;
		clearAll(): Promise<string>;
	};
	/** BRD-011 R5：候选审阅（含 invalidateChat——记忆改删/清除时作废待确认候选）。 */
	memoryCandidates?: { list(chatKey: string): string; accept(chatKey: string, idOrIndex: string, editedText?: string): Promise<string>; reject(chatKey: string, idOrIndex: string): string; invalidateChat(chatKey: string): number };
	pendingNotice?: (key: string) => string | undefined;
	create: (key: string, meta: ChatMeta) => Promise<ChatResource>;
	ttlMs: number;
	maxActiveSessions: number;
	timeoutMs: number;
	/** 编码会话轮预算（模型编码与外部 CLI 耗时显著高于普通对话）；缺省回退 timeoutMs */
	codingTimeoutMs?: number;
	/** 单会话排队上限；忙时到达超出即直接回繁忙提示（默认 8） */
	queueMax?: number;
	/** 命中注册表命令时的回调（供 hooks 挂钩命令事件）；未注入则不回调。 */
	onCommand?: (text: string, isGroup: boolean, key: string) => void;
	/** BRD-014 R4：/stop 成功中止在途轮时回调（宿主作废该会话的任务信封）。 */
	onStop?: (chatKey: string) => void;
	now?: () => number;
}

const CANCELLED_MESSAGE = `${ICON.stop} 该消息已取消。`;
const QUEUE_FULL_REPLY = `${ICON.queue} 当前排队消息较多，请稍后重试。`;
const MERGED_NOTICE = `${ICON.note} 已与前面排队的消息合并处理，回复见上一条。`;
const ERROR_PREFIX = `${ICON.error} 出错了`;

/**
 * BRD-009 R1：宿主事件续跑（resume）的 synthetic 输入信封。
 * 通知正文由 withNotices 唯一注入（不双注入）；本信封只是触发指令——
 * 不含 "/" 前缀（不会命中命令注册表），不含任何正文旁路（D8）。
 */
const RESUME_ENVELOPE = "宿主事件通知到达：请基于本轮注入的系统通知直接给出结论或继续任务；若无待处理事项，简短确认即可。";
const RESUME_INPUT_LABEL = "【宿主事件 · 自动续跑，非用户发言】";

/** 每 key 队列；创建也占用容量，忙碌会话不被回收或驱逐。 */
export class ChatRouter {
	private readonly selectedModels = new Map<string, BotModel>();
	private readonly selectedThinking = new Map<string, ThinkingLevelValue>();
	private readonly slots = new Map<string, Slot>();
	private readonly retiring = new Map<string, Promise<void>>();
	/** 宿主通知队列（R1，BRD-001：审批结局等）：下一轮普通 LLM 输入前注入并清空；命令轮不消耗。 */
	private readonly notes = new Map<string, string[]>();
	private readonly opts: RouterOptions;
	private readonly commands: readonly BotCommand[];
	private closed = false;
	private readonly now: () => number;

	constructor(opts: RouterOptions) {
		this.opts = opts;
		this.queueMax = opts.queueMax ?? 8;
		this.commands = opts.commands ?? defaultCommands();
		this.now = opts.now ?? Date.now;
	}

	private readonly queueMax: number;

	/** Chat model choice for isolated tasks triggered by this chat. */
	selectedModel(key: string): BotModel | undefined {
		return this.selectedModels.get(key);
	}

	/** 该 key 是否有 turn 在途（含缓冲合并轮）。供调用方在提交前展示排队反馈。 */
	isBusy(key: string): boolean {
		return this.slots.get(key)?.running ?? false;
	}

	async pendingExperienceCount(key: string): Promise<number> {
		const resource = await this.slots.get(key)?.ready;
		return resource?.coding?.experience?.pendingCount?.() ?? 0;
	}

	/**
	 * 宿主通知（R1，BRD-001：审批结局等）：入队后随下一轮普通 LLM 消息注入模型上下文
	 * （命令轮不消耗，留待下一普通轮）。每 key 最多保留 4 条、单条截断 1500 字符，
	 * 超限丢弃最旧；会话淘汰不影响（通知比会话生命周期更短，跨 TTL 仍送达下一轮）。
	 */
	note(key: string, text: string): void {
		if (!text) return;
		let queue = this.notes.get(key);
		if (queue) {
			this.notes.delete(key); // 刷新插入序（LRU 式驱逐最旧 key）
		} else {
			queue = [];
		}
		this.notes.set(key, queue);
		queue.push(text.slice(0, MAX_NOTE_CHARS));
		while (queue.length > MAX_NOTES_PER_KEY) queue.shift();
		while (this.notes.size > MAX_NOTE_KEYS) this.notes.delete(this.notes.keys().next().value!);
	}

	/** /clear 联动：会话上下文已清空，未送达的通知一并丢弃。 */
	clearNotes(): void {
		this.notes.clear();
	}

	/** 取走该 key 的待注入通知（一次消耗）。 */
	private drainNotes(key: string): string[] {
		const queue = this.notes.get(key);
		this.notes.delete(key);
		return queue ?? [];
	}

	/**
	 * BRD-009 R1：宿主事件驱动续跑——审批结局等宿主事件发生后主动拉起一轮 LLM。
	 *
	 * 语义（与用户轮共用 slot 串行链）：
	 * - 无活跃 slot（TTL 已 dispose）→ 跳过不冷启动（D3）：note 留队，被动注入保底；
	 * - slot 忙 → 挂到 slot.queue 结算链之后（busy-deferred）：当前轮 + 缓冲批次全部
	 *   settle 后再判；结算瞬间被迟到的用户批抢占则放弃（其轮次会经 withNotices 消费
	 *   同一批 note——天然去重）；
	 * - slot 空闲且仍有未消费 note → 立即起轮（startResume）；
	 * - 起轮时 note 已被并发的用户消息消费 → 空通知守卫：不调 LLM 直接结束（R1.2）。
	 *
	 * resume 轮不占 queueMax、不计 slot.pending（宿主轮）；lastUsed 照常刷新（TTL 一致）。
	 * 返回该轮答复（无回复轮返回 null——调用方无需投递）；不抛错（失败返回错误文案，
	 * 与普通轮 prompt 收尾口径一致）。
	 */
	resume(key: string): Promise<string | null> {
		if (this.closed) return Promise.resolve(null);
		const slot = this.slots.get(key);
		if (!slot) {
			log.info("[router] resume skipped (no-slot)", { key: sanitizeId(key) });
			return Promise.resolve(null);
		}
		slot.lastUsed = this.now();
		if (slot.running) {
			log.info("[router] resume deferred (busy)", { key: sanitizeId(key) });
			return slot.queue.then(() => this.fireResume(key, slot));
		}
		return this.fireResume(key, slot);
	}

	/** resume 触发点：空闲判定 + 空通知守卫 + 起轮。 */
	private fireResume(key: string, slot: Slot): Promise<string | null> {
		if (this.closed || this.slots.get(key) !== slot) return Promise.resolve(null);
		if (slot.running) {
			// 迟到的用户批已抢占（startRun 的 late-batch fallback）：它的轮次会消费同一批 note。
			log.info("[router] resume skipped (busy at fire time)", { key: sanitizeId(key) });
			return Promise.resolve(null);
		}
		const notes = this.notes.get(key);
		if (!notes?.length) {
			log.info("[router] resume skipped (no-note)", { key: sanitizeId(key) });
			return Promise.resolve(null);
		}
		if (slot.consecutiveResumes >= MAX_CONSECUTIVE_RESUMES) {
			log.warn("[router] resume skipped (consecutive limit reached)", { key: sanitizeId(key), limit: MAX_CONSECUTIVE_RESUMES });
			return Promise.resolve(null);
		}
		slot.consecutiveResumes++;
		return this.startResume(key, slot);
	}

	/**
	 * 宿主续跑期间到达的用户消息照常入缓冲，宿主轮本身不占 slot.pending。
	 */
	private startResume(key: string, slot: Slot): Promise<string | null> {
		slot.running = true;
		const result = slot.queue.then(() => this.runOnce(key, slot, RESUME_ENVELOPE, {}, RESUME_INPUT_LABEL));
		this.drainAfterTurn(key, slot, result, false);
		return result;
	}

	handle(key: string, text: string, meta: ChatMeta, opts?: HandleOptions | ((delta: string) => void)): Promise<string> {
		// 兼容旧形态：第 4 参直接传 onDelta 函数（terminal-chat / 既有测试）。
		const options: HandleOptions = typeof opts === "function" ? { onDelta: opts } : opts ?? {};
		if (this.closed) return Promise.reject(new Error("router is shutting down"));
		if (options.signal?.aborted) return Promise.resolve(CANCELLED_MESSAGE);
		let slot = this.slots.get(key);
		if (!slot) {
			if (this.slots.size >= this.opts.maxActiveSessions) {
				const idle = [...this.slots].filter(([, s]) => s.pending === 0 && !s.running)
					.sort((a, b) => a[1].lastUsed - b[1].lastUsed)[0];
				if (!idle) return Promise.resolve("当前会话繁忙，请稍后重试。");
				this.retire(idle[0], idle[1]);
			}
			const retirement = this.retiring.get(key);
			const ready = Promise.resolve(retirement).then(async () => {
				const resource = await this.opts.create(key, meta);
				const selected = this.selectedModels.get(key);
				if (selected) {
					try { await this.switchModel(resource.session, selected); }
					catch (err) {
						try { resource.detach?.(); await resource.session.dispose(); }
						finally { resource.shutdown?.(); }
						throw err;
					}
				}
				// 思考档位恢复失败降级到配置默认（不像模型切换失败那样需要销毁会话）。
				const thinking = this.selectedThinking.get(key);
				if (thinking) {
					try { this.switchThinking(resource.session, thinking); }
					catch (err) { log.warn("[router] could not restore thinking level:", err); }
				}
				return resource;
			});
			const created: Slot = { ready, queue: Promise.resolve(), pending: 0, lastUsed: this.now(), meta, buffer: [], running: false, consecutiveResumes: 0 };
			this.slots.set(key, created);
			slot = created;
			// create 完成后回填 transcriptFile 与 stopDelegates；sweep / /stop 直接消费。
			void ready.then((resource) => {
				created.transcriptFile = resource.transcriptFile;
				created.stopDelegates = resource.stopDelegates;
			}, () => {});
		}
		const current = slot;
		const callbacks = { onDelta: options.onDelta, onProgress: meta.onProgress, onToolEnd: meta.onToolEnd, signal: options.signal };
		current.consecutiveResumes = 0;
		current.pending++;
		current.lastUsed = this.now();

		// 忙时入队：本轮结束后与其他缓冲消息合并为一条提交下一轮；首批消息拿完整答案，其余拿合并提示（避免重复回复）。
		if (current.running) {
			if (current.buffer.length >= this.queueMax) {
				current.pending--;
				return Promise.resolve(QUEUE_FULL_REPLY);
			}
			return new Promise<string>((resolve) => {
				const abortQueued = () => {
					const index = current.buffer.indexOf(message);
					if (index < 0) return;
					current.buffer.splice(index, 1);
					current.pending--;
					message.resolve(CANCELLED_MESSAGE);
				};
				const message: BufferedMessage = { text, callbacks, images: options.images, resolve: (answer) => {
					options.signal?.removeEventListener("abort", abortQueued);
					resolve(answer);
				} };
				current.buffer.push(message);
				options.signal?.addEventListener("abort", abortQueued, { once: true });
			});
		}
		return this.startRun(key, current, text, callbacks, undefined, options.images);
	}

	/** 注册表命中：按注入顺序取第一个 matches 的命令；无命令返回 undefined。 */
	private findCommand(text: string): BotCommand | undefined {
		return this.commands.find((c) => c.matches(text));
	}

	/** barrier 命令 = 排序屏障：排队时不与普通消息合并成批，单独成轮直答。 */
	private isBarrier(text: string): boolean {
		return this.findCommand(text)?.barrier ?? false;
	}

	private async switchModel(session: TurnSession, model: BotModel): Promise<void> {
		const mutable = session as TurnSession & Partial<Pick<AgentSession, "setModel">>;
		if (!mutable.setModel) throw new Error("当前会话不支持切换模型。");
		await mutable.setModel(model, { persist: false });
	}

	/** 会话当前思考档位（getter 缺失的 fake 会话返回「未知」）。 */
	private currentThinking(session: TurnSession): string {
		const mutable = session as TurnSession & Partial<Pick<AgentSession, "thinkingLevel">>;
		return mutable.thinkingLevel ?? "未知";
	}

	/** 会话切换思考档位（SDK 按模型能力钳制）；返回实际生效档位。 */
	private switchThinking(session: TurnSession, level: ThinkingLevelValue): string {
		const mutable = session as TurnSession & Partial<Pick<AgentSession, "setThinkingLevel" | "thinkingLevel">>;
		if (!mutable.setThinkingLevel) throw new Error("当前会话不支持调整思考档位。");
		mutable.setThinkingLevel(level);
		return mutable.thinkingLevel ?? level;
	}

	/** 处理排队的批次；命令作为排序屏障单独成轮。batch 非空表示本轮由收尾兜底拉起。images：带图轮（只随本轮生效）。 */
	private startRun(key: string, slot: Slot, text: string, callbacks: TurnCallbacks, batch?: BufferedMessage[], images?: ImageContent[]): Promise<string> {
		slot.running = true;
		const result = slot.queue.then(() => this.runOnce(key, slot, text, callbacks, undefined, images));
		if (batch) {
			void result.then(
				(reply) => {
					this.settleBatch(batch, reply);
					slot.pending -= batch.length;
				},
				(err) => {
					this.settleBatch(batch, err as Error);
					slot.pending -= batch.length;
				},
			);
		}
		this.drainAfterTurn(key, slot, result, !batch);
		// 创建失败的 slot 不留在缓存中，后续消息可重建。
		void slot.ready.catch(() => {
			if (this.slots.get(key) === slot) this.slots.delete(key);
		});
		return result;
	}

	private drainAfterTurn(key: string, slot: Slot, result: Promise<string>, countInitialMessage: boolean): void {
		// 本轮 settle（无论成败）后合并处理缓冲区，直到清空；期间新到达的消息继续入队，形成后续批次。
		slot.queue = result.then(() => {}, () => {}).then(async () => {
			while (slot.buffer.length > 0) {
				const next = this.nextBatch(slot);
				const first = next[0];
				// 不变量：slot.buffer.length > 0 ⇒ nextBatch 至少弹出一条 ⇒ next[0] 必存在；
				// 缺首条为不可达防御分支（退出合并循环）。
				if (!first) break;
				try {
					// 图片只随批次首条消息生效；合并批中其余消息的图片丢弃、文字保留。
					const reply = await this.runOnce(key, slot, this.combinedText(next), first.callbacks, undefined, first.images);
					this.settleBatch(next, reply);
				} catch (err) {
					this.settleBatch(next, err as Error);
				} finally {
					slot.pending = Math.max(0, slot.pending - next.length);
				}
				slot.lastUsed = this.now();
			}
		}).then(() => {}, () => {}).finally(() => {
			slot.running = false;
			if (countInitialMessage) slot.pending = Math.max(0, slot.pending - 1);
			slot.lastUsed = this.now();
			// 兑底：清空循环退出后迟到的缓冲消息（handle 入队与循环退出的竞速窗口），
			// 开新链处理，避免其 Promise 永不 settle。
			const late = this.nextBatch(slot);
			const lateFirst = late[0];
			// 不变量：lateFirst 存在 ⇔ nextBatch 非空（与旧 late.length 判定等价）；空批走既有 retire 兜底。
			if (lateFirst) this.startRun(key, slot, this.combinedText(late), lateFirst.callbacks, late, lateFirst.images);
			else if (slot.modelDirty && slot.pending === 0) this.retire(key, slot);
		});
	}

	/** 批次结算：首条拿完整答复，其余拿合并提示；整批失败则每条回错误文案。 */
	private settleBatch(batch: BufferedMessage[], reply: string | Error): void {
		if (reply instanceof Error) {
			const msg = `${ERROR_PREFIX}: ${readableError(reply)}`;
			for (const m of batch) m.resolve(msg);
			return;
		}
		const first = batch[0];
		// 不变量：调用面批次均来自 nextBatch（非空保证）；空批为不可达防御分支（无首答可派，直接返回）。
		if (!first) return;
		first.resolve(reply);
		for (const m of batch.slice(1)) m.resolve(MERGED_NOTICE);
	}

	/** 从缓冲取下一批：barrier 命令单独成轮（屏障），普通消息合并相邻批。 */
	private nextBatch(slot: Slot): BufferedMessage[] {
		if (!slot.buffer.length) return [];
		const first = slot.buffer.shift();
		// 不变量：上方 !slot.buffer.length 已返回 ⇒ shift 必得首条；缺失为不可达防御分支（同空批返回）。
		if (!first) return [];
		const batch = [first];
		if (!first.callbacks.signal && !this.isBarrier(first.text)) {
			while (slot.buffer.length) {
				const next = slot.buffer[0];
				if (!next || next.callbacks.signal || this.isBarrier(next.text)) break;
				const shifted = slot.buffer.shift();
				if (shifted) batch.push(shifted);
			}
		}
		return batch;
	}

	/** 多条合并为一条提交；单条原样；屏障命令原样。 */
	private combinedText(batch: BufferedMessage[]): string {
		const first = batch[0];
		// 不变量：调用面批次均为非空（nextBatch 保证）；空批为不可达防御分支（返回空串）。
		if (!first) return "";
		return batch.length === 1 || this.isBarrier(first.text)
			? first.text
			: batch.map((m, i) => `[第 ${i + 1} 条] ${m.text}`).join("\n");
	}
	private async release(resource: ChatResource): Promise<void> {
		try { resource.detach?.(); }
		finally {
			try { await resource.session.dispose(); }
			finally { resource.shutdown?.(); }
		}
	}

	private async startNewSession(key: string, slot: Slot, previous: ChatResource): Promise<boolean> {
		if (!previous.startNewSession) return false;
		try {
			const next = await previous.startNewSession(this.selectedModels.get(key));
			slot.ready = Promise.resolve(next);
			slot.transcriptFile = next.transcriptFile;
			slot.stopDelegates = next.stopDelegates;
			// /new 后同样恢复已选思考档位（与模型选择同构）。 
			const thinking = this.selectedThinking.get(key);
			if (thinking) {
				try { this.switchThinking(next.session, thinking); }
				catch (err) { log.warn("[router] could not restore thinking level:", err); }
			}
		} catch (error) {
			log.warn("[router] could not start a new session:", error);
			return false;
		}
		await this.release(previous).catch((error) => log.error("[router] release failed:", error));
		return true;
	}

	/** 清除本单聊历史：开启空白会话（旧 transcript 不再续接）+ 派生索引清除（墓碑防复活）。 */
	private async clearChatHistory(key: string, slot: Slot, resource: ChatResource): Promise<string> {
		if (!await this.startNewSession(key, slot, resource)) return "未能新建空白会话，历史未清除。";
		this.notes.delete(key);
		try {
			const index = await this.opts.invalidateHistory?.(key);
			return ["已开启空白会话；本单聊历史已从检索与续接中移除（派生索引已清、旧会话不再续接），长期记忆仍保留。", index].filter(Boolean).join("\n");
		} catch {
			return "已开启空白会话，旧历史清除未全部完成，请重试。";
		}
	}

	/** Commands bypass the LLM; ordinary messages use the normal turn lifecycle. */
	private async runOnce(key: string, slot: Slot, input: string, callbacks: TurnCallbacks, inputLabel?: string, images?: ImageContent[]): Promise<string> {
		const resource = await slot.ready;
		if (slot.revoked || callbacks.signal?.aborted) return CANCELLED_MESSAGE;
		const { session } = resource;
		// 带图消息仅在 caption 以 / 开头命中斜杠命令时直答（防问候直答「你好」等非斜杠命令误吞附带图片）。
		const command = images?.length && !input.trimStart().startsWith("/") ? undefined : this.findCommand(input);
		const abort = new AbortController();
		slot.abort = abort;
		const cancel = () => abort.abort();
		callbacks.signal?.addEventListener("abort", cancel, { once: true });
		try {
			if (command) {
				this.opts.onCommand?.(input, slot.meta.isGroup, key);
				return await command.execute({
					key,
					signal: abort.signal,
					// BRD-035：命令内长任务（/code 引擎流式汇报）经此 sink 到达通道层。
					onProgress: callbacks.onProgress,
					session,
					startNewSession: () => this.startNewSession(key, slot, resource),
					coding: resource.coding,
					web: resource.web,
					docs: resource.docs,
					orca: resource.orca,
					isGroup: slot.meta.isGroup,
					trust: resource.trust,
					runtime: this.opts.modelRuntime,
					configuredModels: this.opts.configuredModels,
					getSelectedModel: () => this.selectedModels.get(key),
					setSelectedModel: (model) => { this.selectedModels.set(key, model); },
					currentModel: () => (session as TurnSession & Partial<Pick<AgentSession, "model">>).model,
					switchModel: (model) => this.switchModel(session, model),
					fromUserid: slot.meta.fromUserid,
					currentThinking: () => this.currentThinking(session),
					switchThinking: (level) => this.switchThinking(session, level),
					getSelectedThinking: () => this.selectedThinking.get(key),
					setSelectedThinking: (level) => { this.selectedThinking.set(key, level); },
					// /status 用的进程级只读状态：活跃会话数 + 排队消息总数。
					stats: () => ({
						sessions: this.slots.size,
						pending: [...this.slots.values()].reduce((n, s) => n + s.pending, 0),
					}),
					// BRD-017 R2：持久会话索引的进程内累计（/status Lifetime 行跨轮转/重启合并）。
					sessionUsage: () => this.opts.sessionUsage?.(key),
					platformStatus: this.opts.platformStatus,
					appVersion: this.opts.appVersion,
					statusModels: this.opts.statusModels,
					sandboxStatus: this.opts.sandboxStatus,
					platformLine: this.opts.platformLine,
					backendStatus: this.opts.backendStatus,
					tasks: this.opts.taskStatus,
					orcaStatus: resource.orca ? this.opts.orcaStatus : undefined,
					codingStatus: resource.coding ? this.opts.codingStatus : undefined,
					selfRepairStatus: this.opts.selfRepairStatus,
					gatewayStatus: this.opts.gatewayStatus,
					trashStatus: this.opts.trashStatus,
					approvals: (k) => this.opts.approvals?.(k),
					memoryAdmin: () => resource.memoryAdmin?.(),
					memoryRouterStatus: resource.memoryRouterStatus,
					history: this.opts.memoryHistory,
					candidates: this.opts.memoryCandidates,
					clearHistory: () => this.clearChatHistory(key, slot, resource),
				}, input);
			}
			if (resource.skillQuery && !slot.meta.isGroup && !images?.length && inputLabel === undefined && !this.notes.has(key)) {
				const answer = await resource.skillQuery(input, abort.signal);
				if (answer !== undefined) return abort.signal.aborted ? CANCELLED_MESSAGE : answer;
			}
			const memoryQuery = !slot.meta.isGroup && inputLabel === undefined && !input.startsWith("/") ? input : undefined;
			if (memoryQuery !== undefined && resource.memoryAdmin?.()) {
				const report = this.opts.onTurnAnswer ? (answer: string) => this.opts.onTurnAnswer?.(key, input, answer) : undefined;
				return await this.prompt(resource, this.withNotices(key, input, inputLabel), callbacks, abort, report, images, slot, memoryQuery);
			}
			return await this.prompt(resource, this.withNotices(key, input, inputLabel), callbacks, abort, undefined, images, slot);
		} finally {
			callbacks.signal?.removeEventListener("abort", cancel);
			if (slot.abort === abort) slot.abort = undefined;
		}
	}

	/**
	 * 通知与 pending 感知注入（R1/R3，BRD-001）：普通 LLM 轮输入前拼入宿主系统通知段；
	 * 命令轮不注入（宿主直答不经模型，注入无意义，通知留待下一普通轮）。
	 * inputLabel：输入段的标签——普通轮是用户消息；resume 轮（BRD-009）是宿主事件，
	 * 显式标注非用户发言，防模型把续跑指令当成用户新诉求。
	 */
	private withNotices(key: string, input: string, inputLabel = "【用户消息】"): string {
		const notices = this.drainNotes(key);
		const pending = this.opts.pendingNotice?.(key);
		if (!notices.length && !pending) return input;
		const lines = [...notices, ...(pending ? [pending] : [])].join("\n");
		return `【系统通知 · 宿主注入，非用户发言】\n${lines}\n（请将以上通知纳入你的上下文认知；不要复述本段，不要重复提交已完结的请求。）\n\n${inputLabel}\n${input}`;
	}

	/**
	 * 带图轮视觉模型切换（多模型自适应切换 2026-12）：prompt 前切到视觉模型，settle 后恢复基线。
	 * - 切换失败不中止轮：继续用当前模型（其 input 无 image 时 SDK 把图片降级为占位文本，caption 仍按文字回答——可观测的降级而非失败）；
	 * - finally 恢复覆盖超时/abort/异常全路径；persist:false 不写 selectedModels，TTL 重建逻辑零交互。
	 */
	private async prompt(resource: ChatResource, input: string, callbacks: TurnCallbacks, abort?: AbortController, onAnswer?: (answer: string) => void, images?: ImageContent[], slot?: Slot, memoryQuery?: string): Promise<string> {
		const timeoutMs = resource.coding ? this.opts.codingTimeoutMs ?? this.opts.timeoutMs : this.opts.timeoutMs;
		const session = resource.session;
		const baseline = (session as TurnSession & Partial<Pick<AgentSession, "model">>).model as BotModel | undefined;
		let switched = false;
		if (images?.length) {
			const vision = this.opts.resolveVisionModel?.();
			if (vision && baseline && (vision.provider !== baseline.provider || vision.id !== baseline.id)) {
				try {
					await this.switchModel(session, vision);
					switched = true;
				} catch (err) {
					log.warn("[router] vision model switch failed; using current model:", err);
				}
			}
		}
		const run = () => runTurn(session, input, { ...callbacks, timeoutMs, signal: abort?.signal, images, memoryQuery });
		let answer;
		try {
			answer = await (resource.coding ? resource.coding.workspace.run(run) : run());
		} catch (err) {
			// BRD-012 R1：runTurn 抛错（重试耗尽等）计入 onTurnResult error 车道，再按原路径上抛。
			this.opts.onTurnResult?.(resource.key ?? "unknown", input, "error", err instanceof Error ? err.message : String(err));
			throw err;
		} finally {
			if (switched && baseline) {
				try { await this.switchModel(session, baseline); }
				catch (err) {
					log.warn("[router] vision model restore failed; marking slot for retirement:", err);
					if (slot) slot.modelDirty = true;
				}
			}
		}
		// BRD-017 R2：完成轮 usage 采集（含 stopped/timeout/empty——已产生的计费照实入账；
		// runTurn 抛错路径无 usage 可采，由 catch 分支跳过）。
		if (this.opts.onTurnUsage) {
			try {
				this.opts.onTurnUsage(resource.key ?? "unknown", answer.usage, baseline ? `${baseline.provider}/${baseline.id}` : undefined, resource.harness);
			} catch (err) {
				log.warn("[router] turn usage record failed:", err);
			}
		}
		if (answer.stopped) return `${ICON.stop} 已停止本轮处理。`;
		// 失败采集（自我进化复盘的输入）：只报状态，不抛错、不阻塞回复。
		let reason: "ok" | "timeout" | "empty" = "ok";
		if (!answer.text) reason = answer.timedOut ? "timeout" : "empty";
		if (reason !== "ok") this.opts.onTurnResult?.(resource.key ?? "unknown", input, reason);
		// BRD-011 R5：成功轮回调（记忆候选 observe 挂点）；失败/超时轮不产候选。
		if (reason === "ok" && !answer.timedOut) onAnswer?.(answer.text);
		return answer.text || (answer.timedOut ? `${ICON.warn} 本次处理超时，请稍后重试。` : `${ICON.warn} 本轮未得到有效回复，请重试。`);
	}

	/** /stop：中止该会话在途轮（abort 信号），排队消息以未处理回执结算。 */
	stop(chatKey: string): boolean {
		const slot = this.slots.get(chatKey);
		if (!slot) return false;
		let stopped = false;
		if (slot.running && slot.abort) {
			slot.abort.abort();
			stopped = true;
		}
		if ((slot.stopDelegates?.() ?? 0) > 0) stopped = true;
		const queued = slot.buffer.splice(0);
		slot.pending -= queued.length;
		for (const message of queued) message.resolve(`${ICON.stop} 已停止，该消息未处理。`);
		slot.lastUsed = this.now();
		// BRD-014 R4：/stop 作废该会话的任务信封（计划级自动放行随任务中止失效）。
		if (stopped) this.opts.onStop?.(chatKey);
		return stopped;
	}

	/** 撤权立即关闭旧会话，新会话等待旧资源释放后按当前权限创建。 */
	revoke(chatKey: string): void {
		const slot = this.slots.get(chatKey);
		if (!slot) return;
		slot.revoked = true;
		slot.abort?.abort();
		this.retire(chatKey, slot);
	}

	/** 立即回收空闲会话（信任升级等场景）：在途/排队会话不动；回收后下一条消息按新状态重建。 */
	retireIfIdle(chatKey: string): boolean {
		const slot = this.slots.get(chatKey);
		if (!slot || slot.pending > 0 || slot.running) return false;
		this.retire(chatKey, slot);
		return true;
	}

	sweep(): void {
		for (const [key, slot] of this.slots) {
			if (slot.pending > 0 || slot.running) continue;
			if (this.now() - slot.lastUsed >= this.opts.ttlMs) {
				this.retire(key, slot);
				continue;
			}
			// 超限护栏：永不闲置的会话（活跃群聊）赶不上 TTL，靠 transcript 大小 retire——
			// 重开时 openChatSessionManager 轮转 chat.old，防 JSONL 无界增长写满 SD。
			if (this.oversized(slot)) {
				log.info("[router] session transcript oversized; retiring for rotation", {
					key: sanitizeId(key),
					limitBytes: this.opts.sessionMaxBytes,
				});
				this.retire(key, slot);
			}
		}
	}

	/** 活跃会话 JSONL 超限检查（无 sessionMaxBytes 或未回填 transcriptFile 时恒 false）。 */
	private oversized(slot: Slot): boolean {
		const limit = this.opts.sessionMaxBytes;
		if (!limit || !slot.transcriptFile) return false;
		try {
			const file = slot.transcriptFile();
			return Boolean(file && fs.existsSync(file) && fs.statSync(file).size > limit);
		} catch {
			return false;
		}
	}

	private retire(key: string, slot: Slot): void {
		this.slots.delete(key);
		// 挂起的缓冲消息必须收尾，否则其 Promise 永不 settle。
		for (const m of slot.buffer.splice(0)) m.resolve("会话已关闭，请重试。");
		const done = slot.queue.then(() => slot.ready).then((resource) => this.release(resource))
			.catch((err: unknown) => log.error("[router] release failed:", err));
		this.retiring.set(key, done);
		void done.finally(() => {
			if (this.retiring.get(key) === done) this.retiring.delete(key);
		});
	}

	async disposeAll(): Promise<void> {
		this.closed = true;
		for (const [key, slot] of this.slots) this.retire(key, slot);
		await Promise.all(this.retiring.values());
		this.selectedModels.clear();
		this.selectedThinking.clear();
	}

	/**
	 * /clear：清空全部会话后 router 保持可用（区别于 disposeAll 的关停语义——
	 * closed 复位，下一条消息重建会话）。在途轮等其自然结束（retire 语义），
	 * 会话 JSONL 由调用方决定是否删除（serve /clear 同时清盘）。
	 */
	async clearAll(): Promise<void> {
		await this.disposeAll();
		this.closed = false;
	}

	/** 60s sweeper 回收标记为需重试记忆初始化的空闲会话，返回回收数。 */
	async refreshExternalMemory(): Promise<number> {
		let retired = 0;
		for (const [key, slot] of [...this.slots]) {
			try {
				const resource = await slot.ready;
				if (await resource.pollExternalMemory?.() && this.retireIfIdle(key)) retired += 1;
			} catch (err: unknown) {
				log.error("[router] memory poll failed:", { key, message: (err as Error).message });
			}
		}
		return retired;
	}

	/** 全局记忆文件（SOUL 等）变更后：回收全部空闲会话（下一条消息重建）。返回回收数。 */
	retireAllIdle(): number {
		let retired = 0;
		for (const key of [...this.slots.keys()]) {
			if (this.retireIfIdle(key)) retired += 1;
		}
		return retired;
	}

	/**
	 * BRD-017 R1：进程内持有会话的 chatKey（slots + 在途回收）。
	 * 会话保留期清理把它列为活跃保护名单——即使 JSONL 长期未动也不删其目录。
	 */
	activeKeys(): string[] {
		return [...new Set([...this.slots.keys(), ...this.retiring.keys()])];
	}
}
