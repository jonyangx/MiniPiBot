import { DEFAULT_WAIT_LIMIT, type PendingCommand, type Waiter, type WaitOutcome } from "./approval-cards.ts";

/**
 * BRD-014 R2 同步等待器管理单源。
 *
 * 解决三类竞态与泄漏：
 * 1. 先构造 onAbort 再检查 signal.aborted（杜绝 abort 竞态死锁与 activeWaiters 泄漏）。
 * 2. 批准认领时立即清计时器与 abort 监听（防止执行途中计时器触发误判 expired）。
 * 3. 所有结算路径（approved/denied/expired/aborted/close/clear）统一走 settleWaiter 清理监听与计数。
 */
export class WaiterTracker {
	private active = 0;
	private readonly limit: number;

	constructor(limit = DEFAULT_WAIT_LIMIT) {
		this.limit = limit;
	}

	/** 挂载等待器到 pending，并在到期/中止时调用回调。 */
	attach(
		pending: PendingCommand,
		opts: {
			signal?: AbortSignal;
			suspend?: () => void;
			resume?: () => void;
			timeoutMs: number;
			onAbort: () => void;
			onExpire: () => void;
		},
	): Promise<WaitOutcome> | undefined {
		if (this.active >= this.limit || pending.waiter) return undefined;
		return new Promise<WaitOutcome>((resolve) => {
			const waiter: Waiter = {
				settled: false,
				resolve,
				suspend: opts.suspend,
				resume: opts.resume,
				signal: opts.signal,
			};
			pending.waiter = waiter;
			pending.quiet = true;
			this.active++;

			// 必须先绑定 onAbort，再检查 signal.aborted，防止挂起窗内已中止时回调为 undefined 导致永久悬挂。
			waiter.onAbort = (): void => {
				if (waiter.settled) return;
				opts.onAbort();
				this.settle(pending, { status: "aborted" });
			};

			if (opts.signal?.aborted) {
				waiter.onAbort();
				return;
			}

			opts.signal?.addEventListener("abort", waiter.onAbort, { once: true });
			waiter.timer = setTimeout(() => {
				if (waiter.settled) return;
				opts.onExpire();
				this.settle(pending, { status: "expired" });
			}, Math.max(1000, opts.timeoutMs));
			waiter.suspend?.();
		});
	}

	/** 批准认领进入执行前摘除超时器与中止监听，避免执行途中计时器误触发 expired。 */
	disarmBeforeExec(pending: PendingCommand): void {
		const waiter = pending.waiter;
		if (!waiter || waiter.settled) return;
		if (waiter.timer) {
			clearTimeout(waiter.timer);
			waiter.timer = undefined;
		}
		if (waiter.onAbort) {
			waiter.signal?.removeEventListener("abort", waiter.onAbort);
			waiter.onAbort = undefined;
		}
		waiter.resume?.();
		waiter.resume = undefined;
	}

	/** /approve later 延期时重置到期计时器。 */
	resetTimer(pending: PendingCommand, timeoutMs: number, onExpire: () => void): void {
		const waiter = pending.waiter;
		if (!waiter || waiter.settled) return;
		if (waiter.timer) clearTimeout(waiter.timer);
		waiter.timer = setTimeout(() => {
			if (waiter.settled) return;
			onExpire();
			this.settle(pending, { status: "expired" });
		}, Math.max(1000, timeoutMs));
	}

	/** 唯一结算出口：清计时器、卸 abort 监听、递减计数、恢复轮超时并解析 Promise。 */
	settle(pending: PendingCommand, outcome: WaitOutcome): void {
		const waiter = pending.waiter;
		if (!waiter || waiter.settled) return;
		waiter.settled = true;
		if (waiter.timer) {
			clearTimeout(waiter.timer);
			waiter.timer = undefined;
		}
		if (waiter.onAbort) {
			waiter.signal?.removeEventListener("abort", waiter.onAbort);
			waiter.onAbort = undefined;
		}
		this.active = Math.max(0, this.active - 1);
		pending.waiter = undefined;
		waiter.resume?.();
		waiter.resolve(outcome);
	}
}
