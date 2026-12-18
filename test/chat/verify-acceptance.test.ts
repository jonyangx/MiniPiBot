import assert from "node:assert/strict";
import { describe, it } from "node:test";
import {
	aggregateAcceptance,
	failureFingerprint,
	nextRepairStop,
	normalizeFailureOutput,
	sessionFallback,
	type CheckEvidence,
	type CheckTerminal,
} from "../../src/chat/verify-acceptance.ts";

const ROOT = "/ws/realpath";
const DIGEST = "d".repeat(64);

function check(p: Partial<CheckEvidence> & { terminal: CheckTerminal }): CheckEvidence {
	return {
		specId: p.specId ?? `check-${p.terminal}`,
		scope: p.scope ?? "test",
		cmd: p.cmd ?? `echo ${p.terminal}`,
		workspaceRoot: ROOT,
		terminal: p.terminal,
		exitCode: p.exitCode ?? null,
		durationMs: p.durationMs ?? 100,
		reason: p.reason,
		reasonCode: p.reasonCode,
		artifactRef: p.artifactRef,
		digest: p.digest ?? DIGEST,
	};
}

/* ---------------- 聚合映射（FR-3 A1–A5 + ADV-1 + stale） ---------------- */

describe("aggregateAcceptance", () => {
	it("ADV-1：未配置/空检查集短路为 unverified（empty_set，绝不进 A2 空真）", () => {
		for (const empty of [[], undefined] as const) {
			const v = aggregateAcceptance(empty ?? [], DIGEST);
			assert.equal(v.acceptance, "unverified");
			assert.equal(v.rule, "empty_set");
			assert.equal(v.freshCount, 0);
		}
	});

	it("A1：任一 approval_denied → blocked", () => {
		const v = aggregateAcceptance([check({ terminal: "pass", exitCode: 0 }), check({ terminal: "approval_denied", reasonCode: "denied_user" })], DIGEST);
		assert.equal(v.acceptance, "blocked");
		assert.equal(v.rule, "A1");
	});

	it("A1 精化：env_blocked/permission_denied 的 tool_error → blocked（AC-17 环境阻塞）", () => {
		const env = aggregateAcceptance([check({ terminal: "tool_error", reasonCode: "env_blocked", reason: "npm: ENOENT" })], DIGEST);
		assert.equal(env.acceptance, "blocked");
		assert.equal(env.rule, "A1");
		const perm = aggregateAcceptance([check({ terminal: "pass", exitCode: 0 }), check({ terminal: "tool_error", reasonCode: "permission_denied" })], DIGEST);
		assert.equal(perm.acceptance, "blocked");
	});

	it("A1 精化边界：普通 tool_error（非环境类）不归 blocked", () => {
		const v = aggregateAcceptance([check({ terminal: "tool_error", reasonCode: "spawn_error" })], DIGEST);
		assert.equal(v.acceptance, "unverified");
		assert.equal(v.rule, "A5");
	});

	it("A2：全部 pass 且未过期 → verified", () => {
		const v = aggregateAcceptance([check({ terminal: "pass", exitCode: 0, scope: "build" }), check({ terminal: "pass", exitCode: 0, scope: "test" })], DIGEST);
		assert.equal(v.acceptance, "verified");
		assert.equal(v.rule, "A2");
	});

	it("A3：存在 exec_failed → verification_failed（失败优先于 partial；有 pass 并存亦然）", () => {
		const v = aggregateAcceptance([check({ terminal: "pass", exitCode: 0 }), check({ terminal: "exec_failed", exitCode: 2 })], DIGEST);
		assert.equal(v.acceptance, "verification_failed");
		assert.equal(v.rule, "A3");
	});

	it("A4：≥1 pass 且其余未完成（非环境类）→ partial", () => {
		const v = aggregateAcceptance([
			check({ terminal: "pass", exitCode: 0 }),
			check({ terminal: "not_run", reasonCode: "budget_exhausted" }),
			check({ terminal: "timed_out" }),
		], DIGEST);
		assert.equal(v.acceptance, "partial");
		assert.equal(v.rule, "A4");
	});

	it("A5：全为 not_run/timed_out/tool_error（无 pass、无 exec_failed）→ unverified", () => {
		const v = aggregateAcceptance([check({ terminal: "not_run" }), check({ terminal: "tool_error", reasonCode: "spawn_error" }), check({ terminal: "timed_out" })], DIGEST);
		assert.equal(v.acceptance, "unverified");
		assert.equal(v.rule, "A5");
	});

	it("A1 优先于 A3：approval_denied 与 exec_failed 并存 → blocked", () => {
		const v = aggregateAcceptance([check({ terminal: "exec_failed", exitCode: 1 }), check({ terminal: "approval_denied" })], DIGEST);
		assert.equal(v.acceptance, "blocked");
		assert.equal(v.rule, "A1");
	});

	it("stale 过滤（AC-6/RQ-9）：digest 不匹配的证据不计有效 pass，不进聚合集", () => {
		const stale = check({ terminal: "pass", exitCode: 0, digest: "a".repeat(64) });
		const v = aggregateAcceptance([stale], DIGEST);
		assert.equal(v.acceptance, "unverified");
		assert.equal(v.rule, "empty_set");
		assert.equal(v.staleCount, 1);
		assert.match(v.staleReasons[0]!, /证据过期/);
	});

	it("stale 后空集 → empty_set；stale 与 fresh 并存按 fresh 子集聚合（A4）", () => {
		const stalePass = check({ terminal: "pass", exitCode: 0, scope: "test", digest: "a".repeat(64) });
		const freshNotRun = check({ terminal: "not_run", scope: "lint" });
		const v = aggregateAcceptance([stalePass, freshNotRun], DIGEST);
		assert.equal(v.acceptance, "unverified");
		assert.equal(v.rule, "A5");
		const freshPass = check({ terminal: "pass", exitCode: 0, scope: "build" });
		const v2 = aggregateAcceptance([stalePass, freshPass, freshNotRun], DIGEST);
		assert.equal(v2.acceptance, "partial");
		assert.equal(v2.rule, "A4");
	});

	it("指纹不可用（unavailable:）一律按 stale 处理（fail-closed）", () => {
		const v = aggregateAcceptance([check({ terminal: "pass", exitCode: 0, digest: "unavailable:digest_error" })], "unavailable:digest_error");
		assert.equal(v.acceptance, "unverified");
		assert.equal(v.rule, "empty_set");
	});
});

/* ---------------- 会话级映射（FR-1/RQ-10） ---------------- */

describe("sessionFallback", () => {
	it("cancelled/timed_out 取同值；failed→unverified（会话失败可读原因）；ok→undefined", () => {
		assert.deepEqual(sessionFallback("cancelled"), { acceptance: "cancelled", reason: "委派被停止（/stop），未执行验证" });
		assert.deepEqual(sessionFallback("timed_out"), { acceptance: "timed_out", reason: "委派超时中止，未执行验证" });
		const failed = sessionFallback("failed")!;
		assert.equal(failed.acceptance, "unverified");
		assert.match(failed.reason, /会话失败/);
		assert.equal(sessionFallback("ok"), undefined);
	});
});

/* ---------------- 失败指纹（Q3 固化参数） ---------------- */

describe("failureFingerprint / normalizeFailureOutput", () => {
	it("归一化：时间戳/绝对路径/长 hex/ANSI 被占位，多空格折叠", () => {
		const raw = "[31mFAIL src/chat/x.test.ts:12[0m  at 2026-12-13 01:02:03 /Users/jon/ws/deep/file.ts expected 1f2e3d4c5b6a got 2";
		const norm = normalizeFailureOutput(raw);
		assert.ok(!norm.includes("/Users/jon"), "绝对路径应归一为 basename");
		assert.ok(!norm.includes("01:02:03"));
		assert.ok(norm.includes("<id>"));
		assert.ok(norm.includes("x.test.ts:12"));
	});

	it("同失败（不同时间戳/路径/随机 id）同指纹；不同失败不同指纹", () => {
		const base = { specId: "check-1", cmd: "npm test", exitCode: 2 };
		const a = failureFingerprint({ ...base, outputTail: "FAIL x.test.ts at 01:02:03 /Users/a/ws/x.ts hex 1a2b3c4d5e6f" });
		const b = failureFingerprint({ ...base, outputTail: "FAIL x.test.ts at 23:59:59 /Users/b/other/x.ts hex 9f8e7d6c5b4a" });
		assert.equal(a, b);
		const c = failureFingerprint({ ...base, outputTail: "FAIL totally different assertion y.test.ts" });
		assert.notEqual(a, c);
		const d = failureFingerprint({ ...base, specId: "check-2", outputTail: "FAIL x.test.ts at 01:02:03 /Users/a/ws/x.ts hex 1a2b3c4d5e6f" });
		assert.notEqual(a, d);
	});

	it("脱敏：敏感模式先行（redactText）", () => {
		const a = failureFingerprint({ specId: "s", cmd: "c", exitCode: 1, outputTail: "key=SECRET_TOKEN_VALUE_123", sensitivePatterns: ["SECRET"] });
		const b = failureFingerprint({ specId: "s", cmd: "c", exitCode: 1, outputTail: "key=OTHER_TOKEN_VALUE_456", sensitivePatterns: ["OTHER"] });
		// 命中不同敏感模式的原文都应被替换——指纹稳定性由归一化保证，这里断言两者非空且确定
		assert.equal(a, failureFingerprint({ specId: "s", cmd: "c", exitCode: 1, outputTail: "key=SECRET_TOKEN_VALUE_123", sensitivePatterns: ["SECRET"] }));
		assert.notEqual(a, b);
	});
});

/* ---------------- 修复停止条件（FR-4） ---------------- */

describe("nextRepairStop", () => {
	const base = { attempts: 0, maxAttempts: 2, fingerprints: [] as string[], lastVerdict: undefined, lastChecks: [] as CheckEvidence[], remainingBudgetMs: 60_000, signalAborted: false };

	it("signalAborted → cancelled（最高优先）", () => {
		assert.equal(nextRepairStop({ ...base, signalAborted: true })?.reason, "cancelled");
	});

	it("approval_denied → approval_denied（不进修复）", () => {
		assert.equal(nextRepairStop({ ...base, lastChecks: [check({ terminal: "approval_denied" })] })?.reason, "approval_denied");
	});

	it("全 env_blocked tool_error → env_blocked", () => {
		assert.equal(nextRepairStop({ ...base, lastChecks: [check({ terminal: "tool_error", reasonCode: "env_blocked" })] })?.reason, "env_blocked");
	});

	it("重复指纹 → repeat_fingerprint；不重复不触发", () => {
		assert.equal(nextRepairStop({ ...base, fingerprints: ["f1", "f1"] })?.reason, "repeat_fingerprint");
		assert.equal(nextRepairStop({ ...base, fingerprints: ["f1", "f2"] }), undefined);
	});

	it("预算耗尽 / 轮次耗尽 → 对应终态；无停止条件 → undefined", () => {
		assert.equal(nextRepairStop({ ...base, remainingBudgetMs: 0 })?.reason, "budget_exhausted");
		assert.equal(nextRepairStop({ ...base, attempts: 2 })?.reason, "attempts_exhausted");
		assert.equal(nextRepairStop(base), undefined);
	});
});
