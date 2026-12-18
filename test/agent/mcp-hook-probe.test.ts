/**
 * D3 运行时探针（B 批首里程碑；02 §8 R3，GATE2 留 DA 先行验证）。
 *
 * MCP 守卫（src/chat/mcp-assembly.ts）依赖 SDK 1.7.0 的运行时契约，本探针逐项实证：
 *
 * H1（block reason 模型可见性）✅ 成立（运行时验证）。
 *   pi-agent-core agent-loop.js `prepareToolCall`——`beforeResult?.block` 分支
 *   `createErrorToolResult(beforeResult.reason || "Tool execution was blocked")` 作为工具结果
 *   （isError: true）返回给模型。该函数同时服务模型直调与嵌套调用
 *   （runToolCall doc：「Tools that call other tools use this so the hooks apply to those calls too」），
 *   block reason 无条件成为模型可见工具结果。
 * H2（嵌套调用过钩子）✅ 成立（运行时验证嵌套管道；接线为源码实证）。
 *   agent-session.js `_beforeToolCall(context, parentId)` 为嵌套调用注入 parentToolCallId 并走同一
 *   emitToolCall 钩子；runner.createToolContext 提供 ctx.executeTool，id 形如 `<parent>/<n>`
 *   （types.d.ts ExtensionToolContext）。本探针以同一 runToolCall 管道复现该组合。
 * H3（D3 落地偏差，NEW 发现）⚠️ 事件处理器上下文没有 executeTool（运行时验证）。
 *   runner.js `emitToolCall`/`emitToolResult` 用 `createContext()`（无 executeTool），
 *   只有 `createToolContext()`（工具 execute 收到的 ExtensionToolContext）带 executeTool。
 *   → 02 §4.5 D3「审批回调经 ctx.executeTool 补执行」不可按字面实现；守卫改用 armed-retry
 *   （/approve 武装 HMAC 绑定 → 模型原样重发恰放行一次 → tool_result 结算），
 *   审批语义不变（批准前 0 执行 / 批准后恰 1 次 / 换参重放被 digest 拒）。
 * H4（会话生命周期契约）⚠️ session_start 仅由 `session.bindExtensions()` 触发（运行时验证）——
 *   不绑定的会话上 MCP 扩展永远不连接 server。→ createBotSession 在挂载 MCP 工厂时
 *   显式调用 bindExtensions({})（session.ts，A 的 discovery 路径不变）。
 */
import assert from "node:assert/strict";
import { mkdtempSync } from "node:fs";
import { tmpdir } from "node:os";
import path from "node:path";
import { test } from "node:test";
import type { AgentSession, InlineExtension } from "@earendil-works/pi-coding-agent";
// pi-agent-core 是 pi-coding-agent 的同源子包（SDK 的 agent 循环即此模块）；npm 平铺安装可解析。
// runToolCall = SDK 模型直调与嵌套调用共用的工具执行管道（agent-session 只换 hook 实现）。
import { runToolCall } from "@earendil-works/pi-agent-core";
import { createBotRuntime, createBotSession } from "../../src/agent/session.ts";
import { fakeConfig } from "../helpers.ts";

interface MinimalCtx {
	executeTool?: unknown;
}

test("D3 探针 H4+H3：真 SDK 会话——session_start 仅 bindExtensions 触发；事件上下文无 executeTool", async () => {
	const dir = mkdtempSync(path.join(tmpdir(), "mpb-d3-"));
	const config = fakeConfig(dir);
	const runtime = await createBotRuntime(config, "test-key-no-network");
	const seen: string[] = [];
	let captured: MinimalCtx | undefined;
	const probe: InlineExtension = ((pi: unknown) => {
		const api = pi as { on: (event: string, handler: (event: unknown, ctx: unknown) => void) => () => void };
		api.on("session_start", (_event: unknown, ctx: unknown) => {
			captured = ctx as MinimalCtx;
			seen.push("session_start");
		});
	}) as InlineExtension;
	const session = await createBotSession({ config, ...runtime, extensionFactories: [probe] }) as unknown as AgentSession & { bindExtensions: (b?: unknown) => Promise<void> };
	try {
		assert.ok(!captured, "bindExtensions 之前 session_start 不应触发（H4 前半）");
		await session.bindExtensions({});
		assert.deepEqual(seen, ["session_start"], "bindExtensions 后 session_start 恰触发一次（H4 后半）");
		// H3：事件处理器上下文没有 executeTool —— D3 的「审批回调经 ctx.executeTool 补执行」
		// 在 SDK 1.7.0 不可按字面实现（守卫改 armed-retry，见 src/chat/mcp-assembly.ts 头注）。
		assert.ok(captured, "上下文已捕获");
		assert.equal(typeof (captured as Record<string, unknown>).executeTool, "undefined", "事件处理器上下文不应携带 executeTool");
	} finally {
		await session.dispose();
	}
});

test("D3 探针 H1+H2：真 agent-loop runToolCall——block reason 成为工具结果；嵌套调用过钩子（id <parent>/<n>）", async () => {
	const hookCalls: string[] = [];
	const targetTool = {
		name: "probe_target",
		parameters: { type: "object", properties: {}, additionalProperties: true },
		execute: async () => ({ content: [{ type: "text", text: "TOOL_RAN" }] }),
	};
	// caller 工具：SDK 层（agent-session wrapper + runner.createToolContext）会给 execute 注入
	// 带 executeTool 的 ExtensionToolContext；探针按 agent-session.js:463 的同款接线以 runToolCall
	// 代理嵌套调用（parent 钩子 + <parent>/<n> id），验证嵌套调用过钩子的运行时行为。
	const callerTool = {
		name: "probe_caller",
		parameters: { type: "object", properties: {}, additionalProperties: true },
		execute: async () => {
			const outcome = await runNested("m2", "probe_target", {});
			const text = outcome.result?.content?.map((c) => (c as { text?: string }).text ?? "").join("") ?? "";
			return { content: [{ type: "text", text: `nested isError=${String(outcome.isError)} text=${text}` }] };
		},
	};
	const hooks = {
		// 守卫原型：block 目标工具并给 reason（H1）；caller 放行（H2 观察嵌套）。
		beforeToolCall: async (event: { toolCall: { name: string; id: string } }) => {
			hookCalls.push(`call:${event.toolCall.name}:${event.toolCall.id}`);
			if (event.toolCall.name === "probe_target") return { block: true, reason: "PROBE_BLOCK_REASON" };
			return undefined;
		},
		afterToolCall: async (event: { toolCall: { name: string } }) => {
			hookCalls.push(`result:${event.toolCall.name}`);
			return undefined;
		},
	};
	const pipelineOptions = (tools: unknown) => ({
		...hooks,
		tools: tools as never,
		assistantMessage: { role: "assistant", content: [] } as never,
		context: { tools } as never,
	});
	const runNested = (parentId: string, name: string, args: unknown) =>
		runToolCall({ type: "toolCall", id: `${parentId}/0`, name, arguments: args } as never, pipelineOptions([targetTool, callerTool]));
	// H1：block 后工具结果文本 = block reason（模型可见），isError=true，工具本体 0 执行。
	const blocked = await runToolCall({ type: "toolCall", id: "m1", name: "probe_target", arguments: {} } as never, pipelineOptions([targetTool]));
	const blockedText = blocked.result?.content?.map((c) => (c as { text?: string }).text ?? "").join("") ?? "";
	assert.equal(blocked.isError, true);
	assert.ok(blockedText.includes("PROBE_BLOCK_REASON"), `block reason 应进工具结果，实际：${blockedText}`);
	assert.ok(!hookCalls.includes("result:probe_target"), "被 block 的调用不应执行（无 tool_result 钩子）");
	// H2：嵌套调用（AgentSession 注入的 executeTool → 同一 runToolCall 管道）过钩子，id=<parent>/<n>，
	// block reason 原样回到嵌套结果（createErrorToolResult 无条件成为模型可见文本）。
	const nested = await runToolCall({ type: "toolCall", id: "m2", name: "probe_caller", arguments: {} } as never, pipelineOptions([targetTool, callerTool]));
	const nestedText = nested.result?.content?.map((c) => (c as { text?: string }).text ?? "").join("") ?? "";
	assert.ok(hookCalls.includes("call:probe_target:m2/0"), `嵌套调用应过 tool_call 钩子且 id=<parent>/<n>，实际：${hookCalls.join(",")}`);
	assert.ok(nestedText.includes("PROBE_BLOCK_REASON"), `嵌套 block reason 应回传 caller，实际：${nestedText}`);
});
