import assert from "node:assert/strict";
import { existsSync, mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import path from "node:path";
import { test, type TestContext } from "node:test";
import { fakeConfig } from "../helpers.ts";
import {
	collectEvidence, hasEvidence, issueCard, parseFindings, recordTurnFailure, SelfReflection,
	type Finding,
} from "../../src/chat/self-repair/reflection.ts";
import { claimDailyRun } from "../../src/config/config-files.ts";
import { fingerprintOf, IssueStore } from "../../src/ops/self-repair-store.ts";
import { diagnosticsFilePath, readDiagnostics, sampleLogErrors } from "../../src/infra/diagnostics.ts";

function fixture(t: TestContext): string {
	const dir = mkdtempSync(path.join(tmpdir(), "mpb-reflect-test-"));
	t.after(() => rmSync(dir, { recursive: true, force: true, maxRetries: 10, retryDelay: 100 }));
	return dir;
}

function reflection(dir: string, opts: { ask: (prompt: string) => Promise<string>; notify: (chatKey: string, text: string) => Promise<void>; now?: () => number }) {
	const config = fakeConfig(dir);
	const issues = new IssueStore(dir);
	return new SelfReflection({ config, issues, ask: opts.ask, notify: opts.notify, now: opts.now });
}

/** 私有 runOnce 测试透传（单发现分流断言用）。 */
const runOnce = (r: SelfReflection, opts?: { ignoreEmpty?: boolean }): Promise<Finding[]> =>
	(r as unknown as { runOnce(opts?: { ignoreEmpty?: boolean }): Promise<Finding[]> }).runOnce(opts);

const finding = (over: Partial<Finding> = {}): Finding => ({
	category: "code-defect", title: "路由超时未释放会话", symptom: "活跃会话堆积",
	rootCauseHypothesis: "abort 后未 dispose", module: "src/chat/router.ts", severity: "high",
	...over,
});

test("parseFindings：严格 JSON 提取 + 垃圾输入防御 + 上限 5 条", () => {
	// 正文包裹的合法 JSON
	const raw = `分析如下。\n{"findings":[{"category":"code-defect","title":"T1","symptom":"s","rootCauseHypothesis":"r","module":"src/a.ts","severity":"high"},{"category":"behavior","title":"B1","suggestion":"简洁回答"},{"category":"ops","title":"O1"},{"category":"bogus","title":"跳过"},{"title":"缺 category 跳过"},{"category":"code-defect"},{"category":"code-defect","title":"  "}]}\n以上。`;
	const findings = parseFindings(raw);
	assert.equal(findings.length, 3);
	assert.deepEqual(findings.map((f) => f.category), ["code-defect", "behavior", "ops"]);
	assert.equal(findings[0]!.severity, "high");
	assert.equal(findings[1]!.severity, "medium", "缺省严重度回 medium");
	for (const junk of ["", "not json at all", '{"findings": 3}', '{"nope": []}', "{broken"]) {
		assert.deepEqual(parseFindings(junk), [], `垃圾输入应返回空：${junk}`);
	}
	// 超过 5 条截断
	const many = parseFindings(JSON.stringify({ findings: Array.from({ length: 8 }, (_, i) => ({ category: "ops", title: `t${i}` })) }));
	assert.equal(many.length, 5);
});

test("SelfReflection.dispatch：三路分流——behavior/ops 通知、code-defect 建 Issue 推卡", async (t) => {
	const dir = fixture(t);
	const notifications: Array<{ chatKey: string; text: string }> = [];
	const askQueue = [
		JSON.stringify({ findings: [finding({ category: "behavior" as const })] }),
		JSON.stringify({ findings: [finding({ category: "ops" as const })] }),
		JSON.stringify({ findings: [finding()] }),
	];
	let call = 0;
	const ref2 = reflection(dir, {
		ask: async () => askQueue[call++] ?? '{"findings":[]}',
		notify: async (chatKey, text) => { notifications.push({ chatKey, text }); },
	});
	await runOnce(ref2, { ignoreEmpty: true });
	await runOnce(ref2, { ignoreEmpty: true });
	await runOnce(ref2, { ignoreEmpty: true });
	assert.equal(notifications.length, 3);
	assert.ok(notifications.every((n) => n.chatKey === "admin-broadcast"));
	assert.match(notifications[0]!.text, /行为改进建议/);
	assert.match(notifications[1]!.text, /运维排查建议/);
	assert.match(notifications[2]!.text, /疑似代码缺陷/);
	const issues = new IssueStore(dir).list();
	assert.equal(issues.length, 1);
	assert.equal(issues[0]!.module, "src/chat/router.ts");
	assert.equal(issues[0]!.status, "open");
});

test("code-defect 去重：同指纹合并不重复推送；冷却期内只计不推", async (t) => {
	const dir = fixture(t);
	const notifications: string[] = [];
	const payload = JSON.stringify({ findings: [finding()] });
	const ref = reflection(dir, {
		ask: async () => payload,
		notify: async (_chat, text) => { notifications.push(text); },
	});
	await runOnce(ref, { ignoreEmpty: true });
	await runOnce(ref, { ignoreEmpty: true }); // 同指纹 → merged → 不推
	assert.equal(notifications.length, 1);
	const store = new IssueStore(dir);
	const issues = store.list();
	assert.equal(issues.length, 1);
	assert.equal(issues[0]!.occurrences, 2);
	// dismiss 进入冷却 → 第三次反思不推送、只计数
	store.dismiss(issues[0]!.id, 86_400_000);
	await runOnce(ref, { ignoreEmpty: true });
	assert.equal(notifications.length, 1);
	assert.equal(store.list()[0]!.occurrences, 3);
});

test("maybeRun：每日一次 + postmortemHour 门控；runNow 手动即时", async (t) => {
	const dir = fixture(t);
	let asks = 0;
	const morning = new Date(2026, 11, 3, 2, 0, 0).getTime(); // 本地 02:00 < postmortemHour(4)
	const afternoon = new Date(2026, 11, 3, 10, 0, 0).getTime();
	const ref = reflection(dir, {
		ask: async () => { asks++; return '{"findings":[]}'; },
		notify: async () => {},
		now: () => morning,
	});
	assert.equal(await ref.maybeRun(), false, "低峰前不运行");
	assert.equal(asks, 0);
	(ref as unknown as { opts: { now: () => number } }).opts.now = () => afternoon;
	assert.equal(await ref.maybeRun(), true);
	assert.equal(asks, 1);
	assert.equal(await ref.maybeRun(), false, "同日第二次不运行");
	assert.equal(asks, 1);
	// 次日可再运行
	(ref as unknown as { opts: { now: () => number } }).opts.now = () => afternoon + 86_400_000;
	assert.equal(await ref.maybeRun(), true);
	// runNow 不受日界限制
	const text = await ref.runNow();
	assert.match(text, /反思完成/);
});

test("maybeRun 跨进程每日认领：他进程已认领当日 token 时不重复运行（重复推送修复）", async (t) => {
	const dir = fixture(t);
	let asks = 0;
	let nowMs = new Date(2026, 11, 3, 10, 0, 0).getTime(); // 本地 10:00 ≥ postmortemHour(4)
	const config = fakeConfig(dir);
	const ref = new SelfReflection({
		config,
		issues: new IssueStore(dir, () => nowMs),
		ask: async () => { asks++; return '{"findings":[]}'; },
		notify: async () => {},
		now: () => nowMs,
	});
	// 模拟另一进程先认领当日（重启窗口双进程并存 / 手动 start 与服务并存）
	const tokenDir = path.join(dir, "self-repair");
	const token = path.join(tokenDir, "reflection-run-2026-12-03.token");
	mkdirSync(tokenDir, { recursive: true });
	writeFileSync(token, '{"day":"2026-12-03"}\n');
	assert.equal(await ref.maybeRun(), false, "他进程已认领当日应跳过");
	assert.equal(asks, 0);
	// 状态文件已同步当日 → 后续 tick 走快速跳过路径，不再触碰认领
	assert.equal(await ref.maybeRun(), false);
	assert.equal(asks, 0);
	const stateRaw = JSON.parse(readFileSync(path.join(tokenDir, "reflection-state.json"), "utf8")) as { day?: string };
	assert.equal(stateRaw.day, "2026-12-03");
	// 次日无认领 → 正常运行一次并留下当日 token
	nowMs += 86_400_000;
	assert.equal(await ref.maybeRun(), true);
	assert.equal(asks, 1);
	assert.ok(existsSync(path.join(tokenDir, "reflection-run-2026-12-04.token")), "运行后应留下当日认领 token");
});

test("claimDailyRun：wx 独占认领 + 同日拒绝 + 8 天前旧 token 清理", (t) => {
	const dir = fixture(t);
	assert.equal(claimDailyRun(dir, "x-run", "2026-12-12"), true);
	assert.equal(claimDailyRun(dir, "x-run", "2026-12-12"), false, "同日二次认领应拒绝");
	writeFileSync(path.join(dir, "x-run-2026-11-20.token"), "{}\n");
	writeFileSync(path.join(dir, "x-run-2026-12-05.token"), "{}\n");
	assert.equal(claimDailyRun(dir, "x-run", "2026-12-12"), false);
	// 换一日认领成功，此时触发旧 token 清理（cutoff=2026-12-05 → 11-20 清理、12-05 保留）
	assert.equal(claimDailyRun(dir, "x-run", "2026-12-13"), true);
	assert.ok(!existsSync(path.join(dir, "x-run-2026-11-20.token")), "8 天前 token 应被清理");
	assert.ok(existsSync(path.join(dir, "x-run-2026-12-05.token")), "8 天内 token 保留");
	// 不同 prefix 互不干扰
	assert.equal(claimDailyRun(dir, "y-run", "2026-12-13"), true);
});

test("issueCard 含修复入口与严重度；recordTurnFailure 双写 failure-queue + 诊断", (t) => {
	const dir = fixture(t);
	const card = issueCard({
		id: "iss-abc123", fingerprint: "fp", title: "超时问题", symptom: "症",
		rootCauseHypothesis: "因", module: "src/a.ts", severity: "high", status: "open",
		evidenceRefs: [], suggestedProject: "self", createdAt: 0, updatedAt: 0,
		lastSeenAt: 0, occurrences: 2, repairAttempts: 0,
	});
	assert.match(card, /iss-abc123/);
	assert.match(card, /\/reflect fix iss-abc123/);
	assert.match(card, /high/);
	assert.match(card, /出现 2 次/);
	// recordTurnFailure 双写
	const config = fakeConfig(dir);
	recordTurnFailure(config, "b:u:1", "你好，帮我查下", "error", "boom stack");
	const queueFile = path.join(dir, "failure-queue.jsonl");
	assert.ok(existsSync(queueFile));
	const queued = JSON.parse(readFileSync(queueFile, "utf8")) as { reason: string };
	assert.equal(queued.reason, "error");
	const events = readDiagnostics(dir);
	assert.equal(events.length, 1);
	assert.equal(events[0]!.kind, "turn-failure");
	assert.equal(events[0]!.chatKey, "b:u:1");
	assert.equal(events[0]!.detail, "你好，帮我查下");
});

test("collectEvidence 聚合诊断事件 / 日志采样 / failure-queue 摘要", (t) => {
	const dir = fixture(t);
	const config = fakeConfig(dir);
	mkdirSync(path.join(dir, "diagnostics"), { recursive: true });
	writeFileSync(diagnosticsFilePath(dir), `${JSON.stringify({ at: "2026-12-03T00:00:00Z", kind: "turn-failure", summary: "超时" })}\n`);
	writeFileSync(path.join(dir, "failure-queue.jsonl"), `${JSON.stringify({ reason: "timeout" })}\n${JSON.stringify({ reason: "timeout" })}\n`);
	mkdirLogs(dir, "2026-12-03T01:00:00Z [ERROR] something failed badly here");
	const text = collectEvidence(config);
	assert.match(text, /turn-failure×1/);
	assert.match(text, /failure-queue 共 2 条：timeout×2/);
	assert.match(text, /something failed/);
});

function mkdirLogs(dir: string, line: string): void {
	const logs = path.join(dir, "logs");
	mkdirSync(logs, { recursive: true });
	writeFileSync(path.join(logs, "minipibot.log"), `${line}\n`);
}

test("behavior 通知包含 suggestion 建议规则；recordTurnFailure 将 errorMessage 写入诊断 summary", async (t) => {
	const dir = fixture(t);
	const notifications: string[] = [];
	const ref = reflection(dir, {
		ask: async () => JSON.stringify({
			findings: [finding({
				category: "behavior",
				title: "回答冗长",
				symptom: "多次输出超过千字",
				suggestion: "回答简明扼要，优先给出结论与可执行命令。",
			})],
		}),
		notify: async (_chat, text) => { notifications.push(text); },
	});
	await runOnce(ref);
	assert.equal(notifications.length, 1);
	assert.match(notifications[0]!, /行为改进建议/);
	assert.match(notifications[0]!, /建议规则：回答简明扼要，优先给出结论与可执行命令。/);

	// recordTurnFailure 将 errorMessage 写入诊断事件 summary
	const config = fakeConfig(dir);
	recordTurnFailure(config, "b:u:2", "请执行检查", "error", "ECONNRESET: upstream closed");
	recordTurnFailure(config, "b:u:2", "超时测试", "timeout", "ignored for timeout");
	const events = readDiagnostics(dir);
	assert.equal(events.length, 2);
	assert.match(events[0]!.summary, /对话轮次异常：error（ECONNRESET: upstream closed）/);
	assert.equal(events[1]!.summary, "对话轮次异常：timeout");
});

test("behavior 与 ops 发现去重与冷却：冷却期内抑制重复推送，期满后重新允许", async (t) => {
	const dir = fixture(t);
	const config = fakeConfig(dir);
	const cooldownMs = config.selfRepair.cooldownDays * 86_400_000;
	let currentNow = new Date("2026-12-01T10:00:00.000Z").getTime();
	const notifications: string[] = [];
	const payload = JSON.stringify({
		findings: [
			finding({ category: "behavior", title: "输出格式不统一", suggestion: "统一使用列表输出" }),
			finding({ category: "ops", title: "日志磁盘空间偏低", rootCauseHypothesis: "检查 /var/log 与 tmp 清理策略" }),
		],
	});
	const ref = new SelfReflection({
		config,
		issues: new IssueStore(dir, () => currentNow),
		ask: async () => payload,
		notify: async (_chat, text) => { notifications.push(text); },
		now: () => currentNow,
	});

	// 首次：behavior 和 ops 各推 1 条
	await runOnce(ref, { ignoreEmpty: true });
	assert.equal(notifications.length, 2);
	assert.match(notifications[0]!, /建议规则：统一使用列表输出/);
	assert.match(notifications[1]!, /运维排查建议/);

	// 冷却期内（1 天后）：同标题 behavior 与 ops 均被抑制
	currentNow += 86_400_000;
	await runOnce(ref, { ignoreEmpty: true });
	assert.equal(notifications.length, 2, "冷却期内不应重复推送");

	// 冷却期满（满 cooldownDays 后）：重新允许推送
	currentNow += cooldownMs;
	await runOnce(ref, { ignoreEmpty: true });
	assert.equal(notifications.length, 4, "冷却期满后应重新推送");

	// 验证 reflection-state.json 持久化了两个指纹键
	const stateRaw = JSON.parse(readFileSync(path.join(dir, "self-repair", "reflection-state.json"), "utf8")) as {
		notified?: Record<string, number>;
	};
	assert.equal(stateRaw.notified?.[fingerprintOf("behavior:输出格式不统一")], currentNow);
	assert.equal(stateRaw.notified?.[fingerprintOf("ops:日志磁盘空间偏低")], currentNow);
});

test("sinceIso 游标过滤旧诊断与旧日志；增量反思无新证据时跳过 LLM 调用", async (t) => {
	const dir = fixture(t);
	const config = fakeConfig(dir);
	mkdirSync(path.join(dir, "diagnostics"), { recursive: true });
	writeFileSync(diagnosticsFilePath(dir), [
		JSON.stringify({ at: "2026-12-03T01:00:00.000Z", kind: "turn-failure", summary: "旧超时" }),
		JSON.stringify({ at: "2026-12-03T03:00:00.000Z", kind: "tool-breaker", summary: "新熔断" }),
	].join("\n") + "\n");
	mkdirLogs(dir, [
		"2026-12-03T01:00:00.000Z [ERROR] old boom error",
		"2026-12-03T03:00:00.000Z [ERROR] fresh crash error",
	].join("\n"));
	writeFileSync(path.join(dir, "failure-queue.jsonl"), [
		JSON.stringify({ at: "2026-12-03T01:00:00.000Z", reason: "timeout" }),
		JSON.stringify({ at: "2026-12-03T03:00:00.000Z", reason: "error" }),
	].join("\n") + "\n");

	const cursor = "2026-12-03T02:00:00.000Z";
	const filteredDiag = readDiagnostics(dir, 200, cursor);
	assert.equal(filteredDiag.length, 1);
	assert.equal(filteredDiag[0]!.summary, "新熔断");

	const filteredLogs = sampleLogErrors(config, 400, 8, cursor);
	assert.ok(!filteredLogs.includes("old boom error"));
	assert.match(filteredLogs, /fresh crash error/);

	const filteredEvidence = collectEvidence(config, cursor);
	assert.ok(!filteredEvidence.includes("旧超时"));
	assert.match(filteredEvidence, /新熔断/);
	assert.match(filteredEvidence, /failure-queue 共 1 条：error×1/);
	assert.equal(hasEvidence(config, cursor), true);
	assert.equal(hasEvidence(config, "2026-12-03T04:00:00.000Z"), false);

	// 增量运行：首次反思记录 lastCursorAt=04:00；再次反思（05:00，无新证据）跳过 ask；写入 06:00 新证据后（07:00）恢复调用 ask
	let currentNow = new Date("2026-12-03T04:00:00.000Z").getTime();
	const prompts: string[] = [];
	const ref = new SelfReflection({
		config,
		issues: new IssueStore(dir, () => currentNow),
		ask: async (prompt) => { prompts.push(prompt); return '{"findings":[]}'; },
		notify: async () => {},
		now: () => currentNow,
	});

	await runOnce(ref);
	assert.equal(prompts.length, 1, "首次运行应调用 LLM");

	currentNow = new Date("2026-12-03T05:00:00.000Z").getTime();
	const skipped = await runOnce(ref);
	assert.deepEqual(skipped, []);
	assert.equal(prompts.length, 1, "无新证据时应跳过 LLM 调用");

	// 新增一条 06:00 的诊断事件
	writeFileSync(
		diagnosticsFilePath(dir),
		`${readFileSync(diagnosticsFilePath(dir), "utf8")}${JSON.stringify({ at: "2026-12-03T06:00:00.000Z", kind: "coding-failure", summary: "新增编码异常" })}\n`,
	);
	currentNow = new Date("2026-12-03T07:00:00.000Z").getTime();
	await runOnce(ref);
	assert.equal(prompts.length, 2, "出现新证据后应再次调用 LLM");
	assert.match(prompts[1]!, /新增编码异常/);
	assert.ok(!prompts[1]!.includes("旧超时"), "旧证据不应重复送入 LLM");
	assert.ok(!prompts[1]!.includes("新熔断"), "游标之前的证据不应重复送入 LLM");
});
