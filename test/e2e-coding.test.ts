/** 编码工具、工作区约束与多阶段工作单的装配级验证。 */

import assert from "node:assert/strict";
import { existsSync, linkSync, mkdirSync, mkdtempSync, readFileSync, readdirSync, realpathSync, rmSync, symlinkSync, writeFileSync } from "node:fs";
import { execFileSync } from "node:child_process";
import type { AgentSession, ToolDefinition } from "@earendil-works/pi-coding-agent";
import type { ClaudeAskOutcome } from "../tools/claude-sdk.ts";
import { tmpdir } from "node:os";
import path from "node:path";
import { test } from "node:test";
import { buildChatToolset, createChatResource, trustFor } from "../src/chat/assembly.ts";
import { ApprovalGate } from "../src/chat/approval.ts";
import { CodingWorkspace } from "../src/infra/workspaces.ts";
import { createBotRuntime, createBotSession, type TurnSession } from "../src/agent/session.ts";
import { runPiCodingTurn, type CodingSessionFactory } from "../src/chat/coding-agent.ts";
import { ActiveCodingTracker } from "../src/chat/coding-tracker.ts";
import { SteerBuffer } from "../src/chat/steer-buffer.ts";
import { ChatRouter } from "../src/chat/router.ts";
import { type CommandContext } from "../src/chat/commands.ts";
import type { TaskWorkOrders } from "../src/chat/task-workorder.ts";
import { ClarifyService } from "../src/chat/clarify.ts";
import { TaskInteractionStore } from "../src/chat/task-interaction.ts";
import { canSymlink, fakeConfig, hasUnixShell, skipUnless } from "./helpers.ts";

/**
 * R2 子会话注入（fake TurnSession）：prompt 内用真实编码工具（customTools，工厂侧由
 * createSession 注入）执行断言脚本，不触 LLM；结束后发一条合成 message_end 供 runTurn
 * 取回 assistant 文本。
 */
/** SDK ToolDefinition.execute 为 5 参（signal/onUpdate/ctx），测试直调按惯例收窄为 2 参。 */
type StubTool = { name: string; execute: (id: string, params: unknown, signal?: AbortSignal) => Promise<unknown> };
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

test("BRD-024 project tools are deferred and discoverable in a real read-only coding session", async (t) => {
	const state = mkdtempSync(path.join(tmpdir(), "mpb-project-discovery-"));
	t.after(() => rmSync(state, { recursive: true, force: true }));
	const config = fakeConfig(state);
	const runtime = await createBotRuntime(config, "test-key-no-network");
	const workspace = new CodingWorkspace(config, "demo:u:admin");
	writeFileSync(path.join(workspace.root(), "package.json"), '{"main":"app.ts"}');
	const { createCodingInvocation } = await import("../src/chat/tool-assembly.ts");
	const coding = createCodingInvocation(config, { botId: "demo", subject: "admin", chatKey: "demo:u:admin", entry: "wecom" });
	const result = await runPiCodingTurn({ config, runtime, workspace, coding: () => coding }, "Understand this project", {
		readOnly: true,
		createSession: async (options) => {
			const session = await createBotSession(options);
			try {
				const names = session.getActiveToolNames();
				assert.ok(names.includes("tool_search"));
				assert.match(session.systemPrompt, /project_inspect、git_inspect、repo_map 或 symbol_search/);
				assert.match(session.systemPrompt, /文本命中仅作为候选/);
				for (const name of ["project_inspect", "git_inspect", "repo_map", "symbol_search", "bash", "write"]) {
					assert.ok(!names.includes(name), name);
				}
				const tools = () => stubTools(session.agent.state.tools);
				await tools().find((tool) => tool.name === "tool_search")!.execute("search", { query: "project_inspect", limit: 1 });
				assert.ok(session.getActiveToolNames().includes("project_inspect"));
				const summary = await tools().find((tool) => tool.name === "project_inspect")!.execute("inspect", {});
				assert.match(JSON.stringify(summary), /app\.ts/);
			} finally {
				await session.dispose();
			}
			return codingSessionStub([], async () => {}, "Project inspected");
		},
	});
	assert.equal(result.status, "ok");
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
			const denied = await tool("read").execute("test", { path: file });
			assert.match(JSON.stringify(denied), /工作区/);
			assert.match(JSON.stringify(denied), /"isError":true/);
		}
	};
	const factory: CodingSessionFactory = async (opts) => {
		// BRD-025 R2/R5：multi_patch / checkpoint_manage 进编码子会话（受管变更集与检查点管理）。
		const declared = (opts.customTools ?? []).map((tool) => (tool as { name: string }).name);
		assert.ok(declared.includes("multi_patch"), "multi_patch 进子会话");
		assert.ok(declared.includes("checkpoint_manage"), "checkpoint_manage 进子会话");
		// BRD-027 R3：已验证项目经验注入子会话委派提示（有界 + 冲突以现状为准声明）。
		assert.ok((opts.extraPrompt ?? "").includes("本项目历史经验"), "经验注入段进入委派提示（BRD-027）");
		assert.ok((opts.extraPrompt ?? "").includes("make test"), "经验文本随注入下发");
		assert.ok((opts.extraPrompt ?? "").includes("以当前证据为准"), "注入含冲突处理声明");
		// BRD-035 R1/R2/R5：宪法块 + 纪律五条 + 反捷径披露条款注入委派提示（单点 worker-charter）。
		const charterPrompt = opts.extraPrompt ?? "";
		assert.ok(charterPrompt.includes("子代理宪法"), "宪法块进入委派提示（BRD-035 R1）");
		assert.ok(charterPrompt.includes("质量线达标即停"), "bar 上限标志句");
		assert.ok(charterPrompt.includes("阻塞两分"), "阻塞谓词标志句");
		assert.ok(charterPrompt.includes("编码纪律"), "纪律五条进入委派提示（BRD-035 R2）");
		assert.ok(charterPrompt.includes("证明可用"), "prove-it-works 标志句");
		assert.ok(charterPrompt.includes("验证器改动披露"), "反捷径披露条款进入委派提示（BRD-035 R5）");
		assert.ok(charterPrompt.indexOf("子代理宪法") < charterPrompt.indexOf("编码执行代理"), "宪法块在委派提示头部（稳定前缀）");
		return codingSessionStub(stubTools(opts.customTools ?? []), script, "index.txt ready");
	};
	// BRD-034：交互澄清服务进装配（engine claude ask_user 同步等待缝；卡推送捕获进数组）。
	const clarifyState = path.join(state, "clarify");
	mkdirSync(clarifyState);
	const clarifyFixture = (() => {
		const store = new TaskInteractionStore({ stateDir: clarifyState });
		const pushed: string[] = [];
		const service = new ClarifyService({ store, push: (_chatKey, text) => pushed.push(text), waitMs: 60_000 });
		return { service, pushed };
	})();
	const resource = await createChatResource(config, runtime, { key, meta, trust: "operator", toolset, codingSessionFactory: factory, clarify: clarifyFixture.service });
	const router = new ChatRouter({ ttlMs: 1000, maxActiveSessions: 1, timeoutMs: 1000, create: async () => resource });
	try {
		const session = resource.session as AgentSession;
		const tools = session.getActiveToolNames();
		// BRD-003 R2 方案 A：主会话唯一编码工具 = pi_code_agent 委派；7 件 workspace 工具进子会话。
		assert.ok(tools.includes("pi_code_agent"), "pi_code_agent 注入");
		for (const name of ["read", "write", "edit", "grep", "find", "ls", "bash"]) assert.ok(!tools.includes(name), `主会话不直接持有 ${name}`);
		assert.ok(!tools.includes("claude_code"));
		assert.ok(typeof resource.coding?.runPi === "function", "/code pi 宿主直委派入口");
		// BRD-025：coding_resume 进 privileged 工具面；/code 任务子命令宿主入口接线；无任务时统一零数据。
		assert.ok(tools.includes("coding_resume"), "coding_resume 注入（BRD-025）");
		assert.ok(typeof resource.coding?.taskCommand === "function", "/code 任务子命令宿主入口（BRD-025）");
		assert.match(await router.handle(key, "/code status", meta), /任务不存在或无权访问/, "无任务时统一零数据回复");
		assert.match(session.systemPrompt, /pi_code_agent/, "R1 路由规则注入系统提示");
		assert.match(await router.handle(key, "/work", meta), /scratch/);
		assert.match(await router.handle(key, "/work project", meta), /project/);
		writeFileSync(path.join(project, "报告.txt"), "文档正文");
		assert.match(await router.handle(key, "/doc 报告.txt", meta), /文档正文/);
		assert.match(await router.handle(key, "/doc linked.txt", meta), /当前工作区/);
		assert.match(await router.handle(key, "/pack 报告.txt packed.zip", meta), /已创建 zip/);
		assert.match(await router.handle(key, "/doc packed.zip --member 报告.txt", meta), /文档正文/);
		assert.match(await router.handle(key, "/code --engine unknown do work", meta), /可用引擎/);

		// BRD-027：预置一条已接受经验（root 用 realpath 对齐 workspace.root()；fakeConfig 默认开启 experience）。
		const { CodingExperienceStore } = await import("../src/chat/coding-experience.ts");
		new CodingExperienceStore(config).add(realpathSync(project), "local:u:coding", {
			category: "build-test", text: "测试统一用 make test（BRD-027 e2e 种子）", source: "任务 ct-e2e-seed", chatKey: "local:u:coding", verifiedAt: "",
		});

		// /code（pi 引擎）→ runPi 直委派：编码过程不进主会话 transcript。
		const reply = await router.handle(key, "/code Compare Claude and Agy, then write a local file", meta);
		assert.match(reply, /工作区/, "R4：结果宿主标注工作区路径");
		assert.match(reply, /index\.txt ready/);
		assert.equal((resource.session as AgentSession).messages.length, 0, "R2：编码过程不进主会话 transcript");
		assert.equal(readFileSync(path.join(project, "index.txt"), "utf8"), "hello MiniPiBot");
		{
			// BRD-025：委派自动建任务记录（受管写入进 changes/checkpoints）；/code status 宿主侧对账可见。
			const status = await router.handle(key, "/code status", meta);
			assert.match(status, /ct-[0-9a-z]+-[0-9a-f]+/, "委派自动建任务记录（BRD-025）");
			assert.match(status, /已完成/, "正常收尾任务状态 completed");
			assert.match(status, /1 已确认/, "变更面对账计数");
			// 文件级明细走 /code diff。
			assert.match(await router.handle(key, "/code diff", meta), /index\.txt/, "diff 对账含受管写入产物");
		}
		{
			// BRD-027：/experience 直答呈现已接受条目（候选区空；项目×主体隔离由单测覆盖）。
			const overview = await router.handle(key, "/experience", meta);
			assert.match(overview, /已保存的项目经验/, "经验直答呈现已接受条目");
			assert.match(overview, /make test/);
		}
		assert.throws(() => readFileSync(path.join(project, "claude.txt")), { code: "ENOENT" });
		assert.throws(() => readFileSync(path.join(project, "agy.txt")), { code: "ENOENT" });
		{
			// BRD-022：claude 引擎走 Agent SDK——真 SDK 冒烟见 test/tools/agent-calls.test.ts；
			// 此处经 fake query 缝验证路由与工作区标注（不装 SDK、不触 LLM）。
			const { setClaudeQueryImplForTests } = await import("../tools/claude-sdk.ts");
			const prompts: string[] = [];
			setClaudeQueryImplForTests(async function* (params) {
				const prompt = (params as { prompt?: string }).prompt ?? "";
				prompts.push(prompt);
				writeFileSync(path.join(project, "claude.txt"), prompt);
				yield { type: "result", subtype: "success", result: "claude result", is_error: false, permission_denials: [], num_turns: 1 };
			});
			try {
				assert.match(await router.handle(key, "/code --engine claude same workspace", meta), /^🤖 \[local:claude\]\n\nclaude result\n\n任务 ct-[0-9a-z]+-[0-9a-f]+ · 外部引擎已结束，宿主未验证。$/, "外部引擎回执附任务号与宿主未验证标注（BRD-040 R5）");
				{
					// BRD-034 D3：prompt = 契约节 + 任务原文；交互通道在场 → 注入 ask_user 纪律；未带 --spec 无规格流节。
					const prompt = prompts[0] ?? "";
					assert.match(prompt, /same workspace/, "任务原文仍在提示中");
					assert.match(prompt, /工作约定（宿主注入）/, "宿主注入工作约定契约节");
					assert.match(prompt, /ask_user/, "澄清通道在场 → ask_user 纪律节注入（BRD-034 R1）");
					assert.doesNotMatch(prompt, /规格流/, "未带 --spec 时不注入规格流节");
					// BRD-035 R1/R2：宪法块 + 纪律五条注入 claude 引擎提示头部（任务原文之前）。
					assert.match(prompt, /子代理宪法/, "宪法块注入 claude 引擎提示（BRD-035 R1）");
					assert.match(prompt, /质量线达标即停/, "bar 上限标志句");
					assert.match(prompt, /编码纪律/, "纪律五条注入 claude 引擎提示（BRD-035 R2）");
					assert.match(prompt, /验证器改动披露/, "反捷径披露条款注入（BRD-035 R5）");
					assert.ok(prompt.indexOf("子代理宪法") < prompt.indexOf("same workspace"), "宪法块在任务原文之前（稳定前缀）");
					// BRD-051 R2②：交互 sink 在场 → 禁问令换受控提问条款（单点 workerCharter，消 prompts 内矛盾）。
					assert.match(prompt, /提问通道（受控）/, "交互在场 → 受控提问条款");
					assert.ok(!prompt.includes("不反问发起方"), "交互在场 → 禁问令不共存");
				}
				{
					// BRD-034 R6：--spec 规格流——阶段协议 + BRD 文档约定 + 确认卡门禁进入引擎提示。
					assert.match(await router.handle(key, "/code --engine claude --spec 整理需求成 BRD 文档并实现", meta), /^🤖 \[local:claude:spec\]\n\nclaude result\n\n任务 ct-[0-9a-z]+-[0-9a-f]+ · 外部引擎已结束，宿主未验证。$/, "spec 轮回执同附宿主未验证标注");
					const specPrompt = prompts[1] ?? "";
					assert.match(specPrompt, /整理需求成 BRD 文档并实现/, "--spec 任务原文仍在提示中");
					assert.match(specPrompt, /规格流/, "--spec 注入规格流阶段协议");
					assert.match(specPrompt, /BRD 确认卡/, "确认卡门禁注入（未确认不进设计/编码）");
					assert.match(specPrompt, /ask_user/, "规格流依赖 ask_user");
					assert.match(specPrompt, /子代理宪法/, "宪法块在规格流提示头部（BRD-035）");
				}
				{
					// BRD-034：--spec 仅 claude 引擎生效；非 claude 引擎带 --spec → 明确警告不执行。
					const reply = await router.handle(key, "/code --engine agy --spec 试一下规格流", meta);
					assert.match(reply, /--spec/, "非 claude 引擎 --spec 拒绝并解释");
				}
			} finally {
				setClaudeQueryImplForTests(null);
			}
			{
				// BRD-034 D7：无澄清通道的会话 → claude prompt 不注入 ask_user（交互可用性 fail-open）。
				const resource2 = await createChatResource(config, runtime, { key: "local:u:noclarify", meta, trust: "operator", toolset });
				const router2 = new ChatRouter({ ttlMs: 1000, maxActiveSessions: 1, timeoutMs: 1000, create: async () => resource2 });
				const { setClaudeQueryImplForTests } = await import("../tools/claude-sdk.ts");
				setClaudeQueryImplForTests(async function* (params) {
					const prompt = (params as { prompt?: string }).prompt ?? "";
					writeFileSync(path.join(project, "claude2.txt"), prompt);
					yield { type: "result", subtype: "success", result: "claude result", is_error: false, permission_denials: [], num_turns: 1 };
				});
				try {
					assert.match(await router2.handle("local:u:noclarify", "/code --engine claude no channel", meta), /^🤖 \[local:claude\]\n\nclaude result\n\n任务 ct-[0-9a-z]+-[0-9a-f]+ · 外部引擎已结束，宿主未验证。$/, "无澄清通道回执同附宿主未验证标注");
					const prompt = readFileSync(path.join(project, "claude2.txt"), "utf8");
					assert.match(prompt, /no channel/);
					assert.match(prompt, /工作约定（宿主注入）/);
					assert.doesNotMatch(prompt, /ask_user/, "无澄清通道 → 不注入 ask_user 纪律节");
					// BRD-051 R2②：无澄清通道 → 禁问令原句保持（逐字节稳定前缀）。
					assert.match(prompt, /不反问发起方：本会话没有向发起方提问的通道/, "无通道 → 禁问令原句");
				} finally {
					setClaudeQueryImplForTests(null);
					await router2.disposeAll();
				}
			}
			assert.throws(() => readFileSync(path.join(project, "agy.txt")), { code: "ENOENT" });
			assert.match(await router.handle(key, "/code --engine agy second task", meta), /^🤖 \[local:agy\]\n\nagy result\n\n任务 ct-[0-9a-z]+-[0-9a-f]+ · 外部引擎已结束，宿主未验证。$/, "agy 引擎回执同附宿主未验证标注");
		}
	} finally { await router.disposeAll(); }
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
		const writeDenied = await tool("write").execute("test", { path: path.join(state, "skills", "gate-skill", "SKILL.md"), content: "evil" });
		assert.match(JSON.stringify(writeDenied), /工作区/);
		assert.match(JSON.stringify(writeDenied), /"isError":true/);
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

// P1：编码子会话挂载 codemode（config.codemodeEnabled → createBotSession opts 透传；
// 真子会话探测激活成功）。kill-switch 关闭时不透传。
test("e2e: 编码子会话 codemode 装配（P1 token 效率）", async (t) => {
	const dir = mkdtempSync(path.join(tmpdir(), "mpb-coding-codemode-"));
	t.after(() => rmSync(dir, { recursive: true, force: true }));
	const config = fakeConfig(dir);
	const runtime = await createBotRuntime(config, "test-key-no-network");
	const toolset = buildChatToolset(config);
	const meta = { isGroup: false, fromUserid: "admin" };
	const key = "bot:u:admin-codemode";
	const workspace = new CodingWorkspace(config, key);
	const seen: { codemode?: boolean } = {};
	const factory: CodingSessionFactory = async (opts) => {
		seen.codemode = opts.codemode;
		// 真子会话探测：codemode 经 SDK 扩展注册 + 收窄后追加激活（可声明可调用）。
		const probe = await createBotSession(opts);
		try {
			assert.ok((probe as AgentSession).getActiveToolNames().includes("codemode"), "编码子会话应激活 codemode");
		} finally { await probe.dispose(); }
		return codingSessionStub(stubTools(opts.customTools ?? []), async () => {}, "done");
	};
	const resource = await createChatResource(config, runtime, { key, meta, trust: "admin", toolset, workspace, codingSessionFactory: factory });
	try {
		const session = resource.session as AgentSession;
		const tool = session.agent.state.tools.find((tool) => tool.name === "pi_code_agent")!;
		const result = await tool.execute("id", { task: "codemode 装配探针" }) as { content: { text: string }[] };
		assert.match(result.content[0].text, /done/, "委派正常完成");
		assert.equal(seen.codemode, true, "子会话 opts.codemode = true（config.codemodeEnabled 缺省开）");
	} finally { resource.detach?.(); await resource.session.dispose(); resource.shutdown?.(); }

	// kill-switch：codemodeEnabled=false → 子会话 opts.codemode = false（真探测无 codemode）。
	const offConfig = { ...config, codemodeEnabled: false };
	const offSeen: { codemode?: boolean } = {};
	const offFactory: CodingSessionFactory = async (opts) => {
		offSeen.codemode = opts.codemode;
		const probe = await createBotSession(opts);
		try {
			assert.ok(!(probe as AgentSession).getActiveToolNames().includes("codemode"), "关闭时子会话无 codemode");
		} finally { await probe.dispose(); }
		return codingSessionStub(stubTools(opts.customTools ?? []), async () => {}, "done");
	};
	const offResource = await createChatResource(offConfig, runtime, { key: "bot:u:admin-codemode-off", meta, trust: "admin", toolset: buildChatToolset(offConfig), workspace: new CodingWorkspace(offConfig, "bot:u:admin-codemode-off"), codingSessionFactory: offFactory });
	try {
		const session = offResource.session as AgentSession;
		const tool = session.agent.state.tools.find((tool) => tool.name === "pi_code_agent")!;
		await tool.execute("id", { task: "kill-switch 探针" }) as { content: { text: string }[] };
		assert.equal(offSeen.codemode, false, "关闭时子会话 opts.codemode = false");
	} finally { offResource.detach?.(); await offResource.session.dispose(); offResource.shutdown?.(); }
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
		// FR-5/AC-12：委派入口必须携带受管上下文（invocation+scope）——runManaged fail-closed 拒绝裸跑。
		const { createPiCodingTools } = await import("../tools/pi-coding.ts");
		const { loadSdk } = await import("../src/infra/sdk.ts");
		const { ManagedInvocation } = await import("../src/agent/tool-invocation.ts");
		const { toolAssemblyFor } = await import("../src/chat/tool-assembly.ts");
		const assembled = toolAssemblyFor(config);
		const invocation = new ManagedInvocation({
			config: { stateDir: config.stateDir },
			audit: assembled.audit,
			results: assembled.results,
			authorize: () => ({ ok: true }),
			execute: async () => ({ text: "" }),
		});
		const coding = () => ({
			invocation,
			scope: { botId: "local", subject: "admin", entry: "wecom", chatKey: "bot:u:admin-skills" },
			results: assembled.results,
		});
		const subTools = createPiCodingTools(await loadSdk(config.stateDir), workspace, config, config.turnTimeoutMs, undefined, coding());
		const invoke = async (name: string, params: unknown) => {
			const tool = subTools.find((tool) => tool.name === name)!;
			const execute = tool.execute as unknown as (id: string, params: unknown) => Promise<unknown>;
			return execute("t", params);
		};
		assert.ok(subTools.some((tool) => tool.name === "read"), "子会话工具集有 read 工具");
		const read = await invoke("read", { path: path.join(skillDir, "SKILL.md") });
		assert.match(JSON.stringify(read), /评审流程/, "read 可达 <stateDir>/skills 技能正文（绝对路径）");
		// write：包装层 checkedPath（不带 readRoots）直接拒绝——技能目录只读放行，写入仍限工作区。
		// D8 受管包装后 execute 异常结算为 failed receipt（error 文本承载原因），不再是裸异常。
		const writeResult = await invoke("write", { path: path.join(skillDir, "EVIL.md"), content: "x" });
		assert.match(JSON.stringify(writeResult), /不在当前工作区内/, "write 拒绝（技能目录只读放行，写入仍限工作区）");
		assert.match(JSON.stringify(writeResult), /failed|"isError":true/, "write 拒绝以失败终态结算（不记成功）");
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
	assert.match(card, /工作单 .*（来源：ease-review）— 共 3 个阶段/);
	assert.match(card, /1\. 读取目标与范围/);
	assert.match(card, /3\. 报告写入目标 docs\//);
	assert.match(card, new RegExp(target.replaceAll("\\", "\\\\")));
	assert.equal(phaseCalls.length, 0, "未批准不编排");
	const approve = await gate.handleText({ ...meta, chatKey: key }, "/approve");
	assert.match(approve ?? "", /已批准，开始逐阶段执行/);
	assert.ok(sandbox.authority.isGranted(target, { chatKey: key, workspaceRoot: new CodingWorkspace(config, key).root() }), "目标目录随批准进入沙箱授权表");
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

test("e2e: 后台作业跨轮关闭并读取完整签名产物", skipUnless(hasUnixShell, "后台作业需要 POSIX 进程组"), async (t) => {
	const dir = mkdtempSync(path.join(tmpdir(), "mpb-job-artifact-"));
	const config = fakeConfig(dir);
	const runtime = await createBotRuntime(config, "test-key-no-network");
	let pass = 0;
	let jobId = "";
	const resource = await createChatResource(config, runtime, {
		key: "local:u:operator", meta: { fromUserid: "operator", isGroup: false }, trust: "operator", toolset: buildChatToolset(config),
		codingSessionFactory: async (opts) => codingSessionStub(stubTools(opts.customTools ?? []), async (tool) => {
			if (pass++ === 0) {
				const result = await tool("process_manage").execute("start", { op: "submit", command: "echo job-artifact-marker" });
				jobId = /作业 (job_\w+)/.exec(JSON.stringify(result))?.[1] ?? "";
				assert.ok(jobId);
				return;
			}
			const jobs = tool("process_manage");
			await jobs.execute("wait", { op: "wait", jobId });
			const closed = await jobs.execute("close", { op: "close", jobId });
			const artifactId = /产物 ([^（]+)（/.exec(JSON.stringify(closed))?.[1];
			assert.ok(artifactId);
			const output = await tool("tool_result_read").execute("read", { artifactId });
			assert.match(JSON.stringify(output), /job-artifact-marker/);
		}, "job verified"),
	});
	t.after(async () => {
		try { await resource.session.dispose(); } finally { resource.shutdown?.(); rmSync(dir, { recursive: true, force: true }); }
	});
	const coding = resource.coding;
	assert.ok(coding?.runPi);
	assert.match(await coding.runPi("first"), /job verified/);
	assert.match(await coding.runPi("second"), /job verified/);
});

test("BRD-023: 真实编码入口结算工具审计并按宿主验证推进阶段", skipUnless(hasUnixShell, "验证配置使用 POSIX 命令"), async (t) => {
	const directory = mkdtempSync(path.join(tmpdir(), "mpb-delivery-"));
	t.after(() => rmSync(directory, { recursive: true, force: true }));
	const config = fakeConfig(directory);
	config.adminUserids = ["admin"];
	config.sensitivePatterns = [".env"];
	config.verify.fixAttempts = 0;
	config.verify.checks = [{ id: "test", cmd: "test -f tests-passed", scope: "test" }];
	const runtime = await createBotRuntime(config, "test-key-no-network");
	const key = "bot:u:delivery";
	const meta = { isGroup: false, fromUserid: "admin" };
	const workspace = new CodingWorkspace(config, key);
	const { toolAssemblyFor } = await import("../src/chat/tool-assembly.ts");
	const { audit } = toolAssemblyFor(config);
	const { createPiCodingTools } = await import("../tools/pi-coding.ts");
	const { loadSdk } = await import("../src/infra/sdk.ts");
	const rawTools = stubTools(createPiCodingTools(await loadSdk(config.stateDir), workspace, config, config.codingTimeoutMs));
	const rejected = await rawTools.find((tool) => tool.name === "write")!.execute("raw", { path: "must-not-run", content: "x" });
	assert.match(JSON.stringify(rejected), /rejected_no_invocation/);
	assert.ok(!existsSync(path.join(workspace.root(), "must-not-run")));
	const { TaskWorkOrders, listWorkOrders } = await import("../src/chat/task-workorder.ts");
	const { resolveCodingSandbox } = await import("../tools/coding-sandbox.ts");
	let invocations = 0;
	const factory: CodingSessionFactory = async (options) => codingSessionStub(stubTools(options.customTools ?? []), async (tool) => {
		const expectedEntry = invocations++ < 2 ? "wecom" : "workorder";
		const invoke = async (name: string, args: unknown, terminal: string, signal?: AbortSignal) => {
			const response = await tool(name).execute("model-call", args, signal) as { details: { callId: string }; isError?: boolean };
			assert.ok(response.details.callId, name);
			const { events } = audit.queryByCallId(response.details.callId);
			assert.deepEqual(events.map((event) => event.kind), ["requested", "started", "settled"]);
			assert.equal(events.at(-1)?.entry, expectedEntry);
			assert.equal(Boolean(events.at(-1)?.taskRef), expectedEntry === "workorder");
			assert.equal(events.at(-1)?.status, terminal);
			assert.equal(Boolean(response.isError), terminal !== "succeeded");
		};
		await invoke("write", { path: "result.txt", content: "before\n" }, "succeeded");
		await invoke("read", { path: "result.txt" }, "succeeded");
		await invoke("patch", { path: "result.txt", diff: "--- a/result.txt\n+++ b/result.txt\n@@ -1 +1 @@\n-before\n+after\n" }, "succeeded");
		await invoke("patch", { path: "result.txt", diff: "--- a/result.txt\n+++ b/result.txt\n@@ -1 +1 @@\n-mismatch\n+after\n" }, "failed");
		await invoke("bash", { command: "exit 7" }, "failed");
		await invoke("bash", { command: "cat .env" }, "rejected");
		await invoke("bash", { command: "touch must-not-run" }, "cancelled", AbortSignal.abort());
		assert.ok(!existsSync(path.join(workspace.root(), "must-not-run")));
	}, "模型报告工作已完成");
	const resource = await createChatResource(config, runtime, {
		key, meta, trust: "admin", workspace, toolset: buildChatToolset(config), codingSessionFactory: factory,
	});
	t.after(async () => { resource.detach?.(); await resource.session.dispose(); resource.shutdown?.(); });
	const session = resource.session as AgentSession;
	assert.match(session.systemPrompt, /pi_code_agent/);
	const delegation = session.agent.state.tools.find((tool) => tool.name === "pi_code_agent")!;
	const delegated = await delegation.execute("delegate", { task: "实现并验证" }) as { details: { callId: string; acceptance: string }; isError: boolean };
	assert.equal(delegated.details.acceptance, "verification_failed");
	assert.equal(delegated.isError, true);
	assert.equal(audit.queryByCallId(delegated.details.callId).events.at(-1)?.status, "failed");
	const { renderToolAuditQuery } = await import("../src/cli/commands/doctor.ts");
	assert.match(renderToolAuditQuery(config, delegated.details.callId).lines.join("\n"), /status=failed/);
	assert.ok(!session.getActiveToolNames().includes("project_verify"));
	session.setActiveToolsByName([...session.getActiveToolNames(), "project_verify"]);
	const projectVerify = session.agent.state.tools.find((tool) => tool.name === "project_verify")!;
	assert.ok(projectVerify, "受管目录中的 deferred 验证工具可激活");
	const direct = await resource.coding!.runPi!("直接委派");
	assert.match(direct, /交付验收】验证失败/);

	mkdirSync(path.join(directory, "skills", "delivery"), { recursive: true });
	writeFileSync(path.join(directory, "skills", "delivery", "SKILL.md"), "## Steps\n- [ ] 实施并测试\n- [ ] 写发布说明\n");
	const router = new ChatRouter({ ttlMs: 1000, maxActiveSessions: 1, timeoutMs: 1000, create: async () => resource });
	let orders: InstanceType<typeof TaskWorkOrders>;
	const gate = new ApprovalGate({
		stateDir: directory, isAllowed: () => true, execute: async () => "unexpected",
		executeTask: async (id) => orders.start(id),
	});
	const notifications: string[] = [];
	orders = new TaskWorkOrders({
		config, runtime, sandbox: resolveCodingSandbox(config), approvalGate: gate, getRouter: () => router,
		push: (_chatKey, text) => { notifications.push(text); }, codingSessionFactory: factory,
	});
	const context = { key, trust: "admin", fromUserid: "admin", isGroup: false } as CommandContext;
	await orders.command().execute(context, "/task run --skill delivery");
	await gate.handleText({ ...meta, chatKey: key }, "/approve");
	for (let attempts = 0; attempts < 100 && !notifications.length; attempts++) await new Promise((resolve) => setTimeout(resolve, 20));
	await orders.close();
	const [order] = listWorkOrders(config, key);
	assert.equal(order?.status, "failed");
	assert.equal(order?.currentPhase, 0);
	assert.equal(order?.phases[0]?.acceptanceStatus, "verification_failed");
	assert.match(notifications.join("\n"), /exit 1/);
	assert.equal(invocations, 3);

	writeFileSync(path.join(workspace.root(), "tests-passed"), "ok");
	const checked = await projectVerify.execute("verify", {}) as { details: { acceptance: string; callId: string } };
	assert.equal(checked.details.acceptance, "verified");
	assert.equal(audit.queryByCallId(checked.details.callId).events.at(-1)?.status, "succeeded");
	writeFileSync(path.join(workspace.root(), "result.txt"), "later edit");
	const stale = await projectVerify.execute("verify", { rerun: false }) as { details: { acceptance: string }; content: unknown };
	assert.equal(stale.details.acceptance, "unverified");
	assert.match(JSON.stringify(stale.content), /证据过期/);
});

/* ---------------- BRD-026 独立代码评审（装配级断言：工具可见性 + 只读子会话 + /review 直答） ---------------- */

/** 捕获 prompt 的评审子会话 stub（codingSessionStub 不透传 prompt 参数）。 */
function reviewSessionStub(_customTools: StubTool[], reply: string, onPrompt?: (prompt: string) => void): TurnSession {
	let listener: ((event: unknown) => void) | undefined;
	return {
		subscribe: (fn: (event: unknown) => void) => { listener = fn; return () => { listener = undefined; }; },
		prompt: async (input: unknown) => {
			onPrompt?.(String((input as { text?: unknown }).text ?? input ?? ""));
			listener?.({ type: "message_end", message: { role: "assistant", content: reply } });
		},
		abort: async () => {},
		waitForIdle: async () => {},
		dispose: async () => {},
		messages: () => [],
	} as unknown as TurnSession;
}

function gitIn(root: string, args: string[]): string {
	return execFileSync("git", ["-c", "user.email=t@t", "-c", "user.name=t", ...args], { cwd: root, encoding: "utf8" });
}

test("e2e: BRD-026 code_review 注入 privileged 会话；/review 宿主采集差异 + 只读子会话 + 回执落盘", async (t) => {
	const dir = mkdtempSync(path.join(tmpdir(), "mpb-review-e2e-"));
	t.after(() => rmSync(dir, { recursive: true, force: true }));
	const config = fakeConfig(dir);
	const runtime = await createBotRuntime(config, "test-key-no-network");
	const workspace = new CodingWorkspace(config, "local:u:operator");
	const root = workspace.root();
	gitIn(root, ["init"]);
	try { gitIn(root, ["symbolic-ref", "HEAD", "refs/heads/main"]); } catch {} // 兼容 git < 2.28
	writeFileSync(path.join(root, "app.ts"), "const a = 1;\n");
	execFileSync("git", ["add", "."], { cwd: root });
	gitIn(root, ["commit", "-m", "base"]);
	writeFileSync(path.join(root, "staged.ts"), "export const b = 2;\n");
	execFileSync("git", ["add", "staged.ts"], { cwd: root });
	writeFileSync(path.join(root, "app.ts"), "const a = 1;\nconst edited = true;\n");
	writeFileSync(path.join(root, "fresh.txt"), "untracked\n");

	let capturedPrompt = "";
	let reviewedToolNames: string[] = [];
	const factory: CodingSessionFactory = async (opts) => {
		reviewedToolNames = (opts.customTools ?? []).map((tool) => tool.name);
		return reviewSessionStub(stubTools(opts.customTools ?? []), "评审结论：通过（无发现）", (prompt) => { capturedPrompt = prompt; });
	};
	const resource = await createChatResource(config, runtime, {
		key: "local:u:operator", meta: { fromUserid: "operator", isGroup: false }, trust: "operator", toolset: buildChatToolset(config), codingSessionFactory: factory,
	});
	const router = new ChatRouter({ ttlMs: 1000, maxActiveSessions: 2, timeoutMs: 1000, create: async () => resource });
	t.after(async () => {
		try { await resource.session.dispose(); } finally { resource.shutdown?.(); }
	});
	const meta = { isGroup: false, fromUserid: "operator" };
	// 装配级工具可见性：code_review 与 pi_code_agent 同注入面（privileged 编码会话）。
	const tools = (resource.session as AgentSession).getActiveToolNames();
	assert.ok(tools.includes("code_review"), "BRD-026 code_review 应注入 privileged 会话");
	assert.ok(tools.includes("pi_code_agent"));
	// /review 默认当前变更：宿主采集差异注入只读子会话，报告头为确定性范围声明 + 证据声明（BRD-031 R1）。
	const report = await router.handle("local:u:operator", "/review", meta);
	assert.match(report, /评审范围：基线 HEAD@[0-9a-f]+；含暂存 1 文件 \+ 未暂存 1 文件 \+ 未跟踪 1 文件/);
	assert.match(report, /评审结论：通过/);
	assert.match(report, /评审方式声明：本次评审为只读评审，评审过程未运行任何代码/, "报告头应含宿主确定性证据声明");
	// 子会话工具集仅只读检索：物理移除写入与执行面（R2 验收）。
	assert.ok(reviewedToolNames.includes("read"), "评审子会话应持 read");
	for (const banned of ["write", "edit", "bash", "process_manage", "execute_code", "checkpoint_rollback", "patch", "pi_code_agent"]) {
		assert.ok(!reviewedToolNames.includes(banned), `评审子会话不得持有 ${banned}`);
	}
	// prompt 契约：差异 + 范围头 + R3 输出要求 + 测试覆盖未验证明示。
	assert.match(capturedPrompt, /```diff/);
	assert.match(capturedPrompt, /评审范围：基线 HEAD@/);
	assert.match(capturedPrompt, /高→中→低/);
	assert.match(capturedPrompt, /未验证/);
	// BRD-031 R1 装配级：证据等级三档进子会话提示契约 + 证据声明。
	assert.match(capturedPrompt, /证据：run-proven/);
	assert.match(capturedPrompt, /证据：code-pointed/);
	assert.match(capturedPrompt, /证据：inferred/);
	assert.match(capturedPrompt, /评审方式声明：本次评审为只读评审，评审过程未运行任何代码/);
	assert.match(capturedPrompt, /无证据等级标注的发现视为报告缺陷/);
	// 回执落盘 <stateDir>/tmp/reviews（R4：供后续任务引用）。
	const reviewsDir = path.join(config.stateDir, "tmp", "reviews");
	const receiptFiles = readdirSync(reviewsDir).filter((file) => file.endsWith(".md"));
	assert.ok(receiptFiles.length >= 1, "评审回执应落盘");
	assert.match(readFileSync(path.join(reviewsDir, receiptFiles[0]!), "utf8"), /评审结论：通过/);
	// 单文件目标：范围与请求一致（验收）。
	const fileReport = await router.handle("local:u:operator", "/review app.ts", meta);
	assert.match(fileReport, /单文件 app\.ts（暂存\+未暂存）/);
	// 错误路径可读、群聊拒绝。
	assert.match(await router.handle("local:u:operator", "/review no-such-thing", meta), /无此文件|无法解析/);
	assert.match(await router.handle("local:g:review", "/review", { isGroup: true, fromUserid: "someone" }), /群聊不支持|编码工具仅在/);
});

test("e2e: BRD-026 R4 review.afterCoding——默认关不追加；开启后编码验证成功自动追加评审", async (t) => {
	const dir = mkdtempSync(path.join(tmpdir(), "mpb-review-auto-"));
	t.after(() => rmSync(dir, { recursive: true, force: true }));
	const config = fakeConfig(dir);
	const runtime = await createBotRuntime(config, "test-key-no-network");
	const workspace = new CodingWorkspace(config, "local:u:operator");
	gitIn(workspace.root(), ["init"]);
	try { gitIn(workspace.root(), ["symbolic-ref", "HEAD", "refs/heads/main"]); } catch {} // 兼容 git < 2.28
	writeFileSync(path.join(workspace.root(), "a.ts"), "const a = 1;\n");
	const reviewTexts: string[] = [];
	const factory: CodingSessionFactory = async (options) => options.customTools?.some((tool) => tool.name === "write")
		? codingSessionStub([], async () => {}, "编码完成")
		: reviewSessionStub([], "评审结论：有 1 项发现", (prompt) => { reviewTexts.push(prompt); });
	const resource = await createChatResource(config, runtime, {
		key: "local:u:operator", meta: { fromUserid: "operator", isGroup: false }, trust: "operator", toolset: buildChatToolset(config), codingSessionFactory: factory,
	});
	t.after(async () => {
		try { await resource.session.dispose(); } finally { resource.shutdown?.(); }
	});
	const coding = resource.coding;
	assert.ok(coding?.runPi);
	// 缺省关：编码结果原样返回，不触评审（评审子会话零调用）。
	const plain = await coding.runPi("do work");
	assert.ok(!plain.includes("代码评审（编码验证后自动触发"), "缺省关闭不应自动评审");
	assert.equal(reviewTexts.length, 0);
	// 开启（review.afterCoding / MINIPIBOT_REVIEW_AFTER_CODING）：验证成功（status ok）后追加评审报告。
	config.reviewAfterCoding = true;
	const withReview = await coding.runPi("do more work");
	assert.match(withReview, /代码评审（编码验证后自动触发/);
	assert.match(withReview, /评审结论：有 1 项发现/);
	assert.equal(reviewTexts.length, 1, "自动评审应建一次只读子会话");
	assert.match(reviewTexts[0], /评审范围：基线/);
});

// ---------------- BRD-051 R2②：显式交互模式（/code --clarify → 子会话 ask_user） ----------------

/** 禁问令原句（逐字节稳定，e2e 钉死）与受控条款标志串。 */
const NO_ASK_CLAUSE = "- 不反问发起方：本会话没有向发起方提问的通道，用假设推进并把假设列入结果。";
const CLARIFY_CLAUSE_MARK = "提问通道（受控）";

function clarifyFixture(stateDir: string) {
	const store = new TaskInteractionStore({ stateDir });
	const pushed: string[] = [];
	const service = new ClarifyService({ store, push: (_chatKey, text) => pushed.push(text), waitMs: 60_000 });
	return { service, pushed };
}

test("BRD-051 R2②: default / readOnly / channel-less pi delegation never injects ask_user", async (t) => {
	const state = mkdtempSync(path.join(tmpdir(), "mpb-clarify-default-"));
	t.after(() => rmSync(state, { recursive: true, force: true }));
	const config = fakeConfig(state);
	const runtime = await createBotRuntime(config, "test-key-no-network");
	const workspace = new CodingWorkspace(config, "demo:u:admin");
	const { service } = clarifyFixture(path.join(state, "clarify"));
	const seen: { tools: string[]; prompt: string }[] = [];
	const factory: CodingSessionFactory = async (opts) => {
		seen.push({ tools: (opts.customTools ?? []).map((tool) => tool.name), prompt: opts.extraPrompt ?? "" });
		return codingSessionStub([], async () => {}, "done");
	};
	const deps = { config, runtime, workspace, chatKey: "demo:u:admin", clarify: service };
	// 缺省（无 allowClarify）：澄清服务在场也不注入。
	await runPiCodingTurn(deps, "build it", { createSession: factory });
	// 只读评审：显式 allowClarify 也不注入（评审只读无交互）。
	await runPiCodingTurn(deps, "review it", { readOnly: true, allowClarify: true, createSession: factory });
	// 无通道（deps 无 clarify）：显式 allowClarify 也不注入。
	await runPiCodingTurn({ config, runtime, workspace, chatKey: "demo:u:admin" }, "build it", { allowClarify: true, createSession: factory });
	assert.equal(seen.length, 3);
	for (const { tools, prompt } of seen) {
		assert.ok(!tools.includes("ask_user"), "缺省/只读/无通道委派不注入 ask_user");
		assert.ok(prompt.includes(NO_ASK_CLAUSE), "禁问令原句保持（逐字节稳定前缀）");
		assert.ok(!prompt.includes(CLARIFY_CLAUSE_MARK), "不出现受控提问条款");
	}
});

test("BRD-051 R2②: --clarify delegation injects ask_user and swaps the charter clause", async (t) => {
	const state = mkdtempSync(path.join(tmpdir(), "mpb-clarify-interactive-"));
	t.after(() => rmSync(state, { recursive: true, force: true }));
	const config = fakeConfig(state);
	const runtime = await createBotRuntime(config, "test-key-no-network");
	const workspace = new CodingWorkspace(config, "demo:u:admin");
	const { service } = clarifyFixture(path.join(state, "clarify"));
	let captured: ToolDefinition[] = [];
	let prompt = "";
	const factory: CodingSessionFactory = async (opts) => {
		captured = opts.customTools ?? [];
		prompt = opts.extraPrompt ?? "";
		return codingSessionStub([], async () => {}, "done");
	};
	await runPiCodingTurn({ config, runtime, workspace, chatKey: "demo:u:admin", clarify: service }, "build it", { allowClarify: true, createSession: factory });
	const ask = captured.find((tool) => tool.name === "ask_user");
	assert.ok(ask, "显式交互注入 ask_user");
	assert.match(prompt, new RegExp(CLARIFY_CLAUSE_MARK), "受控提问条款进入宪法");
	assert.ok(prompt.includes("工作区可读事实严禁提问"), "先查再问边界进入宪法");
	assert.ok(!prompt.includes(NO_ASK_CLAUSE), "禁问令被受控条款替换");
	const schema = ask!.parameters as unknown as { required?: string[]; properties: Record<string, { type?: string; items?: unknown }> };
	assert.deepEqual(schema.required, ["question"], "question 必填");
	assert.equal(schema.properties.choices?.type, "array", "choices 数组参数");
	assert.match(String(ask!.description), /槽满|额度/, "工具描述披露回退语义");
});

test("BRD-051 R2②: ask_user suspends turn timeouts and returns the user's answer", async (t) => {
	const state = mkdtempSync(path.join(tmpdir(), "mpb-clarify-answered-"));
	t.after(() => rmSync(state, { recursive: true, force: true }));
	const config = fakeConfig(state);
	const runtime = await createBotRuntime(config, "test-key-no-network");
	const workspace = new CodingWorkspace(config, "demo:u:admin");
	const fx = clarifyFixture(path.join(state, "clarify"));
	const chatKey = "demo:u:admin";
	let suspends = 0;
	let resumes = 0;
	const clarify: Pick<ClarifyService, "ask" | "isAvailable"> = {
		isAvailable: () => fx.service.isAvailable(),
		async ask(ctx, input) {
			// spy：验证 coding-agent 传入 timeoutPause 且真服务在等待窗内调用 suspend/resume。
			const wrapped = { ...ctx, timeoutPause: { suspend: () => { suspends += 1; ctx.timeoutPause?.suspend(); }, resume: () => { resumes += 1; ctx.timeoutPause?.resume(); } } };
			return fx.service.ask(wrapped, input);
		},
	};
	let captured: ToolDefinition[] = [];
	const factory: CodingSessionFactory = async (opts) => {
		captured = opts.customTools ?? [];
		return codingSessionStub([], async () => {}, "done");
	};
	await runPiCodingTurn({ config, runtime, workspace, chatKey, clarify }, "build it", { allowClarify: true, createSession: factory });
	const ask = captured.find((tool) => tool.name === "ask_user") as unknown as StubTool;
	assert.ok(ask);
	// 不 await：ask 同步段（额度→建记录→推卡→挂起计时）先落定，再经宿主答复结算。
	const pending = ask.execute("ask", { question: "用哪个数据库？", choices: ["SQLite", "Postgres"], context: "单机部署" });
	assert.equal(fx.pushed.length, 1, "问题卡已推送");
	assert.match(fx.pushed[0]!, /用哪个数据库/);
	assert.match(fx.pushed[0]!, /单机部署/);
	assert.equal(suspends, 1, "同步等待期间挂起轮超时");
	assert.equal(resumes, 0);
	const receipt = fx.service.handleText({ chatKey, isGroup: false, fromUserid: "admin" }, "1");
	assert.match(receipt ?? "", /已收到：方案 1\/2 —— SQLite/);
	const result = JSON.stringify(await pending);
	assert.equal(resumes, 1, "结算恢复轮超时");
	assert.match(result, /用户答复：方案 1：SQLite/);
});

test("BRD-051 R2②: ask_user maps the four clarify outcomes and rejects invalid input", async (t) => {
	const state = mkdtempSync(path.join(tmpdir(), "mpb-clarify-mapping-"));
	t.after(() => rmSync(state, { recursive: true, force: true }));
	const config = fakeConfig(state);
	const runtime = await createBotRuntime(config, "test-key-no-network");
	const workspace = new CodingWorkspace(config, "demo:u:admin");
	const outcomes: ClaudeAskOutcome[] = [
		{ status: "answered", choice: 2, label: "Postgres", isFreeText: false, text: "Postgres" },
		{ status: "answered", isFreeText: true, text: "先用 SQLite，后续再迁移" },
		{ status: "unconfirmed", reason: "timeout" },
		{ status: "unconfirmed", reason: "cancelled" },
		{ status: "aborted" },
		{ status: "fallback", reason: "slots" },
		{ status: "fallback", reason: "slots" }, // 第 7 次：choices 归一化用例（服务仍被调用一次）。
	];
	const inputs: { question: string; choices?: string[] }[] = [];
	let calls = 0;
	const clarify: Pick<ClarifyService, "ask" | "isAvailable"> = {
		isAvailable: () => true,
		async ask(_ctx, input) {
			inputs.push(input);
			return outcomes[calls++]!;
		},
	};
	let captured: ToolDefinition[] = [];
	const factory: CodingSessionFactory = async (opts) => {
		captured = opts.customTools ?? [];
		return codingSessionStub([], async () => {}, "done");
	};
	await runPiCodingTurn({ config, runtime, workspace, chatKey: "demo:u:admin", clarify }, "build it", { allowClarify: true, createSession: factory });
	const ask = captured.find((tool) => tool.name === "ask_user") as unknown as StubTool;
	assert.match(JSON.stringify(await ask.execute("a", { question: "Q?", choices: ["SQLite", "Postgres"] })), /用户答复：方案 2：Postgres/);
	assert.match(JSON.stringify(await ask.execute("b", { question: "Q?" })), /用户答复：「先用 SQLite，后续再迁移」/);
	assert.match(JSON.stringify(await ask.execute("c", { question: "Q?" })), /超时未获确认.*不得臆测/);
	assert.match(JSON.stringify(await ask.execute("d", { question: "Q?" })), /已被取消.*不得臆测/);
	assert.match(JSON.stringify(await ask.execute("e", { question: "Q?" })), /任务已被用户中止/);
	assert.match(JSON.stringify(await ask.execute("f", { question: "Q?" })), /提问通道暂不可用/);
	assert.equal(calls, 6, "四态各映射恰一次服务调用");
	// 输入校验：空/超长问题被拒，不消耗服务额度。
	assert.match(JSON.stringify(await ask.execute("g", {})), /ask_user 被拒/);
	assert.match(JSON.stringify(await ask.execute("h", { question: "x".repeat(501) })), /ask_user 被拒/);
	assert.equal(calls, 6, "非法输入不触服务");
	// choices 归一化：非字符串项被滤、>8 截断。
	await ask.execute("i", { question: "Q?", choices: ["a", 3, null, "b", "c", "d", "e", "f", "g", "h", "i"] });
	assert.deepEqual(inputs[inputs.length - 1]!.choices, ["a", "b", "c", "d", "e", "f", "g", "h"]);
});

test("BRD-051 R2②: /code --clarify gate at command layer and passthrough to delegation", async (t) => {
	const dir = mkdtempSync(path.join(tmpdir(), "mpb-clarify-command-"));
	t.after(() => rmSync(dir, { recursive: true, force: true }));
	const state = path.join(dir, "state");
	mkdirSync(state);
	const config = fakeConfig(state);
	// claude 引擎经 fake query 缝秒回（不装 SDK、不触网络；大测试同款）。
	const { setClaudeQueryImplForTests } = await import("../tools/claude-sdk.ts");
	setClaudeQueryImplForTests(async function* (params) {
		yield { type: "result", subtype: "success", result: `claude result:${(params as { prompt?: string }).prompt ?? ""}`, is_error: false, permission_denials: [], num_turns: 1 };
	});
	t.after(() => setClaudeQueryImplForTests(null));
	const runtime = await createBotRuntime(config, "test-key-no-network");
	const key = "local:u:coder";
	const meta = { fromUserid: "coder", isGroup: false };
	let toolNames: string[] = [];
	const factory: CodingSessionFactory = async (opts) => {
		toolNames = (opts.customTools ?? []).map((tool) => tool.name);
		return codingSessionStub([], async () => {}, "模块已建");
	};
	// 无澄清通道：--clarify 命令层拒绝（--bg --clarify 同门禁）；claude 引擎 --clarify 为 no-op 不拒。
	const resourceNo = await createChatResource(config, runtime, { key, meta, trust: "operator", toolset: buildChatToolset(config), codingSessionFactory: factory });
	t.after(async () => {
		try { await resourceNo.session.dispose(); } finally { resourceNo.shutdown?.(); }
	});
	const routerNo = new ChatRouter({ ttlMs: 1000, maxActiveSessions: 1, timeoutMs: 1000, create: async () => resourceNo });
	assert.match(await routerNo.handle(key, "/code --clarify make module", meta), /交互模式需要确认通道/);
	assert.match(await routerNo.handle(key, "/code --bg --clarify make module", meta), /交互模式需要确认通道/, "--bg --clarify 同门禁");
	const claudeOut = await routerNo.handle(key, "/code --engine claude --clarify make module", meta);
	assert.ok(!claudeOut.includes("交互模式需要确认通道"), "claude 引擎 --clarify 为 no-op（交互通道本就恒开）");
	assert.match(claudeOut, /claude result:/, "claude 委派照常执行");
	// 有澄清通道：委派照常，ask_user 传导到子会话装配；带 tracker+push 使 /code --bg 走真后台路径。
	const fx = clarifyFixture(path.join(state, "clarify"));
	const bgPushes: string[] = [];
	const resourceWith = await createChatResource(config, runtime, { key, meta, trust: "operator", toolset: buildChatToolset(config), codingSessionFactory: factory, clarify: fx.service, codingTracker: new ActiveCodingTracker(), codingPush: async (_chatKey, text) => { bgPushes.push(text); } });
	t.after(async () => {
		try { await resourceWith.session.dispose(); } finally { resourceWith.shutdown?.(); }
	});
	const routerWith = new ChatRouter({ ttlMs: 1000, maxActiveSessions: 1, timeoutMs: 1000, create: async () => resourceWith });
	assert.match(await routerWith.handle(key, "/code --clarify make module", meta), /模块已建/);
	assert.ok(toolNames.includes("ask_user"), "命令级 --clarify 传导到子会话装配");
	// 缺省（无 --clarify）：同一资源不注入。
	assert.match(await routerWith.handle(key, "/code make another module", meta), /模块已建/);
	assert.ok(!toolNames.includes("ask_user"), "缺省委派零回归");
	// --bg --clarify：后台异步委派同透传——任务卡秒回，工厂捕获 ask_user，终态推送落定。
	const bgOut = await routerWith.handle(key, "/code --bg --clarify make bg module", meta);
	assert.match(bgOut, /后台|任务/, "后台任务卡秒回");
	for (let i = 0; i < 200 && !bgPushes.length; i++) await new Promise((resolve) => setTimeout(resolve, 25));
	assert.ok(bgPushes.length, "后台终态推送落定");
	assert.ok(toolNames.includes("ask_user"), "--bg --clarify 透传到后台子会话装配");
});

test("BRD-051 R2③: external engine receipt offers host verification; /code verify records acceptance", { ...skipUnless(hasUnixShell, "agy fake 引擎是 /bin/sh 脚本（POSIX）") }, async (t) => {
	const dir = mkdtempSync(path.join(tmpdir(), "mpb-verify-e2e-"));
	t.after(() => rmSync(dir, { recursive: true, force: true }));
	const state = path.join(dir, "state");
	mkdirSync(state);
	const config = fakeConfig(state);
	config.verify.checks = [{ cmd: `${process.execPath} --version` }];
	const fakeBin = (engine: string) => {
		const bin = path.join(dir, engine);
		writeFileSync(bin, `#!/bin/sh\nprintf '{"result":"${engine} result"}\\n'\n`, { mode: 0o700 });
		return bin;
	};
	config.codingCli = { claude: fakeBin("claude"), agy: fakeBin("agy") };
	const runtime = await createBotRuntime(config, "test-key-no-network");
	const key = "local:u:coder";
	const meta = { fromUserid: "coder", isGroup: false };
	// 检查命令用测试进程自身的 node 绝对路径（自含——编码执行 env 是固定白名单 PATH，
	// 裸 `node` 依赖宿主安装位：标准位（/usr/bin、/opt/homebrew/bin）可解析，非标准位
	// （如本机 /data/VDB1/soft/…）找不到命令——2026-12-31 本机环境性失败根因）。
	const checkCmd = `${process.execPath} --version`;
	const resource = await createChatResource(config, runtime, { key, meta, trust: "operator", toolset: buildChatToolset(config) });
	t.after(async () => { try { await resource.session.dispose(); } finally { resource.shutdown?.(); } });
	const router = new ChatRouter({ ttlMs: 1000, maxActiveSessions: 1, timeoutMs: 1000, create: async () => resource });
	const reply = await router.handle(key, "/code --engine agy 修改模块", meta);
	const taskId = /任务 (ct-[0-9a-z]+-[0-9a-f]+)/.exec(reply)?.[1];
	assert.ok(taskId, "外部引擎回执附任务号");
	assert.match(reply, /外部引擎已结束，宿主未验证。/);
	// BRD-051 R2③：回执尾部确认卡——范围（来源+条数+命令）+ 基线 + /code verify 指引。
	assert.match(reply, new RegExp(`宿主验证（可选）· 建议范围（config）1 项：${checkCmd.replace(/[.*+?^${}()|[\]\\]/g, "\\$&")}`));
	assert.match(reply, new RegExp(`/code verify ${taskId} 执行宿主验证`));
	// /code verify：执行前声明范围（所见即所跑），通过后交付验收 + 记录入档。
	const verifyOut = await router.handle(key, `/code verify ${taskId}`, meta);
	assert.match(verifyOut, new RegExp(`宿主验证范围（config，共 1 项）：\`${checkCmd.replace(/[.*+?^${}()|[\]\\]/g, "\\$&")}\``));
	assert.match(verifyOut, /交付验收：已验证/);
	const statusOut = await router.handle(key, `/code status ${taskId}`, meta);
	assert.match(statusOut, /已验证/, "验收结论入档（/code status 可见）");
	// 范围变化 fail-closed：首次 verify 已绑定 setDigest，改检查集后重 verify 需 --confirm。
	// （node 同样用 execPath 绝对路径——裸 `node` 在非标准安装位主机的编码执行白名单 PATH 下找不到。）
	config.verify.checks = [{ cmd: `${process.execPath} --version` }, { cmd: "git --version" }];
	const denied = await router.handle(key, `/code verify ${taskId}`, meta);
	assert.match(denied, /验收命令集已变化.*--confirm/s);
	const confirmed = await router.handle(key, `/code verify ${taskId} --confirm`, meta);
	assert.match(confirmed, /宿主验证范围（config，共 2 项）/);
	assert.match(confirmed, /交付验收：已验证/);
});

test("BRD-051 R2③: bg pi verification failure headline states the reason", async (t) => {
	const dir = mkdtempSync(path.join(tmpdir(), "mpb-bg-verify-"));
	t.after(() => rmSync(dir, { recursive: true, force: true }));
	const state = path.join(dir, "state");
	mkdirSync(state);
	const config = fakeConfig(state);
	config.verify.checks = [{ cmd: "false" }];
	const runtime = await createBotRuntime(config, "test-key-no-network");
	const key = "local:u:coder";
	const meta = { fromUserid: "coder", isGroup: false };
	let toolNames: string[] = [];
	const factory: CodingSessionFactory = async (opts) => {
		toolNames = (opts.customTools ?? []).map((tool) => tool.name);
		return codingSessionStub([], async () => {}, "编码完成");
	};
	const pushes: string[] = [];
	const resource = await createChatResource(config, runtime, {
		key, meta, trust: "operator", toolset: buildChatToolset(config), codingSessionFactory: factory,
		codingTracker: new ActiveCodingTracker(), codingPush: async (_chatKey, text) => { pushes.push(text); },
	});
	t.after(async () => { try { await resource.session.dispose(); } finally { resource.shutdown?.(); } });
	const router = new ChatRouter({ ttlMs: 1000, maxActiveSessions: 1, timeoutMs: 1000, create: async () => resource });
	const bgOut = await router.handle(key, "/code --bg --engine pi 修一个会验证失败的任务", meta);
	assert.match(bgOut, /后台任务已启动/);
	for (let i = 0; i < 400 && !pushes.length; i++) await new Promise((resolve) => setTimeout(resolve, 25));
	assert.ok(pushes.length, "终态推送落定");
	const push = pushes[0]!;
	// BRD-051 R2③：验证失败不冒充完成——头行直给原因（失败项数），正文含交付报告。
	assert.ok(!push.includes("后台任务完成"), "验证失败不得头行报完成");
	assert.match(push, /后台任务失败 · 宿主验证未通过（失败 1 项）/);
	assert.match(push, /【交付验收】/, "推送正文含交付报告");
});

test("BRD-051 任务定位: /code list 忙时可查；历史任务 status/diff 绕过工作区锁", { ...skipUnless(hasUnixShell, "agy fake 引擎是 /bin/sh 脚本（POSIX）") }, async (t) => {
	const dir = mkdtempSync(path.join(tmpdir(), "mpb-locate-e2e-"));
	t.after(() => rmSync(dir, { recursive: true, force: true }));
	const state = path.join(dir, "state");
	mkdirSync(state);
	const config = fakeConfig(state);
	const fakeBin = (engine: string) => {
		const bin = path.join(dir, engine);
		writeFileSync(bin, `#!/bin/sh\nprintf '{"result":"${engine} result"}\\n'\n`, { mode: 0o700 });
		return bin;
	};
	config.codingCli = { claude: fakeBin("claude"), agy: fakeBin("agy") };
	const runtime = await createBotRuntime(config, "test-key-no-network");
	const key = "local:u:coder";
	const meta = { fromUserid: "coder", isGroup: false };
	const workspace = new CodingWorkspace(config, key);
	const resource = await createChatResource(config, runtime, { key, meta, trust: "operator", toolset: buildChatToolset(config), workspace });
	t.after(async () => { try { await resource.session.dispose(); } finally { resource.shutdown?.(); } });
	const router = new ChatRouter({ ttlMs: 1000, maxActiveSessions: 1, timeoutMs: 1000, create: async () => resource });

	// 空态明示。
	assert.match(await router.handle(key, "/code list", meta), /暂无编码任务记录/);

	// 一笔外部引擎任务 → 终态 lite 记录。
	const reply = await router.handle(key, "/code --engine agy 修改模块", meta);
	const taskId = /任务 (ct-[0-9a-z]+-[0-9a-f]+)/.exec(reply)?.[1];
	assert.ok(taskId, "外部引擎回执附任务号");

	// 占住工作区锁（模拟在途委派忙时）：宿主直答命令不经 router 锁，历史任务查询不得排队。
	let releaseLock: () => void = () => {};
	const held = workspace.run(async () => { await new Promise<void>((resolve) => { releaseLock = resolve; }); });
	await new Promise((resolve) => setTimeout(resolve, 20));
	try {
		// /code list 纯 store 读取，忙时即时可查。
		const listOut = await router.handle(key, "/code list", meta);
		assert.match(listOut, new RegExp(taskId));
		assert.match(listOut, /已完成 · \[local:agy\]/);
		assert.match(listOut, /验证：未验证/);
		assert.match(listOut, /下一步：\/code verify/);
		assert.match(listOut, /数据截至/);
		// 历史任务（终态）status 绕过锁；lite diff 走指引文本（也不经锁）。
		const statusOut = await router.handle(key, `/code status ${taskId}`, meta);
		assert.match(statusOut, /已完成/);
		assert.match(statusOut, /下一步：\/code verify/, "历史 lite 任务下一步为宿主验证");
		const diffOut = await router.handle(key, `/code diff ${taskId}`, meta);
		assert.match(diffOut, /外部引擎 lite 记录/);
	} finally {
		releaseLock();
		await held;
	}
});

test("BRD-051 R3 检查点 A: 子会话工具返回边界消费 /steer（一次消费即出队）", async (t) => {
	const state = mkdtempSync(path.join(tmpdir(), "mpb-steer-a-"));
	t.after(() => rmSync(state, { recursive: true, force: true }));
	const config = fakeConfig(state);
	const runtime = await createBotRuntime(config, "test-key-no-network");
	const workspace = new CodingWorkspace(config, "demo:u:admin");
	const chatKey = "demo:u:admin";
	const buffer = new SteerBuffer();
	assert.equal(buffer.push(chatKey, "不要改 A 文件，只改 B 文件").ok, true);
	let captured: ToolDefinition[] = [];
	const factory: CodingSessionFactory = async (opts) => {
		captured = opts.customTools ?? [];
		return codingSessionStub([], async () => {}, "done");
	};
	const result = await runPiCodingTurn({ config, runtime, workspace, chatKey, steer: { consume: () => buffer.consume(chatKey), drain: () => buffer.drain(chatKey) } }, "build it", { createSession: factory });
	assert.match(result.text, /done/);
	assert.ok(captured.length, "子会话工具已捕获");
	const tool = (captured.find((entry) => entry.name === "ls") ?? captured[0]!) as unknown as StubTool;
	// 第一次调用：结果文本尾部携带转向指令（宿主通知形态）。
	const first = JSON.stringify(await tool.execute("t1", {}));
	assert.match(first, /【宿主通知 · 用户中途转向要求】不要改 A 文件，只改 B 文件/);
	assert.match(first, /请立即按此调整后续步骤/);
	// 第二次调用：已消费，绝不重复注入。
	const second = JSON.stringify(await tool.execute("t2", {}));
	assert.ok(!second.includes("用户中途转向要求"), "一次消费即出队");
	assert.equal(buffer.pending(chatKey), 0);
	// 对照：无转向面（deps.steer 缺省）时工具结果零注入。
	let plain: ToolDefinition[] = [];
	const plainFactory: CodingSessionFactory = async (opts) => {
		plain = opts.customTools ?? [];
		return codingSessionStub([], async () => {}, "done");
	};
	await runPiCodingTurn({ config, runtime, workspace, chatKey }, "build it", { createSession: plainFactory });
	const plainTool = (plain.find((entry) => entry.name === "ls") ?? plain[0]!) as unknown as StubTool;
	assert.ok(!JSON.stringify(await plainTool.execute("t3", {})).includes("用户中途转向要求"), "缺省无转向面");
});

test("BRD-051 R3 检查点 B + 结算清理: 修复轮提示消费 /steer；结算 drain 残余并披露", async (t) => {
	const dir = mkdtempSync(path.join(tmpdir(), "mpb-steer-b-"));
	t.after(() => rmSync(dir, { recursive: true, force: true }));
	const state = path.join(dir, "state");
	mkdirSync(state);
	const config = fakeConfig(state);
	config.verify.checks = [{ cmd: "false" }];
	const runtime = await createBotRuntime(config, "test-key-no-network");
	const key = "local:u:coder";
	const meta = { fromUserid: "coder", isGroup: false };
	const buffer = new SteerBuffer();
	buffer.push(key, "修复时只改 B 文件");
	buffer.push(key, "顺带补一条变更说明");
	const prompts: string[] = [];
	const factory: CodingSessionFactory = async (opts) => {
		let handler: ((event: unknown) => void) | undefined;
		return {
			subscribe: (fn: (event: unknown) => void) => { handler = fn; return () => { handler = undefined; }; },
			prompt: async (input: string) => {
				prompts.push(input);
				await new Promise((resolve) => setTimeout(resolve, 5));
				handler?.({ type: "message_end", message: { role: "assistant", content: "编码完成" } });
			},
			abort: async () => {}, waitForIdle: async () => {}, dispose: async () => {}, messages: () => [],
		} as unknown as TurnSession;
	};
	const pushes: string[] = [];
	const resource = await createChatResource(config, runtime, {
		key, meta, trust: "operator", toolset: buildChatToolset(config), codingSessionFactory: factory,
		codingTracker: new ActiveCodingTracker(), codingPush: async (_chatKey, text) => { pushes.push(text); },
		steerBuffer: buffer,
	});
	t.after(async () => { try { await resource.session.dispose(); } finally { resource.shutdown?.(); } });
	const router = new ChatRouter({ ttlMs: 1000, maxActiveSessions: 1, timeoutMs: 1000, create: async () => resource });
	const bgOut = await router.handle(key, "/code --bg --engine pi 修一个会验证失败的任务", meta);
	assert.match(bgOut, /后台任务已启动/);
	for (let i = 0; i < 400 && !pushes.length; i++) await new Promise((resolve) => setTimeout(resolve, 25));
	assert.ok(pushes.length, "终态推送落定");
	// 检查点 B：修复轮提示头部携带转向指令；首轮委派提示不掺杂。
	assert.ok(prompts.length >= 2, `修复轮已运行（${prompts.length} 轮）`);
	assert.ok(!prompts[0]!.includes("用户中途转向要求"), "首轮委派提示不注入");
	assert.match(prompts[1]!, /【宿主通知 · 用户中途转向要求】修复时只改 B 文件/);
	assert.match(prompts[1]!, /\[定向修复\]/);
	// 结算清理：残余第二条 drain，交付文本诚实披露；缓冲归零不残留。
	assert.equal(buffer.pending(key), 0, "结算即清残余");
	assert.match(pushes[0]!, /未消费的转向指令已随任务结束移除：「顺带补一条变更说明」/);
});
