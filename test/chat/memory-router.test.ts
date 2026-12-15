import assert from "node:assert/strict";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { setImmediate } from "node:timers/promises";
import { test, type TestContext } from "node:test";
import { createAssistantMessageEventStream, fauxAssistantMessage, fauxToolCall, type TranscriptContext } from "@earendil-works/pi-ai";
import type { AgentSession, ModelRuntime } from "@earendil-works/pi-coding-agent";
import { createBotRuntime } from "../../src/agent/session.ts";
import { buildChatToolset, createChatResource } from "../../src/chat/assembly.ts";
import { createMemoryAdmin, memoryScopeDir } from "../../src/chat/memory-admin.ts";
import { MEMORY_PROMPT_HEADER } from "../../src/chat/memory.ts";
import { ChatRouter } from "../../src/chat/router.ts";
import { fakeConfig } from "../helpers.ts";

const key = "bot:u:tester";
const meta = { isGroup: false, fromUserid: "tester" };
async function setup(t: TestContext, enabled = false) {
	const dir = fs.mkdtempSync(path.join(os.tmpdir(), "mpb-recall-"));
	const config = { ...fakeConfig(dir), memoryRouter: enabled };
	const runtime = await createBotRuntime(config, "offline");
	const toolset = buildChatToolset(config);
	const admin = await createMemoryAdmin(dir, key);
	const requests: TranscriptContext[] = [];
	const replies: ReturnType<typeof fauxAssistantMessage>[] = [];
	const sessions: AgentSession[] = [];
	const usages: number[] = [];
	const attach = (resource: Awaited<ReturnType<typeof createChatResource>>) => {
		const session = resource.session as AgentSession;
		sessions.push(session);
		session.agent.streamFunction = async (model, context) => {
			requests.push(context);
			const stream = createAssistantMessageEventStream();
			stream.end({ ...(replies.shift() ?? fauxAssistantMessage("OK")), api: model.api, provider: model.provider, model: model.id });
			return stream;
		};
		const startNew = resource.startNewSession;
		if (startNew) resource.startNewSession = async (model) => attach(await startNew(model));
		return resource;
	};
	const router = new ChatRouter({
		ttlMs: 60_000, maxActiveSessions: 3, timeoutMs: 5000,
		pendingNotice: () => "host-notice-only",
		onTurnUsage: (_key, { tokens }) => usages.push(tokens),
		create: async (key, meta) => attach(await createChatResource(config, runtime, { key, meta, trust: "none", toolset })),
	});
	t.after(async () => {
		try { await router.disposeAll(); }
		finally { fs.rmSync(dir, { recursive: true, force: true }); }
	});
	const ask = (text: string) => router.handle(key, text, meta);
	return { admin, ask, router, runtime, sessions, requests, replies, dir, usages };
}

test("更正、忘掉紧接的模型轮使用新快照，无需等待 sweeper", async (t) => {
	const { admin, ask, requests } = await setup(t);
	await admin.add("memory", "old-marker");
	await ask("第一次");
	assert.match(await ask("更正 old-marker 为 updated-marker"), /已更正/);
	await ask("第二次");
	assert.match(JSON.stringify(requests[1]), /updated-marker/);
	await ask("忘掉 updated-marker");
	await ask("第三次");
	assert.doesNotMatch(JSON.stringify(requests[2]), /updated-marker|old-marker/);
});

test("手改 USER 模拟凭据不遮蔽 MEMORY 尾项，memory_read 也不送出原文", async (t) => {
	const { dir, admin, ask, requests, replies, sessions } = await setup(t);
	await admin.add("memory", "public-marker");
	const marker = "synthetic-probe-value";
	fs.writeFileSync(path.join(memoryScopeDir(dir, key), "USER.md"), `token=${marker}`);
	replies.push(fauxAssistantMessage(fauxToolCall("memory_read", { target: "user" })));
	await ask("核对画像");
	assert.equal(requests.length, 2);
	assert.doesNotMatch(JSON.stringify(requests), /synthetic-probe-value/);
	assert.match(JSON.stringify(requests[0]), /public-marker/);
	assert.doesNotMatch(JSON.stringify(sessions[0].messages), /synthetic-probe-value/);
});

interface SelectorInput {
	query: string;
	candidates: { filename: string; description: string; mtime: string }[];
}

test("模型只收到选中的正文，清单去重随会话续接，/new 允许再次召回", async (t) => {
	const { admin, ask, requests, router, runtime, sessions, usages, dir } = await setup(t, true);
	const selectedText = `校对时使用内部排版约定 ${"例".repeat(100)} selected-tail`;
	await admin.add("memory", selectedText);
	await admin.add("user", "喜欢在周末跑步 unselected");
	const inputs: SelectorInput[] = [];
	const answer: ModelRuntime["completeSimple"] = async (_model, context, options) => {
		assert.equal(context.messages.length, 1);
		assert.equal(context.tools, undefined);
		assert.equal(options?.maxRetries, 0);
		const message = context.messages[0];
		assert.ok(message.role === "user" && typeof message.content === "string");
		const input: SelectorInput = JSON.parse(message.content);
		inputs.push(input);
		const names = input.candidates.filter(({ filename }) => filename.startsWith("memory-")).map(({ filename }) => filename);
		const result = fauxAssistantMessage(JSON.stringify({ selected_memories: names }));
		return { ...result, usage: { ...result.usage, totalTokens: 17 } };
	};
	const select = t.mock.method(runtime.modelRuntime, "completeSimple", answer);

	await ask("有什么排版约定");
	assert.match(JSON.stringify(requests[0]), /selected-tail/);
	assert.doesNotMatch(JSON.stringify(requests[0]), /unselected/);
	assert.equal(inputs[0].query, "有什么排版约定");
	assert.equal(inputs[0].candidates.length, 2);
	assert.ok(inputs[0].candidates.every(({ mtime }) => Number.isFinite(Date.parse(mtime))));
	assert.doesNotMatch(JSON.stringify(inputs[0]), /host-notice-only|selected-tail/);
	assert.doesNotMatch(fs.readFileSync(sessions[0].sessionManager.getSessionFile()!, "utf8"), /selected-tail/);
	assert.ok(!sessions[0].getActiveToolNames().includes("memory_read"));
	assert.ok(usages[0] >= 17);
	assert.match(await ask("/memory status"), /已召回 1 条/);

	await setImmediate();
	assert.ok(router.retireIfIdle(key));
	await ask("再问排版");
	assert.doesNotMatch(JSON.stringify(requests[1]), /selected-tail/);
	assert.equal(inputs[1].candidates.length, 1);
	assert.match(await ask("/memory status"), /没有召回到相关记忆/);

	await ask("/new");
	await ask("新的会话问排版");
	assert.match(JSON.stringify(requests[2]), /selected-tail/);
	await router.handle("bot:g:review", "群聊问题", { ...meta, isGroup: true });
	assert.doesNotMatch(JSON.stringify(requests[3]), /selected-tail|unselected/);
	assert.equal(select.mock.callCount(), 3);
	assert.ok(fs.existsSync(memoryScopeDir(dir, key)));
});

test("空库和过滤零调用，非法选择整批丢弃并可重试", async (t) => {
	const { admin, ask, runtime, requests, dir } = await setup(t, true);
	const answer: ModelRuntime["completeSimple"] = async (_model, context) => {
		const message = context.messages[0];
		assert.ok(message.role === "user" && typeof message.content === "string");
		const { candidates }: SelectorInput = JSON.parse(message.content);
		const [first] = candidates;
		assert.equal(candidates.length, 1);
		const names = select.mock.callCount() === 0 ? [first.filename, "../MEMORY.md"] : [first.filename];
		return fauxAssistantMessage(JSON.stringify({ selected_memories: names }));
	};
	const select = t.mock.method(runtime.modelRuntime, "completeSimple", answer);
	await ask("空库");
	assert.match(await ask("/memory status"), /尚未保存记忆/);
	const marker = "synthetic-profile-value";
	fs.writeFileSync(path.join(memoryScopeDir(dir, key), "USER.md"), `token=${marker}`);
	await ask("全过滤");
	assert.match(await ask("/memory status"), /均已过滤/);
	assert.equal(select.mock.callCount(), 0);
	await admin.add("memory", "remembered-value");
	await ask("非法选择");
	assert.match(await ask("/memory status"), /召回失败/);
	assert.doesNotMatch(JSON.stringify(requests[2]), /remembered-value|synthetic-profile-value/);
	await ask("合法选择");
	assert.match(JSON.stringify(requests[3]), /remembered-value/);
	await ask("用尽");
	assert.match(await ask("/memory status"), /均已在本会话召回/);
	assert.equal(select.mock.callCount(), 2);
	await ask("更正 remembered-value 为 updated-value");
	await ask("更新后再次提问");
	assert.match(JSON.stringify(requests[5]), /updated-value/);
	assert.doesNotMatch(JSON.stringify(requests[5]), /remembered-value/);
	assert.equal(select.mock.callCount(), 3);
});

test("续接旧版会话时，发给模型的请求剔除历史系统消息里的全量记忆", async (t) => {
	const { ask, router, requests, sessions } = await setup(t, true);
	await ask("先创建会话");
	const transcript = sessions[0].sessionManager;
	transcript.appendMessage({
		role: "system", content: "", timestamp: Date.now(),
		sections: { addendum: `<addendum>\n旧版规则\n\n${MEMORY_PROMPT_HEADER}\nlegacy-private-marker\n</addendum>` },
	});
	transcript.appendMessage(fauxAssistantMessage(fauxToolCall("memory_read", { target: "user" }, { id: "legacy-read" })));
	transcript.appendMessage({
		role: "toolResult", toolName: "memory_read", toolCallId: "legacy-read",
		content: [{ type: "text", text: "legacy-tool-marker" }], isError: false, timestamp: Date.now(),
	});
	assert.match(fs.readFileSync(transcript.getSessionFile()!, "utf8"), /legacy-private-marker/);
	await setImmediate();
	assert.ok(router.retireIfIdle(key));
	await ask("恢复旧会话");
	assert.doesNotMatch(JSON.stringify(requests[1]), /legacy-private-marker|legacy-tool-marker/);
	assert.match(await ask("/memory status"), /尚未保存记忆/);
});
