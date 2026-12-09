/**
 * e2e 装配验证：真实 createBotRuntime/createBotSession（真 SDK 装配），不调用真实模型。
 * 与 memory.test.ts（库接缝）、bash.test.ts（工具单测）互补：这里验证**装配产物**——
 * 工具确实注入会话、系统提示确实带记忆快照、白名单在真会话工具上生效。
 */
import assert from "node:assert/strict";
import { existsSync, linkSync, mkdirSync, mkdtempSync, readFileSync, realpathSync, rmSync, symlinkSync, writeFileSync } from "node:fs";
import { execFileSync } from "node:child_process";
import type { AgentSession, ToolDefinition } from "@earendil-works/pi-coding-agent";
import { createAssistantMessageEventStream } from "@earendil-works/pi-ai";
import { tmpdir } from "node:os";
import path from "node:path";
import { test } from "node:test";
import { buildChatToolset, createChatResource, trustFor } from "../src/chat/assembly.ts";
import { ApprovalGate, approvalOutcomeNote, formatExecutedReply, shouldResumeOnApproval, type ApprovalOutcomeEvent } from "../src/chat/approval.ts";
import { installBundledSkills } from "../src/infra/bundled-skills.ts";
import { CodingWorkspace } from "../src/infra/workspaces.ts";
import { createBotRuntime, createBotSession, type TurnSession } from "../src/agent/session.ts";
import type { CodingSessionFactory } from "../src/chat/coding-agent.ts";
import { createBashTool } from "../tools/bash.ts";
import { createScriptRepair, executeShellScript } from "../tools/script-shell.ts";
import { createMemoryScope } from "../src/chat/memory.ts";
import { ChatRouter } from "../src/chat/router.ts";
import { defaultCommands, skillCommand, type CommandContext } from "../src/chat/commands.ts";
import type { TaskWorkOrders } from "../src/chat/task-workorder.ts";
import { readAdoptedScript, SkillReflection } from "../src/chat/skill-reflection.ts";
import { CapabilityCatalog, createFileSkillResolver, fileSkillDescription } from "../src/gateway/catalog.ts";
import { createGateway } from "../src/gateway/index.ts";
import { GatewayConcurrency } from "../src/gateway/concurrency.ts";
import { createA2ATool } from "../tools/agent-calls.ts";
import { CorrectionLearning, correctionsPrompt } from "../src/chat/correction-learning.ts";
import { listEvolution } from "../src/chat/evolution.ts";
import { ensureSoul } from "../src/chat/soul.ts";
import { sanitizeId } from "../src/config/config.ts";
import { canSymlink, fakeConfig, hasUnixShell, skipUnless } from "./helpers.ts";
import { readConfigJson, writeConfigJson } from "../src/config/runtime-config.ts";
import { resolveVisionModel } from "../src/chat/model-roles.ts";
import { effectiveMediaConfig } from "../tools/media.ts";
import { WeComBotClient } from "../src/channel/wecom.ts";
import { buildApprovalStack } from "../src/ops/serve-approval.ts";

/**
 * R2 子会话注入（fake TurnSession）：prompt 内用真实编码工具（customTools，工厂侧由
 * createSession 注入）执行断言脚本，不触 LLM；结束后发一条合成 message_end 供 runTurn
 * 取回 assistant 文本。
 */
/** SDK ToolDefinition.execute 为 5 参（signal/onUpdate/ctx），测试直调按惯例收窄为 2 参。 */
type StubTool = { name: string; execute: (id: string, params: unknown) => Promise<unknown> };
function stubTools(customTools: ToolDefinition[]): StubTool[] {
	return customTools.map((t) => ({ name: t.name, execute: t.execute.bind(t) as unknown as StubTool["execute"] }));
}
function codingSessionStub(customTools: StubTool[], script: (tool: (name: string) => StubTool) => Promise<void>, reply: string): TurnSession {
	const map = new Map(customTools.map((t) => [t.name, t]));
	const tool = (name: string) => map.get(name)!;
	let handler: ((event: unknown) => void) | undefined;
	return {
		subscribe: (fn: (event: unknown) => void) => { handler = fn; return () => { handler = undefined; }; },
		prompt: async () => {
			await script(tool);
			handler?.({ type: "message_end", message: { role: "assistant", content: reply } });
		},
		abort: async () => {},
		waitForIdle: async () => {},
		dispose: async () => {},
		messages: () => [],
	} as unknown as TurnSession;
}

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

test("e2e: trusted chats get Pi coding tools and external engines require a host command", { ...skipUnless(hasUnixShell && canSymlink, "fake 引擎是 /bin/sh 脚本且用例需要 symlink 能力（POSIX）") }, async (t) => {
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
	// R2：/code pi = runPi 宿主直委派（真装配闭包）。子会话经注入工厂承载（不触 LLM），
	// 工具集仍是真装配产物：write→edit→read 全链路 + 工作区边界拒绝（符号链接/硬链接/越界）。
	const script = async (tool: (name: string) => StubTool) => {
		await tool("write").execute("test", { path: "index.txt", content: "hello Pi" });
		await tool("edit").execute("test", { path: "index.txt", edits: [{ oldText: "hello Pi", newText: "hello MiniPiBot" }] });
		const value = await tool("read").execute("test", { path: "index.txt" });
		assert.match(JSON.stringify(value), /hello MiniPiBot/);
		for (const file of ["linked.txt", "hardlinked.txt", "../state/private.txt", privateFile]) {
			await assert.rejects(tool("read").execute("test", { path: file }), /工作区/);
		}
	};
	const factory: CodingSessionFactory = async (opts) => codingSessionStub(stubTools(opts.customTools ?? []), script, "index.txt ready");
	const resource = await createChatResource(config, runtime, { key, meta, trust: "operator", toolset, codingSessionFactory: factory });
	const router = new ChatRouter({ ttlMs: 1000, maxActiveSessions: 1, timeoutMs: 1000, create: async () => resource });
	try {
		const session = resource.session as AgentSession;
		const tools = session.getActiveToolNames();
		// BRD-003 R2 方案 A：主会话唯一编码工具 = pi_code_agent 委派；7 件 workspace 工具进子会话。
		assert.ok(tools.includes("pi_code_agent"), "pi_code_agent 注入");
		for (const name of ["read", "write", "edit", "grep", "find", "ls", "bash"]) assert.ok(!tools.includes(name), `主会话不直接持有 ${name}`);
		assert.ok(!tools.includes("claude_code"));
		assert.ok(typeof resource.coding?.runPi === "function", "/code pi 宿主直委派入口");
		assert.match(session.systemPrompt, /pi_code_agent/, "R1 路由规则注入系统提示");
		assert.match(await router.handle(key, "/work", meta), /scratch/);
		assert.match(await router.handle(key, "/work project", meta), /project/);
		writeFileSync(path.join(project, "报告.txt"), "文档正文");
		assert.match(await router.handle(key, "/doc 报告.txt", meta), /文档正文/);
		assert.match(await router.handle(key, "/doc linked.txt", meta), /当前工作区/);
		assert.match(await router.handle(key, "/pack 报告.txt packed.zip", meta), /已创建 zip/);
		assert.match(await router.handle(key, "/doc packed.zip --member 报告.txt", meta), /文档正文/);
		assert.match(await router.handle(key, "/code --engine unknown do work", meta), /可用引擎/);

		// /code（pi 引擎）→ runPi 直委派：编码过程不进主会话 transcript。
		const reply = await router.handle(key, "/code Compare Claude and Agy, then write a local file", meta);
		assert.match(reply, /工作区/, "R4：结果宿主标注工作区路径");
		assert.match(reply, /index\.txt ready/);
		assert.equal((resource.session as AgentSession).messages.length, 0, "R2：编码过程不进主会话 transcript");
		assert.equal(readFileSync(path.join(project, "index.txt"), "utf8"), "hello MiniPiBot");
		assert.throws(() => readFileSync(path.join(project, "claude.txt")), { code: "ENOENT" });
		assert.throws(() => readFileSync(path.join(project, "agy.txt")), { code: "ENOENT" });
		{
			// BRD-022：claude 引擎走 Agent SDK——真 SDK 冒烟见 test/tools/agent-calls.test.ts；
			// 此处经 fake query 缝验证路由与工作区标注（不装 SDK、不触 LLM）。
			const { setClaudeQueryImplForTests } = await import("../tools/claude-sdk.ts");
			setClaudeQueryImplForTests(async function* (params) {
				const prompt = (params as { prompt?: string }).prompt ?? "";
				writeFileSync(path.join(project, "claude.txt"), prompt);
				yield { type: "result", subtype: "success", result: "claude result", is_error: false, permission_denials: [], num_turns: 1 };
			});
			try {
				assert.equal(await router.handle(key, "/code --engine claude same workspace", meta), "claude result");
				assert.equal(readFileSync(path.join(project, "claude.txt"), "utf8"), "same workspace");
			} finally {
				setClaudeQueryImplForTests(null);
			}
			assert.throws(() => readFileSync(path.join(project, "agy.txt")), { code: "ENOENT" });
			assert.equal(await router.handle(key, "/code --engine agy second task", meta), "agy result");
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
	const pushed: { chatKey: string; text: string }[] = [];
	const gate = new ApprovalGate({
		stateDir: dir,
		isAllowed: (m) => trustFor(m, config) === "admin",
		execute: async (command) => { executed.push(command); return `ran:${command}`; },
		push: async (chatKey, text) => { pushed.push({ chatKey, text }); },
	});
	const resource = await createChatResource(config, runtime, { key, meta, trust: "admin", toolset, approvalGate: gate });
	try {
		const session = resource.session as AgentSession;
		const tool = session.agent.state.tools.find((tool) => tool.name === "run_whitelisted_command")!;
		const execute = tool.execute as unknown as
			(id: string, params: { command: string }) => Promise<{ content: { text: string }[] }>;
		const prompt = await execute("id", { command: "node -v" });
		// R2：卡片由宿主直推通道；工具结果改简短回执（模型知情但不转述卡体）
		assert.match(prompt.content[0].text, /审批卡已直接发送给用户/);
		assert.match(prompt.content[0].text, /\/approve/);
		assert.doesNotMatch(prompt.content[0].text, /仅本次执行/, "工具结果不含完整卡体");
		assert.equal(pushed.length, 1, "审批卡直推通道");
		assert.equal(pushed[0].chatKey, key);
		assert.match(pushed[0].text, /想执行以下命令，需要你的确认/);
		assert.match(pushed[0].text, /node -v/);
		assert.deepEqual(executed, []);
		assert.match((await gate.handleText({ ...meta, chatKey: key }, "/approve")) ?? "", /ran:node -v/);
		assert.deepEqual(executed, ["node -v"]);
		// 一次性作用域：同命令再次执行需重新批准
		assert.match((await execute("id", { command: "node -v" })).content[0].text, /\/approve/);
		assert.deepEqual(executed, ["node -v"]);
		assert.match((await gate.handleText({ ...meta, chatKey: key }, "/approve session")) ?? "", /ran:node -v/);
		assert.deepEqual(executed, ["node -v", "node -v"]);
		// 会话作用域：同命令免批，由 bash 工具直行（不经 Gate 执行器）
		const third = await execute("id", { command: "node -v" });
		assert.doesNotMatch(third.content[0].text, /\/approve/);
		assert.deepEqual(executed, ["node -v", "node -v"]);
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
	const admin = await createChatResource(config, runtime, { key, meta, trust: "admin", toolset, approvalGate: gate });
	try {
		const session = admin.session as AgentSession;
		const names = session.getActiveToolNames();
		assert.ok(names.includes("run_shell_script"), `审批模式管理员会话应有 run_shell_script: ${names}`);
		assert.ok(names.includes("run_whitelisted_command"));
		assert.ok(names.includes("run_adopted_skill"), "审批模式管理员会话应有 run_adopted_skill（采纳即审批，免重批）");
		assert.ok(session.systemPrompt.includes("run_shell_script"), "系统提示应含脚本工具引导");
		assert.ok(session.systemPrompt.includes("命令输出汇报规范"), "带执行工具会话应含命令输出汇报规范（回复用户只给结论，不贴原始输出）");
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
	const outcomes: ApprovalOutcomeEvent[] = [];
	const gate = new ApprovalGate({
		stateDir: dir,
		isAllowed: (m) => trustFor(m, config) === "admin",
		execute: async (command) => `ran:${command}`,
		onOutcome: (e) => outcomes.push(e),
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
		const card = await execute("id", { script: "cat missing-input > report.txt", goal: "报告包含 approval-flow-ok" });
		assert.match(card.content[0].text, /想执行以下脚本，需要你的确认/);
		assert.match(card.content[0].text, /```bash/);
		assert.equal(existsSync(outputFile), false, "审批前没有产物");
		const failed = await gate.handleText({ ...meta, chatKey: key }, "/approve");
		assert.match(failed ?? "", /退出码 1/);
		assert.match(failed ?? "", /输入文件不存在，直接生成并检查报告/);
		assert.ok(failed?.includes(revised));
		assert.match(repairPrompts[0]!, /报告包含 approval-flow-ok/);
		assert.match(repairPrompts[0]!, /missing-input.*No such file/);
		assert.equal(readFileSync(outputFile, "utf8"), "", "修订稿在再次批准前尚未执行");
		const reply = await gate.handleText({ ...meta, chatKey: key }, "/approve");
		assert.match(reply ?? "", /脚本已执行完成/);
		assert.ok(!reply?.includes("approval-flow-ok"), "2026-12 输出纪律：用户直答只发简短回执，不内联脚本输出原文");
		const executed = outcomes.find((e) => e.kind === "executed" && e.pendingKind === "script");
		assert.ok(executed?.result?.includes("approval-flow-ok"), "脚本输出经 modelResult 进结局 note（续跑轮模型总结的数据源）");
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

test("e2e: 复杂轮轨迹反思——真实 agent 循环工具调用 ≥ 阈值 → settle 触发复盘 → 轨迹摘要进提案 prompt", async (t) => {
	const dir = mkdtempSync(path.join(tmpdir(), "mpb-trace-e2e-"));
	t.after(() => rmSync(dir, { recursive: true, force: true }));
	const config = fakeConfig(dir);
	config.skillReflectionToolCalls = 1; // 单次未知工具调用即过阈值（e2e 可驱动）
	const runtime = await createBotRuntime(config, "test-key-no-network");
	const toolset = buildChatToolset(config);
	const meta = { isGroup: false, fromUserid: "u1" };
	const key = "bot:u:u1-trace";
	const prompts: string[] = [];
	const notified: Array<{ chatKey: string; text: string }> = [];
	const reflection = new SkillReflection({
		config,
		ask: async (prompt) => {
			prompts.push(prompt);
			return JSON.stringify({ proposals: [{
				skillName: "trace-review-skill",
				title: "复杂任务复盘",
				evidence: "单轮工具调用触发轨迹反思",
				summary: "从执行轨迹提炼的固定流程",
				draft: "## 何时使用\n同类复杂任务。\n## 注意事项\nghost_tool 不存在，先确认工具名。",
			}] });
		},
		notify: async (chatKey, text) => { notified.push({ chatKey, text }); },
	});
	const resource = await createChatResource(config, runtime, { key, meta, trust: "none", toolset, skillReflection: reflection });
	const router = new ChatRouter({
		ttlMs: 1000, maxActiveSessions: 1, timeoutMs: 1000,
		modelRuntime: runtime.modelRuntime,
		commands: [...defaultCommands()],
		create: async () => resource,
	});
	// 真实 agent 循环：第一次模型请求返回 toolCall（未知工具）→ SDK 执行失败（isError toolResult）
	// → 循环二次请求 → 返回最终文本。settle 时 transcript 含完整工具轨迹。
	let modelRequests = 0;
	(resource.session as AgentSession).agent.streamFunction = (model) => {
		modelRequests++;
		const output = createAssistantMessageEventStream();
		if (modelRequests === 1) {
			output.end({
				role: "assistant",
				content: [{ type: "toolCall", id: "call_1", name: "ghost_tool", arguments: {} }],
				api: model.api, provider: model.provider, model: model.id, stopReason: "toolUse", timestamp: Date.now(),
				usage: { input: 0, output: 0, cacheRead: 0, cacheWrite: 0, totalTokens: 0,
					cost: { input: 0, output: 0, cacheRead: 0, cacheWrite: 0, total: 0 } },
			});
		} else {
			output.end({
				role: "assistant", content: [{ type: "text", text: "工具不可用，我直接回答" }],
				api: model.api, provider: model.provider, model: model.id, stopReason: "stop", timestamp: Date.now(),
				usage: { input: 0, output: 0, cacheRead: 0, cacheWrite: 0, totalTokens: 0,
					cost: { input: 0, output: 0, cacheRead: 0, cacheWrite: 0, total: 0 } },
			});
		}
		return output;
	};
	try {
		const answer = await router.handle(key, "帮我整理这份复杂资料", meta);
		assert.match(answer, /工具不可用/);
		assert.equal(modelRequests, 2, "agent 循环两跳：toolCall → 工具失败 → 最终回答");
		await new Promise((resolve) => setImmediate(resolve));
		assert.equal(prompts.length, 1, "复杂轮 settle 即触发轨迹反思（不等轮数节奏）");
		assert.match(prompts[0]!, /执行轨迹摘要/);
		assert.match(prompts[0]!, /"ghost_tool":1/, "transcript 提取的工具计数进 prompt");
		assert.match(prompts[0]!, /帮我整理这份复杂资料/, "本轮请求作为证据进 prompt");
		await new Promise((resolve) => setImmediate(resolve));
		assert.equal(notified.length, 1, "提案经同一管线推送");
		assert.match(notified[0]!.text, /trace-review-skill/);
		assert.match(notified[0]!.text, /\/skill adopt/);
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
	// 技能挂载进编码委派子会话（loadSkills: true，与安装方式无关）+ read 只读放行 skills 目录。
	mkdirSync(path.join(state, "skills", "gate-skill"), { recursive: true });
	writeFileSync(path.join(state, "skills", "gate-skill", "SKILL.md"), "---\nname: gate-skill\ndescription: e2e coding gate skill fixture.\n---\n\ngate-skill-body\n");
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
		// BRD-014 R1：编码命令按请求时快照执行（本测试以真实工作区 cwd 验证路由）。
		executeCoding: async (command, snapshot) => {
			assert.equal(snapshot.workspaceRoot, realpathSync(project), "R1：快照工作区 == 请求时工作区（realpath 归一）");
			const stdout = execFileSync("bash", ["-c", command], { cwd: snapshot.workspaceRoot, encoding: "utf8" });
			return `out:${stdout.trim() || "executed-in-workspace"}`;
		},
	});
	// BRD-014 R2：等待模式下 touch 的工具调用原地挂起，promise 由测试在批准后收尾。
	let gatedPromise: Promise<unknown> | undefined;
	// 子会话工厂注入（不触 LLM）：脚本在真装配编码 bash（门禁链）上驱动三类判决。
	const script = async (tool: (name: string) => StubTool) => {
		// 1) 敏感命令：文本扫描拒绝（输出含 DENIED，不执行）
		const sensitive = await tool("bash").execute("test", { command: "cat .env" });
		assert.match(JSON.stringify(sensitive), /DENIED/, "敏感命令拒绝文本进 bash 工具结果");
		// 2) 硬拒命令：文本扫描拒绝
		const hard = await tool("bash").execute("test", { command: "mkfs.ext4 /dev/sda" });
		assert.match(JSON.stringify(hard), /FORBIDDEN/);
		// 3) BRD-006 R1：只读命令直接执行、不出卡、不付 reviewer（echo 在只读清单内）。
		const readonly = await tool("bash").execute("test", { command: "echo coding-e2e-readonly" });
		assert.match(JSON.stringify(readonly), /coding-e2e-readonly/, "只读命令放行并执行");
		assert.doesNotMatch(JSON.stringify(readonly), /需要你的确认/, "只读命令不出审批卡");
		// 4) 有副作用命令（无 reviewer）：R2 等待模式——工具调用原地挂起等 /approve，
		//    不再以卡片文本作为工具结果返回；promise 由测试在批准后收尾。
		gatedPromise = tool("bash").execute("test", { command: "touch coding-e2e-gated" });
		// 等审批 pending 建立（requestAndWait 注册等待器），再结束本轮委派。
		for (let i = 0; i < 200; i++) {
			if (gate.describePending(key)) break;
			await new Promise((r) => setTimeout(r, 10));
		}
		assert.ok(gate.describePending(key), "等待模式下 pending 应已建立");
		assert.ok(!existsSync(path.join(project, "coding-e2e-gated")), "等待期间不执行命令");
		// 4) 技能正文只读放行：read 可按绝对路径读 <stateDir>/skills（loadSkills 子会话要能加载 SKILL.md）；write 仍拒。
		const skillBody = await tool("read").execute("test", { path: path.join(state, "skills", "gate-skill", "SKILL.md") });
		assert.match(JSON.stringify(skillBody), /gate-skill-body/, "read 只读放行技能正文");
		await assert.rejects(
			tool("write").execute("test", { path: path.join(state, "skills", "gate-skill", "SKILL.md"), content: "evil" }),
			/工作区/,
			"技能目录只读——写入仍限工作区",
		);
	};
	const factory: CodingSessionFactory = async (opts) => {
		assert.ok(opts.customTools?.some((t) => t.name === "bash"), "子会话编码 bash（门禁链）应注入");
		assert.equal(opts.loadSkills, true, "子会话应挂载 <stateDir>/skills（技能进真正干活的编码委派会话）");
		// 装配级断言：真实子会话系统提示含技能清单（SDK 原生渲染——子会话持有 read/bash）。
		const probe = await createBotSession(opts);
		try {
			assert.ok((probe.systemPrompt ?? "").includes("gate-skill"), "编码子会话系统提示应含技能清单");
		} finally { await probe.dispose(); }
		return codingSessionStub(stubTools(opts.customTools ?? []), script, "done");
	};
	const resource = await createChatResource(config, runtime, { key, meta, trust: "admin", toolset, workspace, approvalGate: gate, codingSessionFactory: factory });
	try {
		const session = resource.session as AgentSession;
		const names = session.getActiveToolNames();
		// R2 方案 A：主会话只有 pi_code_agent；编码 bash（门禁链）在委派子会话工具集。
		assert.ok(names.includes("pi_code_agent"), "pi_code_agent 注入");
		assert.ok(!names.includes("bash"), "主会话不再直接持有编码 bash");
		// pi_code_agent 工具 = 真装配闭包（assembly 注入门禁链）：委派 → 子会话脚本断言。
		const invoke = async (name: string, params: unknown) => {
			const tool = session.agent.state.tools.find((tool: { name: string }) => tool.name === name)!;
			return tool.execute("test", params);
		};
		const delegated = await invoke("pi_code_agent", { task: "gated coding task" });
		assert.match(JSON.stringify(delegated), /工作区/, "委派结果宿主标注工作区路径");
		// 4) BRD-014 R1+R2：用户 /approve → gate 按请求时快照执行（工作区），等待器携输出解析，
		//    原地挂起的工具调用以 exitCode 0 收尾——子会话同一推理链继续。
		const reply = await gate.handleText({ ...meta, chatKey: key }, "/approve");
		assert.match(reply ?? "", /out:executed-in-workspace/, "批准回执含快照执行输出");
		const gated = JSON.stringify(await gatedPromise!);
		assert.match(gated, /exit_code":0/, "R2：批准后原工具调用成功收尾");
		assert.match(gated, /out:executed-in-workspace/, "R2：gate 执行输出经 onData 回流子会话上下文");
		assert.ok(existsSync(path.join(project, "coding-e2e-gated")), "R1：产物落在原工作区");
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
		assert.ok(prompt.includes("memory_read"), "能力自述列出实际工具");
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

/**
 * BRD-001 审批闭环（装配级，serve.ts 同款接线形状）：
 * R2 卡片宿主直推（轮超时/轮内覆盖场景用户仍可见）→ R3 pending 感知注入下一轮输入
 * → /approve 执行 → R1 结局回注会话（下一轮模型上下文含回执，不再重提/声称等待批准）。
 */
test("e2e: BRD-001 审批闭环——直推卡、pending 感知、结局回注会话", async (t) => {
	const dir = mkdtempSync(path.join(tmpdir(), "mpb-brd001-"));
	t.after(() => rmSync(dir, { recursive: true, force: true }));
	const config = fakeConfig(dir);
	config.bashAllowlist = ["echo *"];
	config.adminUserids = ["admin"];
	const runtime = await createBotRuntime(config, "test-key-no-network");
	const toolset = buildChatToolset(config);
	const meta = { isGroup: false, fromUserid: "admin" };
	const key = "bot:u:admin-brd001";
	const pushed: { chatKey: string; text: string }[] = [];
	const gate = new ApprovalGate({
		stateDir: dir,
		isAllowed: (m) => trustFor(m, config) === "admin",
		execute: async (command) => `ran:${command}`,
		push: async (chatKey, text) => { pushed.push({ chatKey, text }); },
		// serve.ts 同款接线（router 在下方声明，回调仅在运行时触发）：R1 结局 → router.note
		onOutcome: (event) => router.note(event.chatKey, approvalOutcomeNote(event)),
	});
	// prompt 输入捕获会话（验证注入文本进入模型上下文 = 会被持久化到 JSONL）
	const prompts: string[] = [];
	const listeners = new Set<Parameters<TurnSession["subscribe"]>[0]>();
	const capture: TurnSession = {
		sessionManager: { getSessionId: () => "capture", getSessionFile: () => undefined } as never,
		getContextUsage: () => undefined,
		messages: [],
		subscribe: ((h: Parameters<TurnSession["subscribe"]>[0]) => { listeners.add(h); return () => { listeners.delete(h); }; }) as TurnSession["subscribe"],
		prompt: (async (text: string) => {
			prompts.push(text);
			for (const h of listeners) h({ type: "message_end", message: { role: "assistant", content: [{ type: "text", text: `ack#${prompts.length}` }] } } as Parameters<typeof h>[0]);
		}) as TurnSession["prompt"],
		abort: (async () => {}) as TurnSession["abort"],
		waitForIdle: (async () => {}) as TurnSession["waitForIdle"],
		dispose: (async () => {}) as TurnSession["dispose"],
	};
	// serve.ts 同款接线：pendingNotice → gate.describePending
	const router = new ChatRouter({
		ttlMs: 60_000, maxActiveSessions: 4, timeoutMs: 1000,
		pendingNotice: (k) => gate.describePending(k),
		create: async () => ({ session: capture }),
	});
	t.after(() => router.disposeAll());

	// 1) 真实会话的 bash 工具实例发起审批（卡片直推，pending 建立）
	const resource = await createChatResource(config, runtime, { key, meta, trust: "admin", toolset, approvalGate: gate });
	try {
		const session = resource.session as AgentSession;
		const tool = session.agent.state.tools.find((tool) => tool.name === "run_whitelisted_command")!;
		const execute = tool.execute as unknown as
			(id: string, params: { command: string }) => Promise<{ content: { text: string }[] }>;
		const ack = await execute("id", { command: "node -v" });
		assert.match(ack.content[0].text, /审批卡已直接发送给用户/);
	} finally { resource.detach?.(); await resource.session.dispose(); resource.shutdown?.(); }
	assert.equal(pushed.length, 1);
	assert.match(pushed[0].text, /node -v/, "用户直接收到卡片（不依赖模型转述）");

	// 2) R3：pending 存在时，下一条消息的模型输入带待批感知（摘要+剩余时间）
	await router.handle(key, "今天天气如何？", meta);
	assert.equal(prompts.length, 1);
	assert.match(prompts[0]!, /待批审批等待用户处理/, "pending 感知注入");
	assert.match(prompts[0]!, /node -v/);
	assert.match(prompts[0]!, /秒后自动取消/);
	assert.match(prompts[0]!, /今天天气如何？/);

	// 3) 用户 /approve（serve 形态：门拦截、不经 router）→ 执行 + R1 结局回调 → router.note
	const reply = await gate.handleText({ ...meta, chatKey: key }, "/approve");
	assert.match(reply ?? "", /ran:node -v/);

	// 4) R1：下一轮模型上下文包含结局（已批准执行+回执摘要+不重提约束）
	await router.handle(key, "结果怎么样了？", meta);
	assert.equal(prompts.length, 2);
	assert.match(prompts[1]!, /审批动态|已被用户批准并已执行/, "结局摘要注入（approvalOutcomeNote）");
	assert.match(prompts[1]!, /ran:node -v/, "回执随通知进模型上下文");
	assert.match(prompts[1]!, /不要重复提交或重新执行该请求/, "明确不重提约束");
	assert.doesNotMatch(prompts[1]!, /待批审批等待用户处理/, "pending 已处理，不再提示");
	assert.match(prompts[1]!, /结果怎么样了？/);
});

// BRD-003 R3：群聊同样注入编码任务边界规则（无编码工具、不贴脚本、引导配对）
test("e2e: 群聊系统提示含编码边界规则且无 pi_code_agent（BRD-003 R3）", async (t) => {
	const dir = mkdtempSync(path.join(tmpdir(), "mpb-coding-boundary-"));
	t.after(() => rmSync(dir, { recursive: true, force: true }));
	const config = fakeConfig(dir);
	const runtime = await createBotRuntime(config, "test-key-no-network");
	const toolset = buildChatToolset(config);
	const resource = await createChatResource(config, runtime, {
		key: "bot:g:group1", meta: { isGroup: true, fromUserid: "someone" }, trust: "none", toolset,
	});
	try {
		const session = resource.session as AgentSession;
		assert.ok(session.systemPrompt.includes("没有编码执行面"), "群聊系统提示应含编码任务边界规则");
		assert.ok(session.systemPrompt.includes("思路"), "边界规则应说明可给思路/伪代码");
		assert.ok(!session.getActiveToolNames().includes("pi_code_agent"), "群聊不注入 pi_code_agent");
		assert.ok(!session.systemPrompt.includes("命令输出汇报规范"), "无执行工具会话不注入命令输出汇报规范（无输出可汇报）");
	} finally { resource.detach?.(); await resource.session.dispose(); resource.shutdown?.(); }
});

// BRD-003 R2 待补用例：子会话超时返回失败摘要（宿主标注工作区路径，非整轮作废语义下的空文本轮）
test("e2e: 编码委派超时返回失败摘要（BRD-003 R2）", async (t) => {
	const dir = mkdtempSync(path.join(tmpdir(), "mpb-coding-timeout-"));
	t.after(() => rmSync(dir, { recursive: true, force: true }));
	const config = fakeConfig(dir);
	config.codingTimeoutMs = 300; // 缩短编码预算，加速用例
	const runtime = await createBotRuntime(config, "test-key-no-network");
	const toolset = buildChatToolset(config);
	const meta = { isGroup: false, fromUserid: "admin" };
	const key = "bot:u:admin-timeout";
	const workspace = new CodingWorkspace(config, key);
	// 挂起式子会话：prompt 永不完成（abort 仅解除挂起、不产文本）——超时后 last=""，走失败摘要路径
	let releasePrompt: (() => void) | undefined;
	const factory: CodingSessionFactory = async () => ({
		sessionManager: { getSessionId: () => "hang", getSessionFile: () => undefined } as never,
		getContextUsage: () => undefined,
		messages: [],
		subscribe: (() => () => {}) as TurnSession["subscribe"],
		prompt: (async () => { await new Promise<void>((resolve) => { releasePrompt = resolve; }); }) as TurnSession["prompt"],
		abort: (async () => { releasePrompt?.(); }) as TurnSession["abort"],
		waitForIdle: (async () => {}) as TurnSession["waitForIdle"],
		dispose: (async () => {}) as TurnSession["dispose"],
	} as unknown as TurnSession);
	const resource = await createChatResource(config, runtime, { key, meta, trust: "admin", toolset, workspace, codingSessionFactory: factory });
	try {
		const session = resource.session as AgentSession;
		const tool = session.agent.state.tools.find((tool) => tool.name === "pi_code_agent")!;
		const result = await tool.execute("id", { task: "写一个 hello 模块并验证" }) as { content: { text: string }[] };
		const text = result.content[0].text;
		assert.match(text, /工作区 /, "宿主标注工作区路径头部");
		assert.match(text, /编码任务超时/, "超时失败摘要");
		assert.match(text, /未完成的改动/, "提示工作区可能有未完成改动");
	} finally { resource.detach?.(); await resource.session.dispose(); resource.shutdown?.(); }
});

// BRD-003 R2 待补用例：同 workspace 第二笔委派报忙（锁互斥），工具结果友好文本而非异常
test("e2e: 同 workspace 第二笔委派报忙（BRD-003 R2 锁互斥）", async (t) => {
	const dir = mkdtempSync(path.join(tmpdir(), "mpb-coding-busy-"));
	t.after(() => rmSync(dir, { recursive: true, force: true }));
	const config = fakeConfig(dir);
	const runtime = await createBotRuntime(config, "test-key-no-network");
	const toolset = buildChatToolset(config);
	const meta = { isGroup: false, fromUserid: "admin" };
	const key = "bot:u:admin-busy";
	const workspace = new CodingWorkspace(config, key);
	let releaseLock: (() => void) | undefined;
	const held = workspace.run(async () => { await new Promise<void>((resolve) => { releaseLock = resolve; }); });
	t.after(() => releaseLock?.());
	const resource = await createChatResource(config, runtime, { key, meta, trust: "admin", toolset, workspace });
	try {
		const session = resource.session as AgentSession;
		const tool = session.agent.state.tools.find((tool) => tool.name === "pi_code_agent")!;
		const result = await tool.execute("id", { task: "第二个任务" }) as { content: { text: string }[] };
		assert.match(result.content[0].text, /工作区已有任务运行/, "锁互斥报忙（工具结果文本，不抛异常）");
	} finally {
		resource.detach?.(); await resource.session.dispose(); resource.shutdown?.();
		releaseLock?.(); await held.catch(() => {});
	}
});

// 自锁修复回归（2026-12）：router prompt 整轮包在 resource.coding.workspace.run 内（router.ts:651），
// 轮内 pi_code_agent 再取同一 root 曾必撞自己持有的锁文件（EEXIST「工作区已有任务运行」）。
// 同链重入修复后：整轮锁内委派走正常路径，不再自撞。
test("e2e: 整轮 workspace 锁内 pi_code_agent 可重入（自锁修复回归）", async (t) => {
	const dir = mkdtempSync(path.join(tmpdir(), "mpb-coding-reentry-"));
	t.after(() => rmSync(dir, { recursive: true, force: true }));
	const config = fakeConfig(dir);
	config.codingTimeoutMs = 300; // 缩短编码预算，加速用例
	const runtime = await createBotRuntime(config, "test-key-no-network");
	const toolset = buildChatToolset(config);
	const meta = { isGroup: false, fromUserid: "admin" };
	const key = "bot:u:admin-reentry";
	const workspace = new CodingWorkspace(config, key);
	// 挂起式子会话：prompt 永不完成（abort 仅解除挂起、不产文本）——超时后走失败摘要路径（无 LLM）
	let releasePrompt: (() => void) | undefined;
	const factory: CodingSessionFactory = async () => ({
		sessionManager: { getSessionId: () => "hang", getSessionFile: () => undefined } as never,
		getContextUsage: () => undefined,
		messages: [],
		subscribe: (() => () => {}) as TurnSession["subscribe"],
		prompt: (async () => { await new Promise<void>((resolve) => { releasePrompt = resolve; }); }) as TurnSession["prompt"],
		abort: (async () => { releasePrompt?.(); }) as TurnSession["abort"],
		waitForIdle: (async () => {}) as TurnSession["waitForIdle"],
		dispose: (async () => {}) as TurnSession["dispose"],
	} as unknown as TurnSession);
	const resource = await createChatResource(config, runtime, { key, meta, trust: "admin", toolset, workspace, codingSessionFactory: factory });
	try {
		const session = resource.session as AgentSession;
		const tool = session.agent.state.tools.find((tool) => tool.name === "pi_code_agent")!;
		// router.ts:651 同款形态：整轮对话包在 workspace.run 内
		const result = await workspace.run(() => tool.execute("id", { task: "写一个 hello 模块并验证" })) as { content: { text: string }[] };
		const text = result.content[0].text;
		assert.doesNotMatch(text, /工作区已有任务运行/, "同链重入不再自撞锁");
		assert.match(text, /工作区 /, "宿主标注工作区路径头部");
		assert.match(text, /编码任务超时/, "走正常委派路径（超时失败摘要）");
	} finally {
		resource.detach?.(); await resource.session.dispose(); resource.shutdown?.();
		releasePrompt?.();
	}
});

// 方案一 item2 双面钉死：编码会话 SDK 技能段含已装 skill、read 按绝对路径可达技能正文、write 仍拒（工作区边界不变）
test("e2e: 编码会话技能挂载——read 可达 <stateDir>/skills 正文、write 拒绝", async (t) => {
	const dir = mkdtempSync(path.join(tmpdir(), "mpb-coding-skills-"));
	t.after(() => rmSync(dir, { recursive: true, force: true }));
	const config = fakeConfig(dir);
	config.adminUserids = ["admin"];
	const skillDir = path.join(dir, "skills", "ease-code-review");
	mkdirSync(skillDir, { recursive: true });
	writeFileSync(path.join(skillDir, "SKILL.md"), "---\nname: ease-code-review\ndescription: 评审流程\n---\n# 评审流程\n读我");
	const runtime = await createBotRuntime(config, "test-key-no-network");
	const toolset = buildChatToolset(config);
	const workspace = new CodingWorkspace(config, "bot:u:admin-skills");
	const resource = await createChatResource(config, runtime, {
		key: "bot:u:admin-skills", meta: { isGroup: false, fromUserid: "admin" }, trust: "admin", toolset, workspace,
	});
	try {
		const session = resource.session as AgentSession;
		assert.ok(session.systemPrompt.includes("ease-code-review"), "SDK 技能段渲染已安装 skill");
		assert.ok(!session.getActiveToolNames().includes("read"), "主会话不直接持有 read（BRD-003 方案A：收敛为 pi_code_agent 委派）");
		// 子会话工具集 = pi_code_agent 委派内部的真实工具面（coding-agent runPiCodingAgent 同一构造）。
		const { createPiCodingTools } = await import("../tools/pi-coding.ts");
		const { loadSdk } = await import("../src/infra/sdk.ts");
		const subTools = createPiCodingTools(await loadSdk(config.stateDir), workspace, config, config.turnTimeoutMs);
		const invoke = async (name: string, params: unknown) => {
			const tool = subTools.find((tool) => tool.name === name)!;
			const execute = tool.execute as unknown as (id: string, params: unknown) => Promise<unknown>;
			return execute("t", params);
		};
		assert.ok(subTools.some((tool) => tool.name === "read"), "子会话工具集有 read 工具");
		const read = await invoke("read", { path: path.join(skillDir, "SKILL.md") });
		assert.match(JSON.stringify(read), /评审流程/, "read 可达 <stateDir>/skills 技能正文（绝对路径）");
		// write：包装层 checkedPath（不带 readRoots）直接拒绝——技能目录只读放行，写入仍限工作区。
		await assert.rejects(
			invoke("write", { path: path.join(skillDir, "EVIL.md"), content: "x" }),
			/不在当前工作区内/,
			"write 拒绝（技能目录只读放行，写入仍限工作区）",
		);
	} finally { resource.detach?.(); await resource.session.dispose(); resource.shutdown?.(); }
});

// BRD-005 R1/R2/R3 装配级：/task run（真 skill 解析）→ /approve（真 ApprovalGate）→ 目标挂载 + 逐阶段编排 + 阶段推送 → /stop
test("e2e: 任务工作单——/task run 出卡（真 skill Steps）→ /approve 授权目标目录并逐阶段编排→阶段推送", async (t) => {
	const dir = mkdtempSync(path.join(tmpdir(), "mpb-workorder-e2e-"));
	t.after(() => rmSync(dir, { recursive: true, force: true }));
	const config = fakeConfig(dir);
	config.adminUserids = ["admin"];
	// 目标目录必须在 stateDir/repoDir 之外（挂载黑名单含 stateDir——目录在状态目录内会被 fail-closed 拒绝）。
	const target = mkdtempSync(path.join(tmpdir(), "mpb-wo-target-"));
	t.after(() => rmSync(target, { recursive: true, force: true }));
	// 真 skill 安装 → 宿主解析 ## Steps 复选框为阶段清单
	const skillDir = path.join(dir, "skills", "ease-review");
	mkdirSync(skillDir, { recursive: true });
	writeFileSync(path.join(skillDir, "SKILL.md"), [
		"---", "name: ease-review", "description: 评审", "---",
		"# 评审流程", "## Steps",
		"- [ ] 读取目标与范围", "- [ ] 逐模块评审", "- [ ] 报告写入目标 docs/",
	].join("\n"));
	const { resolveCodingSandbox } = await import("../tools/coding-sandbox.ts");
	const sandbox = resolveCodingSandbox(config);
	const key = "bot:u:admin-wo";
	const meta = { isGroup: false, fromUserid: "admin" };
	const pushed: string[] = [];
	const phaseCalls: number[] = [];
	const { TaskWorkOrders } = await import("../src/chat/task-workorder.ts");
	const router = new ChatRouter({
		ttlMs: 60_000, maxActiveSessions: 4, timeoutMs: 1_000,
		commands: [],
		create: async () => ({ session: {} as never, trust: "admin" }),
	});
	t.after(() => router.disposeAll());
	let workOrders: TaskWorkOrders;
	const gate: ApprovalGate = new ApprovalGate({
		stateDir: dir,
		isAllowed: (m) => trustFor(m, config) === "admin",
		execute: async (c) => `ran:${c}`,
		executeTask: async (id: string): Promise<string> => workOrders.start(id),
		onOutcome: (event) => workOrders.handleApprovalOutcome(event),
	});
	workOrders = new TaskWorkOrders({
		config,
		runtime: { modelRuntime: {} as never, model: {} as never },
		sandbox,
		approvalGate: gate,
		getRouter: () => router,
		push: async (_k, text) => { pushed.push(text); },
		// 子会话承载替换：委派被真实调度，但一轮 runTurn 由 stub 完成（工具集仍真装配）。
		runPhase: async (order, index) => {
			phaseCalls.push(index);
			assert.equal(order.skill, "ease-review", "阶段携带 skill 名（触发正文注入）");
			assert.ok(order.phases[index]!.instruction.length > 0);
			return { text: `阶段${index + 1}：写 ${order.targetSandbox ?? order.target}/docs/report-${index + 1}.md` };
		},
	});
	const ctx = {
		key, session: {} as never, isGroup: false, trust: "admin", fromUserid: "admin",
		getSelectedModel: () => undefined, setSelectedModel: () => {}, currentModel: () => undefined, switchModel: async () => {},
	} as unknown as CommandContext;
	// serve 形态：/approve 由门拦截（handleText 只认 /approve /deny /approvals，其余 null 穿透），/task 走命令注册表。
	assert.equal(await gate.handleText({ ...meta, chatKey: key }, "/task run --skill ease-review --target " + target), null, "非审批命令穿透门");
	const card = await workOrders.command().execute(ctx, `/task run --skill ease-review --target ${target}`);
	assert.match(card, /工作单 .*（skill：ease-review）— 共 3 个阶段/);
	assert.match(card, /1\. 读取目标与范围/);
	assert.match(card, /3\. 报告写入目标 docs\//);
	assert.match(card, new RegExp(target.replaceAll("\\", "\\\\")));
	assert.equal(phaseCalls.length, 0, "未批准不编排");
	const approve = await gate.handleText({ ...meta, chatKey: key }, "/approve");
	assert.match(approve ?? "", /已批准，开始逐阶段执行/);
	assert.ok(sandbox.authority.isGranted(target), "目标目录随批准进入沙箱授权表");
	// 等编排收尾
	for (let i = 0; i < 200 && !pushed.some((p) => /工作单 .*已完成/.test(p)); i++) await new Promise((r) => setTimeout(r, 10));
	await workOrders.close();
	assert.deepEqual(phaseCalls, [0, 1, 2], "三阶段顺序委派");
	assert.ok(pushed.some((p) => /阶段 1\/3「读取目标与范围」完成/.test(p)), "阶段1推送汇报");
	assert.ok(pushed.some((p) => /完成 · 用时|阶段：3\/3 完成/.test(p)), "最终汇报");
});

test("e2e: 任务工作单——/stop 中止在途编排（阶段汇报后中止、无后续阶段）", async (t) => {
	const dir = mkdtempSync(path.join(tmpdir(), "mpb-workorder-stop-"));
	t.after(() => rmSync(dir, { recursive: true, force: true }));
	const config = fakeConfig(dir);
	config.adminUserids = ["admin"];
	mkdirSync(path.join(dir, "skills", "slow"), { recursive: true });
	writeFileSync(path.join(dir, "skills", "slow", "SKILL.md"), "---\nname: slow\ndescription: 慢\n---\n## Steps\n- [ ] 甲\n- [ ] 乙\n- [ ] 丙\n");
	const { resolveCodingSandbox } = await import("../tools/coding-sandbox.ts");
	const sandbox = resolveCodingSandbox(config);
	const key = "bot:u:admin-stop";
	const pushed: string[] = [];
	const started: number[] = [];
	const { TaskWorkOrders } = await import("../src/chat/task-workorder.ts");
	const router = new ChatRouter({ ttlMs: 60_000, maxActiveSessions: 4, timeoutMs: 1_000, commands: [], create: async () => ({ session: {} as never, trust: "admin" }) });
	t.after(() => router.disposeAll());
	let workOrders: TaskWorkOrders;
	const gate: ApprovalGate = new ApprovalGate({
		stateDir: dir, isAllowed: (m) => trustFor(m, config) === "admin", execute: async (c) => `ran:${c}`,
		executeTask: async (id: string): Promise<string> => workOrders.start(id),
		onOutcome: (event) => workOrders.handleApprovalOutcome(event),
	});
	workOrders = new TaskWorkOrders({
		config, runtime: { modelRuntime: {} as never, model: {} as never }, sandbox, approvalGate: gate,
		getRouter: () => router, push: async (_k, text) => { pushed.push(text); },
		runPhase: (_order, index, signal) => {
			started.push(index);
			if (index === 2) return new Promise((resolve) => signal.addEventListener("abort", () => resolve({ text: "已停止", failed: true, reason: "abort" }), { once: true }));
			return Promise.resolve({ text: `阶段${index + 1}产物` });
		},
	});
	const ctx = { key, session: {} as never, isGroup: false, trust: "admin", fromUserid: "admin", getSelectedModel: () => undefined, setSelectedModel: () => {}, currentModel: () => undefined, switchModel: async () => {} } as unknown as CommandContext;
	await workOrders.command().execute(ctx, "/task run --skill slow");
	await gate.handleText({ ...metaStop(), chatKey: key }, "/approve");
	// 等到第三阶段在途
	for (let i = 0; i < 200 && started.length < 3; i++) await new Promise((r) => setTimeout(r, 10));
	assert.equal(started.length, 3);
	assert.ok(workOrders.stop(key), "/stop 命中工作单");
	await workOrders.close();
	assert.ok(pushed.some((p) => /已取消/.test(p)), "中止汇报");
	function metaStop() { return { isGroup: false, fromUserid: "admin" }; }
});

/**
 * BRD-009 审批执行后 resume 自动续跑（装配级，serve.ts 同款接线形状）：
 * executed（command）→ gate.execute（R3 双形态回执）→ onOutcome → router.note + router.resume
 * → 空闲 slot 立即起轮 → withNotices 单点注入（结局 note + RESUME_ENVELOPE 信封 + 续跑标签）
 * 进真实 SDK 会话（JSONL transcript 可验）；denied 仅被动 note——无新轮、transcript 无新增。
 */
test("e2e: BRD-009 审批执行后 resume 自动续跑（宿主事件信封注入真实会话）；denied 不唤醒", async (t) => {
	const dir = mkdtempSync(path.join(tmpdir(), "mpb-resume-e2e-"));
	t.after(() => rmSync(dir, { recursive: true, force: true }));
	const config = fakeConfig(dir);
	config.bashAllowlist = ["echo *"];
	config.adminUserids = ["admin"];
	const runtime = await createBotRuntime(config, "test-key-no-network");
	const toolset = buildChatToolset(config);
	const meta = { isGroup: false, fromUserid: "admin" };
	const key = "bot:u:admin";
	const pushed: { chatKey: string; text: string }[] = [];
	const resumed: string[] = [];
	const resumeSettled: Promise<void>[] = [];
	let captured: Awaited<ReturnType<typeof createChatResource>> | undefined;
	const gate = new ApprovalGate({
		stateDir: dir,
		isAllowed: (m) => trustFor(m, config) === "admin",
		// serve.ts 同款 R3 双形态回执（短输出不落盘，modelResult 留空走既有截断链）
		execute: async (command) => formatExecutedReply({
			command, output: `ran:${command}`, ok: true,
			stateDir: dir, maxChars: config.toolResultMaxChars,
		}),
		push: async (chatKey, text) => { pushed.push({ chatKey, text }); },
		// BRD-009 R4：ack 文案按唤醒开关如实描述（读点每次取值，热加载即时反映）
		resumeNotify: () => config.approvalResume,
		// serve.ts 同款接线（router 在下方声明，回调仅在运行时触发）：R1 结局 → router.note；
		// BRD-009 R2/R5：分类唤醒（executed: command/script/mount + expired）+ 总开关。
		onOutcome: (event) => {
			router.note(event.chatKey, approvalOutcomeNote(event));
			if (!config.approvalResume || !shouldResumeOnApproval(event)) return;
			const settled = router.resume(event.chatKey).then((reply) => {
				if (reply) resumed.push(reply);
			}).catch(() => {});
			resumeSettled.push(settled);
		},
	});
	const router = new ChatRouter({
		ttlMs: 100, maxActiveSessions: 2,
		timeoutMs: 300, // 无网络轮尽快超时收敛
		create: async (k, m) => {
			captured = await createChatResource(config, runtime, { key: k, meta: m, trust: "admin", toolset, approvalGate: gate });
			return captured;
		},
	});
	t.after(() => router.disposeAll());

	// 1) 命令轮直答建 slot（无 LLM 开销）→ 真会话 bash 工具触发审批卡（R2 直推 + R4 ack 预告续跑）
	assert.match(await router.handle(key, "/status", meta), /Session ID:/);
	const session = captured!.session as AgentSession;
	const tool = session.agent.state.tools.find((tool) => tool.name === "run_whitelisted_command")!;
	const execute = tool.execute as unknown as
		(id: string, params: { command: string }) => Promise<{ content: { text: string }[] }>;
	const ack = await execute("id", { command: "node -v" });
	assert.match(ack.content[0].text, /审批卡已直接发送给用户/);
	assert.match(ack.content[0].text, /自动唤醒你一轮/, "R4：唤醒开启时 ack 如实预告自动续跑");
	assert.equal(pushed.length, 1, "审批卡直推通道");
	assert.match(pushed[0].text, /node -v/);
	assert.match(pushed[0].text, /\/approve/);

	// 2) /approve → R3 输出纪律：用户直答只发简短回执 + executed 唤醒 resume 自动起轮（无网络 → 有界文案）
	const reply = await gate.handleText({ ...meta, chatKey: key }, "/approve");
	assert.match(reply ?? "", /已执行：node -v/, "2026-12 输出纪律：用户直答只发简短回执");
	assert.ok(!reply?.includes("ran:"), "输出原文不再内联给用户（经 modelResult → 结局 note → 续跑轮总结）");
	await Promise.all(resumeSettled);
	assert.ok(resumed.length >= 1, "executed 应自动拉起一轮 resume");
	assert.ok(resumed[0].length > 0, "resume 轮答复非空（超时/空回复兜底文案）");

	// 3) transcript 断言（核心装配级证据）：结局 note + 宿主信封 + 续跑标签经 withNotices 进真实会话 JSONL
	await new Promise((r) => setTimeout(r, 120)); // 等 abort 收尾写盘落定，取干净基线
	const transcript = captured!.transcriptFile?.();
	assert.ok(transcript, "持久会话应有 transcript 文件");
	const jsonl = readFileSync(transcript, "utf8");
	assert.match(jsonl, /已被用户批准并已执行/, "approvalOutcomeNote 结局摘要进会话");
	assert.match(jsonl, /宿主事件通知到达/, "RESUME_ENVELOPE 信封进会话");
	assert.match(jsonl, /【宿主事件 · 自动续跑，非用户发言】/, "resume 输入标签进会话（withNotices 单点注入）");

	// 4) denied 不唤醒：第二张卡（R5 只读清单外的命令才出卡）→ /deny → 仅被动 note，无新轮
	const denyAck = await execute("id", { command: "touch denied-probe.tmp" });
	assert.match(denyAck.content[0].text, /审批卡已直接发送给用户/);
	assert.equal(pushed.length, 2, "第二张卡直推");
	const denyReply = await gate.handleText({ ...meta, chatKey: key }, "/deny");
	assert.match(denyReply ?? "", /已取消/);
	await Promise.all(resumeSettled); // 无新增，立即返回
	await new Promise((r) => setTimeout(r, 120));
	assert.equal(resumeSettled.length, 1, "denied 不触发 resume");
	assert.equal(resumed.length, 1, "denied 无新轮");
	assert.equal(readFileSync(transcript, "utf8"), jsonl, "denied 仅被动 note：transcript 无新增");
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
	writeFileSync(path.join(dir, "skills", "backup-skill", "script.sh"), script);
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

	// media 工具：imageGen 角色键 + models.json provider 条目 + media.enabled → admin 单聊可见。
	const toolset = buildChatToolset(config);
	const admin = await createChatResource(config, runtime, {
		key: "roles:u:admin", meta: { fromUserid: "admin", isGroup: false }, trust: "admin", toolset,
	});
	try {
		const names = (admin.session as AgentSession).getActiveToolNames();
		assert.ok(names.includes("media"), `imageGen 就绪时 admin 单聊应有 media 工具: ${names.join(",")}`);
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
	} finally { bareResource.detach?.(); await bareResource.session.dispose(); bareResource.shutdown?.(); }
});


test("e2e: 恢复审批在通道就绪后推送原文，并告知试跑和计划已作废", async (t) => {
	const dir = mkdtempSync(path.join(tmpdir(), "mpb-e2e-approval-boot-"));
	t.after(() => rmSync(dir, { recursive: true, force: true }));
	const config = { ...fakeConfig(dir), adminUserids: ["admin"] };
	const runtime = await createBotRuntime(config, "test-key-no-network");
	const client = new WeComBotClient({ botId: "bot", secret: "test-secret" });
	const pushes: [string, string][] = [];
	t.mock.method(client, "pushMarkdown", async (userid: string, message: string) => { pushes.push([userid, message]); });
	const meta = { chatKey: "bot:u:admin", fromUserid: "admin", isGroup: false };
	const stack = () => buildApprovalStack({
		config, runtime, client, scriptGuards: { sensitivePatterns: [], hardDeny: [] },
		getRouter: () => { throw new Error("没有需要唤醒的对话"); },
		getSelfRepair: () => undefined,
		emitHook: () => {},
	});
	const first = stack();
	const gate = first.approvalGate!;
	const command = "printf '%s' 'kept  verbatim'";
	await gate.request(meta, command, { snapshot: {
		workspaceRoot: dir, cwd: dir, backend: "wsl", backendTarget: "fixture-target", backendTargetLabel: "Ubuntu Dev", timeoutMs: 1000,
	} });
	await gate.request(meta, "示例计划", { kind: "plan", plan: { workspaceRoot: dir, goal: "示例计划", steps: [], expectedCommands: ["npm test"], paths: [] } });
	await gate.requestScriptTrial(meta, "printf trial", async () => "试跑");
	await gate.close();

	const restarted = stack();
	t.after(() => restarted.approvalGate?.close());
	pushes.length = 0;
	restarted.restoreOnBoot();
	assert.equal(restarted.approvalGate?.pendingCount(meta.chatKey), 1);
	assert.equal(pushes.length, 0, "启动恢复阶段不推送");
	await restarted.notifyRecovered();
	assert.equal(pushes.length, 1);
	assert.equal(pushes[0]![0], "admin");
	assert.ok(pushes[0]![1].includes(command), "恢复通知保留完整命令");
	assert.match(pushes[0]![1], /后端 wsl Ubuntu Dev/);
	assert.match(pushes[0]![1], /plan 已作废/);
	assert.match(pushes[0]![1], /script 已作废/);
	await restarted.notifyRecovered();
	assert.equal(pushes.length, 1, "重复认证不重发成功送达的通知");
});
