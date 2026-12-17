/**
 * BRD-022 claude-sdk 单点测试：Options 映射矩阵 / 结果提取矩阵 / 一次性任务执行（fake query 注入，
 * 不装真 SDK）/ canUseTool 门禁矩阵 / 环境开关与观测点。
 */
import assert from "node:assert/strict";
import { test } from "node:test";
import {
	buildClaudeSdkOptions, summarizeClaudeResultMessage, createClaudeSdkCanUseTool, claudeGateEnabled,
	setClaudeQueryImplForTests, runClaudeSdkTask, claudeAgentSdkLoaded, CLAUDE_SETTING_SOURCES, CLAUDE_DEFAULT_MAX_TURNS, claudeMaxTurnsFromEnv,
} from "../../tools/claude-sdk.ts";

type GateCall = (toolName: string, input: Record<string, unknown>) => Promise<{ behavior: string; message?: string }>;
const callGate = (gate: ReturnType<typeof createClaudeSdkCanUseTool>): GateCall =>
	(toolName, input) => gate(toolName, input, {} as never) as Promise<{ behavior: string; message?: string }>;

test("BRD-022 R1/D3：buildClaudeSdkOptions——settingSources 显式 + 缺省映射", () => {
	const options = buildClaudeSdkOptions({ cwd: "/w" });
	assert.deepEqual(options.settingSources, ["user", "project", "local"], "settingSources 显式钉死，绝不依赖 SDK 默认值");
	assert.deepEqual(options.settingSources, [...CLAUDE_SETTING_SOURCES]);
	assert.equal(options.permissionMode, "acceptEdits");
	assert.equal(options.maxTurns, CLAUDE_DEFAULT_MAX_TURNS);
	assert.equal(options.allowedTools, undefined, "allowedTools 空时省略（语义=预授权非限制）");
	assert.equal(options.canUseTool, undefined);
	assert.equal(options.env, undefined);
	assert.equal(options.pathToClaudeCodeExecutable, undefined);

	const canUseTool = (() => Promise.resolve({ behavior: "allow" as const })) as never;
	const custom = buildClaudeSdkOptions({
		cwd: "/w", permissionMode: "plan", maxTurns: 5,
		allowedTools: ["Bash", "Read"], canUseTool,
		env: { PATH: "/bin", HOME: "/h" },
		pathToClaudeCodeExecutable: "/usr/local/bin/claude",
	});
	assert.deepEqual(custom.allowedTools, ["Bash", "Read"]);
	assert.equal(custom.permissionMode, "plan");
	assert.equal(custom.maxTurns, 5);
	assert.equal(custom.pathToClaudeCodeExecutable, "/usr/local/bin/claude");
	assert.deepEqual(custom.env, { PATH: "/bin", HOME: "/h" }, "env 拷贝传入");
	assert.ok(custom.canUseTool, "canUseTool 透传");
});

test("BRD-022 R1：summarizeClaudeResultMessage——success/error 矩阵", () => {
	const success = summarizeClaudeResultMessage({
		type: "result", subtype: "success", result: "答案是 4", is_error: false,
		permission_denials: [{ tool_name: "Bash" }], total_cost_usd: 0.01, num_turns: 3, errors: [],
	});
	assert.equal(success.result, "答案是 4");
	assert.equal(success.isError, false);
	assert.equal(success.subtype, "success");
	assert.deepEqual(success.permissionDenials, [{ tool_name: "Bash" }]);
	assert.equal(success.totalCostUsd, 0.01);
	assert.equal(success.numTurns, 3);
	assert.equal(success.errorMessage, "");

	const successError = summarizeClaudeResultMessage({ type: "result", subtype: "success", result: "API 错误文本", is_error: true, errors: [] });
	assert.equal(successError.isError, true, "success+is_error → isError");
	assert.match(successError.errorMessage, /API 错误文本/);

	const maxTurns = summarizeClaudeResultMessage({
		type: "result", subtype: "error_max_turns", errors: ["Reached max turns"],
		permission_denials: [], total_cost_usd: 0.02, num_turns: 30,
	});
	assert.equal(maxTurns.isError, true);
	assert.equal(maxTurns.result, "", "error 子类型无 result 文本");
	assert.match(maxTurns.errorMessage, /Reached max turns/);
	assert.equal(maxTurns.numTurns, 30);

	const malformed = summarizeClaudeResultMessage(undefined);
	assert.equal(malformed.isError, true);
	assert.match(malformed.errorMessage, /unknown/);
});

test("BRD-022 D1：runClaudeSdkTask 经 fake query 提取结果并捕获运行级 Options", async () => {
	assert.equal(claudeAgentSdkLoaded(), false, "真 SDK 未装载");
	let captured: { prompt?: string; options?: Record<string, unknown> } | undefined;
	setClaudeQueryImplForTests(async function* (params) {
		captured = params as typeof captured;
		yield { type: "system", subtype: "init" };
		yield { type: "result", subtype: "success", result: "ok-text", is_error: false, permission_denials: [], num_turns: 1 };
	});
	try {
		assert.equal(claudeAgentSdkLoaded(), true, "fake 注入计入观测点（跳过真 SDK 装载）");
		const r = await runClaudeSdkTask({ cwd: "/w", prompt: "任务", maxTurns: 7, allowedTools: ["Bash"], label: "test" });
		assert.equal(r.result, "ok-text");
		assert.equal(r.isError, false);
		assert.equal(captured?.prompt, "任务", "任务文本经 prompt 传入（无 argv 拼装面）");
		const options = captured?.options ?? {};
		assert.deepEqual(options.settingSources, ["user", "project", "local"], "运行级 settingSources 显式");
		assert.equal(options.maxTurns, 7);
		assert.deepEqual(options.allowedTools, ["Bash"]);
		assert.equal(options.cwd, "/w");
		assert.equal(options.permissionMode, "acceptEdits");
	} finally {
		setClaudeQueryImplForTests(null);
	}
	assert.equal(claudeAgentSdkLoaded(), false, "fake 清除后观测点复位");
});

test("BRD-022 D7：超时经 AbortController 中止并归一错误文案", async () => {
	// fake 模拟真 SDK 语义：controller abort → 迭代器 reject
	setClaudeQueryImplForTests((params) => {
		const options = params.options as { abortController: AbortController };
		return (async function* () {
			yield { type: "system", subtype: "init" };
			await new Promise<never>((_, reject) => {
				options.abortController.signal.addEventListener("abort", () => reject(options.abortController.signal.reason), { once: true });
			});
			yield { type: "result", subtype: "success" };
		})();
	});
	try {
		await assert.rejects(
			runClaudeSdkTask({ cwd: "/w", prompt: "任务", timeoutMs: 60 }),
			/Claude 任务中止.*超时（上限 60ms）/,
		);
	} finally {
		setClaudeQueryImplForTests(null);
	}
});

test("BRD-022 D7：外部 signal 贯通中止（/stop 语义）", async () => {
	setClaudeQueryImplForTests((params) => {
		const options = params.options as { abortController: AbortController };
		return (async function* () {
			yield { type: "system", subtype: "init" };
			await new Promise<never>((_, reject) => {
				options.abortController.signal.addEventListener("abort", () => reject(options.abortController.signal.reason), { once: true });
			});
			yield { type: "result", subtype: "success" };
		})();
	});
	try {
		const external = new AbortController();
		const pending = runClaudeSdkTask({ cwd: "/w", prompt: "任务", timeoutMs: 60_000, signal: external.signal });
		setTimeout(() => external.abort(), 20);
		await assert.rejects(pending, /Claude 任务中止.*外部中止/);
	} finally {
		setClaudeQueryImplForTests(null);
	}
});

test("BRD-022 R4：canUseTool 门禁矩阵——敏感/硬拒/元字符拒、只读与白名单放行、其余 fail-closed", async () => {
	const gate = createClaudeSdkCanUseTool({ allowlist: ["echo *"], sensitivePatterns: [".env"], hardDeny: ["reboot"] });
	const call = callGate(gate);
	assert.equal((await call("Read", { file_path: "/x" })).behavior, "allow", "非 Bash 工具交回 permissionMode");
	assert.equal((await call("Bash", { command: "cat .env" })).behavior, "deny", "敏感目标不可经门禁放行");
	assert.equal((await call("Bash", { command: "reboot" })).behavior, "deny", "硬拒清单不可经门禁放行");
	const meta = await call("Bash", { command: "echo hi; rm -rf /" });
	assert.equal(meta.behavior, "deny", "shell 元字符不可经门禁放行");
	assert.equal((await call("Bash", { command: "ls /tmp" })).behavior, "allow", "内置只读免审放行");
	assert.equal((await call("Bash", { command: "echo hello" })).behavior, "allow", "白名单放行");
	const miss = await call("Bash", { command: "somecmd --flag" });
	assert.equal(miss.behavior, "deny");
	assert.match(miss.message ?? "", /fail-closed/);
	assert.equal((await call("Bash", { command: "" })).behavior, "deny", "空命令拒绝");
});

test("BRD-022 R4：reviewer 判决——allow 放行、deny/ask fail-closed 拒（无转人工通道）", async () => {
	const gate = createClaudeSdkCanUseTool({
		allowlist: [],
		reviewer: async (command) =>
			command.includes("deploy")
				? { verdict: "allow", reason: "" }
				: command.includes("rm ")
					? { verdict: "deny", reason: "删除类命令" }
					: { verdict: "ask", reason: "有副作用需人工确认" },
	});
	const call = callGate(gate);
	assert.equal((await call("Bash", { command: "deploy.sh" })).behavior, "allow", "reviewer allow 放行");
	const denied = await call("Bash", { command: "rm old.txt" });
	assert.equal(denied.behavior, "deny");
	assert.match(denied.message ?? "", /审查员拒绝/);
	const asked = await call("Bash", { command: "systemctl restart foo" });
	assert.equal(asked.behavior, "deny");
	assert.match(asked.message ?? "", /不支持转人工/, "ask → fail-closed 拒（SDK 回调无转人工通道）");
});

test("BRD-022 D5：claudeGateEnabled 环境开关（不进 config.json）", () => {
	const saved = process.env.MINIPIBOT_CLAUDE_GATE;
	try {
		delete process.env.MINIPIBOT_CLAUDE_GATE;
		assert.equal(claudeGateEnabled(), false);
		process.env.MINIPIBOT_CLAUDE_GATE = "1";
		assert.equal(claudeGateEnabled(), true);
		process.env.MINIPIBOT_CLAUDE_GATE = "0";
		assert.equal(claudeGateEnabled(), false);
	} finally {
		if (saved === undefined) delete process.env.MINIPIBOT_CLAUDE_GATE;
		else process.env.MINIPIBOT_CLAUDE_GATE = saved;
	}
});

test("BRD-022 回归：claude maxTurns 默认 200 且可由 MINIPIBOT_CLAUDE_MAX_TURNS 覆盖", () => {
	const saved = process.env.MINIPIBOT_CLAUDE_MAX_TURNS;
	try {
		delete process.env.MINIPIBOT_CLAUDE_MAX_TURNS;
		assert.equal(CLAUDE_DEFAULT_MAX_TURNS, 200, "默认轮数放宽，避免 error_max_turns(30)");
		assert.equal(claudeMaxTurnsFromEnv(), 200);
		process.env.MINIPIBOT_CLAUDE_MAX_TURNS = "80";
		assert.equal(claudeMaxTurnsFromEnv(), 80);
		process.env.MINIPIBOT_CLAUDE_MAX_TURNS = "abc";
		assert.equal(claudeMaxTurnsFromEnv(), 200, "非法值回落默认");
		process.env.MINIPIBOT_CLAUDE_MAX_TURNS = "0";
		assert.equal(claudeMaxTurnsFromEnv(), 200, "非正数回落默认");
	} finally {
		if (saved === undefined) delete process.env.MINIPIBOT_CLAUDE_MAX_TURNS;
		else process.env.MINIPIBOT_CLAUDE_MAX_TURNS = saved;
	}
});
