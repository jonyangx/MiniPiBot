/**
 * ease_exec 受管工具（BRD-052 R6/R7）行为测试：fake runner 注入，验证——
 * ① 只读白名单直跑（status/task list/task watch 等）；
 * ② 变更类 fail-closed（无审批通道）→ 审批模式提交审批卡；
 * ③ 敏感/硬拒先行不可经审批放行；
 * ④ task watch --timeout 有界（≤96s）；
 * ⑤ R6 变更注记：task create → "task-create"；session send/answer --session-id → "session-note:<id>"；
 * ⑥ R7 信封命中：命中族（task answer + 匹配 --session-id）直接执行并计数；sessionId 不匹配不命中。
 */
import assert from "node:assert/strict";
import { test } from "node:test";
import { createEaseExecTool, easeCommandFamily, easeReadonlyEntryCount } from "../../tools/ease-cli.ts";
import { fakeConfig } from "../helpers.ts";

type Exec = (input: unknown) => Promise<{ content: { type: string; text: string }[]; isError?: boolean }>;

function toolWith(opts: {
	calls?: string[][];
	behavior?: (args: string[]) => Promise<{ ok: boolean; exitCode: number | null; stdout: string; stderr: string; error?: string }>;
	approval?: (commandLine: string, why: string) => Promise<string | null>;
	onMutation?: (mutation: string) => void;
	envelopeHit?: (family: string, sessionId: string | undefined) => { goal: string; hits: number } | undefined;
}): { exec: Exec } {
	const config = fakeConfig("/tmp/mpb-ease-exec");
	const calls = opts.calls ?? [];
	const runner = opts.behavior ?? ((args) => {
		calls.push(args);
		return Promise.resolve({ ok: true, exitCode: 0, stdout: "{\"ok\":true}", stderr: "" });
	});
	const tool = createEaseExecTool({
		config,
		runner,
		...(opts.approval ? { approval: opts.approval } : {}),
		...(opts.onMutation ? { onMutation: opts.onMutation } : {}),
		...(opts.envelopeHit ? { envelopeHit: opts.envelopeHit } : {}),
	});
	return { exec: (input) => (tool as unknown as { execute: (id: string, i: unknown) => Promise<{ content: { type: string; text: string }[]; isError?: boolean }> }).execute("t", input) };
}

test("ease_exec：只读白名单直跑；args 校验", async () => {
	const calls: string[][] = [];
	const { exec } = toolWith({ calls });
	const r1 = await exec({ args: ["status", "--json"] });
	assert.ok(!r1.isError);
	assert.deepEqual(calls[0], ["status", "--json"]);
	const r2 = await exec({ args: ["task", "list", "--json"] });
	assert.ok(!r2.isError);
	assert.deepEqual(calls[1], ["task", "list", "--json"]);
	const r3 = await exec({ args: ["task", "watch", "A:12ab", "--timeout", "60"] });
	assert.ok(!r3.isError, "task watch 在白名单内");
	const bad = await exec({ args: [] });
	assert.ok(bad.isError, "空 args 拒绝");
	const nonStr = await exec({ args: ["status", 42] });
	assert.ok(nonStr.isError, "非字符串元素拒绝");
	// 白名单条目数披露函数可用（doctor/诊断面）。
	assert.ok(easeReadonlyEntryCount() > 20);
});

test("ease_exec：变更类无审批通道 fail-closed；有通道提交审批卡（宿主命令行）", async () => {
	const { exec } = toolWith({});
	const denied = await exec({ args: ["task", "create", "--content", "建一个任务"] });
	assert.ok(denied.isError);
	assert.match(denied.content[0]!.text, /需审批通道/);

	const approvals: Array<{ cmd: string; why: string }> = [];
	const { exec: exec2 } = toolWith({
		approval: async (commandLine, why) => {
			approvals.push({ cmd: commandLine, why });
			return "已提交审批卡 #1";
		},
	});
	const ok = await exec2({ args: ["task", "create", "--project", "demo", "--content", "请提交远程任务到 easeflow：修复登录超时"] });
	assert.ok(!ok.isError);
	assert.match(ok.content[0]!.text, /已提交审批/);
	assert.equal(approvals.length, 1);
	assert.match(approvals[0]!.cmd, /^ease-cli task create --project/, "审批命令行由宿主生成（ease-cli 前缀）");
	assert.match(approvals[0]!.why, /\[ease\]/);
});

test("ease_exec：敏感/硬拒先行不可经审批放行", async () => {
	let approvalCalled = 0;
	const config = fakeConfig("/tmp/mpb-ease-exec");
	const tool = createEaseExecTool({
		config: { ...config, sensitivePatterns: ["auth.json"], shellHardDeny: ["shutdown"] },
		runner: () => Promise.resolve({ ok: true, exitCode: 0, stdout: "{}", stderr: "" }),
		approval: async () => { approvalCalled += 1; return "should-not-happen"; },
	});
	const exec = (input: unknown) => (tool as unknown as { execute: (id: string, i: unknown) => Promise<{ content: { type: string; text: string }[]; isError?: boolean }> }).execute("t", input);
	const sensitive = await exec({ args: ["session", "get", "--session-id", "x", "-o", "json", "extra", "auth.json"] });
	assert.ok(sensitive.isError, "敏感子串拒绝");
	assert.match(sensitive.content[0]!.text, /敏感目标\/硬拒清单/);
	const dd = await exec({ args: ["task", "create", "--content", "先 shutdown 机器"] });
	assert.ok(dd.isError, "硬拒全词拒绝（变更路径，审批不触达）");
	assert.equal(approvalCalled, 0, "敏感/硬拒先行：审批回调零触达");
});

test("ease_exec：task watch --timeout 有界（>96 拒收；非法值拒收）", async () => {
	const calls: string[][] = [];
	const { exec } = toolWith({ calls });
	const over = await exec({ args: ["task", "watch", "A:12ab", "--timeout", "600"] });
	assert.ok(over.isError);
	assert.match(over.content[0]!.text, /上限 96s/);
	const nan = await exec({ args: ["task", "watch", "A:12ab", "--timeout", "abc"] });
	assert.ok(nan.isError);
	assert.match(nan.content[0]!.text, /正整数秒/);
	assert.equal(calls.length, 0, "超限/非法值零执行");
});

test("ease_exec R6：task create 注记 task-create；session send/answer 注记 session-note:<id>", async () => {
	const notes: string[] = [];
	const { exec } = toolWith({
		approval: async () => "卡已提交",
		onMutation: (m) => notes.push(m),
	});
	await exec({ args: ["task", "create", "--content", "x"] });
	assert.deepEqual(notes, ["task-create"], "task create → 发现窗口注记");
	notes.length = 0;
	await exec({ args: ["session", "send", "--session-id", "uuid-1234", "--content", "补充需求"] });
	assert.deepEqual(notes, ["session-note:uuid-1234"], "session send → 直接登记");
	notes.length = 0;
	await exec({ args: ["session", "answer", "--session-id", "uuid-5678", "--key", "k", "--digest", "d", "--answer", "a"] });
	assert.deepEqual(notes, ["session-note:uuid-5678"], "session answer → 直接登记");
	notes.length = 0;
	await exec({ args: ["session", "send", "--content", "无 session-id 不可登记"] });
	assert.deepEqual(notes, [], "无 --session-id 不注记（fail-closed）");
	notes.length = 0;
	await exec({ args: ["task", "answer", "--key", "k", "--digest", "d", "--session-id", "u1", "--answer", "a"] });
	assert.deepEqual(notes, [], "task answer 不注记（跟踪经答复会话既有登记/发现窗口，不重复）");
});

test("ease_exec R7：信封命中（族+sessionId 匹配）直接执行；不匹配走审批", async () => {
	const hits: Array<{ family: string; sessionId: string | undefined }> = [];
	let approvalCalled = 0;
	const calls: string[][] = [];
	const { exec } = toolWith({
		calls,
		envelopeHit: (family, sessionId) => {
			hits.push({ family, sessionId });
			if (family === "task answer" && sessionId === "uuid-live") return { goal: "场景答复", hits: 3 };
			return undefined;
		},
		approval: async () => { approvalCalled += 1; return "卡"; },
	});
	const hit = await exec({ args: ["task", "answer", "--key", "k1", "--digest", "d1", "--session-id", "uuid-live", "--answer", "场景 A"] });
	assert.ok(!hit.isError, "信封命中直接执行");
	assert.deepEqual(hits[0], { family: "task answer", sessionId: "uuid-live" });
	assert.equal(approvalCalled, 0, "命中不出卡");
	assert.ok(calls.some((c) => c[0] === "task" && c[1] === "answer"), "命中后实际执行");

	const miss = await exec({ args: ["task", "answer", "--key", "k2", "--digest", "d2", "--session-id", "uuid-other", "--answer", "x"] });
	assert.ok(!miss.isError);
	assert.equal(approvalCalled, 1, "sessionId 不匹配 → 逐条审批");
	const other = await exec({ args: ["session", "send", "--session-id", "uuid-live", "--content", "补充"] });
	assert.ok(!other.isError);
	assert.equal(approvalCalled, 2, "族不在信封（session send）→ 逐条审批");
});

test("ease_exec：16KiB 体量护栏与非零退出错误尾", async () => {
	const { exec } = toolWith({
		behavior: (args) => {
			if (args[0] === "task" && args[1] === "detail") {
				return Promise.resolve({ ok: false, exitCode: 2, stdout: "", stderr: "line1\n未找到可见任务: A:nope\nline3" });
			}
			return Promise.resolve({ ok: true, exitCode: 0, stdout: "{}", stderr: "" });
		},
	});
	const big = await exec({ args: ["task", "create", "--content", "x".repeat(17 * 1024)] });
	assert.ok(big.isError);
	assert.match(big.content[0]!.text, /16KiB/);
	const err = await exec({ args: ["task", "detail", "A:nope"] });
	assert.ok(err.isError);
	assert.match(err.content[0]!.text, /exit 2/);
	assert.match(err.content[0]!.text, /未找到可见任务/);
});

test("ease_exec：未登录类错误附审批链指引", async () => {
	const { exec } = toolWith({
		behavior: () => Promise.resolve({ ok: false, exitCode: 1, stdout: "", stderr: "尚未登录：请先执行 ease-cli /login" }),
	});
	const r = await exec({ args: ["session", "list", "--json"] });
	assert.ok(r.isError);
	assert.match(r.content[0]!.text, /ease-cli \/login/);
	assert.match(r.content[0]!.text, /勿 export HOME/);
});

test("ease_exec：命令族键（chat 三段/两段/单词）", () => {
	assert.equal(easeCommandFamily(["task", "answer", "--key"]), "task answer");
	assert.equal(easeCommandFamily(["chat", "session", "send", "--x"]), "chat session send");
	assert.equal(easeCommandFamily(["dpms", "EM-123"]), "dpms EM-123");
	assert.equal(easeCommandFamily(["status"]), "status");
});
