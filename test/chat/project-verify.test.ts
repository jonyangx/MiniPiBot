import assert from "node:assert/strict";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { after, describe, it } from "node:test";
import { fakeConfig, hasUnixShell } from "../helpers.ts";
import type { CodingCommandOptions, CodingCommandResult } from "../../tools/coding-exec.ts";
import { ToolResultStore } from "../../src/infra/tool-results.ts";
import {
	computeChangeDigest,
	resolveVerifyChecks,
	runVerification,
	setDigestOf,
	snapshotTestFiles,
	testSnapshotTampered,
	type RunVerificationOpts,
	type VerifyCheckSpec,
} from "../../src/chat/project-verify.ts";

/* ---------------- resolveVerifyChecks（FR-2 命令来源优先级） ---------------- */

describe("resolveVerifyChecks", () => {
	const config = fakeConfig(os.tmpdir());

	it("优先级：批准方案 > config.verify.checks > none；id/scope/timeout 缺省派生", () => {
		const approved: VerifyCheckSpec[] = [{ id: "a", cmd: "make check", scope: "test", timeoutMs: 60_000 }];
		const viaPlan = resolveVerifyChecks({ config, workspaceRoot: "/tmp", approvedChecks: approved });
		assert.equal(viaPlan.source, "approved_plan");
		assert.equal(viaPlan.checks[0]!.cmd, "make check");

		const cfg = fakeConfig(config.stateDir);
		cfg.verify = { checks: [{ cmd: "npm run build", scope: "build" }, { id: "t", cmd: "npm test" }], fixAttempts: 2, checkTimeoutMs: 10_000 };
		const viaConfig = resolveVerifyChecks({ config: cfg, workspaceRoot: "/tmp" });
		assert.equal(viaConfig.source, "config");
		assert.deepEqual(viaConfig.checks.map((c) => c.id), ["check-1", "t"]);
		assert.deepEqual(viaConfig.checks.map((c) => c.scope), ["build", "custom"]);
		assert.equal(viaConfig.checks[0]!.timeoutMs, 10_000);

		const none = resolveVerifyChecks({ config, workspaceRoot: "/tmp" });
		assert.equal(none.source, "none");
		assert.equal(none.checks.length, 0);
	});

	it("candidates：检测到的 package.json scripts 只进候选列表（永不执行）", () => {
		const dir = fs.mkdtempSync(path.join(os.tmpdir(), "pv-cand-"));
		fs.writeFileSync(path.join(dir, "package.json"), JSON.stringify({ scripts: { build: "tsc", test: "node --test" } }));
		const r = resolveVerifyChecks({ config, workspaceRoot: dir });
		assert.ok(r.candidates.includes("build") && r.candidates.includes("test"));
		assert.equal(r.checks.length, 0, "无配置时候选不得变成所需检查集");
		fs.rmSync(dir, { recursive: true, force: true });
	});

	it("setDigestOf：确定性与内容敏感（命令变化 → 摘要变化）", () => {
		const a: VerifyCheckSpec[] = [{ id: "x", cmd: "npm  test", scope: "test", timeoutMs: 1000 }];
		const b: VerifyCheckSpec[] = [{ id: "x", cmd: "npm test", scope: "test", timeoutMs: 1000 }];
		assert.notEqual(setDigestOf(a), setDigestOf(b), "批准范围按原命令精确绑定");
		const c: VerifyCheckSpec[] = [{ id: "x", cmd: "npm run narrowed", scope: "test", timeoutMs: 1000 }];
		assert.notEqual(setDigestOf(a), setDigestOf(c));
	});
});

/* ---------------- computeChangeDigest / snapshotTestFiles（FR-3 / 检测点②） ---------------- */

describe("computeChangeDigest", () => {
	const dir = fs.mkdtempSync(path.join(os.tmpdir(), "pv-digest-"));
	after(() => fs.rmSync(dir, { recursive: true, force: true }));

	it("确定性：同内容同 digest；内容变化 digest 变化；skip 与 truncated 生效", async () => {
		fs.writeFileSync(path.join(dir, "a.ts"), "export const a = 1;");
		fs.mkdirSync(path.join(dir, "node_modules/x"), { recursive: true });
		fs.writeFileSync(path.join(dir, "node_modules/x/y.js"), "junk");
		const first = await computeChangeDigest(dir);
		const second = await computeChangeDigest(dir);
		assert.equal(first.digest, second.digest);
		assert.equal(first.files, 1);
		assert.equal(first.truncated, false);

		fs.writeFileSync(path.join(dir, "a.ts"), "export const a = 2;");
		const changed = await computeChangeDigest(dir);
		assert.notEqual(changed.digest, first.digest);

		const limited = await computeChangeDigest(dir, { maxFiles: 0 });
		assert.equal(limited.truncated, true);
		assert.ok(limited.digest, "truncated 仍产出确定性摘要");
		assert.equal((await computeChangeDigest(dir, { maxBytes: 1 })).truncated, true);
	});
});

describe("snapshotTestFiles / testSnapshotTampered（OBS-1 检测点②，GATE2-R1）", () => {
	const dir = fs.mkdtempSync(path.join(os.tmpdir(), "pv-snap-"));
	after(() => fs.rmSync(dir, { recursive: true, force: true }));

	it("watch 范围快照：存在性 + 内容 hash；删除/改内容/新增任一 → tampered；无关文件变化不命中", async () => {
		fs.writeFileSync(path.join(dir, "a.test.ts"), "assert.equal(1, 1);");
		fs.writeFileSync(path.join(dir, "b.spec.ts"), "it('x', () => {});");
		fs.writeFileSync(path.join(dir, "impl.ts"), "export {};");
		const before = await snapshotTestFiles(dir);
		assert.deepEqual(Object.keys(before.files).sort(), ["a.test.ts", "b.spec.ts"]);

		// 改断言（内容变化，不删文件）→ 命中（QA-G2-1 修复的核心分支）
		fs.writeFileSync(path.join(dir, "a.test.ts"), "assert.equal(1, 2); // weakened");
		assert.equal(testSnapshotTampered(before.files, (await snapshotTestFiles(dir)).files), true);

		// 恢复内容 + 删除另一测试文件 → 命中
		fs.writeFileSync(path.join(dir, "a.test.ts"), "assert.equal(1, 1);");
		fs.rmSync(path.join(dir, "b.spec.ts"));
		assert.equal(testSnapshotTampered(before.files, (await snapshotTestFiles(dir)).files), true);

		// 无关实现文件变化 → 不命中
		fs.writeFileSync(path.join(dir, "b.spec.ts"), "it('x', () => {});");
		fs.writeFileSync(path.join(dir, "impl.ts"), "export const changed = 1;");
		assert.equal(testSnapshotTampered(before.files, (await snapshotTestFiles(dir)).files), false);
	});
});

/* ---------------- runVerification（引擎终态映射 + 证据 + 聚合） ---------------- */

describe("runVerification", () => {
	const config = fakeConfig(os.tmpdir());
	const dir = fs.realpathSync(fs.mkdtempSync(path.join(os.tmpdir(), "pv-run-")));
	after(() => fs.rmSync(dir, { recursive: true, force: true }));

	const specs: VerifyCheckSpec[] = [
		{ id: "build", cmd: "npm run build", scope: "build", timeoutMs: 10_000 },
		{ id: "test", cmd: "npm test", scope: "test", timeoutMs: 10_000 },
	];
	const opts = (over: Partial<RunVerificationOpts> = {}): RunVerificationOpts => ({
		workspaceRoot: dir, checks: specs, source: "config", ...over,
	});
	const fakeRun = (impl: (cmd: string, o: CodingCommandOptions) => CodingCommandResult | Promise<CodingCommandResult>) =>
		(async (cmd: string, o: CodingCommandOptions) => impl(cmd, o)) as unknown as typeof import("../../tools/coding-exec.ts").runCodingCommand;

	it("AC-4/ADV-1：未配置（source=none）不执行任何命令 → unverified/empty_set + 可读配置指引", async () => {
		let executed = 0;
		const report = await runVerification({ config, run: fakeRun(() => { executed += 1; return { exitCode: 0, terminal: "executed" }; }) }, opts({ checks: [], source: "none" }));
		assert.equal(executed, 0, "空集绝不触发执行");
		assert.equal(report.acceptance, "unverified");
		assert.equal(report.rule, "empty_set");
		assert.match(report.reasons[0]!, /未配置验证检查/);
	});

	it("AC-3：全部 pass → verified，逐条证据字段完整", async () => {
		const report = await runVerification({ config, run: fakeRun(() => ({ exitCode: 0, terminal: "executed" })) }, opts());
		assert.equal(report.acceptance, "verified");
		assert.equal(report.rule, "A2");
		assert.equal(report.checks.length, 2);
		for (const evidence of report.checks) {
			assert.equal(evidence.terminal, "pass");
			assert.equal(evidence.exitCode, 0);
			assert.ok(evidence.durationMs >= 0);
			assert.equal(evidence.workspaceRoot, dir, "工作区 realpath 归一");
			assert.ok(evidence.digest.length === 64, "证据绑定完成时刻 digest");
		}
		assert.ok(report.digest.length === 64);
	});

	it("AC-1：exit 2 → exec_failed → verification_failed（A3），失败 reason 可读", async () => {
		const report = await runVerification({ config, run: fakeRun((cmd) => cmd === "npm test" ? { exitCode: 2, terminal: "executed" } : { exitCode: 0, terminal: "executed" }) }, opts());
		assert.equal(report.acceptance, "verification_failed");
		assert.equal(report.rule, "A3");
		const failed = report.checks.find((c) => c.specId === "test")!;
		assert.equal(failed.terminal, "exec_failed");
		assert.equal(failed.exitCode, 2);
		assert.match(failed.reason!, /退出非零/);
	});

	it("门禁终态映射：denied_user → approval_denied → blocked（A1）；后端执行 0 语义由 terminal 承载", async () => {
		const report = await runVerification({ config, run: fakeRun(() => ({ exitCode: 1, terminal: "denied_user", reason: "用户拒绝了该命令的审批（/deny），未执行。" })) }, opts());
		assert.equal(report.acceptance, "blocked");
		assert.equal(report.rule, "A1");
		assert.equal(report.checks[0]!.terminal, "approval_denied");
		assert.equal(report.checks[0]!.reasonCode, "denied_user");
	});

	it("AC-5：敏感命令（含 .env 目标）预扫描拒绝，不执行（run 零调用），→ not_run/security_rejected", async () => {
		const cfg = fakeConfig(config.stateDir);
		cfg.sensitivePatterns = [".env"];
		let executed = 0;
		const report = await runVerification({ config: cfg, run: fakeRun(() => { executed += 1; return { exitCode: 0, terminal: "executed" }; }) },
			opts({ checks: [{ id: "bad", cmd: "cat .env", scope: "custom", timeoutMs: 1000 }] }));
		assert.equal(executed, 0, "敏感命令在预扫描拒绝，后端执行 0");
		assert.equal(report.checks[0]!.terminal, "not_run");
		assert.equal(report.checks[0]!.reasonCode, "security_rejected");
		assert.match(report.checks[0]!.reason!, /审批不可放行/);
		assert.equal(report.acceptance, "unverified", "security_rejected 不虚构负面证据也不冒充阻塞");
	});

	it("环境阻塞：throw ENOENT → tool_error/env_blocked → blocked（A1 精化，AC-17）", async () => {
		const err = new Error("spawn npm ENOENT") as Error & { code?: string };
		err.code = "ENOENT";
		const report = await runVerification({ config, run: fakeRun(() => { throw err; }) }, opts());
		assert.equal(report.acceptance, "blocked");
		assert.equal(report.rule, "A1");
		assert.equal(report.checks[0]!.terminal, "tool_error");
		assert.equal(report.checks[0]!.reasonCode, "env_blocked");
	});

	it("超时：throw（编码命令超时）→ timed_out → unverified（A5）", async () => {
		const report = await runVerification({ config, run: fakeRun(() => { throw new Error("编码命令超时。"); }) }, opts());
		assert.equal(report.acceptance, "unverified");
		assert.equal(report.rule, "A5");
		assert.equal(report.checks[0]!.terminal, "timed_out");
	});

	it("/stop：throw（取消）→ not_run/aborted；预算耗尽 → 剩余检查 not_run/budget_exhausted", async () => {
		const stopped = await runVerification({ config, run: fakeRun(() => { throw new Error("编码命令已取消。"); }) }, opts());
		assert.equal(stopped.checks[0]!.terminal, "not_run");
		assert.equal(stopped.checks[0]!.reasonCode, "aborted");

		let tick = 0;
		const budget = await runVerification({ config, now: () => tick, run: fakeRun(() => {
			tick = 40;
			return { exitCode: 0, terminal: "executed" as const };
		}) }, opts({ budgetMs: 40 }));
		assert.equal(budget.checks[0]!.terminal, "pass");
		assert.equal(budget.checks[1]!.terminal, "not_run");
		assert.equal(budget.checks[1]!.reasonCode, "budget_exhausted");
		assert.equal(budget.acceptance, "partial");
	});

	it("verify-config 精确匹配 autoAllow：配置命令放行、非精确不放行、信封优先", async () => {
		let seenAutoAllow: ((cmd: string, cwd: string) => { allowed: boolean; source: string } | undefined) | undefined;
		const run = fakeRun((cmd, o) => { seenAutoAllow = o.autoAllow as never; return { exitCode: 0, terminal: "executed" }; });
		await runVerification({ config, run }, opts({ checks: [specs[0]!] }));
		assert.ok(seenAutoAllow, "组合 autoAllow 应随门禁链选项下发");
		assert.deepEqual(seenAutoAllow!("npm run build", dir), { allowed: true, source: "verify-config" });
		assert.equal(seenAutoAllow!("npm run narrowed", dir), undefined, "前缀/变体命令不放行");
		const withGate = { autoAllow: () => ({ allowed: true, source: "envelope" as const }) };
		await runVerification({ config, run }, opts({ checks: [specs[0]!], gate: withGate }));
		assert.deepEqual(seenAutoAllow!("npm run build", dir), { allowed: true, source: "envelope" }, "信封命中优先于 verify-config");
	});

	it("证据产物：失败输出经 ToolResultStore 受控落盘（redact 后）并回填 artifactRef", async () => {
		const stored: Array<{ callId: string; scopeRef: string; content: Buffer }> = [];
		const results = { store: (o: { callId: string; scopeRef: string; content: Buffer }) => { stored.push(o); return { ok: true, artifactId: "art-1" }; } } as unknown as ToolResultStore;
		const report = await runVerification(
			{ config, run: fakeRun((cmd, o) => {
				if (cmd === "npm test") { o.onData?.(Buffer.from("FAIL: expected 1 got 2 (secret=abc)")); return { exitCode: 1, terminal: "executed" }; }
				return { exitCode: 0, terminal: "executed" };
			}), results },
			opts({ callId: "call-xyz", scopeRef: "scope/a/b" }),
		);
		const failed = report.checks.find((c) => c.specId === "test")!;
		assert.equal(failed.artifactRef, "artifact:art-1");
		const passed = report.checks.find((c) => c.specId === "build")!;
		assert.equal(passed.artifactRef, undefined, "小体量 pass 不落产物（省 SD）");
	});

	it("AC-6：验证后文件再修改 → 重跑聚合时证据 stale 过滤（digest 绑定完成态）", async () => {
		const first = await runVerification({ config, run: fakeRun(() => ({ exitCode: 0, terminal: "executed" })) }, opts());
		assert.equal(first.acceptance, "verified");
		fs.writeFileSync(path.join(dir, "late-edit.ts"), "export const late = 1;");
		const second = await runVerification({ config, run: fakeRun(() => ({ exitCode: 0, terminal: "executed" })) }, opts({}));
		assert.notEqual(second.digest, first.digest, "变更后 digest 更新（重验语义）");
	});
	it("配置较长检查时使用后台作业并分页保存脱敏输出", { skip: !hasUnixShell }, async () => {
		const state = fs.mkdtempSync(path.join(os.tmpdir(), "pv-job-state-"));
		try {
			const jobConfig = fakeConfig(state);
			const output = path.join(dir, "check-output.txt");
			fs.writeFileSync(output, "token=synthetic-credential-for-test\n" + "验证日志 ".repeat(3000));
			const results = new ToolResultStore({ stateDir: state });
			const r = await runVerification({ config: jobConfig, results }, opts({
				checks: [{ id: "long", cmd: "cat check-output.txt", scope: "test", timeoutMs: 35_000 }],
				chatKey: "bot:u:tester", scopeRef: "owner", callId: "check-call",
			}));
			assert.equal(r.acceptance, "verified");
			const ref = r.checks[0]?.artifactRef?.replace(/^artifact:/, "");
			assert.ok(ref);
			const first = results.readPage(ref, { scopeRef: "owner" });
			assert.equal(first.ok, true);
			assert.doesNotMatch(first.page ?? "", /synthetic-credential-for-test/);
			assert.ok(first.nextCursor);
			assert.equal(results.readPage(ref, { scopeRef: "owner", cursor: first.nextCursor }).ok, true);
			assert.equal(results.readPage(ref, { scopeRef: "another-user" }).reason, "unauthorized");
			fs.rmSync(output);
		} finally {
			fs.rmSync(state, { recursive: true, force: true });
		}
	});

	it("运行中取消后不再执行剩余检查，已经运行的证据不计入通过", async () => {
		const abort = new AbortController();
		let executed = 0;
		const r = await runVerification({ config, run: fakeRun(() => {
			executed++;
			abort.abort();
			return { exitCode: 0, terminal: "executed" };
		}) }, opts({ signal: abort.signal }));
		assert.equal(executed, 1);
		assert.equal(r.acceptance, "cancelled");
		assert.ok(r.checks.every((check) => check.terminal === "not_run" && check.reasonCode === "aborted"));
	});

});
