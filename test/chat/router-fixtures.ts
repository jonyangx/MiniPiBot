import type { TurnSession } from "../../src/agent/session.ts";

export class FakeSession {
	listeners = new Set<Parameters<TurnSession["subscribe"]>[0]>();
	calls: string[] = [];
	/** 每轮 prompt 收到的 images（多模型自适应切换：带图轮图片应达 SDK）。 */
	promptImages: Array<unknown> = [];
	disposed = false;
	aborted = false;
	setModelCalls: unknown[] = [];
	setModelOpts: unknown[] = [];
	/** 会话基线模型（router 带图轮切换/恢复的快照来源）。 */
	model: unknown = { provider: "anthropic", id: "base" };
	private release?: () => void;
	// TurnSession 只读面（/status 聚合用）：最小实现。
	sessionManager = { getSessionId: () => "test-session", getSessionFile: () => undefined } as never;
	getContextUsage(): undefined { return undefined; }
	messages: never[] = [];
	subscribe: TurnSession["subscribe"] = (handler) => { this.listeners.add(handler); return () => { this.listeners.delete(handler); }; };
	async prompt(text: string, opts?: { images?: unknown[] }) {
		this.calls.push(text);
		this.promptImages.push(opts?.images);
		await new Promise<void>((resolve) => { this.release = resolve; });
		if (!this.aborted) for (const handler of this.listeners) handler({ type: "message_end", message: {
			role: "assistant", content: [{ type: "text", text: `answer:${text}` }],
		} } as Parameters<typeof handler>[0]);
	}
	finish() { this.release?.(); }
	async abort() { this.aborted = true; this.finish(); }
	async waitForIdle() {}
	dispose() { this.disposed = true; }
	// biome-ignore lint: 测试桩，签名宽松即可
	async setModel(model: unknown, opts?: unknown) { this.setModelCalls.push(model); this.setModelOpts.push(opts); }
	thinkingLevel = "medium";
	thinkingCalls: string[] = [];
	setThinkingLevel(level: string) { this.thinkingCalls.push(level); this.thinkingLevel = level; }
}

export const meta = { isGroup: false, fromUserid: "u1" };
