import assert from "node:assert/strict";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { after, describe, it } from "node:test";
import { fakeConfig } from "../helpers.ts";
import { externalVerifyOffer, piDeliveryVerdict, runPiCodingDelivery, type DeliveryOptions } from "../../src/chat/coding-delivery.ts";
import type { PiCodingAgentDeps } from "../../src/chat/coding-agent.ts";
import type { VerifyCheckSpec, VerifyReport } from "../../src/chat/project-verify.ts";
import type { CheckEvidence, CheckTerminal } from "../../src/chat/verify-acceptance.ts";

const dir = fs.realpathSync(fs.mkdtempSync(path.join(os.tmpdir(), "delivery-")));
after(() => fs.rmSync(dir, { recursive: true, force: true }));

const CONFIG = fakeConfig(path.join(os.tmpdir(), "delivery-state-" + process.pid));
// 修复循环依赖非空检查集（source!=="none"）；空集场景由 project-verify.test.ts 单独覆盖。
CONFIG.verify = { checks: [{ cmd: "npm test" }], fixAttempts: 2, checkTimeoutMs: 10_000 };

function checkEvidence(terminal: CheckTerminal, over: Partial<CheckEvidence> = {}): CheckEvidence {
	return {
		specId: over.specId ?? `c-${terminal}`,
		scope: over.scope ?? "test",
		cmd: over.cmd ?? "npm test",
		workspaceRoot: dir,
		terminal,
		exitCode: over.exitCode ?? null,
		durationMs: 100,
		digest: over.digest ?? "d".repeat(64),
		reason: over.reason,
		reasonCode: over.reasonCode,
	};
}

function report(acceptance: VerifyReport["acceptance"], checks: CheckEvidence[]): VerifyReport {
	return {
		workspaceRoot: dir, source: "config", candidates: [], checks,
		acceptance, rule: "A2", digest: "d".repeat(64), digestTruncated: false,
		setDigest: "s".repeat(64), startedAt: 0, endedAt: 0, reasons: [],
	};
}

function makeDeps(): PiCodingAgentDeps {
	return {
		config: CONFIG,
		runtime: { modelRuntime: {} as never, model: {} as never },
		workspace: { root: () => dir, run: async <T>(action: (root: string) => Promise<T>) => action(dir) } as never,
		chatKey: "bot:u:tester",
		authorize: () => true,
	};
}

/** 可编程委派轮 fake：按调用序返回会话结果。 */
function fakeTurn(script: Array<{ status: "ok" | "failed" | "cancelled" | "timed_out"; text: string }>) {
	const calls: string[] = [];
	const runTurn = (async (_deps: unknown, task: string) => {
		calls.push(task);
		const next = script[Math.min(calls.length - 1, script.length - 1)]!;
		return { status: next.status, text: next.text };
	}) as never;
	return { runTurn, calls };
}

/** 可编程验证 fake：按调用序返回报告。 */
function fakeVerify(script: VerifyReport[]) {
	const calls = 0;
	let index = 0;
	const runVerify = (async () => script[Math.min(index++, script.length - 1)]!) as never;
	return { runVerify, calls };
}

const SPECS: VerifyCheckSpec[] = [{ id: "test", cmd: "npm test", scope: "test", timeoutMs: 10_000 }];
const opts = (over: Partial<DeliveryOptions> = {}): DeliveryOptions => ({
	approvedChecks: SPECS, ...over,
} as DeliveryOptions);

describe("runPiCodingDelivery", () => {
	it("AC-3：ok + 全 pass → verified；text 含委派回复与交付报告段", async () => {
		const turn = fakeTurn([{ status: "ok", text: "已实现功能 X（工作区见下）" }]);
		const verify = fakeVerify([report("verified", [checkEvidence("pass", { exitCode: 0 })])]);
		const result = await runPiCodingDelivery(makeDeps(), "实现 X", opts({ runTurn: turn.runTurn, runVerify: verify.runVerify, checks: undefined, approvedChecks: SPECS } as DeliveryOptions));
		assert.equal(result.sessionStatus, "ok");
		assert.equal(result.acceptance, "verified");
		assert.match(result.text, /已实现功能 X/);
		assert.match(result.text, /【交付验收】已验证/);
		assert.match(result.text, /工作区：/);
		assert.equal(turn.calls.length, 1);
	});

	it("AC-1：非空文本 + exec_failed → verification_failed；text 保留模型回复", async () => {
		const turn = fakeTurn([{ status: "ok", text: "改完了，我觉得测试应该能过" }]);
		const verify = fakeVerify([report("verification_failed", [checkEvidence("exec_failed", { exitCode: 2 })])]);
		const result = await runPiCodingDelivery(makeDeps(), "实现 X", opts({ runTurn: turn.runTurn, runVerify: verify.runVerify, maxFixAttempts: 0 }));
		assert.equal(result.acceptance, "verification_failed");
		assert.match(result.text, /改完了，我觉得测试应该能过/);
		assert.match(result.text, /【交付验收】验证失败/);
	});

	it("AC-2：cancelled/timed_out 不执行验证（runVerify 零调用），验收态取同值", async () => {
		let verifyCalls = 0;
		const runVerify = (async () => { verifyCalls += 1; return report("verified", []); }) as never;
		const stopped = await runPiCodingDelivery(makeDeps(), "t", opts({ runTurn: fakeTurn([{ status: "cancelled", text: "已停止" }]).runTurn, runVerify }));
		assert.equal(stopped.acceptance, "cancelled");
		assert.equal(verifyCalls, 0);
		assert.doesNotMatch(stopped.text, /【交付验收】已验证/);
		const timeout = await runPiCodingDelivery(makeDeps(), "t", opts({ runTurn: fakeTurn([{ status: "timed_out", text: "超时" }]).runTurn, runVerify }));
		assert.equal(timeout.acceptance, "timed_out");
		assert.equal(verifyCalls, 0);
	});

	it("BRD-049 R3：委派在途期心跳播报「编码进行中」、完成即停（onProgress 通道不进 transcript）", async () => {
		const hints: string[] = [];
		const slowTurn = (async (_deps: unknown, task: string) => {
			await new Promise((resolve) => setTimeout(resolve, 150));
			return { status: "ok", text: `完成 ${task}` };
		}) as never;
		const verify = fakeVerify([report("verified", [checkEvidence("pass", { exitCode: 0 })])]);
		const result = await runPiCodingDelivery(makeDeps(), "实现 X", opts({
			runTurn: slowTurn, runVerify: verify.runVerify,
			onProgress: (h) => hints.push(h), heartbeatIntervalMs: 30,
		} as DeliveryOptions));
		assert.equal(result.acceptance, "verified");
		const beats = hints.filter((h) => h.includes("编码进行中"));
		assert.ok(beats.length >= 1, `在途期应播报心跳（实际 ${hints.length} 条）: ${JSON.stringify(hints)}`);
		assert.ok(beats[0]!.includes("/tasks"), "心跳含续查指引");
		const afterDone = hints.length;
		await new Promise((resolve) => setTimeout(resolve, 60));
		assert.equal(hints.length, afterDone, "完成即停——不再播报");
	});

	it("RQ-10：sessionStatus=failed → unverified（会话失败原因），无验证执行", async () => {
		const result = await runPiCodingDelivery(makeDeps(), "t", opts({ runTurn: fakeTurn([{ status: "failed", text: "编码任务未返回有效结果" }]).runTurn, runVerify: (async () => { throw new Error("不应执行"); }) as never }));
		assert.equal(result.acceptance, "unverified");
		assert.equal(result.sessionStatus, "failed");
	});

	it("AC-8：失败后 1 轮修复即 verified → fix.attempts=1、无 stopReason；第 2 轮仍失败 → attempts_exhausted 停止", async () => {
		const turn1 = fakeTurn([{ status: "ok", text: "v1" }, { status: "ok", text: "v2 修复" }]);
		const verify1 = fakeVerify([report("verification_failed", [checkEvidence("exec_failed", { exitCode: 2, specId: "t1" })]), report("verified", [checkEvidence("pass", { exitCode: 0 })])]);
		const ok1 = await runPiCodingDelivery(makeDeps(), "实现", opts({ runTurn: turn1.runTurn, runVerify: verify1.runVerify, maxFixAttempts: 2 }));
		assert.equal(ok1.acceptance, "verified");
		assert.equal(ok1.fix?.attempts, 1);
		assert.equal(ok1.fix?.stopReason, undefined);
		assert.equal(turn1.calls.length, 2);
		assert.match(turn1.calls[1]!, /\[定向修复\]/);
		assert.match(turn1.calls[1]!, /严禁修改\/删除测试文件/);

		const turn2 = fakeTurn([{ status: "ok", text: "v1" }, { status: "ok", text: "fix1" }, { status: "ok", text: "fix2" }]);
		const failReport = report("verification_failed", [checkEvidence("exec_failed", { exitCode: 2, specId: "t1" })]);
		const changedFailure = (exitCode: number) => report("verification_failed", [checkEvidence("exec_failed", { exitCode, specId: "t1" })]);
		const verify2 = fakeVerify([failReport, changedFailure(3), changedFailure(4)]);
		const still = await runPiCodingDelivery(makeDeps(), "实现", opts({ runTurn: turn2.runTurn, runVerify: verify2.runVerify, maxFixAttempts: 2 }));
		assert.equal(still.acceptance, "verification_failed");
		assert.equal(still.fix?.attempts, 2);
		assert.equal(still.fix?.stopReason, "attempts_exhausted");
		assert.match(still.text, /缓解建议/);
	});

	it("AC-10：连续两轮相同失败指纹 → repeat_fingerprint 停止（不再发起第 3 轮委派）", async () => {
		const turn = fakeTurn([{ status: "ok", text: "v1" }, { status: "ok", text: "fix1" }]);
		const sameFail = report("verification_failed", [checkEvidence("exec_failed", { exitCode: 2, specId: "t1", reason: "AssertionError: expected 1 got 2" })]);
		const verify = fakeVerify([sameFail, sameFail, sameFail]);
		const result = await runPiCodingDelivery(makeDeps(), "实现", opts({ runTurn: turn.runTurn, runVerify: verify.runVerify, maxFixAttempts: 3 }));
		assert.equal(result.fix?.stopReason, "repeat_fingerprint");
		assert.equal(result.fix?.attempts, 1);
		assert.equal(turn.calls.length, 2, "首次重验重复初始失败指纹后即停");
	});

	it("AC-17：blocked（approval_denied）不触发修复轮（A1 即停）", async () => {
		const turn = fakeTurn([{ status: "ok", text: "v1" }]);
		const verify = fakeVerify([report("blocked", [checkEvidence("approval_denied", { reasonCode: "denied_user" })])]);
		const result = await runPiCodingDelivery(makeDeps(), "实现", opts({ runTurn: turn.runTurn, runVerify: verify.runVerify, maxFixAttempts: 2 }));
		assert.equal(result.acceptance, "blocked");
		assert.equal(result.fix, undefined);
		assert.equal(turn.calls.length, 1);
	});

	it("首轮改动验证器时阻断检查，即使配置的检查原本会通过", async () => {
		const turn = fakeTurn([{ status: "ok", text: "v1" }]);
		const passReport = report("verified", [checkEvidence("pass", { exitCode: 0 })]);
		fs.writeFileSync(path.join(dir, "a.test.ts"), "assert.equal(1, 1);");
		const snapshots = [
			{ files: { "a.test.ts": "h1" }, count: 1 },
			{ files: { "a.test.ts": "h2-weakened" }, count: 1 }, // 第二次快照：断言被弱化
		];
		let snapIndex = 0;
		const snapshotTestFiles = (async () => snapshots[Math.min(snapIndex++, snapshots.length - 1)]!) as never;
		let checks = 0;
		const result = await runPiCodingDelivery(makeDeps(), "实现", opts({ runTurn: turn.runTurn, runVerify: async () => { checks++; return passReport; }, snapshotTestFiles, maxFixAttempts: 0 }));
		assert.equal(result.stopReason, "scope_tampered");
		assert.equal(checks, 0);
		assert.equal(turn.calls.length, 1, "篡改轮不采纳：修复委派不发起");
		assert.equal(result.acceptance, "verification_failed");
		assert.match(result.text, /验收范围被篡改|scope_tampered|篡改/);
	});

	it("OBS-1 检测点①：验证命令集被篡改（重解析 setDigest ≠ 开始快照）→ scope_tampered + 不采纳", async () => {
		const turn = fakeTurn([{ status: "ok", text: "v1" }]);
		const failReport = report("verification_failed", [checkEvidence("exec_failed", { exitCode: 2, specId: "t1" })]);
		// 批准方案快照以可变数组传入（宿主在批准时刻捕获；此处模拟修复轮前快照内容被替换）。
		const approved: VerifyCheckSpec[] = [{ id: "test", cmd: "npm test", scope: "test", timeoutMs: 10_000 }];
		let verifyCalls = 0;
		const runVerify = (async () => {
			verifyCalls += 1;
			if (verifyCalls === 1) approved[0] = { id: "test", cmd: "npm run narrowed", scope: "test", timeoutMs: 10_000 };
			return failReport;
		}) as never;
		const result = await runPiCodingDelivery(makeDeps(), "实现", opts({ runTurn: turn.runTurn, runVerify, approvedChecks: approved, maxFixAttempts: 2 }));
		assert.equal(result.fix?.stopReason, "scope_tampered");
		assert.equal(turn.calls.length, 1, "篡改轮不采纳：修复委派不发起");
		assert.equal(result.acceptance, "verification_failed");
	});

	it("FR-6：报告四要素齐备（工作区/变更摘要标注/验证结果/未验证项）且受控引用", async () => {
		const turn = fakeTurn([{ status: "ok", text: "实现了导出功能" }]);
		const rep = report("partial", [
			checkEvidence("pass", { exitCode: 0, specId: "build", scope: "build", cmd: "npm run build" }),
			checkEvidence("not_run", { specId: "lint", scope: "lint", cmd: "npm run lint", reason: "验证总预算耗尽，未执行" }),
		]);
		const verify = fakeVerify([rep]);
		const result = await runPiCodingDelivery(makeDeps(), "实现", opts({ runTurn: turn.runTurn, runVerify: verify.runVerify, maxFixAttempts: 0 }));
		assert.match(result.text, /工作区：/);
		assert.match(result.text, /变更摘要（模型自述，未经宿主核实）：实现了导出功能/);
		assert.match(result.text, /验证结果（宿主执行，共 2 项 \/ 通过 1 \/ 失败 0 \/ 未完成 1）/);
		assert.match(result.text, /未验证项：/);
		assert.match(result.text, /验证总预算耗尽/);
	});
	it("修复轮改写测试断言后停止，后续验证不会接受被削弱的测试", async () => {
		const testFile = path.join(dir, "guard.test.ts");
		fs.writeFileSync(testFile, "assert.equal(actual, 42);");
		const failed = report("verification_failed", [checkEvidence("exec_failed", { exitCode: 1 })]);
		let verificationRuns = 0;
		let turns = 0;
		const result = await runPiCodingDelivery(makeDeps(), "修复实现", opts({
			runTurn: async () => {
				if (++turns === 2) fs.writeFileSync(testFile, "assert.ok(true);");
				return { status: "ok", text: "已修改" };
			},
			runVerify: async () => { verificationRuns++; return failed; },
			maxFixAttempts: 2,
		}));
		assert.equal(turns, 2);
		assert.equal(verificationRuns, 1);
		assert.equal(result.acceptance, "verification_failed");
		assert.equal(result.fix?.stopReason, "scope_tampered");
		assert.equal(fs.readFileSync(testFile, "utf8"), "assert.ok(true);");
	});

});

// ---------------- BRD-051 R2③：后台终态判定 + 外部引擎宿主验证确认卡 ----------------

describe("piDeliveryVerdict（后台头行验收语义细分）", () => {
	const base = { status: "ok" as const, acceptance: "verified" as const };

	it("已验证或无验证范围（source=none）→ ok；其余不冒充完成", () => {
		assert.deepEqual(piDeliveryVerdict(base), { verdict: "ok" });
		assert.deepEqual(piDeliveryVerdict({ ...base, acceptance: "unverified", verify: { source: "none", checks: [] } as never }), { verdict: "ok" });
	});

	it("验证失败 → failed + 失败项数原因", () => {
		const outcome = piDeliveryVerdict({ ...base, acceptance: "verification_failed", verify: report("verification_failed", [
			checkEvidence("pass"), checkEvidence("exec_failed", { exitCode: 1 }), checkEvidence("exec_failed", { exitCode: 2 }),
		]) });
		assert.equal(outcome.verdict, "failed");
		assert.match(outcome.note ?? "", /宿主验证未通过（失败 2 项）/);
	});

	it("范围篡改暂停（scope_tampered 且无验证报告）→ 暂停待确认指引", () => {
		const outcome = piDeliveryVerdict({ ...base, acceptance: "verification_failed", stopReason: "scope_tampered" });
		assert.equal(outcome.verdict, "failed");
		assert.match(outcome.note ?? "", /验收范围已变化，已暂停待确认/);
		assert.match(outcome.note ?? "", /--confirm/);
	});

	it("阻塞 → 未获批准；无结论 → 验收状态注记", () => {
		const blocked = piDeliveryVerdict({ ...base, acceptance: "blocked" });
		assert.equal(blocked.verdict, "failed");
		assert.match(blocked.note ?? "", /未获批准/);
		const inconclusive = piDeliveryVerdict({ ...base, acceptance: "unverified", verify: report("unverified", [checkEvidence("not_run")]) });
		assert.equal(inconclusive.verdict, "failed");
		assert.match(inconclusive.note ?? "", /验收状态 unverified/);
	});

	it("会话终态优先：cancelled/timed_out 不加验收注记", () => {
		assert.deepEqual(piDeliveryVerdict({ ...base, status: "cancelled", acceptance: "verification_failed" }), { verdict: "cancelled" });
		assert.deepEqual(piDeliveryVerdict({ ...base, status: "timed_out", acceptance: "verification_failed" }), { verdict: "timed_out" });
	});
});

describe("externalVerifyOffer（外部引擎宿主验证确认卡）", () => {
	// fakeConfig 缺省 verify.checks 为空 → 无检查集不出卡。
	const EMPTY_CONFIG = fakeConfig(path.join(os.tmpdir(), "delivery-empty-" + process.pid));

	it("无检查集 → 空串不出卡（回执维持现状）", async () => {
		const offer = await externalVerifyOffer(EMPTY_CONFIG, dir, "ct-x", { gitHead: undefined });
		assert.equal(offer, "");
	});

	it("有检查集 → 范围（来源+条数+命令）与基线、/code verify 指引", async () => {
		const approved = [
			{ id: "check-1", cmd: "npm test", scope: "test" as const, timeoutMs: 10_000 },
			{ id: "check-2", cmd: "npm run lint", scope: "custom" as const, timeoutMs: 10_000 },
		];
		const offer = await externalVerifyOffer(CONFIG, dir, "ct-1", { gitHead: "abcdef1234567890" }, () => approved);
		assert.match(offer, /宿主验证（可选）· 建议范围（已批准方案）2 项：npm test；npm run lint/);
		assert.match(offer, /基线 HEAD abcdef12/);
		assert.match(offer, /\/code verify ct-1 执行宿主验证/);
		assert.match(offer, /--confirm/);
		// 无 git 基线明示，不静默留空。
		const noGit = await externalVerifyOffer(CONFIG, dir, "ct-2", undefined, () => approved);
		assert.match(noGit, /基线 HEAD 无 git 基线/);
	});

	it("检查超 3 项截断命令清单但披露总条数", async () => {
		const approved = ["a", "b", "c", "d"].map((cmd, i) => ({ id: `check-${i + 1}`, cmd, scope: "custom" as const, timeoutMs: 10_000 }));
		const offer = await externalVerifyOffer(CONFIG, dir, "ct-3", undefined, () => approved);
		assert.match(offer, /4 项：a；b；c…/);
	});
});
