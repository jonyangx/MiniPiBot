import assert from "node:assert/strict";
import type { ToolDefinition } from "@earendil-works/pi-coding-agent";
import { test } from "node:test";
import { breakerReply, TurnToolBreaker } from "../../src/agent/tool-breaker.ts";

/** 简单透传工具（execute 签名宽松化调用，见 e2e 同款 cast 模式）。 */
function fakeTool(name: string): ToolDefinition {
	return {
		name,
		label: name,
		description: name,
		parameters: { type: "object", properties: {} } as never,
		execute: async () => ({ content: [{ type: "text" as const, text: `ok:${name}` }], details: undefined }),
	} satisfies ToolDefinition;
}

/** 测试用宽松 execute 签名（同 e2e.test.ts 的 cast 模式，调用后返回文本结构）。 */
type LooseResult = { content: Array<{ type: string; text: string }> };
const call = (tool: ToolDefinition): Promise<LooseResult> =>
	(tool.execute as unknown as () => Promise<LooseResult>)();
const text = (r: LooseResult): string => r.content[0]?.text ?? "";

test("TurnToolBreaker: 前 limit 次透传原结果，第 limit+1 次返回熔断引导", async () => {
	const breaker = new TurnToolBreaker(3);
	const [tool] = breaker.wrap([fakeTool("t")]);
	for (let i = 0; i < 3; i++) assert.equal(text(await call(tool)), "ok:t", `第 ${i + 1} 次应透传`);
	const tripped = await call(tool);
	assert.match(text(tripped), /t 本轮已调用 3 次/);
	assert.match(text(tripped), /无可用工具/);
	assert.match(text(tripped), /直接用文字回复/);
	// 熔断后继续调用：仍返回引导信息（不执行底层工具）。
	assert.match(text(await call(tool)), /t 本轮已调用 3 次/);
});

test("TurnToolBreaker: 不同工具独立计数，互不影响", async () => {
	const breaker = new TurnToolBreaker(2);
	const [a, b] = breaker.wrap([fakeTool("a"), fakeTool("b")]);
	assert.equal(text(await call(a)), "ok:a");
	assert.equal(text(await call(a)), "ok:a");
	assert.match(text(await call(a)), /a 本轮已调用 2 次/); // a 熔断
	assert.equal(text(await call(b)), "ok:b"); // b 不受影响
	assert.equal(text(await call(b)), "ok:b");
	assert.match(text(await call(b)), /b 本轮已调用 2 次/); // b 自己的计数到顶
});

test("TurnToolBreaker: reset 后恢复透传（单轮语义）", async () => {
	const breaker = new TurnToolBreaker(2);
	const [tool] = breaker.wrap([fakeTool("t")]);
	assert.equal(text(await call(tool)), "ok:t");
	assert.equal(text(await call(tool)), "ok:t");
	assert.match(text(await call(tool)), /已调用 2 次/);
	breaker.reset(); // 新一轮
	assert.equal(text(await call(tool)), "ok:t");
	assert.equal(text(await call(tool)), "ok:t");
	assert.match(text(await call(tool)), /已调用 2 次/);
});

test("breakerReply: 包含工具名、阈值与引导语义", () => {
	const reply = breakerReply("run_whitelisted_command", 20);
	assert.ok(reply.includes("run_whitelisted_command"));
	assert.ok(reply.includes("20"));
	assert.ok(reply.includes("无可用工具"));
	assert.ok(reply.includes("直接用文字回复"));
});
