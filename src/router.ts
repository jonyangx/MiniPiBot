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
interface Slot {
	ready: Promise<ChatResource>;
	queue: Promise<void>;
	pending: number;
	lastUsed: number;
}
interface RouterOptions {
	create: (key: string, meta: ChatMeta) => Promise<ChatResource>;
	ttlMs: number;
	maxActiveSessions: number;
	timeoutMs: number;
	now?: () => number;
}

/** 每 key 队列；创建也占用容量，忙碌会话不被回收或驱逐。 */
export class ChatRouter {
	private readonly slots = new Map<string, Slot>();
	private readonly retiring = new Map<string, Promise<void>>();
	private readonly opts: RouterOptions;
	private closed = false;
	private readonly now: () => number;

	constructor(opts: RouterOptions) {
		this.opts = opts;
		this.now = opts.now ?? Date.now;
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
			slot = { ready, queue: Promise.resolve(), pending: 0, lastUsed: this.now() };
			this.slots.set(key, slot);
		}
		const current = slot;
		current.pending++;
		const result = current.queue.then(async () => {
			const { session } = await current.ready;
			const answer = await runTurn(session, text, { timeoutMs: this.opts.timeoutMs, onDelta });
			return answer.text || (answer.timedOut ? "本次处理超时，请稍后重试。" : "本轮未得到有效回复，请重试。");
		});
		current.queue = result.then(() => {}, () => {}).finally(() => {
			current.pending--;
			current.lastUsed = this.now();
		});
		// 创建失败的 slot 不留在缓存中，后续消息可重建。
		void current.ready.catch(() => {
			if (this.slots.get(key) === current) this.slots.delete(key);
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
