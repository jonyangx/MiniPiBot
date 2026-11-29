import assert from "node:assert/strict";
import { setImmediate as flush } from "node:timers/promises";
import { test } from "node:test";
import type { TurnSession } from "../../src/agent/session.ts";
import { ChatRouter } from "../../src/chat/router.ts";

class FakeSession {
	listeners = new Set<Parameters<TurnSession["subscribe"]>[0]>();
	calls: string[] = [];
	disposed = false;
	aborted = false;
	setModelCalls: unknown[] = [];
	private release?: () => void;
	// TurnSession 只读面（/status 聚合用）：最小实现。
	sessionManager = { getSessionId: () => "test-session", getSessionFile: () => undefined } as never;
	getContextUsage(): undefined { return undefined; }
	messages: never[] = [];
	subscribe: TurnSession["subscribe"] = (handler) => { this.listeners.add(handler); return () => { this.listeners.delete(handler); }; };
	async prompt(text: string) {
		this.calls.push(text);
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
	async setModel(model: unknown, _opts?: unknown) { this.setModelCalls.push(model); }
}
const meta = { isGroup: false, fromUserid: "u1" };

test("same-key creation and turns serialize while other keys run concurrently", async () => {
	const sessions = new Map<string, FakeSession>();
	let creations = 0;
	const router = new ChatRouter({ ttlMs: 100, maxActiveSessions: 3, timeoutMs: 1000,
		create: async (key) => { creations++; const session = new FakeSession(); sessions.set(key, session); return { session }; } });
	const a1 = router.handle("a", "first", meta);
	const a2 = router.handle("a", "second", meta);
	const b = router.handle("b", "other", meta);
	await flush();
	assert.equal(creations, 2);
	assert.deepEqual(sessions.get("a")!.calls, ["first"]);
	assert.deepEqual(sessions.get("b")!.calls, ["other"]);
	sessions.get("b")!.finish(); assert.equal(await b, "answer:other");
	sessions.get("a")!.finish(); assert.equal(await a1, "answer:first");
	await flush(); assert.deepEqual(sessions.get("a")!.calls, ["first", "second"]);
	sessions.get("a")!.finish(); assert.match(await a2, /answer:second/);
	await router.disposeAll();
	assert.ok([...sessions.values()].every((s) => s.disposed && s.listeners.size === 0));
});

test("TTL skips in-flight turns, then releases subscription/session/scope", async () => {
	let now = 0; let detached = 0; let stopped = 0;
	const session = new FakeSession();
	const router = new ChatRouter({ ttlMs: 10, maxActiveSessions: 1, timeoutMs: 1000, now: () => now,
		create: async () => ({ session, detach: () => { detached++; }, shutdown: () => { stopped++; } }) });
	const turn = router.handle("a", "hello", meta);
	await flush(); now = 20; router.sweep();
	assert.equal(session.disposed, false);
	assert.match(await router.handle("b", "busy", meta), /繁忙/);
	session.finish(); await turn; await flush();
	now = 40; router.sweep(); await flush();
	assert.equal(session.disposed, true); assert.equal(detached, 1); assert.equal(stopped, 1);
	await router.disposeAll();
});

test("LRU evicts idle session; factory failure does not poison next turn", async () => {
	const sessions: FakeSession[] = []; let fail = true;
	const router = new ChatRouter({ ttlMs: 100, maxActiveSessions: 1, timeoutMs: 1000,
		create: async (key) => {
			if (key === "fail" && fail) { fail = false; throw new Error("create failed"); }
			const session = new FakeSession(); sessions.push(session); return { session };
		} });
	await assert.rejects(router.handle("fail", "x", meta), /create failed/);
	const one = router.handle("a", "one", meta); await flush(); sessions[0].finish(); await one; await flush();
	const two = router.handle("fail", "retry", meta); await flush();
	assert.equal(sessions[0].disposed, true);
	sessions[1].finish(); assert.equal(await two, "answer:retry"); await router.disposeAll();
});

test("timeout aborts current turn without reusing previous answer", async () => {
	const session = new FakeSession();
	const router = new ChatRouter({ ttlMs: 100, maxActiveSessions: 1, timeoutMs: 25, create: async () => ({ session }) });
	const first = router.handle("a", "first", meta); await flush(); session.finish();
	assert.equal(await first, "answer:first");
	assert.match(await router.handle("a", "stuck", meta), /超时/);
	assert.equal(session.aborted, true); assert.equal(session.listeners.size, 0);
	await router.disposeAll();
});

test("busy messages queue and are merged into one next turn", async () => {
	const session = new FakeSession();
	const router = new ChatRouter({ ttlMs: 100, maxActiveSessions: 1, timeoutMs: 1000,
		create: async () => ({ session }) });
	const first = router.handle("a", "first", meta);
	await flush();
	assert.equal(router.isBusy("a"), true);

	const q1 = router.handle("a", "question 1", meta);
	const q2 = router.handle("a", "question 2", meta);
	await flush();
	assert.deepEqual(session.calls, ["first"], "排队消息不应开新轮");
	assert.equal(router.isBusy("a"), true);

	session.finish();
	assert.equal(await first, "answer:first");
	await flush(); // 让合并轮的 prompt 发出
	assert.deepEqual(session.calls, ["first", "[第 1 条] question 1\n[第 2 条] question 2"]);

	session.finish();
	assert.match(await q1, /answer:\[第 1 条\]/);
	assert.match(await q2, /合并处理/);
	await flush();
	assert.equal(router.isBusy("a"), false);
	await router.disposeAll();
});

test("queue cap rejects excess messages; disposeAll settles queued promises", async () => {
	const session = new FakeSession();
	const router = new ChatRouter({ ttlMs: 100, maxActiveSessions: 1, timeoutMs: 1000, queueMax: 2,
		create: async () => ({ session }) });
	const first = router.handle("a", "first", meta);
	await flush();
	const q1 = router.handle("a", "q1", meta);
	const q2 = router.handle("a", "q2", meta);
	const q3 = router.handle("a", "q3", meta);
	assert.match(await q3, /排队消息较多/);

	// 在途轮未结束即关闭：排队的 Promise 必须 settle，不能悬挂
	await router.disposeAll();
	assert.match(await q1, /会话已关闭/);
	assert.match(await q2, /会话已关闭/);
	session.finish();
	await first.catch(() => {});
});

test("queued batch arriving during merged turn forms next batch", async () => {
	const session = new FakeSession();
	const router = new ChatRouter({ ttlMs: 100, maxActiveSessions: 1, timeoutMs: 1000,
		create: async () => ({ session }) });
	const first = router.handle("a", "first", meta);
	await flush();
	const q1 = router.handle("a", "q1", meta);
	session.finish();
	await first;
	await flush();
	assert.deepEqual(session.calls[1], "q1");

	// 合并轮进行中再排队
	const q2 = router.handle("a", "q2", meta);
	const q3 = router.handle("a", "q3", meta);
	session.finish();
	await q1;
	await flush();
	assert.deepEqual(session.calls[2], "[第 1 条] q2\n[第 2 条] q3");
	session.finish();
	await q2;
	await q3;
	await router.disposeAll();
});

test("/models、/model 只看配置列表，目录内模型一律拒绝", async () => {
	const session = new FakeSession();
	const fakeRuntime = {
		getModels: () => [
			{ provider: "anthropic", id: "claude-catalog" },
			{ provider: "openai", id: "gpt-catalog" },
		],
		getModel: (provider: string, id: string) =>
			provider === "magpie" && id === "m1" ? { provider: "magpie", id: "m1" } : undefined,
	};
	const router = new ChatRouter({
		ttlMs: 100, maxActiveSessions: 2, timeoutMs: 1000,
		modelRuntime: fakeRuntime as never,
		configuredModels: () => [{ provider: "magpie", id: "m1" }, { provider: "magpie", id: "m2" }],
		create: async () => ({ session }),
	});
	try {
		const list = await router.handle("a", "/models", meta);
		assert.match(list, /magpie\/m1/);
		assert.match(list, /magpie\/m2/);
		assert.doesNotMatch(list, /claude-catalog|gpt-catalog/);

		// runtime 认识的目录模型，只要不在配置列表就拒绝
		const rejected = await router.handle("a", "/model anthropic/claude-catalog", meta);
		assert.match(rejected, /不在 minipibot 配置列表/);
		assert.equal(session.setModelCalls.length, 0);

		// 配置列表内的模型可切换
		const switched = await router.handle("a", "/model magpie/m1", meta);
		assert.match(switched, /已切换模型：magpie\/m1/);
		assert.deepEqual(session.setModelCalls, [{ provider: "magpie", id: "m1" }]);
	} finally {
		await router.disposeAll();
	}
});

test("/models 未注入 configuredModels 时回退全目录（兼容旧行为）", async () => {
	const session = new FakeSession();
	const fakeRuntime = {
		getModels: () => [{ provider: "anthropic", id: "claude-catalog" }],
		getModel: () => undefined,
	};
	const router = new ChatRouter({
		ttlMs: 100, maxActiveSessions: 2, timeoutMs: 1000,
		modelRuntime: fakeRuntime as never,
		create: async () => ({ session }),
	});
	try {
		assert.match(await router.handle("a", "/models", meta), /claude-catalog/);
	} finally {
		await router.disposeAll();
	}
});

test("群聊 /models、/model 被门禁拒绝（共享会话，评审 #9）", async () => {
	const session = new FakeSession();
	const router = new ChatRouter({
		ttlMs: 100, maxActiveSessions: 1, timeoutMs: 1000,
		modelRuntime: { getModels: () => [], getModel: () => undefined } as never,
		configuredModels: () => [{ provider: "magpie", id: "m1" }],
		create: async () => ({ session }),
	});
	try {
		const group = { isGroup: true, fromUserid: "u1" };
		assert.match(await router.handle("g", "/models", group), /群聊不支持模型命令/);
		assert.match(await router.handle("g", "/model magpie/m1", group), /群聊不支持模型命令/);
		assert.equal(session.setModelCalls.length, 0);
	} finally {
		await router.disposeAll();
	}
});

test("轮次进度提示经 meta.onProgress 透传给宿主（思考中 / 工具调用）", async () => {
	const session = new FakeSession();
	const hints: string[] = [];
	const router = new ChatRouter({ ttlMs: 100, maxActiveSessions: 1, timeoutMs: 1000,
		create: async () => ({ session }) });
	const turn = router.handle("a", "hello", { ...meta, onProgress: (h) => hints.push(h) });
	await flush();
	// 模拟 SDK 事件：工具开始执行。
	for (const handler of session.listeners) {
		handler({ type: "tool_execution_start", toolName: "run_whitelisted_command" } as never);
	}
	assert.match(hints[0] ?? "", /执行命令中/);
	assert.ok(!hints.some((h) => /思考中/.test(h)), "更具体的状态出现后不再补发首条提示");
	session.finish();
	await turn;
	await router.disposeAll();
});

test("sweep 对活跃但 JSONL 超限的会话 retire（重开时轮转，评审 #5）", async (t) => {
	const { mkdtempSync, writeFileSync, rmSync } = await import("node:fs");
	const { tmpdir } = await import("node:os");
	const path = await import("node:path");
	const dir = mkdtempSync(path.join(tmpdir(), "mpb-router-rot-"));
	t.after(() => rmSync(dir, { recursive: true, force: true }));
	const big = path.join(dir, "chat.jsonl");
	writeFileSync(big, "x".repeat(100));

	const session = new FakeSession();
	const router = new ChatRouter({
		ttlMs: 100_000, maxActiveSessions: 1, timeoutMs: 1000, sessionMaxBytes: 50,
		create: async () => ({ session, transcriptFile: () => big }),
	});
	const turn = router.handle("a", "hello", meta);
	await flush();
	session.finish();
	await turn;
	await flush();
	// 未超时（now-lastUsed < ttl），但 transcript 超限 → sweep 仍应 retire
	router.sweep();
	await flush();
	assert.equal(session.disposed, true, "超限会话应被 retire");
	await router.disposeAll();
});

test("/stop 中止在途轮并以停止文案结算排队消息", async () => {
	const session = new FakeSession();
	const router = new ChatRouter({ ttlMs: 100, maxActiveSessions: 1, timeoutMs: 5000, create: async () => ({ session }) });
	const first = router.handle("a", "first", meta);
	const queued = router.handle("a", "queued", meta);
	await flush();
	assert.equal(router.isBusy("a"), true);
	assert.equal(router.stop("a"), true);
	assert.match(await first, /已停止本轮处理/);
	assert.match(await queued, /未处理/);
	assert.equal(session.aborted, true);
	assert.equal(session.listeners.size, 0);
	const after = router.handle("a", "after", meta);
	await flush();
	session.aborted = false; // 真实会话在新 prompt 上会重置中止标志
	session.finish();
	assert.equal(await after, "answer:after");
	assert.equal(router.stop("missing"), false);
	await router.disposeAll();
});
