import assert from "node:assert/strict";
import { mkdtemp, readFile, rm, stat } from "node:fs/promises";
import { tmpdir } from "node:os";
import path from "node:path";
import { test, type TestContext } from "node:test";
import { TaskPerformance, type TaskRun, type TaskSubject } from "../../src/ops/task-performance.ts";

const alice = "bot:u:alice";
const bob = "bot:u:bob";
const shared: TaskSubject = { kind: "skill", name: "daily-digest", version: "1" };
const privateJob: TaskSubject = { kind: "workflow", name: "private-job", version: "1", owner: alice };
const run = (subject: TaskSubject = shared, chatKey = alice, changes: Partial<TaskRun> = {}): TaskRun => ({
	subject, chatKey, success: true, elapsedMs: 50, retries: 1, cost: 0.01, ...changes,
});

async function setup(t: TestContext) {
	const dir = await mkdtemp(path.join(tmpdir(), "mpb-task-performance-"));
	t.after(() => rm(dir, { recursive: true, force: true }));
	return dir;
}

test("concurrent records persist, and reports expose scoped aggregate metrics", async (t) => {
	const dir = await setup(t);
	const store = new TaskPerformance(dir);
	const otherInstance = new TaskPerformance(dir);
	await Promise.all([
		store.record(run()), otherInstance.record(run(shared, bob, { success: false, failure: "timeout" })),
		store.record(run(privateJob, alice, { sample: { input: "private input example" } })),
	]);
	const reopened = new TaskPerformance(dir);
	const aliceReport = await reopened.report(alice);
	assert.match(aliceReport, /daily-digest.*最近 2 次.*成功 1 次.*50 ms.*重试 2 次.*0\.02/);
	assert.match(aliceReport, /private-job/);
	assert.doesNotMatch(aliceReport, /private input example/);
	const bobReport = await reopened.report(bob);
	assert.match(bobReport, /daily-digest/);
	assert.doesNotMatch(bobReport, /private-job|private input example/);
	assert.equal(await reopened.feedback("another-bot:u:alice", true), false);
	if (process.platform !== "win32") {
		assert.equal((await stat(path.join(dir, "task-performance.json"))).mode & 0o777, 0o600);
	}
});

test("feedback matches the latest run of the same chat and deduplicates across restarts", async (t) => {
	const dir = await setup(t);
	const store = new TaskPerformance(dir);
	await store.record(run());
	await store.record(run(privateJob));
	await store.record(run(shared, bob));
	const reopened = new TaskPerformance(dir);
	assert.deepEqual(await Promise.all([
		store.feedback(alice, false, "use a date"), reopened.feedback(alice, true),
	]), [true, false]);
	assert.equal(await reopened.feedback(bob, true), true);
	const report = await store.report(alice);
	assert.match(report, /private-job.*有用 0.*需改进 1/);
	assert.match(report, /daily-digest.*有用 1.*需改进 0/);
});

test("failure candidates need three consecutive runs for the same scope and version", async (t) => {
	const store = new TaskPerformance(await setup(t));
	const fail = { success: false, failure: "timeout" } as const;
	await store.record(run(shared, alice, fail));
	await store.record(run(shared, alice, fail));
	await store.record(run(shared, bob, fail));
	assert.equal(await store.candidate(alice), undefined);
	await store.record(run());
	await store.record(run(shared, alice, fail));
	await store.record(run(shared, alice, fail));
	assert.equal(await store.candidate(alice), undefined);
	await store.record(run(shared, alice, { ...fail, sample: { output: "alice example" } }));
	const candidate = await store.candidate(alice);
	assert.deepEqual(candidate?.subject, shared);
	assert.match(candidate?.reason ?? "", /连续 3 次/);
	assert.deepEqual(candidate?.samples, [{ input: undefined, output: "alice example" }]);
	assert.equal(await store.candidate(bob), undefined);
	await store.record(run({ ...shared, version: "2" }, alice, fail));
	assert.equal(await store.candidate(alice), undefined);
});

test("normalizes corrections across separate runs and retains only safe bounded samples", async (t) => {
	const dir = await setup(t);
	const store = new TaskPerformance(dir);
	const secret = "secret-that-should-never-be-on-disk";
	const firstExample = "Use UTC dates for this digest";
	await store.record(run(shared, alice, { sample: { input: firstExample, output: `api_key=${secret}` } }));
	assert.equal(await store.feedback(alice, false, `  USE   UTC DATES！  `), true);
	assert.equal(await store.feedback(alice, false, "use UTC dates"), false);
	await store.record(run(shared, bob, { sample: { output: "example that only Bob can see" } }));
	await store.feedback(bob, false, "use UTC dates");
	assert.equal(await store.candidate(alice), undefined);
	const long = "public example ".repeat(100);
	await store.record(run(shared, alice, { sample: { output: long } }));
	assert.equal(await store.feedback(alice, false, "use UTC dates"), true);
	const candidate = await new TaskPerformance(dir).candidate(alice);
	assert.match(candidate?.reason ?? "", /纠正.*2 次/);
	assert.deepEqual(candidate?.samples[0], { input: firstExample });
	assert.ok(candidate?.samples[1]?.output && candidate.samples[1].output.length <= 240);
	assert.equal(candidate?.correction, "使用 UTC 日期");
	const raw = await readFile(path.join(dir, "task-performance.json"), "utf8");
	assert.doesNotMatch(JSON.stringify(candidate), /only Bob|api_key|secret-that-should/);
	assert.doesNotMatch(raw, /USE\s+UTC DATES|use UTC dates|api_key|secret-that-should/);
});

test("reviewing an offered candidate persists its cutoff without erasing new evidence", async (t) => {
	const dir = await setup(t);
	const store = new TaskPerformance(dir);
	const fail = { success: false, failure: "output-missing" } as const;
	for (let index = 0; index < 3; index++) await store.record(run(shared, alice, fail));
	await store.reviewed(alice, shared);
	assert.ok(await store.candidate(alice));
	await store.record(run(shared, alice, fail));
	const reopened = new TaskPerformance(dir);
	await reopened.reviewed(alice, shared);
	assert.equal(await reopened.candidate(alice), undefined);
	assert.match(await reopened.report(alice), /最近 4 次.*成功 0 次/);
	await reopened.record(run(shared, alice, fail));
	assert.equal(await reopened.candidate(alice), undefined);
	await reopened.record(run(shared, alice, fail));
	assert.ok(await reopened.candidate(alice));
});

test("BRD-057：查询纠正与参数错误独立复核，重启后只消费已确认的证据", async (t) => {
	const dir = await setup(t);
	const store = new TaskPerformance(dir);
	const subject: TaskSubject = { kind: "skill", name: "ease-cli", owner: alice, version: "query-v1:" + "a".repeat(64) };
	const parameter = { success: false, failure: "denied", skillCall: { action: "session-get", issue: "参数" } } as const;
	const progress = { retries: 0, skillCall: { action: "task-progress" } };
	await store.record(run(subject, alice, parameter));
	const first = await store.record(run(subject, alice, progress));
	await store.record(run(subject, alice, parameter));
	await store.record(run(subject, alice, parameter));
	const second = await store.record(run(subject, alice, progress));
	assert.ok(await store.feedback(alice, false, "精简输出", first));
	assert.equal(await store.feedback(alice, false, "精简输出", first), false);
	assert.equal(await store.feedback(bob, false, "精简输出", second), false);
	assert.ok(await store.feedback(alice, false, "精简输出", second));
	assert.match(await store.report(alice), /task-progress 首次通过 2\/2.*需改进 2/);
	const candidate = await store.candidate(alice);
	assert.equal(candidate?.skillCall?.action, "task-progress");
	assert.equal(candidate?.correction, "精简输出");
	await store.reviewed(alice, subject, candidate?.queryReview);
	const reopened = new TaskPerformance(dir);
	const remaining = await reopened.candidate(alice);
	assert.match(remaining?.reason ?? "", /session-get 连续 3 次出现参数问题/);
	await reopened.reviewed(alice, subject, remaining?.queryReview);
	assert.equal(await new TaskPerformance(dir).candidate(alice), undefined);
});

test("BRD-057：查询反馈按动作和版本隔离，取消、授权拒绝和旧版记录不触发修订", async (t) => {
	const store = new TaskPerformance(await setup(t));
	const subject: TaskSubject = { kind: "skill", name: "ease-cli", owner: alice, version: "query-v1:" + "a".repeat(64) };
	const progress = { retries: 0, skillCall: { action: "task-progress" } };
	for (const [version, action] of [[subject.version, "task-progress"], [subject.version, "task-detail"], ["query-v1:" + "b".repeat(64), "task-progress"]]) {
		await store.record(run({ ...subject, version: version! }, alice, { skillCall: { action: action! } }));
		await store.feedback(alice, false, "精简输出");
	}
	for (let i = 0; i < 3; i++) {
		await store.record(run(subject, alice, { ...progress, success: false, failure: "cancelled" }));
		await store.feedback(alice, false, "精简输出");
		await store.record(run(subject, alice, { success: false, failure: "denied", skillCall: { action: "task-progress", issue: "授权" } }));
		await store.feedback(alice, false, "精简输出");
		await store.record(run({ ...subject, version: "0123456789ab" }, alice, { success: false, failure: "output-missing", skillCall: { action: "task-progress", issue: "验收" } }));
	}
	assert.equal(await store.candidate(alice), undefined);
	assert.match(await store.report(alice), /0123456789ab/);
	assert.doesNotMatch(await store.report(alice), /新旧对比/);
});

test("BRD-057：新旧查询按整包、动作和正式样本对照，试跑与取消出分母", async (t) => {
	const store = new TaskPerformance(await setup(t));
	const old: TaskSubject = { kind: "skill", name: "ease-cli", owner: alice, version: "query-v1:" + "a".repeat(64) };
	const next = { ...old, version: old.version.replace(":", "-compact:") };
	const progress = { phase: "manual", skillCall: { action: "task-progress" }, retries: 0 } as const;
	for (let i = 0; i < 5; i++) {
		await store.record(run(old, alice, progress));
		if (i < 2) await store.feedback(alice, false, "精简输出");
	}
	await store.record(run(next, alice, { ...progress, phase: "trial" }));
	await store.record(run(next, alice, { ...progress, success: false, failure: "cancelled" }));
	await store.record(run(next, alice, { ...progress, skillCall: { action: "task-detail" } }));
	await store.record(run({ ...next, version: "query-v1-compact:" + "b".repeat(64) }, alice, progress));
	for (let i = 0; i < 4; i++) await store.record(run(next, alice, progress));
	const insufficient = await store.report(alice);
	assert.match(insufficient, /证据不足，默认 5 次，精简 4 次/);
	assert.doesNotMatch(insufficient, /\/skill rollback/);
	await store.record(run(next, alice, { ...progress, retries: 1 }));
	const comparison = await store.report(alice);
	assert.match(comparison, /默认 首次通过 5\/5.*精简输出纠正 2 次/);
	assert.match(comparison, /精简 首次通过 4\/5，最终成功 5\/5，反馈效果未知.*重试 1 次/);
	assert.doesNotMatch(comparison, /\/skill rollback/);
	await store.record(run(next, alice, { ...progress, success: false, failure: "output-missing", skillCall: { action: "task-progress", issue: "验收" } }));
	assert.match(await store.report(alice), /验收失败比例上升.*\/skill rollback ease-cli --query task-progress/);
	assert.doesNotMatch(await store.report(bob), /查询对照/);
});

test("retains bounded recent records and aggregate counters after restart", async (t) => {
	const dir = await setup(t);
	const store = new TaskPerformance(dir);
	for (let index = 0; index < 40; index++) {
		await store.record(run(shared, alice, { sample: { input: `example no. ${index}` } }));
	}
	const reopened = new TaskPerformance(dir);
	assert.match(await reopened.report(alice), /最近 24 次.*累计 40 次/);
	const raw = await readFile(path.join(dir, "task-performance.json"), "utf8");
	assert.doesNotMatch(raw, /example no\. 0"/);
	assert.match(raw, /example no\. 39"/);
});

test("expires detailed records after thirty days and removes old summaries after 180 days", async (t) => {
	const day = 24 * 60 * 60 * 1000;
	let now = Date.parse("2026-06-01T00:00:00Z");
	const dir = await setup(t);
	const store = new TaskPerformance(dir, () => now);
	await store.record(run(shared, alice, { sample: { input: "expiring run example" } }));
	await store.feedback(alice, true);
	now += 30 * day;
	assert.match(await store.report(alice), /最近 0 次.*累计 1 次/);
	assert.deepEqual(await store.reviewDue(alice), [shared]);
	assert.equal(await store.feedback(alice, false), false);
	assert.doesNotMatch(await readFile(path.join(dir, "task-performance.json"), "utf8"), /expiring run example/);
	now += 150 * day;
	assert.deepEqual(await store.reviewDue(alice), []);
	assert.doesNotMatch(await store.report(alice), /daily-digest/);
});

test("trace replay saves a durable incremental checkpoint and links explicit feedback to the intended chat run", async (t) => {
	const dir = await setup(t);
	const store = new TaskPerformance(dir);
	const trial = await store.record(run(privateJob, alice, { success: false, phase: "trial", missingChecks: ["需要有效日期"] }));
	const scheduled = await store.record(run(privateJob, alice, { success: false, phase: "scheduled", relatedRunId: trial }));
	assert.notEqual(trial, scheduled);
	assert.equal(await new TaskPerformance(dir).feedback(bob, true, undefined, trial), false);
	assert.equal(await new TaskPerformance(dir).feedback(alice, false, "Prefer dates", trial), true);
	assert.equal(await store.feedback(alice, false, "Prefer dates", trial), false);
	assert.equal(await store.feedback(alice, false, "prefer dates"), true);
	assert.deepEqual(await store.reviewTraces(), [alice]);
	const file = path.join(dir, "task-performance.json");
	const first = await readFile(file, "utf8");
	assert.match(first, /"checkpoint"/);
	assert.match(first, /"phase":"trial"/);
	assert.match(first, /"missingChecks":\["需要有效日期"\]/);
	assert.ok(first.includes(`"relatedRunId":"${trial}"`));
	assert.deepEqual(await new TaskPerformance(dir).reviewTraces(), [alice]);
	assert.equal(await readFile(file, "utf8"), first);
	await store.record(run(privateJob));
	assert.match(await new TaskPerformance(dir).report(alice), /最近 3 次.*累计 3 次/);
});

test("only confirmed excerpts can outlive the raw trace retention window", async (t) => {
	let now = Date.parse("2026-06-01T00:00:00Z");
	const dir = await setup(t);
	const store = new TaskPerformance(dir, () => now);
	await store.record(run(shared, alice, { sample: { input: "temporary example" } }));
	await store.record(run(shared, alice, { sample: { input: "confirmed example" }, sampleConfirmed: true }));
	await store.reviewTraces();
	now += 14 * 24 * 60 * 60 * 1000;
	await store.reviewTraces();
	const raw = await readFile(path.join(dir, "task-performance.json"), "utf8");
	assert.doesNotMatch(raw, /temporary example/);
	assert.match(raw, /confirmed example/);
});

test("review flags two unavailable sources or thirty days since the latest visible run", async (t) => {
	let now = Date.parse("2026-06-01T00:00:00Z");
	const store = new TaskPerformance(await setup(t), () => now);
	const unavailable = { success: false, failure: "source-unavailable" } as const;
	await store.record(run(privateJob, alice, unavailable));
	assert.deepEqual(await store.reviewDue(alice), []);
	await store.record(run(privateJob, alice, unavailable));
	await store.record(run(shared));
	assert.deepEqual(await store.reviewDue(alice), [privateJob]);
	assert.deepEqual(await store.reviewDue(bob), []);
	await store.record(run(privateJob));
	assert.deepEqual(await store.reviewDue(alice), []);
	now += 30 * 24 * 60 * 60 * 1000;
	assert.deepEqual(await store.reviewDue(bob), [shared]);
});

test("BRD-030 §4 口径：达成率分母排除取消/拒绝并单列；trial 单列；retry 顶替同任务 scheduled", async (t) => {
	const dir = await setup(t);
	const store = new TaskPerformance(dir);
	// 正式：scheduled 失败、scheduled 失败、retry 成功（顶替最近一个 scheduled）→ 分母 2，达成率 1/2，首次即过 0。
	await store.record(run(shared, alice, { success: false, failure: "output-missing", phase: "scheduled" }));
	await store.record(run(shared, alice, { success: false, failure: "output-missing", phase: "scheduled" }));
	await store.record(run(shared, alice, { phase: "retry" }));
	// 取消与拒绝：出分母单列。
	await store.record(run(shared, alice, { success: false, failure: "cancelled", phase: "scheduled" }));
	await store.record(run(shared, alice, { success: false, failure: "denied", phase: "scheduled" }));
	// 试跑：单列不计入正式分母（成功也算试跑）。
	await store.record(run(shared, alice, { phase: "trial" }));
	const report = await store.report(alice);
	assert.match(report, /正式达成率 1\/2（取消\/拒绝 2 次出分母单列）/);
	assert.match(report, /试跑 1 次/);
	assert.match(report, /首次即过 0 次/);
	assert.match(report, /已中止 1 次/);
	assert.match(report, /审批拒绝 1 次/);
	// 全部为 trial 的主体：无正式运行。
	const trialOnly: TaskSubject = { kind: "skill", name: "trial-only", version: "1" };
	await store.record(run(trialOnly, alice, { phase: "trial" }));
	await store.record(run(trialOnly, alice, { phase: "trial" }));
	assert.match(await store.report(alice), /trial-only.*暂无正式运行，试跑 2 次/);
	// 手动运行（无 phase）：每次独立计入分母，首次即过（零重试）计入。
	await store.record(run(trialOnly, alice, { retries: 0 }));
	assert.match(await store.report(alice), /trial-only.*正式达成率 1\/1/);
	assert.match(await store.report(alice), /trial-only.*首次即过 1 次/);
});

test("BRD-030 §4 新旧对比：各 ≥5 次正式运行给出对比与回退建议；不足 5 次证据不足仍列实际数量", async (t) => {
	const dir = await setup(t);
	const store = new TaskPerformance(dir);
	const v1: TaskSubject = { kind: "skill", name: "digest", version: "rev-1" };
	const v2: TaskSubject = { kind: "skill", name: "digest", version: "rev-2" };
	// 旧版 4/5 达成；新版 2/5 达成（含 2 次漏报、1 次超时）。
	await store.record(run(v1, alice));
	await store.record(run(v1, alice));
	await store.record(run(v1, alice));
	await store.record(run(v1, alice));
	await store.record(run(v1, alice, { success: false, failure: "output-missing" }));
	for (const failure of ["output-missing", "output-missing", "timeout"] as const) {
		await store.record(run(v2, alice, { success: false, failure }));
	}
	await store.record(run(v2, alice));
	await store.record(run(v2, alice));
	const report = await store.report(alice);
	assert.match(report, /新旧对比（各取最近 10 次正式运行；检查口径一致性未经核验，供复核参考）：旧版 rev-1 4\/5 vs 新版 rev-2 2\/5/);
	assert.match(report, /新版达成率低于旧版，建议复核数据源与验收规则，或 \/skill rollback 回退/);
	// 证据不足：新版仅 3 次正式运行（另加 2 次试跑不计入）。
	const dir2 = await setup(t);
	const store2 = new TaskPerformance(dir2);
	for (let index = 0; index < 5; index++) await store2.record(run(v1, alice));
	await store2.record(run(v2, alice, { success: false, failure: "timeout" }));
	for (let index = 0; index < 2; index++) await store2.record(run(v2, alice, { phase: "trial" }));
	const report2 = await store2.report(alice);
	assert.match(report2, /新旧对比：证据不足（旧版 5 次 \/ 新版 1 次正式运行，各需 ≥5）；实际：旧版 rev-1 5\/5，新版 rev-2 0\/1/);
	// 单版本主体不产生对比行。
	const dir3 = await setup(t);
	const store3 = new TaskPerformance(dir3);
	await store3.record(run(v1, alice));
	assert.doesNotMatch(await store3.report(alice), /新旧对比/);
});
