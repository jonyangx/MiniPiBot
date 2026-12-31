/** ease 桥 P1（BRD-052 R6/R7）装配级 e2e：ease_exec 会话注入、propose_ease_answer 审批模式注入、「状态先查」纪律进系统提示。真实 SDK 装配，无真实 ease-cli 运行时/网络。 */

import assert from "node:assert/strict";
import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import path from "node:path";
import { test } from "node:test";
import type { AgentSession } from "@earendil-works/pi-coding-agent";
import { buildChatToolset, createChatResource, trustFor } from "../src/chat/assembly.ts";
import { ApprovalGate } from "../src/chat/approval.ts";
import { ApprovalEnvelopes } from "../src/chat/approval-envelope.ts";
import { createBotRuntime } from "../src/agent/session.ts";
import { fakeConfig } from "./helpers.ts";

test("e2e: 审批模式管理员会话注入 ease_exec 审批版与 propose_ease_answer（R6/R7 信封入口）", async (t) => {
	const dir = mkdtempSync(path.join(tmpdir(), "mpb-e2e-ease-admin-"));
	t.after(() => rmSync(dir, { recursive: true, force: true }));
	const config = fakeConfig(dir);
	config.adminUserids = ["ease-admin"];
	const runtime = await createBotRuntime(config, "test-key-no-network");
	const toolset = buildChatToolset(config);
	const meta = { isGroup: false, fromUserid: "ease-admin" };
	assert.equal(trustFor(meta, config), "admin");
	const gate = new ApprovalGate({
		stateDir: dir,
		isAllowed: (m) => trustFor(m, config) === "admin",
		execute: async (c) => `ran:${c}`,
	});
	const envelopes = new ApprovalEnvelopes();
	const admin = await createChatResource(config, runtime, {
		key: "bot:u:ease-admin", meta, trust: "admin", toolset, approvalGate: gate, envelopes,
	});
	try {
		const session = admin.session as AgentSession;
		const names = session.getActiveToolNames();
		// BRD-052 R6：ease_exec 恒注入 privileged 面（审批模式管理员替换为审批版——变更类经审批卡）。
		assert.ok(names.includes("ease_exec"), `管理员会话应有 ease_exec（BRD-052 R6 受管入口）: ${names}`);
		// BRD-052 R7：propose_ease_answer 与 propose_plan/propose_orca_plan 同注入面（approvalGate + admin + envelopes）。
		assert.ok(names.includes("propose_ease_answer"), `审批模式管理员会话应有 propose_ease_answer（R7 信封入口）: ${names}`);
		assert.ok(names.includes("run_whitelisted_command"), `管理员会话应有白名单 bash: ${names}`);
	} finally {
		admin.detach?.();
		await admin.session.dispose();
		admin.shutdown?.();
	}
});

test("e2e: 无审批门禁的 privileged 会话恒有 ease_exec（只读版 fail-closed）；propose_ease_answer 不注入", async (t) => {
	const dir = mkdtempSync(path.join(tmpdir(), "mpb-e2e-ease-nogate-"));
	t.after(() => rmSync(dir, { recursive: true, force: true }));
	const config = fakeConfig(dir);
	config.adminUserids = ["ease-admin"];
	const runtime = await createBotRuntime(config, "test-key-no-network");
	const toolset = buildChatToolset(config);
	const meta = { isGroup: false, fromUserid: "ease-admin" };
	const noGate = await createChatResource(config, runtime, { key: "bot:u:ease-admin", meta, trust: "admin", toolset });
	try {
		const session = noGate.session as AgentSession;
		const names = session.getActiveToolNames();
		assert.ok(names.includes("ease_exec"), `无门禁 privileged 会话仍恒有 ease_exec（只读版）: ${names}`);
		assert.ok(!names.includes("propose_ease_answer"), `无门禁不应注入 propose_ease_answer: ${names}`);
		assert.ok(!names.includes("run_shell_script"), `无门禁不应注入脚本审批工具: ${names}`);
		// 只读版与审批版的行为差异（变更类 fail-closed / 提交审批卡）由 test/tools/ease-cli.test.ts
		// 行为级覆盖；本文件保持装配级纪律。
	} finally {
		noGate.detach?.();
		await noGate.session.dispose();
		noGate.shutdown?.();
	}
});

test("e2e: 未配对用户与群聊不见 ease_exec/propose_ease_answer", async (t) => {
	const dir = mkdtempSync(path.join(tmpdir(), "mpb-e2e-ease-unpaired-"));
	t.after(() => rmSync(dir, { recursive: true, force: true }));
	const config = fakeConfig(dir); // adminUserids 空、toolsForAllUsers=false → 未配对 = none
	const runtime = await createBotRuntime(config, "test-key-no-network");
	const toolset = buildChatToolset(config);

	const meta = { isGroup: false, fromUserid: "stranger" };
	assert.equal(trustFor(meta, config), "none", "fixture 前置：未配对单聊信任档位应为 none");
	const single = await createChatResource(config, runtime, { key: "bot:u:stranger", meta, trust: "none", toolset });
	try {
		const session = single.session as AgentSession;
		const names = session.getActiveToolNames();
		assert.ok(!names.includes("ease_exec"), `未配对单聊不应有 ease_exec: ${names}`);
		const allNames = session.getAllTools().map((tool) => tool.name);
		assert.ok(!allNames.includes("ease_exec"), "未配对单聊连 deferred 注册也不应有 ease_exec");
		assert.ok(!allNames.includes("propose_ease_answer"), "未配对单聊不应有 propose_ease_answer");
	} finally {
		single.detach?.();
		await single.session.dispose();
		single.shutdown?.();
	}

	const groupMeta = { isGroup: true, fromUserid: "group-member" };
	assert.equal(trustFor(groupMeta, config), "none", "群聊恒无工具（不受任何开关影响）");
	const group = await createChatResource(config, runtime, { key: "bot:g:room", meta: groupMeta, trust: "none", toolset });
	try {
		const names = (group.session as AgentSession).getActiveToolNames();
		assert.ok(!names.includes("ease_exec"), `群聊不应有 ease_exec: ${names}`);
		assert.ok(!names.includes("propose_ease_answer"), `群聊不应有 propose_ease_answer: ${names}`);
	} finally {
		group.detach?.();
		await group.session.dispose();
		group.shutdown?.();
	}
});

test("e2e: ease_exec「状态先查」与有界盯守纪律进系统提示（装配级断言钉死）", async (t) => {
	// AGENTS.md 集成判断方法：提示层规则必须装配级断言——「状态先查」（禁止凭会话记忆作答）
	// 与「task watch 有界等待 ≤96s / 勿自写无界轮询」纪律原文进 promptGuidelines（沿 BRD-043 R8②
	// orca 同款锚：用户凭记忆答状态、自写轮询被预算强杀的实发教训）。
	const dir = mkdtempSync(path.join(tmpdir(), "mpb-e2e-ease-stq-"));
	t.after(() => rmSync(dir, { recursive: true, force: true }));
	const config = fakeConfig(dir);
	config.adminUserids = ["ease-admin"];
	const runtime = await createBotRuntime(config, "test-key-no-network");
	const toolset = buildChatToolset(config);
	const meta = { isGroup: false, fromUserid: "ease-admin" };
	const admin = await createChatResource(config, runtime, {
		key: "bot:u:ease-admin", meta, trust: "admin", toolset,
	});
	try {
		const session = admin.session as AgentSession;
		// SDK 把工具 promptGuidelines 并入 system prompt 的 rules 段——装配级断言钉系统提示原文。
		const prompt = session.systemPrompt ?? "";
		assert.ok(
			prompt.includes("状态先查") && prompt.includes("禁止凭会话记忆"),
			`系统提示应含「状态先查」纪律原文（promptGuidelines 经 buildRules 并入）: ${prompt.slice(-400)}`,
		);
		assert.ok(
			prompt.includes("勿自写无界轮询") && prompt.includes("task watch"),
			`系统提示应含 ease 盯守有界等待纪律: ${prompt.slice(-400)}`,
		);
	} finally {
		admin.detach?.();
		await admin.session.dispose();
		admin.shutdown?.();
	}
});
