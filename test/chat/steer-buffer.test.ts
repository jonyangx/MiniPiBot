import assert from "node:assert/strict";
import { test } from "node:test";
import { STEER_MAX_CHARS, SteerBuffer } from "../../src/chat/steer-buffer.ts";

test("SteerBuffer: 有界 FIFO、一次消费即出队、chatKey 隔离与清理", () => {
	const buffer = new SteerBuffer();
	// 空态：消费 undefined、pending 0（049 纪律：空态也是确定性行为）。
	assert.equal(buffer.consume("bot:u:alice"), undefined);
	assert.equal(buffer.pending("bot:u:alice"), 0);
	// 空文本与超长拒（可读原因，不入槽）。
	assert.equal(buffer.push("bot:u:alice", "   ").ok, false);
	const tooLong = buffer.push("bot:u:alice", "字".repeat(STEER_MAX_CHARS + 1));
	assert.equal(tooLong.ok, false);
	assert.match(tooLong.reason ?? "", /过长/);
	assert.equal(buffer.pending("bot:u:alice"), 0);
	// 每 chatKey 有界 FIFO（上限 3）。
	for (const text of ["一", "二", "三"]) assert.equal(buffer.push("bot:u:alice", text).ok, true);
	const full = buffer.push("bot:u:alice", "四");
	assert.equal(full.ok, false);
	assert.match(full.reason ?? "", /已满/);
	// chatKey 隔离：其他主体零数据。
	assert.equal(buffer.pending("bot:u:bob"), 0);
	assert.equal(buffer.consume("bot:u:bob"), undefined);
	// FIFO 消费顺序；一次消费即出队。
	assert.equal(buffer.consume("bot:u:alice"), "一");
	assert.equal(buffer.consume("bot:u:alice"), "二");
	assert.equal(buffer.pending("bot:u:alice"), 1);
	// drain 余量并清空（结束/取消/停止联动）。
	assert.deepEqual(buffer.drain("bot:u:alice"), ["三"]);
	assert.equal(buffer.pending("bot:u:alice"), 0);
	assert.deepEqual(buffer.drain("bot:u:alice"), []);
	// clearAll 全清（/clear 联动）。
	buffer.push("bot:u:a", "x");
	buffer.push("bot:u:b", "y");
	buffer.clearAll();
	assert.equal(buffer.pending("bot:u:a"), 0);
	assert.equal(buffer.pending("bot:u:b"), 0);
});
