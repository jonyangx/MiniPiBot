import assert from "node:assert/strict";
import { EventEmitter } from "node:events";
import { setImmediate as flush } from "node:timers/promises";
import { test } from "node:test";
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
	assert.deepEqual(transport.replies.map(({ content }) => content), ["请确认附件操作"]);
	client.stop();
});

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
