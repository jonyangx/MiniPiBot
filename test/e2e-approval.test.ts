/** 审批、技能采纳与宿主续跑的装配级验证。 */

import assert from "node:assert/strict";
import { execFile } from "node:child_process";
import { existsSync, mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { promisify } from "node:util";
import type { AgentSession } from "@earendil-works/pi-coding-agent";
import { createAssistantMessageEventStream, fauxAssistantMessage, fauxProvider } from "@earendil-works/pi-ai";
import { tmpdir } from "node:os";
import path from "node:path";
import { test } from "node:test";
import { buildChatToolset, createChatResource, trustFor } from "../src/chat/assembly.ts";
import { ApprovalGate, approvalOutcomeNote, formatExecutedReply, shouldResumeOnApproval, type ApprovalOutcomeEvent } from "../src/chat/approval.ts";
import { scriptApprovalHash } from "../src/chat/approval-cards.ts";
import { ApprovalStats, countScriptApprovals } from "../src/chat/approval-stats.ts";
import { createBotRuntime, type TurnSession } from "../src/agent/session.ts";
import { listWorkOrders, TaskWorkOrders } from "../src/chat/task-workorder.ts";
import { MountAuthority, loadSandboxConfig, type CodingSandbox } from "../tools/coding-sandbox.ts";
import type { CommandContext } from "../src/chat/commands.ts";
import { createScriptRepair, executeShellScript } from "../tools/script-shell.ts";
import { ChatRouter } from "../src/chat/router.ts";
import { ShellTaskStore } from "../src/chat/shell-task.ts";
import { SkillEvolution } from "../src/chat/skill-evolution.ts";
import { defaultCommands, skillCommand } from "../src/chat/commands.ts";
import { readAdoptedScript, resolveExecutableSkillScriptEntry, SkillReflection, solidifyInstalledSkill } from "../src/chat/skill-reflection.ts";
import { platformId, scriptFileExt } from "../src/infra/platform.ts";
import { fakeConfig } from "./helpers.ts";
import { WeComBotClient } from "../src/channel/wecom.ts";
import { buildApprovalStack } from "../src/ops/serve-approval.ts";
import { buildBackgroundServices } from "../src/ops/serve-background.ts";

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
	// 脚本按平台 shell 方言编写（BRD-013 R6：win32 执行走 cmd.exe，Unix 命令不存在）。
	const isWin = platformId() === "win32";
	const revised = isWin
		? "echo approval-flow-ok>report.txt\r\ntype report.txt"
		: "printf 'approval-flow-ok\\n' > report.txt\ngrep -Fx approval-flow-ok report.txt";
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
		const card = await execute("id", { script: isWin ? "type missing-input > report.txt" : "cat missing-input > report.txt", goal: "报告包含 approval-flow-ok" });
		assert.match(card.content[0].text, /想执行以下脚本，需要你的确认/);
		assert.match(card.content[0].text, /```(?:bash|cmd)/);
		assert.equal(existsSync(outputFile), false, "审批前没有产物");
		const failed = await gate.handleText({ ...meta, chatKey: key }, "/approve");
		assert.match(failed ?? "", /退出码 1/);
		assert.match(failed ?? "", /输入文件不存在，直接生成并检查报告/);
		assert.ok(failed?.includes(revised));
		assert.match(repairPrompts[0]!, /报告包含 approval-flow-ok/);
		// 缺失文件症状按方言呈现：bash "No such file" / cmd 中文系统 "找不到指定的文件"（或英文 "cannot find the file"）。
		assert.match(repairPrompts[0]!, isWin ? /missing-input.*(?:cannot find the file|找不到|not recognized)/i : /missing-input.*No such file/);
		assert.equal(readFileSync(outputFile, "utf8"), "", "修订稿在再次批准前尚未执行");
		const reply = await gate.handleText({ ...meta, chatKey: key }, "/approve");
		assert.match(reply ?? "", /脚本已执行完成/);
		assert.ok(!reply?.includes("approval-flow-ok"), "2026-12 输出纪律：用户直答只发简短回执，不内联脚本输出原文");
		const executed = outcomes.find((e) => e.kind === "executed" && e.pendingKind === "script");
		assert.ok(executed?.result?.includes("approval-flow-ok"), "脚本输出经 modelResult 进结局 note（续跑轮模型总结的数据源）");
		assert.equal(readFileSync(outputFile, "utf8"), isWin ? "approval-flow-ok\r\n" : "approval-flow-ok\n");
		assert.equal(repairPrompts.length, 1);
	} finally { resource.detach?.(); await resource.session.dispose(); resource.shutdown?.(); }
});

test("e2e: BRD-042 R4 同款脚本复批统计——首次批准后同款卡尾升格建议（solidify / propose_plan）", async (t) => {
	const dir = mkdtempSync(path.join(tmpdir(), "mpb-approval-r4-"));
	t.after(() => rmSync(dir, { recursive: true, force: true }));
	const config = fakeConfig(dir);
	config.adminUserids = ["admin"];
	const runtime = await createBotRuntime(config, "test-key-no-network");
	const toolset = buildChatToolset(config);
	const meta = { isGroup: false, fromUserid: "admin" };
	const key = "bot:u:admin";
	// serve 同款遥测接法：ApprovalStats 实例直作 telemetry（结构兼容，含 R4 recordScriptApproval 埋点）。
	const stats = new ApprovalStats({ stateDir: dir });
	const gate = new ApprovalGate({
		stateDir: dir,
		isAllowed: (m) => trustFor(m, config) === "admin",
		execute: async (command) => `ran:${command}`,
		executeScript: async () => ({ status: "ok", text: "r4-done", exitCode: 0 }),
		telemetry: stats,
	});
	const resource = await createChatResource(config, runtime, { key, meta, trust: "admin", toolset, approvalGate: gate });
	try {
		const session = resource.session as AgentSession;
		const tool = session.agent.state.tools.find((tool) => tool.name === "run_shell_script")!;
		const execute = tool.execute as unknown as
			(id: string, params: { script: string; goal?: string }) => Promise<{ content: { text: string }[] }>;
		const script = "echo r4-sample";
		// 首次：计数 0 → 零新增文案（回归安全；标记原因保持缺省「任意执行面」形态）
		const first = await execute("id", { script, goal: "样例" });
		assert.match(first.content[0].text, /想执行以下脚本，需要你的确认/);
		assert.doesNotMatch(first.content[0].text, /同款脚本此前已批准/);
		assert.match(first.content[0].text, /任意执行面/, "计数 0 时缺省标记原因不变");
		assert.match((await gate.handleText({ ...meta, chatKey: key }, "/approve")) ?? "", /脚本已执行完成/);
		// 埋点闭环：gate 终态结算 → telemetry → approval-stats.json（记录即落盘）
		const sha = scriptApprovalHash(script);
		assert.equal(countScriptApprovals(dir, sha), 1, "批准终态恰计一次且已持久化");
		// 第二次同款（scope once 不留授权）：卡尾出现升格建议，含可执行命令
		const second = await execute("id", { script, goal: "样例" });
		assert.match(second.content[0].text, /同款脚本此前已批准 1 次/);
		assert.match(second.content[0].text, /\/skill solidify 后经 run_adopted_skill 免审批/);
		assert.match(second.content[0].text, /propose_plan 一族一票/);
		assert.equal(countScriptApprovals(dir, sha), 1, "仅出卡不计数（批准落地才计）");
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
		assert.ok(existsSync(path.join(dir, "skills", "weather-report", `script.${scriptFileExt()}`)), "带 bash 围栏的草稿应落平台化脚本文件");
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

test("e2e: 管理员自然语言查询经固化技能直达，参数错误和登录失效进入复盘", async (t) => {
	if (platformId() === "win32" || !(await promisify(execFile)("python3", ["--version"]).then(() => true, () => false))) return t.skip("需要 POSIX 和 python3");
	const dir = mkdtempSync(path.join(tmpdir(), "mpb-query-"));
	t.after(() => rmSync(dir, { recursive: true, force: true }));
	const config = fakeConfig(dir);
	config.adminUserids = ["admin"];
	const key = "bot:u:admin";
	const meta = { isGroup: false, fromUserid: "admin" };
	const root = path.join(dir, "skills", "ease-cli");
	// 夹具：最小固化技能（仓库 vendored skills/ease 已随 BRD-052 流面迁移删除——夹具自带
	// SKILL.md + scripts/cli.py 只读派发层，语义与固化入口契约一致：子命令直映 ease-cli，不依赖已删目录）。
	mkdirSync(path.join(root, "scripts"), { recursive: true });
	writeFileSync(path.join(root, "SKILL.md"), "---\nname: ease-cli\ndescription: ease-cli 只读查询夹具\n---\n\n只读查询派发（测试夹具）。\n");
	writeFileSync(path.join(root, "scripts", "cli.py"), `#!/usr/bin/env python3
"""ease-cli 只读查询夹具：子命令直映 ease-cli 只读面（测试用，无 sibling 模块）。"""
import os
import subprocess
import sys

BUILDERS = {
    "status": lambda rest: ["status"] + (["--json"] if "--json" in rest else []),
    "task-list": lambda rest: ["task", "list"],
    "task-progress": lambda rest: ["task", "progress", rest[0]],
    "task-detail": lambda rest: ["task", "detail", rest[0], "--json"],
    "session-get": lambda rest: ["session", "get", "--session-id", rest[0], "--json"],
}

def main(argv):
    builder = BUILDERS.get(argv[0] if argv else "")
    if builder is None:
        print("未知子命令：%s" % " ".join(argv), file=sys.stderr)
        return 2
    binary = os.environ.get("EASE_CLI_BIN") or "ease-cli"
    try:
        return subprocess.run([binary] + builder(argv[1:])).returncode
    except OSError as e:
        print(str(e), file=sys.stderr)
        return 1

if __name__ == "__main__":
    sys.exit(main(sys.argv[1:]))
`, { mode: 0o700 });
	const preview = solidifyInstalledSkill(config, "ease-cli");
	solidifyInstalledSkill(config, "ease-cli", { expectedHash: preview.scriptHash, authorizedBy: key });
	const bin = path.join(dir, "fake-ease");
	const calls = path.join(dir, "calls");
	writeFileSync(bin, `#!/usr/bin/env python3
import json, sys
with open(${JSON.stringify(calls)}, 'a') as f:
    print(*sys.argv[1:], file=f)
if sys.argv[1] == 'status':
    print(json.dumps({'state': 'healthy'}))
elif sys.argv[3] == 'A:0000':
    print('尚未登录')
    sys.exit(1)
else:
    print(json.dumps({'title': '示例任务', 'status': '进行中'}))
`, { mode: 0o700 });
	const previous = process.env.EASE_CLI_BIN;
	process.env.EASE_CLI_BIN = bin;
	t.after(() => { if (previous === undefined) delete process.env.EASE_CLI_BIN; else process.env.EASE_CLI_BIN = previous; });
	const notifications: string[] = [];
	const evolution = new SkillEvolution({
		stateDir: dir, run: async () => "unexpected", ask: async () => "unexpected",
		notify: async (_key, text) => { notifications.push(text); },
	});
	const reflection = new SkillReflection({ config, ask: async () => "unexpected", notify: async () => {} });
	evolution.setQueryContext({ config, reflection, isAdmin: (chatKey) => chatKey === key });
	const gate = new ApprovalGate({ stateDir: dir, isAllowed: () => true, execute: async () => "unexpected" });
	const runtime = await createBotRuntime(config, "test-key-no-network");
	const resource = await createChatResource(config, runtime, {
		key, meta, trust: "admin", toolset: buildChatToolset(config), approvalGate: gate, evolution,
	});
	const router = new ChatRouter({ ttlMs: 60_000, maxActiveSessions: 1, timeoutMs: 5000, create: async () => resource });
	try {
		(resource.session as AgentSession).agent.streamFunction = () => { throw new Error("查询不应调用模型"); };
		assert.match(await router.handle(key, "查一下 Ease 任务 A:1234 的进度", meta), /进行中/);
		assert.match(await router.handle(key, "查询 Ease 会话 42 详情", meta), /sessionId/);
		assert.match(await router.handle(key, "查 Ease 任务 A:0000 进度", meta), /登录/);
		assert.equal(gate.pendingCount(key), 0);
		assert.deepEqual(readFileSync(calls, "utf8").trim().split("\n"), ["status --json", "task progress A:1234", "status --json", "task progress A:0000"]);
		const stats = await evolution.performance.report(key);
		assert.match(stats, /query-v1:[a-f0-9]{12}/);
		assert.match(stats, /task-progress/);
		assert.match(stats, /参数/);
		assert.match(stats, /登录/);
		assert.doesNotMatch(stats, /A:1234|A:0000/);
		assert.equal(await resource.skillQuery?.("查 Ease 任务 A:1234 的进度并取消", new AbortController().signal), undefined);
		assert.match(await router.handle(key, "查询 Ease 会话 43 详情", meta), /sessionId/);
		assert.match(await router.handle(key, "查询 Ease 会话 44 详情", meta), /sessionId/);
		await evolution.reviewDaily(0, "Asia/Shanghai");
		assert.equal(notifications.length, 1);
		assert.match(notifications[0]!, /session-get 连续 3 次出现参数问题/);
		assert.doesNotMatch(notifications[0]!, /42|43|44/);
		await evolution.reviewDaily(0, "Asia/Shanghai", Date.now() + 86_400_000);
		assert.equal(notifications.length, 1);
		writeFileSync(path.join(root, "scripts", "changed.py"), "print('changed')");
		assert.match(await router.handle(key, "查 Ease 任务列表", meta), /--refresh/);
		assert.equal(readFileSync(calls, "utf8").trim().split("\n").length, 4);
		const session = { ...meta, chatKey: key, canPublish: true };
		const runs = await evolution.handle(session, "stats runs");
		const first = runs?.match(/task-progress 成功 · ([a-f0-9-]{36})/)?.[1];
		assert.ok(first);
		assert.doesNotMatch(runs!, /A:1234|A:0000/);
		assert.doesNotMatch((await evolution.handle({ ...session, chatKey: "bot:u:other" }, "stats runs"))!, new RegExp(first));
		assert.match((await evolution.handle(session, `feedback 需要修正 ${first} 精简输出`))!, /指定运行/);
		assert.doesNotMatch((await evolution.handle(session, "stats runs"))!, new RegExp(first));
		solidifyInstalledSkill(config, "ease-cli", { expectedHash: preview.scriptHash, authorizedBy: key, refresh: true });
		assert.match(await router.handle(key, "查 Ease 任务 A:1234 的进度", meta), /进行中/);
		const updated = await evolution.performance.report(key);
		assert.equal(new Set(updated.match(/query-v1:[a-f0-9]{12}/g)).size, 2);
		assert.doesNotMatch(updated, /新旧对比/);
		const query = "查 Ease 任务 A:1234 的进度";
		const rule = "ease-cli --query task-progress";
		const command = (input: string) => evolution.handle(session, input, gate);
		assert.match((await command("feedback 需要修正 精简输出"))!, /已记录/);
		assert.equal(await router.handle(key, query, meta), "A:1234 · 示例任务 · 进行中");
		assert.match((await command("feedback 需要修正 缩短输出"))!, /已记录/);
		await evolution.reviewDaily(0, "Asia/Shanghai", Date.now() + 2 * 86_400_000);
		assert.match(notifications[1]!, /私有草稿/);
		const draft = await command(`draft ${rule}`);
		const version = draft?.match(/[a-f0-9-]{36}/)?.[0];
		assert.ok(version);
		assert.match(draft!, /原答复.*示例任务/);
		assert.match((await command(`enable ${rule} ${version}`))!, /先通过/);
		assert.match((await command(`trial ${rule} A:1234 并取消`))!, /任务ID/);
		assert.equal(gate.pendingCount(key), 0);
		const card = await command(`trial ${rule} A:1234`);
		const approval = card?.match(/\/approve ([a-f0-9-]{36})/)?.[1];
		assert.ok(approval);
		assert.match((await gate.handleText(session, "/approve"))!, /审批 ID|编号|\/approve/);
		assert.match((await gate.handleText(session, `/approve ${approval}`))!, /试跑通过/);
		assert.equal(await router.handle(key, query, meta), "A:1234 · 示例任务 · 进行中");
		assert.match((await command(`enable ${rule} ${version}`))!, /已启用/);
		assert.equal(await router.handle(key, query, meta), "A:1234 · 进行中");
		assert.equal(await router.handle(key, "查 Ease 任务 A:1234 的详情", meta), "A:1234 · 示例任务 · 进行中");
		assert.equal((await new SkillEvolution({ stateDir: dir, run: async () => "", ask: async () => "", notify: async () => {} }).versions.progressRule(key))?.status, "active");
		assert.equal(await evolution.versions.progressRule("bot:u:other"), undefined);
		assert.match((await command(`rollback ${rule}`))!, /恢复默认/);
		assert.equal(await router.handle(key, query, meta), "A:1234 · 示例任务 · 进行中");
		assert.equal(await evolution.versions.get(key, "ease-cli"), undefined);
		assert.match((await command("stats"))!, /证据不足，默认 4 次，精简 1 次/);
		await command("feedback 需要修正 精简输出");
		await router.handle(key, query, meta);
		await command("feedback 需要修正 精简输出");
		await evolution.reviewDaily(0, "Asia/Shanghai", Date.now() + 3 * 86_400_000);
		const staleCard = await command(`trial ${rule} A:1234`);
		const staleApproval = staleCard?.match(/\/approve ([a-f0-9-]{36})/)?.[1];
		assert.ok(staleApproval);
		const before = readFileSync(calls, "utf8");
		writeFileSync(path.join(root, "scripts", "changed.py"), "print('new')");
		assert.match((await gate.handleText(session, `/approve ${staleApproval}`))!, /授权已变化/);
		assert.equal(readFileSync(calls, "utf8"), before);
		assert.match((await command(`skip ${rule}`))!, /已拒绝/);
		await evolution.reviewDaily(0, "Asia/Shanghai", Date.now() + 4 * 86_400_000);
		assert.equal(await evolution.versions.progressRule(key), undefined);
	} finally { await router.disposeAll(); }
});

test("e2e: 固化入口在 shell_task、单命令、脚本中共用授权，保留参数和验收事实", async (t) => {
	if (!(await promisify(execFile)("python3", ["--version"]).then(() => true, () => false))) return t.skip("需要 python3");
	const dir = mkdtempSync(path.join(tmpdir(), "mpb-solidified-"));
	t.after(() => rmSync(dir, { recursive: true, force: true }));
	const config = fakeConfig(dir);
	config.adminUserids = ["admin"];
	const key = "bot:u:admin";
	const meta = { isGroup: false, fromUserid: "admin" };
	const root = path.join(dir, "skills", "ease-cli");
	mkdirSync(path.join(root, "scripts"), { recursive: true });
	writeFileSync(path.join(root, "SKILL.md"), "---\nname: ease-cli\ndescription: 查询\n---\n");
	const entry = path.join(root, "scripts", "cli.py");
	writeFileSync(entry, "import sys, json\nprint(json.dumps(sys.argv[1:]))\n");
	const preview = solidifyInstalledSkill(config, "ease-cli");
	solidifyInstalledSkill(config, "ease-cli", { expectedHash: preview.scriptHash, authorizedBy: key });
	const cards: string[] = [];
	const gate = new ApprovalGate({
		stateDir: dir, isAllowed: () => true, execute: async () => "unexpected",
		executeScript: async () => "unexpected",
		push: async (_key, text) => { cards.push(text); },
	});
	const runtime = await createBotRuntime(config, "test-key-no-network");
	const store = new ShellTaskStore(dir);
	const resource = await createChatResource(config, runtime, {
		key, meta, trust: "admin", toolset: buildChatToolset(config), approvalGate: gate, shellTaskStore: store,
	});
	try {
		const tools = (resource.session as AgentSession).agent.state.tools;
		const call = async (name: string, params: Record<string, unknown>) => {
			const tool = tools.find((item) => item.name === name)!;
			const result = await tool.execute("id", params, undefined, undefined);
			return result.content[0]?.type === "text" ? result.content[0].text : "";
		};
		const cmd = "python3 skills/ease-cli/scripts/cli.py";
		const result = await call("shell_task", {
			kind: "mutation", goal: "查询并核对输出",
			steps: [
				{ script: `${cmd} status`, check: { kind: "output-contains", text: "status" } },
				{ command: "ease-cli task list --json", dependsOn: ["s1"], check: { kind: "output-contains", text: "task-list" } },
			],
		});
		assert.equal(cards.length, 0, result);
		assert.match(result, /已验证/);
		assert.match(await call("run_whitelisted_command", { command: "ease-cli status" }), /\["status"\]/);
		assert.match(await call("run_whitelisted_command", { command: "ease-cli task detail A:1234" }), /\["task-detail", "A:1234"\]/);
		assert.match(await call("run_whitelisted_command", { command: "ease-cli chat agent list --ready-only" }), /\["chat-agent-list", "--ready-only"\]/);
		assert.match(await call("run_whitelisted_command", { command: "ease-cli session get --session-id 42 --json" }), /\["session-get", "42", "--json"\]/);
		assert.match(await call("run_shell_script", { script: `python3 "$HOME/skills/ease-cli/scripts/cli.py" "a  b" ""` }), /\["a  b", ""\]/);
		assert.match(await call("run_shell_script", { script: 'SKILL_DIR="$HOME/skills/ease-cli"\npython3 "$SKILL_DIR/scripts/cli.py" status' }), /\["status"\]/);
		assert.match(await call("run_shell_script", { script: `export MPB_TEMP_OVERRIDE=1\n${cmd} status` }), /临时环境设置/);
		assert.match(await call("run_shell_script", { script: "python3 /other/skills/ease-cli/scripts/cli.py status" }), /入口路径与固化目录不一致/);
		assert.match(await call("shell_task", {
			kind: "mutation", goal: "验收只能依据实际输出",
			steps: [{ command: `${cmd} status`, check: { kind: "output-contains", text: "脚本已执行完成" } }],
		}), /验收失败/);
		writeFileSync(path.join(root, "scripts", "extra.py"), "print('drift')\n");
		assert.match(await call("run_whitelisted_command", { command: "ease-cli status" }), /--refresh/);
		assert.match(await call("run_shell_script", { script: `${cmd} status` }), /--refresh/);
		assert.equal(cards.length, 0);
		assert.match(await call("run_whitelisted_command", { command: "ease-cli task cancel 42" }), /\/approve/);
		assert.equal(cards.length, 1);
	} finally { resource.detach?.(); await resource.session.dispose(); resource.shutdown?.(); }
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
		// 3b) 固化包装改道（2026-12-22 #568 实发）：run_shell_script 收到已固化入口的纯包装
		// （env 导出 + 入口调用，无其他实质行）→ 不出卡不执行，直接引导 run_adopted_skill 免审批通道。
		const shellTool = session.agent.state.tools.find((tool) => tool.name === "run_shell_script")!;
		const shellExecute = shellTool.execute as unknown as
			(id: string, params: { script: string }) => Promise<{ content: { text: string }[] }>;
		const wrapperScript = `export DISK_FLAG=1\npython3 ${path.join(dir, "skills", "disk-report", `script.${scriptFileExt()}`)} list\n`;
		const redirected = await shellExecute("id", { script: wrapperScript });
		assert.match(redirected.content[0].text, /run_adopted_skill/, "纯包装不出卡，引导免审批通道");
		assert.doesNotMatch(redirected.content[0].text, /审批卡已直接发送/, "改道在审批请求之前拦截");
	} finally { resource.detach?.(); await resource.session.dispose(); resource.shutdown?.(); }

	// 4) 篡改脚本（内容漂移）→ 哈希不匹配 → 拒绝执行（防 TOCTOU）
	const script = path.join(dir, "skills", "disk-report", `script.${scriptFileExt()}`);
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

/**
 * BRD-042 R1/R2 装配级（真实 resolveScript 缝：resolveExecutableSkillScriptEntry → 工具执行）：
 * - R2（运行编号 6ceab423 实发）：运营者全文审阅并哈希钉死的固化脚本，正文含敏感 pattern
 *   形态（.env 引用）→ 不再被重审（正常执行）；同一内容经 legacy 采纳记录 → 仍 DENIED。
 * - R1（审批卡 #568 实发）：SKILL.md requires-env 声明键随固化入账——预览披露配置状态、
 *   执行缺键 DENIED（含键名与 <stateDir>/.env 指引）、补齐后正常执行。
 */
test("e2e: BRD-042 R1/R2——固化 env 声明契约与固化正文敏感扫描精确化（solidify → run_adopted_skill）", async (t) => {
	const execFileP = promisify(execFile);
	const pythonAvailable = await execFileP("python3", ["--version"]).then(() => true, () => false);
	const dir = mkdtempSync(path.join(tmpdir(), "mpb-brd042-"));
	t.after(() => rmSync(dir, { recursive: true, force: true }));
	const config = fakeConfig(dir);
	config.adminUserids = ["admin"];
	// 6ceab423 形态：敏感 pattern 含 .env——固化正文按设计引用自己的凭据面。
	config.sensitivePatterns = [".env"];
	const runtime = await createBotRuntime(config, "test-key-no-network");
	const toolset = buildChatToolset(config);
	const meta = { isGroup: false, fromUserid: "admin" };
	const key = "bot:u:admin";
	const command = skillCommand({ listSkills: () => [] } as never, config);
	const ctx = { key, isGroup: false, trust: "admin" } as never;

	// 1) R2 shell 入口：solidified 正文含 .env 引用 → 正常执行（legacy 对照见下）
	const shellSkill = path.join(dir, "skills", "mw-shell");
	mkdirSync(shellSkill, { recursive: true });
	writeFileSync(path.join(shellSkill, "SKILL.md"), "---\nname: mw-shell\ndescription: 读自己的凭据面\n---\n\n# mw-shell\n\n查询用。\n");
	writeFileSync(path.join(shellSkill, "script.sh"), "echo shell reads .env creds\n");
	const shellPreview = solidifyInstalledSkill(config, "mw-shell");
	assert.match(await command.execute(ctx, `/skill solidify mw-shell ${shellPreview.scriptHash}`), /已授权/);
	assert.equal(resolveExecutableSkillScriptEntry(config, "mw-shell")?.authorization, "solidified");

	// 2) legacy 采纳记录：同款正文（.env 引用）→ 仍 DENIED（精确化只豁免 solidified）
	const legacySkill = path.join(dir, "skills", "mw-legacy");
	mkdirSync(legacySkill, { recursive: true });
	writeFileSync(path.join(legacySkill, "SKILL.md"), "---\nname: mw-legacy\ndescription: d\n---\n\n# mw-legacy\n\n正文。\n");
	writeFileSync(path.join(legacySkill, "script.sh"), "echo legacy reads .env creds\n");
	const legacyHash = solidifyInstalledSkill(config, "mw-legacy").scriptHash!;
	const configJsonPath = path.join(dir, "config.json");
	const base = existsSync(configJsonPath) ? JSON.parse(readFileSync(configJsonPath, "utf8")) as Record<string, unknown> : {};
	base.reflection = { state: { [key]: { adopted: [{ name: "mw-legacy", scriptHash: legacyHash }] } } };
	writeFileSync(configJsonPath, JSON.stringify(base));
	assert.equal(resolveExecutableSkillScriptEntry(config, "mw-legacy")?.authorization, "legacy");

	// 3) R1 python 入口：requires-env 声明 + 正文 .env 引用（缺键先被 env 层拒，敏感层已豁免）
	if (pythonAvailable) {
		const pySkill = path.join(dir, "skills", "mw-py");
		mkdirSync(path.join(pySkill, "scripts"), { recursive: true });
		writeFileSync(path.join(pySkill, "SKILL.md"),
			"---\nname: mw-py\ndescription: 声明 env 的固化技能\nrequires-env: [MPB_E2E_A2A_TOKEN]\n---\n\n# mw-py\n\n访问用。\n");
		writeFileSync(path.join(pySkill, "scripts", "cli.py"),
			"import os\nprint('token=' + os.environ.get('MPB_E2E_A2A_TOKEN', 'missing'))\nprint('config: .env (operator managed)')\n");
		// 预览披露声明键与配置状态（缺键给 .env 指引）
		const previewReply = await command.execute(ctx, "/skill solidify mw-py");
		assert.match(previewReply, /声明所需 env：/);
		assert.match(previewReply, /MPB_E2E_A2A_TOKEN（未配置——运营者将值写入 <stateDir>\/\.env 后重启生效）/);
		const pyPreview = solidifyInstalledSkill(config, "mw-py");
		assert.match(await command.execute(ctx, `/skill solidify mw-py ${pyPreview.scriptHash}`), /已授权/);
	}

	const gate = new ApprovalGate({ stateDir: dir, isAllowed: (m) => trustFor(m, config) === "admin", execute: async (c) => `ran:${c}` });
	const resource = await createChatResource(config, runtime, { key, meta, trust: "admin", toolset, approvalGate: gate });
	try {
		const session = resource.session as AgentSession;
		const tool = session.agent.state.tools.find((tool) => tool.name === "run_adopted_skill")!;
		const execute = tool.execute as unknown as
			(id: string, params: { skillName: string }) => Promise<{ content: { text: string }[] }>;
		// R2：solidified 正文 .env 引用 → 正常执行，不再 DENIED
		const shellResult = await execute("id", { skillName: "mw-shell" });
		assert.match(shellResult.content[0].text, /已执行完成/);
		assert.match(shellResult.content[0].text, /shell reads \.env creds/);
		assert.doesNotMatch(shellResult.content[0].text, /DENIED/);
		// R2 对照：legacy 同款正文 → 仍 DENIED（敏感扫描对非 solidified 全扫不变）
		const legacyResult = await execute("id", { skillName: "mw-legacy" });
		assert.match(legacyResult.content[0].text, /DENIED: 脚本命中敏感目标/);
		if (pythonAvailable) {
			// R1：声明键缺失 → DENIED 含键名与 .env 指引（敏感层已豁免——否则先返回敏感文案）
			const denied = await execute("id", { skillName: "mw-py" });
			assert.match(denied.content[0].text, /DENIED: 固化技能声明所需 env 键 MPB_E2E_A2A_TOKEN 未配置/);
			assert.match(denied.content[0].text, /<stateDir>\/\.env/);
			assert.doesNotMatch(denied.content[0].text, /敏感目标/);
			assert.doesNotMatch(denied.content[0].text, /token=/, "缺键不执行");
			// R1 补齐 + R2 python 路径：正文 .env 引用 + 键齐备 → 正常执行（env 值透传可见）
			process.env.MPB_E2E_A2A_TOKEN = "e2e-token";
			t.after(() => { delete process.env.MPB_E2E_A2A_TOKEN; });
			const ok = await execute("id", { skillName: "mw-py" });
			assert.match(ok.content[0].text, /已执行完成/);
			assert.match(ok.content[0].text, /token=e2e-token/);
			assert.match(ok.content[0].text, /config: \.env/);
		}
	} finally { resource.detach?.(); await resource.session.dispose(); resource.shutdown?.(); }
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

test("e2e: 受管定时任务试跑后，经原单聊审批 ID 启用", async (t) => {
	const dir = mkdtempSync(path.join(tmpdir(), "mpb-workflow-approval-"));
	t.after(() => rmSync(dir, { recursive: true, force: true }));
	const config = fakeConfig(dir);
	config.adminUserids = ["alice", "bob"];
	config.wecom.botId = "bot";
	const runtime = await createBotRuntime(config, "test-key-no-network");
	const provider = fauxProvider({ provider: "workflow-test" });
	provider.setResponses([fauxAssistantMessage("试跑结果")]);
	runtime.modelRuntime.registerNativeProvider(provider.provider);
	const approvalGate = new ApprovalGate({ stateDir: dir, isAllowed: (meta) => trustFor(meta, config) === "admin", execute: async () => "" });
	const { workflowManager, scheduler } = buildBackgroundServices({
		config, appVersion: "test", runtime: { ...runtime, model: provider.getModel() }, toolset: buildChatToolset(config),
		client: null, approvalGate, scriptGuards: { sensitivePatterns: [], hardDeny: [] },
	});
	t.after(async () => { scheduler.stop(); await workflowManager.close(); await approvalGate.close(); });
	const scope = { owner: "alice", botId: "bot", chatKey: "bot:u:alice" };
	const created = await workflowManager.manage(scope, { op: "create", schedule: "每天8点整理清单", prompt: "整理清单", executionScope: "text_only" });
	const draftId = /草稿 (\S{8})/.exec(created)![1];
	const draft = workflowManager.draftFor(scope.owner, draftId)!;
	await workflowManager.manage(scope, { op: "trial", draftId, revision: draft.revision });
	await workflowManager.waitForIdle();
	assert.ok(draft.trialRunId);
	const card = await workflowManager.manage(scope, { op: "request_enable", draftId, revision: draft.revision, trialRunId: draft.trialRunId });
	const approvalId = /\/approve ([0-9a-f-]{36})/.exec(card)?.[1];
	assert.ok(approvalId);
	assert.match(await approvalGate.handleText({ chatKey: "bot:u:bob", fromUserid: "bob", isGroup: false }, `/approve ${approvalId}`) ?? "", /无效/);
	assert.equal(workflowManager.runStore.load().managedJobs?.length ?? 0, 0);
	assert.match(await approvalGate.handleText({ chatKey: scope.chatKey, fromUserid: scope.owner, isGroup: false }, `/approve ${approvalId}`) ?? "", /已启用/);
	assert.equal(workflowManager.runStore.load().managedJobs?.[0].executionScope, "text_only");
});

/**
 * BRD-051 R4 装配级断言（工具可见性 + 全链路）：
 * 1) privileged 会话注入 propose_plan（description 含 workorder 模式）与 task_panel（含 link_exec）；
 * 2) propose_plan mode=workorder 经注入的 workOrders 出动态工作单卡（直推）→ /approve →
 *    检查点暂停 → resume 完成（真实 ApprovalGate + TaskWorkOrders 编排）。
 */
test("e2e: BRD-051 R4 动态检查点工作单（propose_plan workorder 模式）+ task_panel link_exec 可见", async (t) => {
	const dir = mkdtempSync(path.join(tmpdir(), "mpb-brd051r4-"));
	t.after(() => rmSync(dir, { recursive: true, force: true }));
	const config = fakeConfig(dir);
	config.adminUserids = ["admin"];
	const runtime = await createBotRuntime(config, "test-key-no-network");
	const toolset = buildChatToolset(config);
	const meta = { isGroup: false, fromUserid: "admin" };
	const key = "bot:u:admin-r4";
	const pushed: { chatKey: string; text: string }[] = [];
	const sandbox: CodingSandbox = {
		active: false, reason: "单测 fake",
		authority: new MountAuthority({ stateDir: dir, config: loadSandboxConfig(dir) }),
		net: true,
	};
	const gate = new ApprovalGate({
		stateDir: dir,
		isAllowed: (m) => trustFor(m, config) === "admin",
		execute: async (c) => `ran:${c}`,
		executeTask: async (id) => workOrders!.start(id),
		push: async (chatKey, text) => { pushed.push({ chatKey, text }); },
	});
	const router = new ChatRouter({
		ttlMs: 60_000, maxActiveSessions: 4, timeoutMs: 1000,
		create: async () => { throw new Error("单测不经会话装配"); },
	});
	t.after(() => router.disposeAll());
	const runs: number[] = [];
	let workOrders!: TaskWorkOrders;
	workOrders = new TaskWorkOrders({
		config, runtime: { modelRuntime: {} as never, model: {} as never }, sandbox, approvalGate: gate,
		getRouter: () => router, push: async (chatKey, text) => { pushed.push({ chatKey, text }); },
		runPhase: async (_order, index) => { runs.push(index); return { text: `阶段${index + 1}产物` }; },
	});
	t.after(() => workOrders.close());
	const resource = await createChatResource(config, runtime, { key, meta, trust: "admin", toolset, approvalGate: gate, workOrders });
	try {
		const session = resource.session as AgentSession;
		// 工具可见性：propose_plan 描述含 workorder 模式；task_panel 描述含 link_exec
		const propose = session.agent.state.tools.find((tool) => tool.name === "propose_plan")!;
		assert.ok(propose, "propose_plan 注入（workOrders 装配门通过）");
		assert.match(propose.description, /workorder/);
		const panel = session.agent.state.tools.find((tool) => tool.name === "task_panel")!;
		assert.ok(panel, "task_panel 注入");
		assert.match(panel.description, /link_exec/);
		// propose_plan mode=workorder → 动态工作单卡直推
		const execute = propose.execute as unknown as
			(id: string, params: { mode: string; goal: string; steps: string[]; expectedCommands?: string[]; humanCheckpoints?: number[] }) =>
				Promise<{ content: { text: string }[] }>;
		const ack = await execute("id", { mode: "workorder", goal: "落地重构", steps: ["梳理现状", "实施重构", "回归验证"], humanCheckpoints: [2] });
		assert.match(ack.content[0]!.text, /动态工作单卡已直接发送给用户|需要你的确认/);
		const card = pushed.at(-1)!.text;
		assert.match(card, /来源：动态计划「落地重构」/);
		assert.match(card, /完成后暂停等确认/, "阶段 2 检查点标记上卡");
		// /approve → 编排：阶段 1 完成 → 阶段 2 检查点暂停
		await gate.handleText({ ...meta, chatKey: key }, "/approve");
		const deadline = Date.now() + 5_000;
		while (Date.now() < deadline) {
			const orders = listWorkOrders(config, key);
			if (orders[0]?.status === "paused") break;
			await new Promise((resolve) => setTimeout(resolve, 10));
		}
		await workOrders.close();
		const paused = listWorkOrders(config, key)[0]!;
		assert.equal(paused.status, "paused");
		assert.deepEqual(runs, [0, 1], "检查点阶段 2 完成后暂停（不越检查点）");
		assert.ok(pushed.some((p) => /人工检查点 · 阶段 2\/3/.test(p.text)), "checkpointReport 直推");
		// resume → 完成
		assert.match(await workOrders.command().execute(
			{ key, session: {} as never, isGroup: false, trust: "admin", fromUserid: "admin", getSelectedModel: () => undefined, setSelectedModel: () => {}, currentModel: () => undefined, switchModel: async () => {} } as CommandContext,
			"/task resume",
		), /继续工作单/);
		await workOrders.close();
		assert.equal(listWorkOrders(config, key)[0]!.status, "completed");
	} finally { resource.detach?.(); await resource.session.dispose(); resource.shutdown?.(); }
});
