import assert from "node:assert/strict";
import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import path from "node:path";
import { setImmediate as flush } from "node:timers/promises";
import { test } from "node:test";
import type { TurnSession } from "../../src/agent/session.ts";
import { ChatRouter } from "../../src/chat/router.ts";
import { defaultCommands, pairingCommand } from "../../src/chat/commands.ts";
import { completePairing } from "../../src/config/pairing.ts";
import { fakeConfig } from "../helpers.ts";

class FakeSession {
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
	const turn = router.handle("a", "ping", meta);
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
	const turn = router.handle("a", "ping", { ...meta, onProgress: (h) => hints.push(h) });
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
	const turn = router.handle("a", "ping", meta);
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

test("/thinking 切换即时生效；查询显示已选；非法档位拒绝；群聊门禁", async () => {
	const session = new FakeSession();
	// maxActiveSessions=2：单聊 "a" 与群聊 "g" 是两个 key，各占一个 slot。
	const router = new ChatRouter({ ttlMs: 100, maxActiveSessions: 2, timeoutMs: 1000,
		create: async () => ({ session }) });
	try {
		// 无参查询：未选择时显示会话当前档位（fake 默认 medium）
		assert.match(await router.handle("a", "/thinking", meta), /当前思考档位：medium/);
		// 切换即时生效
		assert.match(await router.handle("a", "/thinking off", meta), /已设置思考档位：off/);
		assert.deepEqual(session.thinkingCalls, ["off"]);
		assert.equal(session.thinkingLevel, "off");
		// 查询显示已选
		assert.match(await router.handle("a", "/thinking", meta), /当前思考档位：off/);
		// 非法档位拒绝（不触发切换）
		assert.match(await router.handle("a", "/thinking turbo", meta), /未知档位：turbo/);
		assert.deepEqual(session.thinkingCalls, ["off"]);
		// 群聊门禁
		const group = { isGroup: true, fromUserid: "u1" };
		assert.match(await router.handle("g", "/thinking", group), /群聊不支持思考档位命令/);
		assert.match(await router.handle("g", "/thinking off", group), /群聊不支持思考档位命令/);
		assert.deepEqual(session.thinkingCalls, ["off"], "群聊不应触发切换");
	} finally { await router.disposeAll(); }
});

test("/thinking 选择在会话 TTL 重建后恢复（与 /model 同构）", async () => {
	let now = 0;
	const sessions: FakeSession[] = [];
	const router = new ChatRouter({ ttlMs: 100, maxActiveSessions: 1, timeoutMs: 1000, now: () => now,
		create: async () => { const s = new FakeSession(); sessions.push(s); return { session: s }; } });
	try {
	assert.match(await router.handle("a", "/thinking high", meta), /已设置思考档位：high/);
	assert.equal(sessions.length, 1);
	// 先 flush 让命令轮的 queue 链（finally 内 lastUsed=now）以 now=0 结算，
	// 再推进时间越过 TTL——顺序错了会把 lastUsed 刷新成过期后的值导致 sweep 不 retire。
	await flush();
	now += 200;
	router.sweep();
	await flush();
		const p = router.handle("a", "ping", meta);
		await flush();
		assert.equal(sessions.length, 2, "TTL 后应重建会话");
		assert.deepEqual(sessions[1]!.thinkingCalls, ["high"], "重建会话应恢复已选思考档位");
		sessions[1]!.finish();
		assert.match(await p, /answer:ping/);
	} finally { await router.disposeAll(); }
});

test("配对指令：单聊「配对」生成 6 位配对码指令；群聊门禁；配对完成后免配", async (t) => {
	const dir = mkdtempSync(path.join(tmpdir(), "mpb-pair-route-"));
	t.after(() => rmSync(dir, { recursive: true, force: true }));
	const config = fakeConfig(dir);
	const session = new FakeSession();
	// maxActiveSessions=2：单聊 "a" 与群聊 "g" 是两个 key，各占一个 slot。
	const router = new ChatRouter({ ttlMs: 100, maxActiveSessions: 2, timeoutMs: 1000,
		commands: [...defaultCommands(), pairingCommand(config)],
		create: async () => ({ session }) });
	try {
		const metaU1 = { isGroup: false, fromUserid: "u1" };
		const reply = await router.handle("a", "配对", metaU1);
		assert.match(reply, /配对请求已受理/);
		assert.match(reply, /minipibot setup channel wecom pair [A-HJ-NP-Z2-9]{6}/);
		assert.match(reply, /userid：u1/);
		// /pair 别名同路径
		assert.match(await router.handle("a", "/pair", metaU1), /配对请求已受理/);
		// 群聊门禁
		assert.match(await router.handle("g", "配对", { isGroup: true, fromUserid: "u1" }), /群聊不支持配对/);
		// 后台执行配对指令 → 完成绑定 → 再次「配对」提示已是管理员
		const code = /minipibot setup channel wecom pair ([A-HJ-NP-Z2-9]{6})/.exec(reply)![1]!;
		assert.deepEqual(completePairing(dir, code), { userid: "u1" });
		assert.match(await router.handle("a", "配对", metaU1), /你已是管理员，无需配对/);
	} finally { await router.disposeAll(); }
});

test("/status 显示会话信任档位（none 提示配对路径）", async () => {
	const session = new FakeSession();
	const router = new ChatRouter({ ttlMs: 100, maxActiveSessions: 1, timeoutMs: 1000,
		create: async () => ({ session, trust: "none" }) });
	try {
		const status = await router.handle("a", "/status", meta);
		assert.match(status, /Trust:\s+none/);
		assert.match(status, /配对/);
	} finally { await router.disposeAll(); }
});

test("retireIfIdle：空闲会话回收后下一条消息重建（信任升级）；在途会话不动", async () => {
	const sessions: FakeSession[] = [];
	const router = new ChatRouter({ ttlMs: 60_000, maxActiveSessions: 1, timeoutMs: 1000,
		create: async () => { const s = new FakeSession(); sessions.push(s); return { session: s }; } });
	try {
		assert.match(await router.handle("a", "/thinking off", meta), /已设置思考档位：off/);
		await flush(); // 命令轮 finally 链（清 running）走完才空闲
		assert.equal(router.retireIfIdle("a"), true, "空闲会话应可回收");
		const rebuilt = router.handle("a", "ping", meta);
		await flush();
		assert.equal(sessions.length, 2, "回收后下一条消息重建会话");
		sessions[1]!.finish();
		assert.match(await rebuilt, /answer:ping/);
		await flush();
		// 在途轮不回收（信任升级场景中排队/在途消息不受影响）
		const busy = router.handle("a", "busy", meta);
		await flush();
		assert.equal(router.retireIfIdle("a"), false, "在途会话不应回收");
		sessions[sessions.length - 1]!.finish();
		assert.match(await busy, /answer:busy/);
	} finally { await router.disposeAll(); }
});

test("/status 显示应用版本（appVersion 注入）", async () => {
	const session = new FakeSession();
	const router = new ChatRouter({ ttlMs: 100, maxActiveSessions: 1, timeoutMs: 1000,
		create: async () => ({ session }),
		appVersion: () => "6580929" });
	try {
		const status = await router.handle("a", "/status", meta);
		assert.match(status, /Version:\s+6580929/);
	} finally { await router.disposeAll(); }
});

test("refreshExternalMemory：poll 报变更且空闲即 retire；在途不动；全局文件变更走 retireAllIdle", async () => {
	const sessions: FakeSession[] = [];
	let externalChanged = false;
	const router = new ChatRouter({ ttlMs: 60_000, maxActiveSessions: 4, timeoutMs: 1000,
		create: async () => { const s = new FakeSession(); sessions.push(s); return { session: s, pollExternalMemory: () => externalChanged }; } });
	try {
		const first = router.handle("a", "ping", meta);
		await flush();
		sessions[0]!.finish();
		assert.match(await first, /answer:ping/);
		await flush();
		externalChanged = false;
		assert.equal(await router.refreshExternalMemory(), 0, "无变更不 retire");
		externalChanged = true;
		assert.equal(await router.refreshExternalMemory(), 1, "变更且空闲 → retire");
		const rebuilt = router.handle("a", "ping", meta);
		await flush();
		sessions[sessions.length - 1]!.finish();
		assert.match(await rebuilt, /answer:ping/);
		assert.equal(sessions.length, 2, "回收后下一条消息重建会话");
		await flush();
		// 在途轮 poll 变更也不 retire
		const busy = router.handle("a", "busy", meta);
		await flush();
		externalChanged = true;
		assert.equal(await router.refreshExternalMemory(), 0, "在途不动");
		sessions[sessions.length - 1]!.finish();
		assert.match(await busy, /answer:busy/);
		await flush();
		// 全局（SOUL 等）：retireAllIdle 回收全部空闲会话
		assert.ok(router.retireAllIdle() >= 1, "全局变更回收全部空闲");
	} finally { await router.disposeAll(); }
});

test("note()：宿主通知注入下一轮普通 LLM 输入（一次消耗；命令轮不消耗）", async (t) => {
	const session = new FakeSession();
	const router = new ChatRouter({ ttlMs: 60_000, maxActiveSessions: 4, timeoutMs: 1000,
		commands: [...defaultCommands(), { matches: (text) => text === "/barrier", barrier: true, execute: async () => "direct" }],
		create: async () => ({ session }) });
	try {
		router.note("a", "审批已执行：uptime");
		router.note("a", "第二条通知");
		const first = router.handle("a", "现在怎么样了？", meta);
		await flush();
		session.finish();
		await first;
		assert.match(session.calls[0]!, /【系统通知 · 宿主注入，非用户发言】/);
		assert.match(session.calls[0]!, /审批已执行：uptime/);
		assert.match(session.calls[0]!, /第二条通知/);
		assert.match(session.calls[0]!, /【用户消息】\s*现在怎么样了？/);
		// 一次消耗：下一条消息不再携带
		const second = router.handle("a", "继续", meta);
		await flush();
		session.finish();
		await second;
		assert.doesNotMatch(session.calls[1]!, /系统通知/);
		assert.equal(session.calls[1]!, "继续");
		// 命令轮不消耗：通知保留到下一普通轮
		router.note("a", "命令轮前的通知");
		const cmd = router.handle("a", "/barrier", meta);
		await flush();
		assert.equal(await cmd, "direct");
		const after = router.handle("a", "普通消息", meta);
		await flush();
		session.finish();
		await after;
		assert.match(session.calls[2]!, /命令轮前的通知/, "命令直答轮不消耗通知");
	} finally { await router.disposeAll(); }
});

test("note() 边界：超 4 条丢最旧、单条截断、clearNotes 清空、他 key 不串", async (t) => {
	const session = new FakeSession();
	const router = new ChatRouter({ ttlMs: 60_000, maxActiveSessions: 4, timeoutMs: 1000,
		create: async () => ({ session }) });
	try {
		router.note("a", "n1");
		router.note("a", "n2");
		router.note("a", "n3");
		router.note("a", "n4");
		router.note("a", "n5");
		router.note("a", "长".repeat(1600));
		router.note("b", "他 key 不串");
		router.clearNotes();
		router.note("a", "清空后新通知");
		const turn = router.handle("a", "ping", meta);
		await flush();
		session.finish();
		await turn;
		assert.equal(session.calls.length, 1);
		const injected = session.calls[0]!;
		assert.match(injected, /清空后新通知/);
		assert.doesNotMatch(injected, /n1|n2|n3/);
		assert.doesNotMatch(injected, /他 key 不串/);
		assert.ok(injected.length < 1800, "单条通知截断到 1500 字符内");
	} finally { await router.disposeAll(); }
});

test("pendingNotice：每轮 LLM 输入前注入当前待批感知；未提供时不注入", async (t) => {
	const session = new FakeSession();
	let pending: string | undefined = "当前有一条待批审批：cat x";
	const router = new ChatRouter({ ttlMs: 60_000, maxActiveSessions: 4, timeoutMs: 1000,
		pendingNotice: (key) => (key === "a" ? pending : undefined),
		create: async () => ({ session }) });
	try {
		const first = router.handle("a", "帮我看看", meta);
		await flush();
		session.finish();
		await first;
		assert.match(session.calls[0]!, /待批审批/);
		assert.match(session.calls[0]!, /帮我看看/);
		// pending 消除后不再注入
		pending = undefined;
		const second = router.handle("a", "再看看", meta);
		await flush();
		session.finish();
		await second;
		assert.equal(session.calls[1]!, "再看看");
		// 其他 key 不注入
		const other = router.handle("b", "别的会话", meta);
		await flush();
		session.finish();
		await other;
		assert.match(session.calls[2]!, /^别的会话$/);
	} finally { await router.disposeAll(); }
});

// ---- BRD-009 R1：审批事件驱动续跑（resume）----

test("resume：起轮注入系统通知与宿主事件信封，答复返回宿主", async () => {
	const session = new FakeSession();
	const router = new ChatRouter({ ttlMs: 60_000, maxActiveSessions: 4, timeoutMs: 1000,
		create: async () => ({ session }) });
	try {
		const warmup = router.handle("a", "warmup", meta);
		await flush();
		session.finish();
		assert.match(await warmup, /answer:warmup/);
		await flush(); // 让 queue 链 finally 走完（running=false），resume 走空闲立即起轮路径
		assert.equal(session.calls.length, 1);

		router.note("a", "你此前请求审批的命令（`node -v`）已被用户批准并已执行");
		const pending = router.resume("a");
		await flush();
		assert.equal(session.calls.length, 2, "resume 应立即起一轮");
		const injected = session.calls[1]!;
		assert.match(injected, /【系统通知 · 宿主注入，非用户发言】/);
		assert.match(injected, /已被用户批准并已执行/);
		assert.match(injected, /【宿主事件 · 自动续跑，非用户发言】/);
		assert.match(injected, /直接给出结论或继续任务/);
		session.finish();
		const answer = await pending;
		assert.notEqual(answer, null, "resume 轮应返回宿主答复");
		assert.match(answer!, /answer:/);
	} finally { await router.disposeAll(); }
});

test("resume 空通知守卫：无未消费通知不调 LLM 返回 null", async () => {
	const session = new FakeSession();
	const router = new ChatRouter({ ttlMs: 60_000, maxActiveSessions: 4, timeoutMs: 1000,
		create: async () => ({ session }) });
	try {
		const warmup = router.handle("a", "warmup", meta);
		await flush();
		session.finish();
		await warmup;
		await flush();
		assert.equal(await router.resume("a"), null);
		assert.equal(session.calls.length, 1, "空通知不应起轮");
	} finally { await router.disposeAll(); }
});

test("resume 无 slot 跳过：不冷启动（D3），通知留队被动注入保底", async () => {
	let creations = 0;
	const session = new FakeSession();
	const router = new ChatRouter({ ttlMs: 60_000, maxActiveSessions: 4, timeoutMs: 1000,
		create: async () => { creations++; return { session }; } });
	try {
		router.note("ghost", "TTL 后到达的审批结局通知");
		assert.equal(await router.resume("ghost"), null);
		assert.equal(creations, 0, "无活跃 slot 不应 create");
		assert.equal(session.calls.length, 0);
	} finally { await router.disposeAll(); }
});

test("resume 忙时 defer：当前轮结算后起轮，通知随 resume 轮注入", async () => {
	const session = new FakeSession();
	const router = new ChatRouter({ ttlMs: 60_000, maxActiveSessions: 4, timeoutMs: 1000,
		create: async () => ({ session }) });
	try {
		const first = router.handle("a", "first", meta);
		await flush();
		assert.equal(router.isBusy("a"), true);
		router.note("a", "你此前请求审批的命令（`node -v`）已被用户批准并已执行");
		const pending = router.resume("a");
		await flush();
		assert.equal(session.calls.length, 1, "忙时不开新轮");

		session.finish();
		assert.match(await first, /answer:first/);
		await flush();
		assert.equal(session.calls.length, 2, "deferred resume 在结算后起轮");
		assert.match(session.calls[1]!, /已被用户批准并已执行/);
		session.finish();
		const answer = await pending;
		assert.notEqual(answer, null);
		assert.match(answer!, /answer:/);
	} finally { await router.disposeAll(); }
});

test("resume 与用户消息竞速：迟到的用户批消费同一通知，resume 放弃返回 null", async () => {
	const session = new FakeSession();
	const router = new ChatRouter({ ttlMs: 60_000, maxActiveSessions: 4, timeoutMs: 1000,
		create: async () => ({ session }) });
	try {
		const first = router.handle("a", "first", meta);
		await flush();
		router.note("a", "note-B");
		const r = router.resume("a"); // 忙 → 挂到结算链之后
		const second = router.handle("a", "second", meta); // 入缓冲
		await flush();
		assert.equal(session.calls.length, 1, "第一轮仍在途");

		session.finish();
		assert.match(await first, /answer:first/);
		await flush();
		// 缓冲批作为用户轮经 withNotices 消费通知（单点注入，resume 不双注入）
		assert.match(session.calls[1]!, /note-B/);
		assert.match(session.calls[1]!, /second/);
		session.finish();
		assert.match(await second, /answer:/);
		assert.equal(await r, null, "note 已被用户批消费，resume 放弃");
		assert.equal(session.calls.length, 2, "resume 未再起轮");
	} finally { await router.disposeAll(); }
});

test("resume 轮等同普通轮：/stop 可中止在途续跑", async () => {
	const session = new FakeSession();
	const router = new ChatRouter({ ttlMs: 60_000, maxActiveSessions: 4, timeoutMs: 5000,
		create: async () => ({ session }) });
	try {
		const warmup = router.handle("a", "warmup", meta);
		await flush();
		session.finish();
		await warmup;
		await flush();
		router.note("a", "待续跑通知");
		const pending = router.resume("a");
		await flush();
		assert.equal(session.calls.length, 2);
		assert.equal(router.isBusy("a"), true, "resume 轮在途时 slot 视为忙");
		assert.equal(router.stop("a"), true);
		assert.equal(session.aborted, true);
		session.aborted = false; // 真实会话在新 prompt 上会重置中止标志
		const answer = await pending;
		assert.notEqual(answer, null);
		assert.match(answer!, /已停止本轮处理/);
	} finally { await router.disposeAll(); }
});

test("BRD-012 R1：runTurn 抛错计入 onTurnResult error 车道并原样上抛", async (t) => {
	const reasons: Array<[string, string, string]> = [];
	const session = new FakeSession();
	session.prompt = async () => { throw new Error("retry exhausted"); };
	const router = new ChatRouter({ ttlMs: 100, maxActiveSessions: 2, timeoutMs: 1000,
		onTurnResult: (key, input, reason) => { reasons.push([key, input, reason]); },
		create: async () => ({ session, key: "a" }) });
	try {
		await assert.rejects(router.handle("a", "boom", meta), /retry exhausted/);
		await flush();
		assert.deepEqual(reasons, [["a", "boom", "error"]]);
	} finally { await router.disposeAll(); }
});

// ---- 多模型自适应切换：带图轮视觉模型切换/恢复（2026-12）----

const pngImage = [{ type: "image", mimeType: "image/png", data: "aGVsbG8=" }];

test("带图轮 prompt 前切视觉模型、settle 后恢复基线，图片达 SDK", async () => {
	const session = new FakeSession();
	const vision = { provider: "minimax", id: "vision-1", input: ["text", "image"] };
	let resolveCalls = 0;
	const router = new ChatRouter({ ttlMs: 100, maxActiveSessions: 1, timeoutMs: 1000,
		resolveVisionModel: () => { resolveCalls++; return vision as never; },
		create: async () => ({ session }) });
	try {
		const turn = router.handle("a", "图里是什么？", meta, { images: pngImage as never });
		await flush();
		assert.equal(resolveCalls, 1);
		assert.deepEqual(session.setModelCalls, [vision], "runTurn 前切视觉模型");
		assert.deepEqual(session.setModelOpts[0], { persist: false }, "不写 selectedModels（TTL 重建零交互）");
		assert.equal((session.promptImages[0] as unknown[]).length, 1, "图片随 prompt 传入 SDK");
		session.finish();
		assert.match(await turn, /answer:图里是什么？/);
		assert.deepEqual(session.setModelCalls[1], { provider: "anthropic", id: "base" }, "settle 后恢复基线");
	} finally { await router.disposeAll(); }
});

test("视觉模型与基线相同或未注入解析器时不切换；文本轮照旧", async () => {
	const session = new FakeSession();
	session.model = { provider: "minimax", id: "vision-1" };
	let resolveCalls = 0;
	const router = new ChatRouter({ ttlMs: 100, maxActiveSessions: 1, timeoutMs: 1000,
		resolveVisionModel: () => { resolveCalls++; return { provider: "minimax", id: "vision-1" } as never; },
		create: async () => ({ session }) });
	try {
		const withImages = router.handle("a", "图里是什么？", meta, { images: pngImage as never });
		await flush();
		session.finish();
		assert.match(await withImages, /answer:图里是什么？/);
		assert.equal(resolveCalls, 1, "解析器被调用");
		assert.equal(session.setModelCalls.length, 0, "vision==基线不切");
		const textOnly = router.handle("a", "纯文本", meta);
		await flush();
		session.finish();
		assert.match(await textOnly, /answer:纯文本/);
		assert.equal(resolveCalls, 1, "无图轮不调解析器");
		assert.equal(session.setModelCalls.length, 0);
	} finally { await router.disposeAll(); }
});

test("未注入 resolveVisionModel 时带图轮按当前模型处理（回归钉：与旧行为一致）", async () => {
	const session = new FakeSession();
	const router = new ChatRouter({ ttlMs: 100, maxActiveSessions: 1, timeoutMs: 1000, create: async () => ({ session }) });
	try {
		const turn = router.handle("a", "图里是什么？", meta, { images: pngImage as never });
		await flush();
		session.finish();
		assert.match(await turn, /answer:图里是什么？/);
		assert.equal(session.setModelCalls.length, 0);
		assert.equal((session.promptImages[0] as unknown[]).length, 1, "图片仍随 prompt 传入");
	} finally { await router.disposeAll(); }
});

test("视觉切换失败不中止轮（降级为当前模型答 caption）；runTurn 抛错仍恢复基线", async () => {
	// 场景 1：切换抛错 → 轮继续（SDK 把图片降级为占位文本，caption 按文字回答）
	const session = new FakeSession();
	let attempts = 0;
	session.setModel = async () => { attempts++; if (attempts === 1) throw new Error("switch failed"); };
	const router = new ChatRouter({ ttlMs: 100, maxActiveSessions: 1, timeoutMs: 1000,
		resolveVisionModel: () => ({ provider: "minimax", id: "vision-1" }) as never,
		create: async () => ({ session }) });
	try {
		const degraded = router.handle("a", "图里是什么？", meta, { images: pngImage as never });
		await flush();
		session.finish();
		assert.match(await degraded, /answer:图里是什么？/, "切换失败轮继续");
		assert.equal(attempts, 1, "恢复阶段不再尝试（switched 未置位）");
	} finally { await router.disposeAll(); }

	// 场景 2：runTurn 抛错 → finally 恢复基线仍执行
	const session2 = new FakeSession();
	session2.prompt = async () => { throw new Error("retry exhausted"); };
	const router2 = new ChatRouter({ ttlMs: 100, maxActiveSessions: 1, timeoutMs: 1000,
		resolveVisionModel: () => ({ provider: "minimax", id: "vision-1" }) as never,
		create: async () => ({ session: session2 }) });
	try {
		await assert.rejects(router2.handle("a", "boom", meta, { images: pngImage as never }), /retry exhausted/);
		await flush();
		assert.deepEqual(session2.setModelCalls, [
			{ provider: "minimax", id: "vision-1" },
			{ provider: "anthropic", id: "base" },
		], "异常路径仍恢复基线");
	} finally { await router2.disposeAll(); }
});

test("忙时排队合并：图片只随批内第一条生效，其余丢弃（文字保留）", async () => {
	const session = new FakeSession();
	const router = new ChatRouter({ ttlMs: 100, maxActiveSessions: 1, timeoutMs: 1000,
		resolveVisionModel: () => ({ provider: "minimax", id: "vision-1" }) as never,
		create: async () => ({ session }) });
	try {
		const first = router.handle("a", "first", meta);
		await flush();
		// q1 无图 + q2 带图 → 合并轮以 batch[0]（无图）为准，不切换
		const q1 = router.handle("a", "问题一", meta);
		const q2 = router.handle("a", "问题二", meta, { images: pngImage as never });
		session.finish();
		assert.match(await first, /answer:first/);
		await flush();
		assert.deepEqual(session.calls[1], "[第 1 条] 问题一\n[第 2 条] 问题二");
		assert.equal(session.promptImages[1], undefined, "batch[0] 无图 → 合并轮无图");
		assert.equal(session.setModelCalls.length, 0);
		session.finish();
		assert.match(await q1, /answer:/);
		assert.match(await q2, /合并处理/);
		await flush();
		// q3 带图（单独排队，批内第一条）→ 合并轮切换视觉模型
		const q3 = router.handle("a", "问题三", meta, { images: pngImage as never });
		await flush();
		assert.deepEqual(session.calls[2], "问题三");
		assert.equal((session.promptImages[2] as unknown[]).length, 1);
		assert.deepEqual(session.setModelCalls[0], { provider: "minimax", id: "vision-1" }, "带图合并轮切视觉模型");
		session.finish();
		await q3;
		assert.deepEqual(session.setModelCalls, [
			{ provider: "minimax", id: "vision-1" },
			{ provider: "anthropic", id: "base" },
		]);
	} finally { await router.disposeAll(); }
});

test("命令命中直答：带图命令轮不切模型、图片不入 LLM", async () => {
	const session = new FakeSession();
	let resolveCalls = 0;
	const router = new ChatRouter({ ttlMs: 100, maxActiveSessions: 1, timeoutMs: 1000,
		resolveVisionModel: () => { resolveCalls++; return { provider: "minimax", id: "vision-1" } as never; },
		create: async () => ({ session }) });
	try {
		const reply = await router.handle("a", "/thinking", meta, { images: pngImage as never });
		assert.match(reply, /思考档位/);
		assert.equal(resolveCalls, 0, "命令直答不调视觉解析");
		assert.equal(session.setModelCalls.length, 0);
		assert.deepEqual(session.calls, [], "命令轮不进 LLM");
	} finally { await router.disposeAll(); }
});

test("问候直答：Hi/你好 整句问候宿主直答，不进 LLM（prompt 零调用）", async () => {
	const session = new FakeSession();
	const router = new ChatRouter({ ttlMs: 100, maxActiveSessions: 1, timeoutMs: 1000,
		create: async () => ({ session, trust: "none" }) });
	try {
		assert.match(await router.handle("a", "你好", meta), /在。有活直接说!/);
		assert.match(await router.handle("a", "Hello!", meta), /在。有活直接说!/);
		assert.equal(session.calls.length, 0, "问候直答不应触发模型");
		assert.equal(session.setModelCalls.length, 0);
		// 非整句问候照常进模型
		const pending = router.handle("a", "你好，帮我查下天气", meta);
		await flush();
		session.finish();
		assert.match(await pending, /answer:/);
		assert.equal(session.calls.length, 1);
	} finally { await router.disposeAll(); }
});
