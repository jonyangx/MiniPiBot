export type ModelWorkload = "interactive" | "background";

type Release = () => void;

interface Waiter {
	workload: ModelWorkload;
	signal: AbortSignal | undefined;
	onAbort: () => void;
	resolve: (release: Release) => void;
}

/** FIFO among eligible requests, with one running slot and one queue position reserved for chat. */
export class ModelWorkBudget {
	private active = 0;
	private backgroundActive = 0;
	private readonly waiting: Waiter[] = [];
	private readonly limit: number;
	private readonly queueLimit: number;

	constructor(limit: number, queueLimit: number) {
		this.limit = limit;
		this.queueLimit = queueLimit;
	}

	acquire(workload: ModelWorkload, signal?: AbortSignal): Promise<Release> {
		if (signal?.aborted) return Promise.reject(signal.reason);
		const queueLimit = workload === "background" ? this.queueLimit - 1 : this.queueLimit;
		if (this.waiting.length >= queueLimit && !this.canStart(workload)) {
			return Promise.reject(new Error("模型请求队列已满，请稍后重试。"));
		}
		return new Promise((resolve, reject) => {
			const waiter: Waiter = {
				workload, signal, resolve,
				onAbort: () => {
					this.waiting.splice(this.waiting.indexOf(waiter), 1);
					reject(signal?.reason);
				},
			};
			signal?.addEventListener("abort", waiter.onAbort, { once: true });
			this.waiting.push(waiter);
			this.drain();
		});
	}

	private canStart(workload: ModelWorkload): boolean {
		return this.active < this.limit && (workload === "interactive" || this.backgroundActive < this.limit - 1);
	}

	private drain(): void {
		while (this.active < this.limit) {
			const index = this.waiting.findIndex(({ workload }) => this.canStart(workload));
			if (index === -1) return;
			const waiter = this.waiting.splice(index, 1)[0];
			// 防御守卫：index !== -1 已保证 splice 必切出一个元素，此处不可达；提前返回不触碰 active/backgroundActive 计数。
			if (waiter === undefined) return;
			waiter.signal?.removeEventListener("abort", waiter.onAbort);
			this.active++;
			if (waiter.workload === "background") this.backgroundActive++;
			let released = false;
			waiter.resolve(() => {
				if (released) return;
				released = true;
				this.active--;
				if (waiter.workload === "background") this.backgroundActive--;
				this.drain();
			});
		}
	}
}
