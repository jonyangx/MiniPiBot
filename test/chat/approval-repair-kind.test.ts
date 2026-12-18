import assert from "node:assert/strict";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { test, type TestContext } from "node:test";
import { ApprovalGate, shouldResumeOnApproval, type ApprovalMessage, type ApprovalOutcomeEvent } from "../../src/chat/approval.ts";
import { runPiCodingAgent } from "../../src/chat/coding-agent.ts";
import { CodingWorkspace } from "../../src/infra/workspaces.ts";
import { fakeConfig } from "../helpers.ts";

const meta: ApprovalMessage = { chatKey: "bot:u:admin", fromUserid: "admin", isGroup: false };

function makeStateDir(t: TestContext, prefix: string): string {
	const dir = fs.mkdtempSync(path.join(os.tmpdir(), prefix));
	t.after(() => fs.rmSync(dir, { recursive: true, force: true }));
	return dir;
}

test("kind=repair 与 kind=task 并存互不替换；同类新卡仅替换同类旧卡", async (t) => {
	const stateDir = makeStateDir(t, "mpb-appr-repair-coexist-");
	const taskCalls: string[] = [];
	const repairCalls: string[] = [];
	const outcomes: ApprovalOutcomeEvent[] = [];
	const gate = new ApprovalGate({
		stateDir,
		isAllowed: ({ fromUserid, isGroup }) => !isGroup && fromUserid === "admin",
		execute: async (command) => `cmd:${command}`,
		executeTask: async (taskId) => { taskCalls.push(taskId); return `task-ok:${taskId}`; },
		executeRepair: async (repairId) => { repairCalls.push(repairId); return `repair-ok:${repairId}`; },
		onOutcome: (event) => outcomes.push(event),
	});

	const taskCard = await gate.request(meta, "task-001", { kind: "task", card: "任务工作单 task-001" });
	const repairCard = await gate.request(meta, "repair-001", { kind: "repair", card: "自修发布审阅卡 repair-001" });
	assert.ok(taskCard && repairCard);
	assert.equal(gate.pendingCount(meta.chatKey), 2, "task 与 repair 在同一会话并存，互不替换");
	assert.equal(outcomes.filter((e) => e.kind === "superseded").length, 0, "无 superseded 结局");
	const desc = gate.describePending(meta.chatKey) ?? "";
	assert.match(desc, /任务工作单/, "待批描述区分任务工作单");
	assert.match(desc, /自修发布/, "待批描述区分自修发布");

	// 再提交一张 repair 卡：仅替换旧 repair，不碰 task
	const repairCard2 = await gate.request(meta, "repair-002", { kind: "repair", card: "自修发布审阅卡 repair-002" });
	assert.ok(repairCard2?.includes("自修发布"), "替换提示标注自修发布");
	assert.equal(gate.pendingCount(meta.chatKey), 2, "仍保留 1 条 task + 1 条最新 repair");
	assert.equal(outcomes.filter((e) => e.kind === "superseded" && e.pendingKind === "repair").length, 1);
	assert.equal(outcomes.filter((e) => e.kind === "superseded" && e.pendingKind === "task").length, 0);

	// 分别按编号批准两条（#1 task-001、#3 repair-002）
	assert.match((await gate.handleText(meta, "/approve 1")) ?? "", /task-ok:task-001/);
	assert.match((await gate.handleText(meta, "/approve 3")) ?? "", /repair-ok:repair-002/);
	assert.deepEqual(taskCalls, ["task-001"]);
	assert.deepEqual(repairCalls, ["repair-002"]);
	assert.equal(gate.pendingCount(meta.chatKey), 0);
});

test("kind=repair 拒绝 session 与 always 作用域，仅允许一次性批准", async (t) => {
	const stateDir = makeStateDir(t, "mpb-appr-repair-scope-");
	const repairCalls: string[] = [];
	const gate = new ApprovalGate({
		stateDir,
		isAllowed: ({ fromUserid, isGroup }) => !isGroup && fromUserid === "admin",
		execute: async (command) => `cmd:${command}`,
		executeRepair: async (repairId) => { repairCalls.push(repairId); return `installed:${repairId}`; },
	});

	await gate.request(meta, "repair-once-1", { kind: "repair", card: "自修发布审阅卡 repair-once-1" });

	const sessionReply = (await gate.handleText(meta, "/approve session")) ?? "";
	assert.match(sessionReply, /自修发布审阅卡仅支持一次性批准：请直接回复 \/approve（批准安装发布）或 \/deny（取消）。/);
	assert.equal(repairCalls.length, 0, "session 作用域被拒、不执行");
	assert.equal(gate.pendingCount(meta.chatKey), 1, "被拒后待批卡保留");

	const alwaysReply = (await gate.handleText(meta, "/approve always")) ?? "";
	assert.match(alwaysReply, /自修发布审阅卡仅支持一次性批准：请直接回复 \/approve（批准安装发布）或 \/deny（取消）。/);
	assert.equal(repairCalls.length, 0, "always 作用域被拒、不执行");
	assert.equal(gate.pendingCount(meta.chatKey), 1, "被拒后待批卡仍保留");

	const onceReply = (await gate.handleText(meta, "/approve")) ?? "";
	assert.match(onceReply, /installed:repair-once-1/);
	assert.deepEqual(repairCalls, ["repair-once-1"]);

	// 同 ID 再次提交不走任何 session/always 放行，必须重新出卡
	const secondCard = await gate.request(meta, "repair-once-1", { kind: "repair", card: "再次审阅 repair-once-1" });
	assert.ok(secondCard?.includes("再次审阅 repair-once-1"));
	assert.equal(gate.pendingCount(meta.chatKey), 1);

	// 重启恢复：repair 与 task 一样作废（voided），不恢复成过期待批
	const restarted = new ApprovalGate({
		stateDir,
		isAllowed: ({ fromUserid, isGroup }) => !isGroup && fromUserid === "admin",
		execute: async (command) => `cmd:${command}`,
		executeRepair: async (repairId) => `installed:${repairId}`,
	});
	const restored = restarted.restorePersisted();
	assert.equal(restored.restored.length, 0, "repair 重启不恢复");
	assert.equal(restored.voided.some((v) => v.kind === "repair" && v.command === "repair-once-1"), true, "repair 重启按 voided 结算");
	assert.equal(restarted.pendingCount(meta.chatKey), 0);

	// shouldResumeOnApproval：executed 结局对 repair 不唤醒（同 task/plan）；expired 仍唤醒
	assert.equal(shouldResumeOnApproval({ chatKey: meta.chatKey, kind: "executed", pendingKind: "repair", command: "repair-once-1" }), false);
	assert.equal(shouldResumeOnApproval({ chatKey: meta.chatKey, kind: "expired", pendingKind: "repair", command: "repair-once-1" }), true);
});

test("kind=repair 批准优先调 executeRepair；未配置 executeRepair 时回退 executeTask", async (t) => {
	const stateDir1 = makeStateDir(t, "mpb-appr-repair-exec-");
	const calls1: string[] = [];
	const gateWithRepair = new ApprovalGate({
		stateDir: stateDir1,
		isAllowed: ({ fromUserid, isGroup }) => !isGroup && fromUserid === "admin",
		execute: async () => "cmd",
		executeTask: async (id) => { calls1.push(`task:${id}`); return `task:${id}`; },
		executeRepair: async (id) => { calls1.push(`repair:${id}`); return `repair:${id}`; },
	});
	await gateWithRepair.request(meta, "r-100", { kind: "repair", card: "自修 r-100" });
	assert.match((await gateWithRepair.handleText(meta, "/approve")) ?? "", /repair:r-100/);
	assert.deepEqual(calls1, ["repair:r-100"], "优先调用 executeRepair 而非 executeTask");

	const stateDir2 = makeStateDir(t, "mpb-appr-repair-fallback-");
	const calls2: string[] = [];
	const gateFallback = new ApprovalGate({
		stateDir: stateDir2,
		isAllowed: ({ fromUserid, isGroup }) => !isGroup && fromUserid === "admin",
		execute: async () => "cmd",
		executeTask: async (id) => { calls2.push(`task:${id}`); return `fallback-task:${id}`; },
	});
	await gateFallback.request(meta, "r-200", { kind: "repair", card: "自修 r-200" });
	assert.match((await gateFallback.handleText(meta, "/approve")) ?? "", /fallback-task:r-200/);
	assert.deepEqual(calls2, ["task:r-200"], "未传 executeRepair 时回退 executeTask");
});

test("runPiCodingAgent({ readOnly: true }) 仅暴露只读工具并注入只读提示", async (t) => {
	const prevTestSdk = process.env.MINIPIBOT_TEST_SDK;
	process.env.MINIPIBOT_TEST_SDK = "1";
	t.after(() => {
		if (prevTestSdk === undefined) delete process.env.MINIPIBOT_TEST_SDK;
		else process.env.MINIPIBOT_TEST_SDK = prevTestSdk;
	});
	const stateDir = makeStateDir(t, "mpb-coding-ro-");
	const config = fakeConfig(stateDir);
	const workspace = new CodingWorkspace(config, "bot:u:ro-test");
	const stubSession = (): never => ({
		sessionManager: { getSessionId: () => "s", getSessionFile: () => undefined } as never,
		getContextUsage: () => undefined,
		messages: [],
		subscribe: (() => () => {}) as never,
		prompt: (async () => {}) as never,
		abort: (async () => {}) as never,
		waitForIdle: (async () => {}) as never,
		dispose: (async () => {}) as never,
	} as never);

	let readOnlyTools: string[] = [];
	let readOnlyPrompt: string | undefined;
	await runPiCodingAgent(
		{ config, runtime: { modelRuntime: {} as never, model: {} as never }, workspace },
		"只读分析代码结构",
		{
			readOnly: true,
			createSession: async (opts) => {
				readOnlyTools = (opts.customTools ?? []).map((tool) => tool.name).sort();
				readOnlyPrompt = opts.extraPrompt;
				return stubSession();
			},
		},
	);
	assert.deepEqual(readOnlyTools, [
		"find", "git_inspect", "grep", "ls", "project_inspect", "read", "repo_map", "symbol_search",
	], "readOnly=true 仅开放只读检索工具");
	assert.match(readOnlyPrompt ?? "", /只读分析模式/, "readOnly=true 注入只读系统提示");

	let defaultTools: string[] = [];
	let defaultPrompt: string | undefined;
	await runPiCodingAgent(
		{ config, runtime: { modelRuntime: {} as never, model: {} as never }, workspace },
		"正常编码任务",
		{
			createSession: async (opts) => {
				defaultTools = (opts.customTools ?? []).map((tool) => tool.name);
				defaultPrompt = opts.extraPrompt;
				return stubSession();
			},
		},
	);
	for (const expected of ["write", "edit", "bash", "patch"]) {
		assert.ok(defaultTools.includes(expected), `默认模式仍包含 ${expected}`);
	}
	assert.doesNotMatch(defaultPrompt ?? "", /只读分析模式/, "默认模式不注入只读提示");
});
