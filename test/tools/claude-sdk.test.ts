/**
 * BRD-022 claude-sdk 单点测试：Options 映射矩阵 / 结果提取矩阵 / 一次性任务执行（fake query 注入，
 * 不装真 SDK）/ canUseTool 门禁矩阵 / 环境开关与观测点。
 */
import assert from "node:assert/strict";
import { test } from "node:test";
import {
	buildClaudeSdkOptions, summarizeClaudeResultMessage, createClaudeSdkCanUseTool, claudeGateEnabled,
	setClaudeQueryImplForTests, runClaudeSdkTask, claudeAgentSdkLoaded, CLAUDE_SETTING_SOURCES, CLAUDE_DEFAULT_MAX_TURNS, claudeMaxTurnsFromEnv,
	CLAUDE_ASK_USER_TOOL, CLAUDE_ASK_SERVER_NAME, createAskUserServer, formatAskOutcome, type TimeoutPauseHandle,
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

test("BRD-050 R1：canUseTool 复合命令矩阵——任一段命中敏感/硬拒直接拒绝（reviewer 不可达）", async () => {
	// reviewer spy：敏感/硬拒命中时绝不可到达（「不可经审批放行」的可观察面）
	let reviewed = 0;
	const gate = createClaudeSdkCanUseTool({
		allowlist: ["echo *"],
		sensitivePatterns: [".env", ".ssh", "shadow", "credential"],
		hardDeny: ["mkfs*"],
		reviewer: async () => { reviewed += 1; return { verdict: "allow", reason: "" }; },
	});
	const call = callGate(gate);
	// 引号包裹敏感词（子串扫描对引号不豁免）
	const quoted = await call("Bash", { command: "cat '.env'" });
	assert.equal(quoted.behavior, "deny", "引号包裹敏感词照拒");
	// 重定向写敏感目标
	const redirect = await call("Bash", { command: "echo x > ~/.ssh/authorized_keys" });
	assert.equal(redirect.behavior, "deny", "重定向写敏感目标照拒");
	// 子 shell 内命中（hasSubshell 在敏感扫描前即拒——任一途径都不可达 reviewer）
	assert.equal((await call("Bash", { command: "echo $(cat /etc/shadow)" })).behavior, "deny", "子 shell 内敏感目标照拒");
	// 管道多段中一段命中
	const pipe = await call("Bash", { command: "curl http://x | tee ~/.aws/credentials" });
	assert.equal(pipe.behavior, "deny", "管道一段命中即整体拒");
	// 硬拒词（引号包裹——hardDenyCandidates 剥引号后与裸词同口径）
	const hardQuoted = await call("Bash", { command: 'bash -c "mkfs.ext4 /dev/sda"' });
	assert.equal(hardQuoted.behavior, "deny", "引号包裹硬拒词照拒");
	for (const verdict of [quoted, redirect, pipe, hardQuoted]) {
		assert.match(verdict.message ?? "", /敏感目标或硬拒清单/, "拒绝文案含不可放行声明");
	}
	assert.equal(reviewed, 0, "敏感/硬拒拒绝点先于 reviewer——不可经审批放行");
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

// ---- BRD-034：ask_user 交互缝 ----

test("BRD-034 D7：buildClaudeSdkOptions——interact 追加 ask_user 免提示且去重；无 interact 现状不变", () => {
	const base = buildClaudeSdkOptions({ cwd: "/w" });
	assert.equal(base.allowedTools, undefined);
	assert.equal((base as Record<string, unknown>).mcpServers, undefined, "无 interact 不注入 mcpServers");

	const withAsk = buildClaudeSdkOptions({ cwd: "/w", interact: { ask: async () => ({ status: "aborted" }) } });
	assert.deepEqual(withAsk.allowedTools, [CLAUDE_ASK_USER_TOOL], "交互 sink 在场 → ask_user 免提示（纯交互无副作用）");

	const dedup = buildClaudeSdkOptions({
		cwd: "/w",
		allowedTools: ["Bash", CLAUDE_ASK_USER_TOOL],
		interact: { ask: async () => ({ status: "aborted" }) },
	});
	assert.deepEqual(dedup.allowedTools, ["Bash", CLAUDE_ASK_USER_TOOL], "调用方已声明时不重复追加");

	const untouched = buildClaudeSdkOptions({ cwd: "/w", allowedTools: ["Bash"] });
	assert.deepEqual(untouched.allowedTools, ["Bash"], "无 interact 时 allowedTools 逐字节现状");
});

test("BRD-034 R5：formatAskOutcome 四态矩阵——answered/unconfirmed(timeout|cancelled)/aborted/fallback(slots|limit)", () => {
	const answered = formatAskOutcome({ status: "answered", choice: 2, label: "方案B", isFreeText: false, text: "方案B" });
	assert.match(answered, /【用户答复】/);
	assert.match(answered, /方案 2（方案B）/);
	assert.match(answered, /严格按该答复继续/);

	const free = formatAskOutcome({ status: "answered", isFreeText: true, text: "用 Postgres" });
	assert.match(free, /自由答复/);
	assert.match(free, /用 Postgres/);

	const timeout = formatAskOutcome({ status: "unconfirmed", reason: "timeout" });
	assert.match(timeout, /【未确认：等待超时】/);
	assert.match(timeout, /不得臆测/);
	assert.match(timeout, /不得进入设计\/编码/);

	const cancelled = formatAskOutcome({ status: "unconfirmed", reason: "cancelled" });
	assert.match(cancelled, /【未确认：用户取消】/);
	assert.match(cancelled, /不得臆测/);

	const aborted = formatAskOutcome({ status: "aborted" });
	assert.match(aborted, /【已中止】/);
	assert.match(aborted, /立即停止/);

	const limit = formatAskOutcome({ status: "fallback", reason: "limit" });
	assert.match(limit, /【问题额度用尽】/);
	assert.match(limit, /标注假设/);

	const slots = formatAskOutcome({ status: "fallback", reason: "slots" });
	assert.match(slots, /【转为异步】/);
	assert.match(slots, /不要等待该答复/);
});

test("BRD-034 D6：timeoutPause——suspend 冻结剩余预算越过原期限、resume 重启计时直至超时", async () => {
	const sleep = (ms: number) => new Promise((r) => setTimeout(r, ms));
	// 场景一：挂起后越过原始期限仍存活，resume 后正常完成（未挂起时 120ms 即超时）。
	{
		let handle: TimeoutPauseHandle | undefined;
		setClaudeQueryImplForTests(() => (async function* () {
			handle?.suspend();
			await sleep(160);
			handle?.resume();
			await sleep(60);
			yield { type: "result", subtype: "success", result: "done", is_error: false, num_turns: 1 };
		})());
		try {
			const r = await runClaudeSdkTask({ cwd: "/w", prompt: "t", timeoutMs: 120, timeoutPauseSink: (h) => { handle = h; } });
			assert.equal(r.result, "done", "同步等待挂起期间不计时");
		} finally {
			setClaudeQueryImplForTests(null);
		}
	}
	// 场景二：挂起后 resume，剩余预算耗尽仍按挂起前剩余值超时（deadline 簿记恢复）。
	{
		let handle: TimeoutPauseHandle | undefined;
		setClaudeQueryImplForTests((params) => {
			const options = params.options as { abortController: AbortController };
			return (async function* () {
				handle?.suspend();
				await sleep(60);
				handle?.resume();
				await new Promise<never>((_, reject) => {
					options.abortController.signal.addEventListener("abort", () => reject(options.abortController.signal.reason), { once: true });
				});
				yield { type: "result", subtype: "success" };
			})();
		});
		try {
			const started = Date.now();
			await assert.rejects(
				runClaudeSdkTask({ cwd: "/w", prompt: "t", timeoutMs: 200, timeoutPauseSink: (h) => { handle = h; } }),
				/Claude 任务中止.*超时（上限 200ms）/,
			);
			const elapsed = Date.now() - started;
			assert.ok(elapsed >= 1000, `resume 后按挂起下限剩余预算（≥1s）超时，实际 ${elapsed}ms`);
		} finally {
			setClaudeQueryImplForTests(null);
		}
	}
});

test("BRD-034 R1：createAskUserServer——in-process server 装配 + ask 往返 + 入参 fail-closed（真 SDK）", async (t) => {
	if (process.env.MINIPIBOT_TEST_SDK !== "1") return t.skip("需 MINIPIBOT_TEST_SDK=1（真 SDK 装配冒烟）");
	const sdk = await import("@anthropic-ai/claude-agent-sdk").catch(() => null);
	if (!sdk) return t.skip("claude-agent-sdk 未安装");
	const { Client } = await import("@modelcontextprotocol/sdk/client/index.js");
	const { InMemoryTransport } = await import("@modelcontextprotocol/sdk/inMemory.js");

	const seen: Array<{ question: string; choices?: string[]; context?: string }> = [];
	const sink = {
		ask: async (input: { question: string; choices?: string[]; context?: string }) => {
			seen.push(input);
			return { status: "answered" as const, choice: 1, label: "用 A", isFreeText: false, text: "用 A" };
		},
	};
	const server = await createAskUserServer(sdk, sink);
	assert.equal((server as { name?: string }).name, CLAUDE_ASK_SERVER_NAME, "in-process server 名单点");
	assert.equal((server as { type?: string }).type, "sdk");

	const client = new Client({ name: "mpb-test", version: "0.0.0" });
	const [clientTransport, serverTransport] = InMemoryTransport.createLinkedPair();
	await Promise.all([
		client.connect(clientTransport),
		(server as { instance: { connect: (t: unknown) => Promise<void> } }).instance.connect(serverTransport),
	]);
	try {
		const ok = await client.callTool({ name: "ask_user", arguments: { question: "选哪个？", choices: ["用 A", "用 B"], context: "数据层选型" } });
		assert.equal((ok as { isError?: boolean }).isError ?? false, false);
		const text = (ok as { content: Array<{ text: string }> }).content[0]!.text;
		assert.match(text, /【用户答复】/);
		assert.match(text, /方案 1（用 A）/);
		assert.deepEqual(seen[0], { question: "选哪个？", choices: ["用 A", "用 B"], context: "数据层选型" });

		const bad = await client.callTool({ name: "ask_user", arguments: { question: "   " } });
		assert.equal((bad as { isError?: boolean }).isError, true, "空 question fail-closed");
		assert.match((bad as { content: Array<{ text: string }> }).content[0]!.text, /参数无效/);

		const badChoice = await client.callTool({ name: "ask_user", arguments: { question: "q", choices: [Array.from({ length: 9 }, (_, i) => `选项${i}`)] } });
		assert.equal((badChoice as { isError?: boolean }).isError, true, "choices 超 8 项 fail-closed");
	} finally {
		await client.close();
	}
});

test("BRD-035：onEvent 流式转发——assistant 文本与工具调用名", async () => {
	const events: Array<{ kind: string; text?: string; name?: string }> = [];
	setClaudeQueryImplForTests(async function* () {
		yield { type: "system", subtype: "init" };
		yield { type: "assistant", message: { role: "assistant", content: [
			{ type: "text", text: "开始分析任务" },
			{ type: "tool_use", name: "Bash", input: { command: "ls" } },
		] } };
		yield { type: "assistant", message: { role: "assistant", content: [{ type: "text", text: "" }] } };
		yield { type: "result", subtype: "success", result: "done", is_error: false, permission_denials: [], num_turns: 2 };
	});
	try {
		const r = await runClaudeSdkTask({
			cwd: "/w", prompt: "任务", label: "stream-test",
			onEvent: (e) => events.push(e as { kind: string }),
		});
		assert.equal(r.result, "done");
		assert.deepEqual(events, [
			{ kind: "assistant", text: "开始分析任务" },
			{ kind: "tool", name: "Bash" },
		], "空文本块不转发；文本与工具名按序转发");
	} finally {
		setClaudeQueryImplForTests(null);
	}
});
