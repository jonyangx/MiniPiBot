import assert from "node:assert/strict";
import { setImmediate as flush } from "node:timers/promises";
import { test } from "node:test";
import { FakeWeComTransport } from "../fixtures/wecom-transport.ts";
import { WeComBotClient } from "../../src/channel/wecom.ts";

/**
 * BRD-047 src/ 健壮性组（F40 / F42）：企微通道送达兜底与日志可见性回归。
 */

function setup() {
	const transport = new FakeWeComTransport();
	let sequence = 0;
	const client = new WeComBotClient({ botId: "bot1", secret: "test", transport,
		generateReqId: () => `stream-${sequence++}`, onFatal: () => {} });
	return { transport, client };
}

function frame(msgid = "m1", chattype = "single", chatid?: string) {
	return { headers: { req_id: msgid }, body: { msgid, msgtype: "text", chattype, chatid,
		from: { userid: "u1" }, text: { content: "你好" } } };
}

function captureConsoleWarn(): { warnings: string[]; restore: () => void } {
	const warnings: string[] = [];
	const original = console.warn;
	console.warn = (...args: unknown[]) => { warnings.push(args.map(String).join(" ")); };
	return { warnings, restore: () => { console.warn = original; } };
}

test("F42：附件处理器异常必须留 warn 日志——不再零痕迹吞掉（评审 F42）", async () => {
	const { transport, client } = setup();
	client.start(async () => "ok", async () => { throw new Error("附件链路下载炸了"); });
	const { warnings, restore } = captureConsoleWarn();
	try {
		transport.emit("message.file", { body: { ...frame("file-f42").body, msgtype: "file", file: {
			url: "https://example.com/download", aeskey: "key",
		} } });
		await flush();
	} finally {
		restore();
	}
	assert.match(transport.replies.at(-1)?.content ?? "", /附件处理失败/, "用户侧固定文案语义不变");
	assert.ok(
		warnings.some((w) => w.includes("attachment handle failed")),
		`附件链路故障零日志（评审 F42：链路故障无法定位）；实际捕获：${JSON.stringify(warnings)}`,
	);
	client.stop();
});

test("F40：群聊流式气泡到期——最终答复降级 sendMessage(chatid)，不再静默丢失（评审 F40）", async () => {
	const { transport, client } = setup();
	// 企微流式气泡 10 分钟硬限：到期后 replyStream 抛 expired（群聊 canPushFallback=false，
	// 8 分钟单聊降级守卫 checkExpired 恒 false，最终答复在 finish 分支 throw 后仅记日志）。
	transport.replyStream = async () => { throw new Error("Stream message update expired"); };
	client.start(async () => "群聊最终答复");
	transport.emit("message.text", frame("g-f40", "group", "wr_demo_group"));
	await flush();
	assert.deepEqual(
		transport.pushes.map(({ chatid }) => chatid),
		["wr_demo_group"],
		"群聊到期降级必须 sendMessage(chatid) 补发最终答复（超窗静默丢失即本缺陷）",
	);
	assert.match(
		(transport.pushes[0]?.body.markdown as { content: string } | undefined)?.content ?? "",
		/群聊最终答复/,
	);
	client.stop();
});

test("F40：单聊到期降级寻址不变（pushMarkdown → fromUserid），群聊非到期错误仍不降级", async () => {
	const { transport, client } = setup();
	let calls = 0;
	transport.replyStream = async () => {
		calls++;
		throw new Error(calls === 1 ? "Stream message update expired" : "socket boom");
	};
	client.start(async () => "答复");
	// 单聊：finish 分支 expired → 既有 pushMarkdown(fromUserid) 兜底（本修复不得改变寻址）。
	transport.emit("message.text", frame("s-f40"));
	await flush();
	assert.deepEqual(transport.pushes.map(({ chatid }) => chatid), ["u1"], "单聊降级仍寻址 fromUserid");
	client.stop();

	// 群聊：非到期送达错误不降级（保持「送达失败不重跑本轮」既有语义）。
	const { transport: transport2, client: client2 } = setup();
	transport2.replyStream = async () => { throw new Error("socket boom"); };
	client2.start(async () => "答复");
	transport2.emit("message.text", frame("g-f40-plain", "group", "wr_demo_group"));
	await flush();
	assert.deepEqual(transport2.pushes, [], "非到期错误不触发群聊降级（行为恒收紧不扩面）");
	client2.stop();
});
