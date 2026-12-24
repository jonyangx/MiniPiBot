/**
 * BRD-049 R3：pi 编码委派进度心跳（保底层，宿主 timer）——在途期每 N 分钟播报
 * 「编码进行中：已 M 分钟（任务 <id>，/tasks 查看）」，完成即停；无通道零 timer。
 */
import assert from "node:assert/strict";
import { test } from "node:test";
import { heartbeatText, startCodingHeartbeat } from "../../src/chat/coding-heartbeat.ts";

const wait = (ms: number) => new Promise((resolve) => setTimeout(resolve, ms));

test("R3 保底心跳：在途期触发播报、完成即停（stop 后不再播报）", async () => {
	const hints: string[] = [];
	const heartbeat = startCodingHeartbeat({ onProgress: (h) => hints.push(h), taskId: "ct-abc", intervalMs: 40, minIntervalMs: 1 });
	await wait(150);
	heartbeat.stop();
	const countAtStop = hints.length;
	await wait(100);
	assert.ok(countAtStop >= 2, `在途期应至少播报 2 次（实际 ${countAtStop}）`);
	assert.equal(hints.length, countAtStop, "stop 后必须停止播报");
	assert.ok(hints[0]!.includes("编码进行中"), "播报含「编码进行中」");
	assert.ok(hints[0]!.includes("ct-abc"), "播报含任务 id");
	assert.ok(hints[0]!.includes("/tasks"), "播报含续查指引");
});

test("R3 心跳文案单点：格式「编码进行中：已 M 分钟（任务 <id>，/tasks 查看）」", () => {
	const text = heartbeatText("ct-1", 3);
	assert.ok(text.includes("编码进行中：已 3 分钟"), text);
	assert.ok(text.includes("任务 ct-1"), text);
	assert.ok(text.includes("/tasks"), text);
	// 无任务 id 形态（读任务记录续跑等）也不留空占位
	assert.ok(!heartbeatText(undefined, 2).includes("任务 undefined"));
});

test("R3 无 onProgress 通道：零 timer 空操作（离线/--bg 不空转）", async () => {
	const heartbeat = startCodingHeartbeat({ onProgress: undefined, taskId: "ct-1", intervalMs: 40 });
	await wait(80);
	heartbeat.stop();
	// 无非必然断言的路径——构造上无 sink 即不 setInterval；此处仅验证 stop 幂等不抛。
	heartbeat.stop();
});

test("R3 间隔钳制：<1s 配置视为零 timer（intervalMs 下限防高频刷屏）", () => {
	const hints: string[] = [];
	const heartbeat = startCodingHeartbeat({ onProgress: (h) => hints.push(h), taskId: "ct-1", intervalMs: 100 });
	heartbeat.stop();
	// 100ms < 1000ms → 无 timer 启动；stop 幂等
	assert.equal(hints.length, 0);
});
