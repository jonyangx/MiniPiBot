/**
 * e2e 装配验证：真实 createBotRuntime/createBotSession（真 SDK 装配），不调用真实模型。
 * 与 memory.test.ts（库接缝）、bash.test.ts（工具单测）互补：这里验证**装配产物**——
 * 工具确实注入会话、系统提示确实带记忆快照、白名单在真会话工具上生效。
 */
import assert from "node:assert/strict";
import { existsSync, linkSync, mkdirSync, mkdtempSync, readFileSync, rmSync, symlinkSync, writeFileSync } from "node:fs";
import type { AgentSession } from "@earendil-works/pi-coding-agent";
import { createAssistantMessageEventStream } from "@earendil-works/pi-ai";
import { tmpdir } from "node:os";
import path from "node:path";
import { test } from "node:test";
import { buildChatToolset, createChatResource, trustFor } from "../src/chat/assembly.ts";
import { ApprovalGate } from "../src/chat/approval.ts";
import { installBundledSkills } from "../src/infra/bundled-skills.ts";
import { CodingWorkspace } from "../src/infra/workspaces.ts";
import { createBotRuntime, createBotSession } from "../src/agent/session.ts";
import { createBashTool } from "../tools/bash.ts";
import { createScriptRepair, executeShellScript } from "../tools/script-shell.ts";
import { createMemoryScope } from "../src/chat/memory.ts";
import { ChatRouter } from "../src/chat/router.ts";
import { defaultCommands, skillCommand } from "../src/chat/commands.ts";
import { readAdoptedScript, SkillReflection } from "../src/chat/skill-reflection.ts";
import { CorrectionLearning, correctionsPrompt } from "../src/chat/correction-learning.ts";
import { listEvolution } from "../src/chat/evolution.ts";
import { ensureSoul } from "../src/chat/soul.ts";
import { fakeConfig } from "./helpers.ts";

test("e2e: 单聊装配注入 memory_* 与白名单 bash；群聊（无 memory）只注入 bash", async (t) => {
	const dir = mkdtempSync(path.join(tmpdir(), "mpb-e2e-"));
	t.after(() => rmSync(dir, { recursive: true, force: true }));
	const config = fakeConfig(dir);
	const runtime = await createBotRuntime(config, "test-key-no-network");

	const memory = await createMemoryScope(config, runtime.modelRuntime, "bot:u:e2e");
	t.after(() => memory.shutdown());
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

test("e2e: 系统提示含记忆快照（写后刷新）；无 memory 时不注入", async (t) => {
	const dir = mkdtempSync(path.join(tmpdir(), "mpb-e2e-"));
	t.after(() => rmSync(dir, { recursive: true, force: true }));
	const config = fakeConfig(dir);
	const runtime = await createBotRuntime(config, "test-key-no-network");
	const memory = await createMemoryScope(config, runtime.modelRuntime, "bot:u:e2e2");
	t.after(() => memory.shutdown());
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

test("e2e: trusted chats get Pi coding tools and external engines require a host command", async (t) => {
	const dir = mkdtempSync(path.join(tmpdir(), "mpb-coding-"));
	t.after(() => rmSync(dir, { recursive: true, force: true }));
	const project = path.join(dir, "project");
	const state = path.join(dir, "state");
	mkdirSync(project);
	mkdirSync(state);
	writeFileSync(path.join(state, "workspaces.json"), JSON.stringify({ workspaces: { project } }));
	const privateFile = path.join(state, "private.txt");
	writeFileSync(privateFile, "private");
	symlinkSync(privateFile, path.join(project, "linked.txt"));
	linkSync(privateFile, path.join(project, "hardlinked.txt"));
	const config = fakeConfig(state);
	const fakeBin = (engine: string) => {
		const bin = path.join(dir, engine);
		writeFileSync(bin, `#!/bin/sh\ninput=$(cat)\nprintf '%s' "$input" > ${engine}.txt\nprintf '{"result":"${engine} result"}\\n'\n`, { mode: 0o700 });
		return bin;
	};
	config.codingCli = { claude: fakeBin("claude"), agy: fakeBin("agy") };
	const runtime = await createBotRuntime(config, "test-key-no-network");
	const meta = { isGroup: false, fromUserid: "operator" };
	const key = "local:u:coding";
	const toolset = buildChatToolset(config);
	const resource = await createChatResource(config, runtime, { key, meta, trust: "operator", toolset });
	const router = new ChatRouter({ ttlMs: 1000, maxActiveSessions: 1, timeoutMs: 1000, create: async () => resource });
	try {
		const session = resource.session as AgentSession;
		const tools = session.getActiveToolNames();
		for (const name of ["read", "write", "edit", "grep", "find", "ls", "bash"]) assert.ok(tools.includes(name), name);
		assert.ok(!tools.includes("claude_code"));
		assert.match(await router.handle(key, "/work", meta), /scratch/);
		assert.match(await router.handle(key, "/work project", meta), /project/);
		writeFileSync(path.join(project, "报告.txt"), "文档正文");
		assert.match(await router.handle(key, "/doc 报告.txt", meta), /文档正文/);
		assert.match(await router.handle(key, "/doc linked.txt", meta), /当前工作区/);
		assert.match(await router.handle(key, "/pack 报告.txt packed.zip", meta), /已创建 zip/);
		assert.match(await router.handle(key, "/doc packed.zip --member 报告.txt", meta), /文档正文/);
		assert.match(await router.handle(key, "/code --engine unknown do work", meta), /可用引擎/);

		const invoke = async (name: string, params: unknown) => {
			const tool = session.agent.state.tools.find((tool) => tool.name === name)!;
			return tool.execute("test", params);
		};
		const prompt = t.mock.method(session, "prompt", async (text: string) => {
			assert.equal(text, "Compare Claude and Agy, then write a local file");
			await invoke("write", { path: "index.txt", content: "hello Pi" });
			await invoke("edit", { path: "index.txt", edits: [{ oldText: "hello Pi", newText: "hello MiniPiBot" }] });
			const value = await invoke("read", { path: "index.txt" });
			assert.match(JSON.stringify(value.content), /hello MiniPiBot/);
			for (const file of ["linked.txt", "hardlinked.txt", "../state/private.txt", privateFile]) {
				await assert.rejects(invoke("read", { path: file }), /工作区/);
			}
		});
		await router.handle(key, "/code Compare Claude and Agy, then write a local file", meta);
		assert.equal(prompt.mock.callCount(), 1);
		assert.equal(readFileSync(path.join(project, "index.txt"), "utf8"), "hello MiniPiBot");
		assert.throws(() => readFileSync(path.join(project, "claude.txt")), { code: "ENOENT" });
		assert.throws(() => readFileSync(path.join(project, "agy.txt")), { code: "ENOENT" });
		{
			assert.equal(await router.handle(key, "/code --engine claude same workspace", meta), "claude result");
			assert.equal(readFileSync(path.join(project, "claude.txt"), "utf8"), "same workspace");
			assert.throws(() => readFileSync(path.join(project, "agy.txt")), { code: "ENOENT" });
			assert.equal(await router.handle(key, "/code --engine agy second task", meta), "agy result");
			assert.equal(prompt.mock.callCount(), 1);
		}
	} finally { await router.disposeAll(); }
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
	} finally { memory.shutdown(); }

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
		assert.match(Reflect.get(reopened.session, "systemPrompt"), /private-memory-marker/);
	} finally { await reopened.session.dispose(); reopened.shutdown?.(); }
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

test("e2e: 审批模式将白名单外命令转为跨轮批准（管理员单聊）", async (t) => {
	const dir = mkdtempSync(path.join(tmpdir(), "mpb-approval-"));
	t.after(() => rmSync(dir, { recursive: true, force: true }));
	const config = fakeConfig(dir);
	config.bashAllowlist = ["echo *"];
	config.adminUserids = ["admin"];
	const runtime = await createBotRuntime(config, "test-key-no-network");
	const toolset = buildChatToolset(config);
	const meta = { isGroup: false, fromUserid: "admin" };
	const key = "bot:u:admin";
	const executed: string[] = [];
	const gate = new ApprovalGate({
		stateDir: dir,
		isAllowed: (m) => trustFor(m, config) === "admin",
		execute: async (command) => { executed.push(command); return `ran:${command}`; },
	});
	const resource = await createChatResource(config, runtime, { key, meta, trust: "admin", toolset, approvalGate: gate });
	try {
		const session = resource.session as AgentSession;
		const tool = session.agent.state.tools.find((tool) => tool.name === "run_whitelisted_command")!;
		const execute = tool.execute as unknown as
			(id: string, params: { command: string }) => Promise<{ content: { text: string }[] }>;
		const prompt = await execute("id", { command: "ls -la" });
		assert.match(prompt.content[0].text, /\/approve/);
		assert.deepEqual(executed, []);
		assert.match((await gate.handleText({ ...meta, chatKey: key }, "/approve"))?.reply ?? "", /ran:ls -la/);
		assert.deepEqual(executed, ["ls -la"]);
		// 一次性作用域：同命令再次执行需重新批准
		assert.match((await execute("id", { command: "ls -la" })).content[0].text, /\/approve/);
		assert.deepEqual(executed, ["ls -la"]);
		assert.match((await gate.handleText({ ...meta, chatKey: key }, "/approve session"))?.reply ?? "", /ran:ls -la/);
		assert.deepEqual(executed, ["ls -la", "ls -la"]);
		// 会话作用域：同命令免批，由 bash 工具直行（不经 Gate 执行器）
		const third = await execute("id", { command: "ls -la" });
		assert.doesNotMatch(third.content[0].text, /\/approve/);
		assert.deepEqual(executed, ["ls -la", "ls -la"]);
	} finally { resource.detach?.(); await resource.session.dispose(); resource.shutdown?.(); }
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
	} finally { before.detach?.(); await before.session.dispose(); before.shutdown?.(); }

	// 2) 后台完成配对（写 pairings.json）→ trustFor 动态识别为 admin
	writeFileSync(path.join(dir, "pairings.json"), JSON.stringify({ pending: [], admins: ["paired-admin"] }));
	assert.equal(trustFor(meta, config), "admin");

	// 3) 审批模式 + 管理员会话 → run_shell_script 注入（工具可见 + 系统提示引导）
	config.adminUserids = ["paired-admin"];
	const gate = new ApprovalGate({ stateDir: dir, isAllowed: (m) => trustFor(m, config) === "admin",
		execute: async (c) => `ran:${c}` });
	const admin = await createChatResource(config, runtime, { key, meta, trust: "admin", toolset, approvalGate: gate });
	try {
		const session = admin.session as AgentSession;
		const names = session.getActiveToolNames();
		assert.ok(names.includes("run_shell_script"), `审批模式管理员会话应有 run_shell_script: ${names}`);
		assert.ok(names.includes("run_whitelisted_command"));
		assert.ok(names.includes("run_adopted_skill"), "审批模式管理员会话应有 run_adopted_skill（采纳即审批，免重批）");
		assert.ok(session.systemPrompt.includes("run_shell_script"), "系统提示应含脚本工具引导");
	} finally { admin.detach?.(); await admin.session.dispose(); admin.shutdown?.(); }

	// 4) 无审批门禁 → 不注入 run_shell_script（白名单 bash 保持）
	const noGate = await createChatResource(config, runtime, { key, meta, trust: "admin", toolset });
	try {
		const names = (noGate.session as AgentSession).getActiveToolNames();
		assert.ok(!names.includes("run_shell_script"), `无门禁不应注入脚本工具: ${names}`);
	} finally { noGate.detach?.(); await noGate.session.dispose(); noGate.shutdown?.(); }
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

test("e2e: run_shell_script 审批流全链路：脚本失败 → 定位并提交修订稿 → 重新审批 → 核验产物", async (t) => {
	const dir = mkdtempSync(path.join(tmpdir(), "mpb-script-e2e-"));
	t.after(() => rmSync(dir, { recursive: true, force: true }));
	const config = fakeConfig(dir);
	config.adminUserids = ["admin"];
	const runtime = await createBotRuntime(config, "test-key-no-network");
	const toolset = buildChatToolset(config);
	const meta = { isGroup: false, fromUserid: "admin" };
	const key = "bot:u:admin";
	const outputFile = path.join(dir, "report.txt");
	const revised = "printf 'approval-flow-ok\\n' > report.txt\ngrep -Fx approval-flow-ok report.txt";
	const repairPrompts: string[] = [];
	const gate = new ApprovalGate({
		stateDir: dir,
		isAllowed: (m) => trustFor(m, config) === "admin",
		execute: async (command) => `ran:${command}`,
		executeScript: (script) => executeShellScript({ tmpDir: config.tmpDir, cwd: dir, timeoutMs: 5_000 }, script),
		repairScript: createScriptRepair(async (prompt) => {
			repairPrompts.push(prompt);
			return JSON.stringify({ diagnosis: "输入文件不存在，直接生成并检查报告", script: revised });
		}, {}),
	});
	const resource = await createChatResource(config, runtime, { key, meta, trust: "admin", toolset, approvalGate: gate });
	try {
		const session = resource.session as AgentSession;
		assert.equal(resource.trust, "admin", "资源应携带信任档位（/status 展示用）");
		const tool = session.agent.state.tools.find((tool) => tool.name === "run_shell_script")!;
		const execute = tool.execute as unknown as
			(id: string, params: { script: string; goal: string }) => Promise<{ content: { text: string }[] }>;
		assert.match(session.systemPrompt, /脚本执行异常时/);
		assert.match(session.systemPrompt, /先说明理由并询问用户/, "回复规则：影响结果的参数须先询问用户");
		assert.match(session.systemPrompt, /不要转贴完整文档或重复日志/, "回复规则：汇报保持简短");
		const card = await execute("id", { script: "cat missing-input > report.txt", goal: "报告包含 approval-flow-ok" });
		assert.match(card.content[0].text, /想执行以下脚本，需要你的确认/);
		assert.match(card.content[0].text, /```bash/);
		assert.equal(existsSync(outputFile), false, "审批前没有产物");
		const failed = await gate.handleText({ ...meta, chatKey: key }, "/approve");
		assert.match(failed?.reply ?? "", /退出码 1/);
		assert.match(failed?.reply ?? "", /输入文件不存在，直接生成并检查报告/);
		assert.ok(failed?.reply.includes(revised));
		assert.match(repairPrompts[0]!, /报告包含 approval-flow-ok/);
		// 系统 locale 决定 cat 报错文案（en: "No such file"，C.UTF-8: 中文）——两式都接受。
		assert.match(repairPrompts[0]!, /missing-input.*(No such file|没有那个文件或目录)/);
		assert.equal(readFileSync(outputFile, "utf8"), "", "修订稿在再次批准前尚未执行");
		const reply = await gate.handleText({ ...meta, chatKey: key }, "/approve");
		assert.match(reply?.reply ?? "", /脚本已执行完成/);
		assert.match(reply?.reply ?? "", /approval-flow-ok/);
		assert.equal(readFileSync(outputFile, "utf8"), "approval-flow-ok\n");
		assert.equal(repairPrompts.length, 1);
	} finally { resource.detach?.(); await resource.session.dispose(); resource.shutdown?.(); }
});

test("e2e: skill 反思闭环——提案推送 → /skill adopt → 后台构建推送 → 新会话复用", async (t) => {
	const dir = mkdtempSync(path.join(tmpdir(), "mpb-skill-e2e-"));
	t.after(() => rmSync(dir, { recursive: true, force: true }));
	const config = fakeConfig(dir);
	config.skillReflectionTurns = 2;
	const runtime = await createBotRuntime(config, "test-key-no-network");
	const toolset = buildChatToolset(config);
	const meta = { isGroup: false, fromUserid: "u1" };
	const key = "bot:u:u1";
	const notified: Array<{ chatKey: string; text: string }> = [];
	const reflection = new SkillReflection({
		config,
		ask: async (prompt) => {
			assert.match(prompt, /查一下深圳天气/);
			assert.match(prompt, /再查一次深圳天气/);
			return JSON.stringify({ proposals: [{
				skillName: "weather-report",
				title: "天气查询",
				evidence: "两次用户请求查询深圳天气",
				summary: "用 open-meteo 固定 API 查询天气并翻译成人话的流程",
				draft: "## 何时使用\n用户问天气时。\n## 步骤\n1. fetch_url 调 open-meteo\n2. 解析 current 字段并总结\n```bash\necho weather-skill-ok\n```",
			}] });
		},
		notify: async (chatKey, text) => { notified.push({ chatKey, text }); },
	});
	const resource = await createChatResource(config, runtime, { key, meta, trust: "none", toolset, skillReflection: reflection });
	const router = new ChatRouter({
		ttlMs: 1000, maxActiveSessions: 1, timeoutMs: 1000,
		modelRuntime: runtime.modelRuntime,
		commands: [...defaultCommands(), skillCommand(reflection)],
		create: async () => resource,
	});
	(resource.session as AgentSession).agent.streamFunction = (model) => {
		const output = createAssistantMessageEventStream();
		output.end({
			role: "assistant", content: [{ type: "text", text: "天气查询结果" }],
			api: model.api, provider: model.provider, model: model.id, stopReason: "stop", timestamp: Date.now(),
			usage: { input: 0, output: 0, cacheRead: 0, cacheWrite: 0, totalTokens: 0,
				cost: { input: 0, output: 0, cacheRead: 0, cacheWrite: 0, total: 0 } },
		});
		return output;
	};
	try {
		assert.equal(await router.handle(key, "查一下深圳天气", meta), "天气查询结果");
		assert.equal(notified.length, 0);
		assert.equal(await router.handle(key, "再查一次深圳天气", meta), "天气查询结果");
		assert.equal(notified.length, 1);
		assert.match(notified[0]!.text, /weather-report/);
		assert.match(notified[0]!.text, /\/skill adopt/);
		const reply = await router.handle(key, "/skill adopt", meta);
		assert.match(reply, /将在后台构建/);
		assert.equal(existsSync(path.join(dir, "skills", "weather-report", "SKILL.md")), false);
		await reflection.waitForBuilds();
		assert.equal(notified[1]?.chatKey, key);
		assert.match(notified[1]?.text ?? "", /已创建 skill「weather-report」/);
		assert.ok(existsSync(path.join(dir, "skills", "weather-report", "SKILL.md")), "宿主应构建 SKILL.md");
		assert.ok(existsSync(path.join(dir, "skills", "weather-report", "script.sh")), "带 bash 围栏的草稿应落 script.sh");
		assert.equal(readAdoptedScript(config, "weather-report"), "echo weather-skill-ok", "脚本哈希绑定可读回");
		// 4) 复用闭环：新会话自动加载该 skill（进入系统提示，后续对话可直接照做）
		const fresh = await createChatResource(config, runtime, { key, meta, trust: "none", toolset, fresh: true });
		try {
			assert.ok((fresh.session as AgentSession).systemPrompt.includes("weather-report"), "新会话应加载新 skill");
		} finally { fresh.detach?.(); await fresh.session.dispose(); fresh.shutdown?.(); }
	} finally { await router.disposeAll(); }
});

test("e2e: run_adopted_skill 免审批全链路：采纳（含围栏草稿）→ 哈希绑定 → 管理员会话直接执行", async (t) => {
	const dir = mkdtempSync(path.join(tmpdir(), "mpb-adopt-e2e-"));
	t.after(() => rmSync(dir, { recursive: true, force: true }));
	const config = fakeConfig(dir);
	config.adminUserids = ["admin"];
	const runtime = await createBotRuntime(config, "test-key-no-network");
	const toolset = buildChatToolset(config);
	const meta = { isGroup: false, fromUserid: "admin" };
	const key = "bot:u:admin";

	// 1) 反思产出带 bash 围栏的提案 → 用户采纳（采纳即审批，脚本哈希绑定）
	const reflection = new SkillReflection({
		config,
		ask: async () => JSON.stringify({ proposals: [{
			skillName: "disk-report",
			title: "磁盘报告",
			evidence: "记忆中多次磁盘使用查询",
			summary: "固定脚本汇总磁盘并输出",
			draft: "## 步骤\n查询磁盘。\n```bash\necho adopted-skill-ok\n```",
		}] }),
		notify: async () => {},
	});
	await reflection.reflect(key, { appendSystemPrompt: ["用户每周问磁盘使用"] });
	assert.match(reflection.adopt(key), /将在后台构建/);
	await reflection.waitForBuilds();
	assert.equal(readAdoptedScript(config, "disk-report"), "echo adopted-skill-ok");

	// 2) 审批模式管理员会话：run_adopted_skill 直接执行（无审批卡环节）
	const gate = new ApprovalGate({ stateDir: dir, isAllowed: (m) => trustFor(m, config) === "admin", execute: async (c) => `ran:${c}` });
	const resource = await createChatResource(config, runtime, { key, meta, trust: "admin", toolset, approvalGate: gate });
	try {
		const session = resource.session as AgentSession;
		const tool = session.agent.state.tools.find((tool) => tool.name === "run_adopted_skill")!;
		const execute = tool.execute as unknown as
			(id: string, params: { skillName: string }) => Promise<{ content: { text: string }[] }>;
		const result = await execute("id", { skillName: "disk-report" });
		assert.match(result.content[0].text, /adopted-skill-ok/, "采纳脚本免审批直接执行");
		// 3) 未采纳名字 → 引导文案（不执行）
		const miss = await execute("id", { skillName: "not-adopted" });
		assert.match(miss.content[0].text, /未找到可执行的已采纳脚本/);
	} finally { resource.detach?.(); await resource.session.dispose(); resource.shutdown?.(); }

	// 4) 篡改脚本（内容漂移）→ 哈希不匹配 → 拒绝执行（防 TOCTOU）
	const script = path.join(dir, "skills", "disk-report", "script.sh");
	writeFileSync(script, "echo tampered");
	const gate2 = new ApprovalGate({ stateDir: dir, isAllowed: (m) => trustFor(m, config) === "admin", execute: async (c) => `ran:${c}` });
	const drifted = await createChatResource(config, runtime, { key, meta, trust: "admin", toolset, approvalGate: gate2 });
	try {
		const tool = (drifted.session as AgentSession).agent.state.tools.find((tool) => tool.name === "run_adopted_skill")!;
		const execute = tool.execute as unknown as
			(id: string, params: { skillName: string }) => Promise<{ content: { text: string }[] }>;
		const result = await execute("id", { skillName: "disk-report" });
		assert.match(result.content[0].text, /未找到可执行的已采纳脚本.*内容已被修改/);
		assert.doesNotMatch(result.content[0].text, /tampered/, "漂移脚本不执行");
	} finally { drifted.detach?.(); await drifted.session.dispose(); drifted.shutdown?.(); }
});

test("e2e: 去沙箱后编码 bash 门禁——敏感/硬拒文本拒绝；审批模式出卡、/approve 放行执行", async (t) => {
	const dir = mkdtempSync(path.join(tmpdir(), "mpb-coding-gate-"));
	t.after(() => rmSync(dir, { recursive: true, force: true }));
	const project = path.join(dir, "project");
	const state = path.join(dir, "state");
	mkdirSync(project);
	mkdirSync(state);
	writeFileSync(path.join(state, "workspaces.json"), JSON.stringify({ workspaces: { project } }));
	const config = fakeConfig(state);
	config.adminUserids = ["admin"];
	config.execReviewer = false; // 无 reviewer：审批链直接出卡（fail-closed 可预测）
	config.sensitivePatterns = [".env"];
	config.shellHardDeny = ["mkfs*"];
	const runtime = await createBotRuntime(config, "test-key-no-network");
	const toolset = buildChatToolset(config);
	const meta = { isGroup: false, fromUserid: "admin" };
	const key = "bot:u:admin-coding";
	const workspace = new CodingWorkspace(config, "e2e-coding");
	workspace.select("project");
	const gate = new ApprovalGate({
		stateDir: state,
		isAllowed: (m) => trustFor(m, config) === "admin",
		execute: async (command) => `ran:${command}`,
	});
	const resource = await createChatResource(config, runtime, { key, meta, trust: "admin", toolset, workspace, approvalGate: gate });
	try {
		const session = resource.session as AgentSession;
		const names = session.getActiveToolNames();
		assert.ok(names.includes("bash"), "编码 bash 应注入（去沙箱后全平台）");
		const invoke = async (name: string, params: unknown) => {
			const tool = session.agent.state.tools.find((tool) => tool.name === name)!;
			return tool.execute("test", params);
		};
		// 1) 敏感命令：文本扫描拒绝（输出含 DENIED，不执行）
		const sensitive = await invoke("bash", { command: "cat .env" });
		assert.match(JSON.stringify(sensitive), /DENIED/, "敏感命令拒绝文本进 bash 工具结果");
		// 2) 硬拒命令：文本扫描拒绝
		const hard = await invoke("bash", { command: "mkfs.ext4 /dev/sda" });
		assert.match(JSON.stringify(hard), /FORBIDDEN/);
		// 3) 普通命令（无 reviewer）：审批卡文本（本轮不执行）
		const card = await invoke("bash", { command: "echo coding-e2e-gated" });
		assert.match(JSON.stringify(card), /想执行以下命令，需要你的确认/);
		assert.match(JSON.stringify(card), /标记原因：/);
		assert.doesNotMatch(JSON.stringify(card), /coding-e2e-gated", "exitCode":0|coding-e2e-gated\n?"/, "卡轮不执行命令");
		// 4) 用户 /approve → gate.execute 执行（shell 直跑）
		const reply = await gate.handleText({ ...meta, chatKey: key }, "/approve");
		assert.match(reply?.reply ?? "", /ran:echo coding-e2e-gated/);
	} finally { resource.detach?.(); await resource.session.dispose(); resource.shutdown?.(); }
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
		assert.ok(prompt.includes("memory_add"), "能力自述列出实际工具");
		assert.ok(prompt.includes("没有执行/联网工具"), "能力自述含边界声明");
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
