import assert from "node:assert/strict";
import { createCipheriv } from "node:crypto";
import { EventEmitter } from "node:events";
import { setImmediate as flush } from "node:timers/promises";
import path from "node:path";
import { createServer, type ServerResponse } from "node:http";
import { mkdtemp, readFile, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { test } from "node:test";
import { createBotRuntime } from "../../src/agent/session.ts";
import { createAttachmentInbox, markAnthropicAttachmentPrefix } from "../../src/channel/attachment-service.ts";
import { createWorkflowRunner } from "../../src/ops/workflow-runner.ts";
import { WorkflowScheduler } from "../../src/ops/workflow-scheduler.ts";
import { fakeConfig } from "../helpers.ts";
import { chunkUtf8, extractTextMessage, STREAM_CHUNK_BYTES, WeComBotClient, type IncomingTextMessage } from "../../src/channel/wecom.ts";

class FakeTransport extends EventEmitter {
	connects = 0;
	disconnects = 0;
	replies: { frame: unknown; id: string; content: string; finish?: boolean }[] = [];
	pushes: { chatid: string; body: Record<string, unknown> }[] = [];
	welcomes: unknown[] = [];
	connect() { this.connects++; }
	disconnect() { this.disconnects++; }
	async replyStream(frame: unknown, id: string, content: string, finish?: boolean) { this.replies.push({ frame, id, content, finish }); }
	async sendMessage(chatid: string, body: Record<string, unknown>) { this.pushes.push({ chatid, body }); }
	async replyWelcome(frame: unknown, body: Record<string, unknown>) { this.welcomes.push({ frame, body }); }
}
function setup() {
	const transport = new FakeTransport();
	let sequence = 0;
	let fatals = 0;
	const client = new WeComBotClient({ botId: "bot1", secret: "test", transport,
		generateReqId: () => `stream-${sequence++}`, onFatal: () => { fatals++; } });
	return { transport, client, fatals: () => fatals };
}
function frame(msgid = "m1", chattype = "single", chatid?: string) {
	return { headers: { req_id: msgid }, body: { msgid, msgtype: "text", chattype, chatid,
		from: { userid: "u1" }, text: { content: "你好" } } };
}

function encryptWeComAttachment(input: Buffer, key: Buffer): Buffer<ArrayBuffer> {
	const padding = 32 - input.length % 32;
	const cipher = createCipheriv("aes-256-cbc", key, key.subarray(0, 16)).setAutoPadding(false);
	return Buffer.concat([cipher.update(input), cipher.update(Buffer.alloc(padding, padding)), cipher.final()]);
}

function sendAnthropicText(response: ServerResponse, text: string): void {
	response.writeHead(200, { "content-type": "text/event-stream" });
	for (const event of [
		{ type: "message_start", message: { id: "msg_test", type: "message", role: "assistant", model: "claude-haiku-4-5", content: [], usage: { input_tokens: 123, output_tokens: 0 } } },
		{ type: "content_block_start", index: 0, content_block: { type: "text", text: "" } },
		{ type: "content_block_delta", index: 0, delta: { type: "text_delta", text } },
		{ type: "content_block_stop", index: 0 },
		{ type: "message_delta", delta: { stop_reason: "end_turn" }, usage: { output_tokens: 5 } },
		{ type: "message_stop" },
	]) response.write(`event: ${event.type}\ndata: ${JSON.stringify(event)}\n\n`);
	response.end();
}

test("text extraction uses user for single chats and chatid for groups", () => {
	assert.equal(extractTextMessage(frame())?.chatKey, "u1");
	assert.equal(extractTextMessage(frame("g1", "group", "group1"))?.chatKey, "group1");
	assert.equal(extractTextMessage(frame("g1", "group")), null);
	assert.equal(extractTextMessage({ body: { msgtype: "image" } }), null);
	assert.equal(extractTextMessage(null), null);
});

test("start is idempotent; keys scoped by bot and msgid deduplicated", async () => {
	const { transport, client } = setup();
	const seen: IncomingTextMessage[] = [];
	const handler = async (m: IncomingTextMessage) => { seen.push(m); return "answer"; };
	client.start(handler); client.start(handler);
	assert.equal(transport.connects, 1);
	transport.emit("message.text", frame());
	transport.emit("message.text", frame());
	transport.emit("message.text", frame("m2", "group", "g1"));
	await flush();
	assert.deepEqual(seen.map((m) => m.chatKey), ["bot1:u:u1", "bot1:g:g1"]);
	assert.equal(transport.replies.length, 2);
	client.stop(); client.stop();
	assert.equal(transport.disconnects, 1);
	client.start(handler);
	assert.equal(transport.listenerCount("message.text"), 1);
	client.stop();
});

test("direct file events preserve URL and key, share deduplication and return a reply", async () => {
	const { transport, client } = setup();
	const calls: unknown[] = [];
	client.start(async () => assert.fail("file events must not be sent to the text handler"), async (meta, attachment) => {
		calls.push([meta.chatKey, meta.fromUserid, meta.isGroup, attachment]);
		return "请确认附件操作";
	});
	const file = { url: "https://example.com/download?token=test", aeskey: "key" };
	const event = { body: { ...frame("file1").body, msgtype: "file", file } };
	transport.emit("message.file", event);
	transport.emit("message.file", event);
	transport.emit("message.file", { body: { ...event.body, msgid: "bad", file: { url: 42 } } });
	await flush();
	assert.deepEqual(calls, [["bot1:u:u1", "u1", false, { url: file.url, aesKey: file.aeskey }]]);
	// 无效 file 事件不再静默丢弃——回复错误提示（评审修复 2026-12，与图片路径行为一致；
	// 错误提示同步直达，附件回执经 inbox 异步后到）
	assert.deepEqual(transport.replies.map(({ content }) => content), ["⚠️ 未能读取文件信息，请重新发送文件。", "请确认附件操作"]);
	client.stop();
});

test("纯文本 mixed 消息回退文本处理链路，不再静默丢弃（评审修复 2026-12）", async () => {
	const { transport, client } = setup();
	const texts: string[] = [];
	client.start(async (m) => { texts.push(m.text); return `收到：${m.text}`; }, async () => "不应进入附件处理");
	const mixedBody = { ...frame("mixed-text").body, msgtype: "mixed", mixed: { msg_item: [
		{ msgtype: "text", text: { content: "第一段。" } },
		{ msgtype: "text", text: { content: "第二段。" } },
	] } };
	transport.emit("message.mixed", { body: mixedBody });
	// 无文本无图片：回复通用提示，不进文本链路
	transport.emit("message.mixed", { body: { ...frame("mixed-empty").body, msgtype: "mixed", mixed: { msg_item: [] } } });
	await flush();
	assert.deepEqual(texts, ["第一段。\n第二段。"], "文本内容进文本处理器");
	assert.match(transport.replies.find(({ frame: f }) => (f as { body: { msgid: string } }).body.msgid === "mixed-text")?.content ?? "", /收到：第一段/);
	assert.match(transport.replies.find(({ frame: f }) => (f as { body: { msgid: string } }).body.msgid === "mixed-empty")?.content ?? "", /未能识别/);
	client.stop();
});

test("Anthropic attachment requests mark the evidence as the reusable user-message prefix", () => {
	const cacheControl = { type: "ephemeral", ttl: "5m" };
	const prefix = "相同的摘录 [片段 1]\n\n";
	const prompt = "变化的问题";
	const input = prefix + prompt;
	const payload = { model: "model", messages: [
		{ role: "user", content: [{ type: "text", text: input, cache_control: cacheControl }] },
		{ role: "system", content: [] },
	] };
	assert.deepEqual(markAnthropicAttachmentPrefix(payload, input, prefix), { ...payload, messages: [
		{ role: "user", content: [{ type: "text", text: prefix, cache_control: cacheControl }, { type: "text", text: prompt }] },
		payload.messages[1],
	] });
	assert.deepEqual(payload.messages[0].content, [{ type: "text", text: input, cache_control: cacheControl }]);
	assert.equal(markAnthropicAttachmentPrefix({ messages: [{ role: "user", content: input }] }, input, prefix), undefined);
});

test("real Pi SDK sends the reusable attachment prefix before the changing question", async (t) => {
	const dir = await mkdtemp(path.join(tmpdir(), "mpb-wecom-cache-"));
	t.after(() => rm(dir, { recursive: true, force: true }));
	const payloads: Array<{ messages: Array<{ role: string; content: Array<{ type: string; text: string; cache_control?: unknown }> }> }> = [];
	const server = createServer(async (request, response) => {
		const pieces: Buffer[] = [];
		for await (const piece of request) pieces.push(piece);
		payloads.push(JSON.parse(Buffer.concat(pieces).toString()));
		sendAnthropicText(response, "42 [片段 1]");
	});
	t.after(() => { server.closeAllConnections(); server.close(); });
	await new Promise<void>((resolve) => server.listen(0, "127.0.0.1", resolve));
	const address = server.address();
	assert.ok(address && typeof address !== "string");
	const config = fakeConfig(dir);
	config.thinkingLevel = "off";
	config.adminUserids = ["u1"];
	await writeFile(config.modelsJsonPath, JSON.stringify({ providers: { anthropic: {
		baseUrl: `http://127.0.0.1:${address.port}`, apiKey: "local-test-credential",
	} } }));
	const runtime = await createBotRuntime(config, "local-test-credential");
	assert.match(runtime.model.baseUrl, /127\.0\.0\.1/);
	const inbox = createAttachmentInbox(config, runtime, {
		notify: async () => {},
		fetchOptions: {
			resolveHost: async () => [{ address: "93.184.216.34", family: 4 }],
			fetchImpl: async () => new Response("# 报告\nFOOBAR 42", { headers: { "content-disposition": 'attachment; filename="report.md"' } }),
		},
	});
	t.after(() => inbox.close());
	const meta = { chatKey: "test:u:u1", fromUserid: "u1", isGroup: false };
	await inbox.receive(meta, { url: "https://example.com/report.md" });
	await inbox.waitForIdle();
	for (const question of ["FOOBAR 是多少？", "请给出 FOOBAR 的值。"]) {
		assert.match(await inbox.handleText(meta, question) ?? "", /42 \[片段 1\]/);
	}
	assert.equal(payloads.length, 2);
	const [first, second] = payloads.map(({ messages }) => messages.find(({ role }) => role === "user")?.content);
	assert.ok(first && second);
	assert.ok(first[0].cache_control);
	assert.deepEqual(first[0], second[0]);
	assert.match(first[0].text, /FOOBAR 42/);
	assert.notEqual(first[1].text, second[1].text);
	assert.equal(first[1].cache_control, undefined);
});

test("企微定时工作的试跑和正式推送共用只读 Pi SDK 任务", async (t) => {
	const dir = await mkdtemp(path.join(tmpdir(), "mpb-wecom-schedule-"));
	t.after(() => rm(dir, { recursive: true, force: true }));
	const payloads: Array<{ messages: unknown; tools: Array<{ name: string }> }> = [];
	const server = createServer(async (request, response) => {
		const pieces: Buffer[] = [];
		for await (const piece of request) pieces.push(piece);
		const payload = JSON.parse(Buffer.concat(pieces).toString());
		payloads.push(payload);
		const news = JSON.stringify(payload.messages).includes("BBC新闻");
		const text = news ? [
			"三段中英对照精读（词汇、短语、句子联想）",
			"## 新闻 1",
			"English: LOCAL_NEWS is the top story in the city today.",
			"中文：本地新闻是今天市里的头条。",
			"词汇：local（形容词，当地的）",
			"短语：top story（头条新闻）",
			"句子联想：The local news covers the city every morning.",
			"## 新闻 2",
			"English: The forecast team publishes a new bulletin each day.",
			"中文：预报团队每天发布新的简报。",
			"词汇：bulletin（名词，简报）",
			"短语：publish a bulletin（发布简报）",
			"句子联想：A short bulletin keeps readers informed.",
			"## 新闻 3",
			"English: Readers can study one phrase from each story.",
			"中文：读者可以从每条新闻中学习一个短语。",
			"词汇：phrase（名词，短语）",
			"短语：study from stories（从新闻中学习）",
			"句子联想：Studying one phrase a day builds vocabulary.",
		].join("\n") : [
			"深圳晴，气温 26°C",
			"城市：深圳",
			"日期：2026-06-10",
			"气温：26 °C",
			"来源：https://api.open-meteo.com/v1/forecast?latitude=22.5&longitude=114.1",
		].join("\n");
		response.writeHead(200, { "content-type": "text/event-stream" });
		for (const event of [
			{ type: "message_start", message: { id: "msg_test", type: "message", role: "assistant", model: "claude-haiku-4-5", content: [], usage: { input_tokens: 123, output_tokens: 0 } } },
			{ type: "content_block_start", index: 0, content_block: { type: "text", text: "" } },
			{ type: "content_block_delta", index: 0, delta: { type: "text_delta", text } },
			{ type: "content_block_stop", index: 0 },
			{ type: "message_delta", delta: { stop_reason: "end_turn" }, usage: { output_tokens: 10 } },
			{ type: "message_stop" },
		]) response.write(`event: ${event.type}\ndata: ${JSON.stringify(event)}\n\n`);
		response.end();
	});
	t.after(() => { server.closeAllConnections(); server.close(); });
	await new Promise<void>((resolve) => server.listen(0, "127.0.0.1", resolve));
	const address = server.address();
	assert.ok(address && typeof address !== "string");
	const config = fakeConfig(dir);
	config.thinkingLevel = "off";
	await writeFile(config.modelsJsonPath, JSON.stringify({ providers: { anthropic: {
		baseUrl: `http://127.0.0.1:${address.port}`, apiKey: "workflow-test",
	} } }));
	const runtime = await createBotRuntime(config, "workflow-test");
	assert.match(runtime.model.baseUrl, /127\.0\.0\.1/);
	const { client, transport } = setup();
	const urls: string[] = [];
	let now = Date.parse("2026-06-10T05:00:00+08:00");
	const workflows = new WorkflowScheduler({
		stateDir: dir, botId: "bot1", timezone: "Asia/Shanghai", now: () => now,
		isAllowed: (meta) => !meta.isGroup && meta.fromUserid === "u1",
		notify: (owner, output) => client.pushMarkdown(owner, output),
		run: createWorkflowRunner(config, runtime, {
			resolveHost: async () => [{ address: "93.184.216.34" }],
			fetchImpl: async (url) => {
				urls.push(String(url));
				return String(url).includes("bbci.co.uk")
					? new Response("<rss><channel><item><title>LOCAL_NEWS</title></item></channel></rss>", { headers: { "content-type": "application/rss+xml" } })
					: Response.json({ current: { temperature_2m: 26, weather_code: 0 } });
			},
		}),
	});
	t.after(async () => { await workflows.close(); client.stop(); });
	client.start(async (message) => (await workflows.handleText(message, message.text)) ?? "普通会话");
	let seq = 0;
	const say = async (content: string) => {
		const count = transport.replies.length;
		transport.emit("message.text", { body: { ...frame(`workflow-${++seq}`).body, text: { content } } });
		await waitForWecom(() => transport.replies.length > count);
		return transport.replies.at(-1)?.content ?? "";
	};
	for (const [task, hour] of [
		["定时每天7点，查询深圳天气情况", "07:00"],
		["定时每天6点，查询BBC新闻，整理3段中英对照学习资料，包括词汇和短语，句子联想。", "06:00"],
	]) {
		assert.ok((await say(task)).includes(hour));
		assert.match(await say("/schedule test"), /试跑中/);
		await workflows.waitForIdle();
		assert.match(await say("/schedule enable"), /已启用/);
	}
	for (const hour of ["06", "07"]) {
		now = Date.parse(`2026-06-10T${hour}:00:00+08:00`);
		await workflows.tick();
	}
	assert.equal(urls.length, 4);
	assert.match(urls[2], /^https:\/\/feeds\.bbci\.co\.uk/);
	assert.match(urls[3], /^https:\/\/api\.open-meteo\.com/);
	assert.equal(payloads.length, 4);
	assert.ok(payloads.every(({ tools }) => tools.length === 1 && tools[0].name === "fetch_url"));
	assert.match(JSON.stringify(payloads[2].messages), /中英对照.*词汇和短语.*句子联想.*LOCAL_NEWS/);
	assert.match(JSON.stringify(payloads[3].messages), /temperature_2m/);
	assert.deepEqual(transport.pushes.map(({ chatid }) => chatid), ["u1", "u1", "u1", "u1"]);
	const outputs = transport.pushes.map(({ body }) => (body.markdown as { content: string }).content);
	assert.match(outputs[2], /三段中英对照精读/);
	assert.match(outputs[3], /深圳晴，气温 26°C/);
	assert.doesNotMatch(outputs[2] + outputs[3], /\/approve|\/schedule enable/);
});

test("企微大附件通过事件进站，原会话收到就绪、带证据问答和全文总结", async (t) => {
	const dir = await mkdtemp(path.join(tmpdir(), "mpb-wecom-doc-e2e-"));
	t.after(() => rm(dir, { recursive: true, force: true }));
	const config = fakeConfig(dir);
	config.adminUserids = ["u1"];
	const runtime = await createBotRuntime(config, "no-network-test");
	const { client, transport } = setup();
	const source = `# 开头\n${"其他背景信息。\n".repeat(4_000)}# 末章\n验收代码 TAILMARKER，金额 188 元。\n`;
	const prompts: Array<{ prompt: string; stablePrefix?: string }> = [];
	const aesKey = Buffer.alloc(32, 3);
	const encrypted = encryptWeComAttachment(Buffer.from(source), aesKey);
	const inbox = createAttachmentInbox(config, runtime, {
		notify: ({ fromUserid }, text) => client.pushMarkdown(fromUserid, text),
		fetchOptions: {
			resolveHost: async () => [{ address: "93.184.216.34", family: 4 }],
			fetchImpl: async () => new Response(encrypted, { headers: { "content-disposition": 'attachment; filename="report.md"' } }),
		},
		ask: async (prompt, { stablePrefix }) => {
			prompts.push({ prompt, stablePrefix });
			if (stablePrefix) return "188 元 [末章]";
			return prompt.includes("TAILMARKER") ? "TAILMARKER 188 元" : "提取背景信息";
		},
	});
	client.start(async (message) => (await inbox.handleText(message, message.text)) ?? "普通会话",
		(message, attachment) => inbox.receive(message, attachment));
	t.after(async () => { client.stop(); await inbox.close(); });
	const pushText = () => transport.pushes.map(({ body }) => (body.markdown as { content: string }).content).join("\n");
	const say = (msgid: string, content: string) => transport.emit("message.text", { body: { ...frame(msgid).body, text: { content } } });
	transport.emit("message.file", { body: { ...frame("doc-e2e").body, msgtype: "file", file: {
		url: "https://example.com/download", aeskey: aesKey.toString("base64"),
	} } });
	await waitForWecom(() => transport.replies.some(({ content }) => content.includes("正在后台下载")));
	await waitForWecom(() => pushText().includes("已收到附件"));
	assert.match(pushText(), /report\.md/);
	assert.doesNotMatch(pushText(), /转为 Markdown/);
	assert.ok(transport.pushes.every(({ chatid }) => chatid === "u1"));
	say("doc-question", "验收代码 TAILMARKER 的金额是多少？");
	await waitForWecom(() => transport.replies.some(({ content }) => content.includes("188 元")));
	assert.match(prompts[0]?.stablePrefix ?? "", /开头.*末章.*TAILMARKER/s);
	assert.match(prompts[0]?.prompt ?? "", /用户问题.*金额是多少/s);
	assert.ok(Buffer.byteLength(prompts[0]?.stablePrefix ?? "") + Buffer.byteLength(prompts[0]?.prompt ?? "") <= 8_000);
	say("doc-summary", "2");
	await waitForWecom(() => transport.replies.some(({ content }) => content.includes("正在后台总结")));
	await waitForWecom(() => pushText().includes("总结覆盖"));
	assert.match(pushText(), /TAILMARKER 188 元.*总结覆盖：已提取 ([1-9]\d*)\/\1 个片段/s);
	say("doc-archive", "4");
	await waitForWecom(() => transport.replies.some(({ content }) => content.includes("已保存到知识库")));
	assert.equal(await readFile(path.join(dir, "obsidian", "report.md"), "utf8"), source);
});

test("企微加密图片支持管理员单聊的后续提问和图文消息，Pi SDK 向模型发送图片且不带工具", async (t) => {
	const dir = await mkdtemp(path.join(tmpdir(), "mpb-wecom-image-e2e-"));
	t.after(() => rm(dir, { recursive: true, force: true }));
	const payloads: Array<{
		messages: Array<{ role: string; content: Array<{ type: string; text?: string; source?: unknown }> }>;
		tools?: unknown[];
	}> = [];
	const server = createServer(async (request, response) => {
		const pieces: Buffer[] = [];
		for await (const piece of request) pieces.push(piece);
		payloads.push(JSON.parse(Buffer.concat(pieces).toString()));
		sendAnthropicText(response, `图片答复 ${payloads.length}`);
	});
	t.after(() => { server.closeAllConnections(); server.close(); });
	await new Promise<void>((resolve) => server.listen(0, "127.0.0.1", resolve));
	const address = server.address();
	assert.ok(address && typeof address !== "string");
	const config = fakeConfig(dir);
	config.thinkingLevel = "off";
	config.adminUserids = ["u1"];
	await writeFile(config.modelsJsonPath, JSON.stringify({ providers: { anthropic: {
		baseUrl: `http://127.0.0.1:${address.port}`, apiKey: "local-test-credential",
	} } }));
	const runtime = await createBotRuntime(config, "local-test-credential");
	assert.match(runtime.model.baseUrl, /127\.0\.0\.1/);
	assert.ok(runtime.model.input.includes("image"));

	const { client, transport } = setup();
	// A valid 2x2 PNG, sent without a filename, extension or image Content-Type.
	const png = "iVBORw0KGgoAAAANSUhEUgAAAAIAAAACCAIAAAD91JpzAAAAEElEQVR4nGP4z8AARAwQCgAf7gP9i18U1AAAAABJRU5ErkJggg==";
	const aesKey = Buffer.alloc(32, 11);
	const encrypted = encryptWeComAttachment(Buffer.from(png, "base64"), aesKey);
	const image = { url: "https://example.com/download", aeskey: aesKey.toString("base64") };
	let downloads = 0;
	const inbox = createAttachmentInbox(config, runtime, {
		notify: ({ fromUserid }, text) => client.pushMarkdown(fromUserid, text),
		fetchOptions: {
			resolveHost: async () => [{ address: "93.184.216.34", family: 4 }],
			fetchImpl: async () => { downloads++; return new Response(encrypted); },
		},
	});
	client.start(async (message) => (await inbox.handleText(message, message.text)) ?? "普通会话",
		(message, attachment) => inbox.receive(message, attachment));
	t.after(async () => { client.stop(); await inbox.close(); });
	const reply = (msgid: string) => transport.replies.find(({ frame, finish }) => (
		finish && (frame as { body: { msgid: string } }).body.msgid === msgid
	))?.content;
	const pushText = () => transport.pushes.map(({ body }) => (body.markdown as { content: string }).content).join("\n");
	const sendMixed = (msgid: string, items: unknown[]) => transport.emit("message.mixed", {
		body: { ...frame(msgid).body, msgtype: "mixed", mixed: { msg_item: items } },
	});

	transport.emit("message.image", { body: { ...frame("group-image", "group", "team").body, msgtype: "image", image } });
	transport.emit("message.image", { body: { ...frame("member-image").body, from: { userid: "member" }, msgtype: "image", image } });
	await waitForWecom(() => !!reply("group-image") && !!reply("member-image"));
	assert.match(reply("group-image")!, /管理员单聊/);
	assert.match(reply("member-image")!, /管理员单聊/);
	assert.equal(downloads, 0);
	assert.deepEqual(transport.pushes, []);

	const direct = { body: { ...frame("direct-image").body, msgtype: "image", image } };
	transport.emit("message.image", direct);
	transport.emit("message.image", direct);
	await waitForWecom(() => !!reply("direct-image") && pushText().includes("已收到图片"));
	await inbox.waitForIdle();
	assert.match(reply("direct-image")!, /后台下载.*任务/s);
	assert.match(pushText(), /(?:提取|识别).*文字/s);
	assert.match(pushText(), /总结.*提问.*取消/s);
	assert.equal(downloads, 1);
	assert.equal(payloads.length, 0);

	transport.emit("message.text", { body: { ...frame("image-question").body, text: { content: "图片的主要颜色是什么？" } } });
	await waitForWecom(() => reply("image-question")?.includes("图片答复 1") === true);

	const imageItem = { msgtype: "image", image };
	sendMixed("many-images", [imageItem, imageItem]);
	await waitForWecom(() => !!reply("many-images"));
	assert.match(reply("many-images")!, /一张|单张|逐张|分别/);
	assert.equal(downloads, 1);
	sendMixed("captioned-image", [
		{ msgtype: "text", text: { content: "请看这张图片。" } },
		imageItem,
		{ msgtype: "text", text: { content: "有几个像素？" } },
	]);
	await waitForWecom(() => pushText().includes("图片答复 2"));
	assert.equal(downloads, 2);
	assert.ok(transport.pushes.every(({ chatid }) => chatid === "u1"));

	assert.equal(payloads.length, 2);
	for (const { messages, tools } of payloads) {
		assert.equal(tools?.length ?? 0, 0);
		const user = messages.find(({ role }) => role === "user");
		// cache_control 缓存断点是既有设计（证据前缀可复用）——比较时剥离再断言图片块形态
		assert.deepEqual(user?.content.filter(({ type }) => type === "image").map(({ source }) => ({ type: "image", source })), [
			{ type: "image", source: { type: "base64", media_type: "image/png", data: png } },
		]);
	}
	const userText = (index: number) => payloads[index].messages.find(({ role }) => role === "user")?.content[0].text ?? "";
	assert.match(userText(0), /图片的主要颜色是什么/);
	assert.match(userText(1), /请看这张图片.*有几个像素/s);
});

async function waitForWecom(done: () => boolean): Promise<void> {
	const deadline = Date.now() + 5_000;
	while (!done() && Date.now() < deadline) await flush();
	assert.ok(done(), "企微回复或通知未在预期时间内到达");
}

test("reply and proactive messages respect byte limit and preserve Unicode", async () => {
	const { transport, client } = setup();
	const text = "中🙂".repeat(5000);
	await client.replyText(frame(), text);
	assert.equal(transport.replies.map((r) => r.content).join(""), text);
	assert.ok(new Set(transport.replies.map((r) => r.id)).size > 1);
	for (const r of transport.replies) {
		assert.equal(r.finish, true);
		assert.ok(Buffer.byteLength(r.content) <= STREAM_CHUNK_BYTES);
	}
	await client.pushMarkdown("g1", text);
	assert.equal(transport.pushes.map((p) => (p.body.markdown as { content: string }).content).join(""), text);
	assert.ok(transport.pushes.every((p) => p.chatid === "g1" && p.body.msgtype === "markdown"));
});

test("post-reply restart waits for the last WeCom frame to settle", async () => {
	const { client, transport } = setup();
	let finishReply!: () => void;
	const lastFrame = new Promise<void>((resolve) => { finishReply = resolve; });
	const reply = transport.replyStream.bind(transport);
	transport.replyStream = async (...args) => {
		await reply(...args);
		if (transport.replies.length === 2) await lastFrame;
	};
	let restarted = false;
	client.start(async (message) => {
		message.afterReply(() => { restarted = true; });
		return "a".repeat(STREAM_CHUNK_BYTES + 1);
	});
	transport.emit("message.text", frame());
	await flush();
	assert.equal(transport.replies.length, 2);
	assert.equal(restarted, false);
	finishReply();
	await flush();
	assert.equal(restarted, true);
	client.stop();
});

test("handler failure replies with fallback and enter-chat sends welcome", async () => {
	const { transport, client } = setup();
	client.start(async () => { throw new Error("fake turn failure"); });
	transport.emit("message.text", frame());
	transport.emit("event.enter_chat", frame());
	await flush();
	assert.match(transport.replies[0].content, /出错/);
	assert.equal(transport.welcomes.length, 1);
	client.stop();
});

test("进度提示与最终答复共用一条流式气泡（同一 streamId，提示 finish=false）", async () => {
	const { transport, client } = setup();
	client.start(async (m) => {
		m.onProgress?.("🤔 思考中…");
		m.onProgress?.("🔍 检索中…");
		return "最终答复";
	});
	transport.emit("message.text", frame());
	await flush();
	assert.equal(transport.replies.length, 3);
	assert.deepEqual(transport.replies.map((r) => r.content), ["🤔 思考中…", "🔍 检索中…", "最终答复"]);
	assert.equal(transport.replies[0].finish, false, "进度提示不结束流");
	assert.equal(transport.replies[2].finish, true, "最终答复结束流");
	assert.equal(new Set(transport.replies.map((r) => r.id)).size, 1, "同一条气泡覆写内容");
	client.stop();
});

test("transient close allows SDK reconnection; only terminal errors or kick exit", () => {
	const { transport, client, fatals } = setup();
	client.start(async () => "ok");
	transport.emit("disconnected", "code: 1006");
	transport.emit("error", new Error("temporary"));
	assert.equal(fatals(), 0);
	transport.emit("error", { code: "WS_RECONNECT_EXHAUSTED" });
	transport.emit("error", { code: "WS_AUTH_FAILURE_EXHAUSTED" });
	transport.emit("event.disconnected_event", {});
	assert.equal(fatals(), 3);
	client.stop();
});

test("UTF8 chunking handles boundaries and rejects limits that cannot advance", () => {
	assert.deepEqual(chunkUtf8("short", 20480), ["short"]);
	const text = "中文🙂文本";
	const chunks = chunkUtf8(text, 4);
	assert.equal(chunks.join(""), text);
	assert.ok(chunks.every((s) => Buffer.byteLength(s) <= 4 && !s.includes("�")));
	assert.throws(() => chunkUtf8("中", 1));
	assert.throws(() => chunkUtf8("a", 0));
});

// ---- 媒体投递透传（多模型自适应切换 2026-12）----

test("transport 缺 uploadMedia/sendMediaMessage → 明确报错不静默；具备时形状对齐（media_id / 参数透传）", async () => {
	const { client, transport } = setup();
	// fake transport 未声明两方法 → 明确报错（终端 fake 形态零破坏）
	await assert.rejects(client.uploadMedia(Buffer.from("x"), "image"), /不支持媒体上传/);
	await assert.rejects(client.sendMediaMessage("chat1", "image", "MEDIA_ID"), /不支持媒体消息/);

	// 具备方法的 transport：参数透传 + media_id 提取
	const uploads: Array<{ buffer: Buffer; options: { type: string; filename?: string } }> = [];
	const sends: Array<{ chatid: string; mediaType: string; mediaId: string }> = [];
	(transport as unknown as { uploadMedia: unknown }).uploadMedia = async (fileBuffer: Buffer, options: { type: string; filename?: string }) => {
		uploads.push({ buffer: fileBuffer, options });
		return { media_id: "MEDIA_ID_ABC" };
	};
	(transport as unknown as { sendMediaMessage: unknown }).sendMediaMessage = async (chatid: string, mediaType: string, mediaId: string) => {
		sends.push({ chatid, mediaType, mediaId });
	};
	const mediaId = await client.uploadMedia(Buffer.from("png-bytes"), "image", "pic.png");
	assert.equal(mediaId, "MEDIA_ID_ABC");
	assert.equal(uploads[0]!.buffer.toString(), "png-bytes");
	assert.deepEqual(uploads[0]!.options, { type: "image", filename: "pic.png" });
	await client.sendMediaMessage("chat-abc", "image", "MEDIA_ID_ABC");
	assert.deepEqual(sends, [{ chatid: "chat-abc", mediaType: "image", mediaId: "MEDIA_ID_ABC" }]);
});

test("uploadMedia fail-fast：缺 filename 拒（upload_media_init 必需，40058 根因）；响应缺 media_id 明确报错", async () => {
	const { client, transport } = setup();
	let called = 0;
	(transport as unknown as { uploadMedia: unknown }).uploadMedia = async () => {
		called += 1;
		return { media_id: "M" };
	};
	await assert.rejects(client.uploadMedia(Buffer.from("x"), "image"), /缺少 filename/);
	assert.equal(called, 0, "缺 filename 本地 fail-fast，不做注定失败的服务端往返");
	(transport as unknown as { uploadMedia: unknown }).uploadMedia = async () => ({});
	await assert.rejects(client.uploadMedia(Buffer.from("x"), "image", "pic.png"), /缺少 media_id/);
});

test("resolveDeliveryTarget：单聊 userid / 群聊 chatid / 非 chatKey 形态 undefined", () => {
	const { client } = setup();
	assert.equal(client.resolveDeliveryTarget("bot1:u:zhang"), "zhang");
	assert.equal(client.resolveDeliveryTarget("bot1:g:wr_demo_group"), "wr_demo_group");
	assert.equal(client.resolveDeliveryTarget("bot1:u:"), undefined, "空段 → undefined");
	assert.equal(client.resolveDeliveryTarget("terminal-plain-key"), undefined);
});
