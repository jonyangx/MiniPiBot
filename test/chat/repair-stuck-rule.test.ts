import assert from "node:assert/strict";
import { test } from "node:test";
import { nextRepairStop, type RepairLoopState, type CheckEvidence } from "../../src/chat/verify-acceptance.ts";

const passing = (): CheckEvidence => ({ scope: "cmd", cmd: "pytest", terminal: "pass" } as unknown as CheckEvidence);
const failing = (): CheckEvidence => ({ scope: "cmd", cmd: "pytest", terminal: "exec_failed" } as unknown as CheckEvidence);

function state(over: Partial<RepairLoopState>): RepairLoopState {
	return { attempts: 1, maxAttempts: 5, fingerprints: [], lastChecks: [failing()], remainingBudgetMs: 60_000, signalAborted: false, ...over };
}

test("BRD-059 R2：failingHistory 缺省（未开启 stuckRule）→ 不产生 no_progress 判定", () => {
	for (let attempt = 0; attempt < 5; attempt++) {
		assert.equal(nextRepairStop(state({ attempts: attempt })), undefined, "关闭时判定路径与现状一致");
	}
});

test("BRD-059 R2：连续 3 次失败数不降 ⇒ no_progress；下降或已清零不判", () => {
	// 4 个采样 = 3 次转移都不降，且末值 > 0
	assert.deepEqual(nextRepairStop(state({ failingHistory: [5, 5, 5, 5] })), { stop: true, reason: "no_progress" });
	assert.deepEqual(nextRepairStop(state({ failingHistory: [3, 3, 3, 4] })), { stop: true, reason: "no_progress" });
	// 有下降 ⇒ 仍在推进，不判
	assert.equal(nextRepairStop(state({ failingHistory: [5, 4, 3, 3] })), undefined);
	// 已清零 ⇒ 不是卡死（交给 acceptance 判定）
	assert.equal(nextRepairStop(state({ failingHistory: [2, 1, 0, 0] })), undefined);
	// 采样不足 4 个 ⇒ 不判（fail-open，数据不够不下结论）
	assert.equal(nextRepairStop(state({ failingHistory: [5, 5, 5] })), undefined);
});

test("BRD-059 R2：既有停止条件优先级不变（取消/审批/环境/指纹/预算先于卡死判定）", () => {
	assert.deepEqual(nextRepairStop(state({ signalAborted: true, failingHistory: [5, 5, 5, 5] })), { stop: true, reason: "cancelled" });
	assert.deepEqual(nextRepairStop(state({ remainingBudgetMs: 0, failingHistory: [5, 5, 5, 5] })), { stop: true, reason: "budget_exhausted" });
	assert.deepEqual(nextRepairStop(state({ fingerprints: ["a", "a"], failingHistory: [5, 5, 5, 5] })), { stop: true, reason: "repeat_fingerprint" });
	assert.deepEqual(nextRepairStop(state({ lastChecks: [passing()], fingerprints: ["a"], failingHistory: [5, 5, 5, 5] })), { stop: true, reason: "no_progress" }, "ok 轮次仍按卡死判定（检查未跑完但数为 0 时另判）");
});
