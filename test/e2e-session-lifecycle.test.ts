/** Offline E2E. The Pi agent loop and transcript store are real. */
import assert from "node:assert/strict";
import { once } from "node:events";
import { existsSync, mkdtempSync, readFileSync, rmSync, utimesSync } from "node:fs";
import { tmpdir } from "node:os";
import path from "node:path";
import { test, type TestContext } from "node:test";
import { setImmediate } from "node:timers/promises";
import { createAssistantMessageEventStream, fauxAssistantMessage, fauxToolCall, type TranscriptContext } from "@earendil-works/pi-ai";
import type { AgentSession } from "@earendil-works/pi-coding-agent";
import { createBotRuntime } from "../src/agent/session.ts";
import { WeComBotClient } from "../src/channel/wecom.ts";
import { buildChatToolset, createChatResource, trustFor } from "../src/chat/assembly.ts";
import { MemoryCandidates } from "../src/chat/memory-candidates.ts";
import { ChatRouter } from "../src/chat/router.ts";
import { readSessionIndex, sessionIndexPath, SessionIndexStore } from "../src/chat/session-index.ts";
import { createSessionPruner } from "../src/ops/session-retention.ts";
import { startInboundChannel } from "../src/ops/serve-inbound.ts";
import { ChangeWatch } from "../src/ops/change-watch.ts";
import { FakeWeComTransport } from "./fixtures/wecom-transport.ts";
import { fakeConfig } from "./helpers.ts";

const key = "bot:u:tester";
const meta = { fromUserid: "tester", isGroup: false };
const ttlMs = 1000;

async function setup(t: TestContext, options: { now?: () => number; admin?: boolean } = {}) {
	const stateDir = mkdtempSync(path.join(tmpdir(), "mpb-e2e-session-"));
	const config = { ...fakeConfig(stateDir), approvalMode: "off" as const, codemodeEnabled: false };
	if (options.admin) config.adminUserids = [meta.fromUserid];
	const sessions: AgentSession[] = [];
	const runtime = await createBotRuntime(config, "test-key-no-network");
	const toolset = buildChatToolset(config);
	const index = new SessionIndexStore({ stateDir, now: options.now });
	const responses: Array<(context: TranscriptContext) => ReturnType<typeof fauxAssistantMessage> | Promise<ReturnType<typeof fauxAssistantMessage>>> = [];
	const requests: TranscriptContext["messages"][] = [];
	const router = new ChatRouter({
		ttlMs, now: options.now, maxActiveSessions: 2, queueMax: 2, timeoutMs: 5000,
		onTurnUsage: (chatKey, usage, model) => index.recordUsage(chatKey, usage, model),
		sessionUsage: (chatKey) => index.peek(chatKey),
		create: async (chatKey, chatMeta) => {
			const resource = await createChatResource(config, runtime, {
				key: chatKey, meta: chatMeta, trust: trustFor(chatMeta, config), toolset,
			});
			const session = resource.session as AgentSession;
			sessions.push(session);
			session.agent.streamFunction = async (model, context) => {
				requests.push([...context.messages]);
				const respond = responses.shift();
				assert.ok(respond, "unexpected request to the scripted model");
				const message = await respond(context);
				const stream = createAssistantMessageEventStream();
				stream.end({ ...message, api: model.api, provider: model.provider, model: model.id });
				return stream;
			};
			return resource;
		},
	});
	t.after(async () => {
		try { await router.disposeAll(); }
		finally { rmSync(stateDir, { recursive: true, force: true }); }
	});
	return { config, runtime, router, index, sessions, requests, responses };
}

function billedReply(content: Parameters<typeof fauxAssistantMessage>[0], tokens: number, cost: number) {
	const reply = fauxAssistantMessage(content);
	return { ...reply, usage: { ...reply.usage, output: tokens, totalTokens: tokens, cost: { ...reply.usage.cost, output: cost, total: cost } } };
}

function userTexts(messages: TranscriptContext["messages"]): string[] {
	return messages.filter((message) => message.role === "user").map(({ content }) =>
		typeof content === "string" ? content : content.flatMap((block) => block.type === "text" ? [block.text] : []).join(""));
}

test("e2e: queued turns merge after the tool loop and bill each model response", { timeout: 15_000 }, async (t) => {
	const { config, router, index, sessions, requests, responses } = await setup(t);
	const memoryMarker = "会议材料存放在紫色文件夹";
	assert.match(await router.handle(key, `记住 ${memoryMarker}`, meta), /已保存/);
	assert.ok(sessions[0].getActiveToolNames().includes("memory_read"));

	let toolReturned!: () => void;
	let settleFirstTurn!: () => void;
	const continued = new Promise<void>((resolve) => { toolReturned = resolve; });
	const settle = new Promise<void>((resolve) => { settleFirstTurn = resolve; });
	responses.push(
		() => billedReply(fauxToolCall("memory_read", { target: "memory" }, { id: "read-memory" }), 5, 0.125),
		async () => {
			toolReturned();
			await settle;
			return billedReply("已核对会议材料", 7, 0.25);
		},
		() => billedReply("已同时整理两项要求", 11, 0.5),
	);
	const first = router.handle(key, "核对会上需要的资料", meta);
	await Promise.race([continued, first]);
	assert.match(JSON.stringify(requests[0]), new RegExp(memoryMarker));
	const second = router.handle(key, "补充会议时间", meta);
	const third = router.handle(key, "补充会议地点", meta);
	const overflow = router.handle(key, "这条超过队列容量", meta);
	await setImmediate();
	const beforeSettle = { requests: requests.length, usage: index.peek(key) };
	settleFirstTurn();
	const replies = await Promise.all([first, second, third, overflow]);
	assert.deepEqual(beforeSettle, { requests: 2, usage: undefined });
	assert.equal(replies[0], "已核对会议材料");
	assert.equal(replies[1], "已同时整理两项要求");
	assert.match(replies[2], /合并处理/);
	assert.match(replies[3], /排队消息较多/);
	assert.equal(requests.length, 3);
	const result = requests[1].find((message) => message.role === "toolResult");
	assert.ok(result);
	assert.equal(result.isError, false);
	assert.match(JSON.stringify(result.content), new RegExp(memoryMarker));
	assert.deepEqual(userTexts(requests[2]), ["核对会上需要的资料", "[第 1 条] 补充会议时间\n[第 2 条] 补充会议地点"]);

	assert.equal(await index.flush(), 1);
	const saved = readSessionIndex(config.stateDir, key);
	assert.ok(saved);
	assert.equal(saved.turns, 2);
	assert.equal(saved.tokens, 23);
	assert.equal(saved.costUsd, 0.875);
});

test("e2e: idle expiry restores history and retention deletes it after retirement", { timeout: 15_000 }, async (t) => {
	let now = new Date(2026, 2, 2, 12).getTime();
	const { config, router, index, sessions, requests, responses } = await setup(t, { now: () => now });
	responses.push(() => billedReply("记录已收到", 8, 0), () => billedReply("已续接原会话", 4, 0));
	assert.equal(await router.handle(key, "记录旧会话里的日期", meta), "记录已收到");
	await setImmediate();
	const transcript = sessions[0].sessionManager.getSessionFile();
	assert.ok(transcript);
	const sessionId = sessions[0].sessionManager.getSessionId();

	now += ttlMs - 1;
	router.sweep();
	await setImmediate();
	assert.deepEqual(router.activeKeys(), [key]);
	now += 1;
	router.sweep();
	await setImmediate();
	assert.deepEqual(router.activeKeys(), []);
	assert.match(readFileSync(transcript, "utf8"), /记录旧会话里的日期/);
	assert.equal(await router.handle(key, "继续核对记录日期", meta), "已续接原会话");
	await setImmediate();
	assert.equal(sessions.length, 2);
	assert.equal(sessions[1].sessionManager.getSessionId(), sessionId);
	assert.deepEqual(userTexts(requests[1]), ["记录旧会话里的日期", "继续核对记录日期"]);

	assert.equal(await index.flush(), 1);
	const indexFile = sessionIndexPath(config.stateDir, key);
	const old = new Date(2025, 0, 1);
	utimesSync(transcript, old, old);
	utimesSync(indexFile, new Date(now), new Date(now));
	const pruner = createSessionPruner(config, router, () => new Date(now));
	await pruner.maybeRun();
	assert.ok(existsSync(transcript), "retention must keep an active session");
	now += ttlMs;
	router.sweep();
	await router.disposeAll();
	await pruner.maybeRun();
	assert.ok(existsSync(transcript), "retention must only run once per day");
	now = new Date(2026, 2, 3, 12).getTime();
	await pruner.maybeRun();
	assert.equal(existsSync(path.dirname(transcript)), false, "a fresh index does not extend transcript retention");
});

test("e2e: WeCom clear removes the transcript and pending usage before the next turn", { timeout: 15_000 }, async (t) => {
	const { config, runtime, router, index, sessions, requests, responses } = await setup(t, { admin: true });
	const transport = new FakeWeComTransport();
	const client = new WeComBotClient({ botId: "bot", secret: "fixture", transport, onFatal: () => assert.fail("unexpected channel fatal event") });
	t.after(() => client.stop());
	const changeWatch = new ChangeWatch({
		stateDir: config.stateDir, botId: "bot",
		isAdmin: fromUserid => trustFor({ fromUserid, isGroup: false }, config) === "admin",
		notify: async () => assert.fail("unexpected notification"),
		fetchOptions: { resolveHost: async () => [{ address: "93.184.216.34" }] },
	});
	t.after(() => changeWatch.close());
	const { HealthMonitor } = await import("../src/ops/health.ts");
	const health = new HealthMonitor({ stateDir: config.stateDir });
	await startInboundChannel({
		changeWatch,
		healthReport: () => health.render(client.statusLabel(), router.activeKeys().length, 0),
		config, runtime, router, client, sessionIndex: index,
		memoryCandidates: new MemoryCandidates({ config, ask: async () => assert.fail("unexpected memory extraction") }),
		memoryAdmins: new Map(), lastTrust: new Map(), opsDeps: { repoDir: config.stateDir, updateRef: "main" },
		restart: async () => assert.fail("unexpected restart"), opsInFlight: new Set(), isStopping: () => false, emitHook: () => {},
	});
	async function send(msgid: string, text: string, userid = meta.fromUserid) {
		const frame = { headers: { req_id: msgid }, body: { msgid, msgtype: "text", chattype: "single", from: { userid }, text: { content: text } } };
		const received = once(transport, "final-reply", { signal: AbortSignal.timeout(8000) });
		transport.emit("message.text", frame);
		const [reply] = await received as [FakeWeComTransport["replies"][number]];
		assert.equal(reply.frame, frame);
		return reply.content;
	}

	responses.push(() => billedReply("已记录第一轮", 13, 0.25), () => billedReply("已记录清理前的最后一轮", 17, 0.5), () => billedReply("这是新会话", 3, 0.125));
	assert.equal(await send("first", "记录清理前的初始内容"), "已记录第一轮");
	assert.equal(await index.flush(), 1);
	assert.equal(await send("second", "补充清理前的内容"), "已记录清理前的最后一轮");
	assert.deepEqual(index.peek(key), { tokens: 30, cost: 0.75 });
	const oldTranscript = sessions[0].sessionManager.getSessionFile();
	assert.ok(oldTranscript);
	assert.ok(existsSync(oldTranscript));

	assert.match(await send("health", "/health"), /健康报告.*\nRSS/);
	assert.match(await send("health-denied", "/health", "another-user"), /仅单聊管理员/);
	assert.equal(requests.length, 2, "/health is handled by the host");
	assert.match(await send("watch", "/watch add https://example.org/news"), /已订阅/);
	assert.match(await send("watch-list", "/watch list"), /example.org\/news/);
	assert.equal(requests.length, 2, "/watch is handled by the host");
	assert.match(await send("clear", "/clear"), /已清空所有会话/);
	assert.equal(requests.length, 2, "/clear is handled by the host");
	assert.equal(existsSync(oldTranscript), false);
	assert.equal(index.peek(key), undefined);
	assert.equal(await index.flush(), 0);
	assert.equal(existsSync(sessionIndexPath(config.stateDir, key)), false);

	assert.equal(await send("fresh", "记录新会话的内容"), "这是新会话");
	assert.deepEqual(userTexts(requests[2]), ["记录新会话的内容"]);
	assert.equal(await index.flush(), 1);
	const saved = readSessionIndex(config.stateDir, key);
	assert.ok(saved);
	assert.equal(saved.turns, 1);
	assert.equal(saved.tokens, 3);
	assert.equal(saved.costUsd, 0.125);
});
