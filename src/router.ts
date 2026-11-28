import { runTurn, type TurnSession } from "./agent/session.ts";
import { log } from "./logger.ts";

export interface ChatMeta {
	isGroup: boolean;
	fromUserid: string;
}
export interface ChatResource {
	session: TurnSession;
	detach?: () => void;
	shutdown?: () => void;
}
interface BufferedMessage {
	text: string;
	onDelta?: (delta: string) => void;
	resolve: (answer: string) => void;
}
interface Slot {
	ready: Promise<ChatResource>;
	queue: Promise<void>;
	pending: number;
	lastUsed: number;
	/** 忙时到达的消息缓冲；本轮结束后合并为一条提交下一轮 */
	buffer: BufferedMessage[];
	/** 是否有 turn 在途（含缓冲合并轮） */
	running: boolean;
}
interface RouterOptions {
	create: (key: string, meta: ChatMeta) => Promise<ChatResource>;
	ttlMs: number;
	maxActiveSessions: number;
	timeoutMs: number;
	/** 单会话排队上限；忙时到达超出即直接回繁忙提示（默认 8） */
	queueMax?: number;
	now?: () => number;
}

const QUEUE_FULL_REPLY = "当前排队消息较多，请稍后重试。";
const MERGED_NOTICE = "（已与前面排队的消息合并处理，回复见上一条。）";

/** 每 key 队列；创建也占用容量，忙碌会话不被回收或驱逐。 */
export class ChatRouter {
	private readonly slots = new Map<string, Slot>();
	private readonly retiring = new Map<string, Promise<void>>();
	private readonly opts: RouterOptions;
	private closed = false;
	private readonly now: () => number;

	constructor(opts: RouterOptions) {
		this.opts = opts;
		this.queueMax = opts.queueMax ?? 8;
		this.now = opts.now ?? Date.now;
	}

	private readonly queueMax: number;

	/** 该 key 是否有 turn 在途（含缓冲合并轮）。供调用方在提交前展示排队反馈。 */
	isBusy(key: string): boolean {
		return this.slots.get(key)?.running ?? false;
	}

	handle(key: string, text: string, meta: ChatMeta, onDelta?: (delta: string) => void): Promise<string> {
		if (this.closed) return Promise.reject(new Error("router is shutting down"));
		let slot = this.slots.get(key);
		if (!slot) {
			if (this.slots.size >= this.opts.maxActiveSessions) {
				const idle = [...this.slots].filter(([, s]) => s.pending === 0)
					.sort((a, b) => a[1].lastUsed - b[1].lastUsed)[0];
				if (!idle) return Promise.resolve("当前会话繁忙，请稍后重试。");
				this.retire(idle[0], idle[1]);
			}
			const retirement = this.retiring.get(key);
			const ready = Promise.resolve(retirement).then(() => this.opts.create(key, meta));
			slot = { ready, queue: Promise.resolve(), pending: 0, lastUsed: this.now(), buffer: [], running: false };
			this.slots.set(key, slot);
		}
		const current = slot;
		current.pending++;
		current.lastUsed = this.now();

		// 忙时入队：本轮结束后与其他缓冲消息合并为一条提交下一轮；首批消息拿完整答案，其余拿合并提示（避免重复回复）。
		if (current.running) {
			if (current.buffer.length >= this.queueMax) {
				current.pending--;
				return Promise.resolve(QUEUE_FULL_REPLY);
			}
			return new Promise<string>((resolve) => {
				current.buffer.push({ text, onDelta, resolve });
			});
		}
		return this.startRun(key, current, text, onDelta);
	}

	/** 开启一轮（含其后的缓冲合并轮），直到缓冲清空。 */
	private startRun(key: string, slot: Slot, text: string, onDelta?: (delta: string) => void): Promise<string> {
		slot.running = true;
		const runOnce = async (input: string, delta?: (d: string) => void): Promise<string> => {
			const { session } = await slot.ready;
			const answer = await runTurn(session, input, { timeoutMs: this.opts.timeoutMs, onDelta: delta });
			return answer.text || (answer.timedOut ? "本次处理超时，请稍后重试。" : "本轮未得到有效回复，请重试。");
		};
		const result = slot.queue.then(() => runOnce(text, onDelta));
		// 本轮 settle（无论成败）后合并处理缓冲区，直到清空；期间新到达的消息继续入队，形成后续批次。
		slot.queue = result.then(() => {}, () => {}).then(async () => {
			while (slot.buffer.length > 0) {
				const batch = slot.buffer.splice(0);
				const combined = batch.map((m, i) => `[第 ${i + 1} 条] ${m.text}`).join("\n");
				try {
					const reply = await runOnce(combined, batch[0].onDelta);
					batch[0].resolve(reply);
					for (const m of batch.slice(1)) m.resolve(MERGED_NOTICE);
				} catch (err) {
					const msg = `出错了: ${(err as Error).message}`;
					for (const m of batch) m.resolve(msg);
				}
				slot.pending -= batch.length;
				slot.lastUsed = this.now();
			}
		}).then(() => {}, () => {}).finally(() => {
			slot.running = false;
			slot.pending--; // 发起本轮的那条消息
			slot.lastUsed = this.now();
		});
		// 创建失败的 slot 不留在缓存中，后续消息可重建。
		void slot.ready.catch(() => {
			if (this.slots.get(key) === slot) this.slots.delete(key);
		});
		return result;
	}

	sweep(): void {
		for (const [key, slot] of this.slots) {
			if (slot.pending === 0 && this.now() - slot.lastUsed >= this.opts.ttlMs) this.retire(key, slot);
		}
	}

	private retire(key: string, slot: Slot): void {
		this.slots.delete(key);
		// 挂起的缓冲消息必须收尾，否则其 Promise 永不 settle。
		for (const m of slot.buffer.splice(0)) m.resolve("会话已关闭，请重试。");
		const done = slot.queue.then(() => slot.ready).then(async (resource) => {
			try { resource.detach?.(); }
			finally {
				try { await resource.session.dispose(); }
				finally { resource.shutdown?.(); }
			}
		}).catch((err: unknown) => log.error("[router] release failed:", err));
		this.retiring.set(key, done);
		void done.finally(() => {
			if (this.retiring.get(key) === done) this.retiring.delete(key);
		});
	}

	async disposeAll(): Promise<void> {
		this.closed = true;
		for (const [key, slot] of this.slots) this.retire(key, slot);
		await Promise.all(this.retiring.values());
	}
}
