import assert from "node:assert/strict";
import { execFile } from "node:child_process";
import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import path from "node:path";
import { test, type TestContext } from "node:test";
import { setImmediate } from "node:timers/promises";
import { promisify } from "node:util";
import { fauxAssistantMessage, fauxProvider, fauxToolCall, type FauxResponseFactory } from "@earendil-works/pi-ai";
import type { ToolDefinition } from "@earendil-works/pi-coding-agent";
import { ModelWorkBudget } from "../../src/agent/model-work-budget.ts";
import { createBotRuntime, createBotSession, createOneShotAsk, memoryModelRegistry, runTurn } from "../../src/agent/session.ts";
import { fakeConfig } from "../helpers.ts";

async function fixture(t: TestContext) {
	const dir = mkdtempSync(path.join(tmpdir(), "mpb-model-budget-"));
	t.after(() => rmSync(dir, { recursive: true, force: true }));
	const config = fakeConfig(dir);
	const runtime = await createBotRuntime(config, "test-key-no-network");
	const provider = fauxProvider({ provider: "budget-test" });
	runtime.modelRuntime.registerNativeProvider(provider.provider);
	return { config, runtime: { ...runtime, model: provider.getModel() }, provider };
}

function barrier() {
	let resolve = () => {};
	const promise = new Promise<void>((done) => { resolve = done; });
	return { promise, resolve };
}

function userText(context: Parameters<FauxResponseFactory>[0]): string {
	const user = context.messages.findLast((message) => message.role === "user");
	assert.ok(user);
	return typeof user.content === "string"
		? user.content
		: user.content.filter((item) => item.type === "text").map((item) => item.text).join("");
}

test("background sessions leave a slot for chat and an aborted queue entry never contacts the provider", { timeout: 5_000 }, async (t) => {
	const { config, runtime, provider } = await fixture(t);
	const release = barrier();
	const initialBackground = barrier();
	const seen: string[] = [];
	const response: FauxResponseFactory = async (context) => {
		const text = userText(context);
		seen.push(text);
		if (seen.length === 2) initialBackground.resolve();
		if (text === "background-1" || text === "background-2") await release.promise;
		return fauxAssistantMessage(text);
	};
	provider.setResponses(Array.from({ length: 5 }, () => response));
	const background = { config, ...runtime, workload: "background" as const };
	const [background1, background2, queued, chat, next] = await Promise.all([
		createBotSession(background),
		createBotSession(background),
		createBotSession(background),
		createBotSession({ config, ...runtime }),
		createBotSession(background),
	]);
	const running = [runTurn(background1, "background-1"), runTurn(background2, "background-2")];
	try {
		await initialBackground.promise;
		const cancel = new AbortController();
		const cancelled = runTurn(queued, "cancelled", { signal: cancel.signal });
		await setImmediate();
		assert.equal((await runTurn(chat, "interactive")).text, "interactive");
		assert.deepEqual(seen.slice(0, 2).sort(), ["background-1", "background-2"]);
		assert.deepEqual(seen.slice(2), ["interactive"]);
		cancel.abort();
		assert.equal((await cancelled).stopped, true);
		const ask = createOneShotAsk(config, runtime, { timeoutMs: 20 });
		await assert.rejects(ask("one-shot-expired"), /超时/);
		const alreadyAborted = await runTurn(queued, "already-aborted", { signal: cancel.signal });
		assert.deepEqual(alreadyAborted, { text: "", timedOut: false, stopped: true, usage: { tokens: 0, cost: 0 } });
		release.resolve();
		assert.deepEqual((await Promise.all(running)).map(({ text }) => text), ["background-1", "background-2"]);
		assert.equal((await runTurn(next, "after-cancellation")).text, "after-cancellation");
		assert.deepEqual(seen.slice(3), ["after-cancellation"]);
	} finally {
		release.resolve();
		await Promise.all([background1, background2, queued, chat, next].map((session) => session.dispose()));
	}
});

test("simultaneous parent sessions can each await a nested one-shot model request", { timeout: 5_000 }, async (t) => {
	const { config, runtime, provider } = await fixture(t);
	const ask = createOneShotAsk(config, runtime);
	const arrivals = barrier();
	let starts = 0;
	const response: FauxResponseFactory = async (context) => {
		const text = userText(context);
		if (text.startsWith("review-")) return fauxAssistantMessage(text);
		if (context.messages.some((message) => message.role === "toolResult")) return fauxAssistantMessage("finished");
		if (++starts === 3) arrivals.resolve();
		await arrivals.promise;
		return fauxAssistantMessage(fauxToolCall("nested_model", { prompt: `review-${text}` }), { stopReason: "toolUse" });
	};
	provider.setResponses(Array.from({ length: 9 }, () => response));
	const reviews: string[] = [];
	const tool: ToolDefinition = {
		name: "nested_model", label: "Nested model", description: "Calls a model during tool execution",
		parameters: { type: "object", properties: { prompt: { type: "string" } }, required: ["prompt"] } as never,
		async execute(_id, params) {
			assert.ok(params && typeof params === "object" && "prompt" in params);
			const text = await ask(String(params.prompt));
			reviews.push(text);
			return { content: [{ type: "text", text }], details: undefined };
		},
	};
	const sessions = await Promise.all(Array.from({ length: 3 }, () => createBotSession({ config, ...runtime, customTools: [tool] })));
	t.after(async () => { await Promise.all(sessions.map((session) => session.dispose())); });
	const results = await Promise.all(sessions.map((session, index) => runTurn(session, String(index))));
	assert.deepEqual(results.map(({ text }) => text), ["finished", "finished", "finished"], JSON.stringify(sessions.map((session) => session.messages.at(-1))));
	assert.deepEqual(reviews.sort(), ["review-0", "review-1", "review-2"]);
});

test("the process budget spans runtimes and admits older background work after a provider failure", { timeout: 5_000 }, async (t) => {
	const { config, runtime, provider } = await fixture(t);
	const other = await createBotRuntime(config, "test-key-no-network");
	other.modelRuntime.registerNativeProvider(provider.provider);
	const registry = await memoryModelRegistry(config.stateDir, other.modelRuntime);
	const unblock = barrier();
	const fail = barrier();
	const saturated = barrier();
	const seen: string[] = [];
	const response: FauxResponseFactory = async (context) => {
		const text = userText(context);
		seen.push(text);
		if (seen.length === 3) saturated.resolve();
		if (text === "failure") {
			await fail.promise;
			throw new Error("provider failed");
		}
		if (text.startsWith("active-")) await unblock.promise;
		return fauxAssistantMessage(text);
	};
	provider.setResponses(Array.from({ length: 5 }, () => response));
	const context = (content: string) => ({ messages: [{ role: "user" as const, content, timestamp: Date.now() }] });
	const active = [
		runtime.modelRuntime.complete(runtime.model, context("active-1")),
		other.modelRuntime.completeSimple(runtime.model, context("active-2")),
		runtime.modelRuntime.completeSimple(runtime.model, context("failure")),
	];
	try {
		await saturated.promise;
		const older = registry.streamSimple(runtime.model, context("memory-extraction")).result();
		const newer = other.modelRuntime.completeSimple(runtime.model, context("interactive"));
		await setImmediate();
		assert.equal(seen.length, 3);
		fail.resolve();
		assert.equal((await active[2]).stopReason, "error");
		assert.equal((await older).stopReason, "stop");
		assert.equal((await newer).stopReason, "stop");
		assert.deepEqual(seen.slice(3), ["memory-extraction", "interactive"]);
	} finally {
		fail.resolve();
		unblock.resolve();
		await Promise.all(active);
	}
});

test("virtual model routing uses only the physical request's permit", { timeout: 5_000 }, async (t) => {
	const { runtime, provider } = await fixture(t);
	const { modelRuntime, model } = runtime;
	const auth = provider.provider.auth.apiKey;
	assert.ok(auth);
	auth.check = async () => ({ type: "api_key", source: "faux test credential" });
	await modelRuntime.setRuntimeApiKey(model.provider, "faux-virtual-model-key");
	modelRuntime.registerVirtualModel({
		provider: model.provider, id: "router", name: "Test router",
		route: () => ({ model, thinkingLevel: "off" }),
	});
	const virtual = modelRuntime.getModel(model.provider, "router");
	assert.ok(virtual);
	const unblock = barrier();
	const held = barrier();
	let occupied = 0;
	const hold: FauxResponseFactory = async () => {
		if (++occupied === 2) held.resolve();
		await unblock.promise;
		return fauxAssistantMessage("released");
	};
	provider.setResponses([hold, hold, fauxAssistantMessage("routed")]);
	const context = { messages: [] };
	const active = [modelRuntime.completeSimple(model, context), modelRuntime.completeSimple(model, context)];
	try {
		await held.promise;
		const result = await modelRuntime.completeSimple(virtual, context);
		assert.equal(result.stopReason, "stop", result.errorMessage);
		assert.equal(result.model, model.id);
	} finally {
		unblock.resolve();
		await Promise.all(active);
	}
});

test("a full background queue still admits an interactive waiter and abort frees queue space", { timeout: 5_000 }, async () => {
	const budget = new ModelWorkBudget(2, 2);
	const [release1, release2] = await Promise.all([budget.acquire("interactive"), budget.acquire("interactive")]);
	const abort = new AbortController();
	const queuedBackground = budget.acquire("background", abort.signal);
	await assert.rejects(budget.acquire("background"), /请求队列已满/);
	const queuedChat = budget.acquire("interactive");
	await assert.rejects(budget.acquire("interactive"), /请求队列已满/);
	abort.abort();
	await assert.rejects(queuedBackground, { name: "AbortError" });
	const nextChat = budget.acquire("interactive");
	release1();
	release2();
	(await queuedChat)();
	(await nextChat)();
});

test("an occupied budget and a queued request do not keep a process alive", async () => {
	const budgetModule = new URL("../../src/agent/model-work-budget.ts", import.meta.url).href;
	await promisify(execFile)(process.execPath, ["--experimental-strip-types", "--input-type=module", "--eval", `
		import { ModelWorkBudget } from ${JSON.stringify(budgetModule)};
		const budget = new ModelWorkBudget(2, 2);
		await Promise.all([budget.acquire("interactive"), budget.acquire("interactive")]);
		void budget.acquire("interactive", new AbortController().signal);
	`], { timeout: 3_000 });
});
