/**
 * BRD-051 R3：`/steer` 中途转向缓冲（纯内存有界 Map，chatKey 隔离）。
 *
 * - 入队：serve-inbound stage-0 宿主直答（管理员单聊；单条 ≤500 字、redactText 后入槽；
 *   每 chatKey 有界 FIFO 上限 3 条）。
 * - 消费：编码子会话工具返回边界（检查点 A）与定向修复轮提示（检查点 B）各消费一条，
 *   一次消费即出队，绝不重复注入；不做 mid-stream 硬打断（BRD-049 §4 红线）。
 * - 清理：/stop 清该 chatKey、/clear 清全部、编码交付结算 drain 残余并在交付文本诚实披露
 *   ——转向指令生命周期不越过任务生命周期，绝不残留污染下一任务。
 * - 不落盘、不跨进程——重启即空（入队与消费同进程内完成，跨进程语义无意义）。
 */

const MAX_PER_CHAT = 3;
export const STEER_MAX_CHARS = 500;

export interface SteerPushResult {
	ok: boolean;
	/** 拒绝原因（可读，直答回执用）；ok=true 时 undefined。 */
	reason?: string;
}

export class SteerBuffer {
	private readonly queues = new Map<string, string[]>();

	/** 入队一条转向指令（调用方已脱敏；此处再做长度/空校验）。 */
	push(chatKey: string, text: string): SteerPushResult {
		const clean = text.trim();
		if (!clean) return { ok: false, reason: "转向指令为空。" };
		if (clean.length > STEER_MAX_CHARS) return { ok: false, reason: `转向指令过长（${clean.length} > ${STEER_MAX_CHARS} 字），请精简后重发。` };
		const queue = this.queues.get(chatKey) ?? [];
		if (queue.length >= MAX_PER_CHAT) return { ok: false, reason: `转向指令槽已满（${MAX_PER_CHAT} 条未消费）；请用更明确的单条指令（/stop 可强停在途任务）。` };
		queue.push(clean);
		this.queues.set(chatKey, queue);
		return { ok: true };
	}

	/** 检查点消费最旧一条（一次消费即出队；空返回 undefined）。 */
	consume(chatKey: string): string | undefined {
		const queue = this.queues.get(chatKey);
		if (!queue?.length) return undefined;
		const text = queue.shift();
		if (!queue.length) this.queues.delete(chatKey);
		return text;
	}

	/** 结束/取消/停止时清空该会话残余，返回被移除条目（交付文本诚实披露用）。 */
	drain(chatKey: string): string[] {
		const queue = this.queues.get(chatKey);
		this.queues.delete(chatKey);
		return queue ?? [];
	}

	/** /clear 全量清空（不留任何残留）。 */
	clearAll(): void {
		this.queues.clear();
	}

	pending(chatKey: string): number {
		return this.queues.get(chatKey)?.length ?? 0;
	}
}
