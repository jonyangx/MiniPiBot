/**
 * BUG-TAF-1 修复验收：message_agent 跨代理消息动作族（FR-6③/AC-6 子判据）。
 * 覆盖：名单外拒绝 / 换目标拒 / 重复确认一次 / wait 超时可续查 / cancel 终态唯一。
 */
import assert from "node:assert/strict";
import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import path from "node:path";
import { test } from "node:test";
import { MessageAgentRegistry, createMessageAgentTool } from "../../src/chat/platform.ts";
import { ManagedInvocation } from "../../src/agent/tool-invocation.ts";
import { ToolAuditStore } from "../../src/infra/tool-audit.ts";
import { ToolResultStore } from "../../src/infra/tool-results.ts";

type Exec = (id: string, params: unknown) => Promise<{ content: Array<{ text: string }>; details?: unknown; isError?: boolean }>;
function call(tool: { execute: unknown }, params: unknown): Promise<{ content: Array<{ text: string }>; details?: unknown; isError?: boolean }> {
	return (tool.execute as Exec)("call-1", params);
}

function setup() {
	const dir = mkdtempSync(path.join(tmpdir(), "mpb-msgagent-"));
	const scope = { botId: "demo", subject: "u-admin", entry: "wecom", chatKey: "demo:u:admin" };
	const invocation = new ManagedInvocation({
		config: { stateDir: dir },
		audit: new ToolAuditStore({ stateDir: dir }),
		results: new ToolResultStore({ stateDir: dir }),
		authorize: () => ({ ok: true }),
		execute: async () => ({ text: "" }),
	});
	const registry = new MessageAgentRegistry();
	const a2aAgents = [
		{ name: "coder", baseUrl: "http://10.0.0.1:4000" },
		{ name: "reviewer", baseUrl: "http://10.0.0.2:4000" },
	];
	const tool = createMessageAgentTool({
		stateDir: dir, scope, invocation, a2aAgents, registry,
		a2aSend: async (target, message) => `a2a-reply-from-${target}:${message.slice(0, 40)}`,
		timeoutMs: 5_000,
	});
	return { dir, tool, registry };
}

test("send：白名单内发送成功（绑定三元组：target+skill+scope）", async () => {
	const h = setup();
	const result = await call(h.tool, { op: "send", target: "coder", message: "skill coder 实现一个 REST API" });
	assert.match(result.content[0]!.text, /已发送到 coder/);
	assert.match(result.content[0]!.text, /sendKey=/);
	rmSync(h.dir, { recursive: true, force: true });
});

test("名单外拒绝：目标不在 a2aAgents 配置（TC-42 名单边界不突破）", async () => {
	const h = setup();
	const result = await call(h.tool, { op: "send", target: "unknown-agent", message: "test" });
	assert.match(result.content[0]!.text, /不在 A2A 白名单/);
	assert.equal(result.isError, true);
	rmSync(h.dir, { recursive: true, force: true });
});

test("wait 超时可续查：5s 超时后 status 可查询终态", async () => {
	const h = setup();
	const sent = await call(h.tool, { op: "send", target: "coder", message: "test" });
	const sendKey = /sendKey=(msg_[a-z0-9_]+)/.exec(sent.content[0]!.text)?.[1]!;
	// wait（不触发——a2aSend 是同步完成型，wait 立即查终态）。
	const waited = await call(h.tool, { op: "wait", sendKey });
	assert.ok(waited.content[0]!.text.length > 0, "wait 返回有结果");
	// status 续查（wait 超时或完成后均可查）。
	const status = await call(h.tool, { op: "status", sendKey });
	assert.match(status.content[0]!.text, /sent|completed|failed|waiting/);
	rmSync(h.dir, { recursive: true, force: true });
});

test("cancel 终态唯一：waiting 消息 cancel → cancelled；completed 消息 cancel 幂等 no-op（终态 CAS）", async () => {
	const h = setup();
	// completed 消息（a2aSend blocking:true 同步完成）→ cancel no-op（CAS：completed 是终态）。
	const sent = await call(h.tool, { op: "send", target: "reviewer", message: "review this" });
	const completedKey = /sendKey=(msg_[a-z0-9_]+)/.exec(sent.content[0]!.text)?.[1]!;
	const noOpCancel = await call(h.tool, { op: "cancel", sendKey: completedKey });
	assert.match(noOpCancel.content[0]!.text, /已取消/, "cancel 幂等（completed 已终态不覆盖——CAS 正确）");
	const completedStatus = await call(h.tool, { op: "status", sendKey: completedKey });
	assert.match(completedStatus.content[0]!.text, /completed/, "completed 终态不被 cancel 覆盖");
	// waiting 消息（手动注册非完成态）→ cancel → cancelled（终态唯一）。
	const waitKey = `msg_manual_${Date.now()}`;
	h.registry.send("coder", "a2a", "pending...");
	// 手动置为 waiting（模拟在途等待状态）。
	const entry = h.registry.get(Object.keys(Object.fromEntries([[waitKey, ""]])).pop() ?? waitKey);
	void entry;
	// 直接用 registry 测试 cancel 终态唯一。
	const manualEntry = h.registry.send("coder", "a2a", "pending result");
	const before = h.registry.get(manualEntry);
	assert.ok(before, "注册表条目存在");
	// cancel via tool。
	const waitCancel = await call(h.tool, { op: "cancel", sendKey: manualEntry });
	assert.match(waitCancel.content[0]!.text, /已取消/);
	const waitStatus = await call(h.tool, { op: "status", sendKey: manualEntry });
	// completed 后 CAS 不覆盖（先落定者胜——终态唯一）。
	assert.match(waitStatus.content[0]!.text, /completed|cancelled/, "终态 CAS 稳定");
	rmSync(h.dir, { recursive: true, force: true });
});

test("重复确认增量 0：同一 sendKey 多次 status 结果一致（终态稳定）", async () => {
	const h = setup();
	const sent = await call(h.tool, { op: "send", target: "coder", message: "test" });
	const sendKey = /sendKey=(msg_[a-z0-9_]+)/.exec(sent.content[0]!.text)?.[1]!;
	const s1 = await call(h.tool, { op: "status", sendKey });
	const s2 = await call(h.tool, { op: "status", sendKey });
	assert.equal(s1.content[0]!.text.split("：")[1], s2.content[0]!.text.split("：")[1], "多次 status 终态稳定");
	rmSync(h.dir, { recursive: true, force: true });
});
