/**
 * Gateway 跨协议共享并发槽（BRD-015 R2.4）。
 * A2A 与 MCP 等所有执行类请求共用同一控制器（默认最大并发 1）——槽满立即拒绝、
 * 不排队堆积，由各协议适配器映射为各自的规范错误码（A2A -32000 busy / MCP JSON-RPC error）。
 * 这是 Pi 4 2GB 档的跨协议过载护栏：任意两个协议同时打入两个 LLM 会话/脚本执行都不可能。
 */
export class GatewayConcurrency {
	private active = 0;
	private readonly max: number;

	constructor(max: number) {
		if (!Number.isSafeInteger(max) || max < 1 || max > 4) {
			throw new Error(`Gateway 并发上限必须在 1..4：${max}`);
		}
		this.max = max;
	}

	/** 尝试占用一个槽；满则立即返回 false（拒绝，不排队）。 */
	tryAcquire(): boolean {
		if (this.active >= this.max) return false;
		this.active++;
		return true;
	}

	release(): void {
		this.active = Math.max(0, this.active - 1);
	}

	snapshot(): { active: number; max: number } {
		return { active: this.active, max: this.max };
	}
}
