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
