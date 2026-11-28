import assert from "node:assert/strict";
import { setImmediate as flush } from "node:timers/promises";
import { test } from "node:test";
import type { TurnSession } from "../src/agent/session.ts";
import type { BotModel } from "../src/agent/session.ts";
import { modelCommands, type BotCommand, type CommandContext } from "../src/commands.ts";
import { ChatRouter } from "../src/router.ts";

class FakeSession {
	listeners = new Set<Parameters<TurnSession["subscribe"]>[0]>();
	calls: string[] = [];
	private release?: () => void;
	subscribe: TurnSession["subscribe"] = (handler) => { this.listeners.add(handler); return () => { this.listeners.delete(handler); }; };
	async prompt(text: string) {
		this.calls.push(text);
		await new Promise<void>((resolve) => { this.release = resolve; });
		for (const handler of this.listeners) handler({ type: "message_end", message: {
			role: "assistant", content: [{ type: "text", text: `answer:${text}` }],
		} } as Parameters<typeof handler>[0]);
	}
	finish() { this.release?.(); }
	async abort() { this.finish(); }
	async waitForIdle() {}
	dispose() {}
}
const meta = { isGroup: false, fromUserid: "u1" };

const fakeModel = { provider: "magpie", id: "m1" } as BotModel;

function fakeCtx(over: Partial<CommandContext> = {}): CommandContext {
	return {
		key: "k",
		session: {} as TurnSession,
		isGroup: false,
		runtime: {
			getModels: () => [fakeModel, { provider: "anthropic", id: "catalog-model" } as BotModel],
			getModel: (p: string, i: string) => (p === "magpie" && i === "m1" ? fakeModel : undefined),
		} as never,
		configuredModels: () => [{ provider: "magpie", id: "m1" }],
		getSelectedModel: () => undefined,
		setSelectedModel: () => {},
		currentModel: () => fakeModel,
		switchModel: async () => {},
		...over,
	};
}

test("modelCommands：matches 真值表与 barrier 屏障标记", () => {
	const cmds = modelCommands();
	const modelsCmd = cmds.find((c) => c.matches("/models"))!;
	const modelCmd = cmds.find((c) => c.matches("/model magpie/m1"))!;
	assert.ok(modelsCmd && modelCmd, "应注册 /models 与 /model 两条命令");
	assert.notEqual(modelsCmd, modelCmd, "/models 与 /model 不串台");
	assert.equal(modelsCmd.barrier, true);
	assert.equal(modelCmd.barrier, true);
	for (const text of ["/modelsfoo", "/modelx", "models", "普通消息", "/ model"]) {
		for (const c of cmds) assert.equal(c.matches(text), false, `命令不应命中 ${text}`);
	}
});

test("modelCommands：bare /model、目录缺失、切换失败文案", async () => {
	const cmds = modelCommands();
	const modelCmd = cmds.find((c) => c.matches("/model"))!;

	// bare /model：当前模型 + 用法
	assert.match(await modelCmd.execute(fakeCtx(), "/model"), /当前模型：magpie\/m1/);
	assert.match(await modelCmd.execute(fakeCtx(), "/model"), /用法：\/model/);

	// 未注入 configuredModels 时按目录校验；目录缺失 → 模型不存在
	const noConfig = fakeCtx({ configuredModels: undefined, currentModel: () => undefined,
		runtime: { getModels: () => [], getModel: () => undefined } });
	assert.match(await modelCmd.execute(noConfig, "/model magpie/m1"), /模型不存在：magpie\/m1/);
	assert.match(await modelCmd.execute(fakeCtx({ runtime: undefined }), "/model magpie/m1"), /模型命令未启用/);
	assert.match(await modelCmd.execute(fakeCtx({ runtime: undefined }), "/models"), /模型命令未启用/);

	// 未注入 configuredModels 时 /models 回退全目录
	const fallback = fakeCtx({ configuredModels: undefined });
	assert.match(await cmds.find((c) => c.matches("/models"))!.execute(fallback, "/models"), /模型目录/);
	assert.match(await cmds.find((c) => c.matches("/models"))!.execute(fallback, "/models"), /anthropic\/catalog-model/);

	// switchModel 失败 → 文案反馈且不记选中状态
	let selected: unknown;
	const failing = fakeCtx({
		switchModel: async () => { throw new Error("boom"); },
		setSelectedModel: (m) => { selected = m; },
	});
	assert.match(await modelCmd.execute(failing, "/model magpie/m1"), /模型切换失败：boom/);
	assert.equal(selected, undefined);
});

test("modelCommands：切换成功记选中状态；配置外模型拒绝", async () => {
	const cmds = modelCommands();
	const modelCmd = cmds.find((c) => c.matches("/model magpie/m1"))!;
	let setCalls = 0;
	const ctx = fakeCtx({ setSelectedModel: () => { setCalls++; } });
	assert.match(await modelCmd.execute(ctx, "/model magpie/m1"), /已切换模型：magpie\/m1/);
	assert.equal(setCalls, 1);

	// 目录里认识、但不在配置列表 → 拒绝
	const rejected = await modelCmd.execute(ctx, "/model anthropic/catalog-model");
	assert.match(rejected, /不在 minipibot 配置列表/);
	assert.equal(setCalls, 1, "拒绝时不得记选中状态");
});

test("modelCommands：群聊拒绝（共享会话模型切换影响全群，评审 #9）", async () => {
	const cmds = modelCommands();
	let setCalls = 0;
	const ctx = fakeCtx({ isGroup: true, setSelectedModel: () => { setCalls++; } });
	for (const text of ["/models", "/model", "/model magpie/m1"]) {
		const cmd = cmds.find((c) => c.matches(text))!;
		assert.match(await cmd.execute(ctx, text), /群聊不支持模型命令/, text);
	}
	assert.equal(setCalls, 0, "群聊不得切换模型");
});

test("命令注册表：注入命令命中时宿主直答（不经 LLM），未命中走普通轮", async () => {
	const session = new FakeSession();
	const executed: string[] = [];
	const custom: BotCommand = {
		matches: (t) => t.trim() === "/ping",
		barrier: true,
		execute: async (ctx, text) => { executed.push(text); return `pong:${ctx.key}`; },
	};
	const router = new ChatRouter({ ttlMs: 100, maxActiveSessions: 1, timeoutMs: 1000,
		commands: [custom], create: async () => ({ session }) });
	try {
		assert.equal(await router.handle("a", "/ping", meta), "pong:a");
		assert.deepEqual(executed, ["/ping"]);
		assert.deepEqual(session.calls, [], "命令不应进 LLM 轮");
		const normal = router.handle("a", "hello", meta);
		await flush();
		session.finish();
		assert.equal(await normal, "answer:hello");
	} finally {
		await router.disposeAll();
	}
});

test("命令注册表：barrier 命令排队时单独成轮，不与普通消息合并", async () => {
	const session = new FakeSession();
	const custom: BotCommand = { matches: (t) => t.trim() === "/ping", barrier: true, execute: async () => "pong" };
	const router = new ChatRouter({ ttlMs: 100, maxActiveSessions: 1, timeoutMs: 1000,
		commands: [custom], create: async () => ({ session }) });
	try {
		const first = router.handle("a", "first", meta);
		await flush();
		const cmd = router.handle("a", "/ping", meta);
		const q1 = router.handle("a", "q1", meta);
		await flush();
		session.finish();
		assert.equal(await first, "answer:first");
		await flush();
		// 命令在 first 与 q1 之间直答，不产生 LLM 轮；q1 在命令轮之后单独提交。
		assert.equal(await cmd, "pong");
		assert.deepEqual(session.calls, ["first", "q1"], "命令直答不产生 LLM 轮；q1 在命令轮之后提交");
		session.finish();
		assert.equal(await q1, "answer:q1");
		assert.deepEqual(session.calls, ["first", "q1"]);
	} finally {
		await router.disposeAll();
	}
});
