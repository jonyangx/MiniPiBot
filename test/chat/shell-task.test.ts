/** BRD-028：Shell 任务执行与验收——离线回放验收用例（AC1–AC5，fake launch/gate 全离线）。 */

import assert from "node:assert/strict";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { test } from "node:test";
import {
	createShellTaskTool,
	evaluateCheck,
	extractNumeric,
	MAX_RECORD_BYTES,
	parseCheck,
	parseSubmission,
	settleAwaitingShellTasks,
	settleOutcome,
	renderShellConclusion,
	ShellTaskRunner,
	ShellTaskStore,
	type ShellTaskGate,
	type ShellTaskRecord,
	type ShellTaskSubmission,
} from "../../src/chat/shell-task.ts";
import { launchValidatedCommand, type LaunchCommandResult } from "../../tools/shell-launcher.ts";

function fixture(t: { after: (fn: () => void) => void }): string {
	const state = fs.mkdtempSync(path.join(os.tmpdir(), "shell-task-"));
	t.after(() => fs.rmSync(state, { recursive: true, force: true }));
	return state;
}

// 白名单只覆盖 demo-cmd（直跑路径）；appctl 不在白名单/只读清单 → 审批路径；硬拒/敏感走拒绝分支。
const GUARDS = { allowlist: ["demo-cmd *"], sensitivePatterns: [".pem"], hardDeny: ["dd", "mkfs*", "shutdown"] };

function launchResult(overrides: Partial<LaunchCommandResult> = {}): LaunchCommandResult {
	return {
		exitCode: 0, launched: true, aborted: false, killed: false,
		stdout: "", stderr: "", output: "", truncated: false, durationMs: 1, ...overrides,
	};
}

interface LaunchCall { command: string; timeoutMs: number }

function fakeLaunch(map: Record<string, Partial<LaunchCommandResult>> = {}, fallback: Partial<LaunchCommandResult> = {}): {
	launch: (command: string, opts: { timeoutMs: number }) => Promise<LaunchCommandResult>;
	calls: LaunchCall[];
} {
	const calls: LaunchCall[] = [];
	return {
		calls,
		launch: async (command, opts) => {
			calls.push({ command, timeoutMs: opts.timeoutMs });
			return launchResult({ output: command, ...(fallback), ...(map[command] ?? {}) });
		},
	};
}

function makeRunner(state: string, opts: { launch?: (command: string, opts: { timeoutMs: number; signal?: AbortSignal }) => Promise<LaunchCommandResult>; gate?: ShellTaskGate } = {}) {
	const store = new ShellTaskStore(state);
	const runner = new ShellTaskRunner({
		gate: opts.gate,
		guards: GUARDS,
		cwd: state,
		timeoutMs: 1000,
		...(opts.launch ? { launch: opts.launch } : {}),
	}, store);
	return { store, runner };
}

test("parseSubmission 校验：空目标/步骤数/command+script 二选一/依赖未声明/自依赖 fail-closed", () => {
	assert.throws(() => parseSubmission({ goal: "", kind: "diagnosis", steps: [{ command: "ls" }] }));
	assert.throws(() => parseSubmission({ goal: "g", kind: "other" as never, steps: [{ command: "ls" }] }));
	assert.throws(() => parseSubmission({ goal: "g", kind: "diagnosis", steps: [] }));
	assert.throws(() => parseSubmission({ goal: "g", kind: "diagnosis", steps: [{ command: "ls", script: "x" }] }));
	assert.throws(() => parseSubmission({ goal: "g", kind: "diagnosis", steps: [{ command: "ls", dependsOn: ["ghost"] }] }));
	assert.throws(() => parseSubmission({ goal: "g", kind: "diagnosis", steps: [{ id: "s1", command: "ls", dependsOn: ["s1"] }] }));
	const ok = parseSubmission({ goal: "目标", kind: "mutation", steps: [{ command: "ls" }, { id: "s2", command: "cat a", dependsOn: ["s1"] }] });
	assert.equal(ok.steps[1]!.dependsOn[0], "s1");
});

test("parseCheck/evaluateCheck/extractNumeric：受限数值匹配、截断→未验证、未启动→未验证", () => {
	assert.equal(parseCheck({ kind: "output-contains", text: "x".repeat(201) }), undefined);
	assert.equal(parseCheck({ kind: "numeric-ge", label: "可用空间", target: "2" }), undefined);
	assert.equal(parseCheck({ kind: "numeric-ge", label: "可用空间", target: 2, unit: "GiB" })?.kind, "numeric-ge");
	assert.deepEqual(extractNumeric("文件系统 1K-blocks 可用空间 1.6 GiB", "可用空间"), { value: 1.6, unit: "GiB" });
	assert.equal(extractNumeric("no data here", "可用空间"), undefined);
	assert.deepEqual(evaluateCheck({ kind: "numeric-ge", label: "可用空间", target: 2 }, "可用空间 1.6 GiB", { executed: true, exitCode: 0 }), {
		result: "fail", detail: "可用空间=1.6GiB，不满足 ≥ 2",
	});
	assert.equal(evaluateCheck({ kind: "exit-zero" }, "", { executed: true, exitCode: 1 }).result, "fail");
	assert.equal(evaluateCheck({ kind: "exit-zero" }, "", { executed: true, truncated: true, exitCode: 0 }).result, "unverified");
	assert.equal(evaluateCheck({ kind: "exit-zero" }, "", { executed: false }).result, "unverified");
});

test("AC1：诊断任务拒绝脚本与非只读命令；成功的诊断记录零写入、零删除、零脚本审批", (t) => {
	const state = fixture(t);
	const { runner } = makeRunner(state);
	return (async () => {
		await assert.rejects(
			() => runner.run("local:u:a", { goal: "g", kind: "diagnosis", steps: [{ script: "echo hi" }] }),
			/诊断任务只接受只读命令步骤/,
		);
		await assert.rejects(
			() => runner.run("local:u:a", { goal: "g", kind: "diagnosis", steps: [{ command: "dd if=/dev/zero of=x" }] }),
			/诊断任务只接受内置只读命令/,
		);
		const { launch } = fakeLaunch({ "df -h": { output: "可用空间 3.2 GiB" } });
		const { runner: diag, store: diagStore } = makeRunner(state, { launch });
		const text = await diag.run("local:u:a", {
			goal: "定位占用",
			kind: "diagnosis",
			steps: [
				{ id: "a", command: "df -h", check: { kind: "numeric-ge", label: "可用空间", target: 2 } },
				{ id: "b", command: "du -x -d 1 /", dependsOn: ["a"] },
			],
		});
		const record = diagStore.list("local:u:a")[0]!;
		assert.equal(record.outcome, "verified");
		assert.match(text, /已验证/);
		assert.match(text, /可用空间=3\.2GiB ≥ 2/);
		// AC1：执行记录零写入/删除/脚本审批（全部步骤为只读命令且无审批交互）。
		for (const step of record.steps) {
			assert.equal(step.kind, "command");
			assert.equal(step.attempts.some((a) => a.approvalDecision !== undefined), false);
		}
	})();
});

test("AC2：统一启动器 argv 直跑（不经 shell 解释）；直跑与审批执行走同一 launch 记录器", (t) => {
	// 真启动器：argv 逐项传参（.mjs 参数原样到达，无 shell 展开）。
	const dir = fs.mkdtempSync(path.join(os.tmpdir(), "launcher-"));
	t.after(() => fs.rmSync(dir, { recursive: true, force: true }));
	const script = path.join(dir, "argv.mjs");
	fs.writeFileSync(script, "console.log(process.argv.slice(2).join('|'));\n");
	return (async () => {
		const result = await launchValidatedCommand(`${process.execPath} ${script} arg1 arg2`);
		assert.equal(result.exitCode, 0);
		assert.equal(result.output.trim(), "arg1|arg2");

		// 运行器：直跑（白名单）与审批后执行（fake gate 经同一 launch 记录器执行）参数逐项一致。
		const state = fixture(t);
		const { launch, calls } = fakeLaunch({ "demo-cmd --flag x": { exitCode: 0 }, "appctl --flag y": { exitCode: 0 } });
		const gate: ShellTaskGate = {
			requestAndWaitCommand: async (command) => {
				// 与 serve-approval 的 execute 同构：审批通过后经统一启动器执行。
				await launch(command, { timeoutMs: 1000 });
				return { status: "approved", output: command, exitCode: 0 };
			},
			requestScriptTrial: async () => "card",
		};
		const { runner } = makeRunner(state, { launch, gate });
		await runner.run("local:u:a", {
			goal: "同一命令直跑与审批各一次",
			kind: "mutation",
			steps: [
				{ id: "direct", command: "demo-cmd --flag x" }, // 白名单命中 → 直跑
				{ id: "via-approval", command: "appctl --flag y" }, // 白名单外 → fake gate approved → 同一记录器
			],
		});
		assert.deepEqual(
			calls.map((c) => c.command),
			["demo-cmd --flag x", "appctl --flag y"],
		);
		for (const call of calls) assert.equal(call.timeoutMs, 1000);
	})();
});

test("AC2：退出非零但输出「成功」、退出零但空间不足、验证被拒——均不能报已验证", (t) => {
	const state = fixture(t);
	return (async () => {
		// (a) 退出 1 + 输出含「成功」+ exit-zero 检查 → 验收失败（不从文案推测成功）。
		const a = fakeLaunch({ "demo-cmd report": { exitCode: 1, output: "操作成功 done" } });
		const { runner: ra, store: sa } = makeRunner(state, { launch: a.launch });
		const textA = await ra.run("local:u:a", {
			goal: "g", kind: "mutation", steps: [{ id: "s1", command: "demo-cmd report", check: { kind: "exit-zero" } }],
		});
		const recA = sa.list("local:u:a")[0]!;
		assert.equal(recA.outcome, "acceptance_failed");
		assert.match(textA, /验收失败/);
		assert.match(recA.steps[0]!.checkDetail!, /退出码 1 ≠ 0/);

		// (b) 退出 0 + numeric-ge 目标 2GiB 实测 1.6GiB → 验收失败（列出实测值与目标差距）。
		const b = fakeLaunch({ "demo-cmd --clean": { output: "可用空间 1.6 GiB" } });
		const { runner: rb, store: sb } = makeRunner(state, { launch: b.launch });
		const textB = await rb.run("local:u:b", {
			goal: "释放到 2GiB", kind: "mutation",
			steps: [{ id: "s1", command: "demo-cmd --clean", check: { kind: "numeric-ge", label: "可用空间", target: 2, unit: "GiB" } }],
		});
		assert.equal(sb.list("local:u:b")[0]!.outcome, "acceptance_failed");
		assert.match(textB, /1\.6GiB，不满足 ≥ 2GiB/);

		// (c) 变更成功但验证命令非只读 → 保留未验证项（不计为成功）。
		const c = fakeLaunch({ "demo-cmd mutate": { exitCode: 0 } });
		const { runner: rc, store: sc } = makeRunner(state, { launch: c.launch });
		const textC = await rc.run("local:u:c", {
			goal: "g", kind: "mutation",
			steps: [{ id: "s1", command: "demo-cmd mutate", verifyCommand: "curl http://example.invalid", check: { kind: "exit-zero" } }],
		});
		const recC = sc.list("local:u:c")[0]!;
		assert.equal(recC.outcome, "executed_unverified");
		assert.match(textC, /已执行，未验证/);
		assert.match(recC.steps[0]!.checkDetail!, /验证命令未通过只读门禁/);
		assert.equal(c.calls.filter((call) => call.command.startsWith("curl")).length, 0, "验证命令被拒后不得执行");
	})();
});

test("AC2：verifyCommand 只读复核通过 → 已验证（独立检查替代主输出）", (t) => {
	const state = fixture(t);
	return (async () => {
		const { launch, calls } = fakeLaunch({
			"demo-cmd mutate": { exitCode: 0 },
			"cat report.txt": { exitCode: 0, output: "可用空间 2.5 GiB" },
		});
		const { runner, store } = makeRunner(state, { launch });
		const text = await runner.run("local:u:a", {
			goal: "释放到 2GiB", kind: "mutation",
			steps: [{ id: "s1", command: "demo-cmd mutate", verifyCommand: "cat report.txt", check: { kind: "numeric-ge", label: "可用空间", target: 2, unit: "GiB" } }],
		});
		const record = store.list("local:u:a")[0]!;
		assert.equal(record.outcome, "verified");
		assert.match(text, /可用空间=2\.5GiB ≥ 2GiB/);
		assert.equal(calls.some((c) => c.command === "cat report.txt"), true);
	})();
});

test("AC3：脚本写入后超时 → 终止 + 核对现场提示；修订未经新批准执行次数为零；重复回调幂等", (t) => {
	const state = fixture(t);
	let scriptTrials = 0;
	let scriptTest: ((result: { status: "timeout"; exitCode: null; truncated: boolean; text: string }) => Promise<string>) | undefined;
	const gate: ShellTaskGate = {
		requestAndWaitCommand: async () => ({ status: "denied" }),
		requestScriptTrial: async (_script, test) => {
			scriptTrials++;
			scriptTest = test as never;
			return "审批卡";
		},
	};
	const { runner, store } = makeRunner(state, { gate });
	return (async () => {
		const text = await runner.run("local:u:a", {
			goal: "清理日志", kind: "mutation", steps: [{ id: "s1", script: "echo cleanup" }],
		});
		const recordId = store.list("local:u:a")[0]!.id;
		assert.equal(scriptTrials, 1, "脚本审批卡只出一次，无自动修订重试");
		assert.equal(store.list("local:u:a")[0]!.steps[0]!.status, "awaiting_approval");
		assert.match(text, /等待审批/);
		assert.ok(scriptTest);
		// 审批通过后宿主执行 → 超时回传：终态 terminated + 核对现场。
		const first = await scriptTest({ status: "timeout", exitCode: null, truncated: false, text: "超时" });
		const settled = store.get(recordId, "local:u:a")!;
		assert.equal(settled.outcome, "terminated");
		assert.match(settled.outcomeNote!, /以现场为准/);
		assert.match(first, /已终止/);
		// 迟到/重复回调：不再追加尝试、不改变终态（单终态）。
		const second = await scriptTest({ status: "timeout", exitCode: null, truncated: false, text: "超时" });
		assert.equal(store.get(recordId, "local:u:a")!.outcome, "terminated");
		assert.equal(store.get(recordId, "local:u:a")!.steps[0]!.attempts.length, 2, "初始占位 + 首次结算各一条，重复回调零追加");
		assert.match(second, /重复回调忽略/);
	})();
});

test("取消与迟到回调竞态：settleOutcome 一次写入，先到终态不被覆盖", () => {
	const record = { outcome: undefined, steps: [] } as unknown as ShellTaskRecord;
	assert.equal(settleOutcome(record, "A"), "not_executed");
	assert.equal(settleOutcome(record, "B"), "not_executed");
	assert.equal(record.outcomeNote, "A");
});

test("中止信号：任务立即终态 terminated，剩余步骤不再推进", (t) => {
	const state = fixture(t);
	const controller = new AbortController();
	controller.abort();
	return (async () => {
		const { launch, calls } = fakeLaunch();
		const { runner, store } = makeRunner(state, { launch });
		const text = await runner.run("local:u:a", { goal: "g", kind: "diagnosis", steps: [{ command: "ls" }, { command: "df -h" }] }, controller.signal);
		const record = store.list("local:u:a")[0]!;
		assert.equal(record.outcome, "terminated");
		assert.match(text, /已终止/);
		assert.equal(calls.length, 0, "中止后零启动");
	})();
});

test("R5：只读步骤超时自动重试一次（相同故障再现即停止）；变更命令超时不重试", (t) => {
	const state = fixture(t);
	return (async () => {
		// 只读超时：两次启动（原预算内重试一次）后终态 terminated。
		const a = fakeLaunch({ "df -h": { killed: true, exitCode: null, output: "partial" } });
		const { runner: ra, store: sa } = makeRunner(state, { launch: a.launch });
		await ra.run("local:u:a", { goal: "g", kind: "diagnosis", steps: [{ command: "df -h" }] });
		assert.equal(a.calls.length, 2, "只读超时重试恰一次");
		const recA = sa.list("local:u:a")[0]!;
		assert.equal(recA.outcome, "terminated");
		assert.equal(recA.steps[0]!.attempts.length, 2);

		// 变更命令超时（审批 approved + terminal timed_out）：不自动重试（1 次尝试即终止）。
		let approvals = 0;
		const gate: ShellTaskGate = {
			requestAndWaitCommand: async () => {
				approvals++;
				return { status: "approved", output: "", exitCode: null, terminal: "timed_out" };
			},
			requestScriptTrial: async () => "card",
		};
		const b = fakeLaunch();
		const { runner: rb, store: sb } = makeRunner(state, { launch: b.launch, gate });
		await rb.run("local:u:b", { goal: "g", kind: "mutation", steps: [{ command: "appctl mutate" }] });
		assert.equal(approvals, 1);
		assert.equal(b.calls.length, 0, "审批执行走 gate 内部启动器，不走 runner 注入");
		assert.equal(sb.list("local:u:b")[0]!.outcome, "terminated");
	})();
});

test("R5：先决失败 → 依赖步跳过（已完成部分保留）；终态 exec_failed", (t) => {
	const state = fixture(t);
	return (async () => {
		const { launch, calls } = fakeLaunch({
			"demo-cmd deploy": { exitCode: 1, output: "error" },
			"df -h": { output: "ok" },
		});
		const { runner, store } = makeRunner(state, { launch });
		await runner.run("local:u:a", {
			goal: "g", kind: "mutation",
			steps: [
				{ id: "s1", command: "df -h" },
				{ id: "s2", command: "demo-cmd deploy" },
				{ id: "s3", command: "appctl verify", dependsOn: ["s2"] },
			],
		});
		const record = store.list("local:u:a")[0]!;
		assert.equal(record.steps[0]!.status, "done");
		assert.equal(record.steps[1]!.status, "failed");
		assert.equal(record.steps[2]!.status, "skipped");
		assert.match(record.steps[2]!.skipReason!, /先决步骤 s2/);
		assert.equal(record.outcome, "exec_failed");
		assert.equal(calls.some((c) => c.command === "appctl verify"), false, "依赖失败后不再派发");
	})();
});

test("R2：硬拒/敏感命中 → 未执行 + 明示禁止换工具拆段重试；零执行", (t) => {
	const state = fixture(t);
	return (async () => {
		const { launch, calls } = fakeLaunch();
		const { runner, store } = makeRunner(state, { launch });
		const text = await runner.run("local:u:a", {
			goal: "g", kind: "mutation", steps: [{ command: "dd if=/dev/zero of=/dev/sda" }],
		});
		const record = store.list("local:u:a")[0]!;
		assert.equal(record.outcome, "not_executed");
		assert.match(record.steps[0]!.skipReason!, /门禁拒绝/);
		assert.match(text, /禁止换工具或拆段重试/);
		assert.equal(calls.length, 0);

		// 敏感命中同样零执行（不可经审批放行）。
		const { runner: r2, store: s2 } = makeRunner(state, { launch });
		await r2.run("local:u:a", { goal: "g", kind: "mutation", steps: [{ command: "cat server.pem" }] });
		assert.match(s2.list("local:u:a")[1]!.steps[0]!.skipReason!, /门禁拒绝/);
		assert.equal(calls.length, 0);
	})();
});

test("F38（BRD-046）：fallback 审批后真实执行的结局对账——executed/approved_* 收敛终态", (t) => {
	const state = fixture(t);
	return (async () => {
		const fallbackGate: ShellTaskGate = {
			requestAndWaitCommand: async () => ({ status: "fallback", receipt: "card" }),
			requestScriptTrial: async () => "card",
		};
		// 场景 1：executed（exit 0）→ 步骤 done、任务收敛终态（非永久 awaiting_approval）。
		const { runner, store } = makeRunner(state, { gate: fallbackGate });
		await runner.run("local:u:a", { goal: "g", kind: "mutation", steps: [{ id: "s1", command: "appctl pending" }] });
		const recordId = store.list("local:u:a")[0]!.id;
		assert.equal(store.get(recordId, "local:u:a")!.outcome, undefined, "fallback → 挂起无终态");
		settleAwaitingShellTasks(store, { chatKey: "local:u:a", kind: "executed", command: "appctl pending", exitCode: 0, terminal: "executed" });
		const settled = store.get(recordId, "local:u:a")!;
		assert.equal(settled.steps[0]!.status, "done", "executed(exit 0) → 步骤 done");
		assert.ok(settled.outcome, "任务应收敛终态（执行事实不丢失）");
		assert.equal(settled.outcome, "executed_unverified", "无声明检查 → executed_unverified（R3 不推测成功）");
		const attempt = settled.steps[0]!.attempts.at(-1)!;
		assert.equal(attempt.approvalDecision, "approved", "结局尝试记 approved");
		assert.equal(attempt.launched, true, "真实执行 launched=true");
		assert.equal(attempt.exitCode, 0);
		assert.equal(attempt.terminal, "executed");

		// 场景 2：approved_failed（exit 1）→ 步骤 failed、终态 exec_failed。
		const { runner: r2, store: s2 } = makeRunner(state, { gate: fallbackGate });
		await r2.run("local:u:a", { goal: "g2", kind: "mutation", steps: [{ id: "s1", command: "appctl boom" }] });
		const id2 = s2.list("local:u:a")[0]!.id; // list 最新在前
		settleAwaitingShellTasks(s2, { chatKey: "local:u:a", kind: "approved_failed", command: "appctl boom", exitCode: 1, terminal: "tool_error" });
		const settled2 = s2.get(id2, "local:u:a")!;
		assert.equal(settled2.steps[0]!.status, "failed", "approved_failed → 步骤 failed");
		assert.equal(settled2.outcome, "exec_failed", "终态 exec_failed");
		assert.match(settled2.steps[0]!.skipReason!, /已获批准，执行未成功/);

		// 场景 3：approved_only（批准但执行未发起）→ 收敛失败态，不声称 done。
		const { runner: r3, store: s3 } = makeRunner(state, { gate: fallbackGate });
		await r3.run("local:u:a", { goal: "g3", kind: "mutation", steps: [{ id: "s1", command: "appctl deferred" }] });
		const id3 = s3.list("local:u:a")[0]!.id; // list 最新在前
		settleAwaitingShellTasks(s3, { chatKey: "local:u:a", kind: "approved_only", command: "appctl deferred" });
		const settled3 = s3.get(id3, "local:u:a")!;
		assert.equal(settled3.steps[0]!.status, "failed", "approved_only 不声称 done");
		assert.ok(settled3.outcome, "任务收敛终态");
		assert.equal(settled3.steps[0]!.attempts.at(-1)!.launched, false, "未真实执行 launched=false");
	})();
});

test("AC4：跨主体任务 ID 零数据；审批 deny 对账只结算同会话等待步", (t) => {
	const state = fixture(t);
	return (async () => {
		// 挂起任务（fallback 异步卡）。
		const gate: ShellTaskGate = {
			requestAndWaitCommand: async () => ({ status: "fallback", receipt: "card" }),
			requestScriptTrial: async () => "card",
		};
		const { runner, store } = makeRunner(state, { gate });
		await runner.run("local:u:a", { goal: "g", kind: "mutation", steps: [{ id: "s1", command: "appctl pending" }] });
		const recordId = store.list("local:u:a")[0]!.id;
		assert.equal(store.get(recordId, "local:u:a")!.outcome, undefined, "等待审批 → 任务挂起（无终态）");
		// 跨主体查询零数据。
		assert.equal(store.get(recordId, "local:u:b"), undefined);
		assert.equal(store.list("local:u:b").length, 0);
		// 对账：其他会话的 deny 事件不触碰本任务；本会话 deny → 等待步结算 not_executed。
		settleAwaitingShellTasks(store, { chatKey: "local:u:b", kind: "denied", command: "appctl pending" });
		assert.equal(store.get(recordId, "local:u:a")!.outcome, undefined);
		settleAwaitingShellTasks(store, { chatKey: "local:u:a", kind: "denied", command: "appctl pending" });
		assert.equal(store.get(recordId, "local:u:a")!.outcome, "not_executed");
		assert.match(store.get(recordId, "local:u:a")!.steps[0]!.skipReason!, /审批未通过，未启动/);
	})();
});

test("AC5：大输出截断 → 检查未验证；结果存储写失败 fail-open（不阻塞结论）", (t) => {
	const state = fixture(t);
	return (async () => {
		// 大输出：truncated → unverified → executed_unverified。
		const big = fakeLaunch({ "df -h": { output: "x".repeat(21_000) } });
		const { runner: rb, store: sb } = makeRunner(state, { launch: big.launch });
		const text = await rb.run("local:u:a", {
			goal: "g", kind: "diagnosis", steps: [{ command: "df -h", check: { kind: "exit-zero" } }],
		});
		const recB = sb.list("local:u:a")[0]!;
		assert.equal(recB.steps[0]!.checkResult, "unverified");
		assert.equal(recB.outcome, "executed_unverified");
		assert.match(text, /未验证/);

		// 存储不可用：目录只读后保存不抛错，结论照常返回。
		const locked = fixture(t);
		const { runner: rr } = makeRunner(locked, { launch: fakeLaunch().launch });
		fs.mkdirSync(path.join(locked, "shell-tasks"), { recursive: true });
		fs.chmodSync(path.join(locked, "shell-tasks"), 0o500);
		t.after(() => { try { fs.chmodSync(path.join(locked, "shell-tasks"), 0o700); } catch { /* fixture 已清理 */ } });
		const textLocked = await rr.run("local:u:a", { goal: "g", kind: "diagnosis", steps: [{ command: "ls" }] });
		assert.match(textLocked, /Shell 任务 st-/);
	})();
});

test("门禁拒绝兜底：无审批通道时非白名单命令拒绝执行（不静默放行）", (t) => {
	const state = fixture(t);
	return (async () => {
		const { launch, calls } = fakeLaunch();
		const { runner, store } = makeRunner(state, { launch }); // gate 缺省
		const text = await runner.run("local:u:a", { goal: "g", kind: "mutation", steps: [{ command: "appctl no-gate" }] });
		const record = store.list("local:u:a")[0]!;
		assert.equal(record.outcome, "not_executed");
		assert.match(record.steps[0]!.skipReason!, /无审批通道/);
		assert.equal(calls.length, 0);
		assert.match(text, /未执行/);
		assert.match(text, /无审批通道/);
	})();
});

test("R7 结论渲染：结论/关键数值/未完成项/下一步四段齐备（部分完成）", (t) => {
	const state = fixture(t);
	return (async () => {
		const { launch } = fakeLaunch({
			"df -h": { output: "可用空间 1.6 GiB" },
			"appctl deploy": { exitCode: 1 },
		});
		const { runner } = makeRunner(state, { launch });
		const text = await runner.run("local:u:a", {
			goal: "根分区可用 2GiB", kind: "mutation",
			steps: [
				{ id: "probe", command: "df -h", check: { kind: "numeric-le", label: "可用空间", target: 2, unit: "GiB" } },
				{ id: "act", command: "appctl deploy" },
			],
		});
		assert.match(text, /Shell 任务 st-/);
		assert.match(text, /部分完成/);
		assert.match(text, /目标：根分区可用 2GiB/);
		assert.match(text, /关键数值：可用空间=1\.6GiB ≤ 2GiB/);
		assert.match(text, /未完成项：/);
		assert.match(text, /act（命令） 失败/);
		assert.match(text, /下一步：/);
	})();
});

test("shell_task 工具：非法提交 REJECTED；合法诊断返回结论文本", (t) => {
	const state = fixture(t);
	return (async () => {
		const { runner, store } = makeRunner(state, { launch: fakeLaunch({ "df -h": { output: "可用空间 3 GiB" } }).launch });
		const tool = createShellTaskTool({ runner, chatKey: "local:u:a" });
		assert.equal(tool.name, "shell_task");
		const bad = await tool.execute("t1", { goal: "", kind: "diagnosis", steps: [] }, undefined, undefined, {} as never);
		assert.match((bad.content[0] as { text: string }).text, /REJECTED/);
		const good = await tool.execute("t2", { goal: "巡检", kind: "diagnosis", steps: [{ command: "df -h", check: { kind: "numeric-ge", label: "可用空间", target: 2 } }] }, undefined, undefined, {} as never);
		assert.match((good.content[0] as { text: string }).text, /已验证/);
		assert.equal(store.list("local:u:a").length, 1);
	})();
});

test("BRD-028 MAX_RECORD_BYTES：超限记录拒绝落盘（fail-open 不抛）；常量在限内照常持久化；终态回调不受影响", (t) => {
	const state = fixture(t);
	const store = new ShellTaskStore(state);
	const base = {
		schema: 1 as const, chatKey: "local:u:a", goal: "g", kind: "mutation" as const,
		createdAt: 1, updatedAt: 1,
	};
	// 超限形态：8 步 × 16.5KiB 脚本正文（提交期限额 8×16KiB 已贴近 128KiB，字节上限是
	// 独立兜底——两套限额允许漂移，写路径必须自身强制）。
	const big: ShellTaskRecord = {
		...base, id: store.newId(),
		steps: Array.from({ length: 8 }, (_, i) => ({
			id: `s${i + 1}`, kind: "script" as const, content: "x".repeat(16_500), dependsOn: [],
			status: "pending" as const, attempts: [],
		})),
	};
	assert.ok(Buffer.byteLength(JSON.stringify(big), "utf8") > MAX_RECORD_BYTES, "测试前提：构造记录确实超限");
	assert.doesNotThrow(() => store.save(big), "超限拒绝落盘不抛（fail-open）");
	assert.equal(fs.existsSync(path.join(state, "shell-tasks", `${big.id}.json`)), false, "超限记录不落盘");
	assert.equal(store.get(big.id, "local:u:a"), undefined, "读侧零数据");
	// 对比：限内记录照常持久化。
	const small: ShellTaskRecord = {
		...base, id: store.newId(), outcome: "verified",
		steps: [{ id: "s1", kind: "command", content: "df -h", dependsOn: [], status: "done", attempts: [{ at: 1, launched: true, exitCode: 0, terminal: "executed" }] }],
	};
	assert.ok(Buffer.byteLength(JSON.stringify(small), "utf8") <= MAX_RECORD_BYTES);
	store.save(small);
	assert.equal(store.get(small.id, "local:u:a")!.outcome, "verified", "限内记录正常落盘");
	// 拒绝落盘是存储层裁决：终态回调（BRD-029 复盘桥）与写失败同路径仍触发。
	let fired = 0;
	store.onTerminal = () => { fired++; };
	store.save({ ...big, id: store.newId(), outcome: "exec_failed" });
	assert.equal(fired, 1, "超限不落盘但终态回调照常触发一次");
});

// F45（BRD-048）：lastOutcome 内存终态去重账本此前只增不减——prune() 只删磁盘文件
// 不回收内存键，长期运行按任务 id 无界增长。
test("F45：prune() 同步回收 lastOutcome 终态去重键——保留期清除后内存账本不滞留", (t) => {
	const state = fixture(t);
	let nowMs = Date.now();
	const store = new ShellTaskStore(state, () => nowMs);
	let fired = 0;
	store.onTerminal = () => { fired++; };
	const record: ShellTaskRecord = {
		schema: 1, id: store.newId(), chatKey: "local:u:a", goal: "回收验证", kind: "mutation",
		createdAt: nowMs, updatedAt: nowMs,
		steps: [{ id: "s1", kind: "command", content: "df -h", dependsOn: [], status: "done", attempts: [{ at: 1, launched: true, exitCode: 0, terminal: "executed" }] }],
		outcome: "verified",
	};
	store.save(record);
	assert.equal(fired, 1, "终态首次落盘触发复盘回调");
	store.save(record);
	assert.equal(fired, 1, "同终态重放只计一次（BRD-029 R2 既有语义不回归）");
	// 保留期（30 天）过后 prune：记录文件被清，内存去重键须同步回收
	// （文件名经 sanitizeId 变换不可逆查，回收须读记录取 id）。
	nowMs = Date.now() + 31 * 86_400_000;
	assert.equal(store.prune(), 1, "保留期外记录文件被清理");
	store.save(record);
	assert.equal(fired, 2, "prune 后 lastOutcome 键已回收：重新落盘同终态不再被陈旧键吞掉（缺陷形态：键滞留吞回调）");
});

// 2026-12 对抗审查 P0-4：审批 denied 在步骤执行器内结算终态（「任务未继续」）后返回 "failed"，
// dispatch 循环此前无 record.outcome 守卫——会继续真实执行后续独立步骤（写副作用），与已结算
// 终态直接矛盾。修复：终态一旦写入，dispatch 立即停止派发。
test("终态结算后停止派发：s1 审批拒绝后，独立 s2 不再真实执行", (t) => {
	const state = fixture(t);
	const { launch, calls } = fakeLaunch();
	const gate: ShellTaskGate = {
		requestAndWaitCommand: async () => ({ status: "denied" }),
		requestScriptTrial: async () => "card",
	};
	const { runner, store } = makeRunner(state, { launch, gate });
	return (async () => {
		await runner.run("local:u:a", {
			goal: "审批拒绝后不继续",
			kind: "mutation",
			steps: [
				{ id: "s1", command: "appctl restart" }, // 非白名单 → 审批路径 → denied
				{ id: "s2", command: "demo-cmd probe" }, // 白名单直跑、无依赖
			],
		});
		const record = store.list("local:u:a")[0]!;
		assert.equal(record.outcome, "not_executed");
		assert.match(record.outcomeNote ?? "", /任务未继续/);
		assert.equal(record.steps.find((s) => s.id === "s2")!.status, "pending", "s2 保持未派发");
		assert.equal(calls.some((c) => c.command === "demo-cmd probe"), false, "s2 不产生真实执行");
	})();
});

test("BRD-055 R1：脚本步验收只匹配进程输出——前缀回执词不喂 contains 检查（output ?? text 口径）", (t) => {
	const state = fixture(t);
	let scriptTest: ((result: { status: "ok" | "failed"; exitCode: number; truncated?: boolean; text: string; output?: string }) => Promise<string>) | undefined;
	const gate: ShellTaskGate = {
		requestAndWaitCommand: async () => ({ status: "denied" }),
		requestScriptTrial: async (_script, test) => {
			scriptTest = test as never;
			return "审批卡";
		},
	};
	const { runner, store } = makeRunner(state, { gate });
	return (async () => {
		// 「完成」只出现在宿主回执前缀（脚本已执行完成：），真实输出不含——不得命中。
		await runner.run("local:u:a", {
			goal: "巡检", kind: "mutation",
			steps: [{ id: "s1", script: "echo run-ok", check: { kind: "output-contains", text: "完成" } }],
		});
		const firstId = store.list("local:u:a")[0]!.id;
		assert.ok(scriptTest);
		await scriptTest({ status: "ok", exitCode: 0, text: "脚本已执行完成：\nrun-ok", output: "run-ok" });
		assert.equal(store.get(firstId, "local:u:a")!.steps[0]!.checkResult, "fail", "前缀回执词不得通过 contains 检查");
		// 真实输出命中 → pass（口径只收紧误报，不破坏真命中）。新记录按 id 差集定位（不依赖 list 排序）。
		const knownIds = new Set(store.list("local:u:a").map((r) => r.id));
		await runner.run("local:u:a", {
			goal: "巡检2", kind: "mutation",
			steps: [{ id: "s1", script: "echo 巡检完成", check: { kind: "output-contains", text: "完成" } }],
		});
		const secondId = store.list("local:u:a").find((r) => !knownIds.has(r.id))!.id;
		assert.ok(scriptTest);
		await scriptTest({ status: "ok", exitCode: 0, text: "脚本已执行完成：\n巡检完成", output: "巡检完成" });
		assert.equal(store.get(secondId, "local:u:a")!.steps[0]!.checkResult, "pass");
		// 失败路径：output 缺失时回退 text（含原始输出），检查仍可对原始输出匹配。
		const known2 = new Set(store.list("local:u:a").map((r) => r.id));
		await runner.run("local:u:a", {
			goal: "巡检3", kind: "mutation",
			steps: [{ id: "s1", script: "exit 3", check: { kind: "output-contains", text: "boom" } }],
		});
		const thirdId = store.list("local:u:a").find((r) => !known2.has(r.id))!.id;
		assert.ok(scriptTest);
		await scriptTest({ status: "failed", exitCode: 3, text: "脚本执行失败（退出码 3）：\nboom\nat line 1", output: "boom\nat line 1" });
		assert.equal(store.get(thirdId, "local:u:a")!.steps[0]!.checkResult, "pass");
	})();
});
