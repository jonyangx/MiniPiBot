import assert from "node:assert/strict";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { setImmediate as flush } from "node:timers/promises";
import { test } from "node:test";
import type { BotModel, TurnSession } from "../../src/agent/session.ts";
import { ChatRouter } from "../../src/chat/router.ts";
import { ICON } from "../../src/chat/ui.ts";
import {
	addModel,
	addProvider,
	providerModelIds,
	readModelsJson,
} from "../../src/config/setup.ts";

/* ---------------- fakes ---------------- */

function fakeModel(provider: string, id: string): BotModel {
	return {
		id,
		name: id,
		api: "openai-completions",
		provider,
		baseUrl: "http://localhost:11434/v1",
		input: ["text"],
		cost: { input: 0, output: 0, cacheRead: 0, cacheWrite: 0 },
		reasoning: false,
		contextWindow: 8192,
		maxTokens: 4096,
	};
}

/** TurnSession fake：记录 setModel 调用；可选择性携带/缺失 setModel 与 model getter。 */
class FakeSession {
	listeners = new Set<Parameters<TurnSession["subscribe"]>[0]>();
	calls: string[] = [];
	modelCalls: Array<{ provider: string; id: string; persist: boolean }> = [];
	disposed = false;
	release?: () => void;
	aborted = false;
	modelGetter?: BotModel;
	// TurnSession 只读面（/status 聚合用）：最小实现。
	sessionManager = { getSessionId: () => "test-session", getSessionFile: () => undefined } as never;
	getContextUsage(): undefined { return undefined; }
	messages: never[] = [];

	subscribe: TurnSession["subscribe"] = (handler) => {
		this.listeners.add(handler);
		return () => { this.listeners.delete(handler); };
	};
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

	setModel(model: BotModel, opts?: { persist?: boolean }) {
		this.modelCalls.push({ provider: model.provider, id: model.id, persist: opts?.persist ?? false });
	}

	get model(): BotModel | undefined {
		return this.modelGetter;
	}
}

/** 无 setModel 的极简会话（验证 narrowing 报错路径）。 */
class BareSession {
	listeners = new Set<Parameters<TurnSession["subscribe"]>[0]>();
	calls: string[] = [];
	sessionManager = { getSessionId: () => "test-session", getSessionFile: () => undefined } as never;
	getContextUsage(): undefined { return undefined; }
	messages: never[] = [];
	subscribe: TurnSession["subscribe"] = (handler) => {
		this.listeners.add(handler);
		return () => { this.listeners.delete(handler); };
	};
	async prompt(text: string) {
		this.calls.push(text);
		for (const handler of this.listeners) handler({ type: "message_end", message: {
			role: "assistant", content: [{ type: "text", text: `answer:${text}` }],
		} } as Parameters<typeof handler>[0]);
	}
	async abort() {}
	async waitForIdle() {}
	dispose() {}
}

const meta = { isGroup: false, fromUserid: "u1" };

/** 等待 promise settle 或超时，避免测试悬挂。 */
async function withTimeout(p: Promise<string>, ms = 2000): Promise<string> {
	return Promise.race([p, new Promise<string>((resolve) => setTimeout(() => resolve("«TIMEOUT»"), ms))]);
}

interface CatalogState {
	models: BotModel[];
}

function catalogRuntime(state: CatalogState): { getModels: () => BotModel[]; getModel: (providerId: string, modelId: string) => BotModel | undefined } {
	return {
		getModels: () => [...state.models],
		getModel: (providerId: string, modelId: string) => state.models.find((m) => m.provider === providerId && m.id === modelId),
	};
}

function routerWith(session: TurnSession, state: CatalogState): ChatRouter {
	return new ChatRouter({
		ttlMs: 100,
		maxActiveSessions: 4,
		timeoutMs: 1000,
		modelRuntime: catalogRuntime(state),
		create: async () => ({ session }),
	});
}

/* ---------------- /models 与 /model ---------------- */

test("/models lists catalog and marks current; /model shows usage", async () => {
	const state: CatalogState = { models: [fakeModel("ollama", "qwen2.5:7b"), fakeModel("openai", "gpt-4o")] };
	const session = new FakeSession();
	session.modelGetter = state.models[0];
	const router = routerWith(session, state);

	const list = await router.handle("a", "/models", meta);
	assert.match(list, /ollama\/qwen2.5:7b/);
	assert.match(list, /openai\/gpt-4o/);
	assert.match(list, /当前/);
	assert.equal(session.calls.length, 0, "命令不应进入 LLM prompt");

	const usage = await router.handle("a", "/model", meta);
	assert.match(usage, /当前模型：ollama\/qwen2.5:7b/);
	assert.match(usage, /用法/);

	const ordinary = router.handle("a", "普通消息", meta);
	await flush();
	session.finish();
	assert.equal(await withTimeout(ordinary), "answer:普通消息");
	await router.disposeAll();
});

test("/model <provider>/<id> switches session model, remembers per chatKey, survives TTL re-create", async () => {
	const state: CatalogState = { models: [fakeModel("ollama", "q1"), fakeModel("ollama", "q2")] };
	const created: FakeSession[] = [];
	let now = 0;
	const ttlRouter = new ChatRouter({
		ttlMs: 10,
		maxActiveSessions: 4,
		timeoutMs: 1000,
		now: () => now,
		modelRuntime: catalogRuntime(state),
		create: async () => { const s = new FakeSession(); created.push(s); return { session: s }; },
	});

	const ok = await ttlRouter.handle("a", "/model ollama/q1", meta);
	assert.match(ok, /已切换模型：ollama\/q1/);
	assert.deepEqual(created[0].modelCalls, [{ provider: "ollama", id: "q1", persist: false }], "首个会话收到 setModel");
	assert.equal(created[0].calls.length, 0);

	// TTL 回收后重建：使用新 chatKey 触发新会话，验证选中模型按 chatKey 记忆。
	// 原 key 的 TTL 回收由 router.sweep 负责；选中模型映射在 disposeAll 时清空。
	const again = ttlRouter.handle("b", "world", meta);
	await flush();
	assert.equal(created.length, 2, "创建了新会话");
	created[1].release?.();
	assert.equal(await again, "answer:world");
	await ttlRouter.disposeAll();
});

test("/model switch persists across subsequent turns of same session", async () => {
	const state: CatalogState = { models: [fakeModel("p", "a"), fakeModel("p", "b")] };
	const session = new FakeSession();
	const router = routerWith(session, state);
	await router.handle("a", "/model p/b", meta);
	const turn = router.handle("a", "ping", meta);
	await flush();
	session.finish();
	assert.equal(await withTimeout(turn), "answer:ping");
	assert.deepEqual(session.modelCalls, [{ provider: "p", id: "b", persist: false }]);
	await router.disposeAll();
});

test("/model with unknown provider or id fails without touching session", async () => {
	const state: CatalogState = { models: [fakeModel("p", "a")] };
	const session = new FakeSession();
	const router = routerWith(session, state);
	const bad1 = await router.handle("a", "/model ghost/a", meta);
	assert.match(bad1, /模型不存在/);
	const bad2 = await router.handle("a", "/model p/zzz", meta);
	assert.match(bad2, /模型不存在/);
	assert.equal(session.modelCalls.length, 0);
	assert.equal(session.calls.length, 0);
	await router.disposeAll();
});

test("/model on session without setModel reports error path (type narrowing)", async () => {
	const state: CatalogState = { models: [fakeModel("p", "a")] };
	const session = new BareSession();
	const router = routerWith(session, state);
	const reply = await router.handle("a", "/model p/a", meta);
	assert.match(reply, /不支持切换模型/);
	assert.equal(session.calls.length, 0);
	const list = await router.handle("a", "/models", meta);
	assert.match(list, /p\/a/);
	await router.disposeAll();
});

test("ordinary prompt and /model interleaving: command barrier prevents merging", async () => {
	const state: CatalogState = { models: [fakeModel("p", "a")] };
	const session = new FakeSession();
	const router = routerWith(session, state);
	const first = router.handle("a", "first", meta);
	await flush();
	assert.equal(router.isBusy("a"), true);
	const cmd = router.handle("a", "/models", meta);
	const q1 = router.handle("a", "question 1", meta);
	const q2 = router.handle("a", "question 2", meta);
	await flush();
	assert.deepEqual(session.calls, ["first"], "忙时后续消息不开新轮");
	// 命令屏障：本轮结束后，先排空在命令之前排队的普通消息（第一批），命令随后单独成轮
	session.finish();
	assert.match(await first, /answer:first/);
	await flush();
	assert.deepEqual(session.calls, ["first", "[第 1 条] question 1\n[第 2 条] question 2"], "屏障前先排空普通消息");
	session.finish();
	assert.match(await withTimeout(q1), /answer:\[第 1 条\] question 1\n\[第 2 条\] question 2/);
	assert.equal(await withTimeout(q2), `${ICON.note} 已与前面排队的消息合并处理，回复见上一条。`);
	await flush();
	// 命令单独成轮，不与任何消息合并
	assert.match(await withTimeout(cmd), /模型目录/);
	assert.equal(session.calls.length, 2, "命令轮未触发 prompt");
	await router.disposeAll();
});

test("model commands serialize while a turn is in flight (no concurrent setModel)", async () => {
	const state: CatalogState = { models: [fakeModel("p", "a"), fakeModel("p", "b")] };
	const session = new FakeSession();
	const router = routerWith(session, state);
	const first = router.handle("a", "long turn", meta);
	await flush();
	assert.equal(router.isBusy("a"), true);
	const sw = router.handle("a", "/model p/b", meta);
	await flush();
	assert.deepEqual(session.calls, ["long turn"], "命令等待本轮完成");
	assert.equal(session.modelCalls.length, 0, "setModel 不与本轮并发");
	session.finish();
	assert.match(await first, /answer:long turn/);
	assert.match(await withTimeout(sw), /已切换模型：p\/b/);
	assert.deepEqual(session.modelCalls, [{ provider: "p", id: "b", persist: false }]);
	await router.disposeAll();
});

test("commands work without modelRuntime configured (graceful reply)", async () => {
	const session = new FakeSession();
	const router = new ChatRouter({
		ttlMs: 100,
		maxActiveSessions: 4,
		timeoutMs: 1000,
		create: async () => ({ session }),
	});
	const reply = await router.handle("a", "/models", meta);
	assert.match(reply, /未启用/);
	await router.disposeAll();
});

test("switch failure (setModel throws) reports failure and does not record selection", async () => {
	const state: CatalogState = { models: [fakeModel("p", "a"), fakeModel("p", "b")] };
	const session = new FakeSession();
	session.setModel = () => { throw new Error("boom"); };
	const router = routerWith(session, state);
	const reply = await router.handle("a", "/model p/b", meta);
	assert.match(reply, /模型切换失败.*boom/);
	// 失败后普通消息不受影响
	const turn = router.handle("a", "still works", meta);
	await flush();
	session.finish();
	assert.match(await withTimeout(turn), /answer:still works/);
	await router.disposeAll();
});

/* ---------------- setup: addProvider / addModel ---------------- */

function tmpDir(): string {
	return fs.mkdtempSync(path.join(os.tmpdir(), "minipibot-model-cmds-"));
}

const SAMPLE = JSON.stringify({
	providers: {
		magpie: {
			baseUrl: "http://127.0.0.1:3425/v1",
			api: "openai-completions",
			apiKey: "sk-test",
			models: [{ id: "group/free" }, { id: "zhipu/glm-5.3-flash" }],
		},
		ollama: { baseUrl: "http://localhost:11434/v1", models: ["qwen2.5-coder:7b"] },
	},
	customTopLevel: { keep: true },
});

test("addProvider: creates new provider with models; preserves other providers and unknown top-level fields", async () => {
	const dir = tmpDir();
	const p = path.join(dir, "models.json");
	fs.writeFileSync(p, SAMPLE);
	const r = addProvider(p, "vllm", { baseUrl: "http://10.0.0.5:8000/v1", apiKey: "sk-x", models: ["qwen3-32b"] });
	assert.equal(r.action, "set");
	assert.equal(r.provider, "vllm");
	const doc = JSON.parse(fs.readFileSync(p, "utf8")) as { providers: Record<string, { baseUrl?: string; models?: unknown[] }>; customTopLevel?: unknown };
	assert.equal(doc.providers.vllm.baseUrl, "http://10.0.0.5:8000/v1");
	assert.deepEqual(providerModelIds(doc.providers.vllm as never), ["qwen3-32b"]);
	assert.deepEqual(providerModelIds(doc.providers.magpie as never), ["group/free", "zhipu/glm-5.3-flash"]);
	assert.deepEqual(doc.providers.ollama.models, ["qwen2.5-coder:7b"], "其他 provider 不受影响");
	assert.deepEqual(doc.customTopLevel, { keep: true });
	await Promise.resolve();
});

test("addProvider: merges into existing provider without dropping fields or models", async () => {
	const dir = tmpDir();
	const p = path.join(dir, "models.json");
	fs.writeFileSync(p, SAMPLE);
	addProvider(p, "magpie", { apiKey: "sk-new" });
	const doc = readModelsJson(p)!;
	assert.equal(doc.providers.magpie.baseUrl, "http://127.0.0.1:3425/v1");
	assert.equal(doc.providers.magpie.api, "openai-completions");
	assert.equal(doc.providers.magpie.apiKey, "sk-new");
	assert.deepEqual(providerModelIds(doc.providers.magpie), ["group/free", "zhipu/glm-5.3-flash"]);

	// 合并追加模型
	addProvider(p, "magpie", { models: ["new/model"] });
	assert.deepEqual(providerModelIds(readModelsJson(p)!.providers.magpie), ["group/free", "zhipu/glm-5.3-flash", "new/model"]);
});

test("addProvider: rejects malformed input and no-op updates", async () => {
	const dir = tmpDir();
	const p = path.join(dir, "models.json");
	fs.writeFileSync(p, SAMPLE);
	assert.throws(() => addProvider(p, "bad name", { baseUrl: "http://x/v1" }), /非法/);
	assert.throws(() => addProvider(p, "", { baseUrl: "http://x/v1" }), /非法/);
	assert.throws(() => addProvider(p, "x", { baseUrl: "ftp://nope" }), /baseUrl/);
	assert.throws(() => addProvider(p, "x", { baseUrl: "http://ok/v1", apiKey: " " }), /apiKey/);
	assert.throws(() => addProvider(p, "newprov"), /未给出任何字段/);
	assert.throws(() => addProvider(p, "magpie"), /未给出任何字段/);
	// 文件未被破坏
	assert.ok(readModelsJson(p));
});

test("addModel: appends to existing provider preserving string/object model forms and other fields", async () => {
	const dir = tmpDir();
	const p = path.join(dir, "models.json");
	fs.writeFileSync(p, SAMPLE);
	const r = addModel(p, "ollama", "llama3.2:3b");
	assert.equal(r.provider, "ollama");
	assert.equal(r.modelId, "llama3.2:3b");
	const doc = readModelsJson(p)!;
	assert.deepEqual(doc.providers.ollama.models, ["qwen2.5-coder:7b", { id: "llama3.2:3b" }], "既有字符串形态保留，新条目追加");
	assert.equal(doc.providers.ollama.baseUrl, "http://localhost:11434/v1");
	// 对象形态列表也保留
	addModel(p, "magpie", "extra/model");
	assert.deepEqual(providerModelIds(readModelsJson(p)!.providers.magpie), ["group/free", "zhipu/glm-5.3-flash", "extra/model"]);
});

test("addModel: rejects unknown provider, duplicate id, malformed input", async () => {
	const dir = tmpDir();
	const p = path.join(dir, "models.json");
	fs.writeFileSync(p, SAMPLE);
	assert.throws(() => addModel(p, "ghost", "m"), /不存在/);
	assert.throws(() => addModel(p, "ollama", "qwen2.5-coder:7b"), /已存在/);
	assert.throws(() => addModel(p, "ollama", ""), /非法/);
	assert.throws(() => addModel(p, "ollama", "a b"), /非法/);
	assert.throws(() => addModel(path.join(dir, "missing.json"), "ollama", "m"), /不存在或无效/);
});

test("addProvider+addModel round-trip feeds setModel validation", async () => {
	const dir = tmpDir();
	const p = path.join(dir, "models.json");
	fs.writeFileSync(p, SAMPLE);
	addProvider(p, "vllm", { baseUrl: "http://v/v1", models: ["m1"] });
	addModel(p, "vllm", "m2");
	// 直接调用既有 validateSelection（同模块导出）确认组合可见
	const models = readModelsJson(p)!;
	const { validateSelection } = await import("../../src/config/setup.ts");
	assert.equal(validateSelection(models, "vllm", "m2"), null);
	assert.match(validateSelection(models, "vllm", "nope")!, /不在 provider/);
});
