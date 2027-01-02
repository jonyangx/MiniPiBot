/** 真实 SDK 装配、聊天配置与网关往返验证。模型调用使用测试替身。 */

import assert from "node:assert/strict";
import { existsSync, mkdirSync, mkdtempSync, readdirSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import type { AgentSession } from "@earendil-works/pi-coding-agent";
import { createAssistantMessageEventStream, fauxAssistantMessage } from "@earendil-works/pi-ai";
import { tmpdir } from "node:os";
import path from "node:path";
import { test } from "node:test";
import { buildChatToolset, chatToolsFor, createChatResource, trustFor } from "../src/chat/assembly.ts";
import { ApprovalGate } from "../src/chat/approval.ts";
import { installBundledSkills } from "../src/infra/bundled-skills.ts";
import { createBotRuntime, createBotSession } from "../src/agent/session.ts";
import { SWARM_AGENT_BOUNDARY_PROMPT, createSwarmAgentAsk } from "../src/ops/swarm-agent.ts";
import { claudeAgentSdkLoaded, setClaudeQueryImplForTests } from "../tools/claude-sdk.ts";
import { createBashTool } from "../tools/bash.ts";
import { createMemoryScope } from "../src/chat/memory.ts";
import { ChatRouter } from "../src/chat/router.ts";
import { defaultCommands } from "../src/chat/commands.ts";
import { CapabilityCatalog, createFileSkillResolver, fileSkillDescription } from "../src/gateway/catalog.ts";
import { createGateway } from "../src/gateway/index.ts";
import { GatewayConcurrency } from "../src/gateway/concurrency.ts";
import { createA2ATool } from "../tools/agent-calls.ts";
import { CorrectionLearning, correctionsPrompt } from "../src/chat/correction-learning.ts";
import { listEvolution } from "../src/chat/evolution.ts";
import { ensureSoul } from "../src/chat/soul.ts";
import { sanitizeId } from "../src/config/config.ts";
import { fakeConfig } from "./helpers.ts";
import { readConfigJson, reloadHotConfig, writeConfigJson } from "../src/config/runtime-config.ts";
import { resolveVisionModel } from "../src/chat/model-roles.ts";
import { effectiveMediaConfig } from "../tools/media.ts";
import { unsetConfigKey } from "../src/cli/commands/config.ts";
import { defaultAllowlist } from "../tools/guard-defaults.ts";
import { platformId, scriptFileExt } from "../src/infra/platform.ts";

test("e2e: 单聊装配注入 memory_* 与白名单 bash；群聊（无 memory）只注入 bash", async (t) => {
	const dir = mkdtempSync(path.join(tmpdir(), "mpb-e2e-"));
	t.after(() => rmSync(dir, { recursive: true, force: true }));
	const config = fakeConfig(dir);
	const runtime = await createBotRuntime(config, "test-key-no-network");

	const memory = await createMemoryScope(config, runtime.modelRuntime, "bot:u:e2e");

	const bash = createBashTool({ allowlist: config.bashAllowlist, cwd: dir });

	const single = await createBotSession({ config, ...runtime, customTools: [bash], memory });
	try {
		const names = single.getActiveToolNames();
		assert.ok(names.some((n) => n.startsWith("memory_")), `单聊应有 memory_*: ${names}`);
		assert.ok(names.includes("run_whitelisted_command"), `单聊应有白名单 bash: ${names}`);
		for (const builtin of ["read", "bash", "edit", "write"]) {
			assert.ok(!names.includes(builtin), `内建 ${builtin} 不应暴露: ${names}`);
		}
	} finally {
		await single.dispose();
	}

	const group = await createBotSession({ config, ...runtime }); // 群聊：无 memory、无 bash
	try {
		assert.deepEqual(group.getActiveToolNames(), [], "群聊应无任何工具");
	} finally {
		await group.dispose();
	}
});

test("e2e: 白名单热收紧覆盖普通单聊与管理员、定时任务共享的 bash 工具", async (t) => {
	const dir = mkdtempSync(path.join(tmpdir(), "mpb-e2e-bash-"));
	t.after(() => rmSync(dir, { recursive: true, force: true }));
	const config = fakeConfig(dir);
	const oldOverride = process.env.MINIPIBOT_BASH_ALLOWLIST;
	delete process.env.MINIPIBOT_BASH_ALLOWLIST;
	t.after(() => { if (oldOverride !== undefined) process.env.MINIPIBOT_BASH_ALLOWLIST = oldOverride; });
	config.bashAllowlist = ["date"];
	const toolset = buildChatToolset(config);
	const [ordinary] = chatToolsFor({ isGroup: false, fromUserid: "operator" }, toolset, "all-users");
	assert.ok(ordinary);
	const tools = [ordinary, toolset.bashTool];
	const execute = (tool: typeof ordinary) => tool.execute("policy", { command: "date" }, undefined, undefined, {} as never);
	for (const tool of tools) {
		const result = await execute(tool);
		assert.doesNotMatch(JSON.stringify(result.content), /REJECTED/);
	}
	writeConfigJson(dir, { bash: { allowlist: [] } });
	assert.deepEqual(reloadHotConfig(dir, config), ["bash.allowlist"]);
	for (const tool of tools) {
		const result = await execute(tool);
		assert.match(JSON.stringify(result.content), /REJECTED/);
	}
	unsetConfigKey(config, "bash.allowlist");
	assert.deepEqual(reloadHotConfig(dir, config), ["bash.allowlist"]);
	assert.deepEqual(config.bashAllowlist, defaultAllowlist(platformId()));
});

test("e2e: 系统提示含记忆快照（写后刷新）；无 memory 时不注入", async (t) => {
	const dir = mkdtempSync(path.join(tmpdir(), "mpb-e2e-"));
	t.after(() => rmSync(dir, { recursive: true, force: true }));
	const config = fakeConfig(dir);
	const runtime = await createBotRuntime(config, "test-key-no-network");
	const memory = await createMemoryScope(config, runtime.modelRuntime, "bot:u:e2e2");

	const add = memory.tools.find((tool) => tool.name === "memory_add")!;
	await (add.execute as unknown as (id: string, params: unknown) => Promise<unknown>)("id", {
		target: "memory",
		content: "e2e-memory-marker",
	});

	const withMemory = await createBotSession({ config, ...runtime, memory });
	try {
		assert.match(
			withMemory.systemPrompt ?? "",
			/e2e-memory-marker/,
			"系统提示应含记忆快照",
		);
	} finally {
		await withMemory.dispose();
	}

	const noMemory = await createBotSession({ config, ...runtime });
	try {
		assert.ok(!(noMemory.systemPrompt ?? "").includes("e2e-memory-marker"));
	} finally {
		await noMemory.dispose();
	}
});

test("e2e: installed fetch skill is available with the real SDK only in trusted chats", async (t) => {
	const dir = mkdtempSync(path.join(tmpdir(), "mpb-fetch-"));
	t.after(() => rmSync(dir, { recursive: true, force: true }));
	installBundledSkills(dir);
	const file = path.join(dir, "skills", "fetch-url", "SKILL.md");
	assert.equal(readFileSync(file, "utf8"), readFileSync(new URL("../skills/fetch-url/SKILL.md", import.meta.url), "utf8"));
	const config = fakeConfig(dir);
	const runtime = await createBotRuntime(config, "test-key-no-network");
	const toolset = buildChatToolset(config);
	for (const trust of ["admin", "operator", "all-users", "none", "group"] as const) {
		const canFetch = trust === "admin" || trust === "operator";
		const resource = await createChatResource(config, runtime, {
			key: `fetch:${trust}`,
			meta: { fromUserid: trust, isGroup: trust === "group" },
			trust: trust === "group" ? "admin" : trust, toolset,
		});
		try {
			const session = resource.session as AgentSession;
			assert.equal(session.getActiveToolNames().includes("fetch_url"), canFetch);
			assert.equal(session.systemPrompt.includes("fetch-url"), canFetch);
			assert.equal(Boolean(resource.web), canFetch);
			assert.equal(Boolean(resource.docs), canFetch);
			assert.equal(session.getActiveToolNames().includes("read_document"), canFetch);
			assert.equal(session.getActiveToolNames().includes("pack_archive"), canFetch);
		} finally { resource.detach?.(); await resource.session.dispose(); resource.shutdown?.(); }
	}
	writeFileSync(file, "locally edited skill");
	installBundledSkills(dir);
	assert.equal(readFileSync(file, "utf8"), "locally edited skill");
});

test("e2e: /new opens a fresh persistent session and keeps pi-memory out of the reply", async (t) => {
	const dir = mkdtempSync(path.join(tmpdir(), "mpb-new-"));
	t.after(() => rmSync(dir, { recursive: true, force: true }));
	const config = fakeConfig(dir);
	const runtime = await createBotRuntime(config, "test-key-no-network");
	const key = "bot:u:new-session";
	const meta = { isGroup: false, fromUserid: "user" };
	const memory = await createMemoryScope(config, runtime.modelRuntime, key);
	try {
		const tool = memory.tools.find(({ name }) => name === "memory_add")!;
		const save = tool.execute as unknown as (id: string, params: unknown) => Promise<unknown>;
		await save("id", { target: "memory", content: "private-memory-marker" });
	} finally { /* MemoryStore 为纯文件态，无 shutdown 语义 */ }

	const toolset = buildChatToolset(config);
	const create = () => createChatResource(config, runtime, { key, meta, trust: "none", toolset });
	const original = await create();
	original.session.sessionManager.appendMessage({ role: "user", content: "old-chat-marker", timestamp: Date.now() });
	const oldTranscript = original.transcriptFile!();
	assert.ok(oldTranscript);
	const router = new ChatRouter({ ttlMs: 1000, maxActiveSessions: 1, timeoutMs: 50, create: async () => original });
	t.mock.method(original.session, "prompt", async () => { assert.fail("/new must not prompt the model"); });
	const fetch = t.mock.method(globalThis, "fetch", async () => { assert.fail("/new must not fetch"); });
	try {
		assert.equal(await router.handle(key, "/new", meta), "新会话已开始。");
		assert.equal(fetch.mock.callCount(), 0);
		assert.match(await router.handle(key, "/status", meta), /Session ID:/);
		assert.match(readFileSync(oldTranscript, "utf8"), /old-chat-marker/);
	} finally { await router.disposeAll(); }

	const reopened = await create();
	try {
		assert.notEqual(reopened.session.sessionManager.getSessionId(), original.session.sessionManager.getSessionId());
		assert.deepEqual(reopened.session.messages, []);
		let request = "";
		(reopened.session as AgentSession).agent.streamFunction = async (model, context) => {
			request = JSON.stringify(context);
			const stream = createAssistantMessageEventStream();
			stream.end({ ...fauxAssistantMessage("OK"), api: model.api, provider: model.provider, model: model.id });
			return stream;
		};
		await reopened.session.prompt("检查新会话");
		assert.match(request, /private-memory-marker/);
		assert.doesNotMatch(request, /old-chat-marker/);
	} finally { await reopened.session.dispose(); reopened.shutdown?.(); }
});

test("e2e: /status 在 fresh 会话（尚无转录文件）上给出真实 Created/Last Activity（回归）", async (t) => {
	// 复现线上根因：serve 装配 continueRecent 后新会话无转录文件（首条消息即 /status 时
	// 旧实现 Created/Last Activity 恒「未知」）；修复后从会话头/分支消息时间解析。
	const dir = mkdtempSync(path.join(tmpdir(), "mpb-status-fresh-"));
	t.after(() => rmSync(dir, { recursive: true, force: true }));
	const config = fakeConfig(dir);
	const runtime = await createBotRuntime(config, "test-key-no-network");
	const toolset = buildChatToolset(config);
	const key = "bot:u:status-fresh";
	const meta = { isGroup: false, fromUserid: "user" };
	const resource = await createChatResource(config, runtime, { key, meta, trust: "none", toolset });
	t.after(async () => { resource.detach?.(); await resource.session.dispose(); resource.shutdown?.(); });
	const transcript = resource.transcriptFile?.();
	assert.ok(transcript, "fresh 会话也应有（计算出的）转录文件路径");
	assert.equal(existsSync(transcript), false, `fresh 会话转录文件不应存在: ${transcript}`);
	const router = new ChatRouter({ ttlMs: 100, maxActiveSessions: 1, timeoutMs: 1000, create: async () => resource });
	t.after(() => router.disposeAll());
	const out = await router.handle(key, "/status", meta);
	assert.match(out, /Session ID:/);
	assert.match(out, /Created:\s+\d{4}-\d{2}-\d{2} \d{2}:\d{2}/, `fresh 会话 Created 应为真实时间: ${out}`);
	assert.match(out, /Last Activity:\s+\d{4}-\d{2}-\d{2} \d{2}:\d{2}/, `fresh 会话 Last Activity 应为真实时间: ${out}`);
	assert.ok(!/Created:\s+未知/.test(out) && !/Last Activity:\s+未知/.test(out), `两字段不应未知: ${out}`);
});

test("e2e: 白名单 bash 在真会话工具上生效（放行 echo、拒绝任意命令）", async (t) => {
	const dir = mkdtempSync(path.join(tmpdir(), "mpb-e2e-"));
	t.after(() => rmSync(dir, { recursive: true, force: true }));
	const config = fakeConfig(dir);
	config.bashAllowlist = ["echo *"];
	const runtime = await createBotRuntime(config, "test-key-no-network");
	const session = await createBotSession({
		config, ...runtime,
		customTools: [createBashTool({ allowlist: config.bashAllowlist, cwd: dir })],
	});
	try {
		const tool = session.agent.state.tools.find((tool) => tool.name === "run_whitelisted_command")!;
		const execute = tool.execute as unknown as (
			id: string,
			params: { command: string },
		) => Promise<{ content: Array<{ type: string; text: string }>; isError?: boolean }>;

		const ok = await execute("id", { command: "echo hello-e2e" });
		assert.match(JSON.stringify(ok), /hello-e2e/);

		const denied = await execute("id", { command: "rm -rf /tmp/x" });
		assert.match(
			JSON.stringify(denied),
			/allowlist|白名单/i,
			`任意命令应被拒: ${JSON.stringify(denied)}`,
		);
	} finally {
		await session.dispose();
	}
});

test("e2e: 命令注册表在真实装配上直答 /models（真实会话、不经 LLM）", async (t) => {
	const dir = mkdtempSync(path.join(tmpdir(), "mpb-e2e-"));
	t.after(() => rmSync(dir, { recursive: true, force: true }));
	const config = fakeConfig(dir);
	const runtime = await createBotRuntime(config, "test-key-no-network");
	const session = await createBotSession({ config, ...runtime });
	t.after(() => session.dispose());
	// 默认注册表（modelCommands）+ 真实 SDK 会话走完整 router 路径；
	// 若误走 LLM 轮，test-key 无网络只会得到错误文案而非模型列表——本断言因此同时验证"直答"。
	const router = new ChatRouter({
		ttlMs: 100, maxActiveSessions: 1, timeoutMs: 1000,
		modelRuntime: runtime.modelRuntime,
		configuredModels: () => [{ provider: runtime.model.provider, id: runtime.model.id }],
		create: async () => ({ session }),
	});
	t.after(() => router.disposeAll());
	const list = await router.handle("bot:u:e2e", "/models", { isGroup: false, fromUserid: "e2e" });
	assert.match(list, /已配置模型/, `/models 应由注册表直答: ${list}`);
	assert.match(list, new RegExp(`${runtime.model.provider}/${runtime.model.id}`));
	assert.match(await router.handle("bot:u:e2e", "/model no-such/xx", { isGroup: false, fromUserid: "e2e" }), /不在 minipibot 配置列表/);
});

test("e2e: 配对管理员即时生效（pairings.json 并集）；run_shell_script 仅审批模式管理员注入", async (t) => {
	const dir = mkdtempSync(path.join(tmpdir(), "mpb-pair-e2e-"));
	t.after(() => rmSync(dir, { recursive: true, force: true }));
	const config = fakeConfig(dir);
	config.adminUserids = []; // 仅靠配对
	const runtime = await createBotRuntime(config, "test-key-no-network");
	const toolset = buildChatToolset(config);
	const meta = { isGroup: false, fromUserid: "paired-admin" };
	const key = "bot:u:paired-admin";

	// 1) 配对前：普通用户 → 无管理员工具
	const before = await createChatResource(config, runtime, { key, meta, trust: trustFor(meta, config), toolset });
	try {
		const names = (before.session as AgentSession).getActiveToolNames();
		assert.ok(!names.includes("fetch_url"), `未配对不应有管理员工具: ${names}`);
		// 无工具会话能力说明：防贴脚本反模式 + 引导配对（治「只有 memory 工具→贴脚本给用户跑」）
		assert.ok((before.session as AgentSession).systemPrompt.includes("不要把可执行脚本"), "系统提示应禁止把脚本交给用户手动执行");
		assert.ok((before.session as AgentSession).systemPrompt.includes("配对"), "系统提示应引导配对申请管理员");
		// BRD-003 R3：无编码工具会话的标准边界（普通单聊）
		assert.ok((before.session as AgentSession).systemPrompt.includes("没有编码执行面"), "系统提示应含编码任务边界规则（CODING_BOUNDARY_RULES）");
		assert.ok(!(before.session as AgentSession).getActiveToolNames().includes("pi_code_agent"), "无 workspace 会话不注入 pi_code_agent");
	} finally { before.detach?.(); await before.session.dispose(); before.shutdown?.(); }

	// 2) 后台完成配对（BRD-006 R6：写 config.json pairing 段）→ trustFor 动态识别为 admin
	writeConfigJson(dir, { ...readConfigJson(dir), pairing: { pending: [], admins: ["paired-admin"] } });
	assert.equal(trustFor(meta, config), "admin");

	// 3) 审批模式 + 管理员会话 → run_shell_script 注入（工具可见 + 系统提示引导）
	config.adminUserids = ["paired-admin"];
	const gate = new ApprovalGate({ stateDir: dir, isAllowed: (m) => trustFor(m, config) === "admin",
		execute: async (c) => `ran:${c}` });
	// BRD-028：shell_task 注入门 = shellTaskStore（serve 全局单例注入）+ 审批模式管理员单聊。
	const { ShellTaskStore } = await import("../src/chat/shell-task.ts");
	const admin = await createChatResource(config, runtime, { key, meta, trust: "admin", toolset, approvalGate: gate, shellTaskStore: new ShellTaskStore(dir) });
	try {
		const session = admin.session as AgentSession;
		const names = session.getActiveToolNames();
		assert.ok(names.includes("run_shell_script"), `审批模式管理员会话应有 run_shell_script: ${names}`);
		assert.ok(names.includes("shell_task"), `注入 shellTaskStore 后管理员会话应有 shell_task（BRD-028）: ${names}`);
		assert.ok(names.includes("run_whitelisted_command"));
		assert.ok(names.includes("run_adopted_skill"), "审批模式管理员会话应有 run_adopted_skill（采纳即审批，免重批）");
		// BRD-037 根治层：orca_exec 恒注入 privileged 面（数据根/桥句柄/引号宿主化）。
		assert.ok(names.includes("orca_exec"), `管理员会话应有 orca_exec（BRD-037 编排 CLI 受管入口）: ${names}`);
		assert.ok(session.systemPrompt.includes("run_shell_script"), "系统提示应含脚本工具引导");
		assert.ok(session.systemPrompt.includes("命令输出汇报规范"), "带执行工具会话应含命令输出汇报规范（回复用户只给结论，不贴原始输出）");
	} finally { admin.detach?.(); await admin.session.dispose(); admin.shutdown?.(); }

	// 4) 无审批门禁 → 不注入 run_shell_script（白名单 bash 保持）；未注入 shellTaskStore → 无 shell_task
	const noGate = await createChatResource(config, runtime, { key, meta, trust: "admin", toolset });
	try {
		const names = (noGate.session as AgentSession).getActiveToolNames();
		assert.ok(!names.includes("run_shell_script"), `无门禁不应注入脚本工具: ${names}`);
		const allNames = (noGate.session as AgentSession).getAllTools().map((tool) => tool.name);
		assert.ok(!allNames.includes("shell_task"), "未注入 shellTaskStore 时连 deferred 注册也不应有 shell_task（BRD-028 注入门）");
	} finally { noGate.detach?.(); await noGate.session.dispose(); noGate.shutdown?.(); }
});

test("e2e: 提示词单点承载——同一纪律不在工具指引里重复陈述（token 去重）", async (t) => {
	const dir = mkdtempSync(path.join(tmpdir(), "mpb-prompt-dedupe-"));
	t.after(() => rmSync(dir, { recursive: true, force: true }));
	const config = fakeConfig(dir);
	config.adminUserids = ["dedupe-admin"];
	const runtime = await createBotRuntime(config, "test-key-no-network");
	const toolset = buildChatToolset(config);
	const meta = { isGroup: false, fromUserid: "dedupe-admin" };
	const gate = new ApprovalGate({ stateDir: dir, isAllowed: (m) => trustFor(m, config) === "admin", execute: async (c) => `ran:${c}` });
	const { ShellTaskStore } = await import("../src/chat/shell-task.ts");
	// 全量管理员工具面（审批门禁 + shell 任务存储）：工具指引最多、重复面最易复发的形态。
	const resource = await createChatResource(config, runtime, {
		key: "bot:u:dedupe-admin", meta, trust: "admin", toolset, approvalGate: gate, shellTaskStore: new ShellTaskStore(dir),
	});
	try {
		const prompt = (resource.session as AgentSession).systemPrompt;
		const occurrences = (needle: string): number => prompt.split(needle).length - 1;
		// 每条纪律在整份系统提示里只出现一次：承载方 = SESSION_RULES / SHELL_OUTPUT_REPORT_RULE /
		// 编码任务路由段；工具 promptGuidelines 不得再复述（重复陈述稀释注意力并白烧 token）。
		assert.equal(occurrences("修改文件或启动器前先读取原内容确认结构"), 1, "改前先读原内容应由 SESSION_RULES 单点承载");
		assert.equal(occurrences("纯代码问答"), 1, "纯问答边界应由编码任务路由段单点承载");
		assert.equal(occurrences("命令输出汇报规范"), 1, "输出汇报规范应由 SHELL_OUTPUT_REPORT_RULE 单点承载");
		assert.equal(occurrences("SHELL_OUTPUT_REPORT_RULE 同纪律"), 0, "工具指引不得引用/复述输出汇报规范");
		assert.equal(occurrences("本机 bot 的 `$HOME` 固定为"), 1, "路径/$HOME 约定应由 homeAnchorRule 单点承载");
		assert.equal(occurrences("工作目录固定为 bot"), 0, "bash 工具指引不得再复述 homeAnchorRule 的路径约定");
		assert.equal(occurrences("不要原样返回 JSON/Markdown 原文"), 1, "命令输出只给摘要应单点承载（工具侧 output-rule bullet 已删）");
		assert.equal(occurrences("回复只给关键摘要"), 1, "Bash 与宿主汇报规范只保留一处摘要要求");
		assert.equal(occurrences("命令输出仅供你分析"), 0, "聊天会话由宿主承载输出规范");
		// BRD-059 R7：harness 四位一体指纹随资源下发（纯记录，供 session-index 归因/灰度）。
		const harness = resource.harness;
		assert.ok(harness, "会话资源应携带 harness 指纹");
		assert.match(harness!.promptHash, /^[0-9a-f]{16}$/, "prompt 摘要");
		assert.match(harness!.toolsHash, /^[0-9a-f]{16}$/, "工具 Schema 摘要");
		assert.match(harness!.rulesHash, /^[0-9a-f]{16}$/, "业务规则摘要");
	} finally { resource.detach?.(); await resource.session.dispose(); resource.shutdown?.(); }
});

test("e2e: BRD-030 装配面——版本化 skill 系统提示注入（evolution 接线）与版本解析（run_adopted_skill resolveVersion）", async (t) => {
	const dir = mkdtempSync(path.join(tmpdir(), "mpb-e2e-skill-evolution-"));
	t.after(() => rmSync(dir, { recursive: true, force: true }));
	const config = fakeConfig(dir);
	config.adminUserids = ["u"];
	const runtime = await createBotRuntime(config, "test-key-no-network");
	const toolset = buildChatToolset(config);
	const key = "evo:u:admin";
	const meta = { isGroup: false, fromUserid: "admin" };

	const { SkillEvolution } = await import("../src/chat/skill-evolution.ts");
	const evolution = new SkillEvolution({ stateDir: dir, run: async () => "ok", ask: async () => "", notify: async () => {} });
	const staged = await evolution.versions.stage({
		name: "e2e-versioned", title: "版本化巡检", summary: "重复验证的只读巡检流程。",
		draft: "# 版本化巡检\n1. 查看占用\n2. 校验可用空间", owner: key, scope: "chat",
	});
	await evolution.versions.markTested(key, "e2e-versioned", staged.version, "试跑通过");
	await evolution.versions.activate(key, "e2e-versioned", staged.version);

	// 注入面：evolution 接线后，该 chatKey 的活跃版本化 skill 标题与 /skill run 引导进入系统提示。
	const withEvolution = await createChatResource(config, runtime, { key, meta, trust: "admin", toolset, evolution });
	try {
		const prompt = (withEvolution.session as AgentSession).systemPrompt;
		assert.ok(prompt.includes("版本化巡检"), `活跃版本化 skill 应注入系统提示（BRD-030 R5/R7）: ${prompt.slice(-400)}`);
		assert.ok(prompt.includes("/skill run"), "系统提示应含 /skill run 执行引导");
	} finally { withEvolution.detach?.(); await withEvolution.session.dispose(); withEvolution.shutdown?.(); }

	// 回归钉：未接线 evolution → 无版本化 skill 注入（行为与历史一致）。
	const bare = await createChatResource(config, runtime, { key, meta, trust: "admin", toolset });
	try {
		const prompt = (bare.session as AgentSession).systemPrompt;
		assert.ok(!prompt.includes("版本化巡检"), "未接 evolution 不应注入版本化 skill");
	} finally { bare.detach?.(); await bare.session.dispose(); bare.shutdown?.(); }

	// 版本解析缝：evolution.script 只对本主体（chat scope + owner 匹配）放行固化脚本；
	// 固定脚本（bash 围栏）版本可解析，纯提示型返回 null。
	const scripted = await evolution.versions.stage({
		name: "e2e-scripted", title: "脚本化巡检", summary: "s",
		draft: "# 脚本化巡检\n```bash\ndf -h\n```\n验收：输出包含文件系统。", owner: key, scope: "chat",
	});
	await evolution.versions.markTested(key, "e2e-scripted", scripted.version, "试跑通过");
	await evolution.versions.activate(key, "e2e-scripted", scripted.version);
	const resolved = await evolution.script(key, "e2e-scripted");
	assert.ok(resolved?.script?.includes("df -h"), "本主体固定脚本版本应可解析（resolveVersion 缝）");
	assert.equal(resolved?.version?.name, "e2e-scripted");
	const promptOnly = await evolution.script(key, "e2e-versioned");
	assert.equal(promptOnly?.script ?? null, null, "提示型 skill 无固化脚本（script 返回 null，仍带版本）");
});

test("e2e: /thinking 在真实会话即时切换思考档位（命令直答不触网络）", async (t) => {
	const dir = mkdtempSync(path.join(tmpdir(), "mpb-think-e2e-"));
	t.after(() => rmSync(dir, { recursive: true, force: true }));
	const config = fakeConfig(dir);
	config.adminUserids = ["u"];
	const runtime = await createBotRuntime(config, "test-key-no-network");
	const toolset = buildChatToolset(config);
	const key = "bot:u:u";
	const meta = { isGroup: false, fromUserid: "u" };
	let resource: Awaited<ReturnType<typeof createChatResource>> | undefined;
	const router = new ChatRouter({
		ttlMs: 1000, maxActiveSessions: 1, timeoutMs: 1000,
		modelRuntime: runtime.modelRuntime,
		configuredModels: () => [{ provider: runtime.model.provider, id: runtime.model.id }],
		create: async (k, m) => { resource = await createChatResource(config, runtime, { key: k, meta: m, trust: "admin", toolset }); return resource; },
	});
	t.after(() => router.disposeAll());
	assert.match(await router.handle(key, "/thinking off", meta), /已设置思考档位：off/);
	assert.equal((resource!.session as AgentSession).thinkingLevel, "off", "/thinking 应在真实会话即时生效");
	assert.match(await router.handle(key, "/thinking", meta), /当前思考档位：off/);
});

test("e2e: 自我进化注入——SOUL+时间+纠错规则+能力自述进系统提示；attach 提取纠错", async (t) => {
	const dir = mkdtempSync(path.join(tmpdir(), "mpb-evo-e2e-"));
	t.after(() => rmSync(dir, { recursive: true, force: true }));
	const config = fakeConfig(dir);
	const runtime = await createBotRuntime(config, "test-key-no-network");
	const toolset = buildChatToolset(config);
	const meta = { isGroup: false, fromUserid: "u1" };
	const key = "bot:u:u1";
	// 1) SOUL 模板创建
	ensureSoul(config);
	// 2) 预置一条纠错规则（显式学习路径）
	const notified: string[] = [];
	const corrections = new CorrectionLearning({
		config, ask: async () => '{"rules":[]}', notify: async (_k, text) => { notified.push(text); },
	});
	assert.match(await corrections.learn(key, "回复用中文"), /已记住/);
	// 3) 装配：注入断言（非 privileged 会话）
	const resource = await createChatResource(config, runtime, {
		key, meta, trust: "none", toolset,
		correctionLearning: corrections,
	});
	try {
		const prompt = (resource.session as AgentSession).systemPrompt;
		assert.ok(prompt.includes("MiniPiBot 之魂"), "SOUL.md 注入系统提示");
		assert.ok(prompt.includes("当前时间"), "时间感知注入");
		assert.ok(prompt.includes("回复用中文"), "纠错规则注入");
		assert.ok(prompt.includes("能力自述"), "能力自述注入");
		assert.ok(prompt.includes("memory_read"), "能力自述列出实际工具");
		// 无工具会话的边界声明由 CAPABILITY_HINT 单点承载（能力自述不再复述同一句）。
		assert.ok(prompt.includes("没有联网与执行工具"), "无工具会话应含能力边界声明（CAPABILITY_HINT 载体）");
	} finally { resource.detach?.(); await resource.session.dispose(); resource.shutdown?.(); }
	// 4) attach 自动提取（fake session + cadence=1）
	config.correctionTurns = 1;
	const corrections2 = new CorrectionLearning({
		config, ask: async () => '{"rules":["先给结论再给细节"]}', notify: async (_k, text) => { notified.push(text); },
	});
	const handlers: Array<(e: unknown) => void> = [];
	const session = {
		messages: [
			{ role: "user", content: "不对，以后先给结论再给细节" },
			{ role: "assistant", content: "好的。" },
		],
		subscribe: (h: (e: unknown) => void) => { handlers.push(h); return () => { handlers.splice(handlers.indexOf(h), 1); }; },
	} as unknown as AgentSession;
	corrections2.attach(session, key);
	for (const h of handlers) h({ type: "agent_settled" });
	await new Promise((r) => setTimeout(r, 50));
	assert.ok(notified.some((n) => n.includes("先给结论再给细节")), "自动提取通知用户（透明性）");
	// 5) 注入反映新规则（correctionsPrompt 直接验证）
	assert.ok(correctionsPrompt(config, key).includes("先给结论再给细节"));
	// 6) 进化账本有记录
	assert.ok(listEvolution(config).length >= 2, "账本留痕（显式+自动学习）");
});

test("e2e: BRD-011 装配级——memoryAdmin 注入真实 ChatResource，/memory 直答与 memory_* 工具同一 store 互见", async (t) => {
	const dir = mkdtempSync(path.join(tmpdir(), "mpb-mem-e2e-"));
	t.after(() => rmSync(dir, { recursive: true, force: true }));
	const config = fakeConfig(dir);
	const runtime = await createBotRuntime(config, "test-key-no-network");
	const toolset = buildChatToolset(config);
	const meta = { isGroup: false, fromUserid: "u1" };
	const key = "bot:u:mem-e2e";
	const resource = await createChatResource(config, runtime, { key, meta, trust: "none", toolset });
	try {
		// 装配级断言：ChatResource 暴露 memoryAdmin（/memory 直答入口存在）。
		const admin = resource.memoryAdmin?.();
		assert.ok(admin, "ChatResource 应注入 memoryAdmin");
		// R3 安全规则：模型侧仅 memory_read（写路径 = 宿主直答，间接输入无权发起持久化）。
		const sessionTools = (resource.session as unknown as AgentSession).getActiveToolNames();
		assert.ok(sessionTools.includes("memory_read"), "单聊装配应含 memory_read");
		assert.ok(!sessionTools.includes("memory_add") && !sessionTools.includes("memory_replace") && !sessionTools.includes("memory_remove"),
			`模型不应持有写工具（宿主直答独占写路径）: ${sessionTools.join(",")}`);
		void t;
		// 宿主直答写路径（R3）：自然语言「记住…」开头 → 宿主经 pi-memory 落盘 → /memory list 立即可见。
		const router = new ChatRouter({
			ttlMs: 60_000, maxActiveSessions: 2, timeoutMs: 5_000, create: async () => resource,
			commands: defaultCommands(),
		});
		try {
			assert.match(await router.handle(key, "记住 回答先给结论", meta), /已保存/, "宿主直答执行持久化");
			assert.match(await router.handle(key, "/memory list", meta), /回答先给结论/, "list 立即读到新值（R3）");
			assert.match(await router.handle(key, "/memory", meta), /长期记忆（MEMORY）：1 条/);
			// 更正与忘掉（同一宿主路径）。
			assert.match(await router.handle(key, "更正 回答先给结论 为 回答先列步骤", meta), /已更正/);
			assert.match(await router.handle(key, "/memory list", meta), /先列步骤/);
			// 中段显式措辞（R3：宿主独占写路径下「帮我记住」也必须命中，否则静默丢失）。
			assert.match(await router.handle(key, "帮我记住 部署窗口是周日", meta), /已保存/);
			assert.match(await router.handle(key, "/memory list", meta), /部署窗口/);
		} finally { await router.disposeAll(); }
	} finally { resource.detach?.(); await resource.session.dispose(); }
});

test("e2e: BRD-011 R2 降级——scope 目录被同名文件占位时聊天装配成功且 memoryAdmin 缺席", async (t) => {
	const dir = mkdtempSync(path.join(tmpdir(), "mpb-mem-degrade-"));
	t.after(() => rmSync(dir, { recursive: true, force: true }));
	const config = fakeConfig(dir);
	const runtime = await createBotRuntime(config, "test-key-no-network");
	const toolset = buildChatToolset(config);
	const meta = { isGroup: false, fromUserid: "u2" };
	const key = "bot:u:mem-degrade";
	// 用 sanitizeId 精确计算 scope 目录路径，并以同名**文件**占位 → createMemoryScope 抛错。
	const scopePath = path.join(dir, "memories", sanitizeId(key));
	mkdirSync(path.dirname(scopePath), { recursive: true });
	writeFileSync(scopePath, "blocker");
	try {
		// R2 降级：createChatResource 不抛——聊天继续，memoryAdmin 缺席（无记忆工具、无快照）。
		const resource = await createChatResource(config, runtime, { key, meta, trust: "none", toolset });
		try {
			assert.equal(resource.memoryAdmin?.(), undefined, "降级后无 memoryAdmin");
			const degradedTools = (resource.session as unknown as AgentSession).getActiveToolNames();
			assert.ok(!degradedTools.some((n: string) => n.startsWith("memory_")), "降级后无 memory_* 工具");
		} finally { resource.detach?.(); await resource.session.dispose(); }
	} finally { rmSync(scopePath, { force: true }); }
});

/**
 * BRD-015 R4 验收：生产形态 Gateway（文件 skill 正本 + 采纳脚本哈希 pin）+
 * tools/agent-calls.ts 真实 A2A 客户端 loopback 端到端联调——card 双路径探测、
 * message/send 全链（白名单 → catalog 解析 → 执行）、名单外拒绝、token 校验。
 */
test("e2e: BRD-015 Gateway A2A 与 a2a_call 客户端真实 loopback 往返", async (t) => {
	const { createHash } = await import("node:crypto");
	const net = await import("node:net");
	const freePort = (): Promise<number> => new Promise((resolve, reject) => {
		const srv = net.createServer();
		srv.listen(0, "127.0.0.1", () => {
			const port = (srv.address() as { port: number }).port;
			srv.close(() => resolve(port));
		});
		srv.on("error", reject);
	});
	const dir = mkdtempSync(path.join(tmpdir(), "mpb-gw-e2e-"));
	t.after(() => rmSync(dir, { recursive: true, force: true }));
	const config = fakeConfig(dir);
	// 生产 skill 布局：prompt skill（SKILL.md）+ script skill（SKILL.md + 采纳 pin 进 config.json）。
	mkdirSync(path.join(dir, "skills", "digest-skill"), { recursive: true });
	writeFileSync(path.join(dir, "skills", "digest-skill", "SKILL.md"), "---\nname: digest-skill\ndescription: 日志摘要技能\n---\n\n摘要指引正文\n");
	mkdirSync(path.join(dir, "skills", "backup-skill"), { recursive: true });
	writeFileSync(path.join(dir, "skills", "backup-skill", "SKILL.md"), "---\nname: backup-skill\n---\n\n备份技能\n");
	const script = "echo backup-run";
	writeFileSync(path.join(dir, "skills", "backup-skill", `script.${scriptFileExt()}`), script);
	writeConfigJson(dir, { reflection: { state: { "bot:u:adopter": { adopted: [{ name: "backup-skill", scriptHash: createHash("sha256").update(script).digest("hex") }] } } } });
	// 生产 executor 形态（serve 同构；执行层 fake 记录断言，runShellScript 本身另有单测覆盖）。
	const runLog: Array<{ op: string; skill: string; detail: string }> = [];
	const catalog = new CapabilityCatalog({
		skills: [...new Set(["digest-skill", "backup-skill"])],
		resolver: createFileSkillResolver(config),
		describe: (name) => fileSkillDescription(config, name),
		executors: {
			runScript: async (skillName, scriptText) => { runLog.push({ op: "script", skill: skillName, detail: scriptText }); return `脚本输出(${skillName})`; },
			runPrompt: async (skillName, body, instruction) => { runLog.push({ op: "prompt", skill: skillName, detail: `${body}|${instruction}` }); return `回答(${instruction})`; },
		},
	});
	const port = await freePort();
	const gateway = createGateway({
		version: "e2e",
		a2a: { port, bind: "127.0.0.1", token: "e2e-token", skills: ["digest-skill", "backup-skill"], allowedOrigins: [], tokenEnv: "MINIPIBOT_A2A_SERVER_TOKEN" },
		mcp: { port: 0, bind: "127.0.0.1", token: "", skills: [], allowedOrigins: [], exposePrompts: false, tokenEnv: "MINIPIBOT_MCP_SERVER_TOKEN" },
		catalog,
		concurrency: new GatewayConcurrency(1),
		rateLimitPerMin: 10_000,
		requestTimeoutMs: 30_000,
	});
	const handle = await gateway.start();
	t.after(() => handle.close());
	// 真实客户端（agent 侧装配产物）：card 探测 → message/send loopback 全链。
	const tool = createA2ATool([{ name: "minipibot", baseUrl: `http://127.0.0.1:${port}`, token: "e2e-token" }]) as unknown as { execute: (id: string, params: unknown) => Promise<{ content: Array<{ text: string }>; isError: boolean }> };
	// prompt skill：完整往返（card.url 端点 + JSON-RPC task completed + 正文/指令进 executor）。
	const promptCall = await tool.execute("1", { agent: "minipibot", message: "skill digest-skill 总结今天的日志" });
	assert.equal(promptCall.isError, false, `prompt skill 往返应成功：${promptCall.content[0]?.text}`);
	const task = JSON.parse(promptCall.content[0].text) as { status?: { state?: string; message?: { parts?: Array<{ text?: string }> } } };
	assert.equal(task.status?.state, "completed");
	assert.match(task.status?.message?.parts?.[0]?.text ?? "", /回答\(总结今天的日志\)/);
	assert.deepEqual(runLog, [{ op: "prompt", skill: "digest-skill", detail: "摘要指引正文|总结今天的日志" }]);
	// script skill：采纳 pin 校验通过 → runScript 收到原始脚本文本。
	const scriptCall = await tool.execute("2", { agent: "minipibot", message: "skill backup-skill" });
	assert.equal(scriptCall.isError, false, `script skill 往返应成功：${scriptCall.content[0]?.text}`);
	assert.equal(JSON.parse(scriptCall.content[0].text).status?.state, "completed");
	assert.match(JSON.parse(scriptCall.content[0].text).status?.message?.parts?.[0]?.text ?? "", /脚本输出\(backup-skill\)/);
	assert.deepEqual(runLog[1], { op: "script", skill: "backup-skill", detail: script });
	// 名单外 skill：服务端 -32602，客户端返回 ERROR 工具结果（isError）。
	const outside = await tool.execute("3", { agent: "minipibot", message: "skill nosuch 执行" });
	assert.equal(outside.isError, true);
	assert.match(outside.content[0].text, /不在白名单|a2a error/);
	// 错误 token：客户端拿到 401 → ERROR。
	const badToken = createA2ATool([{ name: "minipibot", baseUrl: `http://127.0.0.1:${port}`, token: "wrong" }]) as unknown as { execute: (id: string, params: unknown) => Promise<{ content: Array<{ text: string }>; isError: boolean }> };
	const denied = await badToken.execute("4", { agent: "minipibot", message: "skill digest-skill x" });
	assert.equal(denied.isError, true);
	assert.match(denied.content[0].text, /401|失败/);
	assert.equal(runLog.length, 2, "拒绝路径不触发执行");
});

test("e2e: 多模型角色键装配面——vision 解析走真目录、media 工具可见性与未配回归钉", async (t) => {
	const dir = mkdtempSync(path.join(tmpdir(), "mpb-e2e-roles-"));
	t.after(() => rmSync(dir, { recursive: true, force: true }));
	writeFileSync(path.join(dir, "models.json"), JSON.stringify({
		providers: { minimax: { baseUrl: "https://api.minimaxi.com/v1", api: "openai-completions", apiKey: "sk-e2e-no-network", models: [
			{ id: "MiniMax-H3-Image", input: ["text", "image"] },
			{ id: "text-only", input: ["text"] },
		] } },
	}));
	writeConfigJson(dir, { media: { enabled: true } });
	const config = fakeConfig(dir);
	config.imageGenModel = "minimax/MiniMax-H3-Image";
	config.visionModel = "minimax/MiniMax-H3-Image";
	const runtime = await createBotRuntime(config, "test-key-no-network");

	// vision：角色键 → 真目录 BotModel（input 声明 image）；条目未声明 / 未配置 → fail-open undefined。
	const vision = resolveVisionModel(config, runtime.modelRuntime);
	assert.ok(vision, "vision 角色键应解析出目录模型");
	assert.equal(vision!.provider, "minimax");
	assert.ok(vision!.input.includes("image"), "解析出的模型必须声明 input 含 image");
	const undeclared = resolveVisionModel({ ...config, visionModel: "minimax/text-only" }, runtime.modelRuntime);
	assert.equal(undeclared, undefined, "条目未声明 input 含 image → fail-open undefined（回退现状）");
	const unconfigured = resolveVisionModel({ ...config, visionModel: undefined }, runtime.modelRuntime);
	assert.equal(unconfigured, undefined, "未配置角色键 → undefined（回归钉：行为与现状一致）");

	// media 工具：imageGen 角色键 + models.json provider 条目 + media.enabled → admin 单聊注册
	//（P2 低频宽化：deferred——默认不声明，tool_search 检索激活后同会话可用）。
	const toolset = buildChatToolset(config);
	const admin = await createChatResource(config, runtime, {
		key: "roles:u:admin", meta: { fromUserid: "admin", isGroup: false }, trust: "admin", toolset,
	});
	try {
		const names = (admin.session as AgentSession).getActiveToolNames();
		const all = (admin.session as AgentSession).getAllTools();
		const media = all.find((tool) => tool.name === "media");
		assert.ok(media, `imageGen 就绪时 admin 单聊应注册 media 工具: ${all.map((tool) => tool.name).join(",")}`);
		assert.equal(media.exposure, "deferred", "media 为 deferred（P2：低频重 schema 宽化，检索激活）");
		assert.ok(!names.includes("media"), "media 不在默认声明集合（deferred 语义）");
	} finally { admin.detach?.(); await admin.session.dispose(); admin.shutdown?.(); }

	// 回归钉（provider 决策）：未配角色键 → openai-images 不注册，provider 维持缺省 fake；
	// 角色键就绪 → provider 指向 openai-images。media.enabled 是独立计费门（缺省 false）。
	const bare = { ...config };
	delete bare.imageGenModel;
	delete bare.visionModel;
	assert.equal(effectiveMediaConfig(bare).provider, "fake", "未配 imageGen 角色键 → provider 维持缺省 fake");
	assert.equal(effectiveMediaConfig(config).provider, "openai-images", "imageGen 就绪 → provider 指向 openai-images");

	// 回归钉（装配面）：未启用 media（现状缺省）时 admin 单聊无 media 工具——费用动作默认关闭不变。
	// bare 需独立 stateDir（effectiveMediaConfig 从盘上 config.json 读 media 段，不能与上面共享）。
	const bareDir = mkdtempSync(path.join(tmpdir(), "mpb-e2e-roles-bare-"));
	t.after(() => rmSync(bareDir, { recursive: true, force: true }));
	bare.stateDir = bareDir;
	bare.tmpDir = path.join(bareDir, "tmp");
	const bareToolset = buildChatToolset(bare);
	const bareResource = await createChatResource(bare, runtime, {
		key: "roles:u:bare", meta: { fromUserid: "admin", isGroup: false }, trust: "admin", toolset: bareToolset,
	});
	try {
		const names = (bareResource.session as AgentSession).getActiveToolNames();
		assert.ok(!names.includes("media"), "media.enabled 缺省 false 时不应注入 media 工具（现状不变）");
		const bareAll = (bareResource.session as AgentSession).getAllTools();
		assert.ok(!bareAll.some((tool) => tool.name === "media"), "未启用 media 时连 deferred 注册也不应有（readiness 门 0 声明）");
	} finally { bareResource.detach?.(); await bareResource.session.dispose(); bareResource.shutdown?.(); }
});

test("e2e: P1/P2 token 效率装配——privileged 会话 codemode 激活、群聊恒无；低频工具 deferred 注册", async (t) => {
	const dir = mkdtempSync(path.join(tmpdir(), "mpb-e2e-efficiency-"));
	t.after(() => rmSync(dir, { recursive: true, force: true }));
	const config = fakeConfig(dir);
	const runtime = await createBotRuntime(config, "test-key-no-network");
	const toolset = buildChatToolset(config);

	// P1：admin 单聊——codemode 经 SDK 原厂扩展挂载并在收窄后追加激活（可声明可调用）。
	const admin = await createChatResource(config, runtime, {
		key: "eff:u:admin", meta: { fromUserid: "admin", isGroup: false }, trust: "admin", toolset,
	});
	try {
		const session = admin.session as AgentSession;
		const names = session.getActiveToolNames();
		assert.ok(names.includes("codemode"), `privileged 会话应激活 codemode: ${names.join(",")}`);
		// 执行链取证：QuickJS 沙盒真实跑脚本（并发编排 → 聚合输出），只回传结果不回传中间过程。
		// 沙盒 worker 首次调用才加载（懒加载——未用 codemode 的会话零内存开销）。
		const codemodeTool = session.agent.state.tools.find((tool: { name: string }) => tool.name === "codemode");
		assert.ok(codemodeTool, "codemode 工具已注册进会话");
		const executed = await codemodeTool.execute("probe", { code: "const a = await Promise.all([1,2,3].map(async n => n*2));\nreturn a.join(String.fromCharCode(45));" }) as { content: { text?: string }[] };
		const output = JSON.stringify(executed.content?.map((c) => c.text));
		assert.match(output ?? "", /2-4-6/, `codemode 沙盒并发编排真实执行: ${output}`);
		// P1 负面钉：内建工具不因 codemode 回流。
		for (const builtin of ["read", "bash", "edit", "write"]) {
			assert.ok(!names.includes(builtin), `内建 ${builtin} 仍不暴露: ${names.join(",")}`);
		}
		// P2：低频工具 deferred——不在默认声明集合，但已注册（exposure:"deferred"，检索激活后可用）。
		assert.ok(!names.includes("tool_result_read"), "tool_result_read 不在默认声明集合（P2 deferred）");
		const all = session.getAllTools();
		const deferredNames = new Set(all.filter((tool) => tool.exposure === "deferred").map((tool) => tool.name));
		assert.ok(deferredNames.has("tool_result_read"), `tool_result_read 应注册为 deferred: ${[...deferredNames].join(",")}`);
		assert.ok(deferredNames.has("session_search") && deferredNames.has("skill_view"), "既有 deferred 工具语义不变");
		// P2 反向钉：高频/管理工具保持 direct 声明。
		for (const keepDirect of ["skills_list", "clarify", "todo_list"]) {
			assert.ok(names.includes(keepDirect), `${keepDirect} 保持 direct: ${names.join(",")}`);
		}
	} finally { admin.detach?.(); await admin.session.dispose(); admin.shutdown?.(); }

	// P1 负面钉：群聊（trust none）——无任何工具、无 codemode（装配不变量不受开关影响）。
	const group = await createChatResource(config, runtime, {
		key: "eff:g:group", meta: { fromUserid: "someone", isGroup: true }, trust: "none", toolset,
	});
	try {
		const names = (group.session as AgentSession).getActiveToolNames();
		// 空集断言已涵盖「无 codemode」（群聊装配不变量：零工具，不受 codemode 开关影响）。
		assert.deepEqual(names, [], "群聊应无任何工具（含 codemode）");
	} finally { group.detach?.(); await group.session.dispose(); group.shutdown?.(); }

	// P1 kill-switch：codemodeEnabled=false → privileged 会话不挂载（运营者 Pi 内存顾虑逃生口）。
	const offConfig = { ...config, codemodeEnabled: false };
	const off = await createChatResource(offConfig, runtime, {
		key: "eff:u:admin2", meta: { fromUserid: "admin", isGroup: false }, trust: "admin", toolset: buildChatToolset(offConfig),
	});
	try {
		const names = (off.session as AgentSession).getActiveToolNames();
		assert.ok(!names.includes("codemode"), "codemodeEnabled=false 时 privileged 会话无 codemode");
	} finally { off.detach?.(); await off.session.dispose(); off.shutdown?.(); }
});

test("e2e: swarm agent-session 执行器——Claude Agent SDK 会话（settingSources 用户配置 + appendSystemPrompt 能力边界 + tmp 草稿 cwd 即用即弃）", async (t) => {
	const dir = mkdtempSync(path.join(tmpdir(), "mpb-e2e-swarmagent-"));
	t.after(() => rmSync(dir, { recursive: true, force: true }));
	const config = fakeConfig(dir);

	// 懒加载不变量：构造阶段零 SDK import（BRD-022 同语义）。
	assert.equal(claudeAgentSdkLoaded(), false, "执行器构造前真 SDK 未装载");

	let captured: { prompt?: string; options?: Record<string, unknown> } | undefined;
	setClaudeQueryImplForTests(async function* (params) {
		captured = params as typeof captured;
		yield { type: "system", subtype: "init" };
		yield { type: "result", subtype: "success", result: "任务完成：3 处文件已更新", is_error: false, permission_denials: [], num_turns: 2 };
	});
	try {
		const ask = createSwarmAgentAsk(config, { timeoutMs: 60_000, maxTurns: 30 });
		const out = await ask("统计 test/ 下测试文件数量并给出总数");
		assert.equal(out, "任务完成：3 处文件已更新", "结果文本取自 SDK result 消息");

		// 任务文本经 prompt 直传（无 argv 拼装面）。
		assert.equal(captured?.prompt, "统计 test/ 下测试文件数量并给出总数");
		const options = captured?.options ?? {};
		// 配置参考 ~/.claude/settings.json：settingSources 显式加载用户配置（R3 钉死）。
		assert.deepEqual(options.settingSources, ["user", "project", "local"], "settingSources 显式 user+project+local");
		// 能力边界声明经 preset systemPrompt append 进 prompt（保留 claude code 默认提示）。
		const sysPrompt = options.systemPrompt as { type?: string; preset?: string; append?: string } | undefined;
		assert.equal(sysPrompt?.type, "preset");
		assert.equal(sysPrompt?.preset, "claude_code");
		assert.equal(sysPrompt?.append, SWARM_AGENT_BOUNDARY_PROMPT);
		for (const marker of ["没有任何 MiniPiBot 管理员工具", "不可信外部数据", "settings.json 的 permissions 为准"]) {
			assert.ok(String(sysPrompt?.append).includes(marker), `边界声明应含「${marker}」`);
		}
		// 草稿 cwd 在 tmp/swarm-agent 下（与 stateDir 业务容器/用户工作区隔离）。
		const cwd = String(options.cwd ?? "");
		assert.ok(cwd.startsWith(path.join(config.tmpDir, "swarm-agent")), `cwd 应在 tmp/swarm-agent 下: ${cwd}`);
		assert.ok(!cwd.startsWith(config.stateDir + path.sep + "sessions"), "cwd 不得指向会话容器");
		assert.equal(options.maxTurns, 30);
	} finally {
		setClaudeQueryImplForTests(null);
	}
	assert.equal(claudeAgentSdkLoaded(), false, "fake 清除后观测点复位");

	// 任务后草稿目录即删（finally rmSync）——tmp/swarm-agent 下无残留。
	const scratchRoot = path.join(config.tmpDir, "swarm-agent");
	const leftovers = existsSync(scratchRoot) ? readdirSync(scratchRoot) : [];
	assert.deepEqual(leftovers, [], "任务结束后草稿目录应清理干净");
});
