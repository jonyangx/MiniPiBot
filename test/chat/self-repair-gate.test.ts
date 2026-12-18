import assert from "node:assert/strict";
import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import path from "node:path";
import { test, type TestContext } from "node:test";
import { fakeConfig } from "../helpers.ts";
import { redlineExcerpts, redlineScan, runFailingBeforeProbe, runGateChecks, touchesDependencyManifest } from "../../src/chat/self-repair/gate.ts";
import { patchDeliveredMessage, releaseReviewCard } from "../../src/chat/self-repair/prompts.ts";
import type { HostRun } from "../../src/ops/self-repair-git.ts";
import type { ResolvedProject } from "../../src/ops/self-repair-store.ts";

function fixture(t: TestContext): string {
	const dir = mkdtempSync(path.join(tmpdir(), "mpb-gate-test-"));
	t.after(() => rmSync(dir, { recursive: true, force: true }));
	return dir;
}

const okRun: HostRun = async () => ({ stdout: "ok\n", stderr: "" });

const selfProject = (over: Partial<ResolvedProject> = {}): ResolvedProject => ({
	name: "self", repoDir: "/repo", applyMode: "full", isSelf: true, deployMode: "source", ...over,
});

test("runGateChecks：self 走 build→test 两步；失败带脱敏摘录", async (t) => {
	const config = fakeConfig(fixture(t));
	const passed = await runGateChecks({ config, run: okRun }, { project: selfProject(), cwd: "/wt" });
	assert.equal(passed.passed, true);
	assert.deepEqual(passed.steps.map((s) => s.cmd), ["npm run build", "npm test -- --test-concurrency=1"]);
	assert.equal(passed.noAutoTests, undefined);
	// npm test 失败 → 摘录含 stderr + api key 脱敏
	const failRun: HostRun = async (cmd, args) => {
		if (cmd === "npm" && args[0] === "run") return { stdout: "", stderr: "" };
		throw Object.assign(new Error("exited 1"), { stdout: "", stderr: "FAIL tests/router.test.ts\napi_key=sk-verysecretkey99\n" });
	};
	const failed = await runGateChecks({ config, run: failRun }, { project: selfProject(), cwd: "/wt" });
	assert.equal(failed.passed, false);
	assert.deepEqual(failed.steps.map((s) => s.cmd), ["npm run build", "npm test -- --test-concurrency=1"]);
	assert.match(failed.failureExcerpt ?? "", /FAIL tests\/router\.test\.ts/);
	assert.ok(!failed.failureExcerpt?.includes("sk-verysecretkey99"));
	// build 失败即短路（不跑 test）
	let calls = 0;
	const buildFail: HostRun = async () => { calls++; throw Object.assign(new Error("tsc error"), { stderr: "error TS2304" }); };
	const short = await runGateChecks({ config, run: buildFail }, { project: selfProject(), cwd: "/wt" });
	assert.equal(short.passed, false);
	assert.equal(calls, 1);
	assert.match(short.failureExcerpt ?? "", /TS2304/);
});

test("runGateChecks：外部项目 buildCmd/testCmd；缺 testCmd → noAutoTests", async (t) => {
	const config = fakeConfig(fixture(t));
	const seen: Array<{ cmd: string; args: string[]; cwd?: string }> = [];
	const run: HostRun = async (cmd, args, _to, cwd) => { seen.push({ cmd, args, cwd }); return { stdout: "", stderr: "" }; };
	const project = selfProject({ isSelf: false, name: "demo", buildCmd: "make build", testCmd: "make check", applyMode: "full" });
	const report = await runGateChecks({ config, run }, { project, cwd: "/wt" });
	assert.equal(report.passed, true);
	assert.deepEqual(report.steps.map((s) => s.cmd), ["make build", "make check"]);
	assert.deepEqual(seen.map((s) => [s.cmd, s.args.join(" ")]), [["make", "build"], ["make", "check"]]);
	// 无 testCmd
	const noTests = await runGateChecks({ config, run: okRun }, { project: selfProject({ isSelf: false, name: "demo" }), cwd: "/wt" });
	assert.equal(noTests.passed, true);
	assert.equal(noTests.steps.length, 0);
	assert.equal(noTests.noAutoTests, true);
});

test("redlineScan：受保护文件标红、越界/绝对路径 fail-closed、strictProtectedDeny 硬拒", async (t) => {
	const config = fakeConfig(fixture(t));
	const diffRun = (nameStatus: string): HostRun => async (_cmd, args) => {
		if (args[0] === "diff" && args[1] === "--name-status") return { stdout: nameStatus, stderr: "" };
		return { stdout: "", stderr: "" };
	};
	// 受保护文件 → highRisk（默认 strict=false 不拦截）
	const scan = await redlineScan({ config, run: diffRun("M\ttools/bash.ts\nM\tREADME.md") }, {
		project: selfProject(), repoDir: "/wt", fromCommit: "abc",
	});
	assert.equal(scan.blocked, false);
	assert.deepEqual(scan.highRisk, ["tools/bash.ts"]);
	assert.deepEqual(scan.files, [{ status: "M", file: "tools/bash.ts" }, { status: "M", file: "README.md" }]);
	// 越界（..）与绝对路径 → blocked
	const escape = await redlineScan({ config, run: diffRun("M\t../outside.ts\nD\t/etc/passwd") }, {
		project: selfProject(), repoDir: "/wt", fromCommit: "abc",
	});
	assert.equal(escape.blocked, true);
	assert.ok(escape.blockedFiles.includes("../outside.ts"));
	assert.ok(escape.blockedFiles.includes("/etc/passwd"));
	// strictProtectedDeny=true → 受保护触碰变硬拒
	const strictConfig = { ...config, selfRepair: { ...config.selfRepair, strictProtectedDeny: true } };
	const strict = await redlineScan({ config: strictConfig, run: diffRun("M\ttools/bash.ts") }, {
		project: selfProject(), repoDir: "/wt", fromCommit: "abc",
	});
	assert.equal(strict.blocked, true);
	assert.ok(strict.blockedFiles.includes("tools/bash.ts"));
	// sensitivePatterns 命中 → 并入 highRisk
	const sensConfig = { ...config, sensitivePatterns: ["channels.json"] };
	const sens = await redlineScan({ config: sensConfig, run: diffRun("A\tdata/channels.json.bak") }, {
		project: selfProject(), repoDir: "/wt", fromCommit: "abc",
	});
	assert.ok(sens.highRisk.includes("data/channels.json.bak"));
	// 外部项目不带内置保护清单，但自定义 protectedPaths 生效
	const ext = await redlineScan({ config, run: diffRun("M\tdeploy/x.sh\nM\tserver/main.go") }, {
		project: selfProject({ isSelf: false, name: "demo", protectedPaths: ["server/"] }), repoDir: "/wt", fromCommit: "abc",
	});
	assert.ok(!ext.highRisk.includes("deploy/x.sh"), "外部项目不继承 self 内置清单");
	assert.ok(ext.highRisk.includes("server/main.go"));
});

test("redlineExcerpts：逐文件 diff 限长 ≤3 个文件", async (t) => {
	const run: HostRun = async (_cmd, args) => {
		if (args[0] === "diff") return { stdout: `diff of ${args[args.length - 1]}\n${"x".repeat(5000)}`, stderr: "" };
		return { stdout: "", stderr: "" };
	};
	const text = await redlineExcerpts(run, "/wt", "abc", ["a.ts", "b.ts", "c.ts", "d.ts"]);
	assert.match(text, /【a\.ts】/);
	assert.match(text, /【b\.ts】/);
	assert.match(text, /【c\.ts】/);
	assert.ok(!text.includes("【d.ts】"), "只取前 3 个高危文件");
	assert.ok(text.length <= 9000);
	const unavailable = await redlineExcerpts(async () => { throw new Error("boom"); }, "/wt", "abc", ["a.ts"]);
	assert.match(unavailable, /diff 不可用/);
});

test("touchesDependencyManifest：package.json / package-lock.json 检出", () => {
	assert.equal(touchesDependencyManifest([{ file: "package.json" }]), true);
	assert.equal(touchesDependencyManifest([{ file: "package-lock.json" }]), true);
	assert.equal(touchesDependencyManifest([{ file: "src/a.ts" }]), false);
	assert.equal(touchesDependencyManifest([]), false);
});

test("runFailingBeforeProbe：基线复现失败记摘录、通过记未复现、无 testCmd fail-open（BRD-035 R8）", async (t) => {
	const config = fakeConfig(fixture(t));
	// self 项目：探针只跑 test 命令（跳过 build）
	const failRun: HostRun = async () => {
		throw Object.assign(new Error("exited 1"), { stdout: "▶ failed 2/1536\n", stderr: "AssertionError: expected 1 to be 2" });
	};
	const reproduced = await runFailingBeforeProbe({ config, run: failRun }, { project: selfProject(), cwd: "/wt", timeoutMs: 5_000 });
	assert.equal(reproduced?.reproduced, true);
	assert.match(reproduced?.cmd ?? "", /npm test/);
	assert.match(reproduced?.excerpt ?? "", /AssertionError/);
	// 基线未复现：记「探针通过」说明（含末段输出，供复盘对照）
	const passed = await runFailingBeforeProbe({ config, run: okRun }, { project: selfProject(), cwd: "/wt", timeoutMs: 5_000 });
	assert.equal(passed?.reproduced, false);
	assert.match(passed?.excerpt ?? "", /探针通过/);
	// 外部项目无 testCmd → undefined（不阻塞修复流程）
	const noTests = await runFailingBeforeProbe({ config, run: okRun }, { project: selfProject({ isSelf: false, name: "demo" }), cwd: "/wt", timeoutMs: 5_000 });
	assert.equal(noTests, undefined);
	// 超时按失败计（无结论 ≠ 未发生；摘录含超时原因）
	const timeoutRun: HostRun = async () => {
		await new Promise((resolve) => setTimeout(resolve, 50));
		throw new Error("probe timed out");
	};
	const timedOut = await runFailingBeforeProbe({ config, run: timeoutRun }, { project: selfProject(), cwd: "/wt", timeoutMs: 10 });
	assert.equal(timedOut?.reproduced, true);
});

test("releaseReviewCard/patchDeliveredMessage：失败前证据披露与缺失明示（BRD-035 R8）", () => {
	const record = {
		id: "r1", chatKey: "k", owner: "u", project: "self", repoDir: "/repo", worktreeDir: "/wt", branch: "b",
		baseCommit: "abcdef123456", status: "pending-approval" as const, patchOnly: false, spentMs: 0, budgetMs: 1,
		createdAt: 0, updatedAt: 0,
	};
	const gate = { passed: true, steps: [{ cmd: "npm run build", ok: true, durationMs: 10 }] };
	const redline = { blocked: false, blockedFiles: [], highRisk: [], sensitiveHits: [], files: [] };
	const cardWith = releaseReviewCard({ record: { ...record, failingBefore: "npm test\nFAIL x" }, project: selfProject(), toCommit: "1234567890ab", stat: "1 file", excerpt: "", gate, redline });
	assert.match(cardWith, /失败前证据（探针）/);
	const cardWithout = releaseReviewCard({ record, project: selfProject(), toCommit: "1234567890ab", stat: "1 file", excerpt: "", gate, redline });
	assert.match(cardWithout, /失败前证据：未采集/, "缺失时明示，不假装有证据");
	const patchMsg = patchDeliveredMessage({ ...record, patchOnly: true, failingBefore: "npm test\nFAIL x" }, "/tmp/x.patch", gate);
	assert.match(patchMsg, /失败前证据：npm test/);
});
