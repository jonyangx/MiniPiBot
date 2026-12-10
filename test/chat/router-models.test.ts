import assert from "node:assert/strict";
import { setImmediate as flush } from "node:timers/promises";
import { test } from "node:test";
import { ChatRouter } from "../../src/chat/router.ts";
import { FakeSession, meta } from "./router-fixtures.ts";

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
